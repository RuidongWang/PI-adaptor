import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  createAgentSession,
  loadSkills,
  type ExtensionError,
  type AgentSessionEvent,
  type CompactionEntry
} from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { PersistentEngine } from "../persistent/engine.js";
import type { PersistentState } from "../persistent/state.js";
import { HostError } from "../errors.js";
import { providerApi } from "../providers/protocol.js";
import { createProviderRuntime, publicAssistantMessage } from "../providers/runtime.js";
import { messageText, openNativeSessionForWrite } from "../pi/session-catalog.js";
import { compactionItemFromEntry } from "../pi/session-item-projection.js";
import { uuid } from "../util/id.js";
import { TurnMonitor, type TurnBudget } from "./turn-progress.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import { HOST_APPROVAL_PATH, hostApprovalExtension } from "../extensions/approval.js";
import { addDiagnostic, boundSnapshot, diagnostic, type ExtensionSnapshot, type ExtensionDiagnostic } from "../extensions/types.js";

export type AgentEvent = {
  kind:
    | "turn.started"
    | "agent.progress"
    | "item.delta"
    | "item.completed"
    | "tool.started"
    | "tool.updated"
    | "tool.completed"
    | "turn.completed"
    | "turn.failed";
  payload: Record<string, unknown>;
};

export type AgentTurnRequest = {
  turnId: string;
  sessionId: string;
  cwd: string;
  sessionDir: string;
  sessionFile?: string | undefined;
  compact?: boolean;
  budget?: TurnBudget;
  persistent?: PersistentState;
  implicitTokenLimit?: boolean;
  allowedHttpProviderOrigins?: readonly string[];
  skills?: Array<{ name: string; filePath: string }>;
  provider?: {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string | null;
    authKind?: "api_key" | "none";
    /** Wire protocol selected by the client; unknown values fall back to OpenAI Chat Completions. */
    protocol?: string | undefined;
    models: Array<{
      id: string;
      displayName: string;
      contextWindow: number;
      maxTokens: number;
      thinkingLevels: string[];
      defaultThinkingLevel: string | null;
      supportsImages: boolean;
    }>;
  } | undefined;
  modelId?: string | undefined;
  thinkingLevel?: string | undefined;
  text: string;
  images: ImageContent[];
  requestApproval?: ((toolName: string, input: unknown) => Promise<boolean>) | undefined;
  onSessionReadOnly?(reason: string): Promise<void>;
  extensions?: { registry: Pick<ExtensionRegistry, "prepare" | "configRevision">; hostId: string; publish(snapshot: ExtensionSnapshot): Promise<void> };
  onEvent(event: AgentEvent): void;
};

export type AgentTurnHandle = {
  turnId: string;
  abort(): Promise<void>;
  wait(): Promise<void>;
  steer?(text: string, event?: string): Promise<boolean>;
};

export interface AgentDriver {
  readonly appendsPrompt: boolean;
  readonly supportsSteering?: boolean;
  readonly supportsTurnControls?: boolean;
  readonly supportsPersistent?: boolean;
  start(request: AgentTurnRequest): AgentTurnHandle;
}

export class DeterministicAgentDriver implements AgentDriver {
  readonly appendsPrompt = false;
  start(request: AgentTurnRequest): AgentTurnHandle {
    const turnId = request.turnId;
    let aborted = false;
    let resolveWait!: () => void;
    const waitPromise = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    queueMicrotask(() => {
      if (aborted) return;
      request.onEvent({ kind: "turn.started", payload: { turnId } });
      const itemId = uuid();
      request.onEvent({
        kind: "item.delta",
        payload: { itemId, itemType: "message", delta: `Echo: ${request.text}` }
      });
      request.onEvent({
        kind: "item.completed",
        payload: {
          item: {
            id: itemId,
            itemType: "message",
            kind: "message",
            role: "assistant",
            text: `Echo: ${request.text}`,
            content: { text: `Echo: ${request.text}` }
          }
        }
      });
      request.onEvent({ kind: "turn.completed", payload: { turnId } });
      resolveWait();
    });
    return {
      turnId,
      async abort() {
        aborted = true;
        resolveWait();
      },
      wait: () => waitPromise
    };
  }
}

