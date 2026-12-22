import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";
import { openNoFollow } from "../noFollowOpen.ts";
import type {
  ByoFaceDetectorPathValidationOptions,
  ByoFaceDetectorPathValidationResult,
  LoadVerifiedByoFaceDetectorOptions,
  LoadVerifiedByoFaceDetectorResult,
  OptInFaceDetectorId,
  OptInFaceDetectorModelPin,
  OptInVoiceModelId,
  OptInVoiceModelPin,
} from "./types.ts";

export const DEFAULT_OPT_IN_FACE_DETECTOR_ID: OptInFaceDetectorId = "ultraface-rfb-320";

export const SHA1_COMMIT_40_RE = /^[0-9a-f]{40}$/;
export const SHA256_HEX_64_RE = /^[0-9a-f]{64}$/;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/|\\\\[?.]\\|\/\/[?.]\/)/;
const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/;

/** Upper bound for local BYO ONNX face-detector weights (32 MiB; UltraFace ~1.2 MiB, BlazeFace ~0.23 MiB). */
export const MAX_BYO_FACE_DETECTOR_ONNX_BYTES = 32 * 1024 * 1024;

/** Upper bound for local BYO ONNX voice endpoint/streaming weights (256 MiB). */
export const MAX_BYO_VOICE_ONNX_BYTES = 256 * 1024 * 1024;

/**
 * Validates a user-supplied BYO local ONNX face-detector path fail-closed (`A-6`):
 * - Refuses empty strings, NUL/CR/LF control characters, URI schemes (`file://`, `http(s)://`, `smb://`),
 *   Windows UNC/extended device paths (`\\server\share`, `//server/share`, `\\?\...`), relative paths,
 *   `..` traversal segments, and non-`.onnx` filenames.
 * - Walks every path component via `lstat` to refuse symbolic links / junctions anywhere along the path.
 * - Enforces `allowedRoot` containment when provided, and verifies the target is a regular non-empty file
 *   within the byte limit.
 */
