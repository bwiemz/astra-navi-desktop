import { execFile } from "node:child_process";
import { constants as fsConstants, lstatSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, posix, resolve, win32 } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import {
  inspectCudaPluginSm120aCapability,
  type CudaPluginSm120aInspection,
  type GpuQuantExecFileFn,
} from "./gpuQuantSupport.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { dataDir as defaultDataDir } from "./paths.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  compareRuntimeSemver,
  downloadPinnedArtifact,
  effectiveManifestFreshness,
  stageVerifiedBytesAtomically,
  verifyBytesSha256,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type PinnedOriginRule,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimeGpuBackend,
  type SignedRuntimeManifest,
  type SignedRuntimePlatform,
  type UpdateFloorState,
  type UpdateFloorStore,
} from "./signedRuntimeManifest.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import { validateArchiveEntryPath } from "./wasmtimeProvisioner.ts";

/**
 * `GGML_BACKEND_DL=ON` Modular `llama-server` GPU Plugin Provisioner (`P5-1`).
 *
 * Security & privacy invariants:
 * 1. STRICTLY OPT-IN: NEVER performs hidden background downloads on boot
 *    (`LLAMA_RUNTIME_AUTO_DOWNLOAD_ON_BOOT = false`; `explicitUserConsent: true` required).
 * 2. Signed manifest (`SignedRuntimeManifest`) + sealed `UpdateFloorStore` (`update-floor.enc`)
 *    TUF anti-rollback floor + pinned HTTPS origin (blocking cross-origin redirects) +
 *    constant-time `timingSafeEqual` SHA-256 on BOTH the archive (`artifact.sha256`) AND
 *    the extracted `.so`/`.dll`/`.dylib` GPU backend plugin (`artifact.extractedBinarySha256`).
 * 3. Safe archive extraction: blocks ZipSlip (`..`, absolute paths, Windows drive letters,
 *    control bytes), symlinks, hardlinks, non-library files, and zip bombs before staging.
 * 4. Dedicated `0o700` managed runtime directory STRICTLY OUTSIDE sealed `dataDir`
 *    (refuses any path inside `dataDir`, keeping `zeroPlaintextDataDir.test.ts` inviolate).
 * 5. Mandatory pre-spawn `openNoFollow` SHA-256 re-verification (`verifyGpuPluginBeforeLoad`)
 *    and strict `buildDynamicBackendEnv` setting `GGML_BACKEND_PATH` to the EXACT
 *    `.so`/`.dll`/`.dylib` file — NEVER a directory — plus `LD_LIBRARY_PATH`.
 */

/** Astra NEVER auto-downloads llama.cpp GPU plugins in the background on boot. */
export const LLAMA_RUNTIME_AUTO_DOWNLOAD_ON_BOOT = false as const;

/** Default maximum uncompressed archive/plugin size (512 MiB) for zip-bomb defense. */
export const DEFAULT_MAX_LLAMA_PLUGIN_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

const TAR_BLOCK_BYTES = 512;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

export type LlamaGpuBackendTargetId =
  | "linux-cuda13"
  | "linux-cuda12"
  | "linux-vulkan"
  | "linux-rocm"
  | "win-cuda12"
  | "win-vulkan"
  | "win-sycl"
  | "darwin-metal-arm64";

export type LlamaGpuBackendKind = "cuda" | "vulkan" | "rocm" | "sycl" | "metal";

export interface LlamaGpuPluginTargetSpec {
  readonly id: LlamaGpuBackendTargetId;
  readonly label: string;
  readonly platform: Extract<SignedRuntimePlatform, "linux" | "win32" | "darwin">;
  readonly arch: Extract<SignedRuntimeArch, "x64" | "arm64">;
  readonly backendKind: LlamaGpuBackendKind;
  /** Optional `SignedRuntimeArtifact.gpuBackend` enum value (omitted for `sycl`, matched by `id`). */
  readonly manifestGpuBackend?: SignedRuntimeGpuBackend;
  /** Canonical dynamic backend plugin filename. */
  readonly pluginFileName: string;
  /** Accepted plugin filenames inside upstream archives (e.g. `libggml-hip.so` / `libggml-rocm.so`). */
  readonly acceptedPluginFileNames: readonly string[];
  /** Required file extension for this OS (`".so"`, `".dll"`, or `".dylib"`). */
  readonly pluginExtension: ".so" | ".dll" | ".dylib";
}

export const LLAMA_GPU_PLUGIN_TARGETS: Readonly<
  Record<LlamaGpuBackendTargetId, LlamaGpuPluginTargetSpec>
