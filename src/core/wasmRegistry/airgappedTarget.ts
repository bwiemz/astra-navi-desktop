import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import {
  isStrictTailscaleIp,
  isTailscaleCgnatIpv4,
  isTailscaleIpv6,
  isTailscaleMagicDnsHost,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
} from "../tailscaleMesh.ts";
import { parseIpv6Groups } from "../workerMesh.ts";
import { hasControlChars } from "./schemas.ts";
import type {
  AirgappedHttpsCatalogConfig,
  AirgappedLookupAllFn,
  ResolvedAirgappedLanTarget,
} from "./types.ts";

/**
 * Private-LAN / Tailscale IP validation and TOCTOU-free pinned DNS target resolution
 * for air-gapped HTTPS catalogs. (TLS transport stays in `src/core/wasmRegistry.ts`.)
 */

/**
 * Unwraps IPv4-mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:xxxx:yyyy`) so metadata/public IPv4
 * addresses can never sneak past IPv6 checks.
 */
function unwrapMappedIpv4(ip: string): string | null {
  const lower = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted?.[1] && isIP(dotted[1]) === 4) {
    return dotted[1];
  }
  const hexPair = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair?.[1] && hexPair[2]) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    if (Number.isInteger(hi) && Number.isInteger(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

/**
 * Strict private-LAN / Tailscale IP validator for Air-Gapped LAN Catalogs:
 * - PERMITS: RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), Tailscale CGNAT (`100.64/10`),
 *   Tailscale IPv6 ULA (`fd7a:115c:a1e0::/48`), RFC 4193 private IPv6 ULA (`fc00::/7`), and
 *   optionally loopback (`127.0.0.0/8`, `::1`).
 * - STRICTLY REJECTS: ALL public IPv4/IPv6 (zero SSRF), cloud metadata / link-local
 *   `169.254.0.0/16` (including `169.254.169.254` and `::ffff:169.254.169.254`), IPv6 link-local
 *   `fe80::/10`, multicast, `0.0.0.0`, `::`, and non-IP strings.
 */
export function isAllowedAirgappedLanIp(
  rawIp: string,
  options: { allowLoopback?: boolean } = {},
): boolean {
  const allowLoopback = options.allowLoopback ?? true;
  const clean = rawIp.trim().replace(/^\[|\]$/g, "");
  if (!clean || clean.includes("%")) return false;

  const mappedV4 = unwrapMappedIpv4(clean);
  if (mappedV4) {
    return isAllowedAirgappedLanIp(mappedV4, options);
  }

  const kind = isIP(clean);
  if (kind === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a = -1, b = -1] = parts;
    // Explicitly refuse 169.254.0.0/16 cloud metadata / link-local, 0.0.0.0/8, multicast, public.
    if (a === 169 && b === 254) return false;
    if (a === 127) return allowLoopback;
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      isTailscaleCgnatIpv4(clean)
    );
  }

  if (kind === 6) {
    const lower = clean.toLowerCase();
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") {
      return allowLoopback;
    }
    // `isWireGuardPrivateIp` allows `::1` and RFC 4193 `fc00::/7` (incl. Tailscale `fd7a:115c:a1e0::/48`)
    // and rejects `fe80::/10` link-local, multicast, and all global public IPv6.
    return isTailscaleIpv6(lower) || isWireGuardPrivateIp(lower);
  }

  return false;
}

export function canonicalIpKey(ip: string): string | null {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = unwrapMappedIpv4(clean);
  const effective = mapped ?? clean;
  const kind = isIP(effective);
  if (kind === 4) return effective;
  if (kind === 6) {
    const groups = parseIpv6Groups(effective);
    return groups ? groups.map((g) => g.toString(16).padStart(4, "0")).join(":") : effective;
  }
  return null;
}

/**
 * Validates and resolves an Air-Gapped LAN / Tailscale HTTPS catalog base URL with mandatory
 * 64-hex DER SHA-256 cert pinning and TOCTOU-free pinned DNS `lookup`.
 */
