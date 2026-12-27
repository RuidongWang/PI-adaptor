import { toUSVString } from "node:util";
import { HostError } from "../errors.js";
import type { TurnBudget } from "../agent/turn-progress.js";

export type PersistentOptions = {
  enabled: true;
  acceptanceCriteria?: string[];
  requiredText?: string[];
  plannerModelId?: string;
  reviewModelId?: string;
  review?: boolean;
  adaptiveThinking?: boolean;
  nativeReasoning?: boolean;
  textOnly?: boolean;
};
export type PersistentStart = PersistentOptions & { resumeTurnId?: string; confirmResume?: boolean };
export type PersistentPhase = "planning" | "working" | "reviewing" | "replanning" | "sleeping" | "waiting_event" |
  "needs_input" | "paused" | "blocked" | "budget_exhausted" | "uncertain" | "stopped" | "completed";
export type PersistentState = {
  options: PersistentOptions;
  goal: string;
  previousTurnId?: string;
  phase: PersistentPhase;
  constraints: string[];
  criteria: string[];
  completed: string[];
  remaining: string[];
  failedApproaches: string[];
  /** Fingerprints only. Shell arguments may contain private values. */
  failedChecks?: string[];
  evidence: string[];
  nextAction: string;
  lastProgressAt: string;
  checks: number;
  continuations: number;
  replans: number;
  stalled: number;
  verification: "unconfirmed" | "checked" | "reviewed";
  wakeAt?: string;
  event?: string;
  reasoningDeadline?: string;
  thinkingLevel?: string;
};

export const defaultBudget: Required<TurnBudget> = { maxSeconds: 7200, maxRequests: 100, maxTokens: 1_000_000 };
export const maxStalled = 3;
export const maxReplans = 3;
export const brief = (value: string) => toUSVString(value.trim().slice(0, 480));
export function remember(list: string[], value: string) {
  const text = brief(value);
  if (!text || list.includes(text)) return false;
  list.push(text);
  if (list.length > 10) list.shift();
  return true;
}

export function parsePersistent(value: unknown): PersistentStart | undefined {
  if (value === undefined) return;
  const invalid = () => new HostError("INVALID_ARGUMENT", "Invalid persistent mode settings", { field: "persistent" });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const result = value as PersistentStart;
  if (result.enabled !== true) throw invalid();
  for (const [key, v] of Object.entries(value)) {
    if (["enabled", "review", "nativeReasoning", "adaptiveThinking", "textOnly", "confirmResume"].includes(key)) {
      if (typeof v !== "boolean") throw invalid();
    } else if (["plannerModelId", "reviewModelId", "resumeTurnId"].includes(key)) {
      if (typeof v !== "string" || !v.trim() || v.length > 256) throw invalid();
    } else if (["acceptanceCriteria", "requiredText"].includes(key)) {
      if (!Array.isArray(v) || v.length > 10 || v.some(item => typeof item !== "string" || !item.trim() || item.length > 480)) throw invalid();
    } else throw invalid();
  }
  if (result.confirmResume === false || (result.resumeTurnId !== undefined) !== (result.confirmResume === true) ||
      (result.resumeTurnId && Object.keys(result).some(key => !["enabled", "resumeTurnId", "confirmResume"].includes(key))) ||
      (result.review === false && result.reviewModelId)) throw invalid();
  return structuredClone(result);
}

export function beginPersistent(start: PersistentStart, text: string, prior?: PersistentState): PersistentState {
  const { resumeTurnId, confirmResume: _, ...options } = start;
  const now = new Date().toISOString();
  if (prior && resumeTurnId) {
    const state = structuredClone(prior);
    state.previousTurnId = resumeTurnId;
    state.phase = "working";
    state.stalled = state.replans = 0;
    state.verification = "unconfirmed";
    delete state.reasoningDeadline;
    delete state.thinkingLevel;
    delete state.wakeAt;
    delete state.event;
    remember(state.constraints, text);
    state.lastProgressAt = now;
    return state;
  }
  if (!text.trim() || text.length > 16_384) throw new HostError("INVALID_ARGUMENT", "A persistent goal requires 1–16384 characters");
  return { options, goal: text, phase: options.plannerModelId ? "planning" : "working", constraints: [],
    criteria: [...(options.acceptanceCriteria ?? [])], completed: [], remaining: [], failedApproaches: [], evidence: [],
    nextAction: "", lastProgressAt: now, checks: 0, continuations: 0, replans: 0, stalled: 0, verification: "unconfirmed" };
}

export function terminalState(state: PersistentState, status: string, reason?: string): PersistentState {
  const phase = status === "completed" ? "completed" : status === "uncertain" ? "uncertain" :
    reason === "persistent_paused" ? "paused" : reason === "persistent_needs_input" ? "needs_input" :
    reason?.startsWith("budget_") ? "budget_exhausted" : status === "failed" ? "blocked" : "stopped";
  const { wakeAt, event, ...rest } = state;
  return { ...rest, phase };
}

export function memory(state: PersistentState) {
  const { goal, constraints, criteria, completed, remaining, failedApproaches, evidence, nextAction, options } = state;
  return { goal, constraints, criteria, requiredText: options.requiredText, completed, remaining, failedApproaches,
    unresolvedChecks: state.failedChecks?.length, evidence, nextAction };
}