> = {
  "linux-cuda13": {
    id: "linux-cuda13",
    label: "Linux x64 CUDA 13 (GGML dynamic backend)",
    platform: "linux",
    arch: "x64",
    backendKind: "cuda",
    manifestGpuBackend: "cuda",
    pluginFileName: "libggml-cuda.so",
    acceptedPluginFileNames: ["libggml-cuda.so"],
    pluginExtension: ".so",
  },
  "linux-cuda12": {
    id: "linux-cuda12",
    label: "Linux x64 CUDA 12 (GGML dynamic backend)",
    platform: "linux",
    arch: "x64",
    backendKind: "cuda",
    manifestGpuBackend: "cuda",
    pluginFileName: "libggml-cuda.so",
    acceptedPluginFileNames: ["libggml-cuda.so"],
    pluginExtension: ".so",
  },
  "linux-vulkan": {
    id: "linux-vulkan",
    label: "Linux x64 Vulkan (GGML dynamic backend)",
    platform: "linux",
    arch: "x64",
    backendKind: "vulkan",
    manifestGpuBackend: "vulkan",
    pluginFileName: "libggml-vulkan.so",
    acceptedPluginFileNames: ["libggml-vulkan.so"],
    pluginExtension: ".so",
  },
  "linux-rocm": {
    id: "linux-rocm",
    label: "Linux x64 ROCm / HIP (GGML dynamic backend)",
    platform: "linux",
    arch: "x64",
    backendKind: "rocm",
    manifestGpuBackend: "rocm",
    pluginFileName: "libggml-hip.so",
    acceptedPluginFileNames: ["libggml-hip.so", "libggml-rocm.so"],
    pluginExtension: ".so",
  },
  "win-cuda12": {
    id: "win-cuda12",
    label: "Windows x64 CUDA 12 (GGML dynamic backend)",
    platform: "win32",
    arch: "x64",
    backendKind: "cuda",
    manifestGpuBackend: "cuda",
    pluginFileName: "ggml-cuda.dll",
    acceptedPluginFileNames: ["ggml-cuda.dll"],
    pluginExtension: ".dll",
  },
  "win-vulkan": {
    id: "win-vulkan",
    label: "Windows x64 Vulkan (GGML dynamic backend)",
    platform: "win32",
    arch: "x64",
    backendKind: "vulkan",
    manifestGpuBackend: "vulkan",
    pluginFileName: "ggml-vulkan.dll",
    acceptedPluginFileNames: ["ggml-vulkan.dll"],
    pluginExtension: ".dll",
  },
  "win-sycl": {
    id: "win-sycl",
    label: "Windows x64 Intel SYCL (GGML dynamic backend)",
    platform: "win32",
    arch: "x64",
    backendKind: "sycl",
    pluginFileName: "ggml-sycl.dll",
    acceptedPluginFileNames: ["ggml-sycl.dll"],
    pluginExtension: ".dll",
  },
  "darwin-metal-arm64": {
    id: "darwin-metal-arm64",
    label: "macOS Apple Silicon Metal (GGML dynamic backend)",
    platform: "darwin",
    arch: "arm64",
    backendKind: "metal",
    manifestGpuBackend: "metal",
    pluginFileName: "libggml-metal.dylib",
    acceptedPluginFileNames: ["libggml-metal.dylib"],
    pluginExtension: ".dylib",
  },
};

export const ALL_LLAMA_GPU_PLUGIN_TARGET_IDS: readonly LlamaGpuBackendTargetId[] = [
  "linux-cuda13",
  "linux-cuda12",
  "linux-vulkan",
  "linux-rocm",
  "win-cuda12",
  "win-vulkan",
  "win-sycl",
  "darwin-metal-arm64",
] as const;

export function isLlamaGpuBackendTargetId(value: unknown): value is LlamaGpuBackendTargetId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(LLAMA_GPU_PLUGIN_TARGETS, value)
  );
}

const recordedGpuPluginDigests = new Map<string, string>();

/** Records a verified GPU plugin SHA-256 pin in memory for subsequent pre-spawn re-checks. */
export function recordGpuPluginDigest(pluginPath: string, sha256Hex: string): void {
  recordedGpuPluginDigests.set(resolve(pluginPath), sha256Hex.trim().toLowerCase());
}

/** Returns a previously recorded SHA-256 pin for `pluginPath`, if present. */
export function getRecordedGpuPluginDigest(pluginPath: string): string | undefined {
  return recordedGpuPluginDigests.get(resolve(pluginPath));
}

