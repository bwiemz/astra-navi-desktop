import { randomBytes, sign, verify } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from "node:https";
import { isIP, type AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import type { TLSSocket } from "node:tls";
import { containsCredentialOrSecret, guardA2aTaskPayload } from "./a2aAgentCard.ts";
import type { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import { writeFileDurably } from "./durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "./encryptedStore.ts";
import { MAX_FEDERATION_SKEW_MS } from "./federation.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import {
  DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  ListenerTokenRegistry,
  PerClientRateLimiter,
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
  extractBearerToken,
  hearOutBytesFor,
  hearOutRequestBody,
  isStrictLoopbackHost,
  normalizeClientIp,
  scrubSecretsRecursive,
  validateListenerBindHost,
  type ListenerTokenInput,
} from "./listenerSecurity.ts";
import { INTERNAL_FAILURE_CODE, outwardFailure } from "./outwardFailure.ts";
import type { PolicyContext } from "./permissions.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import { assertPqcTlsHandshake, buildPqcTlsClientOptions, buildPqcTlsServerOptions } from "./pqcTls.ts";
import { isPrivateIpv4, isPublicIp } from "./riskRules.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import { withoutSecrets } from "./secrets.ts";
import { isPrivateLanHost, parseIpv6Groups } from "./workerMesh.ts";

export interface A2aSignedEnvelope {
  senderId: string;
  targetPeerId?: string;
  skillId: string;
  payload: Record<string, unknown>;
  issuedAtMs: number;
  nonce: string;
  signature: string;
}

export interface A2aTransportTlsOptions {
  keyPem: string;
  certPem: string;
  caPem?: string;
  requestCert?: boolean;
}

export interface A2aTransportMessage {
  targetPeerId?: string;
  skillId: string;
  payload: Record<string, unknown>;
  expectedCertSha256?: string;
  bearerToken?: string;
  taskId?: string;
  sourcePaths?: readonly string[];
}

export interface A2aTransportSendResult {
  ok: boolean;
  status?: number;
  senderId?: string;
  response?: Record<string, unknown>;
  error?: string;
  queued?: boolean;
}

export interface A2aTransportIncomingContext {
  senderId: string;
  targetPeerId?: string;
  skillId: string;
  payload: Record<string, unknown>;
  envelope: A2aSignedEnvelope;
}

export interface A2aTransportOptions {
  nodeId: string;
  host?: string;
  port?: number;
  lanOptIn?: boolean;
  privateKeyPem: string;
  publicKeyPem: string;
  trustedPeers?: Readonly<Record<string, string>>;
  trustedPeerCerts?: Readonly<Record<string, string>>;
  allowedClientCertSha256?: readonly string[];
  /** Listener-wide inbound bearer token. Accepted from any trusted sender; never sent out. */
  bearerToken?: string;
  tokens?: readonly ListenerTokenInput[];
  /**
   * Outbound credentials, one per peer: the token each peer issued to this node. A message
   * to a peer carries only that peer's token (or the message's own `bearerToken`); the
   * inbound tokens of this node are never sent anywhere.
   */
  peerBearerTokens?: Readonly<Record<string, string>>;
  /**
   * Inbound tokens issued to individual peers. Each is accepted only on envelopes whose
   * `senderId` is that peer, and gets its own rate-limit bucket.
   */
  peerInboundTokens?: Readonly<Record<string, string>>;
  /**
   * Trust only pinned peer certificates (`trustedPeerCerts` / `allowedClientCertSha256`),
   * with no CA. With no peer pinned yet the listener runs and refuses every client.
   */
  pinnedPeersOnly?: boolean;
  /**
   * Accept only the inbound tokens in `peerInboundTokens` (with no peer enrolled yet the
   * listener runs and refuses every client). `bearerToken` and `tokens` are ignored.
   */
  peerTokensOnly?: boolean;
  /**
   * Run every reply through `policyEngine` as an outbound disclosure to the sender, so the
   * peer's disclosure rules (for example `free_busy_only`) decide what leaves this node.
   */
  filterResponsesWithPolicy?: boolean;
  tls?: A2aTransportTlsOptions;
  relayUrl?: string;
  allowPublicRelay?: boolean;
  trustedRelays?: readonly string[];
  mode?: "https" | "relay" | "local";
  offlineQueue?: boolean;
  fetchImpl?: typeof fetch;
  dnsLookup?: (
    hostname: string,
    options?: { all: true },
  ) => Promise<
    | readonly { address: string; family: number }[]
    | { address: string; family: number }
  >;
  maxPayloadBytes?: number;
  maxResponseBytes?: number;
  maxSkewMs?: number;
  rateLimitPerMinute?: number;
  rateLimitNow?: () => number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  maxConnections?: number;
  nonceStorePath?: string;
  /**
   * Seals the replay nonces as `a2a-nonces.enc` in the store's folder (the daemon always
   * gives one). `nonceStorePath` is then only where an older version left them readable:
   * they are moved in once and that file is deleted.
   */
  nonceVault?: EncryptedStore;
  dataDir?: string;
  now?: () => number;
  policyContext?: PolicyContext | (() => PolicyContext);
  policyEngine?: A2aPolicyEngine;
  onMessage?: (
    msg: A2aTransportIncomingContext,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  localDeliver?: (
    targetUrl: string,
    envelope: A2aSignedEnvelope,
  ) => Promise<Record<string, unknown>>;
}

export interface A2aOutboxEntry {
  targetUrl: string;
  message: A2aTransportMessage;
  createdAt: number;
}

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "169.254.169.254"]);
const DEFAULT_MAX_PAYLOAD_BYTES = 128 * 1024;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const MAX_SEEN_NONCES = 10_000;
/** The replay nonces, sealed; top-level in the data folder so key rotation re-seals it. */
export const A2A_NONCES_FILE = "a2a-nonces.enc";
/** Where versions before this one kept them, readable. */
export const LEGACY_NONCES_FILE = "a2a-nonces.json";

/** The readable nonce file (all there is without a vault; an older version's with one). */
function readPlainNoncesSync(file: string | undefined): string | null {
  if (!file || !existsSync(file) || !lstatSync(file).isFile()) return null;
  // Opened without following a link, so one swapped in after the look is refused too.
  return readFileNoFollowSync(file).toString("utf8");
}

/**
 * The sealed nonces as text, or null. An older version's readable file (`legacyFile`) is
 * sealed and deleted the first time, when it is hers (`plainCopyIsHers`: left there when her
 * data was first sealed, as it was then); one beside a sealed copy is deleted when it is hers
 * or holds what that copy holds. Any other is never read as hers: it is left where it is,
 * unread, and named. Her daemon also calls this at every start, whether or not it listens for
 * peers, so that the readable file does not wait for the day it next does.
 */
