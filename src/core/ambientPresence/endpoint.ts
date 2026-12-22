import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import {
  isStrictTailscaleIp,
  isTailscaleMagicDnsHost,
  normalizeCertFingerprintSha256,
} from "../tailscaleMesh.ts";
import { isPrivateLanHost, parseIpv6Groups } from "../workerMesh.ts";
import type {
  HomeAssistantEndpointValidationResult,
  HomeAssistantLookupAllFn,
  ResolvedLanTarget,
} from "./types.ts";

function isStrictRfc1918OrLoopbackIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = -1, b = -1] = parts;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Strictly true ONLY for loopback (`127.0.0.0/8`, `::1`), RFC1918 IPv4 (`10/8`, `172.16/12`,
 * `192.168/16`), IPv4-mapped loopback/RFC1918, or RFC 4193 IPv6 ULA (`fc00::/7`, excluding
 * Tailscale `fd7a:115c:a1e0::/48` which must take the pinned Tailscale path).
 * Explicitly rejects `169.254.0.0/16`, `fe80::/10`, `0.0.0.0`, multicast, and all public IPs.
 */
export function isStrictPrivateLanOrLoopbackIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean || clean.includes("%")) return false;
  if (isStrictTailscaleIp(clean)) return false;
  if (!isPrivateLanHost(clean)) return false;

  const kind = isIP(clean);
  if (kind === 4) {
    return isStrictRfc1918OrLoopbackIpv4(clean);
  }
  if (kind === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    // Loopback ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      const v4 = `${(g6 >>> 8) & 0xff}.${g6 & 0xff}.${(g7 >>> 8) & 0xff}.${g7 & 0xff}`;
      return isStrictRfc1918OrLoopbackIpv4(v4);
    }
    // RFC 4193 ULA fc00::/7 (excluding link-local fe80::/10 and multicast ff00::/8)
    return (g0 & 0xfe00) === 0xfc00;
  }
  return false;
}

export function canonicalIpKey(ip: string): string | null {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const kind = isIP(clean);
  if (kind === 4) return clean;
  if (kind === 6) {
    const groups = parseIpv6Groups(clean);
    if (!groups) return null;
    return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
  }
  return null;
}

/**
 * Fail-closed validator for Home Assistant endpoint URLs & optional 64-hex TLS certificate pins.
 * - `*.ts.net` and Tailscale overlay IPs (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) MUST use
 *   `https://` + a valid 64-hex DER SHA-256 certificate pin (`resolvePinnedTailscaleTarget`).
 * - Local LAN/loopback hosts MUST pass `isPrivateLanHost()` and reject public/metadata/link-local
 *   hosts, embedded credentials, paths, queries, and downgraded `http://` + TLS pins.
 */
export function validateHomeAssistantEndpoint(
  rawUrl: string,
  rawCertSha256?: string | null,
): HomeAssistantEndpointValidationResult {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || trimmed.length > 1024) {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Home Assistant endpoint URL must be a non-empty http:// or https:// URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Malformed Home Assistant endpoint URL.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Unsupported Home Assistant URL scheme "${parsed.protocol}".`,
    };
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== "/")
  ) {
    return {
      ok: false,
      code: "forbidden-url-parts",
      reason:
        "Home Assistant endpoint URL must contain only scheme://host[:port] with no credentials, path, query, or fragment.",
    };
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Home Assistant port (${port}) must be between 1 and 65535.`,
    };
  }

  let normalizedPin: string | null = null;
  if (rawCertSha256 !== undefined && rawCertSha256 !== null && rawCertSha256.trim() !== "") {
    normalizedPin = normalizeCertFingerprintSha256(rawCertSha256);
    if (!normalizedPin) {
      return {
        ok: false,
        code: "invalid-cert-pin",
        reason: "Home Assistant TLS certificate pin must be a valid 64-hex DER SHA-256 digest.",
      };
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const hostForOrigin = isIP(host) === 6 ? `[${host}]` : host;
  const normalizedOrigin = `${parsed.protocol}//${hostForOrigin}:${port}`;

  const isTsMagicDns = isTailscaleMagicDnsHost(host);
  const isTsIp = isStrictTailscaleIp(host);
  if (isTsMagicDns || isTsIp) {
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        code: "insecure-tailscale-http",
        reason: `Refused plaintext ${parsed.protocol} Tailscale Home Assistant endpoint "${host}": pinned https:// is strictly required.`,
      };
    }
    if (!normalizedPin) {
      return {
        ok: false,
        code: "missing-tailscale-pin",
        reason: `Refused Tailscale Home Assistant endpoint "${host}": a 64-hex DER SHA-256 certificate pin is strictly required.`,
      };
    }
    return {
      ok: true,
      mode: "tailscale",
      protocol: "https:",
      host,
      port,
      normalizedOrigin,
      certSha256: normalizedPin,
    };
  }

  // Local LAN / loopback validation (strictly rejects public hosts, 169.254/16, fe80::/10, etc.)
  const ipKind = isIP(host);
  const hostAllowed =
    ipKind === 4 || ipKind === 6
      ? isStrictPrivateLanOrLoopbackIp(host)
      : isPrivateLanHost(host);
  if (!hostAllowed) {
    return {
      ok: false,
      code: "disallowed-host",
      reason: `Refused Home Assistant host "${host}": only private LAN/loopback (RFC1918, loopback, *.local) or pinned Tailscale (*.ts.net, 100.64.0.0/10, fd7a:115c:a1e0::/48) targets are permitted.`,
    };
  }

  if (parsed.protocol === "http:" && normalizedPin) {
    return {
      ok: false,
      code: "tls-pin-on-http",
      reason: `Refused plaintext http:// Home Assistant target "${host}" with a TLS certificate pin; use https://.`,
    };
  }

  return {
    ok: true,
    mode: "lan",
    protocol: parsed.protocol,
    host,
    port,
    normalizedOrigin,
    certSha256: normalizedPin,
  };
}

