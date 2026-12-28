import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import type { IncomingHttpHeaders } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import {
  discoverProviderModels,
  PROVIDER_DISCOVERY_MAX_BYTES,
  PROVIDER_DISCOVERY_MAX_MODELS,
  ProviderDiscoveryError,
  type ProviderDiscoveryConnectOptions,
  type ProviderDiscoveryConnection,
  type ProviderDiscoveryConnector,
  type ProviderDiscoveryLookup,
  type ProviderDiscoveryRequest,
  type ProviderDiscoveryResponse,
  type ProviderDiscoveryTestOnly
} from "../src/providers/discovery.js";

const DEFAULT_BODY = JSON.stringify({ data: [{ id: "model-b" }, { id: "model-a" }] });

type HarnessOptions = {
  addresses?: string[];
  remoteAddress?: string;
  tcpRemoteAddress?: string;
  body?: Buffer | string;
  statusCode?: number;
  headers?: IncomingHttpHeaders;
  allowPrivateHosts?: string[];
  lookupError?: unknown;
  connectError?: unknown;
};

function makeResponse(options: HarnessOptions = {}): ProviderDiscoveryResponse {
  const body = options.body ?? DEFAULT_BODY;
  return {
    statusCode: options.statusCode ?? 200,
    headers: options.headers ?? {},
    body: Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)]),
    close: vi.fn()
  };
}

function makeHarness(options: HarnessOptions = {}) {
  const requests: ProviderDiscoveryRequest[] = [];
  const connectOptions: ProviderDiscoveryConnectOptions[] = [];
  const connections: ProviderDiscoveryConnection[] = [];
  const responses: ProviderDiscoveryResponse[] = [];
  const lookup: ProviderDiscoveryLookup = vi.fn(async () => {
    if (options.lookupError) throw options.lookupError;
    return (options.addresses ?? ["8.8.8.8"]).map((address) => ({ address }));
  });
  const connect: ProviderDiscoveryConnector = vi.fn(async (connectOption, validateRemoteAddress) => {
    connectOptions.push(connectOption);
    if (options.connectError) throw options.connectError;
    validateRemoteAddress(options.tcpRemoteAddress ?? options.remoteAddress ?? connectOption.address);
    const response = makeResponse(options);
    responses.push(response);
    const connection: ProviderDiscoveryConnection = {
      remoteAddress: options.remoteAddress ?? connectOption.address,
      request: vi.fn(async (request) => {
        requests.push(request);
        return response;
      }),
      close: vi.fn()
    };
    connections.push(connection);
    return connection;
  });
  const testOnly: ProviderDiscoveryTestOnly = {
    lookup,
    connect,
    ...(options.allowPrivateHosts ? { allowPrivateHosts: options.allowPrivateHosts } : {})
  };
  return { testOnly, lookup, connect, requests, connectOptions, connections, responses };
}

