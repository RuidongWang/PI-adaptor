import { AgentDriver, textFromToolResult, type AgentEvent, type AgentTurnHandle, type AgentTurnRequest } from "../agent/driver.js";
import { applyUpdate, beginPersistent, fitsUsage, parsePersistent, parseUpdate, persistentBudget, terminalState, type PersistentState } from "../persistent/state.js";
import { parseTurnBudget, type TurnBudget, type TurnProgress } from "../agent/turn-progress.js";
import type { HostConfig } from "../config.js";
import { HostError } from "../errors.js";
import type { ProjectWriters } from "../workspace/delivery.js";
import type { HostEvent } from "../events/journal.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExtensionSnapshotStore } from "../extensions/snapshot-store.js";
import type { ExtensionSnapshot } from "../extensions/types.js";
import type { BlobStore } from "../media/blob-store.js";
import type { MetaStore, SessionMeta } from "../meta/store.js";
import type { NativeSessionCatalog } from "../pi/session-catalog.js";
import type { ProviderStore } from "../providers/store.js";
import type { SkillRegistry } from "../skills/registry.js";
import { sha256, uuid } from "../util/id.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import {
  HISTORY_TEXT_CHUNK_BYTES,
  HISTORY_TEXT_PREVIEW_BYTES,
  LIVE_EVENT_PAYLOAD_BYTES,
  SNAPSHOT_ACTIVE_ITEMS_BYTES,
  SNAPSHOT_QUEUE_TEXT_BYTES,
  projectContent,
  textPreview
} from "./history-projector.js";
import { obj, str } from "./request-params.js";
import { ACTIVE_TURN_STATUSES, terminalEvent, TurnStore, type TerminalStatus, type TurnRecord } from "./turn-store.js";
import type { RequestProof } from "./host-state.js";
import type { TaskDelivery } from "./task-delivery.js";
import type { SessionAccess } from "./session-access.js";

const APPROVAL_INLINE_BYTES = 4 * 1024;
const MAX_APPROVAL_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_APPROVAL_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_SESSION_APPROVALS = 16;
const MAX_QUEUED_TURNS_PER_SESSION = 20;
const MAX_QUEUED_TURNS_TOTAL = 200;
const MAX_QUEUED_TEXT_BYTES_TOTAL = 8 * 1024 * 1024;
const MAX_STEERING_TEXT_BYTES = 16 * 1024;
const MAX_STEERING_MESSAGES_PER_TURN = 16;

type SessionActivity = {
  status: "idle" | "running" | "waiting_approval" | "waiting_input" | "queued";
  activeTurnId: string | null;
};

export type LiveItem = {
  itemId: string;
  itemType: string;
  kind: string;
  role?: string | undefined;
  text: string;
  toolName?: string | undefined;
  status: string;
};

export type TurnState = Omit<TurnRecord, "eventPending"> & {
  stopRequested?: boolean;
  handle?: AgentTurnHandle;
  steeringMessages?: number;
  deadline?: NodeJS.Timeout;
};

export type PendingApproval = {
  expiresAt: number;
  retryDenial: (status: "denied" | "superseded") => void;
  taskRevision: number;
  grantKey: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  input: unknown;
  fullInput?: Buffer;
  inputDigest?: string;
  revision: number;
  resolve: (allowed: boolean) => void;
};

export type QueuedTurnStart = {
  turnId: string;
  text: string;
  attachmentCount: number;
  run: () => Promise<void>;
};

export type TurnProvider = Awaited<ReturnType<ProviderStore["list"]>>[number];

function checkPersistentModels(state: PersistentState, provider: TurnProvider | undefined, modelId: string | null | undefined) {
  const { plannerModelId, reviewModelId, nativeReasoning } = state.options;
  if (!provider || !modelId || [modelId, plannerModelId, reviewModelId].some(id => id && !provider.models.some(model => model.id === id))) {
    throw new HostError("PROVIDER_NOT_CONFIGURED", "Select available models from the same provider for persistent mode");
  }
  if (nativeReasoning && (provider.protocol !== "openai-responses" || modelId !== "gpt-6.3-astra")) {
    throw new HostError("CAPABILITY_UNAVAILABLE", "Native persistent reasoning requires GPT-6.3 Astra on Responses");
  }
}

function providerCredentialScope(provider: TurnProvider | undefined): string | undefined {
  if (!provider) return undefined;
  return JSON.stringify([provider.id, provider.baseUrl, provider.protocol, provider.authKind]);
}

export function transientApiKey(params: Record<string, unknown>): string | undefined {
  const value = params.apiKey;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new HostError("INVALID_ARGUMENT", "apiKey must be a non-empty string", { field: "apiKey" });
  }
  if (value.length > 16_384 || /[\r\n]/.test(value)) {
    throw new HostError("INVALID_ARGUMENT", "apiKey must be at most 16384 characters without CR/LF", {
      field: "apiKey"
    });
  }
  return value;
}

export type TurnCoordinatorDeps = {
  writers: ProjectWriters;
  config: HostConfig;
  meta: MetaStore;
  catalog: NativeSessionCatalog;
  blobs: BlobStore;
  providers: ProviderStore;
  skills: SkillRegistry;
  extensions: ExtensionRegistry;
  extensionSnapshots: ExtensionSnapshotStore;
  turnStore: TurnStore;
  recordUsage: (turn: TurnRecord) => void;
  delivery: TaskDelivery;
  driver: AgentDriver;
  sessionLocks: KeyedMutex;
  hasTransition: (kind: string, sessionId: string, turnId: string) => boolean;
  confirmTerminal: (turnId: string) => void;
  getHostId: () => string;
  isShuttingDown: () => boolean;
  trackWork: <T>(work: Promise<T>) => Promise<T>;
  emit: (scope: "host" | "session", kind: string, payload: Record<string, unknown>, extra?: Partial<HostEvent>) => Promise<HostEvent>;
  sessions: SessionAccess;
  registry: TurnRegistry;
};

/** The coordinator owns mutations. Delivery receives only the read-only TurnSource view. */
export class TurnRegistry {
  readonly turns = new Map<string, TurnState>();
  readonly pendingApprovals = new Map<string, PendingApproval>();
}

export class TurnCoordinator {
  private readonly executingDrivers = new Map<string, string>();
  private readonly admittedTurns = new Map<string, string>();
  private readonly settlements = new Map<string, { status: TerminalStatus; reason?: string; error?: unknown; settledAt: string; timer: NodeJS.Timeout | undefined }>();
  private readonly turns: TurnRegistry["turns"];
  private readonly turnEventChains = new Map<string, Promise<void>>();
  private readonly liveItems = new Map<string, Map<string, LiveItem>>();
  private readonly queuedStarts = new Map<string, QueuedTurnStart[]>();
  private readonly pendingApprovals: TurnRegistry["pendingApprovals"];
  private readonly draining = new Set<string>();
  private readonly editing = new Map<string, { revision: number; proof: RequestProof }>();
  private readonly turnStopLocks = new KeyedMutex();
  private readonly allowedSessionTools = new Map<string, Set<string>>();
  private approvalRevision = 0;

  constructor(private readonly deps: TurnCoordinatorDeps) {
    this.turns = deps.registry.turns;
    this.pendingApprovals = deps.registry.pendingApprovals;
  }

  seedRecoveredTurns(records: TurnRecord[]): void {
    for (const record of records) {
      this.turns.set(record.id, this.toRecord(record));
    }
  }