export function clearRecordedGpuPluginDigests(): void {
  recordedGpuPluginDigests.clear();
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function trimTrailingChar(raw: string, char: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === char) {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

function expectedExtensionForPlatform(platform: NodeJS.Platform): ".so" | ".dll" | ".dylib" | null {
  if (platform === "linux") return ".so";
  if (platform === "win32") return ".dll";
  if (platform === "darwin") return ".dylib";
  return null;
}

/**
 * Checks whether `fileName` is a valid dynamic library filename for `platform`
 * (strictly `.so` on Linux, `.dll` on Windows, `.dylib` on macOS — never a directory or script).
 */
export function isValidGpuPluginFileName(fileName: string, platform: NodeJS.Platform): boolean {
  if (!fileName || hasControlChars(fileName)) return false;
  if (fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    return false;
  }
  const lower = fileName.toLowerCase();
  const ext = expectedExtensionForPlatform(platform);
  if (!ext) return false;
  if (ext === ".so") {
    return lower.endsWith(".so") && lower.length > 3;
  }
  return lower.endsWith(ext) && lower.length > ext.length;
}

/**
 * Validates that `pluginPath` is an absolute local path pointing to an exact `.so`/`.dll`/`.dylib`
 * file for `platform` (never a directory, never a trailing slash, never a UNC/network path).
 */
export function isValidGpuPluginPath(
  pluginPath: string,
  platform: NodeJS.Platform = process.platform,
): { ok: true; fileName: string; parentDir: string } | { ok: false; reason: string } {
  if (typeof pluginPath !== "string" || pluginPath.trim().length === 0) {
    return { ok: false, reason: "GPU plugin path is empty." };
  }
  if (hasControlChars(pluginPath)) {
    return { ok: false, reason: "GPU plugin path contains control characters." };
  }
  if (isNetworkPath(pluginPath) || /^(?:\\\\|\/\/)[^\\/\s]/.test(pluginPath)) {
    return { ok: false, reason: "Refused network/UNC GPU plugin path." };
  }
  if (pluginPath.endsWith("/") || pluginPath.endsWith("\\")) {
    return {
      ok: false,
      reason: "GGML_BACKEND_PATH must point to an exact .so/.dll/.dylib file, never a directory.",
    };
  }
  const pathApi = platform === "win32" ? win32 : posix;
  if (!pathApi.isAbsolute(pluginPath)) {
    return { ok: false, reason: "GPU plugin path must be absolute." };
  }
  const fileName = pathApi.basename(pluginPath);
  if (!isValidGpuPluginFileName(fileName, platform)) {
    const ext = expectedExtensionForPlatform(platform) ?? ".so/.dll/.dylib";
    return {
      ok: false,
      reason: `GPU plugin path "${withoutSecrets(fileName)}" must point to an exact ${ext} file, never a directory or non-library file.`,
    };
  }
  const parentDir = pathApi.dirname(pluginPath);
  if (!parentDir || parentDir === pluginPath) {
    return { ok: false, reason: "GPU plugin path is missing a valid parent directory." };
  }
  return { ok: true, fileName, parentDir };
}

// ---------- Safe Archive Extraction (ZIP / TAR / TAR.GZ / TAR.XZ / Binary) ----------

export interface SafePluginExtractResult {
  ok: true;
  entryPath: string;
  fileName: string;
  bytes: Buffer;
}

export interface SafePluginExtractFailure {
  ok: false;
  code:
    | "ZIP_SLIP_REFUSED"
    | "ARCHIVE_SYMLINK_REFUSED"
    | "ARCHIVE_MALFORMED"
    | "SIZE_EXCEEDED"
    | "PLUGIN_NOT_FOUND"
    | "INVALID_PLUGIN_FILE"
    | "UNSUPPORTED_FORMAT";
  reason: string;
}

function matchesTargetPluginEntry(
  normalizedEntryPath: string,
  expectedRelativePath: string | undefined,
  acceptedNames: readonly string[],
): boolean {
  if (expectedRelativePath) {
    const expectedNorm = expectedRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    return normalizedEntryPath === expectedNorm;
  }
  const base = basename(normalizedEntryPath).toLowerCase();
  return acceptedNames.some((candidate) => candidate.toLowerCase() === base);
}

/**
 * Pure Node.js safe ZIP extractor for GGML GPU backend plugins:
 * inspects EVERY Central Directory entry for ZipSlip, Unix symlink attributes, and zip-bomb
 * bounds before inflating ONLY the verified `.so`/`.dll`/`.dylib` library in memory.
 */
export function extractLlamaGpuPluginFromZip(
  zipBytes: Buffer,
  options: {
    target: LlamaGpuBackendTargetId;
    expectedRelativePath?: string;
    maxUncompressedBytes?: number;
  },
): SafePluginExtractResult | SafePluginExtractFailure {
  const spec = LLAMA_GPU_PLUGIN_TARGETS[options.target];
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_LLAMA_PLUGIN_UNCOMPRESSED_BYTES;

  if (zipBytes.length < 22) {
    return { ok: false, code: "ARCHIVE_MALFORMED", reason: "ZIP archive is truncated (< 22 bytes)." };
  }

  const minPos = Math.max(0, zipBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minPos; i -= 1) {
    if (zipBytes.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return {
      ok: false,
      code: "ARCHIVE_MALFORMED",
      reason: "ZIP End-Of-Central-Directory signature not found.",
    };
  }

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > zipBytes.length) {
    return {
      ok: false,
      code: "ARCHIVE_MALFORMED",
      reason: "ZIP Central Directory bounds exceed archive size.",
    };
  }

  let matched: {
    entryPath: string;
    method: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  } | null = null;
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || zipBytes.readUInt32LE(pos) !== ZIP_CEN_SIG) {
      return {
        ok: false,
        code: "ARCHIVE_MALFORMED",
        reason: `Invalid ZIP Central Directory header at entry ${i}.`,
      };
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
      return {
        ok: false,
        code: "ARCHIVE_MALFORMED",
        reason: "ZIP Central Directory entry extends beyond directory bounds.",
      };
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

      if (
        matchesTargetPluginEntry(
          pathCheck.normalized,
          options.expectedRelativePath,
          spec.acceptedPluginFileNames,
        )
      ) {
        if (matched !== null) {
          return {
            ok: false,
            code: "ARCHIVE_MALFORMED",
            reason: `Ambiguous ZIP archive: multiple entries match "${spec.pluginFileName}".`,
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
      code: "PLUGIN_NOT_FOUND",
      reason: `GPU plugin "${options.expectedRelativePath ?? spec.pluginFileName}" not found in ZIP archive.`,
    };
  }

  const fileName = basename(matched.entryPath);
  if (!isValidGpuPluginFileName(fileName, spec.platform)) {
    return {
      ok: false,
      code: "INVALID_PLUGIN_FILE",
      reason: `Matched ZIP entry "${withoutSecrets(fileName)}" is not a valid ${spec.pluginExtension} library for ${spec.platform}.`,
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
    return {
      ok: false,
      code: "ARCHIVE_MALFORMED",
      reason: "ZIP entry compressed data extends past EOF.",
    };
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
      reason: `Extracted plugin (${extracted.byteLength} bytes) exceeds ${maxBytes} byte limit.`,
    };
  }
  return { ok: true, entryPath: matched.entryPath, fileName, bytes: extracted };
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
 * Pure Node.js safe TAR extractor for GGML GPU backend plugins:
 * refuses ZipSlip traversal, symlinks (`'2'`), hardlinks (`'1'`), and size cap violations
 * before returning ONLY the verified `.so`/`.dll`/`.dylib` library bytes.
 */
export function extractLlamaGpuPluginFromTar(
  tarBytes: Buffer,
  options: {
    target: LlamaGpuBackendTargetId;
    expectedRelativePath?: string;
    maxUncompressedBytes?: number;
  },
): SafePluginExtractResult | SafePluginExtractFailure {
  const spec = LLAMA_GPU_PLUGIN_TARGETS[options.target];
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_LLAMA_PLUGIN_UNCOMPRESSED_BYTES;
  let offset = 0;
  let totalBytes = 0;
  let matched: { entryPath: string; bytes: Buffer } | null = null;
  let pendingLongName: string | null = null;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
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
      return {
        ok: false,
        code: "ARCHIVE_MALFORMED",
        reason: "TAR entry data extends beyond archive bounds.",
      };
    }

    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    offset = dataStart + paddedSize;

    if (typeFlag === "L") {
      if (size > 4096) {
        return {
          ok: false,
          code: "ARCHIVE_MALFORMED",
          reason: "TAR GNU longname exceeds 4096 bytes.",
        };
      }
      pendingLongName = trimTrailingChar(tarBytes.subarray(dataStart, dataEnd).toString("utf8"), "\0");
      continue;
    }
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
        if (
          matchesTargetPluginEntry(
            pathCheck.normalized,
            options.expectedRelativePath,
            spec.acceptedPluginFileNames,
          )
        ) {
          if (matched !== null) {
            return {
              ok: false,
              code: "ARCHIVE_MALFORMED",
              reason: `Ambiguous TAR archive: multiple entries match "${spec.pluginFileName}".`,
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
      code: "PLUGIN_NOT_FOUND",
      reason: `GPU plugin "${options.expectedRelativePath ?? spec.pluginFileName}" not found in TAR archive.`,
    };
  }
  const fileName = basename(matched.entryPath);
  if (!isValidGpuPluginFileName(fileName, spec.platform)) {
    return {
      ok: false,
      code: "INVALID_PLUGIN_FILE",
      reason: `Matched TAR entry "${withoutSecrets(fileName)}" is not a valid ${spec.pluginExtension} library for ${spec.platform}.`,
    };
  }
  return { ok: true, entryPath: matched.entryPath, fileName, bytes: matched.bytes };
}

export function extractLlamaGpuPluginFromTarGz(
  tgzBytes: Buffer,
  options: {
    target: LlamaGpuBackendTargetId;
    expectedRelativePath?: string;
    maxUncompressedBytes?: number;
  },
): SafePluginExtractResult | SafePluginExtractFailure {
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_LLAMA_PLUGIN_UNCOMPRESSED_BYTES;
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
  return extractLlamaGpuPluginFromTar(tarBytes, options);
}

async function extractLlamaGpuPluginFromTarXzViaSystemTar(
  tarXzBytes: Buffer,
  options: {
    target: LlamaGpuBackendTargetId;
    expectedRelativePath?: string;
    maxUncompressedBytes?: number;
  },
): Promise<SafePluginExtractResult | SafePluginExtractFailure> {
  const spec = LLAMA_GPU_PLUGIN_TARGETS[options.target];
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_LLAMA_PLUGIN_UNCOMPRESSED_BYTES;
  const workDir = await mkdtemp(join(tmpdir(), "astra-llama-gpu-xz-"));
  try {
    const archivePath = join(workDir, "plugin.tar.xz");
    const handle = await openNoFollow(
      archivePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await handle.writeFile(tarXzBytes);
    } finally {
      await handle.close().catch(() => undefined);
    }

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
          reason: "Refused symlink/hardlink entry in .tar.xz GPU plugin archive.",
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
      if (
        !isDir &&
        matchesTargetPluginEntry(
          check.normalized,
          options.expectedRelativePath,
          spec.acceptedPluginFileNames,
        )
      ) {
        matchedEntry = check.normalized;
      }
    }

    if (!matchedEntry) {
      return {
        ok: false,
        code: "PLUGIN_NOT_FOUND",
        reason: `GPU plugin "${options.expectedRelativePath ?? spec.pluginFileName}" not found in .tar.xz archive.`,
      };
    }

    const fileName = basename(matchedEntry);
    if (!isValidGpuPluginFileName(fileName, spec.platform)) {
      return {
        ok: false,
        code: "INVALID_PLUGIN_FILE",
        reason: `Matched .tar.xz entry "${withoutSecrets(fileName)}" is not a valid ${spec.pluginExtension} library for ${spec.platform}.`,
      };
    }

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
    return { ok: true, entryPath: matchedEntry, fileName, bytes: extracted };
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

export async function extractLlamaGpuPluginSafely(
  archiveBytes: Buffer,
  artifact: Pick<SignedRuntimeArtifact, "format" | "url" | "extractedBinaryPath">,
  target: LlamaGpuBackendTargetId,
  options: { maxUncompressedBytes?: number } = {},
): Promise<SafePluginExtractResult | SafePluginExtractFailure> {
  const spec = LLAMA_GPU_PLUGIN_TARGETS[target];
  const lowerUrl = artifact.url.toLowerCase();
  const format =
    artifact.format ??
    (lowerUrl.endsWith(".zip")
      ? "zip"
      : lowerUrl.endsWith(".tar.gz") || lowerUrl.endsWith(".tgz")
        ? "tar.gz"
        : lowerUrl.endsWith(".tar.xz")
          ? "tar.xz"
          : lowerUrl.endsWith(".tar")
            ? "tar"
            : "binary");

  const extractOpts = {
    target,
    ...(artifact.extractedBinaryPath ? { expectedRelativePath: artifact.extractedBinaryPath } : {}),
    ...(options.maxUncompressedBytes !== undefined
      ? { maxUncompressedBytes: options.maxUncompressedBytes }
      : {}),
  };

  if (format === "binary") {
    const candidateName = artifact.extractedBinaryPath
      ? basename(artifact.extractedBinaryPath)
      : spec.pluginFileName;
    if (!isValidGpuPluginFileName(candidateName, spec.platform)) {
      return {
        ok: false,
        code: "INVALID_PLUGIN_FILE",
        reason: `Binary artifact filename "${withoutSecrets(candidateName)}" is not a valid ${spec.pluginExtension} library.`,
      };
    }
    return { ok: true, entryPath: candidateName, fileName: candidateName, bytes: archiveBytes };
  }
  if (format === "zip") {
    return extractLlamaGpuPluginFromZip(archiveBytes, extractOpts);
  }
  if (format === "tar.gz") {
    return extractLlamaGpuPluginFromTarGz(archiveBytes, extractOpts);
  }
  if (format === "tar") {
    return extractLlamaGpuPluginFromTar(archiveBytes, extractOpts);
  }
  if (format === "tar.xz") {
    return extractLlamaGpuPluginFromTarXzViaSystemTar(archiveBytes, extractOpts);
  }
  return {
    ok: false,
    code: "UNSUPPORTED_FORMAT",
    reason: `Unsupported GPU plugin archive format "${format}".`,
  };
}

// ---------- Artifact Selection for Per-OS/Arch GPU Backend Plugins ----------

/**
 * Selects the pinned `llama-server` GPU backend plugin artifact matching `target`
 * from a verified `SignedRuntimeManifest`.
 *
 * Strictly distinguishes sibling variants on the same OS/arch (such as `linux-cuda13`
 * vs `linux-cuda12` or `win-sycl` vs `win-vulkan`) via target token matching so an
 * incorrect CUDA/driver ABI plugin is never selected.
 */
export function selectLlamaGpuPluginArtifact(
  manifest: Pick<SignedRuntimeManifest, "artifacts">,
  target: LlamaGpuBackendTargetId,
): SignedRuntimeArtifact | null {
  const spec = LLAMA_GPU_PLUGIN_TARGETS[target];
  const platformCandidates = manifest.artifacts.filter(
    (a) =>
      a.kind === "llama-server" &&
      a.platform === spec.platform &&
      (a.arch === spec.arch || a.arch === "universal"),
  );
  if (platformCandidates.length === 0) return null;

  const targetLower = target.toLowerCase();
  const exactIdMatch = platformCandidates.find((a) => {
    const idLower = a.id.toLowerCase();
    return (
      idLower === targetLower ||
      idLower.endsWith(`-${targetLower}`) ||
      idLower.includes(targetLower)
    );
  });
  if (exactIdMatch) return exactIdMatch;

  // Fallback for single-variant targets where manifest specifies `gpuBackend` + plugin filename.
  if (target !== "linux-cuda13" && target !== "linux-cuda12") {
    const byBackendAndName = platformCandidates.find((a) => {
      const backendMatches = spec.manifestGpuBackend
        ? a.gpuBackend === spec.manifestGpuBackend
        : a.id.toLowerCase().includes(spec.backendKind);
      if (!backendMatches) return false;
      if (a.extractedBinaryPath) {
        const base = basename(a.extractedBinaryPath).toLowerCase();
        return spec.acceptedPluginFileNames.some((n) => n.toLowerCase() === base);
      }
      return a.format === "binary";
    });
    if (byBackendAndName) return byBackendAndName;
  }

  return null;
}

// ---------- Managed Runtime Directory (STRICTLY OUTSIDE sealed dataDir) ----------

export interface ManagedLlamaRuntimeDirOptions {
  managedDir?: string;
  cacheDir?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves the `0o700` managed `llama-server` GPU plugin runtime directory strictly OUTSIDE
 * sealed `dataDir` (default: `<userCacheDir>/runtimes/llama-gpu`).
 *
 * Refuses fail-closed if the resolved path lies inside `dataDir` or traverses a symlink.
 */
export async function resolveManagedLlamaRuntimeDir(
  options: ManagedLlamaRuntimeDirOptions = {},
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
        "llama-gpu",
      );

  if (await isInsideDataDir(rawDir, effectiveDataDir)) {
    throw new Error(
      `Refused managed llama GPU runtime directory "${rawDir}" inside sealed dataDir "${effectiveDataDir}". Managed runtimes must live outside sealed dataDir.`,
    );
  }

  const st = await lstat(rawDir).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refused symlinked managed llama GPU runtime directory "${rawDir}".`);
  }
  if (st && !st.isDirectory()) {
    throw new Error(`Managed llama GPU runtime path "${rawDir}" exists and is not a directory.`);
  }

  return rawDir;
}

// ---------- Pre-Spawn Plugin Verification (`openNoFollow` + `timingSafeEqual`) ----------

export interface VerifyGpuPluginBeforeLoadOptions {
  expectedSha256: string;
  platform?: NodeJS.Platform;
  expectedSizeBytes?: number;
}

export type VerifyGpuPluginBeforeLoadResult =
  | {
      ok: true;
      pluginPath: string;
      sha256: string;
      sizeBytes: number;
      dev: bigint;
      ino: bigint;
    }
  | {
      ok: false;
      code:
        | "INVALID_PLUGIN_FILE"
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
 * Mandatory pre-spawn gate for dynamically loaded GGML GPU backend plugins:
 * 1. Refuses directories, trailing slashes, relative/UNC paths, and non-library filenames.
 * 2. Opens `pluginPath` strictly via `openNoFollow` (no-follow open on POSIX / inode-checked
 *    on Windows), asserts regular file via `fstat`, streams SHA-256 directly from the open
 *    descriptor, and verifies in constant time (`timingSafeEqual`) against `expectedSha256`.
 */
export async function verifyGpuPluginBeforeLoad(
  pluginPath: string,
  options: VerifyGpuPluginBeforeLoadOptions,
): Promise<VerifyGpuPluginBeforeLoadResult> {
  const platform = options.platform ?? process.platform;
  const pathCheck = isValidGpuPluginPath(pluginPath, platform);
  if (!pathCheck.ok) {
    return {
      ok: false,
      code: "INVALID_PLUGIN_FILE",
      reason: pathCheck.reason,
    };
  }

  const verified = await verifyPinnedBinaryBeforeSpawn(pluginPath, {
    expectedSha256: options.expectedSha256,
    platform,
    ...(options.expectedSizeBytes !== undefined
      ? { expectedSizeBytes: options.expectedSizeBytes }
      : {}),
  });
  if (!verified.ok) {
    return verified;
  }
  return {
    ok: true,
    pluginPath: verified.binaryPath,
    sha256: verified.sha256,
    sizeBytes: verified.sizeBytes,
    dev: verified.dev,
    ino: verified.ino,
  };
}

// ---------- `GGML_BACKEND_PATH` + `LD_LIBRARY_PATH` Dynamic Backend Env ----------

export interface BuildDynamicBackendEnvOptions {
  /** Exact path to the verified `.so`/`.dll`/`.dylib` GPU plugin file — NEVER a directory! */
  pluginPath: string;
  /** Optional `llama-server` executable path whose parent directory is appended to library search path. */
  binaryPath?: string;
  /** Optional extra absolute local directories for companion runtime libraries (e.g. cublas/cudart). */
  extraLibraryDirs?: readonly string[];
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * When true (default) and `platform === process.platform`, verifies via `lstatSync` that
   * `pluginPath` (if present on disk) is a regular file and neither a directory nor a symlink.
   */
  verifyFileOnDisk?: boolean;
}

/**
 * Builds the spawn environment for `llama-server` compiled with `GGML_BACKEND_DL=ON`:
 * - Strictly sets `GGML_BACKEND_PATH` to the EXACT `.so`/`.dll`/`.dylib` file — NEVER a directory!
 * - Prepends the plugin's directory (and `llama-server`'s directory when supplied) to
 *   `LD_LIBRARY_PATH` (POSIX) or `PATH` (Windows).
 * - Fails closed on directories, symlinks, relative paths, network/UNC paths, or non-library filenames.
 */
export function buildDynamicBackendEnv(options: BuildDynamicBackendEnvOptions): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const pathCheck = isValidGpuPluginPath(options.pluginPath, platform);
  if (!pathCheck.ok) {
    throw new Error(pathCheck.reason);
  }

  if (options.verifyFileOnDisk !== false && platform === process.platform) {
    let st: ReturnType<typeof lstatSync> | null;
    try {
      st = lstatSync(options.pluginPath);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refused symlinked GPU plugin path "${withoutSecrets(pathCheck.fileName)}" for GGML_BACKEND_PATH.`,
        );
      }
      if (st.isDirectory() || !st.isFile()) {
        throw new Error(
          "GGML_BACKEND_PATH must point to an exact regular .so/.dll/.dylib plugin file, never a directory.",
        );
      }
    }
  }

  const baseEnv = options.baseEnv ?? process.env;
  const pathApi = platform === "win32" ? win32 : posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";

  const libDirs: string[] = [pathCheck.parentDir];
  if (options.binaryPath?.trim()) {
    const binTrimmed = options.binaryPath.trim();
    if (!hasControlChars(binTrimmed) && pathApi.isAbsolute(binTrimmed)) {
      libDirs.push(pathApi.dirname(binTrimmed));
    }
  }
  for (const extra of options.extraLibraryDirs ?? []) {
    const trimmed = extra.trim();
    if (
      trimmed &&
      !hasControlChars(trimmed) &&
      !isNetworkPath(trimmed) &&
      pathApi.isAbsolute(trimmed)
    ) {
      libDirs.push(trimmed);
    }
  }

  const dedupedDirs = [...new Set(libDirs)];
  const nextEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    GGML_BACKEND_PATH: options.pluginPath,
  };

  if (platform === "win32") {
    const existingPath = baseEnv["PATH"] ?? baseEnv["Path"] ?? "";
    const parts = [
      ...dedupedDirs,
      ...existingPath.split(pathDelimiter).filter(Boolean),
    ];
    nextEnv["PATH"] = [...new Set(parts)].join(pathDelimiter);
  } else {
    const existingLd = baseEnv["LD_LIBRARY_PATH"] ?? "";
    const ldParts = [
      ...dedupedDirs,
      ...existingLd.split(pathDelimiter).filter(Boolean),
    ];
    nextEnv["LD_LIBRARY_PATH"] = [...new Set(ldParts)].join(pathDelimiter);

    if (platform === "darwin") {
      const existingDyld = baseEnv["DYLD_FALLBACK_LIBRARY_PATH"] ?? "";
      const dyldParts = [
        ...dedupedDirs,
        ...existingDyld.split(pathDelimiter).filter(Boolean),
      ];
      nextEnv["DYLD_FALLBACK_LIBRARY_PATH"] = [...new Set(dyldParts)].join(pathDelimiter);
    }
  }

  return nextEnv;
}

