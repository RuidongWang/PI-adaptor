import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkScenarios, onScenarioFinished, variants } from "./fixtures/scenarios.js";
import type { AgentDriver, AgentTurnHandle, AgentTurnRequest } from "../src/agent/driver.js";
import { ensureHostDirectories, parseHostConfig } from "../src/config.js";
import { HostService } from "../src/server/host-service.js";
import { PiAgentDriver } from "../src/agent/driver.js";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";
import { fileURLToPath } from "node:url";
import { readFile, rm } from "node:fs/promises";
import { vi } from "vitest";

/// A driver that always asks for a tool approval and leaves the turn pending, so
/// the service holds a live approval the way a real "ask"-mode turn does.
class ApprovalToolDriver implements AgentDriver {
  readonly appendsPrompt = true;
  start(request: AgentTurnRequest): AgentTurnHandle {
    let resolveWait!: () => void;
    const wait = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    queueMicrotask(async () => {
      request.onEvent({ kind: "turn.started", payload: { turnId: request.turnId } });
      request.onEvent({
        kind: "tool.started",
        payload: { itemId: "call_1", toolName: "bash", input: { command: "echo hi" } }
      });
      await request.requestApproval?.("bash", { command: "echo hi" });
      request.onEvent({
        kind: "tool.completed",
        payload: { itemId: "call_1", status: "completed", result: {} }
      });
      request.onEvent({ kind: "turn.completed", payload: { turnId: request.turnId } });
      resolveWait();
    });
    return { turnId: request.turnId, async abort() {}, wait: () => wait };
  }
}

