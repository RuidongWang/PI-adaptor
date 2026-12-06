import { isIP } from "node:net";

export type ParsedAddress = {
  version: 4 | 6;
  canonical: string;
  ipv4: number;
  words: number[];
};

/** Loopback gateways may be plain HTTP: the request never leaves the host. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "").toLowerCase();
  return host === "localhost"
    || host.endsWith(".localhost")
    || host === "127.0.0.1"
    || host === "::1"
    || host === "0:0:0:0:0:0:0:1";
}

function parseIPv4(address: string): number | null {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return null;
  const parts = address.split(".");
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function parseIPv6Groups(part: string): number[] | null {
  if (part === "") return [];
  const tokens = part.split(":");
  const groups: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.includes(".")) {
      if (index !== tokens.length - 1) return null;
      const ipv4 = parseIPv4(token);
      if (ipv4 === null) return null;
      groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
  }
  return groups;
}

function canonicalIPv6(words: readonly number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  let index = 0;
  while (index < 8) {
    if (words[index] !== 0) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < 8 && words[index] === 0) index += 1;
    const length = index - start;
    if (length >= 2 && length > bestLength) {
      bestStart = start;
      bestLength = length;
    }
  }
  let output = "";
  index = 0;
  while (index < 8) {
    if (index === bestStart) {
      output += "::";
      index += bestLength;
      continue;
    }
    if (output !== "" && !output.endsWith("::")) output += ":";
    output += words[index]?.toString(16) ?? "0";
    index += 1;
  }
  return output;
}

export function parseAddress(address: string): ParsedAddress | null {
  if (address.includes("%")) return null;
  const ipv4 = parseIPv4(address);
  if (ipv4 !== null) {
    return { version: 4, canonical: address, ipv4, words: [] };
  }
  if (isIP(address) !== 6) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = parseIPv6Groups(halves[0] ?? "");
  const right = parseIPv6Groups(halves[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const words = [...left, ...Array<number>(Math.max(0, missing)).fill(0), ...right];
  if (words.length !== 8) return null;
  return { version: 6, canonical: canonicalIPv6(words), ipv4: 0, words };
}

function inIPv4Range(value: number, base: string, bits: number): boolean {
  const parsedBase = parseIPv4(base);
  if (parsedBase === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === ((parsedBase & mask) >>> 0);
}

const IPV4_SPECIAL_RANGES: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["100.100.100.200", 32],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];

function inIPv6Range(words: readonly number[], base: string, bits: number): boolean {
  const parsed = parseAddress(base);
  if (!parsed || parsed.version !== 6) return false;
  for (let index = 0; index < 8; index += 1) {
    const remaining = bits - index * 16;
    if (remaining <= 0) return true;
    const mask = remaining >= 16 ? 0xffff : (0xffff << (16 - remaining)) & 0xffff;
    if (((words[index] ?? 0) & mask) !== ((parsed.words[index] ?? 0) & mask)) return false;
  }
  return true;
}

const IPV6_SPECIAL_RANGES: readonly (readonly [string, number])[] = [
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:20::", 28],
  ["2001:30::", 28],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8]
];

export function addressKind(address: ParsedAddress): "public" | "private" | "transition" {
  if (address.version === 4) {
    return IPV4_SPECIAL_RANGES.some(([base, bits]) => inIPv4Range(address.ipv4, base, bits))
      ? "private"
      : "public";
  }
  // Unspecified and loopback may be named by an explicit test-only allowlist.
  if (address.canonical === "::" || address.canonical === "::1") return "private";
  // Reject IPv4-compatible, mapped, translated, and other reserved ::/64 forms even
  // when their embedded IPv4 is public. Never unmap them into a different policy path.
  if (address.words.slice(0, 4).every((word) => word === 0)) return "transition";
  return IPV6_SPECIAL_RANGES.some(([base, bits]) => inIPv6Range(address.words, base, bits))
    ? "private"
    : "public";
}

export function canonicalAllowlistEntry(entry: string): string {
  const unbracketed = entry.startsWith("[") && entry.endsWith("]")
    ? entry.slice(1, -1)
    : entry;
  const parsed = parseAddress(unbracketed);
  return (parsed?.canonical ?? unbracketed.replace(/\.$/, "")).toLowerCase();
}

function isLoopbackAddress(address: ParsedAddress): boolean {
  if (address.version === 4) return address.ipv4 >>> 24 === 127;
  return address.canonical === "::1";
}

export function privateAddressAllowed(
  hostname: string,
  address: ParsedAddress,
  allowlist: ReadonlySet<string>
): boolean {
  // Loopback gateways are a product default (localhost 模型服务), and a
  // loopback connection cannot reach anything outside the host itself. Only
  // allow it when the requested hostname is itself loopback, so a public name
  // that rebinds to 127.0.0.1 stays rejected.
  if (isLoopbackAddress(address) && isLoopbackHostname(hostname)) return true;
  return allowlist.has(canonicalAllowlistEntry(hostname)) || allowlist.has(address.canonical);
}

export function isLocalOrMetadataHostname(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") ||
    host === "local" || host.endsWith(".local") ||
    host === "metadata.google.internal" || host.endsWith(".metadata.google.internal") ||
    host === "metadata.azure.internal" || host.endsWith(".metadata.azure.internal") ||
    host === "metadata.oraclecloud.internal" || host.endsWith(".metadata.oraclecloud.internal");
}

const PROVIDER_PRIVATE_IPV4_RANGES = [
  ["10.0.0.0", 8], ["100.64.0.0", 10], ["172.16.0.0", 12], ["192.168.0.0", 16]
] as const;

function isPrivateProviderAddress(address: ParsedAddress): boolean {
  if (address.version === 4) {
    return address.canonical !== "100.100.100.200" &&
      PROVIDER_PRIVATE_IPV4_RANGES.some(([base, bits]) => inIPv4Range(address.ipv4, base, bits));
  }
  return address.canonical !== "fd00:ec2::254" && address.canonical !== "fd20:ce::254" &&
    inIPv6Range(address.words, "fc00::", 7);
}

export function allowsProviderAddress(hostname: string, address: ParsedAddress, allowLoopback: boolean, allowPrivateNetwork = false): boolean {
  if (isLoopbackHostname(hostname)) return allowLoopback && isLoopbackAddress(address);
  return !isLocalOrMetadataHostname(hostname) &&
    (addressKind(address) === "public" || (allowPrivateNetwork && isPrivateProviderAddress(address)));
}