  async publishPendingTerminal(turn: TurnState, error?: unknown): Promise<void> {
    // The durable pending record is retried after a failed write or a restart.
    const kind = terminalEvent(turn.status);
    if (!kind) throw new HostError("INTERNAL", "Cannot emit a terminal event without a confirmed outcome");
    this.deps.recordUsage(turn);
    if (!this.deps.hasTransition(kind, turn.sessionId, turn.id)) {
      await this.deps.emit("session", kind, { turn: this.publicTurn(turn), ...(error ? { error } : {}) }, { sessionId: turn.sessionId, turnId: turn.id });
    }
    for (const id of await this.deps.turnStore.upsert({ ...this.toRecord(turn), eventPending: false })) this.forgetTurn(id);
    this.deps.confirmTerminal(turn.id);
  }

  async shutdown(): Promise<void> {
    for (const entry of this.settlements.values()) clearTimeout(entry.timer);
    const active = [...this.turns.values()].filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
    await Promise.allSettled(active.map((turn) => this.stopTurn(turn.id, "interrupted")));
    for (const turnId of this.executingDrivers.values()) {
      const turn = this.turns.get(turnId);
      if (turn) await this.deps.sessionLocks.run(turn.sessionId, () => this.settleApprovalsForTurn(turnId));
      const handle = this.turns.get(turnId)?.handle;
      if (handle) this.deps.trackWork(handle.abort());
    }
  }

  activeTurnIdFor(sessionId: string): string | null {
    return this.executingDrivers.get(sessionId) ?? this.admittedTurns.get(sessionId) ?? null;
  }

  sessionActivity(sessionId: string): SessionActivity {
    const activeId = this.activeTurnIdFor(sessionId);
    const turn = activeId ? this.turns.get(activeId) : undefined;
    if (turn && ACTIVE_TURN_STATUSES.has(turn.status) && turn.status !== "queued") {
      const waitingApproval = [...this.pendingApprovals.values()].some(pending => pending.turnId === turn.id);
      return {
        status: waitingApproval ? "waiting_approval" : turn.status === "waiting_input" ? "waiting_input" : "running",
        activeTurnId: turn.id
      };
    }
    return { status: this.queuedStarts.get(sessionId)?.length ? "queued" : "idle", activeTurnId: null };
  }

  private async publishActivity(sessionId: string, before?: SessionActivity): Promise<void> {
    const current = this.sessionActivity(sessionId);
    if (before?.status === current.status && before.activeTurnId === current.activeTurnId) return;
    try { await this.deps.emit("host", "session.activity.changed", current, { sessionId }); }
    catch { console.warn("Could not publish session activity"); }
  }

  sessionBusy(sessionId: string): boolean {
    return this.activeTurnIdFor(sessionId) !== null || (this.queuedStarts.get(sessionId)?.length ?? 0) > 0;
  }

  clearSessionQueue(sessionId: string): void {
    this.queuedStarts.delete(sessionId);
  }

  activeSnapshot(turnId: string | null) {
    const turn = turnId ? this.turns.get(turnId) : undefined;
    return { turn: turn ? this.publicTurn(turn) : null, items: turn ? this.activeItemPreviews(turn.id) : [] };
  }

  private publicTurn(turn: TurnState): Record<string, unknown> {
    const { submittingDevice, ...record } = this.toRecord(turn);
    return { ...record, settledReason: turn.settledReason ?? null };
  }

  private forgetTurn(id: string) {
    this.turns.delete(id);
    this.deps.delivery.remove(id);
  }

  clearToolGrants(sessionId: string) {
    this.allowedSessionTools.delete(sessionId);
  }

  forgetSession(sessionId: string) {
    this.clearToolGrants(sessionId);
    for (const turn of this.turns.values()) if (turn.sessionId === sessionId) this.forgetTurn(turn.id);
  }

  lastTurn(sessionId: string) {
    const turn = Array.from(this.turns.values()).findLast(candidate => candidate.sessionId === sessionId &&
      candidate.settledAt && candidate.status !== "canceled" && (candidate.progress || candidate.compact || candidate.budget));
    return turn ? this.publicTurn(turn) : undefined;
  }

  private activeItemPreviews(turnId: string) {
    const previews = [];
    let bytes = 2;
    for (const item of [...(this.liveItems.get(turnId)?.values() ?? [])].reverse()) {
      const preview = {
        id: item.itemId,
        itemType: item.itemType,
        kind: item.kind,
        role: item.role ?? null,
        text: textPreview(item.text, HISTORY_TEXT_PREVIEW_BYTES),
        status: item.status,
        turnId,
        toolName: item.toolName ?? null
      };
      const size = Buffer.byteLength(JSON.stringify(preview), "utf8") + 1;
      if (bytes + size > SNAPSHOT_ACTIVE_ITEMS_BYTES) continue;
      previews.push(preview);
      bytes += size;
    }
    return previews.reverse();
  }

  queuedTurnSnapshots(sessionId: string) {
    return (this.queuedStarts.get(sessionId) ?? []).flatMap((entry) => {
      const turn = this.turns.get(entry.turnId);
      if (!turn) return [];
      return [
        {
          ...this.publicTurn(turn),
          text: textPreview(entry.text, SNAPSHOT_QUEUE_TEXT_BYTES),
          attachmentCount: entry.attachmentCount
        }
      ];
    });
  }

  pendingApprovalSnapshots(sessionId: string) {
    return [...this.pendingApprovals.entries()]
      .filter(([, pending]) => pending.sessionId === sessionId)
      .map(([id, pending]) => this.approvalProjection(id, pending));
  }

  async sessionProvider(session: SessionMeta): Promise<TurnProvider | undefined> {
    return session.providerId
      ? (await this.deps.providers.list()).find((entry) => entry.id === session.providerId)
      : undefined;
  }

  assertProviderKey(provider: TurnProvider | undefined, apiKey: string | undefined, rawBinding: unknown): void {
    if (rawBinding !== undefined) {
      const binding = obj(rawBinding);
      const providerId = str(binding.providerId, "providerBinding.providerId");
      const baseUrl = str(binding.baseUrl, "providerBinding.baseUrl");
      if (provider?.id !== providerId || provider.baseUrl !== baseUrl) {
        throw new HostError("CONFLICT", "Model service or endpoint changed. Review its settings and retry.", {
          field: "providerBinding"
        });
      }
    }
    if (provider?.authKind !== "api_key") return;
    if (!apiKey) {
      throw new HostError("PROVIDER_SECRET_MISSING", "apiKey is required for this provider", { field: "apiKey" });
    }
    if (rawBinding === undefined) {
      throw new HostError("INVALID_ARGUMENT", "An API key requires a provider binding. Update the client and retry.", {
        field: "providerBinding"
      });
    }
  }

