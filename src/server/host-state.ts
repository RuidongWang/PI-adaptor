import { chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError } from "../errors.js";

/** Short synchronous transactions only. Never hold a write lock across an RPC or an await. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Both stores use the same WAL so a checkpoint and proof of admission commit together. */
export class HostState {
  readonly directory: string;
  private connection: DatabaseSync | undefined;

  constructor(dataDir: string) { this.directory = join(dataDir, "meta"); }

  open(collection: "turns" | "idempotency" | "workspace", migrate: (db: DatabaseSync, legacy: unknown) => void): DatabaseSync {
    if (this.connection) return this.connection;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, "host-state.sqlite");
    closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    chmodSync(path, 0o600);
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS migrated (collection TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, terminal_at INTEGER, record TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS terminal_turns ON turns(terminal_at) WHERE terminal_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS receipts (
          identity BLOB PRIMARY KEY, method TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
          pending INTEGER NOT NULL, result TEXT, checkpoint TEXT
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS receipt_time ON receipts(created_at);
        CREATE TABLE IF NOT EXISTS expired (identity BLOB PRIMARY KEY) WITHOUT ROWID;`);
      transaction(db, () => {
        if (db.prepare("SELECT 1 FROM migrated WHERE collection=?").get(collection)) return;
        let legacy: unknown;
        try { if (collection !== "workspace") legacy = JSON.parse(readFileSync(join(this.directory, `${collection}.json`), "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (legacy !== undefined && (legacy as { version?: number } | null)?.version !== 1) {
          throw new HostError("INTERNAL", `unsupported ${collection} store`);
        }
        migrate(db, legacy);
        // Retain the original files for recovery. A restart must never reimport stale rows.
        db.prepare("INSERT INTO migrated VALUES (?)").run(collection);
      });
      this.connection = db;
      return db;
    } catch (error) { db.close(); throw error; }
  }

  close(): void { this.connection?.close(); this.connection = undefined; }
}

export type RequestProof = { identity: Buffer; method: string; digest: string };

export function recordCheckpoint(db: DatabaseSync, proof: RequestProof, result: unknown) {
  const update = db.prepare(`UPDATE receipts SET checkpoint=?
    WHERE identity=? AND method=? AND digest=? AND pending=1 AND checkpoint IS NULL`);
  if (update.run(JSON.stringify(result), proof.identity, proof.method, proof.digest).changes !== 1) {
    throw new HostError("INTERNAL", "turn checkpoint does not match its reservation");
  }
}
