import { createHash, timingSafeEqual } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { isPrivateIpv4, isPublicIp } from "../netAddress.ts";
import { assertPqcTlsHandshake, buildPqcTlsClientOptions } from "../pqcTls.ts";
import { withoutSecrets } from "../secrets.ts";
import { hasUnseen, withoutUnseen } from "../unseen.ts";
import { parseIpv6Groups } from "../workerMesh.ts";

/**
 * Shared security transport & taint envelope for SA-8 Read-Only-First Live Personal Connectors:
 * - `email_draft_only` (IMAP/JMAP read-only + draft-only)
 * - `caldav_calendar` (CalDAV read-only REPORT / VCALENDAR)
 * - `github_triage` (Pinned read-only GitHub PR/Issue triage)
 * - `vault_rag` (Read-only local Obsidian/Markdown vault RAG)
 *
 * Security invariants enforced centrally:
 * 1. Strictly TLS/HTTPS (`https://` or IMAPS TLS); plaintext `http://` and plaintext IMAP refused.
 * 2. SSRF & DNS-rebinding prevention: resolves ALL A/AAAA records once, validates every IP,
 *    pins the Node `lookup` callback AND re-checks `socket.remoteAddress` on `secureConnect`.
 * 3. Cloud metadata (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `metadata.google.internal`,
 *    `fd00:ec2::254`, link-local `169.254.0.0/16` & `fe80::/10`) is ALWAYS refused — even in
 *    private-LAN-pinned mode.
 * 4. Loopback & private LAN hosts are refused unless `allowPrivateLanPinned: true` AND a full
 *    64-hex DER SHA-256 `pinnedCertSha256` is provided and verified pre-transmit on `secureConnect`
 *    via `timingSafeEqual` BEFORE a single HTTP/IMAP byte is written.
 * 5. Redirects (`3xx`) are refused so Authorization tokens and SSRF checks cannot be bypassed.
 * 6. Every fetched payload carries hard taint & Dreaming 2.0 MINJA exclusion metadata.
 */

export const LIVE_CONNECTOR_KINDS = [
  "email_draft_only",
  "caldav_calendar",
  "github_triage",
  "vault_rag",
] as const;

export type LiveConnectorKind = (typeof LIVE_CONNECTOR_KINDS)[number];

export interface LiveConnectorTaintEnvelope {
  readonly readOutsideText: true;
  readonly localOnly: true;
  readonly cloudEgressBlocked: true;
  readonly lanOwnerHandoffBlocked?: true;
  readonly sourceKind: "imported" | "vault_rag";
  readonly provenanceClass: "outside_tainted";
  readonly trust: "untrusted";
  readonly tainted: true;
  readonly outside: true;
  readonly connectorKind: LiveConnectorKind;
}

export function makeLiveConnectorTaint(
  connectorKind: LiveConnectorKind,
): LiveConnectorTaintEnvelope {
  const isVault = connectorKind === "vault_rag";
  return {
    readOutsideText: true,
    localOnly: true,
    cloudEgressBlocked: true,
    ...(isVault ? { lanOwnerHandoffBlocked: true as const } : {}),
    sourceKind: isVault ? "vault_rag" : "imported",
    provenanceClass: "outside_tainted",
    trust: "untrusted",
    tainted: true,
    outside: true,
    connectorKind,
  };
}

export type ConnectorSecurityErrorCode =
  | "INVALID_URL"
  | "PLAINTEXT_FORBIDDEN"
  | "EMBEDDED_CREDENTIALS_FORBIDDEN"
  | "SSRF_METADATA_BLOCKED"
  | "SSRF_PRIVATE_OR_LOOPBACK_BLOCKED"
  | "PIN_REQUIRED"
  | "PIN_INVALID"
  | "PIN_MISMATCH"
  | "DNS_RESOLUTION_FAILED"
  | "DNS_REBINDING_BLOCKED"
  | "REDIRECT_BLOCKED"
  | "RESPONSE_TOO_LARGE"
  | "TIMEOUT"
  | "WRITE_OPERATION_FORBIDDEN";

export class ConnectorSecurityError extends Error {
  readonly code: ConnectorSecurityErrorCode;

