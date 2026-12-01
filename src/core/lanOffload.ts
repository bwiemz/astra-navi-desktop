import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { isPrivateLanIpv4 } from "./mdns.ts";
import { isPrivateLanHost, type PrivacyScope } from "./workerMesh.ts";

/**
 * NVIDIA PAIR-Compatible mDNS + mTLS LAN Inference Offloading (`experimental`).
 *
 * Discovers GPU inference peers on the private LAN via DNS-SD mDNS (`_nvidia-pair._tcp.local`),
 * filters strictly to RFC1918/loopback/link-local addresses, selects peers respecting VRAM,
 * warm models, thermal state, and privacy scopes, and executes OpenAI-compatible inference
 * exclusively over mutually authenticated TLS (mTLS) with pinned SHA-256 certificate digests.
 */

export const PAIR_MDNS_SERVICE_TYPE = "_nvidia-pair._tcp.local";
export const ASTRA_PAIR_ALIAS_SERVICE = "_astranavi-pair._tcp.local";
const MAX_MDNS_PACKET_BYTES = 1500;
const MAX_DNS_LABELS = 128;

export interface PairPeerRecord {
  id: string;
  instanceName: string;
  hostName: string;
  address: string;
  port: number;
  serviceType: string;
  protocol: "mtls";
  apiFormat: "openai";
  models: string[];
  vramFreeMb: number;
  vramTotalMb?: number;
  /** Explicitly paired/pinned 64-hex SHA-256 certificate digest (NEVER populated from unauthenticated mDNS). */
  certFingerprintSha256?: string;
  /** Unauthenticated fingerprint hint advertised in mDNS TXT (`fp=...`) for UI display only; never trusted for pinning. */
  advertisedFingerprintSha256?: string;
  /** Shortened 16-hex fingerprint tail advertised in mDNS TXT (`fp=...`). */
  fingerprintTail?: string;
  /** True only when user explicitly marked this peer trusted for sensitive/private payloads. */
  fullMirrorTrusted: boolean;
  healthy: boolean;
  onBattery?: boolean;
  thermalThrottled?: boolean;
  discoveredAtMs: number;
  ttlSeconds: number;
}

export interface PairMtlsConfig {
  /** PEM-encoded client certificate presented to the PAIR server. */
  clientCertPem: string;
  /** PEM-encoded client private key. */
  clientKeyPem: string;
  /** Optional PEM CA certificate used to verify the peer chain. */
  caCertPem?: string;
  /** Expected 64-hex SHA-256 digest of the peer server certificate DER (pinned!). */
  expectedServerCertSha256: string;
  /** Request timeout in ms (default 30_000). */
  timeoutMs?: number;
}

export interface PairChatRequest {
  model: string;
  messages: readonly { role: "system" | "user" | "assistant"; content: string }[];
  maxTokens?: number;
  temperature?: number;
  minVramMb?: number;
  privacy?: PrivacyScope;
}

export interface PairChatResponse {
  peerId: string;
  model: string;
  content: string;
  serverCertSha256: string;
  latencyMs: number;
}

