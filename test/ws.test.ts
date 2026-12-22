import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import type { AgentDriver, AgentTurnHandle, AgentTurnRequest } from "../src/agent/driver.js";
import { ensureHostDirectories, parseHostConfig } from "../src/config.js";
import type { ProviderDiscoveryRequest, ProviderDiscoveryTestOnly } from "../src/providers/discovery.js";
import { HostService } from "../src/server/host-service.js";
import { startWebSocketServer } from "../src/server/ws.js";
import { hostFixture, SnapshotDriver } from "./fixtures/extensions/host-fixture.js";
import { rm } from "node:fs/promises";

type Frame = { id?: number; result?: any; error?: any; method?: string; params?: any };

function rpc(socket: WebSocket, id: number, method: string, params: unknown = {}): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      socket.off("message", onMessage);
      reject(error);
    };
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (frame.id !== id) return;
      socket.off("message", onMessage);
      socket.off("error", onError);
      resolve(frame);
    };
    socket.on("message", onMessage);
    socket.once("error", onError);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function connect(url: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("RACP v2 websocket", () => {
  it("resumes one disconnected approval and retrieves the original result after a second disconnect", async () => {
    let executions = 0;
    let starts = 0;
    function barrier() {
      let resolve!: () => void;
      const promise = new Promise<void>(complete => { resolve = complete; });
      return { promise, resolve };
    }
    const offline = barrier();
    const finish = barrier();
    const driver: AgentDriver = {
      appendsPrompt: false,
      start(request) {
        starts++;
        const wait = (async () => {
          request.onEvent({ kind: "turn.started", payload: { turnId: request.turnId } });
          await offline.promise;
          const allowed = await request.requestApproval?.("bash", { command: "echo fixture" });
          if (allowed) executions++;
          await finish.promise;
          request.onEvent({ kind: allowed ? "turn.completed" : "turn.failed", payload: { turnId: request.turnId } });
        })();
        return { turnId: request.turnId, abort: async () => { offline.resolve(); finish.resolve(); }, wait: () => wait };
      }
    };
    const fixture = await hostFixture(driver);
    const { service, token, sessionId } = fixture;
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;
    let socket = await connect(url, token);
    const disconnect = () => new Promise<void>(resolve => { socket.once("close", () => resolve()); socket.close(); });
    try {
      const context = { requestId: "delegation", idempotencyKey: "delegation" };
      const receipt = await rpc(socket, 1, "turn/start", { sessionId, input: { text: "run fixture" }, context });
      const turnId = receipt.result.turn.id;
      await disconnect();
      offline.resolve();
      await vi.waitFor(async () => expect(await service.handle("turn/get", { turnId }, fixture.auth))
        .toMatchObject({ turn: { status: "waiting_approval", id: turnId } }));
      expect(executions).toBe(0);
      socket = await connect(url, token);
      const attached = await rpc(socket, 2, "session/attach", { sessionId });
      expect(attached.result.snapshot.activeTurn.id).toBe(turnId);
      const approval = attached.result.snapshot.pendingApprovals[0];
      const decision = { approvalId: approval.id, decision: "allow-once",
        context: { requestId: "respond", idempotencyKey: "respond", expectedRevision: approval.revision } };
      expect((await rpc(socket, 3, "approval/respond", decision)).result.resolved).toBe(true);
      expect((await rpc(socket, 4, "approval/respond", decision)).result.resolved).toBe(true);
      await disconnect();
      finish.resolve();
      await vi.waitFor(async () => expect(await service.handle("turn/get", { turnId }, fixture.auth))
        .toMatchObject({ turn: { status: "completed" } }));
      socket = await connect(url, token);
      expect((await rpc(socket, 5, "turn/get", { turnId })).result.turn).toMatchObject({ id: turnId, sessionId, status: "completed" });
      expect((await rpc(socket, 6, "turn/lookup", { sessionId, idempotencyKey: context.idempotencyKey })).result.turn.id).toBe(turnId);
      expect([starts, executions]).toEqual([1, 1]);
    } finally {
      offline.resolve(); finish.resolve(); socket.terminate();
      await server.close(); await service.shutdown(); await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("bounds replay and live delivery and isolates a non-acking subscriber", async () => {
    const fixture = await hostFixture();
    const { service, sessionId } = fixture;
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;
    const slow = await connect(url, fixture.token);
    const fast = await connect(url, fixture.token);
    const frames: Frame[] = [];
    slow.on("message", raw => frames.push(JSON.parse(raw.toString()) as Frame));
    try {
      const after = service.journal.currentCursor();
      const scope = { scope: "session", sessionId };
      const slowID = (await rpc(slow, 1, "events/subscribe", scope)).result.subscriptionId;
      const fastID = (await rpc(fast, 1, "events/subscribe", scope)).result.subscriptionId;
      const payload = { text: "x".repeat(256 * 1024) };
      let last = after;
      for (let index = 0; index < 10; index++) {
        const received = new Promise<Frame>(resolve => fast.once("message", raw => resolve(JSON.parse(raw.toString()) as Frame)));
        await service["emit"]("session", "fixture", payload, { sessionId });
        const event = (await received).params.event;
        last = { epoch: event.epoch, sequence: event.sequence };
        expect((await rpc(fast, index + 2, "events/ack", { subscriptionId: fastID, sequence: last.sequence })).result.acknowledged).toBe(true);
      }
      expect(frames.filter(frame => frame.method === "events/closed")).toMatchObject([{ params: { subscriptionId: slowID, code: "CLIENT_TOO_SLOW", lastSafeCursor: after } }]);
      expect((await rpc(slow, 20, "events/subscribe", { ...scope, after })).error?.data.code).toBe("CLIENT_TOO_SLOW");
      expect((await rpc(slow, 21, "events/subscribe", { ...scope, after: last })).result.replayComplete).toBe(true);
      expect((await rpc(fast, 22, "connection/ping")).result.ok).toBe(true);
    } finally { slow.terminate(); fast.terminate(); await server.close(); await service.shutdown(); await rm(fixture.root, { recursive: true, force: true }); }
  });

  it("pairs, authenticates, registers a project, and streams a turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-ws-"));
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const config = parseHostConfig(
      ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"],
      {},
      root
    );
    await ensureHostDirectories(config);
    const service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    const pairing = await service.createPairingToken();
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;

    const anonymous = await connect(url, "ppt2.invalid");
    const initialized = await rpc(anonymous, 1, "connection/initialize", {
      client: { name: "test", version: "1", capabilities: {} },
      protocolVersion: "2.0.0"
    });
    expect(initialized.result.protocolVersion).toBe("2.0.0");
    expect(initialized.result.capabilities).toMatchObject({ directTransport: true, providerDiscovery: true });
    const rejectedV1 = await rpc(anonymous, 10, "connection/initialize", {
      client: { name: "legacy", version: "1", capabilities: {} },
      protocolVersion: "1.0"
    });
    expect(rejectedV1.error.data.code).toBe("PROTOCOL_MISMATCH");
    const invalidPair = await rpc(anonymous, 11, "connection/pair", { deviceLabel: "intruder" });
    expect(invalidPair.error.data.code).toBe("PAIRING_FAILED");
    const invalidFrame = new Promise<Frame>((resolve) => anonymous.once("message", (raw) => resolve(JSON.parse(raw.toString()) as Frame)));
    anonymous.send("null");
    expect((await invalidFrame).error.code).toBe(-32600);
    anonymous.close();

    const pairingSocket = await connect(url, pairing.token);
    const paired = await rpc(pairingSocket, 2, "connection/pair", {
      deviceLabel: "test-device",
      context: { requestId: "pair" }
    });
    expect(paired.result.deviceToken).toMatch(/^pdt2\./);
    pairingSocket.close();

    const v2Pairing = await service.createPairingToken();
    const v2PairingSocket = await connect(url, v2Pairing.token);
    const v2Initialized = await rpc(v2PairingSocket, 12, "connection/initialize", {
      client: { name: "bootstrap", version: "0.0.8", capabilities: {} },
      protocolVersion: "2.0.0"
    });
    expect(v2Initialized.result.protocolVersion).toBe("2.0.0");
    v2PairingSocket.send(JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {}
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(v2PairingSocket.readyState).toBe(WebSocket.OPEN);
    const v2Paired = await rpc(v2PairingSocket, 13, "connection/pair", { deviceLabel: "bootstrap-device" });
    expect(v2Paired.result.deviceToken).toMatch(/^pdt2\./);
    v2PairingSocket.close();

    // The handshake notification must also be accepted on a device-token
    // connection. Returning INVALID_ARGUMENT made strict clients treat the
    // handshake as failed and close the socket immediately after it opened.
    const deviceSocket = await connect(url, paired.result.deviceToken);
    const deviceInitialized = await rpc(deviceSocket, 21, "connection/initialize", {
      client: { name: "device", version: "0.0.8", capabilities: {} },
      protocolVersion: "2.0.0"
    });
    expect(deviceInitialized.result.protocolVersion).toBe("2.0.0");
    const unexpected: Frame[] = [];
    deviceSocket.on("message", (raw) => unexpected.push(JSON.parse(raw.toString()) as Frame));
    deviceSocket.send(JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {}
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unexpected).toEqual([]);
    expect(deviceSocket.readyState).toBe(WebSocket.OPEN);
    const devicePing = await rpc(deviceSocket, 22, "connection/ping", {});
    expect(devicePing.result.ok).toBe(true);
    deviceSocket.close();

    const socket = await connect(url, paired.result.deviceToken);
    const projectResult = await rpc(socket, 3, "project/register", {
      path: project,
      label: "Test",
      context: { requestId: "project", idempotencyKey: "project" }
    });
    expect(projectResult.result.project.path).toBe(project);

    const created = await rpc(socket, 4, "session/create", {
      projectId: projectResult.result.project.id,
      title: "Test session",
      context: { requestId: "session", idempotencyKey: "session" }
    });
    const sessionId = created.result.session.id;

    const plan = await rpc(socket, 40, "session/configure", {
      sessionId,
      mode: "plan",
      context: { requestId: "configure-plan", idempotencyKey: "configure-plan" }
    });
    expect(plan.error.data.code).toBe("CAPABILITY_UNAVAILABLE");
    const planReadBack = await rpc(socket, 41, "session/get", { sessionId });
    expect(planReadBack.result.session.mode).toBe("agent");
    const agent = await rpc(socket, 42, "session/configure", {
      sessionId,
      mode: "agent",
      context: { requestId: "configure-agent", idempotencyKey: "configure-agent" }
    });
    expect(agent.result.session.mode).toBe("agent");
    const revisionBeforeInvalidMode = agent.result.session.revision;
    const goal = await rpc(socket, 43, "session/configure", {
      sessionId,
      mode: "goal",
      context: { requestId: "configure-goal", idempotencyKey: "configure-goal" }
    });
    expect(goal.error.data.code).toBe("INVALID_ARGUMENT");
    const unknown = await rpc(socket, 44, "session/configure", {
      sessionId,
      mode: "unknown",
      context: { requestId: "configure-unknown", idempotencyKey: "configure-unknown" }
    });
    expect(unknown.error.data.code).toBe("INVALID_ARGUMENT");
    const afterInvalidMode = await rpc(socket, 45, "session/get", { sessionId });
    expect(afterInvalidMode.result.session.mode).toBe("agent");
    expect(afterInvalidMode.result.session.revision).toBe(revisionBeforeInvalidMode);

    const events: Frame[] = [];
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (frame.method === "events/event") events.push(frame);
    });
    const subscribed = await rpc(socket, 50, "events/subscribe", {
      scope: "session",
      sessionId
    });
    expect(subscribed.result.subscriptionId).toBeTruthy();
    const turn = await rpc(socket, 5, "turn/start", {
      sessionId,
      input: { text: "hello", attachments: [] },
      context: { requestId: "turn", idempotencyKey: "turn" }
    });
    expect(turn.result.turn.id).toBeTruthy();
    // Poll for the terminal event instead of assuming 30 ms is always enough under load.
    await vi.waitFor(
      () => {
        expect(events.some((frame) => frame.params.event.kind === "turn.completed")).toBe(true);
      },
      { timeout: 2_000 }
    );

    const history = await rpc(socket, 6, "session/attach", { sessionId });
    expect(history.result.snapshot.items.some((item: any) => item.text === "hello")).toBe(true);

    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.close();
    await closed;
    await vi.waitFor(
      () => {
        expect((service as any).subscriptions.size).toBe(0);
      },
      { timeout: 2_000 }
    );
    await server.close();
  });

  it("blocks an ask-mode tool call until approval/respond", async () => {
    class ApprovalDriver implements AgentDriver {
      readonly appendsPrompt = false;
      start(request: AgentTurnRequest): AgentTurnHandle {
        let resolveWait!: () => void;
        const wait = new Promise<void>((resolve) => { resolveWait = resolve; });
        queueMicrotask(async () => {
          const allowed = await request.requestApproval?.("bash", { command: "echo hi" });
          request.onEvent({
            kind: allowed ? "turn.completed" : "turn.failed",
            payload: { turnId: request.turnId, allowed: allowed ?? false }
          });
          resolveWait();
        });
        return { turnId: request.turnId, abort: async () => resolveWait(), wait: () => wait };
      }
    }
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-approval-"));
    const config = parseHostConfig(
      ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"],
      {},
      root
    );
    await ensureHostDirectories(config);
    const service = new HostService(config, new ApprovalDriver());
    await service.init();
    const pairing = await service.createPairingToken();
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;
    const pairingSocket = await connect(url, pairing.token);
    const paired = await rpc(pairingSocket, 1, "connection/pair", { deviceLabel: "approval" });
    pairingSocket.close();
    const socket = await connect(url, paired.result.deviceToken);
    const created = await rpc(socket, 2, "session/create", {
      title: "approval",
      permissionMode: "ask",
      context: { requestId: "create", idempotencyKey: "create" }
    });
    const sessionId = created.result.session.id;
    const events: Frame[] = [];
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (frame.method === "events/event") events.push(frame);
    });
    await rpc(socket, 3, "events/subscribe", { scope: "session", sessionId });
    const turn = await rpc(socket, 4, "turn/start", {
      sessionId,
      input: { text: "run", attachments: [] },
      context: { requestId: "turn", idempotencyKey: "turn" }
    });
    for (let i = 0; i < 50 && !events.some((frame) => frame.params.event.kind === "approval.requested"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const requested = events.find((frame) => frame.params.event.kind === "approval.requested");
    expect(requested).toBeTruthy();
    const approvalId = requested!.params.event.payload.approval.id;
    const responded = await rpc(socket, 5, "approval/respond", {
      approvalId,
      decision: "allow-once",
      context: { requestId: "approval", idempotencyKey: "approval", expectedRevision: 1 }
    });
    expect(responded.result.resolved).toBe(true);
    for (let i = 0; i < 50 && !events.some((frame) => frame.params.event.kind === "turn.completed"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(events.some((frame) => frame.params.event.kind === "turn.completed")).toBe(true);
    expect(turn.result.turn.id).toBeTruthy();
    socket.close();
    await server.close();
  });

  it("closes only a newly self-revoked socket and leaves repeated revocation idempotent", async () => {
    await checkScenarios(revokeCurrentSocket, repeatedRevocation);
  });

  async function revokeCurrentSocket() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-revoke-"));
    const config = parseHostConfig(
      ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"],
      {},
      root
    );
    await ensureHostDirectories(config);
    const service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    const pairing = await service.createPairingToken();
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;

    const pairingSocket = await connect(url, pairing.token);
    const paired = await rpc(pairingSocket, 1, "connection/pair", { deviceLabel: "self-revoke" });
    pairingSocket.close();

    // The owner revokes itself. The acknowledgement must arrive before the host
    // tears the device's socket down; otherwise the client sees only a close and
    // reports an offline failure for a revoke that already took effect.
    const socket = await connect(url, paired.result.deviceToken);
    const records = Array.from({ length: 5000 }, (_, index) => ({ key: String(index), deviceId: paired.result.deviceId, method: "attachment/chunk", digest: "d", result: 1, state: "done", createdAt: new Date().toISOString() }));
    await writeFile(join(config.dataDir, "meta/idempotency.json"), JSON.stringify({ version: 1, records }));
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    const response = await rpc(socket, 2, "connection/revoke", {
      deviceId: paired.result.deviceId,
      context: { requestId: "revoke", idempotencyKey: "revoke" }
    });
    expect(response.result.revoked).toBe(true);
    expect(await closed).toBe(1008);

    // AC-03.1: the device token is unusable afterwards (initialize stays anonymous,
    // so probe an owner-only read instead).
    const rejected = await connect(url, paired.result.deviceToken);
    const unauthorized = await rpc(rejected, 3, "project/list");
    expect(unauthorized.error.data.code).toBe("UNAUTHORIZED");
    rejected.close();
    await server.close();
  }

  async function repeatedRevocation() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-revoke-repeat-"));
    const config = parseHostConfig(
      ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"],
      {},
      root
    );
    await ensureHostDirectories(config);
    const service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    const first = await service.createPairingToken();
    const second = await service.createPairingToken();
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;

    const ownerPairing = await connect(url, first.token);
    const ownerPaired = await rpc(ownerPairing, 1, "connection/pair", { deviceLabel: "owner" });
    ownerPairing.close();
    const targetPairing = await connect(url, second.token);
    const target = await rpc(targetPairing, 2, "connection/pair", { deviceLabel: "target" });
    targetPairing.close();

    // Revoke the target from an owner socket, then repeat with a fresh key.
    // The owner must stay connected and receive `revoked=false` (contract §2.4).
    const owner = await connect(url, ownerPaired.result.deviceToken);
    const firstRevoke = await rpc(owner, 3, "connection/revoke", {
      deviceId: target.result.deviceId,
      context: { requestId: "revoke-1", idempotencyKey: "revoke-1" }
    });
    expect(firstRevoke.result.revoked).toBe(true);
    const secondRevoke = await rpc(owner, 4, "connection/revoke", {
      deviceId: target.result.deviceId,
      context: { requestId: "revoke-2", idempotencyKey: "revoke-2" }
    });
    expect(secondRevoke.result.revoked).toBe(false);
    owner.close();
    await server.close();
  }

  it("rejects a wrong loopback path before entering RACP", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-loopback-path-"));
    const config = parseHostConfig([
      "--data-dir", join(root, "data"),
      "--agent-dir", join(root, "agent")
    ], {}, root);
    await ensureHostDirectories(config);
    const service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    const server = await startWebSocketServer(service, 0);
    const wrongPath = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/racp/ws/`);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
    await expect(wrongPath).rejects.toThrow(/404/);
    await server.close();
  });

  it("carries provider discovery success and stable errors over authenticated RACP", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-discovery-ws-"));
    const config = parseHostConfig([
      "--data-dir", join(root, "data"),
      "--agent-dir", join(root, "agent"),
      "--port", "0"
    ], {}, root);
    await ensureHostDirectories(config);
    const requests: ProviderDiscoveryRequest[] = [];
    let statusCode = 200;
    const testOnly: ProviderDiscoveryTestOnly = {
      lookup: async () => [{ address: "8.8.8.8" }],
      connect: async (_options, validateRemoteAddress) => {
        validateRemoteAddress("8.8.8.8");
        return {
          remoteAddress: "8.8.8.8",
          request: async (request) => {
            requests.push(request);
            return {
              statusCode,
              headers: {},
              body: Readable.from([JSON.stringify({ data: [{ id: "model-a" }] })]),
              close: vi.fn()
            };
          },
          close: vi.fn()
        };
      }
    };
    const service = new HostService(config, new DeterministicAgentDriver(), { testOnly });
    await service.init();
    const pairing = await service.createPairingToken();
    const paired = await service.tokens.pair(pairing.token, "discovery-ws");
    const server = await startWebSocketServer(service, 0);
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;
    const socket = await connect(url, paired.deviceToken);
    const initialized = await rpc(socket, 1, "connection/initialize", { protocolVersion: "2.0.0" });
    expect(initialized.result.capabilities).toMatchObject({ directTransport: true, providerDiscovery: true });
    const temporaryKey = "temporary-ws-discovery-key";
    const discovered = await rpc(socket, 2, "provider/discover", {
      baseUrl: "https://provider.unit/v1",
      apiKey: temporaryKey,
      context: { requestId: "req_ws_discovery" }
    });
    expect(discovered.result.models.map((model: any) => model.id)).toEqual(["model-a"]);
    expect(JSON.stringify(discovered)).not.toContain(temporaryKey);

    statusCode = 503;
    const unavailable = await rpc(socket, 3, "provider/discover", {
      baseUrl: "https://provider.unit/v1",
      apiKey: temporaryKey,
      context: { requestId: "req_ws_unavailable" }
    });
    expect(unavailable.error).toMatchObject({
      code: -32029,
      data: {
        code: "UPSTREAM_UNAVAILABLE",
        reason: "upstream_http",
        upstreamStatus: 503,
        requestId: "req_ws_unavailable"
      }
    });
    expect(JSON.stringify(unavailable)).not.toContain(temporaryKey);
    const invalid = await rpc(socket, 4, "provider/discover", {
      baseUrl: "https://provider.unit/v1",
      context: { requestId: "req_ws_invalid" }
    });
    expect(invalid.error).toMatchObject({ code: -32004, data: { code: "INVALID_ARGUMENT" } });

    await service.tokens.revoke(paired.deviceId);
    const rejected = await connect(url, paired.deviceToken);
    const countBefore = requests.length;
    const revoked = await rpc(rejected, 5, "provider/discover", {
      baseUrl: "https://provider.unit/v1",
      apiKey: temporaryKey
    });
    expect(revoked.error).toMatchObject({ code: -32001, data: { code: "UNAUTHORIZED" } });
    expect(requests).toHaveLength(countBefore);
    rejected.close();
    socket.close();
    await server.close();
  });
});

describe("extension integration", () => {
  it("preserves 2.0.0 chat event cursors, ACK and reconnect replay without client capabilities", async () => {
    const protocolVersion = "2.0.0";
    const fixture = await hostFixture(new SnapshotDriver(), { enabled: true });
    const server = await startWebSocketServer(fixture.service, 0);
    const sockets: WebSocket[] = [];
    try {
      const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;
      const socket = await connect(url, fixture.token); sockets.push(socket);
      const initialized = await rpc(socket, 1, "connection/initialize", { protocolVersion, client: { name: "legacy-fixture", version: "0.0.3", capabilities: {} } });
      expect(initialized.result.capabilities.extensionInventory).toBe(true);
      expect((await rpc(socket, 2, "extension/list")).result.entries).toEqual([]);
      const frames: Frame[] = []; socket.on("message", raw => frames.push(JSON.parse(raw.toString()) as Frame));
      const subscribed = await rpc(socket, 3, "events/subscribe", { scope: "session", sessionId: fixture.sessionId });
      await rpc(socket, 4, "turn/start", { sessionId: fixture.sessionId, input: { text: "fixture" } });
      await vi.waitFor(() => expect(frames.some(frame => frame.params?.event?.kind === "turn.completed")).toBe(true));
      const events = frames.flatMap(frame => frame.params?.event ? [frame.params.event] : []);
      const extension = events.find(event => event.kind === "session.extensions.updated");
      expect(extension.payload).toMatchObject({ phase: "loading", revision: 1 }); expect(extension.payload.snapshot).toBeUndefined();
      const ack = await rpc(socket, 5, "events/ack", { subscriptionId: subscribed.result.subscriptionId, epoch: extension.epoch, sequence: extension.sequence });
      expect(ack.error).toBeUndefined();
      socket.close();
      const reconnected = await connect(url, fixture.token); sockets.push(reconnected);
      await rpc(reconnected, 6, "connection/initialize", { protocolVersion, client: { name: "legacy-fixture", version: "0.0.3", capabilities: {} } });
      const replay: Frame[] = []; reconnected.on("message", raw => replay.push(JSON.parse(raw.toString()) as Frame));
      await rpc(reconnected, 7, "events/subscribe", { scope: "session", sessionId: fixture.sessionId, after: { epoch: extension.epoch, sequence: extension.sequence } });
      await vi.waitFor(() => expect(replay.some(frame => frame.params?.event?.kind === "turn.completed")).toBe(true));
      expect(replay.filter(frame => frame.params?.event).every(frame => frame.params.event.sequence > extension.sequence)).toBe(true);
      expect((await rpc(reconnected, 8, "session/extensions", { sessionId: fixture.sessionId })).result.latestAttempt.phase).toBe("ready");
      expect((await rpc(reconnected, 9, "connection/ping")).result.ok).toBe(true);
    } finally {
      for (const socket of sockets) socket.terminate();
      await server.close();
      await fixture.service.shutdown();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
