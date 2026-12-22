import {
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { canonicalJsonBytes } from "../pluginSdk.ts";
import { hidePrivateKeyBlocks } from "../secrets.ts";
import type {
  EncryptedSyncEnvelope,
  PeerNodeKeypair,
  SignedErasureTombstone,
  SignedRevocationRecord,
  SyncRecord,
} from "./types.ts";

export const DEFAULT_MAX_SKEW_MS = 5 * 60_000;
export const MAX_HTTP_BODY_BYTES = 512 * 1024;
export const DEFAULT_DELTA_CHUNK_BYTES = 256 * 1024;
export const MAX_DELTA_CHUNK_BYTES = 448 * 1024;
export const MIN_DELTA_CHUNK_BYTES = 4 * 1024;
export const MAX_GOSSIP_REVOCATIONS_PER_REQUEST = 128;
export const MAX_DELTA_DRAIN_ROUNDS = 128;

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

export function envelopeAad(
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

export function canonicalSignPayload(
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

export function recordStorageKey(namespace: string, key: string, originNodeId: string): string {
  return OWNED_NAMESPACES.has(namespace)
    ? `${namespace}\u0000${originNodeId}\u0000${key}`
    : `${namespace}\u0000${key}`;
}

export function isValidSyncRecord(item: unknown): item is SyncRecord {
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

export function erasureTombstoneSignPayload(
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

export function valuesJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function sanitizeVersionVector(raw: unknown): Record<string, number> | null {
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
