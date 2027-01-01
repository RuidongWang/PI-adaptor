import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { redactText } from "../util/logger.js";
import { allowsCodeChanges, effectiveApprovalMode, field, integer, invalid, type ApprovalMode, type DeliveryMode, type Input, type ToolPolicy } from "./state.js";
import {
  classifyToolRisk,
  isReadOnlyTool,
  summarizeToolInput,
  validateToolCallBoundary,
  type ToolRisk,
  type WorkspaceToolName
} from "./tool-guard.js";

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_PER_PROJECT = 32;

export type WorkspaceApprovalStatus = "allowed" | "denied" | "superseded" | "expired";
export type WorkspaceApprovalDecision = "deny" | "allow_once" | "allow_task";

export type WorkspacePendingApproval = {
  approvalId: string;
  projectId: string;
  runId: string;
  topicId: string;
  stepId: string;
  botId: string;
  botName: string;
  toolName: string;
  risk: ToolRisk;
  summary: string;
  inputPreview: string;
  taskRevision: number;
  revision: number;
  expiresAt: number;
};

export type LiveRunPolicy = {
  toolPolicy: ToolPolicy;
  approvalMode: ApprovalMode;
  deliveryMode?: DeliveryMode;
  taskRevision: number;
  active: boolean;
};

function canMutate(policy: LiveRunPolicy | undefined, revision: number): policy is LiveRunPolicy {
  return !!policy?.active && policy.taskRevision === revision &&
    allowsCodeChanges(policy.toolPolicy) && policy.deliveryMode !== "proposal";
}

export type WorkspaceApprovalRequestContext = {
  projectId: string;
  runId: string;
  topicId: string;
  stepId: string;
  botId: string;
  botName: string;
  toolName: string;
  input: unknown;
  allowedTools: readonly WorkspaceToolName[];
  cwd: string;
  privateRoots?: readonly string[];
  taskRevision: number;
  signal?: AbortSignal;
  getPolicy?: () => LiveRunPolicy | undefined;
  /** Server-only guard for one discussion operation. It never creates a task grant. */
  discussionActive?: () => boolean;
  expiresAt?: number;
};

type PendingEntry = {
  approval: WorkspacePendingApproval;
  getPolicy?: (() => LiveRunPolicy | undefined) | undefined;
  discussionActive?: (() => boolean) | undefined;
  timer: NodeJS.Timeout;
  cleanupAbort?: (() => void) | undefined;
  resolve: (allowed: boolean) => void;
};

function formatInputPreview(input: unknown): string {
  if (typeof input === "string") return redactText(input, 2047);
  try {
    const serialized = JSON.stringify(input ?? {}, null, 2);
    return redactText(serialized ?? "{}", 2047);
  } catch {
    return redactText(String(input), 2047);
  }
}

export class WorkspaceApprovalManager {
  private readonly pending = new Map<string, PendingEntry>();
  /** Grants keyed by runId -> Map<taskRevision, Set<toolName>>. */
  private readonly taskGrants = new Map<string, Map<number, Set<string>>>();
  private revisionCounter = 0;

  constructor(
    private readonly emit: (kind: string, payload: Record<string, unknown>) => Promise<void> | void = () => {}
  ) {}

  private hasTaskGrant(runId: string, taskRevision: number, toolName: string): boolean {
    return this.taskGrants.get(runId)?.get(taskRevision)?.has(toolName) === true;
  }

  private addTaskGrant(runId: string, taskRevision: number, toolName: string): void {
    let byRevision = this.taskGrants.get(runId);
    if (!byRevision) {
      byRevision = new Map<number, Set<string>>();
      this.taskGrants.set(runId, byRevision);
    }
    let tools = byRevision.get(taskRevision);
    if (!tools) {
      tools = new Set<string>();
      byRevision.set(taskRevision, tools);
    }
    tools.add(toolName);
  }

  private clearTaskGrants(runId: string, keepTaskRevision?: number): void {
    if (keepTaskRevision === undefined) {
      this.taskGrants.delete(runId);
      return;
    }
    const byRevision = this.taskGrants.get(runId);
    if (!byRevision) return;
    for (const rev of [...byRevision.keys()]) {
      if (rev !== keepTaskRevision) byRevision.delete(rev);
    }
    if (byRevision.size === 0) this.taskGrants.delete(runId);
  }

