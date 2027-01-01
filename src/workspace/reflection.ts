import { parseReply } from "./assignment.js";
import { uuid } from "../util/id.js";
import type { Answer, Invocation } from "./model.js";
import { binding, bot, budget, conflict, draft, field, find, integer, invalid, type Binding, type Board,
  type Credential, type Input, type Reflection, type Run } from "./state.js";
import type { Scope } from "./store.js";

export type ReviewPolicy = Binding & { id: string; intervalMinutes: number; until: number; remaining: number;
  unlimitedCount: boolean; maxTokens: number };
export type ReviewGrant = { scope: Scope; policy: ReviewPolicy; credential: Credential; expiry: AbortSignal;
  attempted: Set<string>; lastRun: number };

// The team owns every task sent through it, including a group mention with one writer.
// A project-wide assignment belongs to the chief, not to every candidate on the frozen roster.
export function reviewPreference(board: Board, run: Run) {
  return run.teamId ? board.reviewSettings.teams[run.teamId] : board.reviewSettings.bots[run.botId ?? run.coordinator];
}

export function reviewGrant(scope: Scope, p: Input, credential: Credential): ReviewGrant {
  const ttl = integer(p.minutes, 0, 1440) * 60000;
  const policy = { ...binding(p), id: uuid(), until: ttl ? Date.now() + ttl : 0, remaining: integer(p.count, 0, 10),
    unlimitedCount: p.count === 0, intervalMinutes: integer(p.intervalMinutes, 5, 60),
    maxTokens: p.maxTokens === 0 ? 0 : integer(p.maxTokens, 4096, 128000) };
  if (ttl && ttl <= policy.intervalMinutes * 60000) invalid("idle interval must fit within authorization");
  if (credential && (credential.baseUrl !== policy.baseUrl || credential.providerId !== policy.providerId)) invalid("invalid review binding");
  return { scope, policy, credential, expiry: ttl ? AbortSignal.timeout(ttl) : new AbortController().signal,
    attempted: new Set(), lastRun: Date.now() };
}

export function interruptReview(b: Board, note: string) {
  const running = b.runs.find(r => r.reflection?.status === "running")?.reflection;
  if (!running) return false;
  running.status = "interrupted";
  running.tokens = 0;
  running.note = note;
  return true;
}

// A closed input list keeps messages, live files, memories and unrelated versions out of idle work.
export function reviewRequest(run: Run, policy: ReviewPolicy, evolution: boolean, board?: Board): Invocation {
  const evidence = run.steps.filter(s => s.taskRevision === run.taskRevision && (s.evidence.length || s.kind === "revise"))
    .slice(-8).map(s => ({ kind: s.kind, passed: s.passed, attempt: s.attempt,
      detail: (s.kind === "revise" ? s.text : s.evidence.join("\n")).slice(0, 1600) }));
  const data = { goal: run.goal, criteria: run.criteria, status: run.status, delivery: run.artifact, evidence };
  const chief = board?.bots.find(b => b.id === board.chiefId);
  const reviewer = chief ? structuredClone(chief)
    : bot({ name: "Pi", prompt: "分析历史任务的得失，给出可核对的改进建议。只使用提供的材料。" }, "pi-chief");
  if (reviewer.providerId && (reviewer.providerId !== policy.providerId || reviewer.modelId !== policy.modelId)) {
    delete reviewer.providerId;
    delete reviewer.baseUrl;
  }
  const request: Invocation = { ...binding(policy), kind: "reflect", bot: reviewer, data, limit: 4096, analysisOnly: !evolution };
  // No user budget cap: let the provider enforce its own output limit and the existing transport size limit.
  request.limit = policy.maxTokens === 0 ? Number.MAX_SAFE_INTEGER :
    Math.min(request.limit, policy.maxTokens - Buffer.byteLength(JSON.stringify(request)) - 1024);
  return request;
}
export function reviewState(status: Reflection["status"], tokens: number, note = ""): Reflection {
  return { status, at: Date.now(), tokens, analysis: "", lesson: "", revision: "", note };
}
export function reviewResult(reply: Answer, maxTokens: number, analysisOnly: boolean): Reflection {
  if (maxTokens && reply.tokens > maxTokens) return reviewState("failed", reply.tokens, "本次结算超出额度，未采纳结果。");
  try {
    const doc = parseReply(reply.text);
    const analysis = field(doc.analysis, 4096);
    if (analysisOnly) return { ...reviewState("ready", reply.tokens), analysis, analysisOnly: true };
    const revision = field(doc.revision, 32768, true);
    if (Buffer.byteLength(revision) > 32768) invalid("revision too large");
    return { ...reviewState("ready", reply.tokens), analysis, lesson: field(doc.lesson, 2048, true),
      revision: revision ? doc.revision as string : "" };
  } catch { return reviewState("failed", reply.tokens, "复盘结果格式不完整，未采纳建议。"); }
}

export function loadImprovement(b: Board, run: Run) {
  if (!run.sourceRunId) return;
  const source = b.runs.find(r => r.id === run.sourceRunId);
  if (source?.reflection?.status !== "ready") conflict("improvement source unavailable");
  run.artifact = source.reflection.revision || source.artifact;
  run.feedback = source.reflection.analysis;
}

export function improvement(b: Board, id: unknown) {
  const source = find(b.runs, id);
  const preference = reviewPreference(b, source);
  if (!preference?.review || !preference.evolution) conflict("evolution disabled for this task");
  if (source.reflection?.status !== "ready" || b.runs.some(r => r.sourceRunId === source.id)) conflict("unavailable improvement");
  // Never clone a Run wholesale. No delivery approval, file destination, grant, history or private topic may be inherited.
  const run = draft({ ...binding(source), ...budget({}, source), criteria: source.criteria, goal: source.goal,
    path: "", members: source.members, teamId: source.teamId, coordinator: source.coordinator,
    topicId: "", parallel: source.parallel, ...(source.dispatch ? { dispatch: source.dispatch } : {}),
    ...(source.botId ? { botId: source.botId } : {}),
    ...(source.toolPolicy !== undefined ? { toolPolicy: source.toolPolicy } : {}),
    ...(source.approvalMode !== undefined ? { approvalMode: source.approvalMode } : {}),
    ...(source.deliveryMode !== undefined ? { deliveryMode: source.deliveryMode } : {}) });
  run.sourceRunId = source.id;
  loadImprovement(b, run);
  run.note = "基于历史任务的改进草稿，尚未执行或验收。请先核对模型、成员与预算。";
  b.runs.unshift(run);
}
