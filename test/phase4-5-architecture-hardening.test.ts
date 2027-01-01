import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { createRequire } from "node:module";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { WorkerAgentDriver } from "../src/agent/worker-driver.js";
import { ensureHostDirectories, parseHostConfig } from "../src/config.js";
import { ProviderDiscoveryError } from "../src/providers/discovery.js";
import { PROVIDER_APIS } from "../src/providers/protocol.js";
import { createProviderRuntime, runtimeConfig } from "../src/providers/runtime.js";
import { HostService } from "../src/server/host-service.js";
import { MAX_INFLIGHT_RPCS, SOCKET_BYTE_LIMIT, SocketDeviceRegistry, startDirectWebSocketServer, startWebSocketServer } from "../src/server/ws.js";
import { createHostLogger, OperationalLogger, redactText } from "../src/util/logger.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";
import { makeTempDirectory, onScenarioFinished } from "./fixtures/scenarios.js";
import { inspectTurns } from "./fixtures/turn-inspection.js";
import { closeSocket, connect, rpc, type Frame } from "./fixtures/websocket.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020") as new (options?: object) => {
  compile(schema: object): ((value: unknown) => boolean) & { errors?: unknown[] };
};
const addFormats = require("ajv-formats") as (ajv: object) => void;

const schemaURL = new URL("../docs/api/pi-adaptor.schema.json", import.meta.url);

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing port");
  const port = addr.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function makeDirectTls(root: string) {
  const tlsDir = join(root, "tls");
  await mkdir(tlsDir, { recursive: true, mode: 0o700 });
  await chmod(tlsDir, 0o700);
  const certificateFile = join(tlsDir, "direct-cert.pem");
  const privateKeyFile = join(tlsDir, "direct-key.pem");
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-days", "2", "-nodes",
    "-keyout", privateKeyFile, "-out", certificateFile,
    "-subj", "/CN=pi-adaptor",
    "-addext", "basicConstraints=critical,CA:FALSE",
    "-addext", "keyUsage=critical,digitalSignature,keyEncipherment",
    "-addext", "extendedKeyUsage=serverAuth",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
  ]);
  await chmod(privateKeyFile, 0o600);
  return { certificateFile, privateKeyFile, certificatePem: await readFile(certificateFile, "utf8") };
}

