/**
 * Browser-safe shared IPC & RPC contracts for Phase 2 Subtrack 4B (`T-6b`):
 * PC-Only Sealed WASM-Only Community Publisher Keys & Unsigned Dev `.wasm` Quarantine.
 *
 * Strictly zero Node builtins, `process`, `Buffer`, or DOM-only globals so `src/core/*`,
 * `src/main/*`, `src/preload/*`, `src/renderer/*`, and `src/daemon/*` can import every
 * type directly under both `tsconfig.node.json` and `tsconfig.web.json` with zero Vite
 * externalization warnings.
 *
 * Security invariants:
 * - Community publisher keys are strictly `"wasm-only"` and NEVER authorize native JS plugins.
 * - Mutating operations require `callerOrigin === "pc-local"` (never remote/phone/station/MCP/plugin).
 * - Views NEVER expose raw private keys or unredacted sensitive metadata.
 * - Dev-unsigned `.wasm` pins hard-lock `["network", "secrets", "host_http", "host_ws"]`.
 */

export const WASM_PLUGIN_TRUST_TIERS = [
  "first-party",
  "community-publisher",
  "dev-unsigned",
] as const;

/** Strictly additive Phase v5.4 trust tier layered on top of Ed25519 + Verus/Dafny + Quint proofs. */
export const VERIFIED_PROOF_CARRYING_TRUST_TIER = "verified-proof-carrying" as const;

export const EXTENDED_WASM_PLUGIN_TRUST_TIERS = [
  ...WASM_PLUGIN_TRUST_TIERS,
  VERIFIED_PROOF_CARRYING_TRUST_TIER,
] as const;

export type WasmPluginTrustTier = (typeof EXTENDED_WASM_PLUGIN_TRUST_TIERS)[number];

export const PC_LOCAL_CALLER_ORIGIN = "pc-local" as const;

export const COMMUNITY_KEY_CALLER_ORIGINS = [
  "pc-local",
  "station",
  "phone",
  "remote",
  "plugin",
  "mcp",
  "a2a",
  "unknown",
] as const;

export type CommunityKeyCallerOrigin = (typeof COMMUNITY_KEY_CALLER_ORIGINS)[number];

export const COMMUNITY_PUBLISHER_KEY_SCOPE = "wasm-only" as const;
export type CommunityPublisherKeyScope = typeof COMMUNITY_PUBLISHER_KEY_SCOPE;

export const DEV_UNSIGNED_LOCKED_CAPABILITIES = [
  "network",
  "secrets",
  "host_http",
  "host_ws",
] as const;

export type DevUnsignedLockedCapability = (typeof DEV_UNSIGNED_LOCKED_CAPABILITIES)[number];

export type DevUnsignedLockedCapabilitiesTuple = readonly [
  "network",
  "secrets",
  "host_http",
  "host_ws",
];

/**
 * Safe public view of a trusted community Ed25519 publisher key.
 * NEVER includes private key material or unredacted raw PEM payloads.
 */
export interface CommunityPublisherKeyView {
  id: string;
  label: string;
  /** Canonical lowercase 64-hex SHA-256 of the Ed25519 SPKI DER public key. */
  fingerprintSha256: string;
  addedAt: string;
  expiresAt?: string;
  revokedAt?: string;
  allowedPluginIds?: string[];
  scope: "wasm-only";
  origin: "pc-local";
}

/**
 * Safe public view of a SHA-256-pinned unsigned local developer `.wasm` quarantine entry.
 */
export interface DevUnsignedWasmPinView {
  pluginId: string;
  /** Lowercase 64-hex SHA-256 of the exact `.wasm` entry bytes. */
  entrySha256: string;
  /** Lowercase 64-hex SHA-256 of the exact `manifest.json` bytes. */
  manifestSha256: string;
  pinnedAt: string;
  origin: "pc-local";
  lockedCapabilities: DevUnsignedLockedCapabilitiesTuple;
}

