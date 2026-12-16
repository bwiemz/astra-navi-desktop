import { createHash, sign, timingSafeEqual, verify } from "node:crypto";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { constants as fsConstants } from "node:fs";
import { lstat, stat, type FileHandle } from "node:fs/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, type Socket } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import { PLUGIN_PERMISSION_SCOPES, type PluginPermissionScope } from "./pluginSdk.ts";
import { validateAndFingerprintEd25519PublicKey } from "./pluginSigning.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  inspectWasmBinary,
  MAX_WASM_PLUGIN_BYTES,
} from "./pluginWasmMeta.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  ProofCarryingWasiBundleSchema,
  verifyProofCarryingWasiBundle,
  type ProofCarryingWasiBundle,
  type ProofCarryingWasiFailureCode,
} from "./proofCarryingWasi.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  computeSha256Hex,
  constantTimeSha256Equal,
  parseRuntimeSemver,
} from "./signedRuntimeManifest.ts";
import {
  isStrictTailscaleIp,
  isTailscaleCgnatIpv4,
  isTailscaleIpv6,
  isTailscaleMagicDnsHost,
  isWireGuardPrivateIp,
  normalizeCertFingerprintSha256,
} from "./tailscaleMesh.ts";
import { isInsideDataDir } from "./transientDirs.ts";
import { parseIpv6Groups } from "./workerMesh.ts";

/**
 * Phase 6 `P6-4` (`WASM-5.2`): Curated Signed Community WASM Registry, MCP03 Capability-Diff
 * Lockfile, Sealed TUF Anti-Rollback Floor, CRL Enforcement, and Air-Gapped LAN Catalogs.
 *
 * Security invariants (strictly fail-closed):
 * 1. Canonical JSON + Ed25519 detached `.sig` verification against pinned root/curator keys.
 * 2. TUF freshness (`expiresAt <= 30 days` validity window, rejecting expired and far-future `>30 d`
 *    indexes) + monotonic `version` persisted strictly sealed in `wasm-registry-floor.enc`
 *    (`EncryptedStore` / `SealedDocument`, ZERO plaintext in `dataDir`).
 * 3. Signed CRL enforcement supporting `pluginId@version`, `pluginId@*`, and
 *    `publisherFingerprintSha256` revocations.
 * 4. Strictly WASM-only enforcement: hard-rejects any entry not targeting
 *    `runtime: "wasm-component"` with `wasiTarget: "wasm32-wasip2" | "wasm32-wasip3"`, any raw
 *    writable `--dir` preopen declaration, or any missing/invalid 64-hex SHA-256 or publisher sig.
 * 5. MCP03 capability-diff lockfile (`WasmCapabilityLockfile` + `diffPluginCapabilities`) blocking
 *    silent privilege escalation across plugin updates.
 * 6. Air-gapped LAN catalogs:
 *    - Private-LAN / pinned-Tailscale HTTPS with pre-transmit 64-hex DER SHA-256 TLS cert pinning,
 *      DNS-rebinding-free pinned `lookup`, zero plaintext `http://`, zero public-IP SSRF, and zero
 *      `169.254.0.0/16` metadata IP access.
 *    - Offline local directory mirror (`airgappedDir`) strictly refusing paths/symlinks inside
 *      sealed `dataDir` via `isInsideDataDir` + symlink ancestor walk + `openNoFollow`.
 */

export const WASM_REGISTRY_SCHEMA_VERSION = 1 as const;
export const WASM_REGISTRY_INDEX_FILE = "registry-index.json" as const;
export const WASM_REGISTRY_SIG_FILE = "registry-index.json.sig" as const;
export const WASM_REGISTRY_FLOOR_SEALED_FILE = "wasm-registry-floor.enc" as const;
export const WASM_CAPABILITY_LOCKFILE_SEALED_FILE = "wasm-capability-lockfile.enc" as const;

export const WASM_REGISTRY_INDEX_CONTEXT = "astra-navi wasm registry index v1\n" as const;
export const WASM_REGISTRY_ENTRY_CONTEXT = "astra-navi wasm registry entry v1\n" as const;

export const MAX_WASM_REGISTRY_LIFETIME_DAYS = 30 as const;
export const MAX_WASM_REGISTRY_LIFETIME_MS = MAX_WASM_REGISTRY_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
export const DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const MAX_WASM_REGISTRY_INDEX_BYTES = 2 * 1024 * 1024;
export const MAX_WASM_REGISTRY_SIG_BYTES = 4 * 1024;
export const MAX_WASM_REGISTRY_COMPONENT_BYTES = MAX_WASM_PLUGIN_BYTES;
export const DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS = 10_000;

export const ALLOWED_WASM_REGISTRY_WASI_TARGETS = [
  "wasm32-wasip2",
  "wasm32-wasip3",
] as const;
export type WasmRegistryWasiTarget = (typeof ALLOWED_WASM_REGISTRY_WASI_TARGETS)[number];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SAFE_KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TOOL_NAME_RE = /^(?:plugin:)?[a-z0-9][a-z0-9:._-]{1,63}$/;
const REVOKED_PLUGIN_SPEC_RE = /^[a-z0-9][a-z0-9._-]{1,63}@(?:\*|[0-9A-Za-z._+-]{1,64})$/;
const RAW_DIR_FLAG_RE = /(?:^|\s)--dir(?:=|\s|$)/i;
const DARWIN_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);
const FORBIDDEN_PREOPEN_FIELDS = [
  "preopens",
  "dirPreopens",
  "dirMounts",
  "hostMounts",
  "writableDirs",
  "writablePreopens",
  "wasiArgs",
  "wasmtimeArgs",
  "args",
] as const;

// ---------- Canonical JSON Serialization ----------

function canonicalSortValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalSortValue);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const entry = (val as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalSortValue(entry);
      }
    }
    return sorted;
  }
  return val;
}

export function canonicalizeJsonUtf8(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(canonicalSortValue(value)), "utf8");
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeRelativeWasmPath(relPath: string): boolean {
  if (!relPath || hasControlChars(relPath) || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  if (relPath.includes("\\") || relPath.includes(":")) return false;
  const parts = relPath.split("/");
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return /\.wasm$/i.test(relPath);
}

function normalizeHostRule(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255 || hasControlChars(trimmed)) return null;
  if (trimmed.includes("*") || trimmed.includes("?") || /\s/.test(trimmed)) return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("@")) return null;
  return trimmed;
}

// ---------- Registry Schemas & Types ----------

export const WasmRegistryEntryUnsignedSchema = z
  .object({
    pluginId: z.string().regex(SAFE_PLUGIN_ID_RE, "Invalid pluginId format"),
    name: z.string().trim().min(1).max(80),
    version: z
      .string()
      .refine((v) => parseRuntimeSemver(v) !== null, "version must be valid SemVer 2.0.0"),
    description: z.string().trim().min(1).max(400),
    runtime: z.literal("wasm-component"),
    wasiTarget: z.enum(ALLOWED_WASM_REGISTRY_WASI_TARGETS),
    componentPath: z
      .string()
      .min(1)
      .max(240)
      .refine(isSafeRelativeWasmPath, "componentPath must be a safe relative .wasm path"),
    sha256: z
      .string()
      .regex(SHA256_HEX_RE, "sha256 must be a 64-character hex digest")
      .transform((v) => v.toLowerCase()),
    sizeBytes: z.number().int().positive().max(MAX_WASM_REGISTRY_COMPONENT_BYTES).optional(),
    publisherKeyId: z.string().regex(SAFE_KEY_ID_RE, "Invalid publisherKeyId"),
    publisherPublicKeyPem: z.string().min(1).max(4096),
    publisherFingerprintSha256: z
      .string()
      .regex(SHA256_HEX_RE, "publisherFingerprintSha256 must be a 64-character hex digest")
      .transform((v) => v.toLowerCase()),
    permissions: z.array(z.enum(PLUGIN_PERMISSION_SCOPES)).max(16),
    allowedHosts: z
      .array(
        z
          .string()
          .min(1)
          .max(255)
          .refine((h) => normalizeHostRule(h) !== null, "Invalid allowedHost entry"),
      )
      .max(32)
      .default([]),
    tools: z.array(z.string().regex(SAFE_TOOL_NAME_RE, "Invalid tool name")).max(32).default([]),
    wasmMaxMemoryMb: z.number().int().min(4).max(512).optional(),
    /** Optional Phase v5.4 additive trust tier ("verified-proof-carrying" requires WASI 0.3 + Verus/Dafny + Quint proof bundle). */
    trustTier: z.enum(["community-publisher", PROOF_CARRYING_WASI_TRUST_TIER]).optional(),
    /** Optional signed Verus/Dafny + Quint proof-carrying WASI 0.3 bundle. */
    proofCarryingBundle: ProofCarryingWasiBundleSchema.optional(),
  })
  .strict();

export type WasmRegistryEntryUnsigned = z.infer<typeof WasmRegistryEntryUnsignedSchema>;

export const WasmRegistryEntrySchema = WasmRegistryEntryUnsignedSchema.extend({
  publisherSignature: z.string().min(1).max(512),
}).strict();

export type WasmRegistryEntry = z.infer<typeof WasmRegistryEntrySchema>;

