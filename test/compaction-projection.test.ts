import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { BlobStore } from "../src/media/blob-store.js";
import { NativeSessionCatalog } from "../src/pi/session-catalog.js";
import { compactionItemFromEntry } from "../src/pi/session-item-projection.js";
import { historyPage } from "../src/server/history-projector.js";
import { withDirectory } from "./fixtures/history-stress.js";

function entries(): SessionEntry[] {
  return [
    {
      type: "message",
      id: "user-1",
      parentId: null,
      timestamp: "2026-12-04T00:00:00.000Z",
      message: { role: "user", content: "inspect the logs", timestamp: 1 }
    },
    {
      type: "compaction",
      id: "compaction-1",
      parentId: "user-1",
      timestamp: "2026-12-04T00:01:00.000Z",
      summary: "Kept decisions, files, and open questions.",
      firstKeptEntryId: "assistant-1",
      tokensBefore: 48_000
    },
    {
      type: "message",
      id: "assistant-1",
      parentId: "compaction-1",
      timestamp: "2026-12-04T00:02:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2 } as never
    }
  ];
}

describe("compaction session projection", () => {
  it("projects compaction consistently across live events, ordered pages and summary reads", async () => {
    await checkScenarios(historyOrder, pageCursor, liveCompaction, summaryChunk);
  });

  async function historyOrder() {
    await withDirectory(async root => {
      const page = await historyPage(new BlobStore(root), "session", entries(), undefined, 20, 2);
      expect(page.items.map(item => item.id)).toEqual(["user-1", "compaction-1", "assistant-1"]);
      expect(page.items[1]).toMatchObject({
        itemType: "compaction",
        kind: "compaction",
        role: "system",
        text: "Kept decisions, files, and open questions.",
        status: "completed",
        tokensBefore: 48_000,
        firstKeptEntryId: "assistant-1"
      });
    });
  }

  async function pageCursor() {
    await withDirectory(async root => {
      const page = await historyPage(new BlobStore(root), "session", entries(), "compaction-1", 20, 2);
      expect(page.items.map(item => item.id)).toEqual(["user-1"]);
      expect(page.hasMore).toBe(false);
    });
  }

  function liveCompaction() {
    const compaction = entries()[1];
    if (compaction?.type !== "compaction") throw new Error("fixture must contain a compaction");
    expect(compactionItemFromEntry(compaction)).toMatchObject({
      id: "compaction-1",
      itemType: "compaction",
      text: "Kept decisions, files, and open questions.",
      tokensBefore: 48_000,
      content: {
        role: "compactionSummary",
        timestamp: Date.parse("2026-12-04T00:01:00.000Z")
      }
    });
  }

  async function summaryChunk() {
    await withDirectory(async root => {
      const sessionRoot = join(root, "sessions");
      await mkdir(sessionRoot, { recursive: true });
      const manager = SessionManager.create(root, sessionRoot, { id: "session" });
      const first = manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
      const compactionId = manager.appendCompaction("full compaction summary", first, 4_096);
      const sessionFile = manager.getSessionFile();
      if (!sessionFile) throw new Error("session file was not created");

      const chunk = await new NativeSessionCatalog([sessionRoot])
        .historyTextChunk(sessionFile, "session", compactionId, 0, 64 * 1024);
      expect(Buffer.from(chunk.dataBase64, "base64").toString("utf8")).toBe("full compaction summary");
      expect(chunk.totalBytes).toBe(Buffer.byteLength("full compaction summary"));
    });
  }
});