function normalizeSha256Hex(raw: string): string {
  return raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

/** Computes lowercase 64-hex SHA-256 digest of a DER certificate buffer. */
export function certDerSha256(rawDer: Buffer): string {
  return createHash("sha256").update(rawDer).digest("hex").toLowerCase();
}

/** Constant-time SHA-256 fingerprint match preventing timing side-channels. */
export function fingerprintsEqual(actualHex: string, expectedHex: string): boolean {
  const a = normalizeSha256Hex(actualHex);
  const b = normalizeSha256Hex(expectedHex);
  if (a.length !== 64 || b.length !== 64) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

// --- DNS-SD mDNS Packet Encoding & Parsing for `_nvidia-pair._tcp.local` ---

function encodeDnsName(name: string): Buffer {
  const labels = name
    .replace(/\.$/, "")
    .split(".")
    .filter((l) => l.length > 0);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const utf = Buffer.from(label, "utf8");
    if (utf.length > 63) throw new Error(`mDNS label too long: ${label}`);
    parts.push(Buffer.from([utf.length]), utf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function decodeDnsName(packet: Buffer, startOffset: number): { name: string; nextOffset: number } | null {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = -1;
  const visited = new Set<number>();

  while (offset < packet.length) {
    if (labels.length > MAX_DNS_LABELS || visited.has(offset)) return null;
    visited.add(offset);
    const len = packet[offset] ?? 0;
    if (len === 0) {
      if (nextOffset === -1) nextOffset = offset + 1;
      return { name: labels.join("."), nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) return null;
      const ptr = ((len & 0x3f) << 8) | (packet[offset + 1] ?? 0);
      if (ptr < 12 || ptr >= packet.length) return null;
      if (nextOffset === -1) nextOffset = offset + 2;
      offset = ptr;
      continue;
    }
    if (len > 63) return null;
    offset += 1;
    if (offset + len > packet.length) return null;
    labels.push(packet.subarray(offset, offset + len).toString("utf8"));
    offset += len;
  }
  return null;
}

function encodeResourceRecord(name: string, type: number, ttl: number, rdata: Buffer): Buffer {
  const head = encodeDnsName(name);
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(0x0001, 2); // CLASS IN
  meta.writeUInt32BE(ttl, 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([head, meta, rdata]);
}

function ipv4ToBytes(ip: string): Buffer | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

export interface PairMdnsAnnouncementOptions {
  instanceName: string;
  hostName: string;
  port: number;
  addresses: readonly string[];
  models: readonly string[];
  vramFreeMb: number;
  vramTotalMb?: number;
  fingerprintTail?: string;
  serviceType?: string;
  ttlSeconds?: number;
}

/**
 * Encodes an NVIDIA PAIR-compatible mDNS DNS-SD response packet advertising
 * `_nvidia-pair._tcp.local` strictly for private LAN IPv4 addresses.
 */
export function encodePairMdnsAnnouncement(options: PairMdnsAnnouncementOptions): Buffer {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError(`Invalid PAIR mDNS port: ${options.port}`);
  }
  const cleanAddresses = options.addresses.filter((addr) => isPrivateLanIpv4(addr));
  if (cleanAddresses.length === 0) {
    throw new Error("PAIR mDNS announcement requires at least one private LAN IPv4 address.");
  }
  const serviceType = options.serviceType ?? PAIR_MDNS_SERVICE_TYPE;
  const ttl = Math.max(10, Math.round(options.ttlSeconds ?? 120));
  const cleanHost =
    options.hostName.replace(/\.local$/i, "").replace(/[^a-zA-Z0-9-]/g, "-") || "pair-node";
  const hostFqdn = `${cleanHost.slice(0, 48)}.local`;
  const cleanInstance = options.instanceName.replaceAll(".", " ").trim().slice(0, 48) || "PAIR Node";
  const instanceFqdn = `${cleanInstance}.${serviceType}`;

  const records: Buffer[] = [];
  // PTR
  records.push(encodeResourceRecord(serviceType, 12, ttl, encodeDnsName(instanceFqdn)));

  // SRV
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(0, 0);
  srvHead.writeUInt16BE(0, 2);
  srvHead.writeUInt16BE(options.port, 4);
  records.push(
    encodeResourceRecord(instanceFqdn, 33, ttl, Buffer.concat([srvHead, encodeDnsName(hostFqdn)])),
  );

  // TXT
  const txtPairs: string[] = [
    "txtvers=1",
    "proto=mtls",
    "api=openai",
    `vram_free_mb=${Math.max(0, Math.round(options.vramFreeMb))}`,
  ];
  if (options.vramTotalMb !== undefined) {
    txtPairs.push(`vram_total_mb=${Math.max(0, Math.round(options.vramTotalMb))}`);
  }
  if (options.models.length > 0) {
    const modelsCsv = options.models
      .map((m) => m.trim())
      .filter(Boolean)
      .join(",")
      .slice(0, 180);
    if (modelsCsv) txtPairs.push(`models=${modelsCsv}`);
  }
  if (options.fingerprintTail && /^[0-9a-fA-F]{8,64}$/.test(options.fingerprintTail)) {
    txtPairs.push(`fp=${options.fingerprintTail.toLowerCase()}`);
  }
  const txtRdata = Buffer.concat(
    txtPairs.map((entry) => {
      const b = Buffer.from(entry, "utf8");
      return Buffer.concat([Buffer.from([Math.min(255, b.length)]), b.subarray(0, 255)]);
    }),
  );
  records.push(encodeResourceRecord(instanceFqdn, 16, ttl, txtRdata));

  // A records
  for (const addr of cleanAddresses) {
    const bytes = ipv4ToBytes(addr);
    if (bytes) records.push(encodeResourceRecord(hostFqdn, 1, ttl, bytes));
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(records.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, ...records]);
}

/**
 * Parses a raw mDNS DNS-SD response packet for `_nvidia-pair._tcp.local` (or `_astranavi-pair._tcp.local`).
 * Drops any peer advertising a public/non-LAN IPv4 address or missing `proto=mtls`.
 */
export function parsePairMdnsPacket(
  packet: Buffer,
  nowMs = Date.now(),
): PairPeerRecord | null {
  if (packet.length < 12 || packet.length > MAX_MDNS_PACKET_BYTES) return null;
  const flags = packet.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return null; // Must be an mDNS response (QR=1).

  const qdcount = packet.readUInt16BE(4);
  const ancount = packet.readUInt16BE(6);
  const nscount = packet.readUInt16BE(8);
  const arcount = packet.readUInt16BE(10);
  const totalRecords = ancount + nscount + arcount;
  if (totalRecords === 0 || totalRecords > 64) return null;

  let offset = 12;
  for (let i = 0; i < qdcount; i += 1) {
    const q = decodeDnsName(packet, offset);
    if (!q || q.nextOffset + 4 > packet.length) return null;
    offset = q.nextOffset + 4;
  }

  let matchedServiceType: string | null = null;
  let instanceFqdn: string | null = null;
  let srvTarget: string | null = null;
  let srvPort = 0;
  let ttlSeconds = 120;
  const txtMap = new Map<string, string>();
  const aRecords = new Map<string, string[]>();

  for (let i = 0; i < totalRecords; i += 1) {
    const decoded = decodeDnsName(packet, offset);
    if (!decoded || decoded.nextOffset + 10 > packet.length) break;
    const rrName = decoded.name;
    const type = packet.readUInt16BE(decoded.nextOffset);
    const ttl = packet.readUInt32BE(decoded.nextOffset + 4);
    const rdlength = packet.readUInt16BE(decoded.nextOffset + 8);
    const rdataStart = decoded.nextOffset + 10;
    const rdataEnd = rdataStart + rdlength;
    if (rdataEnd > packet.length) break;

    if (type === 12) {
      // PTR
      const lower = rrName.toLowerCase();
      if (lower === PAIR_MDNS_SERVICE_TYPE || lower === ASTRA_PAIR_ALIAS_SERVICE) {
        const ptr = decodeDnsName(packet, rdataStart);
        if (ptr) {
          matchedServiceType = lower;
          instanceFqdn = ptr.name;
          ttlSeconds = ttl || 120;
        }
      }
    } else if (type === 33 && rdlength >= 6) {
      // SRV
      const port = packet.readUInt16BE(rdataStart + 4);
      const target = decodeDnsName(packet, rdataStart + 6);
      if (target && (!instanceFqdn || rrName.toLowerCase() === instanceFqdn.toLowerCase())) {
        srvPort = port;
        srvTarget = target.name;
        ttlSeconds = Math.min(ttlSeconds, ttl || 120);
      }
    } else if (type === 16) {
      // TXT
      let pos = rdataStart;
      while (pos < rdataEnd) {
        const strLen = packet[pos] ?? 0;
        pos += 1;
        if (pos + strLen > rdataEnd) break;
        const entry = packet.subarray(pos, pos + strLen).toString("utf8");
        pos += strLen;
        const eq = entry.indexOf("=");
        if (eq > 0) {
          txtMap.set(entry.slice(0, eq).toLowerCase(), entry.slice(eq + 1));
        }
      }
    } else if (type === 1 && rdlength === 4) {
      // A
      const ip = `${packet[rdataStart]}.${packet[rdataStart + 1]}.${packet[rdataStart + 2]}.${packet[rdataStart + 3]}`;
      const list = aRecords.get(rrName.toLowerCase()) ?? [];
      list.push(ip);
      aRecords.set(rrName.toLowerCase(), list);
    }

    offset = rdataEnd;
  }

  if (!matchedServiceType || !instanceFqdn || !srvTarget || srvPort <= 0) return null;
  if ((txtMap.get("proto") ?? "").toLowerCase() !== "mtls") return null;

  const candidateIps = aRecords.get(srvTarget.toLowerCase()) ?? [];
  const privateIp = candidateIps.find((ip) => isPrivateLanIpv4(ip));
  if (!privateIp) return null;

  const instanceName = instanceFqdn.replace(new RegExp(`\\.${matchedServiceType}$`, "i"), "");
  const models = (txtMap.get("models") ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const vramFreeMb = Math.max(0, Number.parseInt(txtMap.get("vram_free_mb") ?? "0", 10) || 0);
  const vramTotalRaw = Number.parseInt(txtMap.get("vram_total_mb") ?? "", 10);
  const fp = txtMap.get("fp")?.toLowerCase();

  return {
    id: `${instanceName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}@${privateIp}:${srvPort}`,
    instanceName,
    hostName: srvTarget,
    address: privateIp,
    port: srvPort,
    serviceType: matchedServiceType,
    protocol: "mtls",
    apiFormat: "openai",
    models,
    vramFreeMb,
    ...(Number.isFinite(vramTotalRaw) && vramTotalRaw > 0 ? { vramTotalMb: vramTotalRaw } : {}),
    // Unauthenticated mDNS TXT `fp=` is strictly an informational hint, NEVER a trusted cert pin.
    ...(fp && /^[0-9a-f]{8,64}$/.test(fp)
      ? fp.length === 64
        ? { advertisedFingerprintSha256: fp, fingerprintTail: fp.slice(-16) }
        : { fingerprintTail: fp }
      : {}),
    fullMirrorTrusted: false,
    healthy: true,
    discoveredAtMs: nowMs,
    ttlSeconds: Math.max(10, ttlSeconds),
  };
}

/** Registry for mDNS-discovered and manually paired NVIDIA PAIR LAN inference nodes. */
export class PairMdnsDiscovery {
  private readonly peers = new Map<string, PairPeerRecord>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  ingestMdnsPacket(packet: Buffer): PairPeerRecord | null {
    const parsed = parsePairMdnsPacket(packet, this.now());
    if (!parsed) return null;
    const existing = this.peers.get(parsed.id);
    this.peers.set(parsed.id, {
      ...parsed,
      // Preserve ONLY explicit user trust & explicitly paired SHA-256 pin; never trust mDNS `fp=`.
      fullMirrorTrusted: existing?.fullMirrorTrusted ?? false,
      ...(existing?.certFingerprintSha256
        ? { certFingerprintSha256: existing.certFingerprintSha256 }
        : {}),
    });
    return this.peers.get(parsed.id) ?? null;
  }

  registerPeer(peer: PairPeerRecord): void {
    if (!isPrivateLanHost(peer.address)) {
      throw new Error(`Refused non-LAN PAIR peer address "${peer.address}".`);
    }
    this.peers.set(peer.id, { ...peer, models: [...peer.models] });
  }

  setPeerTrust(peerId: string, trust: { fullMirrorTrusted?: boolean; certFingerprintSha256?: string }): boolean {
    const existing = this.peers.get(peerId);
    if (!existing) return false;
    this.peers.set(peerId, {
      ...existing,
      ...(trust.fullMirrorTrusted !== undefined ? { fullMirrorTrusted: trust.fullMirrorTrusted } : {}),
      ...(trust.certFingerprintSha256 !== undefined
        ? { certFingerprintSha256: normalizeSha256Hex(trust.certFingerprintSha256) }
        : {}),
    });
    return true;
  }

  pruneExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [id, peer] of this.peers) {
      if (nowMs - peer.discoveredAtMs > peer.ttlSeconds * 1000) {
        this.peers.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  listPeers(): PairPeerRecord[] {
    this.pruneExpired();
    return [...this.peers.values()];
  }

  /** Selects the highest-scoring eligible LAN PAIR peer, respecting privacy scope and VRAM needs. */
  selectBestPeer(request: {
    model?: string;
    minVramMb?: number;
    privacy?: PrivacyScope;
  }): PairPeerRecord | null {
    this.pruneExpired();
    const sensitive =
      request.privacy?.containsScreenCapture === true ||
      request.privacy?.containsNotifications === true ||
      request.privacy?.containsPrivateFiles === true;

    let best: PairPeerRecord | null = null;
    let bestScore = -Infinity;

    for (const peer of this.peers.values()) {
      if (!peer.healthy || peer.onBattery || peer.thermalThrottled) continue;
      if (sensitive && !peer.fullMirrorTrusted) continue;
      if ((request.minVramMb ?? 0) > 0 && peer.vramFreeMb < (request.minVramMb ?? 0)) continue;

      let score = peer.vramFreeMb / 512;
      if (request.model && peer.models.includes(request.model)) score += 100;
      if (peer.certFingerprintSha256) score += 10;
      if (score > bestScore) {
        bestScore = score;
        best = peer;
      }
    }
    return best;
  }
}

// --- mTLS Pinned LAN Inference Offloading Client & Server -----------------

function assertPrivatePeer(peer: Pick<PairPeerRecord, "address" | "port">): void {
  if (!isPrivateLanHost(peer.address)) {
    throw new Error(
      `Refusing non-LAN PAIR offload target "${peer.address}"; inference offloading is strictly private LAN only.`,
    );
  }
  if (!Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) {
    throw new Error(`Invalid PAIR peer port ${peer.port}.`);
  }
}

/**
 * NVIDIA PAIR-compatible mTLS HTTP/JSON client.
 * Presents client certificate + private key AND enforces constant-time SHA-256 pinning
 * of the peer server certificate before accepting any inference response.
 */
export class PairMtlsClient {
  private readonly tls: PairMtlsConfig;

  constructor(tls: PairMtlsConfig) {
    const expected = normalizeSha256Hex(tls.expectedServerCertSha256);
    if (expected.length !== 64) {
      throw new Error("PairMtlsClient requires a 64-hex SHA-256 expectedServerCertSha256 pin.");
    }
    this.tls = {
      ...tls,
      expectedServerCertSha256: expected,
    };
  }

  private async requestJson(
    peer: Pick<PairPeerRecord, "address" | "port" | "certFingerprintSha256">,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, unknown>; serverCertSha256: string }> {
    assertPrivatePeer(peer);
    // Always enforce the client's pinned SHA-256; fail closed if peer metadata conflicts with it.
    const expectedPin = this.tls.expectedServerCertSha256;
    if (
      peer.certFingerprintSha256 &&
      !fingerprintsEqual(peer.certFingerprintSha256, expectedPin)
    ) {
      throw new Error(
        `PAIR peer certificate pin conflict (peer metadata does not match client expectedServerCertSha256 pin).`,
      );
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const timeoutMs = Math.max(1_000, this.tls.timeoutMs ?? 30_000);

    return new Promise((resolve, reject) => {
      let verifiedCertSha = "";
      let settled = false;
      let requestSent = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const verifyAndSend = (tlsSocket: TLSSocket): void => {
        if (settled || requestSent) return;
        const peerCert = tlsSocket.getPeerCertificate(true);
        if (!peerCert.raw || peerCert.raw.length === 0) {
          const err = new Error("PAIR server did not present a TLS certificate.");
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        const actualSha = certDerSha256(peerCert.raw);
        if (!fingerprintsEqual(actualSha, expectedPin)) {
          const err = new Error(
            `PAIR server TLS certificate fingerprint mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
          );
          tlsSocket.destroy(err);
          fail(err);
          return;
        }
        verifiedCertSha = actualSha;
        requestSent = true;
        // Only write HTTP headers + prompt payload AFTER the peer TLS certificate SHA-256 pin matches!
        if (payload) req.write(payload);
        req.end();
      };

      const req = httpsRequest(
        {
          host: peer.address,
          port: peer.port,
          path,
          method,
          cert: this.tls.clientCertPem,
          key: this.tls.clientKeyPem,
          ...(this.tls.caCertPem ? { ca: this.tls.caCertPem } : {}),
          // Pin verification is enforced pre-transmit on `secureConnect` AND in `checkServerIdentity` when CA is set.
          rejectUnauthorized: Boolean(this.tls.caCertPem),
          checkServerIdentity: (_hostname, cert) => {
            if (!cert.raw || cert.raw.length === 0) {
              return new Error("PAIR server did not present a TLS certificate.");
            }
            const actualSha = certDerSha256(cert.raw);
            if (!fingerprintsEqual(actualSha, expectedPin)) {
              return new Error(
                `PAIR server TLS certificate fingerprint mismatch (expected ${expectedPin.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…).`,
              );
            }
            verifiedCertSha = actualSha;
            return undefined;
          },
          agent: false,
          timeout: timeoutMs,
          headers: {
            Accept: "application/json",
            ...(payload
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(payload, "utf8")),
                }
              : {}),
          },
        },
        (res) => {
          const tlsSocket = res.socket as TLSSocket;
          const peerCert = tlsSocket.getPeerCertificate(true);
          if (!peerCert.raw || peerCert.raw.length === 0) {
            req.destroy();
            fail(new Error("PAIR server peer certificate missing after TLS handshake."));
            return;
          }
          const actualSha = certDerSha256(peerCert.raw);
          if (!fingerprintsEqual(actualSha, expectedPin)) {
            req.destroy();
            fail(new Error("PAIR server TLS certificate fingerprint mismatch."));
            return;
          }
          verifiedCertSha = actualSha;

          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            } catch {
              // Empty or non-JSON body.
            }
            resolve({
              status: res.statusCode ?? 0,
              json: parsed,
              serverCertSha256: verifiedCertSha,
            });
          });
        },
      );

      req.on("socket", (rawSocket) => {
        const tlsSocket = rawSocket as TLSSocket;
        if (tlsSocket.encrypted && tlsSocket.getPeerCertificate(true).raw?.length) {
          verifyAndSend(tlsSocket);
        } else {
          tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
        }
      });

      req.on("timeout", () => {
        req.destroy(new Error(`PAIR mTLS request timed out after ${timeoutMs} ms.`));
      });
      req.on("error", (err) => fail(err));
    });
  }

  /** Probes a PAIR LAN peer's `/v1/models` endpoint over pinned mTLS. */
  async probePeer(
    peer: Pick<PairPeerRecord, "address" | "port" | "certFingerprintSha256">,
  ): Promise<{ ok: boolean; models: string[]; serverCertSha256: string }> {
    const res = await this.requestJson(peer, "GET", "/v1/models");
    const data = Array.isArray(res.json["data"]) ? (res.json["data"] as { id?: string }[]) : [];
    const models = data.map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean);
    return {
      ok: res.status >= 200 && res.status < 300,
      models,
      serverCertSha256: res.serverCertSha256,
    };
  }

  /** Sends an OpenAI-compatible chat completion offload request over pinned mTLS. */
  async offloadChatCompletion(
    peer: PairPeerRecord,
    request: PairChatRequest,
  ): Promise<PairChatResponse> {
    const sensitive =
      request.privacy?.containsScreenCapture === true ||
      request.privacy?.containsNotifications === true ||
      request.privacy?.containsPrivateFiles === true;
    if (sensitive && !peer.fullMirrorTrusted) {
      throw new Error(
        `Refused offloading sensitive payload to untrusted PAIR peer "${peer.instanceName}".`,
      );
    }

    const started = Date.now();
    const res = await this.requestJson(peer, "POST", "/v1/chat/completions", {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxTokens ?? 512,
      temperature: request.temperature ?? 0.2,
      stream: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`PAIR peer "${peer.instanceName}" returned HTTP ${res.status}.`);
    }
    const choices = res.json["choices"] as { message?: { content?: string } }[] | undefined;
    const content = typeof choices?.[0]?.message?.content === "string" ? choices[0].message.content : "";
    return {
      peerId: peer.id,
      model: request.model,
      content,
      serverCertSha256: res.serverCertSha256,
      latencyMs: Math.max(0, Date.now() - started),
    };
  }
}

export interface PairMtlsServerHandle {
  host: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Starts a LAN-only mTLS OpenAI-compatible PAIR inference server verifying client certificates
 * against an allowlisted set of client certificate SHA-256 digests (`allowedClientCertSha256`).
 */
export async function startPairMtlsServer(options: {
  host?: string;
  port?: number;
  serverCertPem: string;
  serverKeyPem: string;
  caCertPem?: string;
  allowedClientCertSha256: readonly string[];
  models: readonly string[];
  maxBodyBytes?: number;
  onChatCompletion: (body: {
    model: string;
    messages: { role: string; content: string }[];
  }) => Promise<string>;
}): Promise<PairMtlsServerHandle> {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!isPrivateLanHost(host)) {
    throw new Error(`Refused non-LAN PAIR server bind host "${host}".`);
  }
  const allowedPins = options.allowedClientCertSha256.map(normalizeSha256Hex).filter((h) => h.length === 64);
  const maxBodyBytes = Math.max(4096, options.maxBodyBytes ?? 256 * 1024);

  const server: HttpsServer = createHttpsServer(
    {
      cert: options.serverCertPem,
      key: options.serverKeyPem,
      ...(options.caCertPem ? { ca: options.caCertPem } : {}),
      requestCert: true,
      rejectUnauthorized: Boolean(options.caCertPem),
    },
    (req: IncomingMessage, res: ServerResponse) => {
      const remoteIp = (req.socket.remoteAddress ?? "").trim().replace(/^::ffff:/i, "");
      if (!remoteIp || !isPrivateLanHost(remoteIp)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "PAIR mTLS server accepts private LAN peers only." }));
        return;
      }

      const tlsSocket = req.socket as TLSSocket;
      const clientCert = tlsSocket.getPeerCertificate(true);
      if (!clientCert.raw || clientCert.raw.length === 0) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Client mTLS certificate required." }));
        return;
      }
      const clientSha = certDerSha256(clientCert.raw);
      const clientAllowed = allowedPins.some((pin) => fingerprintsEqual(clientSha, pin));
      if (!clientAllowed) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Client mTLS certificate is not authorized." }));
        return;
      }

      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: options.models.map((id) => ({ id, object: "model" })),
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let overflowed = false;
        req.on("data", (c: Buffer) => {
          receivedBytes += c.length;
          if (receivedBytes > maxBodyBytes) {
            if (!overflowed) {
              overflowed = true;
              res.writeHead(413, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: `PAIR request body exceeded ${maxBodyBytes} bytes.` }));
              req.destroy();
            }
            return;
          }
          chunks.push(c);
        });
        req.on("end", () => {
          if (overflowed) return;
          let parsed: { model?: string; messages?: { role: string; content: string }[] };
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof parsed;
          } catch {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid JSON" }));
            return;
          }
          void options
            .onChatCompletion({
              model: parsed.model ?? options.models[0] ?? "local",
              messages: parsed.messages ?? [],
            })
            .then((content) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  id: "pair-chatcmpl",
                  object: "chat.completion",
                  choices: [{ index: 0, message: { role: "assistant", content } }],
                }),
              );
            })
            .catch((err: unknown) => {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
            });
        });
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    host,
    port: addr.port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
