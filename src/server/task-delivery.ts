import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HostConfig } from "../config.js";
import { HostError } from "../errors.js";
import type { MetaStore, SessionMeta } from "../meta/store.js";
import type { TokenStore } from "../security/tokens.js";
import { sha256 } from "../util/id.js";
import { readJsonFile, writeJsonFileAtomic } from "../util/json-file.js";
import type { OperationalLogger } from "../util/logger.js";
import { str } from "./request-params.js";
import { SnapshotPages } from "./snapshot-pages.js";
import { TaskNotifications, type TaskNotice, type TurnNotice, type WorkspaceNotice } from "./task-notifications.js";
import type { RoutineResult } from "../workspace/routines.js";
import { TurnEvidence, type TurnReport } from "./turn-report.js";
import { MAX_TERMINAL_TURNS, type TurnRecord } from "./turn-store.js";

type TurnSource = {
  turns: ReadonlyMap<string, TurnRecord>;
  pendingApprovals: ReadonlyMap<string, { sessionId: string; turnId: string; revision: number; expiresAt: number }>;
};

function summary(turn: TurnRecord, source: TurnSource) {
  const waiting = turn.status === "running" && Array.from(source.pendingApprovals.values()).some(item => item.turnId === turn.id);
  return {
    id: turn.id, sessionId: turn.sessionId, status: waiting ? "waiting_approval" : turn.status,
    createdAt: turn.createdAt, settledAt: turn.settledAt, settledReason: turn.settledReason ?? null,
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}), ...(turn.compact ? { compact: true } : {}),
    ...(turn.persistent ? { persistent: turn.persistent } : {}),
    ...(turn.budget ? { budget: turn.budget } : {}), ...(turn.progress ? { progress: turn.progress } : {})
  };
}

export class TaskDelivery {
  private readonly directory: string;
  private readonly evidence = new Map<string, TurnEvidence>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly finishing = new Map<string, Promise<void>>();
  private readonly pages = new SnapshotPages<ReturnType<typeof summary>>(100, 768 * 1024);
  private readonly reminders?: TaskNotifications;

  constructor(private readonly config: HostConfig, private readonly meta: MetaStore, tokens: TokenStore,
              private readonly source: TurnSource, private readonly logger?: Pick<OperationalLogger, "warn">,
              private readonly canOpenResult?: (notice: WorkspaceNotice) => Promise<boolean>) {
    this.directory = join(config.dataDir, "meta", "task-reports");
    const settings = config.taskNotifications;
    if (settings) this.reminders = new TaskNotifications({
      dataDir: config.dataDir, settings, ...(logger ? { logger } : {}),
      needsInput: id => this.source.turns.get(id)?.persistent?.phase === "needs_input",
      eligible: async notice => {
        const devices = await tokens.listDevices();
        if (!devices.some(device => device.deviceId === settings.deviceId && !device.revokedAt)) return false;
        if (notice.kind === "workspace") return this.canOpenResult?.(notice) ?? false;
        const session = await this.meta.getSession(notice.sessionId);
        const turn = this.source.turns.get(notice.turnId);
        if (!session || session.deletedAt || session.nativePathConflict || !turn || turn.sessionId !== session.id || turn.submittingDevice !== settings.deviceId) return false;
        if (session.projectId && await this.meta.getProjectDeletion(session.projectId)) return false;
        if (notice.kind !== "approval") return turn.status === notice.kind;
        const approval = this.source.pendingApprovals.get(notice.approvalId ?? "");
        return approval?.turnId === turn.id && approval.revision === notice.revision && approval.expiresAt > Date.now();
      }
    });
  }

  async start() {
    const known = new Set(Array.from(this.source.turns.keys(), id => `${sha256(id)}.json`));
    for (const name of await readdir(this.directory).catch(() => [])) {
      if (/^[a-f0-9]{64}\.json$/.test(name) && !known.has(name)) await rm(join(this.directory, name)).catch(() => undefined);
    }
    if (this.reminders) {
      const events: { notice: TaskNotice; occurredAt: number }[] = [];
      for (const turn of this.source.turns.values()) {
        if (turn.submittingDevice === this.config.taskNotifications?.deviceId && turn.settledAt &&
            (turn.status === "completed" || turn.status === "failed")) {
          events.push({ notice: { kind: turn.status, turnId: turn.id, sessionId: turn.sessionId }, occurredAt: Date.parse(turn.settledAt) });
        }
      }
      await this.reminders.enqueueBatch(events).catch(() =>
        this.logger?.warn("task-delivery", "Task reminder recovery deferred", {
          code: "REMINDER_RECOVERY_DEFERRED"
        })
      );
      await this.reminders.start();
    }
  }

  async close() {
    await this.reminders?.close();
    await Promise.allSettled(this.pending.values());
  }

  async begin(turn: TurnRecord, session: SessionMeta) {
    if (turn.compact) return;
    await this.finishing.get(session.id);
    const project = session.projectId && await this.meta.getProject(session.projectId).catch(() => undefined);
    const capture = await TurnEvidence.begin(project && project.path === session.projectPath ? project.path : undefined);
    if (this.source.turns.get(turn.id) === turn && !turn.settledAt) this.evidence.set(turn.id, capture);
  }

  observe(turnId: string, kind: string, payload: Record<string, unknown>) {
    this.evidence.get(turnId)?.observe(kind, payload);
  }

  async notifyResult({ projectId, runId, topicId, failed, at }: RoutineResult) {
    await this.reminders?.enqueue({ kind: "workspace", projectId, runId, topicId, failed }, at);
  }

