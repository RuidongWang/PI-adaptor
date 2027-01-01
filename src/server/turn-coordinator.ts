import { AgentDriver, type AgentTurnHandle, type AgentTurnRequest } from "../agent/driver.js";
import { applyUpdate, beginPersistent, fitsUsage, parsePersistent, parseUpdate, persistentBudget, type PersistentState } from "../persistent/state.js";
import { parseTurnBudget } from "../agent/turn-progress.js";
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
import { uuid } from "../util/id.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import type { OperationalLogger } from "../util/logger.js";
import { ApprovalManager } from "./approval-manager.js";
import { obj, str } from "./request-params.js";
import { ACTIVE_TURN_STATUSES, TurnStore, type TurnRecord } from "./turn-store.js";
import type { RequestProof } from "./host-state.js";
import type { TaskDelivery } from "./task-delivery.js";
import type { SessionAccess } from "./session-access.js";
import { TurnEventProjector } from "./turn-event-projector.js";
import { TurnQueue } from "./turn-queue.js";
import { TurnSettlement } from "./turn-settlement.js";
import {
  TurnRegistry,
  checkPersistentModels,
  providerCredentialScope,
  publicTurn,
  toTurnRecord,
  transientApiKey,
  type LiveItem,
  type PendingApproval,
  type QueuedTurnStart,
  type SessionActivity,
  type TurnProvider,
  type TurnState
} from "./turn-types.js";

export {
  TurnRegistry,
  transientApiKey,
  type LiveItem,
  type PendingApproval,
  type QueuedTurnStart,
  type TurnProvider,
  type TurnState
};

const MAX_STEERING_TEXT_BYTES = 16 * 1024;
const MAX_STEERING_MESSAGES_PER_TURN = 16;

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
  logger?: OperationalLogger | undefined;
};

type PreloadedTurnAssets = {
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  skills: Array<{ name: string; filePath: string }> | undefined;
  persisted: boolean;
};

export class TurnCoordinator {
  private readonly executingDrivers = new Map<string, string>();
  private readonly admittedTurns = new Map<string, string>();
  private readonly turns: TurnRegistry["turns"];
  private readonly turnEventChains = new Map<string, Promise<void>>();
  private readonly pendingApprovals: TurnRegistry["pendingApprovals"];
  private readonly editing = new Map<string, { revision: number; proof: RequestProof }>();
  private readonly turnStopLocks = new KeyedMutex();
  private readonly approvals: ApprovalManager;
  private readonly queue: TurnQueue;
  private readonly projector: TurnEventProjector;
  private readonly settlement: TurnSettlement;

