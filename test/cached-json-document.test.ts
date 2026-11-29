import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CachedJsonDocument } from "../src/util/cached-json-document.js";

type Document = { version: 1; value: number };
const empty = (): Document => ({ version: 1, value: 0 });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-cached-json-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return { root, path: join(root, "document.json") };
}

describe("CachedJsonDocument", () => {
  it("loads once and persists the saved value", async () => {
    const { path } = await fixture();
    const document = new CachedJsonDocument(path, empty, 1, "unsupported");
    expect(await document.load()).toEqual({ version: 1, value: 0 });
    await document.save({ version: 1, value: 3 });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, value: 3 });
    await writeFile(path, JSON.stringify({ version: 1, value: 9 }));
    expect((await document.load()).value).toBe(3);
  });

  it("rejects unsupported versions", async () => {
    const { path } = await fixture();
    await writeFile(path, JSON.stringify({ version: 2, value: 0 }));
    const document = new CachedJsonDocument(path, empty, 1, "unsupported fixture version");
    await expect(document.load()).rejects.toMatchObject({ code: "INTERNAL", message: "unsupported fixture version" });
  });

  it("drops its cache after a failed save", async () => {
    const { path } = await fixture();
    await writeFile(path, JSON.stringify({ version: 1, value: 1 }));
    const document = new CachedJsonDocument(path, empty, 1, "unsupported");
    await document.load();
    await rm(path);
    await mkdir(path);
    await expect(document.save({ version: 1, value: 2 })).rejects.toBeDefined();
    await rm(path, { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, value: 4 }));
    expect((await document.load()).value).toBe(4);
  });
});
