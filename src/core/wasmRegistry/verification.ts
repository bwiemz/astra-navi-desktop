import { sign, verify } from "node:crypto";
import { validateAndFingerprintEd25519PublicKey } from "../pluginSigning.ts";
import { DEFAULT_TRUSTED_PLUGIN_KEYS_PEM } from "../pluginWasmMeta.ts";
import { PROOF_CARRYING_WASI_TRUST_TIER } from "../proofCarryingWasi.ts";
import { constantTimeSha256Equal } from "../signedRuntimeManifest.ts";
import {
  DEFAULT_WASM_REGISTRY_CLOCK_SKEW_MS,
  FORBIDDEN_PREOPEN_FIELDS,
  MAX_WASM_REGISTRY_LIFETIME_DAYS,
  MAX_WASM_REGISTRY_LIFETIME_MS,
  RAW_DIR_FLAG_RE,
  SHA256_HEX_RE,
  WASM_REGISTRY_ENTRY_CONTEXT,
  WASM_REGISTRY_INDEX_CONTEXT,
} from "./constants.ts";
import {
  canonicalizeJsonUtf8,
  WasmRegistryEntryUnsignedSchema,
  WasmRegistryIndexSchema,
  type WasmRegistryEntry,
  type WasmRegistryEntryUnsigned,
  type WasmRegistryIndex,
} from "./schemas.ts";
import type {
  RevocationCheckResult,
  VerifyWasmRegistryIndexOptions,
  VerifyWasmRegistryIndexResult,
  WasmRegistryCrl,
  WasmRegistryFailureCode,
} from "./types.ts";

/**
 * Cryptographic signing, raw entry pre-inspection, CRL evaluation, index verification,
 * and plugin resolution for `wasmRegistry`.
 */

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
