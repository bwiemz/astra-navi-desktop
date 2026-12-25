import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { sanitizeHandoff } from "./continuity.ts";
import {
  isPinned,
  shownCertificate,
  trustOnly,
  type OneCertificate,
} from "./pinnedCertificate.ts";
import {
  isTailscaleMagicDnsHost,
  requestPinnedTailscaleHttps,
  type PinnedTailscaleConnectOptions,
  type TailscaleLookupAllFn,
} from "./tailscaleMesh.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import {
  canonicalSignPayload,
  DEFAULT_DELTA_CHUNK_BYTES,
  DEFAULT_MAX_SKEW_MS,
  envelopeAad,
  erasureTombstoneSignPayload,
  generatePeerKeypair,
  isValidErasureTombstone,
  isValidRevocationRecord,
  isValidSyncRecord,
  MAX_DELTA_DRAIN_ROUNDS,
  MAX_GOSSIP_REVOCATIONS_PER_REQUEST,
  MAX_HTTP_BODY_BYTES,
  MIN_DELTA_CHUNK_BYTES,
  recordStorageKey,
  sanitizeVersionVector,
  scrubSecretsForSync,
  signRevocationRecord,
  valuesJsonEqual,
  verifyRevocationSignature,
} from "./peerSync/cryptoAndValidation.ts";
import {
  isLoopbackSyncHost,
  normalizeSyncTlsPin,
  parseSyncEndpointTarget,
} from "./peerSync/endpointTarget.ts";
import {
  buildDeltaEnvelopeChunks,
  findMaxMatchingUpdatedAtMs,
  isRecordSuppressedByErasure,
  purgeMatchingRecordsForTombstone,
} from "./peerSync/engineOperations.ts";
import type {
  ApplyErasureTombstoneResult,
  ApplyRevocationResult,
  DeltaEnvelopeChunk,
  EncryptedSyncEnvelope,
  ExportDeltaEnvelopesOptions,
  PairedPeerKeys,
  PeerNodeKeypair,
  PeerSyncOptions,
  RevocationGossipResult,
  SignedErasureTombstone,
  SignedRevocationRecord,
  SyncEndpointTargetResult,
  SyncRecord,
} from "./peerSync/types.ts";

export {
  DEFAULT_DELTA_CHUNK_BYTES,
  generatePeerKeypair,
  isLoopbackSyncHost,
  isValidErasureTombstone,
  isValidRevocationRecord,
  MAX_HTTP_BODY_BYTES,
  normalizeSyncTlsPin,
  parseSyncEndpointTarget,
  scrubSecretsForSync,
  signRevocationRecord,
  verifyRevocationSignature,
  type ApplyErasureTombstoneResult,
  type ApplyRevocationResult,
  type DeltaEnvelopeChunk,
  type EncryptedSyncEnvelope,
  type ExportDeltaEnvelopesOptions,
  type PairedPeerKeys,
  type PeerNodeKeypair,
  type PeerSyncOptions,
  type RevocationGossipResult,
  type SignedErasureTombstone,
  type SignedRevocationRecord,
  type SyncEndpointTargetResult,
  type SyncRecord,
};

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

export const ERASURE_TOMBSTONE_NAMESPACE = "erasure_tombstone" as const;

/** Computes canonical SHA-256 hex digest for an erasure tombstone key or compartment token. */
export function hashSyncErasureToken(raw: string): string {
  return createHash("sha256").update(`astra-sync-erasure:v1:${raw.trim()}`, "utf8").digest("hex");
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

  /**
   * Takes these out. The paired devices are told that this one's own are deleted; the copy of
   * another's is only let go of, as that device alone says what becomes of its records.
   */
  letGoOf(gone: ReadonlySet<SyncRecord>): void {
    for (const [storageKey, record] of [...this.records]) {
      if (!gone.has(record)) continue;
      const { key, namespace, originNodeId, updatedAtMs } = record;
      if (originNodeId === this.nodeId) {
        this.delete(key, namespace, Math.max(this.now(), updatedAtMs + 1));
      } else {
        this.records.delete(storageKey);
      }
    }
  }

  private isSuppressedByErasureWatermark(
    rec: Pick<SyncRecord, "key" | "namespace" | "value" | "updatedAtMs">,
  ): boolean {
    return isRecordSuppressedByErasure(
      rec,
      ERASURE_TOMBSTONE_NAMESPACE,
      this.erasureKeyWatermarks,
      this.erasureCompartmentWatermarks,
      hashSyncErasureToken,
    );
  }

  private purgeRecordsForTombstone(tombstone: SignedErasureTombstone): number {
    return purgeMatchingRecordsForTombstone(
      this.records,
      tombstone,
      ERASURE_TOMBSTONE_NAMESPACE,
      hashSyncErasureToken,
    );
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
    const maxMatchingUpdatedAtMs = findMaxMatchingUpdatedAtMs(
      this.records.values(),
      targetDigestSet,
      compartmentDigest,
      ERASURE_TOMBSTONE_NAMESPACE,
      hashSyncErasureToken,
    );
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
    return buildDeltaEnvelopeChunks({
      allRecords: this.allRecords(true),
      localNodeId: this.nodeId,
      peerId,
      peerVector,
      options,
      encryptBatch: (subset, opts) => this.exportEncryptedEnvelope(subset, opts),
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

interface RawSyncHttpResponse {
  statusCode: number;
  rawText: string;
}

/**
 * TLS trust in the one certificate his pairing named by its fingerprint. The peer is asked to show
 * it in a handshake nothing is sent in; from then on TLS itself verifies every round against it.
 */
async function trustPinnedPeer(
  host: string,
  port: number,
  pin: Buffer,
  timeoutMs: number,
): Promise<OneCertificate> {
  const shown = await shownCertificate({
    host,
    port,
    timeoutMs,
    refuseAddress: (address) =>
      address && isPrivateLanHost(address)
        ? null
        : new Error(
            `Refused HTTPS sync target "${host}": it is at the non-LAN address "${address || "unknown"}".`,
          ),
  });
  if (!shown) throw new Error(`Sync peer "${host}:${port}" presented no TLS certificate.`);
  if (!isPinned(shown, pin)) {
    throw new Error(`TLS fingerprint mismatch for sync peer "${host}:${port}".`);
  }
  const now = Date.now();
  if (now < Date.parse(shown.validFrom) || now > Date.parse(shown.validTo)) {
    throw new Error(
      `The certificate of sync peer "${host}:${port}" is good from ${shown.validFrom} to ${shown.validTo}, which this computer's clock is outside of. Set the clock, or give the peer a new certificate and pair again.`,
    );
  }
  return trustOnly(shown);
}

async function postSingleLanSyncRound(params: {
  protocol: "http:" | "https:";
  host: string;
  port: number;
  isTailscaleMagicDns: boolean;
  tlsCertSha256?: string;
  expectedPin: Buffer | null;
  /** What TLS trusts for this peer; always there for `https:` outside a tailnet. */
  trust: OneCertificate | null;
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
              ...params.trust,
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
  const trust =
    expectedPin && !isTailscaleMagicDns
      ? await trustPinnedPeer(host, options.port, expectedPin, timeoutMs)
      : null;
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
      trust,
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
