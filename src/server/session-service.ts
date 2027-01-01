import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { HostError } from "../errors.js";
import type { EventJournal, HostEvent } from "../events/journal.js";
import type { ExtensionSnapshotStore } from "../extensions/snapshot-store.js";
import type { BlobStore } from "../media/blob-store.js";
import type { MetaStore, SessionMeta } from "../meta/store.js";
import type { NativeSession, NativeSessionCatalog } from "../pi/session-catalog.js";
import type { ProviderStore } from "../providers/store.js";
import { sha256, uuid } from "../util/id.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import type { OperationalLogger } from "../util/logger.js";
import {
  HISTORY_PAGE_MAX_ITEMS,
  HISTORY_TEXT_CHUNK_BYTES,
  SNAPSHOT_HISTORY_LIMIT,
  historyPage
} from "./history-projector.js";
import { IdempotencyStore, requestDigest } from "./idempotency.js";
import { ProjectFilesystem } from "./project-filesystem.js";
import { obj, str } from "./request-params.js";
import { SnapshotPages } from "./snapshot-pages.js";
import type { SessionAccess } from "./session-access.js";
import { fallbackSessionTitle, sanitizeSessionTitle, SessionLlmHelper } from "./session-llm.js";
import type { TurnCoordinator } from "./turn-coordinator.js";

export { fallbackSessionTitle, sanitizeSessionTitle };

function validateModes(params: Record<string, unknown>): void {
  if (params.mode === "plan") {
    throw new HostError("CAPABILITY_UNAVAILABLE", "Plan execution is not available on this host", { field: "mode" });
  }
  if (params.mode !== undefined && params.mode !== "agent") {
    throw new HostError("INVALID_ARGUMENT", "unsupported session mode", { field: "mode" });
  }
  if (params.permissionMode !== undefined && params.permissionMode !== "ask" && params.permissionMode !== "auto") {
    throw new HostError("INVALID_ARGUMENT", "unsupported permission mode", { field: "permissionMode" });
  }
}

export type SessionServiceDeps = {
  projectRoot: string;
  sessions: SessionAccess;
  privateRoots: string[];
  meta: MetaStore;
  catalog: NativeSessionCatalog;
  journal: EventJournal;
  blobs: BlobStore;
  providers: ProviderStore;
  allowedHttpProviderOrigins: readonly string[];
  idempotency: IdempotencyStore;
  extensionSnapshots: ExtensionSnapshotStore;
  sessionLocks: KeyedMutex;
  turns: TurnCoordinator;
  shutdownSignal?: AbortSignal;
  logger?: OperationalLogger | undefined;
  emit: (scope: "host" | "session", kind: string, payload: Record<string, unknown>, extra?: Partial<HostEvent>) => Promise<HostEvent>;
};

export class SessionService {
  private readonly graph = new KeyedMutex();
  private readonly pages = new SnapshotPages<ReturnType<SessionService["summarize"]>>(200, 512 * 1024);
  private readonly filesystem: ProjectFilesystem;
  private readonly llm: SessionLlmHelper;

  constructor(private readonly deps: SessionServiceDeps) {
    this.filesystem = new ProjectFilesystem({
      projectRoot: deps.projectRoot,
      privateRoots: deps.privateRoots
    });
    this.llm = new SessionLlmHelper({
      sessions: deps.sessions,
      providers: deps.providers,
      allowedHttpProviderOrigins: deps.allowedHttpProviderOrigins,
      sessionProvider: (session) => deps.turns.sessionProvider(session),
      assertProviderKey: (provider, apiKey, rawBinding) => deps.turns.assertProviderKey(provider, apiKey, rawBinding),
      shutdownSignal: deps.shutdownSignal
    });
  }

  browseProject(path?: string) {
    return this.filesystem.listProjectDirectory(path);
  }

  projectDirectory(path: string): Promise<string> {
    return this.filesystem.projectDirectory(path);
  }

  searchProjectFiles(root: string, query: unknown) {
    return this.filesystem.searchProjectFiles(root, query);
  }

  readProjectFile(root: string, path: string) {
    return this.filesystem.readProjectFile(root, path);
  }

