import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { z } from "zod";
import {
  verifyPluginEnvelopeConfinement,
  type PluginVerificationEnvelope,
} from "./formalPolicySeam.ts";
import {
  canonicalJsonBytes,
  getPluginRuntime,
  getPluginWasiTarget,
  PluginManifestSchema,
  verifyPluginBundle,
  verifyThirdPartyPlugin,
  type PluginManifest,
} from "./pluginSdk.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  inspectWasmBinary,
} from "./pluginWasmMeta.ts";
import type { PolicyContext } from "./permissions.ts";
import { computeSha256Hex, constantTimeSha256Equal } from "./signedRuntimeManifest.ts";

/**
 * Phase v5.4 Track 1 — `verified-proof-carrying` WASI 0.3 Trust Tier (`src/core/proofCarryingWasi.ts`).
 *
 * Strictly additive trust tier layered ON TOP OF Ed25519 plugin bundle signing and
 * `PluginVerificationEnvelopeSchema` — NEVER weakens `verifyPluginBundle`,
 * `BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM`, or `CommunityPublisherKeyring`.
 *
 * Cryptographically binds:
 * - Exact WASI 0.3 Component Model binary `wasmSha256` (validated via `inspectWasmBinary` + `timingSafeEqual`)
 * - Exact plugin manifest `manifestSha256` (`timingSafeEqual`)
 * - Formal verification proof digest from **`Verus`** or **`Dafny`** (`arXiv:2509.22908`,
 *   `proofTool: "verus" | "dafny"`, `proofArtifactSha256`, `verifiedProperties[]`)
 * - Temporal protocol model-checking proof digest from **`Quint`** (`quintSpecSha256`,
 *   `quintTraceDigestSha256`, `checkedInvariants[]`)
 * - Ed25519 proof-authority signature with strict ISO-8601 timestamp validation (rejecting `NaN`,
 *   malformed dates, expired certs, future-issued certs beyond skew) and revocation list enforcement.
 */

export const PROOF_CARRYING_WASI_TRUST_TIER = "verified-proof-carrying" as const;
export const PROOF_CARRYING_WASI_SIGNING_CONTEXT =
  "astra-navi proof-carrying wasi 0.3 bundle v1\n" as const;
export const PROOF_CARRYING_FORMAL_TOOLS = ["verus", "dafny"] as const;
export type ProofCarryingFormalTool = (typeof PROOF_CARRYING_FORMAL_TOOLS)[number];

export const DEFAULT_PROOF_CERT_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_PROOF_CERT_LIFETIME_DAYS = 365 as const;
export const MAX_PROOF_CERT_LIFETIME_MS = MAX_PROOF_CERT_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STRICT_ISO8601_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const STRICT_SPKI_PUBLIC_PEM_RE =
  /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PUBLIC KEY-----$/;
const PRIVATE_KEY_MARKER_RE = /PRIVATE\s+KEY/i;
const ED25519_SPKI_DER_BYTES = 44;