export const WasmRegistryIndexSchema = z
  .object({
    schemaVersion: z.literal(WASM_REGISTRY_SCHEMA_VERSION),
    registryId: z.string().regex(SAFE_KEY_ID_RE, "Invalid registryId"),
    version: z.number().int().min(1),
    issuedAt: z.string().min(1).max(64),
    expiresAt: z.string().min(1).max(64),
    curatorKeyId: z.string().regex(SAFE_KEY_ID_RE).optional(),
    revokedPlugins: z
      .array(
        z
          .string()
          .regex(REVOKED_PLUGIN_SPEC_RE, "revokedPlugins entries must match pluginId@version or pluginId@*"),
      )
      .max(4096)
      .default([]),
    revokedPublishers: z
      .array(
        z
          .string()
          .regex(SHA256_HEX_RE, "revokedPublishers entries must be 64-hex SHA-256 fingerprints")
          .transform((v) => v.toLowerCase()),
      )
      .max(4096)
      .default([]),
    plugins: z.array(WasmRegistryEntrySchema).max(2048),
  })
  .strict();

export type WasmRegistryIndex = z.infer<typeof WasmRegistryIndexSchema>;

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

// ---------- Signing Helpers ----------

export function canonicalizeWasmRegistryIndexPayload(index: WasmRegistryIndex): Buffer {
  return Buffer.concat([
    Buffer.from(WASM_REGISTRY_INDEX_CONTEXT, "utf8"),
    canonicalizeJsonUtf8(index),
  ]);
}

export function canonicalizeWasmRegistryEntryPayload(entry: WasmRegistryEntryUnsigned): Buffer {
  return Buffer.concat([
    Buffer.from(WASM_REGISTRY_ENTRY_CONTEXT, "utf8"),
    canonicalizeJsonUtf8(entry),
  ]);
}

/** Signs a validated `WasmRegistryEntryUnsigned` with the publisher's Ed25519 private key PEM. */
export function signWasmRegistryEntry(
  unsigned: WasmRegistryEntryUnsigned,
  publisherPrivateKeyPem: string,
): WasmRegistryEntry {
  const parsed = WasmRegistryEntryUnsignedSchema.parse(unsigned);
  const validatedPub = validateAndFingerprintEd25519PublicKey(parsed.publisherPublicKeyPem);
  if (!constantTimeSha256Equal(validatedPub.fingerprintSha256, parsed.publisherFingerprintSha256)) {
    throw new Error(
      "publisherFingerprintSha256 does not match publisherPublicKeyPem SPKI DER fingerprint.",
    );
  }
  const payload = canonicalizeWasmRegistryEntryPayload(parsed);
  const publisherSignature = sign(null, payload, publisherPrivateKeyPem).toString("base64");
  return { ...parsed, publisherSignature };
}

/** Signs a validated `WasmRegistryIndex` with the curator's Ed25519 private key PEM, returning detached `.sig` base64. */
export function signWasmRegistryIndex(
  index: WasmRegistryIndex,
  curatorPrivateKeyPem: string,
): string {
  const parsed = WasmRegistryIndexSchema.parse(index);
  const payload = canonicalizeWasmRegistryIndexPayload(parsed);
  return sign(null, payload, curatorPrivateKeyPem).toString("base64");
}

// ---------- Raw Entry Pre-Inspection (Strict WASM-Only & Zero Raw `--dir` Preopens) ----------

function valueContainsRawDirPreopen(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return RAW_DIR_FLAG_RE.test(value) || /^--dir$/i.test(value.trim());
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsRawDirPreopen(item, depth + 1));
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "writable" && v === true) return true;
      if (k === "hostPath" || k === "guestPath" || k === "dir" || k === "preopen") {
        if (typeof v === "string" && v.trim().length > 0) return true;
      }
      if (valueContainsRawDirPreopen(v, depth + 1)) return true;
    }
  }
  return false;
}

function precheckRawPluginEntry(
  rawEntry: unknown,
  idx: number,
): { ok: true } | { ok: false; code: WasmRegistryFailureCode; reason: string } {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Registry plugin entry[${idx}] must be an object.`,
    };
  }
  const rec = rawEntry as Record<string, unknown>;
  const label = typeof rec["pluginId"] === "string" ? rec["pluginId"] : `entry[${idx}]`;

  // 1. Strictly WASM-only runtime check (`runtime: "wasm-component"`).
  if (rec["runtime"] !== "wasm-component") {
    return {
      ok: false,
      code: "NON_WASM_RUNTIME",
      reason: `Refused plugin "${label}": runtime must be strictly "wasm-component" (got ${JSON.stringify(rec["runtime"])}).`,
    };
  }

  // 2. Strictly WASI Preview 2 or 3 component target (`wasm32-wasip2` | `wasm32-wasip3`).
  if (rec["wasiTarget"] !== "wasm32-wasip2" && rec["wasiTarget"] !== "wasm32-wasip3") {
    return {
      ok: false,
      code: "INVALID_WASI_TARGET",
      reason: `Refused plugin "${label}": wasiTarget must be "wasm32-wasip2" or "wasm32-wasip3" (got ${JSON.stringify(rec["wasiTarget"])}).`,
    };
  }

  // 3. Hard-reject ANY raw `--dir` preopen / writable mount declaration.
  for (const field of FORBIDDEN_PREOPEN_FIELDS) {
    const val = rec[field];
    if (val === undefined) continue;
    if (
      (Array.isArray(val) && val.length > 0) ||
      (typeof val === "string" && val.trim().length > 0) ||
      (typeof val === "object" && val !== null && Object.keys(val).length > 0)
    ) {
      if (field !== "wasiArgs" && field !== "wasmtimeArgs" && field !== "args") {
        return {
          ok: false,
          code: "RAW_DIR_PREOPEN_FORBIDDEN",
          reason: `Refused plugin "${label}": raw host --dir preopens ("${field}") are strictly forbidden.`,
        };
      }
      if (valueContainsRawDirPreopen(val)) {
        return {
          ok: false,
          code: "RAW_DIR_PREOPEN_FORBIDDEN",
          reason: `Refused plugin "${label}": raw --dir preopen flag in "${field}" is strictly forbidden.`,
        };
      }
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === "name" || k === "description") continue;
    if (valueContainsRawDirPreopen(v)) {
      return {
        ok: false,
        code: "RAW_DIR_PREOPEN_FORBIDDEN",
        reason: `Refused plugin "${label}": raw writable --dir preopen declaration in "${k}" is strictly forbidden.`,
      };
    }
  }

  // 4. Require 64-hex SHA-256 component digest.
  if (typeof rec["sha256"] !== "string" || !SHA256_HEX_RE.test(rec["sha256"].trim())) {
    return {
      ok: false,
      code: "MISSING_COMPONENT_DIGEST",
      reason: `Refused plugin "${label}": missing or malformed 64-hex SHA-256 component digest.`,
    };
  }

  // 5. Require publisher signature presence before full cryptographic verification.
  if (typeof rec["publisherSignature"] !== "string" || !rec["publisherSignature"].trim()) {
    return {
      ok: false,
      code: "PUBLISHER_SIGNATURE_FAILED",
      reason: `Refused plugin "${label}": missing Ed25519 publisherSignature.`,
    };
  }

  return { ok: true };
}

/** Verifies a single registry entry's Ed25519 publisher key, fingerprint binding, and signature. */
export function verifyWasmRegistryEntrySignature(
  entry: WasmRegistryEntry,
): { ok: true; publisherFingerprintSha256: string } | { ok: false; code: WasmRegistryFailureCode; reason: string } {
  let validatedPub: { fingerprintSha256: string; normalizedPublicKeyPem: string };
  try {
    validatedPub = validateAndFingerprintEd25519PublicKey(entry.publisherPublicKeyPem);
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_PUBLISHER_KEY",
      reason: `Plugin "${entry.pluginId}" has invalid Ed25519 publisherPublicKeyPem: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  if (!constantTimeSha256Equal(validatedPub.fingerprintSha256, entry.publisherFingerprintSha256)) {
    return {
      ok: false,
      code: "INVALID_PUBLISHER_KEY",
      reason: `Plugin "${entry.pluginId}" publisherFingerprintSha256 does not match publisherPublicKeyPem.`,
    };
  }

  const sigBytes = Buffer.from(entry.publisherSignature.trim(), "base64");
  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: "PUBLISHER_SIGNATURE_FAILED",
      reason: `Plugin "${entry.pluginId}" publisherSignature is not a 64-byte Ed25519 signature.`,
    };
  }

  const { publisherSignature: _pubSig, ...unsigned } = entry;
  void _pubSig;
  const payload = canonicalizeWasmRegistryEntryPayload(unsigned);
  let verified: boolean;
  try {
    verified = verify(null, payload, validatedPub.normalizedPublicKeyPem, sigBytes);
  } catch {
    verified = false;
  }
  if (!verified) {
    return {
      ok: false,
      code: "PUBLISHER_SIGNATURE_FAILED",
      reason: `Plugin "${entry.pluginId}" failed Ed25519 publisher signature verification.`,
    };
  }
  if (entry.trustTier === PROOF_CARRYING_WASI_TRUST_TIER) {
    if (entry.wasiTarget !== "wasm32-wasip3") {
      return {
        ok: false,
        code: "PROOF_CARRYING_REQUIRES_WASI03",
        reason: `Registry plugin "${entry.pluginId}" requests verified-proof-carrying tier without wasm32-wasip3 target.`,
      };
    }
    if (!entry.proofCarryingBundle) {
      return {
        ok: false,
        code: "PROOF_CARRYING_MISSING_BUNDLE",
        reason: `Registry plugin "${entry.pluginId}" requests verified-proof-carrying tier without a ProofCarryingWasiBundle.`,
      };
    }
  }
  return { ok: true, publisherFingerprintSha256: validatedPub.fingerprintSha256 };
}

// ---------- CRL (Certificate / Plugin / Publisher Revocation List) ----------

export interface RevocationCheckResult {
  revoked: boolean;
  code?: "PLUGIN_REVOKED" | "PUBLISHER_REVOKED";
  matchedRule?: string;
  reason?: string;
}

