import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../src/util/id.js";

export function withHostState<T>(directory: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(directory, "meta", "host-state.sqlite"));
  try { return work(db); } finally { db.close(); }
}

export function receiptText(directory: string) {
  return withHostState(directory, db => JSON.stringify(db.prepare("SELECT * FROM receipts").all()));
}

export function setReceiptTime(directory: string, device: string, key: string, date: Date, pending = false) {
  const identity = Buffer.from(sha256(JSON.stringify([device, key])), "hex");
  withHostState(directory, db => {
    const result = db.prepare("UPDATE receipts SET created_at=?,pending=? WHERE identity=?").run(date.getTime(), Number(pending), identity);
    if (result.changes !== 1) throw new Error("Expected a durable receipt");
  });
}
