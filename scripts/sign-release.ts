#!/usr/bin/env node
/**
 * Release-key checks, the signed checksum list, and the Ed25519-signed runtime manifest
 * (`runtime-manifest.json`) for a release. See docs/RELEASING.md.
 *
 *   node scripts/sign-release.ts check-key --key-file <private.pem>
 *   node scripts/sign-release.ts sign-checksums --key-file <private.pem> --file <dir>/SHA256SUMS.txt
 *   node scripts/sign-release.ts verify-checksums --file <dir>/SHA256SUMS.txt
 *   node scripts/sign-release.ts sign-runtime-manifest --key-file <private.pem> --checksums <dir>/SHA256SUMS.txt --version <semver> --tag <tag> --repo <owner/repo> --out <dir>/runtime-manifest.json
 *   node scripts/sign-release.ts renew-runtime-manifest --key-file <private.pem> --manifest <runtime-manifest.json> --checksums <SHA256SUMS.txt> --out <renewed.json> [--lifetime-days <1-30>]
 *   node scripts/sign-release.ts verify-runtime-manifest --file <dir>/runtime-manifest.json [--manifest-only] [--checksums <SHA256SUMS.txt>] [--warnings-file <file>]
 *   node scripts/sign-release.ts resolve-release-tag --file <releases.json>
 *
 * `--public-key-file <public.pem>` puts another public key in place of the one pinned in
 * `src/core/pluginSigning.ts`: for rehearsing a key change, and for tests. Nothing here
 * prints a private key, and nothing here talks to the network.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "../src/core/pluginSigning.ts";
import {
  BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM,
  compareRuntimeSemver,
  computeRuntimeManifestSha256,
  computeTimestampKeyId,
  effectiveManifestFreshness,
  MAX_MANIFEST_LIFETIME_DAYS,
  MAX_MANIFEST_LIFETIME_MS,
  parseRuntimeSemver,
  SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  signManifestTimestampAttestation,
  signRuntimeManifest,
  verifySignedRuntimeManifest,
  type OsSignaturePolicy,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimeArtifactFormat,
  type SignedRuntimeArtifactKind,
  type SignedRuntimeManifest,
  type SignedRuntimePlatform,
  type UnsignedSignedRuntimeManifest,
  type VerifyManifestFailureCode,
} from "../src/core/signedRuntimeManifest.ts";

/**
 * What goes in front of the checksum list before it is signed. The same key signs plugin
 * manifests; with this in front, a signature made for one can never pass for the other.
 */
export const CHECKSUMS_SIGNATURE_CONTEXT = "astra-navi release checksums v1\n";

const PEM_PRIVATE_KEY_HEADER_RE = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const SINGLE_LINE_PRIVATE_KEY_PEM_RE =
  /^(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)([A-Za-z0-9+/=\s]+)(-----END [A-Z0-9 ]*PRIVATE KEY-----)$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Normalizes common CI/secret transport encodings of a PKCS#8 private key PEM without weakening
 * cryptographic key parsing, algorithm verification, or public-key matching:
 * - Strips UTF-8 BOM and normalizes CRLF/CR to LF, trimming outer whitespace.
 * - Strips one accidental pair of matching outer quotes (`"..."` or `'...'`).
 * - Unwraps one layer of valid base64 when it decodes to a UTF-8 `-----BEGIN ... PRIVATE KEY-----` PEM.
 * - Unescapes single-line literal `\r\n` / `\n` when no real newline is present alongside `BEGIN ... PRIVATE KEY`.
 * - Restores line breaks in space-flattened single-line PEM blocks and trims per-line indentation.
 */
export function normalizePrivateKeyPem(raw: string): string {
  if (typeof raw !== "string" || raw.includes("\0")) return raw;

  let text = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!text) return text;

  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text
      .slice(1, -1)
      .replace(/^\uFEFF/, "")
      .trim();
  }

  if (!text.startsWith("-----BEGIN")) {
    const compact = text.replace(/\s+/g, "");
    if (compact.length >= 16 && compact.length % 4 === 0 && STRICT_BASE64_RE.test(compact)) {
      const decoded = Buffer.from(compact, "base64").toString("utf8");
      if (!decoded.includes("\0")) {
        const candidate = decoded
          .replace(/^\uFEFF/, "")
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n")
          .trim();
        if (PEM_PRIVATE_KEY_HEADER_RE.test(candidate)) {
          text = candidate;
        }
      }
    }
  }

  if (
    !text.includes("\n") &&
    text.includes("BEGIN") &&
    text.includes("PRIVATE KEY") &&
    text.includes("\\n")
  ) {
    text = text
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .trim();
  }

  if (!text.includes("\n")) {
    const singleLine = SINGLE_LINE_PRIVATE_KEY_PEM_RE.exec(text);
    if (singleLine?.[1] && singleLine[2] && singleLine[3]) {
      const body = singleLine[2].replace(/\s+/g, "");
      if (body.length > 0) {
        const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
        text = `${singleLine[1]}\n${wrapped}\n${singleLine[3]}`;
      }
    }
  }

  if (PEM_PRIVATE_KEY_HEADER_RE.test(text)) {
    const cleanedLines = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return `${cleanedLines.join("\n")}\n`;
  }

  return text;
}

