import { textFromToolResult, type AgentEvent } from "../agent/driver.js";
import type { TurnBudget, TurnProgress } from "../agent/turn-progress.js";
import type { HostEvent } from "../events/journal.js";
import type { BlobStore } from "../media/blob-store.js";
import type { PersistentState } from "../persistent/state.js";
import type { KeyedMutex } from "../util/keyed-mutex.js";
import {
  HISTORY_TEXT_PREVIEW_BYTES,
  LIVE_EVENT_PAYLOAD_BYTES,
  SNAPSHOT_ACTIVE_ITEMS_BYTES,
  projectContent,
  textPreview
} from "./history-projector.js";
import type { RequestProof } from "./host-state.js";
import type { TaskDelivery } from "./task-delivery.js";
import { ACTIVE_TURN_STATUSES, type TerminalStatus } from "./turn-store.js";
import { publicTurn, type LiveItem, type TurnState } from "./turn-types.js";

export type TurnEventProjectorDeps = {
  blobs: BlobStore;
  delivery: TaskDelivery;
  sessionLocks: KeyedMutex;
  getTurn: (turnId: string) => TurnState;
  saveTurn: (turn: TurnState, proof?: RequestProof) => Promise<void>;
  peekEditProof: (turnId: string, revision: number) => RequestProof | undefined;
  clearEdit: (turnId: string) => void;
  scheduleDeadline: (turn: TurnState) => void;
  settleApprovalsForTurn: (turnId: string, status?: "denied" | "superseded") => Promise<void>;
  settleTurn: (
    turnId: string,
    status: TerminalStatus,
    settledReason?: string,
    fromDriver?: boolean,
    error?: unknown
  ) => Promise<boolean>;
  emit: (scope: "host" | "session", kind: string, payload: Record<string, unknown>, extra?: Partial<HostEvent>) => Promise<HostEvent>;
};

export class TurnEventProjector {
  private readonly liveItems = new Map<string, Map<string, LiveItem>>();

  constructor(private readonly deps: TurnEventProjectorDeps) {}

  clearTurn(turnId: string): void {
    this.liveItems.delete(turnId);
  }

  activeItemPreviews(turnId: string) {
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

  async handleEvent(sessionId: string, turnId: string, event: AgentEvent): Promise<void> {
    let payload = event.payload;
    this.deps.delivery.observe(turnId, event.kind, payload);
    if (event.kind === "agent.progress" || event.kind === "turn.started") {
      await this.deps.sessionLocks.run(sessionId, async () => {
        const turn = this.deps.getTurn(turnId);
        if (!ACTIVE_TURN_STATUSES.has(turn.status)) return;
        if (event.kind === "agent.progress") {
          const progress = payload.progress as TurnProgress;
          if (turn.persistent && payload.persistent) {
            // Task queries can read this object without taking the session lock.
            // Publish a checkpoint only once its journal entry is durable.
            const persistent = payload.persistent as PersistentState;
            const budget = (payload.budget as TurnBudget | undefined) ?? turn.budget;
            const proof = this.deps.peekEditProof(turnId, persistent.revision ?? 0);
            await this.deps.saveTurn({ ...turn, progress, persistent, ...(budget ? { budget } : {}) }, proof);
            if (proof) this.deps.clearEdit(turnId);
            const reschedule = turn.budget?.maxSeconds !== budget?.maxSeconds;
            if (budget) turn.budget = budget;
            if (reschedule && !turn.stopRequested) this.deps.scheduleDeadline(turn);
            const edited = persistent.taskRevision !== turn.persistent.taskRevision;
            turn.persistent = persistent;
            if (edited) await this.deps.settleApprovalsForTurn(turnId, "superseded");
          }
          turn.progress = progress;
        }
        if (turn.stopRequested) return;
        await this.deps.emit("session", event.kind, { turn: publicTurn(turn) }, { sessionId, turnId });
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
      await this.deps.settleTurn(turnId, status, reason, true, payload.error);
      return;
    }
    await this.deps.sessionLocks.run(sessionId, () =>
      this.deps.emit("session", event.kind, payload, { sessionId, turnId })
    );
  }
}