// ---------- Explicit-Consent Verified GPU Plugin Provisioner ----------

export interface ProvisionLlamaGpuPluginOptions {
  /**
   * MUST be explicitly `true` (triggered by an intentional user action).
   * Missing or `false` immediately returns `CONSENT_REQUIRED` with ZERO network or disk I/O.
   */
  explicitUserConsent: boolean;
  /** Target OS/arch/GPU plugin profile (e.g. `"linux-cuda13"`, `"win-vulkan"`, `"win-sycl"`). */
  target: LlamaGpuBackendTargetId;
  /** Signed runtime manifest containing the pinned `llama-server` GPU plugin artifact. */
  signedManifest: unknown;
  /** Trusted Ed25519 SPKI public keys PEM (defaults to pinned app release key). */
  trustedPublicKeysPem?: readonly string[];
  /** Optional sealed `UpdateFloorStore` (`update-floor.enc`) for TUF anti-rollback enforcement. */
  floorStore?: UpdateFloorStore;
  floorState?: UpdateFloorState | null;
  /** Advance sealed TUF floor monotonically after full verification passes (default `true`). */
  recordFloor?: boolean;
  /** Dedicated `0o700` managed runtime directory OUTSIDE sealed `dataDir`. */
  managedDir?: string;
  cacheDir?: string;
  /** Sealed `dataDir` path (verified disjoint from `managedDir`). */
  dataDir?: string;
  /** Optional override for host platform/arch check (defaults to `process.platform` / `process.arch`). */
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  pinnedArtifactOrigins?: readonly PinnedOriginRule[];
  allowedRedirectOrigins?: readonly string[];
  maxUncompressedBytes?: number;
  /** Optional `requireBlackwellSm120a`: when true on CUDA targets, verifies ELF/PTX `sm_120a` cubin slices after SHA-256 staging (fail-closed if missing). */
  requireBlackwellSm120a?: boolean;
  /** Optional custom `cuobjdump` path / marker inspector overrides for Blackwell `sm_120a` inspection. */
  cuobjdumpBinary?: string | null;
  blackwellExecFileImpl?: GpuQuantExecFileFn;
  blackwellInspectMarkersImpl?: (filePath: string, markers: readonly string[]) => Promise<string[]>;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
}

