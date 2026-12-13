import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import * as storage from "../src/util/json-file.js";
import { EventJournal } from "../src/events/journal.js";

describe("event journal", () => {
  it("protects immutable journal entries and sequence continuity through append and sync failures", async () => {
    await checkScenarios(immutableAppend, sequenceExhaustion, suffixRepair, failedDirectorySync);
  });

  async function immutableAppend() {
    const root = await mkdtemp(join(tmpdir(), "pi-event-snapshot-"));
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const journal = new EventJournal(root);
    await journal.load();
    const after = journal.currentCursor();
    const payload = { value: { text: "at submission" }, unset: undefined };
    const work = journal.append("host", "test", payload);
    payload.value.text = "caller changed the input";
    const appended = await work;
    expect(appended.payload).toStrictEqual({ value: { text: "at submission" } });
    appended.payload.value = {};
    journal.replay("host", undefined, after)[0]!.payload.value = {};
    const path = join(root, "meta", "events.jsonl");
    expect(journal.replay("host", undefined, after)).toEqual([JSON.parse(await readFile(path, "utf8"))]);
  }

  async function sequenceExhaustion() {
    const root = await mkdtemp(join(tmpdir(), "pi-event-sequence-"));
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const journal = new EventJournal(root);
    await journal.load();
    const path = join(root, "meta", "events.jsonl");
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
    const root = await mkdtemp(join(tmpdir(), "pi-tail-"));
    const journal = new EventJournal(root);
    await journal.load();
    const path = join(root, "meta", "events.jsonl");
    const line = (sequence: number) => JSON.stringify({ sequence, kind: "test", scope: "host", payload: {} });
    await writeFile(`${path}.1`, line(1) + "\n");
    await writeFile(path, line(2));
    await journal.load();
    await journal.append("host", "test", {});
    await appendFile(path, '{"sequence":');
    await journal.load();
    await journal.load();
    expect(journal.replay("host", undefined, { epoch: journal.epoch, sequence: 0 }).map(event => event.sequence)).toEqual([1, 2, 3]);
  }

  async function failedDirectorySync() {
    const root = await mkdtemp(join(tmpdir(), "pi-sync-"));
    const journal = new EventJournal(root);
    await journal.load();
    const sync = vi.spyOn(storage, "syncDirectory").mockRejectedValueOnce(new Error("sync failed"));
    try { await expect(journal.append("session", "turn.failed", {})).rejects.toThrow("sync failed"); }
    finally { sync.mockRestore(); }
    await journal.append("host", "host.changed", {});
    await journal.append("session", "turn.failed", {});
    await journal.load();
    const rows = (await readFile(join(root, "meta", "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(entry => entry.sequence)).toEqual([1, 2]);
  }

  it("replays ordered retained events and preserves terminal state across rotation and restart", async () => {
    await checkScenarios(unconfirmedTerminals, concurrentAppends, cursorExpiry);
  });

  async function unconfirmedTerminals() {
    const root = await mkdtemp(join(tmpdir(), "pi-terminal-"));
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

  async function concurrentAppends() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-events-race-"));
    const journal = new EventJournal(root);
    await journal.load();
    const events = await Promise.all(Array.from({ length: 20 }, (_, i) => journal.append("host", "test", { i })));
    const lines = (await readFile(join(root, "meta", "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((event) => event.sequence)).toEqual(events.map((event) => event.sequence));
    expect(journal.replay("host", undefined, { epoch: journal.epoch, sequence: 1 }).map((event) => event.sequence)).toEqual(events.slice(1).map((event) => event.sequence));
  }

  async function cursorExpiry() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-events-"));
    const journal = new EventJournal(root);
    await journal.load();
    const first = await journal.append("session", "turn.started", { turn: {} }, { sessionId: "s1" });
    await journal.append("session", "item.delta", { delta: "a" }, { sessionId: "s1" });
    await journal.append("session", "item.delta", { delta: "b" }, { sessionId: "s2" });
    const replayed = journal.replay("session", "s1", { epoch: journal.epoch, sequence: first.sequence! });
    expect(replayed).toHaveLength(1);
    expect(() => journal.replay("session", "s1", { epoch: "old", sequence: 1 })).toThrow();
  }
});
