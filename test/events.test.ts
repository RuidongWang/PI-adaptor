import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, makeTempDirectory } from "./fixtures/scenarios.js";
import * as storage from "../src/util/json-file.js";
import { EventJournal } from "../src/events/journal.js";

async function openJournal(prefix: string) {
  const root = await makeTempDirectory(prefix);
  const journal = new EventJournal(root);
  await journal.load();
  return { root, journal, path: join(root, "meta", "events.jsonl") };
}

describe("event journal", () => {
  it("expires a dropped private event only for the device that needed it", async () => {
    const root = await makeTempDirectory("pi-device-retention-");
    const journal = new EventJournal(root, 2);
    await journal.load();
    const before = journal.currentCursor();
    await journal.append("host", "host.changed", { entities: ["workspace"] }, {}, "first");
    const shared = await journal.append("host", "session.created", { name: "shared" });
    const personal = await journal.append("host", "host.changed", { entities: ["workspace"] }, {}, "second");
    for (const source of [journal, new EventJournal(root, 2)]) {
      if (source !== journal) await source.load();
      expect(() => source.replay("host", undefined, before, "first")).toThrowError(expect.objectContaining({ code: "CURSOR_EXPIRED" }));
      expect(source.replay("host", undefined, before, "second")).toEqual([shared, personal]);
      expect(source.replay("host", undefined, before, "third")).toEqual([shared]);
      expect(source.replay("host", undefined, before)).toEqual([shared]);
    }
  });

  it("preserves committed sequences and replay boundaries across failures and rotation", async () => {
    await checkScenarios(
      immutableAppend, sequenceExhaustion, suffixRepair, failedDirectorySync,
      unconfirmedTerminals, concurrentAppends, cursorExpiry,
      epochRecovery
    );
  }, 45_000);

  async function immutableAppend() {
    const { path, journal } = await openJournal("pi-event-snapshot-");
    const after = journal.currentCursor();
    const payload = { value: { text: "at submission" }, unset: undefined };
    const work = journal.append("host", "test", payload);
    payload.value.text = "caller changed the input";
    const appended = await work;
    expect(appended.payload).toStrictEqual({ value: { text: "at submission" } });
    appended.payload.value = {};
    journal.replay("host", undefined, after)[0]!.payload.value = {};
    expect(journal.replay("host", undefined, after)).toEqual([JSON.parse(await readFile(path, "utf8"))]);
  }

  async function sequenceExhaustion() {
    const { root, path, journal } = await openJournal("pi-event-sequence-");
    const max = Number.MAX_SAFE_INTEGER;
    await writeFile(path, JSON.stringify({ sequence: max - 1, kind: "test", scope: "host", payload: {} }) + "\n");
    await journal.load();
    const after = journal.currentCursor();
    const last = await journal.append("host", "test", { final: true });
    expect(last.sequence).toBe(max);
    const committed = await readFile(path, "utf8");
    for (let index = 0; index < 2; index++) {
      await expect(journal.append("host", "test", {})).rejects.toMatchObject({ code: "INTERNAL", message: "event journal sequence exhausted" });
    }
    expect(await readFile(path, "utf8")).toBe(committed);
    expect(journal.replay("host", undefined, after)).toEqual([last]);
    const reopened = new EventJournal(root);
    await reopened.load();
    expect(reopened.currentCursor().sequence).toBe(max);
    expect(reopened.replay("host", undefined, { epoch: reopened.epoch, sequence: max - 1 })).toEqual([last]);
  }

  async function suffixRepair() {
    const { path, journal } = await openJournal("pi-tail-");
    const line = (sequence: number) => JSON.stringify({ sequence, kind: "test", scope: "host", payload: {} });
    await writeFile(`${path}.1`, line(1) + "\n");
    await writeFile(path, line(2));
    await journal.load();
    await journal.append("host", "test", {});
    const prior = journal.currentCursor();
    await appendFile(path, '{"sequence":');
    await journal.load();
    const repaired = journal.currentCursor();
    expect(repaired.epoch).not.toBe(prior.epoch);
    await journal.load();
    expect(journal.currentCursor()).toEqual(repaired);
    expect(() => journal.replay("host", undefined, prior)).toThrowError(expect.objectContaining({ code: "CURSOR_EXPIRED" }));
    expect(journal.replay("host", undefined, { epoch: journal.epoch, sequence: 0 }).map(event => event.sequence)).toEqual([1, 2, 3]);
  }

  async function failedDirectorySync() {
    const { path, journal } = await openJournal("pi-sync-");
    const sync = vi.spyOn(storage, "syncDirectory").mockRejectedValueOnce(new Error("sync failed"));
    try { await expect(journal.append("session", "turn.failed", {})).rejects.toThrow("sync failed"); }
    finally { sync.mockRestore(); }
    await journal.append("host", "host.changed", {});
    await journal.append("session", "turn.failed", {});
    await journal.load();
    const rows = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(entry => entry.sequence)).toEqual([1, 2]);
  }

  async function unconfirmedTerminals() {
    const root = await makeTempDirectory("pi-terminal-");
    const journal = new EventJournal(root, 1, 128, 1);
    await journal.load();
    await journal.append("session", "turn.failed", {}, { sessionId: "session", turnId: "pending" });
    await journal.append("host", "session.deleted", {}, { sessionId: "gone" });
    for (let index = 0; index < 5; index++) await journal.append("host", "test", { index });
    const restarted = new EventJournal(root, 1, 128, 1);
    await restarted.load(new Set(["pending", "deleted:gone"]));
    expect(restarted.hasTransition("session.deleted", "gone")).toBe(true);
    restarted.confirmTransition("deleted:gone");
    expect(restarted.hasTransition("session.deleted", "gone")).toBe(false);
    expect(restarted.hasTransition("turn.failed", "session", "pending")).toBe(true);
    restarted.confirmTransition("pending");
    expect(restarted.hasTransition("turn.failed", "session", "pending")).toBe(false);
  }

  async function epochRecovery() {
    const { root, path, journal } = await openJournal("pi-event-resume-");
    await journal.append("host", "one", {});
    const cursor = journal.currentCursor();
    await journal.append("host", "two", {});
    const last = await journal.append("host", "three", {});
    const reopened = new EventJournal(root);
    await reopened.load();
    expect(reopened.replay("host", undefined, cursor).map(event => event.kind)).toEqual(["two", "three"]);
    await writeFile(path, JSON.stringify(last) + "\n");
    await reopened.load();
    expect(() => reopened.replay("host", undefined, cursor)).toThrow();
    expect(reopened.replay("host", undefined, { ...cursor, sequence: 2 })).toEqual([last]);
  }

  async function concurrentAppends() {
    const { path, journal } = await openJournal("pi-adaptor-events-race-");
    const events = await Promise.all(Array.from({ length: 20 }, (_, i) => journal.append("host", "test", { i })));
    const lines = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((event) => event.sequence)).toEqual(events.map((event) => event.sequence));
    expect(journal.replay("host", undefined, { epoch: journal.epoch, sequence: 1 }).map((event) => event.sequence)).toEqual(events.slice(1).map((event) => event.sequence));
  }

  async function cursorExpiry() {
    const { journal } = await openJournal("pi-adaptor-events-");
    const first = await journal.append("session", "turn.started", { turn: {} }, { sessionId: "s1" });
    await journal.append("session", "item.delta", { delta: "a" }, { sessionId: "s1" });
    await journal.append("session", "item.delta", { delta: "b" }, { sessionId: "s2" });
    const replayed = journal.replay("session", "s1", { epoch: journal.epoch, sequence: first.sequence! });
    expect(replayed).toHaveLength(1);
    expect(() => journal.replay("session", "s1", { epoch: "old", sequence: 1 })).toThrow();
  }
});