  constructor(private readonly deps: TurnCoordinatorDeps) {
    this.turns = deps.registry.turns;
    this.pendingApprovals = deps.registry.pendingApprovals;

    this.approvals = new ApprovalManager({
      pendingApprovals: this.pendingApprovals,
      turns: this.turns,
      sessionLocks: deps.sessionLocks,
      turnStopLocks: this.turnStopLocks,
      sessions: deps.sessions,
      delivery: deps.delivery,
      isShuttingDown: deps.isShuttingDown,
      isEditing: (turnId) => this.editing.has(turnId),
      trackWork: deps.trackWork,
      emit: deps.emit,
      sessionActivity: (sessionId) => this.sessionActivity(sessionId),
      publishActivity: (sessionId, before) => this.publishActivity(sessionId, before),
      logger: deps.logger
    });

    this.settlement = new TurnSettlement({
      turns: this.turns,
      admittedTurns: this.admittedTurns,
      turnStore: deps.turnStore,
      delivery: deps.delivery,
      sessionLocks: deps.sessionLocks,
      recordUsage: deps.recordUsage,
      hasTransition: deps.hasTransition,
      confirmTerminal: deps.confirmTerminal,
      isShuttingDown: deps.isShuttingDown,
      trackWork: deps.trackWork,
      emit: deps.emit,
      forgetTurn: (id) => this.forgetTurn(id),
      sessionActivity: (sessionId) => this.sessionActivity(sessionId),
      publishActivity: (sessionId, before) => this.publishActivity(sessionId, before),
      clearEditing: (turnId) => this.editing.delete(turnId),
      removeQueuedStart: (sessionId, turnId) => this.queue.remove(sessionId, turnId),
      clearLiveItems: (turnId) => this.projector.clearTurn(turnId),
      settleApprovalsForTurn: (turnId) => this.approvals.settleForTurn(turnId),
      drainQueue: (sessionId) => this.queue.drain(sessionId)
    });

    this.queue = new TurnQueue({
      turns: this.turns,
      admittedTurns: this.admittedTurns,
      sessionLocks: deps.sessionLocks,
      isShuttingDown: deps.isShuttingDown,
      activeTurnIdFor: (sessionId) => this.activeTurnIdFor(sessionId),
      hasPendingSettlement: (turnId) => this.settlement.hasPending(turnId),
      sessionActivity: (sessionId) => this.sessionActivity(sessionId),
      publishActivity: (sessionId, before) => this.publishActivity(sessionId, before),
      trackWork: deps.trackWork,
      settleFailedQueueStart: async (turnId, message) => {
        await this.settlement.settleTurn(turnId, "failed", "queue_start_failed", false, message).catch(() => undefined);
      }
    });

    this.projector = new TurnEventProjector({
      blobs: deps.blobs,
      delivery: deps.delivery,
      sessionLocks: deps.sessionLocks,
      getTurn: (turnId) => this.getTurn(turnId),
      saveTurn: (turn, proof) => this.saveTurn(turn, proof),
      peekEditProof: (turnId, revision) => {
        const edit = this.editing.get(turnId);
        return edit && edit.revision === revision ? edit.proof : undefined;
      },
      clearEdit: (turnId) => {
        this.editing.delete(turnId);
      },
      scheduleDeadline: (turn) => this.scheduleDeadline(turn),
      settleApprovalsForTurn: (turnId, status) => this.approvals.settleForTurn(turnId, status),
      settleTurn: (turnId, status, reason, fromDriver, error) =>
        this.settlement.settleTurn(turnId, status, reason, fromDriver, error),
      emit: deps.emit
    });
  }

  seedRecoveredTurns(records: TurnRecord[]): void {
    for (const record of records) {
      this.turns.set(record.id, toTurnRecord(record));
    }
  }

  async publishPendingTerminal(turn: TurnState, error?: unknown): Promise<void> {
    await this.settlement.publishPendingTerminal(turn, error);
  }

  async shutdown(): Promise<void> {
    this.settlement.clearTimers();
    const active = [...this.turns.values()].filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
    await Promise.allSettled(active.map((turn) => this.stopTurn(turn.id, "interrupted")));
    for (const turnId of this.executingDrivers.values()) {
      const turn = this.turns.get(turnId);
      if (turn) await this.deps.sessionLocks.run(turn.sessionId, () => this.approvals.settleForTurn(turnId));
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
      const waitingApproval = this.approvals.hasPendingForTurn(turn.id);
      return {
        status: waitingApproval ? "waiting_approval" : turn.status === "waiting_input" ? "waiting_input" : "running",
        activeTurnId: turn.id
      };
    }
    return { status: this.queue.hasQueued(sessionId) ? "queued" : "idle", activeTurnId: null };
  }

  private async publishActivity(sessionId: string, before?: SessionActivity): Promise<void> {
    const current = this.sessionActivity(sessionId);
    if (before?.status === current.status && before.activeTurnId === current.activeTurnId) return;
    try {
      await this.deps.emit("host", "session.activity.changed", current, { sessionId });
    } catch {
      this.deps.logger?.warn("turn-coordinator", "Could not publish session activity", {
        code: "ACTIVITY_PUBLISH_FAILED",
        details: { sessionId }
      });
    }
  }

  sessionBusy(sessionId: string): boolean {
    return this.activeTurnIdFor(sessionId) !== null || this.queue.hasQueued(sessionId);
  }

  clearSessionQueue(sessionId: string): void {
    this.queue.clear(sessionId);
  }

  activeSnapshot(turnId: string | null) {
    const turn = turnId ? this.turns.get(turnId) : undefined;
    return { turn: turn ? publicTurn(turn) : null, items: turn ? this.projector.activeItemPreviews(turn.id) : [] };
  }

  private forgetTurn(id: string) {
    this.turns.delete(id);
    this.deps.delivery.remove(id);
  }

  clearToolGrants(sessionId: string) {
    this.approvals.clearToolGrants(sessionId);
  }

  forgetSession(sessionId: string) {
    this.clearToolGrants(sessionId);
    for (const turn of this.turns.values()) if (turn.sessionId === sessionId) this.forgetTurn(turn.id);
  }

