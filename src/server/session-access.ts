import { HostError } from "../errors.js";
import type { HostEvent } from "../events/journal.js";
import type { MetaStore, SessionMeta } from "../meta/store.js";

/** Shared session invariants; neither the scheduler nor the catalog owns the other. */
export class SessionAccess {
  constructor(
    private readonly meta: MetaStore,
    private readonly emit: (scope: "host", kind: string, payload: Record<string, unknown>, extra: Partial<HostEvent>) => Promise<HostEvent>
  ) {}

  async require(sessionId: string): Promise<SessionMeta> {
    const session = await this.meta.getSession(sessionId);
    if (!session || session.deletedAt) throw new HostError("NOT_FOUND", "session not found");
    if (session.nativePathConflict) throw new HostError("CONFLICT", "native session identity is ambiguous");
    return session;
  }

  async updateWriteState(session: SessionMeta, reason: string | null): Promise<SessionMeta> {
    if ((session.readOnlyReason ?? null) === reason) return session;
    const updated = await this.meta.updateSession(session.id, { readOnlyReason: reason }, { incrementRevision: true });
    await this.emit("host", "session.changed", { session: updated }, { sessionId: session.id });
    return updated;
  }
}