export async function validateByoFaceDetectorOnnxPathImpl(
  rawPath: string,
  options: ByoFaceDetectorPathValidationOptions = {},
): Promise<ByoFaceDetectorPathValidationResult> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, code: "empty-path", error: "BYO ONNX model path must not be empty." };
  }
  if (/[\0\r\n]/.test(rawPath)) {
    return {
      ok: false,
      code: "control-chars",
      error: "BYO ONNX model path must not contain NUL or newline characters.",
    };
  }
  const trimmed = rawPath.trim();
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    return {
      ok: false,
      code: "unc-path",
      error: "UNC and extended device paths are refused for BYO ONNX face detectors.",
    };
  }
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) {
    return {
      ok: false,
      code: "relative-path",
      error: "BYO ONNX model path must be an absolute local filesystem path.",
    };
  }
  // Distinguish URI schemes (file://, https://, smb://) from Windows drive letters (C:\...)
  if (URI_SCHEME_RE.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return {
      ok: false,
      code: "remote-uri",
      error: "Remote or URI-scheme paths are refused; supply a local absolute .onnx file path.",
    };
  }
  const rawSegments = trimmed.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    return {
      ok: false,
      code: "path-traversal",
      error: "Path traversal segments ('..') are refused for BYO ONNX face detectors.",
    };
  }
  if (!isAbsolute(trimmed)) {
    return {
      ok: false,
      code: "relative-path",
      error: "BYO ONNX model path must be an absolute local filesystem path.",
    };
  }
  const normalized = normalize(trimmed);
  const fileName = basename(normalized);
  if (!fileName.toLowerCase().endsWith(".onnx") || fileName.length <= ".onnx".length) {
    return {
      ok: false,
      code: "invalid-extension",
      error: "BYO face detector file must have a non-empty .onnx filename.",
    };
  }

  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(options.maxBytes, MAX_BYO_FACE_DETECTOR_ONNX_BYTES)
      : MAX_BYO_FACE_DETECTOR_ONNX_BYTES;

  // Walk path components with `lstat` to reject any symlink/junction ancestor or target.
  let walkStart: string;
  let segmentsToCheck: string[];
  if (options.allowedRoot) {
    let rootReal: string;
    try {
      rootReal = await realpath(options.allowedRoot);
    } catch {
      return {
        ok: false,
        code: "outside-allowed-root",
        error: "Allowed root directory for BYO ONNX models is inaccessible.",
      };
    }
    const normalizedRoot = resolve(options.allowedRoot);
    const relFromRawRoot = relative(normalizedRoot, normalized);
    const relFromRealRoot = relative(rootReal, normalized);
    const insideRawRoot =
      relFromRawRoot !== "" && !relFromRawRoot.startsWith("..") && !isAbsolute(relFromRawRoot);
    const insideRealRoot =
      relFromRealRoot !== "" && !relFromRealRoot.startsWith("..") && !isAbsolute(relFromRealRoot);
    if (!insideRawRoot && !insideRealRoot) {
      return {
        ok: false,
        code: "outside-allowed-root",
        error: "BYO ONNX model path must stay strictly inside the allowed model directory.",
      };
    }
    const chosenRel = insideRealRoot ? relFromRealRoot : relFromRawRoot;
    walkStart = insideRealRoot ? rootReal : normalizedRoot;
    segmentsToCheck = chosenRel.split(/[\\/]+/).filter(Boolean);
  } else {
    const parsed = parse(normalized);
    walkStart = parsed.root;
    segmentsToCheck = normalized
      .slice(parsed.root.length)
      .split(/[\\/]+/)
      .filter(Boolean);
  }

  let current = walkStart;
  for (const segment of segmentsToCheck) {
    current = join(current, segment);
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return {
        ok: false,
        code: "io-error",
        error: `BYO ONNX model path could not be verified (${code ?? "stat failed"}).`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: "symlink-disallowed",
        error: "Symbolic links and junctions are refused for BYO ONNX face detectors.",
      };
    }
  }

  let targetStat;
  try {
    targetStat = await lstat(current);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: "io-error",
      error: `BYO ONNX model file is unreadable (${code ?? "lstat failed"}).`,
    };
  }
  if (targetStat.isSymbolicLink()) {
    return {
      ok: false,
      code: "symlink-disallowed",
      error: "Symbolic links and junctions are refused for BYO ONNX face detectors.",
    };
  }
  if (!targetStat.isFile()) {
    return {
      ok: false,
      code: "not-regular-file",
      error: "BYO ONNX model path must refer to a regular file.",
    };
  }
  if (targetStat.size <= 0 || targetStat.size > maxBytes) {
    return {
      ok: false,
      code: "invalid-size",
      error: `BYO ONNX model size (${targetStat.size} bytes) must be between 1 and ${maxBytes} bytes.`,
    };
  }

  // Re-verify realpath containment when allowedRoot is supplied.
  if (options.allowedRoot) {
    try {
      const rootReal = await realpath(options.allowedRoot);
      const targetReal = await realpath(current);
      const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
      if (!targetReal.startsWith(prefix)) {
        return {
          ok: false,
          code: "outside-allowed-root",
          error: "Resolved BYO ONNX model path escapes the allowed model directory.",
        };
      }
      return { ok: true, resolvedPath: targetReal, sizeBytes: targetStat.size };
    } catch {
      return {
        ok: false,
        code: "io-error",
        error: "Failed to resolve canonical path for BYO ONNX model.",
      };
    }
  }

  return { ok: true, resolvedPath: current, sizeBytes: targetStat.size };
}

/**
 * Loads and cryptographically verifies a BYO local ONNX face detector file (`A-6`) using
 * `openNoFollow` (TOCTOU symlink defense) and constant-time SHA-256 verification.
 *
 * Refuses:
 * - Unconsented loads (`consentGranted !== true`),
 * - Missing/malformed SHA-256 digests or unverified placeholder digests from `OPT_IN_FACE_DETECTOR_PINS`,
 * - Symlinks, UNC paths, traversal segments, remote URIs, non-`.onnx` files, or oversized files.
 * Zeroes any rejected weight buffer before returning.
 */
