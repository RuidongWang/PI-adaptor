import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { captureCodingBaseline, captureCodingDiff, computeUnifiedDiff, fingerprint, original, outputName, type ProjectWriters } from "./delivery.js";
import type { ActorToolEvent, Answer, Ask, Invocation } from "./model.js";
import {
  active,
  allowsCodeChanges,
  brief,
  canRepair,
  effectiveDeliveryMode,
  effectiveToolPolicy,
  find,
  keyFor,
  resolvedModel,
  type Board,
  type Bot,
  type ProviderKeys,
  type Run,
  type Stage,
  type StepToolTrace
} from "./state.js";
import { chiefPlan, roster, validateAssignment } from "./assignment.js";
import { directChecks, evidence, record } from "./verification.js";
import { isMutatingTool, toolsForStep, type WorkspaceToolName } from "./tool-guard.js";

export const UNLIMITED_CALL_TIMEOUT_MS = 300_000;
const MAX_FINITE_STAGE_OUTPUT_TOKENS = 16_384;
const RESERVE_OUTPUT_CAP_TOKENS = 4096;

export type ActorHooks = {
  onStarted: (info: {
    stepId: string;
    startedAt: number;
    runId: string;
    topicId: string;
    botId: string;
    kind: Stage;
    attempt: number;
    taskRevision: number;
    assignedTask?: string;
    modelId: string;
    providerId: string;
  }) => void;
  onDelta: (info: {
    stepId: string;
    runId: string;
    topicId: string;
    botId: string;
    delta: string;
  }) => void;
  onTool: (info: {
    stepId: string;
    runId: string;
    topicId: string;
    botId: string;
    event: ActorToolEvent;
  }) => void;
  onCompleted: (info: {
    stepId: string;
    runId: string;
    topicId: string;
    botId: string;
    kind: Stage;
    passed: boolean;
    summary: string;
    text: string;
    evidence?: string[];
    tools?: StepToolTrace[];
    tokens: number;
    durationMs: number;
  }) => void;
  approveTool?: (ctx: {
    runId: string;
    topicId: string;
    stepId: string;
    botId: string;
    botName: string;
    toolName: string;
    input: unknown;
    allowedTools: readonly WorkspaceToolName[];
    cwd: string;
    taskRevision: number;
    signal: AbortSignal;
  }) => Promise<boolean>;
};

export type Access = {
  owner: string;
  privateRoots?: readonly string[];
  writers?: ProjectWriters;
  actors?: ActorHooks;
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
  private readOnlyStage: AbortController | undefined;

  // A worker's tools are fixed at launch. Only restart a step that had no ability to
  // mutate files. Already authorized writes must never be replayed on a policy edit.
  beginStage(run: Run, canChangeFiles: boolean, parallel: boolean) {
    this.readOnlyStage = !canChangeFiles && !parallel && ["write", "merge", "test"].includes(run.stage)
      ? new AbortController() : undefined;
    return this.readOnlyStage?.signal;
  }

  sync(run: Run) {
    this.dispose();
    if (effectiveToolPolicy(run) === "full_access" && effectiveDeliveryMode(run) === "direct") {
      this.readOnlyStage?.abort();
    }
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
  delete r.changedFiles;
  delete r.deliveryDiff;
  delete r.diskEditsApplied;
}

/** True when a coding-mode run already applied file mutations directly on disk via tools in its current attempt. */
export function hasCodingDiskEdits(run: Run): boolean {
  // Changing permissions after a write must never turn a summary into a file to publish.
  if (run.diskEditsApplied !== undefined) return run.diskEditsApplied;
  const usedMutatingTool = run.steps.some(
    step =>
      step.taskRevision === run.taskRevision &&
      step.attempt === run.attempt &&
      (step.kind === "write" || step.kind === "merge") &&
      step.tools?.some(t => t.status === "completed" && isMutatingTool(t.name))
  );
  if (!usedMutatingTool) return false;
  return (run.changedFiles?.length ?? 0) > 0 || !run.path;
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
    case "review": return [r.members.length === 2 ? r.members[1]! : r.members[2]!];
    default: return [r.members[0]!];
  }
}

