import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { openNoFollow } from "./noFollowOpen.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  downloadPinnedArtifact,
  selectManifestArtifact,
  stageVerifiedBytesAtomically,
  verifyBytesSha256,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type PinnedOriginRule,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type UpdateFloorState,
  type UpdateFloorStore,
} from "./signedRuntimeManifest.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import {
  locateWasmtime,
  recordWasmtimeBinaryDigest,
  type LocateWasmtimeOptions,
  type WasmtimeLocatorResult,
} from "./wasmtimeLocator.ts";

/**
 * Explicit-Consent Verified Wasmtime Runtime Provisioner (`P4-6b`).
 *
 * Security & privacy invariants:
 * 1. STRICTLY OPT-IN: NEVER performs hidden background downloads on boot
 *    (`WASMTIME_PROVISIONER_AUTO_DOWNLOAD_ON_BOOT = false`; `explicitUserConsent: true` required).
 * 2. Signed manifest + pinned HTTPS origin + constant-time `timingSafeEqual` SHA-256 on BOTH
 *    the downloaded archive (`artifact.sha256`) AND the extracted `wasmtime(.exe)` binary
 *    (`artifact.extractedBinarySha256`).
 * 3. Safe archive extraction: blocks ZipSlip (`..`, absolute paths, Windows drive letters,
 *    control bytes), symlinks, hardlinks, and zip bombs before writing a single byte to disk.
 * 4. Dedicated managed runtime directory STRICTLY OUTSIDE sealed `dataDir` (refuses any
 *    path inside `dataDir`, preserving `zeroPlaintextDataDir.test.ts`).
 * 5. Atomic `openNoFollow` staging + pre-spawn SHA-256 re-verification + `wasmtimeLocator`
 *    version & WASI 0.2/0.3 verification.
 */

/** Astra NEVER auto-downloads Wasmtime in the background on boot. */
export const WASMTIME_PROVISIONER_AUTO_DOWNLOAD_ON_BOOT = false as const;

/** Default maximum uncompressed archive/binary size (256 MiB) for zip-bomb defense. */
export const DEFAULT_MAX_WASMTIME_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

const TAR_BLOCK_BYTES = 512;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

export interface ArchiveEntryPathCheck {
  ok: boolean;
  normalized?: string;
  reason?: string;
}

function trimTrailingChar(raw: string, char: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === char) {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

/**
 * Strictly validates an archive entry path against ZipSlip / path traversal, absolute
 * paths, Windows drive-letter injection, NUL/control characters, and empty segments.
 */
export function validateArchiveEntryPath(rawPath: string): ArchiveEntryPathCheck {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { ok: false, reason: "Archive entry path is empty." };
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, reason: `Archive entry contains control character: "${withoutSecrets(rawPath)}".` };
    }
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    return { ok: false, reason: `Refused absolute archive entry path "${withoutSecrets(rawPath)}".` };
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    return { ok: false, reason: `Refused Windows drive-letter archive entry path "${withoutSecrets(rawPath)}".` };
  }
  const normalized = trimTrailingChar(rawPath.replace(/\\/g, "/"), "/");
  if (!normalized) {
    return { ok: false, reason: "Archive entry path normalizes to empty." };
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        reason: `Refused archive traversal entry path "${withoutSecrets(rawPath)}".`,
      };
    }
  }
  return { ok: true, normalized };
}

export interface SafeExtractResult {
  ok: true;
  entryPath: string;
  bytes: Buffer;
}

export interface SafeExtractFailure {
  ok: false;
  code:
    | "ZIP_SLIP_REFUSED"
    | "ARCHIVE_SYMLINK_REFUSED"
    | "ARCHIVE_MALFORMED"
    | "SIZE_EXCEEDED"
    | "BINARY_NOT_FOUND"
    | "UNSUPPORTED_FORMAT";
  reason: string;
}

function matchesRequestedBinary(
  normalizedEntryPath: string,
  expectedRelativePath: string | undefined,
  exeName: string,
): boolean {
  if (expectedRelativePath) {
    const expectedNorm = expectedRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    return normalizedEntryPath === expectedNorm;
  }
  return basename(normalizedEntryPath) === exeName;
}

/**
 * Pure Node.js safe ZIP extractor: inspects EVERY Central Directory entry for ZipSlip,
 * Unix symlink attributes, and zip-bomb uncompressed bounds before inflating ONLY the
 * requested `wasmtime(.exe)` binary in memory.
 */
