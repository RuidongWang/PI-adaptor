import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import { MetaStore } from "../src/meta/store.js";
import * as storage from "../src/util/json-file.js";
import { signal } from "./fixtures/history-stress.js";

describe("metadata store", () => {
  it("isolates committed projects and sessions across updates, archives and tombstones", async () => {
    await checkScenarios(failedStagedUpdate, concurrentRegistrations, projectTombstones, archivedSessions);
  });

  async function failedStagedUpdate() {
    const root = await mkdtemp(join(tmpdir(), "pi-meta-commit-"));
    const store = new MetaStore(root);
    const first = await store.registerProject("/tmp/project", "Alpha");
    const writing = signal();
    const failWrite = signal();
    const save = vi.spyOn(storage, "writeJsonFileAtomic").mockImplementationOnce(async () => {
      writing.release();
      await failWrite.promise;
      throw new Error("fixture catalog write failed before rename");
    });
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const failure = expect(store.updateProject(first.id, { label: "Beta" })).rejects.toThrow("fixture catalog write failed");
    try {
      await writing.promise;
      expect(await store.listProjects()).toEqual([first]);
      expect((await store.getProject(first.id)).label).toBe("Alpha");
    } finally {
      failWrite.release();
      try { await failure; } finally { save.mockRestore(); }
    }
    expect(await store.listProjects()).toEqual([first]);
    const edited = await store.updateProject(first.id, { label: "Gamma" });
    edited.label = "caller mutation";
    expect(first.label).toBe("Alpha");
    expect((await store.getProject(first.id)).label).toBe("Gamma");
  }

  async function concurrentRegistrations() {
    const store = new MetaStore(await mkdtemp(join(tmpdir(), "pi-adaptor-meta-race-")));
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.registerProject(`/tmp/p${i}`, `p${i}`)));
    expect(await store.listProjects()).toHaveLength(10);
    const other = new MetaStore(await mkdtemp(join(tmpdir(), "pi-adaptor-meta-empty-")));
    expect(await other.listProjects()).toEqual([]);
  }

  async function projectTombstones() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-meta-"));
    const store = new MetaStore(root);
    const first = await store.registerProject("/tmp/project", "One");
    const second = await store.registerProject("/tmp/project", "Renamed");
    expect(second.id).toBe(first.id);
    expect(second.label).toBe("Renamed");
    await store.deleteProject(first.id);
    expect(await store.listProjects()).toHaveLength(0);
    const restored = await store.registerProject("/tmp/project", "Restored");
    expect(restored.id).not.toBe(first.id);
  }

  async function archivedSessions() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-meta-"));
    const store = new MetaStore(root);
    const now = "2026-01-01T00:00:00.000Z";
    await store.upsertSession({
      id: "s1",
      title: "Session",
      projectId: null,
      projectPath: "/tmp",
      mode: "agent",
      permissionMode: "ask",
      providerId: null,
      modelId: null,
      thinkingLevel: null,
      revision: 1,
      archived: false,
      createdAt: now,
      updatedAt: now
    });
    expect(await store.listSessions(false)).toHaveLength(1);
    await store.updateSession("s1", { archived: true });
    expect(await store.listSessions(false)).toHaveLength(0);
    await store.deleteSession("s1");
    expect(await store.listSessions(true)).toHaveLength(0);
  }
});
