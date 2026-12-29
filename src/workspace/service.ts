import { realpath } from "node:fs/promises";
import { HostError } from "../errors.js";
import { requestDigest } from "../server/idempotency.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import { uuid } from "../util/id.js";
import { original, ProjectWriters, publish, validatePath } from "./delivery.js";
import type { Ask } from "./model.js";
import { block, execute, resetProduct, TaskDeadline } from "./runner.js";
import { active, binding, brief, budget, conflict, credentials, discussionContext, draft, field, find, increasesBudget, integer, invalid, manage, strings,
  keyFor, resolvedModel, usedModel, teamPlan, terminal, type Board, type ProviderKeys, type Input, type Routine, type Run } from "./state.js";
import type { ProviderStore } from "../providers/store.js";
import { validateModelAccess } from "./model-routing.js";
import { SpaceStore, type Scope } from "./store.js";
import { install, portable, preview } from "./templates.js";
import { authorizedDelivery } from "./verification.js";
import { improvement, interruptReview, loadImprovement } from "./reflection.js";
import { IdleReviews } from "./idle-review.js";
import { botDesignRequest, createFromDesign, currentDesign, interruptDesign, parseBotDesign } from "./bot-designer.js";

export type Dependencies = {
  providers?: Pick<ProviderStore, "list">;
  dataDir: string; project: (id: string) => Promise<string>; authorized: (owner: string) => Promise<boolean>;
  notify: (scope: Scope, revision: number) => Promise<void>; ask: Ask; writers?: ProjectWriters; hostBusy?: () => boolean;
};
type Job = { controller: AbortController; work: Promise<void>; deadline: TaskDeadline | undefined };
type Grant = { until: number; remaining: number; keys: ProviderKeys; scope: Scope; expiry: AbortSignal };
// Only an explicit empty ID is the library. Missing or whitespace project IDs are invalid.
const projectScope = (id: unknown) => id === "" ? "" : field(id);
const unavailable = () => new HostError("CAPABILITY_UNAVAILABLE", "workspace unavailable");

