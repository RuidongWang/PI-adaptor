import type { KeyedMutex } from "../util/keyed-mutex.js";
import type { Ask, Invocation } from "./model.js";
import { interruptReview, reviewGrant, reviewPreference, reviewRequest, reviewResult, reviewState, type ReviewGrant } from "./reflection.js";
import { conflict, field, invalid, type Board, type Credential, type Input, type Reflection } from "./state.js";
import { scopeKey, type Scope, type SpaceStore } from "./store.js";

type ReviewJob = { grant: ReviewGrant; controller: AbortController; work: Promise<void>; id: string; analysisOnly: boolean };

function valid(grant: ReviewGrant, now = Date.now()) {
  return !grant.expiry.aborted && (!grant.policy.until || grant.policy.until > now);
}
function hasCalls(grant: ReviewGrant) { return grant.policy.unlimitedCount || grant.policy.remaining > 0; }

function projectGate(scope: Scope) { return `project:${scope.owner}:${scope.projectId}`; }

// At most one idle call on the host. Grants live only in this process. Each result stays on its source run.
export class IdleReviews {
  private readonly grants = new Map<string, ReviewGrant>();
  private job: ReviewJob | undefined;
  private lastActive = Date.now();
  private stopped = false;

  constructor(private readonly store: SpaceStore, private readonly gates: KeyedMutex,
              private readonly authorize: (scope: Scope) => Promise<string>, private readonly ask: Ask,
              private readonly busy: () => boolean) {}

