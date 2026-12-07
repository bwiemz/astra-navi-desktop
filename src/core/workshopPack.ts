import { createHash, sign, verify } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";

/**
 * MIT Open-Core Data-Only Community `.anpack` / Workshop Pack Validator (`T-6a`).
 *
 * Community packs (avatars, voices, personas, emote packs) are strictly data-only with zero
 * executable code to prevent supply-chain malware re-uploads. Every file in a pack directory
 * must be a non-symlink, single-link (`st.nlink === 1`) regular file matching an explicit safe
 * asset allowlist and staying outside executable extensions. Catalog packs support Ed25519
 * whole-pack signature verification, and `kind: "persona"` packs are unconditionally
 * quarantined as `untrusted: true` per `PRIVACY.md` §4 (held for manual review, never
 * auto-injected into the system prompt).
 */

export const WORKSHOP_PACK_KINDS = ["avatar", "voice", "persona", "emote-pack"] as const;
export type WorkshopPackKind = (typeof WORKSHOP_PACK_KINDS)[number];

export const WORKSHOP_PACK_SIGNATURE_SCHEMA = "astra.anpack.v1";
export const WORKSHOP_PACK_SIGNATURE_FILE = "manifest.sig";
export const MAX_WORKSHOP_SIGNATURE_BYTES = 4096;

export const MAX_WORKSHOP_PACK_FILES = 256;
export const MAX_WORKSHOP_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_WORKSHOP_TOTAL_BYTES = 128 * 1024 * 1024;

const FORBIDDEN_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const ALLOWED_DATA_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".json",
  ".vrm",
  ".glb",
  ".gltf",
  ".pmx",
  ".pmd",
  ".vrma",
  ".vmd",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
  ".tga",
  ".dds",
  ".wav",
  ".ogg",
  ".flac",
  ".mp3",
  ".txt",
  ".md",
]);

export const FORBIDDEN_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py",
  ".pyc",
  ".pyw",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".node",
  ".vbs",
  ".vbe",
  ".hta",
  ".jar",
  ".class",
  ".apk",
  ".msi",
  ".scr",
  ".com",
  ".reg",
  ".lnk",
  ".html",
  ".htm",
  ".svg",
]);

export const WorkshopPackManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(64),
  kind: z.enum(WORKSHOP_PACK_KINDS),
  version: z.string().min(1).max(32),
  author: z.string().min(1).max(64),
  license: z.string().min(1).max(64),
  dataOnly: z.literal(true),
  description: z.string().max(400).default(""),
  entryFile: z
    .string()
    .min(1)
    .max(160)
    .refine((p) => !p.includes("..") && !p.startsWith("/") && !p.startsWith("\\"), {
      message: "entryFile must be a safe relative path inside the pack.",
    }),
});
export type WorkshopPackManifest = z.infer<typeof WorkshopPackManifestSchema>;

export type WorkshopPackSignatureStatus = "verified" | "unsigned" | "unverified" | "invalid";

export interface WorkshopPackFileDigest {
  path: string;
  sha256: string;
  size: number;
}

export interface WorkshopPackQuarantinePolicy {
  /** Mandatory `true` for all `kind: "persona"` packs (`PRIVACY.md` §4): held for review, never auto-applied. */
  untrusted: boolean;
  autoApplyAllowed: boolean;
  localOnly: boolean;
  requiresManualReview: boolean;
  reason: string | null;
}

export interface AuditWorkshopPackOptions {
  /** Trusted Ed25519 SPKI public keys (PEM) used to verify catalog/community pack signatures. */
  trustedPublicKeysPem?: readonly string[];
  /** When true (e.g. catalog `.anpack` packs), a valid Ed25519 signature is mandatory. */
  requireSignature?: boolean;
  /** Optional detached base64 Ed25519 signature (overrides `manifest.sig` when supplied). */
  signatureBase64?: string;
}

