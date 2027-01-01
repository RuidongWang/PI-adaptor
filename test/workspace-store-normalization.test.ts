import { describe, expect, it } from "vitest";
import { draft, emptyBoard, manage, teamPlan, type Board } from "../src/workspace/state.js";
import { SpaceStore, scopeKey } from "../src/workspace/store.js";
import { withHostState } from "./fixtures/host-state.js";
import { makeTempDirectory } from "./fixtures/scenarios.js";

const binding = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m" };

function buildSampleBoard(projectId: string): Board {
  const board = emptyBoard(projectId);
  board.revision = 4;
  manage(board, { action: "topic", name: "First topic", botId: "dev" });
  manage(board, { action: "topic", name: "Second topic", teamId: "dev" });
  board.topics[0]!.messages.push({
    id: "m-1", text: "Hello team", author: "user", at: 1000, tokens: 0
  });
  const planA = teamPlan(board, { ...binding, teamId: "dev", goal: "Goal A", criteria: ["contains:A"] });
  const planB = teamPlan(board, { ...binding, dispatch: "direct", botId: "dev", goal: "Goal B", criteria: ["contains:B"] });
  const runA = draft(planA);
  const runB = draft(planB);
  runA.artifact = "Artifact A";
  runB.artifact = "Artifact B";
  board.runs.push(runA, runB);
  return board;
}

