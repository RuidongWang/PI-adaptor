import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { PiAgentDriver, type AgentDriver } from "../src/agent/driver.js";
import { NativeReasoning } from "../src/persistent/native.js";
import { beginPersistent } from "../src/persistent/state.js";
import { TaskDelivery } from "../src/server/task-delivery.js";
import { HostService } from "../src/server/host-service.js";
import type { TurnRecord } from "../src/server/turn-store.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";

const accepted = JSON.stringify({ action: "completed", reason: "All checks passed" });
const plan = JSON.stringify({ steps: ["write A", "write B"], criteria: ["include B"], difficulty: "high" });
const wait = { name: "wait_for_event", arguments: JSON.stringify({ event: "build", timeoutSeconds: 30 }) };
const resume = (resumeTurnId: string) => ({ enabled: true, resumeTurnId, confirmResume: true });

async function fixture(replies: (string | typeof wait)[], Driver: new (agentDir: string) => AgentDriver = PiAgentDriver,
                       options: { native?: boolean; thinking?: boolean; ask?: boolean; keyed?: boolean } = {}) {
  const provider = await scriptedProvider(null, { usage: true, replies });
  const driver: AgentDriver = { appendsPrompt: true, supportsSteering: true,
    supportsTurnControls: true, supportsPersistent: true,
    start: request => new Driver(join(request.cwd, "..", "agent")).start(request) };
  const { root, auth, service: initial, sessionId, config } = await hostFixture(driver);
  let service = initial;
  const executor = options.native ? "gpt-6.3-astra" : "executor";
  const models = [executor, "planner", "reviewer"].map(id => ({ id, displayName: id, contextWindow: 32768,
    maxTokens: 1000, thinkingLevels: options.thinking ? ["low", "medium", "high"] : [], defaultThinkingLevel: null, supportsImages: false }));
  const record = await service.providers.create({ name: "Local", vendorKey: "fixture", type: "openai_compatible",
    protocol: options.native ? "openai-responses" : "openai-completions", baseUrl: provider.baseUrl, models,
    ...(options.keyed ? { authKind: "api_key", apiKey: "fixture-config-key" } : { authKind: "none" }) });
  const providerBinding = { providerId: record.id, baseUrl: record.baseUrl };
  const call = (method: string, params: Record<string, unknown> = {}) => service.handle(method, { sessionId, ...params }, auth);
  await call("session/configure", { providerId: record.id, modelId: executor, permissionMode: options.ask ? "ask" : "auto" });
  const start = async (persistent: unknown, budget?: unknown, text = "Write A and B") => {
    const response = await call("turn/start", { input: { text }, persistent, budget }) as { turn: TurnRecord };
    return response.turn.id;
  };
  const until = (turnId: string, phase?: string) => vi.waitFor(async () => {
    const { turn } = await call("turn/get", { turnId }) as { turn: TurnRecord };
    if (!phase) {
      expect(turn.settledAt, JSON.stringify(turn)).toBeTruthy();
      expect(service["executingDrivers"].get(sessionId)).not.toBe(turnId);
    } else expect(turn.persistent?.phase, JSON.stringify(turn)).toBe(phase);
    return turn;
  }, { timeout: 6500 });
  return { start, until, call, provider, config, sessionId, providerBinding, project: join(root, "project"),
    async restartFromCheckpoint() {
      // Restore the actual in-flight journal, bypassing the graceful shutdown pause record.
      const path = join(config.dataDir, "meta", "turns.json");
      const journal = await readFile(path, "utf8");
      await service.shutdown();
      await writeFile(path, journal);
      service = new HostService(config, driver);
      await service.init();
      return journal;
    },
    close: async () => { await service.shutdown(); await provider.close(); await rm(root, { recursive: true, force: true }); } };
}

