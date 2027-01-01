import { expect, it, onTestFinished, vi } from "vitest";
import { ProviderStore } from "../src/providers/store.js";
import { workspaceModel, type ModelUsage } from "../src/workspace/model.js";
import { Workspace } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";

it("meters every Bot response once for its device, including rejected replies, without charging estimates", async () => {
  const { config, project } = await projectFixture("workspace-usage-");
  const check = (pass: boolean) => JSON.stringify({ checks: [{ pass, evidence: "PASS" }] });
  const replies = ["Private reply", JSON.stringify({ name: "Editor", prompt: "Edit", skill: "Review" }),
    "", // Paid group reply rejected by the model adapter.
    "plan", "first", "second", "PASS", check(false), // Two parallel writers and a failed check.
    "first", "second", "PASS", check(true), check(true), // Repair, merge, test, and review.
    JSON.stringify({ analysis: "Good", lesson: "Check", revision: "" })];
  const metered = await scriptedProvider(null, { usage: true, replies });
  onTestFinished(metered.close);
  const missing = await scriptedProvider(null);
  onTestFinished(missing.close);
  const providers = new ProviderStore(config.dataDir);
  const register = async (vendorKey: string, baseUrl: string) => {
    const { id } = await providers.create({ name: vendorKey, vendorKey, baseUrl, authKind: "none",
      type: "openai_compatible", protocol: "openai-completions", models: [{ id: "fixture", displayName: "Fixture",
        contextWindow: 32000, maxTokens: 2048, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
    return { providerId: id, baseUrl, modelId: "fixture" };
  };
  const model = await register("metered", metered.baseUrl);
  const noUsage = await register("missing", missing.baseUrl);
  const phone = "private-owner-phone", tablet = "private-owner-tablet";
  const receipts: { owner: string; usage: ModelUsage }[] = [];
  const warning = vi.fn();
  const ask = workspaceModel(providers, [], (owner, usage) => {
    receipts.push({ owner, usage });
    if (receipts.length === 1) throw Error("private-storage-error");
  }, { warn: warning });
  const service = new Workspace({ dataDir: config.dataDir, providers, project: async () => project,
    authorized: async () => true, notify: async () => {}, ask });
  service.start();
  onTestFinished(() => service.close());
  const read = (owner = phone) => service.read(owner, "p");
  const apply = async (action: string, fields: object, owner = phone) => service.apply(owner, {
    projectId: "p", key: crypto.randomUUID(), expectedRevision: (await read(owner)).revision,
    owner: "forged-owner", action, ...fields
  });
  const topicId = (await apply("topic", { botId: "pi-chief", name: "Chief" })).topics[0]!.id;
  await apply("send", { ...model, topicId, text: "Create an editor" });
  await expect.poll(async () => (await read()).topics[0]?.messages[1]?.text, { timeout: 10_000 }).toBe("Private reply");
  expect(warning).toHaveBeenCalledWith("workspace-model", "Could not record workspace model usage", {
    code: "WORKSPACE_USAGE_RECORD_FAILED"
  });
  expect(JSON.stringify(warning.mock.calls)).not.toContain("private-storage-error");
  await apply("designBot", { ...model, topicId });
  await expect.poll(async () => (await read()).botDesign?.status, { timeout: 10_000 }).toBe("ready");
  const group = (await apply("topic", { teamId: "dev", name: "Group" }, tablet)).topics[0]!.id;
  await apply("send", { ...model, topicId: group, text: "Discuss" }, tablet);
  await expect.poll(async () => (await read(tablet)).topics[0]?.error, { timeout: 10_000 }).toBeTruthy();

  await apply("team", { id: "dev", name: "Parallel", members: ["dev", "qa", "review", "pi-chief"], coordinator: "dev" });
  const nextAt = Date.now() + 120000;
  const routine = (await apply("routine", { ...model, name: "Daily", intervalMinutes: 15, timeZone: "UTC",
    nextAt, parallel: true, teamId: "dev", goal: "Write PASS", criteria: ["contains:PASS"] })).routines[0]!;
  await apply("delegate", { id: routine.id, minutes: 60, count: 1 });
  expect(receipts).toHaveLength(3);
  await service.due(nextAt);
  await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 25000 }).toBe("approval");
  const run = (await read()).runs[0]!;
  expect(run).toMatchObject({ automatic: true, requests: 10, repairs: 1, tokens: 170 });
  await apply("accept", { id: run.id, digest: run.digest });
  await apply("idleReview", { ...model, enabled: true, minutes: 60, intervalMinutes: 5, count: 1, maxTokens: 64000 });
  await service.due(Date.now() + 360000);
  await expect.poll(async () => (await read()).runs[0]?.reflection?.status, { timeout: 10_000 }).toBe("ready");
  expect(metered.requests()).toBe(replies.length);
  expect(receipts).toEqual(replies.map((_, i) => ({ owner: i === 2 ? tablet : phone,
    usage: { input: 12, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 17 } })));

  await apply("send", { ...noUsage, topicId: group, text: "No usage" }, tablet);
  await expect.poll(async () => (await read(tablet)).topics[0]?.messages.at(-1)?.text, { timeout: 10_000 }).toBe("done");
  expect((await read(tablet)).topics[0]?.messages.at(-1)?.tokens).toBeGreaterThan(0);
  expect(receipts).toHaveLength(replies.length + 1);
  expect(receipts.at(-1)).toEqual({ owner: tablet, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
  expect(JSON.stringify([...metered.bodies, ...missing.bodies])).not.toMatch(/private-owner-|forged-owner/);
}, 40_000);