function discover(
  harness: ReturnType<typeof makeHarness>,
  baseUrl = "https://provider.unit/v1",
  apiKey?: string,
  protocol?: string
) {
  return discoverProviderModels(
    {
      baseUrl,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(protocol === undefined ? {} : { protocol })
    },
    { testOnly: harness.testOnly }
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("provider model discovery URL policy", () => {
  it("normalizes supported public and loopback URLs without implicit credentials", async () => {
    for (const [path, expectedPath] of [
      ["", "/models"],
      ["/v1", "/v1/models"],
      ["/v1/", "/v1/models"],
      ["/v1////", "/v1/models"],
      ["/v1/chat/completions", "/v1/models"],
      ["/v1/chat/completions/", "/v1/models"],
      ["/v1/chat/completions///", "/v1/models"],
      ["/v1/responses", "/v1/models"],
      ["/v1/messages", "/v1/models"],
      ["/v1/models", "/v1/models"],
      ["/v1/models/", "/v1/models"]
    ] as const) {
      const baseUrl = `https://provider.unit${path}`;
      const harness = makeHarness();
      await expect.soft(discover(harness, baseUrl), baseUrl).resolves.toMatchObject({ models: expect.any(Array) });
      expect.soft(harness.connect, baseUrl).toHaveBeenCalledTimes(1);
      expect.soft(harness.requests, baseUrl).toHaveLength(1);
      expect.soft(harness.requests[0]?.path, baseUrl).toBe(expectedPath);
      expect.soft(harness.requests[0]?.headers, baseUrl).not.toHaveProperty("Authorization");
    }

    for (const baseUrl of [
      "https://localhost/v1", "https://foo.localhost/v1", "http://localhost:8080/v1", "http://127.0.0.1:8080/v1"
    ]) {
      const harness = makeHarness({ addresses: ["127.0.0.1"] });
      await expect.soft(discover(harness, baseUrl), baseUrl).resolves.toMatchObject({ models: expect.any(Array) });
      expect.soft(harness.connect, baseUrl).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects malformed URLs, unsafe hostnames and invalid temporary keys before connecting", async () => {
    async function rejectInput(baseUrl: string, reason: string, apiKey?: string, label = JSON.stringify(baseUrl)) {
      const harness = makeHarness();
      const endpointRejected = reason === "private_address";
      await expect.soft(discover(harness, baseUrl, apiKey), label).rejects.toMatchObject({
        code: endpointRejected ? "ENDPOINT_REJECTED" : "INVALID_ARGUMENT",
        numericCode: endpointRejected ? -32027 : -32004,
        data: expect.objectContaining({ reason })
      });
      expect.soft(harness.lookup, label).not.toHaveBeenCalled();
      expect.soft(harness.connect, label).not.toHaveBeenCalled();
    }

    for (const [baseUrl, reason] of [
      ["http://provider.unit/v1", "scheme"],
      ["https://user:pass@provider.unit/v1", "userinfo"],
      ["https://provider.unit/v1?key=value", "query"],
      ["https://provider.unit/v1?", "query"],
      ["https://provider.unit/v1#fragment", "fragment"],
      ["https://provider.unit/v1#", "fragment"],
      [" https://provider.unit/v1", "whitespace"],
      ["https://provider.unit/v 1", "whitespace"],
      ["https://provider.unit/v1\n", "whitespace"],
      ["https://provider.unit:0/v1", "port"],
      ["https://provider.unit:65536/v1", "invalid_url"]
    ] as const) {
      await rejectInput(baseUrl, reason);
    }

    for (const host of ["2130706433", "0177.0.0.1", "0x7f000001", "0x7f.0.0.1", "127.1", "0x08080808", "134744072"]) {
      await rejectInput("https://" + host + "/v1", "hostname");
    }
    for (const host of ["printer.local", "metadata.google.internal", "metadata.azure.internal"]) {
      await rejectInput("https://" + host + "/v1", "private_address");
    }
    const invalidKeys = { oversized: `sk-not-for-logs-${"x".repeat(16_400)}`, multiline: "bad\r\nInjected: yes" };
    for (const [label, key] of Object.entries(invalidKeys)) {
      await rejectInput("https://provider.unit/v1", "api_key", key, label);
    }
  });
});

describe("provider model discovery address policy and DNS pinning", () => {
  const blockedAddresses = {
    IPv4: [
      "0.0.0.0", "0.1.2.3", "100.64.0.1", "100.127.255.254", "100.100.100.200", "169.254.169.254",
      "172.16.0.1", "172.31.255.254", "192.0.0.1", "192.0.2.10", "192.31.196.1", "192.52.193.1", "192.88.99.1",
      "192.168.1.1", "192.175.48.1", "198.18.0.1", "198.19.255.254", "198.51.100.10", "203.0.113.10", "224.0.0.1",
      "239.255.255.255", "240.0.0.1", "255.255.255.255"
    ],
    IPv6: [
      "::", "::8.8.8.8", "::ffff:8.8.8.8", "::ffff:0:8.8.8.8", "64:ff9b::808:808", "64:ff9b:1::1", "100::1",
      "2001::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:30::1", "2001:db8::1", "2002::1", "fc00::1", "fdff::1",
      "fe80::1", "febf::1", "fec0::1", "ff02::1", "3fff::1", "5f00::1"
    ]
  };
  it("validates public, private, mixed and malformed DNS answers before connecting", async () => {
    for (const addresses of Object.values(blockedAddresses)) {
      for (const address of addresses) {
        const harness = makeHarness({ addresses: [address] });
        await expect.soft(discover(harness), address).rejects.toMatchObject({
          code: "ENDPOINT_REJECTED",
          numericCode: -32027,
          data: expect.objectContaining({ reason: "private_address" })
        });
        expect.soft(harness.connect, address).not.toHaveBeenCalled();
      }
    }

    for (const address of [
      "100.32.0.1", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.0.1.1", "192.0.3.1",
      "198.17.0.1", "198.20.0.1", "203.0.112.1", "2001:4860:4860::8888", "2606:4700:4700::1111"
    ]) {
      const harness = makeHarness({ addresses: [address] });
      await expect.soft(discover(harness), address).resolves.toMatchObject({ models: expect.any(Array) });
      expect.soft(harness.connect, address).toHaveBeenCalledTimes(1);
    }

    const harness = makeHarness({ addresses: ["8.8.8.8", "10.0.0.1"] });
    await expect.soft(discover(harness)).rejects.toMatchObject({ code: "ENDPOINT_REJECTED" });
    expect.soft(harness.connect).not.toHaveBeenCalled();

    for (const address of ["not-an-ip", "fe80::1%eth0", "127.1", "0x7f000001"]) {
      const harness = makeHarness({ addresses: [address] });
      await expect.soft(discover(harness), address).rejects.toMatchObject({ code: "ENDPOINT_REJECTED" });
      expect.soft(harness.connect, address).not.toHaveBeenCalled();
    }

    const failure = makeHarness({ lookupError: new Error("resolver secret detail") });
    await expect.soft(discover(failure)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      numericCode: -32029,
      message: "upstream DNS resolution failed",
      data: expect.objectContaining({ reason: "dns" })
    });
    const empty = makeHarness({ addresses: [] });
    await expect.soft(discover(empty)).rejects.toMatchObject({
      code: "ENDPOINT_REJECTED",
      data: expect.objectContaining({ reason: "dns" })
    });
  });

  it("applies private test and provider allowances only to explicitly eligible addresses", async () => {
    await checkScenarios(privateMock, configuredProvider, mappedAddresses);
  });

  async function privateMock() {
    const blocked = makeHarness({ addresses: ["10.0.0.1"] });
    await expect(discover(blocked)).rejects.toMatchObject({
      code: "ENDPOINT_REJECTED",
      numericCode: -32027,
      data: expect.objectContaining({ reason: "private_address" })
    });
    expect(blocked.connect).not.toHaveBeenCalled();

    const allowed = makeHarness({ addresses: ["10.0.0.1"], allowPrivateHosts: ["provider.unit"] });
    await expect(discover(allowed)).resolves.toMatchObject({ models: expect.any(Array) });
    expect(allowed.connect).toHaveBeenCalledTimes(1);
  }

  async function configuredProvider() {
    const origin = "http://models.internal:8080";
    const harness = makeHarness({ addresses: ["192.168.1.20"] });
    const options = { allowedHttpProviderOrigins: [origin], testOnly: harness.testOnly };
    await expect(discoverProviderModels({ baseUrl: `${origin}/v1`, apiKey: "fixture-key" }, options))
      .resolves.toMatchObject({ models: expect.any(Array) });
    expect(harness.connectOptions).toMatchObject([{ address: "192.168.1.20", port: 8080, scheme: "http" }]);
    expect(harness.requests).toMatchObject([{ path: "/v1/models", headers: { Authorization: "Bearer fixture-key" } }]);

    const moved = makeHarness({ addresses: ["192.168.1.20"], remoteAddress: "192.168.1.21" });
    await expect(discoverProviderModels({ baseUrl: `${origin}/v1`, apiKey: "fixture-key" }, { ...options, testOnly: moved.testOnly }))
      .rejects.toMatchObject({ code: "ENDPOINT_REJECTED", data: { reason: "public_address_changed" } });
    expect(moved.requests).toHaveLength(0);
  }

  async function mappedAddresses() {
    const harness = makeHarness({
      addresses: ["::ffff:127.0.0.1"],
      allowPrivateHosts: ["provider.unit"]
    });
    await expect(discover(harness)).rejects.toMatchObject({ code: "ENDPOINT_REJECTED" });
    expect(harness.connect).not.toHaveBeenCalled();
  }

  it("pins normalized DNS or literal addresses through retries and remote verification", async () => {
    await checkScenarios(pinnedRetry, unpinnedRemote, mappedRemote, canonicalIPv6, literalIP);
  });

  async function pinnedRetry() {
    const requests: ProviderDiscoveryRequest[] = [];
    const attempted: string[] = [];
    const lookup: ProviderDiscoveryLookup = async () => [
      { address: "8.8.8.8" },
      { address: "1.1.1.1" },
      { address: "8.8.8.8" }
    ];
    const connect: ProviderDiscoveryConnector = async (options, validateRemoteAddress) => {
      attempted.push(options.address);
      validateRemoteAddress(options.address);
      if (options.address === "8.8.8.8") {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      }
      return {
        remoteAddress: options.address,
        request: async (request) => {
          requests.push(request);
          return makeResponse();
        },
        close: vi.fn()
      };
    };
    const result = await discoverProviderModels(
      { baseUrl: "https://provider.unit/v1" },
      { testOnly: { lookup, connect } }
    );
    expect(attempted).toEqual(["8.8.8.8", "1.1.1.1"]);
    expect(requests).toHaveLength(1);
    expect(result.models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
  }

  async function unpinnedRemote() {
    const harness = makeHarness({
      addresses: ["8.8.8.8"],
      tcpRemoteAddress: "8.8.8.8",
      remoteAddress: "1.1.1.1"
    });
    await expect(discover(harness)).rejects.toMatchObject({
      code: "ENDPOINT_REJECTED",
      data: expect.objectContaining({ reason: "public_address_changed" })
    });
    expect(harness.requests).toHaveLength(0);
    expect(harness.connections[0]?.close).toHaveBeenCalled();
  }

  async function mappedRemote() {
    const harness = makeHarness({
      addresses: ["8.8.8.8"],
      tcpRemoteAddress: "::ffff:8.8.8.8"
    });
    await expect(discover(harness)).rejects.toMatchObject({ code: "ENDPOINT_REJECTED" });
    expect(harness.requests).toHaveLength(0);
  }

  async function canonicalIPv6() {
    const harness = makeHarness({
      addresses: ["2606:4700:4700::1111"],
      remoteAddress: "2606:4700:4700:0:0:0:0:1111"
    });
    await expect(discover(harness)).resolves.toMatchObject({ models: expect.any(Array) });
    expect(harness.requests).toHaveLength(1);
  }

  async function literalIP() {
    const harness = makeHarness();
    await discover(harness, "https://8.8.8.8:8443/v1");
    expect(harness.lookup).not.toHaveBeenCalled();
    expect(harness.connectOptions[0]).toMatchObject({
      address: "8.8.8.8",
      hostname: "8.8.8.8",
      servername: undefined,
      port: 8443,
      rejectUnauthorized: true
    });
    expect(harness.requests[0]?.headers.Host).toBe("8.8.8.8:8443");
  }
});

describe("provider model discovery HTTPS request", () => {
  it("selects fixed authentication headers by protocol while preserving SNI and Host", async () => {
    await checkScenarios(requestIdentity, protocolHeaders, bearerFallback);
  });

  async function requestIdentity() {
    const harness = makeHarness();
    await discover(harness, "https://provider.unit:8443/v1", "sk-temporary-only");
    expect(harness.connectOptions[0]).toMatchObject({
      address: "8.8.8.8",
      hostname: "provider.unit",
      servername: "provider.unit",
      port: 8443,
      rejectUnauthorized: true
    });
    expect(harness.requests[0]?.method).toBe("GET");
    expect(harness.requests[0]?.headers).toEqual({
      Accept: "application/json",
      Authorization: "Bearer sk-temporary-only",
      Host: "provider.unit:8443",
      "User-Agent": "pi-adaptor-provider-discovery/1.0"
    });
  }

  async function protocolHeaders() {
    const cases = [
      {
        protocol: "anthropic-messages", host: "api.anthropic.com", version: "v1", key: "sk-ant-only",
        headers: { "anthropic-version": "2023-06-01", "x-api-key": "sk-ant-only" }
      },
      {
        protocol: "google-generative-ai", host: "generativelanguage.googleapis.com", version: "v1beta", key: "google-only",
        headers: { "x-goog-api-key": "google-only" }
      }
    ];
    for (const { protocol, host, version, key, headers } of cases) {
      const harness = makeHarness();
      await expect.soft(discover(harness, "https://" + host + "/" + version, key, protocol), protocol).resolves.toBeDefined();
      const request = harness.requests[0];
      expect.soft(request?.headers, protocol).toEqual({
        Accept: "application/json", Host: host, "User-Agent": "pi-adaptor-provider-discovery/1.0", ...headers
      });
      expect.soft(request?.path, protocol).toBe("/" + version + "/models");
      expect.soft(request?.path, protocol).not.toContain(key);
    }
  }

  async function bearerFallback() {
    for (const protocol of ["openai-responses", "not-a-protocol"]) {
      const harness = makeHarness();
      await discover(harness, "https://provider.unit/v1", "sk-temporary-only", protocol);
      expect(harness.requests[0]?.headers.Authorization).toBe("Bearer sk-temporary-only");
    }
  }

  it("never follows redirects and maps upstream and connection failures to fixed errors", async () => {
    for (const statusCode of [300, 301, 302, 303, 307, 308]) {
      const label = `HTTP ${statusCode}`;
      const harness = makeHarness({
        statusCode,
        headers: { location: "https://provider.unit/v1/other" },
        body: "redirect body must not be copied"
      });
      await expect.soft(discover(harness), label).rejects.toMatchObject({
        code: "REDIRECT_FORBIDDEN",
        numericCode: -32031,
        message: "upstream redirects are forbidden"
      });
      expect.soft(harness.connect, label).toHaveBeenCalledTimes(1);
    }

    for (const statusCode of [401, 402, 403, 404, 408, 409, 429, 500, 503]) {
      const harness = makeHarness({ statusCode, body: "sensitive upstream response" });
      await expect.soft(discover(harness), `HTTP ${statusCode}`).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        numericCode: -32029,
        message: "upstream HTTP request failed",
        data: { code: "UPSTREAM_UNAVAILABLE", reason: "upstream_http", upstreamStatus: statusCode }
      });
    }

    for (const [code, detail, reason, message] of [
      ["ECONNREFUSED", "private detail", "refused", "upstream connection refused"],
      ["CERT_ALTNAME_INVALID", "certificate detail", "tls", "upstream TLS connection failed"]
    ] as const) {
      const harness = makeHarness({ connectError: Object.assign(new Error(detail), { code }) });
      await expect.soft(discover(harness), code).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        message,
        data: expect.objectContaining({ reason })
      });
    }
  });

  it("uses one 7 second deadline across DNS and connection, and aborts the active operation", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const lookup: ProviderDiscoveryLookup = () => new Promise((resolve) => {
      setTimeout(() => resolve([{ address: "8.8.8.8" }]), 4_000);
    });
    const connect: ProviderDiscoveryConnector = (options) => {
      signal = options.signal;
      return new Promise<ProviderDiscoveryConnection>(() => undefined);
    };
    const pending = discoverProviderModels(
      { baseUrl: "https://provider.unit/v1" },
      { testOnly: { lookup, connect } }
    );
    const assertion = expect(pending).rejects.toMatchObject({
      code: "UPSTREAM_TIMEOUT",
      numericCode: -32028,
      message: "provider discovery deadline exceeded"
    });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(signal?.aborted).toBe(true);
  });
});

