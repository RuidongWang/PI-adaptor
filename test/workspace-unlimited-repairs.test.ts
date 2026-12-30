import { expect, it } from "vitest";
import { validateParams } from "../src/server/contract.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { draft, teamPlan, type Run, type Step } from "../src/workspace/state.js";
import { SpaceStore } from "../src/workspace/store.js";
import { projectFixture } from "./fixtures/host.js";
import { withHostState } from "./fixtures/host-state.js";

const task = { providerId: "fixture", baseUrl: "https://local.invalid", modelId: "writer",
  goal: "Write a short report", criteria: ["contains:PASS"] };

async function fixture(ask: Dependencies["ask"]) {
  const { config, project } = await projectFixture("workspace-repairs-");
  const dependencies: Dependencies = { dataDir: config.dataDir, project: async () => project,
    authorized: async () => true, notify: async () => {}, ask };
  let service = new Workspace(dependencies);
  service.start();
  const read = (projectId = "p", owner = "phone") => service.read(owner, projectId);
  const apply = async (action: string, fields: object, projectId = "p") => {
    const command = { projectId, expectedRevision: (await read(projectId)).revision, action, key: crypto.randomUUID(), ...fields };
    validateParams("workspace/apply", command);
    return service.apply("phone", command);
  };
  const wait = async (status: Run["status"]) => {
    await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe(status);
    return (await read()).runs[0]!;
  };
  return { read, apply, wait, dataDir: config.dataDir, get service() { return service; }, async restart() {
    await service.close();
    service = new Workspace(dependencies);
    service.start();
  } };
}

