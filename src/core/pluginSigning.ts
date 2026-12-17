import { createHash, createPublicKey } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { probeBwrapAvailable } from "./microSandbox.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM as BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM_META,
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM as DEFAULT_TRUSTED_PLUGIN_KEYS_PEM_META,
  FIRST_PARTY_RELEASE_KEY_ID as FIRST_PARTY_RELEASE_KEY_ID_META,
} from "./pluginWasmMeta.ts";
import {
  canonicalJsonBytes,
  PluginManifestSchema,
  verifyPluginBundle,
  verifyPluginSignature,
  verifyThirdPartyPlugin,
  type PluginManifest,
} from "./pluginSdk.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  verifyProofCarryingWasiBundle,
  type ProofCarryingWasiBundle,
  type ProofCarryingWasiFailureCode,
} from "./proofCarryingWasi.ts";
import { isInside } from "./riskRules.ts";
import { probeWasmtime } from "./wasmPluginHost.ts";
import type {
  DevUnsignedLockedCapabilitiesTuple,
  WasmPluginTrustTier,
} from "../shared/wasmCommunityIpc.ts";
import {
  buildPluginSandboxSummaryText,
  MIN_WASMTIME_WASI03_MAJOR,
  type NativeBwrapSandboxStatus,
  type PluginRuntimeKind,
  type PluginSandboxPlatformSummary,
  type WasmtimeProbeStatus,
} from "../shared/wasmPluginSandbox.ts";

export const BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM_META;
export const FIRST_PARTY_RELEASE_KEY_ID = FIRST_PARTY_RELEASE_KEY_ID_META;
export const DEFAULT_TRUSTED_PLUGIN_KEYS_PEM = DEFAULT_TRUSTED_PLUGIN_KEYS_PEM_META;

const MAX_PUBLIC_KEY_PEM_CHARS = 4096;
const ED25519_SPKI_DER_BYTES = 44;
const PRIVATE_KEY_MARKER_RE = /PRIVATE\s+KEY/i;
const STRICT_SPKI_PUBLIC_PEM_RE =
  /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PUBLIC KEY-----$/;

/** Computes a canonical lowercase 64-hex SHA-256 digest over raw bytes. */
export function computeBufferSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ValidatedEd25519PublicKey {
  /** Canonical lowercase 64-hex SHA-256 of the 44-byte SPKI DER public key. */
  fingerprintSha256: string;
  /** Canonical re-exported SPKI PEM public key. */
  normalizedPublicKeyPem: string;
}

/**
 * Strictly validates an Ed25519 SPKI public key PEM and returns its canonical
 * lowercase 64-hex SHA-256 DER fingerprint and re-encoded SPKI PEM.
 *
 * Explicitly rejects private keys (Node's `createPublicKey` otherwise silently derives a
 * public key from a PKCS#8 private key!), RSA/EC/Ed448/X25519 keys, multi-block PEMs, and
 * malformed inputs without echoing key material in errors.
 */