describe("provider model discovery response limits and errors", () => {
  it("enforces declared and decoded size limits and rejects invalid or empty responses", async () => {
    await checkScenarios(decodedLimit, declaredLimit, decompressedLimit, invalidResponses);
  });

  async function decodedLimit() {
    const prefix = Buffer.from(JSON.stringify({ data: [{ id: "exact-limit" }] }));
    const body = Buffer.concat([prefix, Buffer.alloc(PROVIDER_DISCOVERY_MAX_BYTES - prefix.length, 0x20)]);
    expect(body).toHaveLength(2_097_152);
    const harness = makeHarness({ body });
    await expect.soft(discover(harness), "exact limit").resolves.toMatchObject({ models: [{ id: "exact-limit" }] });

    const oversized = makeHarness({ body: Buffer.alloc(PROVIDER_DISCOVERY_MAX_BYTES + 1, 0x20) });
    await expect(discover(oversized)).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      numericCode: -32010,
      data: { code: "PAYLOAD_TOO_LARGE", maxBytes: 2_097_152 }
    });
    expect(oversized.responses[0]?.close).toHaveBeenCalled();
  }

  async function declaredLimit() {
    let iterated = false;
    const harness = makeHarness();
    const response = makeResponse({ headers: { "content-length": "2097153" } });
    response.body = Readable.from((async function* () {
      iterated = true;
      yield Buffer.from("{}");
    })());
    harness.testOnly.connect = async (_options, validateRemoteAddress) => {
      validateRemoteAddress("8.8.8.8");
      return { remoteAddress: "8.8.8.8", request: async () => response, close: vi.fn() };
    };
    await expect(discover(harness)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(iterated).toBe(false);
    expect(response.close).toHaveBeenCalled();
  }

  async function decompressedLimit() {
    const prefix = Buffer.from(JSON.stringify({ data: [{ id: "compressed" }] }));
    const expanded = Buffer.concat([prefix, Buffer.alloc(PROVIDER_DISCOVERY_MAX_BYTES, 0x20)]);
    const compressed = gzipSync(expanded);
    expect(compressed.length).toBeLessThan(PROVIDER_DISCOVERY_MAX_BYTES);
    const harness = makeHarness({
      body: compressed,
      headers: { "content-encoding": "gzip", "content-length": String(compressed.length) }
    });
    await expect(discover(harness)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  }

  async function invalidResponses() {
    async function rejectBody(body: string | Buffer, reason: string) {
      const harness = makeHarness({ body });
      await expect.soft(discover(harness), JSON.stringify(body)).rejects.toMatchObject({
        code: "UPSTREAM_RESPONSE_INVALID",
        numericCode: -32030,
        data: expect.objectContaining({ reason })
      });
    }
    for (const body of ["not json", "{\"", "{} trailing", Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d])]) {
      await rejectBody(body, "invalid_json");
    }
    for (const value of [null, {}, { data: {} }, { models: "no" }, "text", 42]) {
      await rejectBody(JSON.stringify(value), "schema");
    }
    for (const value of [
      { data: [] }, { models: [] }, [],
      { data: [null, 1, {}, { id: "" }, { id: "models/" }, { id: 42 }] }
    ]) {
      await rejectBody(JSON.stringify(value), "empty_list");
    }
  }

  it("never includes an API key, upstream body, endpoint, or remoteIP in results/errors/logs", async () => {
    const apiKey = "sk-super-secret-temporary";
    const spies = [console.log, console.info, console.warn, console.error].map((method) =>
      vi.spyOn(console, method.name as "log").mockImplementation(() => undefined)
    );
    const failure = makeHarness({ statusCode: 500, body: `upstream echoed ${apiKey}` });
    let caught: unknown;
    try {
      await discover(failure, undefined, apiKey);
    } catch (error) {
      caught = error;
    }
    // A silent success used to leave `serialized` empty and pass every
    // negative assertion below. Require the rejection explicitly.
    expect(caught).toBeInstanceOf(ProviderDiscoveryError);
    const discoveryError = caught as ProviderDiscoveryError;
    const serialized = JSON.stringify(discoveryError) + JSON.stringify(discoveryError.toJSONRPC("req_1"));
    expect(String(discoveryError)).not.toContain(apiKey);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("upstream echoed");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    const success = makeHarness();
    const result = await discover(success, undefined, apiKey);
    expect(JSON.stringify(result)).not.toContain(apiKey);
    expect(result).not.toHaveProperty("baseUrl");
    expect(result).not.toHaveProperty("remoteIP");
  });
});

