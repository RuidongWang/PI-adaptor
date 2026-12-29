import { expect, it } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectFixture } from "./fixtures/host.js";
import { Workspace } from "../src/workspace/service.js";
import { draft, emptyBoard, manage, teamPlan } from "../src/workspace/state.js";

it("migrates prior project libraries once without misrouting renamed or deleted roles or resetting paused runs", async () => {
  const { config, project } = await projectFixture("workspace-merge-");
  const service = () => new Workspace({ dataDir: config.dataDir, project: async () => project,
    authorized: async () => true, notify: async () => {}, ask: async () => { throw Error("no inference during upgrade"); } });
  let host = service(); host.start(); await host.close();
  const db = new DatabaseSync(join(config.dataDir, "meta/host-state.sqlite"));
  const prior = emptyBoard("prior"), changed = emptyBoard("changed"), removed = emptyBoard("removed"), deleted = emptyBoard("deleted");
  prior.revision = 15; changed.revision = 3;
  manage(prior, { action: "bot", id: "review", modelId: "" });
  manage(prior, { action: "bot", name: "Specialist", prompt: "custom" });
  manage(changed, { action: "bot", id: "dev", prompt: "historical role", modelId: "legacy" });
  manage(changed, { action: "topic", name: "private", botId: "dev" });
  manage(changed, { action: "memory", text: "private", scope: "bot", target: "dev" });
  manage(removed, { action: "topic", name: "Old", botId: "dev" });
  manage(removed, { action: "remove", target: "team", id: "dev" });
  manage(removed, { action: "remove", target: "bot", id: "dev" });
  manage(deleted, { action: "bot", name: "Unrelated", prompt: "deleted project" });
  const plan = teamPlan(changed, { teamId: "dev", goal: "report", criteria: ["contains:done"],
    modelId: "first", providerId: "p", baseUrl: "https://example.invalid" });
  const pending = draft(plan);
  Object.assign(pending, { status: "budget", stage: "write", tokens: 63500, requests: 4, taskRevision: 3 });
  changed.runs.push(pending);
  for (const b of [prior, changed, removed, deleted]) {
    db.prepare("INSERT INTO spaces VALUES(?,?,?)").run(JSON.stringify(["owner", b.projectId]), b.revision, JSON.stringify(b));
  }
  db.close();
  const projects = new Set(["prior", "changed", "removed"]);
  host = service(); host.start(projects);
  try {
    const shared = await host.read("owner", "");
    expect(shared.bots).toHaveLength(6);
    expect(shared.teams).toHaveLength(2);
    expect(shared.bots.filter(b => b.id === "review").map(b => b.version)).toEqual([2]);
    expect(shared.bots.some(b => b.name === "Unrelated")).toBe(false);
    const migrated = await host.read("owner", "changed");
    const alt = migrated.bots.find(b => b.prompt === "historical role")!;
    expect(alt.id).not.toBe("dev");
    expect(migrated.topics[0]?.botId).toBe(alt.id);
    expect(migrated.memories[0]?.target).toBe(alt.id);
    expect(migrated.runs[0]).toMatchObject({ id: pending.id, status: "budget", stage: "write", coordinator: alt.id,
      tokens: 63500, requests: 4, maxTokens: 64000, taskRevision: 3 });
    expect(migrated.teams.find(t => t.id === migrated.runs[0]?.teamId)?.coordinator).toBe(alt.id);
    expect((await host.read("owner", "prior")).memories).toEqual([]);
    const history = (await host.read("owner", "removed")).topics[0]!;
    expect(shared.bots.some(b => b.id === history.botId)).toBe(false);
    expect(history.members[0]?.id).toBe(history.botId);
    await host.close(); host = service(); host.start(projects);
    expect((await host.read("owner", "")).bots).toEqual(shared.bots);
    expect((await host.read("owner", "changed")).runs).toEqual(migrated.runs);
  } finally { await host.close(); }
});
