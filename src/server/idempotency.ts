import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostError } from "../errors.js";
import { sha256 } from "../util/id.js";
import { KeyedMutex } from "../util/keyed-mutex.js";
import { HostState, transaction, type RequestProof } from "./host-state.js";

export type IdempotencyRecord = {
  key: string;
  deviceId?: string;
  method: string;
  /** Digest of the request params (context excluded) the key was first used with. */
  digest: string;
  result: unknown;
  createdAt: string;
  /**
   * `pending` is persisted before the side effect runs. If the process dies
   * between the side effect and writing the result, a retry finds `pending` and
   * must not execute again blindly.
   */
  state?: "pending" | "done";
};

type IdempotencyFile = { version: 1; records: IdempotencyRecord[] };

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const EXPIRED_IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 5000;

/** Deterministic JSON encoding so two equivalent param objects share a digest. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

/**
 * Replace credential-bearing values before hashing. Provider keys are accepted
 * at `provider/create|update` (`provider.apiKey`) and `turn/start` (top-level
 * `apiKey`), and the digest itself is persisted in `meta/host-state.sqlite`: even
 * a hash of a secret is a secret-derived value, so every `apiKey` field becomes
 * a constant. Two requests that differ only by key therefore share an identity,
 * which is the intended idempotency semantics.
 */
function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry));
  if (value === null || typeof value !== "object") return value;
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    redacted[key] = key === "apiKey" ? "[redacted]" : redactSecrets(entry);
  }
  return redacted;
}

/** Digest of the params with the retry-varying `context` removed. */
export function requestDigest(params: Record<string, unknown>): string {
  const { context: _context, ...rest } = params;
  return sha256(stableStringify(redactSecrets(rest)));
}

function identity(device: string | undefined, key: string): Buffer {
  return Buffer.from(sha256(JSON.stringify([device ?? "", key])), "hex");
}

function expired(): never {
  throw new HostError("CONFLICT", "idempotency key expired", { reason: "idempotency_key_expired" });
}

export class IdempotencyStore {
  private readonly state: HostState;
  private readonly ownsState: boolean;
  private readonly requests = new KeyedMutex();
  constructor(dataDirOrState: string | HostState) {
    if (typeof dataDirOrState === "string") {
      this.state = new HostState(dataDirOrState);
      this.ownsState = true;
    } else {
      this.state = dataDirOrState;
      this.ownsState = false;
    }
  }

  private database() {
    return this.state.open("idempotency", (db, legacy) => {
      const oldIndex = join(this.state.directory, "expired-idempotency.sqlite");
      if (existsSync(oldIndex)) {
        const old = new DatabaseSync(oldIndex, { readOnly: true });
        try {
          const importedAt = Date.now();
          const archive = db.prepare("INSERT OR IGNORE INTO expired(identity, expired_at) VALUES (?, ?)");
          for (const row of old.prepare("SELECT identity FROM expired").iterate()) archive.run(row.identity as Uint8Array, importedAt);
        } finally { old.close(); }
      }
      if (legacy === undefined) return;
      const { records } = legacy as IdempotencyFile;
      if (!Array.isArray(records)) throw new HostError("INTERNAL", "invalid receipt store");
      const insert = db.prepare("INSERT INTO receipts(identity,method,digest,created_at,pending,result) VALUES(?,?,?,?,?,?)");
      for (const record of records) {
        if (record.method === "connection/rotate-token" || record.method === "device/pairing-token") continue;
        if (typeof record.key !== "string" || !Number.isFinite(Date.parse(record.createdAt)) ||
            (record.state !== undefined && record.state !== "pending" && record.state !== "done")) {
          throw new HostError("INTERNAL", "invalid legacy receipt");
        }
        insert.run(identity(record.deviceId, record.key), record.method, record.digest, Date.parse(record.createdAt),
          Number(record.state === "pending"), JSON.stringify(record.result ?? null));
      }
    });
  }

  close(): void { if (this.ownsState) this.state.close(); }

  pruneExpired(now = new Date(), retentionMs = EXPIRED_IDEMPOTENCY_RETENTION_MS): number {
    const db = this.database();
    const cutoff = now.getTime() - retentionMs;
    return Number(db.prepare("DELETE FROM expired WHERE expired_at < ?").run(cutoff).changes);
  }

