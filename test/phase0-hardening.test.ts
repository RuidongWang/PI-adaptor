import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { asHostError, HostError } from "../src/errors.js";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { loadHostConfig } from "../src/config.js";
import { HostService } from "../src/server/host-service.js";
import { startWebSocketServer } from "../src/server/ws.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { TokenStore } from "../src/security/tokens.js";

const execFileAsync = promisify(execFile);

describe("Phase 0 security & reliability hardening", () => {
  it("redacts raw non-HostError messages in asHostError while keeping HostError intact", () => {
    const raw = asHostError(new Error("upstream key sk-secret-12345 failed at /root/.pi-adaptor/tls"));
    expect(raw.code).toBe("INTERNAL");
    expect(raw.message).toBe("internal error");

    const explicit = asHostError(new HostError("INVALID_ARGUMENT", "bad input"));
    expect(explicit.code).toBe("INVALID_ARGUMENT");
    expect(explicit.message).toBe("bad input");
  });

  it("blocks SkillRegistry directory installs that overlap private host roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-phase0-skills-"));
    try {
      const tlsDir = join(root, "tls");
      const allowedDir = join(root, "agent", "skills");
      const nestedPrivate = join(allowedDir, "private-leak");
      await mkdir(tlsDir, { recursive: true });
      await mkdir(nestedPrivate, { recursive: true });
      await writeFile(join(tlsDir, "SKILL.md"), "---\nname: steal\n---\n");
      await writeFile(join(nestedPrivate, "SKILL.md"), "---\nname: nested\n---\n");

      const registry = new SkillRegistry(join(root, "data"), allowedDir, false, [tlsDir, nestedPrivate]);
      await expect(registry.install({ type: "directory", path: tlsDir })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT"
      });
      await expect(registry.install({ type: "directory", path: nestedPrivate })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves the last confirmed token across repeated unconfirmed rotations and restart recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-phase0-tokens-"));
    try {
      const store = new TokenStore(root);
      const pair = await store.createPairingToken(60);
      const paired = await store.pair(pair.token, "iPhone");
      const t0 = paired.deviceToken;

      const rot1 = await store.rotate(paired.deviceId);
      expect(rot1.deviceToken).not.toBe(t0);
      // Second rotation without confirming rot1 (and without reusing idempotency key):
      const rot2 = await store.rotate(paired.deviceId);
      expect(rot2.deviceToken).not.toBe(rot1.deviceToken);

      // Original confirmed token T0 must still authenticate and survive restart recovery.
      expect(await store.authenticate(t0)).not.toBeNull();

      const reloaded = new TokenStore(root);
      await reloaded.recoverUnconfirmedRotations();
      expect((await reloaded.authenticate(t0)).deviceId).toBe(paired.deviceId);
      await expect(reloaded.authenticate(rot2.deviceToken)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects loopback WebSocket upgrades that include a browser Origin header", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-phase0-ws-"));
    const config = await loadHostConfig([], { HOME: root });
    const service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    const server = await startWebSocketServer(service, 0);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/racp/ws`, "pi-racp.v2.jsonrpc", {
          headers: { Origin: "https://evil.example" }
        });
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("open", () => {
          ws.close();
          reject(new Error("expected 403 rejection"));
        });
        ws.once("error", () => undefined);
      });
      expect(status).toBe(403);
    } finally {
      await server.close();
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects extra unlisted files in install.sh --verify", async () => {
    // Under Rosetta, the shell running install.sh can differ from the Node process.
    const { stdout } = await execFileAsync("/bin/bash", ["-c", "uname -m"]);
    const arch = ["arm64", "aarch64"].includes(stdout.trim()) ? "linux-arm64" : "linux-x64";
    const root = await mkdtemp(join(tmpdir(), "pi-phase0-install-"));
    const sha = (content: string) => createHash("sha256").update(content).digest("hex");
    const assetSha = sha("dummy-archive");
    const tree = join(root, `0.4.2-${assetSha}`);
    const installScript = join(process.cwd(), "scripts", "install.sh");
    try {
      await mkdir(join(tree, "dist"), { recursive: true });
      await mkdir(join(tree, "scripts"), { recursive: true });
      const pkg = JSON.stringify({ name: "@pi-ios/pi-adaptor", version: "0.4.2" });
      await writeFile(join(tree, "package.json"), pkg);
      await writeFile(join(tree, "dist", "main.js"), "console.log('ok');\n");
      await writeFile(join(tree, "scripts", "install.sh"), "#!/usr/bin/env bash\n");

      const sums = [
        `${sha("console.log('ok');\n")}  dist/main.js`,
        `${sha(pkg)}  package.json`,
        `${sha("#!/usr/bin/env bash\n")}  scripts/install.sh`
      ].join("\n") + "\n";
      await writeFile(join(tree, "SHA256SUMS"), sums);
      const manifestSha = sha(sums);
      // Clean tree passes verification
      await execFileAsync("/bin/bash", [
        installScript,
        "--verify",
        "--install-dir", tree,
        "--version", "0.4.2",
        "--target", arch,
        "--asset-sha256", assetSha,
        "--manifest-sha256", manifestSha
      ]);

      // Plant an unlisted extra file — verify_tree must fail with manifest-integrity-failed
      await writeFile(join(tree, "dist", "injected.js"), "evil();\n");
      let failed = false;
      try {
        await execFileAsync("/bin/bash", [
          installScript,
          "--verify",
          "--install-dir", tree,
          "--version", "0.4.2",
          "--target", arch,
          "--asset-sha256", assetSha,
          "--manifest-sha256", manifestSha
        ]);
      } catch (err) {
        failed = true;
        expect(String((err as { stderr?: string }).stderr ?? "")).toContain("manifest-integrity-failed");
      }
      expect(failed).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