export const ProofCarryingFormalProofSchema = z
  .object({
    proofTool: z.enum(PROOF_CARRYING_FORMAL_TOOLS),
    toolVersion: z.string().trim().min(1).max(64),
    proofArtifactSha256: z
      .string()
      .regex(SHA256_HEX_RE, "proofArtifactSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    verifiedProperties: z.array(z.string().trim().min(1).max(160)).min(1).max(64),
  })
  .strict();
export type ProofCarryingFormalProof = z.infer<typeof ProofCarryingFormalProofSchema>;

export const ProofCarryingQuintProofSchema = z
  .object({
    quintVersion: z.string().trim().min(1).max(64),
    quintSpecSha256: z
      .string()
      .regex(SHA256_HEX_RE, "quintSpecSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    quintTraceDigestSha256: z
      .string()
      .regex(SHA256_HEX_RE, "quintTraceDigestSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    checkedInvariants: z.array(z.string().trim().min(1).max(160)).min(1).max(64),
  })
  .strict();
export type ProofCarryingQuintProof = z.infer<typeof ProofCarryingQuintProofSchema>;

export const ProofCarryingAuthorityCertSchema = z
  .object({
    certId: z.string().regex(SAFE_ID_RE, "Invalid proof certificate ID"),
    authorityKeyId: z.string().regex(SAFE_ID_RE, "Invalid proof authority key ID"),
    authorityFingerprintSha256: z
      .string()
      .regex(SHA256_HEX_RE, "authorityFingerprintSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    issuedAt: z.string().min(1).max(64),
    expiresAt: z.string().min(1).max(64),
  })
  .strict();
export type ProofCarryingAuthorityCert = z.infer<typeof ProofCarryingAuthorityCertSchema>;

export const ProofCarryingWasiBundleUnsignedSchema = z
  .object({
    schemaVersion: z.literal(1),
    trustTier: z.literal(PROOF_CARRYING_WASI_TRUST_TIER),
    wasiTarget: z.enum(["wasi-0.3", "wasm32-wasip3"]),
    pluginId: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
    version: z.string().trim().min(1).max(64),
    wasmSha256: z
      .string()
      .regex(SHA256_HEX_RE, "wasmSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    manifestSha256: z
      .string()
      .regex(SHA256_HEX_RE, "manifestSha256 must be a 64-hex SHA-256 digest")
      .transform((v) => v.toLowerCase()),
    formalProof: ProofCarryingFormalProofSchema,
    quintProof: ProofCarryingQuintProofSchema,
    certificate: ProofCarryingAuthorityCertSchema,
  })
  .strict();
export type ProofCarryingWasiBundleUnsigned = z.infer<
  typeof ProofCarryingWasiBundleUnsignedSchema
>;

export const ProofCarryingWasiBundleSchema = ProofCarryingWasiBundleUnsignedSchema.extend({
  authoritySignatureBase64: z.string().min(16).max(512),
}).strict();
export type ProofCarryingWasiBundle = z.infer<typeof ProofCarryingWasiBundleSchema>;

export type ProofCarryingWasiFailureCode =
  | "PROOF_CARRYING_MISSING_BUNDLE"
  | "PROOF_CARRYING_INVALID_BUNDLE"
  | "PROOF_CARRYING_REQUIRES_WASI03"
  | "PROOF_CARRYING_NO_TRUSTED_AUTHORITIES"
  | "PROOF_CARRYING_INVALID_AUTHORITY_KEY"
  | "PROOF_CARRYING_INVALID_TIMESTAMP"
  | "PROOF_CARRYING_CERT_EXPIRED"
  | "PROOF_CARRYING_CERT_NOT_YET_VALID"
  | "PROOF_CARRYING_CERT_LIFETIME_EXCEEDED"
  | "PROOF_CARRYING_CERT_REVOKED"
  | "PROOF_CARRYING_WASM_INVALID"
  | "PROOF_CARRYING_WASM_MISMATCH"
  | "PROOF_CARRYING_MANIFEST_MISMATCH"
  | "PROOF_CARRYING_FORMAL_PROOF_MISMATCH"
  | "PROOF_CARRYING_QUINT_PROOF_MISMATCH"
  | "PROOF_CARRYING_ENVELOPE_MISMATCH"
  | "PROOF_CARRYING_AUTHORITY_SIGNATURE_FAILED"
  | "PROOF_CARRYING_PLUGIN_SIGNATURE_MISSING"
  | "PROOF_CARRYING_PLUGIN_SIGNATURE_FAILED";

export type VerifyProofCarryingWasiBundleResult =
  | {
      readonly ok: true;
      readonly trustTier: typeof PROOF_CARRYING_WASI_TRUST_TIER;
      readonly bundle: ProofCarryingWasiBundle;
      readonly proofCommitmentSha256: string;
      readonly matchedAuthorityFingerprintSha256: string;
      readonly formalTool: ProofCarryingFormalTool;
      readonly verifiedPropertiesCount: number;
      readonly checkedInvariantsCount: number;
    }
  | {
      readonly ok: false;
      readonly code: ProofCarryingWasiFailureCode;
      readonly reason: string;
    };

export interface ProofAuthorityKeyPair {
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly fingerprintSha256: string;
}

/** Validates an Ed25519 SPKI public key PEM strictly (rejecting private/RSA/EC/malformed keys). */
export function validateProofAuthorityEd25519PublicKey(publicKeyPem: string): {
  readonly fingerprintSha256: string;
  readonly normalizedPublicKeyPem: string;
} {
  if (typeof publicKeyPem !== "string" || publicKeyPem.includes("\0")) {
    throw new Error("Proof authority Ed25519 public key PEM is invalid.");
  }
  const normalized = publicKeyPem.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized || normalized.length > 4096 || PRIVATE_KEY_MARKER_RE.test(normalized)) {
    throw new Error("Refused non-public or oversized proof authority key PEM.");
  }
  const m = STRICT_SPKI_PUBLIC_PEM_RE.exec(normalized);
  if (!m?.[1] || m[1].includes("-----")) {
    throw new Error("Malformed proof authority SPKI PEM block.");
  }
  const keyObj = createPublicKey({ key: normalized, format: "pem", type: "spki" });
  if (keyObj.type !== "public" || keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `Proof authority key must be Ed25519 SPKI public key (got ${keyObj.asymmetricKeyType ?? "unknown"}).`,
    );
  }
  const der = keyObj.export({ type: "spki", format: "der" });
  if (!Buffer.isBuffer(der) || der.length !== ED25519_SPKI_DER_BYTES) {
    throw new Error("Unexpected Ed25519 SPKI DER byte length.");
  }
  return {
    fingerprintSha256: computeSha256Hex(der),
    normalizedPublicKeyPem: keyObj.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** Generates a fresh Ed25519 proof-authority keypair for signing `ProofCarryingWasiBundle`s. */
export function generateProofAuthorityKeyPair(
  keyId = "astra-pcc-authority-v1",
): ProofAuthorityKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const { fingerprintSha256 } = validateProofAuthorityEd25519PublicKey(publicKeyPem);
  return { keyId, publicKeyPem, privateKeyPem, fingerprintSha256 };
}

function daysInUtcMonth(year: number, month: number): number {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const table = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return table[month - 1] ?? 0;
}

/**
 * Strictly parses an ISO-8601 timestamp, rejecting `NaN`, malformed formats, out-of-range
 * clock/offset fields, and silent V8 calendar rollover (e.g. `2026-02-30` or `2026-04-31`)
 * across BOTH `Z` AND numeric `±HH:MM` offsets.
 */
function parseStrictIsoTimestampMs(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = STRICT_ISO8601_UTC_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInUtcMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  if (match[7]) {
    const offHour = Number(match[8]);
    const offMin = Number(match[9]);
    if (offHour < 0 || offHour > 23 || offMin < 0 || offMin > 59) {
      return null;
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

/** Constant-time string comparison for certificate IDs and digests. */
function constantTimeUtf8Equal(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Canonical domain-separated signing payload for `ProofCarryingWasiBundle`. */
export function canonicalProofCarryingBundlePayload(
  unsigned: ProofCarryingWasiBundleUnsigned,
): Buffer {
  return Buffer.concat([
    Buffer.from(PROOF_CARRYING_WASI_SIGNING_CONTEXT, "utf8"),
    canonicalJsonBytes(unsigned),
  ]);
}

/**
 * Computes the deterministic SHA-256 commitment linking exact Wasm bytecode, manifest,
 * Verus/Dafny formal proof artifact digest, and Quint temporal spec + trace digests.
 */
export function computeProofCarryingCommitmentSha256(
  bundle: Pick<
    ProofCarryingWasiBundleUnsigned,
    "pluginId" | "version" | "wasiTarget" | "wasmSha256" | "manifestSha256" | "formalProof" | "quintProof"
  >,
): string {
  return createHash("sha256")
    .update(
      canonicalJsonBytes({
        pluginId: bundle.pluginId,
        version: bundle.version,
        wasiTarget: bundle.wasiTarget,
        wasmSha256: bundle.wasmSha256.toLowerCase(),
        manifestSha256: bundle.manifestSha256.toLowerCase(),
        formalProof: {
          proofTool: bundle.formalProof.proofTool,
          proofArtifactSha256: bundle.formalProof.proofArtifactSha256.toLowerCase(),
          verifiedProperties: [...bundle.formalProof.verifiedProperties].sort(),
        },
        quintProof: {
          quintSpecSha256: bundle.quintProof.quintSpecSha256.toLowerCase(),
          quintTraceDigestSha256: bundle.quintProof.quintTraceDigestSha256.toLowerCase(),
          checkedInvariants: [...bundle.quintProof.checkedInvariants].sort(),
        },
      }),
    )
    .digest("hex");
}

/** Signs a validated `ProofCarryingWasiBundleUnsigned` with an Ed25519 proof-authority keypair. */
export function signProofCarryingWasiBundle(
  unsignedInput: ProofCarryingWasiBundleUnsigned,
  authorityPrivateKeyPem: string,
  authorityPublicKeyPem: string,
): ProofCarryingWasiBundle {
  const unsigned = ProofCarryingWasiBundleUnsignedSchema.parse(unsignedInput);
  const validatedPub = validateProofAuthorityEd25519PublicKey(authorityPublicKeyPem);
  if (
    !constantTimeSha256Equal(
      validatedPub.fingerprintSha256,
      unsigned.certificate.authorityFingerprintSha256,
    )
  ) {
    throw new Error(
      "Proof authority public key fingerprint does not match certificate.authorityFingerprintSha256.",
    );
  }
  const issuedMs = parseStrictIsoTimestampMs(unsigned.certificate.issuedAt);
  const expiresMs = parseStrictIsoTimestampMs(unsigned.certificate.expiresAt);
  if (issuedMs === null || expiresMs === null || expiresMs <= issuedMs) {
    throw new Error("Proof certificate issuedAt/expiresAt must be valid ISO-8601 timestamps with expiresAt > issuedAt.");
  }
  const payload = canonicalProofCarryingBundlePayload(unsigned);
  const sig = cryptoSign(null, payload, authorityPrivateKeyPem).toString("base64");
  return ProofCarryingWasiBundleSchema.parse({
    ...unsigned,
    authoritySignatureBase64: sig,
  });
}

export interface VerifyProofCarryingWasiBundleOptions {
  readonly bundle: unknown;
  readonly wasmBytes: Uint8Array;
  readonly manifestSha256: string;
  readonly expectedPluginId?: string;
  readonly expectedVersion?: string;
  readonly trustedAuthorityPublicKeysPem: readonly string[];
  readonly revokedCertIds?: readonly string[];
  readonly revokedAuthorityFingerprints?: readonly string[];
  /** Optional raw Verus/Dafny proof artifact bytes to cross-check against `formalProof.proofArtifactSha256`. */
  readonly proofArtifactBytes?: Uint8Array;
  /** Optional raw Quint `.qnt` spec bytes to cross-check against `quintProof.quintSpecSha256`. */
  readonly quintSpecBytes?: Uint8Array;
  /** Optional raw Quint trace/invariant bytes to cross-check against `quintProof.quintTraceDigestSha256`. */
  readonly quintTraceBytes?: Uint8Array;
  /** Optional manifest `verificationEnvelope` to cross-check commitment & digests. */
  readonly verificationEnvelope?: PluginVerificationEnvelope;
  readonly nowMs?: () => number;
  readonly maxClockSkewMs?: number;
}

/**
 * Verifies a signed `ProofCarryingWasiBundle` fail-closed using constant-time `timingSafeEqual`
 * across every hash, strict ISO-8601 timestamp checks (rejecting `NaN`/malformed/expired),
 * revocation checks, WASI 0.3 Component binary inspection, and Ed25519 authority signature checks.
 */
export function verifyProofCarryingWasiBundle(
  options: VerifyProofCarryingWasiBundleOptions,
): VerifyProofCarryingWasiBundleResult {
  if (options.bundle === null || options.bundle === undefined) {
    return {
      ok: false,
      code: "PROOF_CARRYING_MISSING_BUNDLE",
      reason: "Missing ProofCarryingWasiBundle for verified-proof-carrying trust tier.",
    };
  }

  const parsed = ProofCarryingWasiBundleSchema.safeParse(options.bundle);
  if (!parsed.success) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_BUNDLE",
      reason: `Malformed ProofCarryingWasiBundle: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ")}`,
    };
  }
  const bundle = parsed.data;

  if (bundle.wasiTarget !== "wasi-0.3" && bundle.wasiTarget !== "wasm32-wasip3") {
    return {
      ok: false,
      code: "PROOF_CARRYING_REQUIRES_WASI03",
      reason: `verified-proof-carrying requires WASI 0.3 target (got "${String(bundle.wasiTarget)}").`,
    };
  }

  if (options.expectedPluginId && bundle.pluginId !== options.expectedPluginId) {
    return {
      ok: false,
      code: "PROOF_CARRYING_MANIFEST_MISMATCH",
      reason: `Proof bundle pluginId "${bundle.pluginId}" does not match "${options.expectedPluginId}".`,
    };
  }
  if (options.expectedVersion && bundle.version !== options.expectedVersion) {
    return {
      ok: false,
      code: "PROOF_CARRYING_MANIFEST_MISMATCH",
      reason: `Proof bundle version "${bundle.version}" does not match "${options.expectedVersion}".`,
    };
  }

  if (!Array.isArray(options.trustedAuthorityPublicKeysPem) || options.trustedAuthorityPublicKeysPem.length === 0) {
    return {
      ok: false,
      code: "PROOF_CARRYING_NO_TRUSTED_AUTHORITIES",
      reason: "No trusted Ed25519 proof-authority public keys configured.",
    };
  }

  const validatedAuthorities: Array<{
    fingerprintSha256: string;
    normalizedPublicKeyPem: string;
  }> = [];
  for (const keyPem of options.trustedAuthorityPublicKeysPem) {
    try {
      validatedAuthorities.push(validateProofAuthorityEd25519PublicKey(keyPem));
    } catch (err) {
      return {
        ok: false,
        code: "PROOF_CARRYING_INVALID_AUTHORITY_KEY",
        reason: err instanceof Error ? err.message : "Invalid Ed25519 proof-authority public key.",
      };
    }
  }

  // 1. Strict timestamp validation (rejects NaN, non-ISO, inverted, expired, far-future)
  const nowRaw = (options.nowMs ?? Date.now)();
  if (typeof nowRaw !== "number" || !Number.isFinite(nowRaw)) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_TIMESTAMP",
      reason: "Clock returned non-finite timestamp during proof-certificate verification.",
    };
  }
  const issuedMs = parseStrictIsoTimestampMs(bundle.certificate.issuedAt);
  const expiresMs = parseStrictIsoTimestampMs(bundle.certificate.expiresAt);
  if (issuedMs === null || expiresMs === null) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_TIMESTAMP",
      reason: "Proof certificate contains malformed or NaN issuedAt/expiresAt timestamp.",
    };
  }
  if (expiresMs <= issuedMs) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_TIMESTAMP",
      reason: "Proof certificate expiresAt must be strictly later than issuedAt.",
    };
  }
  if (expiresMs - issuedMs > MAX_PROOF_CERT_LIFETIME_MS) {
    return {
      ok: false,
      code: "PROOF_CARRYING_CERT_LIFETIME_EXCEEDED",
      reason: `Proof certificate lifetime exceeds maximum ${MAX_PROOF_CERT_LIFETIME_DAYS} days.`,
    };
  }
  if (
    options.maxClockSkewMs !== undefined &&
    (typeof options.maxClockSkewMs !== "number" ||
      !Number.isFinite(options.maxClockSkewMs) ||
      options.maxClockSkewMs < 0)
  ) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_TIMESTAMP",
      reason: "Invalid non-finite or negative maxClockSkewMs (fail-closed).",
    };
  }
  const skewMs =
    options.maxClockSkewMs !== undefined
      ? Math.min(15 * 60 * 1000, options.maxClockSkewMs)
      : DEFAULT_PROOF_CERT_CLOCK_SKEW_MS;
  if (issuedMs > nowRaw + skewMs) {
    return {
      ok: false,
      code: "PROOF_CARRYING_CERT_NOT_YET_VALID",
      reason: `Proof certificate "${bundle.certificate.certId}" is not yet valid (issuedAt ${bundle.certificate.issuedAt}).`,
    };
  }
  if (nowRaw >= expiresMs) {
    return {
      ok: false,
      code: "PROOF_CARRYING_CERT_EXPIRED",
      reason: `Proof certificate "${bundle.certificate.certId}" expired at ${bundle.certificate.expiresAt}.`,
    };
  }

  // 2. Certificate & authority revocation checks (constant-time)
  for (const revCertId of options.revokedCertIds ?? []) {
    if (constantTimeUtf8Equal(revCertId.trim(), bundle.certificate.certId)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_CERT_REVOKED",
        reason: `Proof certificate "${bundle.certificate.certId}" has been revoked.`,
      };
    }
  }
  for (const revFp of options.revokedAuthorityFingerprints ?? []) {
    if (constantTimeSha256Equal(revFp, bundle.certificate.authorityFingerprintSha256)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_CERT_REVOKED",
        reason: `Proof authority "${bundle.certificate.authorityKeyId}" has been revoked.`,
      };
    }
  }

  // 3. Exact WASI 0.3 Component Model binary header & SHA-256 verification (constant-time)
  const wasmInspect = inspectWasmBinary(options.wasmBytes);
  if (!wasmInspect.ok || wasmInspect.format !== "component") {
    return {
      ok: false,
      code: "PROOF_CARRYING_WASM_INVALID",
      reason: wasmInspect.ok
        ? `verified-proof-carrying requires a WASI 0.3 WebAssembly Component binary (got "${wasmInspect.format}").`
        : wasmInspect.reason,
    };
  }
  const actualWasmSha = computeSha256Hex(options.wasmBytes);
  if (!constantTimeSha256Equal(actualWasmSha, bundle.wasmSha256)) {
    return {
      ok: false,
      code: "PROOF_CARRYING_WASM_MISMATCH",
      reason: "Wasm component binary SHA-256 does not match proof-carrying bundle wasmSha256.",
    };
  }

  // 4. Exact manifest SHA-256 binding (constant-time)
  if (!constantTimeSha256Equal(options.manifestSha256, bundle.manifestSha256)) {
    return {
      ok: false,
      code: "PROOF_CARRYING_MANIFEST_MISMATCH",
      reason: "Plugin manifest SHA-256 does not match proof-carrying bundle manifestSha256.",
    };
  }

  // 5. Optional live Verus/Dafny & Quint artifact byte hash cross-checks (constant-time)
  if (options.proofArtifactBytes) {
    const actualFormalSha = computeSha256Hex(options.proofArtifactBytes);
    if (!constantTimeSha256Equal(actualFormalSha, bundle.formalProof.proofArtifactSha256)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_FORMAL_PROOF_MISMATCH",
        reason: `${bundle.formalProof.proofTool} proof artifact SHA-256 mismatch.`,
      };
    }
  }
  if (options.quintSpecBytes) {
    const actualQuintSpecSha = computeSha256Hex(options.quintSpecBytes);
    if (!constantTimeSha256Equal(actualQuintSpecSha, bundle.quintProof.quintSpecSha256)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_QUINT_PROOF_MISMATCH",
        reason: "Quint specification SHA-256 mismatch against proof-carrying bundle.",
      };
    }
  }
  if (options.quintTraceBytes) {
    const actualQuintTraceSha = computeSha256Hex(options.quintTraceBytes);
    if (!constantTimeSha256Equal(actualQuintTraceSha, bundle.quintProof.quintTraceDigestSha256)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_QUINT_PROOF_MISMATCH",
        reason: "Quint temporal trace digest SHA-256 mismatch against proof-carrying bundle.",
      };
    }
  }

  // 6. Optional PluginVerificationEnvelope cross-binding
  const proofCommitmentSha256 = computeProofCarryingCommitmentSha256(bundle);
  if (options.verificationEnvelope) {
    const env = options.verificationEnvelope;
    if (
      env.proofArtifactSha256 &&
      !constantTimeSha256Equal(env.proofArtifactSha256, bundle.formalProof.proofArtifactSha256)
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: "Manifest verificationEnvelope proofArtifactSha256 disagrees with proof bundle.",
      };
    }
    if (
      env.quintSpecSha256 &&
      !constantTimeSha256Equal(env.quintSpecSha256, bundle.quintProof.quintSpecSha256)
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: "Manifest verificationEnvelope quintSpecSha256 disagrees with proof bundle.",
      };
    }
    if (
      env.quintTraceDigestSha256 &&
      !constantTimeSha256Equal(env.quintTraceDigestSha256, bundle.quintProof.quintTraceDigestSha256)
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: "Manifest verificationEnvelope quintTraceDigestSha256 disagrees with proof bundle.",
      };
    }
    if (
      env.proofFormat === "verus-quint-pcc-v1" &&
      bundle.formalProof.proofTool !== "verus"
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: 'Envelope declares "verus-quint-pcc-v1" but proof bundle tool is not "verus".',
      };
    }
    if (
      env.proofFormat === "dafny-quint-pcc-v1" &&
      bundle.formalProof.proofTool !== "dafny"
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: 'Envelope declares "dafny-quint-pcc-v1" but proof bundle tool is not "dafny".',
      };
    }
    if (
      (env.proofFormat === "verus-quint-pcc-v1" || env.proofFormat === "dafny-quint-pcc-v1") &&
      !constantTimeSha256Equal(env.proofCommitmentSha256, proofCommitmentSha256)
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: "Manifest verificationEnvelope proofCommitmentSha256 does not match proof bundle commitment.",
      };
    }
  }

  // 7. Ed25519 proof-authority signature verification
  const sigBytes = Buffer.from(bundle.authoritySignatureBase64.trim(), "base64");
  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: "PROOF_CARRYING_AUTHORITY_SIGNATURE_FAILED",
      reason: "Proof authority signature is not a valid 64-byte Ed25519 signature.",
    };
  }
  const { authoritySignatureBase64: _sig, ...unsigned } = bundle;
  void _sig;
  const payload = canonicalProofCarryingBundlePayload(unsigned);

  let matchedAuthorityFp: string | null = null;
  for (const auth of validatedAuthorities) {
    if (!constantTimeSha256Equal(auth.fingerprintSha256, bundle.certificate.authorityFingerprintSha256)) {
      continue;
    }
    try {
      if (cryptoVerify(null, payload, auth.normalizedPublicKeyPem, sigBytes)) {
        matchedAuthorityFp = auth.fingerprintSha256;
        break;
      }
    } catch {
      // Try remaining authorities.
    }
  }

  if (!matchedAuthorityFp) {
    return {
      ok: false,
      code: "PROOF_CARRYING_AUTHORITY_SIGNATURE_FAILED",
      reason: "Proof-carrying WASI bundle failed Ed25519 proof-authority signature verification.",
    };
  }

  return {
    ok: true,
    trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
    bundle,
    proofCommitmentSha256,
    matchedAuthorityFingerprintSha256: matchedAuthorityFp,
    formalTool: bundle.formalProof.proofTool,
    verifiedPropertiesCount: bundle.formalProof.verifiedProperties.length,
    checkedInvariantsCount: bundle.quintProof.checkedInvariants.length,
  };
}