export function validateAndFingerprintEd25519PublicKey(
  publicKeyPem: string,
): ValidatedEd25519PublicKey {
  if (typeof publicKeyPem !== "string") {
    throw new Error("Ed25519 public key PEM must be a string.");
  }
  if (publicKeyPem.includes("\0")) {
    throw new Error("Ed25519 public key PEM contains invalid NUL bytes.");
  }
  const normalizedInput = publicKeyPem.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalizedInput) {
    throw new Error("Ed25519 public key PEM is empty.");
  }
  if (normalizedInput.length > MAX_PUBLIC_KEY_PEM_CHARS) {
    throw new Error("Ed25519 public key PEM exceeds maximum allowed length.");
  }
  if (PRIVATE_KEY_MARKER_RE.test(normalizedInput)) {
    throw new Error(
      "Refused private key material: only Ed25519 SPKI PUBLIC KEY PEM blocks are accepted.",
    );
  }
  const match = STRICT_SPKI_PUBLIC_PEM_RE.exec(normalizedInput);
  if (!match?.[1] || match[1].includes("-----")) {
    throw new Error(
      "Malformed public key PEM: expected a single '-----BEGIN PUBLIC KEY-----' SPKI block.",
    );
  }
  const bodyLines = match[1].split("\n").filter((line) => line.length > 0);
  if (bodyLines.length === 0 || !bodyLines.every((line) => /^[A-Za-z0-9+/=]+$/.test(line))) {
    throw new Error("Malformed public key PEM: body contains non-base64 characters.");
  }

  let keyObj: ReturnType<typeof createPublicKey>;
  try {
    keyObj = createPublicKey({
      key: normalizedInput,
      format: "pem",
      type: "spki",
    });
  } catch {
    throw new Error("Failed to parse SPKI public key PEM.");
  }

  if (keyObj.type !== "public") {
    throw new Error("Refused non-public key object: expected an Ed25519 public key.");
  }
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `Unsupported public key algorithm "${keyObj.asymmetricKeyType ?? "unknown"}": only Ed25519 public keys are accepted.`,
    );
  }

  const spkiDer = keyObj.export({ type: "spki", format: "der" });
  if (!Buffer.isBuffer(spkiDer) || spkiDer.length !== ED25519_SPKI_DER_BYTES) {
    throw new Error("Unexpected Ed25519 SPKI DER encoding length.");
  }

  const fingerprintSha256 = computeBufferSha256Hex(spkiDer);
  const normalizedPublicKeyPem = keyObj.export({ type: "spki", format: "pem" }).toString();
  return { fingerprintSha256, normalizedPublicKeyPem };
}

export interface TrustedNamedPublicKey {
  id: string;
  publicKeyPem: string;
  fingerprintSha256?: string;
  /** Optional plugin ID allowlist; when set, this key only verifies listed plugin IDs. */
  allowedPluginIds?: readonly string[];
}

export interface VerifySignedPluginOptions {
  manifest: unknown;
  signature: string;
  entryBytes: Uint8Array;
  /** Named public keys (preferred for multi-key attribution & per-key plugin ID scoping). */
  trustedKeys?: readonly TrustedNamedPublicKey[];
  /** Legacy PEM-only public key list (defaults to `DEFAULT_TRUSTED_PLUGIN_KEYS_PEM`). */
  trustedPublicKeysPem?: readonly string[];
  evalContext?: PolicyContext;
  runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
}

export type VerifySignedPluginFailureCode =
  | "MISSING_SIGNATURE"
  | "NO_TRUSTED_KEYS"
  | "INVALID_MANIFEST"
  | "KEY_SCOPE_MISMATCH"
  | "SIGNATURE_FAILED"
  | "BUNDLE_INTEGRITY_FAILED";

export type VerifySignedPluginResult =
  | {
      ok: true;
      manifest: PluginManifest;
      matchedKeyId: string;
      matchedFingerprintSha256: string;
    }
  | {
      ok: false;
      code: VerifySignedPluginFailureCode;
      reason: string;
      matchedKeyId?: string;
    };

/**
 * Reusable Ed25519 + SHA-256 signed plugin bundle verifier with multi-key attribution and
 * optional per-key `allowedPluginIds` scoping. Delegates core cryptographic, digest, WASM
 * binary header, private-LAN bridge, and bundled-eval verification to `verifyThirdPartyPlugin`
 * / `verifyPluginBundle` so first-party and community verification share identical checks.
 */
