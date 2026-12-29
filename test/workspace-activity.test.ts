import { expect, it, vi } from "vitest";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { draft, teamPlan } from "../src/workspace/state.js";
import { SpaceStore } from "../src/workspace/store.js";
import { projectFixture } from "./fixtures/host.js";

it("reads only due boards and serves bounded authorized inbox summaries across restarts", async () => {
  const { config, project } = await projectFixture("workspace-activity-");
  const visible = new Set(["reports", "daily", "quiet"]);
  const lookups: string[] = [];
  const deps: Dependencies = {
    dataDir: config.dataDir, notify: async () => {}, authorized: async () => true,
    project: async projectId => {
      lookups.push(projectId);
      if (!visible.has(projectId)) throw Error("archived");
      return project;
    },
    ask: async () => { throw Error("drafts do not invoke models"); }
  };
  const seed = new SpaceStore(config.dataDir, deps.notify);
  seed.open();
  const task = { goal: "private goal", teamId: "dev", criteria: ["done"], modelId: "writer",
    providerId: "local", baseUrl: "https://local.invalid" };
  const nextAt = Date.now() + 60_000;
  const schedule = { ...task, action: "routine", name: "Report", timeZone: "UTC", intervalMinutes: 15, nextAt };
  try {
    for (const projectId of ["reports", "archived", "quiet"]) {
      const scope = { owner: "one", projectId };
      const board = seed.read(scope);
      const plan = teamPlan(board, task);
      if (projectId !== "quiet") {
        board.runs = Array.from({ length: 82 }, (_, index) => ({ ...draft(plan), createdAt: index,
          status: index === 0 ? "approval" : "completed" }));
      }
      seed.commit(scope, board);
    }
  } finally { seed.close(); }
  let service = new Workspace(deps);
  service.start();
  const inbox = async (owner = "one") => service.request(owner, "workspace/inbox", {}) as
    Promise<{ items: { id: string; projectId: string; status: string; createdAt: number }[]; truncated: boolean }>;
  const reads = vi.spyOn(SpaceStore.prototype, "read");
  try {
    const board = await service.apply("one", { ...schedule, key: "daily", projectId: "daily", expectedRevision: 0 });
    lookups.length = 0;
    reads.mockClear();
    await service.due(nextAt - 1);
    const first = await inbox();
    expect(first.truncated).toBe(true);
    expect(first.items).toHaveLength(80);
    expect(first.items[0]).toMatchObject({ status: "approval", projectId: "reports", createdAt: 0 });
    expect(first.items[1]?.createdAt).toBe(81);
    expect(first.items.every(item => item.projectId === "reports")).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(/goal|members|providerId|path|artifact|rank/);
    expect(await inbox("two")).toEqual({ items: [], truncated: false });
    expect(reads).not.toHaveBeenCalled();
    expect(lookups.sort()).toEqual(["archived", "reports"]);
    await service.due(nextAt);
    expect(reads.mock.calls.map(([scope]) => scope.projectId)).toEqual(["daily"]);
    const latest = await inbox();
    expect(latest.items[0]).toMatchObject({ routine: true, projectId: "daily", status: "draft" });
    const routine = board.routines[0]!;
    const changed = await service.apply("one", { projectId: "daily", expectedRevision: board.revision + 1,
      action: "toggle", key: "disable", id: routine.id });
    await service.apply("one", { projectId: "daily", expectedRevision: changed.revision, action: "cancel",
      key: "cancel", id: latest.items[0]!.id });
    visible.delete("reports");
    const remaining = await inbox();
    expect(remaining).toMatchObject({ items: [{ projectId: "daily", status: "canceled" }], truncated: false });
    await service.close();
    service = new Workspace(deps);
    service.start();
    reads.mockClear();
    await service.due(nextAt + 900_000);
    expect(await inbox()).toEqual(remaining);
    expect(reads).not.toHaveBeenCalled();
  } finally { reads.mockRestore(); await service.close(); }
});
