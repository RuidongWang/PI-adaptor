import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import { BlobStore, MAX_IMAGE_BYTES } from "../src/media/blob-store.js";
import { JsonCommitUncertainError } from "../src/util/json-file.js";

describe("blob store", () => {
  it("repairs imported bytes and retries completion without losing staged or committed data", async () => {
    await checkScenarios(reimportCorruptBlob, retryCompletion);
  });

  async function reimportCorruptBlob() {
    const root = await mkdtemp(join(tmpdir(), "pi-media-repair-"));
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const store = new BlobStore(root);
    await store.init();
    const bytes = Buffer.from("original");
    const input = { sessionId: "s", dataBase64: bytes.toString("base64"), mimeType: "image/png", fileName: "x.png", kind: "output" as const };
    const first = await store.importImageBase64(input);
    const path = join(root, "media", "blobs", first.sha256);
    for (const damage of [() => rm(path), () => writeFile(path, Buffer.alloc(bytes.length))]) {
      await damage();
      expect((await store.importImageBase64(input)).id).toBe(first.id);
      expect((await store.readForTurn(first.id, "s")).dataBase64).toBe(input.dataBase64);
    }
  }

  async function retryCompletion() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-commit-"));
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const store = new BlobStore(root);
    await store.init();
    const bytes = Buffer.from("fixture image");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const created = await store.create({ sessionId: "s1", fileName: "a.png", mimeType: "image/png", byteLength: bytes.length, sha256: hash });
    await store.appendChunk(created.id, 0, bytes.toString("base64"));
    const internals = store as unknown as { save(index: unknown): Promise<void> };
    const save = internals.save.bind(store);
    vi.spyOn(internals, "save").mockRejectedValueOnce(new Error("fixture disk write failure"));
    await expect(store.complete(created.id, hash)).rejects.toThrow("fixture disk write failure");
    const part = join(root, "staging", `${created.id}.part`);
    expect(await readFile(part)).toEqual(bytes);
    vi.mocked(internals.save).mockImplementationOnce(async index => {
      await save(index);
      throw new JsonCommitUncertainError(join(root, "media", "index.json"), new Error("fixture directory sync failure"));
    });
    await expect(store.complete(created.id, hash)).rejects.toBeInstanceOf(JsonCommitUncertainError);
    expect(await readFile(part)).toEqual(bytes);
    const restarted = new BlobStore(root);
    expect(await restarted.read(created.id, 0, bytes.length)).toMatchObject({ dataBase64: bytes.toString("base64"), eof: true });
    expect(await restarted.complete(created.id, hash)).toMatchObject({ id: created.id, state: "ready" });
    await expect(stat(part)).rejects.toMatchObject({ code: "ENOENT" });
  }

  it("preserves concurrent registrations and shared blobs through upload, import and garbage collection", async () => {
    await checkScenarios(concurrentRegistrations, imageLifecycle, sharedImages);
  });

  async function concurrentRegistrations() {
    const store = new BlobStore(await mkdtemp(join(tmpdir(), "pi-adaptor-media-race-")));
    await store.init();
    const inputs = Array.from({ length: 4 }, (_, i) => store.create({ sessionId: "s", fileName: `${i}.png`, mimeType: "image/png", byteLength: 1, sha256: "0".repeat(64) }));
    const records = await Promise.all(inputs);
    await Promise.all(records.map((record) => store.appendChunk(record.id, 0, "YQ==")));
  }

  async function imageLifecycle() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-"));
    const store = new BlobStore(root);
    await store.init();
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02, 0x03]);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const created = await store.create({
      sessionId: "s1",
      fileName: "a.jpg",
      mimeType: "image/jpeg",
      byteLength: bytes.length,
      sha256: hash
    });
    expect(await store.appendChunk(created.id, 0, bytes.subarray(0, 3).toString("base64"))).toBe(3);
    await expect(store.appendChunk(created.id, 1, "AA==")).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });
    expect(await store.appendChunk(created.id, 1, bytes.subarray(1).toString("base64"))).toBe(bytes.length);
    expect(await store.appendChunk(created.id, 0, bytes.toString("base64"))).toBe(bytes.length);
    const ready = await store.complete(created.id, hash);
    expect(ready.state).toBe("ready");
    const read = await store.read(created.id, 0, 3);
    expect(Buffer.from(read.dataBase64, "base64").equals(bytes.subarray(0, 3))).toBe(true);
    expect(await store.gc(new Set([created.id]))).toBe(0);
    expect(await store.gc(new Set(), new Date(Date.now() + 25 * 60 * 60 * 1000))).toBe(1);
  }

  async function sharedImages() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-"));
    const store = new BlobStore(root);
    await store.init();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    const encoded = bytes.toString("base64");
    const first = await store.importImageBase64({
      sessionId: "session-a",
      dataBase64: encoded,
      mimeType: "image/png",
      fileName: "output.png",
      kind: "output"
    });
    const duplicate = await store.importImageBase64({
      sessionId: "session-a",
      dataBase64: encoded,
      mimeType: "image/png",
      fileName: "duplicate.png",
      kind: "output"
    });
    expect(duplicate.id).toBe(first.id);
    const branch = await store.importImageBase64({
      sessionId: "session-b",
      dataBase64: encoded,
      mimeType: "image/png",
      fileName: "branch.png",
      kind: "output"
    });

    expect(await store.deleteSession("session-a")).toBe(1);
    const read = await store.read(branch.id, 0, bytes.length);
    expect(Buffer.from(read.dataBase64, "base64").equals(bytes)).toBe(true);
    expect(await store.deleteSession("session-b")).toBe(1);
    await expect(store.read(branch.id, 0, bytes.length)).rejects.toMatchObject({
      code: "NOT_FOUND"
    });
  }

  it("rejects invalid digest, size and legacy paths without accessing external files", async () => {
    await checkScenarios(invalidUpload, malformedDigest, poisonedIndex);
  });

  async function invalidUpload() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-"));
    const store = new BlobStore(root);
    await store.init();
    await expect(
      store.create({
        sessionId: "s1",
        fileName: "big.png",
        mimeType: "image/png",
        byteLength: MAX_IMAGE_BYTES + 1,
        sha256: "0".repeat(64)
      })
    ).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });
    const bytes = Buffer.from("abc");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const created = await store.create({
      sessionId: "s1",
      fileName: "a.webp",
      mimeType: "image/webp",
      byteLength: 3,
      sha256: hash
    });
    await store.appendChunk(created.id, 0, bytes.toString("base64"));
    await expect(store.complete(created.id, "f".repeat(64))).rejects.toMatchObject({
      code: "ATTACHMENT_INVALID"
    });
  }

  async function malformedDigest() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-"));
    const store = new BlobStore(root);
    await store.init();
    for (const sha256 of ["../escape", "/etc/passwd", "A".repeat(64), "0".repeat(63), ""]) {
      await expect(
        store.create({ sessionId: "s1", fileName: "a.png", mimeType: "image/png", byteLength: 1, sha256 })
      ).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });
    }
    const bytes = Buffer.from("abc");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const created = await store.create({
      sessionId: "s1",
      fileName: "a.png",
      mimeType: "image/png",
      byteLength: bytes.length,
      sha256: hash
    });
    await store.appendChunk(created.id, 0, bytes.toString("base64"));
    await expect(store.complete(created.id, "../index.json")).rejects.toMatchObject({
      code: "ATTACHMENT_INVALID"
    });
  }

  async function poisonedIndex() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-media-"));
    const store = new BlobStore(root);
    await store.init();
    const sentinel = join(root, "media", "sentinel.txt");
    await writeFile(sentinel, "keep me");
    await writeFile(
      join(root, "media", "index.json"),
      JSON.stringify({
        version: 1,
        attachments: [
          {
            id: "legacy",
            sessionId: "s1",
            kind: "input",
            fileName: "a.png",
            mimeType: "image/png",
            byteLength: 1,
            sha256: "../sentinel.txt",
            state: "uploading",
            createdAt: new Date().toISOString()
          }
        ]
      })
    );

    expect(await store.deleteSession("s1")).toBe(1);
    expect(await readFile(sentinel, "utf8")).toBe("keep me");

    const other = join(root, "media", "other.txt");
    await writeFile(other, "keep me too");
    await writeFile(
      join(root, "media", "index.json"),
      JSON.stringify({
        version: 1,
        attachments: [
          {
            id: "legacy-deleted",
            sessionId: "s1",
            kind: "input",
            fileName: "a.png",
            mimeType: "image/png",
            byteLength: 1,
            sha256: "other.txt",
            state: "deleted",
            createdAt: new Date().toISOString()
          }
        ]
      })
    );
    await store.gc(new Set(), new Date(Date.now() + 25 * 60 * 60 * 1000));
    expect(await readFile(other, "utf8")).toBe("keep me too");
  }
});