  constructor(code: ConnectorSecurityErrorCode, message: string) {
    super(withoutSecrets(message));
    this.name = "ConnectorSecurityError";
    this.code = code;
  }
}

export type ConnectorDnsLookupAllFn = (
  hostname: string,
) => Promise<readonly { address: string; family: 4 | 6 }[]>;

export type ConnectorLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

export interface ConnectorResolvedTarget {
  readonly host: string;
  readonly port: number;
  readonly addresses: readonly { address: string; family: 4 | 6 }[];
  readonly primaryAddress: string;
  readonly servername?: string;
  readonly expectedPinSha256: string | null;
  readonly isPrivateLanPinned: boolean;
  readonly lookup: ConnectorLookupFn;
}

export interface ConnectorResolvedHttpsTarget extends ConnectorResolvedTarget {
  readonly url: URL;
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
}

export interface ConnectorHostValidationOptions {
  host: string;
  port: number;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  requirePin?: boolean;
  lookupAll?: ConnectorDnsLookupAllFn;
}

export interface ConnectorHttpsRequestOptions {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  requirePin?: boolean;
  caCertPem?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  lookupAll?: ConnectorDnsLookupAllFn;
  createConnection?: (opts: {
    host: string;
    port: number;
    servername?: string;
    lookup: ConnectorLookupFn;
    addresses: readonly { address: string; family: 4 | 6 }[];
  }) => Socket;
}

export interface ConnectorHttpsResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
  remoteAddress: string;
  certSha256: string | null;
}

export interface ConnectorTlsConnectOptions {
  host: string;
  port: number;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  requirePin?: boolean;
  caCertPem?: string;
  timeoutMs?: number;
  lookupAll?: ConnectorDnsLookupAllFn;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const BLOCKED_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
  "169.254.169.254",
  "169.254.170.2",
  "169.254.169.253",
  "100.100.100.200",
  "fd00:ec2::254",
]);

export function normalizeCertPinSha256(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

export function computeCertDerSha256(rawDer: Buffer): string {
  return createHash("sha256").update(rawDer).digest("hex").toLowerCase();
}

export function certPinsEqual(actualHex: string, expectedHex: string): boolean {
  const a = normalizeCertPinSha256(actualHex);
  const b = normalizeCertPinSha256(expectedHex);
  if (a.length !== 64 || b.length !== 64) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function stripBracketsAndTrailingDots(rawHost: string): string {
  const trimmed = rawHost.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const withoutZone = trimmed.split("%")[0] ?? trimmed;
  return withoutZone.replace(/(?<!\.)\.+$/, "");
}

function formatIpv4FromGroups(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4(ip: string): string | null {
  const groups = parseIpv6Groups(ip);
  if (!groups) return null;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const zero5 = zero4 && g4 === 0;
  if (zero5 && g5 === 0xffff) return formatIpv4FromGroups(g6, g7);
  if (zero4 && g4 === 0xffff && g5 === 0) return formatIpv4FromGroups(g6, g7);
  if (zero5 && g5 === 0 && !(g6 === 0 && (g7 === 0 || g7 === 1))) {
    return formatIpv4FromGroups(g6, g7);
  }
  if (g0 === 0x2002) return formatIpv4FromGroups(g1, g2);
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) {
    return formatIpv4FromGroups(g6, g7);
  }
  return null;
}

function isLinkLocalOrMetadataIpv4(addr: string): boolean {
  if (isIP(addr) !== 4) return false;
  if (addr.startsWith("169.254.")) return true;
  if (addr === "100.100.100.200") return true;
  const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
  if (first === 0 || first >= 224) return true;
  return false;
}

/**
 * True for cloud metadata endpoints, link-local addresses (`169.254.0.0/16`, `fe80::/10`),
 * multicast, or unspecified addresses (`0.0.0.0`, `::`). Always blocked regardless of pinning.
 */
export function isBlockedCloudMetadataOrLinkLocal(hostOrIp: string): boolean {
  const clean = stripBracketsAndTrailingDots(hostOrIp);
  if (!clean) return true;
  if (
    BLOCKED_METADATA_HOSTNAMES.has(clean) ||
    clean.endsWith(".metadata.google.internal") ||
    clean.endsWith(".metadata.goog")
  ) {
    return true;
  }
  if (isIP(clean) === 4) {
    return isLinkLocalOrMetadataIpv4(clean);
  }
  const groups = parseIpv6Groups(clean);
  if (groups) {
    const g0 = groups[0] ?? 0;
    const g1 = groups[1] ?? 0;
    const g2 = groups[2] ?? 0;
    const g3 = groups[3] ?? 0;
    const g4 = groups[4] ?? 0;
    const g5 = groups[5] ?? 0;
    const g6 = groups[6] ?? 0;
    const g7 = groups[7] ?? 0;
    // Unspecified `::`
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
      return true;
    }
    // AWS IPv6 IMDS `fd00:ec2::254`
    if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
      return true;
    }
    // Link-local `fe80::/10` or multicast `ff00::/8`
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4(clean);
    if (embeddedV4 !== null) {
      return isLinkLocalOrMetadataIpv4(embeddedV4);
    }
  }
  return false;
}

