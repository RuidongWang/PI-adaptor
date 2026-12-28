import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { DirectConfig } from "../config.js";
import { HostError, asHostError } from "../errors.js";
import { validateParams, validRequestId } from "./contract.js";
import { loadDirectTlsIdentity, type DirectTlsIdentity } from "../security/direct-tls.js";
import { HISTORY_TEXT_CHUNK_BYTES, HostService, SUBSCRIPTION_BYTE_LIMIT, SUBSCRIPTION_EVENT_LIMIT } from "./host-service.js";
import { MAX_IMAGE_BYTES, MAX_READ_CHUNK_BYTES } from "../media/blob-store.js";
import type { Cursor, HostEvent } from "../events/journal.js";

const RACP_PATH = "/v1/racp/ws";
// Keep one bounded lane for media in addition to each subscription's ACK window.
const SOCKET_BYTE_LIMIT = SUBSCRIPTION_BYTE_LIMIT + 4 * Math.ceil(MAX_READ_CHUNK_BYTES * 4 / 3) + 64 * 1024;
const encodedEvents = new WeakMap<HostEvent, { text: string; bytes: number }>();
function encodeEvent(event: HostEvent) {
  let frame = encodedEvents.get(event);
  if (!frame) {
    const text = JSON.stringify({ jsonrpc: "2.0", method: "events/event", params: { event } });
    frame = { text, bytes: Buffer.byteLength(text) };
    encodedEvents.set(event, frame);
  }
  return frame;
}

const V2_PROTOCOL = "pi-racp.v2.jsonrpc";
type RacpProtocol = typeof V2_PROTOCOL;
type ListenerKind = "loopback" | "direct";
type DirectHandshake = { stage: "initialize" | "initialized" | "ready" };

type RequestFrame = {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: unknown;
};

type RegistryEntry = {
  identity: string;
  socket: WebSocket;
  deviceId: string;
  listener: ListenerKind;
  credentialHash: string;
  subscriptions: Map<string, { safe: Cursor; frames: Array<{ sequence: number; bytes: number }>; bytes: number }>;
};


/** One registry instance must be shared by both listeners of a HostService. */
export class SocketDeviceRegistry {
  private readonly bySocket = new Map<WebSocket, RegistryEntry>();
  private readonly byIdentity = new Map<string, RegistryEntry>();
  private readonly releasedSockets = new WeakSet<WebSocket>();

  constructor(private readonly service: HostService) {}

  authenticate(socket: WebSocket, deviceId: string, listener: ListenerKind, credentialHash: string): RegistryEntry | null {
    if (this.releasedSockets.has(socket)) return null;
    const existing = this.bySocket.get(socket);
    if (existing) {
      existing.deviceId = deviceId;
      existing.credentialHash = credentialHash;
      return existing;
    }
    const entry: RegistryEntry = {
      identity: randomUUID(),
      socket,
      deviceId,
      listener,
      credentialHash,
      subscriptions: new Map()
    };
    this.bySocket.set(socket, entry);
    this.byIdentity.set(entry.identity, entry);
    return entry;
  }

  addSubscription(socket: WebSocket, subscriptionId: string, safe: Cursor): void {
    const subscriptions = this.bySocket.get(socket)?.subscriptions;
    if (!subscriptions || subscriptions.size >= 8) {
      this.service.removeSubscription(subscriptionId);
      throw new HostError("RATE_LIMITED", "too many subscriptions");
    }
    subscriptions.set(subscriptionId, { safe, frames: [], bytes: 0 });
  }

  sendEvent(socket: WebSocket, id: string, event: HostEvent): boolean {
    const window = this.bySocket.get(socket)?.subscriptions.get(id);
    if (!window || socket.readyState !== socket.OPEN) return false;
    const { text, bytes } = encodeEvent(event);
    if (socket.bufferedAmount + bytes > SOCKET_BYTE_LIMIT || window.bytes + bytes > SUBSCRIPTION_BYTE_LIMIT || window.frames.length >= SUBSCRIPTION_EVENT_LIMIT) return false;
    socket.send(text);
    if (event.sequence !== undefined) {
      window.frames.push({ sequence: event.sequence, bytes });
      window.bytes += bytes;
    }
    return true;
  }