export type CommunityPublisherKeyStatus = "active" | "revoked" | "expired";

/** Computes whether a publisher key view is currently active, revoked, or expired. */
export function getCommunityPublisherKeyStatus(
  key: Pick<CommunityPublisherKeyView, "revokedAt" | "expiresAt">,
  nowMs: number = Date.now(),
): CommunityPublisherKeyStatus {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt) {
    const expMs = Date.parse(key.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return "expired";
  }
  return "active";
}

/** Daemon JSON-RPC method names for `p2-integrator` wiring in `src/daemon/runtime.ts`. */
export const COMMUNITY_PUBLISHER_RPC_METHODS = {
  listKeys: "plugins.communityKeys.list",
  addKey: "plugins.communityKeys.add",
  revokeKey: "plugins.communityKeys.revoke",
  removeKey: "plugins.communityKeys.remove",
  listDevPins: "plugins.devUnsigned.list",
  pinDevWasm: "plugins.devUnsigned.pin",
  unpinDevWasm: "plugins.devUnsigned.unpin",
  summary: "plugins.communityKeys.summary",
} as const;

export type CommunityPublisherRpcMethod =
  (typeof COMMUNITY_PUBLISHER_RPC_METHODS)[keyof typeof COMMUNITY_PUBLISHER_RPC_METHODS];

/**
 * Electron Settings IPC channel names for `p2-integrator` wiring in `src/main/settingsIpc.ts`
 * (sandboxed preloads should inline the string literals and `import type` only).
 */
export const COMMUNITY_PUBLISHER_IPC_CHANNELS = {
  listKeys: "settings:community-publisher-keys-list",
  addKey: "settings:community-publisher-keys-add",
  revokeKey: "settings:community-publisher-keys-revoke",
  removeKey: "settings:community-publisher-keys-remove",
  listDevPins: "settings:dev-unsigned-wasm-pins-list",
  pinDevWasm: "settings:dev-unsigned-wasm-pins-pin",
  unpinDevWasm: "settings:dev-unsigned-wasm-pins-unpin",
  summary: "settings:community-publisher-keys-summary",
} as const;

export type CommunityPublisherIpcChannel =
  (typeof COMMUNITY_PUBLISHER_IPC_CHANNELS)[keyof typeof COMMUNITY_PUBLISHER_IPC_CHANNELS];

// --- Request / Response Contracts ----------------------------------------

export interface AddCommunityPublisherKeyRequest {
  label: string;
  publicKeyPem: string;
  expiresAt?: string;
  allowedPluginIds?: string[];
}

export interface RevokeCommunityPublisherKeyRequest {
  keyId: string;
}

export interface RemoveCommunityPublisherKeyRequest {
  keyId: string;
}

export interface PinDevUnsignedWasmRequest {
  pluginId: string;
  entrySha256: string;
  manifestSha256: string;
}

export interface UnpinDevUnsignedWasmRequest {
  pluginId: string;
}

export interface CommunityKeyringSummaryView {
  sealed: boolean;
  scope: "wasm-only";
  activeKeyCount: number;
  revokedKeyCount: number;
  expiredKeyCount: number;
  devPinCount: number;
  keys: CommunityPublisherKeyView[];
  devPins: DevUnsignedWasmPinView[];
}

/**
 * Redacted, aggregate diagnostic view safe for `src/core/supportBundle.ts`.
 * Contains zero PEM material, zero labels, zero plugin IDs, and zero forbidden bundle fields.
 */
export interface RedactedCommunityKeysSupportView {
  sealed: boolean;
  scope: "wasm-only";
  activeCount: number;
  revokedCount: number;
  expiredCount: number;
  scopedKeyCount: number;
  devUnsignedPinCount: number;
  /** First 8 lowercase hex characters of active key fingerprints only. */
  activeFingerprintPrefixes: string[];
}
