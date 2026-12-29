import { expect, it } from "vitest";
import { Workspace } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";

it("creates one bot per chief design and rejects stale or discarded model replies", async () => {
  const { config, project } = await projectFixture("workspace-design-flow-");
  const role = { name: "Editor", prompt: "Summarize interviews.", skill: "Cite each source." };
  const requests: { signal: AbortSignal; answer: (name: string) => void }[] = [];
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async (request, signal) => {
      if (request.kind === "chat") return { text: "Understood", tokens: 2 };
      if (request.kind !== "design") throw Error("unexpected request");
      // Simulate an upstream that still returns an answer after an abort.
      const name = await new Promise<string>(answer => requests.push({ signal, answer }));
      return { text: JSON.stringify({ ...role, name }), tokens: 30 };
    }
  });
  service.start();
  const binding = { providerId: "provider", modelId: "model", baseUrl: "https://local.invalid" };
  const read = () => service.read("owner", "p");
  const command = async (action: string, fields: object) => ({ action, projectId: "p", key: crypto.randomUUID(),
    expectedRevision: (await read()).revision, ...fields });
  const apply = async (action: string, fields: object) => service.apply("owner", await command(action, fields));
  const send = async (topicId: string, text: string) => {
    await apply("send", { ...binding, topicId, text });
    await expect.poll(async () => (await read()).topics.find(t => t.id === topicId)?.pending).toBeUndefined();
  };
  const begin = async (topicId: string) => {
    const index = requests.length;
    const params = await command("designBot", { ...binding, topicId, enabled: true });
    const board = await service.apply("owner", params);
    expect(board.botDesign?.status).toBe("pending");
    await expect.poll(() => requests.length).toBe(index + 1);
    return { params, id: board.botDesign!.id, ...requests[index]! };
  };
  const settle = async (status: string) => {
    await expect.poll(async () => (await read()).botDesign?.status).toBe(status);
    return read();
  };
  try {
    const initial = await read();
    const discussion = { name: "Interview assistant", botId: initial.chiefId };
    const topicId = (await apply("topic", discussion)).topics[0]!.id;
    await send(topicId, "Summarize interviews");
    await send(topicId, "Include sources");
    const first = await begin(topicId);
    expect((await service.apply("owner", first.params)).botDesign?.id).toBe(first.id);
    await expect(service.apply("owner", { ...first.params, enabled: false }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(apply("designBot", { ...binding, topicId, enabled: true })).rejects.toMatchObject({ code: "CONFLICT" });
    first.answer(role.name);
    const created = await settle("created");
    const bot = created.bots[0]!;
    expect(created.botDesign).toMatchObject({ id: first.id, createdBotId: bot.id, tokens: 30 });
    expect(bot).toMatchObject({ ...role, modelId: "", thinking: "" });
    expect(created.bots.slice(1)).toEqual(initial.bots);
    expect(created.reviewSettings.bots[bot.id]).toEqual({ review: false, evolution: false });
    expect(await service.apply("owner", first.params)).toEqual(created);
    await expect(apply("designBot", { ...binding, topicId, enabled: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(requests).toHaveLength(1);

    await send(topicId, "Add a separate editor for policy reports");
    const duplicate = await begin(topicId);
    duplicate.answer("EDITOR");
    const preview = await settle("ready");
    expect(preview.bots).toEqual(created.bots);
    expect(preview.botDesign).toMatchObject({ ...role, name: "EDITOR", id: duplicate.id });
    expect(preview.botDesign?.note).toBeTruthy();
    await expect(apply("createDesignedBot", { id: duplicate.id })).rejects.toMatchObject({ code: "CONFLICT" });
    const confirmed = await apply("createDesignedBot", { id: duplicate.id, name: "Policy editor" });
    expect(confirmed.botDesign).toBeUndefined();
    expect(confirmed.bots[0]).toMatchObject({ ...role, name: "Policy editor" });
    expect(confirmed.bots.slice(1)).toEqual(created.bots);
    expect(await service.apply("owner", duplicate.params)).toEqual(confirmed);
    expect(requests).toHaveLength(2);

    const changed = await begin(topicId);
    await send(topicId, "Change the audience to researchers");
    changed.answer("Outdated assistant");
    expect((await settle("interrupted")).bots).toEqual(confirmed.bots);
    await expect(apply("createDesignedBot", { id: changed.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("discardBotDesign", { id: changed.id });

    const discarded = await begin(topicId);
    await apply("discardBotDesign", { id: discarded.id });
    expect(discarded.signal.aborted).toBe(true);
    const replacement = await begin(topicId);
    discarded.answer("Late assistant");
    await expect(apply("discardBotDesign", { id: discarded.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await service.apply("owner", discarded.params)).botDesign?.id).toBe(replacement.id);
    await apply("remove", { target: "topic", id: topicId });
    expect(replacement.signal.aborted).toBe(true);
    replacement.answer("Deleted discussion");

    const next = (await apply("topic", discussion)).topics[0]!.id;
    await send(next, "Design a fact checker");
    const staleChief = await begin(next);
    await apply("bot", { id: initial.chiefId, name: "Pi", prompt: "Updated policy" });
    staleChief.answer("Outdated chief");
    const final = await settle("interrupted");
    expect(final.botDesign?.id).toBe(staleChief.id);
    expect(final.bots.map(b => b.id)).toEqual(confirmed.bots.map(b => b.id));
    expect(await service.apply("owner", first.params)).toEqual(final);
    expect(requests).toHaveLength(6);
  } finally {
    for (const request of requests) request.answer("Release pending test response");
    await service.close();
  }
});