  async startTurn(params: Record<string, unknown>, compact = false, submittingDevice?: string, proof?: RequestProof) {
    if (this.deps.isShuttingDown()) throw new HostError("CAPABILITY_UNAVAILABLE", "host is shutting down");
    const sessionId = str(params.sessionId, "sessionId");
    const start = parsePersistent(params.persistent);
    if (start && compact) throw new HostError("INVALID_ARGUMENT", "Cannot combine compaction with persistent execution");
    if (start && !this.deps.driver.supportsPersistent) throw new HostError("CAPABILITY_UNAVAILABLE", "Persistent mode unavailable");
    const requestedLimits = parseTurnBudget(params.budget, !!start);
    if ((compact || requestedLimits || start) && !this.deps.driver.supportsTurnControls) {
      throw new HostError("CAPABILITY_UNAVAILABLE", "driver does not support turn controls");
    }
    if (compact && (params.input !== undefined || params.admission !== undefined)) {
      throw new HostError("INVALID_ARGUMENT", "manual compaction is an idle session operation");
    }
    const input = compact ? {} : obj(params.input);
    const text = typeof input.text === "string" ? input.text : "";
    const attachments = Array.isArray(input.attachments)
      ? input.attachments.filter((value): value is string => typeof value === "string")
      : [];
    if (!compact && !text && attachments.length === 0) throw new HostError("INVALID_ARGUMENT", "message is empty");
    if (attachments.length > 10) throw new HostError("ATTACHMENT_INVALID", "too many images");
    const admission = params.admission === "queue" ? "queue" : "reject_if_busy";
    const apiKey = transientApiKey(params);

    const plan = await this.deps.sessionLocks.run(sessionId, async () => {
      const session = await this.deps.sessions.require(sessionId);
      if (session.mode === "plan") throw new HostError("CAPABILITY_UNAVAILABLE", "Select Agent mode before starting a turn");
      if (session.readOnlyReason) throw new HostError("SESSION_READ_ONLY", session.readOnlyReason);
      const provider = await this.sessionProvider(session);
      if (compact) {
        if (this.sessionBusy(sessionId)) throw new HostError("SESSION_BUSY", "compaction requires an idle session");
        if (!session.nativePath) throw new HostError("INVALID_ARGUMENT", "no session history to compact");
        if (!provider || !provider.models.some(model => model.id === session.modelId)) {
          throw new HostError("PROVIDER_NOT_CONFIGURED", "configure a model before compacting");
        }
        if (params.providerId !== provider.id || params.modelId !== session.modelId) {
          throw new HostError("CONFLICT", "session model changed");
        }
      }
      this.assertProviderKey(provider, apiKey, params.providerBinding);
      if (this.deps.isShuttingDown()) throw new HostError("CAPABILITY_UNAVAILABLE", "host is shutting down");
      const previousActivity = this.sessionActivity(sessionId);
      let limits = requestedLimits;
      let persistent: PersistentState | undefined;
      if (start) {
        const previous = start.resumeTurnId ? this.getTurn(start.resumeTurnId) : undefined;
        if (previous) {
          if (previous.sessionId !== sessionId) throw new HostError("NOT_FOUND", "Checkpoint unavailable");
          if (!previous.persistent || !previous.settledAt || !["paused", "blocked", "budget_exhausted", "uncertain", "needs_input"].includes(previous.persistent.phase) ||
              [...this.turns.values()].some(turn => turn.persistent?.previousTurnId === previous.id)) {
            throw new HostError("CONFLICT", "Checkpoint already resumed or no longer resumable");
          }
          if (this.sessionBusy(sessionId)) throw new HostError("SESSION_BUSY", "Resume requires an idle session");
        }
        persistent = beginPersistent(start, text, previous?.persistent);
        if (previous?.persistent) {
          persistent.original ??= { goal: previous.persistent.goal, options: previous.persistent.options, budget: previous.persistent.budgetOverrides ?? previous.budget ?? {} };
          limits ??= persistent.resumeBudget;
          delete persistent.resumeBudget;
        }
        persistent.budgetOverrides = limits ?? {};
        checkPersistentModels(persistent, provider, session.modelId);
      }
      const budget = start ? persistentBudget(limits) : limits;
      const checkpoint = persistent ? { persistent, implicitTokenLimit: limits?.maxTokens === undefined } : {};
      if (this.sessionBusy(sessionId)) {
        if (admission === "reject_if_busy") {
          throw new HostError("SESSION_BUSY", "session already has a running or queued turn");
        }
        const queue = this.queuedStarts.get(sessionId) ?? [];
        const queuedBytes = [...this.queuedStarts.values()]
          .flat()
          .reduce((total, entry) => total + Buffer.byteLength(entry.text, "utf8"), 0);
        const queuedCount = [...this.queuedStarts.values()].reduce((total, entries) => total + entries.length, 0);
        if (
          queue.length >= MAX_QUEUED_TURNS_PER_SESSION ||
          queuedCount >= MAX_QUEUED_TURNS_TOTAL ||
          queuedBytes + Buffer.byteLength(text, "utf8") > MAX_QUEUED_TEXT_BYTES_TOTAL
        ) {
          throw new HostError("QUEUE_FULL", "queued turn limit reached; retry after the queue drains");
        }
        const queuedId = uuid();
        const queued: TurnState = {
          id: queuedId,
          ...(submittingDevice ? { submittingDevice } : {}),
          ...(budget ? { budget } : {}),
          ...checkpoint,
          sessionId,
          status: "queued",
          createdAt: new Date().toISOString(),
          settledAt: null
        };
        const keyScope = providerCredentialScope(provider);
        this.turns.set(queuedId, queued);
        queue.push({
          turnId: queuedId,
          text,
          attachmentCount: attachments.length,
          run: async () => {
            const fresh = await this.deps.sessions.require(sessionId);
            if (fresh.mode === "plan") throw new HostError("CAPABILITY_UNAVAILABLE", "Select Agent mode before starting a turn");
            if (fresh.readOnlyReason) throw new HostError("SESSION_READ_ONLY", fresh.readOnlyReason);
            const currentProvider = await this.sessionProvider(fresh);
            if (apiKey && providerCredentialScope(currentProvider) !== keyScope) {
              throw new HostError("CONFLICT", "Model service changed while queued. Review the service and resend.", {
                field: "providerId"
              });
            }
            this.assertProviderKey(currentProvider, apiKey, params.providerBinding);
            await this.launchTurn(fresh, queuedId, queued.persistent?.goal ?? text, attachments, currentProvider, apiKey);
          }
        });
        this.queuedStarts.set(sessionId, queue);
        try {
          await this.persistTurnBeforeStart(queued, proof);
        } catch (error) {
          this.turns.delete(queuedId);
          this.removeQueuedStart(sessionId, queuedId);
          throw error;
        }
        await this.publishActivity(sessionId, previousActivity);
        return { kind: "queued" as const, turn: queued };
      }
      const turnId = uuid();
      const placeholder: TurnState = {
        id: turnId,
        ...(submittingDevice ? { submittingDevice } : {}),
        ...(budget ? { budget } : {}),
        ...checkpoint,
        ...(compact ? { compact } : {}),
        sessionId,
        status: "running",
        createdAt: new Date().toISOString(),
        settledAt: null
      };
      this.turns.set(turnId, placeholder);
      this.admittedTurns.set(sessionId, turnId);
      await this.publishActivity(sessionId, previousActivity);
      return { kind: "running" as const, turnId, session, provider };
    });

    if (plan.kind === "queued") {
      return { turn: this.publicTurn(plan.turn) };
    }

    try {
      const turn = await this.launchTurn(plan.session, plan.turnId, text, attachments, plan.provider, apiKey, proof);
      return { turn: this.publicTurn(turn) };
    } catch (error) {
      if (error instanceof HostError && error.code === "SESSION_READ_ONLY") {
        await this.deps.sessionLocks
          .run(sessionId, async () => {
            await this.deps.sessions.updateWriteState(await this.deps.sessions.require(sessionId), error.message);
          })
          .catch(() => undefined);
      }
      if (!this.turns.get(plan.turnId)?.stopRequested) {
        await this.settleTurn(plan.turnId, "failed", "turn_start_failed").catch(() => undefined);
      }
      void this.drainQueue(sessionId);
      throw error;
    }
  }