  touch() { this.lastActive = Date.now(); }
  foreground() {
    this.touch();
    this.job?.controller.abort();
  }
  async close() {
    this.stopped = true;
    this.grants.clear();
    this.foreground();
    await this.job?.work;
  }
  policy(scope: Scope) {
    const g = this.grants.get(scopeKey(scope));
    if (g && valid(g) && (hasCalls(g) || this.job?.grant === g)) return { ...g.policy };
    return undefined;
  }
  limited(board: Board) { return Buffer.byteLength(JSON.stringify(board)) > 600000; }
  revoke(scope: Scope) {
    const key = scopeKey(scope);
    if (this.job && this.job.grant === this.grants.get(key)) this.job.controller.abort();
    this.grants.delete(key);
  }
  setting(scope: Scope, board: Board, p: Input) {
    if (p.grantId !== this.policy(scope)?.id) conflict("review grant changed");
    if ((p.scope !== "review" && p.scope !== "evolution") || typeof p.enabled !== "boolean" ||
        (p.target !== "bot" && p.target !== "team")) invalid("invalid review setting");
    const id = field(p.id);
    const prefs = p.target === "team" ? board.reviewSettings.teams : board.reviewSettings.bots;
    if (!Object.hasOwn(prefs, id)) invalid("unknown review target");
    prefs[id]![p.scope] = p.enabled;
    return this.stopIfDisabled(scope, board);
  }
  // Commit the interruption before cancelling the provider. A late answer must never restore a disabled review.
  stopOnRemoval(scope: Scope, board: Board) {
    const job = this.job;
    if (!job || job.grant.scope.owner !== scope.owner) return;
    if (job.grant.scope.projectId === scope.projectId) return this.stopIfDisabled(scope, board);
    // Deleting a shared role in Settings can affect a review running in another project.
    return () => this.gates.run(projectGate(job.grant.scope), async () => {
      if (this.job !== job) return;
      const current = this.store.read(job.grant.scope);
      const stop = this.stopIfDisabled(job.grant.scope, current);
      if (stop) {
        this.store.commit(job.grant.scope, current, undefined, { maxBytes: Infinity });
        stop();
      }
    });
  }
  stopIfDisabled(scope: Scope, board: Board) {
    const job = this.job;
    if (!job || scopeKey(job.grant.scope) !== scopeKey(scope)) return;
    const run = board.runs.find(r => r.id === job.id);
    if (run?.reflection?.status !== "running") return;
    const prefs = reviewPreference(board, run);
    if (prefs?.review && (prefs.evolution || job.analysisOnly)) return;
    if (interruptReview(board, "已关闭此助手或群组的复盘或进化，本次任务已中断。")) return () => job.controller.abort();
  }
  configure(scope: Scope, board: Board, p: Input, key: Credential) {
    if (p.enabled === false) {
      if (!p.id || p.id !== this.policy(scope)?.id) conflict("review grant changed");
      interruptReview(board, "已撤销复盘授权。");
      return () => this.revoke(scope);
    }
    if (p.enabled !== true) invalid("choose whether to enable review");
    if (this.policy(scope)) conflict("revoke current review grant before changing it");
    if (![...Object.values(board.reviewSettings.bots), ...Object.values(board.reviewSettings.teams)].some(p => p.review)) {
      invalid("select at least one assistant or group");
    }
    const grant = reviewGrant(scope, p, key);
    return () => { this.grants.set(scopeKey(scope), grant); };
  }
  async due(now: number) {
    if (this.stopped || !this.grants.size) return;
    for (const grant of this.grants.values()) {
      if (!valid(grant, now)) this.revoke(grant.scope);
    }
    if (this.busy()) { this.foreground(); return; }
    if (this.job) return;
    for (const [key, grant] of this.grants) {
      const { scope, policy } = grant;
      const idle = () => !this.stopped && !this.job && this.grants.get(key) === grant && hasCalls(grant) &&
        valid(grant) && !this.busy() &&
        now - Math.max(this.lastActive, grant.lastRun) >= policy.intervalMinutes * 60000;
      if (!idle()) continue;
      await this.gates.run(projectGate(scope), async () => {
        if (!idle()) return;
        try { await this.authorize(scope); }
        catch { this.revoke(scope); return; }
        if (!idle()) return;
        const b = this.store.read(scope);
        if (this.limited(b)) return;
        if (policy.unlimitedCount && grant.attempted.size > 0) {
          const retained = new Set(b.runs.map(r => r.id));
          for (const prior of grant.attempted) if (!retained.has(prior)) grant.attempted.delete(prior);
        }
        const eligible = b.runs.filter(r => reviewPreference(b, r)?.review && !grant.attempted.has(r.id) && r.reflection?.status !== "ready" &&
          r.reflection?.status !== "running" && ["completed", "accepted", "failed"].includes(r.status));
        const run = eligible.find(r => !r.reflection) ?? eligible[0];
        if (!run) return;
        const request = reviewRequest(run, policy, reviewPreference(b, run)!.evolution, b);
        grant.attempted.add(run.id);
        grant.lastRun = now;
        if (request.limit < 128) {
          run.reflection = reviewState("failed", 0, "输入超出上限，未调用模型。可提高 Token 上限后重新授权。");
          this.store.commit(scope, b);
          return;
        }
        run.reflection = reviewState("running", 0, "正在分析，等待模型返回用量。");
        this.store.commit(scope, b);
        if (!policy.unlimitedCount) policy.remaining--;
        const controller = new AbortController();
        const work = Promise.resolve().then(() => this.run(grant, controller, run.id, request))
          .catch(() => this.revoke(scope)).finally(() => { this.job = undefined; });
        this.job = { grant, controller, work, id: run.id, analysisOnly: !!request.analysisOnly };
      });
      if (this.job) break;
    }
  }
  private async run(grant: ReviewGrant, controller: AbortController, id: string, request: Invocation) {
    const { scope, policy } = grant;
    const key = scopeKey(scope);
    const signal = AbortSignal.any([controller.signal, grant.expiry, AbortSignal.timeout(120000)]);
    const authorized = () => !signal.aborted && !this.stopped && this.grants.get(key) === grant && valid(grant) && !this.busy();
    let result: Reflection;
    let reportedTokens = 0;
    try {
      if (!authorized()) throw new Error("interrupted");
      if (this.limited(this.store.read(scope))) {
        result = reviewState("failed", 0, "工作空间已满，未保存复盘结果。");
      } else {
        const reply = await this.ask(request, signal, grant.credential, scope.owner);
        reportedTokens = reply.tokens;
        result = reviewResult(reply, policy.maxTokens, !!request.analysisOnly);
      }
    } catch { result = reviewState("failed", 0, "模型未完成，请检查模型与授权。已发出的请求可能产生费用。"); }
    const settled = result;
    await this.gates.run(projectGate(scope), async () => {
      const allowed = authorized() && !!await this.authorize(scope).catch(() => null) && authorized();
      if (!hasCalls(grant) && this.grants.get(key) === grant) this.grants.delete(key);
      const b = this.store.read(scope);
      const run = b.runs.find(r => r.id === id);
      if (run?.reflection?.status !== "running") return;
      const prefs = reviewPreference(b, run);
      run.reflection = allowed && prefs?.review && (prefs.evolution || request.analysisOnly) ? settled :
        reviewState("interrupted", reportedTokens, "前台工作开始、调用超时或授权结束，复盘中断。");
      if (Buffer.byteLength(JSON.stringify(b)) > 640000) run.reflection = reviewState("failed", reportedTokens, "工作空间已满，未保存复盘结果。");
      this.store.commit(scope, b);
    });
  }
}
