import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { sanitizeHandoff } from "./continuity.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import { hidePrivateKeyBlocks } from "./secrets.ts";
import {
  isTailscaleMagicDnsHost,
  requestPinnedTailscaleHttps,
  type PinnedTailscaleConnectOptions,
  type TailscaleLookupAllFn,
} from "./tailscaleMesh.ts";
import { isPrivateLanHost, parseIpv6Groups } from "./workerMesh.ts";

/**
 * Encrypted Peer-to-Peer LAN State Sync Engine (Tier 10 §5).
 *
 * Synchronizes sanitized session handoffs, user preferences, and pinned state records
 * across paired LAN/Tailscale Astra Navi nodes using:
 * - Deterministic Last-Write-Wins (LWW) CRDT merge (timestamp + originNodeId tiebreak)
 * - Encrypt-then-sign envelopes (AES-256-GCM confidentiality + Ed25519 authenticity)
 * - Strict loopback/RFC1918/CGNAT LAN host gating (`isPrivateLanHost`)
 * - Secret & raw-dump scrubbing (`sanitizeHandoff` + secret redaction)
 */

export interface SyncRecord {
  key: string;
  namespace: string;
  value: unknown;
  updatedAtMs: number;
  originNodeId: string;
  deleted: boolean;
  /** Monotonic per-origin sequence number assigned by the originating node. */
  seq?: number;
}

/** Ed25519-signed monotonic revocation record gossiped across paired PCs. */
export interface SignedRevocationRecord {
  revokedNodeId: string;
  /** Strictly monotonic positive integer revocation epoch (>= 1). */
  epoch: number;
  issuedAtMs: number;
  issuerNodeId: string;
  reason: string;
  /** Base64 Ed25519 signature created by `issuerNodeId`. */
  signature: string;
}

export const ERASURE_TOMBSTONE_NAMESPACE = "erasure_tombstone" as const;

/** Ed25519-signed cryptographic erasure tombstone CRDT record replicated across paired LAN peers. */
export interface SignedErasureTombstone {
  tombstoneId: string;
  issuerNodeId: string;
  erasedAtMs: number;
  /** SHA-256 hex digests of erased record keys (never raw sensitive text). */
  targetKeyDigests: string[];
  /** Optional SHA-256 hex digest of an erased compartment/namespace identifier. */
  compartmentDigest: string | null;
  reason: string;
  /** Base64 Ed25519 signature created by `issuerNodeId`. */
  signature: string;
}

export interface ApplyErasureTombstoneResult {
  ok: boolean;
  applied: boolean;
  purgedLocalCount: number;
  reason?: string;
}

export interface ExportDeltaEnvelopesOptions {
  /** Maximum serialized byte length per encrypted delta envelope (default 256 KiB). */
  maxChunkBytes?: number;
}

export interface DeltaEnvelopeChunk {
  envelope: EncryptedSyncEnvelope;
  chunkIndex: number;
  totalChunks: number;
  recordCount: number;
  byteLength: number;
  fromSeq: number;
  toSeq: number;
  hasMore: boolean;
}

export interface ApplyRevocationResult {
  ok: boolean;
  applied: boolean;
  reason?: string;
}

export interface RevocationGossipResult {
  applied: SignedRevocationRecord[];
  rejected: Array<{ record: SignedRevocationRecord; reason: string }>;
}

export interface EncryptedSyncEnvelope {
  /** 1 = group key shared by every node; 2 = pairwise key addressed to one paired device. */
  version: 1 | 2;
  senderNodeId: string;
  /** Version 2 only: the one paired device whose pairwise key sealed this envelope. */
  recipientNodeId?: string;
  sentAtMs: number;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  sigB64: string;
}

export interface PeerNodeKeypair {
  nodeId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Keys pinned for one paired device: its Ed25519 signing key and the pairwise AES-256 key. */
export interface PairedPeerKeys {
  ed25519PublicKeyPem: string;
  sharedKey: Uint8Array;
}

export interface PeerSyncOptions {
  nodeId: string;
  /**
   * Group mode: one 256-bit key shared by every node (version-1 envelopes). Leave unset when
   * `pairedPeerKeys` is given.
   */
  sharedSecret?: Uint8Array;
  /**
   * Pairwise mode: returns the pinned Ed25519 key and the X25519-derived pairwise key for a
   * paired device, or null when that device is not paired. Envelopes are then addressed to
   * one recipient (version 2) and only that device can open them.
   */
  pairedPeerKeys?: (peerNodeId: string) => PairedPeerKeys | null;
  privateKeyPem: string;
  publicKeyPem: string;
  trustedPeers?: Record<string, string>;
  /** Optional previously persisted revocation records to hydrate on startup. */
  initialRevocations?: readonly SignedRevocationRecord[];
  /** Optional hook fired whenever a peer is revoked locally or via verified gossip. */
  onPeerRevoked?: (record: SignedRevocationRecord) => void;
  now?: () => number;
  maxClockSkewMs?: number;
}

const DEFAULT_MAX_SKEW_MS = 5 * 60_000;
export const MAX_HTTP_BODY_BYTES = 512 * 1024;
export const DEFAULT_DELTA_CHUNK_BYTES = 256 * 1024;
const MAX_DELTA_CHUNK_BYTES = 448 * 1024;
const MIN_DELTA_CHUNK_BYTES = 4 * 1024;
const MAX_GOSSIP_REVOCATIONS_PER_REQUEST = 128;
const MAX_DELTA_DRAIN_ROUNDS = 128;

/** Redacts common API tokens, bearer credentials, and private key markers before peer sync. */
export function scrubSecretsForSync(text: string): string {
  const scrubbed = text
    .replace(/\bsk-(?:live-|proj-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[redacted-secret]")
    .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[redacted-secret]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-aws-key]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, "Bearer [redacted-token]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{12,}\b/gi, "Basic [redacted-token]")
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["']?)[^\s"',}]{8,}(["']?)/gi,
      "$1[redacted-secret]$2",
    );
  // In one pass: a pattern that looks for an end line from every header grows with the square
  // of a text holding many headers with no end. A key cut off before its end goes too.
  return hidePrivateKeyBlocks(scrubbed, "[redacted-key]");
}

/** Generates an Ed25519 node signing identity for encrypted LAN P2P sync. */
export function generatePeerKeypair(nodeId: string): PeerNodeKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    nodeId,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function envelopeAad(
  envelope: Pick<
    EncryptedSyncEnvelope,
    "version" | "senderNodeId" | "recipientNodeId" | "sentAtMs"
  >,
): Buffer {
  if (envelope.version === 2) {
    return Buffer.from(
      `astranavi-sync:2:${envelope.senderNodeId}:${envelope.recipientNodeId ?? ""}:${envelope.sentAtMs}`,
      "utf8",
    );
  }
  return Buffer.from(`astranavi-sync:${envelope.version}:${envelope.senderNodeId}:${envelope.sentAtMs}`, "utf8");
}

function canonicalSignPayload(
  envelope: Omit<EncryptedSyncEnvelope, "sigB64">,
): Buffer {
  return Buffer.from(
    [
      String(envelope.version),
      envelope.senderNodeId,
      ...(envelope.version === 2 ? [envelope.recipientNodeId ?? ""] : []),
      String(envelope.sentAtMs),
      envelope.ivB64,
      envelope.tagB64,
      envelope.ciphertextB64,
    ].join("|"),
    "utf8",
  );
}

/**
 * Namespaces whose records belong to the device that wrote them. Their CRDT slot is keyed by
 * origin as well as key, so a peer's record can never take the slot of another device's record
 * (it can only ever replace its own).
 */
const OWNED_NAMESPACES: ReadonlySet<string> = new Set([
  "memory",
  "episode",
  "companion_state",
  "open_loop",
  "mission_inbox",
]);

function recordStorageKey(namespace: string, key: string, originNodeId: string): string {
  return OWNED_NAMESPACES.has(namespace)
    ? `${namespace}\u0000${originNodeId}\u0000${key}`
    : `${namespace}\u0000${key}`;
}

function isValidSyncRecord(item: unknown): item is SyncRecord {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  const seqOk =
    r["seq"] === undefined ||
    (typeof r["seq"] === "number" && Number.isSafeInteger(r["seq"]) && r["seq"] >= 1);
  return (
    typeof r["key"] === "string" &&
    r["key"].length > 0 &&
    r["key"].length <= 160 &&
    typeof r["namespace"] === "string" &&
    r["namespace"].length <= 80 &&
    typeof r["updatedAtMs"] === "number" &&
    Number.isFinite(r["updatedAtMs"]) &&
    typeof r["originNodeId"] === "string" &&
    r["originNodeId"].length > 0 &&
    typeof r["deleted"] === "boolean" &&
    seqOk
  );
}

function revocationSignPayload(record: Omit<SignedRevocationRecord, "signature">): Buffer {
  return canonicalJsonBytes({
    type: "astranavi-revocation-v1",
    revokedNodeId: record.revokedNodeId,
    epoch: record.epoch,
    issuedAtMs: record.issuedAtMs,
    issuerNodeId: record.issuerNodeId,
    reason: record.reason,
  });
}

/** Validates structural shape of a `SignedRevocationRecord`. */
export function isValidRevocationRecord(item: unknown): item is SignedRevocationRecord {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r["revokedNodeId"] === "string" &&
    r["revokedNodeId"].trim().length > 0 &&
    r["revokedNodeId"].length <= 160 &&
    typeof r["issuerNodeId"] === "string" &&
    r["issuerNodeId"].trim().length > 0 &&
    r["issuerNodeId"].length <= 160 &&
    typeof r["epoch"] === "number" &&
    Number.isSafeInteger(r["epoch"]) &&
    r["epoch"] >= 1 &&
    typeof r["issuedAtMs"] === "number" &&
    Number.isFinite(r["issuedAtMs"]) &&
    r["issuedAtMs"] > 0 &&
    typeof r["reason"] === "string" &&
    r["reason"].length <= 240 &&
    typeof r["signature"] === "string" &&
    /^[A-Za-z0-9+/=]{16,256}$/.test(r["signature"])
  );
}