function itemIdFor(message: unknown): string {
  const value = message as { id?: unknown };
  return typeof value?.id === "string" ? value.id : uuid();
}
function textFromMessage(message: unknown): string {
  return messageText((message as { content?: unknown })?.content);
}

/**
 * Pi 的 `tool_execution_update` 带的是 `AgentToolResult`（正文在 `content[].text`）。
 * 契约 §7.2 规定 `tool.updated` 的 `delta` 是**文本**；用 `String(object)` 会把
 * `[object Object]` 当成工具输出推给客户端，卡片正文因此全是噪声。
 */
export function textFromToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const record = result as { text?: unknown; content?: unknown };
  if (typeof record.text === "string") return record.text;
  return textFromMessage(record);
}

/**
 * Pi 的 `tool_execution_update.partialResult.content[].text` 是**累计快照**
 * （bash 工具每次 `output.snapshot()` 推全量），而契约 §7.2 的 `tool.updated`
 * 携带的是追加语义的 `delta`。这里把快照换算成新增后缀，客户端与服务端的
 * live item 才能直接拼接而不重复。
 */
export class ToolOutputDeltaTracker {
  private readonly emitted = new Map<string, string>();

  /** 本次该推送的增量；无新增时返回空串。 */
  accept(itemId: string, snapshot: string): string {
    const previous = this.emitted.get(itemId) ?? "";
    if (snapshot === previous) return "";
    this.emitted.set(itemId, snapshot);
    // 快照被重写（例如输出被截断成最后 N 行）时无法用追加表达：不推送，
    // 完整结果仍由 `tool.completed` 的 `result` 给出。
    if (!snapshot.startsWith(previous)) return "";
    return snapshot.slice(previous.length);
  }

  forget(itemId: string): void {
    this.emitted.delete(itemId);
  }
}

export class PiAgentDriver implements AgentDriver {
  readonly appendsPrompt = true;
  readonly supportsSteering = true;
  readonly supportsTurnControls = true;
  readonly supportsPersistent = true;
  constructor(private readonly agentDir: string) {}

