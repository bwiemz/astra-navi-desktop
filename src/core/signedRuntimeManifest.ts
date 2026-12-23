import { createHash, createPublicKey, sign, timingSafeEqual, verify } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { DEFAULT_TRUSTED_PLUGIN_KEYS_PEM } from "./pluginWasmMeta.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Unified Ed25519-signed runtime manifest (`P4-6b`), sealed TUF anti-rollback floor
 * (`update-floor.enc`), pinned HTTPS artifact fetcher with strict cross-origin redirect
 * blocking, atomic `openNoFollow` staging, and pre-spawn constant-time SHA-256 verification.
 *
 * Covers:
 * - Desktop application installers & delta updates (`kind: "app"`)
 * - Opt-in verified Wasmtime runtime archives (`kind: "wasmtime"`)
 * - Verified `llama-server` GPU runtime plugins (`kind: "llama-server"`)
 * - Companion protocol version & graceful capability negotiation (`kind: "companion"`)
 */

/** Sealed TUF anti-rollback floor filename stored inside `EncryptedStore`'s `dataDir`. */
export const UPDATE_FLOOR_SEALED_FILE = "update-floor.enc" as const;

/** Current schema version for `SignedRuntimeManifest`. */
export const SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION = 1 as const;

/**
 * Domain-separation prefix prepended before Ed25519 signing/verification so a plugin
 * manifest or SHA256SUMS signature can never substitute for a `SignedRuntimeManifest`.
 */
export const SIGNED_RUNTIME_MANIFEST_CONTEXT = "astra-navi signed runtime manifest v1\n" as const;

/**
 * Domain-separation prefix prepended before Ed25519 signing/verification of a detached
 * online timestamp attestation (`TUF` two-key split). A timestamp key can only refresh
 * freshness metadata over an already root-signed manifest and never modify artifacts.
 */
export const SIGNED_MANIFEST_TIMESTAMP_CONTEXT =
  "astra-navi signed runtime manifest timestamp v1\n" as const;

/** Pinned Ed25519 SPKI public key for unattended online manifest timestamp renewal. */
export const BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAPf9HA1NeCtHxriUkO2NgPwfPpz1VDCPWStb6WJG/vIs=\n-----END PUBLIC KEY-----\n" as const;

/** Default trusted Ed25519 timestamp public keys pinned in the application. */
export const DEFAULT_TRUSTED_TIMESTAMP_PUBLIC_KEYS_PEM: readonly string[] = [
  BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM,
];

/** Strict upper bound on manifest validity window (`expiresAt - issuedAt <= 30 days`). */
export const MAX_MANIFEST_LIFETIME_DAYS = 30 as const;
export const MAX_MANIFEST_LIFETIME_MS = MAX_MANIFEST_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

/**
 * Strict upper bound on how long the online timestamp key may extend an existing root-signed
 * base manifest (`180 days`) before a fresh root-key signature is required (`TUF` compromise cap).
 */
export const MAX_ROOT_MANIFEST_AGE_DAYS = 180 as const;
export const MAX_ROOT_MANIFEST_AGE_MS = MAX_ROOT_MANIFEST_AGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Proactive warning threshold (`150 days`, 30 days before `MAX_ROOT_MANIFEST_AGE_DAYS`) so
 * operators and users receive advance notice before a root-signed base manifest ages out.
 */
export const ROOT_MANIFEST_RENEWAL_WARNING_DAYS = 150 as const;
export const ROOT_MANIFEST_RENEWAL_WARNING_MS =
  ROOT_MANIFEST_RENEWAL_WARNING_DAYS * 24 * 60 * 60 * 1000;

/** Computes the canonical SHA-256 hex fingerprint of an Ed25519 SPKI public key (DER form). */
export function computeEd25519PublicKeyFingerprint(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

/** Canonical `timestampAttestation.keyId` derived from a pinned Ed25519 SPKI timestamp public key. */
export function computeTimestampKeyId(publicKeyPem: string): string {
  return `timestamp-${computeEd25519PublicKeyFingerprint(publicKeyPem).slice(0, 16)}`;
}

/** Default tolerated clock skew when checking `issuedAt` against wall-clock time. */
export const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Default trusted Ed25519 release public keys pinned in the application. */
export const DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM: readonly string[] =
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;

/** Default pinned HTTPS URL for official Astra Navi runtime manifests. */
export const DEFAULT_SIGNED_MANIFEST_URL =
  "https://github.com/bwiemz/astra-navi-desktop/releases/latest/download/runtime-manifest.json" as const;

/** Default pinned GitHub release asset CDN origins accepted on HTTPS redirects from `github.com`. */
export const DEFAULT_GITHUB_RELEASE_REDIRECT_ORIGINS: readonly string[] = [
  "https://objects.githubusercontent.com",
  "https://release-assets.githubusercontent.com",
];

/** Default maximum artifact download size (512 MiB). */
export const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

/** Default maximum same-origin redirect hops during pinned download. */
const DEFAULT_MAX_SAME_ORIGIN_REDIRECTS = 3;

const HASH_CHUNK_BYTES = 256 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type SignedRuntimeArtifactKind = "app" | "wasmtime" | "llama-server" | "companion";
export type SignedRuntimePlatform = "linux" | "win32" | "darwin" | "android" | "ios";
export type SignedRuntimeArch = "x64" | "arm64" | "universal";
export type SignedRuntimeArtifactFormat =
  | "exe"
  | "nsis"
  | "dmg"
  | "zip"
  | "tar.xz"
  | "tar.gz"
  | "tar"
  | "AppImage"
  | "deb"
  | "rpm"
  | "apk"
  | "binary";
export type OsSignaturePolicy =
  | "authenticode"
  | "codesign-notarized"
  | "ed25519-only"
  | "apk-v3";
export type SignedRuntimeGpuBackend = "cuda" | "vulkan" | "metal" | "rocm" | "cpu";

export interface PinnedOriginRule {
  origin: string;
  pathPrefixes: readonly string[];
}

export const DEFAULT_PINNED_ARTIFACT_ORIGINS: Readonly<
  Record<SignedRuntimeArtifactKind, readonly PinnedOriginRule[]>
> = {
  app: [
    {
      origin: "https://github.com",
      pathPrefixes: ["/bwiemz/astra-navi-desktop/releases/download/"],
    },
  ],
  wasmtime: [
    {
      origin: "https://github.com",
      pathPrefixes: [
        "/bytecodealliance/wasmtime/releases/download/",
        "/bwiemz/astra-navi-desktop/releases/download/",
      ],
    },
  ],
  "llama-server": [
    {
      origin: "https://github.com",
      pathPrefixes: [
        "/ggml-org/llama.cpp/releases/download/",
        "/bwiemz/astra-navi-desktop/releases/download/",
      ],
    },
  ],
  companion: [
    {
      origin: "https://github.com",
      pathPrefixes: ["/bwiemz/astra-navi-desktop/releases/download/"],
    },
  ],
};

export const DEFAULT_PINNED_MANIFEST_ORIGINS: readonly PinnedOriginRule[] = [
  {
    origin: "https://github.com",
    pathPrefixes: [
      "/bwiemz/astra-navi-desktop/releases/latest/download/",
      "/bwiemz/astra-navi-desktop/releases/download/",
    ],
  },
];

export interface ParsedRuntimeSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseRuntimeSemver(version: string): ParsedRuntimeSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  for (const id of prerelease) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      return null;
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

/** SemVer 2.0.0 comparison (prerelease-aware). Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareRuntimeSemver(a: string, b: string): number {
  const pa = parseRuntimeSemver(a);
  const pb = parseRuntimeSemver(b);
  if (!pa || !pb) return 0;
  const coreDiff = pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
  if (coreDiff !== 0) return coreDiff;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").toLowerCase();
}

export function constantTimeSha256Equal(actualHex: string, expectedHex: string): boolean {
  const aClean = actualHex.trim().toLowerCase();
  const bClean = expectedHex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(aClean) || !SHA256_HEX_RE.test(bClean)) return false;
  const aBuf = Buffer.from(aClean, "hex");
  const bBuf = Buffer.from(bClean, "hex");
  return aBuf.length === 32 && bBuf.length === 32 && timingSafeEqual(aBuf, bBuf);
}

export function verifyBytesSha256(
  bytes: Uint8Array,
  expectedSha256Hex: string,
): { ok: boolean; actualSha256: string; reason?: string } {
  const actualSha256 = computeSha256Hex(bytes);
  const normalized = expectedSha256Hex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    return {
      ok: false,
      actualSha256,
      reason: "Expected SHA-256 digest is missing or malformed (must be 64 hex characters).",
    };
  }
  if (!constantTimeSha256Equal(actualSha256, normalized)) {
    return {
      ok: false,
      actualSha256,
      reason: `SHA-256 mismatch (expected ${normalized}, got ${actualSha256}).`,
    };
  }
  return { ok: true, actualSha256 };
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeArchiveRelativePath(relPath: string): boolean {
  if (!relPath || hasControlChars(relPath)) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const normalized = relPath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return true;
}

/**
 * Validates that `rawUrl` is a clean HTTPS URL strictly matching one of the pinned origin +
 * path-prefix rules. Rejects credentials, backslashes, `..` / `%2e` traversal, non-HTTPS
 * schemes, and any host outside the pinned origins.
 */
export function validatePinnedHttpsUrl(
  rawUrl: unknown,
  rules: readonly PinnedOriginRule[],
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChars(trimmed) || trimmed.includes("\\") || /%2e/i.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname.includes("..")
  ) {
    return null;
  }
  const normalizedOrigin = parsed.origin.toLowerCase();
  for (const rule of rules) {
    let ruleUrl: URL;
    try {
      ruleUrl = new URL(rule.origin);
    } catch {
      continue;
    }
    if (ruleUrl.protocol !== "https:") continue;
    if (normalizedOrigin !== ruleUrl.origin.toLowerCase()) continue;
    for (const prefix of rule.pathPrefixes) {
      if (parsed.pathname.startsWith(prefix)) {
        const suffix = parsed.pathname.slice(prefix.length);
        const segments = suffix.split("/").filter(Boolean);
        if (segments.length >= 1) {
          return parsed.toString();
        }
      }
    }
  }
  return null;
}