export async function verifySignedPlugin(
  options: VerifySignedPluginOptions,
): Promise<VerifySignedPluginResult> {
  const signature = typeof options.signature === "string" ? options.signature.trim() : "";
  if (!signature) {
    return {
      ok: false,
      code: "MISSING_SIGNATURE",
      reason: "Third-party plugin requires a non-empty Ed25519 signature.",
    };
  }

  const keys: TrustedNamedPublicKey[] = options.trustedKeys
    ? [...options.trustedKeys]
    : (options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM).map((pem, idx) => ({
        id:
          idx === 0 && pem.trim() === BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM.trim()
            ? FIRST_PARTY_RELEASE_KEY_ID
            : `trusted-key-${idx}`,
        publicKeyPem: pem,
      }));

  if (keys.length === 0) {
    return {
      ok: false,
      code: "NO_TRUSTED_KEYS",
      reason: "Third-party plugin verification requires at least one trusted Ed25519 public key.",
    };
  }

  const parsed = PluginManifestSchema.safeParse(options.manifest);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_MANIFEST",
      reason: `Invalid plugin manifest: ${parsed.error.message}`,
    };
  }
  const manifest = parsed.data;

  let matchedKey: TrustedNamedPublicKey | null = null;
  let scopeMismatchKey: TrustedNamedPublicKey | null = null;

  for (const candidate of keys) {
    if (!verifyPluginSignature(manifest, signature, [candidate.publicKeyPem])) {
      continue;
    }
    if (
      candidate.allowedPluginIds !== undefined &&
      !candidate.allowedPluginIds.includes(manifest.id)
    ) {
      scopeMismatchKey ??= candidate;
      continue;
    }
    matchedKey = candidate;
    break;
  }

  if (!matchedKey) {
    if (scopeMismatchKey) {
      return {
        ok: false,
        code: "KEY_SCOPE_MISMATCH",
        matchedKeyId: scopeMismatchKey.id,
        reason: `Publisher key "${scopeMismatchKey.id}" is not scoped to authorize plugin "${manifest.id}".`,
      };
    }
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "Plugin signature failed Ed25519 verification.",
    };
  }

  const verified = options.runBundledEval
    ? await verifyPluginBundle({
        manifest: options.manifest,
        signature,
        entryBytes: options.entryBytes,
        trustedPublicKeysPem: [matchedKey.publicKeyPem],
        ...(options.evalContext ? { evalContext: options.evalContext } : {}),
        runBundledEval: options.runBundledEval,
      })
    : await verifyThirdPartyPlugin({
        manifest: options.manifest,
        signature,
        entryBytes: options.entryBytes,
        trustedPublicKeysPem: [matchedKey.publicKeyPem],
        ...(options.evalContext ? { evalContext: options.evalContext } : {}),
      });

  if (!verified.ok) {
    return {
      ok: false,
      code: "BUNDLE_INTEGRITY_FAILED",
      matchedKeyId: matchedKey.id,
      reason: verified.reason,
    };
  }

  let matchedFingerprintSha256 = matchedKey.fingerprintSha256 ?? "";
  if (!matchedFingerprintSha256) {
    try {
      matchedFingerprintSha256 = validateAndFingerprintEd25519PublicKey(
        matchedKey.publicKeyPem,
      ).fingerprintSha256;
    } catch {
      matchedFingerprintSha256 = computeBufferSha256Hex(Buffer.from(matchedKey.publicKeyPem, "utf8"));
    }
  }

  return {
    ok: true,
    manifest: verified.manifest,
    matchedKeyId: matchedKey.id,
    matchedFingerprintSha256,
  };
}

export interface VerifySignedProofCarryingPluginOptions extends VerifySignedPluginOptions {
  /** Exact raw manifest.json bytes (or canonical manifest JSON bytes if omitted). */
  manifestBytes?: Uint8Array;
  /** Signed Verus/Dafny + Quint proof-carrying WASI 0.3 bundle. */
  proofBundle: unknown;
  /** Trusted Ed25519 proof-authority public keys PEM. */
  trustedProofAuthorityPublicKeysPem: readonly string[];
  revokedProofCertIds?: readonly string[];
  revokedProofAuthorityFingerprints?: readonly string[];
  proofArtifactBytes?: Uint8Array;
  quintSpecBytes?: Uint8Array;
  quintTraceBytes?: Uint8Array;
  nowMs?: () => number;
  maxClockSkewMs?: number;
}