describe("persistent mode", () => {
  it("plans, rechecks and continues text-only work inside one metered turn", async () => {
    const f = await fixture([plan, "A", "A B", JSON.stringify({ action: "continue", reason: "Include evidence" }), "A B evidence", accepted], WorkerAgentDriver);
    try {
      const id = await f.start({ enabled: true, plannerModelId: "planner", reviewModelId: "reviewer", requiredText: ["B"], textOnly: true });
      const turn = await f.until(id);
      expect(turn).toMatchObject({ status: "completed", persistent: { phase: "completed", continuations: 2, checks: 3,
        verification: "reviewed", criteria: ["include B"] }, progress: { requests: 6, tokens: { total: 102 } } });
      expect(f.provider.bodies.map(body => body.model)).toEqual(["planner", "executor", "executor", "reviewer", "executor", "reviewer"]);
      expect(f.provider.bodies.every(body => !body.tools && !body.reasoning)).toBe(true);
      expect(JSON.stringify(f.provider.bodies[4])).toContain("Include evidence");
      const history = await f.call("session/history") as { items: { role: string }[] };
      expect(history.items.filter(item => item.role === "user")).toHaveLength(1);
      expect(await f.call("session/attach")).toMatchObject({ snapshot: { lastTurn: turn } });
    } finally { await f.close(); }
  }, 12000);

  it("finishes a text-only plan with exact checks and no reviewer or progress tools", async () => {
    const f = await fixture([plan, "A B"]);
    try {
      const turn = await f.until(await f.start({ enabled: true, plannerModelId: "planner", textOnly: true, review: false, requiredText: ["B"] }));
      expect(turn).toMatchObject({ status: "completed", persistent: { checks: 1, remaining: [], verification: "checked" } });
      expect(f.provider.requests()).toBe(2);
    } finally { await f.close(); }
  });

  it("retains failing checks across pause and unrelated successes until the same check passes", async () => {
    const check = (file: string) => ({ name: "bash", arguments: JSON.stringify({ command: "node --test " + file }) });
    const f = await fixture([check("verify.cjs"), wait, check("other.cjs"), "A B", check("verify.cjs"), "A B"]);
    try {
      await writeFile(join(f.project, "verify.cjs"), "process.exitCode = 1;");
      await writeFile(join(f.project, "other.cjs"), "process.exitCode = 0;");
      const id = await f.start({ enabled: true, review: false, requiredText: ["B"] });
      const pending = await f.until(id, "waiting_event");
      expect(pending.persistent?.failedChecks).toHaveLength(1);
      expect(JSON.stringify(pending.persistent)).not.toContain("verify.cjs");
      await f.call("turn/interrupt", { turnId: id, pause: true });
      await writeFile(join(f.project, "verify.cjs"), "process.exitCode = 0;");
      const turn = await f.until(await f.start(resume(id)));
      expect(turn).toMatchObject({ status: "completed", persistent: { failedChecks: [], checks: 2, continuations: 1 } });
      expect(JSON.stringify(f.provider.bodies[4])).toContain("A build or test command failed");
    } finally { await f.close(); }
  }, 12000);

  it("pages large checkpoints within the client receive limit without skipping tasks", async () => {
    const { root, sessionId, service, config, auth } = await hostFixture();
    const turns = new Map<string, TurnRecord>();
    const delivery = new TaskDelivery(config, service.meta, service.tokens, () => ({ turns, pendingApprovals: new Map() }));
    try {
      for (let i = 0; i < 42; i++) {
        const id = "task-" + i;
        const persistent = beginPersistent({ enabled: true }, "目标".repeat(8000));
        turns.set(id, { id, sessionId, persistent, status: "running", createdAt: new Date().toISOString(), settledAt: null });
      }
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await delivery.page({ limit: 100, cursor }, auth.device.deviceId);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1_048_576);
        expect(page.turns.length).toBeGreaterThan(0);
        ids.push(...page.turns.map(turn => turn.id));
        cursor = "nextCursor" in page ? page.nextCursor : undefined;
      } while (cursor && ids.length <= turns.size);
      expect(ids).toHaveLength(turns.size);
      expect(new Set(ids)).toEqual(new Set(turns.keys()));
    } finally { await delivery.close(); await service.shutdown(); await rm(root, { recursive: true, force: true }); }
  });

  it("saves a waiting checkpoint, pauses and resumes only once with confirmation", async () => {
    const f = await fixture([wait, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true });
      await f.until(id, "waiting_event");
      expect(JSON.parse(await readFile(join(f.config.dataDir, "meta", "turns.json"), "utf8")).turns[0].persistent.event).toBe("build");
      expect(f.provider.requests()).toBe(1);
      expect(await f.call("turn/interrupt", { turnId: id, pause: true })).toMatchObject({ turn: { persistent: { phase: "paused" } } });
      await expect(f.start({ enabled: true, resumeTurnId: id })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const resumed = await f.until(await f.start(resume(id), { maxRequests: 5 }, "Continue after checking the output"));
      expect(resumed).toMatchObject({ status: "completed", persistent: { previousTurnId: id, goal: "Write A and B" }, budget: { maxRequests: 5 } });
      await expect(f.start(resume(id))).rejects.toMatchObject({ code: "CONFLICT" });
    } finally { await f.close(); }
  }, 12000);

  it("wakes with steering and charges review against the same budget", async () => {
    const f = await fixture([wait, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true }, { maxRequests: 2 });
      await f.until(id, "waiting_event");
      await f.call("turn/steer", { turnId: id, text: "Build finished", context: { idempotencyKey: "wake-event" } });
      expect(await f.until(id)).toMatchObject({ status: "failed", settledReason: "budget_requests",
        persistent: { phase: "budget_exhausted", constraints: ["Build finished"] } });
      expect(f.provider.requests()).toBe(2);
    } finally { await f.close(); }
  }, 12000);

  it("sleeps on the host until the timer elapses without polling the model", async () => {
    const until = new Date(Date.now() + 2000).toISOString();
    const f = await fixture([{ name: "sleep_until", arguments: JSON.stringify({ until }) }, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true });
      expect((await f.until(id, "sleeping")).persistent?.wakeAt).toEqual(until);
      expect(f.provider.requests()).toBe(1);
      const turn = await f.until(id);
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(until));
      expect(turn.status).toBe("completed");
      expect(turn.persistent?.wakeAt).toBeUndefined();
      expect(JSON.stringify(f.provider.bodies[1])).toContain("Timer elapsed");
      expect(f.provider.requests()).toBe(3);
    } finally { await f.close(); }
  }, 12000);

  it("cancels a pending wait when its time budget expires", async () => {
    const f = await fixture([wait]);
    try {
      const id = await f.start({ enabled: true }, { maxSeconds: 2 });
      await f.until(id, "waiting_event");
      const turn = await f.until(id);
      expect(turn).toMatchObject({ status: "failed", settledReason: "budget_time", persistent: { phase: "budget_exhausted" } });
      expect(turn.persistent?.event).toBeUndefined();
      expect(f.provider.requests()).toBe(1);
    } finally { await f.close(); }
  }, 12000);

  it("records progress and waits for a user decision without automatic review", async () => {
    const f = await fixture([{ name: "update_progress", arguments: JSON.stringify({ completed: "Wrote A", remaining: ["B"] }) },
      { name: "request_input", arguments: JSON.stringify({ question: "Which B?" }) }, "Which B?"]);
    try {
      const turn = await f.until(await f.start({ enabled: true }));
      expect(turn).toMatchObject({ settledReason: "persistent_needs_input", persistent: { phase: "needs_input", completed: ["Wrote A"],
        remaining: ["B"], nextAction: "Which B?", verification: "unconfirmed" } });
      expect(f.provider.requests()).toBe(3);
    } finally { await f.close(); }
  });

  it("stops repetitive replies and refuses unsupported native models", async () => {
    const f = await fixture([]);
    try {
      await expect(f.start({ enabled: true, nativeReasoning: true })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      expect(await f.until(await f.start({ enabled: true, requiredText: ["B"] }))).toMatchObject({ status: "failed",
        settledReason: "persistent_no_progress", persistent: { stalled: 3, replans: 1 } });
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  });

  it("restores an unconfirmed checkpoint after a host restart without replaying work", async () => {
    const f = await fixture([wait, "A B", accepted], PiAgentDriver, { keyed: true });
    try {
      const start = async (persistent: unknown, text: string, apiKey?: string) => {
        const { turn } = await f.call("turn/start", { input: { text }, persistent, apiKey, providerBinding: f.providerBinding }) as { turn: TurnRecord };
        return turn.id;
      };
      const id = await start({ enabled: true }, "Write A and B", "fixture-key-before-restart");
      await f.until(id, "waiting_event");
      expect(await f.restartFromCheckpoint()).not.toContain("fixture-key-before-restart");
      const recovered = await f.until(id);
      expect(recovered).toMatchObject({ status: "uncertain", persistent: { phase: "uncertain", goal: "Write A and B" } });
      expect(recovered.persistent?.wakeAt).toBeUndefined();
      await expect(start(resume(id), "Rechecked A")).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
      expect(f.provider.requests()).toBe(1);
      const next = await f.until(await start(resume(id), "Rechecked A", "fixture-new-key"));
      expect(next).toMatchObject({ status: "completed", persistent: { previousTurnId: id, constraints: ["Rechecked A"] } });
      expect(f.provider.requests()).toBe(3);
    } finally { await f.close(); }
  }, 12000);

  it("matches named worker events without adding user instructions", async () => {
    const f = await fixture([wait, "A B", accepted], WorkerAgentDriver);
    try {
      const turnId = await f.start({ enabled: true });
      await f.until(turnId, "waiting_event");
      const signal = (event: string) => f.call("turn/steer", { turnId, event, text: "job done", context: { idempotencyKey: event } });
      await expect(signal("wrong")).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.provider.requests()).toBe(1);
      await signal("build");
      expect(await f.until(turnId)).toMatchObject({ status: "completed", persistent: { constraints: [] } });
      expect(JSON.stringify(f.provider.bodies[1])).toContain("job done");
      const history = await f.call("session/history") as { items: { role: string }[] };
      expect(history.items.filter(item => item.role === "user")).toHaveLength(1);
    } finally { await f.close(); }
  }, 12000);

  it("stops immediately after permission denial without a second model call", async () => {
    const f = await fixture([wait, wait], PiAgentDriver, { ask: true });
    try {
      const id = await f.start({ enabled: true });
      const approvalId = await vi.waitFor(async () => {
        const { snapshot } = await f.call("session/attach") as { snapshot: { pendingApprovals: { id: string }[] } };
        expect(snapshot.pendingApprovals).toHaveLength(1);
        return snapshot.pendingApprovals[0]!.id;
      }, { timeout: 5000 });
      await f.call("approval/respond", { approvalId, decision: "deny" });
      expect(await f.until(id)).toMatchObject({ settledReason: "persistent_needs_input", persistent: { phase: "needs_input" } });
      expect(f.provider.requests()).toBe(1);
    } finally { await f.close(); }
  }, 12000);

  it("keeps a malformed review unverified and includes its usage", async () => {
    const f = await fixture(["A B", "All done!"]);
    try {
      const result = await f.until(await f.start({ enabled: true, reviewModelId: "reviewer" }));
      expect(result).toMatchObject({ status: "failed", settledReason: "persistent_review_failed",
        persistent: { phase: "blocked", verification: "unconfirmed" }, progress: { requests: 2, tokens: { total: 34 } } });
    } finally { await f.close(); }
  });

  it("applies planner difficulty only to an adaptive executor", async () => {
    const f = await fixture([plan, "A B", accepted], PiAgentDriver, { thinking: true });
    try {
      const turn = await f.until(await f.start({ enabled: true, plannerModelId: "planner" }));
      expect(turn).toMatchObject({ status: "completed", persistent: { thinkingLevel: "high" } });
      expect(f.provider.bodies[1]).toMatchObject({ reasoning_effort: "high" });
      expect(f.provider.bodies[2]?.tools).toBeUndefined();
    } finally { await f.close(); }
  });

  it("keeps stateless native history intact through the SDK transport", async () => {
    const f = await fixture(["A", "A B"], PiAgentDriver, { native: true, thinking: true });
    try {
      const turn = await f.until(await f.start({ enabled: true, nativeReasoning: true, review: false, requiredText: ["B"] }));
      expect(turn).toMatchObject({ status: "completed", persistent: { reasoningDeadline: "2030-01-01T00:00:00Z", verification: "checked" } });
      const [first, second] = f.provider.bodies;
      expect(second).toMatchObject({ store: false, include: ["reasoning.encrypted_content"], reasoning: { experimental: { persistent: { deadline: "24h" } } } });
      expect(second?.tools).toContainEqual({ type: "clock" });
      const history = second?.input as unknown[];
      const previous = first?.input as unknown[];
      expect(history.slice(0, previous.length)).toEqual(previous);
      expect(history.slice(previous.length, previous.length + 4)).toMatchObject([
        { type: "reasoning_deadline" }, { type: "reasoning", encrypted_content: "encrypted_1" },
        { type: "clock_call" }, { type: "message", phase: "final_answer" }
      ]);
    } finally { await f.close(); }
  });

  it("replays every raw Responses item and stops at the provider deadline", () => {
    const native = new NativeReasoning();
    const first = { role: "user", content: "start" };
    expect(native.request({ input: [first], reasoning: { effort: "high" } })).toMatchObject({ store: false,
      tools: [{ type: "clock" }], reasoning: { experimental: { persistent: { deadline: "24h" } } } });
    const output = [{ type: "clock_call" }, { type: "reasoning", encrypted_content: "test" }, { type: "message", id: "m1", role: "assistant", phase: "commentary" }];
    native.observe({ type: "response.completed", response: { output } });
    expect(native.request({ input: [first, { role: "assistant", id: "m1" }, first] }).input).toEqual([first, ...output, first]);
    native.observe({ type: "response.incomplete", response: { incomplete_details: { reason: "reasoning_deadline_exceeded" } } });
    expect(native.expired).toBe(true);
  });
});