export function validatePinnedArtifactUrl(
  rawUrl: unknown,
  kind: SignedRuntimeArtifactKind,
  extraRules?: Readonly<Partial<Record<SignedRuntimeArtifactKind, readonly PinnedOriginRule[]>>>,
): string | null {
  const rules = extraRules?.[kind] ?? DEFAULT_PINNED_ARTIFACT_ORIGINS[kind];
  return validatePinnedHttpsUrl(rawUrl, rules);
}

const PinnedReleaseUrlSchema = z.string().refine((raw) => {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed) || trimmed.includes("\\") || /%2e/i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "github.com" &&
      parsed.port === "" &&
      !parsed.username &&
      !parsed.password &&
      parsed.search === "" &&
      parsed.hash === "" &&
      !parsed.pathname.includes("..") &&
      (parsed.pathname === "/bwiemz/astra-navi-desktop/releases" ||
        parsed.pathname.startsWith("/bwiemz/astra-navi-desktop/releases/"))
    );
  } catch {
    return false;
  }
}, "releaseUrl must be a pinned official HTTPS GitHub release URL");

export const CompanionCapabilitySpecSchema = z.object({
  name: z.string().regex(SAFE_ID_RE),
  minProtocolVersion: z.number().int().min(1),
  essential: z.boolean().optional(),
});

export type CompanionCapabilitySpec = z.infer<typeof CompanionCapabilitySpecSchema>;

export const SignedRuntimeArtifactSchema = z.object({
  kind: z.enum(["app", "wasmtime", "llama-server", "companion"]),
  id: z.string().regex(SAFE_ID_RE),
  version: z.string().min(1).max(64),
  platform: z.enum(["linux", "win32", "darwin", "android", "ios"]),
  arch: z.enum(["x64", "arm64", "universal"]),
  format: z
    .enum([
      "exe",
      "nsis",
      "dmg",
      "zip",
      "tar.xz",
      "tar.gz",
      "tar",
      "AppImage",
      "deb",
      "rpm",
      "apk",
      "binary",
    ])
    .optional(),
  url: z.string().min(1).max(2048),
  sha256: z
    .string()
    .regex(SHA256_HEX_RE, "sha256 must be a 64-character hex string")
    .transform((v) => v.toLowerCase()),
  sizeBytes: z.number().int().positive().optional(),
  extractedBinaryPath: z
    .string()
    .refine(isSafeArchiveRelativePath, "extractedBinaryPath must be a safe relative path")
    .optional(),
  extractedBinarySha256: z
    .string()
    .regex(SHA256_HEX_RE, "extractedBinarySha256 must be a 64-character hex string")
    .transform((v) => v.toLowerCase())
    .optional(),
  osSignaturePolicy: z.enum(["authenticode", "codesign-notarized", "ed25519-only", "apk-v3"]),
  publisherName: z.string().min(1).max(256).optional(),
  appleTeamId: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
  deltaFromVersion: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "deltaFromVersion must be valid SemVer")
    .optional(),
  blockmapUrl: z.string().min(1).max(2048).optional(),
  blockmapSha256: z
    .string()
    .regex(SHA256_HEX_RE, "blockmapSha256 must be a 64-character hex string")
    .transform((v) => v.toLowerCase())
    .optional(),
  gpuBackend: z.enum(["cuda", "vulkan", "metal", "rocm", "cpu"]).optional(),
});

export type SignedRuntimeArtifact = z.infer<typeof SignedRuntimeArtifactSchema>;

export const UnsignedSignedRuntimeManifestSchema = z.object({
  schemaVersion: z.literal(SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION),
  sequenceNumber: z.number().int().min(1),
  issuedAt: z.string().min(1).max(64),
  expiresAt: z.string().min(1).max(64),
  appVersion: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "appVersion must be valid SemVer"),
  tag: z.string().min(1).max(128),
  releaseUrl: PinnedReleaseUrlSchema,
  minCompanionProtocolVersion: z.number().int().min(1),
  minimumSafeVersion: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "minimumSafeVersion must be valid SemVer")
    .optional(),
  rollbackFloor: z.number().int().min(1).optional(),
  companionCapabilities: z.array(CompanionCapabilitySpecSchema).optional(),
  keyId: z.string().regex(SAFE_ID_RE).optional(),
  artifacts: z.array(SignedRuntimeArtifactSchema).min(1),
});

export type UnsignedSignedRuntimeManifest = z.infer<typeof UnsignedSignedRuntimeManifestSchema>;

export const UnsignedManifestTimestampAttestationSchema = z.object({
  schemaVersion: z.literal(1),
  manifestSha256: z.string().regex(SHA256_HEX_RE, "manifestSha256 must be 64 hex chars"),
  sequenceNumber: z.number().int().min(1),
  issuedAt: z.string().min(1).max(64),
  expiresAt: z.string().min(1).max(64),
  keyId: z.string().regex(SAFE_ID_RE).optional(),
});

export type UnsignedManifestTimestampAttestation = z.infer<
  typeof UnsignedManifestTimestampAttestationSchema
>;

export const ManifestTimestampAttestationSchema =
  UnsignedManifestTimestampAttestationSchema.extend({
    signature: z.string().min(1).max(512),
  });

export type ManifestTimestampAttestation = z.infer<typeof ManifestTimestampAttestationSchema>;

export const SignedRuntimeManifestSchema = UnsignedSignedRuntimeManifestSchema.extend({
  signature: z.string().min(1).max(512),
  /** Optional online timestamp attestation (TUF two-key split; outside root signature payload). */
  timestampAttestation: ManifestTimestampAttestationSchema.optional(),
});

export type SignedRuntimeManifest = z.infer<typeof SignedRuntimeManifestSchema>;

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

/**
 * Serializes the unsigned manifest to canonical sorted-key UTF-8 JSON prefixed with the
 * `SIGNED_RUNTIME_MANIFEST_CONTEXT` domain-separation header.
 */
export function canonicalizeRuntimeManifestPayload(
  manifest: UnsignedSignedRuntimeManifest,
): Buffer {
  const canonicalJson = JSON.stringify(canonicalSortValue(manifest));
  return Buffer.concat([
    Buffer.from(SIGNED_RUNTIME_MANIFEST_CONTEXT, "utf8"),
    Buffer.from(canonicalJson, "utf8"),
  ]);
}

