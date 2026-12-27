import { terminalState, type PersistentState } from "../persistent/state.js";
import { join } from "node:path";
import type { TurnBudget, TurnProgress } from "../agent/turn-progress.js";
import { CachedJsonDocument } from "../util/cached-json-document.js";
import { SerialQueue } from "../util/serial-queue.js";

/** A turn as the contract exposes it (no live handle), persisted across restarts. */
export type TurnRecord = {
  id: string;
  sessionId: string;
  status: string;
  createdAt: string;
  startedAt?: string;
  submittingDevice?: string;
  settledAt: string | null;
  settledReason?: string;
  budget?: TurnBudget;
  persistent?: PersistentState;
  implicitTokenLimit?: boolean;
  progress?: TurnProgress;
  compact?: boolean;
  eventPending?: boolean;
};

type TurnFile = { version: 1; turns: TurnRecord[] };

const EMPTY: TurnFile = { version: 1, turns: [] };
export const MAX_TERMINAL_TURNS = 1000;

/** Statuses that mean "the host still owns a running execution". */
export const ACTIVE_TURN_STATUSES = new Set([
  "queued",
  "running",
  "waiting_approval",
  "waiting_input"
]);

/**
 * Persists turn lifecycle so a restart can reconcile turns that were running
 * when the process died. Contract §9: after restart a turn is `interrupted` only
 * when the host can prove the old execution stopped and produced no output;
 * otherwise it is `uncertain` with `settledReason:"agent_restarted_unconfirmed"`.
 * Since the in-memory buffer is gone, the host cannot prove either, so startup
 * always downgrades active records to `uncertain`.
 */
export class TurnStore {
  private readonly writes = new SerialQueue();
  private readonly document: CachedJsonDocument<TurnFile>;

  constructor(dataDir: string) {
    this.document = new CachedJsonDocument(
      join(dataDir, "meta", "turns.json"),
      () => structuredClone(EMPTY),
      1,
      "unsupported turn store"
    );
  }

  private load(): Promise<TurnFile> {
    return this.document.load();
  }

  private async save(value: TurnFile): Promise<string[]> {
    const evicted = this.pruneTerminalTurns(value);
    await this.document.save(value);
    return evicted;
  }

  private pruneTerminalTurns(value: TurnFile): string[] {
    const active: TurnRecord[] = [];
    const terminal: TurnRecord[] = [];
    for (const turn of value.turns) {
      if (ACTIVE_TURN_STATUSES.has(turn.status) || turn.eventPending) active.push(turn);
      else terminal.push(turn);
    }
    if (terminal.length <= MAX_TERMINAL_TURNS) return [];
    terminal.sort((left, right) => {
      const a = Date.parse(left.settledAt ?? left.createdAt) || 0;
      const b = Date.parse(right.settledAt ?? right.createdAt) || 0;
      return a - b;
    });
    value.turns = [...active, ...terminal.slice(terminal.length - MAX_TERMINAL_TURNS)];
    return terminal.slice(0, -MAX_TERMINAL_TURNS).map(turn => turn.id);
  }

  async all(): Promise<TurnRecord[]> {
    return this.writes.run(async () => (await this.load()).turns.map((turn) => ({ ...turn })));
  }

  async upsert(record: TurnRecord): Promise<string[]> {
    return this.writes.run(async () => {
      const data = await this.load();
      const index = data.turns.findIndex((entry) => entry.id === record.id);
      if (index >= 0) data.turns[index] = { ...data.turns[index], ...record };
      else data.turns.push(record);
      return this.save(data);
    });
  }

  /**
   * Downgrade every turn that was still active at last write to `uncertain`.
   * Returns the reconciled records so the caller can seed its in-memory map.
   */
  async reconcileAfterRestart(now = new Date()): Promise<TurnRecord[]> {
    return this.writes.run(async () => {
      this.document.invalidate();
      const data = await this.load();
      for (const turn of data.turns) {
        if (!ACTIVE_TURN_STATUSES.has(turn.status)) continue;
        turn.status = "uncertain";
        if (turn.persistent) turn.persistent = terminalState(turn.persistent, "uncertain");
        turn.settledAt = now.toISOString();
        turn.settledReason = "agent_restarted_unconfirmed";
      }
      await this.save(data);
      return data.turns.map((turn) => ({ ...turn }));
    });
  }
}