/**
 * Checks whether a plugin `(pluginId, version?, publisherFingerprintSha256?)` is revoked by a
 * signed `WasmRegistryCrl`. Supports `pluginId@version`, wildcard `pluginId@*`, and
 * `publisherFingerprintSha256` revocations (fail-closed).
 */
export function isPluginRevoked(
  crl: WasmRegistryCrl | null | undefined,
  target: {
    pluginId: string;
    version?: string;
    publisherFingerprintSha256?: string;
  },
): RevocationCheckResult {
  if (!crl) return { revoked: false };

  const cleanPluginId = target.pluginId.trim().toLowerCase();
  const cleanVersion = target.version?.trim();
  for (const rawRule of crl.revokedPlugins) {
    const trimmed = rawRule.trim();
    const atIdx = trimmed.indexOf("@");
    if (atIdx <= 0) continue;
    const rulePlugin = trimmed.slice(0, atIdx).toLowerCase();
    const ruleVersion = trimmed.slice(atIdx + 1);
    if (rulePlugin !== cleanPluginId) continue;
    if (ruleVersion === "*" || (cleanVersion !== undefined && ruleVersion === cleanVersion)) {
      return {
        revoked: true,
        code: "PLUGIN_REVOKED",
        matchedRule: trimmed,
        reason: `Plugin "${target.pluginId}${cleanVersion ? `@${cleanVersion}` : ""}" is revoked by CRL rule "${trimmed}".`,
      };
    }
  }

  const targetFp = target.publisherFingerprintSha256?.trim().toLowerCase();
  if (targetFp && SHA256_HEX_RE.test(targetFp)) {
    for (const revokedFp of crl.revokedPublishers) {
      if (constantTimeSha256Equal(targetFp, revokedFp)) {
        return {
          revoked: true,
          code: "PUBLISHER_REVOKED",
          matchedRule: revokedFp.toLowerCase(),
          reason: `Publisher fingerprint "${targetFp.slice(0, 12)}…" for plugin "${target.pluginId}" is revoked by CRL.`,
        };
      }
    }
  }

  return { revoked: false };
}

// ---------- Signed Index Verification ----------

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

/**
 * Verifies a signed `registry-index.json` + detached `.sig` fail-closed:
 * 1. Requires pinned Ed25519 curator public key(s) and non-empty 64-byte detached `.sig`.
 * 2. Hard-rejects non-WASM runtimes, non-WASI-P2/P3 targets, and raw `--dir` preopens.
 * 3. Validates strict schema + canonical JSON Ed25519 signature against pinned curator keys.
 * 4. Enforces TUF freshness (`expiresAt <= 30 d` validity window, not expired, not `>30 d` far-future).
 * 5. Enforces monotonic `version` + `issuedAt` against sealed rollback floor.
 * 6. Verifies every plugin entry's Ed25519 publisher key, fingerprint, and signature.
 * 7. Extracts signed CRL and excludes revoked plugins/publishers from `activePlugins`.
 */
export function verifyWasmRegistryIndex(
  rawIndex: unknown,
  detachedSignatureBase64: string | null | undefined,
  options: VerifyWasmRegistryIndexOptions = {},
): VerifyWasmRegistryIndexResult {
  const rawKeys = options.pinnedCuratorPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    return {
      ok: false,
      code: "NO_TRUSTED_KEYS",
      reason: "No pinned Ed25519 curator public keys configured for WASM registry verification.",
    };
  }

  const validatedCuratorKeys: Array<{ fingerprintSha256: string; normalizedPublicKeyPem: string }> =
    [];
  for (const keyPem of rawKeys) {
    try {
      validatedCuratorKeys.push(validateAndFingerprintEd25519PublicKey(keyPem));
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_CURATOR_KEY",
        reason: `Pinned curator key failed Ed25519 SPKI validation: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const sigTrimmed = typeof detachedSignatureBase64 === "string" ? detachedSignatureBase64.trim() : "";
  if (!sigTrimmed) {
    return {
      ok: false,
      code: "MISSING_SIGNATURE",
      reason: "WASM registry index requires a detached Ed25519 .sig signature.",
    };
  }
  const sigBytes = Buffer.from(sigTrimmed, "base64");
  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "Detached registry-index.json.sig is not a 64-byte Ed25519 signature.",
    };
  }

  if (!rawIndex || typeof rawIndex !== "object" || Array.isArray(rawIndex)) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: "Registry index must be a JSON object.",
    };
  }

  // Pre-check raw plugin entries before strict Zod parsing so non-WASM runtimes, invalid WASI
  // targets, and raw writable `--dir` preopens yield explicit security failure codes.
  const rawPlugins = (rawIndex as Record<string, unknown>)["plugins"];
  if (Array.isArray(rawPlugins)) {
    for (let i = 0; i < rawPlugins.length; i += 1) {
      const pre = precheckRawPluginEntry(rawPlugins[i], i);
      if (!pre.ok) return pre;
    }
  }

  const parsed = WasmRegistryIndexSchema.safeParse(rawIndex);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `WASM registry index failed schema validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ")}`,
    };
  }
  const index = parsed.data;

  // Verify detached Ed25519 signature over canonical index payload against pinned curator keys.
  const payload = canonicalizeWasmRegistryIndexPayload(index);
  let matchedCuratorFp: string | null = null;
  for (const curatorKey of validatedCuratorKeys) {
    try {
      if (verify(null, payload, curatorKey.normalizedPublicKeyPem, sigBytes)) {
        matchedCuratorFp = curatorKey.fingerprintSha256;
        break;
      }
    } catch {
      // Try next pinned curator key.
    }
  }
  if (!matchedCuratorFp) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "WASM registry index Ed25519 signature verification failed against pinned curator keys.",
    };
  }

  // Enforce TUF timestamps, <= 30-day lifetime window, expiration, and far-future > 30 d cap.
  const issuedAtMs = Date.parse(index.issuedAt);
  const expiresAtMs = Date.parse(index.expiresAt);
  if (!Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMPS",
      reason: "Registry index issuedAt or expiresAt is not a valid ISO 8601 timestamp.",
    };
  }
  if (expiresAtMs <= issuedAtMs) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMPS",
      reason: "Registry index expiresAt must be strictly later than issuedAt.",
    };
  }
  const lifetimeMs = expiresAtMs - issuedAtMs;
  if (lifetimeMs > MAX_WASM_REGISTRY_LIFETIME_MS) {
    const days = (lifetimeMs / (24 * 60 * 60 * 1000)).toFixed(1);
    return {
      ok: false,
      code: "LIFETIME_EXCEEDED",
      reason: `Refused registry index with validity window ${days} days (max ${MAX_WASM_REGISTRY_LIFETIME_DAYS} days).`,
    };
  }

  const now = (options.nowMs ?? Date.now)();
  const maxSkew = options.maxClockSkewMs ?? DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS;
  if (now >= expiresAtMs) {
    return {
      ok: false,
      code: "INDEX_EXPIRED",
      reason: `Refused expired WASM registry index (expired at ${index.expiresAt}).`,
    };
  }
  if (issuedAtMs > now + maxSkew) {
    return {
      ok: false,
      code: "ISSUED_IN_FUTURE",
      reason: `Refused WASM registry index issued in the future (${index.issuedAt}).`,
    };
  }
  if (expiresAtMs - now > MAX_WASM_REGISTRY_LIFETIME_MS + maxSkew) {
    return {
      ok: false,
      code: "EXPIRES_TOO_FAR_IN_FUTURE",
      reason: `Refused far-future WASM registry index expiring more than ${MAX_WASM_REGISTRY_LIFETIME_DAYS} days from now (${index.expiresAt}).`,
    };
  }

  // Enforce sealed TUF anti-rollback floor.
  const floor = options.floorEntry;
  if (floor && floor.registryId === index.registryId) {
    if (index.version < floor.version) {
      return {
        ok: false,
        code: "VERSION_ROLLBACK",
        reason: `Refused TUF rollback for registry "${index.registryId}": version ${index.version} < sealed floor ${floor.version}.`,
      };
    }
    const floorIssuedMs = Date.parse(floor.lastIssuedAt);
    if (Number.isFinite(floorIssuedMs) && issuedAtMs < floorIssuedMs) {
      return {
        ok: false,
        code: "TIMESTAMP_ROLLBACK",
        reason: `Refused TUF rollback for registry "${index.registryId}": issuedAt ${index.issuedAt} precedes sealed floor ${floor.lastIssuedAt}.`,
      };
    }
  }

  // Verify every plugin entry's Ed25519 publisher signature and evaluate CRL.
  const crl: WasmRegistryCrl = {
    registryId: index.registryId,
    indexVersion: index.version,
    issuedAt: index.issuedAt,
    revokedPlugins: [...index.revokedPlugins],
    revokedPublishers: [...index.revokedPublishers],
  };

  const activePlugins: WasmRegistryEntry[] = [];
  const revokedEntryIds: string[] = [];
  for (const entry of index.plugins) {
    const pubCheck = verifyWasmRegistryEntrySignature(entry);
    if (!pubCheck.ok) {
      return pubCheck;
    }
    const rev = isPluginRevoked(crl, {
      pluginId: entry.pluginId,
      version: entry.version,
      publisherFingerprintSha256: entry.publisherFingerprintSha256,
    });
    if (rev.revoked) {
      revokedEntryIds.push(`${entry.pluginId}@${entry.version}`);
    } else {
      activePlugins.push(entry);
    }
  }

  return {
    ok: true,
    index,
    activePlugins,
    revokedEntryIds,
    crl,
    matchedCuratorFingerprintSha256: matchedCuratorFp,
    issuedAtMs,
    expiresAtMs,
  };
}