/**
 * Strictly additive `"verified-proof-carrying"` plugin verifier:
 * MUST verify BOTH Ed25519 plugin signing (`verifySignedPlugin`) AND the signed
 * Verus/Dafny + Quint `ProofCarryingWasiBundle` fail-closed.
 */
export async function verifySignedProofCarryingPlugin(
  options: VerifySignedProofCarryingPluginOptions,
): Promise<PluginTrustVerificationResult> {
  const signed = await verifySignedPlugin(options);
  if (!signed.ok) {
    const id =
      options.manifest && typeof options.manifest === "object" && "id" in options.manifest
        ? String((options.manifest as Record<string, unknown>)["id"] ?? "unknown")
        : "unknown";
    return {
      ok: false,
      code: signed.code === "MISSING_SIGNATURE" ? "EMPTY_SIGNATURE" : "SIGNATURE_FAILED",
      id,
      reason: signed.reason,
    };
  }
  if (signed.manifest.runtime !== "wasm" || signed.manifest.wasiTarget !== "wasi-0.3") {
    return {
      ok: false,
      code: "PROOF_CARRYING_REQUIRES_WASI03",
      id: signed.manifest.id,
      reason: `Plugin "${signed.manifest.id}" must target runtime "wasm" and wasiTarget "wasi-0.3" for verified-proof-carrying tier.`,
    };
  }
  if (options.manifestBytes) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(Buffer.from(options.manifestBytes).toString("utf8")) as unknown;
    } catch {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        id: signed.manifest.id,
        reason: "Provided manifestBytes is not valid JSON.",
      };
    }
    const rawChecked = PluginManifestSchema.safeParse(parsedRaw);
    if (!rawChecked.success) {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        id: signed.manifest.id,
        reason: "Provided manifestBytes failed PluginManifestSchema validation.",
      };
    }
    const { verificationEnvelope: _envA, ...coreVerified } = signed.manifest;
    const { verificationEnvelope: _envB, ...coreRaw } = rawChecked.data;
    void _envA;
    void _envB;
    if (
      computeBufferSha256Hex(canonicalJsonBytes(coreVerified)) !==
      computeBufferSha256Hex(canonicalJsonBytes(coreRaw))
    ) {
      return {
        ok: false,
        code: "PROOF_CARRYING_MANIFEST_MISMATCH",
        id: signed.manifest.id,
        reason: "Confused-deputy manifest mismatch: manifestBytes disagrees with verified manifest.",
      };
    }
  }
  const manifestSha256 = options.manifestBytes
    ? computeBufferSha256Hex(options.manifestBytes)
    : computeBufferSha256Hex(canonicalJsonBytes(signed.manifest));
  const proofRes = verifyProofCarryingWasiBundle({
    bundle: options.proofBundle,
    wasmBytes: options.entryBytes,
    manifestSha256,
    expectedPluginId: signed.manifest.id,
    expectedVersion: signed.manifest.version,
    trustedAuthorityPublicKeysPem: options.trustedProofAuthorityPublicKeysPem,
    ...(options.revokedProofCertIds ? { revokedCertIds: options.revokedProofCertIds } : {}),
    ...(options.revokedProofAuthorityFingerprints
      ? { revokedAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
      : {}),
    ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
    ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
    ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
    ...(signed.manifest.verificationEnvelope
      ? { verificationEnvelope: signed.manifest.verificationEnvelope }
      : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.maxClockSkewMs !== undefined ? { maxClockSkewMs: options.maxClockSkewMs } : {}),
  });
  if (!proofRes.ok) {
    return {
      ok: false,
      code: proofRes.code,
      id: signed.manifest.id,
      reason: proofRes.reason,
    };
  }
  return {
    ok: true,
    trustTier: PROOF_CARRYING_WASI_TRUST_TIER,
    id: signed.manifest.id,
    manifest: signed.manifest,
    signature: options.signature.trim(),
    entryBytes: Buffer.from(options.entryBytes),
    entrySha256: computeBufferSha256Hex(options.entryBytes),
    manifestSha256,
    publisherKeyId: signed.matchedKeyId,
    publisherFingerprintSha256: signed.matchedFingerprintSha256,
    proofBundle: proofRes.bundle,
    proofCommitmentSha256: proofRes.proofCommitmentSha256,
    proofAuthorityFingerprintSha256: proofRes.matchedAuthorityFingerprintSha256,
  };
}