export class Workspace {
  private readonly store: SpaceStore;
  private readonly writers: ProjectWriters;
  private readonly gates = new KeyedMutex();
  private readonly jobs = new Map<string, Job>();
  private readonly reviews: IdleReviews;
  // Intentionally not in SQLite. Delegation ends on expiry, revocation, use limit or host exit.
  private readonly grants = new Map<string, Grant>();
  private timer: NodeJS.Timeout | undefined;
  private tick: Promise<void> | undefined;
  private stopping = false;
  constructor(private readonly deps: Dependencies) {
    this.store = new SpaceStore(deps.dataDir, deps.notify);
    this.reviews = new IdleReviews(this.store, this.gates, s => this.root(s), deps.ask,
      () => this.stopping || this.jobs.size > 0 || !!this.deps.hostBusy?.());
    this.writers = deps.writers ?? new ProjectWriters();
  }
  start(existingProjects?: ReadonlySet<string>) {
    this.store.open(existingProjects);
    for (const scope of this.store.scopes()) {
      if (existingProjects && !existingProjects.has(scope.projectId)) continue;
      const board = this.store.read(scope);
      let changed = interruptReview(board, "主机重启，复盘已中断，未自动重试。");
      if (interruptDesign(board, "主机重启，请重新生成助手。")) changed = true;
      for (const r of board.runs) {
        if (!active(r) && !r.confirmation) continue;
        block(r, "uncertain", r.confirmation ? "主机重启，请核对交付文件；不会自动重复写入" : "上次执行中断，请核对后再继续");
        changed = true;
      }
      for (const topic of board.topics) if (topic.pending) {
        delete topic.pending;
        topic.error = "回复中断，未自动重发";
        changed = true;
      }
      if (changed) this.store.commit(scope, board);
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
    return { ...b, supportsUnlimitedReview: true, supportsBotDesign: true, supportsBotModels: true,
      supportsUnlimitedTaskTokens: true, supportsUnlimitedTaskBudget: true, sharedLibrary: true,
      idleReview: this.reviews.policy(scope), reviewStorageLimited: this.reviews.limited(b), delegations: b.routines.flatMap(r => {
      const grant = this.grants.get(r.id);
      return grant && grant.until > Date.now() && (grant.remaining || b.runs.some(job => job.routineId === r.id && job.automatic && active(job))) ? [{ id: r.id, until: grant.until, remaining: grant.remaining }] : [];
    }) };
  }
  async read(owner: string, projectId: string) {
    const scope = { owner, projectId: projectScope(projectId) };
    await this.root(scope);
    return this.snapshot(scope);
  }
  /** Never send prompts, discussion snippets, file paths or delivery contents into the cross-project cache. */
  private async inbox(owner: string) {
    if (this.stopping || !await this.deps.authorized(owner)) throw new HostError("UNAUTHORIZED");
    const items = [];
    for (const scope of this.store.scopes()) {
      if (scope.owner !== owner) continue;
      try { await this.deps.project(scope.projectId); } catch { continue; }
      if (this.stopping) throw unavailable();
      for (const r of this.store.read(scope).runs) {
        const { id, createdAt, status, taskRevision, attempt, requests, tokens } = r;
        items.push({ id, projectId: scope.projectId, createdAt, status, taskRevision, attempt, requests, tokens,
          routine: !!r.routineId, rank: terminal(r) ? 2 : active(r) ? 1 : 0 });
      }
    }
    if (!await this.deps.authorized(owner)) throw new HostError("UNAUTHORIZED");
    items.sort((a, b) => a.rank - b.rank || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { items: items.slice(0, 80).map(({ rank, ...item }) => item), truncated: items.length > 80 };
  }
  async request(owner: string, method: string, p: Input) {
    if (method === "workspace/inbox") return this.inbox(owner);
    const projectId = projectScope(p.projectId);
    if (method === "workspace/read") return this.read(owner, projectId);
    if (method === "workspace/apply") return this.apply(owner, p);
    if (method === "workspace/preview") { await this.root({ owner, projectId }); return preview(p); }
    if (method === "workspace/export") return { manifest: portable(await this.read(owner, projectId), field(p.teamId)) };
    return invalid("unsupported method");
  }
  async apply(owner: string, p: Input) {
    const scope = { owner, projectId: projectScope(p.projectId) };
    const receipt = { key: field(p.key, 240), digest: requestDigest(p) };
    const rev = integer(p.expectedRevision, 0, Number.MAX_SAFE_INTEGER);
    const keys = credentials(p);
    return this.gates.run(scope.owner, async () => {
      const root = await this.root(scope);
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
      if (board.revision !== rev && !stoppingReview && !reducingReview) conflict("workspace changed; refresh before confirming");
      await validateModelAccess(board, p, keys, this.deps.providers);
      if (p.action !== "reviewSetting") this.reviews.touch();
      if (p.action === "accept") {
        const r = find(board.runs, p.id);
        const verified = authorizedDelivery(r, p.digest);
        // A changed input invalidates BOTH approvals even if the file is later restored.
        const invalidate = (): never => {
          r.digest = "";
          delete r.confirmation;
          block(r, "conflict", "文件或目录已变化，未写入。请核对路径，重新执行并验证后再交付。");
          this.store.commit(scope, board);
          return conflict("project changed; revalidate before delivery");
        };
        const release = r.path ? await this.writers.enter(root, true) : undefined;
        try {
          const current = await original(root, r.path).catch(() => null);
          if (current?.digest !== r.baseline) invalidate();
          // Commit the side-effect intent before touching the filesystem. A lost ACK can never repeat a write.
          r.confirmation = receipt.key;
          r.status = "uncertain";
          r.note = "正在核对交付，结果不明时请手动检查目标文件";
          this.store.commit(scope, board, receipt);
          let linked = false;
          try {
            await publish(root, r, async () => {
              if (await this.root(scope) !== root) conflict("project changed");
            }, () => { linked = true; });
          } catch (error) {
            // Once the link was created, a failed fsync/readback is ambiguous. Never authorize a retry.
            if (!linked) invalidate();
            throw error;
          }
          delete r.confirmation;
          r.status = verified ? "completed" : "accepted";
          r.note = verified ? "文本断言及独立审查通过，用户已确认交付" : "用户人工接收；模型意见不等于已执行项目测试";
          this.store.commit(scope, board);
        } finally { release?.(); }
      } else {
        const after = this.change(scope, board, p, keys);
        if (Buffer.byteLength(JSON.stringify(board)) > 670000 && !(["idleReview", "reviewSetting"].includes(String(p.action)) && p.enabled === false) &&
            !["cancel", "remove", "pause", "revoke", "discardBotDesign"].includes(String(p.action))) {
          throw new HostError("PAYLOAD_TOO_LARGE", "remove old topics or runs before continuing");
        }
        this.store.commit(scope, board, receipt);
        after?.();
      }
      return this.snapshot(scope);
    });
  }
  private change(scope: Scope, b: Board, p: Input, keys: ProviderKeys): (() => void) | undefined {
    switch (p.action) {
      case "taskBudgetDefaults": {
        if (!Object.keys(b.taskBudgetDefaults).some(key => p[key] != null)) invalid("missing task budget");
        b.taskBudgetDefaults = budget(p, b.taskBudgetDefaults);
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
      case "improve": improvement(b, p.id); return;
      case "import": install(b, preview(p)); return;
      case "send": {
        this.capacity(b);
        const topic = find(b.topics, p.topicId);
        if (topic.pending) conflict("reply already pending");
        const member = find(topic.members, p.botId || topic.coordinator);
        const settings = resolvedModel(member, binding(p));
        const key = keyFor(keys, settings);
        const id = uuid();
        topic.messages.push({ id, text: field(p.text, 8192), author: "user", at: Date.now(), tokens: 0 });
        topic.pending = id;
        delete topic.error;
        const data = { ...discussionContext(b, topic), memory: brief(b, member.id, topic.id, !!topic.botId),
          messages: topic.messages.slice(-12).map(({ id, text, author, at, tokens }) => ({ id, text, author, at, tokens })) };
        return () => this.spawn(id, async signal => {
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
          const result = await this.root(scope).then(() => {
            timeout.throwIfAborted();
            return this.deps.ask({ ...settings, bot: member, kind: "chat", chiefChat: topic.botId === b.chiefId,
              data, limit: 2048 }, timeout, key);
          }).catch(() => null);
          await this.gates.run(scope.owner, async () => {
            if (this.stopping) return;
            const latest = this.store.read(scope);
            const current = find(latest.topics, topic.id);
            if (current.pending !== id) return;
            delete current.pending;
            if (result && await this.root(scope).catch(() => null) && !timeout.aborted) {
              current.messages.push({ id: uuid(), author: member.id, text: result.text, tokens: result.tokens, at: Date.now(),
                ...usedModel(member, settings) });
              if (Buffer.byteLength(JSON.stringify(latest)) > 860000) {
                current.messages.pop();
                current.error = "工作空间已满，回复未保存，请先清理历史";
              }
            } else current.error = "没有收到完整回复，请检查模型和本次授权";
            this.store.commit(scope, latest);
          });
        });
      }
      case "draft": {
        const plan = teamPlan(b, p);
        validatePath(plan.path);
        b.runs.unshift(draft(plan));
        return;
      }
      case "revise": {
        const r = find(b.runs, p.id);
        authorizedDelivery(r, p.digest);
        if (r.repairs >= r.maxRepairs) conflict("repair budget exhausted");
        const text = field(p.text, 2048);
        r.steps.push({ id: uuid(), author: "user", kind: "revise", taskRevision: r.taskRevision, attempt: r.attempt,
          digest: r.digest, at: Date.now(), passed: false, text, evidence: [], tokens: 0 });
        r.repairs++;
        r.attempt++;
        r.digest = "";
        r.feedback = text;
        r.stage = "write";
        block(r, "planned", "已退回，确认开始后按修改意见重新撰写");
        return;
      }
      case "routine": {
        if (p.dispatch || p.botId) invalid("routines require a fixed team");
        const plan = teamPlan(b, p);
        validatePath(plan.path);
        const timeZone = field(p.timeZone, 80);
        try { new Intl.DateTimeFormat("en", { timeZone }); } catch { invalid("invalid time zone"); }
        b.routines.unshift({ id: uuid(), name: field(p.name, 64), enabled: true, timeZone, plan,
          intervalMinutes: integer(p.intervalMinutes, 15, 525600), nextAt: integer(p.nextAt, Date.now() - 60000, Date.now() + 366 * 86400000) });
        return;
      }
      case "delegate": case "revoke": case "toggle": {
        const routine = find(b.routines, p.id);
        if (p.action === "delegate") {
          if (!routine.enabled || routine.plan.path) invalid("delegation is limited to document-only routines");
          if (b.runs.some(r => r.routineId === routine.id && r.automatic && active(r))) conflict("grant still in use");
          const ttl = integer(p.minutes, 1, 1440) * 60000;
          const grant = { scope, expiry: AbortSignal.timeout(ttl), until: Date.now() + ttl, remaining: integer(p.count, 1, 10), keys };
          return () => this.grants.set(routine.id, grant);
        }
        if (p.action === "toggle") routine.enabled = !routine.enabled;
        return this.revoke(b, routine.id);
      }
      case "plan": case "start": case "resume": case "pause": case "edit": case "cancel": {
        const r = find(b.runs, p.id);
        if (terminal(r)) conflict("terminal task");
        const stop = () => this.jobs.get(r.id)?.controller.abort();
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
          const criteria = p.criteria === undefined ? r.criteria : strings(p.criteria, 10, 512);
          const nextBudget = budget(p, r);
          if (active(r) && r.automatic && increasesBudget(r, nextBudget)) {
            conflict("pause a delegated run before increasing its budget");
          }
          Object.assign(r, nextBudget);
          const configure = p.teamId || p.providerId || p.dispatch || p.botId;
          if (goal === r.goal && JSON.stringify(criteria) === JSON.stringify(r.criteria) && !configure) {
            if (active(r)) return () => this.jobs.get(r.id)?.deadline?.sync(r);
            return;
          }
          if (configure) {
            if (p.topicId && p.topicId !== r.topicId) invalid("cannot move a task to another discussion");
            const next = teamPlan(b, { ...binding(p), ...budget(p, r), goal, criteria, teamId: p.teamId,
              dispatch: p.dispatch, botId: p.botId, topicId: p.topicId,
              path: p.path ?? r.path, parallel: p.parallel ?? r.parallel });
            validatePath(next.path);
            delete r.dispatch;
            delete r.botId;
            Object.assign(r, next);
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
        this.capacity(b);
        if (r.status === "conflict" || (p.action === "plan" && r.stage !== "plan")) {
          if (r.status === "conflict") r.attempt++;
          resetProduct(r);
          loadImprovement(b, r);
        }
        // Resuming a planning attempt must never authorize the first writing step.
        if (p.action !== "resume") r.planOnly = p.action === "plan";
        return this.launch(scope, r, keys, false);
      }
      default: {
        const dispose = p.action === "remove" && p.target === "routine" ? this.revoke(b, find(b.routines, p.id).id) : undefined;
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
  private design(scope: Scope, b: Board, p: Input, keys: ProviderKeys) {
    this.capacity(b);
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
      const reply = await this.root(scope).then(() => {
        timeout.throwIfAborted();
        return this.deps.ask(request, timeout, key);
      }).catch(() => null);
      await this.gates.run(scope.owner, async () => {
        if (this.stopping || signal.aborted) return;
        const board = this.store.read(scope);
        const proposal = board.botDesign;
        if (!proposal || proposal.id !== id || proposal.status !== "pending") return;
        if (!await this.root(scope).catch(() => null) || timeout.aborted || !currentDesign(board, proposal)) {
          interruptDesign(board, "对话或授权已变化，未创建助手。请核对后重新生成。");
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
  private revoke(b: Board, id: string) {
    const runs = b.runs.filter(r => r.routineId === id && r.automatic && active(r));
    for (const r of runs) block(r, "paused", "委托已撤销，需重新确认");
    return () => {
      this.grants.delete(id);
      for (const r of runs) this.jobs.get(r.id)?.controller.abort();
    };
  }
  /** Revoking a device or archiving/deleting a project also cancels in-flight work and drops key references. */
  async invalidate(matches: (scope: Scope) => boolean) {
    for (const [id, grant] of this.grants) if (matches(grant.scope)) this.grants.delete(id);
    for (const scope of this.store.scopes().filter(matches)) {
      await this.gates.run(scope.owner, async () => {
        const board = this.store.read(scope);
        this.reviews.revoke(scope);
        let changed = interruptReview(board, "项目或设备授权已变更。");
        if (interruptDesign(board, "项目或设备授权已变更。")) {
          this.jobs.get(board.botDesign!.id)?.controller.abort();
          changed = true;
        }
        for (const item of board.routines) this.grants.delete(item.id);
        for (const run of board.runs.filter(active)) {
          this.jobs.get(run.id)?.controller.abort();
          block(run, "paused", "项目或设备授权已变更，需重新确认");
          changed = true;
        }
        for (const topic of board.topics) if (topic.pending) {
          this.jobs.get(topic.pending)?.controller.abort();
          delete topic.pending;
          topic.error = "项目或设备授权已变更";
          changed = true;
        }
        if (changed) this.store.commit(scope, board);
      });
    }
  }
  private capacity(b: Board) {
    if (this.jobs.size >= 12 || b.runs.filter(active).length + b.topics.filter(t => t.pending).length +
        Number(b.botDesign?.status === "pending") >= 3) throw new HostError("RATE_LIMITED");
  }
  private spawn(id: string, run: (signal: AbortSignal) => Promise<void>, deadline?: TaskDeadline) {
    this.foreground();
    const controller = new AbortController();
    const job = { controller, deadline, work: Promise.resolve().then(() => run(controller.signal)).catch(() => undefined).finally(() => {
      deadline?.dispose();
      this.reviews.touch();
      if (this.jobs.get(id)?.controller === controller) this.jobs.delete(id);
    }) };
    this.jobs.set(id, job);
  }
  private launch(scope: Scope, run: Run, keys: ProviderKeys, delegated: boolean): () => void {
    run.status = run.planOnly ? "planning" : "running";
    run.automatic = delegated;
    run.startedAt = Date.now();
    run.note = "";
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
        if (delegated && (!grant || grant.until <= Date.now() || this.grants.get(run.routineId) !== grant)) throw unavailable();
        lease.throwIfAborted();
        return root;
      };
      const update = (fn: (r: Run) => void) => this.gates.run(scope.owner, async () => {
        await permitted();
        const { board, run } = current();
        fn(run);
        if (Buffer.byteLength(JSON.stringify(board)) > 860000) throw new HostError("PAYLOAD_TOO_LARGE");
        this.store.commit(scope, board);
      });
      try {
        await execute({ update, read: async () => {
          const root = await permitted();
          return { ...current(), root };
        } }, this.deps.ask, lease, keys, deadline);
        lease.throwIfAborted();
      } catch (error) {
        await this.gates.run(scope.owner, async () => {
          if (signal.aborted || this.stopping) return;
          const { board, run } = current();
          const full = error instanceof HostError && error.code === "PAYLOAD_TOO_LARGE";
          block(run, "paused", full ? "内容过大，请清理历史或缩小交付范围" : "授权、文件或工作空间不可用，请核对后再试");
          this.store.commit(scope, board);
        });
      } finally {
        if (grant && (!grant.remaining || grant.expiry.aborted) && this.grants.get(run.routineId) === grant) {
          this.grants.delete(run.routineId);
        }
      }
    }, deadline);
  }
  /** A missed interval is coalesced into one inbox entry. The updated fire time commits with the new run. */
  async due(now: number) {
    for (const [id, grant] of this.grants) if (grant.until <= now) {
      await this.gates.run(grant.scope.owner, async () => {
        if (this.grants.get(id) !== grant) return;
        const b = this.store.read(grant.scope);
        const stop = this.revoke(b, id);
        stop();
        this.store.commit(grant.scope, b);
      });
    }
    for (const scope of this.store.scopes()) {
      if (this.stopping) return;
      const due = (r: Routine) => r.enabled && r.nextAt <= now;
      if (!this.store.read(scope).routines.some(due)) continue;
      await this.gates.run(scope.owner, async () => {
        await this.root(scope);
        const b = this.store.read(scope);
        for (const r of b.routines.filter(due)) {
          const interval = r.intervalMinutes * 60000;
          const missed = Math.floor((now - r.nextAt) / interval);
          r.nextAt += (missed + 1) * interval;
          if (b.runs.some(v => v.routineId === r.id && !terminal(v))) { this.store.commit(scope, b); continue; }
          this.capacity(b);
          const run = draft(r.plan, r.id);
          b.runs.unshift(run);
          if (Buffer.byteLength(JSON.stringify(b)) > 600000) return;
          const grant = this.grants.get(r.id);
          const auto = !missed && grant && grant.remaining > 0 && grant.until > now;
          const launch = auto ? this.launch(scope, run, grant.keys, true) : undefined;
          this.store.commit(scope, b);
          if (auto && --grant.remaining === 0) grant.keys = [];
          launch?.();
        }
      }).catch(() => undefined);
    }
    await this.reviews.due(now);
  }
}
