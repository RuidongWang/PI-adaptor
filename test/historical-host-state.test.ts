import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import type { AgentTurnRequest } from "../src/agent/driver.js";
import { directTrustLine, pairingTokenLine, removeDirectTrustFile, removeStaleDirectTrustFile, writeDirectTrustFile } from "../src/bootstrap-output.js";
import { EventJournal } from "../src/events/journal.js";
import { ExtensionSnapshotStore } from "../src/extensions/snapshot-store.js";
import type { ExtensionSnapshot } from "../src/extensions/types.js";
import { MetaStore, type SessionMeta } from "../src/meta/store.js";
import { NativeSessionCatalog, openNativeSessionForWrite } from "../src/pi/session-catalog.js";
import { ProviderStore, type ProviderInput } from "../src/providers/store.js";
import { TokenStore } from "../src/security/tokens.js";
import { TurnStore, type TurnRecord } from "../src/server/turn-store.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { rule, signal, withDirectory } from "./fixtures/history-stress.js";
import * as storage from "../src/util/json-file.js";

rule("restart reconciles only active turns and preserves the first durable terminal state", random => withDirectory(async root => {
  const active = ["queued", "running", "waiting_approval", "waiting_input"];
  const terminal = ["completed", "failed", "interrupted", "canceled", "uncertain"];
  const now = new Date(1_700_000_000_000 + random.int(0, 1_000_000));
  const turns = [...active, ...terminal, random.pick(active)].map((status, index): TurnRecord => ({
    id: `turn-${index}`, sessionId: `s-${random.int(0, 3)}`, status,
    createdAt: new Date(now.getTime() - random.int(1000, 86400)).toISOString(),
    settledAt: active.includes(status) ? null : new Date(now.getTime() - 10).toISOString(),
    eventPending: random.int(0, 1) === 0
  }));
  const save = new TurnStore(root);
  await Promise.all(turns.map(turn => save.upsert(turn)));
  const expected = turns.map(turn => active.includes(turn.status)
    ? { ...turn, status: "uncertain", eventPending: false, settledReason: "agent_restarted_unconfirmed", settledAt: now.toISOString() }
    : turn.status === "uncertain" ? { ...turn, eventPending: false } : turn);
  expect(await new TurnStore(root).reconcileAfterRestart(now)).toEqual(expected);
  expect(await new TurnStore(root).reconcileAfterRestart(new Date(now.getTime() + 1))).toEqual(expected);
}));

rule("unacknowledged terminal, branch and delete deliveries survive disk rotation and restart", random => withDirectory(async root => {
  const journal = new EventJournal(root, random.int(1, 3), 128, 1);
  await journal.load();
  const owner = `session-${random.int(1, 20)}`;
  const transition = random.pick(["turn.completed", "turn.failed", "turn.interrupted"]);
  const turn = `turn-${random.int(1, 20)}`;
  await journal.append("session", transition, {}, { sessionId: owner, turnId: turn });
  await journal.append("host", "session.created", {}, { sessionId: owner });
  await journal.append("host", "session.deleted", {}, { sessionId: owner });
  for (let count = random.int(5, 10); count > 0; count--) await journal.append("host", "unrelated", { count });
  const pending = [turn, `branch:${owner}`, `deleted:${owner}`];
  const restarted = new EventJournal(root, 1, 128, 1);
  await restarted.load(new Set(pending));
  expect(restarted.hasTransition(transition, owner, turn)).toBe(true);
  expect(restarted.hasTransition("session.created", owner)).toBe(true);
  expect(restarted.hasTransition("session.deleted", owner)).toBe(true);
  for (const key of pending) restarted.confirmTransition(key);
  await restarted.append("host", "unrelated", { count: 0 });
  const verified = new EventJournal(root, 1, 128, 1);
  await verified.load(new Set(pending));
  expect(verified.hasTransition(transition, owner, turn)).toBe(false);
  expect(verified.hasTransition("session.created", owner)).toBe(false);
  expect(verified.hasTransition("session.deleted", owner)).toBe(false);
}));

