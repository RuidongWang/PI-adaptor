import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import { CachedJsonDocument } from "../src/util/cached-json-document.js";

type Document = { version: 1; value: number };
const empty = (): Document => ({ version: 1, value: 0 });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-cached-json-"));
  onScenarioFinished(() => rm(root, { recursive: true, force: true }));
  return join(root, "document.json");
}

describe("CachedJsonDocument", () => {
  it("caches committed documents and reloads only supported versions after failed writes", async () => {
    await checkScenarios(committedCacheAndReload, unsupportedVersion);
  });

  async function committedCacheAndReload() {
    const path = await fixture();
    const document = new CachedJsonDocument(path, empty, 1, "unsupported");
    expect(await document.load()).toEqual({ version: 1, value: 0 });
    await document.save({ version: 1, value: 3 });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, value: 3 });
    await writeFile(path, JSON.stringify({ version: 1, value: 9 }));
    expect((await document.load()).value).toBe(3);

    await writeFile(path, JSON.stringify({ version: 1, value: 1 }));
    const reopened = new CachedJsonDocument(path, empty, 1, "unsupported");
    expect((await reopened.load()).value).toBe(1);
    await rm(path);
    await mkdir(path);
    await expect(reopened.save({ version: 1, value: 2 })).rejects.toBeDefined();
    await rm(path, { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, value: 4 }));
    expect((await reopened.load()).value).toBe(4);
  }

  async function unsupportedVersion() {
    const path = await fixture();
    await writeFile(path, JSON.stringify({ version: 2, value: 0 }));
    const document = new CachedJsonDocument(path, empty, 1, "unsupported fixture version");
    await expect(document.load()).rejects.toMatchObject({ code: "INTERNAL", message: "unsupported fixture version" });
  }
});
