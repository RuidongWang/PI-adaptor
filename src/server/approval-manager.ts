import { HostError } from "../errors.js";
import type { HostEvent } from "../events/journal.js";
import type { SessionMeta } from "../meta/store.js";
import { sha256, uuid } from "../util/id.js";
import type { KeyedMutex } from "../util/keyed-mutex.js";
import type { OperationalLogger } from "../util/logger.js";
import { HISTORY_TEXT_CHUNK_BYTES, textPreview } from "./history-projector.js";
import { str } from "./request-params.js";
import type { SessionAccess } from "./session-access.js";
import type { TaskDelivery } from "./task-delivery.js";
import { ACTIVE_TURN_STATUSES } from "./turn-store.js";
import type { PendingApproval, SessionActivity, TurnRegistry } from "./turn-types.js";

const APPROVAL_INLINE_BYTES = 4 * 1024;
const MAX_APPROVAL_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_APPROVAL_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_SESSION_APPROVALS = 16;

export type ApprovalManagerDeps = {
  pendingApprovals: TurnRegistry["pendingApprovals"];
  turns: TurnRegistry["turns"];
  sessionLocks: KeyedMutex;
  turnStopLocks: KeyedMutex;
  sessions: SessionAccess;
  delivery: TaskDelivery;
  isShuttingDown: () => boolean;
  isEditing: (turnId: string) => boolean;
  trackWork: <T>(work: Promise<T>) => Promise<T>;
  emit: (scope: "host" | "session", kind: string, payload: Record<string, unknown>, extra?: Partial<HostEvent>) => Promise<HostEvent>;
  sessionActivity: (sessionId: string) => SessionActivity;
  publishActivity: (sessionId: string, before?: SessionActivity) => Promise<void>;
  logger?: OperationalLogger | undefined;
};

export class ApprovalManager {
  private readonly allowedSessionTools = new Map<string, Set<string>>();
  private approvalRevision = 0;

  constructor(private readonly deps: ApprovalManagerDeps) {}

  hasPendingForTurn(turnId: string): boolean {
    for (const pending of this.deps.pendingApprovals.values()) {
      if (pending.turnId === turnId) return true;
    }
    return false;
  }

  pendingSnapshots(sessionId: string) {
    return [...this.deps.pendingApprovals.entries()]
      .filter(([, pending]) => pending.sessionId === sessionId)
      .map(([id, pending]) => this.approvalProjection(id, pending));
  }

  clearToolGrants(sessionId: string): void {
    this.allowedSessionTools.delete(sessionId);
  }

