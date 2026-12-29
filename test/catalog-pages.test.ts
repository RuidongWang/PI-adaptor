import { expect, it, vi } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { HostService } from "../src/server/host-service.js";
import { SnapshotPages } from "../src/server/snapshot-pages.js";
import { TaskDelivery } from "../src/server/task-delivery.js";
import type { TurnRecord } from "../src/server/turn-store.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";

it("bounds UTF-8 page size, cursor lifetime and retained snapshots without reloading a continuation", async () => {
  const pages = new SnapshotPages<string>(3, 12);
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  const load = vi.fn(() => ["甲", "乙", "丙", "丁", "戊"]);
  const read = (cursor?: string, limit = 3, includeArchived = true) => pages.read({ deviceId: "owner", limit, cursor, includeArchived }, load);
  async function firstCursor() {
    const page = await read();
    if (!("nextCursor" in page)) throw Error("missing cursor");
    expect(page.rows).toEqual(["甲", "乙"]);
    expect(page.total).toBe(5);
    return page.nextCursor;
  }
  try {
    const token = await firstCursor();
    await expect(read(token, 2)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    await expect(read(token, 3, false)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    now.mockReturnValue(60_099);
    const second = await read(token);
    expect(second.rows).toEqual(["丙", "丁"]);
    if (!("nextCursor" in second)) throw Error("missing cursor");
    now.mockReturnValue(60_100);
    await expect(read(second.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect(load).toHaveBeenCalledTimes(1);
    const oldest = await firstCursor();
    const next = await firstCursor();
    for (let count = 0; count < 7; count++) await firstCursor();
    await expect(read(oldest)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect((await read(next)).rows).toEqual(["丙", "丁"]);
    await expect(read(undefined, 4)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    load.mockReturnValueOnce(["数据过大"]);
    await expect(read()).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  } finally { now.mockRestore(); }
});

it("invalidates session cursors on deletion without consuming another device's cursor", async () => {
  const { config, project } = await projectFixture("session-pages-");
  const service = new HostService(config, new DeterministicAgentDriver());
  try {
    await service.init();
    const owner = await pairOwner(service);
    const other = await pairOwner(service);
    const registered = await service.meta.registerProject(project, "project");
    const load = (cursor?: string) => service.handle("session/list", { limit: 1, cursor }, owner) as
      Promise<{ sessions: { id: string }[]; nextCursor?: string; total: number }>;
    for (const title of ["first", "second", "third"]) {
      await service.handle("session/create", { projectId: registered.id, title }, owner);
    }
    const first = await load();
    expect(first.total).toBe(3);
    await expect(service.handle("session/list", { limit: 1, cursor: first.nextCursor }, other)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const second = await load(first.nextCursor);
    await expect(load(first.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const sessionId = second.sessions[0]!.id;
    await service.handle("session/delete", { sessionId, confirmSessionId: sessionId }, owner);
    await expect(load(second.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const remaining = await load();
    expect(remaining.total).toBe(2);
    await service.handle("project/delete", { projectId: registered.id, confirmProjectId: registered.id }, owner);
    await expect(load(remaining.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
  } finally { await service.shutdown(); }
});

it("rechecks task visibility without copying the catalog or evicting unrelated snapshots", async () => {
  const { config, project } = await projectFixture("task-pages-");
  const service = new HostService(config, new DeterministicAgentDriver());
  const turns = new Map<string, TurnRecord>();
  const delivery = new TaskDelivery(config, service.meta, service.tokens, { turns, pendingApprovals: new Map() });
  try {
    await service.init();
    const owner = await pairOwner(service);
    const registered = await service.meta.registerProject(project, "project");
    const { session } = await service.handle("session/create", { projectId: registered.id }, owner) as { session: { id: string } };
    const load = (cursor?: string) => delivery.page({ limit: 1, cursor }, owner.device.deviceId);
    for (const id of ["a", "b", "c"]) {
      turns.set(id, { id, sessionId: session.id, createdAt: "2026-01-01T00:00:00Z", status: "running", settledAt: null });
    }
    const copies = vi.spyOn(service.meta, "listSessions");
    const first = await load();
    expect(first.total).toBe(3);
    if (!("nextCursor" in first)) throw Error("missing first cursor");
    delivery.remove("absent");
    const second = await load(first.nextCursor);
    expect(copies).not.toHaveBeenCalled();
    expect(second.turns[0]?.id).not.toBe(first.turns[0]?.id);
    if (!("nextCursor" in second)) throw Error("missing second cursor");
    await service.meta.updateSession(session.id, { nativePathConflict: true });
    await expect(load(second.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect((await load()).total).toBe(0);
    await service.meta.updateSession(session.id, { nativePathConflict: false });
    await expect(load(second.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const fresh = await load();
    if (!("nextCursor" in fresh)) throw Error("missing updated cursor");
    await service.meta.deleteProject(registered.id);
    await expect(load(fresh.nextCursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect((await load()).total).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await delivery.close();
    await service.shutdown();
  }
});