export function extractWasmtimeFromZip(
  zipBytes: Buffer,
  options: {
    expectedRelativePath?: string;
    exeName?: string;
    maxUncompressedBytes?: number;
  } = {},
): SafeExtractResult | SafeExtractFailure {
  const exeName = options.exeName ?? "wasmtime";
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_WASMTIME_UNCOMPRESSED_BYTES;

  if (zipBytes.length < 22) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP archive is truncated (< 22 bytes)." };
  }

  // Locate End of Central Directory record (scanning backward up to 64 KiB + 22 bytes).
  const minPos = Math.max(0, zipBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minPos; i -= 1) {
    if (zipBytes.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP End-Of-Central-Directory signature not found." };
  }

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > zipBytes.length) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP Central Directory bounds exceed archive size." };
  }

  let matched:
    | {
        entryPath: string;
        method: number;
        compressedSize: number;
        uncompressedSize: number;
        localHeaderOffset: number;
      }
    | null = null;
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || zipBytes.readUInt32LE(pos) !== ZIP_CEN_SIG) {
      return { ok: false, code: "ARCHIVE_MALFORMED", reason: `Invalid ZIP Central Directory header at entry ${i}.` };
    }
    const versionMadeBy = zipBytes.readUInt16LE(pos + 4);
    const method = zipBytes.readUInt16LE(pos + 10);
    const compressedSize = zipBytes.readUInt32LE(pos + 20);
    const uncompressedSize = zipBytes.readUInt32LE(pos + 24);
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const externalAttr = zipBytes.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + nameLen;
    const nextPos = nameEnd + extraLen + commentLen;
    if (nextPos > cdOffset + cdSize) {
      return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP Central Directory entry extends beyond directory bounds." };
    }

    const rawName = zipBytes.subarray(pos + 46, nameEnd).toString("utf8");
    const isDirEntry = rawName.endsWith("/");
    if (!isDirEntry) {
      const pathCheck = validateArchiveEntryPath(rawName);
      if (!pathCheck.ok || !pathCheck.normalized) {
        return {
          ok: false,
          code: "ZIP_SLIP_REFUSED",
          reason: pathCheck.reason ?? "Unsafe ZIP entry path.",
        };
      }

      // Check Unix file mode in upper 16 bits of external attributes for symlinks.
      const hostOs = (versionMadeBy >>> 8) & 0xff;
      const unixMode = (externalAttr >>> 16) & 0xffff;
      if ((hostOs === 3 || unixMode !== 0) && (unixMode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_TYPE) {
        return {
          ok: false,
          code: "ARCHIVE_SYMLINK_REFUSED",
          reason: `Refused symlink entry "${pathCheck.normalized}" inside ZIP archive.`,
        };
      }

      totalUncompressed += uncompressedSize;
      if (totalUncompressed > maxBytes) {
        return {
          ok: false,
          code: "SIZE_EXCEEDED",
          reason: `ZIP uncompressed size (${totalUncompressed} bytes) exceeds ${maxBytes} byte limit.`,
        };
      }

      if (matchesRequestedBinary(pathCheck.normalized, options.expectedRelativePath, exeName)) {
        if (matched !== null) {
          return {
            ok: false,
            code: "ARCHIVE_MALFORMED",
            reason: `Ambiguous ZIP archive: multiple entries match "${exeName}".`,
          };
        }
        matched = {
          entryPath: pathCheck.normalized,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        };
      }
    } else {
      // Still check directory entries for ZipSlip traversal.
      const trimmedDir = trimTrailingChar(rawName, "/");
      if (trimmedDir.length > 0) {
        const dirCheck = validateArchiveEntryPath(trimmedDir);
        if (!dirCheck.ok) {
          return {
            ok: false,
            code: "ZIP_SLIP_REFUSED",
            reason: dirCheck.reason ?? "Unsafe ZIP directory entry.",
          };
        }
      }
    }

    pos = nextPos;
  }

  if (!matched) {
    return {
      ok: false,
      code: "BINARY_NOT_FOUND",
      reason: `Target binary "${options.expectedRelativePath ?? exeName}" was not found in ZIP archive.`,
    };
  }

  const lho = matched.localHeaderOffset;
  if (lho + 30 > zipBytes.length || zipBytes.readUInt32LE(lho) !== ZIP_LOC_SIG) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "Invalid ZIP local file header." };
  }
  const localNameLen = zipBytes.readUInt16LE(lho + 26);
  const localExtraLen = zipBytes.readUInt16LE(lho + 28);
  const dataStart = lho + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + matched.compressedSize;
  if (dataEnd > zipBytes.length) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP entry compressed data extends past EOF." };
  }

  const compressed = zipBytes.subarray(dataStart, dataEnd);
  let extracted: Buffer;
  if (matched.method === 0) {
    extracted = Buffer.from(compressed);
  } else if (matched.method === 8) {
    try {
      extracted = inflateRawSync(compressed, { maxOutputLength: maxBytes });
    } catch (err) {
      return {
        ok: false,
        code: "SIZE_EXCEEDED",
        reason: `ZIP inflate failed or exceeded size cap: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    return {
      ok: false,
      code: "UNSUPPORTED_FORMAT",
      reason: `Unsupported ZIP compression method ${matched.method}.`,
    };
  }

  if (extracted.byteLength > maxBytes) {
    return {
      ok: false,
      code: "SIZE_EXCEEDED",
      reason: `Extracted binary (${extracted.byteLength} bytes) exceeds ${maxBytes} byte limit.`,
    };
  }
  return { ok: true, entryPath: matched.entryPath, bytes: extracted };
}

function readTarString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? length : nul).toString("utf8");
}

function parseTarOctal(raw: string): number {
  const cleaned = raw.trim().replace(/\0.*$/, "");
  if (!cleaned) return 0;
  if (!/^[0-7]+$/.test(cleaned)) return Number.NaN;
  return Number.parseInt(cleaned, 8);
}

/**
 * Pure Node.js safe TAR extractor: walks every 512-byte header, refuses ZipSlip traversal,
 * symlinks (typeflag `'2'`), hardlinks (typeflag `'1'`), and size cap violations before
 * returning ONLY the requested `wasmtime(.exe)` binary bytes.
 */
export function extractWasmtimeFromTar(
  tarBytes: Buffer,
  options: {
    expectedRelativePath?: string;
    exeName?: string;
    maxUncompressedBytes?: number;
  } = {},
): SafeExtractResult | SafeExtractFailure {
  const exeName = options.exeName ?? "wasmtime";
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_WASMTIME_UNCOMPRESSED_BYTES;
  let offset = 0;
  let totalBytes = 0;
  let matched: { entryPath: string; bytes: Buffer } | null = null;
  let pendingLongName: string | null = null;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    // Two consecutive zero blocks mark end-of-archive.
    if (header.every((b) => b === 0)) break;

    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const size = parseTarOctal(readTarString(header, 124, 12));
    const typeFlag = String.fromCharCode(header[156] ?? 0);

    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, code: "ARCHIVE_MALFORMED", reason: "Malformed octal size in TAR header." };
    }
    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.length) {
      return { ok: false, code: "ARCHIVE_MALFORMED", reason: "TAR entry data extends beyond archive bounds." };
    }

    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    offset = dataStart + paddedSize;

    // GNU LongLink ('L') provides next entry's full path.
    if (typeFlag === "L") {
      if (size > 4096) {
        return { ok: false, code: "ARCHIVE_MALFORMED", reason: "TAR GNU longname exceeds 4096 bytes." };
      }
      pendingLongName = trimTrailingChar(tarBytes.subarray(dataStart, dataEnd).toString("utf8"), "\0");
      continue;
    }
    // Skip PAX extended metadata blocks safely.
    if (typeFlag === "x" || typeFlag === "g") {
      continue;
    }

    const fullRawName = pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;

    if (typeFlag === "2" || typeFlag === "1") {
      return {
        ok: false,
        code: "ARCHIVE_SYMLINK_REFUSED",
        reason: `Refused ${typeFlag === "2" ? "symlink" : "hardlink"} entry "${withoutSecrets(fullRawName)}" in TAR archive.`,
      };
    }

    const isDir = typeFlag === "5" || fullRawName.endsWith("/");
    const trimmedName = trimTrailingChar(fullRawName.replace(/^\.\//, ""), "/");
    if (trimmedName.length > 0) {
      const pathCheck = validateArchiveEntryPath(trimmedName);
      if (!pathCheck.ok || !pathCheck.normalized) {
        return {
          ok: false,
          code: "ZIP_SLIP_REFUSED",
          reason: pathCheck.reason ?? "Unsafe TAR entry path.",
        };
      }

      if (!isDir && (typeFlag === "0" || typeFlag === "\0")) {
        totalBytes += size;
        if (totalBytes > maxBytes) {
          return {
            ok: false,
            code: "SIZE_EXCEEDED",
            reason: `TAR uncompressed payload (${totalBytes} bytes) exceeds ${maxBytes} byte limit.`,
          };
        }
        if (matchesRequestedBinary(pathCheck.normalized, options.expectedRelativePath, exeName)) {
          if (matched !== null) {
            return {
              ok: false,
              code: "ARCHIVE_MALFORMED",
              reason: `Ambiguous TAR archive: multiple entries match "${exeName}".`,
            };
          }
          matched = {
            entryPath: pathCheck.normalized,
            bytes: Buffer.from(tarBytes.subarray(dataStart, dataEnd)),
          };
        }
      }
    }
  }

  if (!matched) {
    return {
      ok: false,
      code: "BINARY_NOT_FOUND",
      reason: `Target binary "${options.expectedRelativePath ?? exeName}" was not found in TAR archive.`,
    };
  }
  return { ok: true, entryPath: matched.entryPath, bytes: matched.bytes };
}

export function extractWasmtimeFromTarGz(
  tgzBytes: Buffer,
  options: {
    expectedRelativePath?: string;
    exeName?: string;
    maxUncompressedBytes?: number;
  } = {},
): SafeExtractResult | SafeExtractFailure {
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_WASMTIME_UNCOMPRESSED_BYTES;
  let tarBytes: Buffer;
  try {
    tarBytes = gunzipSync(tgzBytes, { maxOutputLength: maxBytes });
  } catch (err) {
    return {
      ok: false,
      code: "SIZE_EXCEEDED",
      reason: `Failed to gunzip TAR.GZ archive (or size limit exceeded): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return extractWasmtimeFromTar(tarBytes, options);
}

async function extractWasmtimeFromTarXzViaSystemTar(
  tarXzBytes: Buffer,
  options: {
    expectedRelativePath?: string;
    exeName?: string;
    maxUncompressedBytes?: number;
  },
): Promise<SafeExtractResult | SafeExtractFailure> {
  const exeName = options.exeName ?? "wasmtime";
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_WASMTIME_UNCOMPRESSED_BYTES;
  const workDir = await mkdtemp(join(tmpdir(), "astra-wasmtime-xz-"));
  try {
    const archivePath = join(workDir, "archive.tar.xz");
    const h = await openNoFollow(
      archivePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await h.writeFile(tarXzBytes);
    } finally {
      await h.close().catch(() => undefined);
    }

    // 1. Inspect archive table-of-contents BEFORE extracting anything (zero shell interpolation!).
    const listOut = await new Promise<string>((resolveList, rejectList) => {
      execFile(
        "tar",
        ["-tvJf", archivePath],
        { timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) rejectList(err);
          else resolveList(stdout);
        },
      );
    });

    let matchedEntry: string | null = null;
    for (const line of listOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("l") || trimmed.startsWith("h")) {
        return {
          ok: false,
          code: "ARCHIVE_SYMLINK_REFUSED",
          reason: `Refused symlink/hardlink entry in .tar.xz archive.`,
        };
      }
      const parts = trimmed.split(/\s+/);
      const rawName = parts.slice(5).join(" ").replace(/^\.\//, "");
      if (!rawName) continue;
      const isDir = trimmed.startsWith("d") || rawName.endsWith("/");
      const check = validateArchiveEntryPath(trimTrailingChar(rawName, "/"));
      if (!check.ok || !check.normalized) {
        return {
          ok: false,
          code: "ZIP_SLIP_REFUSED",
          reason: check.reason ?? "Unsafe .tar.xz entry path.",
        };
      }
      if (!isDir && matchesRequestedBinary(check.normalized, options.expectedRelativePath, exeName)) {
        matchedEntry = check.normalized;
      }
    }

    if (!matchedEntry) {
      return {
        ok: false,
        code: "BINARY_NOT_FOUND",
        reason: `Target binary "${options.expectedRelativePath ?? exeName}" not found in .tar.xz archive.`,
      };
    }

    // 2. Extract ONLY the single validated entry to stdout (bounded by maxBytes).
    const extracted = await new Promise<Buffer>((resolveExtract, rejectExtract) => {
      execFile(
        "tar",
        ["-xJf", archivePath, "-O", matchedEntry],
        {
          timeout: 60_000,
          windowsHide: true,
          encoding: "buffer",
          maxBuffer: maxBytes,
        },
        (err, stdout) => {
          if (err) rejectExtract(err);
          else resolveExtract(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
        },
      );
    });
    return { ok: true, entryPath: matchedEntry, bytes: extracted };
  } catch (err) {
    return {
      ok: false,
      code: "ARCHIVE_MALFORMED",
      reason: `Safe .tar.xz extraction failed: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function extractWasmtimeBinarySafely(
  archiveBytes: Buffer,
  artifact: Pick<SignedRuntimeArtifact, "format" | "url" | "extractedBinaryPath" | "platform">,
  options: { maxUncompressedBytes?: number } = {},
): Promise<SafeExtractResult | SafeExtractFailure> {
  const exeName = artifact.platform === "win32" ? "wasmtime.exe" : "wasmtime";
  const format =
    artifact.format ??
    (artifact.url.endsWith(".zip")
      ? "zip"
      : artifact.url.endsWith(".tar.gz") || artifact.url.endsWith(".tgz")
        ? "tar.gz"
        : artifact.url.endsWith(".tar.xz")
          ? "tar.xz"
          : artifact.url.endsWith(".tar")
            ? "tar"
            : "binary");

  const extractOpts = {
    ...(artifact.extractedBinaryPath ? { expectedRelativePath: artifact.extractedBinaryPath } : {}),
    exeName,
    ...(options.maxUncompressedBytes !== undefined
      ? { maxUncompressedBytes: options.maxUncompressedBytes }
      : {}),
  };

  if (format === "binary") {
    return { ok: true, entryPath: exeName, bytes: archiveBytes };
  }
  if (format === "zip") {
    return extractWasmtimeFromZip(archiveBytes, extractOpts);
  }
  if (format === "tar.gz") {
    return extractWasmtimeFromTarGz(archiveBytes, extractOpts);
  }
  if (format === "tar") {
    return extractWasmtimeFromTar(archiveBytes, extractOpts);
  }
  if (format === "tar.xz") {
    return extractWasmtimeFromTarXzViaSystemTar(archiveBytes, extractOpts);
  }
  return {
    ok: false,
    code: "UNSUPPORTED_FORMAT",
    reason: `Unsupported Wasmtime archive format "${format}".`,
  };
}

// ---------- Dedicated Managed Runtime Directory (OUTSIDE sealed dataDir) ----------

export interface ManagedWasmtimeDirOptions {
  managedDir?: string;
  cacheDir?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves the dedicated managed Wasmtime runtime directory strictly OUTSIDE Astra's
 * sealed `dataDir` (default: `<userCacheDir>/runtimes/wasmtime`).
 *
 * Refuses fail-closed if the resolved path points inside `dataDir` or traverses a symlink,
 * keeping `zeroPlaintextDataDir.test.ts` inviolate.
 */
export async function resolveManagedWasmtimeDir(
  options: ManagedWasmtimeDirOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const effectiveDataDir = resolve(options.dataDir ?? defaultDataDir());
  const rawDir = options.managedDir
    ? resolve(options.managedDir)
    : join(
        userCacheDir({
          platform,
          ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
          ...(options.env ? { env: options.env } : {}),
          homeDir: options.homeDir ?? homedir(),
        }),
        "runtimes",
        "wasmtime",
      );

  if (await isInsideDataDir(rawDir, effectiveDataDir)) {
    throw new Error(
      `Refused managed Wasmtime directory "${rawDir}" inside sealed dataDir "${effectiveDataDir}". Managed runtimes must live outside sealed dataDir.`,
    );
  }

  const st = await lstat(rawDir).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refused symlinked managed Wasmtime directory "${rawDir}".`);
  }
  if (st && !st.isDirectory()) {
    throw new Error(`Managed Wasmtime path "${rawDir}" exists and is not a directory.`);
  }

  return rawDir;
}

// ---------- Explicit-Consent Verified Provisioner ----------

export interface ProvisionWasmtimeOptions {
  /**
   * MUST be explicitly `true` (triggered by an intentional user action).
   * Missing or `false` immediately returns `CONSENT_REQUIRED` with ZERO network or disk I/O.
   */
  explicitUserConsent: boolean;
  /** Signed runtime manifest containing the pinned `wasmtime` artifact for this OS/arch. */
  signedManifest: unknown;
  /** Trusted Ed25519 SPKI public keys PEM (defaults to pinned app release key). */
  trustedPublicKeysPem?: readonly string[];
  /** Optional sealed `UpdateFloorStore` (`update-floor.enc`) for TUF anti-rollback enforcement. */
  floorStore?: UpdateFloorStore;
  floorState?: UpdateFloorState | null;
  /** Dedicated managed runtime directory OUTSIDE sealed `dataDir`. */
  managedDir?: string;
  cacheDir?: string;
  /** Sealed `dataDir` path (verified disjoint from `managedDir`). */
  dataDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  pinnedArtifactOrigins?: readonly PinnedOriginRule[];
  allowedRedirectOrigins?: readonly string[];
  maxUncompressedBytes?: number;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  /** Skip executing `<installedPath> --version` probe after SHA-256 verification (for synthetic test binaries). */
  skipVersionProbe?: boolean;
  /** Test hook forwarded to `locateWasmtime` when probing the newly installed binary. */
  runExecFile?: LocateWasmtimeOptions["runExecFile"];
}

export type ProvisionWasmtimeResult =
  | {
      ok: true;
      binaryPath: string;
      managedDir: string;
      version: string;
      archiveSha256: string;
      binarySha256: string;
      locatorResult: WasmtimeLocatorResult | null;
    }
  | {
      ok: false;
      code:
        | "CONSENT_REQUIRED"
        | "MANIFEST_INVALID"
        | "ARTIFACT_NOT_FOUND"
        | "MISSING_BINARY_PIN"
        | "UNSAFE_MANAGED_DIR"
        | "DOWNLOAD_FAILED"
        | "EXTRACT_FAILED"
        | "BINARY_SHA256_MISMATCH"
        | "STAGING_FAILED"
        | "PROBE_FAILED";
      reason: string;
    };

function normalizeTargetPlatform(p: NodeJS.Platform): "linux" | "win32" | "darwin" | null {
  if (p === "linux" || p === "win32" || p === "darwin") return p;
  return null;
}

function normalizeTargetArch(a: string): SignedRuntimeArch | null {
  if (a === "x64" || a === "arm64") return a;
  return null;
}

/**
 * Provisions a verified Wasmtime binary strictly on explicit user consent:
 * 1. Refuses without `explicitUserConsent === true` (zero network/disk activity).
 * 2. Verifies `SignedRuntimeManifest` (Ed25519 + `<= 30d` expiry + `update-floor.enc` rollback floor).
 * 3. Resolves managed runtime dir strictly OUTSIDE sealed `dataDir`.
 * 4. Downloads archive from pinned HTTPS origin (blocks cross-origin redirects) and checks archive SHA-256.
 * 5. Extracts binary safely (rejecting ZipSlip, symlinks, hardlinks, and zip bombs).
 * 6. Verifies extracted `wasmtime(.exe)` bytes with constant-time `timingSafeEqual` SHA-256.
 * 7. Stages atomically via `openNoFollow` + `writeFileDurably`, re-hashes via
 *    `verifyPinnedBinaryBeforeSpawn`, records digest pin, and verifies via `locateWasmtime`.
 */
export async function provisionWasmtime(
  options: ProvisionWasmtimeOptions,
): Promise<ProvisionWasmtimeResult> {
  if (options.explicitUserConsent !== true) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      reason:
        "Refused Wasmtime download without explicit user consent (Astra never downloads runtime binaries in the background).",
    };
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const targetPlatform = normalizeTargetPlatform(platform);
  const targetArch = normalizeTargetArch(arch);
  if (!targetPlatform || !targetArch) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      reason: `Unsupported host target for Wasmtime provisioning: ${platform}-${arch}.`,
    };
  }

  const floorState = options.floorStore
    ? await options.floorStore.load()
    : (options.floorState ?? null);

  const verifiedManifest = verifySignedRuntimeManifest(options.signedManifest, {
    trustedPublicKeysPem:
      options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
    floorState,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.pinnedArtifactOrigins
      ? { pinnedArtifactOrigins: { wasmtime: options.pinnedArtifactOrigins } }
      : {}),
  });
  if (!verifiedManifest.ok) {
    return {
      ok: false,
      code: "MANIFEST_INVALID",
      reason: verifiedManifest.reason,
    };
  }

  const artifact = selectManifestArtifact(verifiedManifest.manifest, {
    kind: "wasmtime",
    platform: targetPlatform,
    arch: targetArch,
  });
  if (!artifact) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      reason: `SignedRuntimeManifest contains no wasmtime artifact for ${targetPlatform}-${targetArch}.`,
    };
  }

  const expectedBinarySha =
    artifact.extractedBinarySha256 ?? (artifact.format === "binary" ? artifact.sha256 : undefined);
  if (!expectedBinarySha) {
    return {
      ok: false,
      code: "MISSING_BINARY_PIN",
      reason: `Wasmtime manifest artifact "${artifact.id}" is missing extractedBinarySha256.`,
    };
  }

  let managedDir: string;
  try {
    managedDir = await resolveManagedWasmtimeDir({
      platform,
      ...(options.managedDir ? { managedDir: options.managedDir } : {}),
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      code: "UNSAFE_MANAGED_DIR",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const downloaded = await downloadPinnedArtifact({
    url: artifact.url,
    expectedSha256: artifact.sha256,
    kind: "wasmtime",
    ...(options.pinnedArtifactOrigins ? { pinnedOrigins: options.pinnedArtifactOrigins } : {}),
    ...(options.allowedRedirectOrigins
      ? { allowedRedirectOrigins: options.allowedRedirectOrigins }
      : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (!downloaded.ok) {
    return {
      ok: false,
      code: "DOWNLOAD_FAILED",
      reason: downloaded.reason,
    };
  }

  const extracted = await extractWasmtimeBinarySafely(downloaded.bytes, artifact, {
    ...(options.maxUncompressedBytes !== undefined
      ? { maxUncompressedBytes: options.maxUncompressedBytes }
      : {}),
  });
  if (!extracted.ok) {
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      reason: extracted.reason,
    };
  }

  const binaryHashCheck = verifyBytesSha256(extracted.bytes, expectedBinarySha);
  if (!binaryHashCheck.ok) {
    return {
      ok: false,
      code: "BINARY_SHA256_MISMATCH",
      reason:
        binaryHashCheck.reason ??
        "Extracted Wasmtime binary failed constant-time SHA-256 verification.",
    };
  }

  const safeVersionSegment = artifact.version.replace(/[^A-Za-z0-9._-]/g, "_");
  const exeName = targetPlatform === "win32" ? "wasmtime.exe" : "wasmtime";
  const versionDir = join(managedDir, `${targetPlatform}-${targetArch}`, safeVersionSegment);
  await mkdir(versionDir, { recursive: true, mode: 0o700 });
  const installedPath = join(versionDir, exeName);

  const staged = await stageVerifiedBytesAtomically(
    installedPath,
    extracted.bytes,
    expectedBinarySha,
    {
      mode: targetPlatform === "win32" ? 0o600 : 0o700,
      platform: targetPlatform,
    },
  );
  if (!staged.ok) {
    return {
      ok: false,
      code: "STAGING_FAILED",
      reason: staged.reason,
    };
  }

  const preSpawn = await verifyPinnedBinaryBeforeSpawn(installedPath, {
    expectedSha256: expectedBinarySha,
    platform: targetPlatform,
  });
  if (!preSpawn.ok) {
    await rm(installedPath, { force: true }).catch(() => undefined);
    return {
      ok: false,
      code: "STAGING_FAILED",
      reason: preSpawn.reason,
    };
  }

  recordWasmtimeBinaryDigest(installedPath, expectedBinarySha);

  let locatorResult: WasmtimeLocatorResult | null = null;
  if (!options.skipVersionProbe) {
    locatorResult = await locateWasmtime({
      platform: targetPlatform,
      arch: targetArch,
      explicitPath: installedPath,
      expectedSha256: expectedBinarySha,
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.runExecFile ? { runExecFile: options.runExecFile } : {}),
    });
    if (!locatorResult.ok) {
      await rm(installedPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        code: "PROBE_FAILED",
        reason: locatorResult.reason ?? "Provisioned Wasmtime binary failed version/pin verification.",
      };
    }
  }

  return {
    ok: true,
    binaryPath: installedPath,
    managedDir,
    version: locatorResult?.version ?? artifact.version,
    archiveSha256: downloaded.sha256,
    binarySha256: preSpawn.sha256,
    locatorResult,
  };
}
