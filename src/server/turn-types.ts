import type { AgentTurnHandle } from "../agent/driver.js";
import type { PersistentState } from "../persistent/state.js";
import { HostError } from "../errors.js";
import type { ProviderStore } from "../providers/store.js";
import type { TurnRecord } from "./turn-store.js";

export type SessionActivity = {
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
  settled?: Promise<void>;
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

/** The coordinator owns mutations. Delivery receives only the read-only TurnSource view. */
export class TurnRegistry {
  readonly turns = new Map<string, TurnState>();
  readonly pendingApprovals = new Map<string, PendingApproval>();
}

export function checkPersistentModels(
  state: PersistentState,
  provider: TurnProvider | undefined,
  modelId: string | null | undefined
): void {
  const { plannerModelId, reviewModelId, nativeReasoning } = state.options;
  if (
    !provider ||
    !modelId ||
    [modelId, plannerModelId, reviewModelId].some((id) => id && !provider.models.some((model) => model.id === id))
  ) {
    throw new HostError("PROVIDER_NOT_CONFIGURED", "Select available models from the same provider for persistent mode");
  }
  if (nativeReasoning && (provider.protocol !== "openai-responses" || modelId !== "gpt-6.3-astra")) {
    throw new HostError("CAPABILITY_UNAVAILABLE", "Native persistent reasoning requires GPT-6.3 Astra on Responses");
  }
}

export function providerCredentialScope(provider: TurnProvider | undefined): string | undefined {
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

export function toTurnRecord(turn: TurnState): TurnRecord {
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

export function publicTurn(turn: TurnState): Record<string, unknown> {
  const { submittingDevice: _submittingDevice, ...record } = toTurnRecord(turn);
  return { ...record, settledReason: turn.settledReason ?? null };
}
