import { expect, it } from "vitest";
import { Workspace } from "../src/workspace/service.js";
import { preview } from "../src/workspace/templates.js";
import { projectFixture } from "./fixtures/host.js";

it("imports PI Bot role text or a complete team once without inheriting external connections or authority", async () => {
  const { config, project } = await projectFixture("workspace-templates-");
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async () => { throw Error("Templates cannot invoke models"); }
  });
  service.start();
  const archive = (doc: unknown) => Buffer.from(JSON.stringify(doc)).toString("base64");
  const read = () => service.read("owner", "project");
  const request = (doc: unknown, expectedRevision: number) => ({
    action: "import", projectId: "project", key: crypto.randomUUID(), expectedRevision, archive: archive(doc)
  });
  try {
    const before = await read();
    const raw = { id: "dev", name: "研究助理", prompt: "对照材料", skill: "注明出处", apiKey: "secret", endpoint: "external",
      permissionOverrides: { shell: "always" }, model: "external", coordinator: "external" };
    const cmd = request(raw, before.revision);
    const one = await service.apply("owner", cmd);
    expect(one.bots).toHaveLength(before.bots.length + 1);
    expect(one.teams).toEqual(before.teams);
    expect(one.bots[0]).toEqual({ id: expect.any(String), name: raw.name, prompt: raw.prompt, skill: raw.skill,
      version: 1, modelId: "", thinking: "" });
    expect(one.bots[0]!.id).not.toBe(raw.id);
    expect((await service.apply("owner", cmd)).bots).toEqual(one.bots);
    for (const extra of [{ requiredTools: ["run_command"] }, { contract: "must verify" }, { skill: "pibot-contract: must" }]) {
      expect(() => preview({ archive: archive({ ...raw, ...extra }) })).toThrow();
    }
    const members = ["editor", "factcheck", "proofread"];
    const team = { format: "pibot-team", version: 3,
      bots: members.map(ref => ({ ref, name: ref, systemPrompt: "edit", skillText: "" })),
      groups: [{ name: "简报编辑组", coordinator: "editor", members }] };
    const all = await service.apply("owner", request(team, one.revision));
    const local = all.bots.slice(0, 3).map(bot => bot.id);
    expect(local.every(id => !members.includes(id))).toBe(true);
    expect(all.teams[0]).toMatchObject({ name: "简报编辑组", coordinator: local[0], members: local });
    expect(all.runs).toEqual([]);
    expect(all.routines).toEqual([]);
    expect(all.delegations).toEqual([]);
    expect(all.topics).toEqual([]);
    expect((await service.read("another", "project")).bots).toEqual(before.bots);
  } finally { await service.close(); }
});
