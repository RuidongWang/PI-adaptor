import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HostError } from "../errors.js";
import { allowsProviderAddress, isLoopbackHostname, parseAddress } from "./address-policy.js";

export type EndpointLookup = (hostname: string) => Promise<readonly { address: string }[]>;

export type EndpointPolicy = {
  allowPrivateHosts?: boolean;
  allowLoopback?: boolean;
  allowedHttpProviderOrigins?: readonly string[];
  lookup?: EndpointLookup | undefined;
};

export function endpointHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isConfiguredHttpProviderOrigin(url: URL, origins?: readonly string[]): boolean {
  return url.protocol === "http:" && origins?.includes(url.origin) === true;
}

export function parseEndpoint(raw: string, policy: EndpointPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HostError("INVALID_ARGUMENT", "invalid endpoint URL");
  }
  if (url.username || url.password) throw new HostError("INVALID_ARGUMENT", "credentials in URL are forbidden");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && policy.allowLoopback !== false) {
    if (isLoopbackHostname(endpointHostname(url)) || isConfiguredHttpProviderOrigin(url, policy.allowedHttpProviderOrigins)) return url;
    throw new HostError("INVALID_ARGUMENT", "HTTP provider origin must be listed in allowedHttpProviderOrigins");
  }
  throw new HostError("INVALID_ARGUMENT", "endpoint must use https");
}

export async function resolveEndpointAddresses(hostname: string, policy: EndpointPolicy & { allowPrivateNetwork?: boolean } = {}) {
  const answers = isIP(hostname) ? [{ address: hostname }] : await (policy.lookup ?? lookupAll)(hostname);
  if (!answers.length || answers.some(({ address }) => {
    const parsed = parseAddress(address);
    return !parsed || (!policy.allowPrivateHosts &&
      !allowsProviderAddress(hostname, parsed, policy.allowLoopback !== false, policy.allowPrivateNetwork));
  })) {
    throw new HostError("INVALID_ARGUMENT", "private endpoint is forbidden");
  }
  return answers.map(({ address }) => ({ address, family: isIP(address) }));
}

function lookupAll(hostname: string) {
  return lookup(hostname, { all: true });
}

export async function assertProviderEndpoint(raw: string, policy: EndpointPolicy = {}): Promise<URL> {
  const url = parseEndpoint(raw, policy);
  if (!policy.allowPrivateHosts) {
    await resolveEndpointAddresses(endpointHostname(url), {
      ...policy, allowPrivateNetwork: isConfiguredHttpProviderOrigin(url, policy.allowedHttpProviderOrigins)
    });
  }
  return url;
}
