import { chmod, lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import type { Cursor, HostEvent } from "../src/events/journal.js";
import { validateParams } from "../src/server/contract.js";
import { HostService, type AuthContext } from "../src/server/host-service.js";
import { TokenUsage } from "../src/server/token-usage.js";
import { sha256, uuid } from "../src/util/id.js";
import { computeUnifiedDiff, original, outputName, publish, validatePath } from "../src/workspace/delivery.js";
import type { Invocation } from "../src/workspace/model.js";
import { Workspace } from "../src/workspace/service.js";
import {
  draft,
  effectiveApprovalMode,
  effectiveChatReadOnlyTools,
  effectiveDeliveryMode,
  effectiveToolPolicy,
  HOST_WORKSPACE_OWNER,
  manage,
  teamPlan,
  type Board,
  type Run,
  type Step
} from "../src/workspace/state.js";
import { SpaceStore, scopeKey } from "../src/workspace/store.js";
import { evidence } from "../src/workspace/verification.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";
import { withHostState } from "./fixtures/host-state.js";

const modelBinding = { providerId: "provider", baseUrl: "https://local.invalid", modelId: "model" };

describe("Bots 2.0 Phase B1", () => {
  it("1. migrates multi-device legacy SQLite + bots_ledger into HOST_WORKSPACE_OWNER with zero data loss and idempotent restart", async () => {
    const { config, project, root } = await projectFixture("b1-migration-");
    const project2 = join(root, "proj-2");
    const project3 = join(root, "proj-3");
    await mkdir(project2);
    await mkdir(project3);

    // Bootstrap legacy non-host-shared SpaceStore data for two separate devices: device-a and device-b.
    const legacyStore = new SpaceStore(config.dataDir, async () => {});
    legacyStore.open();
    try {
      const ownerA = "legacy-device-a";
      const ownerB = "legacy-device-b";

      // Device A: higher library revision (5), customized taskBudgetDefaults, edited built-in "dev" v2, custom bot + team.
      const libA = legacyStore.read({ owner: ownerA, projectId: "" });
      manage(libA, { action: "bot", id: "dev", name: "全栈开发", prompt: "Device A upgraded dev prompt" });
      manage(libA, { action: "bot", name: "Researcher", prompt: "Device A researcher" });
      const botAId = libA.bots[0]!.id;
      manage(libA, { action: "team", name: "Alpha", coordinator: botAId, members: [botAId, "review"] });
      libA.taskBudgetDefaults = {
        maxRequests: 25,
        maxTokens: 120_000,
        maxSeconds: 1200,
        maxRepairs: 3,
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "direct",
        chatReadOnlyTools: false
      };
      legacyStore.commit({ owner: ownerA, projectId: "" }, libA);
      // Bump device-a library revision higher than device-b.
      for (let i = 0; i < 4; i++) {
        const next = legacyStore.read({ owner: ownerA, projectId: "" });
        next.taskBudgetDefaults.maxRequests = 25 + i;
        legacyStore.commit({ owner: ownerA, projectId: "" }, next);
      }

      // Device B: lower library revision (2), colliding bot name ("Researcher" with distinct id) & colliding team name ("Alpha" with distinct id).
      const libB = legacyStore.read({ owner: ownerB, projectId: "" });
      manage(libB, { action: "bot", name: "Researcher", prompt: "Device B researcher" });
      const botBId = libB.bots[0]!.id;
      manage(libB, { action: "team", name: "Alpha", coordinator: botBId, members: [botBId, "qa"] });
      libB.taskBudgetDefaults = { maxRequests: 9, maxTokens: 32_000, maxSeconds: 300, maxRepairs: 1 };
      legacyStore.commit({ owner: ownerB, projectId: "" }, libB);

      // Project p1 on Device A: topic, run with archived steps, memory, routine.
      const boardA1 = legacyStore.read({ owner: ownerA, projectId: "p1" });
      manage(boardA1, { action: "topic", name: "Topic from A", botId: botAId });
      manage(boardA1, { action: "memory", scope: "project", text: "Memory from A" });
      const runA = draft(teamPlan(boardA1, { ...modelBinding, dispatch: "direct", botId: "dev", goal: "Goal A", criteria: ["contains:A"] }));
      runA.archivedStepCount = 2;
      boardA1.runs.unshift(runA);
      boardA1.routines.unshift({
        id: "routine-a",
        name: "Routine A",
        enabled: true,
        intervalMinutes: 60,
        timeZone: "UTC",
        nextAt: Date.now() + 60_000,
        plan: teamPlan(boardA1, { ...modelBinding, teamId: "dev", goal: "Sched A", criteria: [] })
      });
      legacyStore.commit({ owner: ownerA, projectId: "p1" }, boardA1, { key: "receipt-a", digest: "dig-a" });

      // Project p2 only on Device A.
      const boardA2 = legacyStore.read({ owner: ownerA, projectId: "p2" });
      manage(boardA2, { action: "topic", name: "Only in P2", botId: "dev" });
      legacyStore.commit({ owner: ownerA, projectId: "p2" }, boardA2);

      // Project p1 on Device B: distinct topic, run with archived steps, memory, routine.
      const boardB1 = legacyStore.read({ owner: ownerB, projectId: "p1" });
      manage(boardB1, { action: "topic", name: "Topic from B", botId: botBId });
      manage(boardB1, { action: "memory", scope: "project", text: "Memory from B" });
      const runB = draft(teamPlan(boardB1, { ...modelBinding, dispatch: "direct", botId: "qa", goal: "Goal B", criteria: ["contains:B"] }));
      runB.archivedStepCount = 1;
      boardB1.runs.unshift(runB);
      boardB1.routines.unshift({
        id: "routine-b",
        name: "Routine B",
        enabled: true,
        intervalMinutes: 30,
        timeZone: "UTC",
        nextAt: Date.now() + 90_000,
        plan: teamPlan(boardB1, { ...modelBinding, teamId: "dev", goal: "Sched B", criteria: [] })
      });
      legacyStore.commit({ owner: ownerB, projectId: "p1" }, boardB1, { key: "receipt-b", digest: "dig-b" });

      // Project p3 only on Device B.
      const boardB3 = legacyStore.read({ owner: ownerB, projectId: "p3" });
      manage(boardB3, { action: "topic", name: "Only in P3", botId: "qa" });
      legacyStore.commit({ owner: ownerB, projectId: "p3" }, boardB3);

      // Seed archived steps under both legacy device scopes for p1.
      const stepTemplate = (id: string, author: string): Step => ({
        id,
        kind: "write",
        taskRevision: 0,
        attempt: 0,
        author,
        digest: sha256(id),
        passed: true,
        text: `step ${id}`,
        at: 1000,
        tokens: 5,
        evidence: []
      });
      withHostState(config.dataDir, db => {
        const ins = db.prepare("INSERT INTO workspace_steps (scope, run_id, position, body) VALUES (?,?,?,?)");
        ins.run(scopeKey({ owner: ownerA, projectId: "p1" }), runA.id, 0, JSON.stringify(stepTemplate("a-step-0", "dev")));
        ins.run(scopeKey({ owner: ownerA, projectId: "p1" }), runA.id, 1, JSON.stringify(stepTemplate("a-step-1", "dev")));
        ins.run(scopeKey({ owner: ownerB, projectId: "p1" }), runB.id, 0, JSON.stringify(stepTemplate("b-step-0", "qa")));
      });
    } finally {
      legacyStore.close();
    }

    // Seed legacy per-device bots_ledger entries in TokenUsage.
    const legacyUsage = new TokenUsage(config.dataDir);
    try {
      legacyUsage.recordBots("legacy-device-a", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 });
      legacyUsage.recordBots("legacy-device-b", { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 });
      legacyUsage.recordBots("legacy-device-a", { input: 30, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 45 });
    } finally {
      legacyUsage.close();
    }

    // Boot HostService (hostShared: true) -> triggers single-transaction migration of both SpaceStore and TokenUsage!
    let host = new HostService(config, new DeterministicAgentDriver());
    try {
      await host.init();
      const device = await pairOwner(host);
      // Register p1/p2/p3 with matching IDs by reading via SpaceStore or registering projects.
      // Directly verify via SpaceStore and HostService library/usage endpoints + register projects.
      const lib = await host.handle("workspace/read", { projectId: "" }, device) as Board;
      expect(lib.chiefId).toBe("pi-chief");
      // Kept highest-revision library's taskBudgetDefaults (device-a ended at maxRequests = 28).
      expect(lib.taskBudgetDefaults).toMatchObject({
        maxRequests: 28,
        maxTokens: 120_000,
        maxSeconds: 1200,
        maxRepairs: 3,
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "direct",
        chatReadOnlyTools: false
      });
      // Built-in "dev" kept upgraded v2 prompt without duplication.
      const devs = lib.bots.filter(b => b.id === "dev");
      expect(devs).toHaveLength(1);
      expect(devs[0]?.prompt).toBe("Device A upgraded dev prompt");
      expect(devs[0]?.version).toBe(2);
      // Both unique custom bots preserved, colliding name suffixed cleanly.
      const botA = lib.bots.find(b => b.prompt === "Device A researcher")!;
      const botB = lib.bots.find(b => b.prompt === "Device B researcher")!;
      expect(botA.name).toBe("Researcher");
      expect(botB.name).toBe(`Researcher · ${botB.id.slice(0, 6)}`);
      // Both unique custom teams preserved, colliding name suffixed cleanly.
      const teamA = lib.teams.find(t => t.coordinator === botA.id)!;
      const teamB = lib.teams.find(t => t.coordinator === botB.id)!;
      expect(teamA.name).toBe("Alpha");
      expect(teamB.name).toBe(`Alpha · ${teamB.id.slice(0, 6)}`);

      // Zero orphaned legacy rows in any workspace SQLite table.
      const leftovers = withHostState(config.dataDir, db => ({
        libraries: db.prepare("SELECT owner FROM workspace_libraries WHERE owner != ?").all(HOST_WORKSPACE_OWNER),
        spaces: db.prepare("SELECT scope FROM spaces WHERE owner != ?").all(HOST_WORKSPACE_OWNER),
        topics: db.prepare("SELECT scope FROM workspace_topics WHERE json_extract(scope, '$[0]') != ?").all(HOST_WORKSPACE_OWNER),
        runs: db.prepare("SELECT scope FROM workspace_runs WHERE json_extract(scope, '$[0]') != ?").all(HOST_WORKSPACE_OWNER),
        steps: db.prepare("SELECT scope FROM workspace_steps WHERE json_extract(scope, '$[0]') != ?").all(HOST_WORKSPACE_OWNER),
        receipts: db.prepare("SELECT scope FROM space_receipts WHERE json_extract(scope, '$[0]') != ?").all(HOST_WORKSPACE_OWNER),
        meta: db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get("host_migration_v1") as { value: string } | undefined
      }));
      expect(leftovers.libraries).toEqual([]);
      expect(leftovers.spaces).toEqual([]);
      expect(leftovers.topics).toEqual([]);
      expect(leftovers.runs).toEqual([]);
      expect(leftovers.steps).toEqual([]);
      expect(leftovers.receipts).toEqual([]);
      expect(leftovers.meta).toBeDefined();

      // Verify merged project p1, p2, p3 data and archived steps under HOST_WORKSPACE_OWNER.
      const checkStore = new SpaceStore(config.dataDir, async () => {}, { hostShared: true });
      checkStore.open();
      try {
        const mergedP1 = checkStore.read({ owner: HOST_WORKSPACE_OWNER, projectId: "p1" });
        expect(mergedP1.topics.map(t => t.name).sort()).toEqual(["Topic from A", "Topic from B"]);
        expect(mergedP1.runs.map(r => r.goal).sort()).toEqual(["Goal A", "Goal B"]);
        expect(mergedP1.memories.map(m => m.text).sort()).toEqual(["Memory from A", "Memory from B"]);
        expect(mergedP1.routines.map(r => r.id).sort()).toEqual(["routine-a", "routine-b"]);

        const runAMigrated = mergedP1.runs.find(r => r.goal === "Goal A")!;
        const runBMigrated = mergedP1.runs.find(r => r.goal === "Goal B")!;
        expect(checkStore.earlierSteps({ owner: HOST_WORKSPACE_OWNER, projectId: "p1" }, runAMigrated.id, 2).steps.map(s => s.id))
          .toEqual(["a-step-0", "a-step-1"]);
        expect(checkStore.earlierSteps({ owner: HOST_WORKSPACE_OWNER, projectId: "p1" }, runBMigrated.id, 1).steps.map(s => s.id))
          .toEqual(["b-step-0"]);

        expect(checkStore.read({ owner: HOST_WORKSPACE_OWNER, projectId: "p2" }).topics.map(t => t.name)).toEqual(["Only in P2"]);
        expect(checkStore.read({ owner: HOST_WORKSPACE_OWNER, projectId: "p3" }).topics.map(t => t.name)).toEqual(["Only in P3"]);
        expect(checkStore.duplicate({ owner: HOST_WORKSPACE_OWNER, projectId: "p1" }, { key: "receipt-a", digest: "dig-a" })).toBe(true);
        expect(checkStore.duplicate({ owner: HOST_WORKSPACE_OWNER, projectId: "p1" }, { key: "receipt-b", digest: "dig-b" })).toBe(true);
      } finally {
        checkStore.close();
      }

      // Verify Bots token usage ledger migrated all 3 rows into unified host scope.
      const botsUsage = await host.handle("usage/tokens", { source: "bots" }, device) as {
        epoch: string;
        entries: Array<{ tokens: { total: number } }>;
      };
      expect(botsUsage.entries.map(e => e.tokens.total).sort((a, b) => a - b)).toEqual([15, 30, 45]);

      // Restart HostService and verify strict idempotency (revisions, bots, usage unchanged).
      await host.shutdown();
      host = new HostService(config, new DeterministicAgentDriver());
      await host.init();
      const libAfter = await host.handle("workspace/read", { projectId: "" }, device) as Board;
      expect(libAfter).toEqual(lib);
      const usageAfter = await host.handle("usage/tokens", { source: "bots" }, device);
      expect(usageAfter).toEqual(botsUsage);
    } finally {
      await host.shutdown();
    }
  });

  it("2. shares workspace across devices, broadcasts host.changed with projectId, and survives secondary device revocation", async () => {
    const { config, project } = await projectFixture("b1-multidevice-");
    const host = new HostService(config, new DeterministicAgentDriver());
    const subscribe = (auth: AuthContext, after?: Cursor) =>
      host.handle("events/subscribe", { scope: "host", after }, auth) as Promise<{
        subscriptionId: string;
        starting: Cursor;
        replay: HostEvent[];
      }>;
    try {
      await host.init();
      const init = await host.initialize({ protocolVersion: "2.0.0" });
      expect(init.capabilities.workspaceHostShared).toBe(true);

      const phone = await pairOwner(host);
      const ipad = await pairOwner(host);
      const { id: projectId } = await host.meta.registerProject(project, "Shared Repo");

      const subPhone = await subscribe(phone);
      const subIpad = await subscribe(ipad);
      const phoneEvents: HostEvent[] = [];
      const ipadEvents: HostEvent[] = [];
      host.setSubscriptionSink(subPhone.subscriptionId, event => phoneEvents.push(event));
      host.setSubscriptionSink(subIpad.subscriptionId, event => ipadEvents.push(event));

      // Phone edits library default -> broadcast without projectId.
      const lib0 = await host.handle("workspace/read", { projectId: "" }, phone) as Board;
      await host.handle("workspace/apply", {
        projectId: "",
        key: uuid(),
        expectedRevision: lib0.revision,
        action: "taskBudgetDefaults",
        toolPolicy: "coding",
        deliveryMode: "direct"
      }, phone);

      // iPad immediately sees Phone's library update and creates a topic in projectId.
      const boardFromIpad = await host.handle("workspace/read", { projectId }, ipad) as Board;
      expect(boardFromIpad.taskBudgetDefaults).toMatchObject({ toolPolicy: "coding", deliveryMode: "direct" });
      const afterTopic = await host.handle("workspace/apply", {
        projectId,
        key: uuid(),
        expectedRevision: boardFromIpad.revision,
        action: "topic",
        name: "Created on iPad",
        botId: "dev"
      }, ipad) as Board;

      // Phone immediately sees iPad's topic and both devices received identical broadcast notifications with projectId.
      await host.journal.checkpoint();
      await expect.poll(() => phoneEvents.length, { timeout: 4000 }).toBe(2);
      await expect.poll(() => ipadEvents.length, { timeout: 4000 }).toBe(2);
      const boardFromPhone = await host.handle("workspace/read", { projectId }, phone) as Board;
      expect(boardFromPhone.topics.map(t => t.name)).toEqual(["Created on iPad"]);
      expect(phoneEvents).toEqual(ipadEvents);
      expect(phoneEvents.map(e => e.payload)).toEqual([
        { entities: ["workspace"], revision: 1 },
        { entities: ["workspace"], projectId, revision: 2 }
      ]);

      // Seed an active running run in the project to test connection/revoke behavior!
      const withDraft = await host.handle("workspace/apply", {
        projectId,
        key: uuid(),
        expectedRevision: afterTopic.revision,
        action: "draft",
        ...modelBinding,
        dispatch: "direct",
        botId: "dev",
        goal: "Keep running on secondary revoke",
        criteria: []
      }, phone) as Board;
      const runId = withDraft.runs[0]!.id;
      withHostState(config.dataDir, db => {
        const key = scopeKey({ owner: HOST_WORKSPACE_OWNER, projectId });
        const row = db.prepare("SELECT body FROM workspace_runs WHERE scope=? AND run_id=?").get(key, runId) as { body: string };
        const parsed = JSON.parse(row.body) as Run;
        parsed.status = "running";
        db.prepare("UPDATE workspace_runs SET body=? WHERE scope=? AND run_id=?").run(JSON.stringify(parsed), key, runId);
      });

      // Revoking iPad while iPhone is still active must NOT pause/invalidate the host-shared workspace!
      await host.handle("connection/revoke", { deviceId: ipad.device.deviceId }, phone);
      const afterSecondaryRevoke = await host.handle("workspace/read", { projectId }, phone) as Board;
      expect(afterSecondaryRevoke.runs[0]?.status).toBe("running");
      expect(afterSecondaryRevoke.topics[0]?.name).toBe("Created on iPad");

      // Revoking the LAST remaining owner device (iPhone) DOES pause/invalidate active workspace runs.
      await host.handle("connection/revoke", { deviceId: phone.device.deviceId }, phone);
      const checkStore = new SpaceStore(config.dataDir, async () => {}, { hostShared: true });
      checkStore.open();
      try {
        expect(checkStore.read({ owner: HOST_WORKSPACE_OWNER, projectId }).runs[0]?.status).toBe("paused");
      } finally {
        checkStore.close();
      }
    } finally {
      await host.shutdown();
    }
  });

  it("3. configures host defaults, topic readOnlyTools overrides, in-flight/paused edit, and Step.tools persistence", async () => {
    const { config, project } = await projectFixture("b1-defaults-");
    let releaseCall: ((text: string) => void) | undefined;
    let callCount = 0;
    const deps = {
      dataDir: config.dataDir,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      ask: async ({ kind }: Invocation, signal: AbortSignal) => {
        callCount++;
        if (kind === "plan") return { text: "plan ok", tokens: 5 };
        return new Promise<{ text: string; tokens: number }>((resolve, reject) => {
          releaseCall = text => resolve({ text, tokens: 8 });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
    };
    let service = new Workspace(deps);
    service.start();
    const read = (projectId = "p") => service.read("owner", projectId);
    const apply = async (action: string, fields: object, projectId = "p") => {
      const command = { projectId, key: uuid(), expectedRevision: (await read(projectId)).revision, action, ...fields };
      validateParams("workspace/apply", command);
      return service.apply("owner", command);
    };
    try {
      // Effective defaults when unconfigured.
      const initial = await read("");
      expect(effectiveToolPolicy(initial.taskBudgetDefaults)).toBe("read_only");
      expect(effectiveApprovalMode(initial.taskBudgetDefaults)).toBe("ask");
      expect(effectiveDeliveryMode(initial.taskBudgetDefaults)).toBe("direct");
      expect(effectiveChatReadOnlyTools(initial.taskBudgetDefaults)).toBe(true);

      // Update host defaults.
      const updatedDefaults = await apply("taskBudgetDefaults", {
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "proposal",
        chatReadOnlyTools: false
      }, "");
      expect(updatedDefaults.taskBudgetDefaults).toMatchObject({
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "proposal",
        chatReadOnlyTools: false
      });

      // Topic inherits host chatReadOnlyTools = false, then overrides to true, then resets via null.
      const t1 = (await apply("topic", { name: "Inherit chat", botId: "dev" })).topics[0]!;
      expect(t1.readOnlyTools).toBeUndefined();
      expect(effectiveChatReadOnlyTools(updatedDefaults.taskBudgetDefaults, t1)).toBe(false);

      const t1On = (await apply("topicSettings", { topicId: t1.id, readOnlyTools: true })).topics[0]!;
      expect(t1On.readOnlyTools).toBe(true);
      expect(effectiveChatReadOnlyTools(updatedDefaults.taskBudgetDefaults, t1On)).toBe(true);

      const t1Reset = (await apply("topicSettings", { topicId: t1.id, readOnlyTools: null })).topics[0]!;
      expect(t1Reset.readOnlyTools).toBeUndefined();
      expect(effectiveChatReadOnlyTools(updatedDefaults.taskBudgetDefaults, t1Reset)).toBe(false);

      // Topic created with explicit readOnlyTools: true.
      const t2 = (await apply("topic", { name: "Explicit chat", botId: "qa", readOnlyTools: true })).topics[0]!;
      expect(t2.readOnlyTools).toBe(true);

      // Draft inherits defaults; routine inherits defaults; per-draft override works.
      const inheritedRun = (await apply("draft", {
        ...modelBinding, dispatch: "direct", botId: "dev", goal: "Inherited task", criteria: []
      })).runs[0]!;
      expect(inheritedRun).toMatchObject({
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "proposal"
      });

      const routine = (await apply("routine", {
        ...modelBinding, teamId: "dev", name: "Nightly", goal: "Routine goal", criteria: [],
        timeZone: "UTC", intervalMinutes: 60, nextAt: Date.now() + 60_000
      })).routines[0]!;
      expect(routine.plan).toMatchObject({
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "proposal"
      });

      // Start inheritedRun and wait for it to block inside "write".
      await apply("start", { id: inheritedRun.id });
      await expect.poll(() => callCount).toBe(2);

      // In-flight edit of toolPolicy / approvalMode / deliveryMode updates immediately WITHOUT resetting progress!
      const inFlight = (await apply("edit", {
        id: inheritedRun.id,
        toolPolicy: "read_only",
        approvalMode: "ask",
        deliveryMode: "direct"
      })).runs[0]!;
      expect(inFlight).toMatchObject({
        status: "running",
        stage: "write",
        taskRevision: 0,
        toolPolicy: "read_only",
        approvalMode: "ask",
        deliveryMode: "direct"
      });
      expect(inFlight.steps).toHaveLength(1);

      // Pause and edit policy -> stays paused without wiping plan/steps.
      await apply("pause", { id: inheritedRun.id });
      const pausedEdit = (await apply("edit", {
        id: inheritedRun.id,
        toolPolicy: "none",
        approvalMode: "auto",
        deliveryMode: "proposal"
      })).runs[0]!;
      expect(pausedEdit).toMatchObject({
        status: "paused",
        stage: "write",
        taskRevision: 0,
        plan: "plan ok",
        toolPolicy: "none",
        approvalMode: "auto",
        deliveryMode: "proposal"
      });

      // Resume -> finishes write -> enters approval; editing deliveryMode in approval preserves digest!
      await apply("resume", { id: inheritedRun.id });
      await expect.poll(() => callCount).toBe(3);
      releaseCall!("final text");
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe("approval");
      const ready = (await read()).runs[0]!;
      const toggled = (await apply("edit", { id: inheritedRun.id, deliveryMode: "direct" })).runs[0]!;
      expect(toggled).toMatchObject({
        status: "approval",
        digest: ready.digest,
        deliveryMode: "direct",
        taskRevision: 0
      });

      // Editing goal + toolPolicy resets to draft while keeping updated toolPolicy.
      const revised = (await apply("edit", { id: inheritedRun.id, goal: "New goal", toolPolicy: "coding" })).runs[0]!;
      expect(revised).toMatchObject({
        status: "draft",
        taskRevision: 1,
        goal: "New goal",
        toolPolicy: "coding",
        deliveryMode: "direct",
        digest: ""
      });

      // Verify Step.tools trace persists cleanly across restart.
      await service.close();
      const s = new SpaceStore(config.dataDir, async () => {});
      s.open();
      try {
        const b = s.read({ owner: "owner", projectId: "p" });
        b.runs[0]!.steps[0]!.tools = [
          { id: "tool-1", name: "read_file", status: "completed", inputSummary: "README.md", outputPreview: "# Hello", durationMs: 12 }
        ];
        s.commit({ owner: "owner", projectId: "p" }, b);
      } finally {
        s.close();
      }
      service = new Workspace(deps);
      service.start();
      const restored = await read("p");
      expect(restored.taskBudgetDefaults).toMatchObject({
        toolPolicy: "coding",
        approvalMode: "auto",
        deliveryMode: "proposal",
        chatReadOnlyTools: false
      });
      expect(restored.runs[0]!.steps[0]!.tools).toEqual([
        { id: "tool-1", name: "read_file", status: "completed", inputSummary: "README.md", outputPreview: "# Hello", durationMs: 12 }
      ]);
    } finally {
      releaseCall?.("done");
      await service.close();
    }
  });

  it("4. supports 2-bot fixed/chief teams (write -> review skipping test) and optional empty criteria", async () => {
    const { config, project } = await projectFixture("b1-two-bot-");
    const calls: Invocation[] = [];
    let reviewCalls = 0;
    let chiefPlanPayload: object = {};
    const service = new Workspace({
      dataDir: config.dataDir,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      ask: async request => {
        calls.push(request);
        if (request.kind === "plan") {
          return { text: request.assign ? JSON.stringify(chiefPlanPayload) : "two-bot plan", tokens: 10 };
        }
        if (request.kind === "write") {
          return { text: "deliverable OK", tokens: 10 };
        }
        if (request.kind === "review") {
          reviewCalls++;
          if ((request.data as { criteria: string[] }).criteria.length === 0) {
            if (reviewCalls === 1) {
              return { text: JSON.stringify({ pass: false, summary: "缺少边界说明", checks: [] }), tokens: 10 };
            }
            return { text: JSON.stringify({ pass: true, summary: "逻辑完整，无明显问题", checks: [] }), tokens: 10 };
          }
          return { text: JSON.stringify({ summary: "文本断言通过", checks: [{ pass: true, evidence: "Contains OK" }] }), tokens: 10 };
        }
        throw new Error(`Unexpected stage ${request.kind}`);
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => {
      const command = { projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields };
      validateParams("workspace/apply", command);
      return service.apply("owner", command);
    };
    const wait = async (status: Run["status"]) => {
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe(status);
      return (await read()).runs[0]!;
    };
    try {
      // 1-member team is rejected.
      await expect(service.apply("owner", {
        projectId: "p", key: uuid(), expectedRevision: (await read()).revision,
        action: "team", name: "Solo", members: ["dev"], coordinator: "dev"
      })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // 2-bot team creation succeeds!
      const pairTeam = (await apply("team", { name: "Pair", members: ["dev", "review"], coordinator: "dev" })).teams[0]!;
      expect(pairTeam.members).toEqual(["dev", "review"]);

      // Parallel on 2-bot team is still rejected.
      await expect(apply("draft", {
        ...modelBinding, teamId: pairTeam.id, goal: "No parallel", criteria: [], parallel: true
      })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // A) Fixed 2-bot team with empty criteria (omitted criteria -> []): write -> review (skipping test) with repair loop!
      const fixedEmpty = (await apply("draft", {
        ...modelBinding, teamId: pairTeam.id, goal: "Write without explicit criteria"
      })).runs[0]!;
      expect(fixedEmpty.criteria).toEqual([]);
      await apply("start", { id: fixedEmpty.id });
      const readyEmpty = await wait("approval");
      expect(readyEmpty.repairs).toBe(1);
      expect(calls.map(c => [c.kind, c.bot.id])).toEqual([
        ["plan", "dev"],
        ["write", "dev"],
        ["review", "review"],
        ["write", "dev"],
        ["review", "review"]
      ]);
      // Second write received the reviewer's empty-criteria rejection summary as priorIssues.
      expect((calls[3]?.data as { priorIssues: string }).priorIssues).toContain("缺少边界说明");
      const acceptedEmpty = (await apply("accept", { id: fixedEmpty.id, digest: readyEmpty.digest })).runs[0]!;
      expect(acceptedEmpty.status).toBe("accepted");

      // B) Fixed 2-bot team WITH deterministic criteria -> accept yields "completed".
      calls.length = 0;
      const fixedWithCriteria = (await apply("draft", {
        ...modelBinding, teamId: pairTeam.id, goal: "Write OK", criteria: ["contains:OK"]
      })).runs[0]!;
      await apply("start", { id: fixedWithCriteria.id });
      const readyCriteria = await wait("approval");
      expect(calls.map(c => [c.kind, c.bot.id])).toEqual([["plan", "dev"], ["write", "dev"], ["review", "review"]]);
      const completedCriteria = (await apply("accept", { id: fixedWithCriteria.id, digest: readyCriteria.digest })).runs[0]!;
      expect(completedCriteria.status).toBe("completed");

      // C) Chief dispatch over 2-bot team pool: assigns 1 writer + 1 reviewer with testerId omitted/empty!
      calls.length = 0;
      chiefPlanPayload = {
        plan: "Chief 2-bot plan",
        writers: [{ botId: "dev", task: "Draft content" }],
        testerId: "",
        reviewerId: "review"
      };
      const chiefPair = (await apply("draft", {
        ...modelBinding, teamId: pairTeam.id, dispatch: "chief", goal: "Chief 2-bot task", criteria: []
      })).runs[0]!;
      await apply("start", { id: chiefPair.id });
      const readyChief = await wait("approval");
      expect(readyChief.assignment).toEqual({
        writers: [{ botId: "dev", task: "Draft content" }],
        testerId: "",
        reviewerId: "review"
      });
      expect(calls.map(c => [c.kind, c.bot.id])).toEqual([["plan", "dev"], ["write", "dev"], ["review", "review"]]);
      expect((await apply("accept", { id: chiefPair.id, digest: readyChief.digest })).runs[0]?.status).toBe("accepted");

      // Invalid 2-bot chief assignment (coordinator as reviewer) pauses cleanly.
      chiefPlanPayload = {
        plan: "Bad self-review",
        writers: [{ botId: "review", task: "Draft" }],
        testerId: "",
        reviewerId: "dev"
      };
      const badChief = (await apply("draft", {
        ...modelBinding, teamId: pairTeam.id, dispatch: "chief", goal: "Bad chief", criteria: []
      })).runs[0]!;
      await apply("start", { id: badChief.id });
      expect((await wait("paused")).stage).toBe("plan");

      // D) Direct solo dispatch with empty criteria -> directChecks passes automatically!
      calls.length = 0;
      const directEmpty = (await apply("draft", {
        ...modelBinding, dispatch: "direct", botId: "dev", goal: "Solo no criteria", criteria: []
      })).runs[0]!;
      await apply("start", { id: directEmpty.id });
      const readyDirect = await wait("approval");
      expect(calls.map(c => [c.kind, c.bot.id])).toEqual([["plan", "dev"], ["write", "dev"]]);
      expect((await apply("accept", { id: directEmpty.id, digest: readyDirect.digest })).runs[0]?.status).toBe("accepted");

      // Unit check verification.evidence on empty criteria with checks array and invalid JSON.
      const board = await read();
      const emptyRun = draft(teamPlan(board, { ...modelBinding, teamId: pairTeam.id, goal: "Check", criteria: [] }));
      expect(evidence(emptyRun, JSON.stringify({ checks: [{ pass: true, evidence: "Looks good" }] }))).toMatchObject({
        passed: true, items: [], summary: "Looks good"
      });
      expect(evidence(emptyRun, "not-json")).toMatchObject({ passed: false, items: [] });
    } finally {
      await service.close();
    }
  });

  it("5. delivers to subdirectories, supports direct overwrite vs proposal copy, 256 KiB ceiling, security guards, and unified diff", async () => {
    const { config, project: rawProject, root } = await projectFixture("b1-delivery-");
    const project = await realpath(rawProject);
    const privateDir = join(project, "private-zone");
    await mkdir(privateDir);

    // A) Path validation & security rejection checks.
    validatePath("src/nested/deep/doc.md");
    for (const bad of [
      "../escape.md",
      "/etc/passwd",
      "src/../escape.md",
      ".git/config",
      ".env",
      "src/.hidden/file.md",
      "src//double.md",
      "src/trailing/",
      "src\\win.md",
      "src/secrets.json",
      "node_modules/pkg/index.js",
      Array.from({ length: 18 }, (_, i) => `d${i}`).join("/") + "/f.md",
      "a/".repeat(121) + "x.md"
    ]) {
      expect(() => validatePath(bad), `should reject ${bad}`).toThrow();
    }

    // Symlinked directory & symlinked file rejection.
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "target.md"), "outside");
    await mkdir(join(project, "safe"));
    await symlink(outside, join(project, "safe", "linkdir"));
    await symlink(join(outside, "target.md"), join(project, "safe", "linkfile.md"));
    await expect(original(project, "safe/linkdir/target.md")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(original(project, "safe/linkfile.md")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(original(project, "private-zone/notes.txt", [privateDir])).rejects.toMatchObject({ code: "FORBIDDEN" });

    // B) Unified diff helper tests.
    expect(computeUnifiedDiff("same\nline", "same\nline", "doc.md")).toBe("");
    const newDiff = computeUnifiedDiff("", "line1\nline2", "src/new.md");
    expect(newDiff).toContain("--- /dev/null");
    expect(newDiff).toContain("+++ b/src/new.md");
    expect(newDiff).toContain("+line1");
    expect(newDiff).toContain("+line2");
    const editDiff = computeUnifiedDiff("a\nb\nc\nd\ne", "a\nb\nC\nd\ne", "src/edit.md");
    expect(editDiff).toContain("--- a/src/edit.md");
    expect(editDiff).toContain("+++ b/src/edit.md");
    expect(editDiff).toContain("-c");
    expect(editDiff).toContain("+C");
    const hugeAfter = Array.from({ length: 500 }, (_, i) => `changed line number ${i} ${"x".repeat(60)}`).join("\n");
    const bounded = computeUnifiedDiff("old", hugeAfter, "big.md", 1024);
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(1024);
    expect(bounded).toContain("... (diff truncated)");

    // C) End-to-end Workspace subdirectory delivery, direct overwrite vs proposal copy, applyMode override, and 256 KiB ceiling!
    let nextWriteText = "line 1\nline 2\n";
    const service = new Workspace({
      dataDir: config.dataDir,
      project: async () => project,
      privateRoots: [privateDir],
      authorized: async () => true,
      notify: async () => {},
      ask: async ({ kind }) => ({ text: kind === "plan" ? "plan" : nextWriteText, tokens: 10 })
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => {
      const command = { projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields };
      validateParams("workspace/apply", command);
      return service.apply("owner", command);
    };
    const runDirectToApproval = async (fields: object) => {
      const { id } = (await apply("draft", { ...modelBinding, dispatch: "direct", botId: "dev", criteria: [], ...fields })).runs[0]!;
      await apply("start", { id });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe("approval");
      return (await read()).runs[0]!;
    };
    try {
      // 1. New file in non-existent nested subdirectory.
      const nestedPath = "src/nested/deep/doc.md";
      const r1 = await runDirectToApproval({ goal: "Create nested file", path: nestedPath, deliveryMode: "direct" });
      expect(r1.changedFiles).toEqual([nestedPath]);
      expect(r1.deliveryDiff).toContain("--- /dev/null");
      expect(r1.deliveryDiff).toContain(`+++ b/${nestedPath}`);
      const a1 = (await apply("accept", { id: r1.id, digest: r1.digest })).runs[0]!;
      expect(a1.status).toBe("accepted");
      expect(a1.changedFiles).toEqual([nestedPath]);
      expect(await readFile(join(project, nestedPath), "utf8")).toBe("line 1\nline 2\n");

      // 2. Existing nested file with deliveryMode: "proposal" writes sibling .proposal, leaves original untouched!
      nextWriteText = "line 1\nline 2 proposal\n";
      const r2 = await runDirectToApproval({ goal: "Proposal update", path: nestedPath, deliveryMode: "proposal" });
      expect(r2.deliveryDiff).toContain("-line 2");
      expect(r2.deliveryDiff).toContain("+line 2 proposal");
      const expectedProposal = outputName(r2, "proposal");
      expect(expectedProposal).toBe(`src/nested/deep/doc.md.${r2.id.slice(0, 8)}.proposal`);
      const a2 = (await apply("accept", { id: r2.id, digest: r2.digest })).runs[0]!;
      expect(a2.changedFiles).toEqual([expectedProposal]);
      expect(await readFile(join(project, expectedProposal), "utf8")).toBe("line 1\nline 2 proposal\n");
      expect(await readFile(join(project, nestedPath), "utf8")).toBe("line 1\nline 2\n");

      // 3. Existing nested file with deliveryMode: "direct" overwrites atomically in place!
      await chmod(join(project, nestedPath), 0o750);
      nextWriteText = "line 1\nline 2 direct overwrite\n";
      const r3 = await runDirectToApproval({ goal: "Direct overwrite", path: nestedPath, deliveryMode: "direct" });
      const a3 = (await apply("accept", { id: r3.id, digest: r3.digest })).runs[0]!;
      expect(a3.changedFiles).toEqual([nestedPath]);
      expect((await lstat(join(project, nestedPath))).mode & 0o777).toBe(0o750);
      expect(await readFile(join(project, nestedPath), "utf8")).toBe("line 1\nline 2 direct overwrite\n");

      // 4. applyMode on accept overrides run.deliveryMode (proposal run -> applyMode: "direct").
      nextWriteText = "line 1\nline 2 applyMode direct\n";
      const r4 = await runDirectToApproval({ goal: "Override to direct", path: nestedPath, deliveryMode: "proposal" });
      const a4 = (await apply("accept", { id: r4.id, digest: r4.digest, applyMode: "direct" })).runs[0]!;
      expect(a4.changedFiles).toEqual([nestedPath]);
      expect(await readFile(join(project, nestedPath), "utf8")).toBe("line 1\nline 2 applyMode direct\n");

      // 5. 256 KiB text ceiling: 100 KiB file succeeds (> old 32 KiB limit), 270 KiB file fails with PAYLOAD_TOO_LARGE!
      const largePath = "src/large.txt";
      const largeText = "L".repeat(100_000);
      await writeFile(join(project, largePath), largeText);
      const readLarge = await original(project, largePath);
      expect(readLarge.text.length).toBe(100_000);
      nextWriteText = "M".repeat(100_000);
      const r5 = await runDirectToApproval({ goal: "Large rewrite", path: largePath, deliveryMode: "direct", maxTokens: 0 });
      await apply("accept", { id: r5.id, digest: r5.digest });
      expect((await readFile(join(project, largePath), "utf8")).length).toBe(100_000);

      const tooLargePath = "src/too-large.txt";
      await writeFile(join(project, tooLargePath), "X".repeat(270_000));
      await expect(original(project, tooLargePath)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

      // Publish directly rejects symlinked destination even if baseline is somehow forged.
      const symRun = {
        ...r3,
        path: "safe/linkfile.md",
        baseline: "new:fake",
        artifact: "blocked"
      };
      await expect(publish(project, symRun, async () => {}, () => {}, { applyMode: "direct" }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await lstat(join(project, "safe/linkfile.md"))).isSymbolicLink()).toBe(true);
    } finally {
      await service.close();
    }
  });
});
