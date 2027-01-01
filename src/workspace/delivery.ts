import { execFile } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { HostError } from "../errors.js";
import { sha256, uuid } from "../util/id.js";
import { directoryPath, openEntry, permitted } from "../server/project-files.js";
import { conflict, invalid, type DeliveryMode, type Run } from "./state.js";
import { isSensitiveRelativePath } from "./tool-guard.js";

export const MAX_DELIVERY_TEXT_BYTES = 262_144;
export const MAX_DELIVERY_PATH_BYTES = 240;
const MAX_SEGMENT_BYTES = 200;
const MAX_PATH_DEPTH = 16;

/** Ordinary Pi drivers may coexist. A confirmed export is exclusive even across rooms and devices. */
export class ProjectWriters {
  private readonly holders = new Map<string, { root: string; exclusive: boolean }>();
  async enter(path: string, exclusive: boolean) {
    const root = resolve(await realpath(path)) + sep;
    for (const other of this.holders.values()) {
      if ((exclusive || other.exclusive) && (root.startsWith(other.root) || other.root.startsWith(root))) {
        throw new HostError("SESSION_BUSY", "project has an active writer");
      }
    }
    const id = uuid();
    this.holders.set(id, { root, exclusive });
    return () => { this.holders.delete(id); };
  }
}

export function validatePath(path: string) {
  if (!path) return;
  if (
    path !== path.trim() ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    Buffer.byteLength(path) > MAX_DELIVERY_PATH_BYTES
  ) {
    invalid("choose a valid project-relative non-hidden file path");
  }
  const parts = path.split("/");
  if (parts.length > MAX_PATH_DEPTH + 1) {
    invalid("file path exceeds maximum directory depth");
  }
  for (const part of parts) {
    if (!permitted(part) || Buffer.byteLength(part) > MAX_SEGMENT_BYTES) {
      invalid("choose a valid project-relative non-hidden file path");
    }
  }
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size && a.ctimeNs === b.ctimeNs;
}

async function assertNotPrivate(candidate: string, privateRoots: readonly string[]) {
  if (!privateRoots.length) return;
  // Linux anchors each segment at /proc/self/fd/<n>. Compare the physical
  // parent even for a new destination, where realpath(candidate) cannot work.
  const resolvedCandidate = join(await realpath(dirname(candidate)), basename(candidate));
  for (const base of privateRoots) {
    const canonical = await realpath(base).catch(() => resolve(base));
    if (resolvedCandidate === canonical || resolvedCandidate.startsWith(canonical + sep)) {
      throw new HostError("FORBIDDEN", "unsafe deliverable");
    }
  }
}

async function readText(root: string, path: string, privateRoots: readonly string[] = []) {
  validatePath(path);
  const parts = path.split("/");
  const dirParts = parts.slice(0, -1);
  const fileName = parts.at(-1)!;
  const opened: FileHandle[] = [];
  let dir = root;
  try {
    for (const segment of dirParts) {
      const next = join(dir, segment);
      await assertNotPrivate(next, privateRoots);
      let handle: FileHandle;
      try { handle = await openEntry(next, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { digest: "new", text: "" };
        throw new HostError("FORBIDDEN", "unsafe deliverable");
      }
      opened.push(handle);
      dir = await directoryPath(handle, next);
    }
    const name = join(dir, fileName);
    await assertNotPrivate(name, privateRoots);
    let file: FileHandle;
    try { file = await openEntry(name, false); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { digest: "new", text: "" };
      throw new HostError("FORBIDDEN", "unsafe deliverable");
    }
    opened.push(file);
    const stat = await file.stat({ bigint: true });
    if (stat.size > BigInt(MAX_DELIVERY_TEXT_BYTES)) throw new HostError("PAYLOAD_TOO_LARGE");
    const bytes = Buffer.alloc(Number(stat.size));
    const n = await file.read(bytes, 0, bytes.length, 0);
    if (n.bytesRead !== bytes.length || !same(stat, await lstat(name, { bigint: true }))) conflict("file changed");
    const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) invalid("text only");
    return { text, digest: sha256(bytes) };
  } finally {
    await Promise.all(opened.map(handle => handle.close().catch(() => undefined)));
  }
}

// Bind even a not-yet-created target to the directory the user reviewed, not just its pathname.
async function anchored(directory: FileHandle, root: string, path: string, privateRoots: readonly string[] = []) {
  const identity = await directory.stat({ bigint: true });
  const { digest, text } = await readText(await directoryPath(directory, root), path, privateRoots);
  const live = await lstat(root, { bigint: true });
  if (live.dev !== identity.dev || live.ino !== identity.ino || await realpath(root) !== root) conflict("project changed");
  return { text, digest: digest + ":" + sha256(identity.dev + ":" + identity.ino) };
}