function parseEd25519PrivateKey(privateKeyPem: string): KeyObject {
  if (typeof privateKeyPem !== "string" || privateKeyPem.includes("\0")) {
    throw new Error("The private key could not be read (expected an Ed25519 key as PKCS#8 PEM).");
  }
  const normalized = normalizePrivateKeyPem(privateKeyPem);
  let key: KeyObject;
  try {
    key = createPrivateKey(normalized);
  } catch {
    // Node's own message is kept out: it must never be able to carry part of the key.
    throw new Error("The private key could not be read (expected an Ed25519 key as PKCS#8 PEM).");
  }
  if (key.type !== "private") {
    throw new Error("The private key could not be read (expected an Ed25519 key as PKCS#8 PEM).");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The private key is ${key.asymmetricKeyType ?? "unknown"}, not Ed25519.`);
  }
  return key;
}

/** The public key of an Ed25519 private key, as PEM. Throws for any other kind of key. */
export function publicKeyPemOf(privateKeyPem: string): string {
  const key = parseEd25519PrivateKey(privateKeyPem);
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function publicKeyDer(publicKeyPem: string): Buffer {
  return createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
}

/** SHA-256 of the public key (its DER form), as hex: safe to print and to compare by eye. */
export function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash("sha256").update(publicKeyDer(publicKeyPem)).digest("hex");
}

export function samePublicKey(firstPem: string, secondPem: string): boolean {
  return publicKeyDer(firstPem).equals(publicKeyDer(secondPem));
}

/**
 * Throws unless the private key is the one whose public half is `expectedPublicKeyPem`
 * (by default the key pinned in the app). Run before anything is signed, so that a wrong
 * key never overwrites a good signature and never reaches a release.
 */
export function assertKeyMatches(
  privateKeyPem: string,
  expectedPublicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): void {
  const derived = publicKeyPemOf(privateKeyPem);
  if (!samePublicKey(derived, expectedPublicKeyPem)) {
    throw new Error(
      `The private key is not the release key: its public key (SHA-256 ${publicKeyFingerprint(derived)}) ` +
        `is not the expected one (SHA-256 ${publicKeyFingerprint(expectedPublicKeyPem)}).`,
    );
  }
}

function checksumsMessage(sums: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(CHECKSUMS_SIGNATURE_CONTEXT, "utf8"), sums]);
}

/** The signature of a checksum list, as base64. */
export function signChecksums(sums: Uint8Array, privateKeyPem: string): string {
  const key = parseEd25519PrivateKey(privateKeyPem);
  return sign(null, checksumsMessage(sums), key).toString("base64");
}

export function verifyChecksumsSignature(
  sums: Uint8Array,
  signatureBase64: string,
  publicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): boolean {
  const signature = Buffer.from(signatureBase64.trim(), "base64");
  if (signature.length !== 64) return false;
  try {
    return verify(null, checksumsMessage(sums), publicKeyPem, signature);
  } catch {
    return false;
  }
}

/** The files a checksum list names, as `sha256sum` writes it. File names may hold spaces. */
export function parseChecksums(text: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    const name = match?.[2] ?? "";
    if (!match?.[1] || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`Line ${index + 1} of the checksum list is not "<sha256>  <file name>".`);
    }
    if (files.has(name)) throw new Error(`The checksum list names "${name}" twice.`);
    files.set(name, match[1]);
  }
  if (files.size === 0) throw new Error("The checksum list names no files.");
  return files;
}

export interface ChecksumsVerdict {
  ok: boolean;
  /** One line a problem; empty when `ok`. */
  problems: string[];
  files: number;
}

export interface ChecksumsSignatureVerdict {
  ok: boolean;
  problems: string[];
  entries: Map<string, string>;
}

/**
 * Verifies a `SHA256SUMS.txt` file strictly against its detached `SHA256SUMS.txt.sig`
 * Ed25519 signature and parses all checksum lines without requiring artifact binaries on disk.
 */
export async function verifyChecksumsSignatureOnly(
  sumsPath: string,
  publicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): Promise<ChecksumsSignatureVerdict> {
  let sums: Buffer;
  try {
    sums = await readFile(sumsPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    return {
      ok: false,
      problems: [`Could not read ${sumsPath} (${code}).`],
      entries: new Map(),
    };
  }
  const signature = await readFile(`${sumsPath}.sig`, "utf8").catch(() => null);
  if (signature === null) {
    return { ok: false, problems: [`${sumsPath}.sig is missing.`], entries: new Map() };
  }
  if (!verifyChecksumsSignature(sums, signature, publicKeyPem)) {
    return {
      ok: false,
      problems: ["The signature is not the release key's signature of this checksum list."],
      entries: new Map(),
    };
  }
  try {
    const entries = parseChecksums(sums.toString("utf8"));
    return { ok: true, problems: [], entries };
  } catch (error) {
    return {
      ok: false,
      problems: [error instanceof Error ? error.message : String(error)],
      entries: new Map(),
    };
  }
}

/**
 * Checks a signed checksum list: the signature against the public key, then every file it
 * names, in the list's own folder, against its SHA-256. A file that is named and missing is
 * a problem; so is a list without a signature.
 */
export async function verifyChecksumsFile(
  sumsPath: string,
  publicKeyPem: string = BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
): Promise<ChecksumsVerdict> {
  const sigVerdict = await verifyChecksumsSignatureOnly(sumsPath, publicKeyPem);
  if (!sigVerdict.ok) {
    return { ok: false, problems: sigVerdict.problems, files: 0 };
  }
  const named = sigVerdict.entries;
  const problems: string[] = [];
  for (const [name, expected] of named) {
    let actual: string;
    try {
      actual = await sha256OfFile(join(dirname(sumsPath), name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      problems.push(
        code === "ENOENT"
          ? `${name} is named in the list and is not there.`
          : `${name} could not be read (${code}).`,
      );
      continue;
    }
    if (actual !== expected) problems.push(`${name} does not match its SHA-256 in the list.`);
  }
  return { ok: problems.length === 0, problems, files: named.size };
}

/** Read a piece at a time: an installer need not fit in memory to be checked. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export const DEFAULT_RELEASE_REPO = "bwiemz/astra-navi-desktop" as const;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const METADATA_SKIP_NAMES = new Set([
  "sha256sums.txt",
  "sha256sums.txt.sig",
  "edition-manifest.json",
  "runtime-manifest.json",
  "browser-bridge-checksums.txt",
  "win-hands.exe",
]);

export interface InferredRuntimeArtifactMetadata {
  kind: SignedRuntimeArtifactKind;
  platform: SignedRuntimePlatform;
  arch: SignedRuntimeArch;
  format: SignedRuntimeArtifactFormat;
  osSignaturePolicy: OsSignaturePolicy;
  priority: number;
}

function inferArchFromFilename(filename: string): SignedRuntimeArch | null {
  if (/(?:^|[-_. ])universal(?:$|[-_. ])/i.test(filename)) return "universal";
  if (/(?:^|[-_. ])(arm64|aarch64)(?:$|[-_. ])/i.test(filename)) return "arm64";
  if (/(?:^|[-_. ])(x64|x86_64|amd64)(?:$|[-_. ])/i.test(filename)) return "x64";
  return null;
}

/**
 * Classifies a release filename from `SHA256SUMS.txt` into a `SignedRuntimeArtifact`
 * descriptor, or returns `null` for non-installer sidecars/metadata (`.blockmap`,
 * `edition-manifest.json`, browser extension zips, internal helper binaries).
 */
export function inferRuntimeArtifactMetadata(
  filename: string,
): InferredRuntimeArtifactMetadata | null {
  const lower = filename.toLowerCase();
  if (
    METADATA_SKIP_NAMES.has(lower) ||
    /^win-hands(?:-[a-z0-9-]+)?\.exe$/i.test(lower) ||
    lower.endsWith(".blockmap") ||
    lower.endsWith(".sig") ||
    lower.endsWith(".aab") ||
    lower.startsWith("sha256sums") ||
    lower.startsWith("astra-navi-browser-bridge-")
  ) {
    return null;
  }

  const explicitArch = inferArchFromFilename(filename);

  if (lower.endsWith(".appimage")) {
    return {
      kind: "app",
      platform: "linux",
      arch: explicitArch ?? "x64",
      format: "AppImage",
      osSignaturePolicy: "ed25519-only",
      priority: 10,
    };
  }
  if (lower.endsWith(".deb")) {
    return {
      kind: "app",
      platform: "linux",
      arch: explicitArch ?? "x64",
      format: "deb",
      osSignaturePolicy: "ed25519-only",
      priority: 20,
    };
  }
  if (lower.endsWith(".rpm")) {
    return {
      kind: "app",
      platform: "linux",
      arch: explicitArch ?? "x64",
      format: "rpm",
      osSignaturePolicy: "ed25519-only",
      priority: 30,
    };
  }
  if (lower.endsWith(".exe")) {
    const isSetup = /(?:setup|nsis)/i.test(filename);
    return {
      kind: "app",
      platform: "win32",
      arch: explicitArch ?? "x64",
      format: isSetup ? "nsis" : "exe",
      osSignaturePolicy: "authenticode",
      priority: isSetup ? 10 : 20,
    };
  }
  if (lower.endsWith(".dmg")) {
    return {
      kind: "app",
      platform: "darwin",
      arch: explicitArch ?? "x64",
      format: "dmg",
      osSignaturePolicy: "codesign-notarized",
      priority: 10,
    };
  }
  if (lower.endsWith(".zip")) {
    if (/(?:^|[-_. ])win(?:32|64|dows)?(?:$|[-_. ])/i.test(filename)) {
      return {
        kind: "app",
        platform: "win32",
        arch: explicitArch ?? "x64",
        format: "zip",
        osSignaturePolicy: "authenticode",
        priority: 30,
      };
    }
    if (/(?:^|[-_. ])linux(?:$|[-_. ])/i.test(filename)) {
      return {
        kind: "app",
        platform: "linux",
        arch: explicitArch ?? "x64",
        format: "zip",
        osSignaturePolicy: "ed25519-only",
        priority: 40,
      };
    }
    return {
      kind: "app",
      platform: "darwin",
      arch: explicitArch ?? "x64",
      format: "zip",
      osSignaturePolicy: "codesign-notarized",
      priority: 20,
    };
  }
  if (lower.endsWith(".tar.xz") || lower.endsWith(".tar.gz")) {
    const isMac = /(?:^|[-_. ])(darwin|mac|macos)(?:$|[-_. ])/i.test(filename);
    return {
      kind: "app",
      platform: isMac ? "darwin" : "linux",
      arch: explicitArch ?? "x64",
      format: lower.endsWith(".tar.xz") ? "tar.xz" : "tar.gz",
      osSignaturePolicy: isMac ? "codesign-notarized" : "ed25519-only",
      priority: 35,
    };
  }
  if (lower.endsWith(".apk")) {
    return {
      kind: "companion",
      platform: "android",
      arch: explicitArch ?? "universal",
      format: "apk",
      osSignaturePolicy: "apk-v3",
      priority: 50,
    };
  }
  return null;
}

function makeSafeArtifactId(filename: string, usedIds: Set<string>): string {
  const base =
    filename
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/-+/g, "-")
      .replace(/[-.]+$/, "")
      .slice(0, 120) || "artifact";
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base.slice(0, 115)}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function buildPinnedDownloadUrl(repo: string, tag: string, filename: string): string {
  return new URL(
    `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`,
  ).toString();
}

function extractFilenameFromDownloadUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    if (!last) return null;
    const decoded = decodeURIComponent(last);
    if (
      !decoded ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded === "." ||
      decoded === ".."
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export interface BuildRuntimeManifestOptions {
  checksumsPath: string;
  version: string;
  tag?: string;
  repo?: string;
  sequenceNumber?: number;
  lifetimeDays?: number;
  minimumSafeVersion?: string;
  rollbackFloor?: number;
  minCompanionProtocolVersion?: number;
  keyId?: string;
  nowMs?: number;
}

/**
 * Builds an unsigned, schema-valid `SignedRuntimeManifest` from `SHA256SUMS.txt` and the
 * local release artifacts in the same directory (verifying each file's real size and SHA-256).
 */
export async function buildUnsignedRuntimeManifestFromChecksums(
  options: BuildRuntimeManifestOptions,
): Promise<UnsignedSignedRuntimeManifest> {
  const normalizedVersion = options.version.trim().replace(/^v/i, "");
  if (!parseRuntimeSemver(normalizedVersion)) {
    throw new Error(`Invalid SemVer --version "${options.version}".`);
  }
  const tag = (options.tag?.trim() || `v${normalizedVersion}`).trim();
  if (!tag || tag.includes("/") || tag.includes("\\") || tag.includes("..")) {
    throw new Error(`Invalid release --tag "${tag}".`);
  }
  const repo = (options.repo?.trim() || DEFAULT_RELEASE_REPO).trim();
  if (!REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid --repo "${repo}" (expected "<owner>/<repo>").`);
  }

  const nowMs = options.nowMs ?? Date.now();
  const lifetimeDays = options.lifetimeDays ?? MAX_MANIFEST_LIFETIME_DAYS;
  if (
    !Number.isFinite(lifetimeDays) ||
    lifetimeDays <= 0 ||
    lifetimeDays > MAX_MANIFEST_LIFETIME_DAYS
  ) {
    throw new Error(
      `Invalid --lifetime-days ${String(lifetimeDays)} (must be > 0 and <= ${MAX_MANIFEST_LIFETIME_DAYS}).`,
    );
  }
  const lifetimeMs = Math.min(
    Math.round(lifetimeDays * 24 * 60 * 60 * 1000),
    MAX_MANIFEST_LIFETIME_MS,
  );

  const sequenceNumber = options.sequenceNumber ?? Math.max(1, Math.floor(nowMs / 1000));
  if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 1) {
    throw new Error(`Invalid --sequence ${String(sequenceNumber)} (must be a positive integer).`);
  }

  const minimumSafeVersion = (options.minimumSafeVersion?.trim() || normalizedVersion).replace(
    /^v/i,
    "",
  );
  if (!parseRuntimeSemver(minimumSafeVersion)) {
    throw new Error(`Invalid --min-safe-version "${minimumSafeVersion}".`);
  }
  if (compareRuntimeSemver(normalizedVersion, minimumSafeVersion) < 0) {
    throw new Error(
      `--version (${normalizedVersion}) cannot be lower than --min-safe-version (${minimumSafeVersion}).`,
    );
  }

  const rollbackFloor = options.rollbackFloor ?? sequenceNumber;
  if (!Number.isSafeInteger(rollbackFloor) || rollbackFloor < 1 || rollbackFloor > sequenceNumber) {
    throw new Error(
      `Invalid --rollback-floor ${String(rollbackFloor)} (must be between 1 and sequenceNumber ${sequenceNumber}).`,
    );
  }

  const minCompanionProtocolVersion = options.minCompanionProtocolVersion ?? 1;
  if (!Number.isSafeInteger(minCompanionProtocolVersion) || minCompanionProtocolVersion < 1) {
    throw new Error(
      `Invalid --min-companion-protocol ${String(minCompanionProtocolVersion)} (must be a positive integer).`,
    );
  }

  const sumsText = await readFile(options.checksumsPath, "utf8");
  const checksums = parseChecksums(sumsText);
  const artifactsDir = dirname(options.checksumsPath);
  const usedIds = new Set<string>();
  const built: Array<{ priority: number; artifact: SignedRuntimeArtifact }> = [];

  for (const [name, expectedSha256] of checksums) {
    const meta = inferRuntimeArtifactMetadata(name);
    if (!meta) continue;

    const fullPath = join(artifactsDir, name);
    const info = await stat(fullPath);
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`Artifact "${name}" must be a non-empty regular file.`);
    }
    const actualSha256 = await sha256OfFile(fullPath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Artifact "${name}" does not match its SHA-256 in ${options.checksumsPath} (expected ${expectedSha256}, got ${actualSha256}).`,
      );
    }

    const blockmapName = `${name}.blockmap`;
    const blockmapExpectedSha = checksums.get(blockmapName);
    let blockmapUrl: string | undefined;
    let blockmapSha256: string | undefined;
    if (blockmapExpectedSha) {
      const bmPath = join(artifactsDir, blockmapName);
      const bmActual = await sha256OfFile(bmPath);
      if (bmActual !== blockmapExpectedSha) {
        throw new Error(
          `Blockmap "${blockmapName}" does not match its SHA-256 in ${options.checksumsPath}.`,
        );
      }
      blockmapUrl = buildPinnedDownloadUrl(repo, tag, blockmapName);
      blockmapSha256 = blockmapExpectedSha;
    }

    const artifact: SignedRuntimeArtifact = {
      kind: meta.kind,
      id: makeSafeArtifactId(name, usedIds),
      version: normalizedVersion,
      platform: meta.platform,
      arch: meta.arch,
      format: meta.format,
      url: buildPinnedDownloadUrl(repo, tag, name),
      sha256: expectedSha256,
      sizeBytes: info.size,
      osSignaturePolicy: meta.osSignaturePolicy,
      ...(blockmapUrl && blockmapSha256 ? { blockmapUrl, blockmapSha256 } : {}),
    };
    built.push({ priority: meta.priority, artifact });
  }

  if (built.length === 0) {
    throw new Error(
      `No releasable installer or companion artifacts were found in ${options.checksumsPath}.`,
    );
  }

  built.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.artifact.platform.localeCompare(b.artifact.platform) ||
      a.artifact.arch.localeCompare(b.artifact.arch) ||
      a.artifact.id.localeCompare(b.artifact.id),
  );

  const releaseUrl = new URL(
    `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
  ).toString();

  return {
    schemaVersion: SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    sequenceNumber,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + lifetimeMs).toISOString(),
    appVersion: normalizedVersion,
    tag,
    releaseUrl,
    minCompanionProtocolVersion,
    minimumSafeVersion,
    rollbackFloor,
    ...(options.keyId ? { keyId: options.keyId } : {}),
    artifacts: built.map((entry) => entry.artifact),
  };
}