/**
 * Resolves a plugin from a verified `WasmRegistryIndex`, failing closed whenever the plugin or
 * its publisher is revoked by the signed CRL (or any supplied additional CRL).
 */
export function resolveRegistryPlugin(
  index: WasmRegistryIndex,
  pluginId: string,
  options: { version?: string; extraCrl?: WasmRegistryCrl | null } = {},
):
  | { ok: true; entry: WasmRegistryEntry }
  | { ok: false; code: WasmRegistryFailureCode; reason: string } {
  const indexCrl: WasmRegistryCrl = {
    registryId: index.registryId,
    indexVersion: index.version,
    issuedAt: index.issuedAt,
    revokedPlugins: index.revokedPlugins,
    revokedPublishers: index.revokedPublishers,
  };
  const preRev = isPluginRevoked(indexCrl, {
    pluginId,
    ...(options.version !== undefined ? { version: options.version } : {}),
  });
  if (preRev.revoked && preRev.code) {
    return { ok: false, code: preRev.code, reason: preRev.reason ?? "Plugin revoked." };
  }
  const extraPreRev = isPluginRevoked(options.extraCrl, {
    pluginId,
    ...(options.version !== undefined ? { version: options.version } : {}),
  });
  if (extraPreRev.revoked && extraPreRev.code) {
    return { ok: false, code: extraPreRev.code, reason: extraPreRev.reason ?? "Plugin revoked." };
  }

  const entry = index.plugins.find(
    (p) => p.pluginId === pluginId && (options.version === undefined || p.version === options.version),
  );
  if (!entry) {
    return {
      ok: false,
      code: "PLUGIN_NOT_FOUND",
      reason: `Plugin "${pluginId}${options.version ? `@${options.version}` : ""}" was not found in registry "${index.registryId}".`,
    };
  }

  const rev = isPluginRevoked(indexCrl, {
    pluginId: entry.pluginId,
    version: entry.version,
    publisherFingerprintSha256: entry.publisherFingerprintSha256,
  });
  if (rev.revoked && rev.code) {
    return { ok: false, code: rev.code, reason: rev.reason ?? "Plugin revoked." };
  }
  const extraRev = isPluginRevoked(options.extraCrl, {
    pluginId: entry.pluginId,
    version: entry.version,
    publisherFingerprintSha256: entry.publisherFingerprintSha256,
  });
  if (extraRev.revoked && extraRev.code) {
    return { ok: false, code: extraRev.code, reason: extraRev.reason ?? "Plugin revoked." };
  }

  return { ok: true, entry };
}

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

/** Verifies downloaded/loaded `.wasm` bytes against a registry entry's SHA-256, WASM Component header, and optional `"verified-proof-carrying"` WASI 0.3 proof bundle. */
export function verifyWasmComponentBytes(
  entry: WasmRegistryEntry,
  bytes: Uint8Array,
  options: VerifyWasmComponentProofOptions = {},
):
  | {
      ok: true;
      actualSha256: string;
      byteLength: number;
      trustTier: "community-publisher" | typeof PROOF_CARRYING_WASI_TRUST_TIER;
      proofCommitmentSha256?: string;
    }
  | { ok: false; code: WasmRegistryFailureCode; reason: string } {
  const inspected = inspectWasmBinary(bytes);
  if (!inspected.ok) {
    return { ok: false, code: "INVALID_WASM_BINARY", reason: inspected.reason };
  }
  if (inspected.format !== "component") {
    return {
      ok: false,
      code: "INVALID_WASM_BINARY",
      reason: `Refused plugin "${entry.pluginId}": expected a WebAssembly Component Model binary (got "${inspected.format}").`,
    };
  }
  const actualSha256 = computeSha256Hex(bytes);
  if (!constantTimeSha256Equal(actualSha256, entry.sha256)) {
    return {
      ok: false,
      code: "ARTIFACT_HASH_MISMATCH",
      reason: `SHA-256 mismatch for plugin "${entry.pluginId}" (expected ${entry.sha256}, got ${actualSha256}).`,
    };
  }

  const requiresPcc =
    options.requireProofCarrying === true || entry.trustTier === PROOF_CARRYING_WASI_TRUST_TIER;
  if (requiresPcc) {
    // Gate 1: Ed25519 publisher signature remains strictly mandatory.
    const sigCheck = verifyWasmRegistryEntrySignature(entry);
    if (!sigCheck.ok) {
      return sigCheck;
    }
    if (entry.wasiTarget !== "wasm32-wasip3") {
      return {
        ok: false,
        code: "PROOF_CARRYING_REQUIRES_WASI03",
        reason: `Registry plugin "${entry.pluginId}" requested verified-proof-carrying tier without wasm32-wasip3 target.`,
      };
    }
    const { publisherSignature: _sig, proofCarryingBundle: _bundle, ...entryCore } = entry;
    void _sig;
    void _bundle;
    const entryManifestSha = computeSha256Hex(canonicalizeJsonUtf8(entryCore));
    const pccRes = verifyProofCarryingWasiBundle({
      bundle: entry.proofCarryingBundle,
      wasmBytes: bytes,
      manifestSha256: entryManifestSha,
      expectedPluginId: entry.pluginId,
      expectedVersion: entry.version,
      trustedAuthorityPublicKeysPem: options.trustedProofAuthorityPublicKeysPem ?? [],
      ...(options.revokedProofCertIds ? { revokedCertIds: options.revokedProofCertIds } : {}),
      ...(options.revokedProofAuthorityFingerprints
        ? { revokedAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
        : {}),
      ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
      ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
      ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
    if (!pccRes.ok) {
      return { ok: false, code: pccRes.code, reason: pccRes.reason };
    }
    return {
      ok: true,
      actualSha256,
      byteLength: bytes.byteLength,
      trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
      proofCommitmentSha256: pccRes.proofCommitmentSha256,
    };
  }

  return {
    ok: true,
    actualSha256,
    byteLength: bytes.byteLength,
    trustTier: "community-publisher",
  };
}

/** Convenience helper computing the canonical manifest SHA-256 of a `WasmRegistryEntry` excluding `publisherSignature` and `proofCarryingBundle`. */
export function computeWasmRegistryEntryProofManifestSha256(
  entry: Omit<WasmRegistryEntryUnsigned, "proofCarryingBundle"> & {
    proofCarryingBundle?: ProofCarryingWasiBundle;
  },
): string {
  const { proofCarryingBundle: _bundle, ...core } = entry;
  void _bundle;
  return computeSha256Hex(canonicalizeJsonUtf8(core));
}

// ---------- Sealed TUF Anti-Rollback Floor (`wasm-registry-floor.enc`) ----------

const WasmRegistryFloorEntrySchema = z.object({
  registryId: z.string().regex(SAFE_KEY_ID_RE),
  version: z.number().int().min(1),
  lastIssuedAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});

const WasmRegistryFloorStateSchema = z.object({
  schemaVersion: z.literal(1),
  registries: z.record(z.string(), WasmRegistryFloorEntrySchema),
});

export type WasmRegistryFloorState = z.infer<typeof WasmRegistryFloorStateSchema>;

export interface WasmRegistryFloorStoreOptions {
  /** Unlocked `EncryptedStore` used to seal `wasm-registry-floor.enc` (zero plaintext in `dataDir`). */
  encryptedStore: EncryptedStore;
  nowMs?: () => number;
}

/**
 * Monotonic TUF anti-rollback floor persisted exclusively sealed inside
 * `wasm-registry-floor.enc` via `EncryptedStore` / `SealedDocument` (matching `UpdateFloorStore`).
 */
export class WasmRegistryFloorStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;

  constructor(options: WasmRegistryFloorStoreOptions) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "wasm-registry-floor.json"),
      this.enc,
      WASM_REGISTRY_FLOOR_SEALED_FILE,
    );
  }

  async load(): Promise<WasmRegistryFloorState | null> {
    let rawBytes: Buffer;
    try {
      rawBytes = await this.enc.readEncrypted(WASM_REGISTRY_FLOOR_SEALED_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw new Error(
        `Failed to unseal ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new Error(`Corrupt JSON inside sealed ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed).`);
    }

    const validated = WasmRegistryFloorStateSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid schema inside sealed ${WASM_REGISTRY_FLOOR_SEALED_FILE} (fail-closed): ${validated.error.message}`,
      );
    }
    return validated.data;
  }

  async getFloor(registryId: string): Promise<WasmRegistryFloorEntry | null> {
    const state = await this.load();
    return state?.registries[registryId] ?? null;
  }

  async advanceFloor(next: {
    registryId: string;
    version: number;
    issuedAt: string;
  }): Promise<WasmRegistryFloorEntry> {
    if (!SAFE_KEY_ID_RE.test(next.registryId)) {
      throw new Error("Registry floor registryId is invalid.");
    }
    if (!Number.isSafeInteger(next.version) || next.version < 1) {
      throw new Error("Registry floor version must be a positive integer.");
    }
    const nextIssuedMs = Date.parse(next.issuedAt);
    if (!Number.isFinite(nextIssuedMs)) {
      throw new Error("Registry floor issuedAt must be a valid ISO timestamp.");
    }

    const state: WasmRegistryFloorState = (await this.load()) ?? {
      schemaVersion: 1,
      registries: {},
    };
    const existing = state.registries[next.registryId];
    if (existing) {
      if (next.version < existing.version) {
        throw new Error(
          `Refused lowering sealed WASM registry floor version for "${next.registryId}" from ${existing.version} to ${next.version}.`,
        );
      }
      const existingIssuedMs = Date.parse(existing.lastIssuedAt);
      if (Number.isFinite(existingIssuedMs) && nextIssuedMs < existingIssuedMs) {
        throw new Error(
          `Refused lowering sealed WASM registry floor issuedAt for "${next.registryId}" from ${existing.lastIssuedAt} to ${next.issuedAt}.`,
        );
      }
    }

    const updated: WasmRegistryFloorEntry = {
      registryId: next.registryId,
      version: next.version,
      lastIssuedAt: next.issuedAt,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    state.registries[next.registryId] = updated;
    await this.doc.write(`${JSON.stringify(state, null, 2)}\n`);
    return updated;
  }

  async verifyAndRecordIndex(
    rawIndex: unknown,
    detachedSignatureBase64: string | null | undefined,
    options: Omit<VerifyWasmRegistryIndexOptions, "floorEntry"> & { recordFloor?: boolean } = {},
  ): Promise<VerifyWasmRegistryIndexResult & { floor?: WasmRegistryFloorEntry | null }> {
    const rawId =
      rawIndex && typeof rawIndex === "object" && !Array.isArray(rawIndex)
        ? (rawIndex as Record<string, unknown>)["registryId"]
        : undefined;
    const existingFloor = typeof rawId === "string" ? await this.getFloor(rawId) : null;
    const verified = verifyWasmRegistryIndex(rawIndex, detachedSignatureBase64, {
      ...options,
      floorEntry: existingFloor,
    });
    if (!verified.ok) {
      return { ...verified, floor: existingFloor };
    }
    if (options.recordFloor !== false) {
      const nextFloor = await this.advanceFloor({
        registryId: verified.index.registryId,
        version: verified.index.version,
        issuedAt: verified.index.issuedAt,
      });
      return { ...verified, floor: nextFloor };
    }
    return { ...verified, floor: existingFloor };
  }
}

