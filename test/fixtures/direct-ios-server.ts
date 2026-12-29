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
  const designScenario = process.env.DIRECT_IOS_SCENARIO === "workspace-bot-design";
  const botModels = process.env.DIRECT_IOS_SCENARIO === "workspace-bot-models";
  const requestCountPath = designScenario || botModels ? join(root, "model-request-count") : undefined;
  // The tool must never actually run. Editing the goal should retire its approval,
  // restart planning, and reach the final review on the same turn.
  const pass = JSON.stringify({ checks: [{ pass: true, evidence: "Read B" }] });
  // The two providers intentionally share a model ID. Validate the actual HTTP destination,
  // Authorization header and request model independently of the adaptor's response metadata.
  const routedCalls = [
    ["second", modelID, "Private on second"], ["second", "local-qa-model", "Group on QA"],
    ["first", modelID, "Private on first"], ["first", modelID, "Group follows default"],
    ["second", modelID, "Plan"], ["second", modelID, "B"],
    ["second", "local-qa-model", pass], ["first", modelID, pass]
  ] as const;
  const persistentScript = botModels ? routedCalls.map(call => call[2]) : designScenario ? [
    "输出时需要注意什么？", "我会保留来源，并标出待核实项。",
    JSON.stringify({ name: "访谈编辑", prompt: "将访谈记录整理成简报。", skill: "保留来源，标出待核实项。" }),
    "会标注报告期，并且只用你给的财报。",
    JSON.stringify({ name: "财报专员", prompt: "核对报告期和现金流。", skill: "标明出处，信息不全则说明缺口。" })
  ] : process.env.DIRECT_IOS_SCENARIO === "workspace-dispatch" ? [
    // Direct assignment fails the first literal check, then the same writer repairs it.
    "Produce B", "A", "B",
    JSON.stringify({ plan: "Delegate B", writers: [{ botId: "dev", task: "Write B" }], testerId: "qa", reviewerId: "review" }),
    "B", pass, pass,
    // The human returns the draft. Keep the assignment and collect fresh evidence.
    "B revised", pass, pass
  ] : process.env.DIRECT_IOS_SCENARIO === "workspace" ? [
    "private reply", "group reply", "Plan", "A", pass, "B", pass, pass
  ] : process.env.DIRECT_IOS_SCENARIO === "decision" ? [
    JSON.stringify({ steps: ["ask which dataset"], criteria: ["verify B"], difficulty: "high" }),
    JSON.stringify({ persistent: { action: "needs_input", reason: "请选择：A. 使用原件；B. 单独验证。" } }),
    "B verified",
    JSON.stringify({ action: "completed", reason: "B verified" })
  ] : process.env.DIRECT_IOS_SCENARIO === "persistent" ? [
    JSON.stringify({ steps: ["wait for build"], criteria: ["include B"], difficulty: "high" }),
    { name: "wait_for_event", arguments: JSON.stringify({ event: "build", timeoutSeconds: 30 }) },
    JSON.stringify({ steps: ["write C"], criteria: ["include C"], difficulty: "high" }),
    "C",
    JSON.stringify({ action: "completed", reason: "The new acceptance criteria passed" })
  ] : undefined;
  let modelRequests = 0;
  const modelServer = (destination: "first" | "second") => createModelServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const part of request) if (requestCountPath) body.push(part);
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const reply = persistentScript?.[modelRequests];
    modelRequests++;
    if (requestCountPath) await writeFile(requestCountPath, String(modelRequests));
    const expected = botModels ? routedCalls[modelRequests - 1] : undefined;
    if (botModels) {
      const input = Buffer.concat(body).toString("utf8");
      let selected: unknown, effort: unknown;
      try { ({ model: selected, reasoning_effort: effort } = JSON.parse(input)); } catch { /* reject malformed requests below */ }
      if (!expected || destination !== expected[0] || selected !== expected[1] ||
          effort !== (selected === "local-qa-model" ? "max" : undefined) ||
          request.headers.authorization !== `Bearer fixture-runtime-${destination}` || input.includes("fixture-runtime-")) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Wrong PI Bot provider, model or credential" } }));
        return;
      }
    }
    if (designScenario) {
      const input = Buffer.concat(body).toString("utf8");
      const firstTurn = input.indexOf("访谈记录整理成简报");
      const clarification = input.indexOf("输出时需要注意什么");
      const secondTurn = input.indexOf("保留来源并标注待核实项");
      if ((modelRequests === 3 || modelRequests === 5) && !(firstTurn >= 0 && firstTurn < clarification && clarification < secondTurn) ||
          (modelRequests === 5 && !input.includes("财报里的现金流"))) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Missing chronological turns in the design request" } }));
        return;
      }
    }
    if (persistentScript ? !reply : modelRequests > 1) {
      await writeFile(upstreamFailurePath, "401");
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Forced local upstream failure" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const writeChunk = (delta: object, finishReason: string | null) => response.write(`data: ${JSON.stringify({
      id: "local-fixture", object: "chat.completion.chunk", created: 1, model: expected?.[1] ?? modelID,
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
      created: 1, model: expected?.[1] ?? modelID, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const model = modelServer("first");
  const secondModel = botModels ? modelServer("second") : undefined;
  let service: HostService | undefined;
  let loopback: RunningHostServer | undefined;
  let direct: RunningDirectServer | undefined;
  let cleanupPromise: Promise<void> | undefined;

  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      const stopModels = [model, secondModel].map(server => server?.listening ? new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      }) : undefined);
      const results = await Promise.allSettled([direct?.close(), loopback?.close(), service?.shutdown(), ...stopModels]);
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

    const listen = async (server: typeof model) => {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture could not start its local model");
      return `http://127.0.0.1:${address.port}/v1`;
    };
    const projectPath = join(root, "project");
    await mkdir(projectPath);
    service = new HostService(config, new WorkerAgentDriver(config.agentDir));
    await service.init();
    const sharedModel = { id: modelID, displayName: "Local fixture", contextWindow: 32_768, maxTokens: 1_024,
      thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false };
    const provider = await service.providers.create({
      name: "Local fixture", vendorKey: "local-direct-wss", type: "openai_compatible",
      protocol: "openai-completions", baseUrl: await listen(model), models: [sharedModel],
      ...(botModels ? { authKind: "api_key", apiKey: "discard-at-creation-first" } : { authKind: "none" })
    });
    if (secondModel) await service.providers.create({
      name: "Second fixture", vendorKey: "local-direct-wss-second", type: "openai_compatible",
      protocol: "openai-completions", baseUrl: await listen(secondModel),
      authKind: "api_key", apiKey: "discard-at-creation-second",
      models: [sharedModel, { ...sharedModel, id: "local-qa-model", displayName: "QA fixture", thinkingLevels: ["high", "max"] }]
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
      upstreamFailurePath,
      requestCountPath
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