  acknowledge(socket: WebSocket, id: string, sequence: unknown, epoch?: unknown): void {
    const window = this.bySocket.get(socket)?.subscriptions.get(id);
    if (!window || (epoch !== undefined && epoch !== window.safe.epoch)) {
      throw new HostError("CURSOR_EXPIRED", "subscription is no longer active");
    }
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) throw new HostError("INVALID_ARGUMENT", "invalid ACK sequence");
    if (sequence <= window.safe.sequence) return;
    const index = window.frames.findIndex(frame => frame.sequence === sequence);
    if (index < 0) throw new HostError("INVALID_ARGUMENT", "ACK does not refer to a delivered event");
    for (const frame of window.frames.splice(0, index + 1)) window.bytes -= frame.bytes;
    window.safe = { epoch: window.safe.epoch, sequence };
  }

  closeSlowSubscription(socket: WebSocket, id: string): void {
    const lastSafeCursor = this.bySocket.get(socket)?.subscriptions.get(id)?.safe;
    if (!this.removeSubscription(socket, id)) return;
    send(socket, { jsonrpc: "2.0", method: "events/closed", params: { subscriptionId: id, code: "CLIENT_TOO_SLOW", message: "refresh subscription", lastSafeCursor } });
  }

  removeSubscription(socket: WebSocket, subscriptionId: string): boolean {
    const removed = this.bySocket.get(socket)?.subscriptions.delete(subscriptionId) ?? false;
    if (removed) this.service.removeSubscription(subscriptionId);
    return removed;
  }

  release(socket: WebSocket): void {
    this.releasedSockets.add(socket);
    const entry = this.bySocket.get(socket);
    if (!entry) return;
    // Identity comparison makes a delayed close harmless if an entry was replaced.
    this.bySocket.delete(socket);
    if (this.byIdentity.get(entry.identity) === entry) this.byIdentity.delete(entry.identity);
    for (const id of entry.subscriptions.keys()) this.service.removeSubscription(id);
    entry.subscriptions.clear();
  }

  private closeEntry(entry: RegistryEntry): void {
    for (const subscriptionId of entry.subscriptions.keys()) {
      send(entry.socket, {
        jsonrpc: "2.0",
        method: "events/closed",
        params: { subscriptionId, code: "UNAUTHORIZED", message: "device revoked" }
      });
    }
    // Remove business state before initiating close so peer-observed closure can
    // never expose stale subscriptions. A delayed close is a no-op by identity.
    this.release(entry.socket);
    entry.socket.close(1008, "device revoked");
  }

  closeDevice(deviceId: string): void {
    for (const entry of [...this.bySocket.values()]) {
      if (entry.deviceId === deviceId) this.closeEntry(entry);
    }
  }

  closeCredential(deviceId: string, credentialHash: string): void {
    for (const entry of [...this.bySocket.values()]) {
      if (entry.deviceId === deviceId && entry.credentialHash === credentialHash) this.closeEntry(entry);
    }
  }
}

function tokenFrom(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length);
}

function credentialHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function send(socket: WebSocket, value: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  const frame = JSON.stringify(value);
  if (socket.bufferedAmount + Buffer.byteLength(frame) > SOCKET_BYTE_LIMIT) {
    socket.close(1013, "client too slow");
    return;
  }
  socket.send(frame);
}

export type RunningHostServer = {
  port: number;
  close(): Promise<void>;
};

export type DirectTrustMetadata = {
  certificateSha256: string;
  notBefore: string;
  notAfter: string;
};

export type RunningDirectServer = RunningHostServer & {
  trust: DirectTrustMetadata;
};

