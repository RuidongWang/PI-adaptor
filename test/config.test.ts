import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import {
  DEFAULT_HOME_DIR_NAME,
  ensureHostDirectories,
  loadHostConfig,
  parseHostConfig,
  readHostConfigFile,
  type HostConfigFile
} from "../src/config.js";

describe("host config", () => {
  it("resolves isolated defaults and owner-only paths in config, env and CLI precedence order", async () => {
    await checkScenarios(ownerOnlyDirectories, isolatedDefaults, fileAndCLIOverrides, namespacedEnvironment);
  });

  async function ownerOnlyDirectories() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-config-"));
    onScenarioFinished(() => rm(root, { recursive: true, force: true }));
    const config = parseHostConfig(["--data-dir", root, "--agent-dir", join(root, "agent")], {}, root);
    await ensureHostDirectories(config);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, "meta"))).mode & 0o777).toBe(0o700);
  }

  function isolatedDefaults() {
    const home = "/home/tester";
    const config = parseHostConfig([], {}, home);
    const v2Home = join(home, DEFAULT_HOME_DIR_NAME);
    expect(config.home).toBe(v2Home);
    expect(config.dataDir).toBe(join(v2Home, "data"));
    expect(config.agentDir).toBe(join(v2Home, "agent"));
    expect(config.sessionRoots).toEqual([join(v2Home, "data", "sessions")]);
    expect(config.logsDir).toBe(join(v2Home, "logs"));
    expect(config.runDir).toBe(join(v2Home, "run"));
    expect(config.port).toBe(0);
    expect(config.providerSeedFile).toBeNull();
    expect(config.allowedHttpProviderOrigins).toEqual([]);
    expect(config.direct).toEqual({
      enabled: false,
      host: "",
      port: 9443,
      certificateFile: null,
      privateKeyFile: null,
      maxConnections: 64,
      messageRateCount: 60,
      messageRateWindowMs: 10_000,
      unauthenticatedTimeoutMs: 10_000
    });
    // The isolation guarantee: no default may point at the legacy PI-Desktop
    // host or the shared pi global dir.
    for (const value of [config.home, config.dataDir, config.agentDir, ...config.sessionRoots]) {
      expect(value).not.toContain(".pi-desktop");
      expect(value).not.toContain(join(".pi", "agent"));
    }

    const explicit = parseHostConfig(
      ["--data-dir", "/tmp/data", "--agent-dir", "/tmp/agent", "--port", "44271", "--pair"], {}, home
    );
    expect(explicit).toMatchObject({ dataDir: "/tmp/data", agentDir: "/tmp/agent", port: 44271, pair: true });
  }

  async function fileAndCLIOverrides() {
    const home = await mkdtemp(join(tmpdir(), "pi-adaptor-home-"));
    onScenarioFinished(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, DEFAULT_HOME_DIR_NAME), { recursive: true });
    await writeFile(
      join(home, DEFAULT_HOME_DIR_NAME, "config.json"),
      JSON.stringify({ agentDir: join(home, "from-file-agent"), port: 44001, hostId: "file-id", providerSeedFile: "/tmp/from-file.json" }),
      "utf8"
    );

    // File only.
    const fromFile = loadHostConfig([], {}, home);
    expect(fromFile.configFile).toBe(join(home, DEFAULT_HOME_DIR_NAME, "config.json"));
    expect(fromFile.agentDir).toBe(join(home, "from-file-agent"));
    expect(fromFile.port).toBe(44001);
    expect(fromFile.hostId).toBe("file-id");
    expect(fromFile.providerSeedFile).toBe("/tmp/from-file.json");

    // Env beats file.
    const env = {
      PI_ADAPTOR_PORT: "44002", PI_ADAPTOR_HOST_ID: "env-id", PI_ADAPTOR_PROVIDER_SEED_FILE: "/tmp/from-env.json"
    };
    const fromEnv = loadHostConfig([], env, home);
    expect(fromEnv.port).toBe(44002);
    expect(fromEnv.hostId).toBe("env-id");
    expect(fromEnv.agentDir).toBe(join(home, "from-file-agent"));
    expect(fromEnv.providerSeedFile).toBe("/tmp/from-env.json");

    // CLI beats env and file.
    const fromCli = loadHostConfig([
      "--port", "44003", "--agent-dir", "/tmp/cli-agent", "--provider-seed-file", "/tmp/from-flag.json"
    ], env, home);
    expect(fromCli.port).toBe(44003);
    expect(fromCli.agentDir).toBe("/tmp/cli-agent");
    expect(fromCli.providerSeedFile).toBe("/tmp/from-flag.json");
  }

  function namespacedEnvironment() {
    const config = parseHostConfig(
      [],
      { PI_ADAPTOR_AGENT_DIR: "/tmp/v2-agent", PI_AGENT_DIR: "/tmp/shared-agent" },
      "/home/tester"
    );
    expect(config.agentDir).toBe("/tmp/v2-agent");
    // The shared alias is still honored when it is the only source.
    expect(parseHostConfig([], { PI_AGENT_DIR: "/tmp/shared-agent" }, "/home/tester").agentDir).toBe("/tmp/shared-agent");
  }

  it("rejects malformed config and accepts only exact HTTP provider origins", async () => {
    await checkScenarios(exactProviderOrigins, malformedConfig);
  });

  function exactProviderOrigins() {
    const config = parseHostConfig([], {}, "/home/tester", {
      allowedHttpProviderOrigins: ["http://MODELS.example:80/", "http://models.example", "http://192.168.1.20:8080"]
    });
    expect(config.allowedHttpProviderOrigins).toEqual(["http://models.example", "http://192.168.1.20:8080"]);
    for (const value of [
      null, "http://models.example", [false], ["https://models.example"], ["http://models.example:0"],
      ["http://*.example"], ["http://models.example/v1"], ["http://models.example/?"],
      ["http://models.example/#"], ["http://user:secret@models.example"]
    ]) {
      expect(() => parseHostConfig([], {}, "/home/tester", {
        allowedHttpProviderOrigins: value as string[]
      })).toThrow(/allowedHttpProviderOrigins/);
    }
  }

  async function malformedConfig() {
    const home = await mkdtemp(join(tmpdir(), "pi-adaptor-badcfg-"));
    onScenarioFinished(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, DEFAULT_HOME_DIR_NAME), { recursive: true });
    await writeFile(join(home, DEFAULT_HOME_DIR_NAME, "config.json"), "{ not json", "utf8");
    expect(() => readHostConfigFile(join(home, DEFAULT_HOME_DIR_NAME))).toThrow(/invalid config file/);
  }
});

