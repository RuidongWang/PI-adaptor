import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { HostError } from "../errors.js";
import { HostState, transaction } from "../server/host-state.js";
import { WorkspaceActivity } from "./activity.js";
import type { RoutineResult } from "./routines.js";
import { budget, conflict, emptyBoard, find, HOST_WORKSPACE_OWNER, normalizeBoard, taskDefaults, type Board, type Bot, type Memory, type Message, type ReviewSettings, type Routine, type Run, type Scope, type Step, type Team, type Topic } from "./state.js";
import { libraryOf, mergeLibraries, withLibrary, type Library } from "./library.js";

export { HOST_WORKSPACE_OWNER } from "./state.js";
export type { Scope } from "./state.js";
export type Receipt = { key: string; digest: string };
export function scopeKey(s: Scope) { return JSON.stringify([s.owner, s.projectId]); }

type CachedRow = { position: number; body: string };
type ScopeRowCache = {
  revision: number;
  topics: Map<string, CachedRow>;
  runs: Map<string, CachedRow>;
};

function checkSize(board: Board, limit = 920000) {
  if (Buffer.byteLength(JSON.stringify(board)) > limit) throw new HostError("PAYLOAD_TOO_LARGE", "archive older conversations first");
}

function mergeHydrated<T extends { id: string }>(
  normalized: { items: T[]; rows: ReadonlyMap<string, CachedRow> },
  inline: unknown
): T[] {
  const inlineItems = Array.isArray(inline) ? inline as T[] : [];
  if (normalized.items.length === 0) return inlineItems;
  if (inlineItems.length === 0) return normalized.items;
  const merged = [...normalized.items];
  for (const item of inlineItems) {
    if (item && typeof item.id === "string" && !normalized.rows.has(item.id)) {
      merged.push(item);
    }
  }
  return merged;
}

/** Preserve existing positions whenever relative order and integer gaps allow so edits/prepends/deletes avoid rewriting untouched rows. */
function assignPositions(ids: readonly string[], prev: ReadonlyMap<string, CachedRow>): number[] {
  const n = ids.length;
  if (n === 0) return [];
  const existingIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (prev.has(ids[i]!)) existingIndices.push(i);
  }
  if (existingIndices.length === 0) return ids.map((_, index) => index);
  let canPreserve = true;
  for (let j = 1; j < existingIndices.length; j++) {
    const prevIdx = existingIndices[j - 1]!;
    const currIdx = existingIndices[j]!;
    const prevPos = prev.get(ids[prevIdx]!)!.position;
    const currPos = prev.get(ids[currIdx]!)!.position;
    if (currPos - prevPos < currIdx - prevIdx) {
      canPreserve = false;
      break;
    }
  }
  const firstIdx = existingIndices[0]!;
  const lastIdx = existingIndices[existingIndices.length - 1]!;
  const firstPos = prev.get(ids[firstIdx]!)!.position;
  const lastPos = prev.get(ids[lastIdx]!)!.position;
  if (!canPreserve || firstPos - firstIdx < -1e12 || lastPos + (n - 1 - lastIdx) > 1e12) {
    return ids.map((_, index) => index);
  }
  const positions = new Array<number>(n);
  for (const idx of existingIndices) {
    positions[idx] = prev.get(ids[idx]!)!.position;
  }
  for (let i = firstIdx - 1; i >= 0; i--) {
    positions[i] = firstPos - (firstIdx - i);
  }
  for (let i = lastIdx + 1; i < n; i++) {
    positions[i] = lastPos + (i - lastIdx);
  }
  for (let j = 1; j < existingIndices.length; j++) {
    const prevIdx = existingIndices[j - 1]!;
    const currIdx = existingIndices[j]!;
    const basePos = positions[prevIdx]!;
    for (let i = prevIdx + 1; i < currIdx; i++) {
      positions[i] = basePos + (i - prevIdx);
    }
  }
  return positions;
}

export const SPACE_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A project snapshot consists of the owner's shared role library and that project's private records.
 * Their revision sum increases on either kind of write, without invalidating unrelated project work.
 */
