import { fork } from "node:child_process";
import { writeSync } from "node:fs";
import { PiAgentDriver, type AgentDriver, type AgentEvent, type AgentTurnRequest } from "./driver.js";
import type { ExtensionSnapshot } from "../extensions/types.js";
import { redactText, redactValue, type OperationalLogger } from "../util/logger.js";

const MAX_WORKER_STDERR_BYTES = 4 * 1024;
const MAX_WORKER_STDERR_PENDING_CHARS = 8 * 1024;

class BoundedRedactedStderrSink {
  private readonly lines: string[] = [];
  private retainedBytes = 0;
  private pending = "";
  private truncated = false;

  append(chunk: string): void {
    if (this.retainedBytes >= MAX_WORKER_STDERR_BYTES) {
      this.truncated = true;
      return;
    }
    this.pending += chunk;
    while (this.pending.includes("\n")) {
      const idx = this.pending.indexOf("\n");
      const line = this.pending.slice(0, idx);
      this.pending = this.pending.slice(idx + 1);
      this.pushLine(line);
      if (this.retainedBytes >= MAX_WORKER_STDERR_BYTES) {
        this.pending = "";
        this.truncated = true;
        return;
      }
    }
    if (this.pending.length > MAX_WORKER_STDERR_PENDING_CHARS) {
      this.pushLine(this.pending.slice(0, MAX_WORKER_STDERR_PENDING_CHARS));
      this.pending = "";
      this.truncated = true;
    }
  }

  flush(): string {
    if (this.pending.length > 0 && this.retainedBytes < MAX_WORKER_STDERR_BYTES) {
      this.pushLine(this.pending);
    }
    this.pending = "";
    const combined = this.lines.join("\n").trim();
    if (!combined) return "";
    return this.truncated ? `${combined}\n[truncated]` : combined;
  }

  private pushLine(raw: string): void {
    const cleaned = redactText(raw.replace(/\r$/, ""), 1024);
    if (!cleaned) return;
    const remaining = MAX_WORKER_STDERR_BYTES - this.retainedBytes;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }
    const separatorBytes = this.lines.length > 0 ? 1 : 0;
    const budget = remaining - separatorBytes;
    if (budget <= 0) {
      this.truncated = true;
      return;
    }
    let slice = cleaned;
    if (Buffer.byteLength(slice, "utf8") > budget) {
      slice = Buffer.from(slice, "utf8").subarray(0, budget).toString("utf8");
      this.truncated = true;
    }
    this.lines.push(slice);
    this.retainedBytes += separatorBytes + Buffer.byteLength(slice, "utf8");
  }
}

function reportWorkerCrash(label: string, error: unknown): void {
  try {
    const message = error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
    const line = `[agent-worker] ${label}: ${redactText(message, 1024)}\n`;
    writeSync(2, line);
  } catch {
    // Best-effort diagnostic only before exiting.
  }
}

type Call =
  { method: "approve"; name: string; input: unknown; taskRevision: number | undefined } | { method: "prepare" } |
  { method: "publish"; snapshot: ExtensionSnapshot } | { method: "readOnly"; reason: string };
type Message = (Call & { id: number }) | { method: "event"; event: AgentEvent } | { method: "done" }
  | { method: "steerResult"; id: number; accepted: boolean }
  | { method: "warn"; component: string; message: string; code?: string; details?: Record<string, unknown> };
type Control = { text: string; event?: string } | { update: import("../persistent/state.js").PersistentUpdate };
type Reply = { id: number; result?: unknown; failed?: boolean } | { abort: true }
  | { command: Control; id: number; expiresAt: number };
type Input = { agentDir: string; request: Omit<AgentTurnRequest, "onEvent" | "onSessionReadOnly" | "extensions" | "requestApproval">; extensionIdentity?: { hostId: string; configRevision: string } };

export class WorkerAgentDriver implements AgentDriver {
  readonly appendsPrompt = true;
  readonly supportsSteering = true;
  readonly supportsTurnControls = true;
  readonly supportsPersistent = true;
  constructor(
    private readonly agentDir: string,
    private readonly logger?: OperationalLogger
  ) {}

