import { randomBytes, sign, verify } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from "node:https";
import { isIP, type AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { containsCredentialOrSecret, guardA2aTaskPayload } from "./a2aAgentCard.ts";
import type { A2aPolicyEngine } from "./a2aPolicyEngine.ts";
import { MAX_FEDERATION_SKEW_MS } from "./federation.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import { validateListenerBindHost } from "./listenerSecurity.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import { isPrivateIpv4, isPublicIp } from "./riskRules.ts";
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
  tls?: A2aTransportTlsOptions;
  relayUrl?: string;
  allowPublicRelay?: boolean;
  trustedRelays?: readonly string[];
  mode?: "http" | "https" | "relay" | "local";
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
  maxSkewMs?: number;
  now?: () => number;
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
const MAX_SEEN_NONCES = 10_000;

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
  const host = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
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
  const host = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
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
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported A2A URL scheme "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "A2A URLs must not embed credentials." };
  }

  const rawHost = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/\.+$/, "");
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

function scrubRecordStrings(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubRecordStrings(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubRecordStrings(v, depth + 1);
    }
    return out;
  }
  return value;
}

export class A2aTransport {
  readonly nodeId: string;
  private readonly host: string;
  private readonly port: number;
  private readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  private readonly trustedPeers = new Map<string, string>();
  private readonly trustedPeerCerts = new Map<string, string>();
  private readonly tls?: A2aTransportTlsOptions;
  private readonly relayUrl?: string;
  private readonly allowPublicRelay: boolean;
  private readonly lanOptIn: boolean;
  private readonly trustedRelays?: readonly string[];
  private readonly mode: "http" | "https" | "relay" | "local";
  private readonly offlineQueue: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetchImpl: boolean;
  private readonly hasCustomDnsLookup: boolean;
  private readonly dnsLookup: NonNullable<A2aTransportOptions["dnsLookup"]>;
  private readonly maxPayloadBytes: number;
  private readonly maxSkewMs: number;
  private readonly now: () => number;
  private readonly policyEngine?: A2aPolicyEngine;
  private readonly onMessage?: A2aTransportOptions["onMessage"];
  private readonly localDeliver?: A2aTransportOptions["localDeliver"];
  private readonly seenNonces = new Set<string>();
  private readonly outbox: A2aOutboxEntry[] = [];
  private server: Server | HttpsServer | null = null;
  private listenUrl = "";

  constructor(options: A2aTransportOptions) {
    this.nodeId = options.nodeId;
    this.host = (options.host ?? "127.0.0.1").trim();
    this.port = options.port ?? 0;
    this.privateKeyPem = options.privateKeyPem;
    this.publicKeyPem = options.publicKeyPem;
    for (const [id, pem] of Object.entries(options.trustedPeers ?? {})) {
      this.trustedPeers.set(id, pem);
    }
    for (const [id, sha] of Object.entries(options.trustedPeerCerts ?? {})) {
      this.trustedPeerCerts.set(id, sha);
    }
    this.tls = options.tls;
    this.relayUrl = options.relayUrl;
    this.allowPublicRelay = options.allowPublicRelay ?? false;
    this.lanOptIn = options.lanOptIn ?? false;
    this.trustedRelays = options.trustedRelays;
    this.mode = options.mode ?? (options.tls ? "https" : "http");
    if (this.mode !== "local") {
      const bindCheck = validateListenerBindHost("a2a", this.host, {
        lanOptIn: this.lanOptIn,
        allowPublicHostPolicy: this.allowPublicRelay,
      });
      if (!bindCheck.ok) {
        throw new Error(`Refused A2A transport bind host "${this.host}": ${bindCheck.reason}`);
      }
      this.host = bindCheck.host;
    }
    this.offlineQueue = options.offlineQueue ?? false;
    this.hasCustomFetchImpl = typeof options.fetchImpl === "function";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasCustomDnsLookup = typeof options.dnsLookup === "function";
    this.dnsLookup =
      options.dnsLookup ?? ((hostname) => dnsLookupDefault(hostname, { all: true }));
    this.maxPayloadBytes = Math.max(1024, options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES);
    this.maxSkewMs = Math.max(5_000, options.maxSkewMs ?? MAX_FEDERATION_SKEW_MS);
    this.now = options.now ?? (() => Date.now());
    this.policyEngine = options.policyEngine;
    this.onMessage = options.onMessage;
    this.localDeliver = options.localDeliver;
  }

