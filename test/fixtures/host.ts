import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ensureHostDirectories, parseHostConfig } from "../../src/config.js";
import type { HostService } from "../../src/server/host-service.js";
import { makeTempDirectory } from "./scenarios.js";

export async function projectFixture(prefix: string) {
  const root = await makeTempDirectory(prefix);
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const config = parseHostConfig(
    ["--data-dir", join(root, "data"), "--agent-dir", join(root, "agent"), "--port", "0"], {}, root
  );
  await ensureHostDirectories(config);
  return { root, project, config };
}

export async function pairOwner(service: HostService) {
  const pairing = await service.createPairingToken();
  const paired = await service.pair({ deviceLabel: "test" }, pairing.token);
  return {
    device: {
      deviceId: paired.deviceId,
      label: "test",
      role: "owner" as const,
      tokenHash: "test-hash",
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      revokedAt: null
    }
  };
}