export function readSealedNoncesSync(
  vault: EncryptedStore,
  legacyFile: string | undefined,
): string | null {
  let sealed: string | null = null;
  try {
    sealed = vault.readEncryptedSync(A2A_NONCES_FILE).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let plain: Buffer | null = null;
  try {
    plain = legacyFile ? readFileNoFollowSync(legacyFile) : null;
  } catch (error) {
    // Not a file that can be read (a link, a folder): never taken as hers.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && legacyFile) {
      notePlainCopyLeft(vault, legacyFile);
    }
  }
  const hers =
    plain !== null && legacyFile !== undefined && plainCopyIsHers(vault, legacyFile, plain);
  if (sealed === null && plain !== null && hers) {
    const legacy = plain.toString("utf8");
    vault.writeEncryptedSync(A2A_NONCES_FILE, legacy);
    sealed = vault.readEncryptedSync(A2A_NONCES_FILE).toString("utf8");
    if (sealed !== legacy) {
      throw new Error(`Could not verify the sealed copy "${A2A_NONCES_FILE}".`);
    }
  }
  if (legacyFile) {
    if (plain !== null) {
      if (hers || (sealed !== null && plain.equals(Buffer.from(sealed, "utf8")))) {
        noteBroughtIn(vault, legacyFile);
        rmSync(legacyFile, { force: true });
      } else {
        notePlainCopyLeft(vault, legacyFile);
      }
    }
    // A readable save wrote `<file>.<pid>.<8 hex>.tmp` (an older version) or
    // `<file>.<16 hex>.tmp` (`writeFileDurably`) and renamed it into place: a crash between
    // the two left a readable copy that nothing else would remove.
    const stem = `${basename(legacyFile)}.`;
    try {
      for (const name of readdirSync(dirname(legacyFile))) {
        if (
          name.startsWith(stem) &&
          /^(?:\d+\.[0-9a-f]{8}|[0-9a-f]{16})\.tmp$/.test(name.slice(stem.length))
        ) {
          rmSync(join(dirname(legacyFile), name), { force: true });
        }
      }
    } catch {
      // no such folder: nothing was left
    }
  }
  return sealed;
}
const PEER_TOKEN_ID_PREFIX = "peer:";

function formatIpv4FromGroups(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function parseIpv4Octets(addr: string): [number, number, number, number] | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!parts) return null;
  const octets: [number, number, number, number] = [
    Number(parts[1]),
    Number(parts[2]),
    Number(parts[3]),
    Number(parts[4]),
  ];
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  return octets;
}

function isSpecialUseOrNonUnicastIpv4(addr: string): boolean {
  const octets = parseIpv4Octets(addr);
  if (!octets) return false;
  const [a, b, c] = octets;
  return (
    a === 0 || // 0.0.0.0/8 ("this host on this network")
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT / Shared Address Space)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF Protocol Assignments)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 (TEST-NET-1)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (Benchmarking)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 (TEST-NET-3)
    a >= 224 // 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved), 255.255.255.255 (broadcast)
  );
}

function isRfc1918Ipv4(addr: string): boolean {
  const octets = parseIpv4Octets(addr);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function classifyBlockedTransitionIpv6(rawHost: string): string | null {
  const stripped = rawHost.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (stripped.split("%")[0] ?? stripped).replace(/(?<!\.)\.+$/, "");
  const groups = parseIpv6Groups(host);
  if (!groups) return null;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return `SIIT IPv6 address "${host}" (${formatIpv4FromGroups(g6, g7)})`;
  }
  if (g0 === 0x2002) {
    return `6to4 tunnel address "${host}" (${formatIpv4FromGroups(g1, g2)})`;
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    const serverV4 = formatIpv4FromGroups(g2, g3);
    const clientV4 = formatIpv4FromGroups(g6 ^ 0xffff, g7 ^ 0xffff);
    return `Teredo tunnel address "${host}" (server=${serverV4}, client=${clientV4})`;
  }
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return `IPv6 documentation address "${host}"`;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return `Discard-Only IPv6 address "${host}"`;
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return `deprecated Site-Local IPv6 address "${host}"`;
  }
  return null;
}

function normalizeMappedIpv4(rawHost: string): string {
  const stripped = rawHost.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (stripped.split("%")[0] ?? stripped).replace(/(?<!\.)\.+$/, "");
  const groups = parseIpv6Groups(host);
  if (!groups) return host;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const allZeroPrefix4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZeroPrefix5 = allZeroPrefix4 && g4 === 0;
  if (allZeroPrefix5 && g5 === 0xffff) {
    return formatIpv4FromGroups(g6, g7);
  }
  if (allZeroPrefix5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return "::";
    if (g6 === 0 && g7 === 1) return "::1";
    return formatIpv4FromGroups(g6, g7);
  }
  if (allZeroPrefix4 && g4 === 0xffff && g5 === 0) {
    return formatIpv4FromGroups(g6, g7);
  }
  if (g0 === 0x2002) {
    return formatIpv4FromGroups(g1, g2);
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    return formatIpv4FromGroups(g6 ^ 0xffff, g7 ^ 0xffff);
  }
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return formatIpv4FromGroups(g6, g7);
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return `fe80:${groups.slice(1).map((g) => g.toString(16)).join(":")}`;
  }
  if ((g0 & 0xff00) === 0xff00) {
    return `ff00:${groups.slice(1).map((g) => g.toString(16)).join(":")}`;
  }
  return groups.map((g) => g.toString(16)).join(":");
}

/**
 * Strict pre-transmit SSRF validator for A2A peer and relay URLs.
 * Blocks cloud metadata hosts, `0.0.0.0`, link-local IPv4/IPv6, IPv6-mapped,
 * IPv4-compatible, SIIT, 6to4, Teredo, Discard-Only, Site-Local, and NAT64
 * bypasses, embedded credentials, and non-LAN public hosts unless
 * `allowPublicRelay` over `https:` is explicitly configured.
 */
export function validateA2aPeerUrl(
  rawUrl: string,
  options: { allowPublicRelay?: boolean; trustedRelays?: readonly string[] } = {},
): { ok: true; url: URL; isLan: boolean } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid A2A peer URL." };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `A2A requires https: (plain "${parsed.protocol}" is rejected).`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "A2A URLs must not embed credentials." };
  }

  const rawHost = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  const blockedTransition = classifyBlockedTransitionIpv6(host);
  if (blockedTransition) {
    return {
      ok: false,
      reason: `Blocked special-purpose or tunnel ${blockedTransition}.`,
    };
  }

  if (
    !host ||
    BLOCKED_METADATA_HOSTS.has(host) ||
    BLOCKED_METADATA_HOSTS.has(mappedV4) ||
    isSpecialUseOrNonUnicastIpv4(mappedV4) ||
    mappedV4.startsWith("169.254.") ||
    mappedV4.startsWith("0.") ||
    mappedV4.startsWith("fe80:") ||
    mappedV4.startsWith("ff00:") ||
    mappedV4 === "::" ||
    host.startsWith("fe80:") ||
    host === "::"
  ) {
    return {
      ok: false,
      reason: `Blocked metadata, unspecified, non-unicast, or link-local A2A host "${host}".`,
    };
  }

  const isLoopback =
    mappedV4 === "localhost" ||
    mappedV4 === "127.0.0.1" ||
    /^127\./.test(mappedV4) ||
    mappedV4 === "::1" ||
    host === "::1";
  const isLan =
    isLoopback ||
    isRfc1918Ipv4(mappedV4) ||
    (!/^\d+\.\d+\.\d+\.\d+$/.test(mappedV4) && isPrivateLanHost(mappedV4));

  if (!isLan) {
    if (options.allowPublicRelay && parsed.protocol === "https:") {
      if (options.trustedRelays && options.trustedRelays.length > 0) {
        const relayAllowed = options.trustedRelays.some((r) => {
          const clean = r.trim().toLowerCase();
          return clean === host || clean === parsed.origin.toLowerCase();
        });
        if (!relayAllowed) {
          return { ok: false, reason: `A2A relay host "${host}" is not in trustedRelays.` };
        }
      }
      return { ok: true, url: parsed, isLan: false };
    }
    return {
      ok: false,
      reason: `Refused non-LAN A2A peer URL "${host}" without explicit HTTPS relay configuration.`,
    };
  }

  return { ok: true, url: parsed, isLan: true };
}

function envelopeBodyBytes(unsigned: Omit<A2aSignedEnvelope, "signature">): Buffer {
  return canonicalJsonBytes({
    senderId: unsigned.senderId,
    ...(unsigned.targetPeerId !== undefined ? { targetPeerId: unsigned.targetPeerId } : {}),
    skillId: unsigned.skillId,
    payload: unsigned.payload,
    issuedAtMs: unsigned.issuedAtMs,
    nonce: unsigned.nonce,
  });
}