/**
 * True ONLY for loopback (`127.0.0.0/8`, `::1`) or private LAN RFC1918 / IPv6 ULA (`fc00::/7`)
 * addresses that may be reached ONLY when explicitly private-LAN-pinned with a 64-hex DER SHA-256 pin.
 */
export function isPrivateLanPinnableIp(ip: string): boolean {
  const clean = stripBracketsAndTrailingDots(ip);
  if (!clean || isBlockedCloudMetadataOrLinkLocal(clean)) return false;
  if (isIP(clean) === 4) {
    if (!isPrivateIpv4(clean)) return false;
    // Exclude CGNAT 100.64.0.0/10, 0/8, 169.254/16, 192.0.0/24, 198.18/15, >=224
    const octets = clean.split(".").map((n) => Number.parseInt(n, 10));
    const a = octets[0] ?? -1;
    const b = octets[1] ?? -1;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  // ::1 loopback
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true;
  }
  const embeddedV4 = extractEmbeddedIpv4(clean);
  if (embeddedV4 !== null) {
    return isPrivateLanPinnableIp(embeddedV4);
  }
  // ULA fc00::/7 (excluding AWS IMDS fd00:ec2::254 already blocked above)
  return (g0 & 0xfe00) === 0xfc00;
}

function canonicalIpKey(ip: string): string {
  const clean = stripBracketsAndTrailingDots(ip);
  const embedded = extractEmbeddedIpv4(clean);
  if (embedded) return embedded;
  return clean;
}

