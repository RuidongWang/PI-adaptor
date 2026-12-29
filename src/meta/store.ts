import { join } from "node:path";
import { HostError } from "../errors.js";
import { CachedJsonDocument } from "../util/cached-json-document.js";
import { uuid } from "../util/id.js";
import { syncDirectory } from "../util/json-file.js";
import { SerialQueue } from "../util/serial-queue.js";

export type ProjectRecord = {
  id: string;
  label: string;
  path: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type SessionMeta = {
  id: string;
  title: string;
  projectId: string | null;
  projectPath: string;
  mode: "agent" | "plan";
  permissionMode: "ask" | "auto";
  providerId: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  revision: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  nativePath?: string | null;
  previousNativePaths?: string[];
  nativePathConflict?: boolean;
  creationEventPending?: boolean;
  branchEventPending?: boolean;
  parentSession?: string;
  deletion?: { version: string | null };
  deletedAt?: string;
  readOnlyReason?: string | null;
};

type ExtensionCleanup = { sessionId: string; version: string }[];

type MetaFile = {
  version: 1;
  projects: Array<ProjectRecord & { extensionCleanup?: ExtensionCleanup }>;
  sessions: SessionMeta[];
};

const EMPTY: MetaFile = { version: 1, projects: [], sessions: [] };

export class MetaStore {
  private readonly writes = new SerialQueue();
  private readonly directory: string;
  private readonly document: CachedJsonDocument<MetaFile>;

  constructor(dataDir: string) {
    this.directory = join(dataDir, "meta");
    this.document = new CachedJsonDocument(
      join(this.directory, "catalog.json"),
      () => structuredClone(EMPTY),
      1,
      "unsupported catalog version"
    );
  }

  private load(): Promise<MetaFile> {
    return this.document.load();
  }

  private async draft(): Promise<MetaFile> {
    return structuredClone(await this.load());
  }

  private save(value: MetaFile): Promise<void> {
    return this.document.save(value);
  }

  async listProjects(includeArchived = true): Promise<ProjectRecord[]> {
    const projects = (await this.load()).projects.filter((project) => !project.deletedAt && (includeArchived || !project.archived));
    return structuredClone(projects);
  }

  async registerProject(path: string, label: string, now = new Date()): Promise<ProjectRecord> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const existing = data.projects.find((project) => project.path === path && !project.deletedAt);
      if (existing) {
        existing.label = label;
        existing.updatedAt = now.toISOString();
        await this.save(data);
        return structuredClone(existing);
      }
      const project: ProjectRecord = {
        id: uuid(),
        label,
        path,
        archived: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString()
      };
      data.projects.push(project);
      await this.save(data);
      return structuredClone(project);
    });
  }

  async updateProject(
    projectId: string,
    { label, archived }: { label?: string; archived?: boolean },
    now = new Date()
  ): Promise<ProjectRecord> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const project = data.projects.find((entry) => entry.id === projectId && !entry.deletedAt);
      if (!project) throw new HostError("NOT_FOUND", "project not found");
      if (label !== undefined) project.label = label;
      if (archived !== undefined) project.archived = archived;
      project.updatedAt = now.toISOString();
      await this.save(data);
      return structuredClone(project);
    });
  }

  async deleteProject(projectId: string, now = new Date(), cleanup: ExtensionCleanup = []): Promise<ProjectRecord> {
    const pending = structuredClone(cleanup);
    return this.writes.run(async () => {
      const data = await this.draft();
      const project = data.projects.find((entry) => entry.id === projectId && !entry.deletedAt);
      if (!project) throw new HostError("NOT_FOUND", "project not found");
      project.deletedAt = project.updatedAt = now.toISOString();
      const result: ProjectRecord = { ...project };
      if (pending.length) project.extensionCleanup = pending;
      await this.save(data);
      return result;
    });
  }

  async getProjectDeletion(projectId: string): Promise<ExtensionCleanup | null> {
    const project = (await this.load()).projects.find(entry => entry.id === projectId && entry.deletedAt);
    return project ? structuredClone(project.extensionCleanup ?? []) : null;
  }

  async pendingProjectDeletions(): Promise<string[]> {
    return (await this.load()).projects.filter(project => project.extensionCleanup?.length).map(project => project.id);
  }

  async isExtensionDeletionPending(sessionId: string, version: string): Promise<boolean> {
    const pending = (await this.load()).projects.some(project => project.deletedAt &&
      project.extensionCleanup?.some(entry => entry.sessionId === sessionId && entry.version === version));
    if (pending) await this.confirmProjectDeletion();
    return pending;
  }

  confirmProjectDeletion(): Promise<void> {
    // A recovered tombstone may come from a rename whose directory sync failed.
    return syncDirectory(this.directory);
  }

  async finishProjectDeletion(projectId: string): Promise<void> {
    await this.writes.run(async () => {
      const data = await this.draft();
      const project = data.projects.find(entry => entry.id === projectId);
      if (!project?.extensionCleanup) return;
      delete project.extensionCleanup;
      await this.save(data);
    });
  }

  async getProject(projectId: string): Promise<ProjectRecord> {
    const project = (await this.load()).projects.find((entry) => entry.id === projectId && !entry.deletedAt);
    if (!project) throw new HostError("NOT_FOUND", "project not found");
    return structuredClone(project);
  }

  async listSessions(includeArchived = true): Promise<SessionMeta[]> {
    const sessions = (await this.load()).sessions.filter((session) => !session.deletedAt && (includeArchived || !session.archived));
    return structuredClone(sessions);
  }

  async taskSessionIds(): Promise<Set<string>> {
    const catalog = await this.load();
    const projects = new Set(catalog.projects.filter(project => !project.deletedAt).map(project => project.id));
    const sessions = new Set<string>();
    for (const session of catalog.sessions) {
      if (!session.deletedAt && !session.nativePathConflict && (!session.projectId || projects.has(session.projectId))) {
        sessions.add(session.id);
      }
    }
    return sessions;
  }

  async importDiscoveredSessions(input: SessionMeta[], named: Set<string>, titles: Map<string, string>): Promise<void> {
    if (input.length === 0) return;
    const sessions = structuredClone(input);
    const namedSessions = new Set(named);
    const titlesBeforeScan = new Map(titles);
    await this.writes.run(async () => {
      const data = await this.draft();
      const known = new Map(data.sessions.map((session) => [session.id, session]));
      const observedIds = new Set(sessions.map(session => session.id));
      const superseded = new Set<string>();
      for (const session of sessions) {
        if (!session.nativePath || session.readOnlyReason || observedIds.has(session.nativePath)) continue;
        const placeholder = known.get(session.nativePath);
        if (placeholder && !placeholder.deletedAt && placeholder.nativePath === placeholder.id &&
            placeholder.projectPath === "" && placeholder.readOnlyReason) superseded.add(placeholder.id);
      }
      if (superseded.size) data.sessions = data.sessions.filter(session => !superseded.has(session.id));
      let changed = superseded.size > 0;
      for (const session of sessions) {
        const existing = known.get(session.id);
        if (existing) {
          if (existing.deletedAt || existing.nativePath !== session.nativePath) continue;
          const title = !session.readOnlyReason && namedSessions.has(session.id) && titlesBeforeScan.get(session.id) === existing.title
            ? session.title : existing.title;
          const updatedAt = session.updatedAt > existing.updatedAt ? session.updatedAt : existing.updatedAt;
          const readOnlyReason = existing.readOnlyReason ?? session.readOnlyReason;
          const parentChanged = session.parentSession !== undefined && session.parentSession !== existing.parentSession;
          if (title !== existing.title || updatedAt !== existing.updatedAt || readOnlyReason !== (existing.readOnlyReason ?? null) || parentChanged) {
            Object.assign(existing, { title, updatedAt, readOnlyReason });
            if (session.parentSession !== undefined) existing.parentSession = session.parentSession;
            existing.revision += 1;
            changed = true;
          }
        } else {
          known.set(session.id, session);
          data.sessions.push(session);
          changed = true;
        }
      }
      if (changed) await this.save(data);
    });
  }

  async upsertSession(input: SessionMeta): Promise<SessionMeta> {
    const session = structuredClone(input);
    return this.writes.run(async () => {
      const data = await this.draft();
      const index = data.sessions.findIndex((entry) => entry.id === session.id);
      if (index >= 0) data.sessions[index] = { ...data.sessions[index], ...session };
      else data.sessions.push(session);
      await this.save(data);
      return structuredClone(session);
    });
  }

  async getSession(sessionId: string): Promise<SessionMeta | null> {
    return structuredClone((await this.load()).sessions.find((entry) => entry.id === sessionId) ?? null);
  }

  async updateSession(
    sessionId: string,
    input: Partial<Omit<SessionMeta, "id" | "createdAt" | "revision">>,
    { incrementRevision = false, now = new Date() } = {}
  ): Promise<SessionMeta> {
    const changes = structuredClone(input);
    return this.writes.run(async () => {
      const data = await this.draft();
      const session = data.sessions.find((entry) => entry.id === sessionId && !entry.deletedAt);
      if (!session) throw new HostError("NOT_FOUND", "session not found");
      Object.assign(session, changes, { updatedAt: now.toISOString() });
      if (incrementRevision) session.revision += 1;
      await this.save(data);
      return structuredClone(session);
    });
  }

  async pendingDeletions(): Promise<SessionMeta[]> {
    return structuredClone((await this.load()).sessions.filter(session => session.deletion));
  }

  async finishDeletion(sessionId: string): Promise<void> {
    await this.writes.run(async () => {
      const data = await this.draft();
      const session = data.sessions.find(entry => entry.id === sessionId);
      if (!session?.deletion) return;
      delete session.deletion;
      await this.save(data);
    });
  }

  async deleteSession(sessionId: string, now = new Date(), deletion?: { version: string | null }): Promise<SessionMeta> {
    const pending = deletion && { ...deletion };
    return this.writes.run(async () => {
      const data = await this.draft();
      const session = data.sessions.find((entry) => entry.id === sessionId);
      if (!session) throw new HostError("NOT_FOUND", "session not found");
      session.deletedAt = session.updatedAt = now.toISOString();
      if (pending) session.deletion = pending;
      await this.save(data);
      return structuredClone(session);
    });
  }
}