/** Signs a monotonic revocation record with an Ed25519 private key PEM. */
export function signRevocationRecord(input: {
  revokedNodeId: string;
  epoch: number;
  issuedAtMs: number;
  issuerNodeId: string;
  reason: string;
  privateKeyPem: string;
}): SignedRevocationRecord {
  const revokedNodeId = input.revokedNodeId.trim();
  const issuerNodeId = input.issuerNodeId.trim();
  const epoch = Math.trunc(input.epoch);
  const issuedAtMs = Math.trunc(input.issuedAtMs);
  const reason = input.reason.trim().slice(0, 240) || "Revoked by owner";
  if (!revokedNodeId || revokedNodeId.length > 160) {
    throw new Error("SignedRevocationRecord requires a valid revokedNodeId.");
  }
  if (!issuerNodeId || issuerNodeId.length > 160) {
    throw new Error("SignedRevocationRecord requires a valid issuerNodeId.");
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error("SignedRevocationRecord requires a positive integer epoch.");
  }
  if (!Number.isFinite(issuedAtMs) || issuedAtMs <= 0) {
    throw new Error("SignedRevocationRecord requires a valid issuedAtMs timestamp.");
  }
  const unsigned: Omit<SignedRevocationRecord, "signature"> = {
    revokedNodeId,
    epoch,
    issuedAtMs,
    issuerNodeId,
    reason,
  };
  const signature = sign(null, revocationSignPayload(unsigned), input.privateKeyPem).toString(
    "base64",
  );
  return { ...unsigned, signature };
}