describe("provider model discovery ProviderModel parsing", () => {
  it("normalizes supported envelopes and effort defaults before deduplication, limits and sorting", async () => {
    await checkScenarios(modelMetadata, responseEnvelopes, firstUniqueModels, missingEffortDefault);
  });

  async function modelMetadata() {
    const harness = makeHarness({
      body: JSON.stringify({
        data: [
          {
            id: "models/zeta",
            display_name: "Zeta Display",
            context_window: 0,
            contextWindow: 64_000,
            max_tokens: -1,
            maxTokens: 4_096,
            supported_effort_levels: ["low", "high", "low"],
            default_effort: "medium",
            supports_images: true
          },
          {
            slug: "alpha",
            name: "Alpha Display",
            context_length: 128_000,
            max_completion_tokens: 2_048,
            thinking_levels: ["off", "medium"],
            defaultThinkingLevel: "medium",
            architecture: { input_modalities: ["text", "image"] }
          },
          { name: "fallback-name" },
          { id: "zeta", displayName: "duplicate must not replace first" },
          null,
          42,
          { id: "models/" }
        ]
      })
    });
    const result = await discover(harness);
    expect(result).toEqual({
      models: [
        {
          id: "alpha",
          displayName: "Alpha Display",
          contextWindow: 128_000,
          contextWindowMeasured: true,
          maxTokens: 2_048,
          thinkingLevels: ["off", "medium"],
          defaultThinkingLevel: "medium",
          supportsImages: true
        },
        {
          id: "fallback-name",
          displayName: "fallback-name",
          contextWindow: 128_000,
          maxTokens: 8_192,
          thinkingLevels: [],
          defaultThinkingLevel: null,
          supportsImages: false
        },
        {
          id: "zeta",
          displayName: "Zeta Display",
          contextWindow: 64_000,
          maxTokens: 4_096,
          thinkingLevels: ["low", "high"],
          defaultThinkingLevel: null,
          supportsImages: true
        }
      ]
    });
  }

  async function responseEnvelopes() {
    const envelope = makeHarness({ body: JSON.stringify({ models: [{ id: "models/envelope" }] }) });
    await expect(discover(envelope)).resolves.toMatchObject({ models: [{ id: "envelope" }] });
    const bare = makeHarness({ body: JSON.stringify([{ id: "bare" }]) });
    await expect(discover(bare)).resolves.toMatchObject({ models: [{ id: "bare" }] });
  }

  async function firstUniqueModels() {
    const rows = Array.from({ length: PROVIDER_DISCOVERY_MAX_MODELS + 1 }, (_, index) => ({
      id: `model-${String(index).padStart(3, "0")}`
    }));
    rows.splice(10, 0, { id: "model-000" });
    const harness = makeHarness({ body: JSON.stringify(rows) });
    const result = await discover(harness);
    expect(result.models).toHaveLength(500);
    expect(result.models.some((model) => model.id === "model-500")).toBe(false);
    expect(result.models[0]?.displayName).toBe("model-000");
    expect(result.models.map((model) => model.id)).toEqual(
      Array.from({ length: 500 }, (_, index) => `model-${String(index).padStart(3, "0")}`)
    );
  }

  async function missingEffortDefault() {
    const harness = makeHarness({
      body: JSON.stringify([
        { id: "valid-default", reasoning: { efforts: ["low", "high"], default_effort: "high" } },
        { id: "invalid-default", reasoning: { efforts: ["low"], default_effort: "max" } },
        { id: "undeclared", defaultThinkingLevel: "high" }
      ])
    });
    const result = await discover(harness);
    expect(result.models.find((model) => model.id === "valid-default")).toMatchObject({
      thinkingLevels: ["low", "high"],
      defaultThinkingLevel: "high"
    });
    expect(result.models.find((model) => model.id === "invalid-default")?.defaultThinkingLevel).toBeNull();
    expect(result.models.find((model) => model.id === "undeclared")).toMatchObject({
      thinkingLevels: [],
      defaultThinkingLevel: null
    });
  }
});
