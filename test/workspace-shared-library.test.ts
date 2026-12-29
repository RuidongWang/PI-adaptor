import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HostError } from "../src/errors.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";

it("shares a projectless bot library per owner while preserving private project state and frozen tasks", async () => {
  const { config, project, root } = await projectFixture("workspace-shared-library-");
  const projects = new Map<string, string>();
  let lookups = 0;
  const deps: Dependencies = {
    dataDir: config.dataDir, notify: async () => {}, authorized: async owner => owner !== "revoked",
    project: async id => {
      lookups++;
      const directory = projects.get(id);
      if (!directory) throw new HostError("NOT_FOUND");
      return directory;
    },
    ask: async () => { throw Error("Library operations and draft creation must not call a model"); }
  };
  let service = new Workspace(deps);
  service.start();
  const read = (projectId = "", owner = "owner") => service.read(owner, projectId);
  const apply = async (projectId: string, action: string, fields: object) => service.apply("owner", {
    projectId, action, key: crypto.randomUUID(), expectedRevision: (await read(projectId)).revision, ...fields
  });
  const model = { providerId: "one", baseUrl: "https://one.invalid", modelId: "writer", thinking: "high" };
  const task = { ...model, dispatch: "direct", goal: "Project A report", criteria: ["contains:report"] };
  try {
    const initial = await read();
    expect(await service.request("owner", "workspace/read", { projectId: "" }))
      .toMatchObject({ projectId: "", sharedLibrary: true, runs: [], topics: [], memories: [] });
    await expect(read("", "revoked")).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const create = { projectId: "", action: "bot", key: crypto.randomUUID(), expectedRevision: initial.revision,
      name: "Editor", prompt: "Write a report", ...model };
    await service.request("owner", "workspace/apply", create);
    const library = await read();
    const editor = library.bots.find(bot => bot.name === "Editor")!;
    expect(editor).toMatchObject(model);
    expect(await service.apply("owner", create)).toMatchObject({ revision: library.revision, bots: library.bots });
    const team = (await apply("", "team", { name: "Reports", coordinator: editor.id,
      members: [editor.id, "qa", "review"] })).teams.find(t => t.name === "Reports")!;
    const archive = Buffer.from(JSON.stringify({ name: "Researcher", prompt: "Check sources" })).toString("base64");
    expect(await service.request("owner", "workspace/preview", { projectId: "", archive }))
      .toMatchObject({ bots: [{ name: "Researcher" }] });
    const imported = await apply("", "import", { archive });
    expect(imported.bots.some(bot => bot.name === "Researcher")).toBe(true);
    await expect(apply("", "topic", { name: "No context", botId: editor.id })).rejects.toThrow();
    await expect(apply("", "draft", { ...task, botId: editor.id })).rejects.toThrow();
    expect(lookups).toBe(0);
    await expect(read("unregistered")).rejects.toMatchObject({ code: "NOT_FOUND" });

    projects.set("a", project);
    const second = join(root, "second");
    await mkdir(second);
    projects.set("b", second);
    const before = await read("b");
    expect(before.bots).toEqual(imported.bots);
    expect(before.teams).toContainEqual(team);
    expect((await read("a")).bots).toContainEqual(editor);
    await apply("a", "topic", { name: "A only", teamId: team.id });
    await apply("a", "memory", { scope: "project", text: "private instruction" });
    const enabled = !before.reviewSettings.bots[editor.id]?.review;
    await apply("a", "reviewSetting", { target: "bot", id: editor.id, scope: "review", enabled });
    const draft = (await apply("a", "draft", { ...task, botId: editor.id })).runs[0]!;
    expect(draft.members).toEqual([editor]);
    const fromProject = (await apply("a", "bot", { name: "Created in A", prompt: "Summarize" }))
      .bots.find(bot => bot.name === "Created in A")!;
    expect((await read()).bots).toContainEqual(fromProject);
    for (const board of [await read(), await read("b")]) {
      expect(board).toMatchObject({ runs: [], topics: [], memories: [], routines: [] });
      expect(board.bots).toContainEqual(fromProject);
    }
    expect((await read("b")).reviewSettings.bots[editor.id]).toEqual(before.reviewSettings.bots[editor.id]);
    expect((await read("a")).reviewSettings.bots[editor.id]?.review).toBe(enabled);

    // Two project views edit the same role against their own last-read revisions.
    const snapshots = await Promise.all([read("a"), read("b")]);
    const results = await Promise.allSettled(snapshots.map(board => service.apply("owner", {
      action: "bot", projectId: board.projectId, expectedRevision: board.revision, key: crypto.randomUUID(),
      id: editor.id, name: "Editor " + board.projectId, prompt: editor.prompt, ...model
    })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
    const winner = (await read()).bots.find(bot => bot.id === editor.id)!;
    expect(winner.name).toMatch(/^Editor [ab]$/);
    expect((await read("a")).bots).toContainEqual(winner);
    expect((await read("b")).bots).toContainEqual(winner);
    await apply("b", "bot", { id: winner.id, name: "Revised", prompt: winner.prompt,
      providerId: "", baseUrl: "", modelId: "", thinking: "" });
    for (const board of [await read(), await read("a")]) {
      const saved = board.bots.find(bot => bot.id === editor.id)!;
      expect(saved).toMatchObject({ name: "Revised", modelId: "", thinking: "" });
      expect(saved.providerId).toBeFalsy();
      expect(saved.baseUrl).toBeFalsy();
    }
    expect((await read("a")).runs[0]?.members).toEqual([editor]);
    await apply("", "remove", { target: "bot", id: fromProject.id });
    expect((await read("a")).bots.some(bot => bot.id === fromProject.id)).toBe(false);
    expect((await read("b", "other")).bots).toEqual(initial.bots);
    expect((await read("", "other")).teams).toEqual(initial.teams);
    const savedLibrary = await read();
    await service.close();
    service = new Workspace(deps);
    service.start();
    projects.clear();
    expect(await read()).toMatchObject({ sharedLibrary: true, bots: savedLibrary.bots, teams: savedLibrary.teams });
    expect((await service.apply("owner", create)).bots).toEqual(savedLibrary.bots);
    projects.set("a", project);
    const restored = await read("a");
    expect(restored.topics[0]?.name).toBe("A only");
    expect(restored.memories[0]?.text).toBe("private instruction");
    expect(restored.reviewSettings.bots[editor.id]?.review).toBe(enabled);
    expect(restored.runs[0]).toMatchObject({ id: draft.id, members: [editor] });
  } finally { await service.close(); }
});
