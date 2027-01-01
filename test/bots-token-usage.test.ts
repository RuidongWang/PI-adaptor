import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { validateParams } from "../src/server/contract.js";
import { HostService } from "../src/server/host-service.js";
import { TokenUsage } from "../src/server/token-usage.js";
import { sha256, uuid } from "../src/util/id.js";
import type { Board } from "../src/workspace/state.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";
import { makeTempDirectory } from "./fixtures/scenarios.js";

const bots = { source: "bots" };
const counts = { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, totalTokens: 17 };

it("keeps contiguous per-device Bots pages across restarts and never substitutes estimates for missing counts", async () => {
  const root = await makeTempDirectory("bots-usage-");
  const owner = "private-device-1", other = "private-device-2";
  let ledger = new TokenUsage(root);
  try {
    ledger.record([{ id: "private-turn", sessionId: "private-session", status: "completed", createdAt: "", settledAt: new Date().toISOString() }]);
    const original = ledger.page({});
    expect(original.entries[0]).toMatchObject({ digest: sha256("private-turn") });
    const start = ledger.page(bots, owner);
    expect(start.entries).toEqual([]);
    expect(start.epoch).not.toBe(original.epoch);
    expect(() => ledger.page(bots)).toThrow();
    for (let i = 0; i < 251; i++) {
      if (!(i % 5)) ledger.recordBots(other, { ...counts, totalTokens: 100 });
      ledger.recordBots(owner, counts);
    }
    const first = ledger.page(bots, owner);
    expect(first).toMatchObject({ epoch: start.epoch, after: 0, hasMore: true });
    expect(first.entries).toHaveLength(250);
    expect(first.entries.every(row => row.source === "bots" && row.tokens.total === 17)).toBe(true);
    validateParams("usage/tokens", { ...bots, epoch: first.epoch, after: first.entries.length });
    ledger.close();
    ledger = new TokenUsage(root);
    const last = ledger.page({ ...bots, epoch: first.epoch.toUpperCase(), after: 250 }, owner);
    expect(last).toMatchObject({ epoch: first.epoch, after: 250, hasMore: false, entries: [{ tokens: { total: 17 } }] });
    expect(new Set([...first.entries, ...last.entries].map(row => row.digest)).size).toBe(251);
    expect(ledger.page({ ...bots, epoch: first.epoch, after: 251 }, owner)).toMatchObject({ after: 251, hasMore: false, entries: [] });
    expect(ledger.page({ ...bots, epoch: first.epoch, after: 252 }, owner)).toEqual(first);
    const separate = ledger.page({ ...bots, epoch: first.epoch, after: 1 }, other);
    expect(separate.epoch).not.toBe(first.epoch);
    expect(separate.after).toBe(0);
    expect(separate.entries).toHaveLength(51);
    expect(separate.entries.every(row => row.tokens.total === 100)).toBe(true);
    expect(ledger.page({}, owner)).toEqual(original);
    expect(ledger.page({ epoch: first.epoch, after: 1 }, owner)).toEqual(original);

    ledger.recordBots(owner, { ...counts, totalTokens: 0 });
    for (const invalid of [undefined, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      { ...counts, input: -1 }, { ...counts, output: 1.5 }, { ...counts, totalTokens: Infinity },
      { ...counts, input: Number.MAX_SAFE_INTEGER }]) ledger.recordBots(owner, invalid);
    const delta = ledger.page({ ...bots, epoch: first.epoch, after: 251 }, owner);
    expect(delta.entries[0]).toMatchObject({ source: "bots", partial: false, tokens: { total: 17 } });
    expect(delta.entries).toHaveLength(7);
    expect(delta.entries.slice(1).every(row => row.source === "bots" && row.partial && !("tokens" in row))).toBe(true);
  } finally { ledger.close(); }
  const db = await readFile(join(root, "meta", "token-usage.sqlite"), "utf8");
  expect(db).not.toMatch(/private-device|private-turn|private-session/);
});

it("shares host-level Bots model receipts across paired devices after replay and chat deletion", async () => {
  const { project, config } = await projectFixture("bots-usage-host-");
  const host = new HostService(config, new DeterministicAgentDriver());
  const complete = vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation(() => {
    const message: AssistantMessage = {
      role: "assistant", api: "openai-completions", provider: "private-service", model: "private-model", timestamp: Date.now(),
      content: [{ type: "text", text: "private-reply" }], stopReason: "stop",
      usage: { ...counts, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "text_delta", contentIndex: 0, delta: "private-reply", partial: message });
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  });
  try {
    await host.init();
    const owner = await pairOwner(host), other = await pairOwner(host);
    const { id: projectId } = await host.meta.registerProject(project, "private-project");
    const { id: providerId, baseUrl } = await host.providers.create({
      name: "private-service", vendorKey: "local", type: "openai_compatible", protocol: "openai-completions", authKind: "none",
      baseUrl: "http://127.0.0.1:18001/v1", models: [{ id: "private-model", displayName: "Private", contextWindow: 32000,
        maxTokens: 2048, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }]
    });
    expect((await host.initialize({ protocolVersion: "2.0.0" })).capabilities).toMatchObject({
      tokenUsage: true, botsTokenUsage: true, workspaceHostShared: true, workspaceStreaming: true, workspaceTools: true
    });
    const read = () => host.handle("workspace/read", { projectId }, owner) as Promise<Board>;
    const topic = await host.handle("workspace/apply", { projectId, key: uuid(), expectedRevision: (await read()).revision,
      action: "topic", botId: "dev", name: "private-topic", readOnlyTools: false }, owner) as Board;
    const topicId = topic.topics[0]!.id;
    const send = { projectId, key: uuid(), expectedRevision: topic.revision, action: "send", topicId,
      text: "private-prompt", providerId, baseUrl, modelId: "private-model" };
    await host.handle("workspace/apply", send, owner);
    await expect.poll(async () => (await read()).topics[0]!.messages.length).toBe(2);
    await host.handle("workspace/apply", send, owner);
    await host.handle("workspace/apply", { projectId, key: uuid(), expectedRevision: (await read()).revision,
      action: "remove", target: "topic", id: topicId }, owner);
    expect(complete).toHaveBeenCalledTimes(1);
    validateParams("usage/tokens", bots);
    const page = await host.handle("usage/tokens", bots, owner);
    expect(page).toMatchObject({ after: 0, hasMore: false, entries: [{ source: "bots", partial: false,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/), settledAt: expect.any(String),
      tokens: { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, total: 17 } }] });
    expect(await host.handle("usage/tokens", bots, other)).toEqual(page);
    expect(await host.handle("usage/tokens", {}, owner)).toMatchObject({ entries: [] });
    await expect(host.handle("usage/tokens", bots, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    for (const params of [{ ...bots, owner: owner.device.deviceId }, { source: "all" }, { ...bots, after: -1 }]) {
      expect(() => validateParams("usage/tokens", params)).toThrow();
      await expect(host.handle("usage/tokens", params, other)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const db = await readFile(join(config.dataDir, "meta", "token-usage.sqlite"), "utf8");
    for (const secret of [projectId, topicId, providerId, owner.device.deviceId, baseUrl, "private-"]) {
      expect(db).not.toContain(secret);
      expect(JSON.stringify(page)).not.toContain(secret);
    }
  } finally { complete.mockRestore(); await host.shutdown(); }
});
