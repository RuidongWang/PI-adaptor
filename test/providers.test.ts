import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { checkScenarios, makeTempDirectory, onScenarioFinished, persistedText } from "./fixtures/scenarios.js";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { ensureHostDirectories, loadHostConfig, parseHostConfig } from "../src/config.js";
import type { ProviderDiscoveryRequest, ProviderDiscoveryTestOnly } from "../src/providers/discovery.js";
import { ProviderStore, type ProviderModel } from "../src/providers/store.js";
import * as storage from "../src/util/json-file.js";
import { HostService, type AuthContext } from "../src/server/host-service.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const gatewayAddress = Object.values(networkInterfaces()).flat().find(address =>
  address?.family === "IPv4" && !address.internal && !address.address.startsWith("169.254.")
)?.address;

it.skipIf(gatewayAddress === undefined)("uses a configured remote HTTP origin for discovery, saved providers and real model calls", async () => {
  const requests: Array<{ path: string | undefined; authorization: string | undefined }> = [];
  const gateway = createServer((request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization });
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture" }] }));
      return;
    }
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    request.resume();
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: object, finishReason: string | null) => `data: ${JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`;
    response.end(chunk({ role: "assistant", content: "HTTP fixture reply" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
  });
  gateway.listen(0, gatewayAddress!);
  await once(gateway, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    gateway.close(error => error ? reject(error) : resolve());
    gateway.closeAllConnections();
  }));
  const origin = `http://${gatewayAddress}:${(gateway.address() as { port: number }).port}`;
  const baseUrl = `${origin}/v1`;
  const root = await makeTempDirectory("pi-adaptor-http-provider-");
  await writeFile(join(root, "config.json"), JSON.stringify({ allowedHttpProviderOrigins: [origin] }));
  const config = loadHostConfig(["--home", root], {}, root);
  await ensureHostDirectories(config);
  const service = new HostService(config, new WorkerAgentDriver(config.agentDir));
  onTestFinished(() => service.shutdown());
  await service.init();
  const paired = await service.pair({}, (await service.createPairingToken()).token);
  const auth = { device: await service.tokens.authenticate(paired.deviceToken) };
  const apiKey = "fixture-http-key";
  const { models } = await service.handle("provider/discover", { baseUrl, apiKey }, auth) as { models: ProviderModel[] };
  expect(models.map(model => model.id)).toEqual(["fixture"]);
  const providerInput = {
    name: "Fixture", vendorKey: "fixture", type: "openai_compatible", protocol: "openai-completions",
    baseUrl, authKind: "api_key", apiKey, models
  };
  const { provider } = await service.handle("provider/create", { provider: providerInput }, auth) as { provider: { id: string } };
  await expect(service.handle("provider/update", { providerId: provider.id, provider: { ...providerInput, name: "HTTP Fixture" } }, auth))
    .resolves.toMatchObject({ provider: { id: provider.id, name: "HTTP Fixture" } });
  const project = await service.meta.registerProject(root, "Test project");
  const { session } = await service.handle("session/create", { projectId: project.id, providerId: provider.id, modelId: "fixture" }, auth) as { session: { id: string } };
  const sessionId = session.id;
  const providerBinding = { providerId: provider.id, baseUrl };
  await expect(service.handle("session/suggest-title", { sessionId, instruction: "Title prompt", apiKey, providerBinding }, auth))
    .resolves.toEqual({ title: "HTTP fixture reply" });
  const { turn } = await service.handle("turn/start", { sessionId, input: { text: "Turn prompt" }, apiKey, providerBinding }, auth) as { turn: { id: string } };
  await vi.waitFor(async () => {
    await expect(service.handle("turn/get", { turnId: turn.id }, auth)).resolves.toMatchObject({ turn: { status: "completed" } });
  }, { timeout: 8_000 });
  expect(requests).toEqual(["/v1/models", "/v1/chat/completions", "/v1/chat/completions"].map(path => ({
    path, authorization: `Bearer ${apiKey}`
  })));
});