export async function original(root: string, path: string, privateRoots: readonly string[] = []) {
  if (!path) return { digest: "document", text: "" };
  const dir = await openEntry(root, true);
  try { return await anchored(dir, root, path, privateRoots); }
  finally { await dir.close(); }
}

export function fingerprint(run: Run) {
  return sha256(JSON.stringify([run.id, run.taskRevision, run.attempt, run.path, run.baseline, run.goal, run.criteria, run.artifact]));
}

function truncateUtf8(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch);
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

export function outputName(run: Pick<Run, "id" | "path" | "baseline" | "deliveryMode">, applyMode?: DeliveryMode) {
  const mode: DeliveryMode = applyMode ?? run.deliveryMode ?? "proposal";
  if (!run.path || run.baseline.startsWith("new:") || mode === "direct") return run.path;
  const slash = run.path.lastIndexOf("/");
  const prefix = slash >= 0 ? run.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? run.path.slice(slash + 1) : run.path;
  const suffix = `.${run.id.slice(0, 8)}.proposal`;
  const directBase = `${base}${suffix}`;
  const direct = `${prefix}${directBase}`;
  if (Buffer.byteLength(direct) <= MAX_DELIVERY_PATH_BYTES && Buffer.byteLength(directBase) <= MAX_SEGMENT_BYTES) {
    return direct;
  }
  const baseBudget = Math.min(MAX_SEGMENT_BYTES, MAX_DELIVERY_PATH_BYTES - Buffer.byteLength(prefix)) - Buffer.byteLength(suffix);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && Buffer.byteLength(base.slice(dot)) <= 16 ? base.slice(dot) : "";
  const stem = ext ? base.slice(0, dot) : base;
  if (baseBudget > Buffer.byteLength(ext)) {
    const trimmedStem = truncateUtf8(stem, baseBudget - Buffer.byteLength(ext)).replace(/[\s.]+$/, "");
    const candidateBase = trimmedStem ? `${trimmedStem}${ext}${suffix}` : "";
    const candidate = candidateBase ? `${prefix}${candidateBase}` : "";
    if (
      candidateBase &&
      Buffer.byteLength(candidateBase) <= MAX_SEGMENT_BYTES &&
      Buffer.byteLength(candidate) <= MAX_DELIVERY_PATH_BYTES &&
      permitted(candidateBase)
    ) {
      return candidate;
    }
  }
  const fallbackBase = `proposal-${run.id.slice(0, 8)}.proposal`;
  const fallback = `${prefix}${fallbackBase}`;
  if (Buffer.byteLength(fallback) <= MAX_DELIVERY_PATH_BYTES) return fallback;
  return fallbackBase;
}