/**
 * Builds and signs a `SignedRuntimeManifest` from `SHA256SUMS.txt` using the Ed25519 release key
 * (`SIGNED_RUNTIME_MANIFEST_CONTEXT`), after asserting the private key matches the expected public key.
 */
export async function signRuntimeManifestFromChecksums(
  options: BuildRuntimeManifestOptions & {
    privateKeyPem: string;
    expectedPublicKeyPem?: string;
  },
): Promise<SignedRuntimeManifest> {
  const expectedPublicKeyPem =
    options.expectedPublicKeyPem ?? BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const normalizedPrivateKeyPem = normalizePrivateKeyPem(options.privateKeyPem);
  assertKeyMatches(normalizedPrivateKeyPem, expectedPublicKeyPem);
  const unsigned = await buildUnsignedRuntimeManifestFromChecksums({
    ...options,
    keyId: options.keyId ?? `release-${publicKeyFingerprint(expectedPublicKeyPem).slice(0, 16)}`,
  });
  return signRuntimeManifest(unsigned, normalizedPrivateKeyPem);
}

function verifyManifestArtifactsAgainstChecksums(
  manifest: SignedRuntimeManifest,
  checksums: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  for (const artifact of manifest.artifacts) {
    const filename = extractFilenameFromDownloadUrl(artifact.url);
    if (!filename) {
      problems.push(
        `Artifact "${artifact.id}" has an invalid download filename in URL ${artifact.url}.`,
      );
      continue;
    }
    const expectedSha = checksums.get(filename);
    if (!expectedSha) {
      problems.push(`${filename} is listed in runtime-manifest.json but missing from SHA256SUMS.txt.`);
    } else if (expectedSha.toLowerCase() !== artifact.sha256.toLowerCase()) {
      problems.push(`${filename} SHA-256 in runtime-manifest.json does not match SHA256SUMS.txt.`);
    }
    if (artifact.blockmapUrl && artifact.blockmapSha256) {
      const bmName = extractFilenameFromDownloadUrl(artifact.blockmapUrl);
      if (!bmName) {
        problems.push(`Artifact "${artifact.id}" has an invalid blockmap filename.`);
      } else {
        const expectedBmSha = checksums.get(bmName);
        if (!expectedBmSha) {
          problems.push(`${bmName} is listed as blockmap in runtime-manifest.json but missing from SHA256SUMS.txt.`);
        } else if (expectedBmSha.toLowerCase() !== artifact.blockmapSha256.toLowerCase()) {
          problems.push(`${bmName} blockmapSha256 in runtime-manifest.json does not match SHA256SUMS.txt.`);
        }
      }
    }
  }
  return problems;
}

