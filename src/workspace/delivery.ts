import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { HostError } from "../errors.js";
import { sha256, uuid } from "../util/id.js";
import { directoryPath, openEntry, permitted } from "../server/project-files.js";
import { conflict, invalid, type Run } from "./state.js";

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
  if (path && (!permitted(path) || path.includes("/") || path !== path.trim() || Buffer.byteLength(path) > 200)) {
    invalid("choose a single non-hidden file in the project root");
  }
}
function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size && a.ctimeNs === b.ctimeNs;
}
async function readText(root: string, path: string) {
  validatePath(path);
  const name = join(root, path);
  let file;
  try { file = await openEntry(name, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { digest: "new", text: "" };
    throw new HostError("FORBIDDEN", "unsafe deliverable");
  }
  try {
    const stat = await file.stat({ bigint: true });
    if (stat.size > 32768n) throw new HostError("PAYLOAD_TOO_LARGE");
    const bytes = Buffer.alloc(Number(stat.size));
    const n = await file.read(bytes, 0, bytes.length, 0);
    if (n.bytesRead !== bytes.length || !same(stat, await lstat(name, { bigint: true }))) conflict("file changed");
    const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) invalid("text only");
    return { text, digest: sha256(bytes) };
  } finally { await file.close(); }
}
// Bind even a not-yet-created target to the directory the user reviewed, not just its pathname.
async function anchored(directory: FileHandle, root: string, path: string) {
  const identity = await directory.stat({ bigint: true });
  const { digest, text } = await readText(await directoryPath(directory, root), path);
  const live = await lstat(root, { bigint: true });
  if (live.dev !== identity.dev || live.ino !== identity.ino || await realpath(root) !== root) conflict("project changed");
  return { text, digest: digest + ":" + sha256(identity.dev + ":" + identity.ino) };
}
export async function original(root: string, path: string) {
  if (!path) return { digest: "document", text: "" };
  const dir = await openEntry(root, true);
  try { return await anchored(dir, root, path); }
  finally { await dir.close(); }
}
export function fingerprint(run: Run) {
  return sha256(JSON.stringify([run.id, run.taskRevision, run.attempt, run.path, run.baseline, run.goal, run.criteria, run.artifact]));
}

// No clobber: existing files are source material. Save a sibling proposal instead of racing a check-then-rename.
export function outputName(run: Run) {
  return !run.path || run.baseline.startsWith("new:") ? run.path : `${run.path}.${run.id.slice(0, 8)}.proposal`;
}
export async function publish(root: string, run: Run, authorize: () => Promise<void>, didLink: () => void) {
  if (!run.path) return;
  const directory = await openEntry(root, true);
  try {
    const base = await directoryPath(directory, root);
    if ((await anchored(directory, root, run.path)).digest !== run.baseline) conflict("source changed; restart verification");
    const name = outputName(run);
    validatePath(name);
    const destination = join(base, name);
    const tmp = join(base, `.pi-delivery-${uuid()}`);
    const file = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    try {
      await file.writeFile(run.artifact);
      await file.sync();
      await authorize();
      if ((await anchored(directory, root, run.path)).digest !== run.baseline) conflict("source changed");
      try { await link(tmp, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict("destination exists");
        throw error;
      }
      didLink();
      await directory.sync();
    } finally { await file.close(); await unlink(tmp).catch(() => undefined); }
    if ((await readText(base, name)).digest !== sha256(run.artifact)) conflict("delivery must be reconciled");
  } finally { await directory.close(); }
}