export interface VerifyProofCarryingWasiPluginOptions {
  readonly manifest: unknown;
  /** Optional raw `manifest.json` bytes (falls back to canonical JSON bytes of parsed manifest). */
  readonly manifestBytes?: Uint8Array;
  /** Mandatory Ed25519 plugin bundle signature (NEVER weakened!). */
  readonly pluginSignature: string | null | undefined;
  readonly wasmBytes: Uint8Array;
  /** Trusted Ed25519 plugin signing keys (first-party release key and/or community publisher keys). */
  readonly trustedPluginPublicKeysPem?: readonly string[];
  /** Signed Verus/Dafny + Quint proof-carrying WASI 0.3 bundle. */
  readonly proofBundle: unknown;
  /** Trusted Ed25519 proof-authority public keys verifying the proof bundle. */
  readonly trustedProofAuthorityPublicKeysPem: readonly string[];
  readonly revokedProofCertIds?: readonly string[];
  readonly revokedProofAuthorityFingerprints?: readonly string[];
  readonly proofArtifactBytes?: Uint8Array;
  readonly quintSpecBytes?: Uint8Array;
  readonly quintTraceBytes?: Uint8Array;
  readonly evalContext?: PolicyContext;
  readonly runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
  readonly nowMs?: () => number;
  readonly maxClockSkewMs?: number;
}