// ---------- MCP03 Capability-Diff Lockfile (`WasmCapabilityLockfile`) ----------

export const WasmCapabilityLockEntrySchema = z.object({
  pluginId: z.string().regex(SAFE_PLUGIN_ID_RE),
  version: z.string().refine((v) => parseRuntimeSemver(v) !== null, "version must be valid SemVer"),
  sha256: z
    .string()
    .regex(SHA256_HEX_RE)
    .transform((v) => v.toLowerCase()),
  publisherFingerprintSha256: z
    .string()
    .regex(SHA256_HEX_RE)
    .transform((v) => v.toLowerCase()),
  permissions: z.array(z.enum(PLUGIN_PERMISSION_SCOPES)).max(16),
  allowedHosts: z.array(z.string().min(1).max(255)).max(32),
  tools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(32),
  approvedAt: z.string().max(64).optional(),
});

export type WasmCapabilityLockEntry = z.infer<typeof WasmCapabilityLockEntrySchema>;

const WasmCapabilityLockfileDataSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string(), WasmCapabilityLockEntrySchema),
});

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

function dedupeSortedStrings(items: readonly string[], normalize?: (s: string) => string): string[] {
  const out = new Set<string>();
  for (const item of items) {
    const val = normalize ? normalize(item) : item.trim();
    if (val) out.add(val);
  }
  return [...out].sort();
}

/** Converts a verified `WasmRegistryEntry` into a canonical `WasmCapabilityLockEntry`. */
export function capabilityLockEntryFromRegistryEntry(
  entry: WasmRegistryEntry,
  approvedAt?: string,
): WasmCapabilityLockEntry {
  return {
    pluginId: entry.pluginId,
    version: entry.version,
    sha256: entry.sha256.toLowerCase(),
    publisherFingerprintSha256: entry.publisherFingerprintSha256.toLowerCase(),
    permissions: [...new Set(entry.permissions)].sort() as PluginPermissionScope[],
    allowedHosts: dedupeSortedStrings(entry.allowedHosts, (h) => h.trim().toLowerCase()),
    tools: dedupeSortedStrings(entry.tools),
    ...(approvedAt !== undefined ? { approvedAt } : {}),
  };
}

/**
 * MCP03 capability-diff comparator between a locked plugin entry and a candidate update.
 * Flags ANY newly requested permission, host, tool, or publisher-key change with
 * `requiresExplicitReapproval: true` — blocking silent privilege escalation on updates.
 */
export function diffPluginCapabilities(
  locked: WasmCapabilityLockEntry,
  candidate: WasmCapabilityLockEntry,
): WasmCapabilityDiff {
  if (locked.pluginId !== candidate.pluginId) {
    throw new Error(
      `Cannot diff capabilities across different plugins ("${locked.pluginId}" vs "${candidate.pluginId}").`,
    );
  }

  const lockedPerms = new Set<PluginPermissionScope>(locked.permissions);
  const candPerms = new Set<PluginPermissionScope>(candidate.permissions);
  const addedPermissions = [...candPerms].filter((p) => !lockedPerms.has(p)).sort();
  const removedPermissions = [...lockedPerms].filter((p) => !candPerms.has(p)).sort();

  const lockedHosts = new Set(dedupeSortedStrings(locked.allowedHosts, (h) => h.trim().toLowerCase()));
  const candHosts = new Set(dedupeSortedStrings(candidate.allowedHosts, (h) => h.trim().toLowerCase()));
  const addedHosts = [...candHosts].filter((h) => !lockedHosts.has(h)).sort();
  const removedHosts = [...lockedHosts].filter((h) => !candHosts.has(h)).sort();

  const lockedTools = new Set(dedupeSortedStrings(locked.tools));
  const candTools = new Set(dedupeSortedStrings(candidate.tools));
  const addedTools = [...candTools].filter((t) => !lockedTools.has(t)).sort();
  const removedTools = [...lockedTools].filter((t) => !candTools.has(t)).sort();

  const publisherChanged = !constantTimeSha256Equal(
    locked.publisherFingerprintSha256,
    candidate.publisherFingerprintSha256,
  );
  const versionChanged = locked.version !== candidate.version;
  const sha256Changed = !constantTimeSha256Equal(locked.sha256, candidate.sha256);

  const reasons: string[] = [];
  if (addedPermissions.length > 0) {
    reasons.push(`Added permissions: ${addedPermissions.join(", ")}`);
  }
  if (addedHosts.length > 0) {
    reasons.push(`Added allowedHosts: ${addedHosts.join(", ")}`);
  }
  if (addedTools.length > 0) {
    reasons.push(`Added tools: ${addedTools.join(", ")}`);
  }
  if (publisherChanged) {
    reasons.push("Publisher Ed25519 key fingerprint changed");
  }

  return {
    pluginId: locked.pluginId,
    requiresExplicitReapproval:
      addedPermissions.length > 0 ||
      addedHosts.length > 0 ||
      addedTools.length > 0 ||
      publisherChanged,
    addedPermissions,
    removedPermissions,
    addedHosts,
    removedHosts,
    addedTools,
    removedTools,
    publisherChanged,
    versionChanged,
    sha256Changed,
    reasons,
  };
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

/**
 * MCP03 per-plugin capability lockfile locking `(pluginId, version, sha256,
 * publisherFingerprintSha256, permissions[], allowedHosts[], tools[])` with optional
 * sealed persistence inside `EncryptedStore` (`wasm-capability-lockfile.enc`, ZERO plaintext).
 */
export class WasmCapabilityLockfile {
  private readonly enc: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, WasmCapabilityLockEntry>();

  constructor(options: WasmCapabilityLockfileOptions = {}) {
    this.enc = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = this.enc
      ? new SealedDocument(
          join(this.enc.dataDir, "wasm-capability-lockfile.json"),
          this.enc,
          WASM_CAPABILITY_LOCKFILE_SEALED_FILE,
        )
      : null;
  }

  get(pluginId: string): WasmCapabilityLockEntry | undefined {
    return this.entries.get(pluginId);
  }

  has(pluginId: string): boolean {
    return this.entries.has(pluginId);
  }

  list(): WasmCapabilityLockEntry[] {
    return [...this.entries.values()];
  }

  async load(): Promise<void> {
    if (!this.enc) return;
    let rawBytes: Buffer;
    try {
      rawBytes = await this.enc.readEncrypted(WASM_CAPABILITY_LOCKFILE_SEALED_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.entries.clear();
        return;
      }
      throw new Error(
        `Failed to unseal ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new Error(
        `Corrupt JSON inside sealed ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed).`,
      );
    }
    const validated = WasmCapabilityLockfileDataSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid schema inside sealed ${WASM_CAPABILITY_LOCKFILE_SEALED_FILE} (fail-closed): ${validated.error.message}`,
      );
    }
    this.entries.clear();
    for (const [id, entry] of Object.entries(validated.data.entries)) {
      this.entries.set(id, entry);
    }
  }

  async save(): Promise<void> {
    if (!this.doc) return;
    const entriesObj: Record<string, WasmCapabilityLockEntry> = {};
    for (const [id, entry] of [...this.entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      entriesObj[id] = entry;
    }
    const payload = {
      schemaVersion: 1 as const,
      entries: entriesObj,
    };
    await this.doc.write(`${JSON.stringify(payload, null, 2)}\n`);
  }

  /** Evaluates a candidate against the current lock entry without mutating the lockfile. */
  evaluateCandidate(candidate: WasmCapabilityLockEntry): {
    locked: WasmCapabilityLockEntry | null;
    diff: WasmCapabilityDiff | null;
    requiresExplicitReapproval: boolean;
  } {
    const parsed = WasmCapabilityLockEntrySchema.parse(candidate);
    const locked = this.entries.get(parsed.pluginId) ?? null;
    if (!locked) {
      return { locked: null, diff: null, requiresExplicitReapproval: true };
    }
    const diff = diffPluginCapabilities(locked, parsed);
    return { locked, diff, requiresExplicitReapproval: diff.requiresExplicitReapproval };
  }

  /**
   * Locks an initial installation or applies a plugin update.
   * Refuses any update that adds permissions/hosts/tools or changes the publisher key unless
   * `explicitReapproval: true` is passed by an interactive user confirmation path.
   */
  async applyUpdate(
    candidate: WasmCapabilityLockEntry,
    options: { explicitReapproval?: boolean } = {},
  ): Promise<WasmCapabilityUpdateDecision> {
    const parsed = WasmCapabilityLockEntrySchema.parse(candidate);
    const normalized: WasmCapabilityLockEntry = {
      ...parsed,
      permissions: [...new Set(parsed.permissions)].sort() as PluginPermissionScope[],
      allowedHosts: dedupeSortedStrings(parsed.allowedHosts, (h) => h.trim().toLowerCase()),
      tools: dedupeSortedStrings(parsed.tools),
      approvedAt: parsed.approvedAt ?? new Date(this.nowMs()).toISOString(),
    };

    const existing = this.entries.get(normalized.pluginId);
    if (!existing) {
      this.entries.set(normalized.pluginId, normalized);
      await this.save();
      return { allowed: true, status: "installed-new", entry: normalized, diff: null };
    }

    const diff = diffPluginCapabilities(existing, normalized);
    if (diff.requiresExplicitReapproval && options.explicitReapproval !== true) {
      return {
        allowed: false,
        status: "reapproval-required",
        diff,
        reason: `Blocked silent privilege escalation for "${normalized.pluginId}": ${diff.reasons.join("; ")}.`,
      };
    }

    this.entries.set(normalized.pluginId, normalized);
    await this.save();
    return {
      allowed: true,
      status: diff.requiresExplicitReapproval ? "updated-reapproved" : "updated-no-escalation",
      entry: normalized,
      diff,
    };
  }

  async remove(pluginId: string): Promise<boolean> {
    const removed = this.entries.delete(pluginId);
    if (removed) await this.save();
    return removed;
  }
}

// ---------- Air-Gapped LAN HTTPS Catalog (Pre-Transmit TLS Pin + Strict Private/Tailscale IP) ----------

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

/**
 * Unwraps IPv4-mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:xxxx:yyyy`) so metadata/public IPv4
 * addresses can never sneak past IPv6 checks.
 */
function unwrapMappedIpv4(ip: string): string | null {
  const lower = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dotted?.[1] && isIP(dotted[1]) === 4) {
    return dotted[1];
  }
  const hexPair = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair?.[1] && hexPair[2]) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    if (Number.isInteger(hi) && Number.isInteger(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

/**
 * Strict private-LAN / Tailscale IP validator for Air-Gapped LAN Catalogs:
 * - PERMITS: RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), Tailscale CGNAT (`100.64/10`),
 *   Tailscale IPv6 ULA (`fd7a:115c:a1e0::/48`), RFC 4193 private IPv6 ULA (`fc00::/7`), and
 *   optionally loopback (`127.0.0.0/8`, `::1`).
 * - STRICTLY REJECTS: ALL public IPv4/IPv6 (zero SSRF), cloud metadata / link-local
 *   `169.254.0.0/16` (including `169.254.169.254` and `::ffff:169.254.169.254`), IPv6 link-local
 *   `fe80::/10`, multicast, `0.0.0.0`, `::`, and non-IP strings.
 */
export function isAllowedAirgappedLanIp(
  rawIp: string,
  options: { allowLoopback?: boolean } = {},
): boolean {
  const allowLoopback = options.allowLoopback ?? true;
  const clean = rawIp.trim().replace(/^\[|\]$/g, "");
  if (!clean || clean.includes("%")) return false;

  const mappedV4 = unwrapMappedIpv4(clean);
  if (mappedV4) {
    return isAllowedAirgappedLanIp(mappedV4, options);
  }

  const kind = isIP(clean);
  if (kind === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a = -1, b = -1] = parts;
    // Explicitly refuse 169.254.0.0/16 cloud metadata / link-local, 0.0.0.0/8, multicast, public.
    if (a === 169 && b === 254) return false;
    if (a === 127) return allowLoopback;
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      isTailscaleCgnatIpv4(clean)
    );
  }

  if (kind === 6) {
    const lower = clean.toLowerCase();
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") {
      return allowLoopback;
    }
    // `isWireGuardPrivateIp` allows `::1` and RFC 4193 `fc00::/7` (incl. Tailscale `fd7a:115c:a1e0::/48`)
    // and rejects `fe80::/10` link-local, multicast, and all global public IPv6.
    return isTailscaleIpv6(lower) || isWireGuardPrivateIp(lower);
  }

  return false;
}