  start(request: AgentTurnRequest) {
    const { onEvent, onSessionReadOnly, extensions, requestApproval, ...data } = request;
    const input: Input = { agentDir: this.agentDir, request: data, ...(extensions ? { extensionIdentity: {
      hostId: extensions.hostId, configRevision: extensions.registry.configRevision
    } } : {}) };
    // Keep tool execution, SDK globals and extension crashes out of the daemon.
    // No inherited debugging flags, credentials in argv or user-controlled NODE_OPTIONS.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "DEVELOPER_DIR"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const worker = fork(new URL(import.meta.url), ["--agent-worker"], {
      env, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
      execArgv: import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : []
    });
    const stderrSink = new BoundedRedactedStderrSink();
    worker.stderr?.setEncoding("utf8");
    worker.stderr?.on("data", (chunk: string) => stderrSink.append(chunk));
    worker.stderr?.on("error", () => undefined);
    const terminate = () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL"); };
    const post = (message: Input | Reply) => {
      if (!worker.connected) return;
      try { worker.send(message, error => { if (error) terminate(); }); }
      catch { terminate(); }
    };
    let done = false;
    let exited = false;
    let nextSteerId = 0;
    const steering = new Map<number, (accepted?: boolean) => void>();
    const lateRejections = new Map<number, () => void>();
    const closeSteering = () => {
      exited = true;
      lateRejections.clear();
      for (const finish of steering.values()) finish();
    };
    const wait = new Promise<void>((resolve, reject) => {
      worker.on("error", () => terminate());
      worker.on("disconnect", terminate);
      worker.once("close", (exitCode, signal) => {
        closeSteering();
        if (done) {
          resolve();
        } else {
          const stderr = stderrSink.flush();
          this.logger?.error("worker-driver", "Agent worker stopped before completion", {
            code: "WORKER_ABNORMAL_EXIT",
            details: {
              turnId: request.turnId,
              sessionId: request.sessionId,
              exitCode,
              signal,
              ...(stderr ? { stderr } : {})
            }
          });
          reject(new Error("Agent worker stopped before completion"));
        }
      });
      worker.on("message", async (message: Message) => {
        if (message.method === "done") { done = true; terminate(); return; }
        if (message.method === "event") { onEvent(message.event); return; }
        if (message.method === "warn") {
          this.logger?.warn(message.component, message.message, {
            ...(message.code ? { code: message.code } : {}),
            ...(message.details ? { details: message.details } : {})
          });
          return;
        }
        if (message.method === "steerResult") {
          const pendingSteer = steering.get(message.id);
          if (pendingSteer) {
            pendingSteer(message.accepted);
          } else {
            const onLateRejection = lateRejections.get(message.id);
            lateRejections.delete(message.id);
            if (!message.accepted) onLateRejection?.();
          }
          return;
        }
        try {
          const result = message.method === "approve" ? await requestApproval?.(message.name, message.input, message.taskRevision) === true
            : message.method === "prepare" ? await extensions!.registry.prepare()
            : message.method === "publish" ? await extensions!.publish(message.snapshot)
            : await onSessionReadOnly?.(message.reason);
          post({ id: message.id, result });
        } catch { post({ id: message.id, failed: true }); }
      });
    });
    post(input);
    const send = (command: Control, onLateRejection?: () => void) => {
      if (done || exited) return Promise.resolve(false);
      const id = ++nextSteerId;
      const timeout = 5_000;
      const expiresAt = Date.now() + timeout;
      return new Promise<boolean>((resolve, reject) => {
        const finish = (accepted?: boolean) => {
          clearTimeout(timer);
          steering.delete(id);
          if (accepted === undefined) {
            if (!done && !exited && onLateRejection) lateRejections.set(id, onLateRejection);
            reject(new Error("Steering acknowledgement unavailable"));
          } else {
            lateRejections.delete(id);
            resolve(accepted);
          }
        };
        const timer = setTimeout(finish, timeout);
        timer.unref();
        steering.set(id, finish);
        post({ id, command, expiresAt });
      });
    };
    return {
      turnId: request.turnId,
      wait: () => wait,
      abort: async () => {
        if (done || exited) return wait;
        const deadline = setTimeout(terminate, 5_000);
        deadline.unref();
        try { post({ abort: true }); await wait; }
        finally { clearTimeout(deadline); }
      },
      steer: (text: string, event?: string) => send({ text, ...(event ? { event } : {}) }),
      updatePersistent: (update: import("../persistent/state.js").PersistentUpdate, onLateRejection?: () => void) =>
        send({ update }, onLateRejection)
    };
  }
}

if (process.send && process.argv[2] === "--agent-worker") {
  process.once("uncaughtException", (error) => {
    reportWorkerCrash("uncaughtException", error);
    process.exit(1);
  });
  process.once("unhandledRejection", (reason) => {
    reportWorkerCrash("unhandledRejection", reason);
    process.exit(1);
  });
  process.once("disconnect", () => process.exit(1));
  process.once("message", (input: Input) => {
    void execute(input).catch((error) => {
      reportWorkerCrash("execute", error);
      process.exit(1);
    });
  });
}

async function execute(input: Input) {
  const send = (message: Message) => {
    process.send!(message, (error: Error | null) => { if (error) process.exit(1); });
  };
  let sequence = 0;
  const pending = new Map<number, (reply: { result?: unknown; failed?: boolean }) => void>();
  function call<Result>(message: Call): Promise<Result> {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, reply => reply.failed ? reject(new Error("Host callback failed")) : resolve(reply.result as Result));
      send({ id, ...message });
    });
  }
  const workerLogger: Pick<OperationalLogger, "warn"> = {
    warn(component, message, options) {
      const details = options?.details ? redactValue(options.details) as Record<string, unknown> : undefined;
      send({
        method: "warn",
        component,
        message,
        ...(options?.code ? { code: options.code } : {}),
        ...(details ? { details } : {})
      });
    }
  };
  const handle = new PiAgentDriver(input.agentDir, workerLogger).start({ ...input.request,
    onEvent: event => send({ method: "event", event }),
    onSessionReadOnly: reason => call({ method: "readOnly", reason }),
    requestApproval: (name, args, taskRevision) => call({ method: "approve", name, input: args, taskRevision }),
    ...(input.extensionIdentity ? { extensions: { hostId: input.extensionIdentity.hostId,
      registry: { configRevision: input.extensionIdentity.configRevision, prepare: () => call({ method: "prepare" }) },
      publish: snapshot => call({ method: "publish", snapshot }) } } : {})
  });
  process.on("message", async (reply: Reply) => {
    if ("abort" in reply) { void handle.abort(); return; }
    if ("command" in reply) {
      // A stalled worker must not enqueue an expired request after Host timed out.
      const command = reply.command;
      const accepted = Date.now() < reply.expiresAt && await ("update" in command
        ? handle.updatePersistent?.(command.update) : handle.steer?.(command.text, command.event)) === true;
      send({ method: "steerResult", id: reply.id, accepted } satisfies Message);
      return;
    }
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  await handle.wait();
  send({ method: "done" });
}
