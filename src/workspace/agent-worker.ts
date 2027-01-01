import { fork } from "node:child_process";
import { writeSync } from "node:fs";
import type { Usage } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type AgentSessionEvent
} from "@earendil-works/pi-coding-agent";
import { HostError } from "../errors.js";
import { HOST_APPROVAL_PATH, hostApprovalExtension } from "../extensions/approval.js";
import { createProviderRuntime, publicAssistantMessage, runtimeConfig } from "../providers/runtime.js";
import type { ProviderModel } from "../providers/store.js";
import { redactText, type OperationalLogger } from "../util/logger.js";
import type { StepToolTrace } from "./state.js";
import { workspaceSearchTools } from "./search-tools.js";
import { summarizeToolInput, type WorkspaceToolName } from "./tool-guard.js";

const MAX_WORKER_STDERR_BYTES = 4 * 1024;
const MAX_WORKER_STDERR_PENDING_CHARS = 8 * 1024;
const DELTA_COALESCE_MS = 50;
const ABORT_KILL_GRACE_MS = 3_000;
const MAX_TOOL_TRACES = 24;

export type WorkspaceWorkerUsage = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">;

export type ActorToolEvent = {
  toolCallId: string;
  toolName: string;
  status: "running" | "completed" | "failed";
  inputSummary?: string;
  outputPreview?: string;
  durationMs?: number;
};

export type WorkspaceWorkerInput = {
  agentDir: string;
  cwd: string;
  privateRoots: readonly string[];
  provider: {
    id: string;
    name: string;
    baseUrl: string;
    protocol?: string | undefined;
    authKind: "api_key" | "none";
    apiKey: string;
    models: ProviderModel[];
  };
  modelId: string;
  thinkingLevel?: string | undefined;
  allowedHttpProviderOrigins: readonly string[];
  allowedTools: readonly WorkspaceToolName[];
  maxToolCalls: number;
  outputLimit: number;
  systemPrompt: string;
  prompt: string;
};

export type WorkspaceWorkerResult = {
  text: string;
  stopReason: string;
  usage: WorkspaceWorkerUsage;
  tools: StepToolTrace[];
};

export type WorkspaceWorkerCallbacks = {
  onDelta?: ((delta: string) => void) | undefined;
  onTool?: ((event: ActorToolEvent) => void) | undefined;
  reserveFollowup?: ((used: number) => Promise<boolean>) | undefined;
  onUsage?: (usage: WorkspaceWorkerUsage) => void;
  approveTool: (toolName: string, input: unknown) => Promise<boolean>;
};

export type WorkspaceWorkerRunner = (
  input: WorkspaceWorkerInput,
  callbacks: WorkspaceWorkerCallbacks,
  signal: AbortSignal
) => Promise<WorkspaceWorkerResult>;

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
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    writeSync(2, `[workspace-agent-worker] ${label}: ${redactText(message, 1024)}\n`);
  } catch {
    // Best-effort diagnostic only before exiting.
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(part => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join("");
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const record = result as { text?: unknown; content?: unknown };
  if (typeof record.text === "string") return record.text;
  return extractContentText(record.content);
}

type WorkerToHostMessage =
  | { id: number; method: "approve"; toolName: string; input: unknown }
  | { id: number; method: "reserve"; used: number }
  | { method: "usage"; usage: WorkspaceWorkerUsage }
  | { method: "delta"; delta: string }
  | { method: "tool"; tool: ActorToolEvent }
  | { method: "done"; result: WorkspaceWorkerResult }
  | { method: "failed"; code?: string; message: string; usage?: WorkspaceWorkerUsage };

type HostToWorkerMessage =
  | WorkspaceWorkerInput
  | { id: number; result?: boolean; failed?: boolean }
  | { abort: true };

const ENV_WHITELIST = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "DEVELOPER_DIR"
] as const;

