import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { redactText } from "../util/logger.js";
import type { Stage, ToolPolicy } from "./state.js";

export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
export const MUTATING_TOOLS = ["edit", "write", "bash"] as const;
export type ReadOnlyToolName = (typeof READ_ONLY_TOOLS)[number];
export type MutatingToolName = (typeof MUTATING_TOOLS)[number];
export type WorkspaceToolName = ReadOnlyToolName | MutatingToolName;
export type ToolRisk = "low" | "medium" | "high";
export type ToolStepKind = Stage | "chat" | "reflect" | "design";

const READ_ONLY_SET = new Set<string>(READ_ONLY_TOOLS);
const MUTATING_SET = new Set<string>(MUTATING_TOOLS);
const FILE_TOOLS = new Set<string>(["read", "grep", "find", "ls", "edit", "write"]);
const PATH_REQUIRED_TOOLS = new Set<string>(["read", "edit", "write"]);
const PATH_FIELD_NAMES = ["path", "file_path", "filePath", "target", "directory", "dir"] as const;

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|keystore|secret|env)$/i,
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.pi-adaptor|\.npmrc|\.netrc|\.pypirc|\.git-credentials)$/i,
  /^credentials?(?:\..+)?$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /^secrets\..+$/i,
  /^secrets?$/i
];

const HIGH_RISK_BASH_PATTERNS = [
  /\brm\b[^\n;&|]*(?:-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)|--recursive[^\n;&|]*--force|--force[^\n;&|]*--recursive|-r\s+-f|-f\s+-r)\b/,
  /\brm\b[^\n;&|]*-[a-zA-Z]*r[a-zA-Z]*\s+(?:\/|~|\.\.)/,
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bsudo\b/,
  /\b(?:curl|wget|ssh|scp|sftp|rsync|nc|ncat|netcat|telnet)\b/,
  /\b(?:chmod|chown|kill|killall|pkill|dd|mkfs(?:\.[a-z0-9]+)?|fdisk|diskutil|shutdown|reboot)\b/
];

const EXTERNAL_REDIRECT_PATTERN = /(?:^|[\s;&|])(?:\d*>>?|\&>>?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;

export function isReadOnlyTool(toolName: string): toolName is ReadOnlyToolName {
  return READ_ONLY_SET.has(toolName);
}

export function isMutatingTool(toolName: string): toolName is MutatingToolName {
  return MUTATING_SET.has(toolName);
}

export function maxToolCallsForKind(kind: ToolStepKind): number {
  switch (kind) {
    case "write":
    case "merge":
    case "test":
      return 24;
    case "plan":
    case "review":
    case "chat":
      return 12;
    case "reflect":
    case "design":
      return 0;
  }
}

export function toolsForStep(
  kind: ToolStepKind,
  toolPolicy: ToolPolicy,
  options: { parallelBatchSize?: number; chatReadOnlyTools?: boolean } = {}
): WorkspaceToolName[] {
  if (kind === "reflect" || kind === "design") return [];
  if (kind === "chat") return options.chatReadOnlyTools ? [...READ_ONLY_TOOLS] : [];
  if (toolPolicy === "none") return [];
  if (toolPolicy === "read_only") return [...READ_ONLY_TOOLS];
  // Tool availability follows the role. Full access changes path scope and approval.
  switch (kind) {
    case "plan":
    case "review":
      return [...READ_ONLY_TOOLS];
    case "test":
      return [...READ_ONLY_TOOLS, "bash"];
    case "write":
      if ((options.parallelBatchSize ?? 1) > 1) {
        return [...READ_ONLY_TOOLS];
      }
      return [...READ_ONLY_TOOLS, ...MUTATING_TOOLS];
    case "merge":
      return [...READ_ONLY_TOOLS, ...MUTATING_TOOLS];
  }
}

function isWithinRoot(candidate: string, root: string): boolean {
  if (root === sep) return candidate.startsWith(sep);
  return candidate === root || candidate.startsWith(root + sep);
}

async function resolveCanonicalTarget(baseCwd: string, rawPath: string, depth = 0): Promise<string> {
  if (depth > 16) throw new Error("symlink depth exceeded");
  if (rawPath.includes("\0")) throw new Error("invalid null byte in path");
  let current = resolve(baseCwd, rawPath);
  const missing: string[] = [];

  for (;;) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        try {
          const resolvedLink = await realpath(current);
          return missing.length ? resolve(resolvedLink, ...missing.reverse()) : resolvedLink;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          // Dangling symlink: resolve its link target relative to its parent directory.
          const linkTarget = await readlink(current);
          const nextPath = missing.length
            ? join(resolve(dirname(current), linkTarget), ...missing.reverse())
            : resolve(dirname(current), linkTarget);
          return resolveCanonicalTarget(dirname(current), nextPath, depth + 1);
        }
      }
      const realCurrent = await realpath(current);
      return missing.length ? resolve(realCurrent, ...missing.reverse()) : realCurrent;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) {
        return missing.length ? resolve(current, ...missing.reverse()) : current;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

export function isSensitiveRelativePath(relPath: string): boolean {
  if (!relPath || relPath === ".") return false;
  const normalized = relPath.split(sep).join("/");
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (SENSITIVE_BASENAME_PATTERNS.some(pattern => pattern.test(segment))) {
      return true;
    }
  }
  return false;
}

