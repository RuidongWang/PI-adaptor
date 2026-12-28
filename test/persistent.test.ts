import { inspectTurns } from "./fixtures/turn-inspection.js";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { TurnMonitor } from "../src/agent/turn-progress.js";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { PiAgentDriver, type AgentDriver } from "../src/agent/driver.js";
import { NativeReasoning } from "../src/persistent/native.js";
import { beginPersistent, persistentBudget } from "../src/persistent/state.js";
import { TaskDelivery } from "../src/server/task-delivery.js";
import { HostService } from "../src/server/host-service.js";
import { TurnStore, type TurnRecord } from "../src/server/turn-store.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";

const accepted = JSON.stringify({ action: "completed", reason: "All checks passed" });
const plan = JSON.stringify({ steps: ["write A", "write B"], criteria: ["include B"], difficulty: "high" });
const wait = { name: "wait_for_event", arguments: JSON.stringify({ event: "build", timeoutSeconds: 30 }) };
const resume = (resumeTurnId: string) => ({ enabled: true, resumeTurnId, confirmResume: true });

async function fixture(replies: (string | typeof wait | Promise<string | typeof wait>)[], Driver: new (agentDir: string) => AgentDriver = PiAgentDriver,
                       options: { native?: boolean; thinking?: boolean; ask?: boolean; keyed?: boolean; usage?: boolean } = {}) {
  const provider = await scriptedProvider(null, { usage: options.usage ?? true, replies });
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
      expect(inspectTurns(service).executingDrivers.get(sessionId)).not.toBe(turnId);
    } else expect(turn.persistent?.phase, JSON.stringify(turn)).toBe(phase);
    return turn;
  }, { timeout: 6500 });
  return { start, until, call, provider, config, sessionId, providerBinding, project: join(root, "project"),
    async restartFromCheckpoint() {
      // Restore the actual in-flight journal, bypassing the graceful shutdown pause record.
      const records = await service["turnStore"].all();
      await service.shutdown();
      const store = new TurnStore(config.dataDir);
      try { for (const turn of records) await store.upsert(turn); } finally { store.close(); }
      const journal = JSON.stringify(records);
      service = new HostService(config, driver);
      await service.init();
      return journal;
    },
    close: async () => { await service.shutdown(); await provider.close(); await rm(root, { recursive: true, force: true }); } };
}