export function runWorkspaceAgentWorker(
  input: WorkspaceWorkerInput,
  callbacks: WorkspaceWorkerCallbacks,
  signal: AbortSignal,
  logger?: Pick<OperationalLogger, "warn">
): Promise<WorkspaceWorkerResult> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Workspace agent worker aborted"));
  }

  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_WHITELIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  const worker = fork(new URL(import.meta.url), ["--workspace-agent-worker"], {
    env,
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    execArgv: import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : []
  });

  const stderrSink = new BoundedRedactedStderrSink();
  worker.stderr?.setEncoding("utf8");
  worker.stderr?.on("data", (chunk: string) => stderrSink.append(chunk));
  worker.stderr?.on("error", () => undefined);

  const terminate = () => {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill("SIGKILL");
    }
  };

  const post = (message: HostToWorkerMessage) => {
    if (!worker.connected) return;
    try {
      worker.send(message, error => {
        if (error) terminate();
      });
    } catch {
      terminate();
    }
  };

  let done = false;
  let result: WorkspaceWorkerResult | undefined;
  let workerFailure: { code?: string; message: string; usage?: WorkspaceWorkerUsage } | undefined;
  let abortTimer: NodeJS.Timeout | undefined;

  const onAbort = () => {
    if (done) return;
    post({ abort: true });
    abortTimer ??= setTimeout(terminate, ABORT_KILL_GRACE_MS);
    abortTimer.unref();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  return new Promise<WorkspaceWorkerResult>((resolve, reject) => {
    worker.on("error", () => terminate());
    worker.on("disconnect", terminate);

    worker.once("close", (exitCode, exitSignal) => {
      clearTimeout(abortTimer);
      signal.removeEventListener("abort", onAbort);
      if (done && result) {
        resolve(result);
        return;
      }
      if (signal.aborted) {
        reject(signal.reason ?? new Error("Workspace agent worker aborted"));
        return;
      }
      const stderr = stderrSink.flush();
      logger?.warn("workspace-agent-worker", "Workspace agent worker stopped before completion", {
        code: workerFailure?.code ?? "WORKSPACE_WORKER_EXIT",
        details: {
          exitCode,
          signal: exitSignal,
          ...(workerFailure?.message ? { reason: redactText(workerFailure.message, 256) } : {}),
          ...(stderr ? { stderr } : {})
        }
      });
      if (workerFailure?.code === "PROVIDER_NOT_CONFIGURED") {
        reject(new HostError("PROVIDER_NOT_CONFIGURED", workerFailure.message));
        return;
      }
      reject(new HostError("INTERNAL", workerFailure?.message || "Workspace agent worker stopped before completion"));
    });

    worker.on("message", async (message: WorkerToHostMessage) => {
      if (message.method === "done") {
        done = true;
        result = message.result;
        terminate();
        return;
      }
      if (message.method === "failed") {
        workerFailure = message;
        terminate();
        return;
      }
      if (message.method === "delta") {
        callbacks.onDelta?.(message.delta);
        return;
      }
      if (message.method === "tool") {
        callbacks.onTool?.(message.tool);
        return;
      }
      if (message.method === "usage") {
        callbacks.onUsage?.(message.usage);
        return;
      }
      if (message.method === "reserve" || message.method === "approve") {
        try {
          const allowed = message.method === "reserve"
            ? await (callbacks.reserveFollowup?.(message.used) ?? true)
            : await callbacks.approveTool(message.toolName, message.input);
          post({ id: message.id, result: allowed === true && !signal.aborted });
        } catch {
          post({ id: message.id, failed: true });
        }
      }
    });

    post(input);
  });
}

if (process.send && process.argv[2] === "--workspace-agent-worker") {
  process.once("uncaughtException", error => {
    reportWorkerCrash("uncaughtException", error);
    process.exit(1);
  });
  process.once("unhandledRejection", reason => {
    reportWorkerCrash("unhandledRejection", reason);
    process.exit(1);
  });
  process.once("disconnect", () => process.exit(1));
  process.once("message", (input: WorkspaceWorkerInput) => {
    void executeWorker(input).catch(error => {
      reportWorkerCrash("execute", error);
      process.exit(1);
    });
  });
}