export type ProvisionLlamaGpuPluginResult =
  | {
      ok: true;
      target: LlamaGpuBackendTargetId;
      pluginPath: string;
      managedDir: string;
      version: string;
      archiveSha256: string;
      pluginSha256: string;
      env: NodeJS.ProcessEnv;
      floor: UpdateFloorState | null;
      /** Verified ELF/PTX `sm_120a` inspection result when provisioning CUDA targets (binary check only; separate from live GGUF execution). */
      blackwellCapability?: CudaPluginSm120aInspection;
    }
  | {
      ok: false;
      code:
        | "CONSENT_REQUIRED"
        | "INVALID_TARGET"
        | "MANIFEST_INVALID"
        | "ARTIFACT_NOT_FOUND"
        | "MISSING_PLUGIN_PIN"
        | "UNSAFE_MANAGED_DIR"
        | "DOWNLOAD_FAILED"
        | "EXTRACT_FAILED"
        | "PLUGIN_SHA256_MISMATCH"
        | "STAGING_FAILED"
        | "BLACKWELL_SM120A_MISSING";
      reason: string;
    };

/**
 * Inspects an already-provisioned (or system `cuda_v13/libggml-cuda.so`) GGML GPU plugin for
 * compiled Blackwell `sm_120a` ELF/PTX cubin slices and FP4 kernel symbols.
 * Explicitly separates binary ELF/PTX capability from live GGUF runtime execution.
 */
