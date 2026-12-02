import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { textFromToolResult, ToolOutputDeltaTracker } from "../src/agent/driver.js";
import { EventJournal } from "../src/events/journal.js";
import { BlobStore } from "../src/media/blob-store.js";
import { discoverProviderModels, type ProviderDiscoveryRequest } from "../src/providers/discovery.js";
import { historyPage, textPreview } from "../src/server/history-projector.js";
import { IdempotencyStore, requestDigest } from "../src/server/idempotency.js";
import { SerialQueue } from "../src/util/serial-queue.js";
import { rule, signal, withDirectory } from "./fixtures/history-stress.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { publicAssistantMessage } from "../src/providers/runtime.js";

rule("history pages conserve every message in order within the wire byte budget", async random => {
  const entries: SessionEntry[] = [];
  const expected: string[] = [];
  const texts = new Map<string, string>();
  for (let index = 0; index < 19; index++) {
    const id = `row-${index}`;
    const common = { id, timestamp: new Date(index).toISOString(), parentId: entries.at(-1)?.id ?? null };
    if (index % 5 === 1) {
      entries.push({ ...common, type: "session_info", name: random.text() });
      continue;
    }
    const text = index === 8 ? "中🙂\n".repeat(70_000) : random.text().repeat(random.int(1, 80));
    entries.push({ ...common, type: "message", message: { role: "user", content: text, timestamp: index } });
    expected.push(id);
    texts.set(id, text);
  }
  // Plain text messages have no blobs; the real projector must not try to open any.
  await withDirectory(async root => {
    const blobs = new BlobStore(root);
    const ordered: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < expected.length; pageNumber++) {
      const limit = random.int(1, 8);
      const baseBytes = random.int(512, 16_000);
      const page = await historyPage(blobs, "session", entries, cursor, limit, baseBytes);
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(limit);
      expect(Buffer.byteLength(JSON.stringify(page.items)) - 2 + baseBytes).toBeLessThanOrEqual(512 * 1024);
      const ids = page.items.map(item => {
        const id = String(item.id);
        const original = texts.get(id)!;
        if (id === "row-8") {
          expect(item.textByteLength).toBe(Buffer.byteLength(original));
          const preview = String(item.text);
          expect(preview.endsWith("\n…")).toBe(true);
          expect(original.startsWith(preview.slice(0, -2))).toBe(true);
          expect(Buffer.byteLength(preview.slice(0, -2))).toBeLessThanOrEqual(8192);
        } else { expect(item.text).toBe(original); }
        return id;
      });
      ordered.unshift(...ids);
      cursor = ids[0]!;
      expect(page.hasMore).toBe(ordered.length < expected.length);
      if (!page.hasMore) break;
    }
    expect(ordered).toEqual(expected);
    await expect(historyPage(blobs, "session", entries, "deleted-row", 3, 512))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

rule("tool snapshot deltas never duplicate text and UTF-8 previews end on scalar boundaries", random => {
  const tracker = new ToolOutputDeltaTracker();
  const snapshots = new Map<string, string>();
  for (let step = 0; step < 32; step++) {
    const id = `tool-${random.int(0, 3)}`;
    const old = snapshots.get(id) ?? "";
    const addition = random.text();
    const operation = random.pick(["append", "append", "duplicate", "rewrite"]);
    const replacement = `rewrite-${step}:${addition}`;
    const text = operation === "append" ? old + addition : operation === "duplicate" ? old : replacement;
    const blocks = Array.from(text, scalar => ({ type: "text", text: scalar }));
    expect(textFromToolResult({ content: blocks })).toBe(text);
    const delta = tracker.accept(id, text);
    expect(delta).toBe(operation === "append" ? addition : operation === "rewrite" && !old ? replacement : "");
    snapshots.set(id, text);

    const bytes = random.pick([0, 1, 2, 3, 4, Buffer.byteLength(text), random.int(0, 48)]);
    let prefix = "";
    for (const scalar of text) {
      if (Buffer.byteLength(prefix + scalar) > bytes) break;
      prefix += scalar;
    }
    expect(textPreview(text, bytes)).toBe(prefix === text ? text : prefix + "\n…");
  }
});

rule("journal replay is a complete per-scope suffix or reports an expired cursor", random => withDirectory(async root => {
  const capacity = random.int(2, 9);
  const journal = new EventJournal(root, capacity);
  await journal.load();
  const owners = Array.from({ length: random.int(12, 22) }, () => random.pick(["host", "a", "b"]));
  const written = await Promise.all(owners.map((owner, index) =>
    journal.append(owner === "host" ? "host" : "session", "test", { index }, owner === "host" ? {} : { sessionId: owner })));
  expect(written.map(event => event.sequence)).toEqual(owners.map((_, index) => index + 1));
  const path = join(root, "meta", "events.jsonl");
  const original = await readFile(path, "utf8");
  const split = random.int(1, owners.length - 1);
  const lines = original.trimEnd().split("\n");
  const rotated = lines.slice(0, split).join("\n") + "\n";
  await writeFile(path + ".1", rotated);
  await writeFile(path, lines.slice(split).join("\n"));
  const recovered = new EventJournal(root, capacity);
  await recovered.load();
  await appendFile(path, '{"sequence":');
  await recovered.load();
  expect(await readFile(path + ".1", "utf8")).toBe(rotated);
  expect(await readFile(path, "utf8")).toBe(lines.slice(split).join("\n") + "\n");
  for (const source of [journal, recovered]) {
    for (const owner of ["host", "a", "b", "absent"]) {
      const scope = owner === "host" ? "host" : "session";
      for (let sequence = 0; sequence <= owners.length; sequence++) {
        const expected = owners.flatMap((origin, index) => origin === owner && index >= sequence ? [index] : []);
        const replay = () => source.replay(scope, owner === "host" ? undefined : owner, { epoch: source.epoch, sequence });
        if (expected.some(index => index < owners.length - capacity)) {
          expect(replay).toThrowError(expect.objectContaining({ code: "CURSOR_EXPIRED" }));
        } else { expect(replay().map(event => event.payload.index)).toEqual(expected); }
      }
    }
  }
  expect(() => recovered.replay("host", undefined, journal.currentCursor())).toThrowError(expect.objectContaining({ code: "CURSOR_EXPIRED" }));
  expect((await recovered.append("host", "after-restart", {})).sequence).toBe(owners.length + 1);
}));

rule("independent idempotency keys progress while same-device retries share one durable outcome", random => withDirectory(async root => {
  const store = new IdempotencyStore(root);
  const reopened = new IdempotencyStore(root);
  const blocked = signal();
  const entered = signal();
  const key = `request-${random.int(0, 999)}`;
  const payload = random.text();
  const marker = `one-time-fixture-${random.int(0, 999_999)}`;
  const digest = requestDigest({ nested: { apiKey: marker }, payload, context: { requestId: "first" } });
  const retryDigest = requestDigest({ context: { requestId: "new" }, payload, nested: { apiKey: marker + "-rotated" } });
  expect(retryDigest).toBe(digest);
  let executions = 0;
  const receipt = { ordinal: random.int(1, 100_000), text: payload };
  const work = async () => { executions++; entered.release(); await blocked.promise; return receipt; };
  const attempts = [store.run(key, "turn/start", digest, work, "a")];
  try {
    await entered.promise;
    for (let index = 0, count = random.int(1, 6); index < count; index++) {
      attempts.push(store.run(key, "turn/start", retryDigest, work, "a"));
    }
    const independent = await store.run(key, "turn/start", digest, async () => "receipt-b", "b");
    expect(independent).toBe("receipt-b");
    blocked.release();
    expect(await Promise.all(attempts)).toEqual(attempts.map(() => receipt));
    expect(await reopened.run(key, "turn/start", retryDigest, work, "a")).toEqual(receipt);
    await expect(reopened.run(key, "turn/start", requestDigest({ payload: payload + "!" }), work, "a"))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(executions).toBe(1);
    expect(await readFile(join(root, "meta", "idempotency.json"), "utf8")).not.toContain(marker);
  } finally {
    blocked.release();
    await Promise.allSettled(attempts);
    store.close(); reopened.close();
  }
}));

rule("the serial queue drains in submission order and individual failures do not poison later work", async random => {
  const queue = new SerialQueue();
  const outcomes = Array.from({ length: random.int(8, 32) }, (_, index) => index === 0 || index % 7 === 0 || random.int(0, 5) === 0);
  outcomes[outcomes.length - 1] = false;
  const entered: number[] = [];
  let active = 0;
  const jobs = outcomes.map((fails, index) => queue.run(async () => {
    active++; expect(active).toBe(1); entered.push(index);
    await Promise.resolve(); active--;
    if (fails) throw new Error(`fixture-${index}`);
    return index;
  }));
  const results = await Promise.allSettled(jobs);
  await queue.wait();
  expect(entered).toEqual(outcomes.map((_, index) => index));
  expect(results.map(result => result.status)).toEqual(outcomes.map(fails => fails ? "rejected" : "fulfilled"));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") expect(result.reason).toHaveProperty("message", `fixture-${index}`);
    else expect(result.value).toBe(index);
  }
});

rule("attachment retries preserve every uploaded byte and only release unreferenced blobs", random => withDirectory(async root => {
  const store = new BlobStore(root); await store.init();
  const bytes = Buffer.from(Array.from({ length: random.int(2, 8192) }, () => random.int(0, 255)));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const record = await store.create({ sessionId: "left", fileName: "image.png", mimeType: "image/png", byteLength: bytes.length, sha256: hash });
  const cut = random.int(1, bytes.length - 1);
  const prefix = bytes.subarray(0, cut).toString("base64");
  expect(await store.appendChunk(record.id, 0, prefix)).toBe(cut);
  expect(await store.appendChunk(record.id, 0, prefix)).toBe(cut);
  const overlap = random.int(0, cut - 1);
  const different = Buffer.from([bytes[overlap]! ^ 1]);
  await expect(store.appendChunk(record.id, overlap, different.toString("base64"))).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });
  expect(await store.appendChunk(record.id, overlap, bytes.subarray(overlap).toString("base64"))).toBe(bytes.length);
  await store.complete(record.id, hash);
  const other = await store.importImageBase64({ sessionId: "right", kind: "output", fileName: "same.png", mimeType: "image/png", dataBase64: bytes.toString("base64") });
  await store.deleteSession("left");
  const reopened = new BlobStore(root);
  const received: Buffer[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const length = random.int(1, 2048);
    const part = await reopened.read(other.id, offset, length);
    const chunk = Buffer.from(part.dataBase64, "base64");
    expect(chunk.equals(bytes.subarray(offset, offset + length))).toBe(true);
    received.push(chunk); offset += chunk.length;
    expect(part.eof).toBe(offset === bytes.length);
  }
  expect(createHash("sha256").update(Buffer.concat(received)).digest("hex")).toBe(hash);
  expect(await reopened.read(other.id, bytes.length, 1)).toMatchObject({ eof: true, dataBase64: "" });
}));

