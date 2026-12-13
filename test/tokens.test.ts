import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkScenarios, onScenarioFinished } from "./fixtures/scenarios.js";
import { HostError } from "../src/errors.js";
import { TokenStore } from "../src/security/tokens.js";

async function makeStore() {
  const root = await mkdtemp(join(tmpdir(), "pi-adaptor-tokens-"));
  onScenarioFinished(() => rm(root, { recursive: true, force: true }));
  return { root, store: new TokenStore(root) };
}

describe("token store", () => {
  it("isolates device authentication and serializes pairing and revocation without read-side writes", async () => {
    await checkScenarios(readOnlyAuthentication, concurrentPairAndRevoke, independentStores);
  });

  async function readOnlyAuthentication() {
    const { root, store } = await makeStore();
    const first = await store.pair((await store.createPairingToken()).token, "one");
    const second = await store.pair((await store.createPairingToken()).token, "two");
    const path = join(root, "meta", "tokens.json");
    const inode = (await stat(path)).ino;
    for (const device of [first, second, first, second]) await store.authenticate(device.deviceToken);
    await store.waitForWrites();
    expect((await stat(path)).ino).toBe(inode);
    await chmod(join(root, "meta"), 0o500);
    try {
      const cold = new TokenStore(root);
      expect((await cold.authenticate(first.deviceToken, new Date(Date.now() + 120_000))).deviceId).toBe(first.deviceId);
      await cold.waitForWrites();
    } finally { await chmod(join(root, "meta"), 0o700); }
  }

  async function concurrentPairAndRevoke() {
    const { store } = await makeStore();
    const pairing = await store.createPairingToken();
    const attempts = await Promise.allSettled([store.pair(pairing.token, "a"), store.pair(pairing.token, "b")]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const paired = attempts.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<{ deviceId: string; deviceToken: string }>;
    await Promise.allSettled([store.authenticate(paired.value.deviceToken), store.revoke(paired.value.deviceId)]);
    await expect(store.authenticate(paired.value.deviceToken)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }

  async function independentStores() {
    const { store: first } = await makeStore();
    const { store: second } = await makeStore();
    const firstPair = await first.createPairingToken();
    const secondPair = await second.createPairingToken();
    const firstDevice = await first.pair(firstPair.token, "first");
    const secondDevice = await second.pair(secondPair.token, "second");

    expect((await first.listDevices()).map(device => device.deviceId)).toEqual([firstDevice.deviceId]);
    expect((await second.listDevices()).map(device => device.deviceId)).toEqual([secondDevice.deviceId]);
    await expect(first.authenticate(secondDevice.deviceToken)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(second.authenticate(firstDevice.deviceToken)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }

  it("accepts only live single-use pairing tokens and stores token hashes", async () => {
    await checkScenarios(pairOnce, expiryAndRevocation);
  });

  async function pairOnce() {
    const { root, store } = await makeStore();
    const pairing = await store.createPairingToken(600, new Date("2026-01-01T00:00:00Z"));
    expect(pairing.token).toMatch(/^ppt2\./);
    const paired = await store.pair(pairing.token, "iPhone", new Date("2026-01-01T00:01:00Z"));
    expect(paired.deviceToken).toMatch(/^pdt2\./);
    const device = await store.authenticate(paired.deviceToken, new Date("2026-01-01T00:02:00Z"));
    expect(device.deviceId).toBe(paired.deviceId);
    const path = join(root, "meta", "tokens.json");
    const persisted = await readFile(path, "utf8");
    const digest = (token: string) => createHash("sha256").update(token).digest("hex");
    expect(JSON.parse(persisted)).toMatchObject({
      pairing: [{ tokenHash: digest(pairing.token) }],
      devices: [{ deviceId: paired.deviceId, tokenHash: digest(paired.deviceToken) }]
    });
    expect(persisted).not.toContain(pairing.token);
    expect(persisted).not.toContain(paired.deviceToken);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(store.pair(pairing.token, "replay", new Date("2026-01-01T00:03:00Z"))).rejects.toMatchObject({
      code: "PAIRING_FAILED"
    });
  }

  async function expiryAndRevocation() {
    const { store } = await makeStore();
    const pairing = await store.createPairingToken(60, new Date("2026-01-01T00:00:00Z"));
    await expect(
      store.pair(pairing.token, "late", new Date("2026-01-01T00:02:00Z"))
    ).rejects.toBeInstanceOf(HostError);

    const fresh = await store.createPairingToken(60, new Date("2026-01-01T00:00:00Z"));
    const paired = await store.pair(fresh.token, "iPhone", new Date("2026-01-01T00:00:30Z"));
    expect(await store.revoke(paired.deviceId, new Date("2026-01-01T00:01:00Z"))).toBe(true);
    await expect(
      store.authenticate(paired.deviceToken, new Date("2026-01-01T00:02:00Z"))
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }

  it("keeps old credentials until confirmed rotation and discards unconfirmed rotation on restart", async () => {
    await checkScenarios(rotationOverlap, unconfirmedRotation);
  });

  async function rotationOverlap() {
    const { store } = await makeStore();
    const pairing = await store.createPairingToken(60, new Date("2026-01-01T00:00:00Z"));
    const paired = await store.pair(pairing.token, "iPhone", new Date("2026-01-01T00:00:10Z"));
    const rotated = await store.rotate(paired.deviceId, new Date("2026-01-01T00:01:00Z"));
    await expect(
      store.confirmRotation(paired.deviceId, "not-the-rotation-id")
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      store.authenticate(paired.deviceToken, new Date("2026-01-01T00:02:00Z"))
    ).resolves.toMatchObject({ deviceId: paired.deviceId });
    await expect(
      store.authenticate(rotated.deviceToken, new Date("2026-01-01T00:02:00Z"))
    ).resolves.toMatchObject({ deviceId: paired.deviceId });
    expect(await store.confirmRotation(paired.deviceId, rotated.rotationId)).toBe(true);
    await expect(
      store.authenticate(paired.deviceToken, new Date("2026-01-01T00:03:00Z"))
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }

  async function unconfirmedRotation() {
    const { root, store } = await makeStore();
    const pairing = await store.createPairingToken(60, new Date("2026-01-01T00:00:00Z"));
    const paired = await store.pair(pairing.token, "iPhone", new Date("2026-01-01T00:00:10Z"));
    const rotated = await store.rotate(paired.deviceId, new Date("2026-01-01T00:01:00Z"));

    // Simulate a restart: a fresh store over the same data recovers the pending
    // rotation and restores the pre-rotation token as the active one.
    const restarted = new TokenStore(root);
    await restarted.recoverUnconfirmedRotations();
    await expect(
      restarted.authenticate(paired.deviceToken, new Date("2026-01-01T00:20:00Z"))
    ).resolves.toMatchObject({ deviceId: paired.deviceId });
    await expect(
      restarted.authenticate(rotated.deviceToken, new Date("2026-01-01T00:20:00Z"))
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});
