import type { DatabaseSync } from "node:sqlite";
import { terminalState, type PersistentState } from "../persistent/state.js";
import type { TurnBudget, TurnProgress } from "../agent/turn-progress.js";
import { HostState, recordCheckpoint, transaction, type RequestProof } from "./host-state.js";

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

export const MAX_TERMINAL_TURNS = 1000;

export type TerminalStatus = "completed" | "failed" | "interrupted" | "canceled";

export function terminalEvent(status: string): string | undefined {
  switch (status) {
    case "completed": case "failed": case "interrupted": case "canceled": return `turn.${status}`;
    default: return undefined;
  }
}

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
  private readonly state: HostState;
  private readonly ownsState: boolean;
  constructor(dataDirOrState: string | HostState) {
    if (typeof dataDirOrState === "string") {
      this.state = new HostState(dataDirOrState);
      this.ownsState = true;
    } else {
      this.state = dataDirOrState;
      this.ownsState = false;
    }
  }

  private database() {
    return this.state.open("turns", (db, legacy) => {
      if (legacy === undefined) return;
      const { turns } = legacy as TurnFile;
      if (!Array.isArray(turns)) throw new Error("invalid legacy turn store");
      for (const turn of turns) this.write(db, turn, true);
    });
  }

  close(): void { if (this.ownsState) this.state.close(); }

  private write(db: DatabaseSync, turn: TurnRecord, importing = false) {
    if (!turn.id || !turn.sessionId || !turn.status) throw new Error("invalid turn record");
    const timestamp = ACTIVE_TURN_STATUSES.has(turn.status) || turn.eventPending ? null : Date.parse(turn.settledAt ?? turn.createdAt) || 0;
    const insert = "INSERT INTO turns(id,terminal_at,record) VALUES(?,?,?)";
    db.prepare(importing ? insert : insert + " ON CONFLICT(id) DO UPDATE SET terminal_at=excluded.terminal_at,record=excluded.record")
      .run(turn.id, timestamp, JSON.stringify(turn));
  }

  private prune(db: DatabaseSync): string[] {
    return db.prepare(
      "DELETE FROM turns WHERE id IN (SELECT id FROM turns WHERE terminal_at IS NOT NULL ORDER BY terminal_at DESC, rowid DESC LIMIT -1 OFFSET ?) RETURNING id"
    ).all(MAX_TERMINAL_TURNS).map(row => row.id as string);
  }

  private read(db: DatabaseSync): TurnRecord[] {
    return db.prepare("SELECT record FROM turns ORDER BY rowid").all().map(row => JSON.parse(row.record as string) as TurnRecord);
  }

  async all(): Promise<TurnRecord[]> { return this.read(this.database()); }

  async upsert(record: TurnRecord, checkpoint?: { proof: RequestProof; result: unknown }): Promise<string[]> {
    const db = this.database();
    return transaction(db, () => {
      const old = db.prepare("SELECT record FROM turns WHERE id=?").get(record.id);
      const turn = old ? { ...JSON.parse(old.record as string) as TurnRecord, ...record } : record;
      this.write(db, turn);
      if (checkpoint) recordCheckpoint(db, checkpoint.proof, checkpoint.result);
      return ACTIVE_TURN_STATUSES.has(turn.status) || turn.eventPending ? [] : this.prune(db);
    });
  }

  async reconcileAfterRestart(now = new Date()): Promise<TurnRecord[]> {
    const db = this.database();
    return transaction(db, () => {
      const turns = this.read(db);
      for (const turn of turns) {
        // Unconfirmed execution is snapshot-only. Even a stale outbox flag
        // imported from legacy storage cannot turn it into a completion.
        if (ACTIVE_TURN_STATUSES.has(turn.status)) {
          turn.status = "uncertain";
          if (turn.persistent) turn.persistent = terminalState(turn.persistent, "uncertain");
          turn.settledAt = now.toISOString();
          turn.settledReason = "agent_restarted_unconfirmed";
        } else if (turn.status !== "uncertain" || !turn.eventPending) continue;
        if (turn.eventPending) turn.eventPending = false;
        this.write(db, turn);
      }
      const removed = new Set(this.prune(db));
      return turns.filter(turn => !removed.has(turn.id));
    });
  }
}