export type InspectedPluginDirectory =
  | {
      ok: true;
      id: string;
      dir: string;
      rawManifest: unknown;
      manifest: PluginManifest;
      manifestBytes: Buffer;
      manifestSha256: string;
      entryPath: string;
      entryBytes: Buffer;
      entrySha256: string;
      signatureFilePresent: boolean;
      /** Trimmed `manifest.sig` text, `""` if file exists but empty, or `null` if missing. */
      signature: string | null;
    }
  | {
      ok: false;
      id: string;
      dir: string;
      reason: string;
    };

/**
 * Safely reads a plugin directory from disk, validating `manifest.json`, rejecting entry path
 * traversal/symlinks escaping `pluginDir`, computing raw SHA-256 digests of both `manifest.json`
 * and the entry file, and optionally reading `manifest.sig`.
 */
export async function inspectPluginDirectory(
  pluginDir: string,
  options: { requireSignature?: boolean } = {},
): Promise<InspectedPluginDirectory> {
  const absDir = resolve(pluginDir);
  const fallbackId = basename(absDir);
  const manifestPath = join(absDir, "manifest.json");
  const sigPath = join(absDir, "manifest.sig");

  if (!existsSync(manifestPath)) {
    return { ok: false, id: fallbackId, dir: absDir, reason: `Missing manifest.json in ${absDir}.` };
  }

  const realPluginDir = await realpath(absDir).catch(() => absDir);
  const realManifestPath = await realpath(manifestPath).catch(() => manifestPath);
  if (!isInside(realManifestPath, realPluginDir)) {
    return {
      ok: false,
      id: fallbackId,
      dir: absDir,
      reason: `Plugin manifest.json escapes plugin directory.`,
    };
  }

  const manifestBytes = await readFile(realManifestPath);
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestBytes.toString("utf8")) as unknown;
  } catch (err) {
    return {
      ok: false,
      id: fallbackId,
      dir: absDir,
      reason: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = PluginManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return {
      ok: false,
      id: fallbackId,
      dir: absDir,
      reason: `Invalid plugin manifest: ${parsed.error.message}`,
    };
  }
  const manifest = parsed.data;

  const signatureFilePresent = existsSync(sigPath);
  let signature: string | null = null;
  if (signatureFilePresent) {
    const realSigPath = await realpath(sigPath).catch(() => sigPath);
    if (!isInside(realSigPath, realPluginDir)) {
      return {
        ok: false,
        id: manifest.id,
        dir: absDir,
        reason: `Plugin manifest.sig escapes plugin directory.`,
      };
    }
    signature = (await readFile(realSigPath, "utf8")).trim();
    if (options.requireSignature && !signature) {
      return {
        ok: false,
        id: manifest.id,
        dir: absDir,
        reason: `Empty manifest.sig for plugin "${manifest.id}".`,
      };
    }
  } else if (options.requireSignature) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: `Missing manifest.sig for plugin "${manifest.id}".`,
    };
  }

  const entryPath = resolve(absDir, manifest.entry);
  const realEntryPath = await realpath(entryPath).catch(() => entryPath);
  if (!isInside(realEntryPath, realPluginDir) || !existsSync(realEntryPath)) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: `Plugin entry "${manifest.entry}" is missing or escapes plugin directory.`,
    };
  }

  const entryBytes = await readFile(realEntryPath);
  return {
    ok: true,
    id: manifest.id,
    dir: absDir,
    rawManifest,
    manifest,
    manifestBytes,
    manifestSha256: computeBufferSha256Hex(manifestBytes),
    entryPath: realEntryPath,
    entryBytes,
    entrySha256: computeBufferSha256Hex(entryBytes),
    signatureFilePresent,
    signature,
  };
}