describe("persistent mode", () => {
  it("edits a live persistent goal in the worker and verifies only the new requirements", async () => {
    const f = await fixture([plan, wait, plan, "C", "C D", accepted], WorkerAgentDriver);
    try {
      const turnId = await f.start({ enabled: true, acceptanceCriteria: ["include A"], requiredText: ["A"] });
      await f.until(turnId, "waiting_event");
      const params = { turnId, context: { idempotencyKey: "change", expectedRevision: 0 },
        changes: { goal: "Write C and D", acceptanceCriteria: ["include C"], requiredText: ["D"],
          plannerModelId: "planner", reviewModelId: "reviewer", budget: { maxSeconds: 0, maxRequests: 6 } } };
      const receipt = await f.call("turn/update-persistent", params);
      expect(receipt).toMatchObject({ turn: { id: turnId, persistent: { revision: 1, goal: "Write C and D",
        original: { goal: "Write A and B", options: { acceptanceCriteria: ["include A"], requiredText: ["A"] } } } } });
      expect(await f.call("turn/update-persistent", params)).toEqual(receipt);
      const turn = await f.until(turnId);
      expect(turn).toMatchObject({ status: "completed", budget: { maxSeconds: 0, maxRequests: 6 }, progress: { requests: 6 },
        persistent: { criteria: ["include C"], verification: "reviewed", revision: 1 } });
      expect(f.provider.bodies.map(body => body.model)).toEqual(["executor", "executor", "planner", "executor", "executor", "reviewer"]);
      expect(JSON.stringify(f.provider.bodies[3])).toContain("Write C and D");
      const messages = f.provider.bodies[5]!.messages as { content: string }[];
      expect(JSON.parse(messages.at(-1)!.content)).toMatchObject({ goal: "Write C and D", criteria: ["include C"], requiredText: ["D"] });
      await expect(f.call("turn/update-persistent", { ...params, context: { idempotencyKey: "late", expectedRevision: 1 } }))
        .rejects.toMatchObject({ code: "CONFLICT" });
    } finally { await f.close(); }
  }, 15000);

  it("edits limits without waking a wait, rejects stale revisions and retains the original across resume", async () => {
    const f = await fixture([plan, wait, plan, "C"]);
    try {
      const turnId = await f.start({ enabled: true }, { maxRequests: 3 });
      await f.until(turnId, "waiting_event");
      const edit = (key: string, revision: number, changes: unknown) => f.call("turn/update-persistent", {
        turnId, changes, context: { idempotencyKey: key, expectedRevision: revision }
      });
      await expect(edit("empty", 0, { goal: "   " })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(edit("expired", 0, { budget: { maxRequests: 1 } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(edit("budget", 0, { budget: { maxTokens: 0, maxSeconds: 0 } })).resolves.toMatchObject({ turn: {
        budget: { maxRequests: 0 }, persistent: { revision: 1, phase: "waiting_event" }, progress: { requests: 2 } } });
      await expect(edit("stale", 0, { goal: "wrong" })).rejects.toMatchObject({ code: "CONFLICT" });
      await f.call("turn/interrupt", { turnId, pause: true });
      await expect(edit("paused", 1, { review: false, goal: "C", acceptanceCriteria: [], requiredText: ["C"], budget: { maxRequests: 4 } }))
        .resolves.toMatchObject({ turn: { persistent: { revision: 2, phase: "paused", goal: "C", criteria: [],
          original: { goal: "Write A and B", budget: { maxRequests: 3 } } } } });
      expect(f.provider.requests()).toBe(2);
      const resumed = await f.until(await f.start(resume(turnId), undefined, "Continue"));
      expect(resumed).toMatchObject({ status: "completed", budget: { maxRequests: 4 }, persistent: { goal: "C", verification: "checked", criteria: [],
        original: { goal: "Write A and B" } } });
      await expect(edit("fork", 2, { goal: "wrong" })).rejects.toMatchObject({ code: "CONFLICT" });
    } finally { await f.close(); }
  }, 12000);

  it("ignores a stale tool call after a user edit instead of waiting on the old task", async () => {
    let finish!: (reply: typeof wait) => void;
    const response = new Promise<typeof wait>(resolve => { finish = resolve; });
    const f = await fixture([plan, response, "C"]);
    try {
      const turnId = await f.start({ enabled: true, review: false, requiredText: ["A"] });
      await vi.waitFor(() => expect(f.provider.requests()).toBe(2), { timeout: 5000 });
      await f.call("turn/update-persistent", { turnId, context: { idempotencyKey: "edit", expectedRevision: 0 },
        changes: { requiredText: ["C"] } });
      finish(wait);
      const turn = await f.until(turnId);
      expect(turn).toMatchObject({ status: "completed", progress: { requests: 3 },
        persistent: { revision: 1, verification: "checked", evidence: [], failedApproaches: [] } });
    } finally { finish(wait); await f.close(); }
  }, 12000);

  it("replans with the new goal when the first plan arrives after an edit", async () => {
    let finish!: (reply: string) => void;
    const planning = new Promise<string>(resolve => { finish = resolve; });
    const newPlan = JSON.stringify({ steps: ["write C"], criteria: ["include C"], difficulty: "low" });
    const f = await fixture([planning, newPlan, "C"]);
    try {
      const turnId = await f.start({ enabled: true, review: false });
      await vi.waitFor(() => expect(f.provider.requests()).toBe(1), { timeout: 5000 });
      await f.call("turn/update-persistent", { turnId, context: { idempotencyKey: "edit", expectedRevision: 0 },
        changes: { goal: "Write C", requiredText: ["C"] } });
      finish(plan);
      const turn = await f.until(turnId);
      expect(turn).toMatchObject({ status: "completed", progress: { requests: 3 },
        persistent: { goal: "Write C", criteria: ["include C"], verification: "checked" } });
      expect(JSON.stringify(f.provider.bodies[1])).toContain("Write C");
      expect(JSON.stringify(f.provider.bodies[2])).toContain("include C");
    } finally { finish(plan); await f.close(); }
  });

  it("discards a late successful review after an edit to the acceptance criteria", async () => {
    let finish!: (reply: string) => void;
    const review = new Promise<string>(resolve => { finish = resolve; });
    const f = await fixture([plan, "A B", review, "C", accepted]);
    try {
      const turnId = await f.start({ enabled: true });
      await vi.waitFor(() => expect(f.provider.requests()).toBe(3), { timeout: 5000 });
      await f.call("turn/update-persistent", { turnId, context: { idempotencyKey: "edit", expectedRevision: 0 },
        changes: { acceptanceCriteria: ["include C"], requiredText: ["C"] } });
      finish(accepted);
      const turn = await f.until(turnId);
      expect(turn).toMatchObject({ status: "completed", progress: { requests: 5 },
        persistent: { checks: 2, criteria: ["include C"], verification: "reviewed" } });
      expect(JSON.stringify(f.provider.bodies[3])).toContain("include C");
    } finally { finish(accepted); await f.close(); }
  });

  it("launches a queued persistent task with the edited text, settings and limits", async () => {
    const f = await fixture([plan, wait, plan, "C"]);
    try {
      const first = await f.start({ enabled: true });
      await f.until(first, "waiting_event");
      const { turn: queued } = await f.call("turn/start", { admission: "queue", input: { text: "original" },
        persistent: { enabled: true, reviewModelId: "reviewer" } }) as { turn: TurnRecord };
      const update = { turnId: queued.id, context: { idempotencyKey: "edit", expectedRevision: 0 },
        changes: { goal: "queued C", review: false, textOnly: true, acceptanceCriteria: [], requiredText: ["C"], budget: { maxRequests: 2 } } };
      await expect(f.call("turn/update-persistent", update)).resolves.toMatchObject({ turn: { status: "queued",
        budget: { maxRequests: 2 }, persistent: { goal: "queued C", original: { goal: "original" } } } });
      await f.call("turn/interrupt", { turnId: first, pause: true });
      const turn = await f.until(queued.id);
      expect(turn).toMatchObject({ status: "completed", progress: { requests: 2 },
        persistent: { revision: 1, criteria: [], verification: "checked", options: { review: false, textOnly: true } } });
      const messages = f.provider.bodies[3]!.messages as { role: string; content: string }[];
      expect(messages.filter(message => message.role === "user").map(message => message.content)).toContainEqual([{ type: "text", text: "queued C" }]);
    } finally { await f.close(); }
  });

  it("automatically plans from the goal and carries reviewed steps into a correction", async () => {
    const retry = JSON.stringify({ action: "continue", reason: "Add B", completedSteps: ["write A", "not in plan"] });
    const done = JSON.stringify({ action: "completed", reason: "Both present", completedSteps: ["write B"] });
    const f = await fixture([plan, "A", retry, "A B", done]);
    try {
      const turn = await f.until(await f.start({ enabled: true, acceptanceCriteria: ["include A"] }));
      expect(turn).toMatchObject({ status: "completed", budget: { maxSeconds: 7200, maxTokens: 1_000_000, maxRequests: 100 },
        persistent: { criteria: ["include A", "include B"], checks: 2, continuations: 1, verification: "reviewed",
          completed: ["write A", "write B"], remaining: [], stalled: 0 }, progress: { requests: 5, tokens: { total: 85 } } });
      expect(f.provider.bodies.every(body => body.model === "executor")).toBe(true);
      expect(f.provider.bodies[0]?.tools).toBeUndefined();
      expect(JSON.stringify(f.provider.bodies[0])).toContain("Write A and B");
      const lastReview = f.provider.bodies[4]?.messages as { content: string }[];
      expect(JSON.parse(lastReview.at(-1)!.content)).toMatchObject({ completed: ["write A"], remaining: ["write B"] });
    } finally { await f.close(); }
  });

  it("reports an unlimited clock with no inherited request ceiling and still meters work", async () => {
    const f = await fixture([plan, { name: "get_time", arguments: "{}" }, "A B", accepted]);
    try {
      const budget = { maxSeconds: 0, maxTokens: 0 };
      await expect(f.start(undefined, budget)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const invalid of [{ maxTokens: -1 }, { maxSeconds: 0.5 }, { maxSeconds: 86401 }, { maxRequests: null }]) {
        await expect(f.start({ enabled: true }, invalid)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      const turn = await f.until(await f.start({ enabled: true }, budget));
      expect(turn).toMatchObject({ status: "completed", budget: { ...budget, maxRequests: 0 },
        progress: { requests: 4, tokens: { total: 68 } } });
      const messages = f.provider.bodies[2]?.messages as { role: string; content: string }[];
      expect(JSON.parse(messages.find(message => message.role === "tool")!.content)).toMatchObject({
        budget: { maxSeconds: null, maxTokens: null, maxRequests: null },
        remainingSeconds: null, remainingTokens: null, remainingRequests: null
      });
    } finally { await f.close(); }
  });

  it("meters work past the default request and token ceilings when both are unlimited", async () => {
    const model = createFauxCore({});
    const monitor = new TurnMonitor(persistentBudget({ maxSeconds: 0, maxTokens: 0 }), () => {});
    const metered = monitor.metered(model.streamSimple.bind(model));
    model.setResponses(Array.from({ length: 101 }, () => fauxAssistantMessage("done")));
    const context = normalizeContext({ messages: [{ role: "user", content: "x".repeat(40_000), timestamp: Date.now() }] });
    let reported = 0;
    for (let i = 0; i < 101; i++) {
      const response = await metered(model.getModel(), context).result();
      reported += response.usage.totalTokens;
    }
    expect(reported).toBeGreaterThan(1_000_000);
    expect(monitor.snapshot()).toMatchObject({ requests: 101, tokens: { total: reported } });
    expect(monitor.stopped).toBeUndefined();
  });

  it("stops repeated clock polling despite changing timestamps and unlimited budgets", async () => {
    const clock = { name: "get_time", arguments: "{}" };
    const f = await fixture([plan, clock, clock, clock, clock, "A B", accepted]);
    try {
      const turn = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 0 }));
      expect(turn).toMatchObject({ status: "failed", settledReason: "persistent_no_progress",
        persistent: { phase: "blocked", stalled: 3 }, progress: { requests: 5 } });
      expect(f.provider.requests()).toBe(5);
    } finally { await f.close(); }
  });

  it("stops interleaved clock and progress updates that only rephrase the next action", async () => {
    const clock = { name: "get_time", arguments: "{}" };
    const update = (next: string) => ({ name: "update_progress", arguments: JSON.stringify({ next }) });
    const f = await fixture([plan, clock, update("Write A"), clock, update("Start on A"), "A B", accepted]);
    try {
      const turn = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 0 }));
      expect(turn).toMatchObject({ settledReason: "persistent_no_progress", persistent: { phase: "blocked", stalled: 3,
        completed: [], remaining: ["write A", "write B"] }, progress: { requests: 5 } });
    } finally { await f.close(); }
  });

  it("resets idle tool detection when a step is completed", async () => {
    const clock = { name: "get_time", arguments: "{}" };
    const step = { name: "update_progress", arguments: JSON.stringify({ completed: "write A" }) };
    const f = await fixture([plan, clock, clock, clock, step, clock, "A B", accepted]);
    try {
      const turn = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 0 }));
      expect(turn).toMatchObject({ status: "completed", persistent: { completed: ["write A"], stalled: 0 } });
    } finally { await f.close(); }
  });

  it("stops identical failing commands even if their error output changes", async () => {
    const command = { name: "bash", arguments: JSON.stringify({ command: "node -e 'console.log(Date.now()); process.exitCode=1'" }) };
    const f = await fixture([plan, command, command, command, command, "A B", accepted]);
    try {
      const turn = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 0 }));
      expect(turn).toMatchObject({ settledReason: "persistent_no_progress", persistent: { phase: "blocked", stalled: 3 },
        progress: { requests: 5 } });
    } finally { await f.close(); }
  });

  it("honors finite token and request budgets independently of unlimited limits", async () => {
    const f = await fixture([plan, "A B", plan, "A B"]);
    try {
      const first = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 34 }));
      expect(first).toMatchObject({ settledReason: "budget_tokens", budget: { maxSeconds: 0, maxTokens: 34, maxRequests: 100 },
        persistent: { phase: "budget_exhausted" }, progress: { requests: 2, tokens: { total: 34 } } });
      const second = await f.until(await f.start({ enabled: true }, { maxSeconds: 0, maxTokens: 0, maxRequests: 2 }));
      expect(second).toMatchObject({ settledReason: "budget_requests", persistent: { phase: "budget_exhausted" } });
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  });

  it("allows missing usage with unlimited tokens and stops with an explicit token cap", async () => {
    const f = await fixture([plan, "A B", accepted, plan], PiAgentDriver, { usage: false });
    try {
      const first = await f.until(await f.start({ enabled: true }, { maxTokens: 0 }));
      expect(first).toMatchObject({ status: "completed", progress: { requests: 3, missingUsage: true },
        budget: { maxTokens: 0, maxSeconds: 7200, maxRequests: 100 } });
      const second = await f.until(await f.start({ enabled: true }, { maxTokens: 500, maxSeconds: 0 }));
      expect(second).toMatchObject({ status: "failed", settledReason: "budget_usage_unavailable",
        persistent: { phase: "budget_exhausted" } });
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  });

  it("falls back to the original goal and user criteria if automatic planning returns plain text", async () => {
    const f = await fixture(["First write A", "A B", accepted]);
    try {
      const turn = await f.until(await f.start({ enabled: true, textOnly: true, acceptanceCriteria: ["include A"] }));
      const messages = f.provider.bodies[2]?.messages as { content: string }[];
      expect(JSON.parse(messages.at(-1)!.content)).toMatchObject({ goal: "Write A and B", remaining: ["Write A and B"], criteria: ["include A"] });
      expect(turn).toMatchObject({ status: "completed", persistent: { verification: "reviewed" } });
    } finally { await f.close(); }
  });

  it("replans and stops oscillating answers even with unlimited time and tokens", async () => {
    const f = await fixture([plan, "A", "neither", "A again", plan, "no change"]);
    try {
      const id = await f.start({ enabled: true, requiredText: ["A", "B"] }, { maxSeconds: 0, maxTokens: 0, maxRequests: 0 });
      expect(await f.until(id)).toMatchObject({ settledReason: "persistent_no_progress",
        persistent: { phase: "blocked", checks: 4, replans: 1, stalled: 3, verification: "unconfirmed" } });
      expect(f.provider.requests()).toBe(6);
    } finally { await f.close(); }
  });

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
    const f = await fixture([plan, check("verify.cjs"), wait, check("other.cjs"), "A B", check("verify.cjs"), "A B"]);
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
      expect(JSON.stringify(f.provider.bodies[5])).toContain("A build or test command failed");
    } finally { await f.close(); }
  }, 12000);

  it("pages large checkpoints within the client receive limit without skipping tasks", async () => {
    const { root, sessionId, service, config, auth } = await hostFixture();
    const turns = new Map<string, TurnRecord>();
    const delivery = new TaskDelivery(config, service.meta, service.tokens, { turns, pendingApprovals: new Map() });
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
    const f = await fixture([plan, wait, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true });
      await f.until(id, "waiting_event");
      const store = new TurnStore(f.config.dataDir);
      try { expect((await store.all())[0]?.persistent?.event).toBe("build"); } finally { store.close(); }
      expect(f.provider.requests()).toBe(2);
      expect(await f.call("turn/interrupt", { turnId: id, pause: true })).toMatchObject({ turn: { persistent: { phase: "paused" } } });
      await expect(f.start({ enabled: true, resumeTurnId: id })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const resumed = await f.until(await f.start(resume(id), { maxRequests: 5 }, "Continue after checking the output"));
      expect(resumed).toMatchObject({ status: "completed", persistent: { previousTurnId: id, goal: "Write A and B" }, budget: { maxRequests: 5 } });
      await expect(f.start(resume(id))).rejects.toMatchObject({ code: "CONFLICT" });
    } finally { await f.close(); }
  }, 12000);

  it("wakes with steering and charges review against the same budget", async () => {
    const f = await fixture([plan, wait, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true }, { maxRequests: 3 });
      await f.until(id, "waiting_event");
      await f.call("turn/steer", { turnId: id, text: "Build finished", context: { idempotencyKey: "wake-event" } });
      expect(await f.until(id)).toMatchObject({ status: "failed", settledReason: "budget_requests",
        persistent: { phase: "budget_exhausted", constraints: ["Build finished"] } });
      expect(f.provider.requests()).toBe(3);
    } finally { await f.close(); }
  }, 12000);

  it("sleeps on the host until the timer elapses without polling the model", async () => {
    const until = new Date(Date.now() + 2000).toISOString();
    const f = await fixture([plan, { name: "sleep_until", arguments: JSON.stringify({ until }) }, "A B", accepted]);
    try {
      const id = await f.start({ enabled: true });
      expect((await f.until(id, "sleeping")).persistent?.wakeAt).toEqual(until);
      expect(f.provider.requests()).toBe(2);
      const turn = await f.until(id);
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(until));
      expect(turn.status).toBe("completed");
      expect(turn.persistent?.wakeAt).toBeUndefined();
      expect(JSON.stringify(f.provider.bodies[2])).toContain("Timer elapsed");
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  }, 12000);

  it("cancels a pending wait when its time budget expires", async () => {
    const f = await fixture([plan, wait]);
    try {
      const id = await f.start({ enabled: true }, { maxSeconds: 2, maxRequests: 0, maxTokens: 0 });
      await f.until(id, "waiting_event");
      const turn = await f.until(id);
      expect(turn).toMatchObject({ status: "failed", settledReason: "budget_time", persistent: { phase: "budget_exhausted" } });
      expect(turn.persistent?.event).toBeUndefined();
      expect(f.provider.requests()).toBe(2);
    } finally { await f.close(); }
  }, 12000);

  it("records progress and waits for a user decision without automatic review", async () => {
    const f = await fixture([plan, { name: "update_progress", arguments: JSON.stringify({ completed: "Wrote A", remaining: ["B"] }) },
      { name: "request_input", arguments: JSON.stringify({ question: "Which B?" }) }, "Which B?"]);
    try {
      const turn = await f.until(await f.start({ enabled: true }));
      expect(turn).toMatchObject({ settledReason: "persistent_needs_input", persistent: { phase: "needs_input", completed: ["Wrote A"],
        remaining: ["B"], nextAction: "Which B?", verification: "unconfirmed" } });
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  });

  it("stops repetitive replies and refuses unsupported native models", async () => {
    const f = await fixture([plan, "A", "A", "A", plan, "A"]);
    try {
      await expect(f.start({ enabled: true, nativeReasoning: true })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      expect(await f.until(await f.start({ enabled: true, requiredText: ["B"] }))).toMatchObject({ status: "failed",
        settledReason: "persistent_no_progress", persistent: { stalled: 3, replans: 1 } });
      expect(f.provider.requests()).toBe(6);
    } finally { await f.close(); }
  });

  it("restores an unconfirmed checkpoint after a host restart without replaying work", async () => {
    const f = await fixture([plan, wait, "A B", accepted], PiAgentDriver, { keyed: true });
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
      expect(f.provider.requests()).toBe(2);
      const next = await f.until(await start(resume(id), "Rechecked A", "fixture-new-key"));
      expect(next).toMatchObject({ status: "completed", persistent: { previousTurnId: id, constraints: ["Rechecked A"] } });
      expect(f.provider.requests()).toBe(4);
    } finally { await f.close(); }
  }, 12000);

  it("matches named worker events without adding user instructions", async () => {
    const f = await fixture([plan, wait, "A B", accepted], WorkerAgentDriver);
    try {
      const turnId = await f.start({ enabled: true });
      await f.until(turnId, "waiting_event");
      const signal = (event: string) => f.call("turn/steer", { turnId, event, text: "job done", context: { idempotencyKey: event } });
      await expect(signal("wrong")).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.provider.requests()).toBe(2);
      await signal("build");
      expect(await f.until(turnId)).toMatchObject({ status: "completed", persistent: { constraints: [] } });
      expect(JSON.stringify(f.provider.bodies[2])).toContain("job done");
      const history = await f.call("session/history") as { items: { role: string }[] };
      expect(history.items.filter(item => item.role === "user")).toHaveLength(1);
    } finally { await f.close(); }
  }, 12000);

  it("keeps pending approvals for budget edits but supersedes them for a new task", async () => {
    const f = await fixture([plan, wait, plan, "C", accepted], WorkerAgentDriver, { ask: true });
    try {
      const turnId = await f.start({ enabled: true });
      const pending = async () => (await f.call("session/attach") as { snapshot: { pendingApprovals: { id: string }[] } }).snapshot.pendingApprovals;
      const approvalId = await vi.waitFor(async () => {
        const approvals = await pending();
        expect(approvals).toHaveLength(1);
        return approvals[0]!.id;
      }, { timeout: 5000 });
      const edit = (expectedRevision: number, changes: object) => f.call("turn/update-persistent", {
        turnId, changes, context: { expectedRevision, idempotencyKey: "edit-" + expectedRevision }
      });
      await edit(0, { budget: { maxRequests: 8 } });
      expect((await pending())[0]?.id).toBe(approvalId);
      await edit(1, { goal: "Write C", acceptanceCriteria: ["include C"] });
      expect(await pending()).toHaveLength(0);
      await expect(f.call("approval/respond", { approvalId, decision: "deny" })).resolves.toMatchObject({ alreadyResolved: true });
      expect(await f.until(turnId)).toMatchObject({ status: "completed", persistent: { goal: "Write C" } });
    } finally { await f.close(); }
  }, 12000);

  it("does not overwrite an unconfirmed edit or authorize a tool against an ambiguous task", async () => {
    class LostReply extends PiAgentDriver {
      override start(request: Parameters<PiAgentDriver["start"]>[0]) {
        const handle = super.start(request);
        return { ...handle, updatePersistent: async () => { throw new Error("Lost IPC reply"); } };
      }
    }
    const f = await fixture([plan, wait], LostReply, { ask: true });
    try {
      const turnId = await f.start({ enabled: true });
      const approvalId = await vi.waitFor(async () => {
        const { snapshot } = await f.call("session/attach") as { snapshot: { pendingApprovals: { id: string }[] } };
        expect(snapshot.pendingApprovals).toHaveLength(1);
        return snapshot.pendingApprovals[0]!.id;
      });
      const edit = (key: string) => f.call("turn/update-persistent", { turnId, changes: { goal: key },
        context: { idempotencyKey: key, expectedRevision: 0 } });
      await expect(edit("First")).rejects.toMatchObject({ code: "INTERNAL" });
      await expect(edit("Second")).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(f.call("approval/respond", { approvalId, decision: "allow-session" }))
        .rejects.toMatchObject({ code: "CONFLICT" });
      await f.call("turn/interrupt", { turnId, pause: true });
      expect((await f.until(turnId)).persistent?.phase).toBe("paused");
    } finally { await f.close(); }
  }, 12000);

  it("stops immediately after permission denial without another model call", async () => {
    const f = await fixture([plan, wait, wait], PiAgentDriver, { ask: true });
    try {
      const id = await f.start({ enabled: true });
      const approvalId = await vi.waitFor(async () => {
        const { snapshot } = await f.call("session/attach") as { snapshot: { pendingApprovals: { id: string }[] } };
        expect(snapshot.pendingApprovals).toHaveLength(1);
        return snapshot.pendingApprovals[0]!.id;
      }, { timeout: 5000 });
      await f.call("approval/respond", { approvalId, decision: "deny" });
      expect(await f.until(id)).toMatchObject({ settledReason: "persistent_needs_input", persistent: { phase: "needs_input" } });
      expect(f.provider.requests()).toBe(2);
    } finally { await f.close(); }
  }, 12000);

  it("keeps a malformed review unverified and includes its usage", async () => {
    const f = await fixture([plan, "A B", "All done!"]);
    try {
      const result = await f.until(await f.start({ enabled: true, reviewModelId: "reviewer" }));
      expect(result).toMatchObject({ status: "failed", settledReason: "persistent_review_failed",
        persistent: { phase: "blocked", verification: "unconfirmed" }, progress: { requests: 3, tokens: { total: 51 } } });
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
    const f = await fixture([plan, "A", "A B"], PiAgentDriver, { native: true, thinking: true });
    try {
      const turn = await f.until(await f.start({ enabled: true, nativeReasoning: true, review: false, requiredText: ["B"] }));
      expect(turn).toMatchObject({ status: "completed", persistent: { reasoningDeadline: "2030-01-01T00:00:00Z", verification: "checked" } });
      const [, first, second] = f.provider.bodies;
      expect(second).toMatchObject({ store: false, include: ["reasoning.encrypted_content"], reasoning: { experimental: { persistent: { deadline: "24h" } } } });
      expect(second?.tools).toContainEqual({ type: "clock" });
      const history = second?.input as unknown[];
      const previous = first?.input as unknown[];
      expect(history.slice(0, previous.length)).toEqual(previous);
      expect(history.slice(previous.length, previous.length + 4)).toMatchObject([
        { type: "reasoning_deadline" }, { type: "reasoning", encrypted_content: "encrypted_2" },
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
