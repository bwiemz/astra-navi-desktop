import type { LookupAddress } from "node:dns";
import type { IncomingHttpHeaders } from "node:http";
import type { LookupFunction, Socket } from "node:net";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { PluginPermissionScope } from "../pluginSdk.ts";
import type { ProofCarryingWasiFailureCode } from "../proofCarryingWasi.ts";
import type {
  WasmCapabilityLockEntry,
  WasmRegistryEntry,
  WasmRegistryIndex,
} from "./schemas.ts";

/**
 * Pure type definitions for `wasmRegistry` (zero runtime imports/exports).
 */

export type WasmRegistryWasiTarget = "wasm32-wasip2" | "wasm32-wasip3";

export interface WasmRegistryCrl {
  registryId?: string;
  indexVersion?: number;
  issuedAt?: string;
  revokedPlugins: readonly string[];
  revokedPublishers: readonly string[];
}

export type WasmRegistryFailureCode =
  | "NO_TRUSTED_KEYS"
  | "INVALID_CURATOR_KEY"
  | "MISSING_SIGNATURE"
  | "SIGNATURE_FAILED"
  | "INVALID_SCHEMA"
  | "INVALID_TIMESTAMPS"
  | "LIFETIME_EXCEEDED"
  | "INDEX_EXPIRED"
  | "EXPIRES_TOO_FAR_IN_FUTURE"
  | "ISSUED_IN_FUTURE"
  | "VERSION_ROLLBACK"
  | "TIMESTAMP_ROLLBACK"
  | "NON_WASM_RUNTIME"
  | "INVALID_WASI_TARGET"
  | "RAW_DIR_PREOPEN_FORBIDDEN"
  | "MISSING_COMPONENT_DIGEST"
  | "INVALID_PUBLISHER_KEY"
  | "PUBLISHER_SIGNATURE_FAILED"
  | "PLUGIN_REVOKED"
  | "PUBLISHER_REVOKED"
  | "PLUGIN_NOT_FOUND"
  | "ARTIFACT_HASH_MISMATCH"
  | "INVALID_WASM_BINARY"
  | ProofCarryingWasiFailureCode;

export interface RevocationCheckResult {
  revoked: boolean;
  code?: "PLUGIN_REVOKED" | "PUBLISHER_REVOKED";
  matchedRule?: string;
  reason?: string;
}

export interface WasmRegistryFloorEntry {
  registryId: string;
  version: number;
  lastIssuedAt: string;
  updatedAt: string;
}

export interface VerifyWasmRegistryIndexOptions {
  /** Pinned root/curator Ed25519 SPKI public keys PEM (defaults to bundled release key). */
  pinnedCuratorPublicKeysPem?: readonly string[];
  /** Previously sealed TUF rollback floor for this registry (if any). */
  floorEntry?: WasmRegistryFloorEntry | null;
  /** Optional clock provider in epoch ms (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Tolerated future clock skew on `issuedAt` (defaults to 5 minutes). */
  maxClockSkewMs?: number;
}

export type VerifyWasmRegistryIndexResult =
  | {
      ok: true;
      index: WasmRegistryIndex;
      /** Entries in `index.plugins` that are NOT revoked by `index`'s signed CRL. */
      activePlugins: WasmRegistryEntry[];
      /** Entries present in `index.plugins` that were quarantined/blocked by the CRL. */
      revokedEntryIds: string[];
      crl: WasmRegistryCrl;
      matchedCuratorFingerprintSha256: string;
      issuedAtMs: number;
      expiresAtMs: number;
    }
  | {
      ok: false;
      code: WasmRegistryFailureCode;
      reason: string;
    };

export interface VerifyWasmComponentProofOptions {
  readonly requireProofCarrying?: boolean;
  readonly trustedProofAuthorityPublicKeysPem?: readonly string[];
  readonly revokedProofCertIds?: readonly string[];
  readonly revokedProofAuthorityFingerprints?: readonly string[];
  readonly proofArtifactBytes?: Uint8Array;
  readonly quintSpecBytes?: Uint8Array;
  readonly quintTraceBytes?: Uint8Array;
  readonly nowMs?: () => number;
}

export interface WasmRegistryFloorStoreOptions {
  /** Unlocked `EncryptedStore` used to seal `wasm-registry-floor.enc` (zero plaintext in `dataDir`). */
  encryptedStore: EncryptedStore;
  nowMs?: () => number;
}

export interface WasmCapabilityDiff {
  pluginId: string;
  requiresExplicitReapproval: boolean;
  addedPermissions: PluginPermissionScope[];
  removedPermissions: PluginPermissionScope[];
  addedHosts: string[];
  removedHosts: string[];
  addedTools: string[];
  removedTools: string[];
  publisherChanged: boolean;
  versionChanged: boolean;
  sha256Changed: boolean;
  reasons: string[];
}

export interface WasmCapabilityLockfileOptions {
  /** Optional unlocked `EncryptedStore` for sealed persistence (`wasm-capability-lockfile.enc`). */
  encryptedStore?: EncryptedStore | null;
  nowMs?: () => number;
}

export type WasmCapabilityUpdateDecision =
  | {
      allowed: true;
      status: "installed-new" | "updated-no-escalation" | "updated-reapproved";
      entry: WasmCapabilityLockEntry;
      diff: WasmCapabilityDiff | null;
    }
  | {
      allowed: false;
      status: "reapproval-required";
      diff: WasmCapabilityDiff;
      reason: string;
    };

export type AirgappedLookupAllFn = (
  hostname: string,
) => Promise<ReadonlyArray<string | { address: string; family?: number }>>;

export interface AirgappedHttpsCatalogConfig {
  /** Base HTTPS URL of the private LAN or Tailscale catalog (e.g. `https://192.168.1.20:8443/catalog`). */
  baseUrl: string;
  /** Mandatory 64-hex DER SHA-256 fingerprint of the catalog server's leaf TLS certificate. */
  expectedCertSha256: string;
  /** Optional custom CA cert PEM (leaf pin is STILL verified pre-transmit!). */
  caCertPem?: string;
  /** Optional mTLS client cert/key PEM. */
  clientCertPem?: string;
  clientKeyPem?: string;
  /** Allow loopback (`127.0.0.1` / `::1`) for local LAN proxies & tests (default `true`). */
  allowLoopback?: boolean;
  /** Request timeout in ms (default 10_000). */
  timeoutMs?: number;
  /** Optional DNS lookup override for deterministic unit tests. */
  lookupAll?: AirgappedLookupAllFn;
  /** Optional custom connection hook for unit tests. */
  createConnection?: (opts: {
    host: string;
    port: number;
    servername?: string;
    lookup: LookupFunction;
    addresses: readonly LookupAddress[];
  }) => Socket;
}

export interface ResolvedAirgappedLanTarget {
  normalizedBaseUrl: string;
  host: string;
  port: number;
  basePath: string;
  certFingerprintSha256: string;
  addresses: readonly LookupAddress[];
  primaryAddress: string;
  servername?: string;
  lookup: LookupFunction;
}

export interface PinnedLanHttpsResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  remoteAddress: string;
  certSha256: string;
}
