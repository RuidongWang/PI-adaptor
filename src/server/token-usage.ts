import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError } from "../errors.js";
import { sha256, uuid } from "../util/id.js";
import type { ModelUsage } from "../workspace/model.js";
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
        "CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS bots_identity (scope TEXT PRIMARY KEY, epoch TEXT NOT NULL) WITHOUT ROWID;" +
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
