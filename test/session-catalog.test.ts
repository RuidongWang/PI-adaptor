import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, makeTempDirectory } from "./fixtures/scenarios.js";
import { NativeSessionCatalog, openNativeSessionForWrite } from "../src/pi/session-catalog.js";
import { sha256 } from "../src/util/id.js";

async function sessionFile(id: string) {
  const root = await makeTempDirectory("pi-adaptor-session-");
  const catalog = new NativeSessionCatalog([root]);
  const file = await catalog.createFile(root, root, id);
  return { catalog, file };
}

describe("native session catalog", () => {
  it("invalidates stale session history and protects damaged or concurrently edited files", async () => {
    await checkScenarios(activeHistory, modifiedFile, branchParse, truncatedFile, staleWriter);
  });

  async function activeHistory() {
    const { catalog, file } = await sessionFile("branched");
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
  }

  async function modifiedFile() {
    const parse = vi.spyOn(SessionManager, "inMemory");
    const { catalog, file: path } = await sessionFile("cached");
    await catalog.scan();
    await catalog.scan();
    expect(parse).toHaveBeenCalledTimes(1);
    await catalog.appendSessionInfo(path, "new name");
    parse.mockClear();
    expect(await catalog.scan()).toMatchObject([{ title: "new name" }]);
    expect(parse).toHaveBeenCalledTimes(1);
  }

  async function branchParse() {
    const parse = vi.spyOn(SessionManager, "inMemory");
    const { catalog, file: path } = await sessionFile("history");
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
  }

  async function truncatedFile() {
    const { catalog, file } = await sessionFile("session");
    const before = (await readFile(file, "utf8")) + '{"type":"message"';
    await writeFile(file, before);
    expect(await catalog.scan()).toMatchObject([{ id: "session", readOnlyReason: "append_unverified" }]);
    expect(await catalog.history(file)).toEqual([]);
    await expect(catalog.appendUserMessage(file, "after")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
    expect(await readFile(file, "utf8")).toBe(before);
  }

  async function staleWriter() {
    const { catalog, file } = await sessionFile("session");
    const host = await openNativeSessionForWrite(file, "session");
    const external = SessionManager.open(file);
    const entry = external.appendMessage({ role: "user", content: "external entry", timestamp: 1 });
    const saved = await readFile(file, "utf8");
    expect(() => host.appendMessage({ role: "user", content: "stale entry", timestamp: 2 })).toThrow("external_write_conflict");
    expect(await readFile(file, "utf8")).toBe(saved);
    expect(SessionManager.open(file).getLeafId()).toBe(entry);
  }

  it("scans, appends, renames, and branches real Pi v3 sessions", async () => {
    const root = await makeTempDirectory("pi-adaptor-session-");
    const cwd = join(root, "project");
    const sessions = join(root, "sessions");
    await mkdir(cwd, { recursive: true });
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
    expect(result.fingerprintBefore).toBe(sha256(before));
    expect(result.fingerprintAfter).toBe(sha256(after));

    await catalog.appendSessionInfo(file!, "Renamed");
    expect((await catalog.scan())[0]?.title).toBe("Renamed");
    const child = await catalog.branch(file!, first, undefined, "Named branch");
    expect(child).not.toBe(file);
    expect((await catalog.scan()).find(session => session.path === child)).toMatchObject({ title: "Named branch", readOnlyReason: null });
  });
});
