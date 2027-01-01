import { mkdir, open, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { readJsonFile, syncDirectory, writeJsonFileAtomic } from "../util/json-file.js";
import { SerialQueue } from "../util/serial-queue.js";

export type Cursor = { epoch: string; sequence: number };

export type HostEvent = {
  scope: "host" | "session";
  kind: string;
  sessionId?: string;
  epoch?: string;
  sequence?: number;
  afterSequence?: number;
  revision?: number;
  turnId?: string;
  payload: Record<string, unknown>;
};

type JournalEntry = HostEvent & { recipient?: string };

type BufferedEntry = {
  scope: "host" | "session";
  kind: string;
  sessionId: string | undefined;
  turnId: string | undefined;
  sequence: number;
  recipient: string | undefined;
  /** Pre-serialized public event JSON (without `recipient`). */
  json: string;
};

const EPHEMERAL_EVENT_KINDS = new Set([
  "item.delta",
  "tool.updated",
  "workspace.actor.delta",
  "workspace.actor.tool"
]);
const IDLE_HANDLE_CLOSE_MS = 250;

const leakedHandleRegistry = new FinalizationRegistry<FileHandle>((handle) => {
  void handle.close().catch(() => undefined);
});

function isEphemeralKind(kind: string): boolean {
  return EPHEMERAL_EVENT_KINDS.has(kind);
}

/** O(1) amortized bounded FIFO buffer that avoids O(N) splice shifts on every eviction. */
class BoundedEventBuffer {
  private items: BufferedEntry[] = [];
  private head = 0;

  constructor(private readonly maxEvents: number) {}

  clear(): void {
    this.items = [];
    this.head = 0;
  }

  push(entry: BufferedEntry, onDrop: (dropped: BufferedEntry) => void): void {
    this.items.push(entry);
    while (this.items.length - this.head > this.maxEvents) {
      const dropped = this.items[this.head]!;
      this.items[this.head] = undefined as unknown as BufferedEntry;
      this.head += 1;
      onDrop(dropped);
    }
    if (this.head >= this.maxEvents && this.head > 0) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  sliceAfter(afterSequence: number): { items: readonly BufferedEntry[]; start: number } {
    let low = this.head;
    let high = this.items.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.items[mid]!.sequence <= afterSequence) low = mid + 1;
      else high = mid;
    }
    return { items: this.items, start: low };
  }

  some(predicate: (entry: BufferedEntry) => boolean): boolean {
    for (let index = this.head; index < this.items.length; index += 1) {
      if (predicate(this.items[index]!)) return true;
    }
    return false;
  }
}

export class EventJournal {
  private currentEpoch = uuid();
  get epoch(): string { return this.currentEpoch; }
  private replayFloor = 0;
  private readonly path: string;
  private readonly lifecycleEvents: BoundedEventBuffer;
  private readonly ephemeralEvents: BoundedEventBuffer;
  private sequence = 0;
  private readonly writes = new SerialQueue();
  private handle: FileHandle | undefined;
  private idleCloseTimer: NodeJS.Timeout | undefined;
  /**
   * Highest sequence number of an event that has already been evicted from the
   * in-memory buffers, split by scope. A cursor at or below these watermarks can
   * no longer be replayed completely, so `replay` must answer CURSOR_EXPIRED
   * instead of silently returning the surviving suffix.
   */
  private droppedHostSequence = 0;
  private readonly droppedDeviceSequence = new Map<string, number>();
  private readonly droppedSessionSequence = new Map<string, number>();
  /// Disk retention: the active JSONL is rotated once it reaches this size and
  /// only the newest `maxFiles` rotated files are kept.
  private bytesWritten = 0;
  private rollbackSize: number | undefined;
  private readonly unconfirmedTransitions = new Set<string>();
  private checkpointExists = false;

  constructor(
    dataDir: string,
    private readonly maxEvents = 10_000,
    private readonly maxFileBytes = 8 * 1024 * 1024,
    private readonly maxFiles = 5
  ) {
    this.path = join(dataDir, "meta", "events.jsonl");
    this.lifecycleEvents = new BoundedEventBuffer(this.maxEvents);
    this.ephemeralEvents = new BoundedEventBuffer(this.maxEvents);
  }

  private rotatedPath(index: number): string {
    return `${this.path}.${index}`;
  }

