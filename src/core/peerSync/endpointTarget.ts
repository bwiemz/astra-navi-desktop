import { isIP } from "node:net";
import { isTailscaleMagicDnsHost } from "../tailscaleMesh.ts";
import { isPrivateLanHost, parseIpv6Groups } from "../workerMesh.ts";
import type { SyncEndpointTargetResult } from "./types.ts";

const SHA256_PIN_HEX_RE = /^[0-9a-f]{64}$/i;
const SHA256_PIN_COLON_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){31}$/i;

/**
 * Validates and normalizes a DER SHA-256 TLS certificate fingerprint pin to 64 lowercase hex chars.
 * Accepts continuous 64-hex or 32 colon-separated hex octets; returns `null` otherwise.
 */
export function normalizeSyncTlsPin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SHA256_PIN_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  if (SHA256_PIN_COLON_RE.test(trimmed)) return trimmed.replaceAll(":", "").toLowerCase();
  return null;
}

/** True only for loopback hosts (`127.0.0.0/8`, `::1`, `::ffff:127.x.y.z`, `localhost`). */
export function isLoopbackSyncHost(rawHost: string): boolean {
  const clean = rawHost.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!clean) return false;
  if (clean === "localhost" || clean === "::1") return true;
  if (isIP(clean) === 4) return clean.startsWith("127.");
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true;
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ((g6 >>> 8) & 0xff) === 127;
  }
  return false;
}

function extractUrlTlsPin(url: URL): { pin: string | null; invalid: boolean } {
  const candidates: string[] = [];
  const collect = (params: URLSearchParams): void => {
    for (const key of ["pin", "fp", "sha256"]) {
      for (const value of params.getAll(key)) {
        candidates.push(value);
      }
    }
  };
  if (url.hash.length > 1) {
    collect(new URLSearchParams(url.hash.slice(1)));
  }
  if (url.search.length > 1) {
    collect(url.searchParams);
  }
  if (candidates.length === 0) return { pin: null, invalid: false };
  let resolved: string | null = null;
  for (const raw of candidates) {
    const norm = normalizeSyncTlsPin(raw);
    if (!norm) return { pin: null, invalid: true };
    if (resolved !== null && resolved !== norm) return { pin: null, invalid: true };
    resolved = norm;
  }
  return { pin: resolved, invalid: false };
}

/**
 * Parses and validates a peer sync endpoint URL with strict transport security:
 * - Only private LAN, loopback, or dedicated Tailscale `*.ts.net` MagicDNS hosts are permitted
 *   (without ever widening global `isPrivateLanHost()`).
 * - Plaintext `http://` is strictly restricted to loopback (`127.0.0.1`, `::1`, `localhost`).
 * - `https://` strictly requires a valid 64-hex DER SHA-256 TLS certificate pin (either via
 *   `explicitTlsPin` or embedded `#pin=<64-hex>` / `?fp=<64-hex>`) and never downgrades to HTTP.
 */
export function parseSyncEndpointTarget(
  rawEndpoint: string,
  explicitTlsPin?: string,
): SyncEndpointTargetResult {
  let url: URL;
  try {
    url = new URL(rawEndpoint.trim());
  } catch {
    return { ok: false, code: "invalid-url", reason: "Malformed sync endpoint URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Unsupported sync endpoint protocol "${url.protocol}".`,
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      code: "invalid-url",
      reason: "Sync endpoint URL must not include credentials.",
    };
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
  const isTailscaleMagicDns = isTailscaleMagicDnsHost(host);
  if (!isPrivateLanHost(host) && !isTailscaleMagicDns) {
    return {
      ok: false,
      code: "disallowed-host",
      reason: `Refused sync target "${host}": only private LAN / loopback / Tailscale hosts are permitted.`,
    };
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: "invalid-url",
      reason: `Sync endpoint port (${port}) must be between 1 and 65535.`,
    };
  }

  const urlPinInfo = extractUrlTlsPin(url);
  if (urlPinInfo.invalid) {
    return {
      ok: false,
      code: "missing-or-invalid-tls-pin",
      reason: `Sync endpoint "${host}" carries a malformed or conflicting SHA-256 TLS certificate pin.`,
    };
  }
  let explicitPin: string | null = null;
  if (explicitTlsPin !== undefined && explicitTlsPin.trim() !== "") {
    explicitPin = normalizeSyncTlsPin(explicitTlsPin);
    if (!explicitPin) {
      return {
        ok: false,
        code: "missing-or-invalid-tls-pin",
        reason: `Sync target "${host}" requires a valid 64-hex SHA-256 TLS certificate fingerprint pin.`,
      };
    }
  }

  const hostForUrl = isIP(host) === 6 ? `[${host}]` : host;
  if (url.protocol === "http:") {
    if (explicitPin || urlPinInfo.pin) {
      return {
        ok: false,
        code: "tls-pin-on-http",
        reason: `Refused plaintext http:// sync target "${host}" with a TLS pin; use https://.`,
      };
    }
    if (!isLoopbackSyncHost(host)) {
      return {
        ok: false,
        code: "insecure-non-loopback-http",
        reason: `Refused plaintext http:// sync target "${host}": non-loopback LAN/mesh sync strictly requires pinned https://.`,
      };
    }
    return {
      ok: true,
      protocol: "http:",
      host,
      port,
      isTailscaleMagicDns: false,
      normalizedEndpoint: `http://${hostForUrl}:${port}`,
    };
  }

  if (explicitPin && urlPinInfo.pin && explicitPin !== urlPinInfo.pin) {
    return {
      ok: false,
      code: "missing-or-invalid-tls-pin",
      reason: `Conflicting TLS certificate pins provided for HTTPS sync target "${host}".`,
    };
  }
  const resolvedPin = explicitPin ?? urlPinInfo.pin;
  if (!resolvedPin) {
    return {
      ok: false,
      code: "missing-or-invalid-tls-pin",
      reason: `Refused HTTPS sync target "${host}": a valid 64-hex SHA-256 TLS certificate fingerprint pin is strictly required.`,
    };
  }
  return {
    ok: true,
    protocol: "https:",
    host,
    port,
    tlsCertSha256: resolvedPin,
    isTailscaleMagicDns,
    normalizedEndpoint: `https://${hostForUrl}:${port}#pin=${resolvedPin}`,
  };
}