export type VerifyProofCarryingWasiPluginResult =
  | {
      readonly ok: true;
      readonly trustTier: typeof PROOF_CARRYING_WASI_TRUST_TIER;
      readonly manifest: PluginManifest;
      readonly bundle: ProofCarryingWasiBundle;
      readonly proofCommitmentSha256: string;
      readonly matchedAuthorityFingerprintSha256: string;
      readonly formalTool: ProofCarryingFormalTool;
    }
  | {
      readonly ok: false;
      readonly code: ProofCarryingWasiFailureCode;
      readonly reason: string;
    };

/**
 * Dual-gate fail-closed admission for `"verified-proof-carrying"` WASI 0.3 plugins:
 * 1. Enforces `runtime === "wasm"` and `wasiTarget === "wasi-0.3"`.
 * 2. Enforces full Ed25519 plugin signature + SHA-256 + eval verification via `verifyPluginBundle`
 *    / `verifyThirdPartyPlugin` (NEVER weakens existing Ed25519 signing!).
 * 3. Enforces full `ProofCarryingWasiBundle` verification (exact Wasm + manifest SHA-256,
 *    Verus/Dafny formal proof digest, Quint temporal proof digest, Ed25519 proof-authority sig,
 *    strict timestamps, and revocation list).
 */
export async function verifyProofCarryingWasiPlugin(
  options: VerifyProofCarryingWasiPluginOptions,
): Promise<VerifyProofCarryingWasiPluginResult> {
  const parsedManifest = PluginManifestSchema.safeParse(options.manifest);
  if (!parsedManifest.success) {
    return {
      ok: false,
      code: "PROOF_CARRYING_INVALID_BUNDLE",
      reason: `Invalid plugin manifest: ${parsedManifest.error.message}`,
    };
  }
  const manifest = parsedManifest.data;

  if (getPluginRuntime(manifest) !== "wasm" || getPluginWasiTarget(manifest) !== "wasi-0.3") {
    return {
      ok: false,
      code: "PROOF_CARRYING_REQUIRES_WASI03",
      reason: `Plugin "${manifest.id}" must target runtime "wasm" and wasiTarget "wasi-0.3" for verified-proof-carrying tier.`,
    };
  }

  // Gate 1 (MANDATORY): Standard Ed25519 plugin signature verification (NEVER weakened!)
  const pluginSig = typeof options.pluginSignature === "string" ? options.pluginSignature.trim() : "";
  if (!pluginSig) {
    return {
      ok: false,
      code: "PROOF_CARRYING_PLUGIN_SIGNATURE_MISSING",
      reason: `Plugin "${manifest.id}" is missing mandatory Ed25519 plugin signature (verified-proof-carrying never weakens Ed25519 verification).`,
    };
  }
  const pluginKeys = options.trustedPluginPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
  const sigResult = options.runBundledEval
    ? await verifyPluginBundle({
        manifest: options.manifest,
        signature: pluginSig,
        entryBytes: options.wasmBytes,
        trustedPublicKeysPem: pluginKeys,
        ...(options.evalContext ? { evalContext: options.evalContext } : {}),
        runBundledEval: options.runBundledEval,
      })
    : await verifyThirdPartyPlugin({
        manifest: options.manifest,
        signature: pluginSig,
        entryBytes: options.wasmBytes,
        trustedPublicKeysPem: pluginKeys,
        ...(options.evalContext ? { evalContext: options.evalContext } : {}),
      });
  if (!sigResult.ok) {
    return {
      ok: false,
      code: "PROOF_CARRYING_PLUGIN_SIGNATURE_FAILED",
      reason: `Ed25519 plugin verification failed for "${manifest.id}": ${sigResult.reason}`,
    };
  }

  // Gate 2 (MANDATORY): Confinement check if verificationEnvelope is present
  if (manifest.verificationEnvelope) {
    const conf = verifyPluginEnvelopeConfinement(
      manifest.permissions,
      manifest.verificationEnvelope,
    );
    if (!conf.confined) {
      return {
        ok: false,
        code: "PROOF_CARRYING_ENVELOPE_MISMATCH",
        reason: `Manifest verificationEnvelope confinement failed: ${conf.violations.join("; ")}`,
      };
    }
  }

  // Gate 3 (MANDATORY): Verus/Dafny + Quint signed proof-carrying WASI 0.3 bundle verification
  // Prevent confused-deputy manifestBytes swap: if caller supplies raw manifestBytes, verify it parses
  // to the exact same security-critical fields as the Ed25519-verified manifest!
  if (options.manifestBytes) {
    let parsedRawBytes: unknown;
    try {
      parsedRawBytes = JSON.parse(Buffer.from(options.manifestBytes).toString("utf8")) as unknown;
    } catch {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        reason: "Provided manifestBytes is not valid JSON.",
      };
    }
    const rawChecked = PluginManifestSchema.safeParse(parsedRawBytes);
    if (!rawChecked.success) {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        reason: "Provided manifestBytes failed PluginManifestSchema validation.",
      };
    }
    const { verificationEnvelope: _envA, ...coreVerified } = manifest;
    const { verificationEnvelope: _envB, ...coreRaw } = rawChecked.data;
    void _envA;
    void _envB;
    const coreVerifiedSha = computeSha256Hex(canonicalJsonBytes(coreVerified));
    const coreRawSha = computeSha256Hex(canonicalJsonBytes(coreRaw));
    if (!constantTimeSha256Equal(coreVerifiedSha, coreRawSha)) {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        reason: "Confused-deputy manifest mismatch: manifestBytes disagrees with Ed25519-verified manifest.",
      };
    }
  }
  const manifestHash = computeSha256Hex(options.manifestBytes ?? canonicalJsonBytes(manifest));
  const proofRes = verifyProofCarryingWasiBundle({
    bundle: options.proofBundle,
    wasmBytes: options.wasmBytes,
    manifestSha256: manifestHash,
    expectedPluginId: manifest.id,
    expectedVersion: manifest.version,
    trustedAuthorityPublicKeysPem: options.trustedProofAuthorityPublicKeysPem,
    ...(options.revokedProofCertIds ? { revokedCertIds: options.revokedProofCertIds } : {}),
    ...(options.revokedProofAuthorityFingerprints
      ? { revokedAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
      : {}),
    ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
    ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
    ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
    ...(manifest.verificationEnvelope
      ? { verificationEnvelope: manifest.verificationEnvelope }
      : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.maxClockSkewMs !== undefined ? { maxClockSkewMs: options.maxClockSkewMs } : {}),
  });

  if (!proofRes.ok) {
    return proofRes;
  }

  return {
    ok: true,
    trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
    manifest: sigResult.manifest,
    bundle: proofRes.bundle,
    proofCommitmentSha256: proofRes.proofCommitmentSha256,
    matchedAuthorityFingerprintSha256: proofRes.matchedAuthorityFingerprintSha256,
    formalTool: proofRes.formalTool,
  };
}
