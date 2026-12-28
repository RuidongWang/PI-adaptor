import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { directoryPath, inProject, openEntry, permitted } from "./project-files.js";

type Snapshot = { identity: string; files: Map<string, string>; ignored: Set<string>; limited: boolean };
type Change = { path: string; kind: "added" | "modified" | "deleted" };
type Verification = {
  status: "passed" | "failed" | "partial" | "unconfirmed";
  passed: number; failed: number; skipped: number; suites: number;
};
export type TurnReport = {
  coverage: "workspace" | "partial" | "unavailable";
  files: Change[];
  verification: Verification;
};

const git = promisify(execFile);
const maxFiles = 5000;
const maxChanges = 100;

async function snapshot(root: string): Promise<Snapshot | undefined> {
  try {
    return await inProject(root, async directory => {
      const repository = await lstat(join(directory, ".git"));
      if (!repository.isDirectory()) return undefined;
      const { stdout } = await git("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
        "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], {
        cwd: directory.replace(/^\/proc\/self\/fd\//, `/proc/${process.pid}/fd/`), timeout: 2000, maxBuffer: 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          // The macOS git shim must resolve the same toolchain as the host.
          ...(process.platform === "darwin" && process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}),
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0"
        }
      });
      const files = new Map<string, string>();
      const ignored = new Set<string>();
      const paths = stdout.split("\0").filter(Boolean);
      const deadline = Date.now() + 1500;
      let limited = paths.length > maxFiles;
      for (const path of paths.slice(0, maxFiles)) {
        if (Date.now() >= deadline) { limited = true; break; }
        const parts = path.split("/");
        if (!parts.every(permitted) || parts.length > 17 || Buffer.byteLength(path) > 1024 || path.includes("\uFFFD")) continue;
        const opened = [];
        try {
          let parent = directory;
          for (const part of parts.slice(0, -1)) {
            const child = join(parent, part);
            const handle = await openEntry(child, true);
            opened.push(handle);
            parent = await directoryPath(handle, child);
          }
          const stat = await lstat(join(parent, parts.at(-1)!), { bigint: true });
          if (stat.isFile() && stat.nlink === 1n) files.set(path, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.mode}`);
          else ignored.add(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") limited = true;
        } finally { await Promise.all(opened.map(handle => handle.close())); }
      }
      return { identity: `${repository.dev}:${repository.ino}`, files, ignored, limited };
    });
  } catch { return undefined; }
}

function vitestResult(result: unknown, status: unknown): Verification | undefined {
  const data = (result as { structuredContent?: { output?: unknown; exit_code?: unknown; truncated?: unknown } } | null)?.structuredContent;
  if (!data || typeof data.output !== "string" || data.truncated !== false || !Number.isSafeInteger(data.exit_code) ||
      data.output.length > 512 * 1024 || (status !== "completed" && status !== "failed")) return;
  try {
    const report = JSON.parse(data.output);
    if (!Array.isArray(report.testResults) || !report.testResults.length ||
        ![report.numPassedTests, report.numFailedTests, report.numPendingTests, report.numTodoTests ?? 0].every(Number.isSafeInteger)) return;
    const assertions: { status: string }[] = report.testResults.flatMap((suite: { assertionResults: unknown[] }) => suite.assertionResults);
    const passed = assertions.filter(item => item.status === "passed").length;
    const failed = assertions.filter(item => item.status === "failed").length;
    const skipped = assertions.filter(item => ["skipped", "pending", "todo"].includes(item.status)).length;
    if (passed + failed + skipped !== assertions.length || !assertions.length || report.numTotalTests !== assertions.length ||
        report.numPassedTests !== passed || report.numFailedTests !== failed ||
        report.numPendingTests + (report.numTodoTests ?? 0) !== skipped) return;
    const ok = data.exit_code === 0 && status === "completed";
    if (ok !== report.success || (ok && (failed || report.numFailedTestSuites || report.snapshot?.failure)) ||
        (!ok && (!failed || data.exit_code === 0 || status !== "failed"))) return;
    return { status: failed ? "failed" : skipped ? "partial" : "passed", passed, failed, skipped, suites: report.testResults.length };
  } catch { return undefined; }
}

export class TurnEvidence {
  private readonly pending = new Set<string>();
  private readonly verification: Verification = { status: "unconfirmed", passed: 0, failed: 0, skipped: 0, suites: 0 };
  private incomplete = false;

  private constructor(private readonly root: string | undefined, private readonly before: Snapshot | undefined) {}

  static async begin(root?: string) {
    return new TurnEvidence(root, root ? await snapshot(root) : undefined);
  }

  observe(kind: string, payload: Record<string, unknown>) {
    const id = payload.itemId;
    if (typeof id !== "string") return;
    if (kind === "tool.started" && payload.toolName === "bash") {
      const command = (payload.input as { command?: unknown } | null)?.command;
      if (typeof command !== "string" || !/\bvitest\b/.test(command)) return;
      if (/^(?:(?:pnpm exec|npx|npm exec --) )?vitest run(?: [a-zA-Z0-9_./=-]+)*$/.test(command) &&
          command.split(" ").includes("--reporter=json")) this.pending.add(id);
      else this.incomplete = true;
    }
    if (kind !== "tool.completed" || !this.pending.delete(id)) return;
    const verified = vitestResult(payload.result, payload.status);
    if (!verified) { this.incomplete = true; return; }
    for (const field of ["passed", "failed", "skipped", "suites"] as const) this.verification[field] += verified[field];
  }

  async finish(): Promise<TurnReport> {
    const verification = { ...this.verification };
    if (verification.suites) {
      verification.status = verification.failed ? "failed" : verification.skipped || this.incomplete || this.pending.size ? "partial" : "passed";
    }
    const files: Change[] = [];
    const before = this.before;
    const after = before && this.root && await snapshot(this.root);
    if (!before || !after || after.identity !== before.identity) return { coverage: "unavailable", files, verification };
    let partial = before.limited || after.limited;
    for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
      if (before.ignored.has(path) || after.ignored.has(path)) { partial = true; continue; }
      const previous = before.files.get(path), current = after.files.get(path);
      if (previous === current || (!current && after.limited) || (!previous && before.limited)) continue;
      if (files.length === maxChanges) { partial = true; break; }
      files.push({ path, kind: !current ? "deleted" : !previous ? "added" : "modified" });
    }
    return { coverage: partial ? "partial" : "workspace", files, verification };
  }
}