async function executeWorker(input: WorkspaceWorkerInput): Promise<void> {
  const send = (message: WorkerToHostMessage) => {
    process.send?.(message, (error: Error | null) => {
      if (error) process.exit(1);
    });
  };

  let sequence = 0;
  const pendingApprovals = new Map<number, (reply: { result?: boolean; failed?: boolean }) => void>();
  const requestPermission = (request: { method: "approve"; toolName: string; input: unknown } |
    { method: "reserve"; used: number }): Promise<boolean> => {
    const id = ++sequence;
    return new Promise<boolean>((resolve) => {
      pendingApprovals.set(id, reply => {
        resolve(!reply.failed && reply.result === true);
      });
      send({ id, ...request });
    });
  };

  let aborted = false;
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let unsubscribe: (() => void) | undefined;

  const onHostMessage = (reply: HostToWorkerMessage) => {
    if ("abort" in reply && reply.abort) {
      aborted = true;
      for (const resolvePending of pendingApprovals.values()) {
        resolvePending({ result: false });
      }
      pendingApprovals.clear();
      void session?.abort();
      return;
    }
    if ("id" in reply && typeof reply.id === "number") {
      const handler = pendingApprovals.get(reply.id);
      if (handler) {
        pendingApprovals.delete(reply.id);
        handler(reply);
      }
    }
  };
  process.on("message", onHostMessage);

  let pendingDelta = "";
  let deltaTimer: NodeJS.Timeout | undefined;
  const flushDelta = () => {
    if (deltaTimer) {
      clearTimeout(deltaTimer);
      deltaTimer = undefined;
    }
    if (pendingDelta) {
      const chunk = pendingDelta;
      pendingDelta = "";
      send({ method: "delta", delta: chunk });
    }
  };

  const usage: WorkspaceWorkerUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const traces: StepToolTrace[] = [];
  const toolStarts = new Map<string, { name: string; inputSummary: string; startedAt: number }>();
  let lastAssistantText = "";
  let lastStopReason = "stop";
  let requestCount = 0;
  let runtime: Awaited<ReturnType<typeof createProviderRuntime>> | undefined;

  try {
    runtime = await createProviderRuntime(
      input.provider.id,
      runtimeConfig(input.provider, input.provider.models, "workspace"),
      input.provider.authKind === "api_key" ? input.provider.apiKey : "none",
      input.allowedHttpProviderOrigins,
      (_, stream) => (model, context, options) => stream(model, context, {
        ...options,
        maxRetries: 0,
        maxTokens: Math.min(input.outputLimit, model.maxTokens, options?.maxTokens ?? model.maxTokens),
        onPayload: async (payload, selected) => {
          if (aborted || requestCount > input.maxToolCalls) throw new Error("Workspace request limit reached");
          // The runner reserved the first request before starting the worker. Each
          // additional model turn must acquire a fresh slot after any live edits.
          if (requestCount++ > 0 && !await requestPermission({ method: "reserve", used: usage.totalTokens })) {
            throw new Error("Workspace request budget exhausted");
          }
          return options?.onPayload?.(payload, selected);
        }
      })
    );
    const model = runtime.getModel(input.provider.id, input.modelId);
    if (!model) {
      send({ method: "failed", code: "PROVIDER_NOT_CONFIGURED", message: "model is not configured" });
      return;
    }

    const thinkingLevel = input.thinkingLevel && input.thinkingLevel !== "" ? input.thinkingLevel : undefined;
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: "off",
      retry: { enabled: false },
      defaultProvider: input.provider.id,
      defaultModel: input.modelId,
      ...(thinkingLevel ? { defaultThinkingLevel: thinkingLevel as never } : {})
    });

    let approvalStarted = false;
    let internalFailure = false;
    let toolCallCount = 0;
    const allowedSet = new Set<string>(input.allowedTools);

    const resourceLoader = new DefaultResourceLoader({
      cwd: input.cwd,
      agentDir: input.agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => undefined,
      appendSystemPrompt: [input.systemPrompt],
      extensionFactories: [
        hostApprovalExtension(
          async (toolName, toolInput) => {
            if (aborted) return false;
            if (!allowedSet.has(toolName)) return false;
            if (toolCallCount >= input.maxToolCalls) return false;
            toolCallCount += 1;
            return await requestPermission({ method: "approve", toolName, input: toolInput });
          },
          () => {
            approvalStarted = true;
          },
          () => aborted
        )
      ]
    });

    await resourceLoader.reload();
    const loaded = resourceLoader.getExtensions();
    const approvalExt = loaded.extensions.find(ext => ext.path === HOST_APPROVAL_PATH);
    if (
      !approvalExt?.hidden ||
      approvalExt.handlers.get("tool_call")?.length !== 1 ||
      approvalExt.handlers.get("session_start")?.length !== 1 ||
      loaded.errors.some(err => err.path === HOST_APPROVAL_PATH)
    ) {
      throw new HostError("INTERNAL", "Host approval extension initialization failed");
    }

    const created = await createAgentSession({
      cwd: input.cwd,
      agentDir: input.agentDir,
      modelRuntime: runtime,
      model,
      ...(thinkingLevel ? { thinkingLevel: thinkingLevel as never } : {}),
      tools: [...input.allowedTools],
      customTools: (await workspaceSearchTools(input.cwd, input.privateRoots,
        path => requestPermission({ method: "approve", toolName: "ls", input: { path } }))).filter(tool => allowedSet.has(tool.name)),
      sessionManager: SessionManager.inMemory(input.cwd),
      settingsManager,
      resourceLoader
    });
    session = created.session;

    await session.bindExtensions({
      mode: "rpc",
      onError: error => {
        if (error.extensionPath === HOST_APPROVAL_PATH) internalFailure = true;
      },
      abortHandler: () => {
        aborted = true;
        void session?.abort();
      },
      shutdownHandler: () => {
        aborted = true;
        void session?.abort();
      }
    });

    if (internalFailure || !approvalStarted) {
      throw new HostError("INTERNAL", "Host approval extension startup failed");
    }
    if (aborted) return;

    unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update?.type === "text_delta" && typeof update.delta === "string" && update.delta.length > 0) {
          pendingDelta += update.delta;
          if (!deltaTimer) {
            deltaTimer = setTimeout(flushDelta, DELTA_COALESCE_MS);
            deltaTimer.unref();
          }
        }
      } else if (event.type === "tool_execution_start") {
        flushDelta();
        const inputSummary = summarizeToolInput(event.toolName, event.args);
        toolStarts.set(event.toolCallId, {
          name: event.toolName,
          inputSummary,
          startedAt: Date.now()
        });
        send({
          method: "tool",
          tool: {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: "running",
            inputSummary
          }
        });
      } else if (event.type === "tool_execution_end") {
        flushDelta();
        const start = toolStarts.get(event.toolCallId);
        toolStarts.delete(event.toolCallId);
        const durationMs =
          typeof event.durationMs === "number"
            ? event.durationMs
            : start
              ? Math.max(0, Date.now() - start.startedAt)
              : undefined;
        const rawOutput = extractToolResultText(event.result);
        const outputPreview = rawOutput ? redactText(rawOutput, 1023) : undefined;
        const status: "completed" | "failed" = event.isError ? "failed" : "completed";
        send({
          method: "tool",
          tool: {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status,
            ...(start?.inputSummary ? { inputSummary: start.inputSummary } : {}),
            ...(outputPreview ? { outputPreview } : {}),
            ...(durationMs !== undefined ? { durationMs } : {})
          }
        });
        if (traces.length < MAX_TOOL_TRACES) {
          traces.push({
            id: event.toolCallId,
            name: event.toolName,
            status,
            ...(start?.inputSummary ? { inputSummary: start.inputSummary } : {}),
            ...(outputPreview ? { outputPreview } : {}),
            ...(durationMs !== undefined ? { durationMs } : {})
          });
        }
      } else if (event.type === "message_end") {
        const msg = event.message;
        if (msg.role === "assistant") {
          const safe = publicAssistantMessage(msg);
          const u = safe.usage;
          if (u) {
            usage.input += u.input ?? 0;
            usage.output += u.output ?? 0;
            usage.cacheRead += u.cacheRead ?? 0;
            usage.cacheWrite += u.cacheWrite ?? 0;
            usage.totalTokens += u.totalTokens ?? 0;
            send({ method: "usage", usage: { ...usage } });
          }
          lastStopReason = safe.stopReason;
          lastAssistantText = extractContentText(safe.content);
        }
      }
    });

    await session.prompt(input.prompt, { expandPromptTemplates: false });
    flushDelta();
    if (aborted) return;

    send({
      method: "done",
      result: {
        text: lastAssistantText,
        stopReason: lastStopReason,
        usage,
        tools: traces
      }
    });
  } catch (error) {
    flushDelta();
    if (!aborted) {
      const code = error instanceof HostError ? error.code : undefined;
      const message = error instanceof Error ? error.message : "Workspace agent worker failed";
      send({
        method: "failed",
        ...(code ? { code } : {}),
        message: redactText(message, 512),
        usage
      });
    }
  } finally {
    flushDelta();
    process.off("message", onHostMessage);
    if (session) {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } catch {
        // Ignore shutdown diagnostic errors.
      }
      unsubscribe?.();
      try {
        session.dispose();
      } catch {
        // Ignore dispose errors.
      }
    }
    await runtime?.dispose().catch(() => undefined);
  }
}
