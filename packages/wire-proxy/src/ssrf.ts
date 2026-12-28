import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { LLMCheckError } from "@llmcheck/spec";

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = (acc * 256 + n) >>> 0;
  }
  return acc;
}

function isPrivateIpv4Uint32(n: number): boolean {
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT RFC 6598)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const withoutZone = rawIp.split("%")[0]!.toLowerCase();
  if (!withoutZone) return null;

  // Handle embedded IPv4 suffix like ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254
  let expanded = withoutZone;
  if (withoutZone.includes(".")) {
    const lastColon = withoutZone.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Part = withoutZone.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(v4Part);
    if (v4Num === null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    expanded = `${withoutZone.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  const left = parseSide(halves[0]!);
  const right = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!left || !right) return null;

  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g);
  }
  return acc;
}

function isPrivateIpv6BigInt(v: bigint): boolean {
  if (v === 0n || v === 1n) return true; // :: (unspecified) and ::1 (loopback)

  const prefix96 = v >> 32n;
  const lower32 = Number(v & 0xffffffffn);

  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> check embedded IPv4 accurately (allows public ::ffff:8.8.8.8!)
  if (prefix96 === 0xffffn) {
    return isPrivateIpv4Uint32(lower32);
  }
  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765: 0:0:0:0:ffff:0:a.b.c.d) -> check embedded IPv4
  if (prefix96 === 0xffff_0000n) {
    return isPrivateIpv4Uint32(lower32);
  }
  // 2002::/16 (6to4, RFC 3056: 2002:aabb:ccdd:: embeds IPv4 aa.bb.cc.dd in bits 80..111)
  if (v >> 112n === 0x2002n) {
    return isPrivateIpv4Uint32(Number((v >> 80n) & 0xffffffffn));
  }
  // ::/96 (deprecated IPv4-compatible IPv6, e.g. ::127.0.0.1 / ::7f00:1)
  if (prefix96 === 0n) {
    return isPrivateIpv4Uint32(lower32);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix, RFC 6052) -> check embedded IPv4
  if (prefix96 === 0x0064_ff9b_0000_0000_0000_0000n) {
    return isPrivateIpv4Uint32(lower32);
  }
  // 64:ff9b:1::/48 (NAT64 local-use prefix, RFC 8215)
  if (v >> 80n === 0x0064_ff9b_0001n) {
    return true;
  }
  // 100::/64 (discard-only, RFC 6666)
  if (v >> 64n === 0x0100_0000_0000_0000n) {
    return true;
  }
  // 2001:db8::/32 (documentation, RFC 3849)
  if (v >> 96n === 0x2001_0db8n) {
    return true;
  }

  const top16 = Number((v >> 112n) & 0xffffn);
  // fc00::/7 (Unique Local Addresses: fc00..fdff)
  if ((top16 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local: fe80..febf)
  if ((top16 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated Site-Local: fec0..feff)
  if ((top16 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((top16 & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const withoutZone = clean.split("%")[0] ?? "";
  const kind = isIP(withoutZone);
  if (kind === 4) {
    const num = parseIpv4ToUint32(withoutZone);
    return num === null ? true : isPrivateIpv4Uint32(num);
  }
  if (kind === 6) {
    const num = parseIpv6ToBigInt(clean);
    return num === null ? true : isPrivateIpv6BigInt(num);
  }
  return false;
}

export async function validateOutboundUrl(
  rawUrl: string,
  options: {
    readonly blockPrivateNetwork?: boolean;
    readonly allowWs?: boolean;
  } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Invalid outbound URL: ${rawUrl}`,
    );
  }

  const allowedProtocols = options.allowWs
    ? new Set(["http:", "https:", "ws:", "wss:"])
    : new Set(["http:", "https:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Unsupported URL protocol "${parsed.protocol}"`,
    );
  }

  if (!options.blockPrivateNetwork) {
    return parsed;
  }

  const host = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local")
  ) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Private/loopback host "${host}" blocked by SSRF protection`,
    );
  }

  const hostNoZone = host.split("%")[0] ?? host;
  if (isIP(hostNoZone) !== 0) {
    if (isPrivateIpAddress(host)) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Private/metadata IP "${host}" blocked by SSRF protection`,
      );
    }
    return parsed;
  }

  try {
    const records = await lookup(host, { all: true });
    if (records.length === 0) {
      throw new LLMCheckError(
        "NETWORK_ERROR",
        `Host "${host}" returned zero DNS records under SSRF protection`,
      );
    }
    for (const rec of records) {
      if (isPrivateIpAddress(rec.address)) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          `Host "${host}" resolves to private IP ${rec.address} (blocked by SSRF protection)`,
        );
      }
    }
  } catch (err) {
    if (err instanceof LLMCheckError) throw err;
    throw new LLMCheckError(
      "NETWORK_ERROR",
      `Failed to resolve host "${host}" under SSRF protection`,
    );
  }

  return parsed;
}
