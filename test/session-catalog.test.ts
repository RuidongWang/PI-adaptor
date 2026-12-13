import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { NativeSessionCatalog, openNativeSessionForWrite } from "../src/pi/session-catalog.js";

describe("native session catalog", () => {
  it("reuses active history only until the native file changes", async () => {
    await checkScenarios(activeHistory, modifiedFile, branchParse);
  });

  async function activeHistory() {
    const root = await mkdtemp(join(tmpdir(), "pi-active-branch-"));
    try {
      const catalog = new NativeSessionCatalog([root]);
      const file = await catalog.createFile(root, root, "branched");
      const header = await readFile(file, "utf8");
      const first = { type: "message", id: "first", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "Inactive branch", timestamp: 1 } };
      const current = { ...first, id: "current", message: { ...first.message, content: "Active branch" } };
      const entries = (...rows: object[]) => header + rows.map(row => JSON.stringify(row) + "\n").join("");
      await writeFile(file, entries(first, current));
      expect(await catalog.scan()).toMatchObject([{ title: "Active branch", messageCount: 1, hasNativeTitle: false }]);
      expect((await catalog.history(file)).map(entry => entry.id)).toEqual(["current"]);
      const name = { type: "session_info", id: "name", parentId: "first", timestamp: first.timestamp, name: "Across branches" };
      await writeFile(file, entries(first, name, current));
      expect(await catalog.scan()).toMatchObject([{ title: "Across branches", messageCount: 1, hasNativeTitle: true }]);
      expect((await catalog.allEntriesForMaintenance(file, "branched")).map(entry => entry.id)).toEqual(["first", "name", "current"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  async function modifiedFile() {
    const root = await mkdtemp(join(tmpdir(), "pi-summary-cache-"));
    const parse = vi.spyOn(SessionManager, "inMemory");
    try {
      const catalog = new NativeSessionCatalog([root]);
      const path = await catalog.createFile(root, root, "cached");
      await catalog.scan();
      await catalog.scan();
      expect(parse).toHaveBeenCalledTimes(1);
      await catalog.appendSessionInfo(path, "new name");
      parse.mockClear();
      expect(await catalog.scan()).toMatchObject([{ title: "new name" }]);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally { parse.mockRestore(); await rm(root, { recursive: true, force: true }); }
  }

  async function branchParse() {
    const root = await mkdtemp(join(tmpdir(), "pi-history-cache-"));
    const parse = vi.spyOn(SessionManager, "inMemory");
    try {
      const catalog = new NativeSessionCatalog([root]);
      const path = await catalog.createFile(root, root, "history");
      const header = await readFile(path, "utf8");
      const first = { type: "message", id: "first", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "before", timestamp: 1 } };
      const row = (body: object) => `${header}${JSON.stringify(body)}\n`;
      await writeFile(path, row(first));
      expect(await catalog.historyForAttach(path, "history")).toMatchObject({ readOnlyReason: null, entries: [first] });
      for (let i = 0; i < 24; i++) expect(await catalog.history(path, "history")).toEqual([first]);
      expect(parse).toHaveBeenCalledTimes(1);
      const changed = { ...first, message: { ...first.message, content: "after!" } };
      await writeFile(path, row(changed));
      expect(await catalog.history(path, "history")).toEqual([changed]);
      expect(parse).toHaveBeenCalledTimes(2);
      await writeFile(path, row(changed) + '{"type":');
      for (let i = 0; i < 2; i++) {
        expect(await catalog.historyForAttach(path, "history")).toMatchObject({ readOnlyReason: "append_unverified", entries: [changed] });
      }
      expect(parse).toHaveBeenCalledTimes(4);
      await expect(catalog.history(path, "other")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
    } finally { parse.mockRestore(); await rm(root, { recursive: true, force: true }); }
  }

  it("preserves truncated files and refuses stale native append targets", async () => {
    await checkScenarios(truncatedFile, staleWriter);
  });

  async function truncatedFile() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-tail-"));
    try {
      const catalog = new NativeSessionCatalog([root]);
      const file = await catalog.createFile(root, root, "session");
      const before = (await readFile(file, "utf8")) + '{"type":"message"';
      await writeFile(file, before);
      expect(await catalog.scan()).toMatchObject([{ id: "session", readOnlyReason: "append_unverified" }]);
      expect(await catalog.history(file)).toEqual([]);
      await expect(catalog.appendUserMessage(file, "after")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async function staleWriter() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-leaf-"));
    try {
      const catalog = new NativeSessionCatalog([root]);
      const file = await catalog.createFile(root, root, "session");
      const host = await openNativeSessionForWrite(file, "session");
      const external = SessionManager.open(file);
      const entry = external.appendMessage({ role: "user", content: "external entry", timestamp: 1 });
      const saved = await readFile(file, "utf8");
      expect(() => host.appendMessage({ role: "user", content: "stale entry", timestamp: 2 })).toThrow("external_write_conflict");
      expect(await readFile(file, "utf8")).toBe(saved);
      expect(SessionManager.open(file).getLeafId()).toBe(entry);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("scans, appends, renames, and branches real Pi v3 sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-session-"));
    const cwd = join(root, "project");
    const sessions = join(root, "sessions");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(cwd, { recursive: true }));
    const manager = SessionManager.create(cwd, sessions);
    const first = manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "world" }],
      timestamp: 2
    } as never);
    const file = manager.getSessionFile();
    expect(file).toBeTruthy();
    const catalog = new NativeSessionCatalog([sessions]);
    const scanned = await catalog.scan();
    expect(scanned).toHaveLength(1);
    expect(scanned[0]?.cwd).toBe(cwd);
    expect(scanned[0]?.title).toBe("hello");

    const before = await readFile(file!, "utf8");
    const result = await catalog.appendUserMessage(file!, "next", 3);
    const after = await readFile(file!, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(result.fingerprintBefore).not.toBe(result.fingerprintAfter);

    await catalog.appendSessionInfo(file!, "Renamed");
    expect((await catalog.scan())[0]?.title).toBe("Renamed");
    const child = await catalog.branch(file!, first, undefined, "Named branch");
    expect(child).not.toBe(file);
    expect((await catalog.scan()).find(session => session.path === child)).toMatchObject({ title: "Named branch", readOnlyReason: null });
  });
});