export async function loadVerifiedByoFaceDetectorOnnxImpl(
  options: LoadVerifiedByoFaceDetectorOptions,
  faceDetectorPins: Readonly<Record<OptInFaceDetectorId, OptInFaceDetectorModelPin>>,
): Promise<LoadVerifiedByoFaceDetectorResult> {
  if (options.consentGranted !== true) {
    return {
      ok: false,
      code: "consent-required",
      error: "Explicit user opt-in consent is required before loading a BYO ONNX face detector.",
    };
  }
  const normalizedExpected =
    typeof options.expectedSha256 === "string" ? options.expectedSha256.trim().toLowerCase() : "";
  if (!SHA256_HEX_64_RE.test(normalizedExpected)) {
    return {
      ok: false,
      code: "invalid-sha256",
      error: "BYO ONNX face detector requires a valid 64-character lowercase SHA-256 hex digest.",
    };
  }
  for (const pin of Object.values(faceDetectorPins)) {
    if (!pin.verifiedUpstreamPin && pin.file.sha256.toLowerCase() === normalizedExpected) {
      return {
        ok: false,
        code: "unverified-placeholder-pin",
        error: `Refusing unverified placeholder catalog digest for "${pin.id}" (verifiedUpstreamPin=false). Compute and pin the SHA-256 of your local .onnx file explicitly.`,
      };
    }
  }

  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(options.maxBytes, MAX_BYO_FACE_DETECTOR_ONNX_BYTES)
      : MAX_BYO_FACE_DETECTOR_ONNX_BYTES;

  const validated = await validateByoFaceDetectorOnnxPathImpl(options.path, {
    ...(options.allowedRoot !== undefined ? { allowedRoot: options.allowedRoot } : {}),
    maxBytes,
  });
  if (!validated.ok) return validated;

  let handle;
  try {
    handle = await openNoFollow(validated.resolvedPath, fsConstants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      return {
        ok: false,
        code: "symlink-disallowed",
        error: "Symbolic link detected when opening BYO ONNX face detector (openNoFollow).",
      };
    }
    return {
      ok: false,
      code: "io-error",
      error: `Failed to open BYO ONNX face detector (${code ?? "open failed"}).`,
    };
  }

  let buf: Buffer | null = null;
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        ok: false,
        code: "not-regular-file",
        error: "Opened BYO ONNX descriptor is not a regular file.",
      };
    }
    if (fdStat.size <= 0 || fdStat.size > maxBytes) {
      return {
        ok: false,
        code: "invalid-size",
        error: `BYO ONNX file size (${fdStat.size} bytes) must be between 1 and ${maxBytes} bytes.`,
      };
    }
    const raw = await handle.readFile();
    buf = raw;
    if (raw.byteLength === 0 || raw.byteLength > maxBytes) {
      raw.fill(0);
      return {
        ok: false,
        code: "invalid-size",
        error: `BYO ONNX payload size (${raw.byteLength} bytes) exceeds allowed bounds.`,
      };
    }
    const actualDigest = createHash("sha256").update(raw).digest();
    const expectedDigest = Buffer.from(normalizedExpected, "hex");
    const matches =
      actualDigest.byteLength === expectedDigest.byteLength &&
      timingSafeEqual(actualDigest, expectedDigest);
    if (!matches) {
      raw.fill(0);
      return {
        ok: false,
        code: "sha256-mismatch",
        error: "BYO ONNX face detector SHA-256 mismatch; weights rejected and zeroed.",
      };
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      ok: true,
      resolvedPath: validated.resolvedPath,
      sha256: actualDigest.toString("hex"),
      byteLength: bytes.byteLength,
      bytes,
    };
  } catch (error) {
    buf?.fill(0);
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: "io-error",
      error: `Failed reading BYO ONNX face detector (${code ?? "read failed"}).`,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** True only when an opt-in voice ONNX catalog pin is upstream-verified with valid SHA-1 + SHA-256 metadata. */
export function isOptInVoiceModelPinVerifiedImpl(
  id: OptInVoiceModelId,
  voiceModelPins: Readonly<Record<OptInVoiceModelId, OptInVoiceModelPin>>,
): boolean {
  const pin = voiceModelPins[id];
  return Boolean(
    pin &&
      pin.verifiedUpstreamPin === true &&
      SHA1_COMMIT_40_RE.test(pin.revision) &&
      !/^0{40}$/.test(pin.revision) &&
      SHA256_HEX_64_RE.test(pin.file.sha256) &&
      Number.isInteger(pin.file.size) &&
      pin.file.size > 0,
  );
}

/** Fail-closed guard refusing remote downloads of unverified opt-in voice ONNX placeholder pins. */
export function assertOptInVoiceModelPinDownloadAllowedImpl(
  id: OptInVoiceModelId,
  voiceModelPins: Readonly<Record<OptInVoiceModelId, OptInVoiceModelPin>>,
): OptInVoiceModelPin {
  const pin = voiceModelPins[id];
  if (!pin || !isOptInVoiceModelPinVerifiedImpl(id, voiceModelPins)) {
    throw new Error(
      `Opt-in voice ONNX model "${id}" uses an unverified placeholder pin (verifiedUpstreamPin=false); refusing remote download. Stay on built-in prosody/lexical fallback or supply a verified local BYO .onnx file.`,
    );
  }
  return pin;
}

/**
 * Loads and cryptographically verifies a local BYO ONNX voice model (`smart-turn-v3` or
 * Moonshine v2 streaming) fail-closed using `openNoFollow` and constant-time SHA-256 verification.
 */
export async function loadVerifiedByoVoiceOnnxImpl(
  options: LoadVerifiedByoFaceDetectorOptions,
  voiceModelPins: Readonly<Record<OptInVoiceModelId, OptInVoiceModelPin>>,
  faceDetectorPins: Readonly<Record<OptInFaceDetectorId, OptInFaceDetectorModelPin>>,
): Promise<LoadVerifiedByoFaceDetectorResult> {
  const normalizedExpected =
    typeof options.expectedSha256 === "string" ? options.expectedSha256.trim().toLowerCase() : "";
  for (const pin of Object.values(voiceModelPins)) {
    if (!pin.verifiedUpstreamPin && pin.file.sha256.toLowerCase() === normalizedExpected) {
      return {
        ok: false,
        code: "unverified-placeholder-pin",
        error: `Refusing unverified placeholder catalog digest for "${pin.id}" (verifiedUpstreamPin=false). Pin the exact SHA-256 of your local .onnx file explicitly.`,
      };
    }
  }
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(options.maxBytes, MAX_BYO_VOICE_ONNX_BYTES)
      : MAX_BYO_VOICE_ONNX_BYTES;
  // Delegate path validation, symlink refusal, and openNoFollow + timingSafeEqual verification.
  if (maxBytes <= MAX_BYO_FACE_DETECTOR_ONNX_BYTES) {
    return loadVerifiedByoFaceDetectorOnnxImpl({ ...options, maxBytes }, faceDetectorPins);
  }
  if (options.consentGranted !== true) {
    return {
      ok: false,
      code: "consent-required",
      error: "Explicit user opt-in consent is required before loading a BYO ONNX voice model.",
    };
  }
  if (!SHA256_HEX_64_RE.test(normalizedExpected)) {
    return {
      ok: false,
      code: "invalid-sha256",
      error: "BYO ONNX voice model requires a valid 64-character lowercase SHA-256 hex digest.",
    };
  }
  const validated = await validateByoFaceDetectorOnnxPathImpl(options.path, {
    ...(options.allowedRoot !== undefined ? { allowedRoot: options.allowedRoot } : {}),
    maxBytes: MAX_BYO_FACE_DETECTOR_ONNX_BYTES,
  });
  if (!validated.ok && validated.code !== "invalid-size") return validated;
  let handle;
  try {
    handle = await openNoFollow(options.path.trim(), fsConstants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: code === "ELOOP" ? "symlink-disallowed" : "io-error",
      error: `Failed to open BYO ONNX voice model (${code ?? "open failed"}).`,
    };
  }
  let buf: Buffer | null = null;
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        ok: false,
        code: "not-regular-file",
        error: "Opened BYO ONNX descriptor is not a regular file.",
      };
    }
    if (fdStat.size <= 0 || fdStat.size > maxBytes) {
      return {
        ok: false,
        code: "invalid-size",
        error: `BYO ONNX file size (${fdStat.size} bytes) exceeds allowed bounds.`,
      };
    }
    const raw = await handle.readFile();
    buf = raw;
    const actualDigest = createHash("sha256").update(raw).digest();
    const expectedDigest = Buffer.from(normalizedExpected, "hex");
    if (
      actualDigest.byteLength !== expectedDigest.byteLength ||
      !timingSafeEqual(actualDigest, expectedDigest)
    ) {
      raw.fill(0);
      return {
        ok: false,
        code: "sha256-mismatch",
        error: "BYO ONNX voice model SHA-256 mismatch; weights rejected and zeroed.",
      };
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      ok: true,
      resolvedPath: validated.ok ? validated.resolvedPath : resolve(options.path.trim()),
      sha256: actualDigest.toString("hex"),
      byteLength: bytes.byteLength,
      bytes,
    };
  } catch (error) {
    buf?.fill(0);
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: "io-error",
      error: `Failed reading BYO ONNX voice model (${code ?? "read failed"}).`,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