rule("a stale native scan cannot undo a rename, restore a tombstone or duplicate a repaired placeholder", random => withDirectory(async root => {
  const store = new MetaStore(root);
  const timestamp = new Date(1_700_000_000_000).toISOString();
  const path = join(root, `native-${random.int(0, 999)}.jsonl`);
  const original: SessionMeta = { id: `s-${random.index}`, title: random.text(), projectId: null, projectPath: root,
    mode: "agent", permissionMode: "ask", providerId: null, modelId: null, thinkingLevel: null, archived: false,
    revision: 1, createdAt: timestamp, updatedAt: timestamp, nativePath: path, readOnlyReason: null };
  const placeholder = { ...original, id: path, projectPath: "", readOnlyReason: "append_unverified" };
  await store.upsertSession(placeholder);
  await store.importDiscoveredSessions([original], new Set(), new Map());
  expect((await store.listSessions()).map(row => row.id)).toEqual([original.id]);
  const beforeScan = new Map([[original.id, original.title]]);
  const stale = { ...original, title: "stale scan" };
  const newTitle = `saved-${random.text()}`;
  await store.updateSession(original.id, { title: newTitle, thinkingLevel: "high" }, { incrementRevision: true });
  await store.importDiscoveredSessions([stale], new Set([original.id]), beforeScan);
  expect(await store.getSession(original.id)).toMatchObject({ title: newTitle, thinkingLevel: "high", revision: 2 });
  await store.deleteSession(original.id);
  const restarted = new MetaStore(root);
  await restarted.importDiscoveredSessions([stale], new Set([original.id]), beforeScan);
  expect(await restarted.listSessions()).toEqual([]);
  expect((await restarted.getSession(original.id))?.deletedAt).toBeTruthy();
}));

rule("native history follows the selected branch and ambiguous or replaced files stay intact", random => withDirectory(async root => {
  const catalog = new NativeSessionCatalog([root]);
  const id = `native-${random.index}`;
  const path = await catalog.createFile(root, root, id);
  const manager = await openNativeSessionForWrite(path, id);
  const messages = Array.from({ length: random.int(3, 9) }, () => random.text());
  messages[0] += "会🙂x".repeat(random.int(1_300, 2_100));
  const ids = messages.map((text, index) => manager.appendMessage({ role: "user", content: text, timestamp: index }));
  const raw = Buffer.from(messages[0]!);
  const fragments: Buffer[] = [];
  for (let offset = 0; offset < raw.length;) {
    const length = random.int(1, 2900);
    const chunk = await catalog.historyTextChunk(path, id, ids[0]!, offset, length);
    const bytes = Buffer.from(chunk.dataBase64, "base64");
    expect(chunk.totalBytes).toBe(raw.length); expect(bytes.length).toBe(Math.min(raw.length - offset, length));
    fragments.push(bytes); offset += bytes.length;
  }
  expect(Buffer.concat(fragments).equals(raw)).toBe(true);
  const cut = random.int(0, ids.length - 2);
  const child = await catalog.branch(path, ids[cut]!, id, random.text(), `child-${random.index}`);
  const childItems = (await catalog.history(child)).filter(entry => entry.type === "message");
  expect(childItems.map(entry => entry.id)).toEqual(ids.slice(0, cut + 1));
  expect((await catalog.history(path)).filter(entry => entry.type === "message").map(entry => entry.id)).toEqual(ids);

  const oldVersion = (await catalog.deletionVersion(path, id))!;
  const writer = SessionManager.open(path);
  writer.appendMessage({ role: "user", content: random.text(), timestamp: messages.length });
  const saved = await readFile(path);
  expect(() => manager.appendMessage({ role: "user", content: "outdated", timestamp: 1 })).toThrow(/external_write_conflict/);
  await expect(catalog.deleteFile(path, id, oldVersion)).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
  expect(await readFile(path)).toEqual(saved);
  const moved = join(root, "moved.jsonl"), duplicate = join(root, "copy.jsonl");
  await rename(path, moved); await copyFile(moved, duplicate);
  await expect(catalog.uniquePath(id, (await catalog.scan()).filter(row => row.id === id)))
    .rejects.toMatchObject({ code: "CONFLICT" });
  await rm(duplicate);
  expect(await catalog.uniquePath(id, (await catalog.scan()).filter(row => row.id === id))).toBe(moved);
  await appendFile(moved, '{"type":"message"');
  const damaged = await readFile(moved);
  expect(await catalog.historyForAttach(moved, id)).toMatchObject({ readOnlyReason: "append_unverified" });
  await expect(openNativeSessionForWrite(moved, id)).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
  expect(await readFile(moved)).toEqual(damaged);
}));