describe("provider store", () => {
  it("keeps uncommitted provider changes and returned model arrays out of live routing", async () => {
    const root = await makeTempDirectory("provider-publication-");
    const store = new ProviderStore(root, { allowPrivateHosts: true });
    const input = { name: "Local", vendorKey: "local", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://local.invalid/v1", authKind: "none", models: [{ id: "local", displayName: "First",
        contextWindow: 4096, maxTokens: 1024, thinkingLevels: ["low"], defaultThinkingLevel: "low", supportsImages: false }] };
    const created = await store.create(input);
    created.models[0]!.thinkingLevels.push("unpublished");
    const initial = await store.list();
    expect.soft(initial[0]?.models).toEqual(input.models);
    initial[0]!.models.length = 0;
    expect.soft((await store.list())[0]?.models).toEqual(input.models);
    const disk = vi.spyOn(storage, "writeJsonFileAtomic");
    for (const change of [() => store.update(created.id, { ...input, baseUrl: "https://local.invalid/v2" }),
      () => store.delete(created.id), () => store.create({ ...input, vendorKey: "new" })]) {
      disk.mockImplementationOnce(async () => {
        const live = await store.list();
        expect.soft(live.map(provider => provider.baseUrl)).toEqual([input.baseUrl]);
        throw Error("fixture write failed");
      });
      await expect(change()).rejects.toThrow("fixture write failed");
      expect((await store.list()).map(provider => provider.baseUrl)).toEqual([input.baseUrl]);
    }
    const saved = await store.update(created.id, { ...input, baseUrl: "https://local.invalid/v2" });
    saved.models.length = 0;
    expect((await store.list())[0]).toMatchObject({ baseUrl: "https://local.invalid/v2", models: input.models });
  });

  it("serializes metadata updates and validates authentication without persisting keys", async () => {
    await checkScenarios(deletionAndCreation, apiKeyRedaction, modelUpdates, invalidAuth);
  });

  async function deletionAndCreation() {
    const store = new ProviderStore(await makeTempDirectory("pi-adaptor-provider-race-"), { allowPrivateHosts: true });
    const input = { name: "mock", type: "openai_compatible", protocol: "openai_compatible", baseUrl: "https://example.com", authKind: "none" as const, models: [] };
    const [first, second] = await Promise.all([store.create({ ...input, vendorKey: "one" }), store.create({ ...input, vendorKey: "two" })]);
    await expect(store.update(second.id, { ...input, vendorKey: "one" })).rejects.toMatchObject({ code: "CONFLICT" });
    for (const extra of [{ id: first.id }, { isDefault: true }, { createdAt: "other" }, { models: [{ id: "incomplete" }] }]) {
      await expect(store.update(second.id, { ...input, vendorKey: "two", ...extra })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect((await store.list()).map(entry => entry.vendorKey)).toEqual(["one", "two"]);
    await store.delete(second.id);
    expect((await store.list()).find((entry) => entry.id === first.id)?.isDefault).toBe(true);
  }

  async function apiKeyRedaction() {
    const root = await makeTempDirectory("pi-adaptor-provider-");
    const store = new ProviderStore(root, { allowPrivateHosts: true });
    const created = await store.create({
      name: "Mock",
      vendorKey: "mock",
      type: "openai_compatible",
      protocol: "openai_compatible",
      baseUrl: "https://example.com/v1",
      authKind: "api_key",
      apiKey: "sk-test-secret",
      models: []
    });
    // The host stores nothing: how the view describes the key changed.
    expect(created.hasApiKey).toBe(true);
    expect(created.apiKey).toBeUndefined();
    expect(created.apiKeyMask).toBeNull();
    expect(created.keyStorage).toBe("client");
    expect(await readFile(join(root, "providers", "providers.json"), "utf8")).not.toContain("sk-test-secret");
    // No secret directory is ever created on a fresh host.
    await expect(readdir(join(root, "providers", "secrets"))).rejects.toMatchObject({ code: "ENOENT" });
    await store.delete(created.id);
    expect(await store.list()).toHaveLength(0);
  }

  async function modelUpdates() {
    const root = await makeTempDirectory("pi-adaptor-provider-update-");
    const store = new ProviderStore(root, { allowPrivateHosts: true });
    const created = await store.create({
      name: "Original", vendorKey: "original", type: "openai_compatible",
      protocol: "openai_compatible", baseUrl: "https://example.com/v1",
      authKind: "api_key", apiKey: "sk-test-update-secret", models: [
        { id: "first", displayName: "First", contextWindow: 100_000, maxTokens: 8_192,
          thinkingLevels: ["off", "low"], defaultThinkingLevel: "low", supportsImages: false },
        { id: "second", displayName: "Second", contextWindow: 64_000, maxTokens: 4_096,
          thinkingLevels: [], defaultThinkingLevel: null, supportsImages: true }
      ]
    }, new Date("2026-01-01T00:00:00Z"));
    const updateSecret = "sk-test-update-secret";
    const updated = await store.update(created.id, {
      name: "Updated", vendorKey: "original", type: "openai_compatible",
      protocol: "openai_compatible", baseUrl: "https://example.com/v2", authKind: "api_key",
      apiKey: updateSecret,
      models: [
        { id: "next", displayName: "Next", contextWindow: 300_000, maxTokens: 24_000,
          thinkingLevels: ["off", "high"], defaultThinkingLevel: "high", supportsImages: true },
        { id: "mini", displayName: "Mini", contextWindow: 32_000, maxTokens: 2_048,
          thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }
      ]
    }, new Date("2026-01-02T00:00:00Z"));

    expect(updated.models.map((model) => model.id)).toEqual(["next", "mini"]);
    expect(updated.models[0]).toMatchObject({
      displayName: "Next", contextWindow: 300_000, maxTokens: 24_000,
      thinkingLevels: ["off", "high"], defaultThinkingLevel: "high", supportsImages: true
    });
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(updated.isDefault).toBe(true);
    expect(updated.apiKey).toBeUndefined();
    expect(updated.keyStorage).toBe("client");
    // An update carrying a key still leaves nothing on disk.
    expect(await readFile(join(root, "providers", "providers.json"), "utf8")).not.toContain(updateSecret);
    await expect(readdir(join(root, "providers", "secrets"))).rejects.toMatchObject({ code: "ENOENT" });
  }

  async function invalidAuth() {
    const root = await makeTempDirectory("pi-adaptor-provider-");
    const store = new ProviderStore(root, { allowPrivateHosts: true });
    await expect(
      store.create({
        name: "Mock",
        vendorKey: "mock",
        type: "openai_compatible",
        protocol: "openai_compatible",
        baseUrl: "https://example.com/v1",
        authKind: "api_key",
        models: []
      })
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  }
});

function makeDiscoveryHarness() {
  const requests: ProviderDiscoveryRequest[] = [];
  let statusCode = 200;
  let body = JSON.stringify({ data: [{ id: "model-b" }, { id: "model-a" }] });
  const testOnly: ProviderDiscoveryTestOnly = {
    lookup: async () => [{ address: "8.8.8.8" }],
    connect: async (_options, validateRemoteAddress) => {
      validateRemoteAddress("8.8.8.8");
      return {
        remoteAddress: "8.8.8.8",
        request: async (request) => {
          requests.push(request);
          return {
            statusCode,
            headers: {},
            body: Readable.from([body]),
            close: vi.fn()
          };
        },
        close: vi.fn()
      };
    }
  };
  return {
    requests,
    testOnly,
    setStatus(value: number) { statusCode = value; },
    setBody(value: string) { body = value; }
  };
}

async function makeDiscoveryService() {
  const root = await makeTempDirectory("pi-adaptor-test-discovery-service-");
  const harness = makeDiscoveryHarness();
  const config = parseHostConfig([
    "--data-dir", join(root, "data"),
    "--agent-dir", join(root, "agent")
  ], {}, root);
  await ensureHostDirectories(config);
  const service = new HostService(config, new DeterministicAgentDriver(), { testOnly: harness.testOnly });
  onScenarioFinished(() => service.shutdown());
  await service.init();
  const pairing = await service.createPairingToken();
  const paired = await service.tokens.pair(pairing.token, "discovery-owner");
  const auth = { device: await service.tokens.authenticate(paired.deviceToken) } satisfies AuthContext;
  return { service, harness, auth };
}

describe("HostService provider/discover", () => {
  it("scopes discovery credentials and snapshots to the current provider and deadline", async () => {
    await checkScenarios(
      savedDiscovery, adHocKeyLifetime, protocolForwarding, requestValidation, providerTest,
      serializedSnapshot, snapshotDeadline
    );
  }, 30_000);

  async function savedDiscovery() {
    const { service, harness, auth } = await makeDiscoveryService();
    const saved = await service.providers.create({
      name: "Saved", vendorKey: "saved", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit/v1", authKind: "api_key", apiKey: "saved-secret", models: []
    });
    const none = await service.providers.create({
      name: "None", vendorKey: "none", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit/v2", authKind: "none", models: []
    });
    // A saved api_key provider cannot authenticate: the host never stored its key.
    await expect(service.handle("provider/discover", {
      providerId: saved.id,
      context: { requestId: "req_saved" }
    }, auth)).rejects.toMatchObject({
      code: "PROVIDER_SECRET_MISSING",
      data: expect.objectContaining({ field: "providerId" })
    });
    expect(harness.requests).toHaveLength(0);

    const result = await service.handle("provider/discover", {
      providerId: none.id,
      context: { requestId: "req_none" }
    }, auth) as { models: Array<{ id: string }> };
    expect(result.models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
    expect(result).not.toHaveProperty("baseUrl");
    expect(result).not.toHaveProperty("apiKey");
    expect(harness.requests[0]?.path).toBe("/v2/models");
    expect(harness.requests[0]?.headers).not.toHaveProperty("Authorization");
  }

  async function adHocKeyLifetime() {
    const { service, harness, auth } = await makeDiscoveryService();
    const idempotencyRun = vi.spyOn((service as any).idempotency, "run");
    const temporaryKey = "temporary-discovery-key-never-persist";
    const result = await service.handle("provider/discover", {
      baseUrl: "https://provider.unit/v1/chat/completions",
      apiKey: temporaryKey,
      context: { requestId: "req_ad_hoc" }
    }, auth);
    expect(result).toMatchObject({ models: expect.any(Array) });
    expect(harness.requests[0]?.path).toBe("/v1/models");
    expect(harness.requests[0]?.headers.Authorization).toBe(`Bearer ${temporaryKey}`);
    expect(idempotencyRun).not.toHaveBeenCalled();
    expect(await service.providers.list()).toHaveLength(0);
    expect(await persistedText(service.config.dataDir)).not.toContain(temporaryKey);
    expect(JSON.stringify(result)).not.toContain(temporaryKey);
  }

  async function protocolForwarding() {
    const { service, harness, auth } = await makeDiscoveryService();
    await service.handle("provider/discover", {
      baseUrl: "https://provider.unit/v1",
      apiKey: "anthropic-temporary-key",
      protocol: "anthropic-messages",
      context: { requestId: "req_protocol" }
    }, auth);
    expect(harness.requests[0]?.path).toBe("/v1/models");
    expect(harness.requests[0]?.headers["x-api-key"]).toBe("anthropic-temporary-key");
    expect(harness.requests[0]?.headers).not.toHaveProperty("Authorization");

    await expect(service.handle("provider/discover", {
      baseUrl: "https://provider.unit/v1",
      apiKey: "key",
      protocol: "graphql"
    }, auth)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      data: expect.objectContaining({ field: "protocol", reason: "unsupported" })
    });
  }

  async function requestValidation() {
    const { service, harness, auth } = await makeDiscoveryService();
    const invalid = [
      {},
      { providerId: "saved", baseUrl: "https://provider.unit", apiKey: "key" },
      { baseUrl: "https://provider.unit" },
      { apiKey: "key" },
      { providerId: "" },
      { providerId: "saved", idempotencyKey: "forbidden" },
      { providerId: "saved", context: { requestId: "req", idempotencyKey: "forbidden" } },
      { providerId: "saved", context: { requestId: "req" }, extra: true }
    ];
    for (const params of invalid) {
      await expect(service.handle("provider/discover", params, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    await expect(service.handle("provider/discover", { providerId: "missing" }, auth)).rejects.toMatchObject({
      code: "NOT_FOUND",
      data: expect.objectContaining({ field: "providerId" })
    });
    await expect(service.handle("provider/discover", { providerId: "missing" }, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(service.handle("provider/discover", { providerId: "missing" }, {
      device: { ...auth.device, role: "viewer" as never }
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(harness.requests).toHaveLength(0);

    const saved = await service.providers.create({
      name: "Saved", vendorKey: "saved", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit", authKind: "api_key", apiKey: "saved-secret", models: []
    });
    // Creating a provider writes no secret, so nothing can be deleted to make it "missing".
    expect(await readdir(join(service.config.dataDir, "providers"))).not.toContain("secrets");
    await expect(service.handle("provider/discover", { providerId: saved.id }, auth)).rejects.toMatchObject({
      code: "PROVIDER_SECRET_MISSING",
      data: expect.objectContaining({ field: "providerId" })
    });

    harness.setStatus(500);
    harness.setBody("sensitive upstream body");
    try {
      await service.handle("provider/discover", { baseUrl: "https://provider.unit", apiKey: "temporary" }, auth);
      throw new Error("expected discovery failure");
    } catch (error) {
      const envelope = (error as { toJSONRPC(id: string): any }).toJSONRPC("req_upstream");
      expect(envelope.error).toMatchObject({
        code: -32029,
        data: { code: "UPSTREAM_UNAVAILABLE", reason: "upstream_http", upstreamStatus: 500 }
      });
      expect(JSON.stringify(envelope)).not.toContain("sensitive upstream body");
      expect(JSON.stringify(envelope)).not.toContain("temporary");
    }
  }

  async function providerTest() {
    const { service, auth } = await makeDiscoveryService();
    const none = await service.providers.create({
      name: "None", vendorKey: "none", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit/v2", authKind: "none", models: []
    });
    const keyed = await service.providers.create({
      name: "Keyed", vendorKey: "keyed", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit/v1", authKind: "api_key", apiKey: "key", models: []
    });
    expect(await service.handle("provider/test", { providerId: none.id }, auth)).toMatchObject({ ok: true });
    expect(await service.handle("provider/test", { providerId: keyed.id }, auth)).toMatchObject({ ok: false });
    await expect(service.handle("provider/test", { providerId: "missing" }, auth)).rejects.toMatchObject({
      code: "NOT_FOUND",
      data: expect.objectContaining({ field: "providerId" })
    });
  }

  async function serializedSnapshot() {
    const root = await makeTempDirectory("pi-adaptor-provider-snapshot-");
    const store = new ProviderStore(root, { allowPrivateHosts: true });
    const created = await store.create({
      name: "Original", vendorKey: "snapshot", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider-a.unit/v1", authKind: "none", models: []
    });
    const update = {
      name: "Updated", vendorKey: "snapshot", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider-b.unit/v1", authKind: "none" as const, models: []
    };
    for (let index = 0; index < 20; index++) {
      const [snapshot] = await Promise.all([
        store.discoveryInput(created.id),
        index % 2 === 0 ? store.update(created.id, update) : Promise.resolve(null)
      ]);
      expect(["https://provider-a.unit/v1", "https://provider-b.unit/v1"]).toContain(snapshot.baseUrl);
      expect(snapshot.apiKey).toBeUndefined();
    }
  }

  async function snapshotDeadline() {
    const { service, auth } = await makeDiscoveryService();
    const saved = await service.providers.create({
      name: "Slow", vendorKey: "slow", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://provider.unit/v1", authKind: "api_key", apiKey: "saved-secret", models: []
    });
    vi.useFakeTimers();
    const delayed = () => new Promise<any>((resolve) => {
      setTimeout(() => resolve({ baseUrl: "https://provider.unit/v1", apiKey: "saved-secret" }), 8_000);
    });
    vi.spyOn(service.providers, "list").mockImplementation(delayed);
    (service.providers as any).discoveryInput = vi.fn(delayed);
    const pending = service.handle("provider/discover", {
      providerId: saved.id,
      context: { requestId: "req_slow_saved" }
    }, auth);
    void pending.catch(() => undefined);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(7_001);
    expect(settled).toBe(true);
    const envelope = await pending.then(
      () => { throw new Error("expected a deadline error"); },
      (error: { toJSONRPC(id: string): any }) => error.toJSONRPC("req_slow_saved")
    );
    expect(envelope.error).toMatchObject({ code: -32028, data: { code: "UPSTREAM_TIMEOUT" } });
  }
});
