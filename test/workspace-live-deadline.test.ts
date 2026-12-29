import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { Answer } from "../src/workspace/model.js";
import { Workspace } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";

it("reschedules active task deadlines against elapsed time and settles late calls without replaying the plan", async () => {
  const { config, project } = await projectFixture("workspace-live-deadline-");
  const calls: { kind: string; signal: AbortSignal; finish: (result: Answer) => void }[] = [];
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async ({ kind }, signal) => new Promise<Answer>((resolve, reject) => {
      calls.push({ kind, signal, finish: resolve });
      // The second call returns known usage even though its output arrives too late.
      const late = calls.length === 2;
      signal.addEventListener("abort", () => late ? resolve({ text: "PASS (late)", tokens: 17 }) : reject(signal.reason), { once: true });
    })
  });
  const read = () => service.read("owner", "project");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "project", key: crypto.randomUUID(), expectedRevision: (await read()).revision, action, ...fields
  });
  const wait = async (status: string, count: number) => {
    for (let i = 0; i < 200; i++) {
      const run = (await read()).runs[0]!;
      if (run.status === status && calls.length === count) return run;
      await setImmediate();
    }
    throw Error("workspace did not settle at " + status + " with " + count + " calls");
  };
  service.start();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const { id } = (await apply("draft", { providerId: "p", baseUrl: "https://local.invalid", modelId: "m",
      goal: "solo", criteria: ["contains:PASS"], dispatch: "direct", botId: "dev", maxTokens: 0, maxSeconds: 10, maxRequests: 1 })).runs[0]!;
    await apply("start", { id });
    await wait("running", 1);
    vi.advanceTimersByTime(2_000);
    await apply("edit", { id, maxSeconds: 0, maxRequests: 0 });
    vi.advanceTimersByTime(10_000);
    expect(calls[0]!.signal.aborted).toBe(false);
    calls[0]!.finish({ text: "Plan", tokens: 11 });
    const writing = await wait("running", 2);
    expect(writing).toMatchObject({ maxSeconds: 0, maxRequests: 0, requests: 2, plan: "Plan" });

    // Twelve seconds are already consumed. A 15-second limit leaves exactly three seconds.
    await apply("edit", { id, maxSeconds: 15 });
    vi.advanceTimersByTime(2_999);
    expect(calls[1]!.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(calls[1]!.signal.aborted).toBe(true);
    const expired = await wait("budget", 2);
    expect(expired).toMatchObject({ elapsed: 15_000, startedAt: 0, requests: 2, artifact: "", stage: "write", tokens: 28 });

    // A pause consumes no time. A newly imposed limit below the total immediately interrupts the call.
    vi.advanceTimersByTime(60_000);
    await apply("edit", { id, maxSeconds: 0 });
    await apply("resume", { id });
    const pending = await wait("running", 3);
    expect(calls[2]!.signal.aborted).toBe(false);
    await apply("edit", { id, maxSeconds: 10 });
    expect(calls[2]!.signal.aborted).toBe(true);
    expect(await wait("budget", 3)).toMatchObject({ elapsed: 15_000, tokens: pending.tokens, stage: "write", requests: 3 });

    // Lowering a request ceiling while writing still charges that call, without admitting the output.
    await apply("edit", { id, maxSeconds: 0 });
    await apply("resume", { id });
    await wait("running", 4);
    await apply("edit", { id, maxRequests: 3 });
    calls[3]!.finish({ text: "PASS (over limit)", tokens: 23 });
    expect(await wait("budget", 4)).toMatchObject({ tokens: pending.tokens + 23, requests: 4, artifact: "", stage: "write" });
    await apply("edit", { id, maxRequests: 0 });
    await apply("resume", { id });
    await wait("running", 5);
    vi.advanceTimersByTime(1_000);
    calls[4]!.finish({ text: "PASS", tokens: 29 });
    expect(await wait("approval", 5)).toMatchObject({ elapsed: 16_000, requests: 5, tokens: pending.tokens + 52, artifact: "PASS" });
    expect(calls.map(c => c.kind)).toEqual(["plan", "write", "write", "write", "write"]);
  } finally {
    await service.close();
    vi.useRealTimers();
  }
});