/** Cryptographically verifies a `SignedRevocationRecord`'s Ed25519 signature. */
export function verifyRevocationSignature(
  record: SignedRevocationRecord,
  issuerPublicKeyPem: string,
): boolean {
  if (!isValidRevocationRecord(record)) return false;
  try {
    return verify(
      null,
      revocationSignPayload({
        revokedNodeId: record.revokedNodeId,
        epoch: record.epoch,
        issuedAtMs: record.issuedAtMs,
        issuerNodeId: record.issuerNodeId,
        reason: record.reason,
      }),
      issuerPublicKeyPem,
      Buffer.from(record.signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** Computes canonical SHA-256 hex digest for an erasure tombstone key or compartment token. */
export function hashSyncErasureToken(raw: string): string {
  return createHash("sha256").update(`astra-sync-erasure:v1:${raw.trim()}`, "utf8").digest("hex");
}

function erasureTombstoneSignPayload(
  tombstone: Omit<SignedErasureTombstone, "signature">,
): Buffer {
  return canonicalJsonBytes({
    type: "astranavi-erasure-tombstone-v1",
    tombstoneId: tombstone.tombstoneId,
    issuerNodeId: tombstone.issuerNodeId,
    erasedAtMs: tombstone.erasedAtMs,
    targetKeyDigests: [...tombstone.targetKeyDigests].sort(),
    compartmentDigest: tombstone.compartmentDigest,
    reason: tombstone.reason,
  });
}

/** Validates structural shape of a `SignedErasureTombstone`. */
export function isValidErasureTombstone(item: unknown): item is SignedErasureTombstone {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  const digests = r["targetKeyDigests"];
  const digestsOk =
    Array.isArray(digests) &&
    digests.length <= 2_048 &&
    digests.every((d) => typeof d === "string" && /^[0-9a-f]{64}$/i.test(d));
  const compOk =
    r["compartmentDigest"] === null ||
    (typeof r["compartmentDigest"] === "string" && /^[0-9a-f]{64}$/i.test(r["compartmentDigest"]));
  return (
    typeof r["tombstoneId"] === "string" &&
    r["tombstoneId"].trim().length > 0 &&
    r["tombstoneId"].length <= 128 &&
    typeof r["issuerNodeId"] === "string" &&
    r["issuerNodeId"].trim().length > 0 &&
    r["issuerNodeId"].length <= 160 &&
    typeof r["erasedAtMs"] === "number" &&
    Number.isFinite(r["erasedAtMs"]) &&
    r["erasedAtMs"] > 0 &&
    digestsOk &&
    compOk &&
    typeof r["reason"] === "string" &&
    r["reason"].length <= 240 &&
    typeof r["signature"] === "string" &&
    /^[A-Za-z0-9+/=]{16,256}$/.test(r["signature"])
  );
}

/** Signs a `SignedErasureTombstone` using the issuing node's Ed25519 private key. */
export function signErasureTombstone(input: {
  tombstoneId: string;
  issuerNodeId: string;
  erasedAtMs: number;
  targetKeyDigests: readonly string[];
  compartmentDigest?: string | null;
  reason: string;
  privateKeyPem: string;
}): SignedErasureTombstone {
  const unsigned: Omit<SignedErasureTombstone, "signature"> = {
    tombstoneId: input.tombstoneId.trim().slice(0, 128),
    issuerNodeId: input.issuerNodeId.trim().slice(0, 160),
    erasedAtMs: Math.trunc(input.erasedAtMs),
    targetKeyDigests: [...new Set(input.targetKeyDigests.map((d) => d.toLowerCase()))].sort(),
    compartmentDigest: input.compartmentDigest ? input.compartmentDigest.toLowerCase() : null,
    reason: input.reason.trim().slice(0, 240) || "Cryptographic erasure cascade",
  };
  const signature = sign(null, erasureTombstoneSignPayload(unsigned), input.privateKeyPem).toString(
    "base64",
  );
  return { ...unsigned, signature };
}

/** Cryptographically verifies a `SignedErasureTombstone`'s Ed25519 signature. */
export function verifyErasureTombstoneSignature(
  tombstone: SignedErasureTombstone,
  issuerPublicKeyPem: string,
): boolean {
  if (!isValidErasureTombstone(tombstone)) return false;
  try {
    return verify(
      null,
      erasureTombstoneSignPayload({
        tombstoneId: tombstone.tombstoneId,
        issuerNodeId: tombstone.issuerNodeId,
        erasedAtMs: tombstone.erasedAtMs,
        targetKeyDigests: tombstone.targetKeyDigests,
        compartmentDigest: tombstone.compartmentDigest,
        reason: tombstone.reason,
      }),
      issuerPublicKeyPem,
      Buffer.from(tombstone.signature, "base64"),
    );
  } catch {
    return false;
  }
}

function valuesJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function sanitizeVersionVector(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.length === 0 || k.length > 160) continue;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

export class PeerStateSyncEngine {
  readonly nodeId: string;
  readonly publicKeyPem: string;
  /** Ephemeral per-process incarnation ID so version-vector delta cursors auto-reset on peer restart. */
  readonly incarnationId: string;
  private readonly sharedKey: Buffer | null;
  private readonly pairedPeerKeys: ((peerNodeId: string) => PairedPeerKeys | null) | null;
  private readonly privateKeyPem: string;
  private readonly trustedPeers = new Map<string, string>();
  private readonly revokedPeers = new Set<string>();
  private readonly revocationRecords = new Map<string, SignedRevocationRecord>();
  private revocationEpoch = 0;
  private readonly onPeerRevoked: ((record: SignedRevocationRecord) => void) | null;
  private readonly records = new Map<string, SyncRecord>();
  private readonly erasureTombstones = new Map<string, SignedErasureTombstone>();
  private readonly erasureKeyWatermarks = new Map<string, number>();
  private readonly erasureCompartmentWatermarks = new Map<string, number>();
  private localSeq = 0;
  private readonly versionVector = new Map<string, number>();
  private readonly peerVersionVectors = new Map<string, Record<string, number>>();
  private readonly peerIncarnations = new Map<string, string>();
  private readonly seenEnvelopeNonces = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxClockSkewMs: number;
  private inFlightBeforeExport: Promise<void> | null = null;

  constructor(options: PeerSyncOptions) {
    if (options.pairedPeerKeys) {
      if (options.sharedSecret !== undefined) {
        throw new Error(
          "PeerStateSyncEngine takes either a sharedSecret or pairedPeerKeys, not both.",
        );
      }
      this.sharedKey = null;
      this.pairedPeerKeys = options.pairedPeerKeys;
    } else {
      if (options.sharedSecret?.length !== 32) {
        throw new Error("PeerStateSyncEngine requires a 32-byte (256-bit) sharedSecret.");
      }
      this.sharedKey = Buffer.from(options.sharedSecret);
      this.pairedPeerKeys = null;
    }
    this.nodeId = options.nodeId;
    this.incarnationId = randomBytes(8).toString("hex");
    this.privateKeyPem = options.privateKeyPem;
    this.publicKeyPem = options.publicKeyPem;
    this.now = options.now ?? (() => Date.now());
    this.maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_SKEW_MS;
    this.onPeerRevoked = options.onPeerRevoked ?? null;
    this.versionVector.set(this.nodeId, 0);
    this.trustedPeers.set(this.nodeId, this.publicKeyPem);
    for (const [peerId, pem] of Object.entries(options.trustedPeers ?? {})) {
      this.trustedPeers.set(peerId, pem);
    }
    if (options.initialRevocations && options.initialRevocations.length > 0) {
      this.hydrateRevocationRecords(options.initialRevocations);
    }
  }

  trustPeer(
    peerNodeId: string,
    publicKeyPem: string,
    options: { allowReTrustRevoked?: boolean } = {},
  ): void {
    const clean = peerNodeId.trim();
    if (!clean) return;
    if (this.revokedPeers.has(clean) && options.allowReTrustRevoked !== true) {
      return;
    }
    if (options.allowReTrustRevoked === true) {
      this.revokedPeers.delete(clean);
      this.revocationRecords.delete(clean);
    }
    this.trustedPeers.set(clean, publicKeyPem);
  }

  /** True when `peerNodeId` has been permanently revoked locally or via verified gossip. */
  isPeerRevoked(peerNodeId: string): boolean {
    return this.revokedPeers.has(peerNodeId.trim());
  }

  private purgePeerNonces(peerNodeId: string): void {
    for (const nonceKey of this.seenEnvelopeNonces.keys()) {
      if (nonceKey.startsWith(`${peerNodeId}:`)) {
        this.seenEnvelopeNonces.delete(nonceKey);
      }
    }
  }

  /**
   * Issues a new Ed25519-signed monotonic revocation record for `revokedNodeId`, permanently
   * revoking it locally and preparing it for gossip to all paired PCs.
   */
  issueRevocationRecord(
    revokedNodeId: string,
    reason = "Revoked by owner",
    issuedAtMs = this.now(),
  ): SignedRevocationRecord {
    const clean = revokedNodeId.trim();
    if (!clean || clean === this.nodeId) {
      throw new Error(`Cannot issue revocation record for "${revokedNodeId}".`);
    }
    const existing = this.revocationRecords.get(clean);
    const epoch = Math.max(this.revocationEpoch, existing?.epoch ?? 0) + 1;
    const record = signRevocationRecord({
      revokedNodeId: clean,
      epoch,
      issuedAtMs,
      issuerNodeId: this.nodeId,
      reason,
      privateKeyPem: this.privateKeyPem,
    });
    this.revocationEpoch = epoch;
    this.revocationRecords.set(clean, record);
    this.trustedPeers.delete(clean);
    this.revokedPeers.add(clean);
    this.purgePeerNonces(clean);
    this.onPeerRevoked?.({ ...record });
    return { ...record };
  }

  /** Revokes a previously trusted peer device, invalidates its nonces, and records a signed revocation epoch. */
  revokePeer(peerNodeId: string, reason = "Revoked by owner"): boolean {
    const clean = peerNodeId.trim();
    if (!clean || clean === this.nodeId) return false;
    this.issueRevocationRecord(clean, reason, this.now());
    return true;
  }

  /**
   * Hydrates persisted signed revocation records from local sealed storage on startup.
   * Only records signed by this device or a currently trusted peer (or previously accepted
   * local revocations) are loaded.
   */
  hydrateRevocationRecords(records: readonly SignedRevocationRecord[]): number {
    let loaded = 0;
    const sorted = [...records]
      .filter((r) => isValidRevocationRecord(r))
      .sort((a, b) => a.epoch - b.epoch);
    for (const rec of sorted) {
      if (rec.revokedNodeId === this.nodeId) continue;
      if (rec.issuerNodeId === this.nodeId) {
        if (!verifyRevocationSignature(rec, this.publicKeyPem)) continue;
      } else {
        const keys = this.keysFor(rec.issuerNodeId);
        if (!("refused" in keys) && !verifyRevocationSignature(rec, keys.pub)) continue;
      }
      const existing = this.revocationRecords.get(rec.revokedNodeId);
      if (existing && rec.epoch <= existing.epoch) continue;
      this.revocationRecords.set(rec.revokedNodeId, { ...rec });
      this.revocationEpoch = Math.max(this.revocationEpoch, rec.epoch);
      this.trustedPeers.delete(rec.revokedNodeId);
      this.revokedPeers.add(rec.revokedNodeId);
      this.purgePeerNonces(rec.revokedNodeId);
      loaded += 1;
    }
    return loaded;
  }

  /**
   * Verifies an incoming `SignedRevocationRecord`'s Ed25519 signature against the pinned key of
   * a trusted, non-revoked issuer and enforces monotonic epoch ordering before permanently
   * revoking `record.revokedNodeId`.
   */
  applyRevocationRecord(
    record: SignedRevocationRecord,
    issuerPublicKeyPem?: string,
  ): ApplyRevocationResult {
    if (!isValidRevocationRecord(record)) {
      return { ok: false, applied: false, reason: "Malformed revocation record." };
    }
    const revokedId = record.revokedNodeId.trim();
    const issuerId = record.issuerNodeId.trim();
    if (revokedId === this.nodeId) {
      return {
        ok: false,
        applied: false,
        reason: "Refused remote revocation targeting local node.",
      };
    }
    if (this.revokedPeers.has(issuerId)) {
      return {
        ok: false,
        applied: false,
        reason: `Revocation issuer "${issuerId}" has been revoked.`,
      };
    }

    let trustedPub: string;
    if (issuerId === this.nodeId) {
      trustedPub = this.publicKeyPem;
    } else {
      const keys = this.keysFor(issuerId);
      if ("refused" in keys) {
        return { ok: false, applied: false, reason: keys.refused };
      }
      trustedPub = keys.pub;
    }
    if (issuerPublicKeyPem !== undefined && issuerPublicKeyPem.trim() !== trustedPub.trim()) {
      return {
        ok: false,
        applied: false,
        reason: `Revocation issuer key for "${issuerId}" does not match pinned key.`,
      };
    }

    if (!verifyRevocationSignature(record, trustedPub)) {
      return { ok: false, applied: false, reason: "Invalid Ed25519 revocation signature." };
    }

    const existing = this.revocationRecords.get(revokedId);
    if (existing && record.epoch <= existing.epoch) {
      return {
        ok: true,
        applied: false,
        reason: `Revocation for "${revokedId}" already applied at epoch ${existing.epoch}.`,
      };
    }

    const stored: SignedRevocationRecord = {
      revokedNodeId: revokedId,
      epoch: record.epoch,
      issuedAtMs: record.issuedAtMs,
      issuerNodeId: issuerId,
      reason: record.reason,
      signature: record.signature,
    };
    this.revocationRecords.set(revokedId, stored);
    this.revocationEpoch = Math.max(this.revocationEpoch, stored.epoch);
    this.trustedPeers.delete(revokedId);
    this.revokedPeers.add(revokedId);
    this.purgePeerNonces(revokedId);
    this.onPeerRevoked?.({ ...stored });
    return { ok: true, applied: true };
  }

  /**
   * Returns signed revocation records newer than `knownEpochs` for peer-to-peer gossip propagation.
   */
  gossipRevocations(knownEpochs?: Readonly<Record<string, number>>): SignedRevocationRecord[] {
    const out: SignedRevocationRecord[] = [];
    for (const rec of this.revocationRecords.values()) {
      const peerEpoch = Math.max(0, Math.trunc(knownEpochs?.[rec.revokedNodeId] ?? 0));
      if (rec.epoch > peerEpoch) {
        out.push({ ...rec });
      }
    }
    out.sort((a, b) => a.epoch - b.epoch || a.revokedNodeId.localeCompare(b.revokedNodeId));
    return out.slice(-MAX_GOSSIP_REVOCATIONS_PER_REQUEST);
  }

  /** Verifies and applies a batch of gossiped `SignedRevocationRecord`s in monotonic epoch order. */
  applyRevocationGossip(records: readonly SignedRevocationRecord[]): RevocationGossipResult {
    const applied: SignedRevocationRecord[] = [];
    const rejected: Array<{ record: SignedRevocationRecord; reason: string }> = [];
    const ordered = [...records].sort((a, b) => {
      const ea = typeof a?.epoch === "number" ? a.epoch : 0;
      const eb = typeof b?.epoch === "number" ? b.epoch : 0;
      return ea - eb;
    });
    for (const rec of ordered) {
      const res = this.applyRevocationRecord(rec);
      if (!res.ok) {
        rejected.push({ record: rec, reason: res.reason ?? "Rejected revocation record." });
      } else if (res.applied) {
        applied.push({ ...rec });
      }
    }
    return { applied, rejected };
  }

  isPeerTrusted(peerNodeId: string): boolean {
    if (this.revokedPeers.has(peerNodeId)) return false;
    if (this.pairedPeerKeys) return this.pairedPeerKeys(peerNodeId) !== null;
    return this.trustedPeers.has(peerNodeId);
  }

  /** Current per-origin monotonic sequence vector observed by this node. */
  getVersionVector(): Record<string, number> {
    const out: Record<string, number> = { [this.nodeId]: this.localSeq };
    for (const [origin, seq] of this.versionVector.entries()) {
      out[origin] = seq;
    }
    return out;
  }

  /** Highest monotonic sequence number observed for `originNodeId`. */
  getSeqForOrigin(originNodeId: string): number {
    return this.versionVector.get(originNodeId) ?? 0;
  }

  /** Last known version vector acknowledged by `peerNodeId`. */
  getPeerVersionVector(peerNodeId: string): Record<string, number> {
    return { ...(this.peerVersionVectors.get(peerNodeId) ?? {}) };
  }

  /** Monotonically advances the known acknowledged version vector for `peerNodeId`. */
  recordPeerVersionVector(peerNodeId: string, vector: Readonly<Record<string, number>>): void {
    const cleanPeer = peerNodeId.trim();
    if (!cleanPeer) return;
    const prev = this.peerVersionVectors.get(cleanPeer) ?? {};
    const next: Record<string, number> = { ...prev };
    for (const [origin, seq] of Object.entries(vector)) {
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) {
        next[origin] = Math.max(next[origin] ?? 0, seq);
      }
    }
    this.peerVersionVectors.set(cleanPeer, next);
  }

  /** Last known process incarnation ID observed for `peerKey`, or `undefined`. */
  getPeerIncarnation(peerKey: string): string | undefined {
    return this.peerIncarnations.get(peerKey.trim());
  }

  /**
   * Records the remote peer's process incarnation ID. Returns `true` when the peer restarted
   * (incarnation changed from a previously known value), resetting its sequence cursor so
   * re-announced tombstones and records after a restart are never skipped.
   */
  observePeerIncarnation(peerKey: string, remoteNodeId: string | undefined, incarnationId: string): boolean {
    const cleanKey = peerKey.trim();
    const cleanInc = incarnationId.trim();
    if (!cleanKey || !cleanInc) return false;
    const prev =
      this.peerIncarnations.get(cleanKey) ??
      (remoteNodeId ? this.peerIncarnations.get(remoteNodeId) : undefined);
    this.peerIncarnations.set(cleanKey, cleanInc);
    if (remoteNodeId) this.peerIncarnations.set(remoteNodeId, cleanInc);
    if (prev !== undefined && prev !== cleanInc) {
      if (remoteNodeId) this.versionVector.set(remoteNodeId, 0);
      this.peerVersionVectors.delete(cleanKey);
      if (remoteNodeId) this.peerVersionVectors.delete(remoteNodeId);
      return true;
    }
    return false;
  }

  /** True when envelopes use per-device pairwise keys (version 2) instead of a group key. */
  get isPairwise(): boolean {
    return this.pairedPeerKeys !== null;
  }

  /** Resolves the signing key and AES key used with `peerNodeId`, or a refusal reason. */
  private keysFor(peerNodeId: string): { pub: string; key: Buffer } | { refused: string } {
    if (this.pairedPeerKeys) {
      const pinned = this.pairedPeerKeys(peerNodeId);
      if (!pinned) return { refused: `Sync peer "${peerNodeId}" is not paired with this device.` };
      if (pinned.sharedKey.length !== 32) {
        return { refused: `Pairwise key for "${peerNodeId}" is not 256 bits.` };
      }
      return { pub: pinned.ed25519PublicKeyPem, key: Buffer.from(pinned.sharedKey) };
    }
    const pub = this.trustedPeers.get(peerNodeId);
    if (!pub || !this.sharedKey) return { refused: `Untrusted sync sender "${peerNodeId}".` };
    return { pub, key: this.sharedKey };
  }

  private writeLocalRecord(
    key: string,
    namespace: string,
    value: unknown,
    deleted: boolean,
    updatedAtMs: number,
  ): SyncRecord {
    const cleanKey = key.slice(0, 160);
    const cleanNs = namespace.slice(0, 80);
    const sk = recordStorageKey(cleanNs, cleanKey, this.nodeId);
    const current = this.records.get(sk);
    const nextVal = deleted ? null : value;
    const advancesClock = !current || updatedAtMs > current.updatedAtMs;
    const tieWins =
      current !== undefined &&
      updatedAtMs === current.updatedAtMs &&
      (current.originNodeId !== this.nodeId
        ? this.nodeId.localeCompare(current.originNodeId) > 0
        : current.deleted !== deleted || !valuesJsonEqual(current.value, nextVal));

    if (!advancesClock && !tieWins) {
      return (
        current ?? {
          key: cleanKey,
          namespace: cleanNs,
          value: nextVal,
          updatedAtMs,
          originNodeId: this.nodeId,
          deleted,
        }
      );
    }

    const seq = this.localSeq + 1;
    this.localSeq = seq;
    this.versionVector.set(this.nodeId, seq);
    const rec: SyncRecord = {
      key: cleanKey,
      namespace: cleanNs,
      value: nextVal,
      updatedAtMs,
      originNodeId: this.nodeId,
      deleted,
      seq,
    };
    this.records.set(sk, rec);
    return rec;
  }

  put(key: string, namespace: string, value: unknown, updatedAtMs = this.now()): SyncRecord {
    return this.writeLocalRecord(key, namespace, value, false, updatedAtMs);
  }

  delete(key: string, namespace: string, updatedAtMs = this.now()): SyncRecord {
    return this.writeLocalRecord(key, namespace, null, true, updatedAtMs);
  }

  /** Reads one live record; in device-owned namespaces it reads `originNodeId`'s (default: this node's). */
  get(namespace: string, key: string, originNodeId: string = this.nodeId): SyncRecord | null {
    const rec = this.records.get(recordStorageKey(namespace, key, originNodeId));
    return rec && !rec.deleted ? rec : null;
  }

  allRecords(includeDeleted = true): SyncRecord[] {
    const out = [...this.records.values()];
    return includeDeleted ? out : out.filter((r) => !r.deleted);
  }

  private extractRecordCompartment(rec: Pick<SyncRecord, "namespace" | "value">): string | null {
    if (rec.value && typeof rec.value === "object" && !Array.isArray(rec.value)) {
      const obj = rec.value as Record<string, unknown>;
      if (typeof obj["compartmentId"] === "string" && obj["compartmentId"].trim().length > 0) {
        return obj["compartmentId"].trim();
      }
      if (typeof obj["compartment"] === "string" && obj["compartment"].trim().length > 0) {
        return obj["compartment"].trim();
      }
    }
    return null;
  }

  private isSuppressedByErasureWatermark(
    rec: Pick<SyncRecord, "key" | "namespace" | "value" | "updatedAtMs">,
  ): boolean {
    if (rec.namespace === ERASURE_TOMBSTONE_NAMESPACE) return false;
    const keyDigest = hashSyncErasureToken(rec.key);
    const keyWm = this.erasureKeyWatermarks.get(keyDigest);
    if (keyWm !== undefined && rec.updatedAtMs <= keyWm) return true;

    const nsDigest = hashSyncErasureToken(rec.namespace);
    const nsWm = this.erasureCompartmentWatermarks.get(nsDigest);
    if (nsWm !== undefined && rec.updatedAtMs <= nsWm) return true;

    const comp = this.extractRecordCompartment(rec);
    if (comp) {
      const compWm = this.erasureCompartmentWatermarks.get(hashSyncErasureToken(comp));
      if (compWm !== undefined && rec.updatedAtMs <= compWm) return true;
    }
    return false;
  }

  private purgeRecordsForTombstone(tombstone: SignedErasureTombstone): number {
    const targetDigests = new Set(tombstone.targetKeyDigests);
    let purged = 0;
    for (const [sk, rec] of this.records.entries()) {
      if (rec.namespace === ERASURE_TOMBSTONE_NAMESPACE) continue;
      if (rec.updatedAtMs > tombstone.erasedAtMs) continue;
      const keyMatches = targetDigests.has(hashSyncErasureToken(rec.key));
      const nsMatches =
        tombstone.compartmentDigest !== null &&
        hashSyncErasureToken(rec.namespace) === tombstone.compartmentDigest;
      const comp = this.extractRecordCompartment(rec);
      const compMatches =
        tombstone.compartmentDigest !== null &&
        comp !== null &&
        hashSyncErasureToken(comp) === tombstone.compartmentDigest;
      if (keyMatches || nsMatches || compMatches) {
        this.records.delete(sk);
        purged += 1;
      }
    }
    return purged;
  }

  /**
   * Emits an Ed25519-signed `erasure_tombstone` CRDT record into this engine, immediately
   * purges matching local records, advances anti-resurrection watermarks, and queues the
   * signed tombstone for replication to all paired LAN peers on next sync.
   */
  emitErasureTombstone(input: {
    targetKeys?: readonly string[];
    compartmentId?: string;
    reason?: string;
    erasedAtMs?: number;
    tombstoneId?: string;
  }): { tombstone: SignedErasureTombstone; record: SyncRecord; purgedLocalCount: number } {
    const targetKeyDigests = (input.targetKeys ?? [])
      .map((k) => k.trim())
      .filter((k) => k.length > 0)
      .map((k) => hashSyncErasureToken(k));
    const compartmentDigest =
      input.compartmentId && input.compartmentId.trim().length > 0
        ? hashSyncErasureToken(input.compartmentId)
        : null;

    // Clock-skew hardening: clamp `erasedAtMs` to at least the highest `updatedAtMs` among
    // matching local records so local erasure always purges synced records even when local clock
    // trails a remote peer within `DEFAULT_MAX_SKEW_MS`.
    const targetDigestSet = new Set(targetKeyDigests);
    let maxMatchingUpdatedAtMs = 0;
    for (const rec of this.records.values()) {
      if (rec.namespace === ERASURE_TOMBSTONE_NAMESPACE) continue;
      const keyMatches = targetDigestSet.has(hashSyncErasureToken(rec.key));
      const nsMatches =
        compartmentDigest !== null && hashSyncErasureToken(rec.namespace) === compartmentDigest;
      const comp = this.extractRecordCompartment(rec);
      const compMatches =
        compartmentDigest !== null &&
        comp !== null &&
        hashSyncErasureToken(comp) === compartmentDigest;
      if ((keyMatches || nsMatches || compMatches) && rec.updatedAtMs > maxMatchingUpdatedAtMs) {
        maxMatchingUpdatedAtMs = rec.updatedAtMs;
      }
    }
    const erasedAtMs = Math.max(Math.trunc(input.erasedAtMs ?? this.now()), maxMatchingUpdatedAtMs);
    const tombstoneId =
      input.tombstoneId?.trim() || `tomb-${randomBytes(8).toString("hex")}`;

    const tombstone = signErasureTombstone({
      tombstoneId,
      issuerNodeId: this.nodeId,
      erasedAtMs,
      targetKeyDigests,
      compartmentDigest,
      reason: input.reason ?? "Cryptographic erasure cascade",
      privateKeyPem: this.privateKeyPem,
    });

    this.erasureTombstones.set(tombstone.tombstoneId, tombstone);
    for (const digest of tombstone.targetKeyDigests) {
      this.erasureKeyWatermarks.set(
        digest,
        Math.max(this.erasureKeyWatermarks.get(digest) ?? 0, tombstone.erasedAtMs),
      );
    }
    if (tombstone.compartmentDigest) {
      this.erasureCompartmentWatermarks.set(
        tombstone.compartmentDigest,
        Math.max(
          this.erasureCompartmentWatermarks.get(tombstone.compartmentDigest) ?? 0,
          tombstone.erasedAtMs,
        ),
      );
    }

    const purgedLocalCount = this.purgeRecordsForTombstone(tombstone);
    const record = this.writeLocalRecord(
      tombstone.tombstoneId,
      ERASURE_TOMBSTONE_NAMESPACE,
      tombstone,
      false,
      erasedAtMs,
    );
    return { tombstone, record, purgedLocalCount };
  }

  /**
   * Verifies an incoming `SignedErasureTombstone`'s Ed25519 signature against the pinned key
   * of a trusted non-revoked peer, advances anti-resurrection watermarks, and purges matching
   * records locally. Fails closed on invalid/untrusted/revoked signatures.
   */
  applyErasureTombstone(tombstone: SignedErasureTombstone): ApplyErasureTombstoneResult {
    if (!isValidErasureTombstone(tombstone)) {
      return { ok: false, applied: false, purgedLocalCount: 0, reason: "Malformed erasure tombstone." };
    }
    const issuerId = tombstone.issuerNodeId.trim();
    if (this.revokedPeers.has(issuerId)) {
      return {
        ok: false,
        applied: false,
        purgedLocalCount: 0,
        reason: `Erasure tombstone issuer "${issuerId}" has been revoked.`,
      };
    }

    let trustedPub: string;
    if (issuerId === this.nodeId) {
      trustedPub = this.publicKeyPem;
    } else {
      const keys = this.keysFor(issuerId);
      if ("refused" in keys) {
        return { ok: false, applied: false, purgedLocalCount: 0, reason: keys.refused };
      }
      trustedPub = keys.pub;
    }

    if (!verifyErasureTombstoneSignature(tombstone, trustedPub)) {
      return {
        ok: false,
        applied: false,
        purgedLocalCount: 0,
        reason: "Invalid Ed25519 erasure tombstone signature.",
      };
    }

    const alreadySeen = this.erasureTombstones.has(tombstone.tombstoneId);
    this.erasureTombstones.set(tombstone.tombstoneId, {
      ...tombstone,
      targetKeyDigests: [...tombstone.targetKeyDigests],
    });
    for (const digest of tombstone.targetKeyDigests) {
      this.erasureKeyWatermarks.set(
        digest,
        Math.max(this.erasureKeyWatermarks.get(digest) ?? 0, tombstone.erasedAtMs),
      );
    }
    if (tombstone.compartmentDigest) {
      this.erasureCompartmentWatermarks.set(
        tombstone.compartmentDigest,
        Math.max(
          this.erasureCompartmentWatermarks.get(tombstone.compartmentDigest) ?? 0,
          tombstone.erasedAtMs,
        ),
      );
    }

    const purgedLocalCount = this.purgeRecordsForTombstone(tombstone);
    return { ok: true, applied: !alreadySeen || purgedLocalCount > 0, purgedLocalCount };
  }

  /** Lists all verified `SignedErasureTombstone` records held by this peer sync engine. */
  listErasureTombstones(): SignedErasureTombstone[] {
    return [...this.erasureTombstones.values()].map((t) => ({
      ...t,
      targetKeyDigests: [...t.targetKeyDigests],
    }));
  }

  /** Merges incoming LWW CRDT records deterministically. Returns count of newly accepted records. */
  mergeRecords(incoming: readonly SyncRecord[]): number {
    let applied = 0;
    // Pass 1: Process signed erasure tombstones first so anti-resurrection watermarks take effect
    // even when a single batch contains both stale records and a newer erasure tombstone.
    const tombstonesFirst = [
      ...incoming.filter((r) => isValidSyncRecord(r) && r.namespace === ERASURE_TOMBSTONE_NAMESPACE),
      ...incoming.filter((r) => isValidSyncRecord(r) && r.namespace !== ERASURE_TOMBSTONE_NAMESPACE),
    ];

    for (const next of tombstonesFirst) {
      const nextSeq =
        typeof next.seq === "number" && Number.isSafeInteger(next.seq) && next.seq > 0
          ? next.seq
          : undefined;
      if (nextSeq !== undefined) {
        const prevVec = this.versionVector.get(next.originNodeId) ?? 0;
        if (nextSeq > prevVec) this.versionVector.set(next.originNodeId, nextSeq);
        if (next.originNodeId === this.nodeId && nextSeq > this.localSeq) {
          this.localSeq = nextSeq;
        }
      }

      if (next.namespace === ERASURE_TOMBSTONE_NAMESPACE) {
        // Tombstones are append-only anti-resurrection facts: never permit forged `deleted: true` suppression!
        if (next.deleted) continue;
        if (!isValidErasureTombstone(next.value)) continue;
        if (next.value.issuerNodeId !== next.originNodeId) continue;
        const tombRes = this.applyErasureTombstone(next.value);
        if (!tombRes.ok) continue;
      } else if (!next.deleted && this.isSuppressedByErasureWatermark(next)) {
        // Anti-resurrection guard: reject stale copies of cryptographically erased records.
        continue;
      }

      const sk = recordStorageKey(next.namespace, next.key, next.originNodeId);
      const current = this.records.get(sk);
      const shouldTake =
        !current ||
        next.updatedAtMs > current.updatedAtMs ||
        (next.updatedAtMs === current.updatedAtMs &&
          next.originNodeId.localeCompare(current.originNodeId) > 0) ||
        (next.updatedAtMs === current.updatedAtMs &&
          next.originNodeId === current.originNodeId &&
          (nextSeq ?? 0) > (current.seq ?? 0));
      if (shouldTake) {
        this.records.set(sk, {
          key: next.key,
          namespace: next.namespace,
          value: next.deleted ? null : next.value,
          updatedAtMs: next.updatedAtMs,
          originNodeId: next.originNodeId,
          deleted: next.deleted,
          ...(nextSeq !== undefined ? { seq: nextSeq } : {}),
        });
        applied += 1;
      }
    }
    return applied;
  }

  /**
   * Exports paginated delta envelopes containing only this node's records strictly newer than
   * `peerVector[this.nodeId]`, bounded so every encrypted envelope fits cleanly under
   * `maxChunkBytes` (default `256 KiB`, strictly below `MAX_HTTP_BODY_BYTES = 512 KiB`).
   */
  exportDeltaEnvelopes(
    peerId?: string,
    peerVector: Readonly<Record<string, number>> = {},
    options: ExportDeltaEnvelopesOptions = {},
  ): DeltaEnvelopeChunk[] {
    const maxChunkBytes = Math.max(
      MIN_DELTA_CHUNK_BYTES,
      Math.min(MAX_DELTA_CHUNK_BYTES, Math.trunc(options.maxChunkBytes ?? DEFAULT_DELTA_CHUNK_BYTES)),
    );
    const ackSeq = Math.max(0, Math.trunc(peerVector[this.nodeId] ?? 0));
    const deltaRecords = this.allRecords(true)
      .filter(
        (r) =>
          r.originNodeId === this.nodeId &&
          (r.seq === undefined ? ackSeq === 0 : r.seq > ackSeq),
      )
      .sort(
        (a, b) =>
          (a.seq ?? 0) - (b.seq ?? 0) ||
          a.updatedAtMs - b.updatedAtMs ||
          a.namespace.localeCompare(b.namespace) ||
          a.key.localeCompare(b.key),
      );

    if (deltaRecords.length === 0) return [];

    const recipientOpts = peerId ? { recipientNodeId: peerId } : {};
    // Reserve headroom for AES-GCM envelope JSON wrapper + base64 (4/3) expansion.
    const targetPlaintextBytes = Math.max(512, Math.floor(((maxChunkBytes - 2048) * 3) / 4));

    const rawBatches: SyncRecord[][] = [];
    let currentBatch: SyncRecord[] = [];
    let currentPlainBytes = 2; // "[]"

    for (const rec of deltaRecords) {
      const recBytes = Buffer.byteLength(JSON.stringify(rec), "utf8") + (currentBatch.length > 0 ? 1 : 0);
      if (currentBatch.length > 0 && currentPlainBytes + recBytes > targetPlaintextBytes) {
        rawBatches.push(currentBatch);
        currentBatch = [rec];
        currentPlainBytes = 2 + Buffer.byteLength(JSON.stringify(rec), "utf8");
      } else {
        currentBatch.push(rec);
        currentPlainBytes += recBytes;
      }
    }
    if (currentBatch.length > 0) rawBatches.push(currentBatch);

    const built: Array<{
      envelope: EncryptedSyncEnvelope;
      records: SyncRecord[];
      byteLength: number;
    }> = [];

    const queue = [...rawBatches];
    while (queue.length > 0) {
      const batch = queue.shift();
      if (!batch || batch.length === 0) continue;
      const envelope = this.exportEncryptedEnvelope(batch, recipientOpts);
      const byteLength = Buffer.byteLength(JSON.stringify(envelope), "utf8");
      if (byteLength > maxChunkBytes && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, mid), batch.slice(mid));
        continue;
      }
      built.push({ envelope, records: batch, byteLength });
    }

    const totalChunks = built.length;
    return built.map((item, idx) => {
      const firstSeq = item.records[0]?.seq ?? 0;
      const lastSeq = item.records[item.records.length - 1]?.seq ?? firstSeq;
      return {
        envelope: item.envelope,
        chunkIndex: idx,
        totalChunks,
        recordCount: item.records.length,
        byteLength: item.byteLength,
        fromSeq: firstSeq,
        toSeq: lastSeq,
        hasMore: idx < totalChunks - 1,
      };
    });
  }

  /** Exports sanitized session handoff data stripped of forbidden desktop dumps and secrets. */
  exportSanitizedHandoff(rawHandoff: Record<string, unknown>, handoffId = "latest"): SyncRecord {
    const cleaned = sanitizeHandoff(rawHandoff);
    const scrubbed = scrubSecretsForSync(cleaned.summary);
    return this.put(
      `handoff:${handoffId}`,
      "handoff",
      {
        summary: scrubbed,
        ...(cleaned.missionId ? { missionId: cleaned.missionId } : {}),
      },
      this.now(),
    );
  }

  /**
   * Encrypts (AES-256-GCM) and signs (Ed25519) records into an authenticated LAN envelope.
   * Without `subset` it carries only records this node originated: a receiver accepts a record
   * only from the device that wrote it, so relaying another device's records would be refused.
   * In pairwise mode `recipientNodeId` is required and only that paired device can open it.
   */
  exportEncryptedEnvelope(
    subset?: readonly SyncRecord[],
    options: { recipientNodeId?: string } = {},
  ): EncryptedSyncEnvelope {
    const payloadRecords = subset
      ? [...subset]
      : this.allRecords(true).filter((r) => r.originNodeId === this.nodeId);
    let key: Buffer;
    let recipientNodeId: string | undefined;
    if (this.pairedPeerKeys) {
      recipientNodeId = options.recipientNodeId?.trim();
      if (!recipientNodeId) {
        throw new Error("Pairwise sync envelopes must name the paired recipient device.");
      }
      if (this.revokedPeers.has(recipientNodeId)) {
        throw new Error(`Sync peer "${recipientNodeId}" has been revoked.`);
      }
      const keys = this.keysFor(recipientNodeId);
      if ("refused" in keys) throw new Error(keys.refused);
      key = keys.key;
    } else if (this.sharedKey) {
      key = this.sharedKey;
    } else {
      throw new Error("PeerStateSyncEngine has no sync key.");
    }
    const sentAtMs = this.now();
    const iv = randomBytes(12);
    const unsignedMeta: Pick<
      EncryptedSyncEnvelope,
      "version" | "senderNodeId" | "recipientNodeId" | "sentAtMs"
    > = recipientNodeId
      ? { version: 2, senderNodeId: this.nodeId, recipientNodeId, sentAtMs }
      : { version: 1, senderNodeId: this.nodeId, sentAtMs };
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(envelopeAad(unsignedMeta));
    const plaintext = Buffer.from(JSON.stringify(payloadRecords), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const bodyForSig: Omit<EncryptedSyncEnvelope, "sigB64"> = {
      ...unsignedMeta,
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"),
    };
    const signature = sign(null, canonicalSignPayload(bodyForSig), this.privateKeyPem);
    return {
      ...bodyForSig,
      sigB64: signature.toString("base64"),
    };
  }

  /**
   * Verifies Ed25519 signature, clock window, and AES-GCM tag, then merges LWW records.
   * Records claiming an origin other than the authenticated sender are dropped and counted in
   * `rejectedRecords`: a device can only deliver records it wrote itself.
   */
  importEncryptedEnvelope(envelope: EncryptedSyncEnvelope): {
    ok: boolean;
    applied: number;
    records: SyncRecord[];
    rejectedRecords: number;
    reason?: string;
  } {
    const refuse = (
      reason: string,
    ): { ok: false; applied: 0; records: SyncRecord[]; rejectedRecords: 0; reason: string } => ({
      ok: false,
      applied: 0,
      records: [],
      rejectedRecords: 0,
      reason,
    });
    const expectedVersion = this.pairedPeerKeys ? 2 : 1;
    if (envelope.version !== expectedVersion) {
      return refuse(
        this.pairedPeerKeys
          ? "This device only accepts pairwise (version 2) sync envelopes from paired devices."
          : "Unsupported sync envelope version.",
      );
    }
    if (envelope.version === 2 && envelope.recipientNodeId !== this.nodeId) {
      return refuse("Sync envelope is addressed to a different device.");
    }
    if (this.revokedPeers.has(envelope.senderNodeId)) {
      return refuse(`Sync peer "${envelope.senderNodeId}" has been revoked.`);
    }
    const keys = this.keysFor(envelope.senderNodeId);
    if ("refused" in keys) {
      return refuse(keys.refused);
    }
    const skew = Math.abs(this.now() - envelope.sentAtMs);
    if (!Number.isFinite(skew) || skew > this.maxClockSkewMs) {
      return refuse(`Envelope timestamp outside allowed skew window (${skew}ms).`);
    }

    let sigOk: boolean;
    try {
      const unsigned: Omit<EncryptedSyncEnvelope, "sigB64"> = {
        version: envelope.version,
        senderNodeId: envelope.senderNodeId,
        ...(envelope.version === 2 ? { recipientNodeId: envelope.recipientNodeId } : {}),
        sentAtMs: envelope.sentAtMs,
        ivB64: envelope.ivB64,
        tagB64: envelope.tagB64,
        ciphertextB64: envelope.ciphertextB64,
      };
      sigOk = verify(
        null,
        canonicalSignPayload(unsigned),
        keys.pub,
        Buffer.from(envelope.sigB64, "base64"),
      );
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      return refuse("Invalid Ed25519 envelope signature.");
    }

    const cutoffMs = this.now() - this.maxClockSkewMs;
    for (const [k, seenAtMs] of this.seenEnvelopeNonces.entries()) {
      if (seenAtMs < cutoffMs) this.seenEnvelopeNonces.delete(k);
    }
    const nonceKey = `${envelope.senderNodeId}:${envelope.ivB64}:${envelope.tagB64}`;
    if (this.seenEnvelopeNonces.has(nonceKey)) {
      return refuse("Replayed sync envelope rejected.");
    }

    try {
      const iv = Buffer.from(envelope.ivB64, "base64");
      const tag = Buffer.from(envelope.tagB64, "base64");
      if (iv.length !== 12 || tag.length !== 16) {
        return refuse("Invalid AES-GCM IV or tag length.");
      }
      const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
      const decipher = createDecipheriv("aes-256-gcm", keys.key, iv);
      decipher.setAAD(envelopeAad(envelope));
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        "utf8",
      );
      const parsed: unknown = JSON.parse(decrypted);
      if (!Array.isArray(parsed)) {
        return refuse("Decrypted sync payload is not an array.");
      }
      this.seenEnvelopeNonces.set(nonceKey, envelope.sentAtMs);
      while (this.seenEnvelopeNonces.size > 4096) {
        const oldest = this.seenEnvelopeNonces.keys().next().value;
        if (oldest !== undefined) this.seenEnvelopeNonces.delete(oldest);
        else break;
      }
      const valid = parsed.filter(
        (item): item is SyncRecord =>
          isValidSyncRecord(item) && item.originNodeId === envelope.senderNodeId,
      );
      const applied = this.mergeRecords(valid);
      return { ok: true, applied, records: valid, rejectedRecords: parsed.length - valid.length };
    } catch {
      return refuse("AES-256-GCM authentication or decryption failed.");
    }
  }

  private async runBeforeExport(hook?: () => Promise<void> | void): Promise<void> {
    if (!hook) return;
    if (!this.inFlightBeforeExport) {
      const pending = Promise.resolve()
        .then(() => hook())
        .finally(() => {
          if (this.inFlightBeforeExport === pending) {
            this.inFlightBeforeExport = null;
          }
        });
      this.inFlightBeforeExport = pending;
    }
    await this.inFlightBeforeExport;
  }

  /** Handles HTTP LAN peer sync endpoints (`/sync/state`, `/sync/merge`). */
  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    hooks?: {
      beforeExport?: () => Promise<void> | void;
      onMerged?: (applied: number, senderNodeId: string) => Promise<void> | void;
    },
  ): Promise<void> {
    const sendJson = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };

    if (req.method === "GET" && req.url === "/sync/state") {
      if (this.pairedPeerKeys) {
        // Pairwise envelopes are addressed to an authenticated sender; there is no anonymous export.
        sendJson(404, { ok: false, reason: "Not found." });
        return;
      }
      await this.runBeforeExport(hooks?.beforeExport);
      sendJson(200, { ok: true, nodeId: this.nodeId, envelope: this.exportEncryptedEnvelope() });
      return;
    }

    if (req.method === "POST" && (req.url === "/sync/merge" || req.url === "/sync/delta")) {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_HTTP_BODY_BYTES) {
          sendJson(413, { ok: false, reason: "Sync payload exceeded 512 KiB limit." });
          return;
        }
        chunks.push(buf);
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          envelope?: EncryptedSyncEnvelope;
          versionVector?: unknown;
          peerIncarnation?: unknown;
          senderIncarnationId?: unknown;
          revocations?: unknown;
          maxChunkBytes?: unknown;
        };
        if (!parsed.envelope) {
          sendJson(400, { ok: false, reason: "Missing `envelope` object." });
          return;
        }
        if (Array.isArray(parsed.revocations) && parsed.revocations.length > 0) {
          this.applyRevocationGossip(
            parsed.revocations.slice(0, MAX_GOSSIP_REVOCATIONS_PER_REQUEST) as SignedRevocationRecord[],
          );
        }
        const imported = this.importEncryptedEnvelope(parsed.envelope);
        if (!imported.ok) {
          sendJson(403, { ok: false, reason: imported.reason ?? "Rejected sync envelope." });
          return;
        }
        const senderId = parsed.envelope.senderNodeId;
        const rawSenderInc =
          typeof parsed.senderIncarnationId === "string"
            ? parsed.senderIncarnationId.trim()
            : "";
        if (/^[0-9a-f]{16,64}$/i.test(rawSenderInc)) {
          const prevInc = this.peerIncarnations.get(senderId);
          this.peerIncarnations.set(senderId, rawSenderInc);
          if (prevInc !== undefined && prevInc !== rawSenderInc) {
            const maxImportedSeq = imported.records.reduce(
              (maxSeq, rec) => (typeof rec.seq === "number" && rec.seq > maxSeq ? rec.seq : maxSeq),
              0,
            );
            this.versionVector.set(senderId, maxImportedSeq);
            this.peerVersionVectors.delete(senderId);
          }
        }
        await hooks?.beforeExport?.();
        await hooks?.onMerged?.(imported.applied, senderId);

        const peerVector = sanitizeVersionVector(parsed.versionVector);
        const recipientOpts = this.isPairwise ? { recipientNodeId: senderId } : {};
        const revocations = this.gossipRevocations();

        if (peerVector !== null || req.url === "/sync/delta") {
          const clientKnowsThisIncarnation =
            typeof parsed.peerIncarnation === "string" &&
            parsed.peerIncarnation === this.incarnationId;
          const effectiveVector: Record<string, number> = { ...(peerVector ?? {}) };
          if (!clientKnowsThisIncarnation) {
            // Peer has not synced with this server incarnation yet (e.g. after a restart):
            // stream from seq 0 so re-announced tombstones & records are guaranteed to arrive.
            effectiveVector[this.nodeId] = 0;
          }
          this.recordPeerVersionVector(senderId, effectiveVector);
          const requestedMaxChunk =
            typeof parsed.maxChunkBytes === "number" && Number.isFinite(parsed.maxChunkBytes)
              ? Math.trunc(parsed.maxChunkBytes)
              : DEFAULT_DELTA_CHUNK_BYTES;
          const deltaChunks = this.exportDeltaEnvelopes(senderId, effectiveVector, {
            maxChunkBytes: Math.min(DEFAULT_DELTA_CHUNK_BYTES, requestedMaxChunk),
          });
          const first = deltaChunks[0];
          const responseEnvelope = first
            ? first.envelope
            : this.exportEncryptedEnvelope([], recipientOpts);
          sendJson(200, {
            ok: true,
            nodeId: this.nodeId,
            incarnationId: this.incarnationId,
            applied: imported.applied,
            count: this.records.size,
            responseEnvelope,
            versionVector: this.getVersionVector(),
            hasMore: deltaChunks.length > 1,
            remainingChunks: Math.max(0, deltaChunks.length - 1),
            revocations,
          });
          return;
        }

        sendJson(200, {
          ok: true,
          nodeId: this.nodeId,
          incarnationId: this.incarnationId,
          applied: imported.applied,
          count: this.records.size,
          responseEnvelope: this.exportEncryptedEnvelope(undefined, {
            recipientNodeId: senderId,
          }),
          versionVector: this.getVersionVector(),
          hasMore: false,
          revocations,
        });
      } catch {
        sendJson(400, { ok: false, reason: "Invalid JSON body." });
      }
      return;
    }

    sendJson(404, { ok: false, reason: "Not found." });
  }
}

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

