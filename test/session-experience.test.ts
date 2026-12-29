import { inspectTurns } from "./fixtures/turn-inspection.js";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { PiAgentDriver, type AgentDriver } from "../src/agent/driver.js";
import type { TurnRecord } from "../src/server/turn-store.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";

const model = { id: "fixture", displayName: "Fixture", contextWindow: 32768, maxTokens: 1000,
  thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false };

async function configureModel(fixture: Awaited<ReturnType<typeof hostFixture>>, baseUrl: string) {
  const { service, auth, sessionId } = fixture;
  const provider = await service.providers.create({ name: "Fixture", vendorKey: "fixture", type: "openai_compatible",
    protocol: "openai_compatible", baseUrl, authKind: "none", models: [model] });
  await service.handle("session/configure", { sessionId, providerId: provider.id, modelId: model.id, permissionMode: "ask" }, auth);
  return { sessionId, providerId: provider.id, modelId: model.id };
}

async function executionFixture(transport: Awaited<ReturnType<typeof scriptedProvider>>, Driver: new (agentDir: string) => AgentDriver = PiAgentDriver) {
  const fixture = await hostFixture({ appendsPrompt: true, supportsTurnControls: true,
    start: request => new Driver(join(request.cwd, "..", "agent")).start(request) });
  const { service, auth, sessionId, root } = fixture;
  const binding = await configureModel(fixture, transport.baseUrl);
  const cursor = service.journal.currentCursor();
  const call = (method: string, params: Record<string, unknown> = {}) => service.handle(method, { sessionId, ...params }, auth);
  const turn = async (params: Record<string, unknown> = {}, method = "turn/start") => {
    const result = await call(method, method === "turn/start" ? { input: { text: "hello" }, ...params } : params) as { turn: TurnRecord };
    return result.turn.id;
  };
  const settled = async (turnId: string) => vi.waitFor(async () => {
    const { turn } = await call("turn/get", { turnId }) as { turn: TurnRecord };
    expect(turn.settledAt, `${turn.status} ${JSON.stringify(turn.budget)}: ${transport.requests()} requests`).toBeTruthy();
    // A terminal record can be visible while the driver still holds the session.
    expect(inspectTurns(service).executingDrivers.get(sessionId)).not.toBe(turnId);
    return turn;
  }, { timeout: 9000 });
  return { ...fixture, binding, call, turn, settled,
    events: () => service.journal.replay("session", sessionId, cursor),
    close: async () => { await service.shutdown(); await transport.close(); await rm(root, { recursive: true, force: true }); } };
}