export async function publish(
  root: string,
  run: Run,
  authorize: () => Promise<void>,
  didLink: () => void,
  options: { applyMode?: DeliveryMode; privateRoots?: readonly string[] } = {}
): Promise<string> {
  if (!run.path) return "";
  const privateRoots = options.privateRoots ?? [];
  const mode: DeliveryMode = options.applyMode ?? run.deliveryMode ?? "proposal";
  validatePath(run.path);
  const name = outputName(run, mode);
  validatePath(name);
  if (Buffer.byteLength(run.artifact) > MAX_DELIVERY_TEXT_BYTES) throw new HostError("PAYLOAD_TOO_LARGE");

  const rootDir = await openEntry(root, true);
  const openedDirs: FileHandle[] = [];
  try {
    const rootBase = await directoryPath(rootDir, root);
    if ((await anchored(rootDir, root, run.path, privateRoots)).digest !== run.baseline) {
      conflict("source changed; restart verification");
    }

    const parts = name.split("/");
    const dirParts = parts.slice(0, -1);
    const fileName = parts.at(-1)!;
    let parentDir = rootDir;
    let parentBase = rootBase;
    for (const segment of dirParts) {
      const next = join(parentBase, segment);
      await assertNotPrivate(next, privateRoots);
      let handle: FileHandle;
      try {
        handle = await openEntry(next, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new HostError("FORBIDDEN", "unsafe deliverable");
        }
        await mkdir(next, { mode: 0o755 }).catch(err => {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        });
        handle = await openEntry(next, true);
      }
      openedDirs.push(handle);
      parentDir = handle;
      parentBase = await directoryPath(handle, next);
    }

    const destination = join(parentBase, fileName);
    await assertNotPrivate(destination, privateRoots);
    const tmp = join(parentBase, `.pi-delivery-${uuid()}`);
    const directOverwrite = mode === "direct" && !run.baseline.startsWith("new:") && name === run.path;
    const file = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    let moved = false;
    try {
      await file.writeFile(run.artifact);
      await file.sync();
      await authorize();
      if ((await anchored(rootDir, root, run.path, privateRoots)).digest !== run.baseline) conflict("source changed");
      if (directOverwrite) {
        // Verify destination is still an unlinked-free regular file (not swapped for a symlink) before atomic rename.
        const destCheck = await openEntry(destination, false).catch(() => {
          throw new HostError("FORBIDDEN", "unsafe deliverable");
        });
        try { await file.chmod((await destCheck.stat()).mode & 0o777); }
        finally { await destCheck.close(); }
        await rename(tmp, destination);
        moved = true;
      } else {
        try { await link(tmp, destination); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict("destination exists");
          throw error;
        }
      }
      didLink();
      await parentDir.sync().catch(() => undefined);
      if (parentDir !== rootDir) await rootDir.sync().catch(() => undefined);
    } finally {
      await file.close();
      if (!moved) await unlink(tmp).catch(() => undefined);
    }
    if ((await readText(rootBase, name, privateRoots)).digest !== sha256(run.artifact)) {
      conflict("delivery must be reconciled");
    }
    return name;
  } finally {
    await Promise.all(openedDirs.reverse().map(handle => handle.close().catch(() => undefined)));
    await rootDir.close();
  }
}

type DiffOp = { kind: " " | "-" | "+"; line: string };

function buildDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: " ", line: oldLines[i]! });

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const m = oldMid.length;
  const n = newMid.length;

  if (m === 0) {
    for (const line of newMid) ops.push({ kind: "+", line });
  } else if (n === 0) {
    for (const line of oldMid) ops.push({ kind: "-", line });
  } else if (m * n <= 2_000_000) {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (oldMid[i] === newMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ kind: " ", line: oldMid[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ kind: "-", line: oldMid[i]! });
        i++;
      } else {
        ops.push({ kind: "+", line: newMid[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "-", line: oldMid[i++]! });
    while (j < n) ops.push({ kind: "+", line: newMid[j++]! });
  } else {
    for (const line of oldMid) ops.push({ kind: "-", line });
    for (const line of newMid) ops.push({ kind: "+", line });
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    ops.push({ kind: " ", line: oldLines[i]! });
  }
  return ops;
}

/** Produce a bounded standard unified diff between two UTF-8 texts. */
export function computeUnifiedDiff(before: string, after: string, label: string, maxBytes = 16_384): string {
  if (before === after) return "";
  const oldLines = before.length ? before.split("\n") : [];
  const newLines = after.length ? after.split("\n") : [];
  const ops = buildDiffOps(oldLines, newLines);

  const context = 3;
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind !== " ") changedIndices.push(idx);
  }
  if (!changedIndices.length) return "";

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length, idx + context + 1);
    const prev = hunks.at(-1);
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const oldLineAt = new Int32Array(ops.length + 1);
  const newLineAt = new Int32Array(ops.length + 1);
  let oldNum = 1, newNum = 1;
  for (let i = 0; i < ops.length; i++) {
    oldLineAt[i] = oldNum;
    newLineAt[i] = newNum;
    const kind = ops[i]!.kind;
    if (kind !== "+") oldNum++;
    if (kind !== "-") newNum++;
  }
  oldLineAt[ops.length] = oldNum;
  newLineAt[ops.length] = newNum;

  const out: string[] = [
    before.length ? `--- a/${label}` : "--- /dev/null",
    after.length ? `+++ b/${label}` : "+++ /dev/null"
  ];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (let i = hunk.start; i < hunk.end; i++) {
      if (ops[i]!.kind !== "+") oldCount++;
      if (ops[i]!.kind !== "-") newCount++;
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineAt[hunk.start]! - 1) : oldLineAt[hunk.start]!;
    const newStart = newCount === 0 ? Math.max(0, newLineAt[hunk.start]! - 1) : newLineAt[hunk.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = hunk.start; i < hunk.end; i++) {
      out.push(`${ops[i]!.kind}${ops[i]!.line}`);
    }
  }

  const full = out.join("\n");
  if (Buffer.byteLength(full) <= maxBytes) return full;

  const marker = "\n... (diff truncated)";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker));
  const kept: string[] = [];
  let used = 0;
  for (const line of out) {
    const added = (kept.length ? 1 : 0) + Buffer.byteLength(line);
    if (used + added > budget) break;
    kept.push(line);
    used += added;
  }
  return kept.join("\n") + marker;
}

