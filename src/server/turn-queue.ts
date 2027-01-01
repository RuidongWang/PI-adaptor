import { HostError } from "../errors.js";
import type { KeyedMutex } from "../util/keyed-mutex.js";
import { SNAPSHOT_QUEUE_TEXT_BYTES, textPreview } from "./history-projector.js";
import { ACTIVE_TURN_STATUSES } from "./turn-store.js";
import { publicTurn, type QueuedTurnStart, type SessionActivity, type TurnRegistry } from "./turn-types.js";

export const MAX_QUEUED_TURNS_PER_SESSION = 20;
export const MAX_QUEUED_TURNS_TOTAL = 200;
export const MAX_QUEUED_TEXT_BYTES_TOTAL = 8 * 1024 * 1024;

export type TurnQueueDeps = {
  turns: TurnRegistry["turns"];
  admittedTurns: Map<string, string>;
  sessionLocks: KeyedMutex;
  isShuttingDown: () => boolean;
  activeTurnIdFor: (sessionId: string) => string | null;
  hasPendingSettlement: (turnId: string) => boolean;
  sessionActivity: (sessionId: string) => SessionActivity;
  publishActivity: (sessionId: string, before?: SessionActivity) => Promise<void>;
  trackWork: <T>(work: Promise<T>) => Promise<T>;
  settleFailedQueueStart: (turnId: string, message: string) => Promise<void>;
};

export class TurnQueue {
  private readonly queuedStarts = new Map<string, QueuedTurnStart[]>();
  private readonly draining = new Set<string>();

  constructor(private readonly deps: TurnQueueDeps) {}

  hasQueued(sessionId: string): boolean {
    return (this.queuedStarts.get(sessionId)?.length ?? 0) > 0;
  }

  entries(sessionId: string): readonly QueuedTurnStart[] {
    return this.queuedStarts.get(sessionId) ?? [];
  }

  find(sessionId: string, turnId: string): QueuedTurnStart | undefined {
    return this.queuedStarts.get(sessionId)?.find((entry) => entry.turnId === turnId);
  }

  clear(sessionId: string): void {
    this.queuedStarts.delete(sessionId);
  }

  remove(sessionId: string, turnId: string): void {
    const queue = this.queuedStarts.get(sessionId);
    if (!queue) return;
    const remaining = queue.filter((entry) => entry.turnId !== turnId);
    if (remaining.length === 0) this.queuedStarts.delete(sessionId);
    else this.queuedStarts.set(sessionId, remaining);
  }

  checkCapacity(sessionId: string, text: string): void {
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
  }

  checkUpdatedText(queued: QueuedTurnStart, nextGoal: string): void {
    const total = [...this.queuedStarts.values()]
      .flat()
      .reduce((bytes, entry) => bytes + Buffer.byteLength(entry === queued ? nextGoal : entry.text), 0);
    if (total > MAX_QUEUED_TEXT_BYTES_TOTAL) {
      throw new HostError("QUEUE_FULL", "Queue text limit reached");
    }
  }

  push(sessionId: string, entry: QueuedTurnStart): void {
    const queue = this.queuedStarts.get(sessionId) ?? [];
    queue.push(entry);
    this.queuedStarts.set(sessionId, queue);
  }

  snapshots(sessionId: string) {
    return (this.queuedStarts.get(sessionId) ?? []).flatMap((entry) => {
      const turn = this.deps.turns.get(entry.turnId);
      if (!turn) return [];
      return [
        {
          ...publicTurn(turn),
          text: textPreview(entry.text, SNAPSHOT_QUEUE_TEXT_BYTES),
          attachmentCount: entry.attachmentCount
        }
      ];
    });
  }

  drain(sessionId: string): Promise<void> {
    if (this.deps.isShuttingDown()) return Promise.resolve();
    return this.deps.trackWork(this.drainOnce(sessionId));
  }

  private async drainOnce(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    try {
      const next = await this.deps.sessionLocks.run(sessionId, async () => {
        if (this.deps.isShuttingDown() || this.deps.activeTurnIdFor(sessionId)) return undefined;
        const queue = this.queuedStarts.get(sessionId);
        if (!queue || queue.length === 0) return undefined;
        if (this.deps.hasPendingSettlement(queue[0]!.turnId)) return undefined;
        const before = this.deps.sessionActivity(sessionId);
        const item = queue.shift()!;
        if (queue.length === 0) this.queuedStarts.delete(sessionId);
        const turn = this.deps.turns.get(item.turnId);
        if (!turn || turn.status !== "queued") {
          await this.deps.publishActivity(sessionId, before);
          return undefined;
        }
        turn.status = "running";
        this.deps.admittedTurns.set(sessionId, turn.id);
        turn.stopRequested = false;
        await this.deps.publishActivity(sessionId, before);
        return item;
      });
      if (!next) return;
      try {
        await next.run();
      } catch (error) {
        const queued = this.deps.turns.get(next.turnId);
        if (queued && !queued.stopRequested && ACTIVE_TURN_STATUSES.has(queued.status)) {
          await this.deps.settleFailedQueueStart(
            next.turnId,
            error instanceof HostError ? error.message : "Queued turn could not start."
          );
        }
      }
    } finally {
      this.draining.delete(sessionId);
    }
    void this.drain(sessionId);
  }
}