export async function resolveAirgappedLanTarget(
  config: AirgappedHttpsCatalogConfig,
): Promise<ResolvedAirgappedLanTarget> {
  const rawUrl = typeof config.baseUrl === "string" ? config.baseUrl.trim() : "";
  if (!rawUrl || rawUrl.length > 2048 || hasControlChars(rawUrl) || rawUrl.includes("\\")) {
    throw new Error("Refused air-gapped catalog: invalid or empty baseUrl.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Refused air-gapped catalog: malformed baseUrl.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `Refused air-gapped catalog "${rawUrl}": strictly requires https:// (plaintext ${parsed.protocol} is forbidden).`,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      "Refused air-gapped catalog: baseUrl must not include credentials, query string, or fragment.",
    );
  }
  if (parsed.pathname.includes("..") || /%2e/i.test(rawUrl)) {
    throw new Error("Refused air-gapped catalog: path traversal is forbidden in baseUrl.");
  }

  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Refused air-gapped catalog: invalid port ${port}.`);
  }

  const normalizedPin = normalizeCertFingerprintSha256(config.expectedCertSha256);
  if (!normalizedPin) {
    throw new Error(
      "Refused air-gapped catalog: a valid 64-hex DER SHA-256 TLS certificate pin is strictly required.",
    );
  }

  const allowLoopback = config.allowLoopback ?? true;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) {
    throw new Error("Refused air-gapped catalog: empty hostname.");
  }

  const isMagicDns = isTailscaleMagicDnsHost(host);
  const literalFamily = isIP(host);
  const verifiedAddresses: LookupAddress[] = [];
  const seenKeys = new Set<string>();

  if (literalFamily === 4 || literalFamily === 6) {
    if (!isAllowedAirgappedLanIp(host, { allowLoopback })) {
      throw new Error(
        `Refused air-gapped catalog host "${host}": public, metadata (169.254.0.0/16), or non-LAN IPs are strictly forbidden.`,
      );
    }
    verifiedAddresses.push({ address: host, family: literalFamily });
  } else {
    const lookupImpl: AirgappedLookupAllFn =
      config.lookupAll ??
      (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
    const rawRecords = await lookupImpl(host);
    if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
      throw new Error(`Refused air-gapped catalog "${host}": DNS returned no addresses.`);
    }
    for (const entry of rawRecords) {
      const addr = (typeof entry === "string" ? entry : entry?.address ?? "")
        .trim()
        .replace(/^\[|\]$/g, "");
      const detectedFamily = isIP(addr);
      const ipAllowed = isMagicDns
        ? isStrictTailscaleIp(addr)
        : isAllowedAirgappedLanIp(addr, { allowLoopback });
      if ((detectedFamily !== 4 && detectedFamily !== 6) || !ipAllowed) {
        throw new Error(
          `Refused air-gapped catalog "${host}": resolved to disallowed address "${addr || "unknown"}" (public/metadata/non-LAN IPs are blocked).`,
        );
      }
      const key = canonicalIpKey(addr);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      verifiedAddresses.push({ address: addr, family: detectedFamily });
    }
    if (verifiedAddresses.length === 0) {
      throw new Error(`Refused air-gapped catalog "${host}": no valid private LAN/Tailscale addresses.`);
    }
  }

  const primaryAddress = verifiedAddresses[0]?.address;
  if (!primaryAddress) {
    throw new Error(`Refused air-gapped catalog "${host}": no verified address.`);
  }

  const pinnedLookup: LookupFunction = (
    requestedHost: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const cleanReq = requestedHost.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (cleanReq !== host) {
      const err = Object.assign(
        new Error(`Pinned LAN catalog lookup refused mismatched hostname "${requestedHost}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    const reqFamily = options?.family;
    const candidates =
      reqFamily === 4 || reqFamily === 6
        ? verifiedAddresses.filter((entry) => entry.family === reqFamily)
        : verifiedAddresses;
    if (candidates.length === 0) {
      const err = Object.assign(
        new Error(`Pinned LAN catalog lookup found no IPv${String(reqFamily)} address for "${host}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    if (options?.all) {
      queueMicrotask(() =>
        callback(
          null,
          candidates.map((e) => ({ address: e.address, family: e.family })),
        ),
      );
      return;
    }
    const chosen = candidates[0];
    if (!chosen) {
      const err = Object.assign(new Error(`No pinned address for "${host}".`), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    queueMicrotask(() => callback(null, chosen.address, chosen.family));
  };

  let basePathEnd = parsed.pathname.length;
  while (basePathEnd > 0 && parsed.pathname.charCodeAt(basePathEnd - 1) === 47) {
    basePathEnd -= 1;
  }
  const basePath = parsed.pathname.slice(0, basePathEnd);
  const hostForUrl = isIP(host) === 6 ? `[${host}]` : host;
  return {
    normalizedBaseUrl: `https://${hostForUrl}:${port}${basePath}`,
    host,
    port,
    basePath,
    certFingerprintSha256: normalizedPin,
    addresses: Object.freeze(verifiedAddresses.map((e) => ({ ...e }))),
    primaryAddress,
    ...(literalFamily === 0 ? { servername: host } : {}),
    lookup: pinnedLookup,
  };
}