  lastTurn(sessionId: string) {
    const turn = Array.from(this.turns.values()).findLast(
      (candidate) =>
        candidate.sessionId === sessionId &&
        candidate.settledAt &&
        candidate.status !== "canceled" &&
        (candidate.progress || candidate.compact || candidate.budget)
    );
    return turn ? publicTurn(turn) : undefined;
  }

  queuedTurnSnapshots(sessionId: string) {
    return this.queue.snapshots(sessionId);
  }

  pendingApprovalSnapshots(sessionId: string) {
    return this.approvals.pendingSnapshots(sessionId);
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
        if (!provider || !provider.models.some((model) => model.id === session.modelId)) {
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
          if (
            !previous.persistent ||
            !previous.settledAt ||
            !["paused", "blocked", "budget_exhausted", "uncertain", "needs_input"].includes(previous.persistent.phase) ||
            [...this.turns.values()].some((turn) => turn.persistent?.previousTurnId === previous.id)
          ) {
            throw new HostError("CONFLICT", "Checkpoint already resumed or no longer resumable");
          }
          if (this.sessionBusy(sessionId)) throw new HostError("SESSION_BUSY", "Resume requires an idle session");
        }
        persistent = beginPersistent(start, text, previous?.persistent);
        if (previous?.persistent) {
          persistent.original ??= {
            goal: previous.persistent.goal,
            options: previous.persistent.options,
            budget: previous.persistent.budgetOverrides ?? previous.budget ?? {}
          };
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
        this.queue.checkCapacity(sessionId, text);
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
        this.queue.push(sessionId, {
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
        try {
          await this.persistTurnBeforeStart(queued, proof);
        } catch (error) {
          this.turns.delete(queuedId);
          this.queue.remove(sessionId, queuedId);
          throw error;
        }
        await this.publishActivity(sessionId, previousActivity);
        return { kind: "queued" as const, turn: queued };
      }

      // Validate attachments, skills, and durable turn reservation BEFORE admitting
      // the turn into active state or emitting session.activity.changed("running"),
      // so a rejected turn/start never leaks a phantom failed turn or turn.failed event.
      const preloadedImages: Array<{ type: "image"; data: string; mimeType: string }> = [];
      for (const id of attachments) {
        const { dataBase64, mimeType } = await this.deps.blobs.readForTurn(id, session.id);
        preloadedImages.push({ type: "image", data: dataBase64, mimeType });
      }
      const preloadedSkills = this.deps.driver.appendsPrompt ? await this.deps.skills.activeSkills() : undefined;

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
      await this.persistTurnBeforeStart(placeholder, proof);
      this.turns.set(turnId, placeholder);
      this.admittedTurns.set(sessionId, turnId);
      await this.publishActivity(sessionId, previousActivity);
      return {
        kind: "running" as const,
        turnId,
        session,
        provider,
        preloaded: { images: preloadedImages, skills: preloadedSkills, persisted: true } satisfies PreloadedTurnAssets
      };
    });

    if (plan.kind === "queued") {
      return { turn: publicTurn(plan.turn) };
    }

    try {
      const turn = await this.launchTurn(
        plan.session,
        plan.turnId,
        text,
        attachments,
        plan.provider,
        apiKey,
        proof,
        plan.preloaded
      );
      return { turn: publicTurn(turn) };
    } catch (error) {
      if (error instanceof HostError && error.code === "SESSION_READ_ONLY") {
        await this.deps.sessionLocks
          .run(sessionId, async () => {
            await this.deps.sessions.updateWriteState(await this.deps.sessions.require(sessionId), error.message);
          })
          .catch(() => undefined);
      }
      if (!this.turns.get(plan.turnId)?.stopRequested) {
        await this.settlement.settleTurn(plan.turnId, "failed", "turn_start_failed").catch(() => undefined);
      }
      void this.queue.drain(sessionId);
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
        if (
          !state ||
          this.deps.isShuttingDown() ||
          this.settlement.hasPending(turnId) ||
          this.editing.has(turnId) ||
          (state.revision ?? 0) !== revision
        ) {
          throw new HostError("CONFLICT", "Task changed or no longer editable");
        }
        const running = !turn.settledAt && turn.status !== "queued";
        if (
          turn.settledAt &&
          (!["paused", "blocked", "budget_exhausted", "uncertain", "needs_input"].includes(state.phase) ||
            [...this.turns.values()].some((other) => other.persistent?.previousTurnId === turnId))
        ) {
          throw new HostError("CONFLICT", "Checkpoint is no longer editable");
        }
        const update = parseUpdate(state, turn.budget ?? {}, changes, running);
        checkPersistentModels({ ...state, options: update.options }, await this.sessionProvider(session), session.modelId);
        if (running) {
          if (turn.stopRequested || !turn.handle?.updatePersistent) throw new HostError("CONFLICT", "Task is not accepting changes");
          if (
            update.budget &&
            !fitsUsage(update.budget, turn.progress, Date.now() - Date.parse(turn.startedAt!), update.budgetOverrides?.maxTokens === undefined)
          ) {
            throw new HostError("INVALID_ARGUMENT", "New limits must exceed existing usage", { field: "budget" });
          }
          // Keep the slot until a durable checkpoint, definitive refusal, or termination.
          // A missing IPC reply does not prove that the worker rejected this edit.
          if (proof) this.editing.set(turnId, { revision: update.revision, proof });
          const handle = turn.handle;
          const onLateRejection = () => {
            if (this.editing.get(turnId)?.revision === update.revision) this.editing.delete(turnId);
          };
          return {
            turn,
            delivery: Promise.resolve()
              .then(() => handle.updatePersistent!(update, onLateRejection))
              .catch(() => undefined)
          };
        }
        const persistent = structuredClone(state);
        applyUpdate(persistent, update);
        const candidate = { ...turn, persistent };
        const queued = this.queue.find(sessionId, turnId);
        if (queued) {
          this.queue.checkUpdatedText(queued, update.goal);
          if (update.budget) {
            candidate.budget = update.budget;
            candidate.implicitTokenLimit = update.budgetOverrides?.maxTokens === undefined;
          }
        } else if (!turn.settledAt) {
          throw new HostError("CONFLICT", "Task left the queue");
        }
        await this.saveTurn(candidate, proof);
        Object.assign(turn, candidate);
        if (queued) queued.text = update.goal;
        await this.deps.emit("session", "agent.progress", { turn: publicTurn(turn) }, { sessionId, turnId });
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
      return { turn: publicTurn(turn) };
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
      if (
        turn.compact ||
        this.sessionActivity(sessionId).activeTurnId !== turnId ||
        turn.stopRequested ||
        this.settlement.hasPending(turnId) ||
        !turn.handle?.steer
      ) {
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
    return this.approvals.readApproval(params, deviceRole);
  }

  respondApproval(params: Record<string, unknown>, deviceRole: string) {
    return this.approvals.respondApproval(params, deviceRole);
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

  private async saveTurn(turn: TurnState, proof?: RequestProof): Promise<void> {
    const checkpoint = proof ? { proof, result: { turn: publicTurn(turn) } } : undefined;
    for (const id of await this.deps.turnStore.upsert(toTurnRecord(turn), checkpoint)) this.forgetTurn(id);
  }

  private scheduleDeadline(turn: TurnState) {
    clearTimeout(turn.deadline);
    delete turn.deadline;
    if (!turn.budget?.maxSeconds || !turn.startedAt) return;
    const remaining = Date.parse(turn.startedAt) + turn.budget.maxSeconds * 1000 - Date.now();
    const timer = setTimeout(() => {
      void this.deps
        .trackWork(
          this.turnStopLocks.run(turn.id, async () => {
            if (turn.deadline === timer) await this.stopTurnOnce(turn.id, "failed");
          })
        )
        .catch(() => {
          this.deps.logger?.warn("turn-coordinator", "Unable to settle expired turn", {
            code: "TURN_DEADLINE_SETTLE_FAILED",
            details: { turnId: turn.id, sessionId: turn.sessionId }
          });
        });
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
    proof?: RequestProof,
    preloaded?: PreloadedTurnAssets
  ): Promise<TurnState> {
    const turn = this.getTurn(turnId);
    if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return turn;
    if (turn.persistent) checkPersistentModels(turn.persistent, provider, session.modelId);
    const skills = preloaded ? preloaded.skills : this.deps.driver.appendsPrompt ? await this.deps.skills.activeSkills() : undefined;
    const images = preloaded
      ? preloaded.images
      : await (async () => {
          const loaded: Array<{ type: "image"; data: string; mimeType: string }> = [];
          for (const id of attachmentIds) {
            const { dataBase64, mimeType } = await this.deps.blobs.readForTurn(id, session.id);
            loaded.push({ type: "image", data: dataBase64, mimeType });
          }
          return loaded;
        })();
    const nativePath = await this.deps.sessionLocks.run(session.id, async () => {
      if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return;
      if (!preloaded?.persisted) {
        await this.persistTurnBeforeStart(turn, proof);
      }
      if (turn.stopRequested) return;
      let path = (await this.deps.sessions.require(session.id)).nativePath;
      if (!path) {
        const matches = (await this.deps.catalog.scan()).filter((item) => item.id === session.id);
        path =
          (await this.deps.catalog.uniquePath(session.id, matches)) ??
          (await this.deps.catalog.createFile(session.projectPath, this.deps.config.sessionRoots[0]!, session.id, new Date(session.createdAt)));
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
        if (this.editing.has(turnId) || revision !== (turn.persistent?.taskRevision ?? 0)) {
          await this.turnEventChains.get(turnId);
        }
        return this.approvals.requestApproval(session, turnId, toolName, toolInput, revision);
      },
      onEvent: (event) => {
        if (exited || this.executingDrivers.get(session.id) !== turnId) return;
        const prev = this.turnEventChains.get(turnId) ?? Promise.resolve();
        const next = prev
          .then(async () => {
            if (this.executingDrivers.get(session.id) !== turnId) return;
            await this.projector.handleEvent(session.id, turnId, event);
          })
          .catch((err) => {
            this.deps.logger?.error("turn-coordinator", "handleAgentEvent failed", {
              code: "AGENT_EVENT_FAILED",
              details: { turnId, sessionId: session.id, error: err }
            });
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
    if (turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) {
      leaveProject();
      return turn;
    }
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
            await this.projector.handleEvent(session.id, turn.id, {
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
          delete turn.settled;
          if (this.executingDrivers.get(session.id) === turn.id) this.executingDrivers.delete(session.id);
          if (!turn.stopRequested) void this.queue.drain(session.id);
        })
    );
    turn.settled = settled;
    await Promise.race([settled, this.deps.sessionLocks.run(session.id, async () => undefined)]);
    if (exited) await settled;
    return turn;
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

  private async stopTurnOnce(turnId: string, status: "interrupted" | "canceled" | "failed", pause = false) {
    const turn = this.getTurn(turnId);
    if (pause && (!turn.persistent || turn.status === "queued")) {
      throw new HostError("INVALID_ARGUMENT", "Only a running persistent turn can pause");
    }
    if (!ACTIVE_TURN_STATUSES.has(turn.status) && turn.status !== "queued") {
      return { turn: publicTurn(turn) };
    }
    if (turn.status === "queued") {
      await this.settlement.settleTurn(turnId, "canceled");
      return { turn: publicTurn(turn) };
    }
    const stopping = await this.deps.sessionLocks.run(turn.sessionId, async () => {
      if (!ACTIVE_TURN_STATUSES.has(turn.status)) return undefined;
      turn.stopRequested = true;
      const handle = turn.handle;
      const settled = turn.settled;
      const aborted = handle?.abort().catch(() => undefined);
      await this.approvals.settleForTurn(turnId);
      return { handle, settled, aborted };
    });
    if (!stopping) return { turn: publicTurn(turn) };
    if (stopping.handle) {
      await stopping.aborted;
      await stopping.handle.wait().catch(() => undefined);
      await (this.turnEventChains.get(turnId) ?? Promise.resolve());
    }
    if (stopping.settled) {
      await stopping.settled.catch(() => undefined);
    }
    const queued = this.queue.entries(turn.sessionId);
    if (status === "interrupted" && !pause && queued.length > 0) {
      for (const entry of [...queued]) {
        await this.settlement.settleTurn(entry.turnId, "canceled");
      }
    }
    const expired = status === "failed";
    const reason = expired
      ? "budget_time"
      : pause || (turn.persistent && this.deps.isShuttingDown())
        ? "persistent_paused"
        : undefined;
    await this.settlement.settleTurn(turnId, status, reason, false, expired ? "Turn time budget exhausted" : undefined);
    void this.queue.drain(turn.sessionId);
    return { turn: publicTurn(turn) };
  }
}