function makePinnedLookup(addresses: readonly { address: string; family: 4 | 6 }[]): ConnectorLookupFn {
  const primary = addresses[0];
  if (!primary) {
    throw new ConnectorSecurityError("DNS_RESOLUTION_FAILED", "No resolved IP addresses to pin.");
  }
  return (_hostname, options, callback) => {
    if (typeof options === "object" && options !== null && options.all) {
      callback(
        null,
        addresses.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    const requestedFamily = typeof options === "number" ? options : options?.family;
    const matched =
      requestedFamily === 4 || requestedFamily === 6
        ? (addresses.find((entry) => entry.family === requestedFamily) ?? primary)
        : primary;
    callback(null, matched.address, matched.family);
  };
}

/**
 * Validates and DNS-pins a remote connector host/port against SSRF, cloud metadata,
 * DNS-rebinding, and mandatory 64-hex DER SHA-256 certificate pinning for private LAN / loopback.
 */
export async function validateAndResolveConnectorHost(
  options: ConnectorHostValidationOptions,
): Promise<ConnectorResolvedTarget> {
  const rawHost = options.host.trim();
  if (!rawHost || hasUnseen(rawHost) || /[\s/@\\?#]/.test(rawHost)) {
    throw new ConnectorSecurityError("INVALID_URL", "Connector host is empty or contains invalid characters.");
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new ConnectorSecurityError("INVALID_URL", `Connector port ${options.port} is out of range.`);
  }

  const cleanHost = stripBracketsAndTrailingDots(rawHost);
  if (isBlockedCloudMetadataOrLinkLocal(cleanHost)) {
    throw new ConnectorSecurityError(
      "SSRF_METADATA_BLOCKED",
      `Refused cloud-metadata or link-local connector host "${cleanHost}".`,
    );
  }

  const rawPin = options.pinnedCertSha256?.trim() ?? "";
  const normalizedPin = rawPin ? normalizeCertPinSha256(rawPin) : "";
  if (rawPin && normalizedPin.length !== 64) {
    throw new ConnectorSecurityError(
      "PIN_INVALID",
      "Connector TLS certificate pin must be a full 64-hex DER SHA-256 digest.",
    );
  }
  if (options.requirePin && normalizedPin.length !== 64) {
    throw new ConnectorSecurityError(
      "PIN_REQUIRED",
      `Connector host "${cleanHost}" requires a full 64-hex DER SHA-256 TLS certificate pin.`,
    );
  }

  const literalFamily = isIP(cleanHost);
  let resolved: { address: string; family: 4 | 6 }[];
  if (literalFamily === 4 || literalFamily === 6) {
    resolved = [{ address: cleanHost, family: literalFamily }];
  } else {
    const lookupImpl: ConnectorDnsLookupAllFn =
      options.lookupAll ??
      (async (hostname: string) => {
        const entries = await dnsLookup(hostname, { all: true, verbatim: true });
        return entries.map((e) => ({ address: e.address, family: e.family === 6 ? 6 : 4 }));
      });
    let entries: readonly { address: string; family: 4 | 6 }[];
    try {
      entries = await lookupImpl(cleanHost);
    } catch (error) {
      throw new ConnectorSecurityError(
        "DNS_RESOLUTION_FAILED",
        `Could not resolve connector host "${cleanHost}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!entries || entries.length === 0) {
      throw new ConnectorSecurityError(
        "DNS_RESOLUTION_FAILED",
        `DNS returned no addresses for connector host "${cleanHost}".`,
      );
    }
    resolved = entries.map((e) => ({
      address: stripBracketsAndTrailingDots(e.address),
      family: e.family === 6 ? 6 : 4,
    }));
  }

  let usesPrivateLan = false;
  for (const entry of resolved) {
    if (isBlockedCloudMetadataOrLinkLocal(entry.address)) {
      throw new ConnectorSecurityError(
        "SSRF_METADATA_BLOCKED",
        `Refused connector host "${cleanHost}": resolved to blocked cloud-metadata/link-local address "${entry.address}".`,
      );
    }
    if (!isPublicIp(entry.address)) {
      if (!isPrivateLanPinnableIp(entry.address)) {
        throw new ConnectorSecurityError(
          "SSRF_PRIVATE_OR_LOOPBACK_BLOCKED",
          `Refused connector host "${cleanHost}": resolved to non-routable address "${entry.address}".`,
        );
      }
      if (!options.allowPrivateLanPinned || normalizedPin.length !== 64) {
        throw new ConnectorSecurityError(
          "SSRF_PRIVATE_OR_LOOPBACK_BLOCKED",
          `Refused loopback or private-LAN connector host "${cleanHost}" (${entry.address}): requires explicit allowPrivateLanPinned with a 64-hex DER SHA-256 TLS certificate pin.`,
        );
      }
      usesPrivateLan = true;
    }
  }

  const primary = resolved[0];
  if (!primary) {
    throw new ConnectorSecurityError("DNS_RESOLUTION_FAILED", `No valid IP addresses for "${cleanHost}".`);
  }

  return {
    host: cleanHost,
    port: options.port,
    addresses: resolved,
    primaryAddress: primary.address,
    ...(literalFamily === 0 ? { servername: cleanHost } : {}),
    expectedPinSha256: normalizedPin.length === 64 ? normalizedPin : null,
    isPrivateLanPinned: usesPrivateLan,
    lookup: makePinnedLookup(resolved),
  };
}

/**
 * Validates and DNS-pins an `https://` connector URL. Plaintext `http://` and embedded
 * URL credentials (`https://user:pass@...`) are unconditionally refused.
 */
export async function validateConnectorHttpsUrl(
  rawUrl: string,
  options: Omit<ConnectorHostValidationOptions, "host" | "port"> = {},
): Promise<ConnectorResolvedHttpsTarget> {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasUnseen(trimmed)) {
    throw new ConnectorSecurityError("INVALID_URL", "Connector URL is empty or contains hidden characters.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConnectorSecurityError("INVALID_URL", "Invalid connector URL.");
  }
  if (url.protocol !== "https:") {
    throw new ConnectorSecurityError(
      "PLAINTEXT_FORBIDDEN",
      `Connector endpoint must use https:// (got "${url.protocol}"); plaintext transport is refused.`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConnectorSecurityError(
      "EMBEDDED_CREDENTIALS_FORBIDDEN",
      "Connector URL must not embed username/password credentials; store credentials in sealed config.",
    );
  }
  const port = url.port ? Number.parseInt(url.port, 10) : 443;
  const hostTarget = await validateAndResolveConnectorHost({
    host: url.hostname,
    port,
    allowPrivateLanPinned: options.allowPrivateLanPinned,
    pinnedCertSha256: options.pinnedCertSha256,
    requirePin: options.requirePin,
    lookupAll: options.lookupAll,
  });

  return {
    ...hostTarget,
    url,
    origin: url.origin,
    pathname: url.pathname || "/",
    search: url.search,
  };
}

function verifyPeerCertificateAndIp(
  tlsSocket: TLSSocket,
  resolved: ConnectorResolvedTarget,
  pinnedIpKeys: ReadonlySet<string>,
  skipRemoteIpCheck: boolean,
): { remoteAddress: string; certSha256: string | null } {
  const remoteAddress = tlsSocket.remoteAddress ?? "";
  if (!skipRemoteIpCheck) {
    const key = canonicalIpKey(remoteAddress);
    if (!remoteAddress || isBlockedCloudMetadataOrLinkLocal(remoteAddress) || !pinnedIpKeys.has(key)) {
      throw new ConnectorSecurityError(
        "DNS_REBINDING_BLOCKED",
        `Refused connector peer "${resolved.host}": socket connected to unpinned/disallowed IP "${remoteAddress || "unknown"}".`,
      );
    }
  }
  const peerCert = tlsSocket.getPeerCertificate(false);
  const rawDer = peerCert?.raw;
  if (resolved.expectedPinSha256 !== null) {
    if (!rawDer || !Buffer.isBuffer(rawDer) || rawDer.byteLength === 0) {
      throw new ConnectorSecurityError(
        "PIN_MISMATCH",
        `Connector peer "${resolved.host}:${resolved.port}" presented no TLS certificate.`,
      );
    }
    const actualSha = computeCertDerSha256(rawDer);
    if (!certPinsEqual(actualSha, resolved.expectedPinSha256)) {
      throw new ConnectorSecurityError(
        "PIN_MISMATCH",
        `Connector TLS certificate pin mismatch for "${resolved.host}:${resolved.port}" (expected ${resolved.expectedPinSha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
      );
    }
    return { remoteAddress: remoteAddress || resolved.primaryAddress, certSha256: actualSha };
  }
  const certSha256 = rawDer && Buffer.isBuffer(rawDer) && rawDer.byteLength > 0 ? computeCertDerSha256(rawDer) : null;
  return { remoteAddress: remoteAddress || resolved.primaryAddress, certSha256 };
}

/**
 * Executes an SSRF-guarded, DNS-pinned HTTPS request.
 * Holds ALL request bytes (`req.write` / `req.end`) strictly inside `secureConnect` AFTER
 * verifying both peer IP and optional/required 64-hex DER SHA-256 certificate pin!
 */
export async function pinnedHttpsRequest(
  options: ConnectorHttpsRequestOptions,
): Promise<ConnectorHttpsResponse> {
  const resolved = await validateConnectorHttpsUrl(options.url, {
    allowPrivateLanPinned: options.allowPrivateLanPinned,
    pinnedCertSha256: options.pinnedCertSha256,
    requirePin: options.requirePin,
    lookupAll: options.lookupAll,
  });

  const pinnedIpKeys = new Set(resolved.addresses.map((entry) => canonicalIpKey(entry.address)));
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxResponseBytes = Math.max(1024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  const bodyBuf =
    options.body === undefined
      ? null
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, "utf8");

  const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
  if (bodyBuf !== null && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = bodyBuf.byteLength;
  }

  return new Promise<ConnectorHttpsResponse>((resolveReq, rejectReq) => {
    let settled = false;
    let requestSent = false;
    let verifiedRemoteAddress = resolved.primaryAddress;
    let verifiedCertSha256: string | null = resolved.expectedPinSha256;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    };
    const succeed = (res: ConnectorHttpsResponse): void => {
      if (settled) return;
      settled = true;
      resolveReq(res);
    };

    const customCreateConnection = options.createConnection;
    const isPinnedPeer = resolved.expectedPinSha256 !== null;
    const req = httpsRequest(
      buildPqcTlsClientOptions(
        {
          hostname: resolved.host,
          port: resolved.port,
          path: `${resolved.pathname}${resolved.search}`,
          method: options.method.toUpperCase(),
          headers,
          lookup: resolved.lookup,
          ...(resolved.servername ? { servername: resolved.servername } : {}),
          ...(options.caCertPem ? { ca: options.caCertPem } : {}),
          // When a DER SHA-256 pin is explicitly configured (e.g., private-LAN self-signed cert),
          // pin verification is strictly enforced pre-transmit on `secureConnect` AND in checkServerIdentity.
          // When no pin is provided (public CA-signed hosts), standard strict CA verification is required.
          rejectUnauthorized: resolved.expectedPinSha256 === null || Boolean(options.caCertPem),
          ...(resolved.expectedPinSha256 !== null
            ? {
                checkServerIdentity: (_host: string, cert: { raw?: Buffer }) => {
                  if (!cert.raw || cert.raw.byteLength === 0) {
                    return new ConnectorSecurityError(
                      "PIN_MISMATCH",
                      `Connector peer "${resolved.host}" presented no TLS certificate.`,
                    );
                  }
                  const actualSha = computeCertDerSha256(cert.raw);
                  if (!certPinsEqual(actualSha, resolved.expectedPinSha256 ?? "")) {
                    return new ConnectorSecurityError(
                      "PIN_MISMATCH",
                      `Connector TLS certificate pin mismatch for "${resolved.host}".`,
                    );
                  }
                  return undefined;
                },
              }
            : {}),
          ...(customCreateConnection
            ? {
                createConnection: () =>
                  customCreateConnection({
                    host: resolved.primaryAddress,
                    port: resolved.port,
                    servername: resolved.servername,
                    lookup: resolved.lookup,
                    addresses: resolved.addresses,
                  }),
              }
            : { agent: false }),
          timeout: timeoutMs,
        },
        { allowPublicClassicalFallback: !isPinnedPeer },
      ),
      (res: IncomingMessage) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          req.destroy();
          fail(
            new ConnectorSecurityError(
              "REDIRECT_BLOCKED",
              `Connector endpoint "${resolved.host}" attempted HTTP ${statusCode} redirect; redirects are refused.`,
            ),
          );
          return;
        }
        const declaredLength = Number(res.headers["content-length"] ?? "0");
        if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
          req.destroy();
          fail(
            new ConnectorSecurityError(
              "RESPONSE_TOO_LARGE",
              `Connector response declared ${declaredLength} bytes (exceeds ${maxResponseBytes} byte cap).`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxResponseBytes) {
            const err = new ConnectorSecurityError(
              "RESPONSE_TOO_LARGE",
              `Connector response exceeded ${maxResponseBytes} byte cap.`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          succeed({
            statusCode,
            headers: res.headers,
            body: buf,
            text: buf.toString("utf8"),
            remoteAddress: verifiedRemoteAddress,
            certSha256: verifiedCertSha256,
          });
        });
      },
    );

    const verifyAndFlush = (tlsSocket: TLSSocket): void => {
      if (settled || requestSent) return;
      try {
        assertPqcTlsHandshake(tlsSocket, {
          role: "client",
          requireHybridGroup: isPinnedPeer,
          context: isPinnedPeer ? "Connector pinned peer" : "Connector HTTPS",
        });
        const verified = verifyPeerCertificateAndIp(
          tlsSocket,
          resolved,
          pinnedIpKeys,
          Boolean(customCreateConnection),
        );
        verifiedRemoteAddress = verified.remoteAddress;
        verifiedCertSha256 = verified.certSha256;
      } catch (err) {
        const secErr = err instanceof Error ? err : new Error(String(err));
        tlsSocket.destroy(secErr);
        req.destroy(secErr);
        fail(secErr);
        return;
      }
      requestSent = true;
      // Write HTTP request bytes ONLY AFTER peer IP + DER SHA-256 cert pin verify!
      if (bodyBuf !== null && bodyBuf.byteLength > 0) {
        req.write(bodyBuf);
      }
      req.end();
    };

    req.on("socket", (rawSocket: Socket) => {
      const tlsSocket = rawSocket as TLSSocket;
      if (!tlsSocket.connecting && tlsSocket.encrypted && tlsSocket.getPeerCertificate(false)?.raw?.byteLength) {
        verifyAndFlush(tlsSocket);
      } else {
        tlsSocket.once("secureConnect", () => verifyAndFlush(tlsSocket));
      }
    });

    const onAbort = (): void => {
      const err = new Error("Connector request aborted.");
      err.name = "AbortError";
      req.destroy(err);
      fail(err);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      req.once("close", () => options.signal?.removeEventListener("abort", onAbort));
    }

    req.on("timeout", () => {
      const err = new ConnectorSecurityError(
        "TIMEOUT",
        `Connector request timed out after ${timeoutMs} ms.`,
      );
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

/**
 * Opens an SSRF-guarded, DNS-pinned TLS socket (used by IMAPS).
 * Resolves ONLY AFTER `secureConnect` verifies peer IP AND pre-transmit 64-hex DER SHA-256
 * certificate pin — guaranteeing zero credentials or IMAP commands leave before verification.
 */
export async function connectPinnedTlsSocket(
  options: ConnectorTlsConnectOptions,
): Promise<{ socket: TLSSocket; remoteAddress: string; certSha256: string | null }> {
  const resolved = await validateAndResolveConnectorHost({
    host: options.host,
    port: options.port,
    allowPrivateLanPinned: options.allowPrivateLanPinned,
    pinnedCertSha256: options.pinnedCertSha256,
    requirePin: options.requirePin,
    lookupAll: options.lookupAll,
  });

  const pinnedIpKeys = new Set(resolved.addresses.map((entry) => canonicalIpKey(entry.address)));
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  return new Promise((resolveConn, rejectConn) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectConn(err);
    };

    const isPinnedTlsPeer = resolved.expectedPinSha256 !== null;
    const socket = tlsConnect(
      buildPqcTlsClientOptions(
        {
          host: resolved.host,
          port: resolved.port,
          lookup: resolved.lookup,
          ...(resolved.servername ? { servername: resolved.servername } : {}),
          ...(options.caCertPem ? { ca: options.caCertPem } : {}),
          rejectUnauthorized: resolved.expectedPinSha256 === null || Boolean(options.caCertPem),
          timeout: timeoutMs,
        },
        { allowPublicClassicalFallback: !isPinnedTlsPeer },
      ),
    );

    socket.once("secureConnect", () => {
      try {
        assertPqcTlsHandshake(socket, {
          role: "client",
          requireHybridGroup: isPinnedTlsPeer,
          context: isPinnedTlsPeer ? "Connector pinned TLS" : "Connector TLS",
        });
        const verified = verifyPeerCertificateAndIp(socket, resolved, pinnedIpKeys, false);
        if (!settled) {
          settled = true;
          resolveConn({
            socket,
            remoteAddress: verified.remoteAddress,
            certSha256: verified.certSha256,
          });
        }
      } catch (err) {
        const secErr = err instanceof Error ? err : new Error(String(err));
        socket.destroy(secErr);
        fail(secErr);
      }
    });

    socket.once("timeout", () => {
      const err = new ConnectorSecurityError(
        "TIMEOUT",
        `TLS connection to "${resolved.host}:${resolved.port}" timed out after ${timeoutMs} ms.`,
      );
      socket.destroy(err);
      fail(err);
    });
    socket.once("error", (err) => fail(err));
  });
}

/** Sanitizes untrusted connector prose: strips invisible Unicode and scrubs embedded secrets. */
export function sanitizeUntrustedConnectorText(raw: string, maxChars = 4_000): string {
  const cleaned = withoutSecrets(withoutUnseen(raw, { keepBreaks: true })).trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}…`;
}