  suggestSessionTitle(params: Record<string, unknown>) {
    return this.llm.suggestSessionTitle(params);
  }

  enhancePrompt(params: Record<string, unknown>) {
    return this.llm.enhancePrompt(params);
  }

  async deleteProject(params: Record<string, unknown>, recoverOnly = false) {
    const projectId = str(params.projectId, "projectId");
    if (str(params.confirmProjectId, "confirmProjectId") !== projectId) {
      throw new HostError("INVALID_ARGUMENT", "project confirmation does not match");
    }
    return this.graph.run("catalog", () => this.deleteProjectLocked(projectId, recoverOnly));
  }

  private async deleteProjectLocked(projectId: string, recoverOnly: boolean) {
    const result = { deleted: true, projectId };
    const pending = await this.deps.meta.getProjectDeletion(projectId);
    if (pending) {
      if (!pending.length && !recoverOnly) throw new HostError("NOT_FOUND", "project not found");
      await this.lockSessions([...new Set(pending.map((entry) => entry.sessionId))].sort(), async () => {
        await this.deps.meta.confirmProjectDeletion();
        await this.cleanProjectDeletion(projectId, pending);
      });
      return result;
    }
    if (recoverOnly) throw new HostError("CONFLICT", "previous project deletion outcome is unknown");
    const sessionIds = [
      ...new Set(
        (await this.deps.meta.listSessions(true))
          .filter((session) => session.projectId === projectId)
          .map((session) => session.id)
      )
    ].sort();
    return this.lockSessions(sessionIds, async () => {
      if (sessionIds.some((sessionId) => this.deps.turns.sessionBusy(sessionId))) {
        throw new HostError("SESSION_BUSY", "a session is running or cleaning up");
      }
      const cleanup: { sessionId: string; version: string }[] = [];
      for (const sessionId of sessionIds) {
        const version = await this.deps.extensionSnapshots.deletionVersion(sessionId);
        if (version !== null) cleanup.push({ sessionId, version });
      }
      await this.deps.meta.deleteProject(projectId, new Date(), cleanup);
      this.pages.invalidate((session) => session.projectId === projectId);
      for (const sessionId of sessionIds) this.deps.turns.forgetSession(sessionId);
      await this.cleanProjectDeletion(projectId, cleanup);
      return result;
    });
  }

  private async cleanProjectDeletion(projectId: string, cleanup: readonly { sessionId: string; version: string }[]) {
    if (!cleanup.length) return;
    for (const { sessionId, version } of cleanup) await this.deps.extensionSnapshots.delete(sessionId, version);
    await this.deps.meta.finishProjectDeletion(projectId);
  }

  summarize(session: SessionMeta) {
    const {
      previousNativePaths: _paths,
      nativePathConflict,
      creationEventPending: _creation,
      branchEventPending: _pending,
      ...summary
    } = session;
    return {
      ...summary,
      ...(nativePathConflict ? { readOnlyReason: "external_write_conflict" } : {}),
      ...this.deps.turns.sessionActivity(session.id)
    };
  }

  async listSessions(includeArchived: boolean) {
    return this.graph.run("catalog", () => this.listSessionsLocked(includeArchived));
  }

