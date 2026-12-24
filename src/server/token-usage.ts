import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError } from "../errors.js";
import { sha256, uuid } from "../util/id.js";
import type { TurnRecord } from "./turn-store.js";

const pageSize = 250;

// Only a stable turn digest, settlement time and counts survive session deletion.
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
        "CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL);"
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

  page(params: Record<string, unknown>) {
    const { epoch, after = 0 } = params;
    if (Object.keys(params).some(key => key !== "epoch" && key !== "after") ||
        (epoch !== undefined && (typeof epoch !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(epoch))) ||
        typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
      throw new HostError("INVALID_ARGUMENT", "invalid token usage cursor");
    }
    const last = Number(this.database.prepare("SELECT coalesce(max(seq), 0) AS seq FROM ledger").get()!.seq);
    const start = epoch?.toLowerCase() === this.epoch && after <= last ? after : 0;
    const rows = this.database.prepare("SELECT digest, payload FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?").all(start, pageSize);
    const entries = rows.map(row => ({ digest: row.digest, ...JSON.parse(String(row.payload)) }));
    return { epoch: this.epoch, after: start, entries, hasMore: start + entries.length < last };
  }

  close() { this.database.close(); }
}