export interface RenewRuntimeManifestOptions {
  manifestPath: string;
  checksumsPath: string;
  privateKeyPem: string;
  expectedPublicKeyPem?: string;
  lifetimeDays?: number;
  sequenceNumber?: number;
  rollbackFloor?: number;
  nowMs?: number;
}

/**
 * Renews an existing authentic `SignedRuntimeManifest` with a fresh `<= 30 days` validity window
 * and strictly higher `sequenceNumber` without re-downloading installer binaries.
 *
 * Security invariants:
 * - Verifies `privateKeyPem` matches `expectedPublicKeyPem`.
 * - Verifies `SHA256SUMS.txt` + `SHA256SUMS.txt.sig` against `expectedPublicKeyPem`.
 * - Verifies the existing manifest's schema, pinned origins, and Ed25519 signature (evaluating
 *   at `issuedAt + 1s` so an already-expired authentic manifest can still be renewed, while any
 *   tampered/forged manifest is rejected fail-closed).
 * - Confirms every artifact (and optional blockmap) SHA-256 matches `SHA256SUMS.txt`.
 * - Copies all artifact metadata, version, tag, and URLs verbatim.
 */
export async function renewRuntimeManifestFromExisting(
  options: RenewRuntimeManifestOptions,
): Promise<SignedRuntimeManifest> {
  const expectedPublicKeyPem =
    options.expectedPublicKeyPem ?? BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const normalizedPrivateKeyPem = normalizePrivateKeyPem(options.privateKeyPem);
  assertKeyMatches(normalizedPrivateKeyPem, expectedPublicKeyPem);

  const sumsVerdict = await verifyChecksumsSignatureOnly(
    options.checksumsPath,
    expectedPublicKeyPem,
  );
  if (!sumsVerdict.ok) {
    throw new Error(`Checksum signature verification failed: ${sumsVerdict.problems.join(" ")}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await readFile(options.manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read or parse existing manifest ${options.manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const issuedAtRaw =
    rawJson && typeof rawJson === "object"
      ? (rawJson as Record<string, unknown>)["issuedAt"]
      : undefined;
  const issuedAtMs = typeof issuedAtRaw === "string" ? Date.parse(issuedAtRaw) : Number.NaN;
  if (!Number.isFinite(issuedAtMs)) {
    throw new Error("Existing manifest is missing a valid ISO 8601 issuedAt timestamp.");
  }

  // Strip any existing online timestampAttestation so root-key renewal authenticates
  // the immutable root-signed base manifest cleanly without requiring timestamp keys.
  const baseCandidate =
    rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)
      ? { ...(rawJson as Record<string, unknown>) }
      : rawJson;
  if (baseCandidate && typeof baseCandidate === "object" && !Array.isArray(baseCandidate)) {
    delete (baseCandidate as Record<string, unknown>)["timestampAttestation"];
  }
  const prevEffectiveSeq =
    rawJson &&
    typeof rawJson === "object" &&
    !Array.isArray(rawJson) &&
    (rawJson as Record<string, unknown>)["timestampAttestation"] &&
    typeof (rawJson as Record<string, unknown>)["timestampAttestation"] === "object" &&
    typeof ((rawJson as Record<string, unknown>)["timestampAttestation"] as Record<string, unknown>)[
      "sequenceNumber"
    ] === "number"
      ? (((rawJson as Record<string, unknown>)["timestampAttestation"] as Record<string, unknown>)[
          "sequenceNumber"
        ] as number)
      : 0;

  const verifiedExisting = verifySignedRuntimeManifest(baseCandidate, {
    trustedPublicKeysPem: [expectedPublicKeyPem],
    nowMs: () => issuedAtMs + 1000,
  });
  if (!verifiedExisting.ok) {
    throw new Error(
      `Existing manifest failed authentication (${verifiedExisting.code}): ${verifiedExisting.reason}`,
    );
  }
  const existing = verifiedExisting.manifest;
  const checksumProblems = verifyManifestArtifactsAgainstChecksums(existing, sumsVerdict.entries);
  if (checksumProblems.length > 0) {
    throw new Error(
      `Existing manifest does not match signed SHA256SUMS.txt: ${checksumProblems.join(" ")}`,
    );
  }

  const nowMs = options.nowMs ?? Date.now();
  const lifetimeDays = options.lifetimeDays ?? MAX_MANIFEST_LIFETIME_DAYS;
  if (
    !Number.isFinite(lifetimeDays) ||
    lifetimeDays <= 0 ||
    lifetimeDays > MAX_MANIFEST_LIFETIME_DAYS
  ) {
    throw new Error(
      `Invalid --lifetime-days ${String(lifetimeDays)} (must be > 0 and <= ${MAX_MANIFEST_LIFETIME_DAYS}).`,
    );
  }
  const lifetimeMs = Math.min(
    Math.round(lifetimeDays * 24 * 60 * 60 * 1000),
    MAX_MANIFEST_LIFETIME_MS,
  );

  const minNextSeq = Math.max(existing.sequenceNumber, prevEffectiveSeq);
  const sequenceNumber =
    options.sequenceNumber ?? Math.max(minNextSeq + 1, Math.floor(nowMs / 1000));
  if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber <= minNextSeq) {
    throw new Error(
      `Renewed --sequence ${String(sequenceNumber)} must be strictly greater than existing sequenceNumber ${minNextSeq}.`,
    );
  }
  const prevFloor = existing.rollbackFloor ?? 1;
  const rollbackFloor = options.rollbackFloor ?? sequenceNumber;
  if (
    !Number.isSafeInteger(rollbackFloor) ||
    rollbackFloor < prevFloor ||
    rollbackFloor > sequenceNumber
  ) {
    throw new Error(
      `Invalid --rollback-floor ${String(rollbackFloor)} (must be between ${prevFloor} and ${sequenceNumber}).`,
    );
  }

  const unsigned: UnsignedSignedRuntimeManifest = {
    schemaVersion: existing.schemaVersion,
    sequenceNumber,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + lifetimeMs).toISOString(),
    appVersion: existing.appVersion,
    tag: existing.tag,
    releaseUrl: existing.releaseUrl,
    minCompanionProtocolVersion: existing.minCompanionProtocolVersion,
    ...(existing.minimumSafeVersion !== undefined
      ? { minimumSafeVersion: existing.minimumSafeVersion }
      : {}),
    rollbackFloor,
    keyId: existing.keyId ?? `release-${publicKeyFingerprint(expectedPublicKeyPem).slice(0, 16)}`,
    artifacts: existing.artifacts.map((artifact) => ({ ...artifact })),
  };

  return signRuntimeManifest(unsigned, normalizedPrivateKeyPem);
}

export interface CountersignRuntimeManifestTimestampOptions {
  manifestPath: string;
  checksumsPath: string;
  timestampPrivateKeyPem: string;
  expectedPublicKeyPem?: string;
  expectedTimestampPublicKeyPem?: string;
  lifetimeDays?: number;
  sequenceNumber?: number;
  nowMs?: number;
}

/**
 * Two-key TUF renewal: authenticates an existing root-signed `runtime-manifest.json`
 * (including already-expired manifests) and `SHA256SUMS.txt` against the pinned root key,
 * then attaches a fresh Ed25519 `timestampAttestation` signed by the dedicated online
 * timestamp key while leaving the base manifest and root `signature` 100% untouched.
 */
export async function countersignRuntimeManifestTimestamp(
  options: CountersignRuntimeManifestTimestampOptions,
): Promise<SignedRuntimeManifest> {
  const expectedPublicKeyPem =
    options.expectedPublicKeyPem ?? BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const expectedTimestampPublicKeyPem =
    options.expectedTimestampPublicKeyPem ?? BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM;
  const normalizedTimestampKeyPem = normalizePrivateKeyPem(options.timestampPrivateKeyPem);
  assertKeyMatches(normalizedTimestampKeyPem, expectedTimestampPublicKeyPem);

  const sumsVerdict = await verifyChecksumsSignatureOnly(
    options.checksumsPath,
    expectedPublicKeyPem,
  );
  if (!sumsVerdict.ok) {
    throw new Error(`Checksum signature verification failed: ${sumsVerdict.problems.join(" ")}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await readFile(options.manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read or parse existing manifest ${options.manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const issuedAtRaw =
    rawJson && typeof rawJson === "object"
      ? (rawJson as Record<string, unknown>)["issuedAt"]
      : undefined;
  const baseIssuedAtMs = typeof issuedAtRaw === "string" ? Date.parse(issuedAtRaw) : Number.NaN;
  if (!Number.isFinite(baseIssuedAtMs)) {
    throw new Error("Existing manifest is missing a valid ISO 8601 issuedAt timestamp.");
  }

  // Strip any prior timestampAttestation so we authenticate the immutable base root signature.
  const baseCandidate =
    rawJson && typeof rawJson === "object"
      ? { ...(rawJson as Record<string, unknown>) }
      : rawJson;
  if (baseCandidate && typeof baseCandidate === "object") {
    delete (baseCandidate as Record<string, unknown>)["timestampAttestation"];
  }
  const verifiedBase = verifySignedRuntimeManifest(baseCandidate, {
    trustedPublicKeysPem: [expectedPublicKeyPem],
    nowMs: () => baseIssuedAtMs + 1000,
  });
  if (!verifiedBase.ok) {
    throw new Error(
      `Existing manifest failed root authentication (${verifiedBase.code}): ${verifiedBase.reason}`,
    );
  }
  const baseManifest = verifiedBase.manifest;
  const checksumProblems = verifyManifestArtifactsAgainstChecksums(
    baseManifest,
    sumsVerdict.entries,
  );
  if (checksumProblems.length > 0) {
    throw new Error(
      `Existing manifest does not match signed SHA256SUMS.txt: ${checksumProblems.join(" ")}`,
    );
  }

  const priorTsSeq =
    rawJson &&
    typeof rawJson === "object" &&
    (rawJson as Record<string, unknown>)["timestampAttestation"] &&
    typeof (rawJson as Record<string, unknown>)["timestampAttestation"] === "object"
      ? Number(
          ((rawJson as Record<string, unknown>)["timestampAttestation"] as Record<string, unknown>)[
            "sequenceNumber"
          ],
        )
      : 0;
  const prevEffectiveSeq = Math.max(
    baseManifest.sequenceNumber,
    Number.isSafeInteger(priorTsSeq) && priorTsSeq > 0 ? priorTsSeq : 0,
  );

  const nowMs = options.nowMs ?? Date.now();
  const lifetimeDays = options.lifetimeDays ?? MAX_MANIFEST_LIFETIME_DAYS;
  if (
    !Number.isFinite(lifetimeDays) ||
    lifetimeDays <= 0 ||
    lifetimeDays > MAX_MANIFEST_LIFETIME_DAYS
  ) {
    throw new Error(
      `Invalid --lifetime-days ${String(lifetimeDays)} (must be > 0 and <= ${MAX_MANIFEST_LIFETIME_DAYS}).`,
    );
  }
  const lifetimeMs = Math.min(
    Math.round(lifetimeDays * 24 * 60 * 60 * 1000),
    MAX_MANIFEST_LIFETIME_MS,
  );
  const sequenceNumber =
    options.sequenceNumber ?? Math.max(prevEffectiveSeq + 1, Math.floor(nowMs / 1000));
  if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber <= prevEffectiveSeq) {
    throw new Error(
      `Renewed --sequence ${String(sequenceNumber)} must be strictly greater than previous sequenceNumber ${prevEffectiveSeq}.`,
    );
  }
  if (nowMs < baseIssuedAtMs) {
    throw new Error("Refusing to issue timestampAttestation earlier than base manifest issuedAt.");
  }

  const { signature: baseSig, timestampAttestation: _prevTs, ...baseUnsigned } = baseManifest;
  void _prevTs;
  const timestampAttestation = signManifestTimestampAttestation(
    {
      schemaVersion: 1,
      manifestSha256: computeRuntimeManifestSha256(baseUnsigned),
      sequenceNumber,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + lifetimeMs).toISOString(),
      keyId: computeTimestampKeyId(expectedTimestampPublicKeyPem),
    },
    normalizedTimestampKeyPem,
  );

  return {
    ...baseUnsigned,
    signature: baseSig,
    timestampAttestation,
  };
}

/**
 * Selects the highest published SemVer release tag from a GitHub Releases API list,
 * skipping drafts and including pre-releases (matching `src/core/updateCheck.ts`).
 */
export function selectLatestPublishedReleaseTag(
  releases: readonly { tag_name: string; draft?: boolean; prerelease?: boolean }[],
): string | null {
  let bestTag: string | null = null;
  let bestVer = "";
  for (const rel of releases) {
    if (!rel || rel.draft === true || typeof rel.tag_name !== "string") continue;
    const tag = rel.tag_name.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tag)) continue;
    const ver = tag.replace(/^v/i, "");
    if (/^v/i.test(ver) || !parseRuntimeSemver(ver)) continue;
    if (!bestTag || compareRuntimeSemver(ver, bestVer) > 0) {
      bestTag = tag;
      bestVer = ver;
    }
  }
  return bestTag;
}

