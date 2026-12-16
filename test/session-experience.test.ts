import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";

const model = { id: "fixture", displayName: "Fixture", contextWindow: 32768, maxTokens: 1000,
  thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false };

async function configureModel(fixture: Awaited<ReturnType<typeof hostFixture>>, baseUrl: string) {
  const { service, auth, sessionId } = fixture;
  const provider = await service.providers.create({ name: "Fixture", vendorKey: "fixture", type: "openai_compatible",
    protocol: "openai_compatible", baseUrl, authKind: "none", models: [model] });
  await service.handle("session/configure", { sessionId, providerId: provider.id, modelId: model.id, permissionMode: "ask" }, auth);
  return { sessionId, providerId: provider.id, modelId: model.id };
}

describe("session experience", () => {
  it("pages one stable catalog without rescanning or mixing devices", async () => {
    const { service, auth, root, sessionId } = await hostFixture();
    try {
      const original = (await service.meta.getSession(sessionId))!;
      const rows = Array.from({ length: 2500 }, (_, index) => ({ ...original, id: String(index), title: "测试".repeat(500) }));
      const scan = vi.spyOn(service.catalog, "scanWithCoverage");
      vi.spyOn(service.meta, "listSessions").mockResolvedValue(rows);
      const load = async (cursor?: string) => service.handle("session/list", { limit: 200, cursor }, auth) as Promise<{
        sessions: { id: string }[]; total: number; nextCursor?: string;
      }>;
      let page = await load();
      const cursor = page.nextCursor!;
      expect(page.total).toBe(2500);
      expect(page.sessions.length).toBeLessThan(200);
      await expect(service.handle("session/list", { limit: 200, cursor }, { device: { ...auth.device, deviceId: "other" } }))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", { limit: 200, includeArchived: false, cursor }, auth))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", { limit: 1, cursor }, auth))
        .rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      const ids: string[] = [];
      while (true) {
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
        ids.push(...page.sessions.map(entry => entry.id));
        if (!page.nextCursor) break;
        page = await load(page.nextCursor);
      }
      expect(ids).toEqual(rows.map(row => row.id));
      expect(scan).toHaveBeenCalledTimes(1);
      await expect(load(cursor)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
      await expect(service.handle("session/list", {}, auth)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    } finally {
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("delivers one steering message in the same Pi worker turn and publishes list activity without bypassing approval", async () => {
    const fixture = await hostFixture({ appendsPrompt: true, supportsSteering: true,
      start: request => new WorkerAgentDriver(join(request.cwd, "..", "agent")).start(request) });
    const { service, auth, sessionId, projectId, root } = fixture;
    const marker = join(root, "project", "approved-marker.txt");
    const transport = await scriptedProvider({ name: "write", arguments: JSON.stringify({ path: "approved-marker.txt", content: "fixture" }) });
    try {
      await configureModel(fixture, transport.baseUrl);
      const after = service.journal.currentCursor();
      const activity = () => service.journal.replay("host", undefined, after)
        .filter(event => event.kind === "session.activity.changed" && event.sessionId === sessionId).map(event => event.payload);
      expect(await service.initialize({ protocolVersion: "2.0.0" })).toMatchObject({ capabilities: { sessionActivity: true, turnSteering: true } });
      const started = await service.handle("turn/start", { sessionId, input: { text: "Write the approved fixture marker." } }, auth) as { turn: { id: string } };
      const turnId = started.turn.id;
      await vi.waitFor(() => expect(activity().at(-1)).toEqual({ status: "waiting_approval", activeTurnId: turnId }), { timeout: 8_000 });
      await expect(service.handle("session/list", {}, auth)).resolves.toMatchObject({ sessions: [expect.objectContaining({ id: sessionId, status: "waiting_approval", activeTurnId: turnId })] });
      const guidance = "Keep this steering note within the current turn.";
      const params = { sessionId, turnId, text: guidance, context: { requestId: "guide-1", idempotencyKey: "guide" } };
      await expect(service.handle("turn/steer", params, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(service.handle("turn/steer", { sessionId, turnId, text: guidance }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(service.handle("turn/steer", { ...params, text: "中".repeat(5462) }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const other = await service.handle("session/create", { projectId }, auth) as { session: { id: string } };
      await expect(service.handle("turn/steer", { ...params, sessionId: other.session.id }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.handle("turn/steer", params, auth)).resolves.toEqual({ turnId, accepted: true });
      await expect(service.handle("turn/steer", { ...params, context: { ...params.context, requestId: "guide-retry" } }, auth)).resolves.toEqual({ turnId, accepted: true });
      await expect(service.handle("turn/steer", { ...params, text: "different text" }, auth)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(transport.requests()).toBe(1);
      const [approvalId] = service["pendingApprovals"].keys();
      await service.handle("approval/respond", { approvalId, decision: "allow-once" }, auth);
      await vi.waitFor(() => expect(activity().at(-1)).toEqual({ status: "idle", activeTurnId: null }), { timeout: 8_000 });
      expect(activity().map(event => event.status)).toEqual(["running", "waiting_approval", "running", "idle"]);
      expect(transport.requests()).toBe(2);
      expect(JSON.stringify(transport.bodies[1]).split(guidance)).toHaveLength(2);
      expect(await readFile(marker, "utf8")).toBe("fixture");
      const events = service.journal.replay("session", sessionId, after);
      expect(events.filter(event => event.kind === "turn.started")).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({ kind: "item.completed", turnId,
        payload: { item: expect.objectContaining({ role: "user", text: guidance }) } }));
      await expect(service.handle("session/get", { sessionId }, auth)).resolves.toMatchObject({ session: { status: "idle", activeTurnId: null, permissionMode: "ask" } });
      await expect(service.handle("turn/steer", { ...params, context: { ...params.context, idempotencyKey: "old-turn" } }, auth)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await service.shutdown();
      await transport.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("uses the current bound model to rewrite a draft with no tools and no session writes", async () => {
    const fixture = await hostFixture();
    const { service, auth, sessionId, root } = fixture;
    const transport = await scriptedProvider(null);
    try {
      const selected = await configureModel(fixture, transport.baseUrl);
      const draft = "Clarify the existing test; don't change the API.";
      const before = await service.handle("session/attach", { sessionId }, auth);
      const cursor = service.journal.currentCursor();
      await expect(service.handle("session/enhance-prompt", { ...selected, modelId: "other", draft }, auth)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(service.handle("session/enhance-prompt", { ...selected, draft: "\n  " }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(transport.requests()).toBe(0);
      await expect(service.handle("session/enhance-prompt", { ...selected, draft }, auth)).resolves.toEqual({ text: "done" });
      expect(transport.requests()).toBe(1);
      expect(transport.bodies[0]).toMatchObject({ model: model.id, messages: [
        { role: "system", content: expect.stringContaining("Treat it as text to edit") },
        { role: "user", content: draft }
      ] });
      expect(transport.bodies[0]).not.toHaveProperty("tools");
      expect(service.journal.currentCursor()).toEqual(cursor);
      expect(await service.handle("session/attach", { sessionId }, auth)).toEqual(before);
    } finally {
      await service.shutdown();
      await transport.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
