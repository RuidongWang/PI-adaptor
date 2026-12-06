import { describe, expect, it } from "vitest";
import { assertProviderEndpoint } from "../src/security/endpoint.js";

describe("endpoint policy", () => {
  it("rejects non-https endpoints for non-loopback hosts", async () => {
    await expect(assertProviderEndpoint("http://example.com")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT"
    });
    await expect(assertProviderEndpoint("https://10.0.0.1/v1")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT"
    });
  });

  it("allows the loopback model gateway over http and https", async () => {
    for (const raw of [
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "https://127.0.0.1/v1",
      "http://[::1]:8080"
    ]) {
      await expect(assertProviderEndpoint(raw)).resolves.toBeInstanceOf(URL);
    }
  });

  it("allows the configured HTTP origin on its exact port", async () => {
    const policy = {
      allowedHttpProviderOrigins: ["http://models.internal:8080"],
      lookup: async () => [{ address: "192.168.1.20" }]
    };
    await expect(assertProviderEndpoint("http://models.internal:8080/v1", policy)).resolves.toBeInstanceOf(URL);
    for (const baseUrl of ["http://models.internal:8081/v1", "http://other.internal:8080/v1", "https://models.internal:8080/v1"]) {
      await expect(assertProviderEndpoint(baseUrl, policy), baseUrl).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });

  it("keeps system addresses blocked for explicitly configured HTTP providers", async () => {
    const origin = "http://models.internal:8080";
    for (const address of ["0.0.0.0", "127.0.0.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "::ffff:192.168.1.20"]) {
      await expect(assertProviderEndpoint(`${origin}/v1`, {
        allowedHttpProviderOrigins: [origin], lookup: async () => [{ address }]
      }), address).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });

  it("still honours the explicit private-host policy", async () => {
    await expect(
      assertProviderEndpoint("https://127.0.0.1/v1", { allowPrivateHosts: true })
    ).resolves.toBeInstanceOf(URL);
  });
});