export type PluginTrustVerificationFailureCode =
  | "DIRECTORY_ERROR"
  | "INVALID_MANIFEST"
  | "NATIVE_REQUIRES_FIRST_PARTY"
  | "KEYRING_LOCKED"
  | "EMPTY_SIGNATURE"
  | "SIGNATURE_FAILED"
  | "PUBLISHER_KEY_REVOKED"
  | "PUBLISHER_KEY_EXPIRED"
  | "PUBLISHER_KEY_SCOPE_MISMATCH"
  | "BUNDLE_INTEGRITY_FAILED"
  | "UNSIGNED_NOT_PINNED"
  | "DEV_PIN_ENTRY_MISMATCH"
  | "DEV_PIN_MANIFEST_MISMATCH"
  | "DEV_UNSIGNED_CAPABILITY_LOCKED"
  | "INVALID_WASM_BINARY"
  | "EVAL_FAILED"
  | ProofCarryingWasiFailureCode;

export type PluginTrustVerificationSuccess =
  | {
      ok: true;
      trustTier: Extract<WasmPluginTrustTier, "verified-proof-carrying">;
      id: string;
      dir?: string;
      manifest: PluginManifest;
      signature: string;
      entryBytes: Buffer;
      entryPath?: string;
      entrySha256: string;
      manifestSha256: string;
      publisherKeyId: string;
      publisherFingerprintSha256: string;
      proofBundle: ProofCarryingWasiBundle;
      proofCommitmentSha256: string;
      proofAuthorityFingerprintSha256: string;
    }
  | {
      ok: true;
      trustTier: Extract<WasmPluginTrustTier, "first-party">;
      id: string;
      dir?: string;
      manifest: PluginManifest;
      signature: string;
      entryBytes: Buffer;
      entryPath?: string;
      entrySha256: string;
      manifestSha256: string;
      publisherKeyId: string;
      publisherFingerprintSha256: string;
    }
  | {
      ok: true;
      trustTier: Extract<WasmPluginTrustTier, "community-publisher">;
      id: string;
      dir?: string;
      manifest: PluginManifest;
      signature: string;
      entryBytes: Buffer;
      entryPath?: string;
      entrySha256: string;
      manifestSha256: string;
      publisherKeyId: string;
      publisherFingerprintSha256: string;
    }
  | {
      ok: true;
      trustTier: Extract<WasmPluginTrustTier, "dev-unsigned">;
      id: string;
      dir?: string;
      manifest: PluginManifest;
      signature: null;
      entryBytes: Buffer;
      entryPath?: string;
      entrySha256: string;
      manifestSha256: string;
      lockedCapabilities: DevUnsignedLockedCapabilitiesTuple;
    };

export interface PluginTrustVerificationFailure {
  ok: false;
  code: PluginTrustVerificationFailureCode;
  id: string;
  dir?: string;
  reason: string;
}

export type PluginTrustVerificationResult =
  | PluginTrustVerificationSuccess
  | PluginTrustVerificationFailure;

export interface PluginBundleTrustInput {
  manifest: unknown;
  /** Exact raw `manifest.json` bytes when verifying a pinned unsigned dev `.wasm`. */
  manifestBytes?: Uint8Array;
  signature?: string | null;
  entryBytes: Uint8Array;
  evalContext?: PolicyContext;
  runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
  now?: Date;
}