describe("SpaceStore SQLite table normalization", () => {
  it("migrates legacy monolithic spaces.body cleanly on open and transparently on post-open read/commit", async () => {
    const root = await makeTempDirectory("pi-space-legacy-");
    // Bootstrap schema first, then insert a legacy monolithic row before reopen.
    const bootstrap = new SpaceStore(root, async () => {});
    bootstrap.open();
    bootstrap.close();

    const legacyOpen = buildSampleBoard("legacy-open");
    const openScope = { owner: "owner", projectId: "legacy-open" };
    withHostState(root, db => {
      db.prepare("INSERT INTO spaces (scope, revision, body) VALUES (?,?,?)")
        .run(scopeKey(openScope), legacyOpen.revision, JSON.stringify(legacyOpen));
    });

    const store = new SpaceStore(root, async () => {});
    try {
      store.open();
      // Open migrated inline topics & runs into dedicated tables and stripped spaces.body.
      const openState = withHostState(root, db => ({
        spaceBody: JSON.parse(String(db.prepare("SELECT body FROM spaces WHERE scope=?").get(scopeKey(openScope))!.body)) as Board,
        topicRows: db.prepare("SELECT topic_id, position FROM workspace_topics WHERE scope=? ORDER BY position ASC").all(scopeKey(openScope)),
        runRows: db.prepare("SELECT run_id, position FROM workspace_runs WHERE scope=? ORDER BY position ASC").all(scopeKey(openScope))
      }));
      expect(openState.spaceBody.topics).toEqual([]);
      expect(openState.spaceBody.runs).toEqual([]);
      expect(openState.topicRows.map(r => r.topic_id)).toEqual(legacyOpen.topics.map(t => t.id));
      expect(openState.runRows.map(r => r.run_id)).toEqual(legacyOpen.runs.map(r => r.id));

      const hydratedOpen = store.read(openScope);
      expect(hydratedOpen.topics).toEqual(legacyOpen.topics);
      expect(hydratedOpen.runs).toEqual(legacyOpen.runs);

      // Reopen again to verify migration is strictly idempotent.
      store.close();
      store.open();
      const reopened = store.read(openScope);
      expect(reopened.topics).toEqual(legacyOpen.topics);
      expect(reopened.runs).toEqual(legacyOpen.runs);

      // Also verify direct post-open insertion of a legacy monolithic row reads transparently and normalizes on commit.
      const legacyLive = buildSampleBoard("legacy-live");
      const liveScope = { owner: "owner", projectId: "legacy-live" };
      withHostState(root, db => {
        db.prepare("INSERT INTO spaces (scope, revision, body) VALUES (?,?,?)")
          .run(scopeKey(liveScope), legacyLive.revision, JSON.stringify(legacyLive));
      });
      const readLive = store.read(liveScope);
      expect(readLive.topics).toEqual(legacyLive.topics);
      expect(readLive.runs).toEqual(legacyLive.runs);

      readLive.topics[0]!.messages.push({ id: "m-2", text: "Follow-up", author: "user", at: 2000, tokens: 0 });
      store.commit(liveScope, readLive);

      const postCommit = withHostState(root, db => ({
        spaceBody: JSON.parse(String(db.prepare("SELECT body FROM spaces WHERE scope=?").get(scopeKey(liveScope))!.body)) as Board,
        topicCount: Number((db.prepare("SELECT COUNT(*) AS n FROM workspace_topics WHERE scope=?").get(scopeKey(liveScope)) as { n: number }).n),
        runCount: Number((db.prepare("SELECT COUNT(*) AS n FROM workspace_runs WHERE scope=?").get(scopeKey(liveScope)) as { n: number }).n)
      }));
      expect(postCommit.spaceBody.topics).toEqual([]);
      expect(postCommit.spaceBody.runs).toEqual([]);
      expect(postCommit.topicCount).toBe(2);
      expect(postCommit.runCount).toBe(2);
      expect(store.read(liveScope).topics[0]!.messages.map(m => m.id)).toEqual(["m-1", "m-2"]);
      expect(store.read(liveScope).runs).toEqual(legacyLive.runs);
    } finally {
      store.close();
    }
  });

  it("writes only the modified topic or run row on commit while preserving exact ordering and rollback safety", async () => {
    const root = await makeTempDirectory("pi-space-incremental-");
    const store = new SpaceStore(root, async () => {});
    const scope = { owner: "owner", projectId: "proj" };
    const key = scopeKey(scope);
    try {
      store.open();
      const board = store.read(scope);
      manage(board, { action: "topic", name: "T1", botId: "dev" });
      manage(board, { action: "topic", name: "T2", botId: "qa" });
      manage(board, { action: "topic", name: "T3", teamId: "dev" });
      const plan = teamPlan(board, { ...binding, dispatch: "direct", botId: "dev", goal: "R", criteria: ["contains:ok"] });
      const r1 = draft({ ...plan, goal: "Run 1" });
      const r2 = draft({ ...plan, goal: "Run 2" });
      const r3 = draft({ ...plan, goal: "Run 3" });
      board.runs.push(r1, r2, r3);
      store.commit(scope, board);

      // Install SQLite triggers to audit every single INSERT/UPDATE/DELETE against workspace_topics & workspace_runs.
      withHostState(root, db => {
        db.exec(`
          CREATE TABLE _write_audit (tbl TEXT NOT NULL, op TEXT NOT NULL, entity_id TEXT NOT NULL);
          CREATE TRIGGER _audit_topic_ins AFTER INSERT ON workspace_topics BEGIN INSERT INTO _write_audit VALUES ('topics', 'INSERT', NEW.topic_id); END;
          CREATE TRIGGER _audit_topic_upd AFTER UPDATE ON workspace_topics BEGIN INSERT INTO _write_audit VALUES ('topics', 'UPDATE', NEW.topic_id); END;
          CREATE TRIGGER _audit_topic_del AFTER DELETE ON workspace_topics BEGIN INSERT INTO _write_audit VALUES ('topics', 'DELETE', OLD.topic_id); END;
          CREATE TRIGGER _audit_run_ins AFTER INSERT ON workspace_runs BEGIN INSERT INTO _write_audit VALUES ('runs', 'INSERT', NEW.run_id); END;
          CREATE TRIGGER _audit_run_upd AFTER UPDATE ON workspace_runs BEGIN INSERT INTO _write_audit VALUES ('runs', 'UPDATE', NEW.run_id); END;
          CREATE TRIGGER _audit_run_del AFTER DELETE ON workspace_runs BEGIN INSERT INTO _write_audit VALUES ('runs', 'DELETE', OLD.run_id); END;
        `);
      });
      const drainAudit = () => withHostState(root, db => {
        const rows = db.prepare("SELECT tbl, op, entity_id FROM _write_audit").all() as Array<{ tbl: string; op: string; entity_id: string }>;
        db.exec("DELETE FROM _write_audit");
        return rows;
      });

      // 1. Edit a single topic -> ONLY that single workspace_topics row is updated; zero workspace_runs writes.
      const b1 = store.read(scope);
      const editedTopicId = b1.topics[1]!.id;
      b1.topics[1]!.messages.push({ id: "msg-1", text: "Single topic edit", author: "user", at: 1, tokens: 0 });
      store.commit(scope, b1);
      expect(drainAudit()).toEqual([{ tbl: "topics", op: "UPDATE", entity_id: editedTopicId }]);

      // 2. Edit a single run -> ONLY that single workspace_runs row is updated; zero workspace_topics writes.
      const b2 = store.read(scope);
      b2.runs[1]!.note = "step progress";
      b2.runs[1]!.artifact = "A".repeat(20_000);
      store.commit(scope, b2);
      expect(drainAudit()).toEqual([{ tbl: "runs", op: "UPDATE", entity_id: r2.id }]);

      // Verify spaces.body stays compact (topics & runs are empty arrays there).
      const spaceBytes = withHostState(root, db =>
        Buffer.byteLength(String(db.prepare("SELECT body FROM spaces WHERE scope=?").get(key)!.body))
      );
      expect(spaceBytes).toBeLessThan(4096);

      // 3. Prepend (unshift) a new run -> ONLY 1 INSERT; existing 3 rows keep their positions untouched.
      const b3 = store.read(scope);
      const r4 = draft({ ...plan, goal: "Run 4 prepended" });
      b3.runs.unshift(r4);
      store.commit(scope, b3);
      expect(drainAudit()).toEqual([{ tbl: "runs", op: "INSERT", entity_id: r4.id }]);
      expect(store.read(scope).runs.map(r => r.id)).toEqual([r4.id, r1.id, r2.id, r3.id]);

      // 4. Delete a single run -> ONLY 1 DELETE; surviving rows untouched and order preserved.
      const b4 = store.read(scope);
      b4.runs.splice(b4.runs.findIndex(r => r.id === r2.id), 1);
      store.commit(scope, b4);
      expect(drainAudit()).toEqual([{ tbl: "runs", op: "DELETE", entity_id: r2.id }]);
      expect(store.read(scope).runs.map(r => r.id)).toEqual([r4.id, r1.id, r3.id]);

      // 5. Failed commit (PAYLOAD_TOO_LARGE) rolls back cleanly without corrupting cache or tables.
      const b5 = store.read(scope);
      b5.runs[0]!.artifact = "B".repeat(5_000);
      expect(() => store.commit(scope, b5, undefined, { maxBytes: 100 })).toThrowError(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));
      expect(drainAudit()).toEqual([]);
      expect(store.read(scope).runs[0]!.artifact).toBe("");
      // Subsequent valid commit still succeeds cleanly with only 1 UPDATE.
      const b6 = store.read(scope);
      b6.runs[0]!.note = "after rollback";
      store.commit(scope, b6);
      expect(drainAudit()).toEqual([{ tbl: "runs", op: "UPDATE", entity_id: r4.id }]);
      expect(store.read(scope).runs[0]!.note).toBe("after rollback");
    } finally {
      store.close();
    }
  });

  it("cascades deleteScope and deleteOrphanedProjectData to workspace_topics and workspace_runs", async () => {
    const root = await makeTempDirectory("pi-space-cascade-");
    const store = new SpaceStore(root, async () => {});
    const scopeA = { owner: "owner", projectId: "proj-a" };
    const scopeB = { owner: "owner", projectId: "proj-b" };
    const orphanScope = { owner: "other", projectId: "proj-orphan" };
    try {
      store.open();
      for (const scope of [scopeA, scopeB]) {
        const board = store.read(scope);
        manage(board, { action: "topic", name: `Topic ${scope.projectId}`, botId: "dev" });
        const plan = teamPlan(board, { ...binding, dispatch: "direct", botId: "dev", goal: scope.projectId, criteria: ["contains:ok"] });
        board.runs.push(draft(plan));
        store.commit(scope, board, { key: `k-${scope.projectId}`, digest: "d" });
      }
      // Seed orphaned rows directly (simulating rows left without a spaces entry).
      withHostState(root, db => {
        const ok = scopeKey(orphanScope);
        db.prepare("INSERT INTO workspace_topics (scope, topic_id, position, body) VALUES (?,?,?,?)").run(ok, "t-orph", 0, "{}");
        db.prepare("INSERT INTO workspace_runs (scope, run_id, position, body) VALUES (?,?,?,?)").run(ok, "r-orph", 0, "{}");
      });

      store.deleteScope(scopeA);
      const afterDeleteA = withHostState(root, db => ({
        aTopics: db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").all(scopeKey(scopeA)),
        aRuns: db.prepare("SELECT 1 FROM workspace_runs WHERE scope=?").all(scopeKey(scopeA)),
        bTopics: db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").all(scopeKey(scopeB)),
        bRuns: db.prepare("SELECT 1 FROM workspace_runs WHERE scope=?").all(scopeKey(scopeB))
      }));
      expect(afterDeleteA.aTopics).toEqual([]);
      expect(afterDeleteA.aRuns).toEqual([]);
      expect(afterDeleteA.bTopics).toHaveLength(1);
      expect(afterDeleteA.bRuns).toHaveLength(1);

      store.deleteOrphanedProjectData("proj-orphan");
      const afterOrphan = withHostState(root, db => ({
        orphanTopics: db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").all(scopeKey(orphanScope)),
        orphanRuns: db.prepare("SELECT 1 FROM workspace_runs WHERE scope=?").all(scopeKey(orphanScope)),
        bTopics: db.prepare("SELECT 1 FROM workspace_topics WHERE scope=?").all(scopeKey(scopeB)),
        bRuns: db.prepare("SELECT 1 FROM workspace_runs WHERE scope=?").all(scopeKey(scopeB))
      }));
      expect(afterOrphan.orphanTopics).toEqual([]);
      expect(afterOrphan.orphanRuns).toEqual([]);
      expect(afterOrphan.bTopics).toHaveLength(1);
      expect(afterOrphan.bRuns).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