/**
 * Selects every published release tag whose signed `runtime-manifest.json` must stay fresh:
 * - The highest published stable release (if any), AND
 * - The highest published pre-release/beta tag if no stable release exists OR the newest beta
 *   has a higher SemVer than the latest stable release (so post-1.0.0 stable users and beta
 *   testers both receive fresh manifests).
 */
export function selectPublishedReleaseTagsForRenewal(
  releases: readonly { tag_name: string; draft?: boolean; prerelease?: boolean }[],
): string[] {
  let bestStableTag: string | null = null;
  let bestStableVer = "";
  let bestPrereleaseTag: string | null = null;
  let bestPrereleaseVer = "";

  for (const rel of releases) {
    if (!rel || rel.draft === true || typeof rel.tag_name !== "string") continue;
    const tag = rel.tag_name.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tag)) continue;
    const ver = tag.replace(/^v/i, "");
    if (/^v/i.test(ver)) continue;
    const parsed = parseRuntimeSemver(ver);
    if (!parsed) continue;
    const isPrerelease = rel.prerelease === true || parsed.prerelease.length > 0;
    if (isPrerelease) {
      if (!bestPrereleaseTag || compareRuntimeSemver(ver, bestPrereleaseVer) > 0) {
        bestPrereleaseTag = tag;
        bestPrereleaseVer = ver;
      }
    } else if (!bestStableTag || compareRuntimeSemver(ver, bestStableVer) > 0) {
      bestStableTag = tag;
      bestStableVer = ver;
    }
  }

  const tags: string[] = [];
  if (bestStableTag) tags.push(bestStableTag);
  if (
    bestPrereleaseTag &&
    (!bestStableTag || compareRuntimeSemver(bestPrereleaseVer, bestStableVer) > 0)
  ) {
    tags.push(bestPrereleaseTag);
  }
  return tags;
}