  private clearIdleClose(): void {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = undefined;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleClose();
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = undefined;
      void this.writes.run(async () => {
        if (!this.idleCloseTimer && this.handle) await this.closeHandle();
      });
    }, IDLE_HANDLE_CLOSE_MS);
    this.idleCloseTimer.unref?.();
  }

  private async closeHandle(): Promise<void> {
    this.clearIdleClose();
    const active = this.handle;
    this.handle = undefined;
    if (active) {
      leakedHandleRegistry.unregister(active);
      await active.close().catch(() => undefined);
    }
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (this.handle) return this.handle;
    const handle = await open(this.path, "a+", 0o600);
    this.handle = handle;
    leakedHandleRegistry.register(this, handle, handle);
    return handle;
  }

  private async rotate(): Promise<void> {
    await this.closeHandle();
    if (this.unconfirmedTransitions.size || this.checkpointExists) {
      await writeJsonFileAtomic(`${this.path}.pending-transitions.json`, [...this.unconfirmedTransitions]);
      this.checkpointExists = this.unconfirmedTransitions.size > 0;
    }
    // Drop the oldest, shift the rest, then move the active file aside.
    await rm(this.rotatedPath(this.maxFiles), { force: true });
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const from = this.rotatedPath(index);
      const to = this.rotatedPath(index + 1);
      try {
        await rename(from, to);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try {
      await rename(this.path, this.rotatedPath(1));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.bytesWritten = 0;
  }

  async load(pendingTransitions: ReadonlySet<string> = new Set(), cleanExit?: Cursor | null): Promise<void> {
    await this.writes.run(async () => {
      await this.closeHandle();
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      this.lifecycleEvents.clear();
      this.ephemeralEvents.clear();
      this.bytesWritten = 0;
      this.sequence = 0;
      this.replayFloor = 0;
      let tailEpoch: string | undefined;
      let damaged = false;
      const epochPath = this.path + ".epoch.json";
      let reset = await readJsonFile<{ epoch: string; replaces?: string } | null>(epochPath, null);
      this.droppedHostSequence = 0;
      this.droppedDeviceSequence.clear();
      this.droppedSessionSequence.clear();
      this.unconfirmedTransitions.clear();
      const saved = await readJsonFile<string[]>(`${this.path}.pending-transitions.json`, []);
      this.checkpointExists = saved.length > 0;
      for (const id of saved) if (pendingTransitions.has(id)) this.unconfirmedTransitions.add(id);
      // Read rotated files oldest-first, then the active file. Only the last
      // `maxEvents` events per retention class stay in memory; the file is streamed
      // line by line so a long-lived journal does not have to fit in RAM at startup.
      const files: string[] = [];
      for (let index = this.maxFiles; index >= 1; index -= 1) files.push(this.rotatedPath(index));
      files.push(this.path);
      for (const file of files) {
        try {
          const info = await stat(file);
          if (file === this.path) {
            this.bytesWritten = info.size;
            if (info.size) await this.repairTail(async (priorEpoch) => {
              // Commit the epoch break before discarding bytes. Even if we crash
              // before another append, a later load cannot revive the old cursor.
              reset = { epoch: uuid(), replaces: priorEpoch ?? tailEpoch ?? "" };
              await writeJsonFileAtomic(epochPath, reset);
            });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const reader = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
        try {
          for await (const line of reader) {
            if (!line.trim()) continue;
            try {
              const event = JSON.parse(line) as JournalEntry;
              if (!Number.isSafeInteger(event?.sequence) || event.sequence! <= 0 || !event.payload || typeof event.payload !== "object") {
                damaged = true;
                continue;
              }
              // A rotated prefix has unknown scope. Never promise replay across
              // a gap, an older epoch, or a damaged tail (including duplicate IDs).
              if (event.sequence !== this.sequence + 1 || (tailEpoch && event.epoch !== tailEpoch)) {
                if (event.sequence! <= this.sequence) damaged = true;
                this.replayFloor = Math.max(this.replayFloor, this.sequence, event.sequence! - 1);
              }
              tailEpoch = typeof event.epoch === "string" && event.epoch ? event.epoch : undefined;
              const { recipient, ...publicEvent } = event;
              this.buffer({
                scope: event.scope,
                kind: event.kind,
                sessionId: event.sessionId,
                turnId: event.turnId,
                sequence: event.sequence!,
                recipient,
                json: recipient === undefined ? line : JSON.stringify(publicEvent)
              });
              this.sequence = Math.max(this.sequence, event.sequence ?? 0);
              const id = this.transitionKey(event);
              if (id && pendingTransitions.has(id)) this.unconfirmedTransitions.add(id);
            } catch { damaged = true; }
          }
        } finally {
          reader.close();
        }
      }
      if (!tailEpoch && !reset) {
        reset = { epoch: uuid() };
        await writeJsonFileAtomic(epochPath, reset);
      }
      this.currentEpoch = damaged ? uuid() : (tailEpoch && tailEpoch !== reset?.replaces ? tailEpoch : reset!.epoch);
      if (damaged) this.replayFloor = this.sequence;
      // The host consumes its clean-shutdown proof before admitting requests.
      // A crash can lose volatile approvals even with a syntactically valid tail.
      if (cleanExit !== undefined && (damaged || !cleanExit || cleanExit.epoch !== this.epoch || cleanExit.sequence !== this.sequence)) {
        this.currentEpoch = uuid();
        await writeJsonFileAtomic(epochPath, { epoch: this.epoch, replaces: tailEpoch });
      }
    });
  }

  private buffer(entry: BufferedEntry): void {
    const target = isEphemeralKind(entry.kind) ? this.ephemeralEvents : this.lifecycleEvents;
    target.push(entry, dropped => this.noteDropped(dropped));
  }

  private transitionKey(event: { kind: string; turnId?: string | undefined; sessionId?: string | undefined }): string | undefined {
    if (["turn.completed", "turn.failed", "turn.interrupted", "turn.canceled"].includes(event.kind)) return event.turnId;
    if (event.kind === "session.created" && event.sessionId) return `branch:${event.sessionId}`;
    if (event.kind === "session.deleted" && event.sessionId) return `deleted:${event.sessionId}`;
    return undefined;
  }

  confirmTransition(id: string): void { this.unconfirmedTransitions.delete(id); }

  forgetSession(sessionId: string): void { this.droppedSessionSequence.delete(sessionId); }

  forgetDevice(deviceId: string): void { this.droppedDeviceSequence.delete(deviceId); }

  private async repairTail(onTruncation: (priorEpoch: string | undefined) => Promise<void>): Promise<void> {
    const handle = await open(this.path, "r+");
    try {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, this.bytesWritten - 1);
      if (last[0] === 10) return;
      const bytes = await readFile(this.path);
      const start = bytes.lastIndexOf(10) + 1;
      let complete = false;
      try { complete = Number.isSafeInteger(JSON.parse(bytes.toString("utf8", start))?.sequence); } catch { /* torn record */ }
      if (complete) {
        await handle.write(Buffer.from("\n"), 0, 1, this.bytesWritten);
        this.bytesWritten++;
      } else {
        let priorEpoch: string | undefined;
        if (start > 1) {
          const from = bytes.lastIndexOf(10, start - 2) + 1;
          try { priorEpoch = JSON.parse(bytes.toString("utf8", from, start - 1))?.epoch; }
          catch { /* load marks corrupt interior records as damaged */ }
        }
        await onTruncation(priorEpoch);
        await handle.truncate(start);
        this.bytesWritten = start;
      }
      await handle.sync();
    } finally { await handle.close(); }
  }

  private async rollbackAppend(): Promise<void> {
    if (this.rollbackSize === undefined) return;
    await this.closeHandle();
    const handle = await open(this.path, "a+", 0o600);
    try {
      await handle.truncate(this.rollbackSize);
      await handle.sync();
    } finally { await handle.close(); }
    await syncDirectory(dirname(this.path));
    this.rollbackSize = undefined;
  }

  private noteDropped(event: Pick<BufferedEntry, "scope" | "recipient" | "sessionId" | "sequence">): void {
    const sequence = event.sequence;
    if (event.scope === "host" && event.recipient !== undefined) {
      this.droppedDeviceSequence.set(event.recipient, Math.max(this.droppedDeviceSequence.get(event.recipient) ?? 0, sequence));
    } else if (event.scope === "host") {
      this.droppedHostSequence = Math.max(this.droppedHostSequence, sequence);
    } else if (event.sessionId) {
      this.droppedSessionSequence.set(
        event.sessionId,
        Math.max(this.droppedSessionSequence.get(event.sessionId) ?? 0, sequence)
      );
    }
  }

  async append(
    scope: "host" | "session",
    kind: string,
    payload: Record<string, unknown>,
    extra: Partial<HostEvent> = {},
    recipient?: string
  ): Promise<HostEvent> {
    const { epoch: _epoch, sequence: _sequence, ...cleanExtra } = extra;
    const baseJson = JSON.stringify({ ...cleanExtra, scope, kind, payload });
    const sessionId = typeof cleanExtra.sessionId === "string" ? cleanExtra.sessionId : undefined;
    const turnId = typeof cleanExtra.turnId === "string" ? cleanExtra.turnId : undefined;
    return this.writes.run(async () => {
      const nextSequence = this.sequence + 1;
      if (!Number.isSafeInteger(nextSequence)) throw new HostError("INTERNAL", "event journal sequence exhausted");
      await this.rollbackAppend();
      const eventJson = `${baseJson.slice(0, -1)},"epoch":${JSON.stringify(this.epoch)},"sequence":${nextSequence}}`;
      const line = recipient === undefined
        ? `${eventJson}\n`
        : `${eventJson.slice(0, -1)},"recipient":${JSON.stringify(recipient)}}\n`;
      const lineBuffer = Buffer.from(line, "utf8");
      if (this.bytesWritten > 0 && this.bytesWritten + lineBuffer.length > this.maxFileBytes) {
        await this.rotate();
      }
      const transition = this.transitionKey({ kind, sessionId, turnId });
      const durable = !!transition || [
        "approval.resolved",
        "workspace.approval.resolved",
        "session.deleted",
        "turn.completed",
        "turn.failed",
        "turn.interrupted",
        "turn.canceled"
      ].includes(kind);
      try {
        const handle = await this.ensureHandle();
        for (let written = 0; written < lineBuffer.length;) {
          const { bytesWritten } = await handle.write(lineBuffer, written, lineBuffer.length - written);
          if (bytesWritten === 0) throw new Error("event journal write made no progress");
          written += bytesWritten;
        }
        if (durable) {
          await handle.sync();
          await syncDirectory(dirname(this.path));
        }
      } catch (error) {
        this.rollbackSize = this.bytesWritten;
        await this.rollbackAppend();
        throw error;
      }
      this.bytesWritten += lineBuffer.length;
      this.sequence = nextSequence;
      this.buffer({
        scope,
        kind,
        sessionId,
        turnId,
        sequence: nextSequence,
        recipient,
        json: eventJson
      });
      if (transition) this.unconfirmedTransitions.add(transition);
      this.scheduleIdleClose();
      return JSON.parse(eventJson) as HostEvent;
    });
  }

  replay(scope: "host" | "session", sessionId: string | undefined, after: Cursor | null, deviceId?: string): HostEvent[] {
    if (after == null) return [];
    if (after.epoch !== this.epoch) throw new HostError("CURSOR_EXPIRED", "event epoch changed");
    if (!Number.isSafeInteger(after.sequence) || after.sequence < this.replayFloor || after.sequence > this.sequence) {
      throw new HostError("CURSOR_EXPIRED", "event cursor is outside the journal range");
    }
    // A cursor below the retention watermark means events that satisfy this
    // subscription were already evicted; the surviving suffix is incomplete.
    if (scope === "host") {
      if (this.droppedHostSequence > after.sequence || (this.droppedDeviceSequence.get(deviceId ?? "") ?? 0) > after.sequence) {
        throw new HostError("CURSOR_EXPIRED", "event journal no longer contains cursor");
      }
    } else if ((this.droppedSessionSequence.get(sessionId ?? "") ?? 0) > after.sequence) {
      throw new HostError("CURSOR_EXPIRED", "event journal no longer contains cursor");
    }
    const lifecycle = this.lifecycleEvents.sliceAfter(after.sequence);
    const ephemeral = this.ephemeralEvents.sliceAfter(after.sequence);
    const replay: HostEvent[] = [];
    const matches = (entry: BufferedEntry) => {
      if (entry.scope !== scope) return false;
      if (scope === "session" && entry.sessionId !== sessionId) return false;
      if (entry.recipient !== undefined && entry.recipient !== deviceId) return false;
      return true;
    };
    let i = lifecycle.start;
    let j = ephemeral.start;
    while (i < lifecycle.items.length || j < ephemeral.items.length) {
      let entry: BufferedEntry;
      if (j >= ephemeral.items.length || (i < lifecycle.items.length && lifecycle.items[i]!.sequence <= ephemeral.items[j]!.sequence)) {
        entry = lifecycle.items[i++]!;
      } else {
        entry = ephemeral.items[j++]!;
      }
      if (!matches(entry)) continue;
      const event = JSON.parse(entry.json) as HostEvent;
      event.epoch = this.epoch;
      replay.push(event);
    }
    return replay;
  }

  async checkpoint(): Promise<Cursor> {
    return this.writes.run(async () => {
      await this.rollbackAppend();
      if (this.bytesWritten > 0) {
        if (this.handle) {
          await this.handle.sync();
        } else {
          const handle = await open(this.path, "r+");
          try { await handle.sync(); } finally { await handle.close(); }
        }
        await syncDirectory(dirname(this.path));
      }
      return this.currentCursor();
    });
  }

  async close(): Promise<void> {
    await this.writes.run(async () => {
      await this.closeHandle();
    });
  }

  currentCursor(): Cursor {
    return { epoch: this.epoch, sequence: this.sequence };
  }

  hasTransition(kind: string, sessionId: string, turnId?: string): boolean {
    const key = this.transitionKey({ kind, sessionId, ...(turnId ? { turnId } : {}) });
    if (key && this.unconfirmedTransitions.has(key)) return true;
    return this.lifecycleEvents.some(event => event.kind === kind && event.sessionId === sessionId && event.turnId === turnId);
  }
}
