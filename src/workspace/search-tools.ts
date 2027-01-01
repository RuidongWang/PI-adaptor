import { execFile } from "node:child_process";
import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition } from "@earendil-works/pi-coding-agent";
import { permitted } from "../server/project-files.js";
import { isSensitiveRelativePath, validateToolCallBoundary } from "./tool-guard.js";

const run = promisify(execFile);
const maxEntries = 10_000;
const maxResultBytes = 48 * 1024;

async function projectFiles(directory: string, signal?: AbortSignal) {
  try {
    const { stdout } = await run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files",
      "-z", "--cached", "--others", "--exclude-standard", "--", "."], {
      cwd: directory, timeout: 5000, maxBuffer: 8 * 1024 * 1024, ...(signal ? { signal } : {})
    });
    return new Set(stdout.split("\0"));
  } catch (error) {
    signal?.throwIfAborted();
    const code = (error as { code?: number | string }).code;
    if (code === 128 || code === "ENOENT") return undefined; // Non-Git projects use the same bounded walk.
    throw new Error("Project index unavailable. Narrow the search directory.");
  }
}

// The SDK checks the selected directory, but recursive tools also operate on its descendants.
// Enumerate those descendants first. No directory or user-supplied option goes to grep.
async function* entries(root: string, privateRoots: readonly string[], recursive: boolean, signal?: AbortSignal) {
  const pending = [root];
  const indexed = recursive ? await projectFiles(root, signal) : undefined;
  let inspected = 0;
  while (pending.length && inspected < maxEntries) {
    const directory = pending.shift()!;
    const dir = await opendir(directory).catch(() => undefined);
    if (!dir) continue;
    for await (const entry of dir) {
      signal?.throwIfAborted();
      if (++inspected > maxEntries) return;
      if (entry.isSymbolicLink() || !permitted(entry.name) || isSensitiveRelativePath(entry.name)) continue;
      const path = join(directory, entry.name);
      if (privateRoots.some(base => path === base || path.startsWith(base + sep))) continue;
      if (entry.isDirectory()) {
        if (recursive && relative(root, path).split(sep).length <= 16) pending.push(path);
        if (!recursive) yield path + sep;
      } else if (entry.isFile() && (!indexed || indexed.has(relative(root, path)))) {
        const stat = await lstat(path).catch(() => undefined);
        if (stat?.isFile() && stat.nlink === 1) yield path;
      }
    }
  }
}

function result(text: string) {
  if (Buffer.byteLength(text) > maxResultBytes) text = Buffer.from(text).subarray(0, maxResultBytes - 32).toString() + "\n[truncated]";
  return { content: [{ type: "text" as const, text: text || "No matches found" }], details: undefined };
}

function matches(name: string, pattern?: string) {
  if (!pattern) return true;
  const glob = pattern.replace(/^\.\//, "");
  return matchesGlob(glob.includes("/") ? name : basename(name), glob);
}

export async function workspaceSearchTools(cwd: string, privateRoots: readonly string[],
  authorizeExternal: (path: string) => Promise<boolean>) {
  const roots = await Promise.all(privateRoots.map(path => realpath(path).catch(() => resolve(path))));
  const ls = createLsToolDefinition(cwd);
  const find = createFindToolDefinition(cwd);
  const grep = createGrepToolDefinition(cwd);
  async function target(path = ".") {
    const base = await realpath(resolve(cwd, path));
    // Resolve again against the live policy instead of pinning the worker's initial scope.
    const external = base !== cwd && !base.startsWith(cwd + sep);
    const check = await validateToolCallBoundary("ls", { path: base }, ["ls"], cwd, roots,
      external && await authorizeExternal(base));
    if (!check.allowed) throw new Error("Search path unavailable");
    return base;
  }

  ls.description = "List non-hidden project entries. Sensitive files and private directories are excluded.";
  ls.execute = async (_, { path, limit }, signal) => {
    const base = await target(path);
    const names: string[] = [];
    for await (const entry of entries(base, roots, false, signal)) {
      names.push(entry.slice(base.length + 1));
      if (names.length >= Math.min(500, Math.max(1, limit ?? 500))) break;
    }
    return result(names.sort().join("\n"));
  };

  find.description = "Find non-hidden project files by glob. Sensitive files and private directories are excluded.";
  find.execute = async (_, { pattern, path, limit }, signal) => {
    const base = await target(path);
    const files: string[] = [];
    for await (const entry of entries(base, roots, true, signal)) {
      const name = relative(base, entry);
      if (matches(name, pattern)) files.push(name);
      if (files.length >= Math.min(1000, Math.max(1, limit ?? 1000))) break;
    }
    return result(files.sort().join("\n"));
  };

  grep.description = "Search non-hidden project files by extended regex or literal text. Sensitive and private paths are excluded.";
  grep.execute = async (_, { pattern, path, glob, literal, context, ignoreCase, limit }, signal) => {
    const selected = await target(path);
    const directory = (await lstat(selected)).isDirectory();
    const base = directory ? selected : dirname(selected);
    const files = directory ? entries(base, roots, true, signal) : [selected];
    const count = Math.min(500, Math.max(1, Math.floor(limit ?? 100)));
    const args = ["-nHI", literal ? "-F" : "-E", ...(ignoreCase ? ["-i"] : []),
      ...(context ? ["-C", String(Math.min(10, Math.max(0, Math.floor(context))))] : []), "-e", pattern, "--"];
    const lines: string[] = [];
    const batch: string[] = [];
    const search = async () => {
      try {
        const { stdout } = await run("grep", [...args, ...batch.splice(0)], {
          cwd: base, timeout: 5_000, maxBuffer: 512 * 1024, ...(signal ? { signal } : {})
        });
        lines.push(...stdout.trimEnd().split("\n").slice(0, count - lines.length));
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw new Error("Search unavailable or too broad. Narrow the query.");
      }
    };
    for await (const entry of files) {
      const name = relative(base, entry);
      if (!matches(name, glob)) continue;
      batch.push("./" + name);
      if (batch.length >= 100) await search();
      if (lines.length >= count) break;
    }
    if (batch.length) await search();
    return result(lines.join("\n"));
  };
  // Keep the SDK's typed parameter validation, without the terminal-only render callbacks.
  return [ls, find, grep].map(({ name, label, description, parameters, execute }) =>
    ({ name, label, description, parameters, execute }));
}