export async function inspectProvisionedGpuPluginBlackwellCapability(
  pluginPath: string,
  options?: {
    timeoutMs?: number;
    cuobjdumpBinary?: string | null;
    execFileImpl?: GpuQuantExecFileFn;
    inspectMarkersImpl?: (filePath: string, markers: readonly string[]) => Promise<string[]>;
  },
): Promise<CudaPluginSm120aInspection> {
  return inspectCudaPluginSm120aCapability(pluginPath, options);
}

/**
 * Provisions a verified `GGML_BACKEND_DL=ON` GPU backend plugin strictly on explicit user consent:
 * 1. Refuses without `explicitUserConsent === true` (zero network or disk I/O).
 * 2. Verifies `SignedRuntimeManifest` (Ed25519 + `<= 30d` expiry + `UpdateFloorStore` TUF rollback floor).
 * 3. Resolves `0o700` managed runtime dir strictly OUTSIDE sealed `dataDir`.
 * 4. Downloads pinned HTTPS archive (rejecting cross-origin redirects & verifying archive SHA-256).
 * 5. Extracts `.so`/`.dll`/`.dylib` safely (blocking ZipSlip, symlinks, hardlinks, zip bombs).
 * 6. Verifies extracted plugin bytes with constant-time `timingSafeEqual` SHA-256 BEFORE staging.
 * 7. Stages atomically via `openNoFollow` + `writeFileDurably`, re-hashes via `verifyGpuPluginBeforeLoad()`,
 *    advances `UpdateFloorStore` monotonically, and returns ready-to-use `GGML_BACKEND_PATH` env.
 */