  get url(): string {
    return this.listenUrl;
  }

  getOutbox(): readonly A2aOutboxEntry[] {
    return [...this.outbox];
  }

  addTrustedPeer(peerId: string, publicKeyPem: string, certSha256?: string): void {
    this.trustedPeers.set(peerId, publicKeyPem);
    if (certSha256) this.trustedPeerCerts.set(peerId, certSha256);
  }

  private rememberNonce(nonceKey: string): void {
    this.seenNonces.add(nonceKey);
    while (this.seenNonces.size > MAX_SEEN_NONCES) {
      const oldest = this.seenNonces.keys().next().value;
      if (oldest === undefined) break;
      this.seenNonces.delete(oldest);
    }
  }

  async handleEnvelope(
    envelope: A2aSignedEnvelope,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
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
      });
      if (!decision.allowed) {
        return { status: 403, body: { ok: false, error: decision.reason } };
      }
      cleanPayload = decision.filteredPayload ?? decision.sanitizedPayload ?? {};
    }

    const rawResponse =
      (await this.onMessage?.({
        senderId: envelope.senderId,
        ...(envelope.targetPeerId ? { targetPeerId: envelope.targetPeerId } : {}),
        skillId: envelope.skillId,
        payload: cleanPayload,
        envelope,
      })) ?? {};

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

  async start(): Promise<{ url: string; port: number }> {
    if (this.listenUrl) {
      const port = this.server ? (this.server.address() as AddressInfo).port : 0;
      return { url: this.listenUrl, port };
    }
    if (this.mode === "local") {
      this.listenUrl = `local://${this.nodeId}`;
      return { url: this.listenUrl, port: 0 };
    }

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
    const bindUrlCheck = validateA2aPeerUrl(`http://${formattedHost}:1`, {
      allowPublicRelay: this.allowPublicRelay,
    });
    if (!bindUrlCheck.ok || (!bindUrlCheck.isLan && !this.allowPublicRelay)) {
      throw new Error(`Refused non-LAN A2A transport bind host "${this.host}".`);
    }

    const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
      const sendJson = (status: number, body: unknown): void => {
        const serialized = JSON.stringify(body);
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(serialized)),
        });
        res.end(serialized);
      };

      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method !== "POST" || (urlPath !== "/" && urlPath !== "/a2a" && urlPath !== "/a2a/message")) {
        sendJson(404, { ok: false, error: "Not found" });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let aborted = false;

      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        total += chunk.length;
        if (total > this.maxPayloadBytes) {
          aborted = true;
          req.pause();
          const serialized = JSON.stringify({ ok: false, error: "A2A payload too large." });
          res.writeHead(413, {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(Buffer.byteLength(serialized)),
            connection: "close",
          });
          res.end(serialized);
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (aborted) return;
        let parsed: A2aSignedEnvelope;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as A2aSignedEnvelope;
        } catch {
          sendJson(400, { ok: false, error: "Invalid JSON body." });
          return;
        }
        void this.handleEnvelope(parsed)
          .then((result) => sendJson(result.status, result.body))
          .catch((err: unknown) => {
            sendJson(500, {
              ok: false,
              error: withoutSecrets(err instanceof Error ? err.message : String(err)),
            });
          });
      });
    };

    const server: Server | HttpsServer = this.tls
      ? createHttpsServer(
          {
            key: this.tls.keyPem,
            cert: this.tls.certPem,
            ...(this.tls.caPem ? { ca: this.tls.caPem } : {}),
            requestCert: this.tls.requestCert ?? Boolean(this.tls.caPem),
            rejectUnauthorized: Boolean(this.tls.caPem),
          },
          requestHandler,
        )
      : createHttpServer(requestHandler);

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.port, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
    const proto = this.tls ? "https" : "http";
    this.listenUrl = `${proto}://${formattedHost}:${addr.port}`;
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
    const cleanHost = (rawHost.split("%")[0] ?? rawHost).replace(/\.+$/, "");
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

  private async sendNodeRequest(
    url: URL,
    bodyStr: string,
    pinned?: { address: string; family: 4 | 6 },
  ): Promise<{ status: number; text: string }> {
    const isHttps = url.protocol === "https:";
    const sendFn = isHttps ? httpsRequest : httpRequest;
    const bareHostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    return await new Promise((resolveReq, rejectReq) => {
      const req = sendFn(
        {
          protocol: url.protocol,
          hostname: bareHostname,
          port: url.port ? Number(url.port) : isHttps ? 443 : 80,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
          },
          agent: false,
          ...(isHttps
            ? {
                rejectUnauthorized: true,
                ...(this.tls?.caPem ? { ca: this.tls.caPem } : {}),
                ...(this.tls?.certPem ? { cert: this.tls.certPem, key: this.tls.keyPem } : {}),
              }
            : {}),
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
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", rejectReq);
          res.on("end", () => {
            resolveReq({
              status: res.statusCode ?? 500,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", rejectReq);
      req.write(bodyStr);
      req.end();
    });
  }

  private async sendPinnedHttps(
    url: URL,
    bodyStr: string,
    expectedCertSha256: string,
    pinned?: { address: string; family: 4 | 6 },
  ): Promise<{ status: number; text: string }> {
    const bareHostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
    return await new Promise((resolveReq, rejectReq) => {
      const req = httpsRequest(
        {
          protocol: url.protocol,
          hostname: bareHostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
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
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", rejectReq);
          res.on("end", () => {
            resolveReq({
              status: res.statusCode ?? 500,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );

      let pinChecked = false;
      req.on("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        tlsSocket.once("secureConnect", () => {
          pinChecked = true;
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
        });
      });

      req.on("error", rejectReq);
      // Wait for secureConnect pin check before transmitting body bytes if socket isn't encrypted yet.
      req.once("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        if (tlsSocket.encrypted && pinChecked) {
          req.write(bodyStr);
          req.end();
        } else {
          tlsSocket.once("secureConnect", () => {
            if (!req.destroyed) {
              req.write(bodyStr);
              req.end();
            }
          });
        }
      });
    });
  }

  async send(targetUrl: string, message: A2aTransportMessage): Promise<A2aTransportSendResult> {
    let outboundPayload = message.payload;

    if (this.policyEngine) {
      const decision = this.policyEngine.evaluate({
        peerId: message.targetPeerId?.trim() || "anonymous",
        direction: "outbound",
        skillId: message.skillId,
        taskId: message.taskId,
        payload: outboundPayload,
        sourcePaths: message.sourcePaths,
      });
      if (!decision.allowed) {
        return { ok: false, status: 403, error: decision.reason };
      }
      outboundPayload = decision.filteredPayload ?? decision.sanitizedPayload ?? {};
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

    try {
      const ipCheck = await this.resolveAndValidatePeerIp(urlCheck.url, urlCheck.isLan);
      if (!ipCheck.ok) {
        return { ok: false, status: ipCheck.status, error: ipCheck.error };
      }

      let status: number;
      let text: string;
      let isOpaqueRedirect = false;
      if (urlCheck.url.protocol === "https:" && expectedCert) {
        const pinnedRes = await this.sendPinnedHttps(
          urlCheck.url,
          bodyStr,
          expectedCert,
          ipCheck.pinned,
        );
        status = pinnedRes.status;
        text = pinnedRes.text;
      } else if (!this.hasCustomFetchImpl) {
        const nodeRes = await this.sendNodeRequest(urlCheck.url, bodyStr, ipCheck.pinned);
        status = nodeRes.status;
        text = nodeRes.text;
      } else {
        const res = await this.fetchImpl(urlCheck.url.toString(), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: bodyStr,
          redirect: "manual",
        });
        status = res.status;
        isOpaqueRedirect = res.type === "opaqueredirect";
        text = await res.text();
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
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listenUrl = "";
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }

  async stop(): Promise<void> {
    await this.close();
  }
}