/** Signs an unsigned `SignedRuntimeManifest` with an Ed25519 PKCS#8 private key PEM. */
export function signRuntimeManifest(
  unsigned: UnsignedSignedRuntimeManifest,
  privateKeyPem: string,
): SignedRuntimeManifest {
  const parsed = UnsignedSignedRuntimeManifestSchema.parse(unsigned);
  const payload = canonicalizeRuntimeManifestPayload(parsed);
  const signature = sign(null, payload, privateKeyPem).toString("base64");
  return { ...parsed, signature };
}

/** SHA-256 hex digest of the canonical base manifest payload bound by `timestampAttestation`. */
export function computeRuntimeManifestSha256(unsigned: UnsignedSignedRuntimeManifest): string {
  const parsed = UnsignedSignedRuntimeManifestSchema.parse(unsigned);
  return createHash("sha256")
    .update(canonicalizeRuntimeManifestPayload(parsed))
    .digest("hex");
}

/** Canonical domain-separated bytes signed by the online manifest timestamp key. */
export function canonicalizeTimestampAttestationPayload(
  attestation: UnsignedManifestTimestampAttestation,
): Buffer {
  const canonicalJson = JSON.stringify(canonicalSortValue(attestation));
  return Buffer.concat([
    Buffer.from(SIGNED_MANIFEST_TIMESTAMP_CONTEXT, "utf8"),
    Buffer.from(canonicalJson, "utf8"),
  ]);
}

/** Signs a `ManifestTimestampAttestation` with the dedicated Ed25519 online timestamp key. */
export function signManifestTimestampAttestation(
  unsigned: UnsignedManifestTimestampAttestation,
  privateKeyPem: string,
): ManifestTimestampAttestation {
  const parsed = UnsignedManifestTimestampAttestationSchema.parse(unsigned);
  const payload = canonicalizeTimestampAttestationPayload(parsed);
  const signature = sign(null, payload, privateKeyPem).toString("base64");
  return { ...parsed, signature };
}

/** Effective monotonic sequence and freshness timestamps across base manifest & timestamp attestation. */
export function effectiveManifestFreshness(
  manifest: Pick<SignedRuntimeManifest, "sequenceNumber" | "issuedAt" | "expiresAt" | "timestampAttestation">,
): { sequenceNumber: number; issuedAt: string; expiresAt: string } {
  const ts = manifest.timestampAttestation;
  if (!ts) {
    return {
      sequenceNumber: manifest.sequenceNumber,
      issuedAt: manifest.issuedAt,
      expiresAt: manifest.expiresAt,
    };
  }
  return {
    sequenceNumber: ts.sequenceNumber,
    issuedAt: ts.issuedAt,
    expiresAt: ts.expiresAt,
  };
}

export interface UpdateFloorState {
  version: 1;
  sequenceNumber: number;
  /** Monotonic floor for the root-signed base manifest `sequenceNumber` (distinct from online timestamp seq). */
  rootSequenceNumber?: number;
  minInstalledVersion: string;
  lastManifestIssuedAt: string;
  updatedAt: string;
}

const UpdateFloorStateSchema = z.object({
  version: z.literal(1),
  sequenceNumber: z.number().int().min(1),
  rootSequenceNumber: z.number().int().min(1).optional(),
  minInstalledVersion: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "minInstalledVersion must be valid SemVer"),
  lastManifestIssuedAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});

export type VerifyManifestFailureCode =
  | "NO_TRUSTED_KEYS"
  | "INVALID_SCHEMA"
  | "UNTRUSTED_URL"
  | "INVALID_TIMESTAMPS"
  | "LIFETIME_EXCEEDED"
  | "MANIFEST_EXPIRED"
  | "ISSUED_IN_FUTURE"
  | "SIGNATURE_FAILED"
  | "VERSION_ROLLBACK"
  | "SEQUENCE_ROLLBACK"
  | "TIMESTAMP_ROLLBACK";

export interface VerifySignedRuntimeManifestOptions {
  /** Trusted Ed25519 SPKI public keys PEM (defaults to pinned app release key). */
  trustedPublicKeysPem?: readonly string[];
  /** Trusted Ed25519 SPKI public keys PEM for `timestampAttestation` (TUF two-key split). */
  trustedTimestampPublicKeysPem?: readonly string[];
  /** Currently installed app SemVer; when provided, refuses downgrades below it. */
  currentVersion?: string;
  /** Sealed TUF anti-rollback floor previously loaded from `update-floor.enc`. */
  floorState?: UpdateFloorState | null;
  /** Clock provider in epoch ms (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Tolerated future clock skew on `issuedAt` (defaults to 5 minutes). */
  maxClockSkewMs?: number;
  /** Optional custom pinned HTTPS origin rules per artifact kind (for tests/mirrors). */
  pinnedArtifactOrigins?: Readonly<
    Partial<Record<SignedRuntimeArtifactKind, readonly PinnedOriginRule[]>>
  >;
}

export type VerifySignedRuntimeManifestResult =
  | {
      ok: true;
      manifest: SignedRuntimeManifest;
      updateAvailable: boolean;
      issuedAtMs: number;
      expiresAtMs: number;
      /** Set when the base root-signed manifest reaches >= 150 days of its 180-day maximum age. */
      rootRenewalWarning?: string;
      rootAgeDays?: number;
      daysUntilRootCap?: number;
    }
  | {
      ok: false;
      code: VerifyManifestFailureCode;
      reason: string;
    };

/**
 * Verifies a `SignedRuntimeManifest` fail-closed:
 * 1. Validates strict schema, pinned HTTPS artifact URLs, and 64-hex SHA-256 digests.
 * 2. Enforces `expiresAt > issuedAt` and strictly `expiresAt - issuedAt <= 30 days`.
 * 3. Enforces wall-clock freshness (`now < expiresAt`, `issuedAt <= now + skew`).
 * 4. Verifies Ed25519 signature against pinned trusted public keys with domain separation.
 * 5. Enforces SemVer non-downgrade and TUF monotonic `sequenceNumber` anti-rollback floor.
 */
