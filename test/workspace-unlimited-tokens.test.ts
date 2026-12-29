import { expect, it } from "vitest";
import { Workspace } from "../src/workspace/service.js";
import type { Status } from "../src/workspace/state.js";
import { projectFixture } from "./fixtures/host.js";

it("removes only the task token ceiling while retaining usage, checkpoints and delegated limits", async () => {
  const { config, project } = await projectFixture("workspace-unlimited-tokens-");
  const calls: string[] = [];
  const pending: AbortSignal[] = [];
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async ({ kind, data }, signal) => {
      const { goal } = data as { goal: string };
      if (goal === "scheduled") {
        pending.push(signal);
        return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(Error("paused")), { once: true }));
      }
      calls.push(kind);
      if (kind === "plan") return { text: "Draft and verify", tokens: 64_000 };
      return { text: goal === "repair" && calls.length === 3 ? "PASS" : "missing", tokens: 1_100_000 };
    }
  });
  service.start();
  const read = () => service.read("owner", "project");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "project", key: crypto.randomUUID(), expectedRevision: (await read()).revision, action, ...fields
  });
  const wait = async (status: Status) => {
    await expect.poll(async () => (await read()).runs[0]?.status).toBe(status);
    return (await read()).runs[0]!;
  };
  const model = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m", criteria: ["contains:PASS"] };
  const task = { ...model, dispatch: "direct", botId: "dev", goal: "repair", maxRequests: 2, maxRepairs: 1 };
  try {
    for (const maxTokens of [-1, 1, 1023, 1_000_001]) {
      await expect(apply("draft", { ...task, maxTokens })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    // Exhaust the default total with the plan alone. The writer may start only after the edit.
    const { id } = (await apply("draft", task)).runs[0]!;
    await apply("start", { id });
    const finite = await wait("budget");
    expect(finite).toMatchObject({ maxTokens: 64_000, tokens: 64_000, requests: 1, stage: "write" });
    const edited = (await apply("edit", { id, maxTokens: 0 })).runs[0]!;
    expect(edited).toMatchObject({ maxTokens: 0, tokens: finite.tokens, taskRevision: finite.taskRevision, steps: finite.steps });
    await apply("resume", { id });
    const limited = await wait("budget");
    expect(limited).toMatchObject({ requests: 2, tokens: 1_164_000, repairs: 1, stage: "write" });
    expect(calls).toEqual(["plan", "write"]);
    await apply("edit", { id, maxRequests: 3 });
    await apply("resume", { id });
    const ready = await wait("approval");
    expect(ready).toMatchObject({ maxTokens: 0, tokens: 2_264_000, requests: 3, repairs: 1, artifact: "PASS" });
    expect(ready.steps[0]).toEqual(finite.steps[0]);
    expect(ready.steps.map(step => step.tokens)).toEqual([64_000, 1_100_000, 1_100_000]);
    await expect(apply("revise", { id, digest: ready.digest, text: "Try again" })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("accept", { id, digest: ready.digest });

    const fresh = (await apply("draft", { ...task, goal: "no repairs", maxTokens: 0, maxRepairs: 0 })).runs[0]!;
    await apply("start", { id: fresh.id });
    expect(await wait("failed")).toMatchObject({ requests: 2, repairs: 0, tokens: 1_164_000 });

    // Hold each scheduled plan in flight, so the authorization check runs against an active grant.
    for (const maxTokens of [64_000, 0]) {
      const nextAt = Date.now() + 60_000;
      const routine = (await apply("routine", { ...model, teamId: "dev", goal: "scheduled", maxTokens,
        name: "Daily", intervalMinutes: 15, timeZone: "UTC", nextAt })).routines[0]!;
      await apply("delegate", { id: routine.id, minutes: 10, count: 1 });
      const index = pending.length;
      await service.due(nextAt);
      await expect.poll(() => pending.length).toBe(index + 1);
      const run = (await read()).runs[0]!;
      expect(run).toMatchObject({ status: "running", automatic: true, maxTokens, routineId: routine.id });
      if (maxTokens === 0) {
        const reduced = await apply("edit", { id: run.id, maxTokens: 64_000 });
        expect(reduced.runs[0]).toMatchObject({ status: "running", maxTokens: 64_000 });
      }
      await expect(apply("edit", { id: run.id, maxTokens: 0 })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(pending[index]?.aborted).toBe(false);
      await apply("pause", { id: run.id });
      expect(pending[index]?.aborted).toBe(true);
      const paused = await apply("edit", { id: run.id, maxTokens: 0 });
      expect(paused.runs[0]).toMatchObject({ status: "paused", maxTokens: 0, requests: 1 });
      await apply("cancel", { id: run.id });
    }
  } finally { await service.close(); }
});
