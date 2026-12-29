import { expect, it } from "vitest";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";

it("shares task budget defaults per owner without rewriting existing runs or scheduled plans", async () => {
  const { config, project } = await projectFixture("workspace-task-defaults-");
  const deps: Dependencies = {
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async () => { throw Error("Setting defaults and creating drafts must not invoke a model"); }
  };
  let service = new Workspace(deps);
  service.start();
  const read = (projectId = "", owner = "owner") => service.read(owner, projectId);
  const apply = async (projectId: string, action: string, fields: object) => service.apply("owner", {
    projectId, action, key: crypto.randomUUID(), expectedRevision: (await read(projectId)).revision, ...fields
  });
  const defaults = { maxRequests: 15, maxTokens: 64_000, maxSeconds: 900, maxRepairs: 2 };
  const unrestricted = { maxRequests: 0, maxTokens: 0, maxSeconds: 0, maxRepairs: 0 };
  const task = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m", teamId: "dev",
    goal: "Write a report", criteria: ["contains:report"] };
  const nextAt = Date.now() + 120_000;
  const schedule = { ...task, name: "Daily", intervalMinutes: 15, nextAt, timeZone: "UTC" };
  try {
    const initial = await read();
    expect(initial.supportsUnlimitedTaskBudget).toBe(true);
    expect(initial.taskBudgetDefaults).toEqual(defaults);
    expect((await read("a")).taskBudgetDefaults).toEqual(defaults);
    const oldRun = (await apply("a", "draft", task)).runs[0]!;
    const oldRoutine = (await apply("b", "routine", schedule)).routines[0]!;
    expect(oldRun).toMatchObject(defaults);
    expect(oldRoutine.plan).toMatchObject(defaults);
    await expect(apply("a", "taskBudgetDefaults", unrestricted)).rejects.toThrow();
    for (const field of [{ maxRequests: -1 }, { maxSeconds: 9 }, { maxTokens: 1 }, { maxRepairs: 6 }]) {
      await expect(apply("", "taskBudgetDefaults", field)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const before = await read();
    const stale = await read("b");
    const change = { projectId: "", action: "taskBudgetDefaults", key: crypto.randomUUID(),
      expectedRevision: before.revision, ...unrestricted };
    const saved = await service.apply("owner", change);
    expect(saved.taskBudgetDefaults).toEqual(unrestricted);
    expect(saved.bots).toEqual(initial.bots);
    expect(saved.teams).toEqual(initial.teams);
    expect((await service.apply("owner", change)).revision).toBe(saved.revision);
    await expect(service.apply("owner", { ...change, maxRepairs: 1 })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(service.apply("owner", { ...change, key: crypto.randomUUID(), ...defaults }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("b", "draft", { ...task, expectedRevision: stale.revision, ...defaults }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect((await read("a")).runs).toEqual([oldRun]);
    expect((await read("b")).routines).toEqual([oldRoutine]);
    for (const id of ["", "a", "b", "new"]) {
      expect((await read(id)).taskBudgetDefaults).toEqual(unrestricted);
      expect((await read(id, "other")).taskBudgetDefaults).toEqual(defaults);
    }

    const fresh = (await apply("b", "draft", task)).runs[0]!;
    const freshRoutine = (await apply("a", "routine", schedule)).routines[0]!;
    expect(fresh).toMatchObject(unrestricted);
    expect(freshRoutine.plan).toMatchObject(unrestricted);
    const override = (await apply("new", "draft", { ...task, dispatch: "direct", teamId: "", botId: "dev", maxSeconds: 300 })).runs[0]!;
    expect(override).toMatchObject({ ...unrestricted, maxSeconds: 300 });
    expect((await apply("a", "edit", { id: oldRun.id, maxRequests: 3 })).runs[0])
      .toMatchObject({ ...defaults, maxRequests: 3 });
    expect((await read()).taskBudgetDefaults).toEqual(unrestricted);

    const custom = { ...unrestricted, maxTokens: 85_000, maxRepairs: 1 };
    const partial = await apply("", "taskBudgetDefaults", { maxTokens: custom.maxTokens, maxRepairs: custom.maxRepairs });
    expect(partial.taskBudgetDefaults).toEqual(custom);
    const role = await apply("a", "bot", { id: "dev", name: "Report writer", prompt: "Write concise reports" });
    expect(role.taskBudgetDefaults).toEqual(custom);
    expect((await read("b")).runs).toEqual([fresh]);
    await service.close();
    service = new Workspace(deps);
    service.start();
    const restored = await read();
    expect(restored.taskBudgetDefaults).toEqual(custom);
    // Retrying the older save must not revert a newer default or alter the library revision.
    const replay = await service.apply("owner", change);
    expect(replay.revision).toBe(restored.revision);
    expect(replay.taskBudgetDefaults).toEqual(custom);
    expect((await read("b", "other")).taskBudgetDefaults).toEqual(defaults);
    expect((await apply("new", "draft", { ...task, dispatch: "chief" })).runs[0]).toMatchObject(custom);
    await service.due(nextAt);
    expect((await read("b")).runs[0]).toMatchObject({ ...defaults, routineId: oldRoutine.id, status: "draft" });
    expect((await read("a")).runs[0]).toMatchObject({ ...unrestricted, routineId: freshRoutine.id, status: "draft" });
    expect((await read()).taskBudgetDefaults).toEqual(custom);
  } finally { await service.close(); }
});