function scrubRecordStrings(value: unknown): unknown {
  return scrubSecretsRecursive(value, withoutSecrets);
}

export class A2aTransport {
  readonly nodeId: string;
  private readonly host: string;
  private readonly port: number;
  private readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  private readonly trustedPeers = new Map<string, string>();
  private readonly trustedPeerCerts = new Map<string, string>();
  private readonly allowedClientCertSha256 = new Set<string>();
  private readonly peerBearerTokens = new Map<string, string>();
  private readonly peerInboundTokens = new Map<string, string>();
  private readonly baseTokenEntries: readonly ListenerTokenInput[];
  private readonly pinnedPeersOnly: boolean;
  private readonly peerTokensOnly: boolean;
  private readonly filterResponsesWithPolicy: boolean;
  private tokenRegistry: ListenerTokenRegistry;
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly clientLimiter: PerClientRateLimiter;
  private readonly tls?: A2aTransportTlsOptions;
  private readonly relayUrl?: string;
  private readonly allowPublicRelay: boolean;
  private readonly lanOptIn: boolean;
  private readonly trustedRelays?: readonly string[];
  private readonly mode: "https" | "relay" | "local";
  private readonly offlineQueue: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetchImpl: boolean;
  private readonly hasCustomDnsLookup: boolean;
  private readonly dnsLookup: NonNullable<A2aTransportOptions["dnsLookup"]>;
  private readonly maxPayloadBytes: number;
  private readonly maxResponseBytes: number;
  private readonly maxSkewMs: number;
  private readonly headersTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly keepAliveTimeoutMs?: number;
  private readonly maxConnections: number;
  private readonly nonceStorePath?: string;
  private readonly nonceVault?: EncryptedStore;
  private nonceWriteChain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly policyContext?: PolicyContext | (() => PolicyContext);
  private readonly policyEngine?: A2aPolicyEngine;
  private readonly onMessage?: A2aTransportOptions["onMessage"];
  private readonly localDeliver?: A2aTransportOptions["localDeliver"];
  private readonly seenNonces = new Map<string, number>();
  private readonly outbox: A2aOutboxEntry[] = [];
  private server: HttpsServer | null = null;
  private listenUrl = "";

