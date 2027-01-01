import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { mkdir, open, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager, type FileEntry, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { HostError } from "../errors.js";
import { publicAssistantMessage } from "../providers/runtime.js";


export type NativeSession = {
  id: string;
  path: string;
  cwd: string;
  title: string;
  hasNativeTitle?: boolean;
  parentSession?: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  readOnlyReason: string | null;
};

export type NativeWriteResult = {
  entryId: string;
  file: string;
  fingerprintBefore: string;
  fingerprintAfter: string;
};

async function walkJsonl(root: string, uninspected: Set<string>): Promise<string[]> {
  const result: string[] = [];
  async function visit(path: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      uninspected.add(path);
      return;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) result.push(child);
    }
  }
  await visit(root);
  return result;
}

function titleFromEntries(entries: SessionEntry[], fallback: string): string {
  const user = entries.find(
    (entry) => entry.type === "message" && (entry.message as { role?: string }).role === "user"
  );
  if (!user || user.type !== "message") return fallback;
  const content = (user.message as { content?: unknown }).content;
  if (typeof content === "string") return content.slice(0, 80);
  if (Array.isArray(content)) {
    const text = content.find((part) => (part as { type?: string }).type === "text") as
      | { text?: string }
      | undefined;
    if (text?.text) return text.text.slice(0, 80);
  }
  return fallback;
}

function sameVersion(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function deletionStamp(version: BigIntStats): string {
  return [version.dev, version.ino, version.size, version.mtimeNs, version.ctimeNs].join(":");
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { text?: unknown } | null)?.text)
    .filter((text): text is string => typeof text === "string")
    .join("");
}

async function readSession(path: string) {
  const canonical = await realpath(path);
  const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  let version: BigIntStats;
  try {
    version = await file.stat({ bigint: true });
    if (!version.isFile()) throw new HostError("SESSION_READ_ONLY", "lease_unavailable");
    bytes = await file.readFile();
    if (!sameVersion(version, await file.stat({ bigint: true })) || BigInt(bytes.length) !== version.size
        || !sameVersion(version, await stat(path, { bigint: true }))) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
  } finally {
    await file.close();
  }
  const entries: FileEntry[] = [];
  let incomplete = bytes.length === 0 || bytes[bytes.length - 1] !== 10;
  const ids = new Set<string>();
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as FileEntry;
      if (!entry || typeof entry.type !== "string" || typeof entry.id !== "string" || !entry.id) throw new Error();
      if (entries.length === 0) {
        if (entry.type !== "session" || typeof entry.cwd !== "string" || typeof entry.timestamp !== "string") throw new Error();
      } else {
        if (entry.type === "session" || ids.has(entry.id) || (entry.parentId !== null && !ids.has(entry.parentId))) throw new Error();
        if (entry.type === "message" && (!entry.message || typeof entry.message.role !== "string")) throw new Error();
        ids.add(entry.id);
      }
      entries.push(entry);
    } catch {
      incomplete = true;
      if (entries.length === 0) break;
    }
  }
  const header = entries[0] as SessionHeader | undefined;
  const readOnlyReason = !header || incomplete ? "append_unverified"
    : header.version !== 3 ? "unsupported_session_version" : null;
  return { canonical, bytes, version, header, entries, readOnlyReason };
}

function syncDirectory(path: string): void {
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function activeBranch(header: SessionHeader, entries: FileEntry[]): SessionEntry[] {
  return SessionManager.inMemory(header.cwd, undefined, entries).getBranch();
}

async function readWritableSession(path: string, expectedId?: string) {
  let source: Awaited<ReturnType<typeof readSession>>;
  try {
    source = await readSession(path);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("SESSION_READ_ONLY", "lease_unavailable");
  }
  if (!source.header || source.readOnlyReason) {
    throw new HostError("SESSION_READ_ONLY", source.readOnlyReason ?? "append_unverified");
  }
  if (expectedId !== undefined && source.header.id !== expectedId) {
    throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
  }
  return source;
}

function readExactSync(fd: number, length: number, position: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const count = readSync(fd, out, offset, length - offset, position + offset);
    if (count === 0) throw new HostError("SESSION_READ_ONLY", "append_unverified");
    offset += count;
  }
  return out;
}