rule("model discovery chooses credentials by protocol and keeps first metadata per model ID", async random => {
  const key = `fixture-${random.int(0, 1_000_000)}`;
  const ids = Array.from({ length: random.int(2, 15) }, (_, index) => `model-${index}`);
  const rows = ids.map((id, index) => ({ id, displayName: `first-${id}`, contextWindow: random.int(1000, 200_000),
    maxTokens: random.int(32, 512), thinkingLevels: index % 2 ? ["low", "high"] : [], defaultThinkingLevel: "high" }));
  const data = rows.flatMap(row => [row, { id: row.id, displayName: `duplicate-${row.id}` }]);
  for (const [protocol, header] of [
    ["openai-completions", "Authorization"], ["openai-responses", "Authorization"],
    ["anthropic-messages", "x-api-key"], ["google-generative-ai", "x-goog-api-key"]
  ] as const) {
    const requests: ProviderDiscoveryRequest[] = [];
    const models = await discoverProviderModels({ baseUrl: `https://provider.invalid/${random.pick(["v1", "v1/", "v1/models"])}`, protocol, apiKey: key }, {
      testOnly: {
        lookup: async () => [{ address: "8.8.8.8" }],
        connect: async options => ({
          remoteAddress: options.address, close() {},
          async request(request) {
            requests.push(request);
            return { statusCode: 200, headers: {}, body: Readable.from([Buffer.from(JSON.stringify({ data }))]), close() {} };
          }
        })
      }
    });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.path).toBe("/v1/models");
    expect(Object.entries(request.headers).filter(([, value]) => value.includes(key)))
      .toEqual([[header, header === "Authorization" ? `Bearer ${key}` : key]]);
    if (protocol === "anthropic-messages") expect(request.headers["anthropic-version"]).toBe("2023-06-01");
    expect(models.models.map(model => model.id)).toEqual([...ids].sort());
    for (const row of rows) expect(models.models.find(model => model.id === row.id)).toMatchObject({
      ...row, defaultThinkingLevel: row.thinkingLevels.includes("high") ? "high" : null
    });
  }
});