  readApproval(params: Record<string, unknown>, deviceRole: string) {
    if (deviceRole !== "owner") throw new HostError("FORBIDDEN", "approval requires owner");
    const pending = this.deps.pendingApprovals.get(str(params.approvalId, "approvalId"));
    if (!pending?.fullInput || pending.sessionId !== str(params.sessionId, "sessionId")) {
      throw new HostError("NOT_FOUND", "approval input is no longer available");
    }
    if (params.revision !== pending.revision) throw new HostError("APPROVAL_STALE", "approval revision does not match");
    const offset = params.offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= pending.fullInput.length) {
      throw new HostError("INVALID_ARGUMENT", "approval input offset is out of range");
    }
    return {
      dataBase64: pending.fullInput.subarray(offset, offset + HISTORY_TEXT_CHUNK_BYTES).toString("base64"),
      totalBytes: pending.fullInput.length
    };
  }

  async respondApproval(params: Record<string, unknown>, deviceRole: string) {
    const approvalId = str(params.approvalId, "approvalId");
    if (deviceRole !== "owner") throw new HostError("FORBIDDEN", "approval requires owner");
    const pending = this.deps.pendingApprovals.get(approvalId);
    if (!pending) return { resolved: true, alreadyResolved: true, effectivePermissionMode: "ask" };
    return this.deps.turnStopLocks.run(pending.turnId, () =>
      this.deps.sessionLocks.run(pending.sessionId, () => this.respondApprovalLocked(approvalId, pending, params))
    );
  }

  private async respondApprovalLocked(approvalId: string, pending: PendingApproval, params: Record<string, unknown>) {
    if (this.deps.pendingApprovals.get(approvalId) !== pending) {
      return { resolved: true, alreadyResolved: true, effectivePermissionMode: "ask" };
    }
    if (Date.now() >= pending.expiresAt) {
      await this.finishApproval(approvalId, pending, "expired");
      throw new HostError("APPROVAL_EXPIRED", "approval expired");
    }
    const turn = this.deps.turns.get(pending.turnId);
    if (this.deps.isShuttingDown() || !turn || !ACTIVE_TURN_STATUSES.has(turn.status) || turn.stopRequested) {
      throw new HostError("APPROVAL_STALE", "turn is stopping");
    }
    if (this.deps.isEditing(turn.id)) {
      throw new HostError("CONFLICT", "Task update unconfirmed. Reload before approving");
    }
    if (pending.taskRevision !== (turn.persistent?.taskRevision ?? 0)) {
      throw new HostError("APPROVAL_STALE", "task was edited");
    }
    const expectedRevision =
      typeof params.expectedRevision === "number"
        ? params.expectedRevision
        : typeof (params.context as { expectedRevision?: unknown } | undefined)?.expectedRevision === "number"
          ? (params.context as { expectedRevision: number }).expectedRevision
          : undefined;
    if (expectedRevision !== undefined && expectedRevision !== pending.revision) {
      throw new HostError("APPROVAL_STALE", "approval revision does not match");
    }
    const decision = str(params.decision, "decision");
    if (!["allow-once", "allow-session", "deny"].includes(decision)) {
      throw new HostError("INVALID_ARGUMENT", "unsupported tool approval decision");
    }
    const allowed = decision !== "deny";
    if (allowed && pending.fullInput && (expectedRevision !== pending.revision || params.inputDigest !== pending.inputDigest)) {
      throw new HostError("INVALID_ARGUMENT", "review the full approval input before allowing this request");
    }
    await this.finishApproval(approvalId, pending, allowed ? "allowed" : "denied", decision === "allow-session");
    return { resolved: true, alreadyResolved: false, effectivePermissionMode: "ask" };
  }

  private async finishApproval(
    approvalId: string,
    pending: PendingApproval,
    status: "expired" | "denied" | "allowed" | "superseded",
    remember = false
  ) {
    await this.deps.emit(
      "session",
      "approval.resolved",
      { approvalId, status },
      { sessionId: pending.sessionId, turnId: pending.turnId, revision: pending.revision }
    );
    if (remember) {
      const tools = this.allowedSessionTools.get(pending.sessionId) ?? new Set<string>();
      tools.add(pending.grantKey);
      this.allowedSessionTools.set(pending.sessionId, tools);
    }
    const before = this.deps.sessionActivity(pending.sessionId);
    this.deps.pendingApprovals.delete(approvalId);
    pending.resolve(status === "allowed");
    await this.deps.publishActivity(pending.sessionId, before);
  }

  async requestApproval(
    session: SessionMeta,
    turnId: string,
    toolName: string,
    input: unknown,
    taskRevision = 0
  ): Promise<boolean> {
    const turn = this.deps.turns.get(turnId);
    if (this.deps.isShuttingDown() || !turn || turn.stopRequested || !ACTIVE_TURN_STATUSES.has(turn.status)) return false;
    const encoded = Buffer.from(JSON.stringify(input) ?? "null", "utf8");
    if (encoded.length > MAX_APPROVAL_INPUT_BYTES) return false;
    const approvalId = uuid();
    const revision = ++this.approvalRevision;
    const fullInput = encoded.length > APPROVAL_INLINE_BYTES ? encoded : undefined;
    return new Promise<boolean>((resolve) => {
      const lifetime = 24 * 60 * 60 * 1000;
      const deny = (status: "expired" | "denied" | "superseded") => {
        if (this.deps.isShuttingDown()) {
          clearTimeout(timer);
          resolve(false);
          return;
        }
        void this.deps.trackWork(this.deps.sessionLocks.run(session.id, async () => {
          if (this.deps.pendingApprovals.get(approvalId) === pending) {
            await this.finishApproval(approvalId, pending, status);
          }
        })).catch(() => {
          if (this.deps.pendingApprovals.get(approvalId) === pending) {
            resolve(false);
            clearTimeout(timer);
            if (this.deps.isShuttingDown()) return;
            timer = setTimeout(() => deny(status), 1000);
            timer.unref();
          }
        });
      };
      let timer = setTimeout(() => deny("expired"), lifetime);
      timer.unref();
      const pending: PendingApproval = {
        taskRevision,
        grantKey: JSON.stringify([toolName, sha256(encoded)]),
        retryDenial: (status) => {
          clearTimeout(timer);
          resolve(false);
          if (this.deps.isShuttingDown()) return;
          timer = setTimeout(() => deny(status), 1000);
          timer.unref();
        },
        expiresAt: Date.now() + lifetime,
        sessionId: session.id,
        turnId,
        toolName,
        input: fullInput ? { preview: textPreview(encoded.subarray(0, 1024).toString("utf8"), 512) } : input,
        ...(fullInput ? { fullInput, inputDigest: sha256(fullInput) } : {}),
        revision,
        resolve: (allowed) => {
          clearTimeout(timer);
          resolve(allowed);
        }
      };
      void this.deps.trackWork(this.deps.sessionLocks.run(session.id, async () => {
        const active = [...this.deps.pendingApprovals.values()];
        if (
          this.deps.isShuttingDown() ||
          turn.stopRequested ||
          !ACTIVE_TURN_STATUSES.has(turn.status) ||
          this.deps.isEditing(turnId) ||
          taskRevision !== (turn.persistent?.taskRevision ?? 0) ||
          Date.now() >= pending.expiresAt ||
          active.filter((entry) => entry.sessionId === session.id).length >= MAX_PENDING_SESSION_APPROVALS ||
          (fullInput &&
            active.reduce((bytes, entry) => bytes + (entry.fullInput?.length ?? 0), 0) + fullInput.length >
              MAX_PENDING_APPROVAL_BYTES)
        ) {
          pending.resolve(false);
          return;
        }
        const current = await this.deps.sessions.require(session.id);
        if (current.permissionMode === "auto" || this.allowedSessionTools.get(session.id)?.has(pending.grantKey)) {
          pending.resolve(true);
          return;
        }
        const before = this.deps.sessionActivity(session.id);
        this.deps.pendingApprovals.set(approvalId, pending);
        try {
          await this.deps.emit(
            "session",
            "approval.requested",
            { approval: this.approvalProjection(approvalId, pending) },
            { sessionId: session.id, turnId, revision }
          );
        } catch {
          this.deps.pendingApprovals.delete(approvalId);
          pending.resolve(false);
          return;
        }
        this.deps.delivery.approval(turn, approvalId, revision);
        await this.deps.publishActivity(session.id, before);
      })).catch(() => pending.resolve(false));
    });
  }

  private approvalProjection(id: string, pending: PendingApproval) {
    return {
      id,
      revision: pending.revision,
      kind: "tool",
      title: textPreview(pending.toolName, 256),
      toolName: textPreview(pending.toolName, 256),
      input: pending.input,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      ...(pending.fullInput ? { inputByteLength: pending.fullInput.length } : {})
    };
  }

  async settleForTurn(turnId: string, status: "denied" | "superseded" = "denied"): Promise<void> {
    for (const [approvalId, pending] of [...this.deps.pendingApprovals.entries()]) {
      if (pending.turnId !== turnId) continue;
      try {
        await this.finishApproval(approvalId, pending, status);
      } catch (error) {
        pending.retryDenial(status);
        this.deps.logger?.error("approval-manager", "Approval cancellation event failed", {
          code: "APPROVAL_CANCEL_FAILED",
          details: { turnId, approvalId, status, error }
        });
      }
    }
  }
}