export interface WorkshopPackAuditResult {
  ok: boolean;
  manifest: WorkshopPackManifest | null;
  fileCount: number;
  totalBytes: number;
  violations: string[];
  /** Unconditionally `true` for `kind: "persona"` packs (even when Ed25519-verified). */
  untrusted: boolean;
  quarantine: WorkshopPackQuarantinePolicy;
  signatureStatus: WorkshopPackSignatureStatus;
  packDigestSha256: string | null;
}

function hasForbiddenKeys(value: unknown, depth = 0): string | null {
  if (depth > 16 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = hasForbiddenKeys(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) return key;
    const hit = hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

async function readRegularSingleLinkFile(
  fullPath: string,
  relLabel: string,
  maxBytes: number,
): Promise<{ ok: true; bytes: Buffer; size: number } | { ok: false; reason: string }> {
  let fh;
  try {
    fh = await openNoFollow(fullPath, fsConstants.O_RDONLY);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: `Symlink "${relLabel}" is forbidden in community packs.` };
    }
    return {
      ok: false,
      reason: `Could not open "${relLabel}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, reason: `Special filesystem entry "${relLabel}" is not allowed.` };
    }
    if (st.nlink !== 1) {
      return {
        ok: false,
        reason: `Hard-linked file "${relLabel}" (nlink=${st.nlink}) is forbidden in community packs.`,
      };
    }
    if (st.size > maxBytes) {
      return { ok: false, reason: `File "${relLabel}" exceeds size limit (${maxBytes} bytes).` };
    }
    const bytes = await fh.readFile();
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: `File "${relLabel}" exceeds size limit (${maxBytes} bytes).` };
    }
    return { ok: true, bytes, size: bytes.byteLength };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Builds the canonical Ed25519 signing payload covering every data file in an `.anpack` directory. */
export function buildWorkshopPackSigningPayload(
  files: readonly WorkshopPackFileDigest[],
): Buffer {
  const sorted = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({ path: f.path, sha256: f.sha256, size: f.size }));
  return Buffer.from(
    JSON.stringify({
      schema: WORKSHOP_PACK_SIGNATURE_SCHEMA,
      files: sorted,
    }),
    "utf8",
  );
}

/** Verifies a detached base64 Ed25519 signature against one or more trusted SPKI PEM public keys. */
export function verifyWorkshopPackSignature(
  payload: Buffer,
  signatureBase64: string,
  trustedPublicKeysPem: readonly string[],
): boolean {
  const trimmed = signatureBase64.trim();
  if (!trimmed || trustedPublicKeysPem.length === 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return false;
  const sigBytes = Buffer.from(trimmed, "base64");
  if (sigBytes.byteLength !== 64) return false;
  return trustedPublicKeysPem.some((pubPem) => {
    try {
      return verify(null, payload, pubPem, sigBytes);
    } catch {
      return false;
    }
  });
}

/**
 * Computes the canonical digest and Ed25519 detached signature over a clean data-only pack directory
 * without writing any files to disk.
 */
export async function signWorkshopPackDirectory(
  packDir: string,
  privateKeyPem: string,
): Promise<{
  signatureBase64: string;
  packDigestSha256: string;
  files: WorkshopPackFileDigest[];
}> {
  const audit = await auditWorkshopPackDirectory(packDir);
  if (!audit.ok || !audit.manifest) {
    throw new Error(
      `Cannot sign invalid workshop pack: ${audit.violations.join("; ") || "audit failed"}`,
    );
  }
  const root = resolve(packDir);
  const files: WorkshopPackFileDigest[] = [];
  const collect = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(root, fullPath).split(sep).join("/");
      const st = await lstat(fullPath);
      if (st.isDirectory()) {
        await collect(fullPath);
        continue;
      }
      if (rel === WORKSHOP_PACK_SIGNATURE_FILE) continue;
      const read = await readRegularSingleLinkFile(fullPath, rel, MAX_WORKSHOP_SINGLE_FILE_BYTES);
      if (!read.ok) throw new Error(read.reason);
      files.push({
        path: rel,
        sha256: createHash("sha256").update(read.bytes).digest("hex"),
        size: read.size,
      });
    }
  };
  await collect(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const payload = buildWorkshopPackSigningPayload(files);
  const packDigestSha256 = createHash("sha256").update(payload).digest("hex");
  const signatureBase64 = sign(null, payload, privateKeyPem).toString("base64");
  return { signatureBase64, packDigestSha256, files };
}

/**
 * Computes the mandatory quarantine policy for a community pack (`T-6a` / `PRIVACY.md` §4).
 * Persona packs (`kind: "persona"`) are ALWAYS quarantined as `untrusted: true` and never
 * auto-applied, even when validly signed.
 */
export function getWorkshopPackQuarantinePolicy(
  kind: WorkshopPackKind | null,
  signatureStatus: WorkshopPackSignatureStatus,
): WorkshopPackQuarantinePolicy {
  if (kind === "persona") {
    return {
      untrusted: true,
      autoApplyAllowed: false,
      localOnly: true,
      requiresManualReview: true,
      reason:
        'Community persona packs (kind: "persona") are unconditionally quarantined as untrusted (PRIVACY.md §4): held for manual review and never auto-injected into the system prompt.',
    };
  }
  if (kind === null) {
    return {
      untrusted: true,
      autoApplyAllowed: false,
      localOnly: true,
      requiresManualReview: true,
      reason: "Invalid or incomplete community pack.",
    };
  }
  if (signatureStatus === "verified") {
    return {
      untrusted: false,
      autoApplyAllowed: true,
      localOnly: false,
      requiresManualReview: false,
      reason: null,
    };
  }
  return {
    untrusted: true,
    autoApplyAllowed: false,
    localOnly: false,
    requiresManualReview: true,
    reason: "Unsigned or unverified community pack requires explicit user review before enabling.",
  };
}

/** Checks whether a relative filename is permitted in a data-only Workshop pack. */
export function isSafeDataOnlyFilename(relPath: string): { ok: true } | { ok: false; reason: string } {
  const normalized = relPath.split(sep).join("/");
  if (normalized.includes("..") || normalized.startsWith("/")) {
    return { ok: false, reason: `Unsafe relative path "${normalized}".` };
  }
  const ext = extname(normalized).toLowerCase();
  if (!ext) {
    return { ok: false, reason: `Extensionless file "${normalized}" is not allowed in data-only packs.` };
  }
  if (FORBIDDEN_CODE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `Executable or script file "${normalized}" (${ext}) is blocked by data-only Workshop policy.`,
    };
  }
  if (!ALLOWED_DATA_ONLY_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `File "${normalized}" (${ext}) is outside the data-only asset allowlist.`,
    };
  }
  return { ok: true };
}

/**
 * Audits an unpacked community `.anpack` / Workshop pack directory to enforce strict MIT
 * open-core data-only security rules (`T-6a`):
 * - Valid `manifest.json` (`dataOnly: true`), zero prototype-pollution keys
 * - Zero symlinks AND zero hardlinks (`st.nlink === 1` enforced on every regular file)
 * - Zero executable/script/HTML/SVG files
 * - Bounded file count and total size, and an existing safe `entryFile`
 * - Optional or mandatory (catalog) Ed25519 whole-pack signature verification
 * - Mandatory `untrusted: true` quarantine on all `kind: "persona"` packs (`PRIVACY.md` §4)
 */
export async function auditWorkshopPackDirectory(
  packDir: string,
  options: AuditWorkshopPackOptions = {},
): Promise<WorkshopPackAuditResult> {
  const root = resolve(packDir);
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  const fileDigests: WorkshopPackFileDigest[] = [];
  let totalBytes = 0;
  const captured: { manifestBytes: Buffer | null; detachedSigFromDisk: string | null } = {
    manifestBytes: null,
    detachedSigFromDisk: null,
  };

  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const rel = relative(root, fullPath).split(sep).join("/");
      const st = await lstat(fullPath);

      if (st.isSymbolicLink()) {
        violations.push(`Symlink "${rel}" is forbidden in community packs.`);
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!st.isFile()) {
        violations.push(`Special filesystem entry "${rel}" is not allowed.`);
        continue;
      }
      if (st.nlink !== 1) {
        violations.push(
          `Hard-linked file "${rel}" (nlink=${st.nlink}) is forbidden in community packs.`,
        );
        continue;
      }

      if (rel === WORKSHOP_PACK_SIGNATURE_FILE) {
        const sigRead = await readRegularSingleLinkFile(
          fullPath,
          rel,
          MAX_WORKSHOP_SIGNATURE_BYTES,
        );
        if (!sigRead.ok) {
          violations.push(sigRead.reason);
        } else {
          captured.detachedSigFromDisk = sigRead.bytes.toString("utf8").trim();
          if (!captured.detachedSigFromDisk) {
            violations.push(`Empty ${WORKSHOP_PACK_SIGNATURE_FILE} signature file.`);
          }
        }
        continue;
      }

      seenFiles.add(rel);
      if (seenFiles.size > MAX_WORKSHOP_PACK_FILES) {
        violations.push(`Pack exceeds maximum file count (${MAX_WORKSHOP_PACK_FILES}).`);
        return;
      }

      const extCheck = isSafeDataOnlyFilename(rel);
      if (!extCheck.ok) {
        violations.push(extCheck.reason);
        continue;
      }

      if (st.size > MAX_WORKSHOP_SINGLE_FILE_BYTES) {
        violations.push(`File "${rel}" exceeds 64 MB single-file limit.`);
        continue;
      }
      totalBytes += st.size;
      if (totalBytes > MAX_WORKSHOP_TOTAL_BYTES) {
        violations.push(`Pack exceeds 128 MB total size budget.`);
        continue;
      }

      const fileRead = await readRegularSingleLinkFile(
        fullPath,
        rel,
        MAX_WORKSHOP_SINGLE_FILE_BYTES,
      );
      if (!fileRead.ok) {
        violations.push(fileRead.reason);
        continue;
      }
      if (rel === "manifest.json") {
        captured.manifestBytes = fileRead.bytes;
      }
      fileDigests.push({
        path: rel,
        sha256: createHash("sha256").update(fileRead.bytes).digest("hex"),
        size: fileRead.size,
      });
    }
  };

  const failRoot = (reason: string): WorkshopPackAuditResult => {
    const quarantine = getWorkshopPackQuarantinePolicy(null, "unsigned");
    return {
      ok: false,
      manifest: null,
      fileCount: seenFiles.size,
      totalBytes,
      violations: [reason],
      untrusted: true,
      quarantine,
      signatureStatus: "unsigned",
      packDigestSha256: null,
    };
  };

  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return failRoot("Pack path must be a real directory (not a symlink).");
    }
    await walk(root);
  } catch (error) {
    return failRoot(error instanceof Error ? error.message : String(error));
  }

  let manifest: WorkshopPackManifest | null = null;
  if (!seenFiles.has("manifest.json") || !captured.manifestBytes) {
    violations.push("Pack is missing required manifest.json.");
  } else {
    try {
      const rawJson = JSON.parse(captured.manifestBytes.toString("utf8")) as unknown;
      const badKey = hasForbiddenKeys(rawJson);
      if (badKey) {
        violations.push(`manifest.json contains forbidden key "${badKey}".`);
      } else {
        const parsed = WorkshopPackManifestSchema.safeParse(rawJson);
        if (!parsed.success) {
          violations.push(`Invalid manifest.json: ${parsed.error.message}`);
        } else {
          manifest = parsed.data;
          const entryNorm = manifest.entryFile.split("\\").join("/");
          if (entryNorm === "manifest.json" || entryNorm === WORKSHOP_PACK_SIGNATURE_FILE) {
            violations.push(`entryFile "${manifest.entryFile}" cannot point to manifest metadata.`);
          } else if (!seenFiles.has(entryNorm)) {
            violations.push(`Declared entryFile "${manifest.entryFile}" was not found in the pack.`);
          }
        }
      }
    } catch {
      violations.push("manifest.json is not valid JSON.");
    }
  }

  const signingPayload =
    fileDigests.length > 0 ? buildWorkshopPackSigningPayload(fileDigests) : null;
  const packDigestSha256 = signingPayload
    ? createHash("sha256").update(signingPayload).digest("hex")
    : null;

  const signatureBase64 = options.signatureBase64?.trim() || captured.detachedSigFromDisk || "";
  const hasSignature = signatureBase64.length > 0;
  const trustedKeys = options.trustedPublicKeysPem;
  let signatureStatus: WorkshopPackSignatureStatus = "unsigned";

  if (options.requireSignature) {
    if (!trustedKeys || trustedKeys.length === 0) {
      signatureStatus = "invalid";
      violations.push("Catalog Ed25519 signature required, but no trusted public keys were provided.");
    } else if (!hasSignature) {
      signatureStatus = "unsigned";
      violations.push("Catalog pack is missing a required Ed25519 signature (manifest.sig).");
    } else if (
      !signingPayload ||
      !verifyWorkshopPackSignature(signingPayload, signatureBase64, trustedKeys)
    ) {
      signatureStatus = "invalid";
      violations.push("Ed25519 signature verification failed for community pack.");
    } else {
      signatureStatus = "verified";
    }
  } else if (hasSignature) {
    if (trustedKeys !== undefined) {
      if (
        !signingPayload ||
        !verifyWorkshopPackSignature(signingPayload, signatureBase64, trustedKeys)
      ) {
        signatureStatus = "invalid";
        violations.push("Ed25519 signature verification failed for community pack.");
      } else {
        signatureStatus = "verified";
      }
    } else {
      const validFormat =
        /^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64) &&
        Buffer.from(signatureBase64, "base64").byteLength === 64;
      if (!validFormat) {
        signatureStatus = "invalid";
        violations.push("Malformed Ed25519 signature in manifest.sig.");
      } else {
        signatureStatus = "unverified";
      }
    }
  }

  const quarantine = getWorkshopPackQuarantinePolicy(manifest?.kind ?? null, signatureStatus);

  return {
    ok: violations.length === 0 && manifest !== null,
    manifest,
    fileCount: seenFiles.size,
    totalBytes,
    violations,
    untrusted: manifest?.kind === "persona" ? true : quarantine.untrusted,
    quarantine,
    signatureStatus,
    packDigestSha256,
  };
}

// ---------- T-6a Hardened MIT Open-Core Data-Only `.anpack` Importer ----------

export const WORKSHOP_PACK_INSTALL_RECORD_FILE = "install-record.json";

export interface InstallCommunityAnpackOptions extends AuditWorkshopPackOptions {
  /** Unpacked source `.anpack` directory to validate and install. */
  sourceDir: string;
  /** Destination root directory under which packs and quarantined personas are stored. */
  installRootDir: string;
  /**
   * `"catalog"` packs enforce mandatory Ed25519 signature verification by default;
   * `"community"` packs verify signatures whenever present and quarantine unsigned packs.
   */
  sourceKind?: "catalog" | "community";
  /** When false (default), refuses overwriting an already installed pack with the same id. */
  allowOverwrite?: boolean;
}

export interface InstalledWorkshopPackRecord {
  schemaVersion: 1;
  id: string;
  name: string;
  kind: WorkshopPackKind;
  version: string;
  author: string;
  license: string;
  dataOnly: true;
  entryFile: string;
  installedAt: string;
  packDigestSha256: string;
  signatureStatus: WorkshopPackSignatureStatus;
  untrusted: boolean;
  autoApplyAllowed: boolean;
  localOnly: boolean;
  requiresManualReview: boolean;
  quarantineReason: string | null;
  files: WorkshopPackFileDigest[];
}

export interface InstallCommunityAnpackResult {
  ok: boolean;
  installedDir: string | null;
  recordPath: string | null;
  manifest: WorkshopPackManifest | null;
  audit: WorkshopPackAuditResult;
  /** Mandatory `true` for `kind: "persona"` (even when Ed25519-signed). */
  untrusted: boolean;
  /** Mandatory `false` for `kind: "persona"` and unsigned/unverified packs. */
  autoApplyAllowed: boolean;
  /** True only when verified non-persona data-only pack is immediately ready to load. */
  enabledByDefault: boolean;
  installedFiles: string[];
  violations: string[];
}

function isSubpathOrSame(candidate: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

/**
 * Installs an audited MIT open-core data-only `.anpack` community pack (`T-6a`):
 * - Blocks network/UNC paths and symlinked roots before touching disk.
 * - Enforces `st.nlink === 1`, zero symlinks, zero code/script/HTML/SVG files, and size caps.
 * - Enforces Ed25519 signature verification for catalog packs (or whenever `requireSignature` / keys are provided).
 * - Re-reads every file via `openNoFollow` and verifies TOCTOU digest parity before writing.
 * - Writes every installed file and `install-record.json` strictly via `writeFileDurably` (mode `0o600`).
 * - Unconditionally quarantines `kind: "persona"` packs into `quarantine/<id>` with
 *   `untrusted: true` and `autoApplyAllowed: false` (`PRIVACY.md` §4), even when validly signed.
 */
export async function installCommunityAnpack(
  options: InstallCommunityAnpackOptions,
): Promise<InstallCommunityAnpackResult> {
  const requireSignature = options.requireSignature ?? options.sourceKind === "catalog";

  const makeEmptyFailure = (reason: string): InstallCommunityAnpackResult => {
    const quarantine = getWorkshopPackQuarantinePolicy(null, "unsigned");
    const audit: WorkshopPackAuditResult = {
      ok: false,
      manifest: null,
      fileCount: 0,
      totalBytes: 0,
      violations: [reason],
      untrusted: true,
      quarantine,
      signatureStatus: "unsigned",
      packDigestSha256: null,
    };
    return {
      ok: false,
      installedDir: null,
      recordPath: null,
      manifest: null,
      audit,
      untrusted: true,
      autoApplyAllowed: false,
      enabledByDefault: false,
      installedFiles: [],
      violations: [reason],
    };
  };

  if (
    !options.sourceDir?.trim() ||
    !options.installRootDir?.trim() ||
    options.sourceDir.includes("\0") ||
    options.installRootDir.includes("\0")
  ) {
    return makeEmptyFailure("Refused empty or malformed sourceDir or installRootDir.");
  }

  if (
    isNetworkPath(options.sourceDir, "win32") ||
    isNetworkPath(options.sourceDir) ||
    isNetworkPath(options.installRootDir, "win32") ||
    isNetworkPath(options.installRootDir)
  ) {
    return makeEmptyFailure("Refused community .anpack install targeting a network or UNC path.");
  }

  const sourceRoot = resolve(options.sourceDir);
  const installRoot = resolve(options.installRootDir);
  if (isSubpathOrSame(installRoot, sourceRoot) || isSubpathOrSame(sourceRoot, installRoot)) {
    return makeEmptyFailure("Refused overlapping sourceDir and installRootDir paths.");
  }

  // Ensure installRoot itself (if existing) is not a symlink.
  const existingRootStat = await lstat(installRoot).catch(() => null);
  if (existingRootStat && (!existingRootStat.isDirectory() || existingRootStat.isSymbolicLink())) {
    return makeEmptyFailure("installRootDir must be a real directory (not a symlink or file).");
  }

  const audit = await auditWorkshopPackDirectory(sourceRoot, {
    trustedPublicKeysPem: options.trustedPublicKeysPem,
    requireSignature,
    signatureBase64: options.signatureBase64,
  });

  if (!audit.ok || !audit.manifest || !audit.packDigestSha256) {
    return {
      ok: false,
      installedDir: null,
      recordPath: null,
      manifest: audit.manifest,
      audit,
      untrusted: true,
      autoApplyAllowed: false,
      enabledByDefault: false,
      installedFiles: [],
      violations: [...audit.violations],
    };
  }

  // Re-read every file with `openNoFollow` + `st.nlink === 1` to eliminate audit->copy TOCTOU.
  const stagedFiles: { rel: string; bytes: Buffer; sha256: string; size: number }[] = [];
  const stagedSig: { bytes: Buffer | null } = { bytes: null };
  let stagedTotalBytes = 0;
  const stageViolations: string[] = [];

  const collectForCopy = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const rel = relative(sourceRoot, fullPath).split(sep).join("/");
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        stageViolations.push(`Symlink "${rel}" appeared during install.`);
        continue;
      }
      if (st.isDirectory()) {
        await collectForCopy(fullPath);
        continue;
      }
      if (!st.isFile() || st.nlink !== 1) {
        stageViolations.push(`File "${rel}" is no longer a single-link regular file (nlink=${st.nlink}).`);
        continue;
      }
      if (rel === WORKSHOP_PACK_SIGNATURE_FILE) {
        const sigRead = await readRegularSingleLinkFile(
          fullPath,
          rel,
          MAX_WORKSHOP_SIGNATURE_BYTES,
        );
        if (!sigRead.ok) stageViolations.push(sigRead.reason);
        else stagedSig.bytes = sigRead.bytes;
        continue;
      }
      if (rel === WORKSHOP_PACK_INSTALL_RECORD_FILE) {
        stageViolations.push(`Reserved filename "${WORKSHOP_PACK_INSTALL_RECORD_FILE}" is not allowed inside a pack.`);
        continue;
      }
      const extCheck = isSafeDataOnlyFilename(rel);
      if (!extCheck.ok) {
        stageViolations.push(extCheck.reason);
        continue;
      }
      if (stagedFiles.length >= MAX_WORKSHOP_PACK_FILES) {
        stageViolations.push(`Pack exceeds maximum file count (${MAX_WORKSHOP_PACK_FILES}).`);
        return;
      }
      const read = await readRegularSingleLinkFile(fullPath, rel, MAX_WORKSHOP_SINGLE_FILE_BYTES);
      if (!read.ok) {
        stageViolations.push(read.reason);
        continue;
      }
      stagedTotalBytes += read.size;
      if (stagedTotalBytes > MAX_WORKSHOP_TOTAL_BYTES) {
        stageViolations.push("Pack exceeds 128 MB total size budget.");
        return;
      }
      stagedFiles.push({
        rel,
        bytes: read.bytes,
        sha256: createHash("sha256").update(read.bytes).digest("hex"),
        size: read.size,
      });
    }
  };

  try {
    await collectForCopy(sourceRoot);
  } catch (err) {
    stageViolations.push(err instanceof Error ? err.message : String(err));
  }

  const digests: WorkshopPackFileDigest[] = stagedFiles
    .map((f) => ({ path: f.rel, sha256: f.sha256, size: f.size }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const payload = digests.length > 0 ? buildWorkshopPackSigningPayload(digests) : null;
  const recomputedDigest = payload
    ? createHash("sha256").update(payload).digest("hex")
    : null;

  if (!recomputedDigest || recomputedDigest !== audit.packDigestSha256) {
    stageViolations.push("Pack contents changed between audit and install (TOCTOU digest mismatch).");
  }
  if (
    audit.signatureStatus === "verified" &&
    options.trustedPublicKeysPem &&
    payload
  ) {
    const sigStr =
      options.signatureBase64?.trim() ||
      stagedSig.bytes?.toString("utf8").trim() ||
      "";
    if (!verifyWorkshopPackSignature(payload, sigStr, options.trustedPublicKeysPem)) {
      stageViolations.push("Ed25519 signature re-verification failed on staged bytes.");
    }
  }

  if (stageViolations.length > 0 || !recomputedDigest) {
    return {
      ok: false,
      installedDir: null,
      recordPath: null,
      manifest: audit.manifest,
      audit,
      untrusted: true,
      autoApplyAllowed: false,
      enabledByDefault: false,
      installedFiles: [],
      violations:
        stageViolations.length > 0
          ? stageViolations
          : ["Could not compute pack digest during install."],
    };
  }

  const manifest = audit.manifest;
  const isPersona = manifest.kind === "persona";
  // Mandatory persona quarantine regardless of signature validity (`PRIVACY.md` §4).
  const untrusted = isPersona ? true : audit.untrusted;
  const autoApplyAllowed = isPersona ? false : audit.quarantine.autoApplyAllowed;
  const localOnly = isPersona ? true : audit.quarantine.localOnly;
  const requiresManualReview = isPersona ? true : audit.quarantine.requiresManualReview;
  const enabledByDefault = !isPersona && !untrusted && autoApplyAllowed;

  const targetDir = isPersona
    ? join(installRoot, "quarantine", manifest.id)
    : join(installRoot, "installed", manifest.kind, manifest.id);

  const existingTarget = await lstat(targetDir).catch(() => null);
  if (existingTarget) {
    if (existingTarget.isSymbolicLink() || !existingTarget.isDirectory()) {
      return {
        ok: false,
        installedDir: null,
        recordPath: null,
        manifest,
        audit,
        untrusted,
        autoApplyAllowed,
        enabledByDefault: false,
        installedFiles: [],
        violations: [`Refused unsafe non-directory or symlink target "${targetDir}".`],
      };
    }
    if (options.allowOverwrite !== true) {
      return {
        ok: false,
        installedDir: null,
        recordPath: null,
        manifest,
        audit,
        untrusted,
        autoApplyAllowed,
        enabledByDefault: false,
        installedFiles: [],
        violations: [`Pack "${manifest.id}" is already installed; pass allowOverwrite: true to replace it.`],
      };
    }
  }

  const createdFreshDir = existingTarget === null;
  const installedFiles: string[] = [];
  const recordPath = join(targetDir, WORKSHOP_PACK_INSTALL_RECORD_FILE);

  try {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    for (const file of stagedFiles) {
      const destPath = join(targetDir, ...file.rel.split("/"));
      await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
      await writeFileDurably(destPath, file.bytes, 0o600);
      installedFiles.push(file.rel);
    }
    if (stagedSig.bytes) {
      await writeFileDurably(join(targetDir, WORKSHOP_PACK_SIGNATURE_FILE), stagedSig.bytes, 0o600);
      installedFiles.push(WORKSHOP_PACK_SIGNATURE_FILE);
    }
    const record: InstalledWorkshopPackRecord = {
      schemaVersion: 1,
      id: manifest.id,
      name: manifest.name,
      kind: manifest.kind,
      version: manifest.version,
      author: manifest.author,
      license: manifest.license,
      dataOnly: true,
      entryFile: manifest.entryFile,
      installedAt: new Date().toISOString(),
      packDigestSha256: recomputedDigest,
      signatureStatus: audit.signatureStatus,
      untrusted,
      autoApplyAllowed,
      localOnly,
      requiresManualReview,
      quarantineReason: audit.quarantine.reason,
      files: digests,
    };
    await writeFileDurably(recordPath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
  } catch (err) {
    if (createdFreshDir) {
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      installedDir: null,
      recordPath: null,
      manifest,
      audit,
      untrusted,
      autoApplyAllowed,
      enabledByDefault: false,
      installedFiles: [],
      violations: [`Failed to install community .anpack durably: ${msg}`],
    };
  }

  return {
    ok: true,
    installedDir: targetDir,
    recordPath,
    manifest,
    audit,
    untrusted,
    autoApplyAllowed,
    enabledByDefault,
    installedFiles: installedFiles.sort((a, b) => a.localeCompare(b)),
    violations: [],
  };
}
