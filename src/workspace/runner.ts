import { HostError } from "../errors.js";
import { fingerprint, original, outputName } from "./delivery.js";
import type { Answer, Ask, Invocation } from "./model.js";
import { active, brief, canRepair, find, keyFor, resolvedModel, type Board, type Bot, type ProviderKeys, type Run } from "./state.js";
import { chiefPlan, roster, validateAssignment } from "./assignment.js";
import { directChecks, evidence, record } from "./verification.js";

export type Access = {
  owner: string;
  read: () => Promise<{ board: Board; run: Run; root: string }>;
  update: (fn: (r: Run) => void) => Promise<void>;
};
function remainingTime(run: Run) {
  return run.maxSeconds === 0 ? Infinity : run.maxSeconds * 1000 - run.elapsed - Math.max(0, Date.now() - run.startedAt);
}
/** One deadline per launch. A committed budget edit retimes the same in-flight signal. */
export class TaskDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer: NodeJS.Timeout | undefined;
  sync(run: Run) {
    this.dispose();
    if (this.signal.aborted || run.maxSeconds === 0) return;
    const left = remainingTime(run);
    if (left <= 0) this.controller.abort();
    else this.timer = setTimeout(() => this.controller.abort(), left).unref();
  }
  dispose() { clearTimeout(this.timer); }
}
export function stopClock(run: Run) {
  if (run.startedAt) run.elapsed += Math.max(0, Date.now() - run.startedAt);
  run.startedAt = 0;
}
export function block(run: Run, status: Run["status"], message: string) {
  stopClock(run);
  run.status = status;
  run.note = message;
}
export function resetProduct(r: Run) {
  r.stage = "plan";
  r.plan = r.artifact = r.digest = r.feedback = r.baseline = "";
  delete r.confirmation;
  delete r.assignment;
}
function actors(r: Run) {
  if (r.dispatch === "chief" && r.stage !== "plan") {
    const assignment = validateAssignment(r, r.assignment);
    if (r.stage === "write") return assignment.writers.map(w => find(r.members, w.botId));
    if (r.stage === "test") return [find(r.members, assignment.testerId)];
    if (r.stage === "review") return [find(r.members, assignment.reviewerId)];
  }
  switch (r.stage) {
    case "write": return r.parallel ? [r.members[0]!, ...r.members.slice(3)] : [r.members[0]!];
    case "test": return [r.members[1]!];
    case "review": return [r.members[2]!];
    default: return [r.members[0]!];
  }
}
function invocation(board: Board, run: Run, bot: Bot, source: string): Invocation {
  const assign = run.stage === "plan" && run.dispatch === "chief";
  const task = run.assignment?.writers.find(w => w.botId === bot.id)?.task;
  // A private conversation is a UI link only. Its memory must not leak into a delegated plan.
  const group = run.teamId ? run.topicId : "";
  const data = { goal: run.goal, criteria: run.criteria, path: run.path, plan: run.plan,
    memory: brief(board, bot.id, group), priorIssues: run.feedback,
    ...(assign ? roster(run) : {}),
    ...(run.stage === "write" ? { original: source, previousDraft: run.artifact, task } : {}),
    ...(run.stage === "merge" ? { isolatedDrafts: JSON.parse(run.artifact) } : {}),
    ...(["test", "review"].includes(run.stage) ? { artifact: run.artifact } : {}),
    ...(run.stage === "review" ? { testEvidence: run.steps.at(-1)?.evidence } : {}) };
  return { kind: run.stage, bot, data, assign, ...resolvedModel(bot, run), limit: 4096 };
}
function retry(run: Run, items: string[]) {
  run.feedback = items.join("\n");
  if (!canRepair(run)) return block(run, "failed", "已达返工上限，未通过全部检查");
  run.repairs++;
  run.attempt++;
  run.digest = "";
  run.stage = "write";
}
function advance(run: Run, batch: { actor: Bot; result: Answer }[]) {
  const { actor, result: { text, tokens } } = batch[0]!;
  switch (run.stage) {
    case "plan":
      if (run.dispatch === "chief") {
        try { Object.assign(run, chiefPlan(run, text)); }
        catch {
          const note = "首席分工无效，请重新规划。只能选择当前成员，撰写、验证和审查必须由不同成员完成。";
          record(run, actor, tokens, note, false);
          block(run, "paused", note);
          break;
        }
      } else run.plan = text.slice(0, 4096);
      record(run, actor, tokens, run.plan);
      run.stage = "write";
      if (run.planOnly) block(run, "planned", "计划已生成，等待确认执行");
      break;
    case "write": case "merge": {
      if (run.stage === "merge" && text.trim() === "MERGE_CONFLICT") {
        record(run, actor, tokens, text, false);
        block(run, "conflict", "并行草稿无法自动合并，调整目标后重试");
        break;
      }
      if (batch.length > 1) {
        for (const { actor, result } of batch) record(run, actor, result.tokens, result.text);
        run.artifact = JSON.stringify(batch.map(b => b.result.text));
        run.stage = "merge";
      } else {
        run.artifact = text;
        run.digest = fingerprint(run);
        if (run.dispatch === "direct") {
          const { passed, items } = directChecks(run);
          record(run, actor, tokens, text, passed, items);
          if (!passed) retry(run, items);
          else block(run, "approval", "单独指派已交稿，请人工验收。未经过其他助手审查。");
          break;
        }
        record(run, actor, tokens, text);
        run.stage = "test";
      }
      break;
    }
    case "test": case "review": {
      const { passed, items } = evidence(run, text);
      record(run, actor, tokens, passed ? "通过" : "需返工", passed, items);
      if (!passed) retry(run, items);
      else if (run.stage === "test") run.stage = "review";
      else block(run, "approval", run.path ? `等待确认写入 ${outputName(run)}` : "等待确认接收文稿");
      break;
    }
  }
}