export async function resolvePrivateLanTarget(
  validated: Extract<HomeAssistantEndpointValidationResult, { ok: true; mode: "lan" }>,
  lookupAll?: HomeAssistantLookupAllFn,
): Promise<ResolvedLanTarget> {
  const verifiedAddresses: LookupAddress[] = [];
  const seenKeys = new Set<string>();
  const ipKind = isIP(validated.host);

  if (ipKind === 4 || ipKind === 6) {
    if (!isStrictPrivateLanOrLoopbackIp(validated.host)) {
      throw new Error(
        `Refused Home Assistant IP "${validated.host}": not a private LAN or loopback address.`,
      );
    }
    const key = canonicalIpKey(validated.host);
    if (!key) throw new Error(`Invalid Home Assistant IP "${validated.host}".`);
    seenKeys.add(key);
    verifiedAddresses.push({ address: validated.host, family: ipKind });
  } else {
    const resolver: HomeAssistantLookupAllFn =
      lookupAll ?? (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
    const rawRecords = await resolver(validated.host);
    if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
      throw new Error(
        `Refused Home Assistant host "${validated.host}": DNS resolution returned no addresses.`,
      );
    }
    for (const entry of rawRecords) {
      const addr = (typeof entry === "string" ? entry : entry?.address ?? "")
        .trim()
        .replace(/^\[|\]$/g, "");
      const detectedFamily = isIP(addr);
      if (
        (detectedFamily !== 4 && detectedFamily !== 6) ||
        !isStrictPrivateLanOrLoopbackIp(addr)
      ) {
        throw new Error(
          `Refused Home Assistant host "${validated.host}": resolved to disallowed non-private/metadata/link-local address "${addr || "unknown"}".`,
        );
      }
      if (
        typeof entry !== "string" &&
        entry.family !== undefined &&
        entry.family !== 0 &&
        entry.family !== detectedFamily
      ) {
        throw new Error(
          `Refused Home Assistant host "${validated.host}": mismatched DNS family (${entry.family}) for "${addr}".`,
        );
      }
      const key = canonicalIpKey(addr);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      verifiedAddresses.push({ address: addr, family: detectedFamily });
    }
    if (verifiedAddresses.length === 0) {
      throw new Error(
        `Refused Home Assistant host "${validated.host}": no valid private LAN/loopback addresses found.`,
      );
    }
  }

  const host = validated.host;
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
        new Error(`Pinned LAN lookup refused mismatched hostname "${requestedHost}".`),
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
        new Error(`Pinned LAN lookup found no IPv${String(reqFamily)} address for "${host}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    if (options?.all) {
      const list = candidates.map((entry) => ({ address: entry.address, family: entry.family }));
      queueMicrotask(() => callback(null, list));
      return;
    }
    const chosen = candidates[0];
    if (!chosen) {
      const err = Object.assign(new Error(`No pinned LAN address for "${host}".`), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    queueMicrotask(() => callback(null, chosen.address, chosen.family));
  };

  return {
    host,
    port: validated.port,
    protocol: validated.protocol,
    certSha256: validated.certSha256,
    addresses: Object.freeze(verifiedAddresses),
    pinnedIpKeys: seenKeys,
    lookup: pinnedLookup,
  };
}

export function createAbortError(message = "Home Assistant scene dispatch aborted."): Error {
  return Object.assign(new Error(message), { name: "AbortError", code: "ABORT_ERR" });
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    (error as NodeJS.ErrnoException).code === "ABORT_ERR" ||
    error.message.includes("aborted")
  );
}

export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw createAbortError();
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      promise.catch(() => undefined);
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => undefined);
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  }
}
