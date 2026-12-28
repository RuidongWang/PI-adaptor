import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createModelServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { WorkerAgentDriver } from "../../src/agent/worker-driver.js";
import { ensureHostDirectories, parseHostConfig } from "../../src/config.js";
import { HostService } from "../../src/server/host-service.js";
import {
  SocketDeviceRegistry,
  startDirectWebSocketServer,
  startWebSocketServer,
  type RunningDirectServer,
  type RunningHostServer
} from "../../src/server/ws.js";

const execFileAsync = promisify(execFile);

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture could not reserve a direct port");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function run(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-ios-real-direct-wss-"));
  const modelID = "local-test-model";
  const upstreamFailurePath = join(root, "upstream-failed");
  // The tool must never actually run. Editing the goal should retire its approval,
  // restart planning, and reach the final review on the same turn.
  const persistentScript = process.env.DIRECT_IOS_SCENARIO === "persistent" ? [
    JSON.stringify({ steps: ["wait for build"], criteria: ["include B"], difficulty: "high" }),
    { name: "wait_for_event", arguments: JSON.stringify({ event: "build", timeoutSeconds: 30 }) },
    JSON.stringify({ steps: ["write C"], criteria: ["include C"], difficulty: "high" }),
    "C",
    JSON.stringify({ action: "completed", reason: "The new acceptance criteria passed" })
  ] : undefined;
  let modelRequests = 0;
  const model = createModelServer(async (request, response) => {
    for await (const part of request) void part;
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const reply = persistentScript?.[modelRequests];
    modelRequests++;
    if (persistentScript ? !reply : modelRequests > 1) {
      await writeFile(upstreamFailurePath, "401");
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Forced local upstream failure" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const writeChunk = (delta: object, finishReason: string | null) => response.write(`data: ${JSON.stringify({
      id: "local-fixture", object: "chat.completion.chunk", created: 1, model: modelID,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`);
    if (typeof reply === "object") {
      writeChunk({ role: "assistant", tool_calls: [{ index: 0, id: "waiting", type: "function", function: reply }] }, null);
      writeChunk({}, "tool_calls");
    } else {
      writeChunk({ role: "assistant", content: reply ?? "Reply through " }, null);
      if (!persistentScript) writeChunk({ content: "direct WSS" }, null);
      writeChunk({}, "stop");
    }
    if (persistentScript) response.write(`data: ${JSON.stringify({ id: "local-fixture", object: "chat.completion.chunk",
      created: 1, model: modelID, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  let service: HostService | undefined;
  let loopback: RunningHostServer | undefined;
  let direct: RunningDirectServer | undefined;
  let cleanupPromise: Promise<void> | undefined;

  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      const stopModel = model.listening ? new Promise<void>((resolve, reject) => {
        model.close(error => error ? reject(error) : resolve());
        model.closeAllConnections();
      }) : undefined;
      const results = await Promise.allSettled([direct?.close(), loopback?.close(), service?.shutdown(), stopModel]);
      await rm(root, { recursive: true, force: true });
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    })();
    return cleanupPromise;
  };

  try {
    const home = join(root, ".pi-adaptor");
    const tlsDirectory = join(home, "tls");
    await mkdir(tlsDirectory, { mode: 0o700, recursive: true });
    await chmod(tlsDirectory, 0o700);
    const certificateFile = join(tlsDirectory, "direct-cert.pem");
    const privateKeyFile = join(tlsDirectory, "direct-key.pem");
    await execFileAsync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-days", "2", "-nodes",
      "-keyout", privateKeyFile,
      "-out", certificateFile,
      "-subj", "/CN=pi-ios-real-direct-wss",
      "-addext", "basicConstraints=critical,CA:FALSE",
      "-addext", "keyUsage=critical,digitalSignature,keyEncipherment",
      "-addext", "extendedKeyUsage=serverAuth",
      "-addext", "subjectAltName=IP:127.0.0.1"
    ]);
    await chmod(privateKeyFile, 0o600);

    const config = parseHostConfig([
      "--home", home,
      "--port", "0",
      "--direct",
      "--direct-host", "127.0.0.1",
      "--direct-port", String(await reserveLoopbackPort()),
      "--direct-cert", certificateFile,
      "--direct-key", privateKeyFile
    ], {}, root);
    await ensureHostDirectories(config);

    await new Promise<void>((resolve, reject) => {
      model.once("error", reject);
      model.listen(0, "127.0.0.1", resolve);
    });
    const modelAddress = model.address();
    if (!modelAddress || typeof modelAddress === "string") throw new Error("fixture could not start its local model");
    const projectPath = join(root, "project");
    await mkdir(projectPath);
    service = new HostService(config, new WorkerAgentDriver(config.agentDir));
    await service.init();
    const provider = await service.providers.create({
      name: "Local fixture", vendorKey: "local-direct-wss", type: "openai_compatible",
      protocol: "openai-completions", authKind: "none",
      baseUrl: `http://127.0.0.1:${modelAddress.port}/v1`,
      models: [{ id: modelID, displayName: "Local fixture", contextWindow: 32_768, maxTokens: 1_024,
        thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }]
    });
    const pairing = await service.createPairingToken();
    const device = await service.tokens.pair(pairing.token, "real-ios-direct-wss");
    if (!device.deviceToken.startsWith("pdt2.")) throw new Error("fixture did not issue a pdt2 device token");

    const registry = new SocketDeviceRegistry(service);
    loopback = await startWebSocketServer(service, 0, registry);
    direct = await startDirectWebSocketServer(service, config.direct, registry);

    const shutdown = () => {
      void cleanup().catch((error: unknown) => {
        console.error("direct iOS fixture cleanup failed", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);

    process.stdout.write(`${JSON.stringify({
      hostId: service.hostId,
      directPort: direct.port,
      certificateSha256: direct.trust.certificateSha256,
      deviceToken: device.deviceToken,
      projectPath,
      providerID: provider.id,
      modelID,
      upstreamFailurePath
    })}\n`);
  } catch (error) {
    await cleanup();
    throw error;
  }
}

try {
  await run();
} catch (error) {
  console.error("direct iOS fixture failed", error);
  process.exitCode = 1;
}
