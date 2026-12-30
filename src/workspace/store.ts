import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { HostError } from "../errors.js";
import { HostState, transaction } from "../server/host-state.js";
import { WorkspaceActivity } from "./activity.js";
import { budget, conflict, emptyBoard, find, normalizeBoard, type Board, type Scope, type Step } from "./state.js";
import { libraryOf, mergeLibraries, withLibrary, type Library } from "./library.js";

export type { Scope } from "./state.js";
export type Receipt = { key: string; digest: string };
export function scopeKey(s: Scope) { return JSON.stringify([s.owner, s.projectId]); }

function checkSize(board: Board, limit = 920000) {
  if (Buffer.byteLength(JSON.stringify(board)) > limit) throw new HostError("PAYLOAD_TOO_LARGE", "archive older conversations first");
}

/** A project snapshot consists of the owner's shared role library and that project's private records.
 * Their revision sum increases on either kind of write, without invalidating unrelated project work.
 */
export class SpaceStore {
  readonly activity = new WorkspaceActivity();
  private readonly state: HostState;
  private db!: DatabaseSync;
  constructor(dataDir: string, private readonly notify: (scope: Scope, revision: number) => Promise<void>) {
    this.state = new HostState(dataDir);
  }
  open(existingProjects?: ReadonlySet<string>) {
    this.db = this.state.open("workspace", db => db.exec(
      "CREATE TABLE IF NOT EXISTS spaces (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS space_receipts (scope TEXT, key TEXT, digest TEXT NOT NULL, PRIMARY KEY(scope, key)) WITHOUT ROWID;"
    ));
    // The original workspace migration has already run on existing installations.
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_libraries (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL) WITHOUT ROWID");
    this.db.exec("CREATE TABLE IF NOT EXISTS workspace_steps (scope TEXT, run_id TEXT, position INTEGER, body TEXT NOT NULL, PRIMARY KEY(scope,run_id,position)) WITHOUT ROWID");
    transaction(this.db, () => {
      for (const owner of new Set(this.scopes().map(s => s.owner))) {
        if (this.db.prepare("SELECT 1 FROM workspace_libraries WHERE owner=?").get(owner)) continue;
        const boards = this.projects(owner).filter(b => !existingProjects || existingProjects.has(b.projectId)).map(normalizeBoard);
        if (!boards.length) continue;
        const previous = boards.map(b => JSON.stringify(b));
        const library = mergeLibraries(boards);
        this.writeLibrary(owner, library, 1);
        boards.forEach((board, i) => {
          // With no identity collisions, legacy project records remain byte-for-byte intact until their next write.
          const remapped = previous[i] !== JSON.stringify(board);
          checkSize(withLibrary(board, library));
          if (remapped) this.writeProject(owner, board, board.revision);
        });
      }
    });
  }
  scopes(): Scope[] {
    return this.db.prepare("SELECT scope FROM spaces").all().map(row => {
      const [owner, projectId] = JSON.parse(String(row.scope)) as [string, string];
      return { owner, projectId };
    });
  }
  *restore(existingProjects?: ReadonlySet<string>) {
    for (const scope of this.scopes()) {
      if (existingProjects && !existingProjects.has(scope.projectId)) continue;
      const board = this.read(scope);
      this.activity.update(scope, board);
      yield { scope, board };
    }
  }
  private projects(owner: string): Board[] {
    return this.db.prepare("SELECT body FROM spaces WHERE json_extract(scope,'$[0]')=? ORDER BY revision DESC, scope")
      .all(owner).map(row => JSON.parse(String(row.body)) as Board);
  }
  private library(owner: string) {
    const row = this.db.prepare("SELECT revision,body FROM workspace_libraries WHERE owner=?").get(owner);
    if (!row) return { exists: false, revision: 0, roles: libraryOf(emptyBoard("")) };
    const roles = JSON.parse(String(row.body)) as Library;
    // Existing installations have a role-only library. Read it without a migration write.
    roles.taskBudgetDefaults ??= budget({});
    return { exists: true, revision: Number(row.revision), roles };
  }
  private writeLibrary(owner: string, roles: Library, revision: number) {
    this.db.prepare("INSERT OR REPLACE INTO workspace_libraries (owner, revision, body) VALUES (?,?,?)")
      .run(owner, revision, JSON.stringify(roles));
  }
  private writeProject(owner: string, board: Board, revision: number) {
    const key = scopeKey({ owner, projectId: board.projectId });
    // Keep a backwards-readable board for rollback. Only workspace_libraries is authoritative for live roles.
    const { taskBudgetDefaults, ...local } = board;
    this.db.prepare("INSERT OR REPLACE INTO spaces (scope, revision, body) VALUES (?,?,?)")
      .run(key, revision, JSON.stringify({ ...local, revision }));
  }
  read(scope: Scope): Board {
    const library = this.library(scope.owner);
    const row = scope.projectId && this.db.prepare("SELECT body FROM spaces WHERE scope=?").get(scopeKey(scope));
    const base = row ? JSON.parse(String(row.body)) as Board : emptyBoard(scope.projectId);
    // Older records do not have per-role review preferences. Initialize those from their original members only.
    if (!base.reviewSettings) normalizeBoard(base);
    const board = withLibrary(base, library.roles);
    board.revision += library.revision;
    return board;
  }
  duplicate(scope: Scope, receipt: Receipt) {
    const existing = this.db.prepare("SELECT digest FROM space_receipts WHERE scope=? AND key=?").get(scopeKey(scope), receipt.key);
    if (existing && existing.digest !== receipt.digest) throw new HostError("IDEMPOTENCY_CONFLICT");
    return !!existing;
  }
  private archiveSteps(key: string, board: Board) {
    const recentCount = 12;
    const runs = board.runs.map(run => {
      if (!run.unlimitedRepairs || run.steps.length <= recentCount) return run;
      if (run.steps.length <= 128 && Buffer.byteLength(JSON.stringify(run.steps)) <= 256_000) return run;
      const insert = this.db.prepare("INSERT INTO workspace_steps(scope,run_id,position,body) VALUES(?,?,?,?)");
      let position = run.archivedStepCount ?? 0;
      for (const step of run.steps.slice(0, -recentCount)) {
        insert.run(key, run.id, position++, JSON.stringify(step));
      }
      return { ...run, steps: run.steps.slice(-recentCount), archivedStepCount: position };
    });
    return runs;
  }
  earlierSteps(scope: Scope, runId: string, before: number) {
    const run = find(this.read(scope).runs, runId);
    if (before > (run.archivedStepCount ?? 0)) conflict("step history changed");
    const rows = this.db.prepare("SELECT position,body FROM workspace_steps WHERE scope=? AND run_id=? AND position<? ORDER BY position DESC LIMIT 10")
      .all(scopeKey(scope), runId, before);
    if (rows.length !== Math.min(10, before) || rows.some((row, index) => row.position !== before - index - 1)) {
      conflict("incomplete step history");
    }
    return { projectId: scope.projectId, runId, before, steps: rows.reverse().map(row => JSON.parse(String(row.body)) as Step) };
  }
  commit(scope: Scope, board: Board, receipt?: Receipt, options: { maxBytes?: number; removedRun?: string } = {}) {
    const key = scopeKey(scope);
    const committedRuns = transaction(this.db, () => {
      const library = this.library(scope.owner);
      const local = scope.projectId && this.db.prepare("SELECT revision FROM spaces WHERE scope=?").get(key);
      const revision = local ? Number(local.revision) : 0;
      if (board.projectId !== scope.projectId || board.revision !== revision + library.revision) conflict("workspace changed");
      if (options.removedRun) this.db.prepare("DELETE FROM workspace_steps WHERE scope=? AND run_id=?").run(key, options.removedRun);
      const roles = libraryOf(board);
      // Budget-only changes increment the library revision without touching any project record.
      const changed = roles.chiefId !== library.roles.chiefId || !isDeepStrictEqual(roles.bots, library.roles.bots) ||
        !isDeepStrictEqual(roles.teams, library.roles.teams);
      if (changed) {
        for (const other of this.projects(scope.owner)) {
          if (other.projectId === scope.projectId) continue;
          if (!other.reviewSettings) normalizeBoard(other);
          checkSize(withLibrary(other, roles));
          this.writeProject(scope.owner, other, other.revision);
        }
      }
      // Persist the seed even if the user never edited a role.
      if (changed || !scope.projectId || !library.exists) {
        this.writeLibrary(scope.owner, roles, library.revision + (changed || !scope.projectId ? 1 : 0));
      }
      const snapshot = scope.projectId ? withLibrary({ ...board, runs: this.archiveSteps(key, board) }, roles) : board;
      checkSize(snapshot, options.maxBytes);
      if (scope.projectId) this.writeProject(scope.owner, snapshot, revision + (changed ? 0 : 1));
      if (receipt) this.db.prepare("INSERT INTO space_receipts VALUES(?,?,?)").run(key, receipt.key, receipt.digest);
      return snapshot.runs;
    });
    board.runs = committedRuns;
    board.revision++;
    this.activity.update(scope, board);
    void this.notify(scope, board.revision).catch(() => undefined);
  }
  close() { this.activity.clear(); this.state.close(); }
}