  async listPage(params: Record<string, unknown>, deviceId: string) {
    const includeArchived = params.includeArchived !== false;
    const { limit, cursor } = params;
    if (limit === undefined && cursor === undefined) {
      const result = await this.listSessions(includeArchived);
      if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024 - 1024) {
        throw new HostError("PAYLOAD_TOO_LARGE", "use session pagination");
      }
      return result;
    }
    const { rows, ...page } = await this.pages.read(
      { deviceId, includeArchived, limit, cursor },
      async () => (await this.listSessions(includeArchived)).sessions
    );
    return { sessions: rows, revision: 1, ...page };
  }

  private async reconcilePath(session: SessionMeta, matches: NativeSession[]) {
    if (!matches.length) {
      if (session.nativePathConflict) throw new HostError("CONFLICT", "native session identity is unavailable");
      return session;
    }
    const candidate = matches[0]!;
    if (matches.length === 1 && candidate.path === session.nativePath && !session.nativePathConflict) return session;
    if (session.nativePath && session.nativePath !== candidate.path && !(await this.deps.catalog.confirmedMissing(session.nativePath))) {
      const [oldPath, newPath] = await Promise.all([session.nativePath, candidate.path].map((path) => realpath(path).catch(() => null)));
      if (!oldPath || oldPath !== newPath) throw new HostError("CONFLICT", "native session path is ambiguous or unavailable");
    }
    await this.deps.catalog.uniquePath(session.id, matches);
    return this.deps.meta.updateSession(
      session.id,
      {
        nativePath: candidate.path,
        readOnlyReason: null,
        nativePathConflict: false,
        ...(session.nativePath && session.nativePath !== candidate.path
          ? {
              previousNativePaths: [...new Set([...(session.previousNativePaths ?? []), session.nativePath])]
            }
          : {})
      },
      { incrementRevision: true }
    );
  }

  private async listSessionsLocked(includeArchived: boolean) {
    const before = await this.deps.meta.listSessions(true);
    const titlesBeforeScan = new Map(before.map((session) => [session.id, session.title]));
    const { sessions: native, uninspected } = await this.deps.catalog.scanWithCoverage();
    const byId = new Map<string, NativeSession[]>();
    for (const item of native) {
      const matches = byId.get(item.id);
      if (matches) matches.push(item);
      else byId.set(item.id, [item]);
    }
    for (const session of before) {
      const matches = byId.get(session.id);
      if (!matches || (!session.nativePathConflict && matches.length === 1 && matches[0]!.path === session.nativePath)) continue;
      await this.deps.sessionLocks.run(session.id, async () => {
        const current = await this.deps.meta.getSession(session.id);
        if (!current || current.deletedAt) return;
        try {
          if (matches.length > 1 || !this.deps.turns.sessionBusy(current.id)) await this.reconcilePath(current, matches);
        } catch (error) {
          if (!(error instanceof HostError) || !["CONFLICT", "SESSION_READ_ONLY"].includes(error.code)) throw error;
          if (!current.nativePathConflict) {
            await this.deps.meta.updateSession(current.id, { nativePathConflict: true }, { incrementRevision: true });
          }
        }
      });
    }
    const projects = await this.deps.meta.listProjects(true);
    const projectsByPath = new Map(projects.map((project) => [project.path, project.id]));
    await this.deps.meta.importDiscoveredSessions(
      native.map((item): SessionMeta => ({
        id: item.id,
        title: item.title,
        projectId: projectsByPath.get(item.cwd) ?? null,
        projectPath: item.cwd,
        mode: "agent",
        permissionMode: "ask",
        providerId: null,
        modelId: null,
        thinkingLevel: null,
        revision: 1,
        archived: false,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        nativePath: byId.get(item.id)!.length > 1 ? null : item.path,
        ...(byId.get(item.id)!.length > 1 ? { nativePathConflict: true } : {}),
        ...(item.parentSession ? { parentSession: item.parentSession } : {}),
        readOnlyReason: item.readOnlyReason
      })),
      new Set(native.filter((item) => item.hasNativeTitle).map((item) => item.id)),
      titlesBeforeScan
    );
    const seen = new Set(native.map((item) => item.path));
    const ids = new Set(native.map((item) => item.id));
    for (const session of uninspected.size ? [] : before) {
      if (session.nativePathConflict || !session.nativePath || seen.has(session.nativePath) || ids.has(session.id)) continue;
      await this.deps.sessionLocks.run(session.id, async () => {
        const current = await this.deps.meta.getSession(session.id);
        if (!current || current.deletedAt || !current.nativePath || current.nativePath !== session.nativePath || this.deps.turns.sessionBusy(session.id)) return;
        if (await this.deps.catalog.confirmedMissing(current.nativePath)) {
          const marked = await this.deps.meta.deleteSession(current.id, new Date(), { version: null });
          await this.cleanDeletion(marked);
        }
      });
    }
    const sessions = await this.deps.meta.listSessions(includeArchived);
    return {
      sessions: sessions.filter((session) => !session.deletedAt).map((session) => this.summarize(session)),
      revision: 1
    };
  }

  async searchSessions(query: string, limit: number) {
    const result = await this.listSessions(true);
    const lower = query.toLowerCase();
    return {
      sessions: result.sessions
        .filter((session) => `${session.title} ${session.projectPath}`.toLowerCase().includes(lower))
        .slice(0, Math.max(1, Math.min(limit, 200)))
    };
  }

  async createSessionWithKey(params: Record<string, unknown>, deviceId: string, key: string) {
    const digest = requestDigest(params);
    const id = sha256(JSON.stringify(["session/create", deviceId, key, digest]));
    return this.deps.idempotency.run(
      key,
      "session/create",
      digest,
      async () => ({ session: this.summarize(await this.createSession(params, id)) }),
      deviceId,
      undefined,
      () =>
        this.graph.run("catalog", async () => {
          const session = await this.deps.meta.getSession(id);
          return session && !session.deletedAt ? { session: this.summarize(await this.notifyCreation(session)) } : undefined;
        })
    );
  }

  async createSession(params: Record<string, unknown>, id = uuid()): Promise<SessionMeta> {
    return this.graph.run("catalog", () => this.createSessionLocked(params, id));
  }

  private async createSessionLocked(params: Record<string, unknown>, id: string): Promise<SessionMeta> {
    validateModes(params);
    const existing = await this.deps.meta.getSession(id);
    if (existing) {
      if (existing.deletedAt) throw new HostError("CONFLICT", "the created session was deleted");
      return this.notifyCreation(existing);
    }
    const projectId = typeof params.projectId === "string" ? params.projectId : null;
    const project = projectId ? await this.deps.meta.getProject(projectId) : null;
    const now = new Date().toISOString();
    const session: SessionMeta = {
      id,
      title: typeof params.title === "string" && params.title ? params.title : "New session",
      projectId,
      projectPath: project?.path ?? process.cwd(),
      mode: "agent",
      permissionMode: params.permissionMode === "auto" ? "auto" : "ask",
      providerId: typeof params.providerId === "string" ? params.providerId : null,
      modelId: typeof params.modelId === "string" ? params.modelId : null,
      thinkingLevel: typeof params.thinkingLevel === "string" ? params.thinkingLevel : null,
      revision: 1,
      archived: false,
      createdAt: now,
      updatedAt: now,
      creationEventPending: true,
      nativePath: null
    };
    await this.deps.meta.upsertSession(session);
    return this.notifyCreation(session);
  }

  attachSession(sessionId: string) {
    return this.deps.sessionLocks.run(sessionId, () => this.attachSessionSnapshot(sessionId));
  }

  private async attachSessionSnapshot(sessionId: string) {
    let session = await this.deps.sessions.require(sessionId);
    let native = session.nativePath ? await this.deps.catalog.historyForAttach(session.nativePath, sessionId) : undefined;
    if (
      session.nativePath &&
      native?.readOnlyReason === "external_write_conflict" &&
      this.deps.turns.activeTurnIdFor(sessionId)
    ) {
      native = await this.deps.catalog.historyForAttach(session.nativePath, sessionId);
      if (native.readOnlyReason === "external_write_conflict") {
        throw new HostError("CONFLICT", "Session changed while reading. Open it again to refresh.");
      }
    }
    if (
      native &&
      (native.readOnlyReason || !this.deps.turns.activeTurnIdFor(sessionId)) &&
      native.readOnlyReason !== (session.readOnlyReason ?? null)
    ) {
      session = await this.deps.sessions.updateWriteState(session, native.readOnlyReason);
    }
    const cursor = this.deps.journal.currentCursor();
    const history = native?.entries ?? [];
    const pendingApprovals = this.deps.turns.pendingApprovalSnapshots(sessionId);
    const summary = this.summarize(session);
    const active = this.deps.turns.activeSnapshot(summary.activeTurnId);
    const queuedTurns = this.deps.turns.queuedTurnSnapshots(sessionId);
    const result = {
      session: summary,
      snapshot: {
        session: summary,
        revision: session.revision,
        cursor,
        items: [] as Record<string, unknown>[],
        activeItems: active.items,
        activeTurn: active.turn,
        lastTurn: this.deps.turns.lastTurn(sessionId),
        queuedTurns,
        pendingApprovals,
        hasMoreHistory: false,
        replayComplete: true
      },
      replayComplete: true
    };
    const page = await historyPage(
      this.deps.blobs,
      session.id,
      history,
      undefined,
      SNAPSHOT_HISTORY_LIMIT,
      Buffer.byteLength(JSON.stringify(result), "utf8")
    );
    result.snapshot.items = page.items;
    result.snapshot.hasMoreHistory = page.hasMore;
    return result;
  }

  async history(sessionId: string, params: Record<string, unknown> = {}) {
    const range = params.textRange === undefined ? undefined : obj(params.textRange);
    if (range) {
      if (params.beforeItemId !== undefined || params.limit !== undefined) {
        throw new HostError("INVALID_ARGUMENT", "textRange cannot be used with history pagination");
      }
      const itemId = str(range.itemId, "textRange.itemId");
      const offset = range.offset;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new HostError("INVALID_ARGUMENT", "textRange.offset must be a nonnegative integer");
      }
      return this.deps.sessionLocks.run(sessionId, async () => {
        const session = await this.deps.sessions.require(sessionId);
        if (!session.nativePath) throw new HostError("NOT_FOUND", "history item no longer exists");
        const textChunk = await this.deps.catalog.historyTextChunk(
          session.nativePath,
          sessionId,
          itemId,
          offset,
          HISTORY_TEXT_CHUNK_BYTES
        );
        return { items: [], hasMore: false, revision: session.revision, textChunk };
      });
    }
    const limit = params.limit === undefined ? SNAPSHOT_HISTORY_LIMIT : params.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX_ITEMS) {
      throw new HostError("INVALID_ARGUMENT", "history limit must be an integer from 1 to 200", { field: "limit" });
    }
    const beforeItemId = params.beforeItemId === undefined ? undefined : str(params.beforeItemId, "beforeItemId");
    return this.deps.sessionLocks.run(sessionId, async () => {
      const session = await this.deps.sessions.require(sessionId);
      const history = session.nativePath ? await this.deps.catalog.history(session.nativePath, sessionId) : [];
      const result = { items: [] as Record<string, unknown>[], hasMore: false, revision: session.revision };
      const page = await historyPage(
        this.deps.blobs,
        session.id,
        history,
        beforeItemId,
        limit,
        Buffer.byteLength(JSON.stringify(result), "utf8")
      );
      result.items = page.items;
      result.hasMore = page.hasMore;
      return result;
    });
  }

  async configureSession(params: Record<string, unknown>) {
    const sessionId = str(params.sessionId, "sessionId");
    const changes: Partial<SessionMeta> = {};
    validateModes(params);
    if (params.mode === "agent") changes.mode = params.mode;
    if (params.permissionMode === "ask" || params.permissionMode === "auto") changes.permissionMode = params.permissionMode;
    if (typeof params.providerId === "string") changes.providerId = params.providerId;
    if (typeof params.modelId === "string") changes.modelId = params.modelId;
    if (typeof params.thinkingLevel === "string") changes.thinkingLevel = params.thinkingLevel;
    return this.reviseSession(sessionId, changes, async (session) => {
      if (
        (changes.providerId ?? session.providerId) === session.providerId &&
        (changes.modelId ?? session.modelId) === session.modelId &&
        changes.thinkingLevel === undefined
      ) {
        return;
      }
      const provider = (await this.deps.providers.list()).find((entry) => entry.id === (changes.providerId ?? session.providerId));
      const model = provider?.models.find((entry) => entry.id === (changes.modelId ?? session.modelId));
      const levels = model?.thinkingLevels ?? [];
      const preferred = changes.thinkingLevel ?? session.thinkingLevel;
      changes.thinkingLevel =
        preferred && levels.includes(preferred)
          ? preferred
          : model?.defaultThinkingLevel && levels.includes(model.defaultThinkingLevel)
            ? model.defaultThinkingLevel
            : (levels[0] ?? null);
    });
  }

  async renameSession(params: Record<string, unknown>) {
    const sessionId = str(params.sessionId, "sessionId");
    const title = str(params.title, "title");
    return this.reviseSession(sessionId, { title }, async (session) => {
      if (session.nativePath && this.deps.turns.sessionBusy(sessionId)) {
        throw new HostError("SESSION_BUSY", "wait until the session is idle before renaming");
      }
      if (session.readOnlyReason) throw new HostError("SESSION_READ_ONLY", session.readOnlyReason);
      if (!session.nativePath) return;
      try {
        await this.deps.catalog.appendSessionInfo(session.nativePath, title, session.id);
      } catch (error) {
        if (error instanceof HostError && error.code === "SESSION_READ_ONLY") {
          await this.deps.sessions.updateWriteState(session, error.message);
        }
        throw error;
      }
    });
  }

  async archiveSession(params: Record<string, unknown>) {
    const sessionId = str(params.sessionId, "sessionId");
    return this.reviseSession(sessionId, { archived: params.archived === true });
  }

  async reviseSession(
    sessionId: string,
    changes: Partial<Omit<SessionMeta, "id" | "createdAt" | "revision">>,
    beforeSave?: (session: SessionMeta) => Promise<void>
  ): Promise<SessionMeta> {
    return this.deps.sessionLocks.run(sessionId, async () => {
      if (beforeSave) await beforeSave(await this.deps.sessions.require(sessionId));
      const updated = await this.deps.meta.updateSession(sessionId, changes, { incrementRevision: true });
      if (changes.permissionMode !== undefined) this.deps.turns.clearToolGrants(sessionId);
      await this.deps.emit("host", "session.changed", { session: updated }, { sessionId });
      return updated;
    });
  }

  async branchSession(params: Record<string, unknown>, childId?: string, recoverOnly = false) {
    const sessionId = str(params.sessionId, "sessionId");
    return this.graph.run("catalog", () =>
      this.deps.sessionLocks.run(sessionId, () => this.branchLocked(sessionId, params, childId, recoverOnly))
    );
  }

  private async branchLocked(sessionId: string, params: Record<string, unknown>, childId?: string, recoverOnly = false) {
    const existing = childId ? await this.deps.meta.getSession(childId) : null;
    if (existing?.deletedAt) throw new HostError("CONFLICT", "the created branch was deleted");
    if (existing && (existing.branchEventPending !== undefined || existing.creationEventPending !== undefined)) {
      return this.notifyCreation(existing);
    }
    const session = await this.deps.sessions.require(sessionId);
    if (!session.nativePath) throw new HostError("NOT_FOUND", "session has no native file");
    const title = typeof params.title === "string" ? params.title : `${session.title} branch`;
    if (session.projectId) await this.deps.meta.getProject(session.projectId);
    const candidate = childId
      ? (await this.deps.catalog.findSessionInDirectory(dirname(session.nativePath), childId)) ??
        (recoverOnly ? (await this.deps.catalog.scan()).find((item) => item.id === childId) : undefined)
      : undefined;
    if (recoverOnly && !candidate) throw new HostError("CONFLICT", "previous branch outcome is unknown");
    if (candidate && (candidate.parentSession !== session.nativePath || candidate.readOnlyReason)) {
      throw new HostError("CONFLICT", "branch identity changed");
    }
    const child =
      candidate ??
      (await this.deps.catalog
        .inspectFile(await this.deps.catalog.branch(session.nativePath, str(params.fromItemId, "fromItemId"), sessionId, title, childId))
        .catch(() => undefined));
    if (!child) throw new HostError("INTERNAL", "branch was not discoverable");
    return this.notifyCreation(
      await this.deps.meta.upsertSession({
        ...session,
        id: child.id,
        title: child.title,
        nativePath: child.path,
        previousNativePaths: [],
        creationEventPending: true,
        parentSession: session.nativePath,
        revision: 1,
        createdAt: child.createdAt,
        updatedAt: child.updatedAt,
        archived: false,
        readOnlyReason: child.readOnlyReason
      })
    );
  }

  async notifyCreation(session: SessionMeta) {
    if (!(session.creationEventPending ?? session.branchEventPending)) return session;
    if (!this.deps.journal.hasTransition("session.created", session.id)) {
      await this.deps.emit("host", "session.created", { session: this.summarize(session) }, { sessionId: session.id });
    }
    const confirmed = await this.deps.meta.updateSession(session.id, {
      creationEventPending: false,
      ...(session.branchEventPending ? { branchEventPending: false } : {})
    });
    this.deps.journal.confirmTransition(`branch:${session.id}`);
    return confirmed;
  }

  async deleteSession(params: Record<string, unknown>) {
    const sessionId = str(params.sessionId, "sessionId");
    if (str(params.confirmSessionId, "confirmSessionId") !== sessionId) {
      throw new HostError("INVALID_ARGUMENT", "session confirmation does not match");
    }
    return this.graph.run("catalog", async () => {
      const target = await this.deps.meta.getSession(sessionId);
      if (!target) throw new HostError("NOT_FOUND", "session not found");
      const children = new Set<string>();
      let matches: NativeSession[] = [];
      if (!target.deletedAt) {
        const native = await this.deps.catalog.scan();
        matches = native.filter((item) => item.id === sessionId);
        const paths = new Set([target.nativePath, ...(target.previousNativePaths ?? []), ...matches.map((item) => item.path)]);
        for (const item of [...native, ...(await this.deps.meta.listSessions(true))]) {
          if (item.parentSession && paths.has(item.parentSession)) children.add(item.id);
        }
      }
      const ids = [...new Set([sessionId, ...children])].sort();
      return this.lockSessions(ids, async () => {
        let session = (await this.deps.meta.getSession(sessionId))!;
        if (!session.deletedAt) {
          if (ids.some((id) => this.deps.turns.sessionBusy(id))) {
            throw new HostError("SESSION_BUSY", "session or a referencing child is busy");
          }
          session = await this.reconcilePath(session, matches);
          const version = session.nativePath ? await this.deps.catalog.deletionVersion(session.nativePath, sessionId) : null;
          if (session.nativePath && !version) {
            throw new HostError("CONFLICT", "native file disappeared; refresh the catalog before deleting");
          }
          session = await this.deps.meta.deleteSession(sessionId, new Date(), { version });
        }
        await this.cleanDeletion(session);
        return { deleted: true, sessionId };
      });
    });
  }

  private async cleanDeletion(session: SessionMeta): Promise<void> {
    this.pages.invalidate((row) => row.id === session.id);
    if (!session.deletion) return;
    if (session.nativePath && session.deletion.version) {
      await this.deps.catalog.deleteFile(session.nativePath, session.id, session.deletion.version);
    }
    this.deps.turns.clearSessionQueue(session.id);
    this.deps.turns.forgetSession(session.id);
    this.deps.catalog.forgetHistory(session.id);
    this.deps.journal.forgetSession(session.id);
    await this.deps.extensionSnapshots.delete(session.id);
    await this.deps.blobs.deleteSession(session.id);
    if (!this.deps.journal.hasTransition("session.deleted", session.id)) {
      await this.deps.emit("host", "session.deleted", { sessionId: session.id }, { sessionId: session.id });
    }
    await this.deps.meta.finishDeletion(session.id);
    this.deps.journal.confirmTransition(`deleted:${session.id}`);
  }

  async recoverDeletions(): Promise<void> {
    for (const projectId of await this.deps.meta.pendingProjectDeletions()) {
      try {
        await this.graph.run("catalog", () => this.deleteProjectLocked(projectId, true));
      } catch {
        this.deps.logger?.warn("session-service", "Project deletion still pending", {
          code: "PROJECT_DELETE_PENDING",
          details: { projectId }
        });
      }
    }
    for (const session of await this.deps.meta.pendingDeletions()) {
      try {
        await this.deleteSession({ sessionId: session.id, confirmSessionId: session.id });
      } catch {
        this.deps.logger?.warn("session-service", "Session deletion still pending", {
          code: "SESSION_DELETE_PENDING",
          details: { sessionId: session.id }
        });
      }
    }
  }

  private lockSessions<T>(ids: string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = ids;
    return first === undefined ? work() : this.deps.sessionLocks.run(first, () => this.lockSessions(rest, work));
  }
}