export interface RuntimeManifestVerdict {
  ok: boolean;
  problems: string[];
  artifacts: number;
  code?: VerifyManifestFailureCode | "INVALID_JSON" | "ARTIFACT_MISMATCH";
  manifest?: SignedRuntimeManifest;
  /** Set when the root signature is 150 days old or more (`ROOT_MANIFEST_RENEWAL_WARNING_DAYS`). */
  rootRenewalWarning?: string;
}

/**
 * Verifies a signed `runtime-manifest.json` against the pinned Ed25519 public key (including
 * schema, pinned HTTPS origins, `<= 30 days` lifetime, wall-clock freshness, `minimumSafeVersion`,
 * and `rollbackFloor`) AND either:
 * - verifies every listed artifact (and optional `.blockmap`) exists on disk and matches its exact
 *   `sizeBytes` and SHA-256 digest (default), OR
 * - when `manifestOnly: true`, skips on-disk installer reads (optionally cross-checking all hashes
 *   against a signature-verified `SHA256SUMS.txt` when `checksumsPath` is supplied).
 */
export async function verifyRuntimeManifestFile(
  manifestPath: string,
  options: {
    publicKeyPem?: string;
    timestampPublicKeyPem?: string;
    artifactsDir?: string;
    manifestOnly?: boolean;
    checksumsPath?: string;
    nowMs?: () => number;
    currentVersion?: string;
  } = {},
): Promise<RuntimeManifestVerdict> {
  const publicKeyPem = options.publicKeyPem ?? BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const timestampPublicKeyPem =
    options.timestampPublicKeyPem ?? BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM;
  const artifactsDir = options.artifactsDir ?? dirname(manifestPath);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      problems: [
        `Could not read or parse ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      artifacts: 0,
      code: "INVALID_JSON",
    };
  }

  const verified = verifySignedRuntimeManifest(rawJson, {
    trustedPublicKeysPem: [publicKeyPem],
    trustedTimestampPublicKeysPem: [timestampPublicKeyPem],
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
  });
  if (!verified.ok) {
    return {
      ok: false,
      problems: [verified.reason],
      artifacts: 0,
      code: verified.code,
    };
  }

  const aging = verified.rootRenewalWarning
    ? { rootRenewalWarning: verified.rootRenewalWarning }
    : {};
  const problems: string[] = [];
  if (options.checksumsPath) {
    const sumsVerdict = await verifyChecksumsSignatureOnly(options.checksumsPath, publicKeyPem);
    if (!sumsVerdict.ok) {
      problems.push(...sumsVerdict.problems);
    } else {
      problems.push(...verifyManifestArtifactsAgainstChecksums(verified.manifest, sumsVerdict.entries));
    }
  }
  if (options.manifestOnly) {
    return {
      ok: problems.length === 0,
      problems,
      artifacts: verified.manifest.artifacts.length,
      ...(problems.length > 0 ? { code: "ARTIFACT_MISMATCH" as const } : {}),
      manifest: verified.manifest,
      ...aging,
    };
  }
  for (const artifact of verified.manifest.artifacts) {
    const filename = extractFilenameFromDownloadUrl(artifact.url);
    if (!filename) {
      problems.push(
        `Artifact "${artifact.id}" has an invalid download filename in URL ${artifact.url}.`,
      );
      continue;
    }
    if (artifact.sizeBytes === undefined) {
      problems.push(`Artifact "${artifact.id}" (${filename}) is missing required sizeBytes.`);
    }

    const fullPath = join(artifactsDir, filename);
    let actualSize: number;
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) {
        problems.push(`${filename} is listed in runtime-manifest.json but is not a regular file.`);
        continue;
      }
      actualSize = info.size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      problems.push(
        code === "ENOENT"
          ? `${filename} is listed in runtime-manifest.json and is not there.`
          : `${filename} could not be read (${code}).`,
      );
      continue;
    }

    if (artifact.sizeBytes !== undefined && actualSize !== artifact.sizeBytes) {
      problems.push(
        `${filename} size mismatch (manifest declares ${artifact.sizeBytes} bytes, file is ${actualSize} bytes).`,
      );
    }

    const actualSha256 = await sha256OfFile(fullPath);
    if (actualSha256 !== artifact.sha256.toLowerCase()) {
      problems.push(`${filename} does not match its SHA-256 in runtime-manifest.json.`);
    }

    if (artifact.blockmapUrl && artifact.blockmapSha256) {
      const bmName = extractFilenameFromDownloadUrl(artifact.blockmapUrl);
      if (!bmName) {
        problems.push(`Artifact "${artifact.id}" has an invalid blockmap filename.`);
      } else {
        try {
          const bmActual = await sha256OfFile(join(artifactsDir, bmName));
          if (bmActual !== artifact.blockmapSha256.toLowerCase()) {
            problems.push(`${bmName} does not match its blockmapSha256 in runtime-manifest.json.`);
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
          problems.push(
            code === "ENOENT"
              ? `${bmName} is listed as blockmap in runtime-manifest.json and is not there.`
              : `${bmName} could not be read (${code}).`,
          );
        }
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    artifacts: verified.manifest.artifacts.length,
    ...(problems.length > 0 ? { code: "ARTIFACT_MISMATCH" as const } : {}),
    manifest: verified.manifest,
    ...aging,
  };
}

function flag(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index !== -1 ? (process.argv[index + 1] ?? null) : null;
}

/** The private key from `--key-file`. Refuses a file that others on the machine can read. */
export async function readPrivateKeyFile(path: string): Promise<string> {
  const info = await stat(path);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(
      `${path} can be read by other users (mode ${(info.mode & 0o777).toString(8)}). Run: chmod 600 "${path}"`,
    );
  }
  return normalizePrivateKeyPem(await readFile(path, "utf8"));
}

const USAGE = [
  "Usage:",
  "  node scripts/sign-release.ts check-key --key-file <private.pem> [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts check-timestamp-key --key-file <private.pem> [--timestamp-public-key-file <public.pem>]",
  "  node scripts/sign-release.ts sign-checksums --key-file <private.pem> --file <SHA256SUMS.txt> [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts verify-checksums --file <SHA256SUMS.txt> [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts sign-runtime-manifest --key-file <private.pem> --checksums <SHA256SUMS.txt> --version <semver> [--tag <tag>] [--repo <owner/repo>] --out <runtime-manifest.json> [--sequence <int>] [--lifetime-days <1-30>] [--min-safe-version <semver>] [--rollback-floor <int>] [--public-key-file <public.pem>]",
  "  node scripts/sign-release.ts renew-runtime-manifest (--timestamp-key-file <ts-private.pem> | --key-file <private.pem>) --manifest <runtime-manifest.json> --checksums <SHA256SUMS.txt> --out <renewed-manifest.json> [--lifetime-days <1-30>] [--sequence <int>] [--rollback-floor <int>] [--public-key-file <public.pem>] [--timestamp-public-key-file <ts-public.pem>]",
  "  node scripts/sign-release.ts verify-runtime-manifest --file <runtime-manifest.json> [--dir <artifacts-dir>] [--manifest-only] [--checksums <SHA256SUMS.txt>] [--warnings-file <file>] [--public-key-file <public.pem>] [--timestamp-public-key-file <ts-public.pem>]",
  "  node scripts/sign-release.ts resolve-release-tag --file <releases.json>",
  "  node scripts/sign-release.ts resolve-release-tags --file <releases.json>",
].join("\n");

function parseOptionalIntFlag(name: string): number | undefined {
  const raw = flag(name);
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Flag ${name} must be a positive integer (got "${raw}").`);
  }
  return Number(raw.trim());
}

