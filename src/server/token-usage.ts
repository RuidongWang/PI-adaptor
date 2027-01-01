import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError } from "../errors.js";
import { sha256, uuid } from "../util/id.js";
import type { ModelUsage } from "../workspace/model.js";
import { HOST_WORKSPACE_OWNER } from "../workspace/state.js";
import type { TurnRecord } from "./turn-store.js";

const pageSize = 250;

// As in TurnMonitor, a provider can report real components without a total.
// Never substitute workspace budget reservations or the fallback byte estimate.
function botTokens(usage: ModelUsage | undefined) {
  if (!usage) return;
  const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
  if (![input, output, cacheRead, cacheWrite, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const total = Math.max(totalTokens, input + output + cacheRead + cacheWrite);
  if (total > 0 && Number.isSafeInteger(total)) return { input, output, cacheRead, cacheWrite, total };
}

// No device ID, project, model or content is retained in either ledger.
export class TokenUsage {
  private readonly database: DatabaseSync;
  private readonly epoch: string;

  constructor(dataDir: string) {
    const directory = join(dataDir, "meta");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "token-usage.sqlite");
    this.database = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      this.database.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;" +
        "CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS bots_identity (scope TEXT PRIMARY KEY, epoch TEXT NOT NULL) WITHOUT ROWID;" +
        "CREATE TABLE IF NOT EXISTS bots_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;" +
        "CREATE TABLE IF NOT EXISTS bots_ledger (scope TEXT, seq INTEGER, digest TEXT UNIQUE NOT NULL, " +
          "payload TEXT NOT NULL, PRIMARY KEY(scope, seq)) WITHOUT ROWID;"
      );
      this.database.prepare("INSERT OR IGNORE INTO identity VALUES (1, ?)").run(uuid());
      this.epoch = String(this.database.prepare("SELECT epoch FROM identity WHERE id = 1").get()!.epoch);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  record(turns: readonly TurnRecord[]) {
    if (!turns.length) return;
    const insert = this.database.prepare("INSERT INTO ledger (digest, payload) VALUES (?, ?) ON CONFLICT(digest) DO NOTHING");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const turn of turns) {
        if (!turn.settledAt || !Number.isFinite(Date.parse(turn.settledAt)) ||
            !["completed", "failed", "interrupted", "uncertain"].includes(turn.status)) continue;
        const counts = turn.progress?.tokens;
        const tokens = counts && counts.total > 0 ? {
          input: counts.input, output: counts.output, cacheRead: counts.cacheRead,
          cacheWrite: counts.cacheWrite, total: counts.total
        } : undefined;
        const valid = tokens && Object.values(tokens).every(n => Number.isSafeInteger(n) && n >= 0) &&
          tokens.total >= tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
        insert.run(sha256(turn.id), JSON.stringify({
          settledAt: new Date(turn.settledAt).toISOString(), tokens: valid ? tokens : undefined,
          partial: turn.progress?.missingUsage === true
        }));
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private botsScope(owner?: string) {
    if (!owner) throw new HostError("UNAUTHORIZED", "device authentication is required");
    return sha256(`bots-owner:${this.epoch}:${owner}`);
  }

  /** Idempotently merge all legacy per-device Bots token usage rows into the unified host scope. */
  migrateBotsToHostScope(): { migratedRows: number } {
    if (this.database.prepare("SELECT value FROM bots_meta WHERE key = ?").get("host_migration_v1")) {
      return { migratedRows: 0 };
    }
    const targetScope = this.botsScope(HOST_WORKSPACE_OWNER);
    let migratedRows = 0;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (this.database.prepare("SELECT value FROM bots_meta WHERE key = ?").get("host_migration_v1")) {
        this.database.exec("COMMIT");
        return { migratedRows: 0 };
      }
      const existingRows = this.database.prepare(
        "SELECT digest FROM bots_ledger WHERE scope = ?"
      ).all(targetScope) as Array<{ digest: string }>;
      const existingDigests = new Set(existingRows.map(r => String(r.digest)));
      let nextSeq = Number(
        this.database.prepare("SELECT coalesce(max(seq), 0) AS seq FROM bots_ledger WHERE scope = ?").get(targetScope)!.seq
      );
      const legacyRows = this.database.prepare(
        "SELECT scope, seq, digest, payload FROM bots_ledger WHERE scope != ? ORDER BY coalesce(json_extract(payload, '$.settledAt'), '') ASC, scope ASC, seq ASC"
      ).all(targetScope) as Array<{ scope: string; seq: number; digest: string; payload: string }>;

      if (legacyRows.length > 0) {
        this.database.prepare("DELETE FROM bots_ledger WHERE scope != ?").run(targetScope);
        const insert = this.database.prepare(
          "INSERT INTO bots_ledger (scope, seq, digest, payload) VALUES (?, ?, ?, ?)"
        );
        for (const row of legacyRows) {
          const digest = String(row.digest);
          if (existingDigests.has(digest)) continue;
          existingDigests.add(digest);
          nextSeq++;
          insert.run(targetScope, nextSeq, digest, String(row.payload));
          migratedRows++;
        }
      }
      this.database.prepare("DELETE FROM bots_identity WHERE scope != ?").run(targetScope);
      this.botsEpoch(targetScope);
      this.database.prepare("INSERT OR REPLACE INTO bots_meta (key, value) VALUES (?, ?)")
        .run("host_migration_v1", JSON.stringify({ migratedAt: Date.now(), migratedRows }));
      this.database.exec("COMMIT");
      return { migratedRows };
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  recordBots(owner: string, usage: ModelUsage | undefined): void {
    const scope = this.botsScope(owner);
    const tokens = botTokens(usage);
    const payload = JSON.stringify({ source: "bots", settledAt: new Date().toISOString(), tokens, partial: !tokens });
    // Allocate and append in one statement. Interleaved owners must not leave holes in after + entries.count.
    this.database.prepare(`INSERT INTO bots_ledger (scope, seq, digest, payload)
      SELECT ?, coalesce(max(seq), 0) + 1, ?, ? FROM bots_ledger WHERE scope = ?`)
      .run(scope, sha256("bots:" + uuid()), payload, scope);
  }

  private botsEpoch(scope: string): string {
    const identity = this.database.prepare("SELECT epoch FROM bots_identity WHERE scope = ?");
    const row = identity.get(scope);
    if (row) return String(row.epoch);
    this.database.prepare("INSERT OR IGNORE INTO bots_identity VALUES (?, ?)").run(scope, uuid());
    return String(identity.get(scope)!.epoch);
  }

  page(params: Record<string, unknown>, owner?: string) {
    const { epoch, after = 0, source } = params;
    if (Object.keys(params).some(key => key !== "epoch" && key !== "after" && key !== "source") ||
        (source !== undefined && source !== "bots") ||
        (epoch !== undefined && (typeof epoch !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(epoch))) ||
        typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
      throw new HostError("INVALID_ARGUMENT", "invalid token usage cursor");
    }
    const scope = source === "bots" ? this.botsScope(owner) : undefined;
    const currentEpoch = scope ? this.botsEpoch(scope) : this.epoch;
    const table = scope ? "bots_ledger WHERE scope = ?" : "ledger";
    const args = scope ? [scope] : [];
    const last = Number(this.database.prepare(`SELECT coalesce(max(seq), 0) AS seq FROM ${table}`).get(...args)!.seq);
    const start = epoch?.toLowerCase() === currentEpoch && after <= last ? after : 0;
    const rows = this.database.prepare(`SELECT digest, payload FROM ${table} ${scope ? "AND" : "WHERE"} seq > ? ORDER BY seq LIMIT ?`)
      .all(...args, start, pageSize);
    const entries = rows.map(row => ({ digest: row.digest, ...JSON.parse(String(row.payload)) }));
    return { epoch: currentEpoch, after: start, entries, hasMore: start + entries.length < last };
  }

  close() { this.database.close(); }
}