async function appendEntryAsync(
  path: string,
  expectedId: string | undefined,
  produce: (manager: SessionManager) => string,
  computeFingerprints: boolean
): Promise<{ entryId: string; fingerprintBefore: string; fingerprintAfter: string }> {
  const source = await readWritableSession(path, expectedId);
  const { canonical } = source;
  const manager = SessionManager.inMemory(source.header!.cwd, undefined, source.entries);
  const leaf = manager.getLeafId();
  const captured: FileEntry[] = [];
  manager._persist = (entry) => {
    if (entry.parentId !== leaf) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
    captured.push(entry);
  };
  const entryId = produce(manager);
  if (captured.length !== 1) throw new HostError("SESSION_READ_ONLY", "append_unverified");
  const line = Buffer.from(`${JSON.stringify(captured[0]!)}\n`);
  const expected = source.version;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (await realpath(path) !== canonical) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
    handle = await open(canonical, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameVersion(await handle.stat({ bigint: true }), expected)
        || !sameVersion(await stat(path, { bigint: true }), expected)) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
    for (let written = 0; written < line.length;) {
      const { bytesWritten } = await handle.write(line, written, line.length - written);
      if (bytesWritten === 0) throw new HostError("SESSION_READ_ONLY", "append_unverified");
      written += bytesWritten;
    }
    await handle.sync();
    const after = await handle.stat({ bigint: true });
    if (after.size !== expected.size + BigInt(line.length)
        || !sameVersion(after, await stat(path, { bigint: true }))) {
      throw new HostError("SESSION_READ_ONLY", "append_unverified");
    }
    const readBack = Buffer.allocUnsafe(line.length);
    for (let offset = 0; offset < line.length;) {
      const { bytesRead } = await handle.read(readBack, offset, line.length - offset, Number(expected.size) + offset);
      if (bytesRead === 0) throw new HostError("SESSION_READ_ONLY", "append_unverified");
      offset += bytesRead;
    }
    if (!readBack.equals(line) || !sameVersion(after, await handle.stat({ bigint: true }))) {
      throw new HostError("SESSION_READ_ONLY", "append_unverified");
    }
    let fingerprintBefore = "";
    let fingerprintAfter = "";
    if (computeFingerprints) {
      const hash = createHash("sha256").update(source.bytes);
      fingerprintBefore = hash.copy().digest("hex");
      fingerprintAfter = hash.update(line).digest("hex");
    }
    return { entryId, fingerprintBefore, fingerprintAfter };
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("SESSION_READ_ONLY", "append_unverified");
  } finally {
    await handle?.close();
  }
}

export async function openNativeSessionForWrite(path: string, expectedId?: string): Promise<SessionManager> {
  return (await nativeWriter(path, expectedId)).manager;
}

