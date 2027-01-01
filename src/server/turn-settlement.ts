import { HostError } from "../errors.js";
import type { HostEvent } from "../events/journal.js";
import { terminalState } from "../persistent/state.js";
import type { KeyedMutex } from "../util/keyed-mutex.js";
import type { TaskDelivery } from "./task-delivery.js";
import { ACTIVE_TURN_STATUSES, terminalEvent, TurnStore, type TerminalStatus, type TurnRecord } from "./turn-store.js";
import { publicTurn, toTurnRecord, type SessionActivity, type TurnRegistry, type TurnState } from "./turn-types.js";

type PendingSettlement = {
  status: TerminalStatus;
  reason?: string;
  error?: unknown;
  settledAt: string;
  timer: NodeJS.Timeout | undefined;
};

export type TurnSettlementDeps = {
  turns: TurnRegistry["turns"];
  admittedTurns: Map<string, string>;
  turnStore: TurnStore;
  delivery: TaskDelivery;
  sessionLocks: KeyedMutex;
  recordUsage: (turn: TurnRecord) => void;
  hasTransition: (kind: string, sessionId: string, turnId: string) => boolean;
  confirmTerminal: (turnId: string) => void;
  isShuttingDown: () => boolean;
  trackWork: <T>(work: Promise<T>) => Promise<T>;
  emit: (scope: "host" | "session", kind: string, payload: Record<string, unknown>, extra?: Partial<HostEvent>) => Promise<HostEvent>;
  forgetTurn: (id: string) => void;
  sessionActivity: (sessionId: string) => SessionActivity;
  publishActivity: (sessionId: string, before?: SessionActivity) => Promise<void>;
  clearEditing: (turnId: string) => void;
  removeQueuedStart: (sessionId: string, turnId: string) => void;
  clearLiveItems: (turnId: string) => void;
  settleApprovalsForTurn: (turnId: string) => Promise<void>;
  drainQueue: (sessionId: string) => Promise<void>;
};

export class TurnSettlement {
  private readonly settlements = new Map<string, PendingSettlement>();

  constructor(private readonly deps: TurnSettlementDeps) {}

  hasPending(turnId: string): boolean {
    return this.settlements.has(turnId);
  }

  clearTimers(): void {
    for (const entry of this.settlements.values()) clearTimeout(entry.timer);
  }

  async publishPendingTerminal(turn: TurnState, error?: unknown): Promise<void> {
    // The durable pending record is retried after a failed write or a restart.
    const kind = terminalEvent(turn.status);
    if (!kind) throw new HostError("INTERNAL", "Cannot emit a terminal event without a confirmed outcome");
    this.deps.recordUsage(turn);
    if (!this.deps.hasTransition(kind, turn.sessionId, turn.id)) {
      await this.deps.emit(
        "session",
        kind,
        { turn: publicTurn(turn), ...(error ? { error } : {}) },
        { sessionId: turn.sessionId, turnId: turn.id }
      );
    }
    for (const id of await this.deps.turnStore.upsert({ ...toTurnRecord(turn), eventPending: false })) {
      this.deps.forgetTurn(id);
    }
    this.deps.confirmTerminal(turn.id);
  }

  async settleTurn(
    turnId: string,
    status: TerminalStatus,
    settledReason?: string,
    fromDriver = false,
    error?: unknown
  ): Promise<boolean> {
    const turn = this.deps.turns.get(turnId);
    if (!turn) return false;
    return this.deps.sessionLocks.run(turn.sessionId, async () => {
      if (!ACTIVE_TURN_STATUSES.has(turn.status) || (fromDriver && turn.stopRequested)) return false;
      const pending = this.settlements.get(turnId) ?? {
        status,
        ...(settledReason ? { reason: settledReason } : {}),
        error,
        settledAt: new Date().toISOString(),
        timer: undefined
      };
      this.settlements.set(turnId, pending);
      const candidate = {
        ...turn,
        status: pending.status,
        settledAt: pending.settledAt,
        ...(pending.reason ? { settledReason: pending.reason } : {})
      };
      if (turn.persistent) candidate.persistent = terminalState(turn.persistent, pending.status, pending.reason);
      try {
        for (const id of await this.deps.turnStore.upsert({ ...toTurnRecord(candidate), eventPending: true })) {
          this.deps.forgetTurn(id);
        }
        await this.publishPendingTerminal(candidate, pending.error);
      } catch (failure) {
        if (!pending.timer && !this.deps.isShuttingDown()) {
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            if (!this.deps.isShuttingDown()) {
              void this.deps
                .trackWork(this.settleTurn(turnId, pending.status).then(() => this.deps.drainQueue(turn.sessionId)))
                .catch(() => undefined);
            }
          }, 1000);
          pending.timer.unref();
        }
        throw failure;
      }
      clearTimeout(pending.timer);
      this.settlements.delete(turnId);
      const before = this.deps.sessionActivity(turn.sessionId);
      this.deps.clearEditing(turnId);
      Object.assign(turn, toTurnRecord(candidate));
      this.deps.delivery.settled(turn);
      this.deps.removeQueuedStart(turn.sessionId, turnId);
      this.deps.clearLiveItems(turnId);
      await this.deps.settleApprovalsForTurn(turnId);
      if (this.deps.admittedTurns.get(turn.sessionId) === turnId) this.deps.admittedTurns.delete(turn.sessionId);
      await this.deps.publishActivity(turn.sessionId, before);
      return true;
    });
  }
}