export function verifySignedRuntimeManifest(
  rawManifest: unknown,
  options: VerifySignedRuntimeManifestOptions = {},
): VerifySignedRuntimeManifestResult {
  const keys = options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM;
  if (!Array.isArray(keys) || keys.length === 0) {
    return {
      ok: false,
      code: "NO_TRUSTED_KEYS",
      reason: "No trusted Ed25519 public keys configured for SignedRuntimeManifest verification.",
    };
  }

  const parsed = SignedRuntimeManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_SCHEMA",
      reason: `SignedRuntimeManifest failed schema validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ")}`,
    };
  }
  const manifest = parsed.data;

  // Validate every artifact URL & optional blockmap URL against pinned HTTPS origins.
  for (const artifact of manifest.artifacts) {
    const pinnedUrl = validatePinnedArtifactUrl(
      artifact.url,
      artifact.kind,
      options.pinnedArtifactOrigins,
    );
    if (!pinnedUrl || pinnedUrl !== artifact.url) {
      return {
        ok: false,
        code: "UNTRUSTED_URL",
        reason: `Artifact "${artifact.id}" (${artifact.kind}) URL is not on a pinned HTTPS origin.`,
      };
    }
    if (artifact.blockmapUrl !== undefined) {
      const pinnedBlockmap = validatePinnedArtifactUrl(
        artifact.blockmapUrl,
        artifact.kind,
        options.pinnedArtifactOrigins,
      );
      if (!pinnedBlockmap || pinnedBlockmap !== artifact.blockmapUrl) {
        return {
          ok: false,
          code: "UNTRUSTED_URL",
          reason: `Artifact "${artifact.id}" blockmapUrl is not on a pinned HTTPS origin.`,
        };
      }
      if (!artifact.blockmapSha256) {
        return {
          ok: false,
          code: "INVALID_SCHEMA",
          reason: `Artifact "${artifact.id}" declares blockmapUrl without blockmapSha256.`,
        };
      }
    }
  }

  // Validate base manifest timestamps and strict <= 30-day lifetime window.
  const baseIssuedAtMs = Date.parse(manifest.issuedAt);
  const baseExpiresAtMs = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(baseIssuedAtMs) || !Number.isFinite(baseExpiresAtMs)) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMPS",
      reason: "Manifest issuedAt or expiresAt is not a valid ISO 8601 timestamp.",
    };
  }
  if (baseExpiresAtMs <= baseIssuedAtMs) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMPS",
      reason: "Manifest expiresAt must be strictly later than issuedAt.",
    };
  }
  const baseLifetimeMs = baseExpiresAtMs - baseIssuedAtMs;
  if (baseLifetimeMs > MAX_MANIFEST_LIFETIME_MS) {
    const days = (baseLifetimeMs / (24 * 60 * 60 * 1000)).toFixed(1);
    return {
      ok: false,
      code: "LIFETIME_EXCEEDED",
      reason: `Refused manifest with lifetime ${days} days (strict maximum is ${MAX_MANIFEST_LIFETIME_DAYS} days).`,
    };
  }

  // Verify base Ed25519 root signature over canonical unsigned payload (excluding timestampAttestation).
  const sigBytes = Buffer.from(manifest.signature.trim(), "base64");
  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "SignedRuntimeManifest signature is not a 64-byte Ed25519 signature.",
    };
  }
  const { signature: _sig, timestampAttestation, ...unsigned } = manifest;
  void _sig;
  const payload = canonicalizeRuntimeManifestPayload(unsigned);
  let sigVerified = false;
  for (const keyPem of keys) {
    try {
      if (verify(null, payload, keyPem, sigBytes)) {
        sigVerified = true;
        break;
      }
    } catch {
      // Try next configured trusted key.
    }
  }
  if (!sigVerified) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "SignedRuntimeManifest Ed25519 signature verification failed.",
    };
  }

  // Determine effective freshness (base manifest, or verified detached timestampAttestation).
  const now = (options.nowMs ?? Date.now)();
  const maxSkew = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  let effectiveSeq = manifest.sequenceNumber;
  let effectiveIssuedAt = manifest.issuedAt;
  let effectiveIssuedAtMs = baseIssuedAtMs;
  let effectiveExpiresAtMs = baseExpiresAtMs;
  let verifiedManifest: SignedRuntimeManifest = manifest;

  if (timestampAttestation) {
    const tsKeys =
      options.trustedTimestampPublicKeysPem ?? DEFAULT_TRUSTED_TIMESTAMP_PUBLIC_KEYS_PEM;
    const baseStillValid = now < baseExpiresAtMs && baseIssuedAtMs <= now + maxSkew;
    const pinnedTsKeyIds = new Set<string>();
    for (const keyPem of tsKeys) {
      try {
        pinnedTsKeyIds.add(computeTimestampKeyId(keyPem));
      } catch {
        // ignore malformed key entry
      }
    }
    const isUnknownRotatedTimestampKey =
      typeof timestampAttestation.keyId === "string" &&
      timestampAttestation.keyId.trim().length > 0 &&
      !pinnedTsKeyIds.has(timestampAttestation.keyId.trim());

    if (!Array.isArray(tsKeys) || tsKeys.length === 0) {
      if (baseStillValid) {
        verifiedManifest = { ...unsigned, signature: manifest.signature };
      } else {
        return {
          ok: false,
          code: "NO_TRUSTED_KEYS",
          reason: "No trusted Ed25519 public keys configured for timestampAttestation verification.",
        };
      }
    } else {
      const baseSha256 = createHash("sha256").update(payload).digest("hex");
      if (timestampAttestation.manifestSha256.toLowerCase() !== baseSha256) {
        return {
          ok: false,
          code: "SIGNATURE_FAILED",
          reason: "timestampAttestation manifestSha256 does not match base SignedRuntimeManifest.",
        };
      }
      const tsIssuedAtMs = Date.parse(timestampAttestation.issuedAt);
      const tsExpiresAtMs = Date.parse(timestampAttestation.expiresAt);
      if (!Number.isFinite(tsIssuedAtMs) || !Number.isFinite(tsExpiresAtMs)) {
        return {
          ok: false,
          code: "INVALID_TIMESTAMPS",
          reason: "timestampAttestation issuedAt or expiresAt is not a valid ISO 8601 timestamp.",
        };
      }
      if (tsExpiresAtMs <= tsIssuedAtMs) {
        return {
          ok: false,
          code: "INVALID_TIMESTAMPS",
          reason: "timestampAttestation expiresAt must be strictly later than issuedAt.",
        };
      }
      if (tsExpiresAtMs - tsIssuedAtMs > MAX_MANIFEST_LIFETIME_MS) {
        const days = ((tsExpiresAtMs - tsIssuedAtMs) / (24 * 60 * 60 * 1000)).toFixed(1);
        return {
          ok: false,
          code: "LIFETIME_EXCEEDED",
          reason: `Refused timestampAttestation with lifetime ${days} days (strict maximum is ${MAX_MANIFEST_LIFETIME_DAYS} days).`,
        };
      }
      if (tsIssuedAtMs < baseIssuedAtMs) {
        return {
          ok: false,
          code: "TIMESTAMP_ROLLBACK",
          reason: "Refused timestampAttestation issued earlier than the base SignedRuntimeManifest.",
        };
      }
      if (
        timestampAttestation.sequenceNumber < manifest.sequenceNumber ||
        (manifest.rollbackFloor !== undefined &&
          timestampAttestation.sequenceNumber < manifest.rollbackFloor)
      ) {
        return {
          ok: false,
          code: "SEQUENCE_ROLLBACK",
          reason: "Refused timestampAttestation with sequenceNumber below base manifest or rollbackFloor.",
        };
      }
      const tsSigBytes = Buffer.from(timestampAttestation.signature.trim(), "base64");
      if (tsSigBytes.length !== 64) {
        return {
          ok: false,
          code: "SIGNATURE_FAILED",
          reason: "timestampAttestation signature is not a 64-byte Ed25519 signature.",
        };
      }
      const { signature: _tsSig, ...tsUnsigned } = timestampAttestation;
      void _tsSig;
      const tsPayload = canonicalizeTimestampAttestationPayload(tsUnsigned);
      let tsVerified = false;
      for (const keyPem of tsKeys) {
        try {
          if (verify(null, tsPayload, keyPem, tsSigBytes)) {
            tsVerified = true;
            break;
          }
        } catch {
          // Try next configured trusted key.
        }
      }
      if (!tsVerified) {
        // Key-rotation grace path: if the attestation was signed by an unrecognized rotated
        // timestamp key while the root-signed base manifest is still unexpired, fall back to
        // the authenticated base manifest rather than blocking updates on older app builds.
        if (baseStillValid && isUnknownRotatedTimestampKey) {
          verifiedManifest = { ...unsigned, signature: manifest.signature };
        } else {
          return {
            ok: false,
            code: "SIGNATURE_FAILED",
            reason: "timestampAttestation Ed25519 signature verification failed.",
          };
        }
      } else {
        if (
          now - baseIssuedAtMs > MAX_ROOT_MANIFEST_AGE_MS ||
          tsIssuedAtMs - baseIssuedAtMs > MAX_ROOT_MANIFEST_AGE_MS
        ) {
          return {
            ok: false,
            code: "MANIFEST_EXPIRED",
            reason: `Refused timestampAttestation extending a root-signed manifest older than ${MAX_ROOT_MANIFEST_AGE_DAYS} days (base issuedAt ${manifest.issuedAt}).`,
          };
        }
        if (now >= tsExpiresAtMs) {
          return {
            ok: false,
            code: "MANIFEST_EXPIRED",
            reason: `Refused expired timestampAttestation (expired at ${timestampAttestation.expiresAt}).`,
          };
        }
        if (tsIssuedAtMs > now + maxSkew) {
          return {
            ok: false,
            code: "ISSUED_IN_FUTURE",
            reason: `Refused timestampAttestation issued in the future (${timestampAttestation.issuedAt}).`,
          };
        }
        effectiveSeq = timestampAttestation.sequenceNumber;
        effectiveIssuedAt = timestampAttestation.issuedAt;
        effectiveIssuedAtMs = tsIssuedAtMs;
        effectiveExpiresAtMs = tsExpiresAtMs;
      }
    }
  } else {
    if (now >= baseExpiresAtMs) {
      return {
        ok: false,
        code: "MANIFEST_EXPIRED",
        reason: `Refused expired SignedRuntimeManifest (expired at ${manifest.expiresAt}).`,
      };
    }
    if (baseIssuedAtMs > now + maxSkew) {
      return {
        ok: false,
        code: "ISSUED_IN_FUTURE",
        reason: `Refused SignedRuntimeManifest issued in the future (${manifest.issuedAt}).`,
      };
    }
  }

  // Enforce manifest's own minimumSafeVersion & rollbackFloor self-consistency invariants.
  if (
    manifest.minimumSafeVersion !== undefined &&
    compareRuntimeSemver(manifest.appVersion, manifest.minimumSafeVersion) < 0
  ) {
    return {
      ok: false,
      code: "VERSION_ROLLBACK",
      reason: `Refused manifest with appVersion v${manifest.appVersion} below declared minimumSafeVersion v${manifest.minimumSafeVersion}.`,
    };
  }
  if (manifest.rollbackFloor !== undefined && manifest.sequenceNumber < manifest.rollbackFloor) {
    return {
      ok: false,
      code: "SEQUENCE_ROLLBACK",
      reason: `Refused manifest with sequenceNumber ${manifest.sequenceNumber} below declared rollbackFloor ${manifest.rollbackFloor}.`,
    };
  }

  // Enforce SemVer non-downgrade against current installed app version.
  let updateAvailable = false;
  if (options.currentVersion !== undefined) {
    if (!parseRuntimeSemver(options.currentVersion)) {
      return {
        ok: false,
        code: "INVALID_SCHEMA",
        reason: "Current application version is not valid SemVer.",
      };
    }
    const cmp = compareRuntimeSemver(manifest.appVersion, options.currentVersion);
    if (cmp < 0) {
      return {
        ok: false,
        code: "VERSION_ROLLBACK",
        reason: `Refused manifest offering older version v${manifest.appVersion} than installed v${options.currentVersion}.`,
      };
    }
    updateAvailable = cmp > 0;
  }

  // Enforce TUF anti-rollback floor persisted in sealed `update-floor.enc`.
  const floor = options.floorState;
  if (floor) {
    if (effectiveSeq < floor.sequenceNumber) {
      return {
        ok: false,
        code: "SEQUENCE_ROLLBACK",
        reason: `Refused TUF rollback: manifest sequenceNumber ${effectiveSeq} is below sealed floor ${floor.sequenceNumber}.`,
      };
    }
    if (
      floor.rootSequenceNumber !== undefined &&
      manifest.sequenceNumber < floor.rootSequenceNumber
    ) {
      return {
        ok: false,
        code: "SEQUENCE_ROLLBACK",
        reason: `Refused TUF root-manifest rollback: base sequenceNumber ${manifest.sequenceNumber} is below sealed root floor ${floor.rootSequenceNumber}.`,
      };
    }
    if (compareRuntimeSemver(manifest.appVersion, floor.minInstalledVersion) < 0) {
      return {
        ok: false,
        code: "VERSION_ROLLBACK",
        reason: `Refused TUF rollback: manifest appVersion v${manifest.appVersion} is below sealed floor v${floor.minInstalledVersion}.`,
      };
    }
    const floorIssuedMs = Date.parse(floor.lastManifestIssuedAt);
    if (Number.isFinite(floorIssuedMs) && effectiveIssuedAtMs < floorIssuedMs) {
      return {
        ok: false,
        code: "TIMESTAMP_ROLLBACK",
        reason: `Refused TUF rollback: manifest issuedAt (${effectiveIssuedAt}) precedes sealed floor (${floor.lastManifestIssuedAt}).`,
      };
    }
  }

  const rootAgeMs = Math.max(0, now - baseIssuedAtMs);
  const rootWarning =
    rootAgeMs >= ROOT_MANIFEST_RENEWAL_WARNING_MS
      ? (() => {
          const rootAgeDays = Math.floor(rootAgeMs / (24 * 60 * 60 * 1000));
          const daysUntilRootCap = Math.max(
            0,
            Math.ceil((MAX_ROOT_MANIFEST_AGE_MS - rootAgeMs) / (24 * 60 * 60 * 1000)),
          );
          const rootCapIso = new Date(baseIssuedAtMs + MAX_ROOT_MANIFEST_AGE_MS)
            .toISOString()
            .slice(0, 10);
          return {
            rootAgeDays,
            daysUntilRootCap,
            rootRenewalWarning: `Base root-signed runtime manifest is ${rootAgeDays} days old (${daysUntilRootCap} day(s) left before the ${MAX_ROOT_MANIFEST_AGE_DAYS}-day cap on ${rootCapIso}). Re-sign with the offline release key or publish a new release (see docs/RELEASING.md).`,
          };
        })()
      : null;

  return {
    ok: true,
    manifest: verifiedManifest,
    updateAvailable,
    issuedAtMs: effectiveIssuedAtMs,
    expiresAtMs: effectiveExpiresAtMs,
    ...(rootWarning ?? {}),
  };
}

