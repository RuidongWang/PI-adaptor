import { realpath } from "node:fs/promises";
import { HostError } from "../errors.js";
import type { HostState } from "../server/host-state.js";
import { requestDigest } from "../server/idempotency.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import { uuid } from "../util/id.js";
import { original, ProjectWriters, publish, validatePath } from "./delivery.js";
import type { ActorToolEvent, Ask } from "./model.js";
import { block, execute, hasCodingDiskEdits, resetProduct, TaskDeadline, type ActorHooks } from "./runner.js";
import {
  active,
  allowsCodeChanges,
  binding,
  brief,
  budget,
  canRepair,
  conflict,
  credentials,
  discussionContext,
  draft,
  effectiveApprovalMode,
  effectiveChatReadOnlyTools,
  effectiveDeliveryMode,
  effectiveToolPolicy,
  field,
  find,
  increasesBudget,
  integer,
  invalid,
  keyFor,
  manage,
  parseApprovalMode,
  parseDeliveryMode,
  parseToolPolicy,
  resolvedModel,
  strings,
  taskDefaults,
  teamPlan,
  terminal,
  usedModel,
  type ActiveActorState,
  type Board,
  type Input,
  type Message,
  type Topic,
  type ProviderKeys,
  type Routine,
  type Run,
  type Stage,
  type StepToolTrace
} from "./state.js";
import type { ProviderStore } from "../providers/store.js";
import { validateModelAccess } from "./model-routing.js";
import { SpaceStore, type Scope } from "./store.js";
import { install, portable, preview } from "./templates.js";
import { authorizedDelivery } from "./verification.js";
import { improvement, interruptReview, loadImprovement } from "./reflection.js";
import { IdleReviews } from "./idle-review.js";
import { botDesignRequest, createFromDesign, currentDesign, interruptDesign, parseBotDesign } from "./bot-designer.js";
import { Discussion } from "./discussion.js";
import { isMutatingTool, toolsForStep } from "./tool-guard.js";
import { WorkspaceApprovalManager } from "./approval.js";
import { deliverRoutineResult, editRoutine, hasRoutineDestination, makeRoutine, nextFire, routineRun, type RoutineResult } from "./routines.js";

const MAX_ACTIVE_ACTOR_TEXT_CHARS = 262_144;
const MAX_ACTIVE_ACTOR_TOOLS = 24;

export type Dependencies = {
  providers?: Pick<ProviderStore, "list">;
  dataDir: string;
  hostState?: HostState;
  hostShared?: boolean;
  privateRoots?: readonly string[];
  project: (id: string) => Promise<string>;
  authorized: (owner: string) => Promise<boolean>;
  deviceAuthorized?: (deviceId: string) => Promise<boolean>;
  notifyResult?: (result: RoutineResult) => Promise<void>;
  notify: (scope: Scope, revision: number) => Promise<void>;
  emitEvent?: (kind: string, payload: Record<string, unknown>) => Promise<void>;
  ask: Ask;
  writers?: ProjectWriters;
  hostBusy?: () => boolean;
};
type Job = { controller: AbortController; work: Promise<void>; deadline: TaskDeadline | undefined; authorizedBy: string | undefined };
type Grant = { until: number; remaining: number; keys: ProviderKeys; scope: Scope; expiry: AbortSignal };
// Only an explicit empty ID is the library. Missing or whitespace project IDs are invalid.
const projectScope = (id: unknown) => id === "" ? "" : field(id);
const projectGate = (scope: Scope) => `project:${scope.owner}:${scope.projectId}`;
const ownerGate = (owner: string) => `owner:${owner}`;
const unavailable = () => new HostError("CAPABILITY_UNAVAILABLE", "workspace unavailable");

function isLibraryMutation(scope: Scope, p: Input): boolean {
  return !scope.projectId
    || p.action === "bot"
    || p.action === "team"
    || p.action === "import"
    || p.action === "taskBudgetDefaults"
    || p.action === "createDesignedBot"
    || (p.action === "remove" && (p.target === "bot" || p.target === "team"));
}