/**
 * Reusable trust-tier verifier interface implemented by `CommunityPublisherKeyring` so
 * `PluginSandbox` and daemon plugin loaders can adopt 3-tier verification cleanly during
 * Track 4 unification without introducing circular imports.
 */
export interface PluginTrustVerifier {
  verifyPluginDirectory(
    pluginDir: string,
    options?: {
      firstPartyPublicKeysPem?: readonly string[];
      evalContext?: PolicyContext;
      runBundledEval?: () => Promise<{ ok: boolean; reason?: string }>;
      now?: Date;
    },
  ): Promise<PluginTrustVerificationResult>;
  verifyPluginBundle(
    bundle: PluginBundleTrustInput,
    options?: { firstPartyPublicKeysPem?: readonly string[] },
  ): Promise<PluginTrustVerificationResult>;
}

export type LoadedVerifiedPlugin =
  | {
      ok: true;
      id: string;
      dir: string;
      manifest: PluginManifest;
      /** Raw `manifest.json` bytes (required when re-verifying SHA-256-pinned `dev-unsigned` `.wasm`). */
      manifestBytes?: Buffer;
      signature: string | null;
      entryBytes: Buffer;
      entryPath: string;
      trustTier?: WasmPluginTrustTier;
      publisherKeyId?: string;
    }
  | {
      ok: false;
      id: string;
      dir: string;
      reason: string;
    };

export interface LoadAndVerifyPluginOptions {
  trustedPublicKeysPem?: readonly string[];
  evalContext?: PolicyContext;
  /**
   * Optional 3-tier trust verifier (`CommunityPublisherKeyring`).
   * Enables `"community-publisher"` and pinned `"dev-unsigned"` trust tiers STRICTLY for
   * WebAssembly (`runtime: "wasm"`) plugins while keeping native JS plugins first-party-only.
   */
  trustVerifier?: PluginTrustVerifier | null;
}

export async function loadAndVerifyPluginDirectory(
  pluginDir: string,
  options: LoadAndVerifyPluginOptions = {},
): Promise<LoadedVerifiedPlugin> {
  const trustedKeys = options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
  if (options.trustVerifier) {
    const verified = await options.trustVerifier.verifyPluginDirectory(pluginDir, {
      firstPartyPublicKeysPem: trustedKeys,
      ...(options.evalContext ? { evalContext: options.evalContext } : {}),
    });
    if (!verified.ok) {
      return {
        ok: false,
        id: verified.id,
        dir: verified.dir ?? resolve(pluginDir),
        reason: verified.reason,
      };
    }
    const dirPath = verified.dir ?? resolve(pluginDir);
    let manifestBytes: Buffer | undefined;
    try {
      manifestBytes = await readFile(join(dirPath, "manifest.json"));
    } catch {
      manifestBytes = undefined;
    }
    return {
      ok: true,
      id: verified.manifest.id,
      dir: dirPath,
      manifest: verified.manifest,
      ...(manifestBytes ? { manifestBytes } : {}),
      signature: verified.signature,
      entryBytes: verified.entryBytes,
      entryPath: verified.entryPath ?? join(dirPath, verified.manifest.entry),
      trustTier: verified.trustTier,
      ...(verified.trustTier === "community-publisher"
        ? { publisherKeyId: verified.publisherKeyId }
        : {}),
    };
  }

  const inspected = await inspectPluginDirectory(pluginDir, { requireSignature: true });
  if (!inspected.ok) {
    return inspected;
  }
  const signature = inspected.signature ?? "";
  const verified = await verifyThirdPartyPlugin({
    manifest: inspected.rawManifest,
    signature,
    entryBytes: inspected.entryBytes,
    trustedPublicKeysPem: trustedKeys,
    ...(options.evalContext ? { evalContext: options.evalContext } : {}),
  });
  if (!verified.ok) {
    return {
      ok: false,
      id: inspected.id,
      dir: inspected.dir,
      reason: verified.reason,
    };
  }

  return {
    ok: true,
    id: verified.manifest.id,
    dir: inspected.dir,
    manifest: verified.manifest,
    signature,
    entryBytes: inspected.entryBytes,
    entryPath: inspected.entryPath,
    trustTier: "first-party",
  };
}

