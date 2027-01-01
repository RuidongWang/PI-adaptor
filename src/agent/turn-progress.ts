import type { AgentSession, AgentSessionEvent, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { HostError } from "../errors.js";
import type { OperationalLogger } from "../util/logger.js";

const limits = { maxRequests: 1000, maxTokens: 100_000_000, maxSeconds: 86_400 };
export type TurnBudget = Partial<typeof limits>;

// Only persistent turns distinguish omitted defaults from an explicit unlimited (0).
export function parseTurnBudget(value: unknown, persistent = false): TurnBudget | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
    throw new HostError("INVALID_ARGUMENT", "budget requires at least one limit");
  }
  const budget: TurnBudget = {};
  for (const [name, amount] of Object.entries(value)) {
    const key = name as keyof TurnBudget;
    if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(amount) || amount < (persistent ? 0 : 1) || amount > limits[key]) {
      throw new HostError("INVALID_ARGUMENT", "invalid turn budget limit", { field: "budget" });
    }
    budget[key] = amount;
  }
  return budget;
}

export type TurnProgress = {
  phase: "running" | "compacting" | "retrying";
  retry?: { attempt: number; maxAttempts: number; delayMs: number };
  requests: number;
  missingUsage?: boolean;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  sessionTokens?: number;
  context?: { tokens: number | null; contextWindow: number };
};

export class TurnMonitor {
  private readonly progress: TurnProgress = {
    phase: "running", requests: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
  private compacting = false;
  private session?: AgentSession;
  stopped?: "budget_requests" | "budget_tokens" | "budget_usage_unavailable";

  constructor(
    private readonly budget: TurnBudget | undefined,
    private readonly publish: (progress: TurnProgress) => void,
    private allowMissingUsage = false,
    private readonly logger?: Pick<OperationalLogger, "warn">
  ) {}

  updateBudget(budget: TurnBudget, implicitTokenLimit: boolean) {
    if (this.budget) Object.assign(this.budget, budget);
    this.allowMissingUsage = implicitTokenLimit;
  }

  snapshot() { return structuredClone(this.progress); }

  private stop(reason: NonNullable<TurnMonitor["stopped"]>) {
    if (this.stopped) return;
    this.stopped = reason;
    void this.session?.abort();
  }

  metered(stream: ModelRuntime["streamSimple"]): ModelRuntime["streamSimple"] {
    return (model, context, options) => {
      options?.signal?.throwIfAborted();
      const { maxRequests, maxTokens } = this.budget ?? {};
      if (maxRequests && this.progress.requests >= maxRequests) this.stop("budget_requests");
      const remaining = maxTokens ? maxTokens - this.progress.tokens.total : undefined;
      if (remaining !== undefined && remaining <= 0) this.stop("budget_tokens");
      if (this.stopped) throw new Error("Turn execution budget exhausted");
      this.progress.requests++;
      this.setRetry();
      const response = stream(model, context, {
        ...options,
        ...(maxRequests ? { maxRetries: 0 } : {}),
        ...(remaining === undefined ? {} : { maxTokens: Math.min(remaining, options?.maxTokens ?? model.maxTokens) })
      });
      void response.result().then(message => {
        const usage = message.usage;
        const totals = this.progress.tokens;
        let used = 0;
        for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
          const count = usage?.[key];
          if (Number.isSafeInteger(count) && count > 0) {
            totals[key] += count;
            used += count;
          }
        }
        used = Math.max(used, Number.isSafeInteger(usage?.totalTokens) ? usage.totalTokens : 0);
        totals.total += used;
        if (used === 0) this.progress.missingUsage = true;
        if (this.progress.sessionTokens !== undefined) this.progress.sessionTokens += used;
        // A user can edit the cap while this request is in flight.
        const maxTokens = this.budget?.maxTokens;
        if (!maxTokens || message.stopReason === "aborted") return;
        if (!used && !this.allowMissingUsage && message.stopReason !== "error") this.stop("budget_usage_unavailable");
        if (totals.total > maxTokens || (totals.total === maxTokens && message.stopReason !== "stop")) {
          this.stop("budget_tokens");
        }
      });
      return response;
    };
  }

  start(session: AgentSession) {
    this.session = session;
    this.refresh();
  }

  private refresh() {
    delete this.progress.context;
    delete this.progress.sessionTokens;
    try {
      const stats = this.session?.getSessionStats();
      if (stats && Number.isSafeInteger(stats.tokens.total) && stats.tokens.total >= 0) {
        this.progress.sessionTokens = stats.tokens.total;
      }
      const context = stats?.contextUsage;
      if (context && Number.isSafeInteger(context.contextWindow) && context.contextWindow > 0) {
        const tokens = context.tokens !== null && Number.isSafeInteger(context.tokens) && context.tokens >= 0 ? context.tokens : null;
        this.progress.context = { tokens, contextWindow: context.contextWindow };
      }
    } catch {
      this.logger?.warn("turn-progress", "Pi usage statistics unavailable for this history", {
        code: "USAGE_STATS_UNAVAILABLE"
      });
    }
    this.publish(structuredClone(this.progress));
  }

  private setRetry(retry?: TurnProgress["retry"]) {
    if (retry) this.progress.retry = retry;
    else delete this.progress.retry;
    this.progress.phase = retry ? "retrying" : this.compacting ? "compacting" : "running";
    this.publish(structuredClone(this.progress));
  }

  event(event: AgentSessionEvent) {
    switch (event.type) {
      case "auto_retry_start":
      case "summarization_retry_scheduled":
        this.setRetry({ attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs });
        break;
      case "auto_retry_end":
      case "summarization_retry_finished":
      case "summarization_retry_attempt_start":
        if (this.progress.retry) this.setRetry();
        break;
      case "compaction_start":
      case "compaction_end":
        this.compacting = event.type === "compaction_start";
        this.setRetry();
        if (!this.compacting) this.refresh();
        break;
      case "turn_end":
        this.refresh();
        break;
      case "message_end":
        if (event.message.role === "assistant" && event.message.stopReason === "toolUse") {
          this.publish(structuredClone(this.progress));
        }
        break;
    }
  }
}