  start(request: AgentTurnRequest): AgentTurnHandle {
    const turnId = request.turnId;
    const extensions = request.extensions;
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let aborted = false;
    let snapshot: ExtensionSnapshot | undefined;
    let extensionStage: ExtensionDiagnostic["stage"] = "load";
    let warningUpdates = 0;
    let internalFailure = false;
    let cleanupUnbound: (() => Promise<void>) | undefined;
    let approvalStarted = false;
    let unsubscribe: (() => void) | undefined;
    let terminalError = false;
    let compactionFailure: string | undefined;
    let persistent: PersistentEngine | undefined;
    const monitor = new TurnMonitor(request.budget, progress => {
      request.onEvent({ kind: "agent.progress", payload: { progress } });
    }, request.implicitTokenLimit);
    const checkpoint = () => request.onEvent({ kind: "agent.progress", payload: {
      progress: monitor.snapshot(), persistent: structuredClone(request.persistent)
    } });
    let failure: unknown;
    let publishChain = Promise.resolve();
    let publishFailure: unknown;
    const publish = () => {
      if (!snapshot || !extensions) return Promise.resolve();
      snapshot.revision += 1;
      const copy = boundSnapshot(snapshot);
      publishChain = publishChain.then(() => extensions.publish(copy)).catch(error => { publishFailure ??= error; });
      return publishChain;
    };
    const onExtensionError = (error: ExtensionError) => {
      if (error.extensionPath === HOST_APPROVAL_PATH) internalFailure = true;
      if (!snapshot) return;
      const entry = snapshot.entries.find(entry => selectedPaths.get(entry.id) === error.extensionPath);
      const changed = addDiagnostic(entry?.diagnostics ?? snapshot.diagnostics, diagnostic(extensionStage, "EXTENSION_HANDLER_ERROR", `Extension handler failed during ${extensionStage}; raw error details were withheld.`));
      if (changed && extensionStage === "runtime" && warningUpdates < 20) { warningUpdates += 1; void publish(); }
    };
    const selectedPaths = new Map<string, string>();
    const waitPromise = (async () => {
      try {
        if (!request.provider) throw new HostError("PROVIDER_NOT_CONFIGURED", "provider is required");
        if (!request.modelId) throw new HostError("PROVIDER_NOT_CONFIGURED", "model is required");
        if (request.provider.authKind !== "none" && !request.provider.apiKey) {
          throw new HostError("PROVIDER_SECRET_MISSING", "provider secret is missing");
        }
        const api = providerApi(request.provider.protocol);
        const runtime = await createProviderRuntime(request.provider.id, {
          name: request.provider.name,
          baseUrl: request.provider.baseUrl,
          api,
          models: request.provider.models.map((model) => ({
            id: model.id,
            name: model.displayName,
            api,
            input: model.supportsImages ? ["text", "image"] : ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            reasoning: model.thinkingLevels.length > 0
          }))
        }, request.provider.apiKey ?? "none", request.allowedHttpProviderOrigins);
        const model = runtime.getModel(request.provider.id, request.modelId);
        if (!model) throw new HostError("PROVIDER_NOT_CONFIGURED", "model is not configured");
        monitor.observe(runtime);
        if (request.persistent) {
          persistent = new PersistentEngine(request.persistent, runtime, request.provider.id, request.modelId,
            request.provider.models.find(candidate => candidate.id === request.modelId)?.thinkingLevels ?? [],
            monitor, request.budget ?? {}, checkpoint);
        }
        const settings = SettingsManager.inMemory({
          cacheWarming: "off",
          defaultProvider: request.provider.id,
          defaultModel: request.modelId,
          defaultThinkingLevel: request.thinkingLevel as never
        });
        if (extensions) {
          const { registry, hostId } = extensions;
          const prepared = await registry.prepare();
          for (const [id, path] of prepared.paths) selectedPaths.set(id, path);
          snapshot = { id: uuid(), hostId, sessionId: request.sessionId, turnId, configRevision: registry.configRevision, revision: 0, startedAt: new Date().toISOString(), completedAt: null, phase: "loading", entries: prepared.entries, diagnostics: [] };
          await publish();
          if (publishFailure) throw publishFailure;
        }
        if (aborted) throw new HostError("INTERNAL", "Turn canceled before extension loading");
        const skills = request.skills ?? [];
        const skillPaths = skills.map((skill) => skill.filePath);
        const indexedSkills = loadSkills({ cwd: request.cwd, agentDir: this.agentDir, skillPaths, includeDefaults: false });
        if (snapshot && indexedSkills.skills.length !== skills.length) {
          addDiagnostic(snapshot.diagnostics, diagnostic("load", "SKILL_SOURCE_UNAVAILABLE", "An installed skill could not be loaded.", "warning"));
        }
        const indexedNames = new Set([...skills, ...indexedSkills.skills].map((skill) => skill.name));
        const loader = new DefaultResourceLoader({
          cwd: request.cwd,
          agentDir: this.agentDir,
          settingsManager: settings,
          skillsOverride: (base) => ({
            skills: [...indexedSkills.skills, ...base.skills.filter((skill) => !indexedNames.has(skill.name))],
            diagnostics: [...indexedSkills.diagnostics, ...base.diagnostics]
          }),
          noExtensions: true,
          additionalExtensionPaths: [...selectedPaths.values()],
          extensionFactories: [hostApprovalExtension(async (name, input) => {
            if (aborted || monitor.stopped || request.compact || persistent?.isBlocked) return false;
            let approved = false;
            try {
              approved = await request.requestApproval?.(name, input) === true;
              return approved;
            } finally {
              if (!approved && !aborted) persistent?.denied(name);
            }
          }, () => { approvalStarted = true; }), ...(persistent ? [persistent.extension()] : [])]
        });
        cleanupUnbound = async () => {
          const result = loader.getExtensions();
          const runner = new ExtensionRunner(result.extensions, result.runtime, request.cwd, SessionManager.inMemory(request.cwd), new ModelRegistry(runtime));
          const removeErrorListener = runner.onError(onExtensionError);
          try { await runner.emit({ type: "session_shutdown", reason: "quit" }); }
          finally { removeErrorListener(); runner.invalidate(); }
        };
        await loader.reload();
        const loaded = loader.getExtensions();
        for (const entry of snapshot?.entries ?? []) {
          const path = selectedPaths.get(entry.id);
          if (!path) continue;
          const actual = loaded.extensions.find(extension => extension.resolvedPath === path || extension.path === path);
          if (actual) {
            entry.loadState = "loaded";
            entry.registeredTools = [...actual.tools.keys()];
            entry.registeredCommands = [...actual.commands.keys()];
          }
          for (const error of loaded.errors.filter(error => error.path === path)) {
            const conflict = /conflict|already registered|duplicate/i.test(error.error);
            addDiagnostic(entry.diagnostics, diagnostic("load", conflict ? "REGISTRATION_CONFLICT" : "EXTENSION_LOAD_FAILED", conflict ? "SDK reported a registration conflict for this entry." : "SDK could not load this entry; raw error details were withheld."));
          }
          for (const warning of (loaded.warnings ?? []).filter(warning => warning.path === path)) addDiagnostic(entry.diagnostics, diagnostic("load", "EXTENSION_LOAD_WARNING", "SDK reported a load warning for this entry.", "warning"));
          if (!actual && entry.diagnostics.length === 0) addDiagnostic(entry.diagnostics, diagnostic("load", "EXTENSION_LOAD_FAILED", "SDK did not return a loaded instance for this entry."));
        }
        const approval = loaded.extensions.find(extension => extension.path === HOST_APPROVAL_PATH);
        if (!approval?.hidden || approval.handlers.get("tool_call")?.length !== 1 || approval.handlers.get("session_start")?.length !== 1 || loaded.errors.some(error => error.path === HOST_APPROVAL_PATH)) throw new HostError("INTERNAL", "Host approval extension initialization failed");
        if (persistent && !loaded.extensions.some(entry => entry.path === "<inline:host-persistent>" && entry.handlers.has("agent_before_settle"))) {
          throw new HostError("INTERNAL", "Persistent extension initialization failed");
        }
        const manager = request.sessionFile
          ? await openNativeSessionForWrite(request.sessionFile, request.sessionId)
          : SessionManager.create(request.cwd, request.sessionDir, { id: request.sessionId });
        const completedMessages = new WeakMap<object, (entryId: string) => void>();
        const completedTools = new Map<string, AgentEvent>();
        const appendMessage = manager.appendMessage.bind(manager);
        manager.appendMessage = (message) => {
          let entryId: string;
          try {
            entryId = appendMessage(message.role === "assistant" ? publicAssistantMessage(message) : message);
          } catch (error) {
            failure = error;
            throw error;
          }
          if (message.role === "toolResult") {
            const tool = completedTools.get(message.toolCallId);
            completedTools.delete(message.toolCallId);
            if (tool) request.onEvent({ ...tool, payload: { ...tool.payload, historyItemId: entryId } });
          }
          // The SDK calls its listeners before appendMessage. Publish a completed
          // item only after the native write has passed verification.
          const completed = completedMessages.get(message);
          completedMessages.delete(message);
          completed?.(entryId);
          return entryId;
        };
        const created = await createAgentSession({
          cwd: request.cwd,
          agentDir: this.agentDir,
          modelRuntime: runtime,
          model,
          thinkingLevel: request.thinkingLevel as never,
          sessionManager: manager,
          settingsManager: settings,
          resourceLoader: loader
        });
        session = created.session;
        extensionStage = "startup";
        await session.bindExtensions({ mode: "rpc", onError: onExtensionError, abortHandler: () => { aborted = true; void session?.abort(); }, shutdownHandler: () => { aborted = true; void session?.abort(); } });
        if (internalFailure || !approvalStarted) throw new HostError("INTERNAL", "Host approval extension startup failed");
        if (snapshot) {
          const active = new Set(session.getActiveToolNames());
          const owners = new Map(session.getAllTools().map(tool => [tool.name, tool.sourceInfo.path]));
          for (const entry of snapshot.entries) {
            const actual = loaded.extensions.find(extension => extension.resolvedPath === selectedPaths.get(entry.id));
            if (actual) { entry.registeredTools = [...actual.tools.keys()]; entry.registeredCommands = [...actual.commands.keys()]; }
            entry.activeTools = entry.registeredTools.filter(name => active.has(name) && owners.get(name) === selectedPaths.get(entry.id));
          }
          snapshot.phase = "ready"; snapshot.completedAt = new Date().toISOString();
          await publish();
          if (publishFailure) throw publishFailure;
        }
        extensionStage = "runtime";
        if (aborted) { await session.abort(); return; }
        // Pi streams cumulative snapshots via `message_update`; the authoritative
        // incremental text lives in `assistantMessageEvent`. Keep one stable item
        // id for the whole message so clients can append deltas into one bubble.
        let streamItemId: string | null = null;
        const toolOutput = new ToolOutputDeltaTracker();
        const publishedCompactions = new Set<string>();
        const publishCompaction = (entry: CompactionEntry) => {
          if (publishedCompactions.has(entry.id)) return;
          publishedCompactions.add(entry.id);
          request.onEvent({
            kind: "item.completed",
            payload: { item: compactionItemFromEntry(entry) }
          });
        };
        unsubscribe = session.subscribe((event: AgentSessionEvent) => {
          monitor.event(event);
          const type = event.type;
          if (type === "message_start") {
            const { message } = event;
            const role = message.role;
            if (role === "assistant") {
              streamItemId = itemIdFor(message);
              request.onEvent({
                kind: "item.delta",
                payload: { itemId: streamItemId, itemType: "message", delta: "" }
              });
            } else {
              streamItemId = null;
            }
          } else if (type === "message_update") {
            const update = event.assistantMessageEvent;
            if (
              update?.type === "text_delta" &&
              typeof update.delta === "string" &&
              update.delta.length > 0
            ) {
              if (!streamItemId) streamItemId = uuid();
              request.onEvent({
                kind: "item.delta",
                payload: { itemId: streamItemId, itemType: "message", delta: update.delta }
              });
            }
          } else if (type === "message_end") {
            const original = event.message;
            const message = original.role === "assistant" ? publicAssistantMessage(original) : original;
            const role = message.role;
            if (message.role === "assistant") {
              terminalError = message.stopReason === "error" || message.stopReason === "aborted" || !!message.errorMessage;
            }
            if (role === "system") {
              streamItemId = null;
              return;
            }
            const id = streamItemId ?? itemIdFor(message);
            streamItemId = null;
            const complete = (entryId?: string) => request.onEvent({
              kind: "item.completed",
              payload: {
                item: {
                  id: message.role === "toolResult" ? message.toolCallId : id,
                  ...(entryId ? { historyItemId: entryId } : {}),
                  itemType: message.role === "toolResult" ? "tool" : "message",
                  kind: message.role === "toolResult" ? "tool" : "message",
                  role,
                  ...(message.role === "toolResult" ? { toolName: message.toolName, status: message.isError ? "failed" : "completed" } : {}),
                  ...(message.role === "toolResult" && message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
                  text: textFromMessage(message),
                  content: message,
                  attachments: []
                }
              }
            });
            if (role === "user" || role === "assistant" || role === "toolResult") {
              completedMessages.set(original, complete);
            } else {
              complete();
            }
          } else if (type === "tool_execution_start") {
            request.onEvent({
              kind: "tool.started",
              payload: {
                itemId: event.toolCallId,
                toolName: event.toolName,
                input: event.args ?? {}
              }
            });
          } else if (type === "tool_execution_update") {
            // Pi 推的是累计快照，契约要求追加增量：只发新增后缀（见 Tracker）。
            const itemId = event.toolCallId;
            const delta = toolOutput.accept(itemId, textFromToolResult(event.partialResult));
            if (delta) {
              request.onEvent({ kind: "tool.updated", payload: { itemId, delta } });
            }
          } else if (type === "tool_execution_end") {
            const itemId = event.toolCallId;
            toolOutput.forget(itemId);
            completedTools.set(itemId, {
              kind: "tool.completed",
              payload: {
                itemId,
                status: event.isError ? "failed" : "completed",
                ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
                result: event.result ?? {}
              }
            });
          } else if (type === "entry_appended") {
            if (event.entry.type === "compaction") publishCompaction(event.entry);
          } else if (type === "compaction_end") {
            if (event.result && !event.aborted) {
              const entry = session?.sessionManager.getBranch().findLast((candidate) => candidate.type === "compaction");
              if (entry?.type === "compaction") publishCompaction(entry);
            }
          } else if (type === "agent_settled") {
            // The prompt resolves after this callback. Terminal delivery waits for shutdown/dispose.
          }
        });
        request.onEvent({ kind: "turn.started", payload: { turnId } });
        monitor.start(session);
        if (request.compact) {
          try { await session.compact(); }
          catch (error) {
            compactionFailure = error instanceof Error && /^(Nothing to compact|Already compacted)/.test(error.message)
              ? "nothing_to_compact" : "compaction_failed";
            throw error;
          }
        } else {
          await persistent?.prepare();
          if (aborted || monitor.stopped) return;
          await session.prompt(request.text, { images: request.images, streamingBehavior: "followUp" });
        }
      } catch (error) {
        failure ??= error;
        if (snapshot?.phase === "loading") {
          snapshot.phase = "failed"; snapshot.completedAt = new Date().toISOString();
          addDiagnostic(snapshot.diagnostics, diagnostic(extensionStage, aborted ? "TURN_CANCELED" : "INITIALIZATION_FAILED", aborted ? "Turn was canceled during extension initialization." : "Extension runtime initialization failed; raw error details were withheld."));
          await publish();
        }
      } finally {
        extensionStage = "cleanup";
        if (session) {
          try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
          catch { if (snapshot) addDiagnostic(snapshot.diagnostics, diagnostic("cleanup", "EXTENSION_SHUTDOWN_FAILED", "Extension shutdown failed; raw error details were withheld.")); }
          finally {
            unsubscribe?.();
            try { session.dispose(); }
            catch { if (snapshot) addDiagnostic(snapshot.diagnostics, diagnostic("cleanup", "EXTENSION_DISPOSE_FAILED", "Extension disposal failed; raw error details were withheld.")); }
          }
        }
        if (!session && cleanupUnbound) {
          try { await cleanupUnbound(); }
          catch { if (snapshot) addDiagnostic(snapshot.diagnostics, diagnostic("cleanup", "EXTENSION_SHUTDOWN_FAILED", "Unbound extension shutdown failed; raw error details were withheld.")); }
        }
        if (snapshot) await publish();
        await publishChain;
        if (failure instanceof HostError && failure.code === "SESSION_READ_ONLY") {
          await request.onSessionReadOnly?.(failure.message);
        }
        // A failed auxiliary call has usage but no SDK turn_end event.
        if (persistent && (persistent.stopped || monitor.stopped)) checkpoint();
        if (!aborted) {
          if (failure || terminalError || publishFailure || monitor.stopped || persistent?.stopped) {
            const reason = failure instanceof HostError && failure.code === "SESSION_READ_ONLY"
              ? failure.message : "Agent turn failed; sensitive error details withheld";
            request.onEvent({ kind: "turn.failed", payload: { turnId, error: reason, settledReason: monitor.stopped ?? compactionFailure ?? persistent?.stopped } });
          } else {
            request.onEvent({ kind: "turn.completed", payload: { turnId } });
          }
        }
      }
    })();
    return {
      turnId,
      async abort() {
        aborted = true;
        persistent?.abort();
        await session?.abort();
        await waitPromise;
      },
      wait: () => waitPromise,
      async steer(text, event) {
        if (request.compact || monitor.stopped || aborted || extensionStage !== "runtime" || !session?.isStreaming) return false;
        if (persistent?.isBlocked) return false;
        if (event !== undefined) return persistent?.notify(event, text) ?? false;
        // Enqueue literal user text through Pi's public steering queue. The
        // higher-level input handler can expand commands and await extensions;
        // neither is needed for text on a specific, already running turn.
        persistent?.steer(text);
        session.agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
        return true;
      }
    };
  }
}
