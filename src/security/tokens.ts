import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { HostError } from "../errors.js";
import { CachedJsonDocument } from "../util/cached-json-document.js";
import { opaqueToken, sha256, uuid } from "../util/id.js";
import { SerialQueue } from "../util/serial-queue.js";

export type DeviceRecord = {
  deviceId: string;
  label: string;
  role: "owner";
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string;
  revokedAt: string | null;
  previousTokenHash?: string;
  previousValidUntil?: string;
  /**
   * Set between `connection/rotate-token` and `connection/confirm-rotation`.
   * Persisted so a restart before confirmation can void the rotation and keep
   * the old token valid (contract §2.4).
   */
  pendingRotation?: {
    rotationId: string;
    newTokenHash: string;
    previousTokenHash: string;
    previousValidUntil: string;
    createdAt: string;
  };
};

type PairingRecord = {
  tokenHash: string;
  expiresAt: string;
  consumedAt: string | null;
};

type TokenFile = {
  version: 1;
  devices: DeviceRecord[];
  pairing: PairingRecord[];
};

function digestEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class TokenStore {
  private readonly document: CachedJsonDocument<TokenFile>;
  private readonly writes = new SerialQueue();
  private readonly pendingRotations = new Map<
    string,
    {
      rotationId: string;
      deviceId: string;
      deviceToken: string;
      previousTokenValidUntil: string;
      idempotencyKey?: string;
      expiresAt: number;
    }
  >();

  /// Short-lived authentication cache. Every RACP frame used to re-read and
  /// rewrite tokens.json (lastUsedAt), which is a large write amplification and
  /// makes every request fail when the disk is read-only. Cache entries are
  /// invalidated by `save()` so revocation/rotation take effect immediately.
  private readonly authCache = new Map<string, { device: DeviceRecord; cachedAt: number }>();
  private readonly lastUsedPersistedAt = new Map<string, number>();
  private generation = 0;

  get credentialGeneration(): number {
    return this.generation;
  }

  waitForWrites(): Promise<void> {
    return this.writes.wait();
  }

  constructor(dataDir: string) {
    this.document = new CachedJsonDocument<TokenFile>(
      join(dataDir, "meta", "tokens.json"),
      () => ({ version: 1, devices: [], pairing: [] }),
      1,
      "unsupported token store version"
    );
  }

  private load(): Promise<TokenFile> {
    return this.document.load();
  }

  private async draft(): Promise<TokenFile> {
    return structuredClone(await this.load());
  }

  private async save(data: TokenFile): Promise<void> {
    // Any mutation may revoke/rotate a token; drop cached identities first.
    this.generation++;
    this.authCache.clear();
    await this.document.save(data);
  }

  /// Record advisory usage from an already-authenticated socket at most once
  /// per minute without re-authenticating or blocking the frame path.
  noteDeviceUsed(deviceId: string, lastUsedAtIso?: string, now = new Date()): void {
    const last = this.lastUsedPersistedAt.get(deviceId) ?? (lastUsedAtIso ? Date.parse(lastUsedAtIso) : 0);
    if (now.getTime() - last > 60_000) this.touchLastUsed(deviceId, now);
  }

  /// Refresh lastUsedAt in the background at most once per minute per device.
  /// It is advisory metadata; failure must not fail an authenticated request.
  private touchLastUsed(deviceId: string, now: Date): void {
    this.lastUsedPersistedAt.set(deviceId, now.getTime());
    void this.writes.run(async () => {
      try {
        const data = await this.draft();
        const device = data.devices.find((entry) => entry.deviceId === deviceId);
        if (!device || device.revokedAt) return;
        device.lastUsedAt = now.toISOString();
        await this.document.save(data);
      } catch {
        // best-effort only
      }
    });
  }

  async createPairingToken(ttlSeconds = 600, now = new Date()): Promise<{ token: string; expiresAt: string }> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const token = opaqueToken("ppt2");
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
      data.pairing = data.pairing.filter((entry) => !entry.consumedAt && Date.parse(entry.expiresAt) > now.getTime());
      data.pairing.push({ tokenHash: sha256(token), expiresAt, consumedAt: null });
      await this.save(data);
      return { token, expiresAt };
    });
  }

  async pair(token: string, label: string, now = new Date()): Promise<{ deviceId: string; deviceToken: string }> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const hash = sha256(token);
      const record = data.pairing.find((entry) => !entry.consumedAt && digestEquals(entry.tokenHash, hash));
      if (!record) throw new HostError("PAIRING_FAILED", "pairing token is invalid or already used");
      if (Date.parse(record.expiresAt) <= now.getTime()) {
        throw new HostError("PAIRING_TOKEN_EXPIRED", "pairing token expired");
      }
      record.consumedAt = now.toISOString();
      const deviceToken = opaqueToken("pdt2");
      const device: DeviceRecord = {
        deviceId: uuid(),
        label: label.slice(0, 200),
        role: "owner",
        tokenHash: sha256(deviceToken),
        createdAt: now.toISOString(),
        lastUsedAt: now.toISOString(),
        revokedAt: null
      };
      data.devices.push(device);
      await this.save(data);
      return { deviceId: device.deviceId, deviceToken };
    });
  }

  async authenticate(token: string, now = new Date()): Promise<DeviceRecord> {
    const tokenHash = sha256(token);
    const cached = this.authCache.get(tokenHash);
    if (cached && now.getTime() - cached.cachedAt < 5_000 &&
        (cached.device.tokenHash === tokenHash || Date.parse(cached.device.previousValidUntil ?? "") > now.getTime())) {
      const last = this.lastUsedPersistedAt.get(cached.device.deviceId) ?? Date.parse(cached.device.lastUsedAt);
      if (now.getTime() - last > 60_000) this.touchLastUsed(cached.device.deviceId, now);
      return structuredClone(cached.device);
    }
    return this.writes.run(async () => {
      const data = await this.load();
      const hash = sha256(token);
      const device = data.devices.find(
        (entry) =>
          !entry.revokedAt &&
          (digestEquals(entry.tokenHash, hash) ||
            (entry.previousTokenHash !== undefined &&
              entry.previousValidUntil !== undefined &&
              Date.parse(entry.previousValidUntil) > now.getTime() &&
              digestEquals(entry.previousTokenHash, hash)))
      );
      if (!device) throw new HostError("UNAUTHORIZED", "device token is invalid or revoked");
      const snapshot = structuredClone(device);
      const last = this.lastUsedPersistedAt.get(snapshot.deviceId) ?? Date.parse(snapshot.lastUsedAt);
      if (now.getTime() - last > 60_000) this.touchLastUsed(snapshot.deviceId, now);
      this.authCache.set(tokenHash, { device: snapshot, cachedAt: now.getTime() });
      return structuredClone(snapshot);
    });
  }

  async revoke(deviceId: string, now = new Date()): Promise<boolean> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const device = data.devices.find((entry) => entry.deviceId === deviceId);
      if (!device) throw new HostError("DEVICE_NOT_FOUND", "device not found");
      if (device.revokedAt) return false;
      device.revokedAt = now.toISOString();
      this.pendingRotations.delete(deviceId);
      await this.save(data);
      return true;
    });
  }

  async listDevices(): Promise<Array<Omit<DeviceRecord, "tokenHash" | "previousTokenHash" | "pendingRotation">>> {
    return (await this.load()).devices.map(
      ({ tokenHash: _tokenHash, previousTokenHash: _previousTokenHash, pendingRotation: _pendingRotation, ...device }) =>
        ({ ...device })
    );
  }

  async rotate(
    deviceId: string,
    idempotencyKeyOrNow?: string | Date,
    maybeNow = new Date()
  ): Promise<{
    rotationId: string;
    deviceId: string;
    deviceToken: string;
    previousTokenValidUntil: string;
  }> {
    const idempotencyKey = typeof idempotencyKeyOrNow === "string" ? idempotencyKeyOrNow : undefined;
    const now = idempotencyKeyOrNow instanceof Date ? idempotencyKeyOrNow : maybeNow;
    return this.writes.run(async () => {
      const data = await this.draft();
      const device = data.devices.find((entry) => entry.deviceId === deviceId && !entry.revokedAt);
      if (!device) throw new HostError("DEVICE_NOT_FOUND", "device not found");

      const cached = this.pendingRotations.get(deviceId);
      if (cached && cached.expiresAt > now.getTime()) {
        if (idempotencyKey && cached.idempotencyKey === idempotencyKey) {
          return {
            rotationId: cached.rotationId,
            deviceId: cached.deviceId,
            deviceToken: cached.deviceToken,
            previousTokenValidUntil: cached.previousTokenValidUntil
          };
        }
        if (idempotencyKey && cached.idempotencyKey && cached.idempotencyKey !== idempotencyKey) {
          throw new HostError("IDEMPOTENCY_CONFLICT", "idempotency key reused with different request");
        }
      }

      const deviceToken = opaqueToken("pdt2");
      const previousTokenValidUntil = new Date(now.getTime() + 5 * 60 * 1000).toISOString();
      // Preserve the last confirmed credential if a previous rotation was never confirmed.
      const previousTokenHash = device.pendingRotation?.previousTokenHash ?? device.tokenHash;
      const rotationId = uuid();
      device.previousTokenHash = previousTokenHash;
      device.previousValidUntil = previousTokenValidUntil;
      device.tokenHash = sha256(deviceToken);
      device.pendingRotation = {
        rotationId,
        newTokenHash: device.tokenHash,
        previousTokenHash,
        previousValidUntil: previousTokenValidUntil,
        createdAt: now.toISOString()
      };
      await this.save(data);

      this.pendingRotations.set(deviceId, {
        rotationId,
        deviceId: device.deviceId,
        deviceToken,
        previousTokenValidUntil,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        expiresAt: now.getTime() + 5 * 60 * 1000
      });

      return { rotationId, deviceId: device.deviceId, deviceToken, previousTokenValidUntil };
    });
  }

  /**
   * Confirm a rotation by its `rotationId`, dropping the lingering old-token
   * window. Requires the id returned by `rotate`, so a late or duplicated
   * confirmation cannot clear a newer rotation.
   */
  async confirmRotation(
    deviceId: string,
    rotationId: string,
    onConfirmed?: (previousTokenHash: string) => void
  ): Promise<boolean> {
    return this.writes.run(async () => {
      const data = await this.draft();
      const device = data.devices.find((entry) => entry.deviceId === deviceId && !entry.revokedAt);
      if (!device) throw new HostError("DEVICE_NOT_FOUND", "device not found");
      if (!device.pendingRotation || device.pendingRotation.rotationId !== rotationId) {
        throw new HostError("INVALID_ARGUMENT", "rotationId does not match a pending rotation");
      }
      const previousTokenHash = device.pendingRotation.previousTokenHash;
      delete device.pendingRotation;
      delete device.previousTokenHash;
      delete device.previousValidUntil;
      this.pendingRotations.delete(deviceId);
      await this.save(data);
      onConfirmed?.(previousTokenHash);
      return true;
    });
  }

  /**
   * Void every rotation that was issued but never confirmed before a restart,
   * restoring the pre-rotation token as the active one (contract §2.4). Call
   * once at startup.
   */
  async recoverUnconfirmedRotations(): Promise<void> {
    return this.writes.run(async () => {
      const data = await this.draft();
      let changed = false;
      this.pendingRotations.clear();
      for (const device of data.devices) {
        if (!device.pendingRotation) continue;
        device.tokenHash = device.pendingRotation.previousTokenHash;
        delete device.previousTokenHash;
        delete device.previousValidUntil;
        delete device.pendingRotation;
        changed = true;
      }
      if (changed) await this.save(data);
    });
  }
}