rule("assistant error projections never publish provider diagnostics or discard successful text", random => {
  const marker = `synthetic-diagnostic-${random.int(0, 1_000_000)}`;
  const text = random.text();
  const successful: AssistantMessage = {
    role: "assistant", api: "openai-responses", provider: "fixture", model: "local", timestamp: random.index,
    content: [{ type: "text", text }], stopReason: "stop", rawStopReason: marker,
    usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  };
  const good = publicAssistantMessage(successful);
  expect(good.content).toEqual([{ type: "text", text }]);
  expect(JSON.stringify(good)).not.toContain(marker);
  for (const stopReason of ["error", "stop"] as const) {
    const failed = publicAssistantMessage({ ...successful, stopReason, content: [{ type: "text", text: marker }], errorMessage: marker });
    expect(failed.content).toEqual([]); expect(failed.errorMessage).toBe("Model request failed");
    expect(JSON.stringify(failed)).not.toContain(marker);
  }
});

rule("capacity cleanup retains every live receipt and expired identities cannot be replayed after restart", random => withDirectory(async root => {
  const store = new IdempotencyStore(root), reopened = new IdempotencyStore(root);
  const now = new Date(1_700_000_000_000 + random.int(0, 999_999));
  const ttl = 24 * 60 * 60 * 1000;
  const stale = random.int(0, 4999);
  const records = Array.from({ length: 5000 }, (_, index) => ({ key: String(index), deviceId: "phone", method: "turn/start",
    digest: "original", state: "done", result: `result-${index}`, createdAt: now.toISOString() }));
  const path = join(root, "meta", "idempotency.json");
  await mkdir(join(root, "meta")); await writeFile(path, JSON.stringify({ version: 1, records }));
  let workCalls = 0;
  const work = async () => { workCalls++; return "fresh"; };
  try {
    await expect(store.run("new", "turn/start", "original", work, "phone", now)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const liveIndex = (stale + 1) % 5000;
    expect(await store.run(String(liveIndex), "turn/start", "original", work, "phone", now)).toBe(`result-${liveIndex}`);
    expect(workCalls).toBe(0);
    records[stale]!.state = random.pick(["done", "pending"]);
    records[stale]!.createdAt = new Date(now.getTime() - ttl - random.int(1, 1000)).toISOString();
    await writeFile(path, JSON.stringify({ version: 1, records }));
    expect(await reopened.run("new", "turn/start", "fresh", work, "phone", now)).toBe("fresh");
    const clean = new IdempotencyStore(root);
    try {
      await expect(clean.run(String(stale), "turn/start", "original", work, "phone", now)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await clean.run(String(liveIndex), "turn/start", "original", work, "phone", now)).toBe(`result-${liveIndex}`);
      expect(workCalls).toBe(1);
    } finally { clean.close(); }
  } finally { store.close(); reopened.close(); }
}));