describe("release version", () => {
  it("reports the version declared by the shipped package manifest", async () => {
    const { HOST_VERSION } = await import("../src/config.js");
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8")
    ) as { version?: string };
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    // `scripts/build-release.sh` names the tarball from the manifest, so a host
    // advertising anything else would ship under the wrong version.
    expect(HOST_VERSION).toBe(manifest.version);
    expect(parseHostConfig([], {}, "/home/tester").hostVersion).toBe(manifest.version);
    expect(parseHostConfig([], {}, "/home/tester").piVersion).toBe(PI_VERSION);

    const home = await mkdtemp(join(tmpdir(), "pi-adaptor-release-config-"));
    try {
      const example = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8"));
      expect(example).not.toHaveProperty("hostVersion");
      expect(example).not.toHaveProperty("piVersion");
      const configFile = join(home, "config.json");
      await writeFile(configFile, JSON.stringify({ ...example, hostVersion: "0.0.2", piVersion: "1.3.0" }));
      const config = loadHostConfig(["--config", configFile], {
        PI_ADAPTOR_VERSION: "0.0.1",
        PI_CODING_AGENT_VERSION: "1.6.0"
      }, home);
      expect(config.hostVersion).toBe(manifest.version);
      expect(config.piVersion).toBe(PI_VERSION);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("direct listener config", () => {
  const completeFile = {
    direct: {
      enabled: true,
      host: "127.0.0.1",
      port: 9444,
      certificateFile: "/tmp/file-cert.pem",
      privateKeyFile: "/tmp/file-key.pem",
      maxConnections: 10,
      messageRateCount: 20,
      messageRateWindowMs: 2_000,
      unauthenticatedTimeoutMs: 3_000
    }
  };

  it("validates direct listener settings and ships matching config and systemd bindings", async () => {
    await checkScenarios(listenerPrecedence, incompatibleFlags, invalidListenerSettings, deploymentBindings);
  });

  function listenerPrecedence() {
    const fromFile = parseHostConfig([], {}, "/home/tester", completeFile);
    expect(fromFile.direct).toEqual({
      enabled: true,
      host: "127.0.0.1",
      port: 9444,
      certificateFile: "/tmp/file-cert.pem",
      privateKeyFile: "/tmp/file-key.pem",
      maxConnections: 10,
      messageRateCount: 20,
      messageRateWindowMs: 2_000,
      unauthenticatedTimeoutMs: 3_000
    });

    const env = {
      PI_ADAPTOR_DIRECT_ENABLED: "1",
      PI_ADAPTOR_DIRECT_HOST: "0.0.0.0",
      PI_ADAPTOR_DIRECT_PORT: "9445",
      PI_ADAPTOR_DIRECT_CERTIFICATE_FILE: "/tmp/env-cert.pem",
      PI_ADAPTOR_DIRECT_PRIVATE_KEY_FILE: "/tmp/env-key.pem",
      PI_ADAPTOR_DIRECT_MAX_CONNECTIONS: "11",
      PI_ADAPTOR_DIRECT_MESSAGE_RATE_COUNT: "21",
      PI_ADAPTOR_DIRECT_MESSAGE_RATE_WINDOW_MS: "2001",
      PI_ADAPTOR_DIRECT_UNAUTHENTICATED_TIMEOUT_MS: "3001"
    };
    expect(parseHostConfig([], env, "/home/tester", completeFile).direct).toEqual({
      enabled: true,
      host: "0.0.0.0",
      port: 9445,
      certificateFile: "/tmp/env-cert.pem",
      privateKeyFile: "/tmp/env-key.pem",
      maxConnections: 11,
      messageRateCount: 21,
      messageRateWindowMs: 2_001,
      unauthenticatedTimeoutMs: 3_001
    });

    const fromCli = parseHostConfig([
      "--direct",
      "--direct-host", "::1",
      "--direct-port", "9446",
      "--direct-cert", "/tmp/cli-cert.pem",
      "--direct-key", "/tmp/cli-key.pem",
      "--direct-max-connections", "12",
      "--direct-message-rate-count", "22",
      "--direct-message-rate-window-ms", "2002",
      "--direct-unauthenticated-timeout-ms", "3002"
    ], env, "/home/tester", completeFile);
    expect(fromCli.direct).toEqual({
      enabled: true,
      host: "::1",
      port: 9446,
      certificateFile: "/tmp/cli-cert.pem",
      privateKeyFile: "/tmp/cli-key.pem",
      maxConnections: 12,
      messageRateCount: 22,
      messageRateWindowMs: 2_002,
      unauthenticatedTimeoutMs: 3_002
    });
    expect(parseHostConfig(["--no-direct"], env, "/home/tester", completeFile).direct.enabled).toBe(false);
  }

  function incompatibleFlags() {
    expect(() => parseHostConfig(["--direct", "--no-direct"], {}, "/home/tester")).toThrow(/mutually exclusive/);
    expect(() => parseHostConfig([], { PI_ADAPTOR_DIRECT_ENABLED: "true" }, "/home/tester")).toThrow(/DIRECT_ENABLED/);
    expect(parseHostConfig([], { PI_ADAPTOR_DIRECT_ENABLED: "0" }, "/home/tester").direct.enabled).toBe(false);
  }

  function invalidListenerSettings() {
    const invalid = [
      { direct: { directName: "host.example" } },
      { direct: { directRateCount: 60 } },
      { direct: { enabled: true, host: "127.0.0.1", certificateFile: "/tmp/cert", privateKeyFile: "/tmp/key", port: 0 } },
      { direct: { enabled: true, certificateFile: "/tmp/cert", privateKeyFile: "/tmp/key" } },
      { direct: { enabled: true, host: "127.0.0.1", privateKeyFile: "/tmp/key" } },
      { direct: { enabled: true, host: "127.0.0.1", certificateFile: "/tmp/cert" } },
      { direct: { enabled: true, host: "127.0.0.1", certificateFile: "relative-cert", privateKeyFile: "/tmp/key" } },
      { direct: { enabled: false, maxConnections: 0 } },
      { direct: { enabled: false, maxConnections: 1025 } },
      { direct: { enabled: false, messageRateCount: 0 } },
      { direct: { enabled: false, messageRateCount: 601 } },
      { direct: { enabled: false, messageRateWindowMs: 999 } },
      { direct: { enabled: false, messageRateWindowMs: 60_001 } },
      { direct: { enabled: false, unauthenticatedTimeoutMs: 999 } },
      { direct: { enabled: false, unauthenticatedTimeoutMs: 30_001 } }
    ];
    for (const value of invalid) {
      expect(() => parseHostConfig([], {}, "/home/tester", value as never), JSON.stringify(value)).toThrow();
    }
    expect(() => parseHostConfig(["--direct-port", "0"], {}, "/home/tester")).toThrow(/direct.port/);
  }

  async function deploymentBindings() {
    const example = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8")) as HostConfigFile;
    expect(parseHostConfig([], {}, "/home/tester", example).direct).toEqual({
      enabled: true,
      host: "0.0.0.0",
      port: 9443,
      certificateFile: "/home/ubuntu/.pi-adaptor/tls/direct-cert.pem",
      privateKeyFile: "/home/ubuntu/.pi-adaptor/tls/direct-key.pem",
      maxConnections: 64,
      messageRateCount: 60,
      messageRateWindowMs: 10_000,
      unauthenticatedTimeoutMs: 10_000
    });
    const unit = await readFile(new URL("../deploy/pi-adaptor.service", import.meta.url), "utf8");
    for (const name of [
      "PI_ADAPTOR_DIRECT_ENABLED",
      "PI_ADAPTOR_DIRECT_HOST",
      "PI_ADAPTOR_DIRECT_PORT",
      "PI_ADAPTOR_DIRECT_CERTIFICATE_FILE",
      "PI_ADAPTOR_DIRECT_PRIVATE_KEY_FILE",
      "PI_ADAPTOR_DIRECT_MAX_CONNECTIONS",
      "PI_ADAPTOR_DIRECT_MESSAGE_RATE_COUNT",
      "PI_ADAPTOR_DIRECT_MESSAGE_RATE_WINDOW_MS",
      "PI_ADAPTOR_DIRECT_UNAUTHENTICATED_TIMEOUT_MS"
    ]) {
      expect(unit).toContain(`Environment=${name}=`);
    }
  }
});

describe("extensions", () => {
  it("defaults extensions off and rejects invalid or duplicate declarations", () => {
    expect.soft(parseHostConfig([], {}, "/tmp").extensions).toEqual({ enabled: false, entries: [] });
    const config = parseHostConfig([], {}, "/tmp", { extensions: { entries: [{ id: "a", entryPath: "/tmp/a.ts" }] } });
    expect.soft(config.extensions.entries[0]).toEqual({ id: "a", entryPath: "/tmp/a.ts", name: "a.ts", enabled: true, version: null, compatibility: "unknown" });

    for (const extensions of [null, [], true, { enabled: "true" }, { entries: {} }, { extra: true }]) {
      expect.soft(() => parseHostConfig([], {}, "/tmp", { extensions }), JSON.stringify(extensions)).toThrow();
    }

    const valid = { id: "a", entryPath: "/tmp/a.ts" };
    for (const entries of [
      [null], [{ ...valid, id: "bad id" }], [{ ...valid, enabled: 1 }], [{ ...valid, compatibility: "reviewed" }],
      [{ ...valid, name: 1 }], [{ ...valid, version: null }], [valid, { ...valid, entryPath: "/tmp/b.ts" }]
    ]) {
      expect.soft(() => parseHostConfig([], {}, "/tmp", { extensions: { entries } }), JSON.stringify(entries)).toThrow();
    }
  });
});