export async function provisionLlamaGpuPlugin(
  options: ProvisionLlamaGpuPluginOptions,
): Promise<ProvisionLlamaGpuPluginResult> {
  if (options.explicitUserConsent !== true) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      reason:
        "Refused llama-server GPU plugin download without explicit user consent (Astra never downloads GPU runtimes in the background).",
    };
  }

  if (!isLlamaGpuBackendTargetId(options.target)) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      reason: `Unsupported llama-server GPU backend plugin target "${withoutSecrets(String(options.target))}".`,
    };
  }
  const spec = LLAMA_GPU_PLUGIN_TARGETS[options.target];

  const hostPlatform = options.platform ?? process.platform;
  const hostArch = options.arch ?? process.arch;
  if (hostPlatform !== spec.platform || hostArch !== spec.arch) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      reason: `GPU plugin target "${spec.id}" requires ${spec.platform}-${spec.arch}, but host is ${hostPlatform}-${hostArch}.`,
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
      ? { pinnedArtifactOrigins: { "llama-server": options.pinnedArtifactOrigins } }
      : {}),
  });
  if (!verifiedManifest.ok) {
    return {
      ok: false,
      code: "MANIFEST_INVALID",
      reason: verifiedManifest.reason,
    };
  }

  const artifact = selectLlamaGpuPluginArtifact(verifiedManifest.manifest, options.target);
  if (!artifact) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      reason: `SignedRuntimeManifest contains no pinned llama-server GPU plugin artifact for "${options.target}".`,
    };
  }

  const expectedPluginSha =
    artifact.extractedBinarySha256 ?? (artifact.format === "binary" ? artifact.sha256 : undefined);
  if (!expectedPluginSha) {
    return {
      ok: false,
      code: "MISSING_PLUGIN_PIN",
      reason: `GPU plugin artifact "${artifact.id}" is missing extractedBinarySha256 pin.`,
    };
  }

  let managedDir: string;
  try {
    managedDir = await resolveManagedLlamaRuntimeDir({
      platform: hostPlatform,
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
    kind: "llama-server",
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

  const extracted = await extractLlamaGpuPluginSafely(
    downloaded.bytes,
    artifact,
    options.target,
    {
      ...(options.maxUncompressedBytes !== undefined
        ? { maxUncompressedBytes: options.maxUncompressedBytes }
        : {}),
    },
  );
  if (!extracted.ok) {
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      reason: extracted.reason,
    };
  }

  // Constant-time SHA-256 verification BEFORE touching the managed runtime directory.
  const pluginHashCheck = verifyBytesSha256(extracted.bytes, expectedPluginSha);
  if (!pluginHashCheck.ok) {
    return {
      ok: false,
      code: "PLUGIN_SHA256_MISMATCH",
      reason:
        pluginHashCheck.reason ??
        "Extracted GPU plugin failed constant-time SHA-256 verification.",
    };
  }

  const safeVersionSegment = artifact.version.replace(/[^A-Za-z0-9._-]/g, "_");
  const targetVersionDir = join(managedDir, spec.id, safeVersionSegment);
  await mkdir(managedDir, { recursive: true, mode: 0o700 });
  await mkdir(targetVersionDir, { recursive: true, mode: 0o700 });

  const installedPluginPath = join(targetVersionDir, extracted.fileName);
  const fsPlatform: NodeJS.Platform = process.platform === "win32" ? "win32" : spec.platform;
  const staged = await stageVerifiedBytesAtomically(
    installedPluginPath,
    extracted.bytes,
    expectedPluginSha,
    {
      mode: fsPlatform === "win32" ? 0o600 : 0o700,
      platform: fsPlatform,
    },
  );
  if (!staged.ok) {
    return {
      ok: false,
      code: "STAGING_FAILED",
      reason: staged.reason,
    };
  }

  const preLoad = await verifyGpuPluginBeforeLoad(installedPluginPath, {
    expectedSha256: expectedPluginSha,
    platform: fsPlatform,
    expectedSizeBytes: extracted.bytes.byteLength,
  });
  if (!preLoad.ok) {
    await rm(installedPluginPath, { force: true }).catch(() => undefined);
    return {
      ok: false,
      code: "STAGING_FAILED",
      reason: preLoad.reason,
    };
  }

  let blackwellCapability: CudaPluginSm120aInspection | undefined;
  if (spec.backendKind === "cuda" && (options.requireBlackwellSm120a === true || options.blackwellInspectMarkersImpl || options.blackwellExecFileImpl)) {
    blackwellCapability = await inspectProvisionedGpuPluginBlackwellCapability(installedPluginPath, {
      ...(options.cuobjdumpBinary !== undefined ? { cuobjdumpBinary: options.cuobjdumpBinary } : {}),
      ...(options.blackwellExecFileImpl ? { execFileImpl: options.blackwellExecFileImpl } : {}),
      ...(options.blackwellInspectMarkersImpl
        ? { inspectMarkersImpl: options.blackwellInspectMarkersImpl }
        : {}),
    });
    if (options.requireBlackwellSm120a === true && !blackwellCapability.hasSm120aCubin) {
      await rm(installedPluginPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        code: "BLACKWELL_SM120A_MISSING",
        reason: `Refused CUDA plugin "${spec.id}": requireBlackwellSm120a=true but staged plugin lacks verified sm_120a ELF/PTX cubin slices (${blackwellCapability.reason}).`,
      };
    }
  }

  recordGpuPluginDigest(installedPluginPath, preLoad.sha256);

  let updatedFloor: UpdateFloorState | null = floorState;
  if (options.floorStore && options.recordFloor !== false) {
    const freshness = effectiveManifestFreshness(verifiedManifest.manifest);
    updatedFloor = await options.floorStore.advanceFloor({
      sequenceNumber: freshness.sequenceNumber,
      rootSequenceNumber: verifiedManifest.manifest.sequenceNumber,
      minInstalledVersion:
        floorState &&
        compareRuntimeSemver(floorState.minInstalledVersion, verifiedManifest.manifest.appVersion) > 0
          ? floorState.minInstalledVersion
          : verifiedManifest.manifest.appVersion,
      lastManifestIssuedAt: freshness.issuedAt,
    });
  }

  const dynamicEnv = buildDynamicBackendEnv({
    pluginPath: installedPluginPath,
    platform: spec.platform,
    baseEnv: options.env ?? process.env,
    verifyFileOnDisk: spec.platform === process.platform,
  });

  return {
    ok: true,
    target: spec.id,
    pluginPath: installedPluginPath,
    managedDir,
    version: artifact.version,
    archiveSha256: downloaded.sha256,
    pluginSha256: preLoad.sha256,
    env: dynamicEnv,
    floor: updatedFloor,
    ...(blackwellCapability ? { blackwellCapability } : {}),
  };
}