// ---------- Sealed TUF Anti-Rollback Floor (`update-floor.enc`) ----------

export interface UpdateFloorStoreOptions {
  /** Unlocked `EncryptedStore` used to seal `update-floor.enc` (never plaintext!). */
  encryptedStore: EncryptedStore;
  /** Optional clock provider for `updatedAt` timestamps. */
  nowMs?: () => number;
}

/**
 * Monotonic TUF anti-rollback floor persisted exclusively sealed inside `update-floor.enc`
 * via `EncryptedStore` / `SealedDocument` (ZERO plaintext writes in `dataDir`).
 *
 * Fails closed if `update-floor.enc` is tampered, unreadable, or corrupt instead of
 * silently resetting the anti-rollback floor back to zero.
 */
export class UpdateFloorStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;

  constructor(options: UpdateFloorStoreOptions) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "update-floor.json"),
      this.enc,
      UPDATE_FLOOR_SEALED_FILE,
    );
  }

  /**
   * Loads the sealed anti-rollback floor from `update-floor.enc`.
   * Returns `null` ONLY when `update-floor.enc` does not yet exist (`ENOENT`).
   * Throws fail-closed on decryption failure, tampering, or schema corruption.
   */
  async load(): Promise<UpdateFloorState | null> {
    let rawBytes: Buffer;
    try {
      rawBytes = await this.enc.readEncrypted(UPDATE_FLOOR_SEALED_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw new Error(
        `Failed to unseal ${UPDATE_FLOOR_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new Error(`Corrupt JSON inside sealed ${UPDATE_FLOOR_SEALED_FILE} (fail-closed).`);
    }

    const validated = UpdateFloorStateSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid schema inside sealed ${UPDATE_FLOOR_SEALED_FILE} (fail-closed): ${validated.error.message}`,
      );
    }
    return validated.data;
  }

  /** Checks a candidate manifest against the currently sealed floor without mutating disk. */
  async checkManifest(
    manifest: Pick<
      SignedRuntimeManifest,
      "sequenceNumber" | "appVersion" | "issuedAt" | "expiresAt" | "timestampAttestation"
    >,
  ): Promise<
    | { ok: true; floor: UpdateFloorState | null }
    | { ok: false; code: VerifyManifestFailureCode; reason: string; floor: UpdateFloorState }
  > {
    const floor = await this.load();
    if (!floor) return { ok: true, floor: null };
    const freshness = effectiveManifestFreshness(manifest);

    if (freshness.sequenceNumber < floor.sequenceNumber) {
      return {
        ok: false,
        code: "SEQUENCE_ROLLBACK",
        floor,
        reason: `Refused TUF rollback: sequenceNumber ${freshness.sequenceNumber} < sealed floor ${floor.sequenceNumber}.`,
      };
    }
    if (
      floor.rootSequenceNumber !== undefined &&
      manifest.sequenceNumber < floor.rootSequenceNumber
    ) {
      return {
        ok: false,
        code: "SEQUENCE_ROLLBACK",
        floor,
        reason: `Refused TUF root-manifest rollback: base sequenceNumber ${manifest.sequenceNumber} < sealed root floor ${floor.rootSequenceNumber}.`,
      };
    }
    if (compareRuntimeSemver(manifest.appVersion, floor.minInstalledVersion) < 0) {
      return {
        ok: false,
        code: "VERSION_ROLLBACK",
        floor,
        reason: `Refused TUF rollback: appVersion v${manifest.appVersion} < sealed floor v${floor.minInstalledVersion}.`,
      };
    }
    const manifestIssuedMs = Date.parse(freshness.issuedAt);
    const floorIssuedMs = Date.parse(floor.lastManifestIssuedAt);
    if (
      Number.isFinite(manifestIssuedMs) &&
      Number.isFinite(floorIssuedMs) &&
      manifestIssuedMs < floorIssuedMs
    ) {
      return {
        ok: false,
        code: "TIMESTAMP_ROLLBACK",
        floor,
        reason: `Refused TUF rollback: issuedAt ${freshness.issuedAt} precedes sealed floor ${floor.lastManifestIssuedAt}.`,
      };
    }
    return { ok: true, floor };
  }

  /**
   * Advances the monotonic TUF anti-rollback floor sealed in `update-floor.enc`.
   * Strictly refuses any attempt to lower `sequenceNumber`, `minInstalledVersion`, or
   * `lastManifestIssuedAt` below the existing floor.
   */
  async advanceFloor(next: {
    sequenceNumber: number;
    rootSequenceNumber?: number;
    minInstalledVersion: string;
    lastManifestIssuedAt: string;
  }): Promise<UpdateFloorState> {
    if (!Number.isSafeInteger(next.sequenceNumber) || next.sequenceNumber < 1) {
      throw new Error("Update floor sequenceNumber must be a positive integer.");
    }
    if (
      next.rootSequenceNumber !== undefined &&
      (!Number.isSafeInteger(next.rootSequenceNumber) || next.rootSequenceNumber < 1)
    ) {
      throw new Error("Update floor rootSequenceNumber must be a positive integer.");
    }
    if (!parseRuntimeSemver(next.minInstalledVersion)) {
      throw new Error("Update floor minInstalledVersion must be valid SemVer.");
    }
    const nextIssuedMs = Date.parse(next.lastManifestIssuedAt);
    if (!Number.isFinite(nextIssuedMs)) {
      throw new Error("Update floor lastManifestIssuedAt must be a valid ISO timestamp.");
    }

    const existing = await this.load();
    const effectiveRootSeq =
      next.rootSequenceNumber ?? existing?.rootSequenceNumber ?? next.sequenceNumber;
    if (existing) {
      if (next.sequenceNumber < existing.sequenceNumber) {
        throw new Error(
          `Refused lowering sealed update floor sequenceNumber from ${existing.sequenceNumber} to ${next.sequenceNumber}.`,
        );
      }
      if (
        existing.rootSequenceNumber !== undefined &&
        effectiveRootSeq < existing.rootSequenceNumber
      ) {
        throw new Error(
          `Refused lowering sealed update floor rootSequenceNumber from ${existing.rootSequenceNumber} to ${effectiveRootSeq}.`,
        );
      }
      if (compareRuntimeSemver(next.minInstalledVersion, existing.minInstalledVersion) < 0) {
        throw new Error(
          `Refused lowering sealed update floor version from v${existing.minInstalledVersion} to v${next.minInstalledVersion}.`,
        );
      }
      const existingIssuedMs = Date.parse(existing.lastManifestIssuedAt);
      if (Number.isFinite(existingIssuedMs) && nextIssuedMs < existingIssuedMs) {
        throw new Error(
          `Refused lowering sealed update floor issuedAt from ${existing.lastManifestIssuedAt} to ${next.lastManifestIssuedAt}.`,
        );
      }
    }

    const updated: UpdateFloorState = {
      version: 1,
      sequenceNumber: next.sequenceNumber,
      rootSequenceNumber: effectiveRootSeq,
      minInstalledVersion: next.minInstalledVersion,
      lastManifestIssuedAt: next.lastManifestIssuedAt,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;
    await this.doc.write(serialized);
    return updated;
  }

  /**
   * Verifies a `SignedRuntimeManifest` against the sealed floor and, when valid and
   * `recordFloor !== false`, advances `update-floor.enc` monotonically.
   */
  async verifyAndRecordManifest(
    rawManifest: unknown,
    options: Omit<VerifySignedRuntimeManifestOptions, "floorState"> & { recordFloor?: boolean } = {},
  ): Promise<VerifySignedRuntimeManifestResult & { floor?: UpdateFloorState | null }> {
    const floor = await this.load();
    const verified = verifySignedRuntimeManifest(rawManifest, {
      ...options,
      floorState: floor,
    });
    if (!verified.ok) {
      return { ...verified, floor };
    }
    if (options.recordFloor !== false) {
      const freshness = effectiveManifestFreshness(verified.manifest);
      const nextFloor = await this.advanceFloor({
        sequenceNumber: freshness.sequenceNumber,
        rootSequenceNumber: verified.manifest.sequenceNumber,
        minInstalledVersion:
          options.currentVersion &&
          compareRuntimeSemver(options.currentVersion, verified.manifest.appVersion) > 0
            ? options.currentVersion
            : floor && compareRuntimeSemver(floor.minInstalledVersion, verified.manifest.appVersion) > 0
              ? floor.minInstalledVersion
              : verified.manifest.appVersion,
        lastManifestIssuedAt: freshness.issuedAt,
      });
      return { ...verified, floor: nextFloor };
    }
    return { ...verified, floor };
  }
}

// ---------- Companion Protocol Graceful Capability Negotiation ----------

export const DEFAULT_ESSENTIAL_COMPANION_CAPABILITIES: readonly string[] = [
  "chat",
  "status",
  "approvals",
  "notifications",
] as const;

export interface CompanionProtocolNegotiationInput {
  manifest: Pick<SignedRuntimeManifest, "minCompanionProtocolVersion" | "companionCapabilities">;
  companionProtocolVersion: number;
  companionCapabilities?: readonly string[];
  /** Indicates the paired phone is connecting remotely (e.g. away from home over relay/VPN). */
  isAwayFromHome?: boolean;
}

export interface CompanionProtocolNegotiationResult {
  status: "compatible" | "degraded-compatible" | "unsupported";
  /** True for both full and degraded-compatible phones so older phones away from home are never locked out. */
  allowConnection: boolean;
  degradedMode: boolean;
  upgradeRecommended: boolean;
  effectiveProtocolVersion: number;
  requiredProtocolVersion: number;
  enabledCapabilities: string[];
  disabledCapabilities: string[];
  notice: string;
}

/**
 * Negotiates companion phone protocol compatibility against `manifest.minCompanionProtocolVersion`.
 *
 * Older paired phones (protocol >= 1 but `< minCompanionProtocolVersion`) degrade gracefully
 * to essential baseline capabilities instead of hard-locking the user out while away from home.
 */
export function negotiateCompanionProtocol(
  input: CompanionProtocolNegotiationInput,
): CompanionProtocolNegotiationResult {
  const required = input.manifest.minCompanionProtocolVersion;
  const phoneVersion = input.companionProtocolVersion;

  if (!Number.isInteger(phoneVersion) || phoneVersion < 1) {
    return {
      status: "unsupported",
      allowConnection: false,
      degradedMode: false,
      upgradeRecommended: true,
      effectiveProtocolVersion: 0,
      requiredProtocolVersion: required,
      enabledCapabilities: [],
      disabledCapabilities: (input.manifest.companionCapabilities ?? []).map((c) => c.name),
      notice: `Companion protocol version "${String(phoneVersion)}" is invalid; connection refused.`,
    };
  }

  const manifestCaps = input.manifest.companionCapabilities ?? [];
  const phoneCapSet = input.companionCapabilities
    ? new Set(input.companionCapabilities)
    : null;

  if (phoneVersion >= required) {
    const enabled =
      manifestCaps.length > 0
        ? manifestCaps
            .filter((c) => phoneVersion >= c.minProtocolVersion)
            .map((c) => c.name)
            .filter((name) => (phoneCapSet ? phoneCapSet.has(name) : true))
        : [...(input.companionCapabilities ?? DEFAULT_ESSENTIAL_COMPANION_CAPABILITIES)];
    const enabledSet = new Set(enabled);
    const disabled = manifestCaps
      .map((c) => c.name)
      .filter((name) => !enabledSet.has(name));

    return {
      status: "compatible",
      allowConnection: true,
      degradedMode: false,
      upgradeRecommended: false,
      effectiveProtocolVersion: phoneVersion,
      requiredProtocolVersion: required,
      enabledCapabilities: enabled,
      disabledCapabilities: disabled,
      notice: `Companion protocol v${phoneVersion} meets manifest baseline v${required}.`,
    };
  }

  // Older valid phone (< minCompanionProtocolVersion): degrade cleanly, NEVER lock out!
  const enabled: string[] = [];
  const disabled: string[] = [];
  if (manifestCaps.length > 0) {
    for (const cap of manifestCaps) {
      const phoneHas = phoneCapSet ? phoneCapSet.has(cap.name) : true;
      if (phoneHas && (cap.essential === true || phoneVersion >= cap.minProtocolVersion)) {
        enabled.push(cap.name);
      } else {
        disabled.push(cap.name);
      }
    }
    // Always preserve essential baseline capabilities if phone supports them.
    for (const base of DEFAULT_ESSENTIAL_COMPANION_CAPABILITIES) {
      const phoneHas = phoneCapSet ? phoneCapSet.has(base) : true;
      if (phoneHas && !enabled.includes(base) && !disabled.includes(base)) {
        enabled.push(base);
      }
    }
  } else {
    for (const base of DEFAULT_ESSENTIAL_COMPANION_CAPABILITIES) {
      if (!phoneCapSet || phoneCapSet.has(base)) {
        enabled.push(base);
      }
    }
  }

  const awaySuffix = input.isAwayFromHome
    ? " Keeping remote session active in compatibility mode until you can update the phone app."
    : " Update the companion app when convenient to unlock newer features.";

  return {
    status: "degraded-compatible",
    allowConnection: true,
    degradedMode: true,
    upgradeRecommended: true,
    effectiveProtocolVersion: phoneVersion,
    requiredProtocolVersion: required,
    enabledCapabilities: enabled,
    disabledCapabilities: disabled,
    notice: `Companion protocol v${phoneVersion} is older than recommended v${required}; running in degraded compatibility mode (${disabled.length} newer capability disabled).${awaySuffix}`,
  };
}

// ---------- Artifact Selection ----------

export function selectManifestArtifact(
  manifest: Pick<SignedRuntimeManifest, "artifacts">,
  query: {
    kind: SignedRuntimeArtifactKind;
    platform: SignedRuntimePlatform;
    arch: SignedRuntimeArch;
    gpuBackend?: SignedRuntimeGpuBackend;
    deltaFromVersion?: string;
  },
): SignedRuntimeArtifact | null {
  const candidates = manifest.artifacts.filter(
    (a) =>
      a.kind === query.kind &&
      a.platform === query.platform &&
      (a.arch === query.arch || a.arch === "universal") &&
      (query.gpuBackend === undefined || a.gpuBackend === query.gpuBackend),
  );
  if (candidates.length === 0) return null;

  // Prefer exact delta match when requested.
  if (query.deltaFromVersion) {
    const exactDelta = candidates.find(
      (a) => a.deltaFromVersion === query.deltaFromVersion && a.arch === query.arch,
    );
    if (exactDelta) return exactDelta;
  }
  // Prefer exact arch match (non-delta) before universal fallback.
  const exactFull = candidates.find(
    (a) => a.arch === query.arch && a.deltaFromVersion === undefined,
  );
  if (exactFull) return exactFull;
  const exactAny = candidates.find((a) => a.arch === query.arch);
  if (exactAny) return exactAny;
  return candidates[0] ?? null;
}

// ---------- Pinned HTTPS Download & Cross-Origin Redirect Blocking ----------

export interface DownloadPinnedArtifactOptions {
  url: string;
  expectedSha256: string;
  kind?: SignedRuntimeArtifactKind;
  /** Pinned HTTPS origin rules; defaults to `DEFAULT_PINNED_ARTIFACT_ORIGINS[kind]`. */
  pinnedOrigins?: readonly PinnedOriginRule[];
  /** Explicit extra redirect origins allowed (defaults to empty: ANY cross-origin redirect rejected!). */
  allowedRedirectOrigins?: readonly string[];
  /** Maximum response bytes allowed (defaults to 512 MiB). */
  maxBytes?: number;
  /** Request timeout in milliseconds (defaults to 60s). */
  timeoutMs?: number;
  /** Maximum same-origin redirects allowed (defaults to 3). */
  maxRedirects?: number;
  /** Custom User-Agent header. */
  userAgent?: string;
  /** Test/DI hook replacing global `fetch`. */
  fetchImpl?: typeof fetch;
}

export type DownloadPinnedArtifactResult =
  | {
      ok: true;
      bytes: Buffer;
      sha256: string;
      finalUrl: string;
      redirectCount: number;
    }
  | {
      ok: false;
      code:
        | "UNTRUSTED_ORIGIN"
        | "CROSS_ORIGIN_REDIRECT"
        | "TOO_MANY_REDIRECTS"
        | "HTTP_ERROR"
        | "SIZE_EXCEEDED"
        | "SHA256_MISMATCH"
        | "NETWORK_ERROR";
      reason: string;
      actualSha256?: string;
    };

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Response Content-Length (${parsed}) exceeds ${maxBytes} byte limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value) {
          total += next.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`Download stream exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(Buffer.from(next.value));
        }
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const arrayBuf = await response.arrayBuffer();
  if (arrayBuf.byteLength > maxBytes) {
    throw new Error(`Download payload (${arrayBuf.byteLength}) exceeded ${maxBytes} byte limit.`);
  }
  return Buffer.from(arrayBuf);
}

/**
 * Downloads an artifact strictly from a pinned HTTPS origin:
 * - Rejects untrusted initial origins or non-HTTPS URLs.
 * - Uses `redirect: "manual"` AND inspects `response.url` to reject cross-origin redirects
 *   off pinned HTTPS origins fail-closed.
 * - Enforces a strict byte size cap and verifies downloaded bytes in constant time
 *   (`timingSafeEqual`) against `expectedSha256`.
 */
export async function downloadPinnedArtifact(
  options: DownloadPinnedArtifactOptions,
): Promise<DownloadPinnedArtifactResult> {
  const expectedSha = options.expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expectedSha)) {
    return {
      ok: false,
      code: "SHA256_MISMATCH",
      reason: "Expected SHA-256 digest is missing or malformed.",
    };
  }

  const rules =
    options.pinnedOrigins ??
    DEFAULT_PINNED_ARTIFACT_ORIGINS[options.kind ?? "app"];
  const validatedStart = validatePinnedHttpsUrl(options.url, rules);
  if (!validatedStart) {
    return {
      ok: false,
      code: "UNTRUSTED_ORIGIN",
      reason: `Refused download from unpinned or non-HTTPS URL (${withoutSecrets(options.url)}).`,
    };
  }

  const startOrigin = new URL(validatedStart).origin.toLowerCase();
  const defaultRedirectOrigins =
    options.allowedRedirectOrigins === undefined && startOrigin === "https://github.com"
      ? DEFAULT_GITHUB_RELEASE_REDIRECT_ORIGINS
      : (options.allowedRedirectOrigins ?? []);
  const allowedOrigins = new Set<string>([
    startOrigin,
    ...defaultRedirectOrigins.map((o) => {
      const parsed = new URL(o);
      if (parsed.protocol !== "https:") {
        throw new Error(`Allowed redirect origin must use https: (${o}).`);
      }
      return parsed.origin.toLowerCase();
    }),
  ]);

  const fetchFn = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_SAME_ORIGIN_REDIRECTS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000);

  try {
    let currentUrl = validatedStart;
    let redirectCount = 0;

    for (;;) {
      const response = await fetchFn(currentUrl, {
        redirect: "manual",
        headers: {
          "User-Agent": options.userAgent ?? "AstraNaviDesktop/SignedRuntimeUpdater",
        },
        signal: controller.signal,
      });

      // Defense in depth: if a custom fetch implementation followed a redirect anyway, check origin!
      if (response.url) {
        let respParsed: URL;
        try {
          respParsed = new URL(response.url);
        } catch {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            code: "CROSS_ORIGIN_REDIRECT",
            reason: "Refused malformed response URL from download transport.",
          };
        }
        if (
          respParsed.protocol !== "https:" ||
          !allowedOrigins.has(respParsed.origin.toLowerCase())
        ) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            code: "CROSS_ORIGIN_REDIRECT",
            reason: `Refused cross-origin redirect from ${startOrigin} to unpinned origin ${respParsed.origin}.`,
          };
        }
      }

      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location) {
          return {
            ok: false,
            code: "HTTP_ERROR",
            reason: `HTTP ${response.status} redirect missing Location header.`,
          };
        }
        if (redirectCount >= maxRedirects) {
          return {
            ok: false,
            code: "TOO_MANY_REDIRECTS",
            reason: `Refused download exceeding ${maxRedirects} redirect hops.`,
          };
        }
        let target: URL;
        try {
          target = new URL(location, currentUrl);
        } catch {
          return {
            ok: false,
            code: "CROSS_ORIGIN_REDIRECT",
            reason: "Refused malformed redirect Location header.",
          };
        }
        if (
          target.protocol !== "https:" ||
          target.username ||
          target.password ||
          !allowedOrigins.has(target.origin.toLowerCase())
        ) {
          return {
            ok: false,
            code: "CROSS_ORIGIN_REDIRECT",
            reason: `Refused cross-origin redirect off pinned HTTPS origin ${startOrigin} to ${target.origin}.`,
          };
        }
        currentUrl = target.toString();
        redirectCount += 1;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          code: "HTTP_ERROR",
          reason: `Pinned artifact download returned HTTP ${response.status}.`,
        };
      }

      let bytes: Buffer;
      try {
        bytes = await readBoundedBytes(response, maxBytes);
      } catch (err) {
        return {
          ok: false,
          code: "SIZE_EXCEEDED",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      const verified = verifyBytesSha256(bytes, expectedSha);
      if (!verified.ok) {
        return {
          ok: false,
          code: "SHA256_MISMATCH",
          reason: verified.reason ?? "Downloaded artifact failed SHA-256 verification.",
          actualSha256: verified.actualSha256,
        };
      }

      return {
        ok: true,
        bytes,
        sha256: verified.actualSha256,
        finalUrl: response.url || currentUrl,
        redirectCount,
      };
    }
  } catch (error) {
    return {
      ok: false,
      code: "NETWORK_ERROR",
      reason: withoutSecrets(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Atomic `openNoFollow` Staging & Pre-Spawn Re-Hash ----------

function isAbsoluteLocalPath(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || hasControlChars(candidate)) return false;
  if (isNetworkPath(candidate) || /^(?:\\\\|\/\/)[^\\/\s]/.test(candidate)) return false;
  return platform === "win32" ? win32.isAbsolute(candidate) : isAbsolute(candidate);
}

async function hashOpenHandleSha256(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex").toLowerCase();
}

/**
 * Stages verified bytes atomically to `destPath`:
 * 1. Verifies `bytes` against `expectedSha256` in constant time BEFORE touching disk.
 * 2. Refuses if `destPath` is currently a symlink (`ELOOP`) or non-regular file.
 * 3. Writes via `writeFileDurably` (unguessable temp file opened via `openNoFollow`,
 *    fsynced, atomically renamed with Windows retry, and parent folder synced).
 * 4. Re-verifies the staged file on disk via `verifyPinnedBinaryBeforeSpawn`.
 */
export async function stageVerifiedBytesAtomically(
  destPath: string,
  bytes: Uint8Array,
  expectedSha256: string,
  options: { mode?: number; platform?: NodeJS.Platform } = {},
): Promise<{ ok: true; path: string; sha256: string } | { ok: false; reason: string }> {
  const platform = options.platform ?? process.platform;
  if (!isAbsoluteLocalPath(destPath, platform)) {
    return { ok: false, reason: "Refused non-absolute or network staging destination path." };
  }

  const hashCheck = verifyBytesSha256(bytes, expectedSha256);
  if (!hashCheck.ok) {
    return { ok: false, reason: hashCheck.reason ?? "Bytes failed SHA-256 verification." };
  }

  const parentDir = dirname(destPath);
  const parentStat = await lstat(parentDir).catch(() => null);
  if (parentStat?.isSymbolicLink()) {
    return { ok: false, reason: `Refused symlinked staging parent directory "${parentDir}".` };
  }
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const existingStat = await lstat(destPath).catch(() => null);
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Refused symlink at staging target "${withoutSecrets(destPath)}".`,
      };
    }
    if (!existingStat.isFile()) {
      return {
        ok: false,
        reason: `Refused non-regular file at staging target "${withoutSecrets(destPath)}".`,
      };
    }
  }

  const mode = options.mode ?? 0o600;
  await writeFileDurably(destPath, bytes, mode);
  if (platform !== "win32" && (mode & 0o111) !== 0) {
    await chmod(destPath, mode).catch(() => undefined);
  }

  const postCheck = await verifyPinnedBinaryBeforeSpawn(destPath, {
    expectedSha256,
    platform,
    expectedSizeBytes: bytes.byteLength,
  });
  if (!postCheck.ok) {
    return { ok: false, reason: postCheck.reason };
  }

  return { ok: true, path: destPath, sha256: postCheck.sha256 };
}