export class Workspace {
  private readonly store: SpaceStore;
  private readonly writers: ProjectWriters;
  private readonly approvals: WorkspaceApprovalManager;
  private readonly activeActors = new Map<string, ActiveActorState>();
  private readonly gates = new KeyedMutex();
  private readonly jobs = new Map<string, Job>();
  private readonly reviews: IdleReviews;
  // Intentionally not in SQLite. Delegation ends on expiry, revocation, use limit or host exit.
  private readonly grants = new Map<string, Grant>();
  // Keychain credentials never enter a board, receipt, notification, or background job on disk.
  private readonly routineKeys = new Map<string, ProviderKeys>();
  private timer: NodeJS.Timeout | undefined;
  private tick: Promise<void> | undefined;
  private stopping = false;
  constructor(private readonly deps: Dependencies) {
    this.store = new SpaceStore(
      deps.hostState ?? deps.dataDir,
      deps.notify,
      deps.hostShared !== undefined ? { hostShared: deps.hostShared } : {}
    );
    this.reviews = new IdleReviews(this.store, this.gates, s => this.root(s), deps.ask,
      () => this.stopping || this.jobs.size > 0 || !!this.deps.hostBusy?.());
    this.writers = deps.writers ?? new ProjectWriters();
    this.approvals = new WorkspaceApprovalManager((kind, payload) => this.emitWorkspaceEvent(kind, payload));
  }
  private emitWorkspaceEvent(kind: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.deps.emitEvent) return Promise.resolve();
    return this.deps.emitEvent(kind, payload).catch(() => undefined);
  }
  private emitRunUpdated(projectId: string, run: Run, revision: number) {
    if (!projectId) return;
    void this.emitWorkspaceEvent("workspace.run.updated", {
      projectId,
      runId: run.id,
      topicId: run.topicId,
      status: run.status,
      stage: run.stage,
      note: run.note,
      requests: run.requests,
      tokens: run.tokens,
      elapsed: run.elapsed,
      repairs: run.repairs,
      ...(run.assignment ? { assignment: run.assignment } : {}),
      ...(run.changedFiles ? { changedFiles: run.changedFiles } : {}),
      ...(run.deliveryDiff !== undefined ? { deliveryDiff: run.deliveryDiff } : {}),
      revision
    });
  }
  private trackActorStarted(
    projectId: string,
    info: {
      stepId: string;
      startedAt?: number;
      runId: string;
      topicId: string;
      botId: string;
      kind: Stage | "chat";
      attempt: number;
      taskRevision: number;
      assignedTask?: string;
      modelId: string;
      providerId: string;
    }
  ) {
    const state: ActiveActorState = {
      projectId,
      runId: info.runId,
      topicId: info.topicId,
      stepId: info.stepId,
      botId: info.botId,
      kind: info.kind,
      attempt: info.attempt,
      taskRevision: info.taskRevision,
      ...(info.assignedTask ? { assignedTask: info.assignedTask } : {}),
      modelId: info.modelId,
      providerId: info.providerId,
      startedAt: info.startedAt ?? Date.now(),
      text: "",
      tools: []
    };
    this.activeActors.set(info.stepId, state);
    void this.emitWorkspaceEvent("workspace.actor.started", {
      projectId,
      startedAt: state.startedAt,
      runId: info.runId,
      topicId: info.topicId,
      stepId: info.stepId,
      botId: info.botId,
      kind: info.kind,
      attempt: info.attempt,
      taskRevision: info.taskRevision,
      ...(info.assignedTask ? { assignedTask: info.assignedTask } : {}),
      modelId: info.modelId,
      providerId: info.providerId
    });
  }
  private trackActorDelta(
    projectId: string,
    info: { stepId: string; runId: string; topicId: string; botId: string; delta: string }
  ) {
    const actor = this.activeActors.get(info.stepId);
    if (!info.delta || !actor || actor.projectId !== projectId) return;
    if (actor.text.length < MAX_ACTIVE_ACTOR_TEXT_CHARS) {
      actor.text = (actor.text + info.delta).slice(0, MAX_ACTIVE_ACTOR_TEXT_CHARS);
    }
    void this.emitWorkspaceEvent("workspace.actor.delta", {
      projectId,
      runId: info.runId,
      topicId: info.topicId,
      stepId: info.stepId,
      botId: info.botId,
      delta: info.delta
    });
  }
  private trackActorTool(
    projectId: string,
    info: { stepId: string; runId: string; topicId: string; botId: string; event: ActorToolEvent }
  ) {
    const actor = this.activeActors.get(info.stepId);
    if (!actor || actor.projectId !== projectId) return;
    const idx = actor.tools.findIndex(t => t.toolCallId === info.event.toolCallId);
    const next = {
      toolCallId: info.event.toolCallId,
      toolName: info.event.toolName,
      status: info.event.status,
      ...(info.event.inputSummary !== undefined ? { inputSummary: info.event.inputSummary } : {}),
      ...(info.event.outputPreview !== undefined ? { outputPreview: info.event.outputPreview } : {}),
      ...(info.event.durationMs !== undefined ? { durationMs: info.event.durationMs } : {})
    };
    if (idx >= 0) {
      actor.tools[idx] = { ...actor.tools[idx]!, ...next };
    } else if (actor.tools.length < MAX_ACTIVE_ACTOR_TOOLS) {
      actor.tools.push(next);
    }
    void this.emitWorkspaceEvent("workspace.actor.tool", {
      projectId,
      runId: info.runId,
      topicId: info.topicId,
      stepId: info.stepId,
      botId: info.botId,
      toolCallId: info.event.toolCallId,
      toolName: info.event.toolName,
      status: info.event.status,
      ...(info.event.inputSummary !== undefined ? { inputSummary: info.event.inputSummary } : {}),
      ...(info.event.outputPreview !== undefined ? { outputPreview: info.event.outputPreview } : {}),
      ...(info.event.durationMs !== undefined ? { durationMs: info.event.durationMs } : {})
    });
  }
  private trackActorCompleted(
    projectId: string,
    info: {
      stepId: string;
      runId: string;
      topicId: string;
      botId: string;
      kind: Stage | "chat";
      passed?: boolean;
      summary: string;
      text: string;
      evidence?: string[];
      tools?: StepToolTrace[];
      tokens: number;
      durationMs: number;
    }
  ) {
    if (!this.activeActors.delete(info.stepId)) return;
    void this.emitWorkspaceEvent("workspace.actor.completed", {
      projectId,
      runId: info.runId,
      topicId: info.topicId,
      stepId: info.stepId,
      botId: info.botId,
      kind: info.kind,
      ...(info.passed !== undefined ? { passed: info.passed } : {}),
      summary: info.summary,
      text: info.text,
      ...(info.evidence !== undefined ? { evidence: info.evidence } : {}),
      ...(info.tools !== undefined ? { tools: info.tools } : {}),
      tokens: info.tokens,
      durationMs: info.durationMs
    });
  }
  private clearActiveActorsFor(predicate: (actor: ActiveActorState) => boolean) {
    for (const [stepId, actor] of [...this.activeActors.entries()]) {
      if (predicate(actor)) this.activeActors.delete(stepId);
    }
  }
  migrateAllOwnersToHost(existingProjects?: ReadonlySet<string>) {
    return this.store.migrateAllOwnersToHost(existingProjects);
  }
  private withGate<T>(scope: Scope, library: boolean, work: () => Promise<T>): Promise<T> {
    if (!library) return this.gates.run(projectGate(scope), work);
    return this.gates.run(ownerGate(scope.owner), () =>
      scope.projectId ? this.gates.run(projectGate(scope), work) : work()
    );
  }
  pruneReceipts(now = new Date()): number {
    return this.stopping ? 0 : this.store.pruneReceipts(now);
  }
  start(existingProjects?: ReadonlySet<string>) {
    this.store.open(existingProjects);
    for (const { scope, board } of this.store.restore(existingProjects)) {
      let changed = interruptReview(board, "主机重启，复盘已中断，未自动重试。");
      const interrupted: RoutineResult[] = [];
      if (interruptDesign(board, "主机重启，请重新生成助手。")) changed = true;
      for (const r of board.runs) {
        if (!active(r) && !r.confirmation) continue;
        // Do not charge offline server downtime against the run's execution clock.
        r.startedAt = 0;
        if ((r.automatic || r.manualRoutine) && r.dispatch === "direct" && r.routineId && !r.confirmation) {
          block(r, "failed", "主机重启中断了执行，未重试本次任务。已执行的工具操作不会回滚，请核对。");
          const result = deliverRoutineResult(board, r);
          if (result && r.notifyOnResult && this.deps.notifyResult) interrupted.push(result);
          changed = true;
          continue;
        }
        r.status = "uncertain";
        r.note = r.confirmation ? "主机重启，请核对交付文件；不会自动重复写入" : "上次执行中断，请核对后再继续";
        changed = true;
      }
      for (const schedule of board.routines) {
        if (!schedule.enabled || !schedule.needsAuthorization) continue;
        schedule.enabled = false;
        schedule.issue = "主机重启后需重新授权模型密钥";
        changed = true;
      }
      for (const topic of board.topics) if (topic.pending) {
        delete topic.pending;
        topic.error = topic.discussion?.mode === "operate" ? "讨论中断，请核对已允许的操作，主机不会自动重试。" : "回复中断，未自动重发";
        delete topic.discussion;
        changed = true;
      }
      if (changed) this.store.commit(scope, board, undefined, { archiveResults: true, pendingNotices: interrupted });
    }
    this.timer = setInterval(() => {
      if (!this.tick) this.tick = this.due(Date.now()).catch(() => undefined).finally(() => { this.tick = undefined; });
    }, 15000);
    this.timer.unref();
  }
  foreground() { this.reviews.foreground(); }
  async close() {
    this.stopping = true;
    clearInterval(this.timer);
    this.grants.clear();
    this.routineKeys.clear();
    await this.approvals.supersedeAll();
    this.activeActors.clear();
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([this.tick, this.reviews.close()]);
    await Promise.allSettled([...this.jobs.values()].map(job => job.work));
    this.store.close();
  }
  private async root(scope: Scope) {
    if (this.stopping) throw unavailable();
    if (!await this.deps.authorized(scope.owner)) throw new HostError("UNAUTHORIZED");
    if (!scope.projectId) return ""; // Authenticated library requests never resolve a filesystem path.
    const root = await realpath(await this.deps.project(scope.projectId));
    if (this.stopping) throw unavailable();
    return root;
  }
  private snapshot(scope: Scope) {
    const b = this.store.read(scope);
    const activeActors = scope.projectId
      ? [...this.activeActors.values()].filter(actor => actor.projectId === scope.projectId).map(actor => structuredClone(actor))
      : [];
    const pendingApprovals = scope.projectId ? this.approvals.pendingForProject(scope.projectId) : [];
    return {
      ...b,
      routines: b.routines.map(({ authorizedBy: _device, needsAuthorization, ...item }) => ({
        ...item, ...(needsAuthorization && !this.routineKeys.has(item.id) ? { needsAuthorization: true } : {})
      })),
      supportsUnlimitedReview: true,
      supportsBotDesign: true,
      supportsBotModels: true,
      supportsUnlimitedTaskTokens: true,
      supportsUnlimitedTaskBudget: true,
      supportsUnlimitedRepairs: true,
      sharedLibrary: true,
      idleReview: this.reviews.policy(scope),
      reviewStorageLimited: this.reviews.limited(b),
      delegations: b.routines.flatMap(r => {
        const grant = this.grants.get(r.id);
        return grant && grant.until > Date.now() && (grant.remaining || b.runs.some(job => job.routineId === r.id && job.automatic && active(job)))
          ? [{ id: r.id, until: grant.until, remaining: grant.remaining }]
          : [];
      }),
      activeActors,
      pendingApprovals
    };
  }
  async read(owner: string, projectId: string) {
    const scope = { owner, projectId: projectScope(projectId) };
    await this.root(scope);
    return this.snapshot(scope);
  }
  /** Never send prompts, discussion snippets, file paths or delivery contents into the cross-project cache. */
  private async inbox(owner: string) {
    if (this.stopping || !await this.deps.authorized(owner)) throw new HostError("UNAUTHORIZED");
    const visible: string[] = [];
    for (const projectId of this.store.activity.inboxProjects(owner)) {
      try { await this.deps.project(projectId); } catch { continue; }
      if (this.stopping) throw unavailable();
      visible.push(projectId);
    }
    if (!await this.deps.authorized(owner)) throw new HostError("UNAUTHORIZED");
    return this.store.activity.inbox(owner, visible);
  }
  async request(owner: string, method: string, p: Input, deviceId = owner) {
    if (method === "workspace/inbox") return this.inbox(owner);
    const projectId = projectScope(p.projectId);
    if (method === "workspace/read") return this.read(owner, projectId);
    if (method === "workspace/results") {
      if (!projectId) invalid("a project is required");
      const scope = { owner, projectId };
      await this.root(scope);
      if (p.runId !== undefined) {
        const result = this.store.archivedResult(scope, field(p.runId));
        if (!result || !this.store.read(scope).topics.some(t => t.id === result.run.resultTopicId && !t.teamId && t.botId === result.run.botId)) {
          throw new HostError("NOT_FOUND", "result unavailable");
        }
        return { projectId, topicId: result.run.resultTopicId, run: result.run, messages: [result.message] };
      }
      return this.store.earlierResults(scope, field(p.topicId), integer(p.before, 1, Number.MAX_SAFE_INTEGER));
    }
    if (method === "workspace/approve") {
      if (!projectId) invalid("a project is required");
      await this.root({ owner, projectId });
      return this.approvals.respond(projectId, p);
    }
    if (method === "workspace/steps") {
      if (!projectId) invalid("a project is required");
      const scope = { owner, projectId };
      await this.root(scope);
      return this.store.earlierSteps(scope, field(p.runId), integer(p.before, 1, Number.MAX_SAFE_INTEGER));
    }
    if (method === "workspace/apply") return this.apply(owner, p, deviceId);
    if (method === "workspace/preview") { await this.root({ owner, projectId }); return preview(p); }
    if (method === "workspace/export") return { manifest: portable(await this.read(owner, projectId), field(p.teamId)) };
    return invalid("unsupported method");
  }
  async apply(owner: string, p: Input, deviceId = owner) {
    const scope = { owner, projectId: projectScope(p.projectId) };
    const receipt = { key: field(p.key, 240), digest: requestDigest(p) };
    const rev = integer(p.expectedRevision, 0, Number.MAX_SAFE_INTEGER);
    const keys = credentials(p);
    if (scope.projectId && p.action === "accept") {
      return this.acceptRun(scope, p, receipt, rev, keys);
    }
    return this.withGate(scope, isLibraryMutation(scope, p), async () => {
      await this.root(scope);
      if (scope.projectId && p.action === "taskBudgetDefaults") invalid("task defaults belong to the shared library");
      if (!scope.projectId && !(p.action === "bot" || p.action === "team" || p.action === "import" || p.action === "taskBudgetDefaults" ||
          (p.action === "remove" && (p.target === "bot" || p.target === "team")))) invalid("a project is required");
      if (this.store.duplicate(scope, receipt)) return this.snapshot(scope);
      const board = this.store.read(scope);
      // Starting a background review can race the user's stop tap. Only the exact grant may be revoked across revisions.
      const stoppingReview = p.action === "idleReview" && p.enabled === false && rev < board.revision &&
        !!p.id && p.id === this.reviews.policy(scope)?.id;
      const reducingReview = p.action === "reviewSetting" && p.enabled === false && rev < board.revision &&
        !!p.grantId && p.grantId === this.reviews.policy(scope)?.id;
      // A reply may land between the tap and the stop request. The exact round ID is checked under this gate.
      const stoppingDiscussion = p.action === "stopDiscussion" && rev < board.revision;
      if (board.revision !== rev && !stoppingReview && !reducingReview && !stoppingDiscussion) conflict("workspace changed; refresh before confirming");
      if ((p.action === "runRoutineNow" || p.action === "discuss") && this.deps.deviceAuthorized && !await this.deps.deviceAuthorized(deviceId)) {
        throw new HostError("UNAUTHORIZED");
      }
      const participants = await validateModelAccess(board, p, keys, this.deps.providers);
      if (p.action !== "reviewSetting") this.reviews.touch();
      const updatedRunIds: string[] = [];
      const after = p.action === "discuss"
        ? this.startDiscussion(scope, board, p, keys, deviceId, participants)
        : this.change(scope, board, p, keys, updatedRunIds, deviceId);
      const cleanup = (["idleReview", "reviewSetting"].includes(String(p.action)) && p.enabled === false) ||
        ["cancel", "remove", "pause", "revoke", "discardBotDesign", "stopDiscussion"].includes(String(p.action)) ||
        (p.action === "routineSettings" && p.enabled !== true);
      this.store.commit(scope, board, receipt, { maxBytes: cleanup ? 920000 : 670000,
        ...(p.action === "remove" && p.target === "topic" ? { removedTopic: field(p.id) } : {}),
        ...(p.action === "remove" && p.target === "run" ? { removedRun: field(p.id) } : {}) });
      if (scope.projectId) {
        for (const runId of updatedRunIds) {
          const run = board.runs.find(item => item.id === runId);
          if (run) this.emitRunUpdated(scope.projectId, run, board.revision);
        }
      }
      await after?.();
      return this.snapshot(scope);
    });
  }
  private async acceptRun(
    scope: Scope,
    p: Input,
    receipt: { key: string; digest: string },
    rev: number,
    keys: ProviderKeys
  ) {
    const applyMode = parseDeliveryMode(p.applyMode);
    const preflight = await this.gates.run(projectGate(scope), async () => {
      const root = await this.root(scope);
      if (this.store.duplicate(scope, receipt)) return { done: this.snapshot(scope) };
      const board = this.store.read(scope);
      if (board.revision !== rev) conflict("workspace changed; refresh before confirming");
      await validateModelAccess(board, p, keys, this.deps.providers);
      this.reviews.touch();
      const r = find(board.runs, p.id);
      authorizedDelivery(r, p.digest);
      const diskAlreadyApplied = hasCodingDiskEdits(r);
      if (diskAlreadyApplied && applyMode === "proposal") conflict("tool edits are already applied");
      return { root, runId: r.id, path: r.path, diskAlreadyApplied };
    });
    if ("done" in preflight) return preflight.done;

    const release = preflight.path ? await this.writers.enter(preflight.root, true) : undefined;
    try {
      const current = await original(preflight.root, preflight.path, this.deps.privateRoots).catch(() => null);
      const prepared = await this.gates.run(projectGate(scope), async () => {
        if (this.store.duplicate(scope, receipt)) return { done: this.snapshot(scope) };
        const board = this.store.read(scope);
        if (board.revision !== rev) conflict("workspace changed; refresh before confirming");
        const r = find(board.runs, preflight.runId);
        const verified = authorizedDelivery(r, p.digest);
        // A changed input invalidates BOTH approvals even if the file is later restored.
        if (current?.digest !== r.baseline) {
          r.digest = "";
          delete r.confirmation;
          block(r, "conflict", "文件或目录已变化，未写入。请核对路径，重新执行并验证后再交付。");
          this.store.commit(scope, board);
          this.emitRunUpdated(scope.projectId, r, board.revision);
          conflict("project changed; revalidate before delivery");
        }
        if (preflight.diskAlreadyApplied) {
          delete r.confirmation;
          r.status = verified ? "completed" : "accepted";
          r.note = verified ? "文本断言及独立审查通过，用户已确认交付" : "用户已确认代码改动交付";
          this.store.commit(scope, board, receipt);
          this.emitRunUpdated(scope.projectId, r, board.revision);
          return { done: this.snapshot(scope) };
        }
        // Commit the side-effect intent before touching the filesystem. A lost ACK can never repeat a write.
        r.confirmation = receipt.key;
        r.status = "uncertain";
        r.note = "正在核对交付，结果不明时请手动检查目标文件";
        this.store.commit(scope, board, receipt);
        this.emitRunUpdated(scope.projectId, r, board.revision);
        return { run: structuredClone(r), verified };
      });
      if ("done" in prepared) return prepared.done;

      let linked = false;
      let deliveredPath = "";
      try {
        deliveredPath = await publish(preflight.root, prepared.run, async () => {
          if (await this.root(scope) !== preflight.root) conflict("project changed");
        }, () => { linked = true; }, {
          ...(applyMode !== undefined ? { applyMode } : {}),
          ...(this.deps.privateRoots !== undefined ? { privateRoots: this.deps.privateRoots } : {})
        });
      } catch (error) {
        // Once the link was created, a failed fsync/readback is ambiguous. Never authorize a retry.
        if (!linked) {
          await this.gates.run(projectGate(scope), async () => {
            const board = this.store.read(scope);
            const r = board.runs.find(item => item.id === preflight.runId);
            if (r && r.confirmation === receipt.key) {
              r.digest = "";
              delete r.confirmation;
              block(r, "conflict", "文件或目录已变化，未写入。请核对路径，重新执行并验证后再交付。");
              this.store.commit(scope, board);
              this.emitRunUpdated(scope.projectId, r, board.revision);
            }
          });
          conflict("project changed; revalidate before delivery");
        }
        throw error;
      }

      return this.gates.run(projectGate(scope), async () => {
        const board = this.store.read(scope);
        const r = board.runs.find(item => item.id === preflight.runId);
        if (r && r.confirmation === receipt.key) {
          delete r.confirmation;
          if (deliveredPath) r.changedFiles = [deliveredPath];
          r.status = prepared.verified ? "completed" : "accepted";
          r.note = prepared.verified ? "文本断言及独立审查通过，用户已确认交付" : "用户人工接收；模型意见不等于已执行项目测试";
          this.store.commit(scope, board);
          this.emitRunUpdated(scope.projectId, r, board.revision);
        }
        return this.snapshot(scope);
      });
    } finally { release?.(); }
  }
  private change(
    scope: Scope,
    b: Board,
    p: Input,
    keys: ProviderKeys,
    updatedRunIds: string[],
    deviceId: string
  ): (() => void | Promise<void>) | undefined {
    switch (p.action) {
      case "taskBudgetDefaults": {
        const keys = [
          "maxRequests", "maxTokens", "maxSeconds", "maxRepairs", "unlimitedRepairs",
          "toolPolicy", "approvalMode", "deliveryMode", "chatReadOnlyTools"
        ];
        if (!keys.some(key => p[key] !== undefined)) invalid("missing task budget");
        b.taskBudgetDefaults = taskDefaults(p, b.taskBudgetDefaults);
        return;
      }
      case "reviewSetting": return this.reviews.setting(scope, b, p);
      case "designBot": return this.design(scope, b, p, keys);
      case "createDesignedBot": case "discardBotDesign": {
        const design = b.botDesign;
        if (!design || design.id !== p.id) conflict("design changed");
        if (p.action === "createDesignedBot") { createFromDesign(b, design, p, false); return; }
        delete b.botDesign;
        return () => this.jobs.get(design.id)?.controller.abort();
      }
      case "idleReview": {
        if (p.enabled === true && this.reviews.limited(b)) throw new HostError("PAYLOAD_TOO_LARGE");
        return this.reviews.configure(scope, b, p, keys[0]);
      }
      case "improve": {
        improvement(b, p.id);
        if (b.runs[0]) updatedRunIds.push(b.runs[0].id);
        return;
      }
      case "import": install(b, preview(p)); return;
      case "send": {
        this.capacity(b);
        if (Buffer.byteLength(JSON.stringify(b)) > 670000) throw new HostError("PAYLOAD_TOO_LARGE", "archive older conversations first");
        const topic = find(b.topics, p.topicId);
        if (topic.pending) conflict("reply already pending");
        const member = find(topic.members, p.botId || topic.coordinator);
        const settings = resolvedModel(member, binding(p));
        const key = keyFor(keys, settings);
        const id = uuid();
        const replyMessageId = uuid();
        const chatTools = toolsForStep("chat", "none", {
          chatReadOnlyTools: effectiveChatReadOnlyTools(b.taskBudgetDefaults, topic)
        });
        topic.messages.push({ id, text: field(p.text, 8192), author: "user", at: Date.now(), tokens: 0 });
        topic.pending = id;
        delete topic.discussionStopped;
        delete topic.error;
        const data = { ...discussionContext(b, topic), memory: brief(b, member.id, topic.id, !!topic.botId),
          messages: topic.messages.slice(-12).map(({ id, text, author, at, tokens }) => ({ id, text, author, at, tokens })) };
        return () => this.spawn(id, async signal => {
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
          let full = false;
          let started = false;
          const startedAt = Date.now();
          const result = await this.root(scope).then(root => {
            timeout.throwIfAborted();
            if (Buffer.byteLength(JSON.stringify(this.store.read(scope))) > 860000 - 32768) {
              full = true;
              return null;
            }
            started = true;
            this.trackActorStarted(scope.projectId, {
              stepId: replyMessageId,
              runId: "",
              topicId: topic.id,
              botId: member.id,
              kind: "chat",
              attempt: 0,
              taskRevision: 0,
              modelId: settings.modelId,
              providerId: settings.providerId
            });
            return this.deps.ask({
              ...settings,
              bot: member,
              kind: "chat",
              chiefChat: topic.botId === b.chiefId,
              data,
              limit: 4096,
              cwd: root,
              ...(this.deps.privateRoots ? { privateRoots: this.deps.privateRoots } : {}),
              allowedTools: chatTools,
              onDelta: delta => {
                this.trackActorDelta(scope.projectId, {
                  stepId: replyMessageId,
                  runId: "",
                  topicId: topic.id,
                  botId: member.id,
                  delta
                });
              },
              onTool: event => {
                this.trackActorTool(scope.projectId, {
                  stepId: replyMessageId,
                  runId: "",
                  topicId: topic.id,
                  botId: member.id,
                  event
                });
              },
              approveTool: (toolName, input) =>
                this.approvals.request({
                  projectId: scope.projectId,
                  runId: "",
                  topicId: topic.id,
                  stepId: replyMessageId,
                  botId: member.id,
                  botName: member.name,
                  toolName,
                  input,
                  allowedTools: chatTools,
                  cwd: root,
                  ...(this.deps.privateRoots ? { privateRoots: this.deps.privateRoots } : {}),
                  taskRevision: 0,
                  signal: timeout
                })
            }, timeout, key, scope.owner);
          }).catch(() => null);
          let committed = false;
          let errorText = "";
          await this.gates.run(projectGate(scope), async () => {
            if (this.stopping) return;
            const allowed = !!result && !timeout.aborted && !!(await this.root(scope).catch(() => null));
            const latest = this.store.read(scope);
            const current = find(latest.topics, topic.id);
            if (current.pending !== id) return;
            delete current.pending;
            if (full) {
              errorText = "工作空间已满，回复未保存，请先清理历史";
              current.error = errorText;
            } else if (allowed && result) {
              current.messages.push({
                id: replyMessageId,
                author: member.id,
                text: result.text,
                tokens: result.tokens,
                at: Date.now(),
                ...usedModel(member, settings)
              });
              if (Buffer.byteLength(JSON.stringify(latest)) > 860000) {
                current.messages.pop();
                errorText = "工作空间已满，回复未保存，请先清理历史";
                current.error = errorText;
              } else {
                committed = true;
              }
            } else {
              errorText = "没有收到完整回复，请检查模型和本次授权";
              current.error = errorText;
            }
            this.store.commit(scope, latest, undefined, { maxBytes: full ? Infinity : 920000 });
          });
          if (started) {
            this.trackActorCompleted(scope.projectId, {
              stepId: replyMessageId,
              runId: "",
              topicId: topic.id,
              botId: member.id,
              kind: "chat",
              passed: committed,
              summary: committed && result ? result.text.trim().slice(0, 240) : (errorText || "回复未完成"),
              text: committed && result ? result.text : (errorText || "回复未完成"),
              ...(result?.tools?.length ? { tools: result.tools.slice(0, 24) } : {}),
              tokens: result?.tokens ?? 0,
              durationMs: Math.max(0, Date.now() - startedAt)
            });
          } else {
            this.activeActors.delete(replyMessageId);
          }
        });
      }
      case "topicSettings": {
        if (find(b.topics, p.topicId).discussion) conflict("stop the current discussion before changing tools");
        manage(b, p);
        return;
      }
      case "stopDiscussion": {
        const topic = find(b.topics, p.topicId);
        const id = field(p.id);
        if (!topic.discussion || topic.pending !== id || topic.messages.at(-1)?.discussionId !== id) conflict("discussion already ended");
        delete topic.pending;
        if (topic.discussion.mode === "operate") topic.error = "讨论已停止，请核对已允许的操作。";
        delete topic.discussion;
        topic.discussionStopped = true;
        return () => this.jobs.get(id)?.controller.abort();
      }
      case "draft": {
        const plan = teamPlan(b, p);
        validatePath(plan.path);
        const created = draft(plan);
        b.runs.unshift(created);
        updatedRunIds.push(created.id);
        return;
      }
      case "revise": {
        const r = find(b.runs, p.id);
        authorizedDelivery(r, p.digest);
        if (!canRepair(r)) conflict("repair budget exhausted");
        const text = field(p.text, 2048);
        r.steps.push({ id: uuid(), author: "user", kind: "revise", taskRevision: r.taskRevision, attempt: r.attempt,
          digest: r.digest, at: Date.now(), passed: false, text, evidence: [], tokens: 0 });
        r.repairs++;
        r.attempt++;
        r.digest = "";
        delete r.changedFiles;
        delete r.deliveryDiff;
        delete r.diskEditsApplied;
        r.feedback = text;
        r.stage = "write";
        block(r, "planned", "已退回，确认开始后按修改意见重新撰写");
        updatedRunIds.push(r.id);
        return;
      }
      case "routine": {
        const routine = makeRoutine(b, p, deviceId);
        b.routines.unshift(routine);
        if (routine.plan.dispatch === "direct" && keys.length) {
          routine.needsAuthorization = true;
          return () => { this.routineKeys.set(routine.id, keys); };
        }
        return;
      }
      case "runRoutineNow": {
        if (Object.keys(p).some(key => !["projectId", "key", "expectedRevision", "action", "id", "providerKeys"].includes(key))) {
          invalid("run once only accepts the saved routine and its credentials");
        }
        const routine = find(b.routines, p.id);
        if (b.runs.some(r => r.routineId === routine.id && active(r))) {
          throw new HostError("SESSION_BUSY", "routine already running");
        }
        if (routine.plan.dispatch === "direct" && !hasRoutineDestination(b, routine)) conflict("private conversation unavailable");
        this.capacity(b);
        const run = routineRun(routine, Date.now(), true);
        b.runs.unshift(run);
        updatedRunIds.push(run.id);
        // Explicit one-shot authorization is independent of the saved key and any team delegation.
        return this.launch(scope, run, keys, false, deviceId);
      }
      case "editRoutine": {
        const routine = find(b.routines, p.id);
        editRoutine(routine, p);
        if (routine.plan.dispatch === "direct") {
          if (!routine.enabled) return;
          // A new execution policy is authorized by the editing owner. Never reuse a different device's key.
          routine.authorizedBy = deviceId;
          routine.needsAuthorization = keys.length > 0;
          return () => {
            if (keys.length) this.routineKeys.set(routine.id, keys);
            else this.routineKeys.delete(routine.id);
          };
        }
        const grant = this.grants.get(routine.id);
        if (!grant) return;
        const running = b.runs.some(run => run.routineId === routine.id && run.automatic && active(run));
        return () => {
          // Let the already-started team finish on its old snapshot. No future use of that delegation.
          grant.remaining = 0;
          grant.keys = [];
          if (!running && this.grants.get(routine.id) === grant) this.grants.delete(routine.id);
        };
      }
      case "routineSettings": {
        const routine = find(b.routines, p.id);
        if (routine.plan.dispatch !== "direct" || (p.enabled === undefined && p.notifyOnResult === undefined)) {
          invalid("choose a solo schedule and an option");
        }
        if (p.notifyOnResult !== undefined) {
          if (typeof p.notifyOnResult !== "boolean") invalid("invalid notification preference");
          routine.notifyOnResult = p.notifyOnResult;
        }
        if (p.enabled === undefined) return;
        if (typeof p.enabled !== "boolean") invalid("invalid schedule state");
        routine.enabled = p.enabled;
        delete routine.issue;
        if (routine.enabled) {
          if (b.runs.some(r => r.routineId === routine.id && !r.manualRoutine && active(r))) conflict("routine is already running");
          find(b.bots, routine.plan.botId);
          if (find(b.topics, routine.plan.topicId).botId !== routine.plan.botId) conflict("private conversation unavailable");
          routine.authorizedBy = deviceId;
          routine.needsAuthorization = keys.length > 0;
          if (routine.nextAt <= Date.now()) routine.nextAt = nextFire(routine, Date.now());
          return () => {
            if (keys.length) this.routineKeys.set(routine.id, keys);
            else this.routineKeys.delete(routine.id);
          };
        }
        const revoked = this.revoke(b, routine.id);
        updatedRunIds.push(...revoked.runIds);
        return revoked.stop;
      }
      case "delegate": case "revoke": case "toggle": {
        const routine = find(b.routines, p.id);
        if (routine.plan.dispatch === "direct") invalid("use routineSettings for solo schedules");
        if (p.action === "delegate") {
          if (!routine.enabled || routine.plan.path) invalid("delegation is limited to document-only routines");
          if (b.runs.some(r => r.routineId === routine.id && r.automatic && active(r))) conflict("grant still in use");
          const ttl = integer(p.minutes, 1, 1440) * 60000;
          const grant = { scope, expiry: AbortSignal.timeout(ttl), until: Date.now() + ttl, remaining: integer(p.count, 1, 10), keys };
          return () => { this.grants.set(routine.id, grant); };
        }
        if (p.action === "toggle") {
          routine.enabled = !routine.enabled;
          const now = Date.now();
          if (routine.enabled && routine.nextAt <= now) routine.nextAt = nextFire(routine, now);
        }
        const revoked = this.revoke(b, routine.id);
        updatedRunIds.push(...revoked.runIds);
        return revoked.stop;
      }
      case "plan": case "start": case "resume": case "pause": case "edit": case "cancel": {
        const r = find(b.runs, p.id);
        if (terminal(r)) conflict("terminal task");
        updatedRunIds.push(r.id);
        const stop = () => this.stopRun(r.id);
        if (p.action === "cancel") {
          block(r, "canceled", r.confirmation ? "已取消，可能已写入的文件未回滚" : "已取消");
          delete r.confirmation;
          return stop;
        }
        if (r.confirmation) conflict("unknown export; reconcile before creating another task");
        if (p.action === "pause") {
          if (!active(r)) conflict("not running");
          block(r, "paused", "已暂停，未结算的在途请求按预留额度保留");
          return stop;
        }
        if (p.action === "edit") {
          const goal = p.goal === undefined ? r.goal : field(p.goal, 8192);
          const criteria = p.criteria === undefined ? r.criteria : strings(p.criteria, 10, 512, true);
          const nextBudget = budget(p, r);
          const nextToolPolicy = p.toolPolicy === undefined ? r.toolPolicy : parseToolPolicy(p.toolPolicy);
          const nextApprovalMode = p.approvalMode === undefined ? r.approvalMode : parseApprovalMode(p.approvalMode);
          const nextDeliveryMode = p.deliveryMode === undefined ? r.deliveryMode : parseDeliveryMode(p.deliveryMode);
          if (active(r) && r.automatic && (
            increasesBudget(r, nextBudget) ||
            (nextToolPolicy === "full_access" && r.toolPolicy !== "full_access") ||
            (allowsCodeChanges(nextToolPolicy) && !allowsCodeChanges(r.toolPolicy)) ||
            (p.approvalMode === "auto" && r.approvalMode !== "auto") ||
            (p.deliveryMode === "direct" && r.deliveryMode === "proposal" && allowsCodeChanges(nextToolPolicy))
          )) {
            conflict("pause a delegated run before increasing its budget");
          }
          if (!nextBudget.unlimitedRepairs) delete r.unlimitedRepairs;
          Object.assign(r, nextBudget);
          if (nextToolPolicy !== undefined) r.toolPolicy = nextToolPolicy;
          if (nextApprovalMode !== undefined) r.approvalMode = nextApprovalMode;
          if (nextDeliveryMode !== undefined) r.deliveryMode = nextDeliveryMode;
          const rebindAudience = p.teamId !== undefined || p.dispatch !== undefined || p.botId !== undefined;
          const configure = rebindAudience || p.topicId !== undefined || p.providerId !== undefined ||
            p.modelId !== undefined || p.baseUrl !== undefined || p.path !== undefined || p.parallel !== undefined;
          if (goal === r.goal && JSON.stringify(criteria) === JSON.stringify(r.criteria) && !configure) {
            const policyEdited = p.toolPolicy !== undefined || p.approvalMode !== undefined || p.deliveryMode !== undefined;
            const livePolicy = {
              toolPolicy: effectiveToolPolicy(r),
              approvalMode: effectiveApprovalMode(r),
              deliveryMode: effectiveDeliveryMode(r),
              taskRevision: r.taskRevision,
              active: active(r)
            };
            const isActiveRun = active(r);
            return async () => {
              if (policyEdited) await this.approvals.syncPolicy(r.id, livePolicy);
              if (isActiveRun) this.jobs.get(r.id)?.deadline?.sync(r);
            };
          }
          if (configure) {
            if (p.topicId && p.topicId !== r.topicId) invalid("cannot move a task to another discussion");
            const nextBinding = binding({
              providerId: p.providerId ?? r.providerId,
              modelId: p.modelId ?? r.modelId,
              baseUrl: p.baseUrl ?? r.baseUrl
            });
            if (rebindAudience) {
              const next = teamPlan(b, { ...nextBinding, ...nextBudget, goal, criteria, teamId: p.teamId,
                dispatch: p.dispatch, botId: p.botId, topicId: p.topicId,
                path: p.path ?? r.path, parallel: p.parallel ?? r.parallel,
                ...(nextToolPolicy !== undefined ? { toolPolicy: nextToolPolicy } : {}),
                ...(nextApprovalMode !== undefined ? { approvalMode: nextApprovalMode } : {}),
                ...(nextDeliveryMode !== undefined ? { deliveryMode: nextDeliveryMode } : {}) });
              validatePath(next.path);
              delete r.dispatch;
              delete r.botId;
              Object.assign(r, next);
            } else {
              const nextPath = p.path === undefined ? r.path : field(p.path, 240, true);
              validatePath(nextPath);
              if (p.parallel !== undefined && typeof p.parallel !== "boolean") invalid("invalid workspace limit");
              const nextParallel = p.parallel ?? r.parallel;
              if (nextParallel && r.members.length < 4) invalid("parallel work requires another independent writer");
              const nextTopicId = p.topicId === undefined ? r.topicId : field(p.topicId, 180, true);
              Object.assign(r, nextBinding, { path: nextPath, parallel: nextParallel, topicId: nextTopicId });
            }
          }
          r.goal = goal;
          r.criteria = criteria;
          r.taskRevision++;
          resetProduct(r);
          loadImprovement(b, r);
          block(r, "draft", "目标或配置已变更，旧审批失效，请重新确认");
          return stop;
        }
        if (p.action === "resume" ? !["budget", "paused", "uncertain", "conflict"].includes(r.status)
          : !["draft", "planned"].includes(r.status)) conflict("not ready");
        if (r.manualRoutine && !b.routines.some(item => item.id === r.routineId)) conflict("routine removed");
        if (r.routineId && b.runs.some(other => other.routineId === r.routineId && active(other) && (r.manualRoutine || other.manualRoutine))) {
          throw new HostError("SESSION_BUSY", "routine already running");
        }
        this.capacity(b);
        if (r.status === "conflict" || (p.action === "plan" && r.stage !== "plan")) {
          if (r.status === "conflict") r.attempt++;
          resetProduct(r);
          loadImprovement(b, r);
        }
        // Resuming a planning attempt must never authorize the first writing step.
        if (p.action !== "resume") r.planOnly = p.action === "plan";
        return this.launch(scope, r, keys, false, r.manualRoutine ? deviceId : undefined);
      }
      default: {
        if (p.action === "remove" && p.target === "bot" && this.store.hasSoloRoutine(scope.owner, field(p.id))) {
          conflict("remove this bot's solo schedules first");
        }
        const revoked = p.action === "remove" && p.target === "routine" ? this.revoke(b, find(b.routines, p.id).id, true) : undefined;
        if (revoked) updatedRunIds.push(...revoked.runIds);
        const dispose = revoked?.stop;
        manage(b, p);
        if (p.action === "remove" && p.target === "topic" && b.botDesign && b.botDesign.topicId === p.id) {
          const design = b.botDesign;
          delete b.botDesign;
          return () => this.jobs.get(design.id)?.controller.abort();
        }
        if (p.action === "remove" && (p.target === "team" || p.target === "bot")) {
          if (p.target === "team") delete b.reviewSettings.teams[field(p.id)];
          else {
            delete b.reviewSettings.bots[field(p.id)];
            if (b.botDesign?.createdBotId === p.id) delete b.botDesign;
          }
          return this.reviews.stopOnRemoval(scope, b);
        }
        return dispose;
      }
    }
  }
  private startDiscussion(scope: Scope, board: Board, p: Input, keys: ProviderKeys, deviceId: string,
                          participants?: ReadonlySet<string>) {
    this.capacity(board);
    const topic = find(board.topics, p.topicId);
    if (topic.pending) conflict("reply already pending");
    const fallback = binding(p);
    const id = uuid();
    const question: Message = { id, discussionId: id, text: field(p.text, 8192), author: "user", at: Date.now(), tokens: 0 };
    const permission = parseToolPolicy(p.toolPolicy) ?? "none";
    if (permission === "full_access" || (permission !== "none" && !effectiveChatReadOnlyTools(board.taskBudgetDefaults, topic))) {
      invalid("discussion tool access unavailable");
    }
    topic.messages.push(question);
    topic.pending = id;
    const chair = { botId: topic.coordinator, mode: "chair" as const, toolPolicy: permission };
    topic.discussion = chair;
    delete topic.error;
    delete topic.discussionStopped;
    const discussion = new Discussion(board, topic, question, permission, participants);
    const lead = discussion.chief;
    const chairModel = resolvedModel(lead, fallback);
    const authorized = async () => !this.deps.deviceAuthorized || await this.deps.deviceAuthorized(deviceId);
    return () => this.spawn(id, async signal => {
      const roundEnd = Date.now() + 300000;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
      let callsLeft = 20;
      let issue: string | undefined;
      let acted = false;
      // Re-read after every model or approval wait. A late reply cannot own the next discussion.
      const update = (phase?: Topic["discussion"], message?: Message) => this.gates.run(projectGate(scope), async () => {
        if (signal.aborted || this.stopping) return false;
        const latest = this.store.read(scope);
        const current = latest.topics.find(t => t.id === topic.id);
        if (current?.pending !== id) return false;
        if (message && !deadline.aborted) current.messages.push(message);
        if (phase && !deadline.aborted) current.discussion = phase;
        else {
          delete current.pending;
          delete current.discussion;
          if (deadline.aborted) issue = "本轮讨论已超时。";
          if (issue) current.error = issue + (acted ? " 已允许的操作可能生效，请核对项目。" : "");
        }
        if (Buffer.byteLength(JSON.stringify(latest)) > 860000 && (message || phase)) {
          if (message && !deadline.aborted) current.messages.pop();
          delete current.pending;
          delete current.discussion;
          current.error = "工作空间已满，讨论已停止。请先清理历史。";
        }
        this.store.commit(scope, latest, undefined, { maxBytes: current.pending ? 920000 : Infinity });
        return current.pending === id;
      });
      const check = async () => {
        const root = await this.root(scope);
        if (!await authorized()) throw new HostError("UNAUTHORIZED");
        deadline.throwIfAborted();
        return root;
      };
      try {
        while (!deadline.aborted && callsLeft > 0) {
          await check();
          const data = discussion.chairInput();
          if (callsLeft <= 2) { data.eligible = []; data.finalOnly = true; }
          callsLeft--;
          const answer = await this.deps.ask({ ...chairModel, bot: lead, kind: "chat", discussionRole: "chair",
            data, limit: 1536, allowedTools: [] }, AbortSignal.any([deadline, AbortSignal.timeout(60000)]),
            keyFor(keys, chairModel), scope.owner);
          const root = await check();
          const decision = discussion.decide(answer.text);
          if (decision.action === "quiet") break;
          if (decision.action === "finish") {
            await update(undefined, { id: uuid(), author: lead.id, at: Date.now(), tokens: answer.tokens,
              discussionId: id, outcome: decision.outcome, text: decision.text, replyTo: id, ...usedModel(lead, chairModel) });
            return;
          }
          if (data.finalOnly) invalid("discussion limit reached");
          const { invitation } = decision;
          const { bot, focus, mode } = invitation;
          if (!await update({ mode, focus, botId: bot.id, toolPolicy: permission })) return;
          const settings = resolvedModel(bot, fallback);
          const allowedTools = discussion.tools(invitation);
          const stepId = uuid();
          const traces = new Map<string, StepToolTrace>();
          let denied = false;
          let unavailable = false;
          let contribution: ReturnType<Discussion["contribution"]>;
          let tokens = 0;
          const turn = new AbortController();
          const timeoutMs = mode === "operate" ? 180000 : 60000;
          const expiresAt = Date.now() + timeoutMs;
          const lease = AbortSignal.any([deadline, turn.signal, AbortSignal.timeout(timeoutMs)]);
          const active = () => !this.stopping && !lease.aborted && !denied;
          const enabled = async () => {
            if (!active() || await check() !== root) return false;
            const latest = this.store.read(scope);
            const current = latest.topics.find(t => t.id === topic.id);
            return active() && current?.pending === id && current.discussion?.botId === bot.id &&
              current.discussion.mode === mode && effectiveChatReadOnlyTools(latest.taskBudgetDefaults, current);
          };
          let release: (() => void) | undefined;
          try {
            if (mode === "operate") release = await this.writers.enter(root, true);
            lease.throwIfAborted();
            callsLeft--;
            const result = await this.deps.ask({
              ...settings, bot, kind: "chat", discussionRole: "member",
              data: { ...discussion.input(bot), focus, mode }, limit: 1024, allowedTools,
              ...(allowedTools.length ? {
                cwd: root, ...(this.deps.privateRoots ? { privateRoots: this.deps.privateRoots } : {}),
                reserveFollowup: async () => {
                  if (callsLeft <= 1 || lease.aborted) return false;
                  callsLeft--;
                  return true;
                },
                approveTool: async (toolName: string, input: unknown) => {
                  if (!await enabled()) { denied = true; return false; }
                  const granted = await this.approvals.request({
                    projectId: scope.projectId, runId: "", topicId: topic.id, stepId, botId: bot.id, botName: bot.name,
                    toolName, input, allowedTools, cwd: root, taskRevision: 0, signal: lease,
                    expiresAt: Math.min(expiresAt, roundEnd),
                    ...(this.deps.privateRoots ? { privateRoots: this.deps.privateRoots } : {}),
                    ...(mode === "operate" ? { discussionActive: active } : {})
                  });
                  if (!granted) { denied = true; return false; }
                  if (!await enabled()) { denied = true; return false; }
                  if (isMutatingTool(toolName)) acted = true;
                  return true;
                },
                onTool: (event: ActorToolEvent) => {
                  if (event.status === "running" || lease.aborted) return;
                  traces.set(event.toolCallId, { id: event.toolCallId, name: event.toolName, status: event.status,
                    ...(event.inputSummary ? { inputSummary: event.inputSummary } : {}),
                    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}) });
                }
              } : {})
            }, lease, keyFor(keys, settings), scope.owner);
            lease.throwIfAborted();
            tokens = result.tokens;
            contribution = discussion.contribution(bot, result.text);
          } catch {
            unavailable = true;
          } finally {
            turn.abort();
            release?.();
          }
          await check();
          const tools = [...traces.values()];
          const notPerformed = mode === "operate" && !tools.some(tool => isMutatingTool(tool.name) && tool.status === "completed");
          const text = denied ? "操作未获允许，已停止本次操作。" : notPerformed && contribution
            ? "未取得命令或修改成功的记录。" : contribution?.text ??
            (tools.some(t => isMutatingTool(t.name)) ? "请核对工具记录，未收到新的说明。" : undefined);
          const message: Message | undefined = text ? {
            id: stepId, author: bot.id, at: Date.now(), tokens, discussionId: id,
            text, replyTo: contribution?.replyTo ?? id, ...usedModel(bot, settings), ...(tools.length ? { tools } : {})
          } : undefined;
          discussion.record(invitation, denied ? "denied" : unavailable ? "unavailable" : contribution ? "spoke" : "pass", tools, message);
          if (!await update(chair, message)) return;
        }
        if (discussion.unresolved) issue = "有操作未完成或成员未能参与，首席未确认结果。";
      } catch {
        issue = "首席未能完成判断，请核对模型、授权和已收到的意见。";
      } finally {
        await update();
      }
    }, undefined, deviceId);
  }

  private design(scope: Scope, b: Board, p: Input, keys: ProviderKeys) {
    this.capacity(b);
    if (Buffer.byteLength(JSON.stringify(b)) > 670000 - 32768) {
      throw new HostError("PAYLOAD_TOO_LARGE", "archive older conversations first");
    }
    const request = botDesignRequest(b, p);
    Object.assign(request, resolvedModel(request.bot, request));
    const key = keyFor(keys, request);
    const topic = find(b.topics, p.topicId);
    const previous = b.botDesign;
    const messageId = topic.messages.at(-1)!.id;
    if (previous?.status === "pending" || (previous && previous.status !== "created" &&
        (previous.id !== p.id || previous.topicId !== topic.id)) || (p.id && p.id !== previous?.id)) conflict("design changed");
    if (previous?.status === "created" && previous.messageId === messageId) conflict("already created from this discussion");
    const id = uuid();
    b.botDesign = { id, topicId: topic.id, messageId, status: "pending", name: "", prompt: "", skill: "", note: "", tokens: 0,
      ...usedModel(request.bot, request) };
    const automatic = p.enabled === true;
    return () => this.spawn(id, async signal => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
      let full = false;
      const reply = await this.root(scope).then(() => {
        timeout.throwIfAborted();
        if (Buffer.byteLength(JSON.stringify(this.store.read(scope))) > 670000 - 32768) {
          full = true;
          return null;
        }
        return this.deps.ask(request, timeout, key, scope.owner);
      }).catch(() => null);
      await this.withGate(scope, automatic, async () => {
        if (this.stopping || signal.aborted) return;
        const authorized = !timeout.aborted && !!(await this.root(scope).catch(() => null));
        const board = this.store.read(scope);
        const proposal = board.botDesign;
        if (!proposal || proposal.id !== id || proposal.status !== "pending") return;
        if (!authorized || !currentDesign(board, proposal)) {
          interruptDesign(board, "对话或授权已变化，未创建助手。请核对后重新生成。");
        } else if (full) {
          proposal.status = "failed";
          proposal.note = "工作空间已满，请先清理历史记录。";
        } else if (!reply) {
          proposal.status = "failed";
          proposal.note = "未收到完整回复，请检查模型和授权。";
        } else {
          proposal.tokens = reply.tokens;
          try {
            Object.assign(proposal, parseBotDesign(reply.text));
            proposal.status = "ready";
            if (automatic) createFromDesign(board, proposal, {}, true);
          } catch {
            proposal.status = "failed";
            proposal.note = "未能生成有效的助手资料，请补充职责或重试。";
          }
        }
        if (Buffer.byteLength(JSON.stringify(board)) > 670000) {
          if (proposal.createdBotId) board.bots.shift();
          delete proposal.createdBotId;
          proposal.status = "failed";
          proposal.prompt = proposal.skill = "";
          proposal.note = "工作空间已满，请先清理历史记录。";
        }
        try { this.store.commit(scope, board); }
        catch (error) {
          if (!(error instanceof HostError) || error.code !== "PAYLOAD_TOO_LARGE") throw error;
          const original = this.store.read(scope);
          if (original.botDesign?.id !== id) return;
          original.botDesign.status = "failed";
          original.botDesign.tokens = proposal.tokens;
          original.botDesign.note = "共享角色库或某个项目空间已满，请清理历史后重试。";
          this.store.commit(scope, original);
        }
      });
    });
  }
  private async stopRun(runId: string) {
    this.clearActiveActorsFor(actor => actor.runId === runId);
    this.jobs.get(runId)?.controller.abort();
    await this.approvals.supersede(runId);
  }
  async revokeRoutineDevice(deviceId: string) {
    for (const scope of this.store.scopes()) {
      await this.gates.run(projectGate(scope), async () => {
        const board = this.store.read(scope);
        const matching = board.routines.filter(r => r.enabled && r.authorizedBy === deviceId);
        const running = board.runs.filter(r => active(r) && this.jobs.get(r.id)?.authorizedBy === deviceId);
        const discussions = board.topics.filter(t => t.pending && this.jobs.get(t.pending)?.authorizedBy === deviceId);
        if (!matching.length && !running.length && !discussions.length) return;
        for (const topic of discussions) {
          this.jobs.get(topic.pending!)?.controller.abort();
          delete topic.pending;
          delete topic.discussion;
          topic.error = "发起讨论的设备已取消配对，本轮已停止。";
        }
        for (const routine of matching) {
          routine.enabled = false;
          routine.issue = "授权设备已取消配对，请重新启用";
          await this.revoke(board, routine.id).stop();
        }
        // An edit from another device may already own future occurrences, but not this running one.
        for (const run of running.filter(active)) {
          block(run, "canceled", "本次执行的授权设备已取消配对");
          await this.stopRun(run.id);
        }
        this.store.commit(scope, board, undefined, { maxBytes: Infinity });
      });
    }
  }
  async canOpenResult(owner: string, projectId: string, runId: string, topicId: string) {
    await this.root({ owner, projectId });
    const board = this.store.read({ owner, projectId });
    const saved = this.store.archivedResult({ owner, projectId }, runId);
    const run = saved?.run ?? board.runs.find(r => r.id === runId);
    return !!run?.notifyOnResult && run.resultTopicId === topicId && board.routines.some(r => r.id === run.routineId && r.notifyOnResult) &&
      board.topics.some(t => t.id === topicId && t.botId === run.botId && !t.teamId &&
        (saved?.message.routineRunId === runId || t.messages.some(m => m.routineRunId === runId)));
  }
  private async commitProgress(scope: Scope, board: Board, run: Run, maxBytes: number, pauseSchedule?: Routine) {
    const result = deliverRoutineResult(board, run);
    if (pauseSchedule) pauseSchedule.enabled = false;
    const pending = result && run.notifyOnResult && this.deps.notifyResult ? result : undefined;
    this.store.commit(scope, board, undefined, { maxBytes, archiveResults: !!result, pendingNotices: pending ? [pending] : [] });
    if (pauseSchedule) this.routineKeys.delete(pauseSchedule.id);
    this.emitRunUpdated(scope.projectId, run, board.revision);
    if (pending) await this.queueNotice(scope, pending);
  }
  private async queueNotice(scope: Scope, result: RoutineResult) {
    try {
      // The delivery queue deduplicates by project and run even if the host exits
      // between persisting the notification and acknowledging this handoff.
      await this.deps.notifyResult?.(result);
      this.store.acknowledgeNotice(scope, result.runId);
    } catch {
      // The result is already committed. Never re-run the model to recover a notice.
    }
  }
  async recoverNotices() {
    for (const { scope, result } of this.store.pendingNotices()) {
      if (this.stopping) return;
      await this.gates.run(projectGate(scope), async () => {
        if (!this.stopping) await this.queueNotice(scope, result);
      });
    }
  }
  private revoke(b: Board, id: string, removing = false) {
    const runs = b.runs.filter(r => r.routineId === id && (r.automatic || (removing && r.manualRoutine)) && active(r));
    for (const r of runs) {
      if (r.manualRoutine) block(r, "canceled", "例行计划已删除，本次手动执行已取消");
      else if (r.dispatch === "direct") block(r, "canceled", "例行计划已停止，本次执行已取消");
      else block(r, "paused", "委托已撤销，需重新确认");
    }
    return {
      changed: runs.length > 0,
      runIds: runs.map(r => r.id),
      stop: async () => {
        this.grants.delete(id);
        this.routineKeys.delete(id);
        for (const r of runs) await this.stopRun(r.id);
      }
    };
  }
  /** Revoking a device or archiving/deleting a project also cancels in-flight work and drops key references. */
  async invalidate(matches: (scope: Scope) => boolean, options: { purge?: boolean } = {}) {
    for (const [id, grant] of [...this.grants]) if (matches(grant.scope)) this.grants.delete(id);
    for (const scope of this.store.scopes().filter(matches)) {
      await this.gates.run(projectGate(scope), async () => {
        const board = this.store.read(scope);
        this.reviews.revoke(scope);
        await this.approvals.supersedeProject(scope.projectId);
        this.clearActiveActorsFor(actor => actor.projectId === scope.projectId);
        if (board.botDesign) this.jobs.get(board.botDesign.id)?.controller.abort();
        for (const item of board.routines) {
          this.grants.delete(item.id);
          this.routineKeys.delete(item.id);
        }
        for (const run of board.runs.filter(active)) this.jobs.get(run.id)?.controller.abort();
        for (const topic of board.topics) if (topic.pending) this.jobs.get(topic.pending)?.controller.abort();
        if (options.purge) {
          this.store.deleteScope(scope);
          return;
        }
        let changed = interruptReview(board, "项目或设备授权已变更。");
        for (const item of board.routines) if (item.plan.dispatch === "direct" && item.enabled) {
          item.enabled = false;
          item.issue = "项目或设备授权已变更，请重新启用";
          changed = true;
        }
        if (interruptDesign(board, "项目或设备授权已变更。")) changed = true;
        const pausedRuns: Run[] = [];
        for (const run of board.runs.filter(active)) {
          block(run, "paused", "项目或设备授权已变更，需重新确认");
          pausedRuns.push(run);
          changed = true;
        }
        for (const topic of board.topics) if (topic.pending) {
          delete topic.pending;
          delete topic.discussion;
          topic.error = "项目或设备授权已变更";
          changed = true;
        }
        if (changed) {
          this.store.commit(scope, board, undefined, { maxBytes: Infinity });
          for (const run of pausedRuns) this.emitRunUpdated(scope.projectId, run, board.revision);
        }
      });
    }
  }
  /** Permanently remove persisted workspace state for a deleted project while leaving shared libraries intact. */
  async deleteProject(projectId: string) {
    if (!projectId) return;
    await this.invalidate(scope => scope.projectId === projectId, { purge: true });
    this.store.deleteOrphanedProjectData(projectId);
  }
  private capacity(b: Board) {
    if (this.jobs.size >= 12 || b.runs.filter(active).length + b.topics.filter(t => t.pending).length +
        Number(b.botDesign?.status === "pending") >= 3) throw new HostError("RATE_LIMITED");
  }
  private spawn(id: string, run: (signal: AbortSignal) => Promise<void>, deadline?: TaskDeadline, authorizedBy?: string) {
    this.foreground();
    const controller = new AbortController();
    const job = { controller, deadline, authorizedBy, work: Promise.resolve().then(() => run(controller.signal)).catch(() => undefined).finally(() => {
      deadline?.dispose();
      this.reviews.touch();
      if (this.jobs.get(id)?.controller === controller) this.jobs.delete(id);
    }) };
    this.jobs.set(id, job);
  }
  private launch(scope: Scope, run: Run, keys: ProviderKeys, delegated: boolean, authorizedBy?: string): () => void {
    run.status = run.planOnly ? "planning" : "running";
    run.automatic = delegated;
    run.startedAt = Date.now();
    run.note = "";
    const solo = (delegated || run.manualRoutine) && run.dispatch === "direct";
    const grant = delegated ? this.grants.get(run.routineId) : undefined;
    const deadline = new TaskDeadline();
    return () => this.spawn(run.id, async signal => {
      deadline.sync(run);
      const current = () => {
        // A resume may already own this task ID while the previous launch is settling.
        if (signal.aborted || this.stopping || this.jobs.get(run.id)?.controller.signal !== signal) throw unavailable();
        const board = this.store.read(scope);
        const r = find(board.runs, run.id);
        if (!active(r) || run.taskRevision !== r.taskRevision) throw unavailable();
        return { board, run: r };
      };
      const lease = grant ? AbortSignal.any([signal, grant.expiry]) : signal;
      const permitted = async () => {
        const root = await this.root(scope);
        if ((solo || run.manualRoutine) && (!authorizedBy || (this.deps.deviceAuthorized && !await this.deps.deviceAuthorized(authorizedBy)))) {
          throw unavailable();
        }
        if (solo) {
          const { board } = current();
          const schedule = board.routines.find(r => r.id === run.routineId);
          if (!schedule || (!schedule.enabled && !run.manualRoutine) || schedule.plan.botId !== run.botId ||
              schedule.plan.topicId !== run.topicId || !hasRoutineDestination(board, schedule)) throw unavailable();
        } else if (delegated && (!grant || grant.until <= Date.now() || this.grants.get(run.routineId) !== grant)) throw unavailable();
        lease.throwIfAborted();
        return root;
      };
      const update = (fn: (r: Run) => void) => this.gates.run(projectGate(scope), async () => {
        await permitted();
        const { board, run: latestRun } = current();
        fn(latestRun);
        await this.commitProgress(scope, board, latestRun, 860000);
      });
      const getPolicy = () => {
        if (signal.aborted || this.stopping || this.jobs.get(run.id)?.controller.signal !== signal) return undefined;
        try {
          const board = this.store.read(scope);
          const latestRun = board.runs.find(item => item.id === run.id);
          if (!latestRun) return undefined;
          return {
            toolPolicy: effectiveToolPolicy(latestRun),
            approvalMode: effectiveApprovalMode(latestRun),
            deliveryMode: effectiveDeliveryMode(latestRun),
            taskRevision: latestRun.taskRevision,
            active: active(latestRun)
          };
        } catch {
          return undefined;
        }
      };
      const actors: ActorHooks = {
        onStarted: info => {
          if (!lease.aborted && this.jobs.get(run.id)?.controller.signal === signal) this.trackActorStarted(scope.projectId, info);
        },
        onDelta: info => this.trackActorDelta(scope.projectId, info),
        onTool: info => this.trackActorTool(scope.projectId, info),
        onCompleted: info => this.trackActorCompleted(scope.projectId, info),
        approveTool: ctx =>
          this.approvals.request({
            projectId: scope.projectId,
            runId: ctx.runId,
            topicId: ctx.topicId,
            stepId: ctx.stepId,
            botId: ctx.botId,
            botName: ctx.botName,
            toolName: ctx.toolName,
            input: ctx.input,
            allowedTools: ctx.allowedTools,
            cwd: ctx.cwd,
            ...(this.deps.privateRoots ? { privateRoots: this.deps.privateRoots } : {}),
            taskRevision: ctx.taskRevision,
            signal: ctx.signal,
            getPolicy
          })
      };
      try {
        await execute({
          owner: scope.owner,
          ...(this.deps.privateRoots !== undefined ? { privateRoots: this.deps.privateRoots } : {}),
          writers: this.writers,
          actors,
          update,
          read: async () => {
            const root = await permitted();
            return { ...current(), root };
          }
        }, this.deps.ask, lease, keys, deadline);
        lease.throwIfAborted();
      } catch (error) {
        await this.gates.run(projectGate(scope), async () => {
          if (signal.aborted || this.stopping) return;
          const { board, run: latestRun } = current();
          const full = error instanceof HostError && error.code === "PAYLOAD_TOO_LARGE";
          const busy = error instanceof HostError && error.code === "SESSION_BUSY";
          block(
            latestRun,
            "paused",
            full
              ? "内容过大，请清理历史或缩小交付范围"
              : busy
                ? "项目当前有其他写入操作进行中，请稍后继续"
                : "授权、文件或工作空间不可用，请核对后再试"
          );
          await this.commitProgress(scope, board, latestRun, Infinity);
        });
      } finally {
        // A resumed attempt can own this run ID before the canceled worker exits.
        if (this.jobs.get(run.id)?.controller.signal === signal) {
          this.clearActiveActorsFor(actor => actor.runId === run.id);
          await this.approvals.supersede(run.id);
        }
        if (grant && (!grant.remaining || grant.expiry.aborted) && this.grants.get(run.routineId) === grant) {
          this.grants.delete(run.routineId);
        }
      }
    }, deadline, authorizedBy);
  }
  /** A missed interval is coalesced into one inbox entry. The updated fire time commits with the new run. */
  async due(now: number) {
    await this.recoverNotices();
    for (const [id, grant] of [...this.grants]) if (grant.until <= now) {
      await this.gates.run(projectGate(grant.scope), async () => {
        if (this.grants.get(id) !== grant) return;
        const b = this.store.read(grant.scope);
        const { changed, runIds, stop } = this.revoke(b, id);
        await stop();
        if (changed) {
          this.store.commit(grant.scope, b, undefined, { maxBytes: Infinity });
          for (const runId of runIds) {
            const run = b.runs.find(item => item.id === runId);
            if (run) this.emitRunUpdated(grant.scope.projectId, run, b.revision);
          }
        }
      }).catch(() => {
        if (this.grants.get(id) === grant) this.grants.delete(id);
      });
    }
    for (const scope of this.store.activity.due(now)) {
      if (this.stopping) return;
      const due = (r: Routine) => r.enabled && r.nextAt <= now;
      await this.gates.run(projectGate(scope), async () => {
        await this.root(scope);
        const b = this.store.read(scope);
        for (const r of b.routines.filter(due)) {
          // Keep a due occurrence pending until the manual run stops. Never advance its anchor here.
          if (b.runs.some(v => v.routineId === r.id && v.manualRoutine && active(v))) continue;
          if (r.plan.dispatch === "direct") {
            // Advance only once, in the transaction that claims the occurrence. If the
            // host is busy leave nextAt intact so the next timer tick can retry.
            if (b.runs.some(v => v.routineId === r.id && active(v))) {
              r.nextAt = nextFire(r, now);
              this.store.commit(scope, b, undefined, { maxBytes: Infinity });
              continue;
            }
            try { this.capacity(b); } catch { continue; }
            const keys = this.routineKeys.get(r.id) ?? [];
            if (!hasRoutineDestination(b, r)) {
              r.issue = "助手或私聊已移除，请重新创建计划";
            } else if (!r.authorizedBy || (this.deps.deviceAuthorized && !await this.deps.deviceAuthorized(r.authorizedBy))) {
              r.issue = "授权设备已取消配对，请重新启用";
            }
            if (r.issue) {
              r.enabled = false;
              this.routineKeys.delete(r.id);
              this.store.commit(scope, b, undefined, { maxBytes: Infinity });
              continue;
            }
            const run = routineRun(r, now);
            r.nextAt = nextFire(r, now);
            b.runs.unshift(run);
            if (Buffer.byteLength(JSON.stringify(b)) > 600000) {
              b.runs.shift();
              r.enabled = false;
              r.issue = "工作空间已满，请清理历史后重新启用";
              this.routineKeys.delete(r.id);
              this.store.commit(scope, b, undefined, { maxBytes: Infinity });
              continue;
            }
            try {
              await validateModelAccess(b, { action: "routineSettings", id: r.id, enabled: true }, keys, this.deps.providers);
            } catch {
              // Keep the frozen binding. A changed or removed provider must never silently reroute the job.
              r.issue = "模型配置或授权不可用，计划已暂停。请核对模型和密钥后重新启用。";
              run.automatic = true;
              block(run, "failed", r.issue);
              await this.commitProgress(scope, b, run, 860000, r);
              continue;
            }
            const launch = this.launch(scope, run, keys, true, r.authorizedBy);
            this.store.commit(scope, b);
            this.emitRunUpdated(scope.projectId, run, b.revision);
            launch();
            continue;
          }
          const missed = now >= nextFire(r, r.nextAt);
          r.nextAt = nextFire(r, now);
          if (b.runs.some(v => v.routineId === r.id && !v.manualRoutine && !terminal(v))) {
            this.store.commit(scope, b, undefined, { maxBytes: Infinity });
            continue;
          }
          const grant = this.grants.get(r.id);
          const auto = !missed && !!grant && grant.remaining > 0 && grant.until > now;
          if (auto) {
            try { this.capacity(b); } catch {
              this.store.commit(scope, b, undefined, { maxBytes: Infinity });
              continue;
            }
          }
          const run = routineRun(r, now);
          b.runs.unshift(run);
          if (Buffer.byteLength(JSON.stringify(b)) > 600000) {
            b.runs.shift();
            this.store.commit(scope, b, undefined, { maxBytes: Infinity });
            continue;
          }
          const launch = auto ? this.launch(scope, run, grant!.keys, true) : undefined;
          this.store.commit(scope, b);
          this.emitRunUpdated(scope.projectId, run, b.revision);
          if (auto && --grant!.remaining === 0) grant!.keys = [];
          launch?.();
        }
      }).catch(() => undefined);
    }
    await this.reviews.due(now);
  }
}
