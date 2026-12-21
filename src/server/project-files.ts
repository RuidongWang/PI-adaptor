import { constants } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
import { HostError } from "../errors.js";

const maxPreviewBytes = 64 * 1024;
const excluded = new Set(["node_modules", "DerivedData", "vendor", "dist", "build", "target", "__pycache__"]);
const unsafeName = /^(?:\.|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|credentials(?:\.|$)|secrets?(?:\.|$))|[\\\x00-\x1f\x7f]|\.(?:pem|key|p12|pfx|keystore|env)$/i;

export function permitted(part: string): boolean {
  return !!part && !excluded.has(part) && !unsafeName.test(part);
}

export async function openEntry(path: string, directory: boolean) {
  if (!directory && !(await lstat(path)).isFile()) throw new HostError("FORBIDDEN");
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, directory ? flags | constants.O_DIRECTORY : flags);
  try {
    const stat = await handle.stat();
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new HostError("FORBIDDEN");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function directoryPath(handle: FileHandle, path: string) {
  if (process.platform === "linux") return `/proc/self/fd/${handle.fd}`;
  const stat = await handle.stat();
  const current = await lstat(path);
  if (stat.dev !== current.dev || stat.ino !== current.ino || await realpath(path) !== path) {
    throw new HostError("FORBIDDEN");
  }
  return path;
}

export async function inProject<Result>(root: string, operation: (directory: string) => Promise<Result>) {
  try {
    const path = await realpath(root);
    if (path === sep || /^\/(?:dev|sys|proc)(?:\/|$)/.test(path) || (await lstat(root)).isSymbolicLink()) {
      throw new HostError("FORBIDDEN");
    }
    const handle = await openEntry(path, true);
    try { return await operation(await directoryPath(handle, path)); }
    finally { await handle.close(); }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("NOT_FOUND", "Project file is unavailable");
  }
}

export async function searchProjectFiles(root: string, query: unknown) {
  if (typeof query !== "string" || Buffer.byteLength(query) > 256) throw new HostError("INVALID_ARGUMENT", "invalid file query");
  const needle = query.toLowerCase();
  const paths: string[] = [];
  let scanned = 0;
  let truncated = false;
  async function visit(directory: string, prefix: string, depth: number): Promise<void> {
    for await (const entry of await opendir(directory)) {
      if (++scanned > 10_000) { truncated = true; break; }
      if (!permitted(entry.name) || entry.isSymbolicLink()) continue;
      const relative = prefix + entry.name;
      if (Buffer.byteLength(relative) > 1024) continue;
      if (entry.isDirectory()) {
        if (depth >= 16) { truncated = true; continue; }
        const path = join(directory, entry.name);
        const child = await openEntry(path, true).catch(() => null);
        if (!child) continue;
        try { await visit(await directoryPath(child, path), relative + "/", depth + 1); }
        finally { await child.close(); }
        if (scanned > 10_000) break;
      } else if (entry.isFile() && relative.toLowerCase().includes(needle)) {
        paths.push(relative);
      }
    }
  }
  await inProject(root, directory => visit(directory, "", 0));
  const rank = (path: string) => path.slice(path.lastIndexOf("/") + 1).toLowerCase().startsWith(needle) ? 0 : 1;
  paths.sort((left, right) => rank(left) - rank(right) || left.length - right.length || left.localeCompare(right));
  return { paths: paths.slice(0, 40), truncated: truncated || paths.length > 40 };
}

export async function previewProjectFile(root: string, path: string) {
  const parts = path.split("/");
  if (parts.length > 17 || Buffer.byteLength(path) > 1024 || !parts.every(permitted)) {
    throw new HostError("INVALID_ARGUMENT", "invalid project-relative path");
  }
  return inProject(root, async directory => {
    const opened: FileHandle[] = [];
    try {
      for (const name of parts.slice(0, -1)) {
        const child = join(directory, name);
        const handle = await openEntry(child, true);
        opened.push(handle);
        directory = await directoryPath(handle, child);
      }
      const file = await openEntry(join(directory, parts.at(-1)!), false);
      opened.push(file);
      const buffer = Buffer.alloc(maxPreviewBytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const truncated = bytesRead > maxPreviewBytes;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, Math.min(bytesRead, maxPreviewBytes)), { stream: truncated });
        if (!text.includes("\0")) return { path, text, truncated };
      } catch {}
      throw new HostError("INVALID_ARGUMENT", "Only UTF-8 text files can be previewed");
    } finally {
      await Promise.all(opened.map(handle => handle.close()));
    }
  });
}