async function setup(driver: AgentDriver = new ApprovalToolDriver()) {
  const root = await mkdtemp(join(tmpdir(), "pi-adaptor-approval-test-"));
  onScenarioFinished(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const config = parseHostConfig(
    ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"],
    {},
    root
  );
  await ensureHostDirectories(config);
  const service = new HostService(config, driver);
  onScenarioFinished(() => service.shutdown());
  await service.init();
  const pairing = await service.createPairingToken();
  const paired = await service.pair({ deviceLabel: "test" }, pairing.token);
  const auth = {
    device: {
      deviceId: paired.deviceId,
      label: "test",
      role: "owner" as const,
      tokenHash: "test-hash",
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      revokedAt: null
    }
  };
  const projectRecord = await service.meta.registerProject(project, "project");
  const session = (await service.handle(
    "session/create",
    { projectId: projectRecord.id, permissionMode: "ask" },
    auth
  )) as { session: { id: string } };
  return { service, auth, sessionId: session.session.id };
}

describe("pending tool approvals", () => {
  it("preserves pending approval until committed resolution, expiry or interruption", async () => {
    await checkScenarios(
      decisionWriteFailure,
      approvalExpiry,
      replayPendingApproval,
      interruptPendingApproval
    );
  });

  async function decisionWriteFailure() {
    const decisions: boolean[] = [];
    const fixture = await hostFixture({ appendsPrompt: true, start(request) {
      const wait = (async () => {
        for (const input of [1, 2]) decisions.push(await request.requestApproval!("fixture", input));
      })();
      return { turnId: request.turnId, wait: () => wait, abort: async () => {} };
    } });
    const { service, auth, sessionId } = fixture;
    try {
      await service.handle("turn/start", { sessionId, input: { text: "fixture" } }, auth);
      await vi.waitFor(() => expect(service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 }).some(event => event.kind === "approval.requested")).toBe(true));
      const [approvalId] = service["pendingApprovals"].keys();
      const respond = (decision: string) => service.handle("approval/respond", { approvalId, decision }, auth);
      vi.spyOn(service.journal, "append").mockRejectedValueOnce(new Error("fixture write failure"));
      await expect(respond("allow-session")).rejects.toThrow("fixture write failure");
      expect(decisions).toEqual([]);
      expect(service["pendingApprovals"].has(approvalId!)).toBe(true);
      const results = await Promise.all([respond("deny"), respond("allow-once")]);
      expect(results).toMatchObject([{ alreadyResolved: false }, { alreadyResolved: true }]);
      await vi.waitFor(() => expect(service["pendingApprovals"].size).toBe(1));
      expect(decisions).toEqual([false]);
      await service.handle("approval/respond", { approvalId: [...service["pendingApprovals"].keys()][0], decision: "allow-once" }, auth);
      expect(decisions).toEqual([false, true]);
    } finally { vi.restoreAllMocks(); await service.shutdown(); await rm(fixture.root, { recursive: true, force: true }); }
  }

  async function approvalExpiry() {
    const fixture = await hostFixture(new ApprovalToolDriver());
    const { service, auth, sessionId } = fixture;
    const after = service.journal.currentCursor();
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await service.handle("turn/start", { sessionId, input: { text: "fixture" } }, auth);
      const attached = await service.handle("session/attach", { sessionId }, auth) as { snapshot: { pendingApprovals: Array<{id: string; expiresAt: string}> } };
      const approval = attached.snapshot.pendingApprovals[0]!;
      expect(Date.parse(approval.expiresAt)).toBe(Date.now() + 86400000);
      await vi.advanceTimersByTimeAsync(86400000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(service["pendingApprovals"].size).toBe(0));
      const resolutions = service.journal.replay("session", sessionId, after).filter(event => event.kind === "approval.resolved");
      expect(resolutions.map(event => event.payload)).toEqual([{ approvalId: approval.id, status: "expired" }]);
      await expect(service.handle("session/attach", { sessionId }, auth)).resolves.toMatchObject({ snapshot: { pendingApprovals: [] } });
    } finally { vi.useRealTimers(); await service.shutdown(); await rm(fixture.root, { recursive: true, force: true }); }
  }

  async function replayPendingApproval() {
    const { service, auth, sessionId } = await setup();
    await service.handle("turn/start", { sessionId, input: { text: "run a tool" } }, auth);
    // The approval is created asynchronously after the turn starts.
    for (let i = 0; i < 50 && service["pendingApprovals"].size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const attached = (await service.handle("session/attach", { sessionId }, auth)) as {
      snapshot: { pendingApprovals: Array<{ id: string; title: string; toolName: string }> };
    };
    expect(attached.snapshot.pendingApprovals).toHaveLength(1);
    const approval = attached.snapshot.pendingApprovals[0]!;
    expect(approval.title).toBe("bash");
    expect(approval.toolName).toBe("bash");
    const responded = (await service.handle(
      "approval/respond",
      { approvalId: approval.id, decision: "allow-once" },
      auth
    )) as { resolved: boolean; alreadyResolved: boolean };
    expect(responded.resolved).toBe(true);
    expect(responded.alreadyResolved).toBe(false);
  }

  async function interruptPendingApproval() {
    const { service, auth, sessionId } = await setup();
    const started = (await service.handle(
      "turn/start",
      { sessionId, input: { text: "run a tool" } },
      auth
    )) as { turn: { id: string } };
    for (let i = 0; i < 50 && service["pendingApprovals"].size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(service["pendingApprovals"].size).toBe(1);
    await service.handle("turn/interrupt", { turnId: started.turn.id }, auth);
    const attached = (await service.handle("session/attach", { sessionId }, auth)) as {
      snapshot: { pendingApprovals: unknown[] };
    };
    expect(attached.snapshot.pendingApprovals).toHaveLength(0);
    // 客户端只按 `approval.resolved` 收敛卡片：turn 结束时必须显式告知，
    // 否则这张「权限请求」会永久留在会话里（用户点了必定失败）。
    let resolved: Array<{ kind: string; payload: unknown }> = [];
    for (let i = 0; i < 50 && resolved.length === 0; i += 1) {
      resolved = service.journal
        .replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 })
        .filter((event) => event.kind === "approval.resolved");
      if (resolved.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.payload).toMatchObject({ status: "denied" });
  }
});

