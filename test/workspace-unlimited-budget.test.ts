import { expect, it, vi } from "vitest";
import { Workspace } from "../src/workspace/service.js";
import type { Status } from "../src/workspace/state.js";
import { projectFixture } from "./fixtures/host.js";

it("applies three independent task limits across parallel retries, resume and delegation", async () => {
  const { config, project } = await projectFixture("workspace-unlimited-budget-");
  const unlimited = { maxRequests: 0, maxTokens: 0, maxSeconds: 0 };
  const defaults = { maxRequests: 15, maxTokens: 64_000, maxSeconds: 900 };
  const model = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m", criteria: ["contains:PASS"] };
  const solo = { ...model, dispatch: "direct", botId: "dev", goal: "solo" };
  const calls: string[] = [];
  const realNow = Date.now;
  let offset = 0, reviews = 0;
  let delegated: AbortSignal | undefined;
  const commitWaiters = new Set<() => void>();
  const wakeCommitWaiters = () => {
    for (const resolve of commitWaiters) resolve();
    commitWaiters.clear();
  };
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => { wakeCommitWaiters(); },
    ask: async ({ kind, data }, signal) => {
      const { goal } = data as { goal: string };
      if (goal === "scheduled") {
        delegated = signal;
        return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(Error("paused")), { once: true }));
      }
      if (goal === "timed") offset += 11_000;
      if (goal !== "parallel") return { text: "missing", tokens: 64_000 };
      calls.push(kind);
      if (kind === "plan") offset += 901_000;
      const pass = kind !== "review" || ++reviews === 4;
      const text = kind === "test" || kind === "review" ? JSON.stringify({ checks: [{ pass, evidence: "Checked PASS" }] }) : "PASS";
      return { text, tokens: 100_000 };
    }
  });
  service.start();
  // Advance only the wall clock. Promise scheduling and abort signals still run normally.
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "p", key: crypto.randomUUID(), expectedRevision: (await read()).revision, action, ...fields
  });
  const start = async (params: object) => {
    const { id } = (await apply("draft", params)).runs[0]!;
    await apply("start", { id });
    return id;
  };
  const wait = async (status: Status) => {
    const deadline = realNow() + 4_000;
    while (true) {
      let release!: () => void;
      const nextCommit = new Promise<void>(resolve => { release = resolve; });
      commitWaiters.add(release);
      const snapshot = (await read()).runs[0]!;
      if (snapshot.status === status || !["planning", "running"].includes(snapshot.status)) {
        commitWaiters.delete(release);
        expect(snapshot.status, snapshot.note).toBe(status);
        return snapshot;
      }
      const remaining = deadline - realNow();
      if (remaining <= 0) {
        commitWaiters.delete(release);
        throw Error("workspace did not settle");
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          nextCommit,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, remaining);
            timer.unref();
          })
        ]);
      } finally {
        commitWaiters.delete(release);
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  };
  try {
    expect((await read()).supportsUnlimitedTaskBudget).toBe(true);
    expect((await apply("draft", solo)).runs[0]).toMatchObject({ ...defaults, maxRepairs: 2 });
    for (const invalid of [{ maxRequests: -1 }, { maxSeconds: -1 }, { maxTokens: -1 }, { maxSeconds: 1 },
      { maxSeconds: 9 }, { maxRequests: 101 }, { maxSeconds: 86_401 }, { maxRequests: 1.5 }]) {
      await expect(apply("draft", { ...solo, ...unlimited, ...invalid })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    // The finite token cap and elapsed-time cap still work when their peers are unlimited.
    await start({ ...solo, ...unlimited, maxTokens: 64_000 });
    expect(await wait("budget")).toMatchObject({ requests: 1, stage: "write", tokens: 64_000 });
    await start({ ...solo, ...unlimited, goal: "timed", maxSeconds: 10 });
    const timed = await wait("budget");
    expect(timed.elapsed).toBeGreaterThanOrEqual(11_000);
    expect(timed.requests).toBe(1);
    await start({ ...solo, ...unlimited, maxRepairs: 0 });
    expect(await wait("failed")).toMatchObject({ requests: 2, repairs: 0, tokens: 128_000 });

    // One remaining request cannot fund a parallel pair. Resume at the writers, retaining the paid plan.
    const writer = (await apply("bot", { name: "Second writer", prompt: "Write a second draft" })).bots[0]!.id;
    const team = (await apply("team", { name: "Editors", members: ["dev", "qa", "review", writer], coordinator: "dev" })).teams[0]!;
    const id = await start({ ...model, teamId: team.id, goal: "parallel", parallel: true, ...unlimited, maxRequests: 2, maxRepairs: 3 });
    const blocked = await wait("budget");
    expect(blocked).toMatchObject({ stage: "write", requests: 1, tokens: 100_000 });
    expect(calls).toEqual(["plan"]);
    const updated = (await apply("edit", { id, maxRequests: 0 })).runs[0]!;
    expect(updated).toMatchObject({ ...unlimited, taskRevision: blocked.taskRevision, steps: blocked.steps, elapsed: blocked.elapsed });
    await apply("resume", { id });
    const done = await wait("approval");
    expect(done).toMatchObject({ ...unlimited, requests: 21, tokens: 2_100_000, repairs: 3, artifact: "PASS" });
    expect(done.elapsed).toBeGreaterThan(900_000);
    expect(done.steps.filter(s => s.kind === "plan")).toEqual(blocked.steps);
    expect(done.steps.filter(s => s.kind === "write").map(s => s.author)).toEqual(Array(4).fill(["dev", writer]).flat());
    expect(done.tokens).toBe(done.steps.reduce((n, s) => n + s.tokens, 0));
    await apply("accept", { id, digest: done.digest });

    // A zero task budget never bypasses the distinct delegation grant or expands a lowered cap in flight.
    const nextAt = Date.now() + 60_000;
    const routine = (await apply("routine", { ...model, ...unlimited, teamId: "dev", goal: "scheduled", name: "Daily",
      nextAt, intervalMinutes: 15, timeZone: "UTC" })).routines[0]!;
    await expect(apply("delegate", { id: routine.id, minutes: 0, count: 1 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await apply("delegate", { id: routine.id, minutes: 10, count: 1 });
    await service.due(nextAt);
    await expect.poll(() => !!delegated).toBe(true);
    const active = (await read()).runs[0]!;
    expect(active).toMatchObject({ ...unlimited, status: "running", automatic: true, requests: 1 });
    const reduced = (await apply("edit", { id: active.id, ...defaults })).runs[0]!;
    expect(reduced).toMatchObject({ ...defaults, status: "running", requests: 1 });
    for (const key of Object.keys(unlimited)) {
      await expect(apply("edit", { id: active.id, [key]: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
    }
    expect(delegated?.aborted).toBe(false);
    await apply("pause", { id: active.id });
    expect(delegated?.aborted).toBe(true);
    const paused = (await apply("edit", { id: active.id, ...unlimited })).runs[0]!;
    expect(paused).toMatchObject({ ...unlimited, status: "paused", requests: 1, tokens: reduced.tokens });
    await apply("cancel", { id: active.id });
  } finally {
    clock.mockRestore();
    await service.close();
  }
});