export interface VerifyPinnedBinaryBeforeSpawnOptions {
  expectedSha256: string;
  platform?: NodeJS.Platform;
  expectedSizeBytes?: number;
}

export type VerifyPinnedBinaryBeforeSpawnResult =
  | {
      ok: true;
      binaryPath: string;
      sha256: string;
      sizeBytes: number;
      dev: bigint;
      ino: bigint;
    }
  | {
      ok: false;
      code:
        | "INVALID_PATH"
        | "INVALID_DIGEST"
        | "SYMLINK_REFUSED"
        | "NON_REGULAR_FILE"
        | "OPEN_FAILED"
        | "SIZE_MISMATCH"
        | "SHA256_MISMATCH";
      reason: string;
      actualSha256?: string;
    };

/**
 * Mandatory pre-spawn integrity gate: opens `binaryPath` strictly via `openNoFollow`
 * (blocking symlink/junction swaps), asserts regular file via `fstat` on the open handle,
 * hashes directly from the already-open descriptor, and verifies against `expectedSha256`
 * using constant-time `timingSafeEqual`.
 */
export async function verifyPinnedBinaryBeforeSpawn(
  binaryPath: string,
  options: VerifyPinnedBinaryBeforeSpawnOptions,
): Promise<VerifyPinnedBinaryBeforeSpawnResult> {
  const platform = options.platform ?? process.platform;
  if (!isAbsoluteLocalPath(binaryPath, platform)) {
    return {
      ok: false,
      code: "INVALID_PATH",
      reason: `Refused non-absolute or unsafe binary path "${withoutSecrets(String(binaryPath))}".`,
    };
  }

  const normalizedExpected = options.expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    return {
      ok: false,
      code: "INVALID_DIGEST",
      reason: "Expected SHA-256 digest must be a 64-character hexadecimal string.",
    };
  }

  let handle: FileHandle;
  try {
    handle = await openNoFollow(binaryPath, fsConstants.O_RDONLY, undefined, platform);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return {
        ok: false,
        code: "SYMLINK_REFUSED",
        reason: `Refused symlink at pinned binary path "${withoutSecrets(binaryPath)}" before spawn.`,
      };
    }
    return {
      ok: false,
      code: "OPEN_FAILED",
      reason: `Could not safely open pinned binary "${withoutSecrets(binaryPath)}": ${withoutSecrets(
        error instanceof Error ? error.message : String(error),
      )}`,
    };
  }

  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) {
      return {
        ok: false,
        code: "NON_REGULAR_FILE",
        reason: `Refused non-regular file at "${withoutSecrets(binaryPath)}" before spawn.`,
      };
    }
    const sizeBytes = Number(st.size);
    if (options.expectedSizeBytes !== undefined && sizeBytes !== options.expectedSizeBytes) {
      return {
        ok: false,
        code: "SIZE_MISMATCH",
        reason: `Pinned binary size mismatch (expected ${options.expectedSizeBytes} bytes, got ${sizeBytes} bytes).`,
      };
    }
    const actualSha256 = await hashOpenHandleSha256(handle);
    if (!constantTimeSha256Equal(actualSha256, normalizedExpected)) {
      return {
        ok: false,
        code: "SHA256_MISMATCH",
        actualSha256,
        reason: `Pinned binary SHA-256 mismatch before spawn (expected ${normalizedExpected.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…).`,
      };
    }
    return {
      ok: true,
      binaryPath,
      sha256: actualSha256,
      sizeBytes,
      dev: st.dev,
      ino: st.ino,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
