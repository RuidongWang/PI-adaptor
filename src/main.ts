import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { ensureHostDirectories, loadHostConfig } from "./config.js";
import { DeterministicAgentDriver } from "./agent/driver.js";
import { WorkerAgentDriver } from "./agent/worker-driver.js";
import { applyProviderSeed, loadProviderSeed } from "./providers/seed.js";
import { directTrustLine, invalidateDirectTrustFile, pairingTokenLine, readyLine, removeDirectTrustFile, removeStaleDirectTrustFile, writeDirectTrustFile, type DirectTrustOutput } from "./bootstrap-output.js";
import { DirectTlsError } from "./security/direct-tls.js";
import { HostService } from "./server/host-service.js";
import { claimHostInstance, requestPairingFromHost, startPairingAdmin } from "./server/host-instance.js";
import { SocketDeviceRegistry, startDirectWebSocketServer, startWebSocketServer, type RunningDirectServer } from "./server/ws.js";
import { createHostLogger } from "./util/logger.js";

async function currentBootstrapAttempt(home: string): Promise<string | null> {
  try {
    const state = JSON.parse(await readFile(join(home, ".bootstrap", "state.json"), "utf8")) as {
      attemptId?: unknown;
      status?: unknown;
    };
    return state.status === "running" && typeof state.attemptId === "string" && state.attemptId.length > 0
      ? state.attemptId
      : null;
  } catch {
    return null;
  }
}

const config = loadHostConfig(process.argv.slice(2));
await ensureHostDirectories(config);
const logger = createHostLogger(config.logsDir);
process.on("uncaughtException", (error) => {
  logger.logSync("error", "main", "Uncaught exception in host process", {
    code: "UNCAUGHT_EXCEPTION",
    details: { error }
  });
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.logSync("error", "main", "Unhandled promise rejection in host process", {
    code: "UNHANDLED_REJECTION",
    details: { error: reason instanceof Error ? reason : String(reason) }
  });
});
const instanceLock = claimHostInstance(config.dataDir);
if (!instanceLock) {
  if (config.pair) {
    try {
      const reply = await requestPairingFromHost(config.dataDir);
      await new Promise<void>((resolve, reject) => process.stdout.write(reply, (error) => error ? reject(error) : resolve()));
      process.exit(0);
    } catch {
      process.stderr.write("PI-adaptor already owns this data directory. Pairing is temporarily unavailable for this instance.\n");
    }
  } else {
    process.stderr.write("PI-adaptor already owns this data directory.\n");
  }
  process.exit(1);
}
const bootstrapAttemptId = await currentBootstrapAttempt(config.home);
if (bootstrapAttemptId) {
  await removeStaleDirectTrustFile(config.home, bootstrapAttemptId).catch(() => undefined);
  // A new process never inherits stdout trust from its previous run, even when
  // the attemptId is unchanged. Fresh metadata is rebuilt only after direct starts.
  await removeDirectTrustFile(config.home, bootstrapAttemptId).catch(() => undefined);
} else {
  await invalidateDirectTrustFile(config.home).catch(() => undefined);
}
// Record the running pid under the isolated run dir so a systemd unit or an
// operator can find this instance without touching any other host's state.
await writeFile(join(config.runDir, "host.pid"), `${process.pid}\n`, { mode: 0o600 }).catch(() => undefined);
const useDeterministic = process.env.PI_ADAPTOR_DETERMINISTIC === "1";
const driver = useDeterministic
  ? new DeterministicAgentDriver()
  : new WorkerAgentDriver(config.agentDir, logger);
const service = new HostService(config, driver, {}, logger);
const { removedLegacySecrets } = await service.init();
// Provider keys are no longer persisted; announce the one-time cleanup by count
// only (never names or contents) so an operator can confirm the migration ran.
if (removedLegacySecrets > 0) {
  process.stdout.write(`PI_HOST_PROVIDER_SECRETS_REMOVED ${JSON.stringify({ count: removedLegacySecrets })}\n`);
}
// Seed providers from a key file (test/bootstrap), if configured. Runs before
// the server accepts connections so a session can bind immediately. Errors are
// fatal: a misconfigured seed file must fail loudly, not silently skip.
if (config.providerSeedFile) {
  const entries = await loadProviderSeed(config.providerSeedFile);
  const seeded = await applyProviderSeed(service.providers, entries);
  process.stdout.write(`PI_HOST_PROVIDER_SEED ${JSON.stringify({ file: config.providerSeedFile, ...seeded })}\n`);
}
// Reclaim expired uploads and unreferenced blobs on startup and hourly.
service.startMaintenance();
const registry = new SocketDeviceRegistry(service);
const server = await startWebSocketServer(service, config.port, registry);
let directServer: RunningDirectServer | undefined;
if (config.direct.enabled) {
  try {
    directServer = await startDirectWebSocketServer(service, config.direct, registry);
  } catch (error) {
    if (bootstrapAttemptId) await removeDirectTrustFile(config.home, bootstrapAttemptId).catch(() => undefined);
    else await invalidateDirectTrustFile(config.home).catch(() => undefined);
    const reason = error instanceof DirectTlsError ? "certificate_invalid" : "listener_unavailable";
    logger.error("main", "Direct listener failed to start", {
      code: "DIRECT_UNAVAILABLE",
      details: { reason }
    });
    process.stderr.write(`PI_HOST_DIRECT_ERROR ${JSON.stringify({ code: "DIRECT_UNAVAILABLE", reason })}\n`);
  }
}
if (directServer) {
  if (bootstrapAttemptId) {
    const trust: DirectTrustOutput = {
      schemaVersion: 1,
      attemptId: bootstrapAttemptId,
      hostId: service.hostId,
      ...directServer.trust
    };
    try {
      await writeDirectTrustFile(config.home, trust);
      process.stdout.write(directTrustLine(trust));
    } catch {
      await removeDirectTrustFile(config.home, bootstrapAttemptId).catch(() => undefined);
      process.stderr.write(`PI_HOST_DIRECT_ERROR ${JSON.stringify({ code: "DIRECT_UNAVAILABLE", reason: "trust_output_failed" })}\n`);
    }
  }
}
let stopping = false;
const pairingTtlSeconds = Math.round(config.pairingLifetimeMs / 1000);
async function issuePairing(): Promise<string> {
  if (stopping) throw new Error("Host is shutting down");
  const pairing = await service.createPairingToken(pairingTtlSeconds);
  return pairingTokenLine({
    token: pairing.token,
    expiresAt: pairing.expiresAt,
    port: server.port
  });
}
const admin = await startPairingAdmin(config.dataDir, issuePairing);
if (config.pair) process.stdout.write(await issuePairing());
const fingerprint = createHash("sha256").update(`${service.hostId}:${server.port}`).digest("hex").slice(0, 16);
process.stdout.write(readyLine({
  version: config.hostVersion,
  hostId: service.hostId,
  port: server.port,
  fingerprint
}));

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const adminClosed = new Promise<void>((resolve) => admin.close(() => resolve()));
  await Promise.all([service.shutdown(), server.close(), directServer?.close(), adminClosed]);
  if (bootstrapAttemptId) await removeDirectTrustFile(config.home, bootstrapAttemptId).catch(() => undefined);
  else await invalidateDirectTrustFile(config.home).catch(() => undefined);
  instanceLock!.close();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