export async function loadAndVerifyAllPlugins(
  pluginsDir: string,
  options: LoadAndVerifyPluginOptions = {},
): Promise<LoadedVerifiedPlugin[]> {
  if (!existsSync(pluginsDir)) return [];
  const entries = await readdir(pluginsDir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && existsSync(join(pluginsDir, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const results: LoadedVerifiedPlugin[] = [];
  for (const name of dirs) {
    results.push(await loadAndVerifyPluginDirectory(join(pluginsDir, name), options));
  }
  return results;
}

export async function checkPluginPlatformSupport(
  options: {
    platform?: NodeJS.Platform;
    runtime?: PluginRuntimeKind;
    probeBwrap?: () => Promise<boolean>;
    probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
    wasmtimeBin?: string;
  } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const platform = options.platform ?? process.platform;
  const runtime = options.runtime ?? "node";
  if (runtime === "wasm") {
    if (platform !== "linux" && platform !== "win32" && platform !== "darwin") {
      return {
        ok: false,
        reason: `WebAssembly plugins require Wasmtime on Linux, Windows, or macOS (unsupported on ${platform}).`,
      };
    }
    const status = options.probeWasmtime
      ? await options.probeWasmtime()
      : await probeWasmtime({
          platform,
          ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
        });
    if (!status.available || !status.wasi03Supported) {
      return {
        ok: false,
        reason:
          status.reason ??
          `Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ (WASI 0.3) is unavailable on this host; refusing WebAssembly plugin activation.`,
      };
    }
    return { ok: true };
  }
  if (platform !== "linux") {
    return {
      ok: false,
      reason: `Sandboxed plugins are Linux-only (require rootless bubblewrap \`bwrap\`; unsupported on ${platform}).`,
    };
  }
  const probe = options.probeBwrap ?? probeBwrapAvailable;
  if (!(await probe())) {
    return {
      ok: false,
      reason: "Rootless bubblewrap (`bwrap`) is unavailable on this host; refusing plugin activation.",
    };
  }
  return { ok: true };
}

/**
 * Probes both plugin sandboxes (Linux rootless `bwrap` for native JS plugins and cross-platform
 * Wasmtime 46+ with WASI 0.3 for WebAssembly plugins) and returns a non-secret status summary.
 */
export async function getPluginSandboxPlatformSummary(
  options: {
    platform?: NodeJS.Platform;
    probeBwrap?: () => Promise<boolean>;
    probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
    wasmtimeBin?: string;
  } = {},
): Promise<PluginSandboxPlatformSummary> {
  const platform = options.platform ?? process.platform;
  const nativeSupported = platform === "linux";
  const [bwrapOk, wasmtime] = await Promise.all([
    nativeSupported
      ? (options.probeBwrap ?? probeBwrapAvailable)().catch(() => false)
      : Promise.resolve(false),
    options.probeWasmtime
      ? options.probeWasmtime()
      : probeWasmtime({
          platform,
          ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
        }),
  ]);
  const nativeBwrap: NativeBwrapSandboxStatus = {
    supported: nativeSupported,
    available: nativeSupported && bwrapOk,
    reason: !nativeSupported
      ? `Native JS plugins require Linux rootless bubblewrap (\`bwrap\`); unsupported on ${platform}.`
      : bwrapOk
        ? null
        : "Rootless bubblewrap (`bwrap`) is unavailable on this host.",
  };
  return {
    platform,
    nativeBwrap,
    wasmtime,
    summary: buildPluginSandboxSummaryText(platform, nativeBwrap, wasmtime),
  };
}