function extractPathFields(input: unknown): { values: string[]; invalidField?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { values: [] };
  const record = input as Record<string, unknown>;
  const values: string[] = [];
  for (const fieldName of PATH_FIELD_NAMES) {
    if (!Object.hasOwn(record, fieldName) || record[fieldName] === undefined) continue;
    const raw = record[fieldName];
    if (typeof raw !== "string") return { values, invalidField: fieldName };
    if (raw.trim().length > 0) values.push(raw);
  }
  return { values };
}

function bashCommandOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const cmd = (input as Record<string, unknown>).command;
  return typeof cmd === "string" ? cmd : undefined;
}

export async function validateToolCallBoundary(
  toolName: string,
  input: unknown,
  allowedTools: readonly string[],
  cwd: string,
  privateRoots: readonly string[] = [],
  fullAccess = false
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (!allowedTools.includes(toolName)) {
    return { allowed: false, reason: `tool "${toolName}" is not allowed for this step` };
  }

  let canonicalCwd: string;
  try {
    canonicalCwd = await realpath(cwd);
  } catch {
    return { allowed: false, reason: "project working directory is unavailable" };
  }

  const canonicalPrivateRoots: string[] = [];
  for (const root of privateRoots) {
    if (!root) continue;
    const canonical = await realpath(root).catch(() => resolve(root));
    canonicalPrivateRoots.push(canonical);
  }

  if (FILE_TOOLS.has(toolName)) {
    const extracted = extractPathFields(input);
    if (extracted.invalidField) {
      return { allowed: false, reason: `invalid path field "${extracted.invalidField}"` };
    }
    if (extracted.values.length === 0 && PATH_REQUIRED_TOOLS.has(toolName)) {
      return { allowed: false, reason: `tool "${toolName}" requires a target path` };
    }
    const targets = extracted.values.length > 0 ? extracted.values : [canonicalCwd];
    for (const rawTarget of targets) {
      // SDK tools expand home and file URLs before lookup. Only authorize literal project paths.
      if (rawTarget === "~" || rawTarget.startsWith("~/") || /^file:/i.test(rawTarget)) {
        return { allowed: false, reason: "use a literal project path" };
      }
      if (rawTarget.includes("\0")) {
        return { allowed: false, reason: "path contains null byte" };
      }
      let resolvedTarget: string;
      try {
        resolvedTarget = await resolveCanonicalTarget(canonicalCwd, rawTarget);
      } catch {
        return { allowed: false, reason: "target path could not be resolved safely" };
      }
      if (!fullAccess && !isWithinRoot(resolvedTarget, canonicalCwd)) {
        return { allowed: false, reason: "path escapes project directory" };
      }
      if (fullAccess && (resolvedTarget === sep || /^\/(?:proc|sys|dev)(?:\/|$)/.test(resolvedTarget))) {
        return { allowed: false, reason: "not a regular workspace target" };
      }
      for (const priv of canonicalPrivateRoots) {
        if (isWithinRoot(resolvedTarget, priv)) {
          return { allowed: false, reason: "path overlaps private host directory" };
        }
      }
      const relFromCwd = relative(canonicalCwd, resolvedTarget);
      if (isSensitiveRelativePath(relFromCwd) || isSensitiveRelativePath(rawTarget) || isSensitiveRelativePath(resolvedTarget)) {
        return { allowed: false, reason: "access to sensitive credential or config file is forbidden" };
      }
      try {
        const stat = await lstat(resolvedTarget);
        if (!(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) {
          return { allowed: false, reason: "unsafe tool target" };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { allowed: false, reason: "tool target unavailable" };
      }
    }
    return { allowed: true };
  }

  if (toolName === "bash") {
    const command = bashCommandOf(input);
    if (!command || !command.trim()) {
      return { allowed: false, reason: "bash command cannot be empty" };
    }
    if (command.includes("\0")) {
      return { allowed: false, reason: "bash command contains null byte" };
    }
    if (command.split(/[\s'"\x60;|&<>()=]+/).some(isSensitiveRelativePath)) {
      return { allowed: false, reason: "bash command references a sensitive path" };
    }
    const home = homedir();
    const forbiddenRefs = new Set<string>();
    for (const root of privateRoots) {
      if (!root) continue;
      forbiddenRefs.add(root);
      if (home && root.startsWith(home + sep)) {
        forbiddenRefs.add("~" + root.slice(home.length));
      }
    }
    for (const canonical of canonicalPrivateRoots) {
      forbiddenRefs.add(canonical);
      if (home && canonical.startsWith(home + sep)) {
        forbiddenRefs.add("~" + canonical.slice(home.length));
      }
    }
    for (const ref of forbiddenRefs) {
      if (ref.length > 1 && command.includes(ref)) {
        return { allowed: false, reason: "bash command references private host directory" };
      }
    }
    return { allowed: true };
  }

  return { allowed: false, reason: `unsupported tool "${toolName}"` };
}

function boundSummary(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return redactText(singleLine, 255);
}

export function summarizeToolInput(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return boundSummary(input === undefined ? toolName : String(input));
  }
  const record = input as Record<string, unknown>;
  if (toolName === "bash") {
    const cmd = typeof record.command === "string" ? record.command : JSON.stringify(record);
    return boundSummary(cmd);
  }
  const pathVal = PATH_FIELD_NAMES.map(k => record[k]).find((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (toolName === "grep" || toolName === "find") {
    const pattern = typeof record.pattern === "string" ? record.pattern : "";
    const parts = [pattern ? `/${pattern}/` : "", pathVal ?? ""].filter(Boolean);
    if (parts.length > 0) return boundSummary(parts.join(" in "));
  }
  if (pathVal) {
    if (toolName === "read" && typeof record.offset === "number") {
      const limit = typeof record.limit === "number" ? `+${record.limit}` : "";
      return boundSummary(`${pathVal}:${record.offset}${limit}`);
    }
    return boundSummary(pathVal);
  }
  try {
    return boundSummary(JSON.stringify(record));
  } catch {
    return boundSummary(toolName);
  }
}

function hasExternalShellRedirection(command: string): boolean {
  EXTERNAL_REDIRECT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXTERNAL_REDIRECT_PATTERN.exec(command)) !== null) {
    const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!target || target === "/dev/null" || target.startsWith("&")) continue;
    if (target.startsWith("/") || target.startsWith("~/") || target === "~" || target.startsWith("../") || target === ".." || target.includes("/../")) {
      return true;
    }
  }
  return false;
}

export function classifyToolRisk(toolName: string, input: unknown): ToolRisk {
  if (isReadOnlyTool(toolName)) return "low";
  if (toolName === "edit" || toolName === "write") return "medium";
  if (toolName === "bash") {
    const command = bashCommandOf(input) ?? "";
    if (!command.trim()) return "high";
    if (HIGH_RISK_BASH_PATTERNS.some(pattern => pattern.test(command))) return "high";
    if (hasExternalShellRedirection(command)) return "high";
    return "medium";
  }
  return "high";
}