/** Each stage has its own role context. Async results are admitted only through a fresh, version-bound Access. */
export async function execute(access: Access, ask: Ask, signal: AbortSignal, keys: ProviderKeys, deadline: TaskDeadline) {
  // Expiry interrupts the model, while the separate authorization signal still permits budget settlement.
  const combined = AbortSignal.any([signal, deadline.signal]);
  while (!signal.aborted) {
    const { board, run, root } = await access.read();
    if (!active(run)) return;
    const actorsNow = actors(run);
    const source = await original(root, run.path);
    if (run.baseline && source.digest !== run.baseline) {
      await access.update(r => block(r, "conflict", "项目已在外部修改，重新读取并验证后才可交付"));
      return;
    }
    const requests = actorsNow.map(actor => invocation(board, run, actor, source.text));
    const reservations = requests.map(q => Buffer.byteLength(JSON.stringify(q)) + 512);
    const estimate = reservations.reduce((n, size) => n + size, 0);
    let reserved = 0;
    await access.update(r => {
      // The unlimited sentinel applies to the aggregate. Keep finite reservations for interrupted calls.
      const remaining = r.maxTokens === 0 ? Infinity : r.maxTokens - r.tokens - estimate;
      if ((r.maxRequests > 0 && r.requests + requests.length > r.maxRequests) || remaining < 128 * requests.length ||
          deadline.signal.aborted || remainingTime(r) <= 0) {
        block(r, "budget", "额度不足，调整预算后可继续");
        return;
      }
      for (const [i, q] of requests.entries()) {
        q.limit = Math.min(q.limit, Math.floor(remaining / requests.length));
        reservations[i] = reservations[i]! + q.limit;
      }
      r.requests += requests.length;
      r.baseline = source.digest;
      reserved = reservations.reduce((n, size) => n + size, 0);
      r.tokens += reserved; // retained conservatively if a process exits before settlement
      // Leave the actual output ceiling to each selected provider, without reserving an infinite count.
      if (r.maxTokens === 0) for (const q of requests) q.limit = Number.MAX_SAFE_INTEGER;
    });
    if (!reserved || signal.aborted) return;
    const results = await Promise.allSettled(requests.map(q => ask(q, combined, keyFor(keys, q), access.owner)));
    if (signal.aborted) return;
    const after = await original(root, run.path);
    await access.update(r => {
      const succeeded = results.flatMap((outcome, i) => outcome.status === "fulfilled" ? [{ actor: actorsNow[i]!, result: outcome.value }] : []);
      const error = results.find(result => result.status === "rejected");
      // Settle every known charge, even when another parallel call was interrupted.
      r.tokens += results.reduce((n, result, i) => n + (result.status === "fulfilled" ? result.value.tokens : reservations[i]!), 0) - reserved;
      if (deadline.signal.aborted || remainingTime(r) <= 0) {
        block(r, "budget", "运行时长已用完，调整预算后可继续"); return;
      }
      if (error) {
        const missing = error.reason instanceof HostError && error.reason.code === "PROVIDER_SECRET_MISSING";
        block(r, "paused", missing ? "请重新提供本次模型授权" : "模型未完成，已保守保留本次额度；请检查模型与授权");
        return;
      }
      if (source.digest !== after.digest) { block(r, "conflict", "项目内容已变化，本步结果失效"); return; }
      if ((r.maxTokens > 0 && r.tokens > r.maxTokens) || (r.maxRequests > 0 && r.requests > r.maxRequests)) {
        block(r, "budget", "本步结算超过预算，未采纳结果"); return;
      }
      advance(r, succeeded);
    });
  }
}