export type SyncEndpointTargetResult =
  | {
      ok: true;
      protocol: "http:" | "https:";
      host: string;
      port: number;
      tlsCertSha256?: string;
      isTailscaleMagicDns?: boolean;
      normalizedEndpoint: string;
    }
  | {
      ok: false;
      code:
        | "invalid-url"
        | "disallowed-host"
        | "insecure-non-loopback-http"
        | "missing-or-invalid-tls-pin"
        | "tls-pin-on-http";
      reason: string;
    };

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

interface RawSyncHttpResponse {
  statusCode: number;
  rawText: string;
}

async function postSingleLanSyncRound(params: {
  protocol: "http:" | "https:";
  host: string;
  port: number;
  isTailscaleMagicDns: boolean;
  tlsCertSha256?: string;
  expectedPin: Buffer | null;
  body: string;
  timeoutMs: number;
  tailscaleLookupAll?: TailscaleLookupAllFn;
  tailscaleCreateConnection?: (options: PinnedTailscaleConnectOptions) => TLSSocket;
}): Promise<RawSyncHttpResponse> {
  if (params.isTailscaleMagicDns) {
    const pin = params.tlsCertSha256;
    if (params.protocol !== "https:" || !pin) {
      throw new Error(
        `Refused Tailscale MagicDNS sync target "${params.host}": strictly requires pinned https://.`,
      );
    }
    const resp = await requestPinnedTailscaleHttps({
      endpointUrl: `https://${params.host}:${params.port}/sync/merge`,
      expectedCertSha256: pin,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(params.body),
      },
      body: params.body,
      timeoutMs: params.timeoutMs,
      maxResponseBytes: MAX_HTTP_BODY_BYTES + 64 * 1024,
      ...(params.tailscaleLookupAll ? { lookupAll: params.tailscaleLookupAll } : {}),
      ...(params.tailscaleCreateConnection
        ? { createConnection: params.tailscaleCreateConnection }
        : {}),
    });
    return { statusCode: resp.statusCode, rawText: resp.text };
  }

  return new Promise<RawSyncHttpResponse>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = (result: RawSyncHttpResponse): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const handleResponse = (res: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", (err) => fail(err));
      res.on("end", () => {
        succeed({
          statusCode: res.statusCode ?? 0,
          rawText: Buffer.concat(chunks).toString("utf8"),
        });
      });
    };

    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(params.body),
    };

    const req =
      params.protocol === "https:"
        ? httpsRequest(
            {
              hostname: params.host,
              port: params.port,
              path: "/sync/merge",
              method: "POST",
              rejectUnauthorized: false,
              agent: false,
              timeout: params.timeoutMs,
              headers,
            },
            handleResponse,
          )
        : httpRequest(
            {
              hostname: params.host,
              port: params.port,
              path: "/sync/merge",
              method: "POST",
              agent: false,
              timeout: params.timeoutMs,
              headers,
            },
            handleResponse,
          );

    const attachSocket = (socket: Socket): void => {
      socket.once("lookup", (lookupErr: NodeJS.ErrnoException | null, address: string) => {
        if (lookupErr) return;
        const allowed =
          params.protocol === "http:"
            ? Boolean(address) && isLoopbackSyncHost(address)
            : Boolean(address) && isPrivateLanHost(address);
        if (!allowed) {
          const err = new Error(
            params.protocol === "http:"
              ? `Refused plaintext http:// sync target "${params.host}" resolved to non-loopback address "${address || "unknown"}".`
              : `Refused HTTPS sync target "${params.host}" resolved to non-LAN address "${address || "unknown"}".`,
          );
          req.destroy(err);
          fail(err);
        }
      });

      if (params.protocol === "https:") {
        socket.once("secureConnect", () => {
          const tlsSocket = socket as TLSSocket;
          const remoteAddress = tlsSocket.remoteAddress;
          if (!remoteAddress || !isPrivateLanHost(remoteAddress)) {
            const err = new Error(
              `Refused HTTPS sync target "${params.host}" connected to non-LAN address "${remoteAddress ?? "unknown"}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          const cert = tlsSocket.getPeerCertificate(false);
          const raw = cert?.raw;
          if (!raw || !Buffer.isBuffer(raw) || raw.byteLength === 0) {
            const err = new Error(
              `Sync peer "${params.host}:${params.port}" presented no TLS certificate.`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          const actualPin = createHash("sha256").update(raw).digest();
          if (
            !params.expectedPin ||
            actualPin.length !== params.expectedPin.length ||
            !timingSafeEqual(actualPin, params.expectedPin)
          ) {
            const err = new Error(
              `TLS fingerprint mismatch for sync peer "${params.host}:${params.port}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          // Hold HTTP headers + encrypted sync envelope strictly until BOTH private remoteAddress
          // AND DER SHA-256 TLS pin verification succeed (0 application bytes transmitted to MITM).
          req.write(params.body);
          req.end();
        });
      } else {
        const writeAfterLoopbackCheck = (): void => {
          const remoteAddress = socket.remoteAddress;
          if (!remoteAddress || !isLoopbackSyncHost(remoteAddress)) {
            const err = new Error(
              `Refused plaintext http:// sync target "${params.host}" connected to non-loopback address "${remoteAddress ?? "unknown"}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          req.write(params.body);
          req.end();
        };
        if (!socket.connecting) {
          writeAfterLoopbackCheck();
        } else {
          socket.once("connect", writeAfterLoopbackCheck);
        }
      }
    };

    if (req.socket) {
      attachSocket(req.socket);
    } else {
      req.once("socket", attachSocket);
    }

    req.on("timeout", () => {
      const err = new Error(`Sync request to ${params.host}:${params.port} timed out.`);
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

/**
 * Exchanges encrypted CRDT deltas & signed revocation epoch gossip strictly with a private-LAN,
 * loopback, or IP-verified pinned Tailscale (`*.ts.net` / `100.64.0.0/10` / `fd7a:115c:a1e0::/48`)
 * peer in bounded `<= 256 KiB` chunks (never hitting the `512 KiB` HTTP `413` snapshot wall).
 * - `*.ts.net` targets strictly use `resolvePinnedTailscaleTarget` + `requestPinnedTailscaleHttps`
 *   (every DNS IP must satisfy `isStrictTailscaleIp`, pinned `lookup`, 0-byte MITM TLS pin check).
 * - `https://` ALWAYS uses pinned TLS (`node:https`, never downgraded to `node:http`) and holds
 *   `req.write`/`req.end` until `secureConnect` verifies BOTH peer IP AND `timingSafeEqual`
 *   64-hex DER SHA-256 certificate pin (0 HTTP bytes written to a MITM).
 * - Plaintext `http://` is strictly restricted to loopback (`127.0.0.1` / `::1` / `localhost`).
 */
export async function syncWithLanPeer(options: {
  engine: PeerStateSyncEngine;
  host: string;
  port: number;
  /** Transport protocol (`"https:"` or `"http:"`). Plaintext `"http:"` is loopback-only. */
  protocol?: "http:" | "https:";
  /** Required 64-hex DER SHA-256 TLS certificate fingerprint for HTTPS pre-transmit pinning. */
  tlsCertSha256?: string;
  /** The paired device expected at host:port. Required when the engine is in pairwise mode. */
  peerNodeId?: string;
  timeoutMs?: number;
  /** Maximum chunk byte budget per paginated delta envelope (default 256 KiB). */
  maxChunkBytes?: number;
  /** Injectable DNS resolver for deterministic `*.ts.net` tests. */
  tailscaleLookupAll?: TailscaleLookupAllFn;
  /** Injectable TLS socket dialer for deterministic `*.ts.net` tests. */
  tailscaleCreateConnection?: (options: PinnedTailscaleConnectOptions) => TLSSocket;
}): Promise<{
  ok: boolean;
  appliedFromPeer: number;
  totalLocal: number;
  statusCode?: number;
  reason?: string;
  chunksSent?: number;
  chunksReceived?: number;
  revocationsApplied?: number;
}> {
  const host = options.host.trim().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const isTailscaleMagicDns = isTailscaleMagicDnsHost(host);
  if (!isPrivateLanHost(host) && !isTailscaleMagicDns) {
    throw new Error(
      `Refused sync target "${host}": only private LAN / loopback / Tailscale hosts are permitted.`,
    );
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Refused sync target "${host}": invalid port (${options.port}).`);
  }

  const protocol: "http:" | "https:" =
    options.protocol ??
    (isTailscaleMagicDns
      ? "https:"
      : options.tlsCertSha256 !== undefined
        ? "https:"
        : isLoopbackSyncHost(host)
          ? "http:"
          : "https:");

  let normalizedPin: string | undefined;
  let expectedPin: Buffer | null = null;
  if (protocol === "http:") {
    if (options.tlsCertSha256 !== undefined && options.tlsCertSha256.trim() !== "") {
      throw new Error(
        `Refused plaintext http:// sync target "${host}" when a TLS certificate pin was specified; use https://.`,
      );
    }
    if (!isLoopbackSyncHost(host)) {
      throw new Error(
        `Refused plaintext http:// sync target "${host}": non-loopback LAN/mesh sync strictly requires https:// with a 64-hex TLS certificate pin.`,
      );
    }
  } else {
    const norm = normalizeSyncTlsPin(options.tlsCertSha256);
    if (!norm) {
      throw new Error(
        `Refused HTTPS sync target "${host}": a valid 64-hex SHA-256 TLS certificate fingerprint pin is strictly required.`,
      );
    }
    normalizedPin = norm;
    expectedPin = Buffer.from(norm, "hex");
  }

  const timeoutMs = options.timeoutMs ?? 6_000;
  const maxChunkBytes = Math.max(
    MIN_DELTA_CHUNK_BYTES,
    Math.min(DEFAULT_DELTA_CHUNK_BYTES, Math.trunc(options.maxChunkBytes ?? DEFAULT_DELTA_CHUNK_BYTES)),
  );
  const peerKey = options.peerNodeId ?? `${protocol}//${host}:${options.port}`;
  const knownPeerVector = options.engine.getPeerVersionVector(peerKey);
  const recipientOpts = options.peerNodeId ? { recipientNodeId: options.peerNodeId } : {};

  const revocations = options.engine.gossipRevocations();
  const revocationsBytes = Buffer.byteLength(JSON.stringify(revocations), "utf8");
  const effectiveChunkBudget = Math.max(
    MIN_DELTA_CHUNK_BYTES,
    Math.min(maxChunkBytes, MAX_HTTP_BODY_BYTES - revocationsBytes - 16 * 1024),
  );

  const outboundChunks = options.engine.exportDeltaEnvelopes(
    options.peerNodeId,
    knownPeerVector,
    { maxChunkBytes: effectiveChunkBudget },
  );
  const outboundEnvelopes: EncryptedSyncEnvelope[] =
    outboundChunks.length > 0
      ? outboundChunks.map((c) => c.envelope)
      : [options.engine.exportEncryptedEnvelope([], recipientOpts)];

  let appliedFromPeer = 0;
  let chunksSent = 0;
  let chunksReceived = 0;
  let revocationsApplied = 0;
  let lastStatusCode: number | undefined;
  let peerHasMore = false;
  let remoteNodeId: string | undefined = options.peerNodeId;
  let peerRestarted = false;

  const runRound = async (
    envelope: EncryptedSyncEnvelope,
  ): Promise<{
    ok: boolean;
    hasMore: boolean;
    statusCode?: number;
    reason?: string;
    peerProgressed: boolean;
    serverVector: Record<string, number> | null;
  }> => {
    const knownPeerIncarnation =
      options.engine.getPeerIncarnation(peerKey) ??
      (remoteNodeId ? options.engine.getPeerIncarnation(remoteNodeId) : undefined);
    const body = JSON.stringify({
      envelope,
      versionVector: options.engine.getVersionVector(),
      senderIncarnationId: options.engine.incarnationId,
      ...(knownPeerIncarnation ? { peerIncarnation: knownPeerIncarnation } : {}),
      revocations: options.engine.gossipRevocations(),
      maxChunkBytes: effectiveChunkBudget,
    });
    const resp = await postSingleLanSyncRound({
      protocol,
      host,
      port: options.port,
      isTailscaleMagicDns,
      ...(normalizedPin ? { tlsCertSha256: normalizedPin } : {}),
      expectedPin,
      body,
      timeoutMs,
      ...(options.tailscaleLookupAll ? { tailscaleLookupAll: options.tailscaleLookupAll } : {}),
      ...(options.tailscaleCreateConnection
        ? { tailscaleCreateConnection: options.tailscaleCreateConnection }
        : {}),
    });
    chunksSent += 1;
    lastStatusCode = resp.statusCode;

    let data: {
      ok?: boolean;
      nodeId?: string;
      incarnationId?: string;
      reason?: string;
      responseEnvelope?: EncryptedSyncEnvelope;
      versionVector?: unknown;
      hasMore?: boolean;
      revocations?: unknown;
    };
    try {
      data = JSON.parse(resp.rawText) as typeof data;
    } catch {
      return {
        ok: false,
        hasMore: false,
        statusCode: resp.statusCode,
        reason: "Malformed JSON response from peer.",
        peerProgressed: false,
        serverVector: null,
      };
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300 || !data.ok) {
      return {
        ok: false,
        hasMore: false,
        statusCode: resp.statusCode,
        reason: data.reason ?? `HTTP ${resp.statusCode}`,
        peerProgressed: false,
        serverVector: null,
      };
    }

    if (Array.isArray(data.revocations) && data.revocations.length > 0) {
      const gossiped = options.engine.applyRevocationGossip(
        data.revocations.slice(0, MAX_GOSSIP_REVOCATIONS_PER_REQUEST) as SignedRevocationRecord[],
      );
      revocationsApplied += gossiped.applied.length;
    }

    const answerSender =
      data.responseEnvelope?.senderNodeId ??
      (typeof data.nodeId === "string" && data.nodeId.trim() ? data.nodeId.trim() : undefined);
    if (answerSender) remoteNodeId = answerSender;

    if (typeof data.incarnationId === "string" && data.incarnationId.trim()) {
      const restarted = options.engine.observePeerIncarnation(
        peerKey,
        remoteNodeId,
        data.incarnationId,
      );
      if (restarted) peerRestarted = true;
    }

    const beforePeerSeq = remoteNodeId ? options.engine.getSeqForOrigin(remoteNodeId) : 0;
    if (data.responseEnvelope) {
      if (options.peerNodeId && data.responseEnvelope.senderNodeId !== options.peerNodeId) {
        return {
          ok: false,
          hasMore: false,
          statusCode: resp.statusCode,
          reason: `Answer came from "${data.responseEnvelope.senderNodeId}", not the paired device "${options.peerNodeId}".`,
          peerProgressed: false,
          serverVector: null,
        };
      }
      const resImport = options.engine.importEncryptedEnvelope(data.responseEnvelope);
      if (!resImport.ok) {
        return {
          ok: false,
          hasMore: false,
          statusCode: resp.statusCode,
          reason: resImport.reason ?? "Invalid response envelope.",
          peerProgressed: false,
          serverVector: null,
        };
      }
      appliedFromPeer += resImport.applied;
      chunksReceived += 1;
      remoteNodeId = data.responseEnvelope.senderNodeId;
    }

    const serverVector = sanitizeVersionVector(data.versionVector);
    if (serverVector) {
      options.engine.recordPeerVersionVector(peerKey, serverVector);
      if (remoteNodeId && remoteNodeId !== peerKey) {
        options.engine.recordPeerVersionVector(remoteNodeId, serverVector);
      }
    }

    const afterPeerSeq = remoteNodeId ? options.engine.getSeqForOrigin(remoteNodeId) : 0;
    return {
      ok: true,
      hasMore: data.hasMore === true,
      statusCode: resp.statusCode,
      peerProgressed: afterPeerSeq > beforePeerSeq,
      serverVector,
    };
  };

  let lastServerVector: Record<string, number> | null = null;
  for (const envelope of outboundEnvelopes) {
    const step = await runRound(envelope);
    if (!step.ok) {
      return {
        ok: false,
        appliedFromPeer,
        totalLocal: options.engine.allRecords(true).length,
        ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
        reason: step.reason,
        chunksSent,
        chunksReceived,
        revocationsApplied,
      };
    }
    peerHasMore = step.hasMore;
    lastServerVector = step.serverVector;
  }

  // If the remote peer restarted with a fresh RAM CRDT, resend any local deltas it is missing.
  if (peerRestarted && lastServerVector) {
    const serverAckOfLocal = lastServerVector[options.engine.nodeId] ?? 0;
    if (serverAckOfLocal < options.engine.getSeqForOrigin(options.engine.nodeId)) {
      const catchupChunks = options.engine.exportDeltaEnvelopes(
        options.peerNodeId,
        lastServerVector,
        { maxChunkBytes: effectiveChunkBudget },
      );
      for (const chunk of catchupChunks) {
        const step = await runRound(chunk.envelope);
        if (!step.ok) {
          return {
            ok: false,
            appliedFromPeer,
            totalLocal: options.engine.allRecords(true).length,
            ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
            reason: step.reason,
            chunksSent,
            chunksReceived,
            revocationsApplied,
          };
        }
        peerHasMore = step.hasMore;
      }
    }
  }

  let drainRounds = 0;
  while (peerHasMore && drainRounds < MAX_DELTA_DRAIN_ROUNDS) {
    drainRounds += 1;
    const pullEnvelope = options.engine.exportEncryptedEnvelope([], recipientOpts);
    const step = await runRound(pullEnvelope);
    if (!step.ok) {
      return {
        ok: false,
        appliedFromPeer,
        totalLocal: options.engine.allRecords(true).length,
        ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
        reason: step.reason,
        chunksSent,
        chunksReceived,
        revocationsApplied,
      };
    }
    peerHasMore = step.hasMore && step.peerProgressed;
  }

  return {
    ok: true,
    appliedFromPeer,
    totalLocal: options.engine.allRecords(true).length,
    ...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
    chunksSent,
    chunksReceived,
    revocationsApplied,
  };
}
