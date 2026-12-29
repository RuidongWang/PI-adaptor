import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { str } from "./request-params.js";

type Query = { deviceId: string; limit: unknown; cursor: unknown; includeArchived?: boolean };
type Snapshot<Row> = {
  deviceId: string; limit: number; includeArchived: boolean; expires: number; offset: number; rows: Row[];
};

export class SnapshotPages<Row> {
  private readonly pages = new Map<string, Snapshot<Row>>();

  constructor(private readonly maxRows: number, private readonly maxBytes: number) {}

  invalidate(matches: (row: Row) => boolean) {
    for (const [token, snapshot] of this.pages) if (snapshot.rows.some(matches)) this.pages.delete(token);
  }

  async read({ deviceId, limit, cursor, includeArchived = true }: Query, load: () => Promise<Row[]> | Row[], visible?: (row: Row) => boolean) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > this.maxRows) {
      throw new HostError("INVALID_ARGUMENT", "invalid page limit");
    }
    const now = Date.now();
    for (const [token, snapshot] of this.pages) if (snapshot.expires <= now) this.pages.delete(token);
    let page: Snapshot<Row>;
    if (cursor === undefined) {
      page = { deviceId, includeArchived, limit, rows: await load(), expires: Date.now() + 60_000, offset: 0 };
    } else {
      const key = str(cursor, "cursor");
      const saved = this.pages.get(key);
      if (!saved || saved.deviceId !== deviceId || saved.limit !== limit || saved.includeArchived !== includeArchived) {
        throw new HostError("CURSOR_EXPIRED", "refresh snapshot");
      }
      this.pages.delete(key);
      if (visible && !saved.rows.every(visible)) throw new HostError("CURSOR_EXPIRED", "snapshot changed");
      page = saved;
    }
    const start = page.offset;
    let bytes = 0;
    while (page.offset < page.rows.length && page.offset - start < limit) {
      bytes += Buffer.byteLength(JSON.stringify(page.rows[page.offset])) + 1;
      if (bytes > this.maxBytes) break;
      page.offset++;
    }
    if (start === page.offset && start < page.rows.length) throw new HostError("PAYLOAD_TOO_LARGE", "record exceeds page budget");
    const result = { rows: page.rows.slice(start, page.offset), total: page.rows.length };
    if (page.offset === page.rows.length) return result;
    if (this.pages.size >= 8) this.pages.delete(this.pages.keys().next().value!);
    const nextCursor = uuid();
    this.pages.set(nextCursor, page);
    return { ...result, nextCursor };
  }
}