async function main(): Promise<number> {
  const command = process.argv[2];
  const publicKeyFile = flag("--public-key-file");
  const publicKeyPem = publicKeyFile
    ? await readFile(publicKeyFile, "utf8")
    : BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM;
  const timestampPublicKeyFile = flag("--timestamp-public-key-file");
  const timestampPublicKeyPem = timestampPublicKeyFile
    ? await readFile(timestampPublicKeyFile, "utf8")
    : BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM;
  const keyFile = flag("--key-file");
  const timestampKeyFile = flag("--timestamp-key-file");
  const file = flag("--file");

  if (command === "check-key" && keyFile) {
    assertKeyMatches(await readPrivateKeyFile(keyFile), publicKeyPem);
    console.log(
      `The private key matches the expected public key (SHA-256 ${publicKeyFingerprint(publicKeyPem)}).`,
    );
    return 0;
  }
  if (command === "check-timestamp-key" && keyFile) {
    assertKeyMatches(await readPrivateKeyFile(keyFile), timestampPublicKeyPem);
    console.log(
      `The timestamp private key matches the expected public key (SHA-256 ${publicKeyFingerprint(timestampPublicKeyPem)}).`,
    );
    return 0;
  }
  if (command === "sign-checksums" && keyFile && file) {
    const privateKeyPem = await readPrivateKeyFile(keyFile);
    assertKeyMatches(privateKeyPem, publicKeyPem);
    const sums = await readFile(file);
    const named = parseChecksums(sums.toString("utf8"));
    await writeFile(`${file}.sig`, `${signChecksums(sums, privateKeyPem)}\n`, "utf8");
    const verdict = await verifyChecksumsFile(file, publicKeyPem);
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    console.log(`Signed ${file} (${named.size} files) as ${file}.sig and checked it.`);
    return 0;
  }
  if (command === "verify-checksums" && file) {
    const verdict = await verifyChecksumsFile(file, publicKeyPem);
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    console.log(`${file}: signature good, ${verdict.files} files match.`);
    return 0;
  }
  if (command === "sign-runtime-manifest") {
    const checksumsPath = flag("--checksums") ?? file;
    const version = flag("--version");
    const outPath = flag("--out");
    if (!keyFile || !checksumsPath || !version || !outPath) {
      console.error(USAGE);
      return 2;
    }
    const privateKeyPem = await readPrivateKeyFile(keyFile);
    const tag = flag("--tag") ?? undefined;
    const repo = flag("--repo") ?? undefined;
    const minSafeVersion = flag("--min-safe-version") ?? undefined;
    const sequenceNumber = parseOptionalIntFlag("--sequence");
    const rollbackFloor = parseOptionalIntFlag("--rollback-floor");
    const minCompanionProtocolVersion = parseOptionalIntFlag("--min-companion-protocol");
    const lifetimeDaysRaw = flag("--lifetime-days");
    const lifetimeDays = lifetimeDaysRaw !== null ? Number(lifetimeDaysRaw) : undefined;

    const signed = await signRuntimeManifestFromChecksums({
      checksumsPath,
      version,
      ...(tag ? { tag } : {}),
      ...(repo ? { repo } : {}),
      ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
      ...(lifetimeDays !== undefined ? { lifetimeDays } : {}),
      ...(minSafeVersion ? { minimumSafeVersion: minSafeVersion } : {}),
      ...(rollbackFloor !== undefined ? { rollbackFloor } : {}),
      ...(minCompanionProtocolVersion !== undefined ? { minCompanionProtocolVersion } : {}),
      privateKeyPem,
      expectedPublicKeyPem: publicKeyPem,
    });
    await writeFile(outPath, `${JSON.stringify(signed, null, 2)}\n`, "utf8");
    const verdict = await verifyRuntimeManifestFile(outPath, {
      publicKeyPem,
      artifactsDir: dirname(checksumsPath),
    });
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    console.log(
      `Signed runtime manifest ${outPath} (v${signed.appVersion}, seq #${signed.sequenceNumber}, ${verdict.artifacts} artifacts) and verified it.`,
    );
    return 0;
  }
  if (command === "renew-runtime-manifest") {
    const manifestPath = flag("--manifest");
    const checksumsPath = flag("--checksums");
    const outPath = flag("--out");
    if ((!timestampKeyFile && !keyFile) || !manifestPath || !checksumsPath || !outPath) {
      console.error(USAGE);
      return 2;
    }
    const sequenceNumber = parseOptionalIntFlag("--sequence");
    const rollbackFloor = parseOptionalIntFlag("--rollback-floor");
    const lifetimeDaysRaw = flag("--lifetime-days");
    const lifetimeDays = lifetimeDaysRaw !== null ? Number(lifetimeDaysRaw) : undefined;
    const renewed = timestampKeyFile
      ? await countersignRuntimeManifestTimestamp({
          manifestPath,
          checksumsPath,
          timestampPrivateKeyPem: await readPrivateKeyFile(timestampKeyFile),
          expectedPublicKeyPem: publicKeyPem,
          expectedTimestampPublicKeyPem: timestampPublicKeyPem,
          ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
          ...(lifetimeDays !== undefined ? { lifetimeDays } : {}),
        })
      : await renewRuntimeManifestFromExisting({
          manifestPath,
          checksumsPath,
          privateKeyPem: await readPrivateKeyFile(keyFile as string),
          expectedPublicKeyPem: publicKeyPem,
          ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
          ...(rollbackFloor !== undefined ? { rollbackFloor } : {}),
          ...(lifetimeDays !== undefined ? { lifetimeDays } : {}),
        });
    await writeFile(outPath, `${JSON.stringify(renewed, null, 2)}\n`, "utf8");
    const verdict = await verifyRuntimeManifestFile(outPath, {
      publicKeyPem,
      timestampPublicKeyPem,
      manifestOnly: true,
      checksumsPath,
    });
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    const eff = effectiveManifestFreshness(renewed);
    console.log(
      `Renewed runtime manifest ${outPath} (v${renewed.appVersion}, seq #${eff.sequenceNumber}, expires ${eff.expiresAt}, ${verdict.artifacts} artifacts) and verified it.`,
    );
    return 0;
  }
  if (command === "verify-runtime-manifest" && file) {
    const dir = flag("--dir") ?? undefined;
    const checksumsPath = flag("--checksums") ?? undefined;
    const manifestOnly = process.argv.includes("--manifest-only");
    const verdict = await verifyRuntimeManifestFile(file, {
      publicKeyPem,
      timestampPublicKeyPem,
      manifestOnly,
      ...(dir ? { artifactsDir: dir } : {}),
      ...(checksumsPath ? { checksumsPath } : {}),
    });
    if (!verdict.ok) {
      for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
      return 1;
    }
    const eff = verdict.manifest ? effectiveManifestFreshness(verdict.manifest) : null;
    console.log(
      `${file}: Ed25519 signature good (v${verdict.manifest?.appVersion}, seq #${eff?.sequenceNumber}), ${verdict.artifacts} artifacts match.`,
    );
    if (verdict.rootRenewalWarning) {
      const warning = `v${verdict.manifest?.appVersion}: ${verdict.rootRenewalWarning}`;
      // GitHub Actions shows a line with this prefix on the run's summary page.
      console.log(process.env["GITHUB_ACTIONS"] === "true" ? `::warning::${warning}` : `WARNING ${warning}`);
      const warningsFile = flag("--warnings-file");
      if (warningsFile) await appendFile(warningsFile, `${warning}\n`, "utf8");
    }
    return 0;
  }
  if (command === "resolve-release-tag" || command === "resolve-release-tags") {
    let rawText: string;
    if (file) {
      rawText = await readFile(file, "utf8");
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
      }
      rawText = Buffer.concat(chunks).toString("utf8");
    }
    const parsed = JSON.parse(rawText) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("Expected a JSON array of GitHub release objects.");
    }
    const releases = parsed as Array<{ tag_name: string; draft?: boolean; prerelease?: boolean }>;
    if (command === "resolve-release-tags") {
      const tags = selectPublishedReleaseTagsForRenewal(releases);
      if (tags.length === 0) {
        throw new Error("No published SemVer release tags found.");
      }
      for (const tag of tags) console.log(tag);
      return 0;
    }
    const tag = selectLatestPublishedReleaseTag(releases);
    if (!tag) {
      throw new Error("No published SemVer release tag found.");
    }
    console.log(tag);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