function invocation(board: Board, run: Run, bot: Bot, source: string): Invocation {
  const assign = run.stage === "plan" && run.dispatch === "chief";
  const task = run.assignment?.writers.find(w => w.botId === bot.id)?.task;
  // A private conversation is a UI link only. Its memory must not leak into a delegated plan.
  const group = run.teamId ? run.topicId : "";
  const data = { goal: run.goal, criteria: run.criteria, path: run.path, plan: run.plan,
    ...(run.routineId && run.dispatch === "direct" ? { scheduledAt: new Date(run.createdAt).toISOString(),
      timeZone: run.routineTimeZone ?? board.routines.find(r => r.id === run.routineId)?.timeZone } : {}),
    memory: brief(board, bot.id, group), priorIssues: run.feedback,
    ...(assign ? roster(run) : {}),
    ...(run.stage === "write" ? { original: source, previousDraft: run.artifact, task } : {}),
    ...(source && ["merge", "test", "review"].includes(run.stage) ? { original: source } : {}),
    ...(run.stage === "merge" ? { isolatedDrafts: JSON.parse(run.artifact) } : {}),
    ...(["test", "review"].includes(run.stage) ? { artifact: run.artifact } : {}),
    ...(run.stage === "review" && run.steps.at(-1)?.kind === "test" ? { testEvidence: run.steps.at(-1)?.evidence } : {}) };
  return { kind: run.stage, bot, data, assign, scheduledReport: !!run.routineId && !!(run.automatic || run.manualRoutine) && run.dispatch === "direct",
    ...resolvedModel(bot, run), limit: MAX_FINITE_STAGE_OUTPUT_TOKENS };
}

function retry(run: Run, items: string[]) {
  run.feedback = items.join("\n");
  if (!canRepair(run)) return block(run, "failed", "已达返工上限，未通过全部检查");
  run.repairs++;
  run.attempt++;
  run.digest = "";
  delete run.diskEditsApplied;
  delete run.deliveryDiff;
  delete run.changedFiles;
  run.stage = "write";
}

function attachDeliveryPreview(run: Run, sourceText: string) {
  if (hasCodingDiskEdits(run)) {
    return;
  }
  if (!run.path) {
    delete run.deliveryDiff;
    delete run.changedFiles;
    return;
  }
  run.changedFiles = [run.path];
  run.deliveryDiff = computeUnifiedDiff(sourceText, run.artifact, run.path);
}

function summarizeActorCompletion(
  run: Run,
  batchLength: number,
  answer: Answer
): { passed: boolean; summary: string; text: string; evidence?: string[] } {
  const { text } = answer;
  switch (run.stage) {
    case "plan":
      if (run.dispatch === "chief") {
        try {
          const planned = chiefPlan(run, text);
          return { passed: true, summary: planned.plan.slice(0, 240), text: planned.plan.slice(0, 1400) };
        } catch {
          const note = "首席分工无效，请重新规划。只能选择当前成员，撰写、验证和审查必须由不同成员完成。";
          return { passed: false, summary: note.slice(0, 240), text: note };
        }
      }
      return { passed: true, summary: text.trim().slice(0, 240), text: text.slice(0, 1400) };
    case "merge":
      if (text.trim() === "MERGE_CONFLICT") {
        return { passed: false, summary: "并行草稿无法自动合并", text: text.slice(0, 1400) };
      }
      return { passed: true, summary: text.trim().slice(0, 240), text: text.slice(0, 1400) };
    case "write":
      if (batchLength === 1 && run.dispatch === "direct") {
        const { passed, items } = directChecks({ ...run, artifact: text });
        return {
          passed,
          summary: text.trim().slice(0, 240),
          text: text.slice(0, 1400),
          ...(items.length ? { evidence: items } : {})
        };
      }
      return { passed: true, summary: text.trim().slice(0, 240), text: text.slice(0, 1400) };
    case "test":
    case "review": {
      const { passed, items, summary } = evidence(run, text);
      const verdict = passed ? "通过" : "需返工";
      const stepText = summary ? `${verdict}：${summary}` : verdict;
      return {
        passed,
        summary: summary || verdict,
        text: stepText,
        evidence: items
      };
    }
  }
}

type SettledActor = { actor: Bot; stepId: string; startedAt: number; result: Answer };

function stepOptions({ stepId, startedAt, result }: SettledActor) {
  return { id: stepId, startedAt, ...(result.tools?.length ? { tools: result.tools } : {}) };
}