  async updatePersistent(params: Record<string, unknown>, proof?: RequestProof) {
    const sessionId = str(params.sessionId, "sessionId");
    const turnId = str(params.turnId, "turnId");
    const revision = obj(params.context).expectedRevision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw new HostError("INVALID_ARGUMENT", "context.expectedRevision is required");
    }
    const changes = obj(params.changes);
    // Serialize with pause, cancellation, and deadline expiry. Worker checkpoints
    // themselves use the session lock, so await delivery outside that lock.
    return this.turnStopLocks.run(turnId, async () => {
      const { turn, delivery } = await this.deps.sessionLocks.run(sessionId, async () => {
        const session = await this.deps.sessions.require(sessionId);
        const turn = this.getTurn(turnId);
        if (turn.sessionId !== sessionId) throw new HostError("NOT_FOUND", "Task unavailable");
        if (session.readOnlyReason) throw new HostError("SESSION_READ_ONLY", session.readOnlyReason);
        const state = turn.persistent;
        if (!state || this.deps.isShuttingDown() || this.settlements.has(turnId) || this.editing.has(turnId) || (state.revision ?? 0) !== revision) {
          throw new HostError("CONFLICT", "Task changed or no longer editable");
        }
        const running = !turn.settledAt && turn.status !== "queued";
        if (turn.settledAt && (!["paused", "blocked", "budget_exhausted", "uncertain", "needs_input"].includes(state.phase) ||
            [...this.turns.values()].some(other => other.persistent?.previousTurnId === turnId))) {
          throw new HostError("CONFLICT", "Checkpoint is no longer editable");
        }
        const update = parseUpdate(state, turn.budget ?? {}, changes, running);
        checkPersistentModels({ ...state, options: update.options }, await this.sessionProvider(session), session.modelId);
        if (running) {
          if (turn.stopRequested || !turn.handle?.updatePersistent) throw new HostError("CONFLICT", "Task is not accepting changes");
          if (update.budget && !fitsUsage(update.budget, turn.progress, Date.now() - Date.parse(turn.startedAt!), update.budgetOverrides?.maxTokens === undefined)) {
            throw new HostError("INVALID_ARGUMENT", "New limits must exceed existing usage", { field: "budget" });
          }
          // Keep the slot until a durable checkpoint, definitive refusal, or termination.
          // A missing IPC reply does not prove that the worker rejected this edit.
          if (proof) this.editing.set(turnId, { revision: update.revision, proof });
          const handle = turn.handle;
          return { turn, delivery: Promise.resolve().then(() => handle.updatePersistent!(update)).catch(() => undefined) };
        }
        const persistent = structuredClone(state);
        applyUpdate(persistent, update);
        const candidate = { ...turn, persistent };
        const queued = this.queuedStarts.get(sessionId)?.find(entry => entry.turnId === turnId);
        if (queued) {
          const total = [...this.queuedStarts.values()].flat().reduce((bytes, entry) =>
            bytes + Buffer.byteLength(entry === queued ? update.goal : entry.text), 0);
          if (total > MAX_QUEUED_TEXT_BYTES_TOTAL) throw new HostError("QUEUE_FULL", "Queue text limit reached");
          if (update.budget) {
            candidate.budget = update.budget;
            candidate.implicitTokenLimit = update.budgetOverrides?.maxTokens === undefined;
          }
        } else if (!turn.settledAt) throw new HostError("CONFLICT", "Task left the queue");
        await this.saveTurn(candidate, proof);
        Object.assign(turn, candidate);
        if (queued) queued.text = update.goal;
        await this.deps.emit("session", "agent.progress", { turn: this.publicTurn(turn) }, { sessionId, turnId });
        return { turn, delivery: undefined };
      });
      if (delivery) {
        const accepted = await delivery;
        if (accepted === false) {
          this.editing.delete(turnId);
          throw new HostError("CONFLICT", "Task ended or the requested settings are no longer available");
        }
        // The driver posts the edited checkpoint before acknowledging it.
        await this.turnEventChains.get(turnId);
        if (turn.persistent?.revision !== revision + 1 || this.editing.has(turnId)) {
          throw new HostError("INTERNAL", "Task update unconfirmed. Reload before retrying");
        }
      }
      return { turn: this.publicTurn(turn) };
    });
  }

  async steerTurn(params: Record<string, unknown>) {
    if (!this.deps.driver.supportsSteering) throw new HostError("CAPABILITY_UNAVAILABLE", "turn steering is unavailable");
    const sessionId = str(params.sessionId, "sessionId");
    const turnId = str(params.turnId, "turnId");
    const text = str(params.text, "text");
    const event = params.event === undefined ? undefined : str(params.event, "event");
    if (event !== undefined && (!event.trim() || event.length > 480)) throw new HostError("INVALID_ARGUMENT", "Invalid event name");
    if (!text.trim() || Buffer.byteLength(text, "utf8") > MAX_STEERING_TEXT_BYTES) {
      throw new HostError("INVALID_ARGUMENT", "steering text must be nonempty and at most 16 KiB", { field: "text" });
    }
    const { turn, delivery } = await this.deps.sessionLocks.run(sessionId, async () => {
      const session = await this.deps.sessions.require(sessionId);
      const turn = this.getTurn(turnId);
      if (turn.sessionId !== sessionId) throw new HostError("NOT_FOUND", "turn not found in this session");
      if (session.readOnlyReason) throw new HostError("SESSION_READ_ONLY", session.readOnlyReason);
      if (turn.compact || this.sessionActivity(sessionId).activeTurnId !== turnId || turn.stopRequested || this.settlements.has(turnId) || !turn.handle?.steer) {
        throw new HostError("CONFLICT", "turn is no longer accepting steering");
      }
      if (event && (turn.persistent?.phase !== "waiting_event" || turn.persistent.event !== event)) {
        throw new HostError("CONFLICT", "No matching event wait on this turn");
      }
      if ((turn.steeringMessages ?? 0) >= MAX_STEERING_MESSAGES_PER_TURN) {
        throw new HostError("RATE_LIMITED", "steering limit reached for this turn");
      }
      turn.steeringMessages = (turn.steeringMessages ?? 0) + 1;
      // Initiate delivery before releasing the turn check, but never hold the
      // session lock while the worker might need to ask for tool approval.
      return { turn, delivery: turn.handle.steer(text, event).catch(() => undefined) };
    });
    const accepted = await delivery;
    if (accepted === undefined) {
      // Ambiguous delivery must leave the idempotency reservation pending.
      throw new HostError("INTERNAL", "steering acknowledgement unavailable; check the current turn before retrying");
    }
    if (!accepted) {
      turn.steeringMessages = (turn.steeringMessages ?? 1) - 1;
      throw new HostError("CONFLICT", "turn has not started or has already finished");
    }
    return { turnId, accepted: true };
  }

  private getTurn(turnId: string): TurnState {
    const turn = this.turns.get(turnId);
    if (!turn) throw new HostError("NOT_FOUND", "turn not found");
    return turn;
  }

  stopTurn(turnId: string, status: "interrupted" | "canceled", pause = false) {
    return this.turnStopLocks.run(turnId, () => this.stopTurnOnce(turnId, status, pause));
  }

  readApproval(params: Record<string, unknown>, deviceRole: string) {
    if (deviceRole !== "owner") throw new HostError("FORBIDDEN", "approval requires owner");
    const pending = this.pendingApprovals.get(str(params.approvalId, "approvalId"));
    if (!pending?.fullInput || pending.sessionId !== str(params.sessionId, "sessionId")) {
      throw new HostError("NOT_FOUND", "approval input is no longer available");
    }
    if (params.revision !== pending.revision) throw new HostError("APPROVAL_STALE", "approval revision does not match");
    const offset = params.offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= pending.fullInput.length) {
      throw new HostError("INVALID_ARGUMENT", "approval input offset is out of range");
    }
    return {
      dataBase64: pending.fullInput.subarray(offset, offset + HISTORY_TEXT_CHUNK_BYTES).toString("base64"),
      totalBytes: pending.fullInput.length
    };
  }

  async respondApproval(params: Record<string, unknown>, deviceRole: string) {
    const approvalId = str(params.approvalId, "approvalId");
    if (deviceRole !== "owner") throw new HostError("FORBIDDEN", "approval requires owner");
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return { resolved: true, alreadyResolved: true, effectivePermissionMode: "ask" };
    return this.turnStopLocks.run(pending.turnId, () =>
      this.deps.sessionLocks.run(pending.sessionId, () => this.respondApprovalLocked(approvalId, pending, params)));
  }

  private async respondApprovalLocked(approvalId: string, pending: PendingApproval, params: Record<string, unknown>) {
    if (this.pendingApprovals.get(approvalId) !== pending) return { resolved: true, alreadyResolved: true, effectivePermissionMode: "ask" };
    if (Date.now() >= pending.expiresAt) {
      await this.finishApproval(approvalId, pending, "expired");
      throw new HostError("APPROVAL_EXPIRED", "approval expired");
    }
    const turn = this.turns.get(pending.turnId);
    if (this.deps.isShuttingDown() || !turn || !ACTIVE_TURN_STATUSES.has(turn.status) || turn.stopRequested) throw new HostError("APPROVAL_STALE", "turn is stopping");
    if (this.editing.has(turn.id)) throw new HostError("CONFLICT", "Task update unconfirmed. Reload before approving");
    if (pending.taskRevision !== (turn.persistent?.taskRevision ?? 0)) throw new HostError("APPROVAL_STALE", "task was edited");
    const expectedRevision =
      typeof params.expectedRevision === "number"
        ? params.expectedRevision
        : typeof (params.context as { expectedRevision?: unknown } | undefined)?.expectedRevision === "number"
          ? (params.context as { expectedRevision: number }).expectedRevision
          : undefined;
    if (expectedRevision !== undefined && expectedRevision !== pending.revision) {
      throw new HostError("APPROVAL_STALE", "approval revision does not match");
    }
    const decision = str(params.decision, "decision");
    if (!["allow-once", "allow-session", "deny"].includes(decision)) throw new HostError("INVALID_ARGUMENT", "unsupported tool approval decision");
    const allowed = decision !== "deny";
    if (allowed && pending.fullInput && (expectedRevision !== pending.revision || params.inputDigest !== pending.inputDigest)) {
      throw new HostError("INVALID_ARGUMENT", "review the full approval input before allowing this request");
    }
    await this.finishApproval(approvalId, pending, allowed ? "allowed" : "denied", decision === "allow-session");
    return { resolved: true, alreadyResolved: false, effectivePermissionMode: "ask" };
  }

  private async finishApproval(approvalId: string, pending: PendingApproval, status: "expired" | "denied" | "allowed" | "superseded", remember = false) {
    await this.deps.emit("session", "approval.resolved", { approvalId, status },
      { sessionId: pending.sessionId, turnId: pending.turnId, revision: pending.revision });
    if (remember) {
      const tools = this.allowedSessionTools.get(pending.sessionId) ?? new Set<string>();
      tools.add(pending.grantKey);
      this.allowedSessionTools.set(pending.sessionId, tools);
    }
    const before = this.sessionActivity(pending.sessionId);
    this.pendingApprovals.delete(approvalId);
    pending.resolve(status === "allowed");
    await this.publishActivity(pending.sessionId, before);
  }

  private removeQueuedStart(sessionId: string, turnId: string): void {
    const queue = this.queuedStarts.get(sessionId);
    if (!queue) return;
    const remaining = queue.filter((entry) => entry.turnId !== turnId);
    if (remaining.length === 0) this.queuedStarts.delete(sessionId);
    else this.queuedStarts.set(sessionId, remaining);
  }

  private async persistTurnBeforeStart(turn: TurnState, proof?: RequestProof): Promise<void> {
    try {
      await this.saveTurn(turn, proof);
    } catch {
      throw new HostError(
        "CAPABILITY_UNAVAILABLE",
        "Unable to save the turn before starting. Retry when Host storage is available."
      );
    }
  }

  private toRecord(turn: TurnState): TurnRecord {
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      createdAt: turn.createdAt,
      settledAt: turn.settledAt,
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.submittingDevice ? { submittingDevice: turn.submittingDevice } : {}),
      ...(turn.persistent ? { persistent: turn.persistent } : {}),
      ...(turn.budget ? { budget: turn.budget } : {}),
      ...(turn.compact ? { compact: true } : {}),
      ...(turn.progress ? { progress: turn.progress } : {}),
      ...(turn.settledReason ? { settledReason: turn.settledReason } : {})
    };
  }

  private async saveTurn(turn: TurnState, proof?: RequestProof): Promise<void> {
    const checkpoint = proof ? { proof, result: { turn: this.publicTurn(turn) } } : undefined;
    for (const id of await this.deps.turnStore.upsert(this.toRecord(turn), checkpoint)) this.forgetTurn(id);
  }

  private scheduleDeadline(turn: TurnState) {
    clearTimeout(turn.deadline);
    delete turn.deadline;
    if (!turn.budget?.maxSeconds || !turn.startedAt) return;
    const remaining = Date.parse(turn.startedAt) + turn.budget.maxSeconds * 1000 - Date.now();
    const timer = setTimeout(() => {
      void this.deps.trackWork(this.turnStopLocks.run(turn.id, async () => {
        if (turn.deadline === timer) await this.stopTurnOnce(turn.id, "failed");
      })).catch(() => console.warn("Unable to settle expired turn"));
    }, Math.max(0, remaining));
    turn.deadline = timer;
    timer.unref();
  }

  private async launchTurn(
    session: SessionMeta,
    turnId: string,
    text: string,
    attachmentIds: string[],
    provider: TurnProvider | undefined,
    apiKey?: string,
    proof?: RequestProof
  ): Promise<TurnState> {
    const turn = this.getTurn(turnId);
    if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return turn;
    if (turn.persistent) checkPersistentModels(turn.persistent, provider, session.modelId);
    const skills = this.deps.driver.appendsPrompt ? await this.deps.skills.activeSkills() : undefined;
    const images = [];
    for (const id of attachmentIds) {
      const { dataBase64, mimeType } = await this.deps.blobs.readForTurn(id, session.id);
      images.push({ type: "image", data: dataBase64, mimeType });
    }
    const nativePath = await this.deps.sessionLocks.run(session.id, async () => {
      if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return;
      await this.persistTurnBeforeStart(turn, proof);
      if (turn.stopRequested) return;
      let path = (await this.deps.sessions.require(session.id)).nativePath;
      if (!path) {
        const matches = (await this.deps.catalog.scan()).filter(item => item.id === session.id);
        path = await this.deps.catalog.uniquePath(session.id, matches) ??
          await this.deps.catalog.createFile(session.projectPath, this.deps.config.sessionRoots[0]!, session.id, new Date(session.createdAt));
        await this.deps.meta.updateSession(session.id, { nativePath: path });
      }
      if (!turn.stopRequested && !this.deps.driver.appendsPrompt && text) {
        await this.deps.catalog.appendUserMessage(path, text, Date.now(), session.id);
      }
      return path;
    });
    if (!nativePath || turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return turn;

    let exited = false;
    const request: AgentTurnRequest = {
      turnId,
      sessionId: session.id,
      cwd: session.projectPath,
      sessionDir: this.deps.config.sessionRoots[0]!,
      sessionFile: nativePath,
      ...(turn.persistent ? { persistent: structuredClone(turn.persistent), implicitTokenLimit: !!turn.implicitTokenLimit } : {}),
      ...(turn.budget ? { budget: { ...turn.budget } } : {}),
      ...(turn.compact ? { compact: true } : {}),
      allowedHttpProviderOrigins: this.deps.config.allowedHttpProviderOrigins,
      ...(skills ? { skills } : {}),
      provider: provider
        ? {
            id: provider.id,
            name: provider.name,
            baseUrl: provider.baseUrl,
            apiKey: provider.authKind === "api_key" ? (apiKey ?? null) : null,
            authKind: provider.authKind,
            protocol: provider.protocol,
            models: provider.models
          }
        : undefined,
      modelId: session.modelId ?? undefined,
      thinkingLevel: session.thinkingLevel ?? undefined,
      text,
      images: images as never,
      onSessionReadOnly: async (reason) => {
        await this.deps.sessionLocks
          .run(session.id, async () => {
            await this.deps.sessions.updateWriteState(await this.deps.sessions.require(session.id), reason);
          })
          .catch(() => undefined);
      },
      requestApproval: async (toolName: string, toolInput: unknown, taskRevision?: number) => {
        const revision = taskRevision ?? turn.persistent?.taskRevision ?? 0;
        if (this.editing.has(turnId) || revision !== (turn.persistent?.taskRevision ?? 0)) await this.turnEventChains.get(turnId);
        return this.requestApproval(session, turnId, toolName, toolInput, revision);
      },
      onEvent: (event) => {
        if (exited || this.executingDrivers.get(session.id) !== turnId) return;
        const prev = this.turnEventChains.get(turnId) ?? Promise.resolve();
        const next = prev
          .then(async () => {
            if (this.executingDrivers.get(session.id) !== turnId) return;
            await this.handleAgentEvent(session.id, turnId, event);
          })
          .catch((err) => {
            console.error(`handleAgentEvent failed for turn ${turnId}:`, err);
          });
        this.turnEventChains.set(turnId, next);
      }
    };

    const extensionConfig = this.deps.extensions.config;
    if (extensionConfig.enabled || extensionConfig.entries.length > 0) {
      request.extensions = {
        registry: this.deps.extensions,
        hostId: this.deps.getHostId(),
        publish: (snapshot) => (exited ? Promise.resolve() : this.publishExtensionSnapshot(session.id, turnId, snapshot))
      };
    }
    // A driver can publish its initial extension snapshot from inside start().
    await this.deps.delivery.begin(turn, session);
    if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return turn;
    const leaveProject = await this.deps.writers.enter(session.projectPath, false);
    if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) { leaveProject(); return turn; }
    turn.startedAt = new Date().toISOString();
    this.executingDrivers.set(session.id, turnId);
    let handle: AgentTurnHandle;
    try {
      handle = this.deps.driver.start(request);
    } catch (error) {
      leaveProject();
      this.executingDrivers.delete(session.id);
      this.turnEventChains.delete(turnId);
      throw error;
    }
    turn.handle = handle;
    this.scheduleDeadline(turn);
    const settled = this.deps.trackWork(
      handle
        .wait()
        .then(
          () => false,
          () => true
        )
        .then(async (failed) => {
          clearTimeout(turn.deadline);
          delete turn.deadline;
          exited = true;
          await (this.turnEventChains.get(turn.id) ?? Promise.resolve());
          this.turnEventChains.delete(turn.id);
          const current = this.turns.get(turn.id);
          if (current && ACTIVE_TURN_STATUSES.has(current.status) && !current.stopRequested) {
            await this.handleAgentEvent(session.id, turn.id, {
              kind: failed || current.persistent ? "turn.failed" : "turn.completed",
              payload: failed ? { error: "Agent turn failed; sensitive error details withheld" } : {}
            });
          }
        })
        .finally(() => {
          leaveProject();
          clearTimeout(turn.deadline);
          delete turn.deadline;
          delete turn.handle;
          if (this.executingDrivers.get(session.id) === turn.id) this.executingDrivers.delete(session.id);
          if (!turn.stopRequested) void this.drainQueue(session.id);
        })
    );
    await Promise.race([settled, this.deps.sessionLocks.run(session.id, async () => undefined)]);
    if (exited) await settled;
    return turn;
  }

  private async settleTurn(
    turnId: string,
    status: TerminalStatus,
    settledReason?: string,
    fromDriver = false,
    error?: unknown
  ): Promise<boolean> {
    const turn = this.turns.get(turnId);
    if (!turn) return false;
    return this.deps.sessionLocks.run(turn.sessionId, async () => {
      if (!ACTIVE_TURN_STATUSES.has(turn.status) || (fromDriver && turn.stopRequested)) return false;
      const pending = this.settlements.get(turnId) ?? { status, ...(settledReason ? { reason: settledReason } : {}), error, settledAt: new Date().toISOString(), timer: undefined };
      this.settlements.set(turnId, pending);
      const candidate = { ...turn, status: pending.status, settledAt: pending.settledAt, ...(pending.reason ? { settledReason: pending.reason } : {}) };
      if (turn.persistent) candidate.persistent = terminalState(turn.persistent, pending.status, pending.reason);
      try {
        for (const id of await this.deps.turnStore.upsert({ ...this.toRecord(candidate), eventPending: true })) this.forgetTurn(id);
        await this.publishPendingTerminal(candidate, pending.error);
      } catch (failure) {
        if (!pending.timer && !this.deps.isShuttingDown()) {
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            if (!this.deps.isShuttingDown()) void this.deps.trackWork(this.settleTurn(turnId, pending.status).then(() => this.drainQueue(turn.sessionId))).catch(() => undefined);
          }, 1000);
          pending.timer.unref();
        }
        throw failure;
      }
      clearTimeout(pending.timer);
      this.settlements.delete(turnId);
      const before = this.sessionActivity(turn.sessionId);
      this.editing.delete(turnId);
      Object.assign(turn, this.toRecord(candidate));
      this.deps.delivery.settled(turn);
      this.removeQueuedStart(turn.sessionId, turnId);
      this.liveItems.delete(turnId);
      await this.settleApprovalsForTurn(turnId);
      if (this.admittedTurns.get(turn.sessionId) === turnId) this.admittedTurns.delete(turn.sessionId);
      await this.publishActivity(turn.sessionId, before);
      return true;
    });
  }

  private trackLiveItem(turnId: string, payload: Record<string, unknown>, tool = false): void {
    const itemId = typeof payload.itemId === "string" ? payload.itemId : undefined;
    if (!itemId) return;
    let items = this.liveItems.get(turnId);
    if (!items) {
      items = new Map();
      this.liveItems.set(turnId, items);
    }
    const existing = items.get(itemId);
    const delta = typeof payload.delta === "string" ? payload.delta : "";
    const toolName = typeof payload.toolName === "string" ? payload.toolName : existing?.toolName;
    items.set(itemId, {
      itemId,
      itemType: tool ? "tool" : ((payload.itemType as string | undefined) ?? existing?.itemType ?? "message"),
      kind: tool ? "tool" : ((payload.kind as string | undefined) ?? existing?.kind ?? "message"),
      role: existing?.role ?? (tool ? undefined : "assistant"),
      text: `${existing?.text ?? ""}${delta}`,
      status: "streaming",
      ...(toolName ? { toolName } : {})
    });
  }

  private removeLiveItem(turnId: string, payload: Record<string, unknown>): void {
    const itemId = typeof payload.itemId === "string" ? payload.itemId : undefined;
    if (!itemId) return;
    this.liveItems.get(turnId)?.delete(itemId);
  }

  private drainQueue(sessionId: string): Promise<void> {
    if (this.deps.isShuttingDown()) return Promise.resolve();
    return this.deps.trackWork(this.drainQueueOnce(sessionId));
  }

  private async drainQueueOnce(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    try {
      const next = await this.deps.sessionLocks.run(sessionId, async () => {
        if (this.deps.isShuttingDown() || this.activeTurnIdFor(sessionId)) return undefined;
        const queue = this.queuedStarts.get(sessionId);
        if (!queue || queue.length === 0) return undefined;
        if (this.settlements.has(queue[0]!.turnId)) return undefined;
        const before = this.sessionActivity(sessionId);
        const item = queue.shift()!;
        if (queue.length === 0) this.queuedStarts.delete(sessionId);
        const turn = this.turns.get(item.turnId);
        if (!turn || turn.status !== "queued") {
          await this.publishActivity(sessionId, before);
          return undefined;
        }
        turn.status = "running";
        this.admittedTurns.set(sessionId, turn.id);
        turn.stopRequested = false;
        await this.publishActivity(sessionId, before);
        return item;
      });
      if (!next) return;
      try {
        await next.run();
      } catch (error) {
        const queued = this.turns.get(next.turnId);
        if (queued && !queued.stopRequested && ACTIVE_TURN_STATUSES.has(queued.status)) {
          await this.settleTurn(next.turnId, "failed", "queue_start_failed", false, error instanceof HostError ? error.message : "Queued turn could not start.").catch(() => undefined);
        }
      }
    } finally {
      this.draining.delete(sessionId);
    }
    void this.drainQueue(sessionId);
  }

  private async requestApproval(
    session: SessionMeta,
    turnId: string,
    toolName: string,
    input: unknown,
    taskRevision = 0
  ): Promise<boolean> {
    const turn = this.turns.get(turnId);
    if (this.deps.isShuttingDown() || !turn || turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return false;
    const encoded = Buffer.from(JSON.stringify(input) ?? "null", "utf8");
    if (encoded.length > MAX_APPROVAL_INPUT_BYTES) return false;
    const approvalId = uuid();
    const revision = ++this.approvalRevision;
    const fullInput = encoded.length > APPROVAL_INLINE_BYTES ? encoded : undefined;
    return new Promise<boolean>((resolve) => {
      const lifetime = 24 * 60 * 60 * 1000;
      const deny = (status: "expired" | "denied" | "superseded") => {
        void this.deps.trackWork(this.deps.sessionLocks.run(session.id, async () => {
          if (this.pendingApprovals.get(approvalId) === pending) await this.finishApproval(approvalId, pending, status);
        })).catch(() => {
          if (this.pendingApprovals.get(approvalId) === pending) {
            resolve(false);
            clearTimeout(timer);
            timer = setTimeout(() => deny(status), 1000);
            timer.unref();
          }
        });
      };
      let timer = setTimeout(() => deny("expired"), lifetime);
      const pending: PendingApproval = {
        taskRevision,
        grantKey: JSON.stringify([toolName, sha256(encoded)]),
        retryDenial: status => {
          clearTimeout(timer);
          resolve(false);
          timer = setTimeout(() => deny(status), 1000);
          timer.unref();
        },
        expiresAt: Date.now() + lifetime,
        sessionId: session.id,
        turnId,
        toolName,
        input: fullInput ? { preview: textPreview(encoded.subarray(0, 1024).toString("utf8"), 512) } : input,
        ...(fullInput ? { fullInput, inputDigest: sha256(fullInput) } : {}),
        revision,
        resolve: (allowed) => {
          clearTimeout(timer);
          resolve(allowed);
        }
      };
      void this.deps.trackWork(this.deps.sessionLocks.run(session.id, async () => {
        const active = [...this.pendingApprovals.values()];
        if (this.deps.isShuttingDown() || turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)
            || this.editing.has(turnId) || taskRevision !== (turn.persistent?.taskRevision ?? 0)
            || Date.now() >= pending.expiresAt
            || active.filter(entry => entry.sessionId === session.id).length >= MAX_PENDING_SESSION_APPROVALS
            || (fullInput && active.reduce((bytes, entry) => bytes + (entry.fullInput?.length ?? 0), 0)
                + fullInput.length > MAX_PENDING_APPROVAL_BYTES)) {
          pending.resolve(false);
          return;
        }
        const current = await this.deps.sessions.require(session.id);
        if (current.permissionMode === "auto" || this.allowedSessionTools.get(session.id)?.has(pending.grantKey)) {
          pending.resolve(true);
          return;
        }
        const before = this.sessionActivity(session.id);
        this.pendingApprovals.set(approvalId, pending);
        try {
          await this.deps.emit("session", "approval.requested", { approval: this.approvalProjection(approvalId, pending) },
            { sessionId: session.id, turnId, revision });
        } catch {
          this.pendingApprovals.delete(approvalId);
          pending.resolve(false);
          return;
        }
        this.deps.delivery.approval(turn, approvalId, revision);
        await this.publishActivity(session.id, before);
      })).catch(() => pending.resolve(false));
    });
  }

  private approvalProjection(id: string, pending: PendingApproval) {
    return {
      id,
      revision: pending.revision,
      kind: "tool",
      title: textPreview(pending.toolName, 256),
      toolName: textPreview(pending.toolName, 256),
      input: pending.input,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      ...(pending.fullInput ? { inputByteLength: pending.fullInput.length } : {})
    };
  }

  private async settleApprovalsForTurn(turnId: string, status: "denied" | "superseded" = "denied"): Promise<void> {
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.turnId !== turnId) continue;
      try { await this.finishApproval(approvalId, pending, status); }
      catch (error) {
        pending.retryDenial(status);
        console.error("approval cancellation event failed:", error);
      }
    }
  }

  private publishExtensionSnapshot(sessionId: string, turnId: string, snapshot: ExtensionSnapshot): Promise<void> {
    if (this.executingDrivers.get(sessionId) !== turnId) return Promise.resolve();
    const previous = this.turnEventChains.get(turnId) ?? Promise.resolve();
    const next = previous.then(() =>
      this.deps.sessionLocks.run(sessionId, async () => {
        await this.deps.sessions.require(sessionId);
        const turn = this.turns.get(turnId);
        if (
          !turn ||
          this.executingDrivers.get(sessionId) !== turnId ||
          snapshot.turnId !== turnId ||
          snapshot.sessionId !== sessionId ||
          snapshot.hostId !== this.deps.getHostId()
        ) {
          return;
        }
        const saved = await this.deps.extensionSnapshots.put(snapshot);
        if (saved) await this.deps.emit("session", "session.extensions.updated", saved, { sessionId, turnId });
      })
    );
    this.turnEventChains.set(turnId, next.catch(() => undefined));
    return next;
  }

  private async handleAgentEvent(sessionId: string, turnId: string, event: AgentEvent) {
    let payload = event.payload;
    this.deps.delivery.observe(turnId, event.kind, payload);
    if (event.kind === "agent.progress" || event.kind === "turn.started") {
      await this.deps.sessionLocks.run(sessionId, async () => {
        const turn = this.getTurn(turnId);
        if (!ACTIVE_TURN_STATUSES.has(turn.status)) return;
        if (event.kind === "agent.progress") {
          const progress = payload.progress as TurnProgress;
          if (turn.persistent && payload.persistent) {
            // Task queries can read this object without taking the session lock.
            // Publish a checkpoint only once its journal entry is durable.
            const persistent = payload.persistent as PersistentState;
            const budget = (payload.budget as TurnBudget | undefined) ?? turn.budget;
            const edit = this.editing.get(turnId);
            const proof = edit && edit.revision === persistent.revision ? edit.proof : undefined;
            await this.saveTurn({ ...turn, progress, persistent, ...(budget ? { budget } : {}) }, proof);
            if (proof) this.editing.delete(turnId);
            const reschedule = turn.budget?.maxSeconds !== budget?.maxSeconds;
            if (budget) turn.budget = budget;
            if (reschedule && !turn.stopRequested) this.scheduleDeadline(turn);
            const edited = persistent.taskRevision !== turn.persistent.taskRevision;
            turn.persistent = persistent;
            if (edited) await this.settleApprovalsForTurn(turnId, "superseded");
          }
          turn.progress = progress;
        }
        if (turn.stopRequested) return;
        await this.deps.emit("session", event.kind, { turn: this.publicTurn(turn) }, { sessionId, turnId });
      });
      return;
    }
    if (event.kind === "item.delta") {
      if (typeof payload.delta === "string") payload = { ...payload, delta: textPreview(payload.delta, 32 * 1024) };
      this.trackLiveItem(turnId, payload);
    } else if (event.kind === "tool.started" || event.kind === "tool.updated") {
      if (event.kind === "tool.updated" && typeof payload.delta === "string") {
        payload = { ...payload, delta: textPreview(payload.delta, 32 * 1024) };
      } else if (Buffer.byteLength(JSON.stringify(payload)) > LIVE_EVENT_PAYLOAD_BYTES) {
        payload = {
          itemId: payload.itemId,
          toolName: payload.toolName,
          input: { omitted: "Tool input exceeds the live preview limit" }
        };
      }
      this.trackLiveItem(turnId, payload, true);
    } else if (event.kind === "item.completed") {
      const item = payload.item as
        | { id?: string; role?: string; text?: unknown; content?: unknown }
        | undefined;
      const rawContent = item?.content;
      const contentValue =
        rawContent && typeof rawContent === "object" && !Array.isArray(rawContent) && "content" in rawContent
          ? (rawContent as { content: unknown }).content
          : rawContent;
      if (item?.id && contentValue !== undefined) {
        const projected = await projectContent(
          sessionId,
          item.id,
          contentValue,
          item.role ?? "assistant",
          this.deps.blobs
        );
        const mergedContent =
          projected.attachments.length > 0 &&
          rawContent &&
          typeof rawContent === "object" &&
          !Array.isArray(rawContent)
            ? { ...(rawContent as Record<string, unknown>), content: projected.content }
            : rawContent;
        payload = {
          ...payload,
          item: {
            ...item,
            text: typeof item.text === "string" && item.text.length > 0 ? item.text : projected.text,
            attachments: projected.attachments,
            content: mergedContent
          }
        };
      }
      const completed = payload.item as Record<string, unknown> | undefined;
      if (completed && Buffer.byteLength(JSON.stringify(payload)) > LIVE_EVENT_PAYLOAD_BYTES) {
        const text = typeof completed.text === "string" ? completed.text : "";
        const length = Buffer.byteLength(text, "utf8");
        payload = {
          item: {
            id: item?.id,
            historyItemId: completed.historyItemId,
            itemType: completed.itemType,
            kind: completed.kind,
            role: item?.role,
            ...(completed.durationMs === undefined ? {} : { durationMs: completed.durationMs }),
            text: textPreview(text, HISTORY_TEXT_PREVIEW_BYTES),
            toolName: completed.toolName,
            status: completed.status,
            attachments: Array.isArray(completed.attachments) ? completed.attachments.slice(0, 10) : [],
            ...(completed.historyItemId && length > HISTORY_TEXT_PREVIEW_BYTES ? { textByteLength: length } : {})
          }
        };
      }
      if (item?.id) this.removeLiveItem(turnId, { itemId: item.id });
    } else if (event.kind === "tool.completed") {
      this.removeLiveItem(turnId, payload);
      const { historyItemId, ...completion } = payload;
      payload = completion;
      if (Buffer.byteLength(JSON.stringify(payload)) > LIVE_EVENT_PAYLOAD_BYTES) {
        const text = textFromToolResult(payload.result);
        const length = Buffer.byteLength(text, "utf8");
        payload = {
          itemId: payload.itemId,
          status: payload.status,
          ...(payload.durationMs === undefined ? {} : { durationMs: payload.durationMs }),
          result: {
            text: text ? textPreview(text, HISTORY_TEXT_PREVIEW_BYTES) : "Tool result exceeds the live preview limit",
            ...(length > HISTORY_TEXT_PREVIEW_BYTES ? { historyItemId, textByteLength: length } : {})
          }
        };
      }
    }
    if (event.kind === "turn.completed" || event.kind === "turn.failed") {
      const status = event.kind === "turn.completed" ? "completed" : "failed";
      const reason = typeof payload.settledReason === "string" ? payload.settledReason : undefined;
      await this.settleTurn(turnId, status, reason, true, payload.error);
      return;
    }
    await this.deps.sessionLocks.run(sessionId, () =>
      this.deps.emit("session", event.kind, payload, { sessionId, turnId })
    );
  }

  private async stopTurnOnce(turnId: string, status: "interrupted" | "canceled" | "failed", pause = false) {
    const turn = this.getTurn(turnId);
    if (pause && (!turn.persistent || turn.status === "queued")) throw new HostError("INVALID_ARGUMENT", "Only a running persistent turn can pause");
    if (!ACTIVE_TURN_STATUSES.has(turn.status) && turn.status !== "queued") {
      return { turn: this.publicTurn(turn) };
    }
    if (turn.status === "queued") {
      await this.settleTurn(turnId, "canceled");
      return { turn: this.publicTurn(turn) };
    }
    const stopping = await this.deps.sessionLocks.run(turn.sessionId, async () => {
      if (!ACTIVE_TURN_STATUSES.has(turn.status)) return undefined;
      turn.stopRequested = true;
      const handle = turn.handle;
      const aborted = handle?.abort().catch(() => undefined);
      await this.settleApprovalsForTurn(turnId);
      return { handle, aborted };
    });
    if (!stopping) return { turn: this.publicTurn(turn) };
    if (stopping.handle) {
      await stopping.aborted;
      await stopping.handle.wait().catch(() => undefined);
      await (this.turnEventChains.get(turnId) ?? Promise.resolve());
    }
    const queued = this.queuedStarts.get(turn.sessionId);
    if (status === "interrupted" && !pause && queued && queued.length > 0) {
      for (const entry of queued) {
        await this.settleTurn(entry.turnId, "canceled");
      }
    }
    const expired = status === "failed";
    const reason = expired ? "budget_time" : pause || (turn.persistent && this.deps.isShuttingDown()) ? "persistent_paused" : undefined;
    if (!(await this.settleTurn(turnId, status, reason, false,
      expired ? "Turn time budget exhausted" : undefined))) return { turn: this.publicTurn(turn) };
    void this.drainQueue(turn.sessionId);
    return { turn: this.publicTurn(turn) };
  }
}
