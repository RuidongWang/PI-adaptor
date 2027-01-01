import { createHash } from "node:crypto";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { EventJournal } from "../src/events/journal.js";
import { BlobStore } from "../src/media/blob-store.js";
import { openNativeSessionForWrite } from "../src/pi/session-catalog.js";
import { TokenStore } from "../src/security/tokens.js";
import { HostService } from "../src/server/host-service.js";
import { HostState } from "../src/server/host-state.js";
import { IdempotencyStore } from "../src/server/idempotency.js";
import { TokenUsage } from "../src/server/token-usage.js";
import { TurnStore } from "../src/server/turn-store.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { Workspace } from "../src/workspace/service.js";
import { draft, teamPlan } from "../src/workspace/state.js";
import { HOST_WORKSPACE_OWNER, SpaceStore, scopeKey } from "../src/workspace/store.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";
import { withHostState } from "./fixtures/host-state.js";
import { makeTempDirectory } from "./fixtures/scenarios.js";

describe("Phase 1 Track 1A: performance, persistence & workspace scheduler optimizations", () => {
  it("shares one HostState across IdempotencyStore, TurnStore and SpaceStore without premature close", async () => {
    const root = await makeTempDirectory("pi-phase1-shared-state-");
    const shared = new HostState(root);
    const idempotency = new IdempotencyStore(shared);
    const turns = new TurnStore(shared);
    const spaces = new SpaceStore(shared, async () => {});
    try {
      spaces.open();
      await idempotency.run("k1", "turn/start", "d1", async proof => {
        await turns.upsert(
          { id: "t1", sessionId: "s1", status: "running", createdAt: new Date().toISOString(), settledAt: null },
          { proof, result: { turn: { id: "t1", sessionId: "s1" } } }
        );
        return { turn: { id: "t1", sessionId: "s1" } };
      }, "owner");
      const scope = { owner: "owner", projectId: "p1" };
      const board = spaces.read(scope);
      spaces.commit(scope, board, { key: "r1", digest: "dig1" });

      // Closing individual stores must not close the shared HostState connection.
      spaces.close();
      expect(await turns.all()).toHaveLength(1);
      expect(await idempotency.lookupTurn("owner", "s1", "k1")).toBe("t1");
      turns.close();
      idempotency.close();
      expect(await idempotency.lookupTurn("owner", "s1", "k1")).toBe("t1");
    } finally {
      shared.close();
    }
  });

  it("configures TokenUsage SQLite with WAL mode", async () => {
    const root = await makeTempDirectory("pi-phase1-token-usage-wal-");
    const usage = new TokenUsage(root);
    try {
      usage.recordBots("owner", { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 8 });
    } finally {
      usage.close();
    }
    const db = new DatabaseSync(join(root, "meta", "token-usage.sqlite"));
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");
    } finally {
      db.close();
    }
  });

  it("caches TokenStore and BlobStore index reads via CachedJsonDocument and prunes expired tombstones", async () => {
    const root = await makeTempDirectory("pi-phase1-cached-stores-");
    const tokens = new TokenStore(root);
    const pair = await tokens.createPairingToken(60);
    const paired = await tokens.pair(pair.token, "iPhone");
    expect((await tokens.listDevices()).map(d => d.deviceId)).toEqual([paired.deviceId]);
    // External file tamper is ignored while cached in memory, proving listDevices serves from cache.
    await writeFile(join(root, "meta", "tokens.json"), JSON.stringify({ version: 1, devices: [], pairing: [] }));
    expect((await tokens.listDevices()).map(d => d.deviceId)).toEqual([paired.deviceId]);

    const blobs = new BlobStore(root);
    await blobs.init();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x0b]);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const now = new Date();
    const created = await blobs.create({
      sessionId: "s1", fileName: "a.png", mimeType: "image/png", byteLength: bytes.length, sha256: digest
    }, now);
    // Overwriting index.json on disk does not affect cached appendChunk or read calls.
    const indexPath = join(root, "media", "index.json");
    await writeFile(indexPath, JSON.stringify({ version: 1, attachments: [] }));
    expect(await blobs.appendChunk(created.id, 0, bytes.toString("base64"))).toBe(bytes.length);
    await blobs.complete(created.id, digest);

    await writeFile(indexPath, JSON.stringify({ version: 1, attachments: [] }));
    expect((await blobs.read(created.id, 0, bytes.length)).dataBase64).toBe(bytes.toString("base64"));

    // Also create an expired uploading attachment that becomes a failed tombstone.
    const failing = await blobs.create({
      sessionId: "s1", fileName: "b.png", mimeType: "image/png", byteLength: 3, sha256: "1".repeat(64)
    }, now);
    const later = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    expect(await blobs.expireUploads(later)).toBe(1);
    expect(await blobs.gc(new Set(), later)).toBe(1);

    // Both the deleted ready attachment and expired failed upload tombstones are pruned once blobs are gone.
    const afterIndex = JSON.parse(await readFile(indexPath, "utf8")) as { attachments: Array<{ id: string }> };
    expect(afterIndex.attachments.some(a => a.id === created.id)).toBe(false);
    expect(afterIndex.attachments.some(a => a.id === failing.id)).toBe(false);
  });

  it("reclaims unreferenced SkillRegistry version directories only after the grace window", async () => {
    const root = await makeTempDirectory("pi-phase1-skill-gc-");
    const source = join(root, "source");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "SKILL.md"), "---\nname: demo\ndescription: v1\n---\n# v1\n");
    const registry = new SkillRegistry(join(root, "data"), root, true);
    const first = await registry.install({ type: "directory", path: source });
    await writeFile(join(source, "SKILL.md"), "---\nname: demo\ndescription: v2\n---\n# v2\n");
    const second = await registry.update(first.id, { type: "directory", path: source });

    const orphanedClone = join(root, "data", "skills", "versions", ".clone-stale");
    await mkdir(orphanedClone, { recursive: true });

    // Within grace window: nothing is removed.
    const now = new Date();
    expect(await registry.gcVersions(now, 24 * 60 * 60 * 1000)).toBe(0);
    await expect(stat(first.path)).resolves.toBeTruthy();

    // Past grace window: old unreferenced version and stale clone are removed, active version kept.
    const oldTime = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    await utimes(first.path, oldTime, oldTime);
    await utimes(orphanedClone, oldTime, oldTime);
    expect(await registry.gcVersions(now, 24 * 60 * 60 * 1000)).toBe(2);
    await expect(stat(first.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(orphanedClone)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(second.path)).resolves.toBeTruthy();
  });

  it("prunes expired idempotency keys and old space_receipts past retention", async () => {
    const root = await makeTempDirectory("pi-phase1-retention-");
    const shared = new HostState(root);
    const idempotency = new IdempotencyStore(shared);
    const spaces = new SpaceStore(shared, async () => {});
    try {
      spaces.open();
      const t0 = new Date("2026-01-01T00:00:00Z");
      await idempotency.run("old-key", "turn/start", "d1", async () => ({ ok: 1 }), "owner", t0);
      // Trigger archival of old-key into `expired` table after >24h.
      const t1 = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
      await idempotency.run("new-key", "turn/start", "d2", async () => ({ ok: 2 }), "owner", t1);
      // Within 7 days, old-key stays expired and rejected.
      expect(idempotency.pruneExpired(new Date(t1.getTime() + 2 * 24 * 60 * 60 * 1000))).toBe(0);
      await expect(idempotency.run("old-key", "turn/start", "d1", async () => ({ ok: 3 }), "owner", t1))
        .rejects.toMatchObject({ code: "CONFLICT" });
      // Past 7 days, expired row is pruned.
      expect(idempotency.pruneExpired(new Date(t1.getTime() + 8 * 24 * 60 * 60 * 1000))).toBe(1);

      const scope = { owner: "owner", projectId: "p1" };
      spaces.commit(scope, spaces.read(scope), { key: "sr1", digest: "dig" });
      expect(spaces.pruneReceipts(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000))).toBe(0);
      expect(spaces.pruneReceipts(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))).toBe(1);
    } finally {
      spaces.close();
      shared.close();
    }
  });

  it("prevents ephemeral delta floods from evicting durable lifecycle events in EventJournal and cleans dropped watermarks", async () => {
    const root = await makeTempDirectory("pi-phase1-journal-retention-");
    const journal = new EventJournal(root, 4);
    try {
      await journal.load();
      const start = journal.currentCursor();
      const created = await journal.append("host", "session.created", { id: "s1" }, { sessionId: "s1" });
      const turnStarted = await journal.append("session", "turn.started", { id: "t1" }, { sessionId: "s1", turnId: "t1" });
      // Flood more ephemeral deltas than maxEvents on session s2.
      for (let i = 0; i < 12; i++) {
        await journal.append("session", "item.delta", { i }, { sessionId: "s2", turnId: "t2" });
      }
      const completed = await journal.append("session", "turn.completed", { id: "t1" }, { sessionId: "s1", turnId: "t1" });
      const hostChanged = await journal.append("host", "host.changed", { entities: ["projects"] });

      // Durable lifecycle events on host and s1 survive the ephemeral delta flood on s2.
      expect(journal.replay("host", undefined, start)).toEqual([created, hostChanged]);
      expect(journal.replay("session", "s1", start)).toEqual([turnStarted, completed]);
      // s2's cursor before its evicted deltas still throws CURSOR_EXPIRED.
      expect(() => journal.replay("session", "s2", start)).toThrowError(expect.objectContaining({ code: "CURSOR_EXPIRED" }));

      // Forgetting s2 clears its droppedSessionSequence entry.
      journal.forgetSession("s2");
      expect(() => journal.replay("session", "s2", start)).not.toThrow();

      // Explicit close + reopen works cleanly.
      await journal.close();
      const afterClose = await journal.append("host", "host.changed", { entities: ["providers"] });
      expect(afterClose.sequence).toBe(hostChanged.sequence! + 1);
    } finally {
      await journal.close();
    }
  });

  it("avoids full catalog.scan on session/branch and caches attachment references in HostService maintenance", async () => {
    const { config, project } = await projectFixture("pi-phase1-host-");
    const service = new HostService(config, new DeterministicAgentDriver());
    try {
      await service.init();
      const auth = await pairOwner(service);
      const { session } = await service.handle("session/create", { title: "Main" }, auth) as { session: { id: string } };
      const nativePath = await service.catalog.createFile(project, config.sessionRoots[0]!, session.id);
      await service.meta.updateSession(session.id, { nativePath });
      const { entryId } = await service.catalog.appendUserMessage(nativePath, "hello");

      const scanSpy = vi.spyOn(service.catalog, "scan");
      const branched = await service.handle("session/branch", {
        sessionId: session.id, fromItemId: entryId, title: "Child", context: { idempotencyKey: "branch-no-scan" }
      }, auth) as { session: { id: string; title: string } };
      expect(branched.session.title).toBe("Child");
      expect(scanSpy).not.toHaveBeenCalled();
      scanSpy.mockRestore();

      // First maintenance reads the native sessions; second maintenance hits per-session stat cache.
      const readMaintSpy = vi.spyOn(service.catalog, "allEntriesForMaintenance");
      await service.runMaintenance();
      const firstCalls = readMaintSpy.mock.calls.length;
      expect(firstCalls).toBe(2);
      await service.runMaintenance();
      expect(readMaintSpy.mock.calls.length).toBe(firstCalls);

      // Appending to the session invalidates only that session's maintenance cache entry.
      await service.catalog.appendUserMessage(nativePath, "second message", Date.now(), session.id);
      await service.runMaintenance();
      expect(readMaintSpy.mock.calls.length).toBe(firstCalls + 1);
      readMaintSpy.mockRestore();

      // Also verify incremental _persist still catches external modifications without full-file hashing.
      const writer = await openNativeSessionForWrite(nativePath, session.id);
      await writeFile(nativePath, (await readFile(nativePath, "utf8")) + "\n");
      expect(() => writer.appendMessage({ role: "user", content: "stale", timestamp: Date.now() }))
        .toThrow(/external_write_conflict/);
    } finally {
      await service.shutdown();
    }
  });

  it("uses indexed owner lookup in SpaceStore and does not rewrite unrelated project rows on library updates", async () => {
    const root = await makeTempDirectory("pi-phase1-spaces-index-");
    const store = new SpaceStore(root, async () => {});
    try {
      store.open();
      const scopeA = { owner: "owner", projectId: "proj-a" };
      const scopeB = { owner: "owner", projectId: "proj-b" };
      store.commit(scopeA, store.read(scopeA));
      store.commit(scopeB, store.read(scopeB));

      const rawBBefore = withHostState(root, db => {
        const plan = db.prepare("EXPLAIN QUERY PLAN SELECT body FROM spaces WHERE owner=? ORDER BY revision DESC, scope").all("owner");
        expect(JSON.stringify(plan)).toContain("spaces_owner");
        return String(db.prepare("SELECT body FROM spaces WHERE scope=?").get(scopeKey(scopeB))!.body);
      });

      // Update shared bot in project A (or library).
      const boardA = store.read(scopeA);
      boardA.bots[0]!.name = "Renamed Chief";
      store.commit(scopeA, boardA);

      // Unrelated project B's raw spaces row was NOT rewritten, yet read(scopeB) overlays the new name.
      const rawBAfter = withHostState(root, db =>
        String(db.prepare("SELECT body FROM spaces WHERE scope=?").get(scopeKey(scopeB))!.body)
      );
      expect(rawBAfter).toBe(rawBBefore);
      expect(store.read(scopeB).bots[0]!.name).toBe("Renamed Chief");
    } finally {
      store.close();
    }
  });

  it("prevents Workspace.due spin-loops on full boards or exhausted capacity and skips redundant grant expiry commits", async () => {
    const { config, project } = await projectFixture("pi-phase1-due-");
    let askCalls = 0;
    const service = new Workspace({
      dataDir: config.dataDir,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      ask: async (_req, signal) => {
        askCalls++;
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
    });
    service.start();
    const read = (projectId = "p") => service.read("owner", projectId);
    const apply = async (projectId: string, action: string, fields: object) => service.apply("owner", {
      projectId, action, key: crypto.randomUUID(), expectedRevision: (await read(projectId)).revision, ...fields
    });
    const binding = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m" };
    try {
      const now = Date.now();
      const routine = (await apply("p", "routine", {
        ...binding, teamId: "dev", goal: "Daily", criteria: ["contains:ok"],
        name: "Daily", intervalMinutes: 15, timeZone: "UTC", nextAt: now + 60_000
      })).routines[0]!;

      // Idle grant expiry must NOT bump revision when no active run needs pausing.
      await apply("p", "delegate", { id: routine.id, minutes: 1, count: 1 });
      const revBeforeExpiry = (await read("p")).revision;
      await service.due(now + 120_000);
      // Wait: routine was due at now + 60_000 so it fired; test another grant expiry with future nextAt!
      const routine2 = (await apply("p", "routine", {
        ...binding, teamId: "dev", goal: "Future", criteria: ["contains:ok"],
        name: "Future", intervalMinutes: 15, timeZone: "UTC", nextAt: now + 3_600_000
      })).routines[0]!;
      await apply("p", "delegate", { id: routine2.id, minutes: 1, count: 1 });
      const revBeforeIdleExpiry = (await read("p")).revision;
      await service.due(now + 120_000);
      expect((await read("p")).revision).toBe(revBeforeIdleExpiry);

      // Non-delegated routine creates a draft even when board capacity (3 active items) is already full.
      const topicRes = await apply("p", "topic", { name: "Busy1", botId: "dev" });
      const topic1 = topicRes.topics[0]!.id;
      const topic2 = (await apply("p", "topic", { name: "Busy2", botId: "dev" })).topics[0]!.id;
      const topic3 = (await apply("p", "topic", { name: "Busy3", botId: "dev" })).topics[0]!.id;
      await apply("p", "send", { ...binding, topicId: topic1, text: "hold1" });
      await apply("p", "send", { ...binding, topicId: topic2, text: "hold2" });
      await apply("p", "send", { ...binding, topicId: topic3, text: "hold3" });
      const passiveRoutine = (await apply("p", "routine", {
        ...binding, teamId: "dev", goal: "Passive while busy", criteria: ["contains:ok"],
        name: "Passive", intervalMinutes: 15, timeZone: "UTC", nextAt: now + 300_000
      })).routines[0]!;
      const runsBeforePassive = (await read("p")).runs.length;
      await service.due(now + 300_000);
      const afterPassive = await read("p");
      expect(afterPassive.runs.length).toBe(runsBeforePassive + 1);
      expect(afterPassive.runs[0]).toMatchObject({ routineId: passiveRoutine.id, status: "draft" });

      // Delegated routine at full capacity does NOT spin-loop and preserves grant remaining count.
      const autoRoutine = (await apply("p", "routine", {
        ...binding, teamId: "dev", goal: "Auto while busy", criteria: ["contains:ok"],
        name: "Auto", intervalMinutes: 15, timeZone: "UTC", nextAt: now + 600_000
      })).routines[0]!;
      await apply("p", "delegate", { id: autoRoutine.id, minutes: 60, count: 2 });
      const runsBeforeAuto = (await read("p")).runs.length;
      await service.due(now + 600_000);
      const afterAuto = await read("p");
      expect(afterAuto.runs.length).toBe(runsBeforeAuto);
      expect(afterAuto.routines.find(r => r.id === autoRoutine.id)!.nextAt).toBe(now + 600_000 + 15 * 60_000);
      expect(afterAuto.delegations.find(d => d.id === autoRoutine.id)?.remaining).toBe(2);

      // Fill board > 600KB on project "full" and verify due() advances nextAt without spin-looping.
      const seedStore = new SpaceStore(config.dataDir, async () => {});
      seedStore.open();
      try {
        const scope = { owner: "owner", projectId: "full" };
        const fullBoard = seedStore.read(scope);
        const plan = teamPlan(fullBoard, { ...binding, teamId: "dev", goal: "big", criteria: ["contains:x"] });
        const bigRun = draft(plan);
        bigRun.status = "completed";
        bigRun.artifact = "x".repeat(610_000);
        fullBoard.runs.push(bigRun);
        fullBoard.routines.push({
          id: "r-full", name: "Full", enabled: true, timeZone: "UTC", plan,
          intervalMinutes: 15, nextAt: now + 60_000
        });
        seedStore.commit(scope, fullBoard, undefined, { maxBytes: 920_000 });
      } finally {
        seedStore.close();
      }
      // Restart workspace to load "full" into activity index.
      await service.close();
      const restarted = new Workspace({
        dataDir: config.dataDir, project: async () => project, authorized: async () => true,
        notify: async () => {}, ask: async () => ({ text: "ok", tokens: 1 })
      });
      restarted.start();
      const readSpy = vi.spyOn(SpaceStore.prototype, "read");
      try {
        readSpy.mockClear();
        await restarted.due(now + 60_000);
        expect(readSpy.mock.calls.some(([s]) => s.projectId === "full")).toBe(true);
        const updatedFull = await restarted.read("owner", "full");
        expect(updatedFull.runs).toHaveLength(1); // draft skipped because >600KB
        expect(updatedFull.routines[0]!.nextAt).toBe(now + 60_000 + 15 * 60_000);

        // Next 15s tick must NOT re-read the "full" board (no spin-loop!).
        readSpy.mockClear();
        await restarted.due(now + 75_000);
        expect(readSpy.mock.calls.some(([s]) => s.projectId === "full")).toBe(false);
      } finally {
        readSpy.mockRestore();
        await restarted.close();
      }
      expect(askCalls).toBe(3);
    } finally {
      await service.close();
    }
  });

  it("settles actual runner tokens when post-model original() fails and pauses runs even on oversized boards", async () => {
    const { config, project } = await projectFixture("pi-phase1-runner-settle-");
    const targetFile = join(project, "output.txt");
    await writeFile(targetFile, "initial");
    const service = new Workspace({
      dataDir: config.dataDir,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      ask: async () => {
        // Grow target file past 256KB while the model is running so post-model original() throws PAYLOAD_TOO_LARGE.
        await writeFile(targetFile, "z".repeat(300_000));
        return { text: "short plan", tokens: 12 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    const binding = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m" };
    try {
      const { id } = (await apply("draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "edit file", criteria: ["contains:ok"], path: "output.txt"
      })).runs[0]!;
      await apply("start", { id });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe("paused");
      const paused = (await read()).runs[0]!;
      // Actual 12 tokens must be settled instead of leaving the >1000-token conservative reservation burned!
      expect(paused.tokens).toBe(12);
    } finally {
      await service.close();
    }

    // Verify Workspace.launch catch block transitions to "paused" even if persisted board exceeds 920KB.
    const { config: growConfig, project: growProject } = await projectFixture("pi-phase1-grow-pause-");
    let triggerFail!: () => void;
    const askGate = new Promise<void>(resolve => { triggerFail = resolve; });
    const growService = new Workspace({
      dataDir: growConfig.dataDir,
      project: async () => growProject,
      authorized: async () => true,
      notify: async () => {},
      ask: async () => {
        await askGate;
        throw new Error("upstream unavailable");
      }
    });
    growService.start();
    try {
      const b0 = await growService.read("owner", "g");
      const b1 = await growService.apply("owner", {
        projectId: "g", action: "draft", key: crypto.randomUUID(), expectedRevision: b0.revision,
        ...binding, dispatch: "direct", botId: "dev", goal: "g", criteria: ["contains:ok"]
      });
      const runId = b1.runs[0]!.id;
      await growService.apply("owner", {
        projectId: "g", action: "start", id: runId, key: crypto.randomUUID(), expectedRevision: b1.revision
      });
      // Inflate persisted board past 920KB while run is running.
      withHostState(growConfig.dataDir, db => {
        const key = scopeKey({ owner: "owner", projectId: "g" });
        const row = db.prepare("SELECT body FROM workspace_runs WHERE scope=? AND run_id=?").get(key, runId) as { body: string };
        const parsed = JSON.parse(row.body) as { id: string; artifact: string };
        db.prepare("INSERT INTO workspace_runs(scope, run_id, position, body) VALUES(?,?,?,?)")
          .run(key, "oversized-filler", 1, JSON.stringify({ ...parsed, id: "oversized-filler", artifact: "x".repeat(930_000) }));
      });
      triggerFail();
      await expect.poll(async () => (await growService.read("owner", "g")).runs[0]?.status, { timeout: 4000 }).toBe("paused");
    } finally {
      await growService.close();
    }
  });

  it("cascades workspace cleanup on permanent project/delete while preserving data on archive", async () => {
    const { config, project } = await projectFixture("pi-phase1-project-cascade-");
    const service = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver());
    try {
      await service.init();
      const auth = await pairOwner(service);
      const { project: reg } = await service.handle("project/register", { path: project, label: "P" }, auth) as { project: { id: string } };
      const projectId = reg.id;
      const initial = await service.handle("workspace/read", { projectId }, auth) as { revision: number };
      await service.handle("workspace/apply", {
        projectId, action: "topic", botId: "dev", name: "Chat",
        key: "topic-key", expectedRevision: initial.revision
      }, auth);
      // Also create a custom shared bot to ensure workspace_libraries survives project deletion.
      const afterTopic = await service.handle("workspace/read", { projectId }, auth) as { revision: number };
      await service.handle("workspace/apply", {
        projectId, action: "bot", name: "Keeper", prompt: "Stay",
        key: "bot-key", expectedRevision: afterTopic.revision
      }, auth);

      // Archiving must NOT delete spaces, workspace_topics, workspace_runs, or space_receipts.
      await service.handle("project/update", { projectId, archived: true }, auth);
      const scopeStr = scopeKey({ owner: HOST_WORKSPACE_OWNER, projectId });
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM spaces WHERE scope=?").get(scopeStr))).toBeTruthy();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").get(scopeStr))).toBeTruthy();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM space_receipts WHERE scope=?").get(scopeStr))).toBeTruthy();

      // Permanent deletion MUST cascade-delete spaces, workspace_topics, workspace_runs, workspace_steps, and space_receipts, while keeping workspace_libraries.
      await service.handle("project/delete", { projectId, confirmProjectId: projectId }, auth);
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM spaces WHERE scope=?").get(scopeStr))).toBeUndefined();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").get(scopeStr))).toBeUndefined();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM workspace_runs WHERE scope=?").get(scopeStr))).toBeUndefined();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM space_receipts WHERE scope=?").get(scopeStr))).toBeUndefined();
      expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM workspace_steps WHERE scope=?").get(scopeStr))).toBeUndefined();
      const library = await service.handle("workspace/read", { projectId: "" }, auth) as { bots: Array<{ name: string }> };
      expect(library.bots.some(b => b.name === "Keeper")).toBe(true);
    } finally {
      await service.shutdown();
    }
  });
});