function canonicalIpKey(ip: string): string | null {
  const clean = ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = unwrapMappedIpv4(clean);
  const effective = mapped ?? clean;
  const kind = isIP(effective);
  if (kind === 4) return effective;
  if (kind === 6) {
    const groups = parseIpv6Groups(effective);
    return groups ? groups.map((g) => g.toString(16).padStart(4, "0")).join(":") : effective;
  }
  return null;
}

/**
 * Validates and resolves an Air-Gapped LAN / Tailscale HTTPS catalog base URL with mandatory
 * 64-hex DER SHA-256 cert pinning and TOCTOU-free pinned DNS `lookup`.
 */
export async function resolveAirgappedLanTarget(
  config: AirgappedHttpsCatalogConfig,
): Promise<ResolvedAirgappedLanTarget> {
  const rawUrl = typeof config.baseUrl === "string" ? config.baseUrl.trim() : "";
  if (!rawUrl || rawUrl.length > 2048 || hasControlChars(rawUrl) || rawUrl.includes("\\")) {
    throw new Error("Refused air-gapped catalog: invalid or empty baseUrl.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Refused air-gapped catalog: malformed baseUrl.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `Refused air-gapped catalog "${rawUrl}": strictly requires https:// (plaintext ${parsed.protocol} is forbidden).`,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      "Refused air-gapped catalog: baseUrl must not include credentials, query string, or fragment.",
    );
  }
  if (parsed.pathname.includes("..") || /%2e/i.test(rawUrl)) {
    throw new Error("Refused air-gapped catalog: path traversal is forbidden in baseUrl.");
  }

  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Refused air-gapped catalog: invalid port ${port}.`);
  }

  const normalizedPin = normalizeCertFingerprintSha256(config.expectedCertSha256);
  if (!normalizedPin) {
    throw new Error(
      "Refused air-gapped catalog: a valid 64-hex DER SHA-256 TLS certificate pin is strictly required.",
    );
  }

  const allowLoopback = config.allowLoopback ?? true;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) {
    throw new Error("Refused air-gapped catalog: empty hostname.");
  }

  const isMagicDns = isTailscaleMagicDnsHost(host);
  const literalFamily = isIP(host);
  const verifiedAddresses: LookupAddress[] = [];
  const seenKeys = new Set<string>();

  if (literalFamily === 4 || literalFamily === 6) {
    if (!isAllowedAirgappedLanIp(host, { allowLoopback })) {
      throw new Error(
        `Refused air-gapped catalog host "${host}": public, metadata (169.254.0.0/16), or non-LAN IPs are strictly forbidden.`,
      );
    }
    verifiedAddresses.push({ address: host, family: literalFamily });
  } else {
    const lookupImpl: AirgappedLookupAllFn =
      config.lookupAll ??
      (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
    const rawRecords = await lookupImpl(host);
    if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
      throw new Error(`Refused air-gapped catalog "${host}": DNS returned no addresses.`);
    }
    for (const entry of rawRecords) {
      const addr = (typeof entry === "string" ? entry : entry?.address ?? "")
        .trim()
        .replace(/^\[|\]$/g, "");
      const detectedFamily = isIP(addr);
      const ipAllowed = isMagicDns
        ? isStrictTailscaleIp(addr)
        : isAllowedAirgappedLanIp(addr, { allowLoopback });
      if ((detectedFamily !== 4 && detectedFamily !== 6) || !ipAllowed) {
        throw new Error(
          `Refused air-gapped catalog "${host}": resolved to disallowed address "${addr || "unknown"}" (public/metadata/non-LAN IPs are blocked).`,
        );
      }
      const key = canonicalIpKey(addr);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      verifiedAddresses.push({ address: addr, family: detectedFamily });
    }
    if (verifiedAddresses.length === 0) {
      throw new Error(`Refused air-gapped catalog "${host}": no valid private LAN/Tailscale addresses.`);
    }
  }

  const primaryAddress = verifiedAddresses[0]?.address;
  if (!primaryAddress) {
    throw new Error(`Refused air-gapped catalog "${host}": no verified address.`);
  }

  const pinnedLookup: LookupFunction = (
    requestedHost: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const cleanReq = requestedHost.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (cleanReq !== host) {
      const err = Object.assign(
        new Error(`Pinned LAN catalog lookup refused mismatched hostname "${requestedHost}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    const reqFamily = options?.family;
    const candidates =
      reqFamily === 4 || reqFamily === 6
        ? verifiedAddresses.filter((entry) => entry.family === reqFamily)
        : verifiedAddresses;
    if (candidates.length === 0) {
      const err = Object.assign(
        new Error(`Pinned LAN catalog lookup found no IPv${String(reqFamily)} address for "${host}".`),
        { code: "ENOTFOUND" },
      ) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    if (options?.all) {
      queueMicrotask(() =>
        callback(
          null,
          candidates.map((e) => ({ address: e.address, family: e.family })),
        ),
      );
      return;
    }
    const chosen = candidates[0];
    if (!chosen) {
      const err = Object.assign(new Error(`No pinned address for "${host}".`), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      queueMicrotask(() => callback(err, ""));
      return;
    }
    queueMicrotask(() => callback(null, chosen.address, chosen.family));
  };

  let basePathEnd = parsed.pathname.length;
  while (basePathEnd > 0 && parsed.pathname.charCodeAt(basePathEnd - 1) === 47) {
    basePathEnd -= 1;
  }
  const basePath = parsed.pathname.slice(0, basePathEnd);
  const hostForUrl = isIP(host) === 6 ? `[${host}]` : host;
  return {
    normalizedBaseUrl: `https://${hostForUrl}:${port}${basePath}`,
    host,
    port,
    basePath,
    certFingerprintSha256: normalizedPin,
    addresses: Object.freeze(verifiedAddresses.map((e) => ({ ...e }))),
    primaryAddress,
    ...(literalFamily === 0 ? { servername: host } : {}),
    lookup: pinnedLookup,
  };
}

export interface PinnedLanHttpsResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  remoteAddress: string;
  certSha256: string;
}