export async function startWebSocketServer(
  service: HostService,
  port: number,
  registry = new SocketDeviceRegistry(service)
): Promise<RunningHostServer> {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port,
    maxPayload: 1024 * 1024,
    verifyClient: (info, done) => {
      if (info.req.url === RACP_PATH) {
        done(true);
        return;
      }
      done(false, 404, "Not Found");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const sockets = new Set<WebSocket>();
  server.on("connection", (socket, request) => {
    if (sockets.size >= 64) { socket.terminate(); return; }
    sockets.add(socket);
    attachConnection(service, registry, socket, request, "loopback", undefined, { count: 240, windowMs: 10_000 });
    socket.on("close", () => sockets.delete(socket));
  });
  return {
    port: (server.address() as { port: number }).port,
    async close() {
      for (const socket of sockets) socket.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function httpErrorBody(code: string, reason?: string, retryAfterMs?: number): string {
  return JSON.stringify({
    code,
    requestId: `req_${randomUUID()}`,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(reason === undefined ? {} : { reason })
  });
}

function respondHttp(
  response: ServerResponse,
  status: number,
  code: string,
  reason?: string,
  retryAfterMs?: number,
  onComplete?: () => void
): void {
  const body = httpErrorBody(code, reason, retryAfterMs);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    Connection: "close"
  });
  // Release the HTTP request's admission slot before the client can read the reply.
  onComplete?.();
  response.end(body);
}

function rejectUpgrade(
  socket: Duplex,
  status: number,
  code: string,
  reason?: string,
  retryAfterMs?: number,
  onComplete?: () => void
): void {
  if (socket.destroyed || !socket.writable) {
    onComplete?.();
    socket.destroy();
    return;
  }
  const body = httpErrorBody(code, reason, retryAfterMs);
  const response = [
    `HTTP/1.1 ${status} ${code}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body
  ].join("\r\n");
  onComplete?.();
  socket.end(response);
}

function validWebSocketKey(value: string | undefined): boolean {
  if (!value || !/^[A-Za-z0-9+/]{22}==$/.test(value)) return false;
  return Buffer.from(value, "base64").length === 16;
}

function requestedProtocol(request: IncomingMessage): RacpProtocol | null {
  const raw = request.headers["sec-websocket-protocol"];
  if (!raw) return null;
  const values = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (values.length !== 1) return null;
  return values[0] === V2_PROTOCOL ? values[0] : null;
}

function trustFrom(identity: DirectTlsIdentity): DirectTrustMetadata {
  return {
    certificateSha256: identity.certificateSha256,
    notBefore: identity.notBefore,
    notAfter: identity.notAfter
  };
}

type FixedWindow = { startedAt: number; count: number };
type RateLimit = { count: number; windowMs: number };

function consumeFixedWindow(window: FixedWindow, limit: RateLimit, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
  if (now - window.startedAt >= limit.windowMs) {
    window.startedAt = now;
    window.count = 0;
  }
  window.count++;
  const retryAfterMs = Math.max(1, window.startedAt + limit.windowMs - now);
  return { allowed: window.count <= limit.count, retryAfterMs };
}

export class DirectPreAuthRateLimiter {
  private readonly windows = new Map<string, FixedWindow>();

  constructor(private readonly limit: RateLimit, private readonly maxWindows = 1024) {
    if (!Number.isInteger(maxWindows) || maxWindows < 1) throw new Error("maxWindows must be positive");
  }

  get size(): number {
    return this.windows.size;
  }

  consume(remote: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    for (const [key, window] of this.windows) {
      if (now - window.startedAt >= this.limit.windowMs) this.windows.delete(key);
    }
    let window = this.windows.get(remote);
    if (window) {
      this.windows.delete(remote);
    } else {
      while (this.windows.size >= this.maxWindows) {
        const oldest = this.windows.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.windows.delete(oldest);
      }
      window = { startedAt: now, count: 0 };
    }
    this.windows.set(remote, window);
    return consumeFixedWindow(window, this.limit, now);
  }

  clear(): void {
    this.windows.clear();
  }
}

type MediaWindow = FixedWindow & { bytes: number; active: number };

type DirectConnectionState = {
  socket: Duplex;
  admitted: boolean;
  secure: boolean;
  upgraded: boolean;
  responded: boolean;
  timeout: NodeJS.Timeout | undefined;
};

function connectionKey(socket: Duplex): string {
  const remote = socket as Duplex & { remoteAddress?: string; remotePort?: number };
  return `${remote.remoteAddress ?? "unknown"}:${remote.remotePort ?? 0}`;
}

export async function startDirectWebSocketServer(
  service: HostService,
  config: DirectConfig,
  registry = new SocketDeviceRegistry(service)
): Promise<RunningDirectServer> {
  if (!config.enabled || !config.host) throw new Error("direct listener requires enabled config and an explicit host");
  const identity = await loadDirectTlsIdentity(config);
  const sockets = new Set<WebSocket>();
  const pending = new Map<string, DirectConnectionState>();
  const authenticatedRaw = new Map<string, Duplex>();
  const rateLimit = { count: config.messageRateCount, windowMs: config.messageRateWindowMs };
  const preAuthLimiter = new DirectPreAuthRateLimiter(rateLimit);
  const upgrades = new WeakMap<IncomingMessage, { protocol: RacpProtocol; deviceId: string }>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const clearTimer = (state: DirectConnectionState) => {
    if (state.timeout) clearTimeout(state.timeout);
    state.timeout = undefined;
  };
  const cleanupConnection = (key: string, state: DirectConnectionState, socket: Duplex) => {
    clearTimer(state);
    if (pending.get(key) === state) pending.delete(key);
    if (authenticatedRaw.get(key) === socket) authenticatedRaw.delete(key);
  };
  const reject = (socket: Duplex, status: number, code: string, reason?: string, retryAfterMs?: number) => {
    const key = connectionKey(socket);
    const state = pending.get(key);
    if (authenticatedRaw.has(key) || state?.upgraded || state?.responded) {
      if (state) cleanupConnection(key, state, socket);
      socket.destroy();
      return;
    }
    if (state) {
      state.responded = true;
      clearTimer(state);
    }
    rejectUpgrade(
      socket,
      status,
      code,
      reason,
      retryAfterMs,
      state ? () => cleanupConnection(key, state, socket) : undefined
    );
  };

  const httpsServer = createHttpsServer({
    cert: identity.certificatePem,
    key: identity.privateKeyPem
  }, (request, response) => {
    const key = connectionKey(request.socket);
    const state = pending.get(key);
    if (state) {
      state.responded = true;
      clearTimer(state);
    }
    const onComplete = state ? () => cleanupConnection(key, state, request.socket) : undefined;
    if (request.url !== RACP_PATH) {
      respondHttp(response, 404, "NOT_FOUND", undefined, undefined, onComplete);
    } else {
      respondHttp(response, 426, "UPGRADE_REQUIRED", undefined, undefined, onComplete);
    }
  });
  httpsServer.on("connection", (socket) => {
    const key = connectionKey(socket);
    const admitted = authenticatedRaw.size + [...pending.values()].filter((state) => state.admitted).length < config.maxConnections;
    if (!admitted) {
      // The contract allows pre-101 TCP/TLS abortion. Do not let overflow sockets
      // allocate TLS or timer state beyond N while waiting for an Upgrade or T.
      socket.destroy();
      return;
    }
    const state: DirectConnectionState = { socket, admitted, secure: false, upgraded: false, responded: false, timeout: undefined };
    pending.set(key, state);
    state.timeout = setTimeout(() => {
      if (state.upgraded || state.responded || state.socket.destroyed) return;
      if (state.secure) {
        reject(state.socket, 429, "RATE_LIMITED", "authentication_timeout", 1000);
      } else {
        cleanupConnection(key, state, state.socket);
        state.socket.destroy();
      }
    }, config.unauthenticatedTimeoutMs);
    state.timeout.unref();
    socket.once("close", () => cleanupConnection(key, state, socket));
  });
  httpsServer.on("secureConnection", (socket) => {
    const key = connectionKey(socket);
    const state = pending.get(key);
    if (!state) {
      socket.destroy();
      return;
    }
    state.socket = socket;
    state.secure = true;
    socket.once("close", () => cleanupConnection(key, state, socket));
    // N is rejected by the explicit upgrade handler once an HTTP response is safe.
  });
  httpsServer.on("clientError", (_error, socket) => socket.destroy());
  wss.on("connection", (socket, request) => {
    const upgrade = upgrades.get(request);
    if (!upgrade) {
      socket.close(1008);
      return;
    }
    sockets.add(socket);
    const key = connectionKey(request.socket);
    socket.once("close", () => {
      if (authenticatedRaw.get(key) === request.socket) authenticatedRaw.delete(key);
    });
    registry.authenticate(socket, upgrade.deviceId, "direct", credentialHash(tokenFrom(request)!));
    attachConnection(service, registry, socket, request, "direct", upgrade.protocol, rateLimit);
    socket.on("close", () => sockets.delete(socket));
  });

  httpsServer.on("upgrade", (request, socket, head) => {
    void (async () => {
      try {
        if (request.url !== RACP_PATH) {
          reject(socket, 404, "NOT_FOUND");
          return;
        }
        const connection = request.headers.connection?.split(",").map((token) => token.trim().toLowerCase()) ?? [];
        if (
          request.method !== "GET" ||
          request.headers.upgrade?.toLowerCase() !== "websocket" ||
          !connection.includes("upgrade") ||
          request.headers["sec-websocket-version"] !== "13" ||
          !validWebSocketKey(request.headers["sec-websocket-key"])
        ) {
          reject(socket, 426, "UPGRADE_REQUIRED");
          return;
        }
        const protocol = requestedProtocol(request);
        if (!protocol) {
          reject(socket, 400, "PROTOCOL_MISMATCH");
          return;
        }
        const key = connectionKey(socket);
        const state = pending.get(key);
        if (!state?.admitted) {
          reject(socket, 429, "RATE_LIMITED", "connection_limit", 1000);
          return;
        }
        const remote = (socket as Duplex & { remoteAddress?: string }).remoteAddress ?? "unknown";
        const admission = preAuthLimiter.consume(remote);
        if (!admission.allowed) {
          reject(socket, 429, "RATE_LIMITED", "message_rate", admission.retryAfterMs);
          return;
        }
        const token = tokenFrom(request);
        if (!token || !token.startsWith("pdt2.") || token.length === 5 || /\s/.test(token)) {
          reject(socket, 401, "UNAUTHORIZED");
          return;
        }
        let device;
        try {
          device = await service.authenticateDevice(token);
        } catch (error) {
          if (error instanceof HostError && error.code === "UNAUTHORIZED") {
            reject(socket, 401, "UNAUTHORIZED");
          } else {
            reject(socket, 503, "INTERNAL");
          }
          return;
        }
        if (socket.destroyed || !socket.writable || state.responded) {
          socket.destroy();
          return;
        }
        state.upgraded = true;
        state.socket = socket;
        cleanupConnection(key, state, socket);
        authenticatedRaw.set(key, socket);
        upgrades.set(request, { protocol, deviceId: device.deviceId });
        wss.handleUpgrade(request, socket, head, (webSocket) => {
          wss.emit("connection", webSocket, request);
        });
      } catch {
        reject(socket, 503, "INTERNAL");
      }
    })();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      httpsServer.once("error", onError);
      httpsServer.listen(config.port, config.host, () => {
        httpsServer.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    for (const state of pending.values()) {
      clearTimer(state);
      state.socket.destroy();
    }
    wss.close();
    throw error;
  }
  const address = httpsServer.address();
  if (!address || typeof address === "string") throw new Error("direct listener did not expose a TCP port");
  let closePromise: Promise<void> | undefined;
  return {
    port: address.port,
    trust: trustFrom(identity),
    close() {
      closePromise ??= (async () => {
        for (const socket of sockets) socket.close();
        for (const state of pending.values()) {
          clearTimer(state);
          state.socket.destroy();
        }
        for (const socket of authenticatedRaw.values()) socket.destroy();
        pending.clear();
        authenticatedRaw.clear();
        preAuthLimiter.clear();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
      })();
      return closePromise;
    }
  };
}

function attachConnection(
  service: HostService,
  registry: SocketDeviceRegistry,
  socket: WebSocket,
  request: IncomingMessage,
  listener: ListenerKind,
  protocol?: RacpProtocol,
  rateLimit?: RateLimit
): void {
  socket.on("error", () => undefined);
  let awaitingPong = false;
  const heartbeat = setInterval(() => {
    if (awaitingPong || socket.readyState !== socket.OPEN) { socket.terminate(); return; }
    awaitingPong = true;
    socket.ping();
  }, 30_000);
  heartbeat.unref();
  socket.on("pong", () => { awaitingPong = false; });
  socket.on("close", () => { clearInterval(heartbeat); registry.release(socket); });
  const token = tokenFrom(request);
  const handshake = listener === "direct" ? { stage: "initialize" } as DirectHandshake : undefined;
  const window = rateLimit ? { startedAt: Date.now(), count: 0 } : undefined;
  const mediaWindow: MediaWindow = { startedAt: Date.now(), count: 0, bytes: 0, active: 0 };
  socket.on("message", (raw, isBinary) => {
    if (isBinary) {
      socket.close(1003, "text frames only");
      return;
    }
    const text = raw.toString();
    let frame: RequestFrame | undefined;
    try { frame = JSON.parse(text) as RequestFrame; } catch { /* handled as a parse error below */ }
    if (rateLimit && window) {
      const method = frame?.jsonrpc === "2.0" && (!handshake || handshake.stage === "ready") ? frame.method : undefined;
      const params = frame?.params as { textRange?: unknown; length?: unknown } | undefined;
      const isHistoryChunk = method === "approval/read" || (method === "session/history" && params?.textRange !== undefined);
      const isMedia = isHistoryChunk || method === "attachment/read" || method === "attachment/chunk";
      if (isMedia) {
        const now = Date.now();
        if (now - mediaWindow.startedAt >= rateLimit.windowMs) mediaWindow.bytes = 0;
        const budget = consumeFixedWindow(mediaWindow, { count: Math.max(384, rateLimit.count), windowMs: rateLimit.windowMs }, now);
        const length = params?.length ?? 262_144;
        let bytes = MAX_READ_CHUNK_BYTES;
        if (isHistoryChunk) bytes = HISTORY_TEXT_CHUNK_BYTES;
        else if (method === "attachment/chunk") bytes = Buffer.byteLength(text);
        else if (typeof length === "number" && Number.isSafeInteger(length) && length > 0) bytes = Math.min(length, MAX_READ_CHUNK_BYTES);
        if (!budget.allowed || mediaWindow.bytes + bytes > 4 * MAX_IMAGE_BYTES || mediaWindow.active >= 4) {
          send(socket, new HostError("RATE_LIMITED", "transfer budget exceeded", { retryAfterMs: budget.retryAfterMs }).toJSONRPC(frame?.id ?? null));
          return;
        }
        mediaWindow.bytes += bytes;
        mediaWindow.active++;
        void handleMessage(service, registry, socket, token, frame, listener, protocol, handshake).finally(() => { mediaWindow.active--; });
        return;
      }
      const rate = consumeFixedWindow(window, rateLimit);
      if (!rate.allowed) {
        const id = typeof frame?.id === "string" || typeof frame?.id === "number" ? frame.id : null;
        const response = new HostError("RATE_LIMITED", "rate limited", { retryAfterMs: rate.retryAfterMs }).toJSONRPC(id);
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(response), () => socket.close(1008, "rate limited"));
        return;
      }
    }
    void handleMessage(service, registry, socket, token, frame, listener, protocol, handshake);
  });
}

async function handleMessage(
  service: HostService,
  registry: SocketDeviceRegistry,
  socket: WebSocket,
  token: string | null,
  frame: RequestFrame | undefined,
  listener: ListenerKind,
  protocol?: RacpProtocol,
  handshake?: DirectHandshake
): Promise<void> {
  if (frame === undefined) {
    send(socket, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "parse error" }
    });
    return;
  }
  if (!frame || typeof frame !== "object" || Array.isArray(frame) || frame.jsonrpc !== "2.0" || typeof frame.method !== "string"
    || (frame.method !== "notifications/initialized" && !validRequestId(frame.id))) {
    send(socket, {
      jsonrpc: "2.0",
      id: validRequestId(frame?.id) ? frame.id : null,
      error: { code: -32600, message: "invalid request" }
    });
    return;
  }
  try {
    let auth = null;
    if (listener === "direct") {
      if (!token) throw new HostError("UNAUTHORIZED", "a device token is required");
      auth = { device: await service.authenticateDevice(token) };
      if (socket.readyState !== socket.OPEN) return;
      registry.authenticate(socket, auth.device.deviceId, "direct", credentialHash(token));
      if (frame.method === "connection/pair") {
        const response = new HostError("FORBIDDEN", "pairing is forbidden on the direct listener").toJSONRPC(frame.id ?? null);
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(response), () => {
            registry.release(socket);
            socket.close(1008);
          });
        } else {
          registry.release(socket);
        }
        return;
      }
      if (!handshake) throw new HostError("INTERNAL", "direct handshake state is missing");
      if (frame.method === "notifications/initialized") {
        if (handshake.stage !== "initialized" || frame.id !== undefined) {
          throw new HostError("PROTOCOL_MISMATCH", "notifications/initialized is invalid at this handshake stage");
        }
        validateParams(frame.method, frame.params);
        handshake.stage = "ready";
        return;
      }
      if (handshake.stage === "initialize") {
        const expected = "2.0.0";
        const actual = (frame.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        if (frame.method !== "connection/initialize" || actual !== expected) {
          throw new HostError("PROTOCOL_MISMATCH", "connection/initialize with a matching protocolVersion is required");
        }
      } else if (handshake.stage === "initialized") {
        throw new HostError("PROTOCOL_MISMATCH", "notifications/initialized is required before business requests");
      } else if (frame.method === "connection/initialize") {
        throw new HostError("PROTOCOL_MISMATCH", "connection/initialize is already complete");
      }
    } else if (frame.method === "connection/initialize") {
      auth = null;
    } else if (token && token.startsWith("pdt2.")) {
      auth = { device: await service.authenticateDevice(token) };
      if (socket.readyState !== socket.OPEN) return;
      registry.authenticate(socket, auth.device.deviceId, "loopback", credentialHash(token));
    } else if (!token || !token.startsWith("ppt2.")) {
      throw new HostError("UNAUTHORIZED", "a device or pairing token is required");
    }
    if (listener === "loopback" && frame.method === "notifications/initialized") {
      if (frame.id !== undefined && frame.id !== null) {
        throw new HostError("PROTOCOL_MISMATCH", "notifications/initialized must not carry an id");
      }
      validateParams(frame.method, frame.params);
      return;
    }
    if (auth || frame.method === "connection/initialize" || frame.method === "connection/pair") {
      validateParams(frame.method, frame.params);
    }
    let rotatedCredential: { deviceId: string; credentialHash: string } | undefined;
    const result = await service.handle(
      frame.method,
      frame.params,
      auth,
      listener === "loopback" && frame.method === "connection/pair" && token?.startsWith("ppt2.") ? token : undefined,
      {
        acknowledge: (id, sequence, epoch) => registry.acknowledge(socket, id, sequence, epoch),
        rotationConfirmed: (deviceId, previousCredentialHash) => {
          rotatedCredential = { deviceId, credentialHash: previousCredentialHash };
        }
      }
    );
    if (listener === "direct" && frame.method === "connection/initialize" && handshake?.stage === "initialize") {
      handshake.stage = "initialized";
    }
    let closeRevokedSockets = false;
    if (frame.method === "connection/revoke" && result && typeof result === "object") {
      const revoked = (result as { revoked?: boolean }).revoked;
      const targetDevice = (frame.params as { deviceId?: string } | undefined)?.deviceId;
      closeRevokedSockets = revoked === true && typeof targetDevice === "string";
    }
    if (frame.method === "events/subscribe" && result && typeof result === "object") {
      const subscription = result as { subscriptionId: string; starting: Cursor; replay?: HostEvent[] };
      if (socket.readyState !== socket.OPEN) {
        service.removeSubscription(subscription.subscriptionId);
        return;
      }
      const id = subscription.subscriptionId;
      const after = (frame.params as { after?: Cursor } | undefined)?.after;
      registry.addSubscription(socket, id, after ?? subscription.starting);
      // setSubscriptionSink drains any synchronous handoff backlog. Validate it
      // together with the replay before sending a success or any event frame.
      const staged: HostEvent[] = [];
      let bytes = 0;
      let subscribed = false;
      const deliver = (event: HostEvent) => {
        if (subscribed) {
          if (!registry.sendEvent(socket, id, event)) registry.closeSlowSubscription(socket, id);
          return;
        }
        bytes += encodeEvent(event).bytes;
        if (bytes > SUBSCRIPTION_BYTE_LIMIT || staged.length >= SUBSCRIPTION_EVENT_LIMIT) {
          throw new HostError("CLIENT_TOO_SLOW", "replay exceeds delivery window; refresh snapshot");
        }
        staged.push(event);
      };
      try {
        for (const event of subscription.replay ?? []) deliver(event);
        delete subscription.replay;
        service.setSubscriptionSink(id, deliver);
        send(socket, { jsonrpc: "2.0", id: frame.id, result });
        subscribed = true;
        for (const event of staged) {
          if (!registry.sendEvent(socket, id, event)) { registry.closeSlowSubscription(socket, id); break; }
        }
        staged.length = 0;
        return;
      } catch (error) { registry.removeSubscription(socket, id); throw error; }
    }
    if (frame.method === "events/unsubscribe") {
      const id = (frame.params as { subscriptionId?: unknown } | undefined)?.subscriptionId;
      if (typeof id === "string") registry.removeSubscription(socket, id);
    }
    const response = { jsonrpc: "2.0", id: frame.id, result };
    if (closeRevokedSockets || rotatedCredential) {
      const closeSockets = () => {
        if (closeRevokedSockets) {
          registry.closeDevice((frame.params as { deviceId: string }).deviceId);
        }
        if (rotatedCredential) {
          registry.closeCredential(rotatedCredential.deviceId, rotatedCredential.credentialHash);
        }
      };
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(response), closeSockets);
      } else {
        closeSockets();
      }
    } else {
      send(socket, response);
    }
  } catch (error) {
    const hostError = asHostError(error);
    const response = hostError.toJSONRPC(frame.id ?? null);
    if (hostError.code === "UNAUTHORIZED") {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(response), () => {
          registry.release(socket);
          socket.close(1008, "device revoked");
        });
      } else {
        registry.release(socket);
      }
      return;
    }
    send(socket, response);
  }
}