async function nativeWriter(path: string, expectedId?: string) {
  const source = await readWritableSession(path, expectedId);
  const { canonical } = source;
  const manager = SessionManager.inMemory(source.header!.cwd, undefined, source.entries);
  const prefix = createHash("sha256").update(source.bytes);
  let expected = source.version;
  let leaf = manager.getLeafId();
  let failure: HostError | undefined;
  manager.getSessionFile = () => canonical;
  // The Host serializes its writers. Native Pi can write independently of that lock.
  manager._persist = (entry) => {
    if (failure) throw failure;
    let fd: number | undefined;
    try {
      if (entry.parentId !== leaf || realpathSync(path) !== canonical) {
        throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
      }
      fd = openSync(canonical, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!sameVersion(fstatSync(fd, { bigint: true }), expected)
          || !sameVersion(statSync(path, { bigint: true }), expected)) {
        throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
      }
      const line = Buffer.from(`${JSON.stringify(entry)}\n`);
      if (writeSync(fd, line) !== line.length) throw new HostError("SESSION_READ_ONLY", "append_unverified");
      fsyncSync(fd);
      const after = fstatSync(fd, { bigint: true });
      if (after.size !== expected.size + BigInt(line.length)
          || !sameVersion(after, statSync(path, { bigint: true }))
          || !readExactSync(fd, line.length, Number(expected.size)).equals(line)
          || !sameVersion(after, fstatSync(fd, { bigint: true }))) {
        throw new HostError("SESSION_READ_ONLY", "append_unverified");
      }
      prefix.update(line);
      expected = after;
      leaf = entry.id;
    } catch (error) {
      failure = error instanceof HostError ? error : new HostError("SESSION_READ_ONLY", "append_unverified");
      throw failure;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  // Receipts use the precise versions verified by the append, not two new
  // whole-file reads which could also include a subsequent external write.
  return { manager, fingerprint: () => prefix.copy().digest("hex") };
}

const MAX_CACHED_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_TEXT_ITEMS = 16;
const MAX_CACHED_HISTORY_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_HISTORIES = 4;

type HistorySnapshot = {
  sessionId: string;
  version: BigIntStats;
  supported: boolean;
  entries: SessionEntry[];
  readOnlyReason: string | null;
};

export class NativeSessionCatalog {
  private readonly summaries = new Map<string, { version: BigIntStats; summary: NativeSession }>();
  private readonly histories = new Map<string, HistorySnapshot>();
  private cachedHistoryBytes = 0;
  private readonly textCache = new Map<string, { sessionId: string; version: BigIntStats; body: Buffer }>();
  private cachedTextBytes = 0;

  constructor(private readonly roots: string[]) {}

  async scan(): Promise<NativeSession[]> {
    return (await this.scanWithCoverage()).sessions;
  }

  async inspectFile(path: string): Promise<NativeSession> {
    const resolved = resolve(path);
    const cached = this.summaries.get(resolved);
    if (cached && sameVersion(cached.version, await stat(resolved, { bigint: true }))) {
      return { ...cached.summary };
    }
    const { header, entries, version, readOnlyReason } = await readSession(resolved);
    const manager = header?.version === 3 ? SessionManager.inMemory(header.cwd, undefined, entries) : undefined;
    const branch = manager?.getBranch() ?? [];
    const summary: NativeSession = {
      id: header?.id ?? resolved,
      path: resolved,
      cwd: header?.cwd ?? "",
      ...(header?.parentSession ? { parentSession: resolve(dirname(resolved), header.parentSession) } : {}),
      title: manager?.getSessionName() ?? titleFromEntries(branch, header?.id ?? resolved),
      hasNativeTitle: !!manager && entries.some(entry => entry.type === "session_info"),
      messageCount: branch.filter((entry) => entry.type === "message").length,
      createdAt: header?.timestamp ?? new Date(0).toISOString(),
      updatedAt: version.mtime.toISOString(),
      readOnlyReason
    };
    this.summaries.set(resolved, { version, summary });
    return { ...summary };
  }

  async findSessionInDirectory(directory: string, id: string): Promise<NativeSession | undefined> {
    const suffix = `_${id}.jsonl`;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const summary = await this.inspectFile(join(directory, entry.name)).catch(() => undefined);
      if (summary?.id === id) return summary;
    }
    return undefined;
  }

  async scanWithCoverage(): Promise<{ sessions: NativeSession[]; uninspected: Set<string> }> {
    const paths = new Set<string>();
    const uninspected = new Set<string>();
    const visitedRoots = new Set<string>();
    for (const root of this.roots) {
      const canonical = await realpath(root).catch(() => undefined);
      if (!canonical) { uninspected.add(root); continue; }
      if (visitedRoots.has(canonical)) continue;
      visitedRoots.add(canonical);
      for (const path of await walkJsonl(resolve(root), uninspected)) paths.add(path);
    }
    const sessions: NativeSession[] = [];
    for (const cached of this.summaries.keys()) if (!paths.has(cached)) this.summaries.delete(cached);
    for (const path of paths) {
      try {
        sessions.push(await this.inspectFile(path));
      } catch (error) {
        uninspected.add(path);
        if (error instanceof HostError && error.message === "external_write_conflict") continue;
        sessions.push({
          id: path,
          path,
          cwd: "",
          title: path,
          messageCount: 0,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          readOnlyReason: "lease_unavailable"
        });
      }
    }
    for (const session of sessions) if (session.id === session.path && session.readOnlyReason) uninspected.add(session.path);
    return { sessions: sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), uninspected };
  }

  async uniquePath(id: string, matches: NativeSession[]): Promise<string | undefined> {
    if (!matches.length) return undefined;
    const candidate = matches[0]!;
    if (matches.length !== 1 || candidate.readOnlyReason || !await this.deletionVersion(candidate.path, id)) {
      throw new HostError("CONFLICT", "native session identity is ambiguous or unavailable");
    }
    return candidate.path;
  }

  async createFile(cwd: string, sessionDir: string, id: string, now = new Date()): Promise<string> {
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const path = join(sessionDir, `${stamp}_${id}.jsonl`);
    await writeFile(
      path,
      `${JSON.stringify({ type: "session", version: 3, id, timestamp: now.toISOString(), cwd })}\n`,
      { mode: 0o600, flag: "wx", flush: true }
    );
    syncDirectory(path);
    return path;
  }

  async appendUserMessage(
    sessionPath: string,
    text: string,
    now = Date.now(),
    expectedId?: string
  ): Promise<NativeWriteResult> {
    const { entryId, fingerprintBefore, fingerprintAfter } = await appendEntryAsync(
      sessionPath,
      expectedId,
      (manager) => manager.appendMessage({ role: "user", content: text, timestamp: now }),
      true
    );
    return { entryId, file: sessionPath, fingerprintBefore, fingerprintAfter };
  }

  async appendSessionInfo(sessionPath: string, title: string, expectedId?: string): Promise<string> {
    const { entryId } = await appendEntryAsync(
      sessionPath,
      expectedId,
      (manager) => manager.appendSessionInfo(title),
      false
    );
    return entryId;
  }

  async branch(sessionPath: string, fromEntryId: string, expectedId?: string, title?: string, childId?: string): Promise<string> {
    const manager = await openNativeSessionForWrite(sessionPath, expectedId);
    if (!manager.getEntry(fromEntryId)) throw new HostError("NOT_FOUND", "branch item not found");
    manager.createBranchedSession(fromEntryId);
    const header = { ...manager.getHeader()!, ...(childId ? { id: childId } : {}), parentSession: sessionPath };
    const child = join(dirname(sessionPath), `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
    let entries = [header, ...manager.getEntries()];
    if (title !== undefined) {
      const named = SessionManager.inMemory(header.cwd, undefined, entries);
      named.appendSessionInfo(title);
      entries = [header, ...named.getEntries()];
    }
    await writeFile(child, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), { mode: 0o600, flag: "wx", flush: true });
    syncDirectory(child);
    return child;
  }

  async history(sessionPath: string, expectedId?: string): Promise<SessionEntry[]> {
    return (await this.historySnapshot(sessionPath, expectedId)).entries;
  }

  async allEntriesForMaintenance(sessionPath: string, expectedId: string): Promise<SessionEntry[]> {
    const { header, entries, readOnlyReason } = await readSession(sessionPath);
    if (readOnlyReason || header?.id !== expectedId) throw new HostError("SESSION_READ_ONLY", readOnlyReason ?? "external_write_conflict");
    return entries.slice(1) as SessionEntry[];
  }

  private async readHistory(sessionPath: string, expectedId?: string): Promise<HistorySnapshot> {
    const cached = this.histories.get(sessionPath);
    if (cached) {
      const current = await stat(sessionPath, { bigint: true }).catch(() => undefined);
      if (this.histories.get(sessionPath) === cached) {
        this.dropCachedHistory(sessionPath);
        if (current?.isFile() && sameVersion(cached.version, current)
            && (expectedId === undefined || expectedId === cached.sessionId)) {
          this.cacheHistory(sessionPath, cached);
          return cached;
        }
      }
    }
    const { header, entries, version, readOnlyReason } = await readSession(sessionPath);
    if (header && expectedId !== undefined && header.id !== expectedId) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
    const result = {
      sessionId: header?.id ?? "", version,
      supported: header?.version === 3,
      entries: header?.version === 3 ? activeBranch(header, entries) : [],
      readOnlyReason
    };
    if (!result.readOnlyReason) this.cacheHistory(sessionPath, result);
    return result;
  }

  private async historySnapshot(sessionPath: string, expectedId?: string): Promise<HistorySnapshot> {
    const result = await this.readHistory(sessionPath, expectedId);
    if (!result.supported) {
      throw new HostError("SESSION_READ_ONLY", "unsupported_session_version");
    }
    return result;
  }

  private cacheHistory(path: string, snapshot: HistorySnapshot): void {
    const bytes = Number(snapshot.version.size);
    if (bytes > MAX_CACHED_HISTORY_BYTES || snapshot.entries.length > 50_000) return;
    this.dropCachedHistory(path);
    while (this.histories.size >= MAX_CACHED_HISTORIES || this.cachedHistoryBytes + bytes > MAX_CACHED_HISTORY_BYTES) {
      this.dropCachedHistory(this.histories.keys().next().value!);
    }
    this.histories.set(path, snapshot);
    this.cachedHistoryBytes += bytes;
  }

  private dropCachedHistory(path: string): void {
    const cached = this.histories.get(path);
    if (!cached) return;
    this.histories.delete(path);
    this.cachedHistoryBytes -= Number(cached.version.size);
  }

  async historyTextChunk(sessionPath: string, sessionId: string, itemId: string, offset: number, length: number) {
    const key = JSON.stringify([sessionPath, sessionId, itemId]);
    const cached = this.textCache.get(key);
    let entry: NonNullable<typeof cached>;
    if (cached && sameVersion(cached.version, await stat(sessionPath, { bigint: true }))) {
      entry = cached;
    } else {
      const { entries, version } = await this.historySnapshot(sessionPath, sessionId);
      const item = entries.find((candidate) => candidate.type === "message" && candidate.id === itemId)
        ?? entries.findLast((candidate) => candidate.type === "message"
          && candidate.message.role === "toolResult" && candidate.message.toolCallId === itemId);
      const compaction = entries.find((candidate) => candidate.type === "compaction" && candidate.id === itemId);
      let body: Buffer;
      if (item?.type === "message") {
        const message = item.message.role === "assistant" ? publicAssistantMessage(item.message) : item.message;
        body = Buffer.from(messageText("content" in message ? message.content : undefined), "utf8");
      } else if (compaction?.type === "compaction") {
        body = Buffer.from(compaction.summary, "utf8");
      } else {
        throw new HostError("NOT_FOUND", "history item no longer exists");
      }
      entry = { sessionId, version, body };
    }
    const { body } = entry;
    if (offset > body.length) throw new HostError("INVALID_ARGUMENT", "textRange.offset exceeds the body length");
    this.dropCachedText(key);
    if (body.length > length && body.length <= MAX_CACHED_TEXT_BYTES) {
      while (this.textCache.size >= MAX_CACHED_TEXT_ITEMS || this.cachedTextBytes + body.length > MAX_CACHED_TEXT_BYTES) {
        this.dropCachedText(this.textCache.keys().next().value!);
      }
      this.textCache.set(key, entry);
      this.cachedTextBytes += body.length;
    }
    return { dataBase64: body.subarray(offset, offset + length).toString("base64"), totalBytes: body.length };
  }

  private dropCachedText(key: string): void {
    const cached = this.textCache.get(key);
    if (!cached) return;
    this.textCache.delete(key);
    this.cachedTextBytes -= cached.body.length;
  }

  async deletionVersion(sessionPath: string, sessionId: string): Promise<string | null> {
    // A retry after a successful unlink must still be able to clean sidecars.
    let version: BigIntStats;
    try {
      version = lstatSync(sessionPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new HostError("SESSION_READ_ONLY", "lease_unavailable");
    }
    try {
      if (!version.isFile()) throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
      const source = await readSession(sessionPath);
      if (source.header?.id !== sessionId || !sameVersion(version, source.version)
          || !sameVersion(version, lstatSync(sessionPath, { bigint: true }))) {
        throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
      }
      return deletionStamp(version);
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError("SESSION_READ_ONLY", "lease_unavailable");
    }
  }

  async deleteFile(sessionPath: string, sessionId: string, expected: string): Promise<void> {
    const current = await this.deletionVersion(sessionPath, sessionId);
    if (current === null) { syncDirectory(sessionPath); return; }
    const version = lstatSync(sessionPath, { bigint: true });
    if (current !== expected || deletionStamp(version) !== expected) {
      throw new HostError("SESSION_READ_ONLY", "external_write_conflict");
    }
    unlinkSync(sessionPath);
    syncDirectory(sessionPath);
  }

  async confirmedMissing(path: string): Promise<boolean> {
    try {
      if (!(await readdir(dirname(path))).includes(basename(path))) {
        try { lstatSync(path); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
      }
    } catch { /* An unavailable directory is not proof of deletion. */ }
    return false;
  }

  forgetHistory(sessionId: string): void {
    for (const [path, entry] of this.histories) {
      if (entry.sessionId === sessionId) this.dropCachedHistory(path);
    }
    for (const [key, entry] of this.textCache) {
      if (entry.sessionId === sessionId) this.dropCachedText(key);
    }
  }

  async historyForAttach(sessionPath: string, expectedId: string): Promise<{ entries: SessionEntry[]; readOnlyReason: string | null }> {
    try {
      const { entries, readOnlyReason } = await this.readHistory(sessionPath, expectedId);
      return { entries, readOnlyReason };
    } catch (error) {
      return { entries: [], readOnlyReason: error instanceof HostError ? error.message : "lease_unavailable" };
    }
  }
}