/**
 * Fetches a single resource over pre-transmit 64-hex DER SHA-256 pinned HTTPS from a validated
 * private-LAN / Tailscale catalog. Holds `req.end()` until `secureConnect` verifies BOTH peer IP
 * AND leaf TLS certificate SHA-256 via `timingSafeEqual` (**0 HTTP bytes flushed to a MITM**).
 * Never follows redirects.
 */
export async function fetchPinnedLanHttpsResource(
  config: AirgappedHttpsCatalogConfig,
  relativeResourcePath: string,
  options: { maxBytes: number } = { maxBytes: MAX_WASM_REGISTRY_INDEX_BYTES },
): Promise<PinnedLanHttpsResponse> {
  const cleanRel = relativeResourcePath.trim().replace(/^\/+/, "");
  if (
    !cleanRel ||
    hasControlChars(cleanRel) ||
    cleanRel.includes("..") ||
    cleanRel.includes("\\") ||
    /%2e/i.test(cleanRel)
  ) {
    throw new Error(`Refused unsafe air-gapped catalog resource path "${relativeResourcePath}".`);
  }

  const resolved = await resolveAirgappedLanTarget(config);
  const allowLoopback = config.allowLoopback ?? true;
  const expectedPinBuf = Buffer.from(resolved.certFingerprintSha256, "hex");
  const pinnedIpKeys = new Set<string>(
    resolved.addresses
      .map((entry) => canonicalIpKey(entry.address))
      .filter((k): k is string => k !== null),
  );
  const reqPath = `${resolved.basePath}/${cleanRel}`.replace(/\/{2,}/g, "/");
  const timeoutMs = config.timeoutMs ?? DEFAULT_AIRGAPPED_HTTPS_TIMEOUT_MS;
  const maxBytes = Math.max(1024, options.maxBytes);

  return new Promise<PinnedLanHttpsResponse>((resolveReq, rejectReq) => {
    let settled = false;
    let requestSent = false;
    let verifiedRemoteAddress = resolved.primaryAddress;
    let verifiedCertSha256 = resolved.certFingerprintSha256;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectReq(err);
    };
    const succeed = (resp: PinnedLanHttpsResponse): void => {
      if (settled) return;
      settled = true;
      resolveReq(resp);
    };

    const customCreateConnection = config.createConnection;
    const req = httpsRequest(
      {
        hostname: resolved.host,
        port: resolved.port,
        path: reqPath,
        method: "GET",
        ...(config.caCertPem ? { ca: config.caCertPem } : {}),
        ...(config.clientCertPem ? { cert: config.clientCertPem } : {}),
        ...(config.clientKeyPem ? { key: config.clientKeyPem } : {}),
        rejectUnauthorized: Boolean(config.caCertPem),
        ...(config.caCertPem
          ? {
              checkServerIdentity: (_hostname, cert) => {
                if (!cert.raw || cert.raw.length === 0) {
                  return new Error("Air-gapped catalog server presented no TLS certificate.");
                }
                const actual = createHash("sha256").update(cert.raw).digest();
                if (actual.length !== expectedPinBuf.length || !timingSafeEqual(actual, expectedPinBuf)) {
                  return new Error(
                    `Air-gapped catalog TLS certificate pin mismatch for "${resolved.host}:${resolved.port}".`,
                  );
                }
                return undefined;
              },
            }
          : {}),
        timeout: timeoutMs,
        lookup: resolved.lookup,
        ...(resolved.servername ? { servername: resolved.servername } : {}),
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
        headers: {
          Accept: "application/octet-stream, application/json, text/plain",
        },
      },
      (res: IncomingMessage) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          const err = new Error(
            `Refused HTTP redirect (${statusCode}) from air-gapped catalog "${resolved.host}:${resolved.port}".`,
          );
          req.destroy(err);
          fail(err);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) {
            const err = new Error(
              `Air-gapped catalog response exceeded ${maxBytes} byte cap for "${cleanRel}".`,
            );
            req.destroy(err);
            fail(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          succeed({
            statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            remoteAddress: verifiedRemoteAddress,
            certSha256: verifiedCertSha256,
          });
        });
      },
    );

    const verifyAndSend = (tlsSocket: TLSSocket): void => {
      if (settled || requestSent) return;
      const remoteAddress = tlsSocket.remoteAddress ?? "";
      if (!customCreateConnection) {
        const key = canonicalIpKey(remoteAddress);
        if (
          !remoteAddress ||
          !isAllowedAirgappedLanIp(remoteAddress, { allowLoopback }) ||
          !key ||
          !pinnedIpKeys.has(key)
        ) {
          const err = new Error(
            `Refused air-gapped catalog "${resolved.host}": connected to unpinned/disallowed IP "${remoteAddress || "unknown"}".`,
          );
          tlsSocket.destroy(err);
          req.destroy(err);
          fail(err);
          return;
        }
        verifiedRemoteAddress = remoteAddress;
      } else if (remoteAddress) {
        verifiedRemoteAddress = remoteAddress;
      }

      const cert = tlsSocket.getPeerCertificate(false);
      const raw = cert?.raw;
      if (!raw || !Buffer.isBuffer(raw) || raw.byteLength === 0) {
        const err = new Error(
          `Air-gapped catalog "${resolved.host}:${resolved.port}" presented no TLS certificate.`,
        );
        tlsSocket.destroy(err);
        req.destroy(err);
        fail(err);
        return;
      }
      const actualPin = createHash("sha256").update(raw).digest();
      if (actualPin.length !== expectedPinBuf.length || !timingSafeEqual(actualPin, expectedPinBuf)) {
        const err = new Error(
          `TLS certificate fingerprint mismatch for air-gapped catalog "${resolved.host}:${resolved.port}" (0 HTTP bytes sent).`,
        );
        tlsSocket.destroy(err);
        req.destroy(err);
        fail(err);
        return;
      }

      verifiedCertSha256 = actualPin.toString("hex").toUpperCase();
      requestSent = true;
      // Flush HTTP request line & headers ONLY after pre-transmit IP + DER SHA-256 pin pass!
      req.end();
    };

    const attachSocket = (socket: Socket): void => {
      const tlsSocket = socket as TLSSocket;
      if (tlsSocket.encrypted && tlsSocket.getPeerCertificate(false).raw?.length) {
        verifyAndSend(tlsSocket);
      } else {
        tlsSocket.once("secureConnect", () => verifyAndSend(tlsSocket));
      }
    };

    if (req.socket) {
      attachSocket(req.socket);
    } else {
      req.once("socket", attachSocket);
    }

    req.on("timeout", () => {
      const err = new Error(
        `Air-gapped catalog request to "${resolved.host}:${resolved.port}" timed out after ${timeoutMs} ms.`,
      );
      req.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err));
  });
}

export interface FetchAirgappedCatalogOptions extends VerifyWasmRegistryIndexOptions {
  /** Optional sealed rollback floor store; when given, verifies against and advances floor. */
  floorStore?: WasmRegistryFloorStore;
  recordFloor?: boolean;
}

/**
 * Fetches `registry-index.json` + `registry-index.json.sig` from a private-LAN / pinned-Tailscale
 * HTTPS catalog and verifies Ed25519 signature, TUF freshness, rollback floor, WASM-only rules,
 * publisher signatures, and CRL.
 */
export async function fetchAirgappedHttpsCatalog(
  config: AirgappedHttpsCatalogConfig,
  options: FetchAirgappedCatalogOptions = {},
): Promise<VerifyWasmRegistryIndexResult & { certSha256?: string }> {
  const [indexResp, sigResp] = await Promise.all([
    fetchPinnedLanHttpsResource(config, WASM_REGISTRY_INDEX_FILE, {
      maxBytes: MAX_WASM_REGISTRY_INDEX_BYTES,
    }),
    fetchPinnedLanHttpsResource(config, WASM_REGISTRY_SIG_FILE, {
      maxBytes: MAX_WASM_REGISTRY_SIG_BYTES,
    }),
  ]);
  if (indexResp.statusCode < 200 || indexResp.statusCode >= 300) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Air-gapped catalog returned HTTP ${indexResp.statusCode} for ${WASM_REGISTRY_INDEX_FILE}.`,
    };
  }
  if (sigResp.statusCode < 200 || sigResp.statusCode >= 300) {
    return {
      ok: false,
      code: "MISSING_SIGNATURE",
      reason: `Air-gapped catalog returned HTTP ${sigResp.statusCode} for ${WASM_REGISTRY_SIG_FILE}.`,
    };
  }

  let parsedIndex: unknown;
  try {
    parsedIndex = JSON.parse(indexResp.body.toString("utf8"));
  } catch {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Malformed JSON in ${WASM_REGISTRY_INDEX_FILE}.`,
    };
  }
  const sigText = sigResp.body.toString("utf8").trim();
  const verified = options.floorStore
    ? await options.floorStore.verifyAndRecordIndex(parsedIndex, sigText, options)
    : verifyWasmRegistryIndex(parsedIndex, sigText, options);

  return { ...verified, certSha256: indexResp.certSha256 };
}

