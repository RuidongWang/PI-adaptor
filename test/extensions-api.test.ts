import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { EventJournal } from "../src/events/journal.js";
import { HostService } from "../src/server/host-service.js";
import type { SnapshotPair } from "../src/extensions/types.js";
import * as storage from "../src/util/json-file.js";
import { hostFixture, SnapshotDriver, snapshotFor } from "./fixtures/extensions/host-fixture.js";
async function setup(driver?: SnapshotDriver) {
  const fixture = await hostFixture(driver, driver ? { enabled: true } : undefined);
  onScenarioFinished(() => rm(fixture.root, { recursive: true, force: true }));
  onScenarioFinished(() => fixture.service.shutdown());
  return fixture;
}
describe("extensions API", () => {
  it("enforces authenticated read-only extension queries and sanitized errors", async () => {
    await checkScenarios(authenticatedReads, malformedQueries, missingAndCorruptHistory);
  });

  async function authenticatedReads() {
    const { service, auth, sessionId } = await setup();
    expect((await service.initialize({ protocolVersion: "2.0.0" })).capabilities).toMatchObject({ extensionInventory: true, sessionExtensions: true, extensionManagement: false, extensionUI: false });
    await expect(service.initialize({ protocolVersion: "1.0" })).rejects.toMatchObject({ code: "PROTOCOL_MISMATCH" });
    await expect(service.handle("extension/list", {}, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const before = await service.meta.getSession(sessionId), cursor = service.journal.currentCursor();
    expect(await service.handle("extension/list", {}, auth)).toMatchObject({ userLoadingEnabled: false, entries: [] });
    expect(await service.handle("session/extensions", { sessionId }, auth)).toMatchObject({ runningTurnId: null, latestAttempt: null, previousCompleted: null });
    expect(await service.meta.getSession(sessionId)).toEqual(before); expect(service.journal.currentCursor()).toEqual(cursor);
  }

  async function malformedQueries() {
    const { service, auth } = await setup();
    for (const [method, params] of [
      ["extension/list", { cwd: "/tmp" }],
      ["session/extensions", {}],
      ["session/extensions", { sessionId: 1 }],
      ["session/extensions", { sessionId: "s", context: {} }]
    ] as const) {
      await expect.soft(service.handle(method, params, auth), `${method} ${JSON.stringify(params)}`)
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  }

  async function missingAndCorruptHistory() {
    const { service, auth, sessionId } = await setup();
    await expect(service.handle("session/extensions", { sessionId: "absent" }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await writeFile(service.extensionSnapshots.path(sessionId), "{apiKey=supersecret");
    await expect(service.handle("session/extensions", { sessionId }, auth)).rejects.toMatchObject({ code: "INTERNAL", message: "Extension snapshot is unreadable or corrupt." });
  }

  it("serializes round snapshots and ignores callbacks after cleanup", async () => {
    await checkScenarios(snapshotOrdering, queuedRoundCleanup);
  });

  async function snapshotOrdering() {
    const driver = new SnapshotDriver();
    const { service, auth, sessionId } = await setup(driver);
    for (let n = 0; n < 2; n += 1) {
      await service.handle("turn/start", { sessionId, input: { text: "fixture" } }, auth);
      await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0));
    }
    const result = await service.handle("session/extensions", { sessionId }, auth) as SnapshotPair;
    expect(result.latestAttempt?.turnId).toBe(driver.requests[1]!.turnId); expect(result.previousCompleted?.turnId).toBe(driver.requests[0]!.turnId);
    driver.requests[0]!.onEvent({ kind: "item.delta", payload: { itemId: "late", delta: "ignored" } });
    expect(service["turnEventChains"].has(driver.requests[0]!.turnId)).toBe(false);
    await driver.requests[0]!.extensions!.publish(snapshotFor(driver.requests[0]!, "failed", 99));
    expect(await service.extensionSnapshots.get(sessionId)).toEqual(result.latestAttempt ? { latestAttempt: result.latestAttempt, previousCompleted: result.previousCompleted } : null);
    const events = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 });
    const extensionEvents = events.filter(event => event.kind === "session.extensions.updated"); expect(extensionEvents).toHaveLength(4);
    expect(extensionEvents[0]!.payload).toMatchObject({ phase: "loading", revision: 1 }); expect(extensionEvents[0]!.payload).not.toHaveProperty("snapshot");
    expect(events.map(event => event.sequence)).toEqual(events.map(event => event.sequence).sort((a, b) => a! - b!));
    expect(events.findIndex(event => event.kind === "session.extensions.updated")).toBeLessThan(events.findIndex(event => event.kind === "turn.completed"));
  }

  async function queuedRoundCleanup() {
    const driver = new SnapshotDriver(true), { service, auth, sessionId } = await setup(driver);
    await service.handle("turn/start", { sessionId, input: { text: "one" } }, auth);
    await vi.waitFor(() => expect(service["turns"].get(driver.requests[0]!.turnId)?.status).toBe("completed"));
    await service.handle("turn/start", { sessionId, admission: "queue", input: { text: "two" } }, auth);
    expect(driver.requests).toHaveLength(1);
    driver.release[0]!(); await vi.waitFor(() => expect(driver.requests).toHaveLength(2), { timeout: 5_000 });
    driver.release[1]!(); await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0), { timeout: 5_000 });
  }

  it("recovers extension results according to the project deletion commit boundary", async () => {
    await checkScenarios(restartRecovery, failedProjectDeletion, uncertainSync, resumeCommittedCleanup);
  });

  async function restartRecovery() {
    const { service, auth, sessionId, projectId, config } = await setup();
    const now = new Date().toISOString();
    await service.extensionSnapshots.put({ id: "incomplete", hostId: service.hostId, sessionId, turnId: "old", configRevision: "old-config", revision: 1, startedAt: now, completedAt: null, phase: "loading", entries: [], diagnostics: [] });
    const restarted = new HostService(config, new DeterministicAgentDriver()); await restarted.init();
    onScenarioFinished(() => restarted.shutdown());
    expect((await restarted.extensionSnapshots.get(sessionId)).latestAttempt).toMatchObject({ phase: "failed", configRevision: "old-config" });
    await restarted.handle("session/delete", { sessionId, confirmSessionId: sessionId }, auth);
    expect((await restarted.extensionSnapshots.get(sessionId)).latestAttempt).toBeNull();
    const next = await restarted.handle("session/create", { projectId }, auth) as { session: { id: string } };
    await restarted.extensionSnapshots.put({ id: "done", hostId: restarted.hostId, sessionId: next.session.id, turnId: "t", configRevision: "old-config", revision: 1, startedAt: now, completedAt: now, phase: "ready", entries: [], diagnostics: [] });
    await restarted.handle("project/delete", { projectId, confirmProjectId: projectId }, auth);
    expect((await restarted.extensionSnapshots.get(next.session.id)).latestAttempt).toBeNull();
  }

  async function failedProjectDeletion() {
    const { service, auth, sessionId, projectId } = await setup();
    const now = new Date().toISOString();
    await service.extensionSnapshots.put({ id: "original", hostId: service.hostId, sessionId, turnId: "original", configRevision: "fixture", revision: 1, startedAt: now, completedAt: now, phase: "ready", entries: [], diagnostics: [] });
    const path = service.extensionSnapshots.path(sessionId);
    const original = await readFile(path, "utf8");
    const save = vi.spyOn(storage, "writeJsonFileAtomic").mockRejectedValueOnce(new Error("fixture catalog write failed before rename"));
    try {
      await expect(service.handle("project/delete", { projectId, confirmProjectId: projectId }, auth)).rejects.toThrow("fixture catalog write failed");
    } finally { save.mockRestore(); }
    expect(await service.meta.getProject(projectId)).toMatchObject({ id: projectId });
    expect(await service.handle("session/extensions", { sessionId }, auth)).toMatchObject({ latestAttempt: { id: "original" } });
    expect(await readFile(path, "utf8")).toBe(original);
  }

  async function uncertainSync() {
    const { service, auth, config, sessionId, projectId } = await setup();
    const now = new Date().toISOString();
    await service.extensionSnapshots.put({ id: "original", hostId: service.hostId, sessionId, turnId: "original", configRevision: "fixture", revision: 1, startedAt: now, completedAt: now, phase: "ready", entries: [], diagnostics: [] });
    const params = { projectId, confirmProjectId: projectId, context: { requestId: "request", idempotencyKey: "remove" } };
    const catalog = join(config.dataDir, "meta", "catalog.json");
    const save = storage.writeJsonFileAtomic;
    const writing = vi.spyOn(storage, "writeJsonFileAtomic").mockImplementation(async (path, value, mode) => {
      await save(path, value, mode);
      if (path === catalog) throw new storage.JsonCommitUncertainError(path, new Error("fixture sync failure"));
    });
    try {
      await expect(service.handle("project/delete", params, auth)).rejects.toBeInstanceOf(storage.JsonCommitUncertainError);
    } finally { writing.mockRestore(); }
    expect(await readFile(service.extensionSnapshots.path(sessionId), "utf8")).toContain("original");
    const syncing = vi.spyOn(storage, "syncDirectory").mockRejectedValueOnce(new Error("fixture resync failure"));
    try {
      await expect(service.handle("project/delete", params, auth)).rejects.toThrow("fixture resync failure");
      expect(await readFile(service.extensionSnapshots.path(sessionId), "utf8")).toContain("original");
    } finally { syncing.mockRestore(); }
    const receipt = { deleted: true, projectId };
    await expect(service.handle("project/delete", params, auth)).resolves.toEqual(receipt);
    await expect(service.handle("project/delete", params, auth)).resolves.toEqual(receipt);
    await expect(service.handle("session/extensions", { sessionId }, auth)).resolves.toMatchObject({ latestAttempt: null, previousCompleted: null });
    await expect(readFile(service.extensionSnapshots.path(sessionId))).rejects.toMatchObject({ code: "ENOENT" });
  }

  async function resumeCommittedCleanup() {
    const { service, auth, config, sessionId, projectId } = await setup();
    const extra = await service.handle("session/create", { projectId }, auth) as { session: { id: string } };
    const now = new Date().toISOString();
    const snapshot = { id: "old", hostId: service.hostId, sessionId, turnId: "old", configRevision: "fixture", revision: 1, startedAt: now, completedAt: now, phase: "ready" as const, entries: [], diagnostics: [] };
    await service.extensionSnapshots.put(snapshot);
    await service.extensionSnapshots.put({ ...snapshot, sessionId: extra.session.id });
    const params = { projectId, confirmProjectId: projectId, context: { requestId: "request", idempotencyKey: "remove" } };
    const deletion = vi.spyOn(service.extensionSnapshots, "delete").mockRejectedValueOnce(new Error("fixture cleanup failed"));
    try {
      await expect(service.handle("project/delete", params, auth)).rejects.toThrow("fixture cleanup failed");
    } finally { deletion.mockRestore(); }
    await expect(service.meta.getProject(projectId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.handle("session/extensions", { sessionId }, auth)).resolves.toMatchObject({ latestAttempt: null, previousCompleted: null });
    await service.extensionSnapshots.put({ ...snapshot, id: "new", turnId: "new" });
    await service.shutdown();
    const restarted = new HostService(config, new DeterministicAgentDriver());
    try {
      await restarted.init();
      expect(await restarted.meta.pendingProjectDeletions()).toEqual([]);
      await expect(readFile(restarted.extensionSnapshots.path(extra.session.id))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(restarted.handle("session/extensions", { sessionId }, auth)).resolves.toMatchObject({ latestAttempt: { id: "new" }, previousCompleted: null });
      await expect(restarted.handle("project/delete", params, auth)).resolves.toEqual({ deleted: true, projectId });
    } finally { await restarted.shutdown(); }
  }

  it("isolates extension snapshots during branch and concurrent deletion", async () => {
    await checkScenarios(branchIsolation, concurrentDeletion);
  });

  async function branchIsolation() {
    const { service, auth, sessionId } = await setup(new SnapshotDriver());
    await service.handle("turn/start", { sessionId, input: { text: "branch fixture" } }, auth);
    await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0));
    expect((await service.extensionSnapshots.get(sessionId)).latestAttempt?.phase).toBe("ready");
    const session = (await service.meta.getSession(sessionId))!;
    const item = (await service.catalog.history(session.nativePath!)).find(entry => entry.type === "message")!;
    const branched = await service.handle("session/branch", { sessionId, fromItemId: item.id }, auth) as { session: { id: string } };
    expect(branched.session.id).not.toBe(sessionId);
    expect(await service.handle("session/extensions", { sessionId: branched.session.id }, auth)).toMatchObject({ latestAttempt: null, previousCompleted: null });
  }

  async function concurrentDeletion() {
    const driver = new SnapshotDriver();
    const { service, auth, sessionId } = await setup(driver);
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = service.extensionSnapshots.delete.bind(service.extensionSnapshots);
    vi.spyOn(service.extensionSnapshots, "delete").mockImplementation(async id => { entered = true; await gate; await original(id); });
    const deletion = service.handle("session/delete", { sessionId, confirmSessionId: sessionId }, auth);
    await vi.waitFor(() => expect(entered).toBe(true));
    const start = expect(service.handle("turn/start", { sessionId, input: { text: "late" } }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
    release(); await deletion; await start;
    expect(driver.requests).toHaveLength(0);
    expect((await service.extensionSnapshots.get(sessionId)).latestAttempt).toBeNull();
  }

  it("releases execution slots and waits for cleanup before shutdown", async () => {
    await checkScenarios(gracefulShutdown, failedDriverConstruction);
  });

  async function gracefulShutdown() {
    const driver = new SnapshotDriver(true), { service, auth, sessionId } = await setup(driver);
    let releaseEvent!: () => void;
    const eventGate = new Promise<void>(resolve => { releaseEvent = resolve; });
    let entered = false;
    const append = service.journal.append.bind(service.journal);
    vi.spyOn(service.journal, "append").mockImplementation(async (...args) => {
      if (args[1] === "turn.completed") {
        entered = true;
        await eventGate;
      }
      return append(...args);
    });
    await service.handle("turn/start", { sessionId, input: { text: "cleanup" } }, auth);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      let stopped = false;
      const stopping = service.shutdown().then(() => { stopped = true; });
      await expect(service.handle("turn/start", { sessionId, input: { text: "after shutdown" } }, auth)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      expect(stopped).toBe(false);
      releaseEvent();
      await stopping;
    } finally {
      releaseEvent();
      await service.shutdown();
      vi.restoreAllMocks();
    }
    expect(service["executingDrivers"].size).toBe(0);
    expect(service["turns"].get(driver.requests[0]!.turnId)?.handle).toBeUndefined();
    expect(service["turnEventChains"].size).toBe(0);
  }

  async function failedDriverConstruction() {
    class FailingStartDriver extends SnapshotDriver {
      failed = false;
      override start(request: Parameters<SnapshotDriver["start"]>[0]) {
        if (!this.failed) { this.failed = true; throw new Error("injected driver start failure"); }
        return super.start(request);
      }
    }
    const { service, auth, sessionId } = await setup(new FailingStartDriver());
    await expect(service.handle("turn/start", { sessionId, input: { text: "fail" } }, auth)).rejects.toThrow("injected driver start failure");
    expect(service["executingDrivers"].size).toBe(0);
    await service.handle("turn/start", { sessionId, input: { text: "retry" } }, auth);
    await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0));
    expect((await service.extensionSnapshots.get(sessionId)).latestAttempt?.phase).toBe("ready");
  }
});

