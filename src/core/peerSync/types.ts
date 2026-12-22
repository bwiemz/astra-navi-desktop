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