describe("Phase 4A + 5A: architecture decoupling, transport hardening, observability & contract", () => {
  it("validates attachments and reservation before admitting a turn, leaving zero phantom failed turns or events", async () => {
    const { config, project } = await projectFixture("pi-p4-admission-");
    const service = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver());
    onScenarioFinished(() => service.shutdown());
    await service.init();
    const auth = await pairOwner(service);
    const reg = await service.meta.registerProject(project, "proj");
    const { session } = await service.handle("session/create", { projectId: reg.id }, auth) as { session: { id: string } };
    const sessionId = session.id;
    const cursorBefore = service.journal.currentCursor();

    // Missing attachment ID must reject before admitting a placeholder turn or emitting activity/turn.failed.
    await expect(
      service.handle("turn/start", { sessionId, input: { text: "see image", attachments: ["missing-att"] } }, auth)
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(inspectTurns(service).turns.size).toBe(0);
    expect(await service["turnStore"].all()).toEqual([]);
    expect(service.journal.replay("session", sessionId, cursorBefore)).toEqual([]);
    expect(service.journal.replay("host", undefined, cursorBefore).filter((e) => e.kind === "session.activity.changed")).toEqual([]);

    // Attachment belonging to another session must also reject cleanly with zero phantom records.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAqP2mVwAAAABJRU5ErkJggg==";
    const foreign = await service.blobs.importImageBase64({
      sessionId: "other-session",
      dataBase64: pngBase64,
      mimeType: "image/png",
      fileName: "other.png",
      kind: "input"
    });
    await expect(
      service.handle("turn/start", { sessionId, input: { text: "", attachments: [foreign.id] } }, auth)
    ).rejects.toMatchObject({ code: "ATTACHMENT_INVALID" });

    expect(inspectTurns(service).turns.size).toBe(0);
    expect(await service["turnStore"].all()).toEqual([]);
    expect(service.journal.replay("session", sessionId, cursorBefore)).toEqual([]);

    // Storage failure during turn reservation must also leave zero phantom failed records or turn.failed events.
    const upsertSpy = vi.spyOn(service["turnStore"], "upsert").mockRejectedValueOnce(new Error("disk full"));
    try {
      await expect(
        service.handle("turn/start", { sessionId, input: { text: "hello" } }, auth)
      ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    } finally {
      upsertSpy.mockRestore();
    }
    expect(inspectTurns(service).turns.size).toBe(0);
    expect(await service["turnStore"].all()).toEqual([]);
    expect(service.journal.replay("session", sessionId, cursorBefore)).toEqual([]);
    expect(service.journal.replay("host", undefined, cursorBefore).filter((e) => e.kind === "session.activity.changed")).toEqual([]);
  });

  it("caps per-socket in-flight non-media RPCs at MAX_INFLIGHT_RPCS and caches socket auth across frames", async () => {
    const { config } = await projectFixture("pi-p4-ws-cap-");
    const service = new HostService(config, new DeterministicAgentDriver());
    onScenarioFinished(() => service.shutdown());
    await service.init();
    const pairing = await service.createPairingToken();
    const device = await service.tokens.pair(pairing.token, "owner");
    const registry = new SocketDeviceRegistry(service);
    const server = await startWebSocketServer(service, 0, registry);
    onScenarioFinished(() => server.close());
    const url = `ws://127.0.0.1:${server.port}/v1/racp/ws`;

    // 1. Cached authentication: 10 frames after the first call authenticateDevice only once.
    const authSpy = vi.spyOn(service, "authenticateDevice");
    const socket = await connect(url, device.deviceToken);
    onScenarioFinished(() => closeSocket(socket));
    for (let i = 1; i <= 10; i++) {
      const reply = await rpc(socket, i, "connection/ping");
      expect(reply.result.ok).toBe(true);
    }
    expect(authSpy).toHaveBeenCalledTimes(1);
    authSpy.mockRestore();

    // 2. In-flight concurrency cap: block 16 calls in handle(), then verify the 17th and 18th immediately get RATE_LIMITED.
    const releases: Array<() => void> = [];
    const origHandle = service.handle.bind(service);
    const handleSpy = vi.spyOn(service, "handle").mockImplementation(async (method, params, authCtx, pt, fx) => {
      if (method === "device/list") {
        await new Promise<void>((resolve) => releases.push(resolve));
      }
      return origHandle(method, params, authCtx, pt, fx);
    });
    const responses = new Map<number, Frame>();
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (typeof frame.id === "number") responses.set(frame.id, frame);
    };
    socket.on("message", onMessage);
    try {
      const total = MAX_INFLIGHT_RPCS + 2;
      for (let i = 100; i < 100 + total; i++) {
        socket.send(JSON.stringify({
          jsonrpc: "2.0",
          id: i,
          method: "device/list",
          params: { context: { requestId: `req-${i}` } }
        }));
      }
      await vi.waitFor(() => {
        expect(releases.length).toBe(MAX_INFLIGHT_RPCS);
        expect(responses.size).toBe(2);
      }, { timeout: 3_000 });
      const rejected = [...responses.values()];
      for (const frame of rejected) {
        expect(frame.error?.data?.code).toBe("RATE_LIMITED");
      }
      // Release all blocked calls and confirm they succeed and the socket stays healthy.
      for (const release of releases) release();
      await vi.waitFor(() => expect(responses.size).toBe(total), { timeout: 3_000 });
      const succeeded = [...responses.values()].filter((frame) => frame.result?.devices);
      expect(succeeded).toHaveLength(MAX_INFLIGHT_RPCS);
    } finally {
      socket.off("message", onMessage);
      handleSpy.mockRestore();
      for (const release of releases) release();
    }
  });

  it("rate-limits ordinary HTTPS requests on direct listener, caches direct upgrade auth, and terminates stuck backpressure sockets", async () => {
    const root = await makeTempDirectory("pi-p4-direct-hardening-");
    const tls = await makeDirectTls(root);
    const port = await freePort();
    const config = parseHostConfig([
      "--home", root, "--port", "0",
      "--direct", "--direct-host", "127.0.0.1", "--direct-port", String(port),
      "--direct-cert", tls.certificateFile, "--direct-key", tls.privateKeyFile,
      "--direct-message-rate-count", "3", "--direct-message-rate-window-ms", "5000"
    ], {}, root);
    await ensureHostDirectories(config);
    const service = new HostService(config, new DeterministicAgentDriver());
    onScenarioFinished(() => service.shutdown());
    await service.init();
    const pairing = await service.createPairingToken();
    const device = await service.tokens.pair(pairing.token, "direct-owner");
    const registry = new SocketDeviceRegistry(service);
    const server = await startDirectWebSocketServer(service, config.direct, registry);
    onScenarioFinished(() => server.close());

    // Non-upgrade HTTPS requests consume preAuthLimiter.
    const ordinaryGet = () => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = httpsRequest({
        host: "127.0.0.1", port: server.port, path: "/v1/racp/ws", ca: tls.certificatePem, agent: false
      }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      });
      req.on("error", reject);
      req.end();
    });
    expect((await ordinaryGet()).status).toBe(426);
    expect((await ordinaryGet()).status).toBe(426);
    expect((await ordinaryGet()).status).toBe(426);
    const limited = await ordinaryGet();
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: "RATE_LIMITED", reason: "message_rate" });

    // Fresh direct server with higher rate limit to test upgrade auth caching & backpressure termination.
    const port2 = await freePort();
    const config2 = parseHostConfig([
      "--home", root, "--port", "0",
      "--direct", "--direct-host", "127.0.0.1", "--direct-port", String(port2),
      "--direct-cert", tls.certificateFile, "--direct-key", tls.privateKeyFile
    ], {}, root);
    const registry2 = new SocketDeviceRegistry(service);
    const server2 = await startDirectWebSocketServer(service, config2.direct, registry2);
    onScenarioFinished(() => server2.close());

    const authSpy = vi.spyOn(service, "authenticateDevice");
    const regAuthSpy = vi.spyOn(registry2, "authenticate");
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const s = new WebSocket(`wss://127.0.0.1:${server2.port}/v1/racp/ws`, "pi-racp.v2.jsonrpc", {
        ca: tls.certificatePem,
        headers: { Authorization: `Bearer ${device.deviceToken}` }
      });
      s.once("open", () => resolve(s));
      s.once("error", reject);
    });
    onScenarioFinished(() => closeSocket(ws));
    await rpc(ws, 1, "connection/initialize", { protocolVersion: "2.0.0" });
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
    for (let i = 2; i <= 6; i++) {
      expect((await rpc(ws, i, "connection/ping")).result.pong).toBe(true);
    }
    // Only the single upgrade authentication ran; zero per-frame authenticateDevice calls.
    expect(authSpy).toHaveBeenCalledTimes(1);
    authSpy.mockRestore();

    // Simulate hard backpressure ceiling on the server socket: send() must immediately terminate().
    const serverSocket = regAuthSpy.mock.calls[0]?.[0];
    expect(serverSocket).toBeDefined();
    const terminateSpy = vi.spyOn(serverSocket!, "terminate");
    Object.defineProperty(serverSocket!, "bufferedAmount", { get: () => SOCKET_BYTE_LIMIT * 2 + 1024, configurable: true });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "connection/ping", params: {} }));
    await vi.waitFor(() => expect(terminateSpy).toHaveBeenCalledTimes(1), { timeout: 2_000 });
  });

  it("writes redacted, rotated 0600 JSONL operational logs and captures redacted worker stderr on abnormal exit", async () => {
    const root = await makeTempDirectory("pi-p4-logger-");
    const logsDir = join(root, "logs");
    const logger = createHostLogger(logsDir, { maxBytes: 1024, maxFiles: 2 });

    // 1. Secret redaction across text and nested details.
    const deviceFixture = "pdt2." + "x".repeat(25);
    const rawSecret = "Bearer " + deviceFixture + " sk-proj-abcd1234567890 AIzaSyD1234567890abcdef123456";
    const redacted = redactText(rawSecret);
    expect(redacted).not.toContain(deviceFixture);
    expect(redacted).not.toContain("sk-proj-abcd");
    expect(redacted).not.toContain("AIzaSyD123456");

    logger.error("test-component", `Failed auth: ${rawSecret}`, {
      code: "TEST_ERR",
      details: { apiKey: "sk-ant-topsecret999999", authorization: "Bearer ppt2.pair-secret", safe: "kept" }
    });
    await logger.flush();

    const logContent = await readFile(logger.logPath, "utf8");
    const entry = JSON.parse(logContent.trim());
    expect(entry).toMatchObject({
      level: "error",
      component: "test-component",
      code: "TEST_ERR",
      details: { apiKey: "[REDACTED]", authorization: "[REDACTED]", safe: "kept" }
    });
    expect(logContent).not.toContain("super-secret");
    expect(logContent).not.toContain("topsecret");
    expect(logContent).not.toContain("pair-secret");
    expect((await stat(logger.logPath)).mode & 0o777).toBe(0o600);

    // 2. Rotation at maxBytes (2 files max).
    for (let i = 0; i < 20; i++) {
      logger.info("rotate-test", `entry-${i}-${"x".repeat(120)}`);
    }
    await logger.flush();
    const rotatedPath = `${logger.logPath}.1`;
    expect((await stat(rotatedPath)).isFile()).toBe(true);
    expect((await stat(logger.logPath)).mode & 0o777).toBe(0o600);

    // 3. Best-effort resilience when path is unwritable.
    const blockerFile = join(root, "not-a-dir");
    await writeFile(blockerFile, "file", "utf8");
    const brokenLogger = new OperationalLogger({ logPath: join(blockerFile, "nested", "pi-adaptor.log") });
    expect(() => brokenLogger.error("broken", "should not throw")).not.toThrow();
    await expect(brokenLogger.flush()).resolves.toBeUndefined();

    // 4. WorkerAgentDriver stderr pipe captures redacted, bounded crash details into OperationalLogger.
    const workerLogDir = join(root, "worker-logs");
    const workerLogger = createHostLogger(workerLogDir);
    const crashExtPath = join(root, "crash-ext.mjs");
    await writeFile(
      crashExtPath,
      [
        "export default function () {",
        "  console.error('leak Bearer pdt2.worker-secret-token sk-proj-worker1234567890');",
        "  console.error('noise ' + 'Z'.repeat(6000));",
        "  setTimeout(() => { throw new Error('uncaught boom sk-ant-crashsecret99999'); }, 5);",
        "}"
      ].join("\n"),
      "utf8"
    );
    const sessionFile = join(root, "worker-session.jsonl");
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-crash-1", timestamp: new Date().toISOString(), cwd: root })}\n`,
      "utf8"
    );
    const driver = new WorkerAgentDriver(join(root, "agent"), workerLogger);
    const handle = driver.start({
      turnId: "turn-crash-1",
      sessionId: "sess-crash-1",
      cwd: root,
      sessionDir: root,
      sessionFile,
      provider: {
        id: "p1",
        name: "P1",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "sk-secret-worker-key-12345678",
        authKind: "api_key",
        protocol: "openai-completions",
        models: [{ id: "m1", displayName: "M1", contextWindow: 8192, maxTokens: 512, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }]
      },
      modelId: "m1",
      text: "hello",
      images: [],
      extensions: {
        hostId: "host-test",
        registry: {
          configRevision: "rev-1",
          prepare: async () => ({
            paths: new Map([["crash-ext", crashExtPath]]),
            entries: [{
              id: "crash-ext",
              name: "crash-ext",
              configuredVersion: null,
              loadState: "loaded" as const,
              skipReason: null,
              registeredTools: [],
              activeTools: [],
              registeredCommands: [],
              mobileInvocable: false,
              diagnostics: []
            }]
          })
        },
        publish: async () => undefined
      },
      onEvent: () => undefined
    });
    await expect(handle.wait()).rejects.toThrow(/stopped before completion/);
    await workerLogger.flush();
    const workerLog = await readFile(workerLogger.logPath, "utf8");
    const workerEntries = workerLog.trim().split("\n").map((line) => JSON.parse(line));
    const exitEntry = workerEntries.find((e) => e.code === "WORKER_ABNORMAL_EXIT");
    expect(exitEntry).toBeDefined();
    expect(exitEntry.details.exitCode).toBe(1);
    expect(typeof exitEntry.details.stderr).toBe("string");
    expect(exitEntry.details.stderr).toContain("[REDACTED]");
    expect(Buffer.byteLength(exitEntry.details.stderr, "utf8")).toBeLessThanOrEqual(4 * 1024 + 32);
    expect(workerLog).not.toContain("sk-secret-worker-key-12345678");
    expect(workerLog).not.toContain("pdt2.worker-secret-token");
    expect(workerLog).not.toContain("sk-proj-worker1234567890");
    expect(workerLog).not.toContain("sk-ant-crashsecret99999");
  }, 20_000);

  it("routes all 4 provider protocols through per-provider guarded fetch without mutating globalThis.fetch", async () => {
    const originalGlobalFetch = globalThis.fetch;
    let mode: "ok" | "redirect" = "ok";
    const seenPaths: string[] = [];

    const server = createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      req.resume();
      if (mode === "redirect") {
        res.writeHead(302, { Location: "https://evil.example/steal" });
        res.end();
        return;
      }
      if (req.url?.includes("/chat/completions")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok-completions" }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          "data: [DONE]\n\n"
        );
        return;
      }
      if (req.url?.includes("/responses")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok-responses", annotations: [] }] };
        res.end(
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })}\n\n` +
          `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n` +
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok-responses" })}\n\n` +
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n` +
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`
        );
        return;
      }
      if (req.url?.includes("/messages")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n` +
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok-anthropic" } })}\n\n` +
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
        );
        return;
      }
      if (req.url?.includes("streamGenerateContent")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok-google" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`
        );
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onScenarioFinished(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));

    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const expectedText: Record<(typeof PROVIDER_APIS)[number], string> = {
      "openai-completions": "ok-completions",
      "openai-responses": "ok-responses",
      "anthropic-messages": "ok-anthropic",
      "google-generative-ai": "ok-google"
    };

    for (const protocol of PROVIDER_APIS) {
      mode = "ok";
      const runtime = await createProviderRuntime(
        `prov-${protocol}`,
        runtimeConfig(
          { name: protocol, baseUrl, protocol },
          [{ id: "test-model", displayName: "Test", contextWindow: 8192, maxTokens: 512, thinkingLevels: [] }],
          "text"
        ),
        "test-api-key"
      );
      expect(globalThis.fetch).toBe(originalGlobalFetch);
      const model = runtime.getModel(`prov-${protocol}`, "test-model")!;
      const msg = await runtime.completeSimple(model, {
        messages: [{ role: "user", content: "hi", timestamp: Date.now() }]
      }, { maxTokens: 32 });
      const text = msg.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("");
      expect(text, protocol).toBe(expectedText[protocol]);
      expect(globalThis.fetch).toBe(originalGlobalFetch);

      // Verify guarded fetch enforces redirect: "error" for every protocol.
      mode = "redirect";
      const redirected = await runtime.completeSimple(model, {
        messages: [{ role: "user", content: "hi", timestamp: Date.now() }]
      }, { maxTokens: 32, maxRetries: 0 });
      expect(redirected.stopReason, `${protocol} redirect`).toBe("error");
      expect(globalThis.fetch).toBe(originalGlobalFetch);
    }
    expect(seenPaths.length).toBeGreaterThanOrEqual(8);
  }, 30_000);

  it("validates discovery error codes, lazy validator compilation, and live Host responses against schema result_* definitions", async () => {
    const schema = JSON.parse(await readFile(fileURLToPath(schemaURL), "utf8")) as {
      $schema?: string;
      $defs: {
        errorCode: { enum: string[] };
        request: { oneOf: Array<{ properties: { method: { const: string }; params: { $ref: string } } }> };
        successResponse: { properties: { result: unknown }; [key: string]: unknown };
        [key: string]: unknown;
      };
    };

    // 1. All 5 discovery error codes exist in $defs.errorCode.enum and validate as errorResponse.
    const discoveryCodes = [
      "ENDPOINT_REJECTED",
      "REDIRECT_FORBIDDEN",
      "UPSTREAM_RESPONSE_INVALID",
      "UPSTREAM_TIMEOUT",
      "UPSTREAM_UNAVAILABLE"
    ] as const;
    for (const code of discoveryCodes) {
      expect(schema.$defs.errorCode.enum).toContain(code);
    }
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const validateErrorResponse = ajv.compile({
      $schema: schema.$schema,
      $defs: schema.$defs,
      $ref: "#/$defs/errorResponse"
    });
    for (const code of discoveryCodes) {
      const envelope = new ProviderDiscoveryError(code, `fixture ${code}`, { reason: "fixture" }).toJSONRPC("req_1");
      expect(validateErrorResponse(envelope), `${code}: ${JSON.stringify(validateErrorResponse.errors)}`).toBe(true);
    }

    // 2. Lazy TypeBox validator compilation in a fresh module import (does not compile all 66 methods eagerly).
    const lazyProbe = await execFileAsync(process.execPath, [
      "--import", "tsx", "-e",
      `import { compiledValidatorCount, validateParams } from "./src/server/contract.ts";
       const atImport = compiledValidatorCount();
       validateParams("connection/ping", {});
       const afterOne = compiledValidatorCount();
       try { validateParams("attacker/unknown-method", {}); } catch {}
       const afterUnknown = compiledValidatorCount();
       console.log(JSON.stringify({ atImport, afterOne, afterUnknown }));`
    ], { cwd: join(import.meta.dirname, "..") });
    expect(JSON.parse(lazyProbe.stdout.trim())).toEqual({ atImport: 0, afterOne: 1, afterUnknown: 1 });

    // 3. Validate representative real HostService responses against their exact schema result_* definitions.
    const { config, project } = await projectFixture("pi-p5-contract-live-");
    const service = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver());
    onScenarioFinished(() => service.shutdown());
    await service.init();
    const auth = await pairOwner(service);

    const methodToResultDef = new Map<string, string>();
    for (const entry of schema.$defs.request.oneOf) {
      const method = entry.properties.method.const;
      const paramsName = entry.properties.params.$ref.slice(entry.properties.params.$ref.lastIndexOf("/") + 1);
      methodToResultDef.set(method, `result_${paramsName.replace(/^params_/, "")}`);
    }
    const assertResponseMatchesSchema = (method: string, result: unknown) => {
      const def = methodToResultDef.get(method);
      expect(def, `missing result definition for ${method}`).toBeTruthy();
      const validate = ajv.compile({
        $schema: schema.$schema,
        $defs: schema.$defs,
        $ref: `#/$defs/${def}`
      });
      const wirePayload = JSON.parse(JSON.stringify(result));
      const ok = validate(wirePayload);
      expect(ok, `${method} -> ${def}: ${JSON.stringify(validate.errors)}`).toBe(true);
    };

    assertResponseMatchesSchema("connection/initialize", await service.handle("connection/initialize", { protocolVersion: "2.0.0" }, null));
    assertResponseMatchesSchema("connection/ping", await service.handle("connection/ping", {}, auth));
    assertResponseMatchesSchema("device/list", await service.handle("device/list", {}, auth));
    assertResponseMatchesSchema("device/pairing-token", await service.handle("device/pairing-token", { ttlSeconds: 120 }, auth));
    assertResponseMatchesSchema("project/browse", await service.handle("project/browse", { path: project }, auth));
    const reg = await service.handle("project/register", { path: project, label: "Demo" }, auth) as { project: { id: string } };
    assertResponseMatchesSchema("project/register", reg);
    assertResponseMatchesSchema("project/list", await service.handle("project/list", {}, auth));
    const created = await service.handle("session/create", { projectId: reg.project.id, title: "Contract" }, auth) as { session: { id: string } };
    assertResponseMatchesSchema("session/create", created);
    const sessionId = created.session.id;
    assertResponseMatchesSchema("session/list", await service.handle("session/list", {}, auth));
    assertResponseMatchesSchema("session/get", await service.handle("session/get", { sessionId }, auth));
    assertResponseMatchesSchema("session/configure", await service.handle("session/configure", { sessionId, permissionMode: "ask" }, auth));
    assertResponseMatchesSchema("session/rename", await service.handle("session/rename", { sessionId, title: "Renamed" }, auth));
    assertResponseMatchesSchema("session/archive", await service.handle("session/archive", { sessionId, archived: false }, auth));
    const started = await service.handle("turn/start", { sessionId, input: { text: "ping" } }, auth) as { turn: { id: string } };
    assertResponseMatchesSchema("turn/start", started);
    await vi.waitFor(async () => {
      const got = await service.handle("turn/get", { turnId: started.turn.id }, auth) as { turn: { status: string } };
      expect(got.turn.status).toBe("completed");
    });
    assertResponseMatchesSchema("turn/get", await service.handle("turn/get", { turnId: started.turn.id }, auth));
    assertResponseMatchesSchema("turn/list", await service.handle("turn/list", {}, auth));
    assertResponseMatchesSchema("session/attach", await service.handle("session/attach", { sessionId }, auth));
    assertResponseMatchesSchema("session/history", await service.handle("session/history", { sessionId }, auth));
    const provider = await service.handle("provider/create", {
      provider: {
        name: "Local",
        vendorKey: "local",
        type: "openai_compatible",
        protocol: "openai-completions",
        baseUrl: "http://127.0.0.1:12345/v1",
        authKind: "none",
        models: [{ id: "m1", displayName: "M1", contextWindow: 8192, maxTokens: 512, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }]
      }
    }, auth) as { provider: { id: string } };
    assertResponseMatchesSchema("provider/create", provider);
    assertResponseMatchesSchema("provider/list", await service.handle("provider/list", {}, auth));
    assertResponseMatchesSchema("provider/test", await service.handle("provider/test", { providerId: provider.provider.id }, auth));
    assertResponseMatchesSchema("extension/list", await service.handle("extension/list", {}, auth));
    assertResponseMatchesSchema("skill/list", await service.handle("skill/list", {}, auth));
    const sub = await service.handle("events/subscribe", { scope: "host" }, auth) as { subscriptionId: string; replay?: unknown };
    delete sub.replay;
    assertResponseMatchesSchema("events/subscribe", sub);
    assertResponseMatchesSchema("usage/tokens", await service.handle("usage/tokens", {}, auth));
  }, 30_000);

  it("parses and applies --pairing-lifetime-ms in config and main.ts, and hardens install.sh json_escape and node check", async () => {
    // 1. parseHostConfig --pairing-lifetime-ms validation & precedence.
    expect(parseHostConfig([], {}, "/tmp").pairingLifetimeMs).toBe(600_000);
    expect(parseHostConfig([], {}, "/tmp", { pairingLifetimeMs: 120_000 }).pairingLifetimeMs).toBe(120_000);
    expect(parseHostConfig([], { PI_ADAPTOR_PAIRING_LIFETIME_MS: "180000" }, "/tmp", { pairingLifetimeMs: 120_000 }).pairingLifetimeMs).toBe(180_000);
    expect(parseHostConfig(["--pairing-lifetime-ms", "90000"], { PI_ADAPTOR_PAIRING_LIFETIME_MS: "180000" }, "/tmp").pairingLifetimeMs).toBe(90_000);
    for (const invalid of ["59999", "900001", "0", "abc", "120000.5"]) {
      expect(() => parseHostConfig(["--pairing-lifetime-ms", invalid], {}, "/tmp")).toThrow(/pairingLifetimeMs/);
    }

    // 2. End-to-end main.ts honors --pairing-lifetime-ms 120000 instead of hardcoded 600s.
    const root = await makeTempDirectory("pi-p5-pairing-ttl-");
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/main.ts", "--home", root, "--port", "0", "--pair", "--pairing-lifetime-ms", "120000"],
      { cwd: join(import.meta.dirname, ".."), env: { ...process.env, PI_ADAPTOR_DETERMINISTIC: "1" }, stdio: ["ignore", "pipe", "pipe"] }
    );
    try {
      const pairingLine = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("timed out waiting for pairing line")), 8_000);
        timer.unref();
        child.stdout!.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => {
          buf += chunk;
          for (const line of buf.split("\n")) {
            if (line.startsWith("PI_HOST_PAIRING_TOKEN ")) {
              clearTimeout(timer);
              resolve(line);
            }
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`exited early with ${code}`));
        });
      });
      const pairing = JSON.parse(pairingLine.slice("PI_HOST_PAIRING_TOKEN ".length)) as { expiresAt: number };
      const ttlMs = pairing.expiresAt - startedAt;
      expect(ttlMs).toBeGreaterThan(100_000);
      expect(ttlMs).toBeLessThan(180_000);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2_000);
          timer.unref();
          child.once("exit", () => { clearTimeout(timer); resolve(); });
          child.kill("SIGTERM");
        });
      }
    }

    // 3. install.sh json_escape escapes \n, \r, \t, control chars, quotes, backslashes, and preserves UTF-8.
    const installScript = join(import.meta.dirname, "..", "scripts", "install.sh");
    const sample = 'line1\nline2\r\ttab"quote\\slash\x01\x1f中文\n';
    const { stdout: escaped } = await execFileAsync("/bin/bash", [
      "-c",
      `eval "$(sed -n '/^json_escape()/,/^}/p' "$1")"; json_escape "$2"`,
      "--",
      installScript,
      sample
    ]);
    expect(JSON.parse(`"${escaped}"`)).toBe(sample);
    expect(escaped).toContain("\\n");
    expect(escaped).toContain("\\r");
    expect(escaped).toContain("\\t");
    expect(escaped).toContain("\\u0001");
    expect(escaped).toContain("\\u001f");

    // 4. install.sh lock_installation checks for node before invoking node -e.
    const fakeBin = join(root, "fake-bin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const lockResult = await execFileAsync("/bin/bash", [
      "-c",
      `export PATH="$1:/usr/bin:/bin"
       HOME_DIR="$2"
       EXIT_VERSION=3
       EXIT_FILESYSTEM=6
       EXIT_STATE=5
       eval "$(sed -n '/^json_escape()/,/^}/p' "$3")"
       eval "$(sed -n '/^fail()/,/^}/p' "$3")"
       eval "$(sed -n '/^lock_installation()/,/^}/p' "$3")"
       lock_installation`,
      "--",
      fakeBin,
      root,
      installScript
    ]).then(
      () => ({ ok: true as const, stderr: "" }),
      (err: { code?: number; stderr?: string }) => ({ ok: false as const, code: err.code, stderr: err.stderr ?? "" })
    );
    expect(lockResult.ok).toBe(false);
    if (!lockResult.ok) {
      expect(lockResult.code).toBe(3);
      expect(JSON.parse(lockResult.stderr.trim())).toMatchObject({
        code: "version-mismatch",
        details: { reason: "Node executable unavailable" }
      });
    }
  }, 30_000);
});