const execFileAsync = promisify(execFile);
const MAX_CODING_DIFF_BYTES = 16_384;
const MAX_CODING_CHANGED_FILES = 64;
const GIT_EXEC_TIMEOUT_MS = 5_000;
const GIT_EXEC_MAX_BUFFER = 256 * 1024;

// Dirty files need their pre-step content. A diff against HEAD alone would publish
// unrelated local edits (including untracked files) to every paired device.
export type CodingBaseline = {
  prefix: string;
  head: string;
  dirty: Map<string, string | null>;
};

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, timeout: GIT_EXEC_TIMEOUT_MS, maxBuffer: GIT_EXEC_MAX_BUFFER
  });
  return stdout;
}

async function dirtyPaths(root: string, prefix: string) {
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--", "."]);
  const paths = new Set<string>();
  for (const entry of status.split("\0")) {
    // Porcelain v1 always emits paths relative to the repository, even in a subproject.
    const name = entry.slice(3);
    if (!name.startsWith(prefix)) continue;
    const relativePath = name.slice(prefix.length);
    if (!relativePath || isSensitiveRelativePath(relativePath)) continue;
    try { validatePath(relativePath); } catch { continue; }
    paths.add(relativePath);
  }
  return paths;
}

export async function captureCodingBaseline(root: string, privateRoots?: readonly string[]): Promise<CodingBaseline | undefined> {
  try {
    const prefix = (await git(root, ["rev-parse", "--show-prefix"])).replace(/\n$/, "");
    const head = (await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
    const dirty = new Map<string, string | null>();
    let remaining = 4 * 1024 * 1024;
    for (const path of await dirtyPaths(root, prefix)) {
      // Remember even skipped paths. Never mistake them for clean files later.
      const snap = dirty.size < MAX_CODING_CHANGED_FILES && remaining > 0
        ? await original(root, path, privateRoots).catch(() => null) : null;
      dirty.set(path, snap?.text ?? null);
      if (snap) remaining -= Buffer.byteLength(snap.text);
    }
    return { prefix, head, dirty };
  } catch {
    return undefined;
  }
}

/** Compare allow-listed files only. Missing Git data falls back to the reviewed single file. */
export async function captureCodingDiff(
  root: string,
  path: string,
  beforeText: string,
  options: { afterText?: string; privateRoots?: readonly string[]; maxBytes?: number; baseline?: CodingBaseline } = {}
): Promise<{ changedFiles: string[]; diff: string }> {
  const baseline = options.baseline;
  const candidates = new Set<string>(path ? [path] : []);
  if (baseline) {
    const current = await dirtyPaths(root, baseline.prefix).catch(() => []);
    for (const file of current) candidates.add(file);
    for (const file of baseline.dirty.keys()) candidates.add(file);
  }
  const changedFiles: string[] = [];
  const diffs: string[] = [];
  let remaining = options.maxBytes ?? MAX_CODING_DIFF_BYTES;
  let inspected = 0;
  for (const candidate of candidates) {
    if (isSensitiveRelativePath(candidate)) continue;
    if (candidate !== path && baseline?.dirty.get(candidate) === null) continue;
    if (++inspected > MAX_CODING_CHANGED_FILES * 2 || changedFiles.length >= MAX_CODING_CHANGED_FILES) break;
    try {
      const after = candidate === path && options.afterText !== undefined
        ? options.afterText : (await original(root, candidate, options.privateRoots)).text;
      let before = candidate === path ? beforeText : baseline?.dirty.get(candidate);
      if (before === undefined && baseline) {
        // Read the blob directly, without textconv, external diff drivers or a repository-wide patch.
        before = baseline.head
          ? await git(root, ["cat-file", "blob", baseline.head + ":" + baseline.prefix + candidate]).catch(() => "")
          : "";
      }
      if (before == null || before === after || before.includes("\0")) continue;
      changedFiles.push(candidate);
      if (remaining < 64) continue;
      const diff = computeUnifiedDiff(before, after, candidate, remaining);
      if (diff) {
        diffs.push(diff);
        remaining -= Buffer.byteLength(diff) + 1;
      }
    } catch {
      // Unreadable, private, oversized, binary and symlink targets never enter the preview.
    }
  }
  return { changedFiles, diff: diffs.join("\n") };
}