it("runs past five automatic and manual repairs while honoring live caps, receipts and saved defaults", async () => {
  let writes = 0;
  const host = await fixture(async ({ kind }) => ({ text: kind === "plan" ? "one plan" : ++writes <= 7 ? "retry" : "PASS", tokens: 3 }));
  const { apply, read, wait } = host;
  const solo = { ...task, dispatch: "direct", botId: "dev" };
  try {
    expect(await read("")).toMatchObject({ supportsUnlimitedRepairs: true, taskBudgetDefaults: { maxRepairs: 2 } });
    await expect(apply("taskBudgetDefaults", { unlimitedRepairs: 1 }, "")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(apply("draft", { ...solo, unlimitedRepairs: true, maxRepairs: 6 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const previous = (await apply("draft", { ...solo, maxRepairs: 0 })).runs[0]!;
    await apply("taskBudgetDefaults", { unlimitedRepairs: true }, "");
    await apply("taskBudgetDefaults", { maxSeconds: 600 }, "");
    await host.restart();
    expect((await read("another")).taskBudgetDefaults).toMatchObject({ maxRepairs: 2, unlimitedRepairs: true, maxSeconds: 600 });
    expect((await read("", "tablet")).taskBudgetDefaults).not.toHaveProperty("unlimitedRepairs", true);
    expect((await read()).runs[0]).toEqual(previous);
    const disabled = (await apply("draft", { ...solo, maxRepairs: 0 })).runs[0]!;
    await apply("start", { id: disabled.id });
    expect(await wait("failed")).toMatchObject({ repairs: 0, requests: 2 });
    writes = 0;
    const { id } = (await apply("draft", { ...solo, maxRequests: 7 })).runs[0]!;
    await apply("start", { id });
    const limited = await wait("budget");
    expect(limited).toMatchObject({ unlimitedRepairs: true, repairs: 6, requests: 7, tokens: 21, stage: "write" });
    await apply("edit", { id, maxRequests: 0 });
    await apply("resume", { id });
    let ready = await wait("approval");
    expect(ready).toMatchObject({ repairs: 7, attempt: 7, requests: 9, tokens: 27, plan: "one plan" });
    expect(ready.steps.filter(step => step.kind === "plan")).toHaveLength(1);
    const tightened = (await apply("edit", { id, maxRepairs: 3 })).runs[0]!;
    expect(tightened).toMatchObject({ repairs: 7, status: "approval", digest: ready.digest, steps: ready.steps });
    await expect(apply("revise", { id, digest: ready.digest, text: "Again" })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("edit", { id, unlimitedRepairs: true });
    for (let revision = 1; revision <= 6; revision++) {
      const command = { projectId: "p", action: "revise", id, expectedRevision: (await read()).revision,
        digest: ready.digest, text: "Revise", key: crypto.randomUUID() };
      await host.service.apply("phone", command);
      const duplicate = await host.service.apply("phone", command);
      expect(duplicate.runs[0]).toMatchObject({ status: "planned", repairs: 7 + revision, digest: "" });
      await expect(apply("accept", { id, digest: ready.digest })).rejects.toMatchObject({ code: "CONFLICT" });
      await apply("start", { id });
      ready = await wait("approval");
    }
    expect(ready).toMatchObject({ repairs: 13, attempt: 13, requests: 15, tokens: 45 });
    expect((await apply("accept", { id, digest: ready.digest })).runs[0]?.status).toBe("accepted");
  } finally { await host.service.close(); }
});

it("keeps unlimited team rework resumable when repeated evidence outgrows a workspace snapshot", async () => {
  const criteria = Array.from({ length: 10 }, (_, index) => "contains:" + index + "校".repeat(490));
  let reviews = 0;
  const host = await fixture(async ({ kind }) => {
    if (kind === "plan") return { text: "Only plan once", tokens: 1 };
    if (kind === "write") return { text: criteria.map(rule => rule.slice(9)).join("\n"), tokens: 1 };
    const pass = kind === "test" || ++reviews >= 20;
    return { text: JSON.stringify({ checks: criteria.map(() => ({ pass, evidence: "验证".repeat(190) })) }), tokens: 1 };
  });
  const { apply, read } = host;
  try {
    const { id } = (await apply("draft", { ...task, criteria, teamId: "dev", maxRequests: 0, maxTokens: 0,
      maxSeconds: 0, unlimitedRepairs: true })).runs[0]!;
    await apply("start", { id });
    await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 12_000 }).not.toBe("running");
    const ready = (await read()).runs[0]!;
    expect(ready.status, ready.note).toBe("approval");
    expect(ready).toMatchObject({ repairs: 19, requests: 61, tokens: 61, attempt: 19 });
    expect(ready.steps.slice(-2).map(step => step.kind)).toEqual(["test", "review"]);
    await host.restart();
    expect((await read()).runs[0]).toEqual(ready);
    const history = (before: number, owner = "phone", projectId = "p") => {
      const params = { projectId, runId: id, before };
      validateParams("workspace/steps", params);
      return host.service.request(owner, "workspace/steps", params) as Promise<{ steps: Step[] }>;
    };
    const archived = ready.archivedStepCount ?? 0;
    expect(archived).toBeGreaterThan(10);
    await expect(history(archived, "tablet")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(history(archived, "phone", "other")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(history(archived + 1)).rejects.toMatchObject({ code: "CONFLICT" });
    const complete = [...ready.steps];
    for (let before = archived; before > 0; before -= 10) {
      const page = await history(before);
      expect(page.steps).toHaveLength(Math.min(10, before));
      complete.unshift(...page.steps);
    }
    expect(complete[0]?.kind).toBe("plan");
    expect(new Set(complete.map(step => step.id)).size).toBe(61);
    expect(complete.reduce((total, step) => total + step.tokens, 0)).toBe(ready.tokens);
    expect(complete.filter(step => step.kind === "review").map(step => step.attempt)).toEqual(Array.from({ length: 20 }, (_, index) => index));
    const returned = (await apply("revise", { id, digest: ready.digest, text: "Rewrite" })).runs[0]!;
    expect(returned).toMatchObject({ repairs: 20, status: "planned" });
    await apply("start", { id });
    const revised = await host.wait("approval");
    expect((await apply("accept", { id, digest: revised.digest })).runs[0]?.status).toBe("completed");
    await apply("remove", { id, target: "run" });
    await expect(history(archived)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(withHostState(host.dataDir, db => db.prepare("SELECT 1 FROM workspace_steps WHERE run_id=?").get(id))).toBeUndefined();
  } finally { await host.service.close(); }
}, 20_000);

it("rolls back failed repair archives without losing any step on retry", async () => {
  const { config } = await projectFixture("workspace-repair-archive-");
  const store = new SpaceStore(config.dataDir, async () => {});
  store.open();
  const scope = { owner: "phone", projectId: "project" };
  try {
    const board = store.read(scope);
    const run = draft(teamPlan(board, { ...task, dispatch: "direct", botId: "dev", unlimitedRepairs: true }));
    run.steps = Array.from({ length: 150 }, (_, attempt) => ({ id: String(attempt), author: "dev", kind: "write",
      taskRevision: 0, attempt, at: attempt, tokens: 1, digest: "digest", text: "retry", evidence: [], passed: false }));
    board.runs.push(run);
    const receipt = { key: "submission", digest: "draft" };
    expect(() => store.commit(scope, board, receipt, { maxBytes: 1 })).toThrowError(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));
    expect(store.duplicate(scope, receipt)).toBe(false);
    expect(store.read(scope).runs).toEqual([]);
    expect(withHostState(config.dataDir, db => db.prepare("SELECT 1 FROM workspace_steps").get())).toBeUndefined();
    expect(run.steps).toHaveLength(150);
    store.commit(scope, board, receipt);
    const saved = store.read(scope).runs[0]!;
    expect(saved.archivedStepCount! + saved.steps.length).toBe(150);
    expect(store.earlierSteps(scope, saved.id, 1).steps[0]?.id).toBe("0");
    expect(saved.steps.at(-1)?.id).toBe("149");
  } finally { store.close(); }
});

it("applies repair changes to in-flight verdicts without restarting or forgiving prior attempts", async () => {
  let finish: ((text: string) => void) | undefined;
  let calls = 0;
  const host = await fixture(async ({ kind }, signal) => {
    calls++;
    if (kind === "plan") return { text: "Plan", tokens: 2 };
    return new Promise((resolve, reject) => {
      finish = text => resolve({ text, tokens: 4 });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { apply, wait, read } = host;
  try {
    const { id } = (await apply("draft", { ...task, dispatch: "direct", botId: "dev", maxRepairs: 0 })).runs[0]!;
    await apply("start", { id });
    await expect.poll(() => calls).toBe(2);
    const before = (await read()).runs[0]!;
    const edited = (await apply("edit", { id, unlimitedRepairs: true })).runs[0]!;
    expect(edited).toMatchObject({ stage: "write", status: "running", tokens: before.tokens, steps: before.steps, requests: 2 });
    finish!("retry");
    await expect.poll(() => calls).toBe(3);
    expect((await read()).runs[0]).toMatchObject({ repairs: 1, attempt: 1, taskRevision: 0 });
    await apply("edit", { id, unlimitedRepairs: false });
    finish!("retry");
    expect(await wait("failed")).toMatchObject({ repairs: 1, requests: 3, tokens: 10, plan: "Plan", maxRepairs: 0 });
    expect(calls).toBe(3);
  } finally { await host.service.close(); }
});

it("retains repair limits for scheduled drafts and prevents live delegation increases", async () => {
  let pending: AbortSignal | undefined;
  const host = await fixture(async (_, signal) => {
    pending = signal;
    return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const { read, apply } = host;
  try {
    await apply("taskBudgetDefaults", { maxRepairs: 0, unlimitedRepairs: true }, "");
    const nextAt = Date.now() + 60_000;
    const routine = (await apply("routine", { ...task, teamId: "dev", name: "Daily", nextAt,
      timeZone: "UTC", intervalMinutes: 15 })).routines[0]!;
    await apply("taskBudgetDefaults", { unlimitedRepairs: false }, "");
    expect((await read()).taskBudgetDefaults).not.toHaveProperty("unlimitedRepairs", true);
    expect((await read()).routines[0]?.plan).toMatchObject({ unlimitedRepairs: true, maxRepairs: 0 });
    await apply("delegate", { id: routine.id, count: 1, minutes: 10 });
    await host.service.due(nextAt);
    await expect.poll(() => !!pending).toBe(true);
    const run = (await read()).runs[0]!;
    expect(run).toMatchObject({ automatic: true, unlimitedRepairs: true, status: "running" });
    const id = run.id;
    await apply("edit", { id, maxRepairs: 5 });
    await apply("edit", { id, maxRepairs: 0 });
    await expect(apply("edit", { id, unlimitedRepairs: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(pending?.aborted).toBe(false);
    await apply("pause", { id });
    expect(pending?.aborted).toBe(true);
    expect((await apply("edit", { id, unlimitedRepairs: true })).runs[0]).toMatchObject({ status: "paused", unlimitedRepairs: true });
  } finally { await host.service.close(); }
});