  private notify(turn: TurnRecord, notice: TurnNotice) {
    if (!this.reminders || this.config.taskNotifications?.deviceId !== turn.submittingDevice) return;
    void this.reminders.enqueue(notice, turn.settledAt ? Date.parse(turn.settledAt) : Date.now()).catch(() =>
      this.logger?.warn("task-delivery", "Could not queue a task reminder", {
        code: "REMINDER_ENQUEUE_FAILED"
      })
    );
  }

  approval(turn: TurnRecord, approvalId: string, revision: number) {
    this.notify(turn, { kind: "approval", sessionId: turn.sessionId, turnId: turn.id, approvalId, revision });
  }

  settled(turn: TurnRecord) {
    if (turn.status === "completed" || turn.status === "failed") {
      this.notify(turn, { kind: turn.status, sessionId: turn.sessionId, turnId: turn.id });
    }
    const capture = this.evidence.get(turn.id);
    this.evidence.delete(turn.id);
    if (!capture) return;
    const save = capture.finish().then(result => writeJsonFileAtomic(this.file(turn.id), result))
      .catch(() =>
        this.logger?.warn("task-delivery", "Task report unavailable", {
          code: "TASK_REPORT_UNAVAILABLE"
        })
      ).finally(() => {
        this.pending.delete(turn.id);
        if (this.finishing.get(turn.sessionId) === save) this.finishing.delete(turn.sessionId);
      });
    this.pending.set(turn.id, save);
    this.finishing.set(turn.sessionId, save);
  }

  private file(id: string) { return join(this.directory, `${sha256(id)}.json`); }

  remove(id: string) {
    this.evidence.delete(id);
    this.pages.invalidate(row => row.id === id);
    void Promise.resolve(this.pending.get(id)).then(() => rm(this.file(id))).catch(() => undefined);
  }

  async page(params: Record<string, unknown>, deviceId: string) {
    const { limit = 50, cursor } = params;
    const sessions = await this.meta.taskSessionIds();
    const source = this.source;
    const { rows, ...page } = await this.pages.read({ deviceId, limit, cursor }, () =>
      Array.from(source.turns.values()).filter(turn => sessions.has(turn.sessionId))
        .map(turn => summary(turn, source)).sort((left, right) => Number(!!left.settledAt) - Number(!!right.settledAt) ||
          (right.settledAt ?? right.createdAt).localeCompare(left.settledAt ?? left.createdAt) || right.id.localeCompare(left.id)),
      row => sessions.has(row.sessionId));
    return { turns: rows, retention: MAX_TERMINAL_TURNS, ...page };
  }

  async detail(turnId: string, sessionId?: string) {
    const source = this.source;
    const turn = source.turns.get(turnId);
    if (!turn || (sessionId !== undefined && turn.sessionId !== sessionId)) throw new HostError("NOT_FOUND", "Task unavailable");
    const session = await this.meta.getSession(turn.sessionId);
    if (!session || session.deletedAt || session.nativePathConflict ||
        (session.projectId && await this.meta.getProjectDeletion(session.projectId)) || !source.turns.has(turnId)) {
      throw new HostError("NOT_FOUND", "Task unavailable");
    }
    return summary(turn, source);
  }

  async report(params: Record<string, unknown>) {
    const id = str(params.turnId, "turnId"), sessionId = str(params.sessionId, "sessionId");
    const turn = await this.detail(id, sessionId);
    if (!turn.settledAt || this.pending.has(id)) return { turn, state: "pending" };
    const evidence = await readJsonFile<TurnReport | null>(this.file(id), null).catch(() => null);
    if (!this.source.turns.has(id)) throw new HostError("NOT_FOUND");
    return evidence ? { turn, state: "ready", evidence } : { turn, state: "unavailable" };
  }

  async preference(deviceId: string, enabled: unknown) {
    if (enabled !== undefined && typeof enabled !== "boolean") throw new HostError("INVALID_ARGUMENT");
    if (!this.reminders || this.config.taskNotifications?.deviceId !== deviceId) return { available: false, enabled: false };
    try { return { available: true, enabled: await this.reminders.preference(enabled) }; }
    catch { throw new HostError("CAPABILITY_UNAVAILABLE", "Check Bark configuration"); }
  }

  async resolve(deviceId: string, locator: string) {
    const notice = await this.reminders?.resolve(locator, deviceId);
    if (!notice) throw new HostError("NOT_FOUND", "Reminder unavailable");
    if (notice.kind === "workspace") {
      if (!await this.canOpenResult?.(notice)) throw new HostError("NOT_FOUND", "Result unavailable");
      const { projectId, topicId, runId } = notice;
      return { workspace: { projectId, topicId, runId } };
    }
    if (this.source.turns.get(notice.turnId)?.submittingDevice !== deviceId) throw new HostError("NOT_FOUND");
    const turn = await this.detail(notice.turnId, notice.sessionId);
    const pending = this.source.pendingApprovals.get(notice.approvalId ?? "");
    const actionable = notice.kind === "approval" && turn.status === "waiting_approval" && pending?.turnId === turn.id &&
      pending.sessionId === notice.sessionId && pending.revision === notice.revision && pending.expiresAt > Date.now();
    return { turn, notice, actionable };
  }

  async revoke(deviceId: string) {
    if (this.config.taskNotifications?.deviceId === deviceId) {
      await this.reminders?.preference(false).catch(() =>
        this.logger?.warn("task-delivery", "Task reminder cleanup deferred", {
          code: "REMINDER_CLEANUP_DEFERRED"
        })
      );
    }
  }
}