  async lookupTurn(deviceId: string, sessionId: string, key: string): Promise<string | null> {
    const row = this.database().prepare(
      "SELECT coalesce(result,checkpoint) AS response FROM receipts WHERE identity=? AND method='turn/start' AND created_at>=?"
    ).get(identity(deviceId, key), Date.now() - IDEMPOTENCY_TTL_MS);
    if (typeof row?.response !== "string") return null;
    const turn = JSON.parse(row.response)?.turn;
    return turn?.sessionId === sessionId && typeof turn.id === "string" ? turn.id : null;
  }

  private reserve(db: DatabaseSync, proof: RequestProof, now: Date) {
    return transaction(db, () => {
      const cutoff = now.getTime() - IDEMPOTENCY_TTL_MS;
      const existing = db.prepare("SELECT * FROM receipts WHERE identity=?").get(proof.identity);
      if (existing) {
        if (Number(existing.created_at) < cutoff) expired();
        if (existing.method !== proof.method || existing.digest !== proof.digest) {
          throw new HostError("IDEMPOTENCY_CONFLICT", "idempotency key reused with different request");
        }
        return existing;
      }
      if (db.prepare("SELECT 1 FROM expired WHERE identity=?").get(proof.identity)) expired();
      const stale = db.prepare("SELECT identity FROM receipts WHERE created_at<?").all(cutoff);
      if (stale.length) {
        const archive = db.prepare("INSERT OR IGNORE INTO expired(identity, expired_at) VALUES (?, ?)");
        const remove = db.prepare("DELETE FROM receipts WHERE identity=?");
        for (const row of stale) {
          const id = Buffer.from(row.identity as Uint8Array);
          if (this.requests.has(id.toString("hex"))) continue;
          archive.run(id, now.getTime());
          remove.run(id);
        }
      }
      if (proof.method !== "connection/revoke" && Number(db.prepare(
        "SELECT count(*) AS count FROM receipts WHERE method<>'connection/revoke'"
      ).get()!.count) >= MAX_RECORDS) {
        throw new HostError("RATE_LIMITED", "Idempotency window is full; no action was performed");
      }
      db.prepare("INSERT INTO receipts(identity,method,digest,created_at,pending) VALUES(?,?,?,?,1)")
        .run(proof.identity, proof.method, proof.digest, now.getTime());
      return undefined;
    });
  }

  async run<T>(
    key: string, method: string, digest: string, work: (proof: RequestProof) => Promise<T>,
    deviceId?: string, now = new Date(), recoverPending?: () => Promise<T | undefined>, validateCompleted?: () => Promise<void>
  ): Promise<T> {
    const proof = { identity: identity(deviceId, key), method, digest };
    return this.requests.run(proof.identity.toString("hex"), async () => {
      const db = this.database();
      const existing = this.reserve(db, proof, now);
      if (existing && !existing.pending) {
        await validateCompleted?.();
        return JSON.parse(existing.result as string) as T;
      }
      let result: T;
      try {
        if (existing) {
          // A turn admission/edit and its public response were written atomically.
          // Never repeat an unproven side effect just because a process died.
          const committed = typeof existing.checkpoint === "string" ? JSON.parse(existing.checkpoint) as T : await recoverPending?.();
          if (committed === undefined) {
            throw new HostError("CONFLICT", "previous attempt outcome is unknown; reconcile before retrying", { reason: "idempotency_outcome_unknown" });
          }
          result = committed;
        } else result = await work(proof);
      } catch (error) {
        if (!existing && error instanceof HostError && error.code !== "INTERNAL") {
          db.prepare("DELETE FROM receipts WHERE identity=? AND pending=1 AND checkpoint IS NULL").run(proof.identity);
        }
        throw error;
      }
      const done = db.prepare("UPDATE receipts SET pending=0, result=?, checkpoint=NULL WHERE identity=? AND pending=1");
      if (done.run(JSON.stringify(result), proof.identity).changes !== 1) {
        throw new HostError("INTERNAL", "idempotency reservation is missing");
      }
      return result;
    });
  }
}
