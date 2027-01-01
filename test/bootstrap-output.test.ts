import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { BOOTSTRAP_HOST, directTrustLine, pairingTokenLine, readyLine } from "../src/bootstrap-output.js";
import { HOST_VERSION } from "../src/config.js";

function readLines(stream: NodeJS.ReadableStream): {
  lines: string[];
  waitFor: (predicate: () => boolean) => Promise<void>;
} {
  const lines: string[] = [];
  const waiters = new Set<() => void>();
  let pending = "";
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    pending += chunk;
    while (pending.includes("\n")) {
      const index = pending.indexOf("\n");
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
    notify();
  });
  stream.on("end", notify);
  return {
    lines,
    waitFor(predicate: () => boolean) {
      if (predicate()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`timed out waiting for bootstrap output: ${lines.join("\n")}`));
        }, 8_000);
        timer.unref();
        const check = () => {
          if (!predicate()) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
      });
    }
  };
}

describe("bootstrap stdout", () => {
  it("publishes pairing and readiness separately from attempt-bound direct trust", async () => {
    await checkScenarios(pairingAndReadyRecords, directTrustFields, trustInvalidation, processReadiness);
  }, 30_000);

  function pairingAndReadyRecords() {
    const token = "ppt2." + "test-token";
    const pairing = JSON.parse(
      pairingTokenLine({
        token,
        expiresAt: "2030-01-01T00:00:00.000Z",
        port: 43871
      }).trim().slice("PI_HOST_PAIRING_TOKEN ".length)
    );
    expect(pairing).toEqual({
      token,
      expiresAt: 1_893_456_000_000,
      host: BOOTSTRAP_HOST,
      port: 43871
    });

    const ready = JSON.parse(
      readyLine({
        version: HOST_VERSION,
        hostId: "host-id",
        port: 43871,
        fingerprint: "abc123"
      }).trim().slice("PI_HOST_READY ".length)
    );
    expect(ready).toEqual({
      version: HOST_VERSION,
      hostId: "host-id",
      host: BOOTSTRAP_HOST,
      port: 43871,
      fingerprint: "abc123"
    });
  }

  function directTrustFields() {
    const payload = {
      schemaVersion: 1 as const,
      attemptId: "boot_test",
      hostId: "host-id",
      certificateSha256: "0123456789abcdef".repeat(4),
      notBefore: "2026-11-05T00:00:00.000Z",
      notAfter: "2028-02-08T00:00:00.000Z"
    };
    const line = directTrustLine(payload);
    expect(line.startsWith("PI_HOST_DIRECT_TRUST ")).toBe(true);
    expect(JSON.parse(line.trim().slice("PI_HOST_DIRECT_TRUST ".length))).toEqual(payload);
    expect(line).not.toContain("endpoint");
    expect(line).not.toContain("privateKey");
    expect(() => directTrustLine({ ...payload, certificateSha256: "ABC" })).toThrow(/certificateSha256/);
  }

  async function trustInvalidation() {
    const { removeDirectTrustFile, removeStaleDirectTrustFile } = await import("../src/bootstrap-output.js");
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-trust-cleanup-"));
    const directory = join(root, ".bootstrap");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "direct-trust.json");
    const trust = (attemptId: string) => JSON.stringify({
      schemaVersion: 1,
      attemptId,
      hostId: "host-id",
      certificateSha256: "0123456789abcdef".repeat(4),
      notBefore: "2026-11-05T00:00:00.000Z",
      notAfter: "2028-02-08T00:00:00.000Z"
    });
    await writeFile(path, trust("boot_b"), { mode: 0o600 });
    await removeDirectTrustFile(root, "boot_a");
    expect((await stat(path)).isFile()).toBe(true);
    await removeDirectTrustFile(root, "boot_b");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(path, trust("boot_a"), { mode: 0o600 });
    await removeStaleDirectTrustFile(root, "boot_b");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(path, trust("boot_b"), { mode: 0o600 });
    await removeStaleDirectTrustFile(root, "boot_b");
    expect((await stat(path)).isFile()).toBe(true);
  }

  async function processReadiness() {
    const root = await mkdtemp(join(tmpdir(), "pi-adaptor-output-"));
    const child = spawn(
      process.execPath,
      [
        "--import", "tsx",
        "src/main.ts",
        "--home", root,
        "--port", "0",
        "--pair"
      ],
      {
        cwd: join(import.meta.dirname, ".."),
        env: { ...process.env, PI_ADAPTOR_DETERMINISTIC: "1" },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    const output = readLines(child.stdout!);
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      stderr += chunk;
    });

    try {
      await output.waitFor(() =>
        output.lines.some((line) => line.startsWith("PI_HOST_PAIRING_TOKEN ")) &&
        output.lines.some((line) => line.startsWith("PI_HOST_READY "))
      );
      const pairing = JSON.parse(
        output.lines.find((line) => line.startsWith("PI_HOST_PAIRING_TOKEN "))!
          .slice("PI_HOST_PAIRING_TOKEN ".length)
      );
      const ready = JSON.parse(
        output.lines.find((line) => line.startsWith("PI_HOST_READY "))!
          .slice("PI_HOST_READY ".length)
      );
      expect(pairing.token).toMatch(/^ppt2\./);
      expect(pairing.host).toBe(BOOTSTRAP_HOST);
      expect(pairing.port).toBe(ready.port);
      expect(pairing.expiresAt).toBeGreaterThan(Date.now());
      expect(Number.isSafeInteger(pairing.expiresAt)).toBe(true);
      expect(ready).toMatchObject({
        version: HOST_VERSION,
        host: BOOTSTRAP_HOST,
        port: pairing.port
      });
      const pidFile = join(root, "run", "host.pid");
      const activePid = await readFile(pidFile, "utf8");
      const exec = promisify(execFile);
      const args = ["--import", "tsx", "src/main.ts", "--home", root, "--port", "0"];
      const options = { cwd: join(import.meta.dirname, ".."), timeout: 5_000 };
      await expect(exec(process.execPath, args, options)).rejects.toMatchObject({ code: 1 });
      const forwarded = await exec(process.execPath, [...args, "--pair"], options);
      expect(forwarded.stdout.split("\n").filter(Boolean)).toHaveLength(1);
      expect(forwarded.stdout.startsWith("PI_HOST_PAIRING_TOKEN ")).toBe(true);
      const forwardedPairing = JSON.parse(forwarded.stdout.trim().slice("PI_HOST_PAIRING_TOKEN ".length));
      expect(forwardedPairing.port).toBe(ready.port);
      expect(await readFile(pidFile, "utf8")).toBe(activePid);
    } catch (error) {
      throw new Error(`${String(error)}\nhost stderr:\n${stderr}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 2_000);
          timer.unref();
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill("SIGTERM");
        });
      }
    }
  }
});