  private async emitSafe(kind: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.emit(kind, payload);
    } catch {
      // Event sink failure must not hang awaiting workers.
    }
  }

  private async settle(approvalId: string, status: WorkspaceApprovalStatus): Promise<boolean> {
    const entry = this.pending.get(approvalId);
    if (!entry) return false;
    this.pending.delete(approvalId);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    const { projectId, runId, topicId, botId } = entry.approval;
    await this.emitSafe("workspace.approval.resolved", {
      projectId,
      runId,
      topicId,
      botId,
      approvalId,
      status
    });
    entry.resolve(status === "allowed");
    return true;
  }

  async request(ctx: WorkspaceApprovalRequestContext): Promise<boolean> {
    if (ctx.signal?.aborted) return false;

    const policy = ctx.runId ? ctx.getPolicy?.() : undefined;
    const fullAccess = canMutate(policy, ctx.taskRevision) && policy.toolPolicy === "full_access";
    const boundary = await validateToolCallBoundary(
      ctx.toolName,
      ctx.input,
      ctx.allowedTools,
      ctx.cwd,
      ctx.privateRoots,
      fullAccess
    );
    if (!boundary.allowed || ctx.signal?.aborted) return false;

    // The policy can change while resolving paths. Never authorize from a pre-I/O snapshot.
    const livePolicy = ctx.runId ? ctx.getPolicy?.() : undefined;
    if (fullAccess && (livePolicy?.toolPolicy !== "full_access" || livePolicy.deliveryMode === "proposal")) return false;
    if (isReadOnlyTool(ctx.toolName)) {
      return !ctx.runId || (!!livePolicy?.active && livePolicy.taskRevision === ctx.taskRevision && livePolicy.toolPolicy !== "none");
    }

    if (!ctx.runId) {
      if (!ctx.discussionActive?.() || !ctx.topicId || !ctx.signal) return false;
      // An allow-once decision must cover the exact visible input, never a truncated or masked suffix.
      const serialized = JSON.stringify(ctx.input, null, 2);
      if (!serialized || serialized !== formatInputPreview(ctx.input)) return false;
    } else {
      if (!canMutate(livePolicy, ctx.taskRevision)) return false;
      if (effectiveApprovalMode(livePolicy) === "auto" || this.hasTaskGrant(ctx.runId, ctx.taskRevision, ctx.toolName)) return true;
    }

    const projectPendingCount = [...this.pending.values()].filter(e => e.approval.projectId === ctx.projectId).length;
    if (projectPendingCount >= MAX_PENDING_PER_PROJECT) {
      return false;
    }

    const now = Date.now();
    const expiresAt = Math.min(now + APPROVAL_TTL_MS, ctx.expiresAt ?? Infinity);
    if (expiresAt <= now) return false;
    const approvalId = uuid();
    const revision = ++this.revisionCounter;
    const approval: WorkspacePendingApproval = {
      approvalId,
      projectId: ctx.projectId,
      runId: ctx.runId,
      topicId: ctx.topicId,
      stepId: ctx.stepId,
      botId: ctx.botId,
      botName: ctx.botName,
      toolName: ctx.toolName,
      risk: classifyToolRisk(ctx.toolName, ctx.input),
      summary: summarizeToolInput(ctx.toolName, ctx.input),
      inputPreview: formatInputPreview(ctx.input),
      taskRevision: ctx.taskRevision,
      revision,
      expiresAt
    };

    return new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => {
        void this.settle(approvalId, "expired");
      }, expiresAt - now);
      timer.unref();

      let cleanupAbort: (() => void) | undefined;
      if (ctx.signal) {
        const onAbort = () => {
          void this.settle(approvalId, "superseded");
        };
        if (ctx.signal.aborted) {
          clearTimeout(timer);
          resolvePromise(false);
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => ctx.signal?.removeEventListener("abort", onAbort);
      }

      const entry: PendingEntry = {
        approval,
        getPolicy: ctx.getPolicy,
        discussionActive: ctx.discussionActive,
        timer,
        cleanupAbort,
        resolve: resolvePromise
      };
      this.pending.set(approvalId, entry);

      void this.emitSafe("workspace.approval.requested", {
        projectId: approval.projectId,
        runId: approval.runId,
        topicId: approval.topicId,
        botId: approval.botId,
        approval: structuredClone(approval)
      });
    });
  }

  async respond(projectId: string, params: Input): Promise<{ resolved: true; alreadyResolved: boolean }> {
    const approvalId = field(params.approvalId, 180);
    const decision = params.decision;
    if (decision !== "deny" && decision !== "allow_once" && decision !== "allow_task") {
      invalid("unsupported workspace approval decision");
    }
    const expectedRevision =
      params.expectedRevision !== undefined
        ? integer(params.expectedRevision, 0, Number.MAX_SAFE_INTEGER)
        : undefined;

    const entry = this.pending.get(approvalId);
    if (!entry) {
      return { resolved: true, alreadyResolved: true };
    }
    if (entry.approval.projectId !== projectId) {
      throw new HostError("NOT_FOUND", "workspace approval not found");
    }
    if (Date.now() >= entry.approval.expiresAt) {
      await this.settle(approvalId, "expired");
      throw new HostError("APPROVAL_EXPIRED", "workspace approval expired");
    }
    if (expectedRevision !== undefined && expectedRevision !== entry.approval.revision) {
      throw new HostError("APPROVAL_STALE", "workspace approval revision mismatch");
    }
    if (entry.discussionActive) {
      if (!entry.discussionActive()) {
        await this.settle(approvalId, "superseded");
        throw new HostError("APPROVAL_STALE", "discussion already stopped");
      }
      if (decision === "allow_task") invalid("discussion operations require individual approval");
    }
    if (entry.getPolicy) {
      const live = entry.getPolicy();
      if (!canMutate(live, entry.approval.taskRevision)) {
        await this.settle(approvalId, "superseded");
        throw new HostError("APPROVAL_STALE", "workspace task is no longer accepting this approval");
      }
    }

    const allowed = decision !== "deny";
    if (decision === "allow_task") {
      this.addTaskGrant(entry.approval.runId, entry.approval.taskRevision, entry.approval.toolName);
    }
    await this.settle(approvalId, allowed ? "allowed" : "denied");

    if (decision === "allow_task") {
      // Auto-release any other queued pending approvals for the same (runId, taskRevision, toolName).
      const matching = [...this.pending.entries()].filter(
        ([, other]) =>
          other.approval.runId === entry.approval.runId &&
          other.approval.taskRevision === entry.approval.taskRevision &&
          other.approval.toolName === entry.approval.toolName
      );
      for (const [otherId] of matching) {
        await this.settle(otherId, "allowed");
      }
    }

    return { resolved: true, alreadyResolved: false };
  }

  async syncPolicy(runId: string, policy: LiveRunPolicy): Promise<void> {
    if (!canMutate(policy, policy.taskRevision)) {
      this.clearTaskGrants(runId);
      await this.supersede(runId);
      return;
    }

    this.clearTaskGrants(runId, policy.taskRevision);
    if (effectiveApprovalMode(policy) === "ask") {
      this.clearTaskGrants(runId);
    }

    const entries = [...this.pending.entries()].filter(([, e]) => e.approval.runId === runId);
    for (const [approvalId, entry] of entries) {
      if (entry.approval.taskRevision !== policy.taskRevision) {
        await this.settle(approvalId, "superseded");
      } else if (effectiveApprovalMode(policy) === "auto") {
        await this.settle(approvalId, "allowed");
      }
    }
  }

  async supersede(runId: string): Promise<void> {
    this.clearTaskGrants(runId);
    const entries = [...this.pending.entries()].filter(([, e]) => e.approval.runId === runId);
    for (const [approvalId] of entries) {
      await this.settle(approvalId, "superseded");
    }
  }

  async supersedeProject(projectId: string): Promise<void> {
    const entries = [...this.pending.entries()].filter(([, e]) => e.approval.projectId === projectId);
    const runIds = new Set(entries.map(([, e]) => e.approval.runId));
    for (const runId of runIds) this.clearTaskGrants(runId);
    for (const [approvalId] of entries) {
      await this.settle(approvalId, "superseded");
    }
  }

  async supersedeAll(): Promise<void> {
    this.taskGrants.clear();
    for (const [approvalId] of [...this.pending.entries()]) {
      await this.settle(approvalId, "superseded");
    }
  }

  pendingForProject(projectId: string): WorkspacePendingApproval[] {
    return [...this.pending.values()]
      .filter(entry => entry.approval.projectId === projectId)
      .map(entry => structuredClone(entry.approval));
  }

  pendingCount(): number {
    return this.pending.size;
  }
}
