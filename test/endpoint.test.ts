import { describe, expect, it } from "vitest";
import { assertProviderEndpoint } from "../src/security/endpoint.js";

describe("endpoint policy", () => {
  it("defaults to HTTPS outside loopback and honors explicit private-host policy", async () => {
    await expect.soft(assertProviderEndpoint("http://example.com")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT"
    });
    await expect.soft(assertProviderEndpoint("https://10.0.0.1/v1")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT"
    });

    for (const raw of [
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "https://127.0.0.1/v1",
      "http://[::1]:8080"
    ]) {
      await expect.soft(assertProviderEndpoint(raw)).resolves.toBeInstanceOf(URL);
    }

    await expect.soft(
      assertProviderEndpoint("https://127.0.0.1/v1", { allowPrivateHosts: true })
    ).resolves.toBeInstanceOf(URL);
  });

  it("requires an exact HTTP origin and never permits system addresses", async () => {
    const policy = {
      allowedHttpProviderOrigins: ["http://models.internal:8080"],
      lookup: async () => [{ address: "192.168.1.20" }]
    };
    await expect.soft(assertProviderEndpoint("http://models.internal:8080/v1", policy)).resolves.toBeInstanceOf(URL);
    for (const baseUrl of ["http://models.internal:8081/v1", "http://other.internal:8080/v1", "https://models.internal:8080/v1"]) {
      await expect.soft(assertProviderEndpoint(baseUrl, policy), baseUrl).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }

    const origin = "http://models.internal:8080";
    for (const address of ["0.0.0.0", "127.0.0.1", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "::ffff:192.168.1.20"]) {
      await expect.soft(assertProviderEndpoint(`${origin}/v1`, {
        allowedHttpProviderOrigins: [origin], lookup: async () => [{ address }]
      }), address).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });
});