  constructor(options: A2aTransportOptions) {
    if ((options.mode as string | undefined) === "http") {
      throw new Error('A2A plain "http" mode is disabled; use "https", "relay", or "local".');
    }
    this.nodeId = options.nodeId;
    this.host = (options.host ?? "127.0.0.1").trim();
    this.port = options.port ?? 0;
    this.privateKeyPem = options.privateKeyPem;
    this.publicKeyPem = options.publicKeyPem;
    for (const [id, pem] of Object.entries(options.trustedPeers ?? {})) {
      this.trustedPeers.set(id, pem);
    }
    for (const [id, sha] of Object.entries(options.trustedPeerCerts ?? {})) {
      if (sha && sha.trim()) {
        this.trustedPeerCerts.set(id, sha.trim());
      }
    }
    for (const sha of options.allowedClientCertSha256 ?? []) {
      if (sha && sha.trim()) {
        this.allowedClientCertSha256.add(sha.trim());
      }
    }
    for (const [id, tok] of Object.entries(options.peerBearerTokens ?? {})) {
      if (tok && tok.trim()) {
        this.peerBearerTokens.set(id, tok.trim());
      }
    }
    for (const [id, tok] of Object.entries(options.peerInboundTokens ?? {})) {
      if (tok && tok.trim()) {
        this.peerInboundTokens.set(id, tok.trim());
      }
    }
    this.pinnedPeersOnly = options.pinnedPeersOnly === true;
    this.peerTokensOnly = options.peerTokensOnly === true;
    this.filterResponsesWithPolicy = options.filterResponsesWithPolicy === true;
    this.tls = options.tls;
    this.relayUrl = options.relayUrl;
    this.allowPublicRelay = options.allowPublicRelay ?? false;
    this.lanOptIn = options.lanOptIn ?? false;
    this.trustedRelays = options.trustedRelays;
    this.mode = options.mode ?? "https";

    const tokenEntries: ListenerTokenInput[] = this.peerTokensOnly
      ? []
      : [...(options.tokens ?? [])];
    if (!this.peerTokensOnly && options.bearerToken && options.bearerToken.trim()) {
      tokenEntries.push({
        id: "a2a_primary",
        label: "Primary A2A Token",
        token: options.bearerToken.trim(),
        scopes: ["a2a:exchange"],
      });
    }
    this.baseTokenEntries = tokenEntries;
    this.tokenRegistry = this.buildTokenRegistry();

    if (this.mode !== "local") {
      const bindCheck = validateListenerBindHost("a2a", this.host, {
        lanOptIn: this.lanOptIn,
        allowPublicHostPolicy: this.allowPublicRelay,
      });
      if (!bindCheck.ok) {
        throw new Error(`Refused A2A transport bind host "${this.host}": ${bindCheck.reason}`);
      }
      this.host = bindCheck.host;
      this.assertHardenedServerConfig();
    }

    this.offlineQueue = options.offlineQueue ?? false;
    this.hasCustomFetchImpl = typeof options.fetchImpl === "function";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasCustomDnsLookup = typeof options.dnsLookup === "function";
    this.dnsLookup =
      options.dnsLookup ?? ((hostname) => dnsLookupDefault(hostname, { all: true }));
    this.maxPayloadBytes = Math.max(1024, options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES);
    this.maxResponseBytes = Math.max(
      1024,
      options.maxResponseBytes ?? this.maxPayloadBytes,
    );
    this.maxSkewMs = Math.max(5_000, options.maxSkewMs ?? MAX_FEDERATION_SKEW_MS);
    this.headersTimeoutMs = Math.max(100, options.headersTimeoutMs ?? 10_000);
    this.requestTimeoutMs = Math.max(
      100,
      options.requestTimeoutMs ?? DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
    );
    this.keepAliveTimeoutMs = options.keepAliveTimeoutMs;
    this.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? 64));

    const rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(rateLimitPerMinute * 2, 60),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.clientLimiter = new PerClientRateLimiter({
      limit: rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });

    this.nonceStorePath =
      options.nonceStorePath?.trim() ||
      (options.dataDir?.trim() ? join(options.dataDir.trim(), LEGACY_NONCES_FILE) : undefined);
    this.nonceVault = options.nonceVault;
    this.now = options.now ?? (() => Date.now());
    this.policyContext = options.policyContext;
    this.policyEngine = options.policyEngine;
    this.onMessage = options.onMessage;
    this.localDeliver = options.localDeliver;

    this.loadNoncesFromDiskSync();
  }

  private assertHardenedServerConfig(): void {
    if (!this.tls?.keyPem?.trim() || !this.tls?.certPem?.trim()) {
      throw new Error("A2aTransport requires mTLS credentials (tls.keyPem and tls.certPem).");
    }
    const hasTrustAnchor =
      this.pinnedPeersOnly ||
      Boolean(this.tls.caPem?.trim()) ||
      this.trustedPeerCerts.size > 0 ||
      this.allowedClientCertSha256.size > 0;
    if (!hasTrustAnchor) {
      throw new Error(
        "A2aTransport mTLS requires tls.caPem or at least one pinned peer/client certificate.",
      );
    }
    if (this.tokenRegistry.size === 0 && !this.pinnedPeersOnly && !this.peerTokensOnly) {
      throw new Error("A2aTransport requires a non-empty bearerToken or tokens list.");
    }
  }

  get url(): string {
    return this.listenUrl;
  }

  getOutbox(): readonly A2aOutboxEntry[] {
    return [...this.outbox];
  }

  addTrustedPeer(peerId: string, publicKeyPem: string, certSha256?: string, bearerToken?: string): void {
    this.trustedPeers.set(peerId, publicKeyPem);
    if (certSha256?.trim()) this.trustedPeerCerts.set(peerId, certSha256.trim());
    if (bearerToken?.trim()) this.peerBearerTokens.set(peerId, bearerToken.trim());
  }

  /**
   * Trusts (or re-trusts) one enrolled peer while running: its Ed25519 key, its pinned
   * certificate, the inbound token issued to it, and the outbound token it issued to us.
   */
  trustPeer(peer: {
    peerId: string;
    publicKeyPem: string;
    certSha256: string;
    inboundToken?: string;
    outboundToken?: string | null;
  }): void {
    this.trustedPeers.set(peer.peerId, peer.publicKeyPem);
    this.trustedPeerCerts.set(peer.peerId, peer.certSha256.trim());
    if (peer.outboundToken?.trim()) {
      this.peerBearerTokens.set(peer.peerId, peer.outboundToken.trim());
    } else {
      this.peerBearerTokens.delete(peer.peerId);
    }
    if (peer.inboundToken?.trim()) {
      this.peerInboundTokens.set(peer.peerId, peer.inboundToken.trim());
    } else {
      this.peerInboundTokens.delete(peer.peerId);
    }
    this.tokenRegistry = this.buildTokenRegistry();
  }

  /** Ids of the peers whose signing keys this transport trusts. */
  trustedPeerIds(): string[] {
    return [...this.trustedPeers.keys()];
  }

  /** Forgets a peer entirely: key, certificate pin and both tokens. */
  untrustPeer(peerId: string): void {
    this.trustedPeers.delete(peerId);
    this.trustedPeerCerts.delete(peerId);
    this.peerBearerTokens.delete(peerId);
    this.peerInboundTokens.delete(peerId);
    this.tokenRegistry = this.buildTokenRegistry();
  }

  private buildTokenRegistry(): ListenerTokenRegistry {
    const entries: ListenerTokenInput[] = [...this.baseTokenEntries];
    for (const [peerId, token] of this.peerInboundTokens) {
      entries.push({
        id: `${PEER_TOKEN_ID_PREFIX}${peerId}`,
        label: `A2A peer ${peerId}`,
        token,
        principal: peerId,
        scopes: ["a2a:exchange"],
      });
    }
    return new ListenerTokenRegistry(entries, { defaultScopes: ["a2a:exchange"] });
  }

  /** True when `token` is one this node accepts inbound: such a token must never leave it. */
  private isOwnInboundToken(token: string): boolean {
    return this.tokenRegistry.verify(token) !== null;
  }

  private pruneExpiredNonces(nowMs: number): void {
    for (const [key, expiresAtMs] of this.seenNonces.entries()) {
      if (expiresAtMs < nowMs) {
        this.seenNonces.delete(key);
      }
    }
  }

  /** The kept nonces as text, or null: sealed with a vault, otherwise the readable file. */
  private readStoredNoncesSync(): string | null {
    const vault = this.nonceVault;
    if (!vault) return readPlainNoncesSync(this.nonceStorePath);
    return readSealedNoncesSync(vault, this.nonceStorePath);
  }

  private loadNoncesFromDiskSync(): void {
    // Sealed, a copy that is there but does not open is not taken for none: this throws and
    // the listener does not start, rather than accept a replay and then write over it. A
    // readable file (her test rigs) that cannot be read is begun afresh, as it always was.
    let raw: string | null;
    try {
      raw = this.readStoredNoncesSync();
    } catch (error) {
      if (this.nonceVault) throw error;
      return;
    }
    try {
      if (raw === null) return;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const nowMs = this.now();
      for (const [k, exp] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof exp === "number" && Number.isFinite(exp) && exp >= nowMs) {
          this.seenNonces.set(k, exp);
        }
      }
      while (this.seenNonces.size > MAX_SEEN_NONCES) {
        const oldest = this.seenNonces.keys().next().value;
        if (oldest === undefined) break;
        this.seenNonces.delete(oldest);
      }
    } catch {
      // Text that is not a nonce list: begun afresh; the map stays bounded.
    }
  }

  private scheduleNoncePersistence(): void {
    const vault = this.nonceVault;
    if (vault) {
      const sealedPayload = `${JSON.stringify(Object.fromEntries(this.seenNonces))}\n`;
      this.nonceWriteChain = this.nonceWriteChain
        .then(() => vault.writeEncrypted(A2A_NONCES_FILE, sealedPayload))
        .catch(() => undefined);
      return;
    }
    if (!this.nonceStorePath) return;
    const storePath = this.nonceStorePath;
    const snapshot: Record<string, number> = {};
    for (const [k, exp] of this.seenNonces.entries()) {
      snapshot[k] = exp;
    }
    const payload = `${JSON.stringify(snapshot)}\n`;
    this.nonceWriteChain = this.nonceWriteChain
      .then(async () => {
        await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
        await writeFileDurably(storePath, payload);
      })
      .catch(() => undefined);
  }

  private rememberNonce(nonceKey: string): void {
    const nowMs = this.now();
    this.pruneExpiredNonces(nowMs);
    this.seenNonces.set(nonceKey, nowMs + this.maxSkewMs * 2);
    while (this.seenNonces.size > MAX_SEEN_NONCES) {
      const oldest = this.seenNonces.keys().next().value;
      if (oldest === undefined) break;
      this.seenNonces.delete(oldest);
    }
    this.scheduleNoncePersistence();
  }

  private resolvePolicyContext(): PolicyContext | undefined {
    return typeof this.policyContext === "function" ? this.policyContext() : this.policyContext;
  }

  async handleEnvelope(
    envelope: A2aSignedEnvelope,
    context?: { clientCertSha?: string; requireClientCert?: boolean; tokenPeerId?: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const ctx = this.resolvePolicyContext();
    if (ctx?.handsOff === true) {
      return { status: 403, body: { ok: false, error: "Hands-off mode blocks A2A exchange." } };
    }
    if (ctx?.visualTaint === true || ctx?.sight?.isVisuallyTainted() === true) {
      return {
        status: 403,
        body: { ok: false, error: "Active visual taint latch blocks A2A exchange." },
      };
    }
    if (ctx?.readOutsideText === true) {
      return {
        status: 403,
        body: { ok: false, error: "Active taint latch blocks A2A exchange." },
      };
    }

    if (
      !envelope ||
      typeof envelope.senderId !== "string" ||
      typeof envelope.skillId !== "string" ||
      typeof envelope.nonce !== "string" ||
      typeof envelope.signature !== "string" ||
      typeof envelope.issuedAtMs !== "number" ||
      typeof envelope.payload !== "object" ||
      envelope.payload === null ||
      Array.isArray(envelope.payload)
    ) {
      return { status: 400, body: { ok: false, error: "Malformed A2A signed envelope." } };
    }

    const senderPubPem = this.trustedPeers.get(envelope.senderId);
    if (!senderPubPem) {
      return { status: 403, body: { ok: false, error: "Untrusted or unknown A2A sender." } };
    }
    if (context?.tokenPeerId !== undefined && context.tokenPeerId !== envelope.senderId) {
      return {
        status: 403,
        body: { ok: false, error: "A2A bearer token was issued to a different peer." },
      };
    }

    const expectedSenderCert = this.trustedPeerCerts.get(envelope.senderId);
    if (expectedSenderCert) {
      if (context?.clientCertSha !== undefined) {
        if (!fingerprintsEqual(context.clientCertSha, expectedSenderCert)) {
          return {
            status: 403,
            body: { ok: false, error: "Client mTLS certificate does not match A2A senderId." },
          };
        }
      } else if (context?.requireClientCert) {
        return {
          status: 401,
          body: { ok: false, error: "Client mTLS certificate required for A2A senderId." },
        };
      }
    }

    if (envelope.targetPeerId && envelope.targetPeerId !== this.nodeId) {
      return { status: 403, body: { ok: false, error: "Mismatched A2A targetPeerId." } };
    }

    if (Math.abs(this.now() - envelope.issuedAtMs) > this.maxSkewMs) {
      return {
        status: 401,
        body: { ok: false, error: "A2A envelope timestamp outside allowed skew window." },
      };
    }

    if (envelope.nonce.length < 8) {
      return { status: 401, body: { ok: false, error: "Invalid A2A nonce." } };
    }

    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(envelope.signature, "base64");
    } catch {
      return { status: 401, body: { ok: false, error: "Malformed A2A signature encoding." } };
    }
    let sigValid: boolean;
    try {
      sigValid = verify(null, envelopeBodyBytes(envelope), senderPubPem, sigBytes);
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      return { status: 401, body: { ok: false, error: "Invalid A2A Ed25519 signature." } };
    }

    this.pruneExpiredNonces(this.now());
    const nonceKey = `${envelope.senderId}:${envelope.nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      return { status: 409, body: { ok: false, error: "Replayed A2A nonce rejected." } };
    }
    this.rememberNonce(nonceKey);

    const guardedIn = guardA2aTaskPayload(
      {
        skillId: envelope.skillId,
        text: "",
        metadata: envelope.payload,
      },
      { maxPayloadBytes: this.maxPayloadBytes, maxDelegationDepth: 1 },
    );
    if (!guardedIn.ok) {
      return { status: 403, body: { ok: false, error: guardedIn.reason } };
    }

    let cleanPayload: Record<string, unknown> = guardedIn.metadata;
    if (this.policyEngine) {
      const decision = this.policyEngine.evaluate({
        peerId: envelope.senderId,
        direction: "inbound",
        skillId: envelope.skillId,
        payload: cleanPayload,
        ...(ctx ? { policyContext: ctx } : {}),
      });
      if (!decision.allowed) {
        return { status: 403, body: { ok: false, error: decision.reason } };
      }
      cleanPayload = decision.filteredPayload ?? decision.sanitizedPayload ?? {};
    }

    let rawResponse =
      (await this.onMessage?.({
        senderId: envelope.senderId,
        ...(envelope.targetPeerId ? { targetPeerId: envelope.targetPeerId } : {}),
        skillId: envelope.skillId,
        payload: cleanPayload,
        envelope,
      })) ?? {};

    if (this.policyEngine && this.filterResponsesWithPolicy) {
      // The reply is a disclosure to the sender: its rules decide which fields leave.
      const disclosure = this.policyEngine.evaluate({
        peerId: envelope.senderId,
        direction: "outbound",
        skillId: envelope.skillId,
        payload: rawResponse,
        ...(ctx ? { policyContext: ctx } : {}),
      });
      if (!disclosure.allowed) {
        return { status: 403, body: { ok: false, error: disclosure.reason } };
      }
      rawResponse = disclosure.filteredPayload ?? disclosure.sanitizedPayload ?? {};
    }

    const guardedOut = guardA2aTaskPayload(
      {
        skillId: envelope.skillId,
        text: "",
        metadata: rawResponse,
      },
      { maxPayloadBytes: this.maxPayloadBytes, maxDelegationDepth: 1 },
    );
    if (!guardedOut.ok || containsCredentialOrSecret(JSON.stringify(rawResponse))) {
      return {
        status: 500,
        body: { ok: false, error: "Blocked outbound A2A response containing sensitive data." },
      };
    }

    const scrubbedResponse = scrubRecordStrings(guardedOut.metadata) as Record<string, unknown>;
    return {
      status: 200,
      body: {
        ok: true,
        senderId: this.nodeId,
        response: scrubbedResponse,
      },
    };
  }

  private isInboundClientIpAllowed(clientIp: string): boolean {
    if (!clientIp || clientIp === "unknown") return false;
    if (!this.lanOptIn) {
      return isStrictLoopbackHost(clientIp);
    }
    if (isStrictLoopbackHost(clientIp) || isPrivateLanHost(clientIp)) {
      return true;
    }
    if (this.allowPublicRelay) {
      const mapped = normalizeMappedIpv4(clientIp);
      return (
        !BLOCKED_METADATA_HOSTS.has(clientIp) &&
        !BLOCKED_METADATA_HOSTS.has(mapped) &&
        !isSpecialUseOrNonUnicastIpv4(mapped) &&
        !classifyBlockedTransitionIpv6(clientIp)
      );
    }
    return false;
  }

  private isPinnedClientCertAllowed(clientCertSha: string): boolean {
    for (const allowedSha of this.allowedClientCertSha256) {
      if (fingerprintsEqual(clientCertSha, allowedSha)) return true;
    }
    for (const peerSha of this.trustedPeerCerts.values()) {
      if (fingerprintsEqual(clientCertSha, peerSha)) return true;
    }
    return false;
  }

  private readJsonBody(req: IncomingMessage): Promise<
    | { ok: true; data: A2aSignedEnvelope }
    | { ok: false; status: 400 | 408 | 413; error: string }
  > {
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      const onData = (chunk: Buffer): void => {
        if (done) return;
        total += chunk.length;
        if (total > this.maxPayloadBytes) {
          done = true;
          cleanup();
          // The rest is read and dropped first, so the peer can read the 413 (see the helper).
          void hearOutRequestBody(req, hearOutBytesFor(this.maxPayloadBytes)).then(() =>
            resolveBody({ ok: false, status: 413, error: "A2A payload too large." }),
          );
          return;
        }
        chunks.push(chunk);
      };

      const onEnd = (): void => {
        if (done) return;
        done = true;
        cleanup();
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            resolveBody({ ok: false, status: 400, error: "Expected JSON object body." });
            return;
          }
          resolveBody({ ok: true, data: parsed as A2aSignedEnvelope });
        } catch {
          resolveBody({ ok: false, status: 400, error: "Invalid JSON body." });
        }
      };

      const onError = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({ ok: false, status: 400, error: "Request stream error." });
      };

      const onClose = (): void => {
        if (done) return;
        done = true;
        cleanup();
        resolveBody({ ok: false, status: 400, error: "Request stream closed." });
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        req.pause();
        resolveBody({ ok: false, status: 408, error: "A2A request body timeout." });
      }, this.requestTimeoutMs);
      timer.unref?.();

      const cleanup = (): void => {
        clearTimeout(timer);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("close", onClose);
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("close", onClose);
    });
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.listenUrl) {
      const port = this.server ? (this.server.address() as AddressInfo).port : 0;
      return { url: this.listenUrl, port };
    }
    if (this.mode === "local") {
      this.listenUrl = `local://${this.nodeId}`;
      return { url: this.listenUrl, port: 0 };
    }

    this.assertHardenedServerConfig();
    if (!this.tls) {
      throw new Error("A2aTransport requires mTLS credentials.");
    }
    const tlsCfg = this.tls;

    const bindCheck = validateListenerBindHost("a2a", this.host, {
      lanOptIn: this.lanOptIn,
      allowPublicHostPolicy: this.allowPublicRelay,
    });
    if (!bindCheck.ok) {
      throw new Error(`Refused A2A transport bind host "${this.host}": ${bindCheck.reason}`);
    }
    const formattedHost = this.host.includes(":") && !this.host.startsWith("[")
      ? `[${this.host}]`
      : this.host;
    const bindUrlCheck = validateA2aPeerUrl(`https://${formattedHost}:1`, {
      allowPublicRelay: this.allowPublicRelay,
    });
    if (!bindUrlCheck.ok || (!bindUrlCheck.isLan && !this.allowPublicRelay)) {
      throw new Error(`Refused non-LAN A2A transport bind host "${this.host}".`);
    }

    const sendJson = (
      res: ServerResponse,
      status: number,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ): void => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      const scrubbed = scrubRecordStrings(body);
      let serialized = JSON.stringify(scrubbed);
      let effectiveStatus = status;
      if (Buffer.byteLength(serialized, "utf8") > this.maxResponseBytes) {
        effectiveStatus = status >= 400 ? status : 502;
        serialized = JSON.stringify({
          ok: false,
          error: "A2A response exceeded maximum allowed size.",
        });
      }
      const shouldClose = effectiveStatus === 408 || effectiveStatus === 413;
      res.writeHead(effectiveStatus, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(serialized)),
        ...extraHeaders,
        ...(shouldClose ? { connection: "close" } : {}),
      });
      res.end(serialized, () => {
        if (shouldClose) {
          res.socket?.destroy();
        }
      });
    };

    const requestHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const clientIp = normalizeClientIp(req.socket?.remoteAddress);
      if (!this.isInboundClientIpAllowed(clientIp)) {
        sendJson(res, 403, { ok: false, error: "A2A peer IP rejected by listener policy." });
        return;
      }

      // Only failed sign-ins (bad or missing certificate or token) spend this per-address
      // budget. Once it is used up, only a peer with a strong token gets in: one busy
      // enrolled peer, or someone guessing behind the same address, can neither lock out a
      // peer that signs in nor go on guessing a weak token.
      const preAuthKey = `ip:${clientIp}`;
      const overBudget = this.preAuthLimiter.check(preAuthKey);
      const refuse = (status: number, error: string): void => {
        const preAuthRate = overBudget.allowed
          ? this.preAuthLimiter.consume(preAuthKey)
          : overBudget;
        if (!preAuthRate.allowed) {
          sendJson(
            res,
            429,
            { ok: false, error: "A2A rate limit exceeded." },
            { "Retry-After": String(preAuthRate.retryAfterSeconds) },
          );
          return;
        }
        sendJson(res, status, { ok: false, error });
      };

      const tlsSocket = req.socket as TLSSocket;
      if (tlsCfg.caPem && !tlsSocket.authorized) {
        refuse(401, "Client mTLS certificate required or untrusted.");
        return;
      }
      const peerCert = tlsSocket.getPeerCertificate?.(true);
      if (!peerCert || !Buffer.isBuffer(peerCert.raw) || peerCert.raw.length === 0) {
        refuse(401, "Client mTLS certificate required.");
        return;
      }
      const clientCertSha = certDerSha256(peerCert.raw);
      const mustVerifyPins =
        !tlsCfg.caPem ||
        this.allowedClientCertSha256.size > 0 ||
        this.trustedPeerCerts.size > 0;
      if (mustVerifyPins && !this.isPinnedClientCertAllowed(clientCertSha)) {
        refuse(403, "Client mTLS certificate is not authorized.");
        return;
      }

      const authIdentity = this.tokenRegistry.verify(
        extractBearerToken(req.headers.authorization),
        { strongOnly: !overBudget.allowed },
      );
      if (!authIdentity) {
        refuse(401, "Unauthorized");
        return;
      }

      // Keyed by the pinned client certificate too, so peers sharing a token or an address
      // (a relay, NAT, loopback) cannot use up each other's budget.
      const rate = this.clientLimiter.consume(
        `ip:${clientIp}|cert:${clientCertSha}|tok:${authIdentity.id}`,
      );
      if (!rate.allowed) {
        sendJson(
          res,
          429,
          { ok: false, error: "A2A rate limit exceeded." },
          { "Retry-After": String(rate.retryAfterSeconds) },
        );
        return;
      }

      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method !== "POST" || (urlPath !== "/" && urlPath !== "/a2a" && urlPath !== "/a2a/message")) {
        sendJson(res, 404, { ok: false, error: "Not found" });
        return;
      }

      const body = await this.readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error });
        return;
      }

      const result = await this.handleEnvelope(body.data, {
        clientCertSha,
        requireClientCert: true,
        ...(authIdentity.id.startsWith(PEER_TOKEN_ID_PREFIX)
          ? { tokenPeerId: authIdentity.principal }
          : {}),
      });
      sendJson(res, result.status, result.body);
    };

    const timeoutOpts = {
      headersTimeoutMs: this.headersTimeoutMs,
      requestTimeoutMs: this.requestTimeoutMs,
      keepAliveTimeoutMs: this.keepAliveTimeoutMs,
      maxConnections: this.maxConnections,
    };

    const server = createHttpsServer(
      buildPqcTlsServerOptions({
        ...buildHardenedHttpServerOptions(timeoutOpts),
        key: tlsCfg.keyPem,
        cert: tlsCfg.certPem,
        ...(tlsCfg.caPem ? { ca: tlsCfg.caPem } : {}),
        requestCert: true,
        rejectUnauthorized: Boolean(tlsCfg.caPem),
      }),
      (req, res) => {
        void requestHandler(req, res).catch((err: unknown) => {
          sendJson(res, 500, {
            ok: false,
            code: INTERNAL_FAILURE_CODE,
            error: outwardFailure("a2a", err),
          });
        });
      },
    );
    applyHardenedHttpServerTimeouts(server, timeoutOpts);
    server.on("secureConnection", (tlsSock: TLSSocket) => {
      try {
        assertPqcTlsHandshake(tlsSock, { role: "server", context: "A2A server" });
      } catch {
        tlsSock.destroy();
      }
    });
    server.on("clientError", (_err, socket) => socket.destroy());

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.port, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
    this.listenUrl = `https://${formattedHost}:${addr.port}`;
    return { url: this.listenUrl, port: addr.port };
  }

  private signEnvelope(message: A2aTransportMessage, cleanPayload: Record<string, unknown>): A2aSignedEnvelope {
    const unsigned: Omit<A2aSignedEnvelope, "signature"> = {
      senderId: this.nodeId,
      ...(message.targetPeerId !== undefined ? { targetPeerId: message.targetPeerId } : {}),
      skillId: message.skillId,
      payload: cleanPayload,
      issuedAtMs: Math.trunc(this.now()),
      nonce: randomBytes(12).toString("hex"),
    };
    const signature = sign(null, envelopeBodyBytes(unsigned), this.privateKeyPem).toString("base64");
    return { ...unsigned, signature };
  }

  private async resolveAndValidatePeerIp(
    url: URL,
    isLan: boolean,
  ): Promise<
    | { ok: true; pinned?: { address: string; family: 4 | 6 } }
    | { ok: false; status: number; error: string }
  > {
    const rawHost = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    const cleanHost = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
    const ipFamily = isIP(cleanHost);
    if (ipFamily !== 0) {
      if (classifyBlockedTransitionIpv6(cleanHost)) {
        return {
          ok: false,
          status: 403,
          error: `Blocked A2A peer special-purpose IPv6 "${cleanHost}".`,
        };
      }
      const mappedV4 = normalizeMappedIpv4(cleanHost);
      if (
        BLOCKED_METADATA_HOSTS.has(cleanHost) ||
        BLOCKED_METADATA_HOSTS.has(mappedV4) ||
        isSpecialUseOrNonUnicastIpv4(mappedV4) ||
        mappedV4.startsWith("169.254.") ||
        mappedV4.startsWith("0.") ||
        mappedV4.startsWith("fe80:") ||
        mappedV4.startsWith("ff00:") ||
        mappedV4 === "::" ||
        cleanHost.startsWith("fe80:") ||
        cleanHost === "::"
      ) {
        return {
          ok: false,
          status: 403,
          error: `Blocked A2A peer metadata, unspecified, non-unicast, or link-local IP "${cleanHost}".`,
        };
      }
      if (!isLan) {
        if (
          !isPublicIp(cleanHost) ||
          isSpecialUseOrNonUnicastIpv4(mappedV4) ||
          isPrivateIpv4(mappedV4) ||
          /^127\./.test(mappedV4) ||
          mappedV4 === "::1" ||
          cleanHost === "::1" ||
          isPrivateLanHost(cleanHost)
        ) {
          return {
            ok: false,
            status: 403,
            error: `Refused public A2A relay non-public IP "${cleanHost}".`,
          };
        }
      }
      return {
        ok: true,
        pinned: { address: cleanHost, family: ipFamily === 6 ? 6 : 4 },
      };
    }

    if (this.hasCustomFetchImpl && !this.hasCustomDnsLookup) {
      return { ok: true };
    }

    const rawResolved = await this.dnsLookup(cleanHost, { all: true });
    const entries = Array.isArray(rawResolved) ? rawResolved : [rawResolved];
    if (entries.length === 0) {
      return {
        ok: false,
        status: 403,
        error: `DNS lookup returned no addresses for A2A peer "${cleanHost}".`,
      };
    }

    for (const entry of entries) {
      const addr = (
        entry.address.replace(/^\[(.*)\]$/, "$1").split("%")[0] ?? entry.address
      ).toLowerCase();
      if (classifyBlockedTransitionIpv6(addr)) {
        return {
          ok: false,
          status: 403,
          error: `Blocked A2A peer "${cleanHost}" resolving to special-purpose IPv6 "${addr}".`,
        };
      }
      const mappedV4 = normalizeMappedIpv4(addr);
      if (
        !addr ||
        BLOCKED_METADATA_HOSTS.has(addr) ||
        BLOCKED_METADATA_HOSTS.has(mappedV4) ||
        isSpecialUseOrNonUnicastIpv4(mappedV4) ||
        mappedV4.startsWith("169.254.") ||
        mappedV4.startsWith("0.") ||
        mappedV4.startsWith("fe80:") ||
        mappedV4.startsWith("ff00:") ||
        mappedV4 === "::" ||
        addr.startsWith("fe80:") ||
        addr === "::"
      ) {
        return {
          ok: false,
          status: 403,
          error: `Blocked A2A peer "${cleanHost}" resolving to metadata, unspecified, non-unicast, or link-local IP "${addr}".`,
        };
      }
      if (!isLan) {
        if (
          !isPublicIp(addr) ||
          isSpecialUseOrNonUnicastIpv4(mappedV4) ||
          isPrivateIpv4(mappedV4) ||
          /^127\./.test(mappedV4) ||
          mappedV4 === "::1" ||
          addr === "::1" ||
          isPrivateLanHost(addr)
        ) {
          return {
            ok: false,
            status: 403,
            error: `Refused public A2A relay "${cleanHost}" resolving to non-public IP "${addr}".`,
          };
        }
      }
    }

    const first = entries[0];
    if (!first) {
      return {
        ok: false,
        status: 403,
        error: `DNS lookup returned no addresses for A2A peer "${cleanHost}".`,
      };
    }
    return {
      ok: true,
      pinned: {
        address: first.address,
        family: first.family === 6 ? 6 : 4,
      },
    };
  }

  private readLimitedNodeResponse(
    res: IncomingMessage,
    resolveReq: (val: { status: number; text: string }) => void,
    rejectReq: (err: Error) => void,
  ): void {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    res.on("data", (c: Buffer) => {
      if (settled) return;
      total += c.length;
      if (total > this.maxResponseBytes) {
        settled = true;
        res.destroy();
        rejectReq(new Error("A2A peer response exceeded maximum allowed size."));
        return;
      }
      chunks.push(c);
    });
    res.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectReq(err instanceof Error ? err : new Error(String(err)));
    });
    res.on("end", () => {
      if (settled) return;
      settled = true;
      resolveReq({
        status: res.statusCode ?? 500,
        text: Buffer.concat(chunks).toString("utf8"),
      });
    });
  }

  private async readLimitedFetchResponse(res: Response): Promise<string> {
    if (!res.body) {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > this.maxResponseBytes) {
        throw new Error("A2A peer response exceeded maximum allowed size.");
      }
      return text;
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > this.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("A2A peer response exceeded maximum allowed size.");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async sendNodeRequest(
    url: URL,
    bodyStr: string,
    bearerToken?: string,
    pinned?: { address: string; family: 4 | 6 },
  ): Promise<{ status: number; text: string }> {
    if (url.protocol !== "https:") {
      throw new Error(`A2A requires https: (plain "${url.protocol}" is rejected).`);
    }
    const bareHostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    return await new Promise((resolveReq, rejectReq) => {
      const req = httpsRequest(
        {
          protocol: "https:",
          hostname: bareHostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
            ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
          },
          agent: false,
          rejectUnauthorized: true,
          ...(this.tls?.caPem ? { ca: this.tls.caPem } : {}),
          ...(this.tls?.certPem ? { cert: this.tls.certPem, key: this.tls.keyPem } : {}),
          ...(pinned
            ? {
                lookup: (_host, opts, cb) => {
                  if (typeof opts === "object" && opts !== null && opts.all) {
                    cb(null, [pinned]);
                  } else {
                    cb(null, pinned.address, pinned.family);
                  }
                },
              }
            : {}),
          ...buildPqcTlsClientOptions(),
        },
        (res) => {
          this.readLimitedNodeResponse(res, resolveReq, rejectReq);
        },
      );
      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(new Error("A2A outbound request timed out."));
      });
      const verifyAndSend = (tlsSocket: TLSSocket): void => {
        try {
          assertPqcTlsHandshake(tlsSocket, { role: "client", context: "A2A peer" });
        } catch (err: unknown) {
          req.destroy(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (!req.destroyed) {
          req.write(bodyStr);
          req.end();
        }
      };
      req.once("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        if (!tlsSocket.connecting && tlsSocket.encrypted && tlsSocket.getPeerCertificate()?.raw?.byteLength) {
          verifyAndSend(tlsSocket);
        } else {
          tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
        }
      });
      req.on("error", rejectReq);
    });
  }

  private async sendPinnedHttps(
    url: URL,
    bodyStr: string,
    expectedCertSha256: string,
    bearerToken?: string,
    pinned?: { address: string; family: 4 | 6 },
  ): Promise<{ status: number; text: string }> {
    if (url.protocol !== "https:") {
      throw new Error(`A2A requires https: (plain "${url.protocol}" is rejected).`);
    }
    const bareHostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    return await new Promise((resolveReq, rejectReq) => {
      const req = httpsRequest(
        {
          protocol: "https:",
          hostname: bareHostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
            ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
          },
          agent: false,
          rejectUnauthorized: Boolean(this.tls?.caPem),
          ...(this.tls?.caPem ? { ca: this.tls.caPem } : {}),
          ...(this.tls?.certPem ? { cert: this.tls.certPem, key: this.tls.keyPem } : {}),
          ...(pinned
            ? {
                lookup: (_host, opts, cb) => {
                  if (typeof opts === "object" && opts !== null && opts.all) {
                    cb(null, [pinned]);
                  } else {
                    cb(null, pinned.address, pinned.family);
                  }
                },
              }
            : {}),
          ...buildPqcTlsClientOptions(),
        },
        (res) => {
          this.readLimitedNodeResponse(res, resolveReq, rejectReq);
        },
      );

      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(new Error("A2A outbound request timed out."));
      });

      const verifyAndSendPinned = (tlsSocket: TLSSocket): void => {
        try {
          assertPqcTlsHandshake(tlsSocket, { role: "client", context: "A2A pinned peer" });
        } catch (err: unknown) {
          req.destroy(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const peerCert = tlsSocket.getPeerCertificate();
        if (!peerCert || !Buffer.isBuffer(peerCert.raw)) {
          req.destroy(new Error("Missing peer TLS certificate for fingerprint pinning."));
          return;
        }
        const actual = certDerSha256(peerCert.raw);
        if (!fingerprintsEqual(actual, expectedCertSha256)) {
          req.destroy(new Error("Peer TLS certificate fingerprint mismatch."));
          return;
        }
        if (!req.destroyed) {
          req.write(bodyStr);
          req.end();
        }
      };

      req.on("error", rejectReq);
      req.once("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        if (!tlsSocket.connecting && tlsSocket.encrypted && tlsSocket.getPeerCertificate()?.raw?.byteLength) {
          verifyAndSendPinned(tlsSocket);
        } else {
          tlsSocket.once("secureConnect", () => verifyAndSendPinned(tlsSocket));
        }
      });
    });
  }

  async send(targetUrl: string, message: A2aTransportMessage): Promise<A2aTransportSendResult> {
    const ctx = this.resolvePolicyContext();
    if (ctx?.handsOff === true) {
      return { ok: false, status: 403, error: "Hands-off mode blocks outbound A2A exchange." };
    }
    if (ctx?.visualTaint === true || ctx?.sight?.isVisuallyTainted() === true) {
      return {
        ok: false,
        status: 403,
        error: "Active visual taint latch blocks outbound A2A exchange.",
      };
    }

    let outboundPayload = message.payload;

    if (this.policyEngine) {
      const decision = this.policyEngine.evaluate({
        peerId: message.targetPeerId?.trim() || "anonymous",
        direction: "outbound",
        skillId: message.skillId,
        taskId: message.taskId,
        payload: outboundPayload,
        sourcePaths: message.sourcePaths,
        ...(ctx ? { policyContext: ctx } : {}),
      });
      if (!decision.allowed) {
        return { ok: false, status: 403, error: decision.reason };
      }
      outboundPayload = decision.filteredPayload ?? decision.sanitizedPayload ?? {};
    } else if (ctx?.readOutsideText === true) {
      return {
        ok: false,
        status: 403,
        error: "Active taint latch blocks outbound A2A exchange.",
      };
    }

    const guarded = guardA2aTaskPayload(
      {
        skillId: message.skillId,
        text: "",
        metadata: outboundPayload,
      },
      { maxPayloadBytes: this.maxPayloadBytes, maxDelegationDepth: 1 },
    );
    if (!guarded.ok) {
      return { ok: false, status: 403, error: guarded.reason };
    }

    const envelope = this.signEnvelope(message, guarded.metadata);

    if (this.mode === "local" || targetUrl.startsWith("local://")) {
      if (this.localDeliver) {
        try {
          const resp = await this.localDeliver(targetUrl, envelope);
          const clean = scrubRecordStrings(resp) as Record<string, unknown>;
          return { ok: true, status: 200, response: clean };
        } catch (err) {
          if (this.offlineQueue) {
            this.outbox.push({ targetUrl, message, createdAt: this.now() });
            return { ok: false, queued: true, error: "Offline; queued in A2A outbox." };
          }
          return {
            ok: false,
            error: withoutSecrets(err instanceof Error ? err.message : String(err)),
          };
        }
      }
      this.outbox.push({ targetUrl, message, createdAt: this.now() });
      return { ok: true, status: 202, queued: true, response: { queued: true } };
    }

    const effectiveTarget =
      this.mode === "relay" && this.relayUrl ? this.relayUrl : targetUrl;
    const urlCheck = validateA2aPeerUrl(effectiveTarget, {
      allowPublicRelay: this.allowPublicRelay,
      trustedRelays: this.trustedRelays,
    });
    if (!urlCheck.ok) {
      return { ok: false, status: 403, error: urlCheck.reason };
    }

    const bodyStr = JSON.stringify(envelope);
    const expectedCert =
      message.expectedCertSha256 ??
      (message.targetPeerId ? this.trustedPeerCerts.get(message.targetPeerId) : undefined);
    const outboundBearer =
      message.bearerToken?.trim() ||
      (message.targetPeerId ? this.peerBearerTokens.get(message.targetPeerId) : undefined);
    if (outboundBearer && this.isOwnInboundToken(outboundBearer)) {
      return {
        ok: false,
        status: 403,
        error: "Refused to send one of this node's own inbound A2A tokens to a peer.",
      };
    }

    try {
      const ipCheck = await this.resolveAndValidatePeerIp(urlCheck.url, urlCheck.isLan);
      if (!ipCheck.ok) {
        return { ok: false, status: ipCheck.status, error: ipCheck.error };
      }

      let status: number;
      let text: string;
      let isOpaqueRedirect = false;
      if (expectedCert) {
        const pinnedRes = await this.sendPinnedHttps(
          urlCheck.url,
          bodyStr,
          expectedCert,
          outboundBearer,
          ipCheck.pinned,
        );
        status = pinnedRes.status;
        text = pinnedRes.text;
      } else if (!this.hasCustomFetchImpl) {
        const nodeRes = await this.sendNodeRequest(
          urlCheck.url,
          bodyStr,
          outboundBearer,
          ipCheck.pinned,
        );
        status = nodeRes.status;
        text = nodeRes.text;
      } else {
        const res = await this.fetchImpl(urlCheck.url.toString(), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(outboundBearer ? { Authorization: `Bearer ${outboundBearer}` } : {}),
          },
          body: bodyStr,
          redirect: "manual",
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        status = res.status;
        isOpaqueRedirect = res.type === "opaqueredirect";
        text = await this.readLimitedFetchResponse(res);
      }

      if (isOpaqueRedirect || (status >= 300 && status < 400)) {
        return {
          ok: false,
          status,
          error: `Blocked HTTP redirect response (${status}) from A2A peer.`,
        };
      }

      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          status,
          error: `Peer returned non-JSON HTTP ${status}.`,
        };
      }

      if (status < 200 || status >= 300 || parsed["ok"] !== true) {
        return {
          ok: false,
          status,
          error: withoutSecrets(
            typeof parsed["error"] === "string"
              ? parsed["error"]
              : `A2A peer rejected message with HTTP ${status}.`,
          ),
        };
      }

      const respObj =
        typeof parsed["response"] === "object" &&
        parsed["response"] !== null &&
        !Array.isArray(parsed["response"])
          ? (parsed["response"] as Record<string, unknown>)
          : {};
      if (containsCredentialOrSecret(JSON.stringify(respObj))) {
        return {
          ok: false,
          status: 502,
          error: "Blocked A2A peer response containing sensitive credentials.",
        };
      }
      return {
        ok: true,
        status,
        ...(typeof parsed["senderId"] === "string" ? { senderId: parsed["senderId"] } : {}),
        response: scrubRecordStrings(respObj) as Record<string, unknown>,
      };
    } catch (err) {
      if (this.offlineQueue) {
        this.outbox.push({ targetUrl, message, createdAt: this.now() });
        return {
          ok: false,
          queued: true,
          error: "Transport unreachable; queued in A2A outbox.",
        };
      }
      return {
        ok: false,
        error: withoutSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async flushOutbox(): Promise<{ sent: number; remaining: number }> {
    const pending = [...this.outbox];
    this.outbox.length = 0;
    let sent = 0;
    for (const item of pending) {
      const res = await this.send(item.targetUrl, item.message);
      if (res.ok && !res.queued) {
        sent += 1;
      } else {
        this.outbox.push(item);
      }
    }
    return { sent, remaining: this.outbox.length };
  }

  async close(): Promise<void> {
    await this.nonceWriteChain;
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listenUrl = "";
    srv.closeAllConnections?.();
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }

  async stop(): Promise<void> {
    await this.close();
  }
}
