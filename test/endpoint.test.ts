import { describe, expect, it } from "vitest";
import { assertProviderEndpoint } from "../src/security/endpoint.js";

describe("endpoint policy", () => {
  it("requires HTTPS outside loopback, exact HTTP origins and safe resolved addresses", async () => {
    const cases = [
      ["http://example.com", false],
      ["https://10.0.0.1/v1", false],
      ["http://localhost:8080", true],
      ["http://127.0.0.1:8080", true],
      ["https://127.0.0.1/v1", true],
      ["http://[::1]:8080", true]
    ] as const;
    for (const [raw, allowed] of cases) {
      const check = expect.soft(assertProviderEndpoint(raw), raw);
      if (allowed) await check.resolves.toBeInstanceOf(URL);
      else await check.rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    await expect.soft(assertProviderEndpoint("https://127.0.0.1/v1", { allowPrivateHosts: true })).resolves.toBeInstanceOf(URL);

    const origin = "http://models.internal:8080";
    const policy = {
      allowedHttpProviderOrigins: [origin],
      lookup: async () => [{ address: "192.168.1.20" }]
    };
    await expect.soft(assertProviderEndpoint("http://models.internal:8080/v1", policy)).resolves.toBeInstanceOf(URL);
    for (const baseUrl of ["http://models.internal:8081/v1", "http://other.internal:8080/v1", "https://models.internal:8080/v1"]) {
      await expect.soft(assertProviderEndpoint(baseUrl, policy), baseUrl).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }

    for (const address of ["0.0.0.0", "127.0.0.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "::ffff:192.168.1.20"]) {
      await expect.soft(assertProviderEndpoint(`${origin}/v1`, {
        allowedHttpProviderOrigins: [origin], lookup: async () => [{ address }]
      }), address).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });
});