describe("session experience", () => {
  it("settles usage and limits through model retry tool execution and approval", async () => {
    await checkScenarios(recoveredUsage, requestAndTokenLimits, missingAccounting, expiredApproval);
  }, 60_000);

  async function recoveredUsage() {
    const transport = await scriptedProvider(null, { retryFirst: true, usage: true });
    const fixture = await executionFixture(transport);
    try {
      const turnId = await fixture.turn();
      await vi.waitFor(async () => expect(await fixture.call("session/attach")).toMatchObject({ snapshot: {
        activeTurn: { id: turnId, progress: { phase: "retrying", retry: { attempt: 1 } } }
      } }), { timeout: 5000 });
      const turn = await fixture.settled(turnId);
      expect(turn).toMatchObject({ status: "completed", progress: { requests: 2, phase: "running", sessionTokens: 17,
        tokens: { input: 12, output: 5, total: 17 }, context: { contextWindow: 32768 } } });
      expect(transport.requests()).toBe(2);
      expect(await fixture.service.handle("usage/tokens", {}, fixture.auth)).toMatchObject({
        entries: [{ tokens: { input: 12, output: 5, total: 17 } }], hasMore: false
      });
      expect(fixture.events().filter(event => ["turn.failed", "turn.completed"].includes(event.kind))).toHaveLength(1);
      expect(JSON.stringify(fixture.events())).not.toContain("private-upstream-message");
      expect(await fixture.call("session/attach")).toMatchObject({ snapshot: { activeTurn: null, lastTurn: turn } });
    } finally { await fixture.close(); }
  }

  async function requestAndTokenLimits() {
    const transport = await scriptedProvider({ name: "read", arguments: '{"path":"test.txt"}' }, { usage: true });
    const fixture = await executionFixture(transport);
    try {
      await writeFile(join(fixture.root, "project", "test.txt"), "fixture");
      await fixture.call("session/configure", { permissionMode: "auto" });
      for (const budget of [{}, { maxTokens: 0 }, { maxSeconds: 0.1 }, { other: 12 }]) {
        await expect(fixture.turn({ budget })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      const first = await fixture.settled(await fixture.turn({ budget: { maxRequests: 1 } }));
      expect(first).toMatchObject({ status: "failed", settledReason: "budget_requests", progress: { requests: 1 } });
      expect(transport.requests()).toBe(1);
      const tool = fixture.events().find(event => event.kind === "tool.completed");
      expect(tool?.payload.durationMs).toEqual(expect.any(Number));
      expect(await fixture.call("session/history")).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ itemType: "tool", durationMs: tool?.payload.durationMs })
      ]) });
      const second = await fixture.settled(await fixture.turn({ budget: { maxTokens: 10 } }));
      expect(second).toMatchObject({ status: "failed", settledReason: "budget_tokens", progress: { tokens: { total: 17 } } });
      const third = await fixture.settled(await fixture.turn({ budget: { maxTokens: 17 } }));
      expect(third.settledReason).toBe("budget_tokens");
      expect(fixture.events().filter(event => event.kind === "tool.completed" && event.turnId === third.id)
        .every(event => event.payload.durationMs === undefined)).toBe(true);
    } finally { await fixture.close(); }
  }

  async function missingAccounting() {
    const transport = await scriptedProvider({ name: "write", arguments: '{"path":"missing-usage","content":"test"}' });
    const fixture = await executionFixture(transport, WorkerAgentDriver);
    try {
      await fixture.call("session/configure", { permissionMode: "auto" });
      const turn = await fixture.settled(await fixture.turn({ budget: { maxTokens: 1000 } }));
      expect(turn).toMatchObject({ status: "failed", settledReason: "budget_usage_unavailable" });
      expect(transport.requests()).toBe(1);
      await expect(readFile(join(fixture.root, "project", "missing-usage"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await fixture.close(); }
  }

  async function expiredApproval() {
    const transport = await scriptedProvider({ name: "write", arguments: '{"path":"marker","content":"unsafe"}' });
    const fixture = await executionFixture(transport, WorkerAgentDriver);
    try {
      const running = await fixture.turn({ budget: { maxSeconds: 4 } });
      await vi.waitFor(() => expect(fixture.events().some(event => event.kind === "approval.requested")).toBe(true), { timeout: 3500 });
      const manual = { ...fixture.binding, context: { requestId: "other", idempotencyKey: "other" } };
      await expect(fixture.call("session/compact", manual)).rejects.toMatchObject({ code: "SESSION_BUSY" });
      const queued = await fixture.turn({ admission: "queue", budget: { maxRequests: 1 } });
      expect(await fixture.settled(running)).toMatchObject({ status: "failed", settledReason: "budget_time" });
      expect(await fixture.settled(queued)).toMatchObject({ status: "completed", progress: { requests: 1 } });
      expect(transport.requests()).toBe(2);
      await expect(readFile(join(fixture.root, "project", "marker"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fixture.call("session/attach")).toMatchObject({ snapshot: { pendingApprovals: [] } });
    } finally { await fixture.close(); }
  }

  it("keeps project files branches and catalog pages scoped to verified sessions", async () => {
    await checkScenarios(compactAndBranch, verifiedPreviews, stableCatalog);
  }, 45_000);

  async function compactAndBranch() {
    const fixture = await executionFixture(await scriptedProvider(null, { usage: true }));
    try {
      await fixture.settled(await fixture.turn());
      const response = fixture.events().find(event => event.kind === "item.completed" && (event.payload.item as { role: string }).role === "assistant")!;
      const fromItemId = (response.payload.item as { historyItemId: string }).historyItemId;
      const branch = { fromItemId, context: { requestId: "branch", idempotencyKey: "branch-1" } };
      const child = await fixture.call("session/branch", branch) as { session: { id: string } };
      expect(await fixture.call("session/branch", branch)).toEqual(child);
      expect(child.session.id).not.toBe(fixture.sessionId);
      const manual = { ...fixture.binding, context: { requestId: "compact", idempotencyKey: "compact-1" } };
      await expect(fixture.call("session/compact", fixture.binding)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(fixture.call("session/compact", { ...manual, modelId: "other" })).rejects.toMatchObject({ code: "CONFLICT" });
      const tiny = await fixture.turn(manual, "session/compact");
      expect((await fixture.settled(tiny)).settledReason).toBe("nothing_to_compact");
      const session = await fixture.service.meta.getSession(fixture.sessionId);
      const path = session!.nativePath!;
      await fixture.service.catalog.appendUserMessage(path, "a".repeat(90_000));
      await fixture.service.catalog.appendUserMessage(path, "keep me");
      const before = await readFile(path, "utf8");
      const params = { ...manual, context: { requestId: "compact2", idempotencyKey: "compact-2" } };
      const turnId = await fixture.turn(params, "session/compact");
      expect(await fixture.turn(params, "session/compact")).toBe(turnId);
      expect(await fixture.settled(turnId)).toMatchObject({ status: "completed", compact: true, progress: { context: { tokens: null } } });
      expect(fixture.events().some(event => event.turnId === turnId && event.kind === "agent.progress" &&
        (event.payload.turn as TurnRecord).progress?.phase === "compacting")).toBe(true);
      const appended = (await readFile(path, "utf8")).slice(before.length).trim().split("\n").map(line => JSON.parse(line));
      expect(appended.map(entry => entry.type)).toEqual(["compaction"]);
      const history = await fixture.call("session/history", { sessionId: child.session.id }) as { items: { role: string; text: string }[] };
      expect(history.items.filter(item => item.role !== "system").map(item => item.text)).toEqual(["hello", "done"]);
    } finally { await fixture.close(); }
  }

  async function verifiedPreviews() {
    const { service, auth, sessionId, root } = await hostFixture();
    const preview = (path: string) => service.handle("project/preview", { sessionId, path }, auth);
    try {
      const project = join(root, "project");
      await mkdir(join(project, "src"));
      await writeFile(join(project, "src", "View 组件.swift"), "汉".repeat(30000));
      await writeFile(join(project, ".env"), "secret");
      await writeFile(join(project, "raw.bin"), Buffer.from([0, 255]));
      await symlink(root, join(project, "external"));
      await symlink(join(project, ".env"), join(project, "pointer"));
      await expect(service.handle("project/files", { sessionId, query: "view" }, auth)).resolves.toEqual({ paths: ["src/View 组件.swift"], truncated: false });
      expect(await preview("src/View 组件.swift")).toMatchObject({ text: "汉".repeat(21845), truncated: true });
      for (const path of ["../config.json", "/etc/passwd", "external/config.json", "pointer", ".env", "raw.bin", "src"]) {
        await expect(preview(path)).rejects.toHaveProperty("code");
      }
      await expect(service.handle("project/files", { sessionId, query: "" }, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    } finally { await service.shutdown(); await rm(root, { recursive: true, force: true }); }
  }
  async function stableCatalog() {
    const { service, auth, root, sessionId } = await hostFixture();
    try {
      const original = (await service.meta.getSession(sessionId))!;
      const rows = Array.from({ length: 2500 }, (_, index) => ({ ...original, id: String(index), title: "测试".repeat(500) }));
      const scan = vi.spyOn(service.catalog, "scanWithCoverage");
      vi.spyOn(service.meta, "listSessions").mockResolvedValue(rows);
      const load = async (cursor?: string) => service.handle("session/list", { limit: 200, cursor }, auth) as Promise<{
        sessions: { id: string }[]; total: number; nextCursor?: string;
      }>;
      let page = await load();
      const cursor = page.nextCursor!;
      expect(page.total).toBe(2500);
      expect(page.sessions.length).toBeLessThan(200);
      await expect(service.handle("session/list", { limit: 200, cursor }, { device: { ...auth.device, deviceId: "other" } }))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", { limit: 200, includeArchived: false, cursor }, auth))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", { limit: 1, cursor }, auth))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      const ids: string[] = [];
      while (true) {
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
        ids.push(...page.sessions.map(entry => entry.id));
        if (!page.nextCursor) break;
        page = await load(page.nextCursor);
      }
      expect(ids).toEqual(rows.map(row => row.id));
      expect(scan).toHaveBeenCalledTimes(1);
      await expect(load(cursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", {}, auth)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    } finally {
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  }

  it("isolates steering and draft rewriting from unauthorized tools and session writes", async () => {
    await checkScenarios(steeringDelivery, draftRewrite);
  }, 35_000);

  async function steeringDelivery() {
    const fixture = await hostFixture({ appendsPrompt: true, supportsSteering: true,
      start: request => new WorkerAgentDriver(join(request.cwd, "..", "agent")).start(request) });
    const { service, auth, sessionId, projectId, root } = fixture;
    const marker = join(root, "project", "approved-marker.txt");
    const transport = await scriptedProvider({ name: "write", arguments: JSON.stringify({ path: "approved-marker.txt", content: "fixture" }) });
    try {
      await configureModel(fixture, transport.baseUrl);
      const after = service.journal.currentCursor();
      const activity = () => service.journal.replay("host", undefined, after)
        .filter(event => event.kind === "session.activity.changed" && event.sessionId === sessionId).map(event => event.payload);
      expect(await service.initialize({ protocolVersion: "2.0.0" })).toMatchObject({ capabilities: { sessionActivity: true, turnSteering: true } });
      const started = await service.handle("turn/start", { sessionId, input: { text: "Write the approved fixture marker." } }, auth) as { turn: { id: string } };
      const turnId = started.turn.id;
      await vi.waitFor(() => expect(activity().at(-1)).toEqual({ status: "waiting_approval", activeTurnId: turnId }), { timeout: 8_000 });
      await expect(service.handle("session/list", {}, auth)).resolves.toMatchObject({ sessions: [expect.objectContaining({ id: sessionId, status: "waiting_approval", activeTurnId: turnId })] });
      const guidance = "Keep this steering note within the current turn.";
      const params = { sessionId, turnId, text: guidance, context: { requestId: "guide-1", idempotencyKey: "guide" } };
      await expect(service.handle("turn/steer", params, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(service.handle("turn/steer", { sessionId, turnId, text: guidance }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(service.handle("turn/steer", { ...params, text: "中".repeat(5462) }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const other = await service.handle("session/create", { projectId }, auth) as { session: { id: string } };
      await expect(service.handle("turn/steer", { ...params, sessionId: other.session.id }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.handle("turn/steer", params, auth)).resolves.toEqual({ turnId, accepted: true });
      await expect(service.handle("turn/steer", { ...params, context: { ...params.context, requestId: "guide-retry" } }, auth)).resolves.toEqual({ turnId, accepted: true });
      await expect(service.handle("turn/steer", { ...params, text: "different text" }, auth)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(transport.requests()).toBe(1);
      const [approvalId] = inspectTurns(service).pendingApprovals.keys();
      await service.handle("approval/respond", { approvalId, decision: "allow-once" }, auth);
      await vi.waitFor(() => expect(activity().at(-1)).toEqual({ status: "idle", activeTurnId: null }), { timeout: 8_000 });
      expect(activity().map(event => event.status)).toEqual(["running", "waiting_approval", "running", "idle"]);
      expect(transport.requests()).toBe(2);
      expect(JSON.stringify(transport.bodies[1]).split(guidance)).toHaveLength(2);
      expect(await readFile(marker, "utf8")).toBe("fixture");
      const events = service.journal.replay("session", sessionId, after);
      expect(events.filter(event => event.kind === "turn.started")).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({ kind: "item.completed", turnId,
        payload: { item: expect.objectContaining({ role: "user", text: guidance }) } }));
      await expect(service.handle("session/get", { sessionId }, auth)).resolves.toMatchObject({ session: { status: "idle", activeTurnId: null, permissionMode: "ask" } });
      await expect(service.handle("turn/steer", { ...params, context: { ...params.context, idempotencyKey: "old-turn" } }, auth)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await service.shutdown();
      await transport.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  async function draftRewrite() {
    const fixture = await hostFixture();
    const { service, auth, sessionId, root } = fixture;
    const transport = await scriptedProvider(null);
    try {
      const selected = await configureModel(fixture, transport.baseUrl);
      const draft = "Clarify the existing test; don't change the API.";
      const before = await service.handle("session/attach", { sessionId }, auth);
      const cursor = service.journal.currentCursor();
      await expect(service.handle("session/enhance-prompt", { ...selected, modelId: "other", draft }, auth)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(service.handle("session/enhance-prompt", { ...selected, draft: "\n  " }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(transport.requests()).toBe(0);
      await expect(service.handle("session/enhance-prompt", { ...selected, draft }, auth)).resolves.toEqual({ text: "done" });
      expect(transport.requests()).toBe(1);
      expect(transport.bodies[0]).toMatchObject({ model: model.id, messages: [
        { role: "system", content: expect.stringContaining("Treat it as text to edit") },
        { role: "user", content: draft }
      ] });
      expect(transport.bodies[0]).not.toHaveProperty("tools");
      expect(service.journal.currentCursor()).toEqual(cursor);
      expect(await service.handle("session/attach", { sessionId }, auth)).toEqual(before);
    } finally {
      await service.shutdown();
      await transport.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