rule("only the intended provider changes and transient model keys never enter stored metadata", random => withDirectory(async root => {
  const store = new ProviderStore(root);
  const tokens = [`fixture-a-${random.int(0, 1_000_000)}`, `fixture-b-${random.int(0, 1_000_000)}`];
  const input = (index: number): ProviderInput => ({ name: `P${index}`, vendorKey: `provider-${index}`, type: "openai_compatible",
    protocol: random.pick(["openai-responses", "anthropic-messages", "google-generative-ai"]),
    baseUrl: "http://127.0.0.1:8080/v1", authKind: "api_key", apiKey: tokens[index]!, models: [] });
  const configs = [input(0), input(1)];
  const [first, second] = await Promise.all(configs.map(config => store.create(config)));
  const before = await store.list();
  await expect(store.update(second!.id, { ...configs[1]!, vendorKey: configs[0]!.vendorKey }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect(await store.list()).toEqual(before);
  const name = random.text();
  await store.update(second!.id, { ...configs[1]!, name });
  const reopened = await new ProviderStore(root).list();
  expect(reopened.find(provider => provider.id === first!.id)).toEqual(first);
  expect(reopened.find(provider => provider.id === second!.id)).toMatchObject({ name, isDefault: false, keyStorage: "client" });
  const file = await readFile(join(root, "providers", "providers.json"), "utf8");
  for (const token of tokens) expect(file).not.toContain(token);
  expect(await store.delete(second!.id)).toBe(true);
  await expect(store.delete(second!.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await store.list()).toEqual([first]);
}));

rule("rotation, restart and repeated revocation affect only the selected device", random => withDirectory(async root => {
  let store = new TokenStore(root);
  const start = new Date(1_700_000_000_000 + random.int(0, 1_000_000));
  const devices = [];
  for (let index = 0; index < 2; index++) {
    const pairing = await store.createPairingToken(60, start);
    devices.push(await store.pair(pairing.token, `phone-${index}`, start));
  }
  const selected = random.int(0, 1);
  const device = devices[selected]!, other = devices[1 - selected]!;
  const rotated = await store.rotate(device.deviceId, `rotation-${random.index}`, start);
  expect(await store.rotate(device.deviceId, `rotation-${random.index}`, start)).toEqual(rotated);
  const clock = new Date(start.getTime() + random.int(0, 290_000));
  try {
    expect((await store.authenticate(device.deviceToken, clock)).deviceId).toBe(device.deviceId);
    expect((await store.authenticate(rotated.deviceToken, clock)).deviceId).toBe(device.deviceId);
    const confirmed = random.index % 2 === 0;
    if (confirmed) await store.confirmRotation(device.deviceId, rotated.rotationId);
    await store.waitForWrites(); store = new TokenStore(root); await store.recoverUnconfirmedRotations();
    const valid = confirmed ? rotated.deviceToken : device.deviceToken;
    await expect(store.authenticate(confirmed ? device.deviceToken : rotated.deviceToken, clock)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await store.authenticate(valid, clock)).deviceId).toBe(device.deviceId);
    expect(await store.revoke(device.deviceId, clock)).toBe(true);
    expect(await store.revoke(device.deviceId, clock)).toBe(false);
    await expect(store.authenticate(valid, clock)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await store.authenticate(other.deviceToken, clock)).deviceId).toBe(other.deviceId);
  } finally { await store.waitForWrites(); }
}));

rule("extension recovery preserves the previous completion and ignores late writes from older attempts", random => withDirectory(async root => {
  const store = new ExtensionSnapshotStore(root);
  const date = new Date(1_700_000_000_000 + random.int(1, 10000)).toISOString();
  const sessionId = `session-${random.index}`;
  const entry = (id: string, phase: ExtensionSnapshot["phase"], revision: number): ExtensionSnapshot => ({
    id, hostId: "host", sessionId, turnId: id, configRevision: "config", revision, startedAt: date,
    completedAt: phase === "loading" ? null : date, phase, diagnostics: [], entries: []
  });
  const revision = random.int(2, 50);
  const completed = entry("previous", random.pick(["ready", "failed"]), revision);
  await store.put(entry("previous", "loading", 1)); await store.put(completed);
  const next = entry("next", "loading", 1); await store.put(next);
  expect(await store.put(entry("previous", "ready", revision + 1))).toBeNull();
  expect(await store.put(next)).toBeNull();
  expect(await store.get(sessionId)).toEqual({ latestAttempt: next, previousCompleted: completed });
  const reopened = new ExtensionSnapshotStore(root);
  await reopened.recover(new Set([sessionId]));
  const pair = await reopened.get(sessionId);
  expect(pair.previousCompleted).toEqual(completed);
  expect(pair.latestAttempt).toMatchObject({ id: next.id, phase: "failed", revision: 2, diagnostics: [expect.objectContaining({ code: "AGENT_RESTARTED" })] });
  await reopened.recover(new Set([sessionId])); expect(await reopened.get(sessionId)).toEqual(pair);
}));

rule("skill updates pin new auxiliary bytes while active turns can still read their original version", random => withDirectory(async root => {
  const directory = join(root, "source"); await mkdir(directory);
  const registry = new SkillRegistry(join(root, "data"), root);
  const main = "---\nname: sample\ndescription: fixture\n---\nFixture instructions\n";
  await writeFile(join(directory, "SKILL.md"), main);
  const source = { type: "directory", path: directory } as const;
  const firstBytes = random.text(), secondBytes = firstBytes + random.text();
  await writeFile(join(directory, "reference.txt"), firstBytes);
  const first = await registry.install(source);
  await writeFile(join(directory, "reference.txt"), secondBytes);
  const second = await registry.update(first.id, source);
  expect(second.version).not.toBe(first.version);
  expect(await registry.activeSkills()).toEqual([{ name: "sample", filePath: join(second.path, "SKILL.md") }]);
  await registry.delete(second.id);
  expect(await registry.activeSkills()).toEqual([]);
  expect(await readFile(join(first.path, "reference.txt"), "utf8")).toBe(firstBytes);
  expect(await readFile(join(second.path, "reference.txt"), "utf8")).toBe(secondBytes);
}));

rule("driver completion settles once, preserves queued order, and independent cancellation removes only its own turn", async random => {
  const running = new Map<string, ReturnType<typeof signal>>();
  const started: string[] = [];
  const fixture = await hostFixture({ appendsPrompt: true, start(request: AgentTurnRequest) {
    const finish = signal(); running.set(request.turnId, finish); started.push(request.text);
    return { turnId: request.turnId, wait: () => finish.promise, abort: async () => { finish.release(); } };
  } });
  const { service, auth, sessionId } = fixture;
  const state = (turnId: string) => service.handle("turn/get", { turnId }, auth);
  const submit = async (text: string, queue: boolean) => {
    const response = await service.handle("turn/start", { sessionId, input: { text }, ...(queue ? { admission: "queue" } : {}) }, auth) as { turn: { id: string; status: string } };
    expect(response.turn.status).toBe(queue ? "queued" : "running"); return response.turn.id;
  };
  try {
    const reservation = vi.spyOn(service["turnStore"], "upsert").mockRejectedValueOnce(new Error("fixture reservation write"));
    const retry = { sessionId, input: { text: "first" }, context: { idempotencyKey: `reserve-${random.int(0, 9999)}` } };
    try { await expect(service.handle("turn/start", retry, auth)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" }); }
    finally { reservation.mockRestore(); }
    expect(started).toEqual([]);
    const first = (await service.handle("turn/start", retry, auth) as { turn: { id: string } }).turn.id;
    const queued = [];
    for (let index = 0, length = random.int(2, 5); index < length; index++) {
      const text = `message-${index}:${random.text()}` + (index === 0 ? "🙂中".repeat(random.int(200, 600)) : "");
      queued.push({ id: await submit(text, true), text });
    }
    const attached = await service.handle("session/attach", { sessionId }, auth) as { snapshot: { queuedTurns: Array<{ id: string; text: string }> } };
    expect(attached.snapshot.queuedTurns.map(turn => turn.id)).toEqual(queued.map(turn => turn.id));
    for (const [index, turn] of attached.snapshot.queuedTurns.entries()) {
      const text = queued[index]!.text;
      if (Buffer.byteLength(text) <= 1024) expect(turn.text).toBe(text);
      else {
        expect(turn.text.endsWith("\n…")).toBe(true);
        expect(text.startsWith(turn.text.slice(0, -2))).toBe(true);
        expect(Buffer.byteLength(turn.text.slice(0, -2))).toBeLessThanOrEqual(1024);
      }
    }
    const canceled = queued.splice(random.int(0, queued.length - 1), 1)[0]!;
    await service.handle("turn/cancel", { turnId: canceled.id }, auth);
    await expect(state(canceled.id)).resolves.toMatchObject({ turn: { status: "canceled" } });
    expect(started).toEqual(["first"]);
    for (const id of [first, ...queued.map(turn => turn.id)]) {
      await vi.waitFor(() => expect(running.has(id)).toBe(true), { interval: 5, timeout: 5000 });
      running.get(id)!.release();
      await vi.waitFor(async () => expect(await state(id)).toMatchObject({ turn: { status: "completed" } }), { interval: 5, timeout: 5000 });
    }
    expect(started).toEqual(["first", ...queued.map(turn => turn.text)]);
    const terminals = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 })
      .filter(event => ["turn.completed", "turn.canceled", "turn.failed", "turn.interrupted"].includes(event.kind));
    for (const id of [first, canceled.id, ...queued.map(turn => turn.id)]) {
      expect(terminals.filter(event => event.turnId === id).map(event => event.kind))
        .toEqual([id === canceled.id ? "turn.canceled" : "turn.completed"]);
    }
  } finally {
    for (const pending of running.values()) pending.release();
    await service.shutdown(); await rm(fixture.root, { recursive: true, force: true });
  }
});

rule("oversized approval input is reviewed byte-for-byte before the matching revision is accepted", async random => {
  const running = signal();
  let active: AgentTurnRequest | undefined;
  const fixture = await hostFixture({ appendsPrompt: true, start(request) {
    active = request;
    return { turnId: request.turnId, wait: () => running.promise, abort: async () => { running.release(); } };
  } });
  const { service, sessionId, auth } = fixture;
  try {
    await service.handle("turn/start", { sessionId, input: { text: "review" } }, auth);
    const input = { description: random.text() + "裁🙂".repeat(random.int(10_000, 15_000)) };
    const expected = Buffer.from(JSON.stringify(input));
    let released = false;
    const result = active!.requestApproval!("review-fixture", input).then(decision => { released = true; return decision; });
    const approval = await vi.waitFor(async () => {
      const snapshot = await service.handle("session/attach", { sessionId }, auth) as { snapshot: { pendingApprovals: Array<{ id: string; revision: number; inputByteLength: number }> } };
      expect(snapshot.snapshot.pendingApprovals).toHaveLength(1); return snapshot.snapshot.pendingApprovals[0]!;
    }, { interval: 5, timeout: 5000 });
    expect(approval.inputByteLength).toBe(expected.length);
    expect(Buffer.byteLength(JSON.stringify(approval))).toBeLessThan(4096);
    const params = { sessionId, approvalId: approval.id, revision: approval.revision };
    await expect(service.handle("approval/read", { ...params, revision: approval.revision + 1, offset: 0 }, auth)).rejects.toMatchObject({ code: "APPROVAL_STALE" });
    const parts: Buffer[] = [];
    for (let offset = 0; offset < expected.length;) {
      const response = await service.handle("approval/read", { ...params, offset }, auth) as { dataBase64: string; totalBytes: number };
      const part = Buffer.from(response.dataBase64, "base64");
      expect(response.totalBytes).toBe(expected.length); expect(part.length).toBe(Math.min(64 * 1024, expected.length - offset));
      parts.push(part); offset += part.length;
    }
    expect(Buffer.concat(parts).equals(expected)).toBe(true);
    const decision = { approvalId: approval.id, decision: "allow-once", expectedRevision: approval.revision };
    await expect(service.handle("approval/respond", { ...decision, inputDigest: "0".repeat(64) }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const verified = { ...decision, inputDigest: createHash("sha256").update(expected).digest("hex") };
    const publication = vi.spyOn(service.journal, "append").mockRejectedValueOnce(new Error("fixture decision write"));
    try { await expect(service.handle("approval/respond", verified, auth)).rejects.toThrow("fixture decision write"); }
    finally { publication.mockRestore(); }
    expect(released).toBe(false);
    const results = await Promise.all([service.handle("approval/respond", verified, auth), service.handle("approval/respond", { ...verified, decision: "deny" }, auth)]);
    expect(results).toMatchObject([{ alreadyResolved: false }, { alreadyResolved: true }]);
    expect(await result).toBe(true);
    const decisions = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 }).filter(event => event.kind === "approval.resolved");
    expect(decisions).toHaveLength(1);
    await expect(service.handle("approval/read", { ...params, offset: 0 }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    running.release(); await service.shutdown(); await rm(fixture.root, { recursive: true, force: true });
  }
});

rule("an unconfirmed journal directory sync rolls back its sequence before later events commit", random => withDirectory(async root => {
  const journal = new EventJournal(root); await journal.load();
  const expected: string[] = [];
  for (let index = 0, length = random.int(2, 9); index < length; index++) {
    const title = `event-${index}:${random.text()}`;
    if (index === 0 || random.int(0, 2) === 0) {
      const fault = vi.spyOn(storage, "syncDirectory").mockRejectedValueOnce(new Error("fixture directory sync"));
      try { await expect(journal.append("session", "turn.failed", { title }, { sessionId: "s", turnId: title })).rejects.toThrow("fixture directory sync"); }
      finally { fault.mockRestore(); }
      expect(journal.currentCursor().sequence).toBe(expected.length);
      expect(journal.hasTransition("turn.failed", "s", title)).toBe(false);
    }
    expected.push(title);
    await journal.append("session", "turn.failed", { title }, { sessionId: "s", turnId: title });
  }
  const restarted = new EventJournal(root); await restarted.load();
  const rows = restarted.replay("session", "s", { epoch: restarted.epoch, sequence: 0 });
  expect(rows.map(event => [event.sequence, event.payload.title])).toEqual(expected.map((title, index) => [index + 1, title]));
}));

rule("bootstrap trust receipts survive stale-attempt cleanup and retain the chosen host, digest and port", random => withDirectory(async root => {
  const now = 1_700_000_000_000 + random.int(0, 100_000);
  const input = { schemaVersion: 1 as const, attemptId: `attempt-${random.index}`, hostId: `host-${random.int(0, 1000)}`,
    certificateSha256: createHash("sha256").update(random.text()).digest("hex"),
    notBefore: new Date(now).toISOString(), notAfter: new Date(now + random.int(1, 100_000)).toISOString() };
  expect(JSON.parse(directTrustLine(input).slice("PI_HOST_DIRECT_TRUST ".length))).toEqual(input);
  await writeDirectTrustFile(root, input);
  const file = join(root, ".bootstrap", "direct-trust.json");
  await removeDirectTrustFile(root, input.attemptId + "-old");
  await removeStaleDirectTrustFile(root, input.attemptId);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(input);
  await removeDirectTrustFile(root, input.attemptId);
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  const port = random.pick([1, 65535, random.int(1, 65535)]);
  const expiry = new Date(now + 4000), token = `fixture-${random.index}`;
  expect(JSON.parse(pairingTokenLine({ token, expiresAt: expiry.toISOString(), port }).slice("PI_HOST_PAIRING_TOKEN ".length)))
    .toEqual({ token, expiresAt: expiry.getTime(), port, host: "127.0.0.1" });
}));
