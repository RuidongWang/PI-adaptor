import type { CompactionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AttachmentRecord } from "../media/blob-store.js";

/** Wire shape shared by snapshot history and live session events. */
export interface ProjectedSessionItem extends Record<string, unknown> {
  id: string;
  itemType: string;
  kind: string;
  role: string;
  text: string;
  status: string;
  turnId: string | null;
  toolName: string | null;
  attachments: AttachmentRecord[];
  content: { timestamp?: number } & Record<string, unknown>;
  tokensBefore?: number;
  firstKeptEntryId?: string;
}

export type VisibleSessionEntry = Extract<SessionEntry, { type: "message" | "compaction" }>;

export function isVisibleSessionEntry(entry: SessionEntry): entry is VisibleSessionEntry {
  return entry.type === "message" || entry.type === "compaction";
}

export function compactionItemFromEntry(entry: CompactionEntry): ProjectedSessionItem {
  const parsedTimestamp = Date.parse(entry.timestamp);
  return {
    id: entry.id,
    itemType: "compaction",
    kind: "compaction",
    role: "system",
    text: entry.summary,
    status: "completed",
    turnId: null,
    toolName: null,
    attachments: [],
    tokensBefore: entry.tokensBefore,
    firstKeptEntryId: entry.firstKeptEntryId,
    content: {
      role: "compactionSummary",
      summary: entry.summary,
      tokensBefore: entry.tokensBefore,
      firstKeptEntryId: entry.firstKeptEntryId,
      timestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0
    }
  };
}
