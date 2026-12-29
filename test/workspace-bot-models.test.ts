import { expect, it } from "vitest";
import { ProviderStore } from "../src/providers/store.js";
import { Workspace } from "../src/workspace/service.js";
import type { Invocation } from "../src/workspace/model.js";
import type { Credential } from "../src/workspace/state.js";
import { projectFixture } from "./fixtures/host.js";
import { persistedText } from "./fixtures/scenarios.js";

it("isolates chief and delegated bot model credentials and rejects stale or unrelated bindings", async () => {
  const { config, project } = await projectFixture("workspace-bot-models-");
  const providers = new ProviderStore(config.dataDir);
  const catalogEntry = (label: string, port: number, modelId = label) => ({
    name: label, vendorKey: label, type: "openai_compatible", protocol: "openai-completions", authKind: "api_key",
    baseUrl: "http://127.0.0.1:" + port + "/v1",
    models: [{ id: modelId, displayName: modelId, contextWindow: 32000, maxTokens: 2048,
      thinkingLevels: ["high"], defaultThinkingLevel: null, supportsImages: false }]
  });
  const register = async (label: string, port: number) => {
    const input = catalogEntry(label, port);
    const { id, baseUrl } = await providers.create({ ...input, apiKey: "discard-on-create-" + label });
    return { model: { providerId: id, baseUrl, modelId: label },
      key: { providerId: id, baseUrl, apiKey: "temporary-model-key-" + label } };
  };
  const first = await register("primary", 18001);
  const second = await register("specialist", 18002);
  const third = await register("standby", 18003);
  const calls: { request: Invocation; credential: Credential }[] = [];
  const service = new Workspace({ dataDir: config.dataDir, providers, project: async () => project,
    authorized: async () => true, notify: async () => {}, ask: async (request, _, credential) => {
      calls.push({ request, credential });
      const text = request.kind === "design" ? JSON.stringify({ name: "Research", prompt: "Explain", skill: "Cite sources" }) :
        request.kind === "test" || request.kind === "review" ? JSON.stringify({ checks: [{ pass: true, evidence: "B" }] }) : "B";
      return { text, tokens: 10 };
    } });
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
  });
  try {
    const chief = (await read()).chiefId;
    await apply("bot", { id: chief, ...second.model, thinking: "high" });
    const topicId = (await apply("topic", { botId: chief, name: "Chief" })).topics[0]!.id;
    const design = { topicId, ...first.model, providerKeys: [second.key] };
    await apply("send", { ...design, text: "Design a research assistant" });
    await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
    await expect(apply("designBot", { ...design, providerKeys: [first.key] })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("designBot", design);
    await expect.poll(async () => (await read()).botDesign?.status).toBe("ready");
    expect((await read()).botDesign).toMatchObject({ providerId: second.model.providerId, modelId: "specialist", thinking: "high" });

    await apply("bot", { id: "qa", ...second.model });
    const unused = (await apply("bot", { name: "Extra writer", prompt: "Write", ...third.model })).bots[0]!.id;
    const teamId = (await apply("team", { name: "Report", coordinator: "dev", members: ["dev", "qa", "review", unused] })).teams[0]!.id;
    const nextAt = Date.now() + 120000;
    const routine = (await apply("routine", { ...first.model, teamId, name: "Daily", intervalMinutes: 15,
      nextAt, timeZone: "UTC", parallel: false, goal: "Write B", criteria: ["contains:B"] })).routines[0]!;
    const grant = { id: routine.id, count: 1, minutes: 60, providerKeys: [second.key, first.key] };
    await expect(apply("delegate", { ...grant, providerKeys: [first.key] })).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
    await expect(apply("delegate", { ...grant, providerKeys: [...grant.providerKeys, third.key] })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("delegate", { ...grant, providerKeys: [first.key, { ...second.key, baseUrl: first.key.baseUrl }] }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await providers.update(second.model.providerId, catalogEntry("specialist", 18002, "changed"));
    await expect(apply("delegate", grant)).rejects.toMatchObject({ code: "PROVIDER_NOT_CONFIGURED" });
    await providers.update(second.model.providerId, catalogEntry("specialist", 18004));
    await expect(apply("delegate", grant)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await read()).delegations).toEqual([]);
    expect(calls.map(c => c.request.kind)).toEqual(["chat", "design"]);

    // Only the three active roles need credentials. Changing the catalog bot cannot rebind the saved routine.
    await providers.update(second.model.providerId, catalogEntry("specialist", 18002));
    await apply("bot", { id: "qa", ...third.model });
    const authorized = await apply("delegate", grant);
    expect(authorized.delegations).toMatchObject([{ id: routine.id, remaining: 1 }]);
    expect(JSON.stringify(authorized)).not.toContain("temporary-model-key-");
    await service.due(nextAt);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    const board = await read();
    expect(board.runs[0]).toMatchObject({ routineId: routine.id, automatic: true, requests: 4, artifact: "B" });
    expect(board.delegations).toEqual([]);
    expect(calls.map(c => [c.request.kind, c.request.bot.id])).toEqual([
      ["chat", chief], ["design", chief], ["plan", "dev"], ["write", "dev"], ["test", "qa"], ["review", "review"]
    ]);
    const expected = [second, second, first, first, second, first];
    for (const [index, { request, credential }] of calls.entries()) {
      expect(request).toMatchObject(expected[index]!.model);
      expect(credential).toEqual(expected[index]!.key);
      expect(JSON.stringify(request)).not.toContain("temporary-model-key-");
    }
    expect(JSON.stringify(board)).not.toContain("temporary-model-key-");
  } finally { await service.close(); }
  expect(await persistedText(config.dataDir)).not.toMatch(/temporary-model-key-|discard-on-create-/);
});