describe("extension integration", () => {
  class ExtensionToolDriver extends ApprovalToolDriver {
    override start(request: AgentTurnRequest): AgentTurnHandle {
      return super.start({ ...request, requestApproval: (_name, input) => request.requestApproval!("fixture_tool", input) });
    }
  }

  it("clears pending extension approvals on denial and before abort cleanup", async () => {
    await checkScenarios(denyExtensionTool, interruptBeforeAbortCleanup);
  });

  async function denyExtensionTool() {
    const { service, auth, sessionId } = await setup(new ExtensionToolDriver());
    await service.handle("turn/start", { sessionId, input: { text: "extension" } }, auth);
    for (let n = 0; n < 50 && service["pendingApprovals"].size === 0; n += 1) await new Promise(resolve => setTimeout(resolve, 10));
    const attached = await service.handle("session/attach", { sessionId }, auth) as { snapshot: { pendingApprovals: Array<{ id: string; toolName: string }> } };
    expect(attached.snapshot.pendingApprovals[0]?.toolName).toBe("fixture_tool");
    await service.handle("approval/respond", { approvalId: attached.snapshot.pendingApprovals[0]!.id, decision: "deny" }, auth);
    expect(service["pendingApprovals"].size).toBe(0);
  }

  async function interruptBeforeAbortCleanup() {
    class WaitingAbortDriver extends ExtensionToolDriver {
      override start(request: AgentTurnRequest) {
        const handle = super.start(request);
        return { ...handle, async abort() { await handle.wait(); } };
      }
    }
    const { service, auth, sessionId } = await setup(new WaitingAbortDriver());
    const started = await service.handle("turn/start", { sessionId, input: { text: "extension" } }, auth) as { turn: { id: string } };
    for (let n = 0; n < 50 && service["pendingApprovals"].size === 0; n += 1) await new Promise(resolve => setTimeout(resolve, 10));
    await service.handle("turn/interrupt", { turnId: started.turn.id }, auth);
    expect(service["pendingApprovals"].size).toBe(0);
    expect(service["executingDrivers"].size).toBe(0);
    const terminal = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 }).filter(event => ["turn.completed", "turn.failed", "turn.interrupted"].includes(event.kind));
    expect(terminal.map(event => event.kind)).toEqual(["turn.interrupted"]);
  }
});