/**
 * Downloads a verified `.wasm` component blob from a private-LAN / pinned-Tailscale HTTPS catalog,
 * enforcing CRL, 64-hex SHA-256 digest match, and WebAssembly Component Model binary header check.
 */
export async function fetchAirgappedHttpsWasmBlob(
  config: AirgappedHttpsCatalogConfig,
  index: WasmRegistryIndex,
  pluginId: string,
  options: { version?: string; extraCrl?: WasmRegistryCrl | null } = {},
): Promise<
  | { ok: true; entry: WasmRegistryEntry; bytes: Buffer; sha256: string; certSha256: string }
  | { ok: false; code: WasmRegistryFailureCode; reason: string }
> {
  const resolved = resolveRegistryPlugin(index, pluginId, options);
  if (!resolved.ok) return resolved;

  const resp = await fetchPinnedLanHttpsResource(config, resolved.entry.componentPath, {
    maxBytes: resolved.entry.sizeBytes ?? MAX_WASM_REGISTRY_COMPONENT_BYTES,
  });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    return {
      ok: false,
      code: "PLUGIN_NOT_FOUND",
      reason: `Air-gapped catalog returned HTTP ${resp.statusCode} for "${resolved.entry.componentPath}".`,
    };
  }
  const checked = verifyWasmComponentBytes(resolved.entry, resp.body);
  if (!checked.ok) return checked;
  return {
    ok: true,
    entry: resolved.entry,
    bytes: resp.body,
    sha256: checked.actualSha256,
    certSha256: resp.certSha256,
  };
}

// ---------- Offline Local Directory Mirror (`airgappedDir`) ----------

export class AirgappedDirRefusedError extends Error {
  readonly code = "AIRGAPPED_DIR_REFUSED" as const;

  constructor(message: string) {
    super(message);
    this.name = "AirgappedDirRefusedError";
  }
}

/**
 * Validates that an offline mirror directory `airgappedDir` is strictly OUTSIDE sealed `dataDir`,
 * is not a network/UNC path, and contains ZERO symlink ancestors (`isInsideDataDir` + symlink
 * ancestor walk).
 */
export async function assertSafeAirgappedDir(
  rawAirgappedDir: string,
  sealedDataDir?: string,
): Promise<string> {
  const trimmed = typeof rawAirgappedDir === "string" ? rawAirgappedDir.trim() : "";
  if (!trimmed || trimmed.includes("\0") || hasControlChars(trimmed)) {
    throw new AirgappedDirRefusedError("airgappedDir path is empty or contains invalid characters.");
  }
  if (isNetworkPath(trimmed) || /^(?:\\\\|\/\/)[^\\/\s]/.test(trimmed)) {
    throw new AirgappedDirRefusedError("Refused network/UNC path for offline airgappedDir.");
  }

  const resolvedDir = resolve(trimmed);
  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());

  if (await isInsideDataDir(resolvedDir, effectiveDataDir)) {
    throw new AirgappedDirRefusedError(
      "Refused offline airgappedDir located inside Astra's sealed dataDir.",
    );
  }

  // Symlink ancestor walk from target up to filesystem root (prevents symlink escapes into dataDir).
  let cur = resolvedDir;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info?.isSymbolicLink()) {
      const isDarwinSystemRoot =
        process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
      if (!isDarwinSystemRoot) {
        throw new AirgappedDirRefusedError(
          `Refused symlink target or symlink ancestor directory for airgappedDir ("${cur}").`,
        );
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const dirStat = await stat(resolvedDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new AirgappedDirRefusedError(`airgappedDir does not exist or is not a directory: "${resolvedDir}".`);
  }

  return resolvedDir;
}

/**
 * Reads a file inside `airgappedDir` strictly without following symlinks on ANY intermediate
 * component or the leaf file (`lstat` walk + `openNoFollow` + regular-file & size check).
 */
async function readRegularFileInsideAirgappedDir(
  safeRootDir: string,
  relativePath: string,
  maxBytes: number,
  sealedDataDir?: string,
): Promise<Buffer> {
  const cleanRel = relativePath.trim().replace(/^\/+/, "");
  if (
    !cleanRel ||
    cleanRel.includes("\0") ||
    cleanRel.includes("\\") ||
    hasControlChars(cleanRel) ||
    isAbsolute(cleanRel)
  ) {
    throw new AirgappedDirRefusedError(`Refused unsafe relative path "${relativePath}" inside airgappedDir.`);
  }
  const parts = cleanRel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new AirgappedDirRefusedError(`Refused path traversal "${relativePath}" inside airgappedDir.`);
  }

  // Walk every segment below `safeRootDir` ensuring zero symlinks along the subpath.
  let current = safeRootDir;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    current = join(current, seg);
    const relCheck = relative(safeRootDir, current);
    if (relCheck.startsWith(`..${sep}`) || relCheck === ".." || isAbsolute(relCheck)) {
      throw new AirgappedDirRefusedError(`Resolved path "${relativePath}" escaped airgappedDir.`);
    }
    const segInfo = await lstat(current).catch(() => null);
    if (segInfo?.isSymbolicLink()) {
      throw new AirgappedDirRefusedError(
        `Refused symlink component "${relativePath}" inside offline airgappedDir.`,
      );
    }
    if (i < parts.length - 1 && segInfo && !segInfo.isDirectory()) {
      throw new AirgappedDirRefusedError(
        `Invalid non-directory ancestor in airgappedDir path "${relativePath}".`,
      );
    }
  }

  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());
  if (await isInsideDataDir(current, effectiveDataDir)) {
    throw new AirgappedDirRefusedError(
      `Refused airgappedDir file resolving inside sealed dataDir ("${relativePath}").`,
    );
  }

  let fh: FileHandle | null = null;
  try {
    fh = await openNoFollow(current, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new AirgappedDirRefusedError(
        `Refused non-regular file "${relativePath}" in offline airgappedDir.`,
      );
    }
    if (st.size > maxBytes) {
      throw new AirgappedDirRefusedError(
        `Offline airgappedDir file "${relativePath}" (${st.size} bytes) exceeds ${maxBytes} byte cap.`,
      );
    }
    return await fh.readFile();
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export interface LoadAirgappedDirCatalogOptions extends FetchAirgappedCatalogOptions {
  /** Sealed `dataDir` boundary that `airgappedDir` must never point into or symlink into. */
  dataDir?: string;
}

/**
 * Loads and cryptographically verifies `registry-index.json` + `registry-index.json.sig` from an
 * offline local mirror directory (`airgappedDir`), enforcing `isInsideDataDir` + symlink ancestor
 * walk + `openNoFollow`, Ed25519 signature, TUF freshness, rollback floor, and CRL.
 */
export async function loadAirgappedDirCatalog(
  airgappedDir: string,
  options: LoadAirgappedDirCatalogOptions = {},
): Promise<VerifyWasmRegistryIndexResult & { airgappedDir?: string }> {
  const safeDir = await assertSafeAirgappedDir(airgappedDir, options.dataDir);
  const indexBytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    WASM_REGISTRY_INDEX_FILE,
    MAX_WASM_REGISTRY_INDEX_BYTES,
    options.dataDir,
  );
  const sigBytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    WASM_REGISTRY_SIG_FILE,
    MAX_WASM_REGISTRY_SIG_BYTES,
    options.dataDir,
  );

  let parsedIndex: unknown;
  try {
    parsedIndex = JSON.parse(indexBytes.toString("utf8"));
  } catch {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `Malformed JSON in offline ${WASM_REGISTRY_INDEX_FILE}.`,
      airgappedDir: safeDir,
    };
  }

  const sigText = sigBytes.toString("utf8").trim();
  const verified = options.floorStore
    ? await options.floorStore.verifyAndRecordIndex(parsedIndex, sigText, options)
    : verifyWasmRegistryIndex(parsedIndex, sigText, options);

  return { ...verified, airgappedDir: safeDir };
}

/**
 * Reads and verifies a `.wasm` component binary from an offline local directory mirror
 * (`airgappedDir`) using `isInsideDataDir` + symlink ancestor walk + `openNoFollow` + CRL +
 * SHA-256 digest + WebAssembly Component Model header verification.
 */
export async function readAirgappedDirWasmBlob(
  airgappedDir: string,
  index: WasmRegistryIndex,
  pluginId: string,
  options: { version?: string; extraCrl?: WasmRegistryCrl | null; dataDir?: string } = {},
): Promise<
  | { ok: true; entry: WasmRegistryEntry; bytes: Buffer; sha256: string }
  | { ok: false; code: WasmRegistryFailureCode; reason: string }
> {
  const safeDir = await assertSafeAirgappedDir(airgappedDir, options.dataDir);
  const resolved = resolveRegistryPlugin(index, pluginId, options);
  if (!resolved.ok) return resolved;

  const bytes = await readRegularFileInsideAirgappedDir(
    safeDir,
    resolved.entry.componentPath,
    resolved.entry.sizeBytes ?? MAX_WASM_REGISTRY_COMPONENT_BYTES,
    options.dataDir,
  );
  const checked = verifyWasmComponentBytes(resolved.entry, bytes);
  if (!checked.ok) return checked;
  return {
    ok: true,
    entry: resolved.entry,
    bytes,
    sha256: checked.actualSha256,
  };
}