function advance(
  run: Run,
  batch: SettledActor[],
  sourceText: string,
  codingMutationStep: boolean,
  codingChanges?: { changedFiles: string[]; diff: string; targetText?: string }
) {
  const first = batch[0]!;
  const { actor, result } = first;
  const { text, tokens } = result;
  switch (run.stage) {
    case "plan":
      if (run.dispatch === "chief") {
        try { Object.assign(run, chiefPlan(run, text)); }
        catch {
          const note = "首席分工无效，请重新规划。只能选择当前成员，撰写、验证和审查必须由不同成员完成。";
          record(run, actor, tokens, note, false, [], stepOptions(first));
          block(run, "paused", note);
          break;
        }
      } else run.plan = text.slice(0, 4096);
      record(run, actor, tokens, run.plan, true, [], stepOptions(first));
      run.stage = "write";
      if (run.planOnly) block(run, "planned", "计划已生成，等待确认执行");
      break;
    case "write":
    case "merge": {
      if (run.stage === "merge" && text.trim() === "MERGE_CONFLICT") {
        record(run, actor, tokens, text, false, [], stepOptions(first));
        block(run, "conflict", "并行草稿无法自动合并，调整目标后重试");
        break;
      }
      if (batch.length > 1) {
        for (const item of batch) {
          record(run, item.actor, item.result.tokens, item.result.text, true, [], stepOptions(item));
        }
        run.artifact = JSON.stringify(batch.map(b => b.result.text));
        run.stage = "merge";
      } else {
        run.artifact = text;
        if (codingMutationStep && codingChanges) {
          run.diskEditsApplied = result.tools?.some(t => t.status === "completed" &&
            (t.name === "edit" || t.name === "write" || (t.name === "bash" && codingChanges.changedFiles.length > 0))) ?? false;
          run.changedFiles = codingChanges.changedFiles;
          run.deliveryDiff = codingChanges.diff;
          // Evaluate text checks on the delivered file, never on the worker's summary.
          if (run.diskEditsApplied && codingChanges.targetText && codingChanges.changedFiles.includes(run.path)) {
            run.artifact = codingChanges.targetText;
          }
        }
        run.digest = fingerprint(run);
        if (run.dispatch === "direct") {
          const { passed, items } = directChecks(run);
          record(run, actor, tokens, text, passed, items, stepOptions(first));
          if (!passed) retry(run, items);
          else {
            attachDeliveryPreview(run, sourceText);
            block(run, "approval", "单独指派已交稿，请人工验收。未经过其他助手审查。");
          }
          break;
        }
        record(run, actor, tokens, text, true, [], stepOptions(first));
        run.stage = run.members.length >= 3 ? "test" : "review";
      }
      break;
    }
    case "test":
    case "review": {
      const { passed, items, summary, explicitSummary } = evidence(run, text);
      const verdict = passed ? "通过" : "需返工";
      record(run, actor, tokens, summary ? `${verdict}：${summary}` : verdict, passed, items, stepOptions(first));
      if (!passed) retry(run, explicitSummary ? [explicitSummary, ...items] : (items.length ? items : (summary ? [summary] : [])));
      else if (run.stage === "test") run.stage = "review";
      else {
        attachDeliveryPreview(run, sourceText);
        const approvalNote = hasCodingDiskEdits(run)
          ? "代码改动已执行，等待确认"
          : run.path
          ? `等待确认写入 ${outputName(run)}`
          : run.changedFiles?.length
            ? `等待确认 ${run.changedFiles.length} 个文件改动`
            : "等待确认接收文稿";
        block(run, "approval", approvalNote);
      }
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
    const source = await original(root, run.path, access.privateRoots);
    if (run.baseline && source.digest !== run.baseline) {
      await access.update(r => block(r, "conflict", "项目已在外部修改，重新读取并验证后才可交付"));
      return;
    }
    const toolPolicy = effectiveToolPolicy(run);
    const deliveryMode = effectiveDeliveryMode(run);
    // A proposal is generated in memory. Even a test command can write to the original tree.
    const executionPolicy = allowsCodeChanges(toolPolicy) && deliveryMode === "proposal" ? "read_only" : toolPolicy;
    const allowedTools = toolsForStep(run.stage, executionPolicy, { parallelBatchSize: actorsNow.length });
    const parallelDowngraded = allowsCodeChanges(executionPolicy) && run.stage === "write" && actorsNow.length > 1;
    const codingMutationStep = allowsCodeChanges(executionPolicy) && (run.stage === "write" || run.stage === "merge") && !parallelDowngraded;
    const stepIds = actorsNow.map(() => uuid());
    const startedTimes: number[] = [];
    const reconfigure = deadline.beginStage(run, allowedTools.some(isMutatingTool), actorsNow.length > 1);

    const baseRequests = actorsNow.map(actor => invocation(board, run, actor, source.text));
    const reservations = baseRequests.map(q => Buffer.byteLength(JSON.stringify(q)) + 512);
    const estimate = reservations.reduce((n, size) => n + size, 0);
    let reserved = 0;
    let unlimitedTime = false;
    await access.update(r => {
      if (reconfigure && effectiveToolPolicy(r) === "full_access" && effectiveDeliveryMode(r) === "direct") {
        deadline.sync(r);
        return;
      }
      // The unlimited sentinel applies to the aggregate. Keep finite reservations for interrupted calls.
      const remaining = r.maxTokens === 0 ? Infinity : r.maxTokens - r.tokens - estimate;
      if ((r.maxRequests > 0 && r.requests + baseRequests.length > r.maxRequests) || remaining < 128 * baseRequests.length ||
          deadline.signal.aborted || remainingTime(r) <= 0) {
        block(r, "budget", "额度不足，调整预算后可继续");
        return;
      }
      for (const [i, q] of baseRequests.entries()) {
        q.limit = Math.min(q.limit, Math.floor(remaining / baseRequests.length));
        reservations[i] = reservations[i]! + Math.min(q.limit, RESERVE_OUTPUT_CAP_TOKENS);
      }
      r.requests += baseRequests.length;
      r.baseline = source.digest;
      reserved = reservations.reduce((n, size) => n + size, 0);
      r.tokens += reserved; // retained conservatively if a process exits before settlement
      unlimitedTime = r.maxSeconds === 0;
      // Leave the actual output ceiling to each selected provider, without reserving an infinite count.
      if (r.maxTokens === 0) for (const q of baseRequests) q.limit = Number.MAX_SAFE_INTEGER;
    });
    if (!reserved && reconfigure?.aborted) continue;
    if (!reserved || signal.aborted) return;

    const releaseWriter = codingMutationStep && access.writers
      ? await access.writers.enter(root, true)
      : undefined;

    const callTimeout = unlimitedTime ? new AbortController() : undefined;
    const callTimer = callTimeout ? setTimeout(
      () => callTimeout.abort(new DOMException("upstream call timed out", "TimeoutError")),
      UNLIMITED_CALL_TIMEOUT_MS
    ).unref() : undefined;
    const callSignal = AbortSignal.any([combined, ...(callTimeout ? [callTimeout.signal] : []), ...(reconfigure ? [reconfigure] : [])]);
    const stageRunSnapshot = structuredClone(run);
    let results: PromiseSettledResult<Answer>[];
    let after: Awaited<ReturnType<typeof original>> | undefined;
    let readError: unknown;
    const limited = new Map<number, number>();
    let codingChanges: (Awaited<ReturnType<typeof captureCodingDiff>> & { targetText?: string }) | undefined;
    try {
      const baseline = codingMutationStep ? await captureCodingBaseline(root, access.privateRoots) : undefined;
      if (signal.aborted) return;
      results = await Promise.allSettled(
        baseRequests.map(async (baseRequest, i) => {
          const actor = actorsNow[i]!;
          const stepId = stepIds[i]!;
          const startedAt = Date.now();
          startedTimes[i] = startedAt;
          const assignedTask = run.assignment?.writers.find(w => w.botId === actor.id)?.task;
          access.actors?.onStarted({
            stepId,
            startedAt,
            runId: run.id,
            topicId: run.topicId,
            botId: actor.id,
            kind: run.stage,
            attempt: run.attempt,
            taskRevision: run.taskRevision,
            ...(assignedTask ? { assignedTask } : {}),
            modelId: baseRequest.modelId,
            providerId: baseRequest.providerId
          });
          const wiredRequest: Invocation = {
            ...baseRequest,
            cwd: root,
            ...(access.privateRoots ? { privateRoots: access.privateRoots } : {}),
            allowedTools,
            toolPolicy,
            deliveryMode,
            reserveFollowup: async used => {
              if (callSignal.aborted || limited.has(i) || !Number.isSafeInteger(used) || used < 0) return false;
              let granted = false;
              await access.update(r => {
                const prior = reservations[i]!;
                const available = r.maxTokens === 0 ? Infinity : r.maxTokens - (r.tokens - prior) - used;
                if ((r.maxRequests > 0 && r.requests >= r.maxRequests) || available < 128 || remainingTime(r) <= 0) {
                  limited.set(i, used || prior);
                  return;
                }
                const next = Math.max(prior, used + Math.min(available, RESERVE_OUTPUT_CAP_TOKENS));
                r.tokens += next - prior;
                reserved += next - prior;
                reservations[i] = next;
                r.requests++;
                granted = true;
              });
              return granted;
            },
            ...(parallelDowngraded ? { parallelDowngraded: true } : {}),
            onDelta: delta => {
              access.actors?.onDelta({
                stepId,
                runId: run.id,
                topicId: run.topicId,
                botId: actor.id,
                delta
              });
            },
            onTool: event => {
              access.actors?.onTool({
                stepId,
                runId: run.id,
                topicId: run.topicId,
                botId: actor.id,
                event
              });
            },
            ...(access.actors?.approveTool
              ? {
                  approveTool: (toolName: string, input: unknown) =>
                    access.actors!.approveTool!({
                      runId: run.id,
                      topicId: run.topicId,
                      stepId,
                      botId: actor.id,
                      botName: actor.name,
                      toolName,
                      input,
                      allowedTools,
                      cwd: root,
                      taskRevision: run.taskRevision,
                      signal: callSignal
                    })
                }
              : {})
          };
          try {
            const answer = await ask(wiredRequest, callSignal, keyFor(keys, baseRequest), access.owner);
            const completed = summarizeActorCompletion(stageRunSnapshot, baseRequests.length, answer);
            access.actors?.onCompleted({
              stepId,
              runId: run.id,
              topicId: run.topicId,
              botId: actor.id,
              kind: run.stage,
              passed: completed.passed,
              summary: completed.summary,
              text: completed.text,
              ...(completed.evidence ? { evidence: completed.evidence } : {}),
              ...(answer.tools?.length ? { tools: answer.tools.slice(0, 24) } : {}),
              tokens: answer.tokens,
              durationMs: Math.max(0, Date.now() - startedAt)
            });
            return answer;
          } catch (err) {
            access.actors?.onCompleted({
              stepId,
              runId: run.id,
              topicId: run.topicId,
              botId: actor.id,
              kind: run.stage,
              passed: false,
              summary: reconfigure?.aborted ? "权限已更新" : callSignal.aborted ? "已中断" : "模型未完成",
              text: reconfigure?.aborted ? "权限已更新，重新执行本步" : callSignal.aborted ? "已中断" : "模型未完成",
              tokens: 0,
              durationMs: Math.max(0, Date.now() - startedAt)
            });
            throw err;
          }
        })
      );
      if (signal.aborted) return;
      try {
        after = await original(root, run.path, access.privateRoots);
        if (codingMutationStep && results.every(result => result.status === "fulfilled")) {
          const changes = await captureCodingDiff(root, run.path, source.text, {
            afterText: after.text, ...(baseline ? { baseline } : {}),
            ...(access.privateRoots ? { privateRoots: access.privateRoots } : {})
          });
          codingChanges = { ...changes, targetText: after.text };
        }
      } catch (error) {
        readError = error;
      }
    } finally {
      clearTimeout(callTimer);
      releaseWriter?.();
    }
    if (signal.aborted) return;

    await access.update(r => {
      const succeeded: SettledActor[] = results.flatMap((outcome, i) =>
        outcome.status === "fulfilled" ? [{ actor: actorsNow[i]!, stepId: stepIds[i]!, startedAt: startedTimes[i]!, result: outcome.value }] : []
      );
      const error = results.find(result => result.status === "rejected");
      // Settle every known charge, even when another parallel call was interrupted or post-read fails.
      r.tokens += results.reduce((n, result, i) => n + (result.status === "fulfilled" ? result.value.tokens : limited.get(i) ?? reservations[i]!), 0) - reserved;
      if (deadline.signal.aborted || remainingTime(r) <= 0) {
        block(r, "budget", "运行时长已用完，调整预算后可继续"); return;
      }
      if (reconfigure?.aborted) return;
      if (limited.size > 0) {
        block(r, "budget", "工具调用后的模型请求已达预算上限，调整后可继续"); return;
      }
      if (error) {
        const missing = error.reason instanceof HostError && error.reason.code === "PROVIDER_SECRET_MISSING";
        block(r, "paused", missing ? "请重新提供本次模型授权" : "模型未完成，已保守保留本次额度；请检查模型与授权");
        return;
      }
      if (readError !== undefined) return;
      if (codingMutationStep) {
        // Intentional tool edits in coding write/merge re-baseline the file snapshot.
        r.baseline = after!.digest;
      } else if (source.digest !== after!.digest) {
        block(r, "conflict", "项目内容已变化，本步结果失效"); return;
      }
      if ((r.maxTokens > 0 && r.tokens > r.maxTokens) || (r.maxRequests > 0 && r.requests > r.maxRequests)) {
        block(r, "budget", "本步结算超过预算，未采纳结果"); return;
      }
      advance(r, succeeded, source.text, codingMutationStep, codingChanges);
    });
    if (readError !== undefined) throw readError;
  }
}
