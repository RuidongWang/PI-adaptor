import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { ProviderStore } from "../src/providers/store.js";
import { applyProviderSeed, loadProviderSeed, parseProviderSeed } from "../src/providers/seed.js";

const ENTRY = {
  name: "DeepSeek",
  vendorKey: "test-deepseek-official",
  type: "openai_compatible",
  protocol: "openai_completions",
  baseUrl: "https://api.deepseek.com",
  authKind: "api_key",
  apiKey: "not-a-real-key",
  models: [
    {
      id: "deepseek-chat",
      displayName: "DeepSeek Chat",
      contextWindow: 128000,
      maxTokens: 8192,
      thinkingLevels: []
    }
  ]
};

describe("provider seed", () => {
  it("validates wrapped and bare seed files and applies them idempotently without persisting keys", async () => {
    await checkScenarios(seedShapes, malformedProviders, idempotentSeed, unreadableSeed);
  });

  function seedShapes() {
    const entries = parseProviderSeed({ providers: [ENTRY] });
    expect(entries).toHaveLength(1);
    expect(parseProviderSeed([ENTRY])).toEqual(entries);
    const entry = entries[0]!;
    const model = entry.models[0]!;
    expect(entry.vendorKey).toBe(ENTRY.vendorKey);
    expect(model.defaultThinkingLevel).toBeNull();
    expect(model.supportsImages).toBe(false);
    expect(model.contextWindow).toBe(128000);
  }

  function malformedProviders() {
    const { apiKey: _apiKey, ...noKey } = ENTRY;
    expect(() => parseProviderSeed({ providers: [noKey] })).toThrow(/requires apiKey/);
    expect(() => parseProviderSeed({ nope: true })).toThrow(/expected a JSON array/);
  }

  async function idempotentSeed() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-seed-"));
    const store = new ProviderStore(root, { allowPrivateHosts: true });

    const first = await applyProviderSeed(store, parseProviderSeed({ providers: [ENTRY] }));
    expect(first).toEqual({ created: 1, updated: 0 });

    const provider = (await store.list())[0]!;
    // A seeded key is validated and then dropped: the host keeps no key.
    expect(provider.hasApiKey).toBe(true);
    expect(provider.keyStorage).toBe("client");
    expect(await readFile(join(root, "providers", "providers.json"), "utf8")).not.toContain(ENTRY.apiKey);
    await expect(readdir(join(root, "providers", "secrets"))).rejects.toMatchObject({ code: "ENOENT" });

    // Same file again: no duplicate, the record is updated in place.
    const rotatedKey = "sk-test-rotated";
    const renamed = { ...ENTRY, name: "DeepSeek Official", apiKey: rotatedKey };
    const second = await applyProviderSeed(store, parseProviderSeed({ providers: [renamed] }));
    expect(second).toEqual({ created: 0, updated: 1 });
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(provider.id);
    expect(list[0]!.name).toBe("DeepSeek Official");
    expect(await readFile(join(root, "providers", "providers.json"), "utf8")).not.toContain(rotatedKey);
    await expect(readdir(join(root, "providers", "secrets"))).rejects.toMatchObject({ code: "ENOENT" });
  }

  async function unreadableSeed() {
    await expect(loadProviderSeed(join(tmpdir(), "pi-adaptor-seed-does-not-exist.json"))).rejects.toThrow(
      /not readable/
    );
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-seed-bad-"));
    const path = join(root, "bad.json");
    await writeFile(path, "{ not json", "utf8");
    await expect(loadProviderSeed(path)).rejects.toThrow(/not valid JSON/);
  }
});