export class SpaceStore {
  readonly activity = new WorkspaceActivity();
  private readonly state: HostState;
  private readonly ownsState: boolean;
  private readonly hostShared: boolean;
  private readonly rowCache = new Map<string, ScopeRowCache>();
  private db: DatabaseSync | undefined;
  constructor(
    dataDirOrState: string | HostState,
    private readonly notify: (scope: Scope, revision: number) => Promise<void>,
    options: { hostShared?: boolean } = {}
  ) {
    if (typeof dataDirOrState === "string") {
      this.state = new HostState(dataDirOrState);
      this.ownsState = true;
    } else {
      this.state = dataDirOrState;
      this.ownsState = false;
    }
    this.hostShared = options.hostShared === true;
  }
  private get database(): DatabaseSync {
    if (!this.db) throw new HostError("CAPABILITY_UNAVAILABLE", "workspace store is not open");
    return this.db;
  }
  open(existingProjects?: ReadonlySet<string>) {
    this.rowCache.clear();
    this.db = this.state.open("workspace", db => db.exec(
      "CREATE TABLE IF NOT EXISTS spaces (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS space_receipts (scope TEXT, key TEXT, digest TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, key)) WITHOUT ROWID;"
    ));
    // The original workspace migration has already run on existing installations.
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_libraries (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_steps (scope TEXT, run_id TEXT, position INTEGER, body TEXT NOT NULL, PRIMARY KEY(scope,run_id,position)) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_topics (scope TEXT, topic_id TEXT, position INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope, topic_id)) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_runs (scope TEXT, run_id TEXT, position INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope, run_id)) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_routine_history (scope TEXT, topic_id TEXT, position INTEGER NOT NULL, run_id TEXT NOT NULL, message TEXT NOT NULL, run TEXT NOT NULL, PRIMARY KEY(scope, topic_id, position), UNIQUE(scope, run_id)) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_pending_notices (scope TEXT, run_id TEXT, topic_id TEXT NOT NULL, failed INTEGER NOT NULL, occurred_at INTEGER NOT NULL, PRIMARY KEY(scope, run_id)) WITHOUT ROWID");
    const spaceColumns = this.db.prepare("PRAGMA table_xinfo(spaces)").all();
    if (!spaceColumns.some(col => col.name === "owner")) {
      this.db.exec("ALTER TABLE spaces ADD COLUMN owner TEXT GENERATED ALWAYS AS (json_extract(scope, '$[0]')) VIRTUAL");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS spaces_owner ON spaces(owner, revision DESC, scope)");
    const receiptColumns = this.db.prepare("PRAGMA table_info(space_receipts)").all();
    if (!receiptColumns.some(col => col.name === "created_at")) {
      transaction(this.db, () => {
        this.db!.exec("ALTER TABLE space_receipts ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
        this.db!.prepare("UPDATE space_receipts SET created_at = ? WHERE created_at = 0").run(Date.now());
      });
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS space_receipts_time ON space_receipts(created_at)");
    transaction(this.db, () => {
      for (const owner of new Set(this.scopes().map(s => s.owner))) {
        if (this.database.prepare("SELECT 1 FROM workspace_libraries WHERE owner=?").get(owner)) continue;
        const boards = this.projects(owner).filter(b => !existingProjects || existingProjects.has(b.projectId)).map(normalizeBoard);
        if (!boards.length) continue;
        const previous = boards.map(b => JSON.stringify(b));
        const library = mergeLibraries(boards);
        this.writeLibrary(owner, library, 1);
        boards.forEach((board, i) => {
          const remapped = previous[i] !== JSON.stringify(board);
          checkSize(withLibrary(board, library));
          if (remapped) this.writeProject(owner, board, board.revision);
        });
      }
      // Idempotently normalize any legacy monolithic spaces.body rows into workspace_topics and workspace_runs.
      const rows = this.database.prepare("SELECT scope, body FROM spaces").all() as Array<{ scope: string; body: string }>;
      for (const row of rows) {
        const key = String(row.scope);
        const parsed = JSON.parse(String(row.body)) as Board;
        const hasInlineTopics = Array.isArray(parsed.topics) && parsed.topics.length > 0;
        const hasInlineRuns = Array.isArray(parsed.runs) && parsed.runs.length > 0;
        if (!hasInlineTopics && !hasInlineRuns) continue;
        const normTopics = this.loadEntities<Topic>("workspace_topics", "topic_id", key);
        const normRuns = this.loadEntities<Run>("workspace_runs", "run_id", key);
        const topics = mergeHydrated(normTopics, parsed.topics);
        const runs = mergeHydrated(normRuns, parsed.runs);
        this.syncEntities("workspace_topics", "topic_id", key, topics, normTopics.rows);
        this.syncEntities("workspace_runs", "run_id", key, runs, normRuns.rows);
        this.database.prepare("UPDATE spaces SET body=? WHERE scope=?")
          .run(JSON.stringify({ ...parsed, topics: [], runs: [] }), key);
      }
    });
    if (this.hostShared) {
      this.migrateAllOwnersToHost(existingProjects);
    }
  }
  migrateAllOwnersToHost(existingProjects?: ReadonlySet<string>): { migratedOwners: number; mergedProjects: number } {
    const result = transaction(this.database, () => {
      if (this.database.prepare("SELECT value FROM workspace_meta WHERE key=?").get("host_migration_v1")) {
        return { migratedOwners: 0, mergedProjects: 0 };
      }

      const legacyOwners = new Set<string>();
      const addLegacy = (owner: unknown) => {
        if (typeof owner === "string" && owner && owner !== HOST_WORKSPACE_OWNER) legacyOwners.add(owner);
      };
      for (const row of this.database.prepare("SELECT owner FROM workspace_libraries WHERE owner != ?").all(HOST_WORKSPACE_OWNER)) {
        addLegacy(row.owner);
      }
      for (const row of this.database.prepare("SELECT DISTINCT owner FROM spaces WHERE owner != ?").all(HOST_WORKSPACE_OWNER)) {
        addLegacy(row.owner);
      }
      for (const table of ["workspace_topics", "workspace_runs", "workspace_steps", "space_receipts"] as const) {
        for (const row of this.database.prepare(
          `SELECT DISTINCT json_extract(scope, '$[0]') AS owner FROM ${table} WHERE json_extract(scope, '$[0]') != ?`
        ).all(HOST_WORKSPACE_OWNER)) {
          addLegacy(row.owner);
        }
      }

      if (legacyOwners.size === 0) {
        this.database.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
          .run("host_migration_v1", JSON.stringify({ migratedAt: Date.now(), migratedOwners: 0, mergedProjects: 0 }));
        return { migratedOwners: 0, mergedProjects: 0 };
      }

      // 1. Collect all library definitions (explicit rows + fallback extraction from spaces if a legacy owner lacked a library row).
      const libRows = this.database.prepare(
        "SELECT owner, revision, body FROM workspace_libraries ORDER BY revision DESC, CASE WHEN owner = ? THEN 0 ELSE 1 END ASC, owner ASC"
      ).all(HOST_WORKSPACE_OWNER) as Array<{ owner: string; revision: number; body: string }>;
      const ownersWithLibrary = new Set(libRows.map(r => String(r.owner)));
      const libEntries: Array<{ owner: string; revision: number; roles: Library }> = libRows.map(row => {
        const roles = JSON.parse(String(row.body)) as Library;
        roles.taskBudgetDefaults = taskDefaults(roles.taskBudgetDefaults ?? {});
        return { owner: String(row.owner), revision: Number(row.revision), roles };
      });

      for (const owner of legacyOwners) {
        if (ownersWithLibrary.has(owner)) continue;
        const boards = this.projects(owner)
          .filter(b => !existingProjects || existingProjects.has(b.projectId))
          .map(normalizeBoard);
        if (!boards.length) continue;
        const roles = mergeLibraries(boards);
        libEntries.push({ owner, revision: 1, roles });
      }
      libEntries.sort((a, b) =>
        b.revision - a.revision ||
        (a.owner === HOST_WORKSPACE_OWNER ? -1 : b.owner === HOST_WORKSPACE_OWNER ? 1 : a.owner.localeCompare(b.owner))
      );

      const suffixName = (name: string, id: string) => {
        const suffix = " · " + id.slice(0, 6);
        return name.slice(0, 64 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
      };

      const baseLibrary = libEntries[0]?.roles ?? libraryOf(emptyBoard(""));
      const mergedBots: Bot[] = [];
      const botById = new Map<string, Bot>();
      const mergedTeams: Team[] = [];
      const teamById = new Map<string, Team>();

      for (const entry of libEntries) {
        for (const item of entry.roles.bots) {
          const existing = botById.get(item.id);
          if (existing) {
            if (item.version > existing.version) {
              const replacement = structuredClone(item);
              if (mergedBots.some(v => v.id !== replacement.id && v.name === replacement.name)) {
                replacement.name = suffixName(replacement.name, replacement.id);
              }
              mergedBots[mergedBots.indexOf(existing)] = replacement;
              botById.set(replacement.id, replacement);
            } else {
              existing.version = Math.max(existing.version, item.version);
            }
          } else {
            const copy = structuredClone(item);
            if (mergedBots.some(v => v.name === copy.name)) {
              copy.name = suffixName(copy.name, copy.id);
            }
            mergedBots.push(copy);
            botById.set(copy.id, copy);
          }
        }
        for (const item of entry.roles.teams) {
          const existing = teamById.get(item.id);
          if (existing) {
            if (item.version > existing.version) {
              const replacement = structuredClone(item);
              if (mergedTeams.some(v => v.id !== replacement.id && v.name === replacement.name)) {
                replacement.name = suffixName(replacement.name, replacement.id);
              }
              mergedTeams[mergedTeams.indexOf(existing)] = replacement;
              teamById.set(replacement.id, replacement);
            } else {
              existing.version = Math.max(existing.version, item.version);
            }
          } else {
            const copy = structuredClone(item);
            if (mergedTeams.some(v => v.name === copy.name)) {
              copy.name = suffixName(copy.name, copy.id);
            }
            mergedTeams.push(copy);
            teamById.set(copy.id, copy);
          }
        }
      }

      const mergedLibrary: Library = {
        chiefId: baseLibrary.chiefId || emptyBoard("").chiefId,
        bots: mergedBots.length ? mergedBots : emptyBoard("").bots,
        teams: mergedTeams.length ? mergedTeams : emptyBoard("").teams,
        taskBudgetDefaults: taskDefaults(baseLibrary.taskBudgetDefaults ?? {})
      };
      const mergedLibRevision = Math.max(1, libEntries.reduce((sum, entry) => sum + entry.revision, 0));
      if (libEntries.length > 0) {
        this.writeLibrary(HOST_WORKSPACE_OWNER, mergedLibrary, mergedLibRevision);
      }

      // 2. Collect all projectIds touched by any legacy owner.
      const legacyProjectIds = new Set<string>();
      const addProject = (projectId: unknown) => {
        if (typeof projectId === "string" && projectId.length > 0) legacyProjectIds.add(projectId);
      };
      for (const row of this.database.prepare(
        "SELECT DISTINCT json_extract(scope, '$[1]') AS projectId FROM spaces WHERE owner != ?"
      ).all(HOST_WORKSPACE_OWNER)) {
        addProject(row.projectId);
      }
      for (const table of ["workspace_topics", "workspace_runs", "workspace_steps", "space_receipts"] as const) {
        for (const row of this.database.prepare(
          `SELECT DISTINCT json_extract(scope, '$[1]') AS projectId FROM ${table} WHERE json_extract(scope, '$[0]') != ?`
        ).all(HOST_WORKSPACE_OWNER)) {
          addProject(row.projectId);
        }
      }

      let mergedProjects = 0;
      for (const projectId of legacyProjectIds) {
        const hostKey = scopeKey({ owner: HOST_WORKSPACE_OWNER, projectId });
        const spaceRows = this.database.prepare(
          "SELECT scope, owner, revision, body FROM spaces WHERE json_extract(scope, '$[1]') = ? ORDER BY revision DESC, CASE WHEN owner = ? THEN 0 ELSE 1 END ASC, owner ASC"
        ).all(projectId, HOST_WORKSPACE_OWNER) as Array<{ scope: string; owner: string; revision: number; body: string }>;

        const boards = spaceRows.map(row => this.hydrateProject(String(row.scope), String(row.body)).board);
        const spaceScopeSet = new Set(spaceRows.map(row => String(row.scope)));

        // Also capture any topics/runs in orphaned legacy scopes that had no spaces row.
        const extraTopics: Topic[] = [];
        for (const row of this.database.prepare(
          "SELECT scope, body FROM workspace_topics WHERE json_extract(scope, '$[1]') = ? ORDER BY position ASC"
        ).all(projectId) as Array<{ scope: string; body: string }>) {
          if (!spaceScopeSet.has(String(row.scope))) extraTopics.push(JSON.parse(String(row.body)) as Topic);
        }
        const extraRuns: Run[] = [];
        for (const row of this.database.prepare(
          "SELECT scope, body FROM workspace_runs WHERE json_extract(scope, '$[1]') = ? ORDER BY position ASC"
        ).all(projectId) as Array<{ scope: string; body: string }>) {
          if (!spaceScopeSet.has(String(row.scope))) extraRuns.push(JSON.parse(String(row.body)) as Run);
        }

        if (boards.length > 0 || extraTopics.length > 0 || extraRuns.length > 0) {
          const topicMap = new Map<string, Topic>();
          const topicOrder: string[] = [];
          for (const topic of [...boards.flatMap(b => b.topics), ...extraTopics]) {
            const existing = topicMap.get(topic.id);
            if (!existing) {
              topicMap.set(topic.id, structuredClone(topic));
              topicOrder.push(topic.id);
            } else if (topic.messages.length > existing.messages.length) {
              topicMap.set(topic.id, structuredClone(topic));
            }
          }

          const runMap = new Map<string, Run>();
          const runOrder: string[] = [];
          for (const run of [...boards.flatMap(b => b.runs), ...extraRuns]) {
            const existing = runMap.get(run.id);
            if (!existing) {
              runMap.set(run.id, structuredClone(run));
              runOrder.push(run.id);
            } else if (
              run.taskRevision > existing.taskRevision ||
              (run.taskRevision === existing.taskRevision && run.attempt > existing.attempt) ||
              (run.taskRevision === existing.taskRevision && run.attempt === existing.attempt && run.steps.length > existing.steps.length)
            ) {
              runMap.set(run.id, structuredClone(run));
            }
          }

          const memoryMap = new Map<string, Memory>();
          const memoryOrder: string[] = [];
          for (const memory of boards.flatMap(b => b.memories)) {
            if (!memoryMap.has(memory.id)) {
              memoryMap.set(memory.id, structuredClone(memory));
              memoryOrder.push(memory.id);
            }
          }

          const routineMap = new Map<string, Routine>();
          const routineOrder: string[] = [];
          for (const routine of boards.flatMap(b => b.routines)) {
            if (!routineMap.has(routine.id)) {
              routineMap.set(routine.id, structuredClone(routine));
              routineOrder.push(routine.id);
            }
          }

          const mergedReview: ReviewSettings = { bots: {}, teams: {} };
          for (const board of boards) {
            if (!board.reviewSettings) continue;
            for (const [id, pref] of Object.entries(board.reviewSettings.bots ?? {})) {
              if (!Object.hasOwn(mergedReview.bots, id)) mergedReview.bots[id] = { ...pref };
            }
            for (const [id, pref] of Object.entries(board.reviewSettings.teams ?? {})) {
              if (!Object.hasOwn(mergedReview.teams, id)) mergedReview.teams[id] = { ...pref };
            }
          }

          const botDesign = boards.find(b => b.botDesign)?.botDesign;
          const mergedBoard = emptyBoard(projectId);
          mergedBoard.topics = topicOrder.map(id => topicMap.get(id)!);
          mergedBoard.runs = runOrder.map(id => runMap.get(id)!);
          mergedBoard.memories = memoryOrder.map(id => memoryMap.get(id)!);
          mergedBoard.routines = routineOrder.map(id => routineMap.get(id)!);
          mergedBoard.reviewSettings = mergedReview;
          if (botDesign) mergedBoard.botDesign = structuredClone(botDesign);

          const hydrated = withLibrary(mergedBoard, mergedLibrary);
          const mergedRevision = Math.max(1, spaceRows.reduce((sum, r) => sum + Number(r.revision), 0));

          // Move workspace_steps for this project under ["host", projectId].
          const stepScopes = this.database.prepare(
            "SELECT DISTINCT scope FROM workspace_steps WHERE json_extract(scope, '$[1]') = ? AND scope != ?"
          ).all(projectId, hostKey) as Array<{ scope: string }>;
          for (const { scope: oldKey } of stepScopes) {
            this.database.prepare(
              "INSERT OR IGNORE INTO workspace_steps (scope, run_id, position, body) SELECT ?, run_id, position, body FROM workspace_steps WHERE scope = ?"
            ).run(hostKey, oldKey);
            this.database.prepare("DELETE FROM workspace_steps WHERE scope = ?").run(oldKey);
          }

          // Move space_receipts for this project under ["host", projectId].
          const receiptScopes = this.database.prepare(
            "SELECT DISTINCT scope FROM space_receipts WHERE json_extract(scope, '$[1]') = ? AND scope != ?"
          ).all(projectId, hostKey) as Array<{ scope: string }>;
          for (const { scope: oldKey } of receiptScopes) {
            this.database.prepare(
              "INSERT OR IGNORE INTO space_receipts (scope, key, digest, created_at) SELECT ?, key, digest, created_at FROM space_receipts WHERE scope = ?"
            ).run(hostKey, oldKey);
            this.database.prepare("DELETE FROM space_receipts WHERE scope = ?").run(oldKey);
          }

          // Remove legacy per-device rows for this project, then commit unified host row.
          this.database.prepare("DELETE FROM workspace_topics WHERE json_extract(scope, '$[1]') = ? AND scope != ?").run(projectId, hostKey);
          this.database.prepare("DELETE FROM workspace_runs WHERE json_extract(scope, '$[1]') = ? AND scope != ?").run(projectId, hostKey);
          this.database.prepare("DELETE FROM spaces WHERE json_extract(scope, '$[1]') = ? AND scope != ?").run(projectId, hostKey);

          this.rowCache.delete(hostKey);
          this.writeProject(HOST_WORKSPACE_OWNER, hydrated, mergedRevision);
          mergedProjects++;
        } else {
          // Only receipts or steps existed without spaces/topics/runs; still move & clean up.
          const stepScopes = this.database.prepare(
            "SELECT DISTINCT scope FROM workspace_steps WHERE json_extract(scope, '$[1]') = ? AND scope != ?"
          ).all(projectId, hostKey) as Array<{ scope: string }>;
          for (const { scope: oldKey } of stepScopes) {
            this.database.prepare(
              "INSERT OR IGNORE INTO workspace_steps (scope, run_id, position, body) SELECT ?, run_id, position, body FROM workspace_steps WHERE scope = ?"
            ).run(hostKey, oldKey);
            this.database.prepare("DELETE FROM workspace_steps WHERE scope = ?").run(oldKey);
          }
          const receiptScopes = this.database.prepare(
            "SELECT DISTINCT scope FROM space_receipts WHERE json_extract(scope, '$[1]') = ? AND scope != ?"
          ).all(projectId, hostKey) as Array<{ scope: string }>;
          for (const { scope: oldKey } of receiptScopes) {
            this.database.prepare(
              "INSERT OR IGNORE INTO space_receipts (scope, key, digest, created_at) SELECT ?, key, digest, created_at FROM space_receipts WHERE scope = ?"
            ).run(hostKey, oldKey);
            this.database.prepare("DELETE FROM space_receipts WHERE scope = ?").run(oldKey);
          }
        }
      }

      // 3. Migrate library-level receipts (projectId === "") into ["host", ""].
      const hostLibKey = scopeKey({ owner: HOST_WORKSPACE_OWNER, projectId: "" });
      const libReceiptScopes = this.database.prepare(
        "SELECT DISTINCT scope FROM space_receipts WHERE json_extract(scope, '$[1]') = '' AND scope != ?"
      ).all(hostLibKey) as Array<{ scope: string }>;
      for (const { scope: oldKey } of libReceiptScopes) {
        this.database.prepare(
          "INSERT OR IGNORE INTO space_receipts (scope, key, digest, created_at) SELECT ?, key, digest, created_at FROM space_receipts WHERE scope = ?"
        ).run(hostLibKey, oldKey);
        this.database.prepare("DELETE FROM space_receipts WHERE scope = ?").run(oldKey);
      }

      // 4. Delete all remaining legacy-owner rows so no orphaned per-device rows remain.
      this.database.prepare("DELETE FROM workspace_libraries WHERE owner != ?").run(HOST_WORKSPACE_OWNER);
      this.database.prepare("DELETE FROM spaces WHERE owner != ?").run(HOST_WORKSPACE_OWNER);
      this.database.prepare("DELETE FROM workspace_topics WHERE json_extract(scope, '$[0]') != ?").run(HOST_WORKSPACE_OWNER);
      this.database.prepare("DELETE FROM workspace_runs WHERE json_extract(scope, '$[0]') != ?").run(HOST_WORKSPACE_OWNER);
      this.database.prepare("DELETE FROM workspace_steps WHERE json_extract(scope, '$[0]') != ?").run(HOST_WORKSPACE_OWNER);
      this.database.prepare("DELETE FROM space_receipts WHERE json_extract(scope, '$[0]') != ?").run(HOST_WORKSPACE_OWNER);

      this.database.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
        .run("host_migration_v1", JSON.stringify({ migratedAt: Date.now(), migratedOwners: legacyOwners.size, mergedProjects }));

      return { migratedOwners: legacyOwners.size, mergedProjects };
    });
    this.rowCache.clear();
    return result;
  }
  scopes(): Scope[] {
    return this.database.prepare("SELECT scope FROM spaces").all().map(row => {
      const [owner, projectId] = JSON.parse(String(row.scope)) as [string, string];
      return { owner, projectId };
    });
  }
  hasSoloRoutine(owner: string, botId: string) {
    // The role library is shared, while each schedule lives in its own project.
    return !!this.database.prepare("SELECT 1 FROM spaces s, json_each(s.body, '$.routines') r " +
      "WHERE s.owner=? AND json_extract(r.value,'$.plan.dispatch')='direct' AND json_extract(r.value,'$.plan.botId')=? LIMIT 1")
      .get(owner, botId);
  }
  *restore(existingProjects?: ReadonlySet<string>) {
    for (const scope of this.scopes()) {
      if (existingProjects && !existingProjects.has(scope.projectId)) continue;
      const board = this.read(scope);
      this.activity.update(scope, board);
      yield { scope, board };
    }
  }
  private loadEntities<T extends { id: string }>(
    table: "workspace_topics" | "workspace_runs",
    idColumn: "topic_id" | "run_id",
    key: string
  ): { items: T[]; rows: Map<string, CachedRow> } {
    const rawRows = this.database
      .prepare(`SELECT ${idColumn} AS id, position, body FROM ${table} WHERE scope=? ORDER BY position ASC`)
      .all(key) as Array<{ id: string; position: number; body: string }>;
    const items: T[] = [];
    const rows = new Map<string, CachedRow>();
    for (const row of rawRows) {
      const id = String(row.id);
      const position = Number(row.position);
      const body = String(row.body);
      rows.set(id, { position, body });
      items.push(JSON.parse(body) as T);
    }
    return { items, rows };
  }
  private syncEntities<T extends { id: string }>(
    table: "workspace_topics" | "workspace_runs",
    idColumn: "topic_id" | "run_id",
    key: string,
    items: readonly T[],
    prev: ReadonlyMap<string, CachedRow>
  ): Map<string, CachedRow> {
    const ids = items.map(item => item.id);
    const positions = assignPositions(ids, prev);
    const next = new Map<string, CachedRow>();

    let deleteStmt: ReturnType<DatabaseSync["prepare"]> | undefined;
    let insertStmt: ReturnType<DatabaseSync["prepare"]> | undefined;
    let updateStmt: ReturnType<DatabaseSync["prepare"]> | undefined;

    const keep = new Set(ids);
    for (const oldId of prev.keys()) {
      if (!keep.has(oldId)) {
        deleteStmt ??= this.database.prepare(`DELETE FROM ${table} WHERE scope=? AND ${idColumn}=?`);
        deleteStmt.run(key, oldId);
      }
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const id = item.id;
      const position = positions[i]!;
      const body = JSON.stringify(item);
      const existing = prev.get(id);
      next.set(id, { position, body });
      if (!existing) {
        insertStmt ??= this.database.prepare(
          `INSERT INTO ${table} (scope, ${idColumn}, position, body) VALUES (?,?,?,?)`
        );
        insertStmt.run(key, id, position, body);
      } else if (existing.position !== position || existing.body !== body) {
        updateStmt ??= this.database.prepare(
          `UPDATE ${table} SET position=?, body=? WHERE scope=? AND ${idColumn}=?`
        );
        updateStmt.run(position, body, key, id);
      }
    }
    return next;
  }
  private hydrateProject(key: string, rawBody: string): { board: Board; topicsRows: Map<string, CachedRow>; runsRows: Map<string, CachedRow> } {
    const base = JSON.parse(rawBody) as Board;
    const normTopics = this.loadEntities<Topic>("workspace_topics", "topic_id", key);
    const normRuns = this.loadEntities<Run>("workspace_runs", "run_id", key);
    base.topics = mergeHydrated(normTopics, base.topics);
    base.runs = mergeHydrated(normRuns, base.runs);
    return { board: base, topicsRows: normTopics.rows, runsRows: normRuns.rows };
  }
  private projects(owner: string): Board[] {
    return (this.database.prepare("SELECT scope, body FROM spaces WHERE owner=? ORDER BY revision DESC, scope")
      .all(owner) as Array<{ scope: string; body: string }>)
      .map(row => this.hydrateProject(String(row.scope), String(row.body)).board);
  }
  private library(owner: string) {
    const row = this.database.prepare("SELECT revision,body FROM workspace_libraries WHERE owner=?").get(owner);
    if (!row) return { exists: false, revision: 0, roles: libraryOf(emptyBoard("")) };
    const roles = JSON.parse(String(row.body)) as Library;
    // Existing installations have a role-only library. Read it without a migration write.
    roles.taskBudgetDefaults ??= budget({});
    return { exists: true, revision: Number(row.revision), roles };
  }
  private writeLibrary(owner: string, roles: Library, revision: number) {
    this.database.prepare("INSERT OR REPLACE INTO workspace_libraries (owner, revision, body) VALUES (?,?,?)")
      .run(owner, revision, JSON.stringify(roles));
  }
  private writeProject(owner: string, board: Board, revision: number, expectedPrevRevision?: number): ScopeRowCache {
    const key = scopeKey({ owner, projectId: board.projectId });
    const cached = this.rowCache.get(key);
    const prevTopics = cached && expectedPrevRevision !== undefined && cached.revision === expectedPrevRevision
      ? cached.topics
      : this.loadEntities<Topic>("workspace_topics", "topic_id", key).rows;
    const prevRuns = cached && expectedPrevRevision !== undefined && cached.revision === expectedPrevRevision
      ? cached.runs
      : this.loadEntities<Run>("workspace_runs", "run_id", key).rows;

    const nextTopics = this.syncEntities("workspace_topics", "topic_id", key, board.topics, prevTopics);
    const nextRuns = this.syncEntities("workspace_runs", "run_id", key, board.runs, prevRuns);

    // Keep project metadata in spaces.body while storing high-churn topics and runs in normalized tables.
    const { taskBudgetDefaults, ...local } = board;
    this.database.prepare("INSERT OR REPLACE INTO spaces (scope, revision, body) VALUES (?,?,?)")
      .run(key, revision, JSON.stringify({ ...local, revision, topics: [], runs: [] }));
    return { revision, topics: nextTopics, runs: nextRuns };
  }
  read(scope: Scope): Board {
    const library = this.library(scope.owner);
    const key = scopeKey(scope);
    const row = scope.projectId
      ? this.database.prepare("SELECT revision, body FROM spaces WHERE scope=?").get(key) as { revision: number; body: string } | undefined
      : undefined;
    let base: Board;
    if (row) {
      const hydrated = this.hydrateProject(key, String(row.body));
      base = hydrated.board;
      this.rowCache.set(key, {
        revision: Number(row.revision),
        topics: hydrated.topicsRows,
        runs: hydrated.runsRows
      });
    } else {
      base = emptyBoard(scope.projectId);
      if (scope.projectId) this.rowCache.delete(key);
    }
    // Older records do not have per-role review preferences. Initialize those from their original members only.
    if (!base.reviewSettings) normalizeBoard(base);
    const board = withLibrary(base, library.roles);
    board.revision += library.revision;
    return board;
  }
  duplicate(scope: Scope, receipt: Receipt) {
    const existing = this.database.prepare("SELECT digest FROM space_receipts WHERE scope=? AND key=?").get(scopeKey(scope), receipt.key);
    if (existing && existing.digest !== receipt.digest) throw new HostError("IDEMPOTENCY_CONFLICT");
    return !!existing;
  }
  private archiveSteps(key: string, board: Board) {
    const recentCount = 12;
    const runs = board.runs.map(run => {
      if (!run.unlimitedRepairs || run.steps.length <= recentCount) return run;
      if (run.steps.length <= 128 && Buffer.byteLength(JSON.stringify(run.steps)) <= 256_000) return run;
      const insert = this.database.prepare("INSERT INTO workspace_steps(scope,run_id,position,body) VALUES(?,?,?,?)");
      let position = run.archivedStepCount ?? 0;
      for (const step of run.steps.slice(0, -recentCount)) {
        insert.run(key, run.id, position++, JSON.stringify(step));
      }
      return { ...run, steps: run.steps.slice(-recentCount), archivedStepCount: position };
    });
    return runs;
  }
  earlierSteps(scope: Scope, runId: string, before: number) {
    const run = this.archivedResult(scope, runId)?.run ?? find(this.read(scope).runs, runId);
    if (before > (run.archivedStepCount ?? 0)) conflict("step history changed");
    const rows = this.database.prepare("SELECT position,body FROM workspace_steps WHERE scope=? AND run_id=? AND position<? ORDER BY position DESC LIMIT 10")
      .all(scopeKey(scope), runId, before);
    if (rows.length !== Math.min(10, before) || rows.some((row, index) => row.position !== before - index - 1)) {
      conflict("incomplete step history");
    }
    return { projectId: scope.projectId, runId, before, steps: rows.reverse().map(row => JSON.parse(String(row.body)) as Step) };
  }
  /** Keep the active board bounded without discarding old reports or ordinary conversation. */
  private archiveReports(key: string, board: Board) {
    const results = board.runs.filter(run => run.resultTopicId && run.reflection?.status !== "running");
    if (results.length < 2) return;
    let size = Buffer.byteLength(JSON.stringify(board));
    const archived = new Set<string>();
    const pinned = new Set(board.runs.map(r => r.sourceRunId).filter(Boolean));
    for (const run of results.slice(1).reverse()) {
      if (size < 490_000 && results.length - archived.size <= 64) break;
      if (pinned.has(run.id)) continue;
      const topic = board.topics.find(t => t.id === run.resultTopicId && t.botId === run.botId && !t.teamId);
      const message = topic?.messages.find(m => m.routineRunId === run.id);
      if (!topic || !message) continue;
      const body = JSON.stringify(run), text = JSON.stringify(message);
      this.database.prepare("INSERT INTO workspace_routine_history(scope,topic_id,position,run_id,message,run) VALUES(?,?,?,?,?,?)")
        .run(key, topic.id, topic.archivedResultCount ?? 0, run.id, text, body);
      size -= Buffer.byteLength(body) + Buffer.byteLength(text);
      topic.archivedResultCount = (topic.archivedResultCount ?? 0) + 1;
      topic.messages = topic.messages.filter(m => m.id !== message.id);
      archived.add(run.id);
    }
    if (archived.size) board.runs = board.runs.filter(run => !archived.has(run.id));
  }
  archivedResult(scope: Scope, runId: string): { message: Message; run: Run } | undefined {
    const row = this.database.prepare("SELECT message,run FROM workspace_routine_history WHERE scope=? AND run_id=?")
      .get(scopeKey(scope), runId);
    if (!row) return;
    return { message: JSON.parse(String(row.message)), run: JSON.parse(String(row.run)) };
  }
  earlierResults(scope: Scope, topicId: string, before: number) {
    const topic = find(this.read(scope).topics, topicId);
    if (topic.teamId || !topic.botId || before > (topic.archivedResultCount ?? 0)) conflict("invalid result cursor");
    const rows = this.database.prepare("SELECT message FROM workspace_routine_history WHERE scope=? AND topic_id=? AND position<? ORDER BY position DESC LIMIT 10")
      .all(scopeKey(scope), topicId, before);
    const messages: Message[] = [];
    let bytes = 0;
    for (const row of rows) {
      bytes += Buffer.byteLength(String(row.message));
      if (messages.length && bytes > 360_000) break;
      messages.unshift(JSON.parse(String(row.message)));
    }
    if (messages.length === 0) conflict("result history changed");
    return { projectId: scope.projectId, topicId, before, messages };
  }
  /** Only IDs and status wait here until the separate reminder queue acknowledges the handoff. */
  pendingNotices(): { scope: Scope; result: RoutineResult }[] {
    return this.database.prepare("SELECT * FROM workspace_pending_notices ORDER BY occurred_at").all().map(row => {
      const [owner, projectId] = JSON.parse(String(row.scope)) as [string, string];
      return { scope: { owner, projectId }, result: { projectId, runId: String(row.run_id),
        topicId: String(row.topic_id), failed: !!row.failed, at: Number(row.occurred_at) } };
    });
  }
  acknowledgeNotice(scope: Scope, runId: string) {
    this.database.prepare("DELETE FROM workspace_pending_notices WHERE scope=? AND run_id=?").run(scopeKey(scope), runId);
  }
  commit(scope: Scope, board: Board, receipt?: Receipt, options: { maxBytes?: number; removedRun?: string; removedTopic?: string;
      archiveResults?: boolean; pendingNotices?: RoutineResult[] } = {}) {
    const key = scopeKey(scope);
    const { runs: committedRuns, cache: nextCache } = transaction(this.database, () => {
      const library = this.library(scope.owner);
      const local = scope.projectId && this.database.prepare("SELECT revision FROM spaces WHERE scope=?").get(key);
      const revision = local ? Number(local.revision) : 0;
      if (board.projectId !== scope.projectId || board.revision !== revision + library.revision) conflict("workspace changed");
      if (options.removedRun) {
        this.database.prepare("DELETE FROM workspace_steps WHERE scope=? AND run_id=?").run(key, options.removedRun);
        this.acknowledgeNotice(scope, options.removedRun);
      }
      if (options.removedTopic) {
        this.database.prepare("DELETE FROM workspace_pending_notices WHERE scope=? AND topic_id=?").run(key, options.removedTopic);
        this.database.prepare("DELETE FROM workspace_steps WHERE scope=? AND run_id IN (SELECT run_id FROM workspace_routine_history WHERE scope=? AND topic_id=?)")
          .run(key, key, options.removedTopic);
        this.database.prepare("DELETE FROM workspace_routine_history WHERE scope=? AND topic_id=?").run(key, options.removedTopic);
      }
      if (options.archiveResults) this.archiveReports(key, board);
      for (const { runId, topicId, failed, at } of options.pendingNotices ?? []) {
        this.database.prepare("INSERT INTO workspace_pending_notices(scope, run_id, topic_id, failed, occurred_at) VALUES(?,?,?,?,?)")
          .run(key, runId, topicId, Number(failed), at);
      }
      const roles = libraryOf(board);
      // Budget-only changes increment the library revision without touching any project record.
      // Shared role changes update workspace_libraries once; other projects overlay live roles on read().
      const changed = roles.chiefId !== library.roles.chiefId || !isDeepStrictEqual(roles.bots, library.roles.bots) ||
        !isDeepStrictEqual(roles.teams, library.roles.teams);
      // Persist the seed even if the user never edited a role.
      if (changed || !scope.projectId || !library.exists) {
        this.writeLibrary(scope.owner, roles, library.revision + (changed || !scope.projectId ? 1 : 0));
      }
      const snapshot = scope.projectId ? withLibrary({ ...board, runs: this.archiveSteps(key, board) }, roles) : board;
      checkSize(snapshot, options.maxBytes);
      const cache = scope.projectId ? this.writeProject(scope.owner, snapshot, revision + (changed ? 0 : 1), revision) : undefined;
      if (receipt) {
        this.database.prepare("INSERT INTO space_receipts(scope, key, digest, created_at) VALUES(?,?,?,?)")
          .run(key, receipt.key, receipt.digest, Date.now());
      }
      return { runs: snapshot.runs, cache };
    });
    if (nextCache) this.rowCache.set(key, nextCache);
    board.runs = committedRuns;
    board.revision++;
    this.activity.update(scope, board);
    void this.notify(scope, board.revision).catch(() => undefined);
  }
  deleteScope(scope: Scope) {
    const key = scopeKey(scope);
    transaction(this.database, () => {
      this.database.prepare("DELETE FROM workspace_topics WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM workspace_runs WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM workspace_steps WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM workspace_routine_history WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM workspace_pending_notices WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM space_receipts WHERE scope=?").run(key);
      this.database.prepare("DELETE FROM spaces WHERE scope=?").run(key);
    });
    this.rowCache.delete(key);
    this.activity.remove(scope);
  }
  deleteOrphanedProjectData(projectId: string) {
    if (!projectId || !this.db) return;
    transaction(this.db, () => {
      this.db!.prepare("DELETE FROM workspace_topics WHERE json_extract(scope, '$[1]')=?").run(projectId);
      this.db!.prepare("DELETE FROM workspace_runs WHERE json_extract(scope, '$[1]')=?").run(projectId);
      this.db!.prepare("DELETE FROM workspace_steps WHERE json_extract(scope, '$[1]')=?").run(projectId);
      this.db!.prepare("DELETE FROM workspace_routine_history WHERE json_extract(scope, '$[1]')=?").run(projectId);
      this.db!.prepare("DELETE FROM workspace_pending_notices WHERE json_extract(scope, '$[1]')=?").run(projectId);
      this.db!.prepare("DELETE FROM space_receipts WHERE json_extract(scope, '$[1]')=?").run(projectId);
    });
    for (const key of this.rowCache.keys()) {
      const [, cachedProjectId] = JSON.parse(key) as [string, string];
      if (cachedProjectId === projectId) this.rowCache.delete(key);
    }
  }
  pruneReceipts(now = new Date(), retentionMs = SPACE_RECEIPT_RETENTION_MS): number {
    if (!this.db) return 0;
    const cutoff = now.getTime() - retentionMs;
    return Number(this.db.prepare("DELETE FROM space_receipts WHERE created_at < ?").run(cutoff).changes);
  }
  close() {
    this.rowCache.clear();
    this.activity.clear();
    this.db = undefined;
    if (this.ownsState) this.state.close();
  }
}