describe("host committed results", () => {
  it("returns snapshots for project edits and replays each session rename with its original revision", async () => {
    const { service, auth, config, sessionId, projectId } = await setup();
    const firstParams = { projectId, label: "Alpha", context: { requestId: "first", idempotencyKey: "first" } };
    const firstProject = await service.handle("project/update", firstParams, auth) as { project: { label: string } };
    await service.handle("project/update", { projectId, label: "Beta" }, auth);
    expect(firstProject.project.label).toBe("Alpha");
    const prior = await service.handle("project/update", firstParams, auth) as typeof firstProject;
    expect(prior.project.label).toBe("Alpha");
    prior.project.label = "caller mutation";
    await expect(service.handle("project/update", firstParams, auth)).resolves.toEqual(firstProject);

    const after = service.journal.currentCursor();
    const alpha = await service.handle("session/rename", { sessionId, title: "Alpha" }, auth);
    const beta = await service.handle("session/rename", { sessionId, title: "Beta" }, auth);
    expect(alpha).toMatchObject({ session: { title: "Alpha", revision: 2 } });
    expect(beta).toMatchObject({ session: { title: "Beta", revision: 3 } });
    const replay = service.journal.replay("host", undefined, after);
    expect(replay).toMatchObject([
      { kind: "session.changed", payload: { session: { title: "Alpha", revision: 2 } } },
      { kind: "session.changed", payload: { session: { title: "Beta", revision: 3 } } }
    ]);
    const reopened = new EventJournal(config.dataDir);
    await reopened.load();
    expect(reopened.replay("host", undefined, { ...after, epoch: reopened.epoch })).toEqual(replay);
  });

  it("rejects a future subscription cursor and accepts the current journal head", async () => {
    const { service, auth } = await setup();
    const current = service.journal.currentCursor();
    for (const sequence of [current.sequence + 1, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(service.handle("events/subscribe", { scope: "host", after: { ...current, sequence } }, auth))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    }
    await expect(service.handle("events/subscribe", { scope: "host", after: current }, auth))
      .resolves.toMatchObject({ starting: current, replayComplete: true, replay: [] });
  });

  it("revalidates attachment contents before acknowledging a keyed completion retry", async () => {
    const { service, auth, config, sessionId } = await setup();
    const bytes = Buffer.from("fixture image");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const record = await service.blobs.create({ sessionId, sha256, byteLength: bytes.length, fileName: "fixture.png", mimeType: "image/png" });
    await service.blobs.appendChunk(record.id, 0, bytes.toString("base64"));
    const params = { attachmentId: record.id, sha256, context: { requestId: "first", idempotencyKey: "complete" } };
    const first = await service.handle("attachment/complete", params, auth);
    await expect(service.handle("attachment/complete", params, auth)).resolves.toEqual(first);
    const path = join(config.dataDir, "media", "blobs", sha256);
    const corrupted = Buffer.from(bytes);
    corrupted[0] = corrupted[0]! ^ 1;
    await writeFile(path, corrupted);
    await expect(service.handle("attachment/complete", { attachmentId: record.id, sha256 }, auth)).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });
    await expect(service.handle("attachment/complete", params, auth)).rejects.toMatchObject({ code: "CONFLICT" });
    await writeFile(path, bytes);
    await expect(service.handle("attachment/complete", params, auth)).resolves.toEqual(first);
  });
});