describe("extension integration", () => {
  it("keeps the built-in tool approval and skips new snapshots with default extensions", async () => {
    const fixture = await hostFixture({ appendsPrompt: true, start: request => new WorkerAgentDriver(join(request.cwd, "..", "agent")).start(request) });
    const { service, auth, sessionId } = fixture;
    const markerName = "approved-tool.txt";
    const transport = await scriptedProvider({ name: "write", arguments: JSON.stringify({ path: markerName, content: "approved" }) });
    try {
      const provider = await service.providers.create({ name: "Fixture", vendorKey: "fixture", type: "openai_compatible", protocol: "openai_compatible", baseUrl: transport.baseUrl, authKind: "none", models: [{ id: "fixture", displayName: "Fixture", contextWindow: 32768, maxTokens: 1000, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
      await service.handle("session/configure", { sessionId, providerId: provider.id, modelId: "fixture", permissionMode: "ask" }, auth);
      await service.handle("turn/start", { sessionId, input: { text: "Write the approved test marker" } }, auth);
      await vi.waitFor(() => expect(service["pendingApprovals"].size).toBe(1), { timeout: 8_000 });
      const [approvalId, approval] = [...service["pendingApprovals"].entries()][0]!;
      expect(approval.toolName).toBe("write");
      const marker = join(fixture.root, "project", markerName);
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      await service.handle("approval/respond", { approvalId, decision: "allow-once" }, auth);
      await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0), { timeout: 8_000 });
      expect(await readFile(marker, "utf8")).toBe("approved");
      expect(transport.requests()).toBe(2);
      await expect(readFile(service.extensionSnapshots.path(sessionId))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(service.handle("session/extensions", { sessionId }, auth)).resolves.toMatchObject({
        userLoadingEnabled: false, latestAttempt: null, previousCompleted: null
      });
      const events = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 });
      expect(events.some(event => event.kind === "session.extensions.updated")).toBe(false);
      expect(events.at(-1)?.kind).toBe("turn.completed");

      const date = new Date().toISOString();
      await service.extensionSnapshots.put({
        id: "retained-snapshot", hostId: service.hostId, sessionId, turnId: "past-turn",
        configRevision: "old-config", revision: 1, phase: "ready", startedAt: date, completedAt: date,
        entries: [], diagnostics: []
      });
      const snapshotPath = service.extensionSnapshots.path(sessionId);
      const retained = await readFile(snapshotPath, "utf8");
      await service.handle("turn/start", { sessionId, input: { text: "Use the tool again" } }, auth);
      await vi.waitFor(() => expect(service["pendingApprovals"].size).toBe(1), { timeout: 8_000 });
      const [nextApproval] = service["pendingApprovals"].keys();
      await service.handle("approval/respond", { approvalId: nextApproval, decision: "deny" }, auth);
      await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0), { timeout: 8_000 });
      expect(await readFile(snapshotPath, "utf8")).toBe(retained);
      await expect(service.handle("session/extensions", { sessionId }, auth)).resolves.toMatchObject({
        latestAttempt: { id: "retained-snapshot" }, previousCompleted: null
      });
    } finally {
      await service.shutdown();
      await transport.close();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("enforces each reviewed SDK tool decision through HostService", async () => {
    await checkScenarios(...variants(["deny", "allow-once", "cancel"], reviewedToolDecision));
  });

  async function reviewedToolDecision(decision: string) {
    const transport = await scriptedProvider();
    const entryPath = fileURLToPath(new URL("./fixtures/extensions/reviewed-tool.ts", import.meta.url));
    const fixture = await hostFixture({ appendsPrompt: true, start: request => new PiAgentDriver(join(request.cwd, "..", "agent")).start(request) }, { enabled: true, entries: [{ id: "reviewed", entryPath, compatibility: "headless-reviewed" }] });
    const { service, auth, sessionId } = fixture;
    try {
      const provider = await service.providers.create({ name: "Fixture", vendorKey: "fixture", type: "openai_compatible", protocol: "openai_compatible", baseUrl: transport.baseUrl, authKind: "none", models: [{ id: "fixture", displayName: "Fixture", contextWindow: 32768, maxTokens: 1000, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
      await service.handle("session/configure", { sessionId, providerId: provider.id, modelId: "fixture", permissionMode: "ask" }, auth);
      const started = await service.handle("turn/start", { sessionId, input: { text: "call fixture_tool" } }, auth) as { turn: { id: string } };
      await vi.waitFor(() => expect(service["pendingApprovals"].size).toBe(1));
      const approval = [...service["pendingApprovals"].entries()][0]!;
      expect(approval[1].toolName).toBe("fixture_tool");
      if (decision === "cancel") await service.handle("turn/interrupt", { turnId: started.turn.id }, auth);
      else await service.handle("approval/respond", { approvalId: approval[0], decision }, auth);
      await vi.waitFor(() => expect(service["executingDrivers"].size).toBe(0));
      const project = (await service.meta.getSession(sessionId))!.projectPath;
      expect(await readFile(join(project, "extension-lifecycle.log"), "utf8")).toBe("start:false\nshutdown\n");
      if (decision === "allow-once") expect(await readFile(join(project, "extension-executed.marker"), "utf8")).toBe("executed");
      else await expect(readFile(join(project, "extension-executed.marker"))).rejects.toMatchObject({ code: "ENOENT" });
      const snapshot = (await service.extensionSnapshots.get(sessionId)).latestAttempt!;
      expect(snapshot.entries[0]).toMatchObject({ registeredTools: ["fixture_tool", "inactive_tool"], activeTools: ["fixture_tool"], registeredCommands: ["fixture_command"], mobileInvocable: false });
      const terminal = service.journal.replay("session", sessionId, { epoch: service.journal.epoch, sequence: 0 }).filter(event => ["turn.completed", "turn.failed", "turn.interrupted"].includes(event.kind));
      expect(terminal.map(event => event.kind)).toEqual([decision === "cancel" ? "turn.interrupted" : "turn.completed"]);
    } finally { await service.shutdown(); await transport.close(); await rm(fixture.root, { recursive: true, force: true }); }
  }
});
