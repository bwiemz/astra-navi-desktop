import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import { openNoFollow, openNoFollowSync } from "../noFollowOpen.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";

// ---------- Unified Binary Framing Protocol (ANHF v1 / v2) ----------

export const NATIVE_FRAME_MAGIC_ASCII = "ANHF" as const;
export const NATIVE_FRAME_MAGIC = Buffer.from(NATIVE_FRAME_MAGIC_ASCII, "ascii");
export const NATIVE_PROTOCOL_VERSION = 1 as const;
export const NATIVE_PROTOCOL_VERSION_V2 = 2 as const;
export const SUPPORTED_NATIVE_PROTOCOL_VERSIONS: ReadonlySet<number> = new Set([
  NATIVE_PROTOCOL_VERSION,
  NATIVE_PROTOCOL_VERSION_V2,
]);
export const NATIVE_HEADER_BYTES = 12 as const;
/** Strict upper bound on a single binary frame payload (4 MiB). */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Fixed binary metadata header inside a `BINARY_AUDIO_PCM` payload (zero base64 JSON). */
export const PCM_HEADER_BYTES = 12 as const;

export const NativeFrameType = {
  HELLO: 0x01,
  JSON_RPC_REQ: 0x02,
  JSON_RPC_RES: 0x03,
  BINARY_AUDIO_PCM: 0x04,
  EVENT: 0x05,
  PING: 0x06,
  PONG: 0x07,
  SHMEM_CONTROL: 0x08,
  ACTION_RING_CMD: 0x09,
  CAPTURE_DAMAGE_META: 0x0a,
  TAKEOVER_SIGNAL: 0x0b,
  ERROR: 0x7f,
} as const;

export type NativeFrameTypeCode = (typeof NativeFrameType)[keyof typeof NativeFrameType];

const VALID_FRAME_TYPES = new Set<number>(Object.values(NativeFrameType));

export const NativeFrameFlags = {
  NONE: 0x0000,
  END_OF_STREAM: 0x0001,
  PRIVACY_REDACTED: 0x0002,
} as const;

export const NativePcmStreamFlags = {
  PCM16LE: 0x00000000,
  F32LE: 0x00000001,
  LOOPBACK: 0x00000002,
  MICROPHONE: 0x00000004,
} as const;

export interface NativeFrame {
  version?: number;
  type: NativeFrameTypeCode;
  flags?: number;
  payload: Buffer;
}

export interface DecodedNativeFrame {
  version: number;
  type: NativeFrameTypeCode;
  flags: number;
  payload: Buffer;
}

export interface BinaryAudioPcmChunk {
  sampleRateHz: number;
  channels: number;
  bitsPerSample: number;
  format: "pcm16le" | "f32le";
  streamFlags: number;
  pcm: Buffer;
}

export class NativeFramingError extends Error {
  readonly code:
    | "BAD_MAGIC"
    | "UNSUPPORTED_VERSION"
    | "INVALID_TYPE"
    | "FRAME_TOO_LARGE"
    | "INVALID_FLAGS"
    | "INVALID_PCM_PAYLOAD";

  constructor(code: NativeFramingError["code"], message: string) {
    super(message);
    this.name = "NativeFramingError";
    this.code = code;
  }
}

export function encodeNativeFrame(
  frame: NativeFrame,
  maxFrameBytes: number = MAX_FRAME_BYTES,
): Buffer {
  const cap = Math.min(MAX_FRAME_BYTES, Math.max(0, Math.trunc(maxFrameBytes)));
  const version = frame.version ?? NATIVE_PROTOCOL_VERSION;
  if (!SUPPORTED_NATIVE_PROTOCOL_VERSIONS.has(version)) {
    throw new NativeFramingError(
      "UNSUPPORTED_VERSION",
      `Unsupported ANHF protocol version: ${version}.`,
    );
  }
  if (!VALID_FRAME_TYPES.has(frame.type)) {
    throw new NativeFramingError("INVALID_TYPE", `Unsupported ANHF frame type: ${frame.type}.`);
  }
  const flags = frame.flags ?? NativeFrameFlags.NONE;
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff) {
    throw new NativeFramingError("INVALID_FLAGS", `Invalid ANHF frame flags: ${flags}.`);
  }
  const payload = frame.payload;
  if (payload.byteLength > cap) {
    throw new NativeFramingError(
      "FRAME_TOO_LARGE",
      `Frame payload (${payload.byteLength} bytes) exceeds limit (${cap} bytes).`,
    );
  }

  const out = Buffer.allocUnsafe(NATIVE_HEADER_BYTES + payload.byteLength);
  NATIVE_FRAME_MAGIC.copy(out, 0);
  out.writeUInt8(version, 4);
  out.writeUInt8(frame.type, 5);
  out.writeUInt16BE(flags, 6);
  out.writeUInt32BE(payload.byteLength, 8);
  if (payload.byteLength > 0) {
    payload.copy(out, NATIVE_HEADER_BYTES);
  }
  return out;
}

export function decodeSingleNativeFrame(
  buf: Buffer,
  maxFrameBytes: number = MAX_FRAME_BYTES,
): { frame: DecodedNativeFrame; bytesConsumed: number } | null {
  if (buf.byteLength < NATIVE_HEADER_BYTES) return null;
  const cap = Math.min(MAX_FRAME_BYTES, Math.max(0, Math.trunc(maxFrameBytes)));

  if (
    buf[0] !== NATIVE_FRAME_MAGIC[0] ||
    buf[1] !== NATIVE_FRAME_MAGIC[1] ||
    buf[2] !== NATIVE_FRAME_MAGIC[2] ||
    buf[3] !== NATIVE_FRAME_MAGIC[3]
  ) {
    throw new NativeFramingError("BAD_MAGIC", "Invalid ANHF frame magic header.");
  }

  const version = buf.readUInt8(4);
  if (!SUPPORTED_NATIVE_PROTOCOL_VERSIONS.has(version)) {
    throw new NativeFramingError(
      "UNSUPPORTED_VERSION",
      `Unsupported ANHF protocol version: ${version}.`,
    );
  }

  const type = buf.readUInt8(5);
  if (!VALID_FRAME_TYPES.has(type)) {
    throw new NativeFramingError("INVALID_TYPE", `Unsupported ANHF frame type: 0x${type.toString(16)}.`);
  }

  const flags = buf.readUInt16BE(6);
  const payloadLen = buf.readUInt32BE(8);
  if (payloadLen > cap) {
    throw new NativeFramingError(
      "FRAME_TOO_LARGE",
      `Incoming frame payload (${payloadLen} bytes) exceeds limit (${cap} bytes).`,
    );
  }

  const totalBytes = NATIVE_HEADER_BYTES + payloadLen;
  if (buf.byteLength < totalBytes) return null;

  const payload = Buffer.from(buf.subarray(NATIVE_HEADER_BYTES, totalBytes));
  return {
    frame: {
      version,
      type: type as NativeFrameTypeCode,
      flags,
      payload,
    },
    bytesConsumed: totalBytes,
  };
}

/**
 * Incremental streaming decoder for `ANHF` v1 frames.
 * Validates magic, version, type, and `payloadLen <= maxFrameBytes` as soon as the 12-byte
 * header arrives so oversized frames fail closed before buffering past the cap.
 */
export class NativeFrameDecoder {
  private readonly maxFrameBytes: number;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.maxFrameBytes = Math.min(MAX_FRAME_BYTES, Math.max(1, Math.trunc(maxFrameBytes)));
  }

  push(chunk: Buffer): DecodedNativeFrame[] {
    if (chunk.byteLength === 0) return [];
    const maxBuffered = NATIVE_HEADER_BYTES + this.maxFrameBytes;
    if (this.buffer.byteLength + chunk.byteLength > maxBuffered * 2) {
      this.buffer = Buffer.alloc(0);
      throw new NativeFramingError(
        "FRAME_TOO_LARGE",
        `Decoder buffer exceeded safety ceiling (${maxBuffered * 2} bytes).`,
      );
    }

    this.buffer =
      this.buffer.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    const frames: DecodedNativeFrame[] = [];
    try {
      while (this.buffer.byteLength >= NATIVE_HEADER_BYTES) {
        const decoded = decodeSingleNativeFrame(this.buffer, this.maxFrameBytes);
        if (!decoded) break;
        frames.push(decoded.frame);
        this.buffer =
          decoded.bytesConsumed === this.buffer.byteLength
            ? Buffer.alloc(0)
            : Buffer.from(this.buffer.subarray(decoded.bytesConsumed));
      }
    } catch (err) {
      // Clear corrupted framing state so subsequent callers cannot replay a poisoned header.
      this.buffer = Buffer.alloc(0);
      throw err;
    }
    return frames;
  }

  bufferedBytes(): number {
    return this.buffer.byteLength;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

/** Encodes raw PCM audio bytes with a 12-byte binary header (zero base64 JSON overhead). */
export function encodeBinaryAudioPcmPayload(chunk: BinaryAudioPcmChunk): Buffer {
  if (!Number.isInteger(chunk.sampleRateHz) || chunk.sampleRateHz <= 0 || chunk.sampleRateHz > 768_000) {
    throw new NativeFramingError("INVALID_PCM_PAYLOAD", `Invalid PCM sampleRateHz: ${chunk.sampleRateHz}.`);
  }
  if (!Number.isInteger(chunk.channels) || chunk.channels <= 0 || chunk.channels > 32) {
    throw new NativeFramingError("INVALID_PCM_PAYLOAD", `Invalid PCM channel count: ${chunk.channels}.`);
  }
  if (chunk.bitsPerSample !== 16 && chunk.bitsPerSample !== 32) {
    throw new NativeFramingError(
      "INVALID_PCM_PAYLOAD",
      `Unsupported PCM bitsPerSample: ${chunk.bitsPerSample}.`,
    );
  }
  const effectiveFlags =
    (chunk.streamFlags >>> 0) |
    (chunk.format === "f32le" ? NativePcmStreamFlags.F32LE : NativePcmStreamFlags.PCM16LE);
  const out = Buffer.allocUnsafe(PCM_HEADER_BYTES + chunk.pcm.byteLength);
  out.writeUInt32BE(chunk.sampleRateHz, 0);
  out.writeUInt16BE(chunk.channels, 4);
  out.writeUInt16BE(chunk.bitsPerSample, 6);
  out.writeUInt32BE(effectiveFlags >>> 0, 8);
  if (chunk.pcm.byteLength > 0) {
    chunk.pcm.copy(out, PCM_HEADER_BYTES);
  }
  return out;
}

/** Decodes a `BINARY_AUDIO_PCM` frame payload into raw PCM metadata + byte buffer. */
export function decodeBinaryAudioPcmPayload(payload: Buffer): BinaryAudioPcmChunk {
  if (payload.byteLength < PCM_HEADER_BYTES) {
    throw new NativeFramingError(
      "INVALID_PCM_PAYLOAD",
      `BINARY_AUDIO_PCM payload too short (${payload.byteLength} < ${PCM_HEADER_BYTES}).`,
    );
  }
  const sampleRateHz = payload.readUInt32BE(0);
  const channels = payload.readUInt16BE(4);
  const bitsPerSample = payload.readUInt16BE(6);
  const streamFlags = payload.readUInt32BE(8);
  if (sampleRateHz === 0 || channels === 0 || (bitsPerSample !== 16 && bitsPerSample !== 32)) {
    throw new NativeFramingError(
      "INVALID_PCM_PAYLOAD",
      `Invalid BINARY_AUDIO_PCM header (rate=${sampleRateHz}, ch=${channels}, bits=${bitsPerSample}).`,
    );
  }
  const format: "pcm16le" | "f32le" =
    (streamFlags & NativePcmStreamFlags.F32LE) !== 0 || bitsPerSample === 32 ? "f32le" : "pcm16le";
  return {
    sampleRateHz,
    channels,
    bitsPerSample,
    format,
    streamFlags,
    pcm: Buffer.from(payload.subarray(PCM_HEADER_BYTES)),
  };
}

// ---------- Security Controls: Constant-Time Auth, Env Scrubbing, Path & Digest Verification ----------

/**
 * Constant-time equality comparison for session tokens and hex digests.
 * Compares SHA-256 digests with `crypto.timingSafeEqual` so inputs of differing lengths
 * never throw or short-circuit early.
 */
export function constantTimeTokenEqual(a: string | Buffer, b: string | Buffer): boolean {
  const bufA = typeof a === "string" ? Buffer.from(a, "utf8") : a;
  const bufB = typeof b === "string" ? Buffer.from(b, "utf8") : b;
  const digestA = createHash("sha256").update(bufA).digest();
  const digestB = createHash("sha256").update(bufB).digest();
  const digestsMatch = timingSafeEqual(digestA, digestB);
  const lengthsMatch = bufA.length === bufB.length;
  const rawMatch = lengthsMatch ? timingSafeEqual(bufA, bufB) : false;
  return digestsMatch && lengthsMatch && rawMatch;
}

/** Env keys stripped before spawning any native helper to prevent loader/dylib/interpreter injection. */
export const DANGEROUS_NATIVE_ENV_RE =
  /^(?:LD_.*|DYLD_.*|GLIBC_TUNABLES|GCONV_PATH|LOCPATH|HOSTALIASES|MALLOC_TRACE|NIS_PATH|RES_OPTIONS|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|PYTHON.*|PERL5OPT|RUBYOPT|BASH_ENV|ENV|ZDOTDIR|IFS|CDPATH|ASTRA_HANDS_AUTH_TOKEN)$/i;

/** Returns a cloned process environment with `LD_*`, `DYLD_*`, and loader/injection variables stripped. */
export function scrubNativeHelperEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (DANGEROUS_NATIVE_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export interface BinaryPathValidationOptions {
  platform?: NodeJS.Platform;
  checkDisk?: boolean;
  rejectSymlinks?: boolean;
  allowedRoots?: readonly string[];
}

export type BinaryPathValidationResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; reason: string };

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((segment) => segment === "..");
}

function isAbsoluteForPlatform(rawPath: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return WINDOWS_DRIVE_ABS_RE.test(rawPath);
  }
  return rawPath.startsWith("/") && isAbsolute(rawPath);
}

/**
 * Validates that a native helper binary path is strictly local, absolute, non-UNC,
 * free of traversal segments, and (when `checkDisk` is true) a non-symlink regular
 * non-world-writable file inside any configured `allowedRoots`.
 */
export function validateNativeBinaryPath(
  binaryPath: string,
  options: BinaryPathValidationOptions = {},
): BinaryPathValidationResult {
  const platform = options.platform ?? process.platform;
  const checkDisk = options.checkDisk ?? true;
  const rejectSymlinks = options.rejectSymlinks ?? true;

  const trimmed = binaryPath.trim();
  if (!trimmed) {
    return { ok: false, reason: "Native helper binary path is empty." };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, reason: "Native helper binary path contains control characters or NUL." };
  }
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    return {
      ok: false,
      reason: `Refused UNC or device path for native helper binary: "${trimmed}".`,
    };
  }
  if (!isAbsoluteForPlatform(trimmed, platform)) {
    return {
      ok: false,
      reason: `Native helper binary path must be absolute: "${trimmed}".`,
    };
  }
  if (hasTraversalSegment(trimmed)) {
    return {
      ok: false,
      reason: `Native helper binary path must not contain traversal segments: "${trimmed}".`,
    };
  }

  const normalized = platform === "win32" ? trimmed : normalize(trimmed);

  if (!checkDisk) {
    return { ok: true, resolvedPath: normalized };
  }

  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(normalized);
  } catch (error) {
    return {
      ok: false,
      reason: `Native helper binary is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (rejectSymlinks && lstat.isSymbolicLink()) {
    return {
      ok: false,
      reason: `Refused symlink native helper binary: "${normalized}".`,
    };
  }
  if (!lstat.isFile()) {
    return {
      ok: false,
      reason: `Native helper binary is not a regular file: "${normalized}".`,
    };
  }

  if (rejectSymlinks) {
    try {
      const parentStat = lstatSync(dirname(normalized));
      if (parentStat.isSymbolicLink()) {
        return {
          ok: false,
          reason: `Refused native helper binary inside symlink directory: "${dirname(normalized)}".`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Unable to inspect parent directory for native helper binary: "${normalized}".`,
      };
    }
  }

  if (platform !== "win32") {
    if ((lstat.mode & 0o002) !== 0) {
      return {
        ok: false,
        reason: `Refused world-writable native helper binary: "${normalized}".`,
      };
    }
    if ((lstat.mode & 0o111) === 0) {
      return {
        ok: false,
        reason: `Native helper binary is not marked executable: "${normalized}".`,
      };
    }
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(normalized);
  } catch {
    return {
      ok: false,
      reason: `Unable to resolve realpath for native helper binary: "${normalized}".`,
    };
  }

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    let insideAllowed = false;
    for (const root of options.allowedRoots) {
      try {
        const realRoot = realpathSync(root);
        const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
        if (realTarget === realRoot || realTarget.startsWith(prefix)) {
          insideAllowed = true;
          break;
        }
      } catch {
        // ignore missing root candidate
      }
    }
    if (!insideAllowed) {
      return {
        ok: false,
        reason: `Native helper binary "${realTarget}" is outside allowed roots.`,
      };
    }
  }

  return { ok: true, resolvedPath: realTarget };
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", () => {
      resolvePromise(hash.digest("hex"));
    });
  });
}

export type NativeSignatureVerifier = (
  binaryPath: string,
) => Promise<{ ok: boolean; signer?: string; reason?: string }>;

export interface NativeBinaryVerificationOptions extends BinaryPathValidationOptions {
  /** Optional pinned lowercase/uppercase 64-hex SHA-256 digest; fail-closed on mismatch. */
  expectedSha256?: string;
  /** Optional OS code-signature verification hook; fail-closed on false or error. */
  verifySignature?: NativeSignatureVerifier;
}

export type NativeBinaryVerificationResult =
  | { ok: true; resolvedPath: string; sha256?: string; signer?: string }
  | { ok: false; reason: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export async function verifyNativeBinary(
  binaryPath: string,
  options: NativeBinaryVerificationOptions = {},
): Promise<NativeBinaryVerificationResult> {
  const pathCheck = validateNativeBinaryPath(binaryPath, options);
  if (!pathCheck.ok) return pathCheck;

  let actualSha256: string | undefined;
  if (options.expectedSha256 !== undefined) {
    const expected = options.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(expected)) {
      return {
        ok: false,
        reason: "Pinned expectedSha256 is malformed (must be 64 hex characters).",
      };
    }
    try {
      actualSha256 = (await computeFileSha256(pathCheck.resolvedPath)).toLowerCase();
    } catch (error) {
      return {
        ok: false,
        reason: `Failed to hash native helper binary: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!constantTimeTokenEqual(actualSha256, expected)) {
      return {
        ok: false,
        reason: `Native helper SHA-256 mismatch (expected ${expected.slice(0, 12)}..., got ${actualSha256.slice(0, 12)}...).`,
      };
    }
  }

  let signer: string | undefined;
  if (options.verifySignature) {
    try {
      const sigRes = await options.verifySignature(pathCheck.resolvedPath);
      if (!sigRes.ok) {
        return {
          ok: false,
          reason: sigRes.reason || "Native helper code-signature verification failed.",
        };
      }
      signer = sigRes.signer;
    } catch (error) {
      return {
        ok: false,
        reason: `Native helper code-signature verifier threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  return {
    ok: true,
    resolvedPath: pathCheck.resolvedPath,
    ...(actualSha256 ? { sha256: actualSha256 } : {}),
    ...(signer ? { signer } : {}),
  };
}

/**
 * §3 PowerShell Base64 path-safe fallback launcher for `hands/win_hands.ps1`.
 * Never interpolates raw dynamic paths into PowerShell `'...'` strings (protecting against
 * Unicode curly quotes `\u2018`/`\u2019`, `$()`, backticks, and semicolons), and configures
 * BOM-free UTF-8 (`[System.Text.UTF8Encoding]::new($false)`) for PowerShell 5.1 stdin JSON piping.
 */
export function buildSafeWinHandsPowerShellFallbackSpec(
  scriptPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; encodedPathBase64: string; scriptSource: string } {
  const command = windowsSystemProgram("powershell.exe", env);
  const encodedPathBase64 = Buffer.from(scriptPath, "utf8").toString("base64");
  const scriptSource = [
    "$utf8NoBom = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding = $utf8NoBom",
    "[Console]::OutputEncoding = $utf8NoBom",
    `$scriptPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPathBase64}'))`,
    "& $scriptPath -Serve",
  ].join("; ");
  const encodedCommand = Buffer.from(scriptSource, "utf16le").toString("base64");
  return {
    command,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodedCommand,
    ],
    encodedPathBase64,
    scriptSource,
  };
}

// ---------- Cross-OS Helper Binary Discovery ----------

/** Locates the compiled Swift `darwin-hands` binary when built locally or bundled under `hands/`. */
export function resolveNativeDarwinHandsBinary(
  appRootOrHandsDir?: string,
  explicitPath?: string,
  checkExists: (path: string) => boolean = existsSync,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  const candidates = [
    explicitPath,
    process.env["ASTRA_NAVI_DARWIN_HANDS_BIN"],
    ...(appRootOrHandsDir
      ? [
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", ".build", "release", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", ".build", "debug", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "darwin-hands-native", ".build", "release", "darwin-hands"),
        ]
      : []),
    ...(resourcesPath
      ? [
          join(resolve(resourcesPath), "hands", "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(resourcesPath), "hands", "darwin-hands-native", "darwin-hands"),
        ]
      : []),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  return candidates.find((candidate) => checkExists(candidate)) ?? null;
}

export function resolveNativeHelperBinary(
  platform: "linux" | "win32" | "darwin",
  appRootOrHandsDir?: string,
  checkExists: (path: string) => boolean = existsSync,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  const base = resolve(appRootOrHandsDir ?? process.cwd());
  if (platform === "linux") {
    const candidates = [
      process.env["ASTRA_NAVI_LINUX_HANDS_BIN"],
      join(base, "hands", "linux-hands-native", "bin", "linux-hands"),
      join(base, "hands", "linux-hands-native", "target", "release", "linux-hands"),
      join(base, "linux-hands-native", "bin", "linux-hands"),
      join(base, "linux-hands-native", "target", "release", "linux-hands"),
      ...(resourcesPath
        ? [
            join(resolve(resourcesPath), "hands", "linux-hands-native", "bin", "linux-hands"),
            join(resolve(resourcesPath), "hands", "linux-hands-native", "target", "release", "linux-hands"),
          ]
        : []),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    return candidates.find((c) => checkExists(c)) ?? null;
  }
  if (platform === "win32") {
    const candidates = [
      process.env["ASTRA_NAVI_WIN_HANDS_BIN"],
      join(base, "hands", "win-hands-native", "win-hands.exe"),
      join(base, "hands", "win-hands-native", "bin", "win-hands.exe"),
      join(base, "hands", "win-hands-native", "bin", "Release", "net9.0", "win-x64", "publish", "win-hands.exe"),
      join(base, "win-hands-native", "win-hands.exe"),
      join(base, "win-hands-native", "bin", "win-hands.exe"),
      ...(resourcesPath
        ? [
            join(resolve(resourcesPath), "hands", "win-hands-native", "win-hands.exe"),
            join(resolve(resourcesPath), "hands", "win-hands-native", "bin", "win-hands.exe"),
            join(
              resolve(resourcesPath),
              "hands",
              "win-hands-native",
              "bin",
              "Release",
              "net9.0",
              "win-x64",
              "publish",
              "win-hands.exe",
            ),
          ]
        : []),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    return candidates.find((c) => checkExists(c)) ?? null;
  }
  return resolveNativeDarwinHandsBinary(base, undefined, checkExists, resourcesPath);
}

/** Opt-in configuration accepted by platform adapters to enable `NativeSubstrateSupervisor`. */
export interface NativeSubstrateAdapterConfig {
  enabled?: boolean;
  binaryPath?: string | null;
  expectedSha256?: string;
  verifySignature?: NativeSignatureVerifier;
  maxRestarts?: number;
  requestTimeoutMs?: number;
}

// ---------- Structured RPC Result Contracts ----------

export interface NativeHelloResult {
  ok: boolean;
  authenticated: boolean;
  backend: string;
  platform: string;
  version: string;
  protocolVersion: number;
  nonceEcho?: string;
  capabilities: string[];
}

export interface NativeCapabilitiesResult {
  platform: string;
  backend: string;
  version: string;
  protocolVersion: number;
  framing: string;
  binaryAudioPcm: boolean;
  cursorAndWindow: boolean;
  mediaState: boolean;
  [key: string]: unknown;
}

export interface NativeCursorAndWindowResult {
  cursor: {
    x: number;
    y: number;
    available: boolean;
  };
  window: {
    id?: string;
    app: string;
    title: string;
    pid?: number;
  } | null;
  focusedElement?: {
    role: string;
    name?: string;
    redacted?: boolean;
  } | null;
  titleRedacted: boolean;
  source: string;
}

export interface NativeMicActiveClient {
  pid?: number;
  app: string;
  streamName?: string;
}

export interface NativeMediaPlayerInfo {
  player: string;
  status: string;
  title?: string;
}

export interface NativeMediaStateResult {
  mediaPlaying: boolean;
  players: NativeMediaPlayerInfo[];
  micActive: boolean;
  micActiveClients: NativeMicActiveClient[];
  source: string;
}

export interface NativeSubstrateEvent {
  event: string;
  data: Record<string, unknown>;
}

export type NativeSubstrateState =
  | "idle"
  | "starting"
  | "ready"
  | "backoff"
  | "degraded"
  | "disposed";

export interface NativeSubstrateDiagnostics {
  platform: "linux" | "win32" | "darwin";
  state: NativeSubstrateState;
  binaryPath: string | null;
  verifiedSha256: string | null;
  activePid: number | null;
  restartCount: number;
  maxRestarts: number;
  backoffMs: number;
  degradedReason: string | null;
  capabilities: string[];
}

export interface NativeSubstrateProbe {
  diagnostics(): NativeSubstrateDiagnostics;
  queryMediaState(): Promise<NativeMediaStateResult | null>;
  queryCursorAndWindow(): Promise<NativeCursorAndWindowResult | null>;
  controlPlane?(): ShmemControlPlane;
  actionRing?(): ActionCommandRing;
  dispose(): void;
}

export type NativeSpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: {
    stdio: StdioOptions;
    env: NodeJS.ProcessEnv;
    windowsHide?: boolean;
  },
) => ChildProcess;

export interface NativeSubstrateSupervisorOptions {
  platform?: "linux" | "win32" | "darwin";
  binaryPath?: string | null;
  extraArgs?: readonly string[];
  expectedSha256?: string;
  verifySignature?: NativeSignatureVerifier;
  checkDisk?: boolean;
  rejectSymlinks?: boolean;
  allowedRoots?: readonly string[];
  maxFrameBytes?: number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Maximum unexpected crashes inside `restartWindowMs` before failing over to degraded fallback. */
  maxRestarts?: number;
  restartWindowMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  backoffFactor?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * How the per-session 256-bit auth token is bound:
   * - `"fd3"`: private env-free POSIX FD 3 pipe (`--auth-fd 3`, never on argv, never in env)
   * - `"env-ephemeral"`: fresh per-session `ASTRA_HANDS_AUTH_TOKEN` on the scrubbed child env only
   *   (immediately wiped by `win-hands.exe` on startup before serving; never on argv)
   * - `"hello-only"`: authenticated first `HELLO` frame over private stdin (used in custom mocks)
   * - `"auto"`: `"fd3"` on linux/darwin, `"env-ephemeral"` on win32
   */
  authChannel?: "auto" | "fd3" | "env-ephemeral" | "hello-only";
  spawnProcess?: NativeSpawnProcessFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (event: NativeSubstrateEvent) => void;
  onAudioPcm?: (chunk: BinaryAudioPcmChunk) => void;
  onTakeover?: (signal: ShmemControlPlaneSnapshot) => void;
  onDegraded?: (reason: string) => void;
  /** Optional shared `ActionCommandRing` / `ShmemControlPlane` mirrored with the native helper. */
  actionRing?: ActionCommandRing;
  /** Optional explicit `0o600` OS shared-memory file path to attach for cross-process Rust `mmap`. */
  shmFilePath?: string;
  /**
   * Automatically create/attach an owner-only `0o600` OS SHM file and call `shm_attach`
   * when a native helper advertises `"shm_attach"` capability (default `true`).
   */
  autoAttachOsShm?: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPong {
  expected: string;
  sentAt: number;
  resolve: (value: { ok: boolean; latencyMs: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPcm {
  resolve: (chunk: BinaryAudioPcmChunk) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/**
 * Persistent cross-OS native helper supervisor (`O-2b`).
 *
 * Manages a single authenticated persistent stdio process speaking the `ANHF` v1 length-prefixed
 * binary framing protocol across Linux (Rust), Windows (C# NativeAOT), and macOS (Swift):
 * - Never puts auth tokens on CLI argv (uses private env-free FD 3 on POSIX + constant-time `HELLO`).
 * - Scrubs `LD_*` / `DYLD_*` / loader variables before spawning.
 * - Verifies absolute binary path, rejects symlinks/UNC paths, and enforces pinned SHA-256 / signature hooks.
 * - Enforces exponential crash backoff + max restart budget so broken helpers degrade cleanly
 *   to existing §3 platform adapters without runaway restart storms.
 */
export class NativeSubstrateSupervisor {
  readonly platform: "linux" | "win32" | "darwin";
  private readonly binaryPath: string | null;
  private readonly extraArgs: readonly string[];
  private readonly expectedSha256?: string;
  private readonly verifySignature?: NativeSignatureVerifier;
  private readonly checkDisk: boolean;
  private readonly rejectSymlinks: boolean;
  private readonly allowedRoots?: readonly string[];
  private readonly maxFrameBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffFactor: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly authChannel: "auto" | "fd3" | "env-ephemeral" | "hello-only";
  private readonly spawnProcess: NativeSpawnProcessFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly onEvent?: (event: NativeSubstrateEvent) => void;
  private readonly onAudioPcm?: (chunk: BinaryAudioPcmChunk) => void;
  private readonly onTakeover?: (signal: ShmemControlPlaneSnapshot) => void;
  private readonly onDegraded?: (reason: string) => void;
  private readonly shmRing: ActionCommandRing;
  private readonly configuredShmFilePath?: string;
  private readonly autoAttachOsShm: boolean;

  private currentState: NativeSubstrateState = "idle";
  private child: ChildProcess | null = null;
  private decoder: NativeFrameDecoder;
  private startPromise: Promise<NativeHelloResult> | null = null;
  private verifiedSha256: string | null = null;
  private capabilitiesList: string[] = [];
  private degradedReason: string | null = null;
  private crashTimestamps: number[] = [];
  private lastBackoffMs = 0;
  private nextAllowedStartAt = 0;
  private rpcSeq = 0;
  private pingSeq = 0;

  private helloWaiter: {
    nonce: string;
    resolve: (res: NativeHelloResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingPongs: PendingPong[] = [];
  private readonly pendingPcmWaiters: PendingPcm[] = [];

  constructor(options: NativeSubstrateSupervisorOptions = {}) {
    this.platform =
      options.platform ??
      (process.platform === "win32"
        ? "win32"
        : process.platform === "darwin"
          ? "darwin"
          : "linux");
    this.binaryPath = options.binaryPath ?? null;
    this.extraArgs = options.extraArgs ?? [];
    this.expectedSha256 = options.expectedSha256;
    this.verifySignature = options.verifySignature;
    this.checkDisk = options.checkDisk ?? true;
    this.rejectSymlinks = options.rejectSymlinks ?? true;
    this.allowedRoots = options.allowedRoots;
    this.maxFrameBytes = Math.min(
      MAX_FRAME_BYTES,
      Math.max(1024, Math.trunc(options.maxFrameBytes ?? MAX_FRAME_BYTES)),
    );
    this.requestTimeoutMs = Math.max(50, Math.trunc(options.requestTimeoutMs ?? 8_000));
    this.handshakeTimeoutMs = Math.max(50, Math.trunc(options.handshakeTimeoutMs ?? 5_000));
    this.maxRestarts = Math.max(1, Math.trunc(options.maxRestarts ?? 4));
    this.restartWindowMs = Math.max(1_000, Math.trunc(options.restartWindowMs ?? 60_000));
    this.initialBackoffMs = Math.max(0, Math.trunc(options.initialBackoffMs ?? 150));
    this.maxBackoffMs = Math.max(this.initialBackoffMs, Math.trunc(options.maxBackoffMs ?? 5_000));
    this.backoffFactor = Math.max(1, options.backoffFactor ?? 2);
    this.baseEnv = options.env ?? process.env;
    this.authChannel = options.authChannel ?? "auto";
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, opts) =>
        spawn(command, [...args], {
          stdio: opts.stdio,
          env: opts.env,
          windowsHide: opts.windowsHide ?? true,
        }));
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onAudioPcm = options.onAudioPcm;
    this.onTakeover = options.onTakeover;
    this.onDegraded = options.onDegraded;
    this.shmRing = options.actionRing ?? new ActionCommandRing();
    this.configuredShmFilePath = options.shmFilePath;
    this.autoAttachOsShm = options.autoAttachOsShm !== false;
    if (this.configuredShmFilePath) {
      this.shmRing.attachOsShmemFile(this.configuredShmFilePath, { unlinkOnClose: false });
    }
    this.decoder = new NativeFrameDecoder(this.maxFrameBytes);
  }

  /** Returns the lock-free `64-byte` `ShmemControlPlane` (`ANHF v2`) bound to this supervisor. */
  controlPlane(): ShmemControlPlane {
    return this.shmRing.controlPlane;
  }

  /** Returns the 64-slot lock-free binary `ActionCommandRing` (`ANHF v2`) bound to this supervisor. */
  actionRing(): ActionCommandRing {
    return this.shmRing;
  }

  /**
   * Ensures the supervisor's `ActionCommandRing` / `ShmemControlPlane` is attached to a real
   * owner-only `0o600` OS shared-memory file for live cross-process Rust `mmap` synchronization.
   */
  ensureOsShmFile(filePath?: string): string {
    const existing = this.shmRing.controlPlane.shmFilePath();
    if (existing && (!filePath || filePath === existing)) {
      return existing;
    }
    const target = filePath ?? this.configuredShmFilePath;
    return this.shmRing.ensureOsShmemAttached({
      ...(target ? { filePath: target, unlinkOnClose: false } : { unlinkOnClose: true }),
      env: this.baseEnv,
    });
  }

  /** Returns the currently attached OS shared-memory file path, if any. */
  shmFilePath(): string | null {
    return this.shmRing.controlPlane.shmFilePath();
  }

  state(): NativeSubstrateState {
    return this.currentState;
  }

  diagnostics(): NativeSubstrateDiagnostics {
    return {
      platform: this.platform,
      state: this.currentState,
      binaryPath: this.binaryPath,
      verifiedSha256: this.verifiedSha256,
      activePid: this.child && !this.child.killed && this.child.exitCode === null ? (this.child.pid ?? null) : null,
      restartCount: this.pruneCrashTimestamps().length,
      maxRestarts: this.maxRestarts,
      backoffMs: this.lastBackoffMs,
      degradedReason: this.degradedReason,
      capabilities: [...this.capabilitiesList],
    };
  }

  private pruneCrashTimestamps(): number[] {
    const cutoff = this.now() - this.restartWindowMs;
    this.crashTimestamps = this.crashTimestamps.filter((ts) => ts >= cutoff);
    return this.crashTimestamps;
  }

  private markDegraded(reason: string): void {
    if (this.currentState === "disposed") return;
    this.currentState = "degraded";
    this.degradedReason = reason;
    this.onDegraded?.(reason);
  }

  private recordUnexpectedCrash(reason: string): void {
    if (this.currentState === "disposed" || this.currentState === "degraded") return;
    const recent = this.pruneCrashTimestamps();
    recent.push(this.now());
    const crashes = recent.length;
    if (crashes >= this.maxRestarts) {
      this.markDegraded(
        `Native helper exceeded max restart budget (${crashes}/${this.maxRestarts}): ${reason}`,
      );
      return;
    }
    const backoff = Math.min(
      this.maxBackoffMs,
      Math.round(this.initialBackoffMs * Math.pow(this.backoffFactor, Math.max(0, crashes - 1))),
    );
    this.lastBackoffMs = backoff;
    this.nextAllowedStartAt = this.now() + backoff;
    this.currentState = "backoff";
  }

  private failAllPending(reason: string): void {
    const err = new Error(reason);
    if (this.helloWaiter) {
      const hw = this.helloWaiter;
      this.helloWaiter = null;
      clearTimeout(hw.timer);
      hw.reject(err);
    }
    for (const [id, entry] of this.pendingRpc.entries()) {
      this.pendingRpc.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    while (this.pendingPongs.length > 0) {
      const pong = this.pendingPongs.shift();
      if (!pong) continue;
      clearTimeout(pong.timer);
      pong.reject(err);
    }
    while (this.pendingPcmWaiters.length > 0) {
      const waiter = this.pendingPcmWaiters.shift();
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private sendFrame(proc: ChildProcess, frame: NativeFrame): Promise<void> {
    const encoded = encodeNativeFrame(frame, this.maxFrameBytes);
    return new Promise<void>((resolvePromise, rejectPromise) => {
      if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
        rejectPromise(new Error("Native helper stdin is closed."));
        return;
      }
      proc.stdin.write(encoded, (err) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    });
  }

  private handleIncomingFrame(frame: DecodedNativeFrame): void {
    if (frame.type === NativeFrameType.HELLO) {
      const hw = this.helloWaiter;
      if (!hw) return;
      this.helloWaiter = null;
      clearTimeout(hw.timer);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
      } catch {
        hw.reject(new Error("Malformed JSON in native helper HELLO reply."));
        return;
      }
      if (parsed["ok"] !== true || parsed["authenticated"] !== true) {
        hw.reject(
          new Error(
            typeof parsed["error"] === "string"
              ? parsed["error"]
              : "Native helper rejected HELLO authentication.",
          ),
        );
        return;
      }
      const nonceEcho = typeof parsed["nonceEcho"] === "string" ? parsed["nonceEcho"] : undefined;
      if (nonceEcho !== undefined && !constantTimeTokenEqual(nonceEcho, hw.nonce)) {
        hw.reject(new Error("Native helper HELLO nonce verification failed."));
        return;
      }
      const caps = Array.isArray(parsed["capabilities"])
        ? parsed["capabilities"].filter((c): c is string => typeof c === "string")
        : [];
      this.capabilitiesList = caps;
      hw.resolve({
        ok: true,
        authenticated: true,
        backend: typeof parsed["backend"] === "string" ? parsed["backend"] : "native",
        platform: typeof parsed["platform"] === "string" ? parsed["platform"] : this.platform,
        version: typeof parsed["version"] === "string" ? parsed["version"] : "1.0.0",
        protocolVersion:
          typeof parsed["protocolVersion"] === "number"
            ? parsed["protocolVersion"]
            : NATIVE_PROTOCOL_VERSION,
        ...(nonceEcho ? { nonceEcho } : {}),
        capabilities: caps,
      });
      return;
    }

    if (frame.type === NativeFrameType.JSON_RPC_RES) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof parsed["id"] === "string" ? parsed["id"] : String(parsed["id"] ?? "");
      const waiter = this.pendingRpc.get(id);
      if (!waiter) return;
      this.pendingRpc.delete(id);
      clearTimeout(waiter.timer);
      if (parsed["ok"] === true) {
        waiter.resolve(parsed["result"]);
      } else {
        waiter.reject(
          new Error(
            typeof parsed["error"] === "string" ? parsed["error"] : "Native helper RPC error.",
          ),
        );
      }
      return;
    }

    if (frame.type === NativeFrameType.PONG) {
      const payloadStr = frame.payload.toString("utf8");
      const idx = this.pendingPongs.findIndex((p) => p.expected === payloadStr);
      const entry = idx >= 0 ? this.pendingPongs.splice(idx, 1)[0] : this.pendingPongs.shift();
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.resolve({ ok: true, latencyMs: Math.max(0, this.now() - entry.sentAt) });
      return;
    }

    if (frame.type === NativeFrameType.BINARY_AUDIO_PCM) {
      let chunk: BinaryAudioPcmChunk;
      try {
        chunk = decodeBinaryAudioPcmPayload(frame.payload);
      } catch {
        return;
      }
      const waiter = this.pendingPcmWaiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(chunk);
      }
      this.onAudioPcm?.(chunk);
      return;
    }

    if (frame.type === NativeFrameType.EVENT) {
      try {
        const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        const eventName = typeof parsed["event"] === "string" ? parsed["event"] : "event";
        const data =
          typeof parsed["data"] === "object" && parsed["data"] !== null
            ? (parsed["data"] as Record<string, unknown>)
            : parsed;
        this.onEvent?.({ event: eventName, data });
      } catch {
        // ignore malformed unsolicited event
      }
      return;
    }

    if (frame.type === NativeFrameType.SHMEM_CONTROL || frame.type === NativeFrameType.TAKEOVER_SIGNAL) {
      if (frame.payload.byteLength >= SHMEM_CONTROL_PLANE_BYTES) {
        try {
          const remote = ShmemControlPlane.fromBytes(frame.payload.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
          const snap = remote.snapshot();
          this.shmRing.controlPlane.applyRemoteSnapshot(snap);
          if (
            frame.type === NativeFrameType.TAKEOVER_SIGNAL ||
            (snap.safetyFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0
          ) {
            this.onTakeover?.(this.shmRing.controlPlane.snapshot());
          }
          this.onEvent?.({
            event:
              frame.type === NativeFrameType.TAKEOVER_SIGNAL ? "physical_takeover" : "shmem_control",
            data: {
              controlEpoch: snap.controlEpoch.toString(),
              safetyFlags: snap.safetyFlags,
              leaseState: snap.leaseState,
              leaseTargetPid: snap.leaseTargetPid,
              activeCaptureFps: snap.activeCaptureFps,
              takeoverTier: snap.takeoverTier,
            },
          });
        } catch {
          // ignore malformed control plane packet fail-closed
        }
      }
      return;
    }

    if (frame.type === NativeFrameType.ERROR) {
      let msg = "Native helper returned framing error.";
      let code = "ERROR";
      try {
        const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        if (typeof parsed["code"] === "string") code = parsed["code"];
        if (typeof parsed["message"] === "string") msg = `${code}: ${parsed["message"]}`;
      } catch {
        const text = frame.payload.toString("utf8").trim();
        if (text) msg = text;
      }
      if (code === "AUTH_FAILED") {
        this.markDegraded(msg);
      }
      if (this.helloWaiter) {
        const hw = this.helloWaiter;
        this.helloWaiter = null;
        clearTimeout(hw.timer);
        hw.reject(new Error(msg));
        return;
      }
      this.failAllPending(msg);
    }
  }

  /**
   * Verifies the binary, starts the persistent helper in `serve` mode, and completes
   * the per-session constant-time `HELLO` authentication handshake.
   */
  async start(): Promise<NativeHelloResult> {
    if (this.currentState === "disposed") {
      throw new Error("NativeSubstrateSupervisor has been disposed.");
    }
    if (this.currentState === "degraded") {
      throw new Error(this.degradedReason ?? "Native helper is degraded.");
    }
    if (
      this.currentState === "ready" &&
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null
    ) {
      return {
        ok: true,
        authenticated: true,
        backend: `${this.platform}-hands-native`,
        platform: this.platform,
        version: "1.0.0",
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        capabilities: [...this.capabilitiesList],
      };
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<NativeHelloResult> {
    if (!this.binaryPath) {
      this.markDegraded("Native helper binary path is not configured.");
      throw new Error(this.degradedReason ?? "Native helper binary missing.");
    }

    // Wait out crash backoff delay before attempting respawn.
    const waitMs = this.nextAllowedStartAt - this.now();
    if (waitMs > 0) {
      await this.sleep(waitMs);
      if (this.currentState === "disposed") {
        throw new Error("NativeSubstrateSupervisor disposed during backoff.");
      }
      if (this.currentState === "degraded") {
        throw new Error(this.degradedReason ?? "Native helper degraded during backoff.");
      }
    }

    const verification = await verifyNativeBinary(this.binaryPath, {
      platform: this.platform,
      checkDisk: this.checkDisk,
      rejectSymlinks: this.rejectSymlinks,
      allowedRoots: this.allowedRoots,
      expectedSha256: this.expectedSha256,
      verifySignature: this.verifySignature,
    });
    if (!verification.ok) {
      this.markDegraded(verification.reason);
      throw new Error(verification.reason);
    }
    this.verifiedSha256 = verification.sha256 ?? null;

    this.currentState = "starting";
    const resolvedAuthChannel: "fd3" | "env-ephemeral" | "hello-only" =
      this.authChannel === "auto"
        ? this.platform === "win32"
          ? "env-ephemeral"
          : "fd3"
        : this.authChannel;
    const useFd3 = resolvedAuthChannel === "fd3";

    // 256-bit random per-session token — NEVER passed on CLI argv!
    const sessionToken = randomBytes(32).toString("hex");
    const nonce = randomBytes(16).toString("hex");

    const args = useFd3
      ? ["serve", "--auth-fd", "3", ...this.extraArgs]
      : ["serve", ...this.extraArgs];
    const stdio: StdioOptions = useFd3
      ? ["pipe", "pipe", "pipe", "pipe"]
      : ["pipe", "pipe", "pipe"];
    const scrubbedEnv = scrubNativeHelperEnv(this.baseEnv);
    if (resolvedAuthChannel === "env-ephemeral") {
      // Windows lacks POSIX FD 3 inheritance; `win-hands.exe serve` reads and immediately wipes
      // `ASTRA_HANDS_AUTH_TOKEN` from its process environment before serving or spawning probes.
      scrubbedEnv["ASTRA_HANDS_AUTH_TOKEN"] = sessionToken;
    }

    const proc = this.spawnProcess(verification.resolvedPath, args, {
      stdio,
      env: scrubbedEnv,
      windowsHide: true,
    });
    this.child = proc;
    this.decoder.reset();

    const stderrTail: string[] = [];
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderrTail.length < 8) stderrTail.push(chunk.slice(0, 400));
    });

    let terminated = false;
    const onTermination = (reason: string): void => {
      if (terminated) return;
      terminated = true;
      if (this.child === proc) {
        this.child = null;
      }
      this.failAllPending(reason);
      if (this.currentState !== "disposed" && this.currentState !== "degraded") {
        this.recordUnexpectedCrash(reason);
      }
    };

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      try {
        const frames = this.decoder.push(buf);
        for (const frame of frames) {
          this.handleIncomingFrame(frame);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        proc.kill("SIGTERM");
        onTermination(`Framing violation from native helper: ${msg}`);
      }
    });

    proc.on("error", (err) => {
      onTermination(err.message || "Native helper spawn error.");
    });
    proc.on("exit", (code, signal) => {
      const detail = stderrTail.join("").trim();
      onTermination(
        detail ||
          `Native helper exited unexpectedly (${signal ?? `code ${code ?? "unknown"}`}).`,
      );
    });

    // Deliver expected 256-bit token over private env-free FD 3 and immediately close FD 3.
    if (useFd3) {
      const fd3 = proc.stdio[3] as Writable | null | undefined;
      if (fd3 && typeof fd3.write === "function") {
        fd3.on("error", () => undefined);
        fd3.end(`${sessionToken}\n`, "utf8");
      }
    }

    const helloPromise = new Promise<NativeHelloResult>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.helloWaiter?.nonce === nonce) {
          this.helloWaiter = null;
        }
        proc.kill("SIGTERM");
        onTermination("Native helper HELLO handshake timed out.");
        rejectPromise(new Error("Native helper HELLO handshake timed out."));
      }, this.handshakeTimeoutMs);
      this.helloWaiter = {
        nonce,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      };
    });

    const helloPayload = Buffer.from(
      JSON.stringify({
        token: sessionToken,
        nonce,
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        client: "astra-navi-supervisor",
      }),
      "utf8",
    );

    try {
      await this.sendFrame(proc, {
        type: NativeFrameType.HELLO,
        flags: NativeFrameFlags.NONE,
        payload: helloPayload,
      });
      const result = await helloPromise;
      if (this.state() === "disposed") {
        proc.kill("SIGTERM");
        throw new Error("NativeSubstrateSupervisor disposed during handshake.");
      }
      this.currentState = "ready";
      if (this.autoAttachOsShm && result.capabilities.includes("shm_attach")) {
        try {
          const shmPath = this.ensureOsShmFile();
          await this.call("shm_attach", { path: shmPath }, Math.min(this.requestTimeoutMs, 2_500));
        } catch {
          // Graceful fallback when running against minimal mock helpers without real OS mmap.
        }
      }
      return result;
    } catch (err) {
      if (this.child === proc) {
        this.child = null;
      }
      if (!proc.killed && proc.exitCode === null) {
        proc.kill("SIGTERM");
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("AUTH_FAILED")) {
        this.markDegraded(msg);
      } else {
        onTermination(msg);
      }
      throw err;
    }
  }

  private async ensureReadyChild(): Promise<ChildProcess> {
    if (
      this.currentState !== "ready" ||
      !this.child ||
      this.child.killed ||
      this.child.exitCode !== null
    ) {
      await this.start();
    }
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      throw new Error("Native helper process is unavailable.");
    }
    return this.child;
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    const proc = await this.ensureReadyChild();
    const id = `ns-${++this.rpcSeq}`;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), "utf8");

    const responsePromise = new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        proc.kill("SIGTERM");
        if (this.child === proc) this.child = null;
        rejectPromise(new Error(`Native helper RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pendingRpc.set(id, {
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
    });

    try {
      await this.sendFrame(proc, {
        type: NativeFrameType.JSON_RPC_REQ,
        flags: NativeFrameFlags.NONE,
        payload,
      });
    } catch (err) {
      const waiter = this.pendingRpc.get(id);
      if (waiter) {
        this.pendingRpc.delete(id);
        clearTimeout(waiter.timer);
      }
      throw err;
    }

    return responsePromise;
  }

  async ping(timeoutMs: number = this.requestTimeoutMs): Promise<{ ok: boolean; latencyMs: number }> {
    const proc = await this.ensureReadyChild();
    const token = `ping-${++this.pingSeq}-${this.now()}`;
    const sentAt = this.now();

    const pongPromise = new Promise<{ ok: boolean; latencyMs: number }>((resolvePromise, rejectPromise) => {
      const entry: PendingPong = {
        expected: token,
        sentAt,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const idx = this.pendingPongs.indexOf(entry);
          if (idx >= 0) this.pendingPongs.splice(idx, 1);
          rejectPromise(new Error(`Native helper PING timed out after ${timeoutMs}ms.`));
        }, timeoutMs),
      };
      this.pendingPongs.push(entry);
    });

    await this.sendFrame(proc, {
      type: NativeFrameType.PING,
      flags: NativeFrameFlags.NONE,
      payload: Buffer.from(token, "utf8"),
    });

    return pongPromise;
  }

  async capabilities(): Promise<NativeCapabilitiesResult> {
    return this.call<NativeCapabilitiesResult>("capabilities", {});
  }

  async queryCursorAndWindow(): Promise<NativeCursorAndWindowResult> {
    return this.call<NativeCursorAndWindowResult>("cursor_and_window", {});
  }

  async queryMediaState(params: { excludePids?: number[] } = {}): Promise<NativeMediaStateResult> {
    return this.call<NativeMediaStateResult>("media_state", params);
  }

  /**
   * Requests a raw `BINARY_AUDIO_PCM` frame (zero base64 JSON!) from the native helper.
   * Supports both live capture probes and deterministic test-tone framing probes (`testToneFrames`).
   */
  async requestAudioPcmChunk(
    params: { source?: "loopback" | "mic"; durationMs?: number; testToneFrames?: number } = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<BinaryAudioPcmChunk | null> {
    await this.ensureReadyChild();
    let entry: PendingPcm | null = null;
    const pcmPromise = new Promise<BinaryAudioPcmChunk | null>((resolvePromise) => {
      entry = {
        resolve: (chunk) => resolvePromise(chunk),
        reject: () => resolvePromise(null),
        timer: setTimeout(() => {
          if (entry) {
            const idx = this.pendingPcmWaiters.indexOf(entry);
            if (idx >= 0) this.pendingPcmWaiters.splice(idx, 1);
          }
          resolvePromise(null);
        }, timeoutMs),
      };
      this.pendingPcmWaiters.push(entry);
    });

    const cleanupWaiter = (): void => {
      if (!entry) return;
      const idx = this.pendingPcmWaiters.indexOf(entry);
      if (idx >= 0) {
        this.pendingPcmWaiters.splice(idx, 1);
        clearTimeout(entry.timer);
      }
    };

    try {
      const ack = await this.call<{ streamed?: boolean }>("audio_pcm_probe", params, timeoutMs);
      if (!ack || ack.streamed !== true) {
        cleanupWaiter();
        return null;
      }
      return await pcmPromise;
    } catch (err) {
      cleanupWaiter();
      throw err;
    }
  }

  /**
   * Graceful §3 fallback wrapper: attempts `nativeOp` via the persistent binary-framed helper,
   * and cleanly degrades to `fallbackOp` whenever the binary is missing, fails SHA-256/signature
   * verification, fails auth, or crashes past the backoff/restart budget.
   */
  async withFallback<T>(
    nativeOp: (supervisor: NativeSubstrateSupervisor) => Promise<T>,
    fallbackOp: (reason: string) => Promise<T>,
  ): Promise<{ value: T; source: "native" | "fallback"; fallbackReason?: string }> {
    if (this.currentState === "disposed") {
      const reason = "Native helper supervisor is disposed.";
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
    if (!this.binaryPath || this.currentState === "degraded") {
      const reason = this.degradedReason ?? "Native helper binary is unavailable.";
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
    try {
      const value = await nativeOp(this);
      return { value, source: "native" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { value: await fallbackOp(reason), source: "fallback", fallbackReason: reason };
    }
  }

  /**
   * Pushes the current `64-byte` `ShmemControlPlane` (`ANHF v2`) frame over the persistent pipe
   * so the native helper atomically mirrors `control_epoch`, `safety_flags`, and lease bounds.
   */
  async pushShmemControlPlane(): Promise<void> {
    this.shmRing.controlPlane.syncFromOsFile();
    this.shmRing.controlPlane.syncToOsFile();
    const proc = await this.ensureReadyChild();
    await this.sendFrame(proc, {
      version: NATIVE_PROTOCOL_VERSION_V2,
      type: NativeFrameType.SHMEM_CONTROL,
      flags: NativeFrameFlags.NONE,
      payload: this.shmRing.controlPlane.toBytes(),
    });
  }

  /**
   * Queries native zero-copy compositor capture & dual-tier physical takeover status
   * (`shm_status` / `zero_copy_capture_status` RPC on `ANHF v2`-capable helpers).
   */
  async queryZeroCopyStatus(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("shm_status", {});
  }

  /** Cleanly terminates the persistent helper process and cancels all pending requests/timers. */
  dispose(): void {
    this.currentState = "disposed";
    this.failAllPending("NativeSubstrateSupervisor disposed.");
    const proc = this.child;
    this.child = null;
    this.decoder.reset();
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore broken pipe on shutdown
      }
      proc.kill("SIGTERM");
    }
    this.shmRing.closeOsShmemFile();
  }

  /**
   * Gracefully shuts down the persistent helper process and waits for it to exit
   * (escalating to `SIGKILL` only if it ignores `SIGTERM` past `timeoutMs`).
   */
  async shutdown(timeoutMs = 1_500): Promise<void> {
    const proc = this.child;
    if (
      this.currentState === "ready" &&
      proc &&
      !proc.killed &&
      proc.exitCode === null
    ) {
      await this.call("shutdown", {}, Math.min(timeoutMs, 1_000)).catch(() => undefined);
    }
    const waitExit =
      proc && proc.exitCode === null
        ? new Promise<void>((resolvePromise) => {
            let done = false;
            const finish = (): void => {
              if (done) return;
              done = true;
              clearTimeout(killTimer);
              resolvePromise();
            };
            const killTimer = setTimeout(() => {
              if (proc.exitCode === null) {
                try {
                  proc.kill("SIGKILL");
                } catch {
                  // process already gone
                }
              }
              finish();
            }, Math.max(100, timeoutMs));
            proc.once("close", finish);
            proc.once("exit", finish);
          })
        : Promise.resolve();
    this.dispose();
    await waitExit;
  }
}


// ---------- ANHF v2: Lock-Free 64-Byte ShmemControlPlane & 64-Slot ActionCommandRing ----------

/** Exact size of one cache-line-aligned `ShmemControlPlane` header (64 bytes). */
export const SHMEM_CONTROL_PLANE_BYTES = 64 as const;
/** Protocol version encoded in `ShmemControlPlane.version` (`ANHF v2`). */
export const SHMEM_CONTROL_PLANE_VERSION = 2 as const;
/** Number of binary command slots in the lock-free `ActionCommandRing`. */
export const ACTION_RING_SLOTS = 64 as const;
/** Exact byte size of one `ActionCommandSlot` (64 bytes, 1 cache line). */
export const ACTION_SLOT_BYTES = 64 as const;
/** Byte offset of slot 0 inside the unified shared-memory region. */
export const ACTION_RING_OFFSET = SHMEM_CONTROL_PLANE_BYTES;
/** Total byte size of the unified SHM control plane + 64-slot command ring (`4,160` bytes). */
export const SHMEM_REGION_BYTES = SHMEM_CONTROL_PLANE_BYTES + ACTION_RING_SLOTS * ACTION_SLOT_BYTES;
/** Fixed-point coordinate scale (`[0.0, 1.0]` -> `[0, 1_000_000]`) eliminating wire NaN/Inf. */
export const ACTION_COORD_FP_SCALE = 1_000_000 as const;
/** Maximum valid compositor capture frame rate encoded in `active_capture_fps`. */
export const MAX_CAPTURE_FPS = 240 as const;

/** Atomic bitmask values stored in `ShmemControlPlane.safety_flags` (offset 16, u32). */
export const ShmemSafetyFlags = {
  NONE: 0,
  TAKEOVER_ABORT: 1 << 0,
  ANTICHEAT_HID_LOCKED: 1 << 1,
  MODAL_GUARD_PAUSE: 1 << 2,
  VOICE_PAUSE: 1 << 3,
} as const;

export const ALL_SHMEM_SAFETY_FLAGS =
  ShmemSafetyFlags.TAKEOVER_ABORT |
  ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
  ShmemSafetyFlags.MODAL_GUARD_PAUSE |
  ShmemSafetyFlags.VOICE_PAUSE;

/** Atomic state machine values stored in `ShmemControlPlane.lease_state` (offset 20, u32). */
export const ShmemLeaseState = {
  NONE: 0,
  ACTIVE_DESKTOP: 1,
  ACTIVE_GAME_REFLEX: 2,
  PAUSED_VOICE: 3,
  REVOKED_TAKEOVER: 4,
  LOCKED_ANTICHEAT: 5,
} as const;

export type ShmemLeaseStateCode = (typeof ShmemLeaseState)[keyof typeof ShmemLeaseState];

/** Atomic physical-takeover source tier stored in `ShmemControlPlane.takeover_tier` (offset 48, u32). */
export const ShmemTakeoverTier = {
  NONE: 0,
  WAYLAND_CURSOR_DIVERGENCE: 1,
  LINUX_EVDEV_FASTPATH: 2,
  WIN_WM_INPUT_RAW: 3,
  MACOS_CGEVENTTAP: 4,
  X11_XI2: 5,
} as const;

export type ShmemTakeoverTierCode = (typeof ShmemTakeoverTier)[keyof typeof ShmemTakeoverTier];

/** Diagnostic/capability flags stored in `ShmemControlPlane.reserved_flags` (offset 52, u32). */
export const ShmemCapabilityBits = {
  NONE: 0,
  CAPTURE_ACTIVE: 1 << 0,
  HID_READY: 1 << 1,
  EVDEV_OPT_IN: 1 << 2,
  DMABUF_ZERO_COPY: 1 << 3,
} as const;

/** Binary command opcodes stored in `ActionCommandSlot.opcode` (offset 28, u16). */
export const ActionCommandOpcode = {
  POINTER_MOVE: 1,
  POINTER_CLICK: 2,
  KEY_TAP: 3,
  KEY_HOLD: 4,
  KEY_RELEASE: 5,
  SCROLL: 6,
  RELEASE_ALL: 7,
} as const;

export type ActionCommandOpcodeCode =
  (typeof ActionCommandOpcode)[keyof typeof ActionCommandOpcode];

const VALID_ACTION_OPCODES = new Set<number>(Object.values(ActionCommandOpcode));

/** Bitmask flags stored in `ActionCommandSlot.flags` (offset 30, u16). */
export const ActionCommandFlags = {
  NONE: 0,
  REQUIRE_ROI_MATCH: 1 << 0,
  ALLOW_GAME_REFLEX: 1 << 1,
  REHEARSE: 1 << 2,
} as const;

/** Atomic status values stored in `ActionCommandSlot.status` (offset 52, u32). */
export const ActionCommandStatus = {
  EMPTY: 0,
  QUEUED: 1,
  COMMITTED: 2,
  ABORTED_EPOCH: 3,
  ABORTED_SAFETY: 4,
  ABORTED_ROI_MISMATCH: 5,
  ABORTED_MODAL: 6,
  ABORTED_ANTICHEAT: 7,
  ABORTED_BOUNDS: 8,
} as const;

export type ActionCommandStatusCode =
  (typeof ActionCommandStatus)[keyof typeof ActionCommandStatus];

export interface ShmemControlPlaneSnapshot {
  readonly magic: string;
  readonly version: number;
  readonly controlEpoch: bigint;
  readonly safetyFlags: number;
  readonly leaseState: ShmemLeaseStateCode;
  readonly leaseTargetPid: number;
  readonly activeCaptureFps: number;
  readonly lastTakeoverNs: bigint;
  readonly ringHead: number;
  readonly ringTail: number;
  readonly takeoverTier: ShmemTakeoverTierCode;
  readonly capabilityBits: number;
  readonly lastRoiHash: bigint;
}

export interface ActionCommandInput {
  readonly epoch?: bigint;
  readonly expectedRoiHash?: bigint;
  readonly opcode: ActionCommandOpcodeCode;
  readonly flags?: number;
  /** Normalized `[0.0, 1.0]` X coordinate (default `0`). */
  readonly xNorm?: number;
  /** Normalized `[0.0, 1.0]` Y coordinate (default `0`). */
  readonly yNorm?: number;
  /** Pointer button (`1=left, 2=right, 3=middle`) or OS keycode. */
  readonly buttonOrKeycode?: number;
  /** Clicks (`0..3`), scroll notches (`-20..20`), or repeat/hold duration (`0..5000`). */
  readonly aux?: number;
  /** Target window PID (`0` = any leased PID). */
  readonly targetPid?: number;
  readonly enqueuedNs?: bigint;
}

export interface DecodedActionCommand {
  readonly slotIndex: number;
  readonly seq: number;
  readonly epoch: bigint;
  readonly expectedRoiHash: bigint;
  readonly enqueuedNs: bigint;
  readonly opcode: ActionCommandOpcodeCode;
  readonly flags: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly xNormFp: number;
  readonly yNormFp: number;
  readonly buttonOrKeycode: number;
  readonly aux: number;
  readonly targetPid: number;
  readonly status: ActionCommandStatusCode;
  readonly completedNs: bigint;
}

export interface ActionEnqueueResult {
  readonly ok: boolean;
  readonly slotIndex?: number;
  readonly seq?: number;
  readonly epoch?: bigint;
  readonly reason?: string;
}

export interface ActionCommitReceipt {
  readonly committed: boolean;
  readonly status: ActionCommandStatusCode;
  readonly slotIndex: number;
  readonly seq: number;
  readonly cmdEpoch: bigint;
  readonly liveEpoch: bigint;
  readonly safetyFlags: number;
  readonly latencyNs: bigint;
  readonly reason?: string;
}

export interface ActionPreCommitHooks {
  /** Synchronous pre-commit modal guard (UAC/password/banking/CJK dialog check). */
  readonly checkModal?: () => { blocked: boolean; reason?: string };
  /** Optional live ROI hash override (defaults to `controlPlane.lastRoiHash()`). */
  readonly liveRoiHash?: () => bigint;
  /** Optional high-resolution monotonic clock in nanoseconds. */
  readonly nowNs?: () => bigint;
}

export class ShmemValidationError extends Error {
  readonly code:
    | "INVALID_BUFFER_SIZE"
    | "BAD_MAGIC"
    | "UNSUPPORTED_VERSION"
    | "INVALID_OFFSET"
    | "INVALID_VALUE"
    | "INVALID_PATH";

  constructor(code: ShmemValidationError["code"], message: string) {
    super(message);
    this.name = "ShmemValidationError";
    this.code = code;
  }
}

function defaultNowNs(): bigint {
  return process.hrtime.bigint();
}

function assertValidUint32(value: number, label: string, max = 0xffff_ffff): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ShmemValidationError("INVALID_VALUE", `${label} must be an integer in [0, ${max}].`);
  }
  return value >>> 0;
}

function assertValidCoordNorm(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new ShmemValidationError(
      "INVALID_VALUE",
      `${label} must be a finite normalized coordinate in [0.0, 1.0].`,
    );
  }
  return Math.round(value * ACTION_COORD_FP_SCALE);
}

/**
 * Deterministic 64-bit FNV-1a hash of a pre-commit ROI pixel/luma buffer.
 * Returns a non-zero `bigint` (mapping `0n -> 1n` so `0n` unambiguously denotes "unset").
 */
export function computeRoiHash64(roiBytes: Uint8Array | Buffer): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask64 = 0xffff_ffff_ffff_ffffn;
  for (let i = 0; i < roiBytes.byteLength; i += 1) {
    hash ^= BigInt(roiBytes[i] ?? 0);
    hash = (hash * prime) & mask64;
  }
  return hash === 0n ? 1n : hash;
}

// Byte-aligned word indices into the 64-byte `ShmemControlPlane`:
// u32 indices: [0]=magic, [1]=version, [2..3]=control_epoch, [4]=safety_flags, [5]=lease_state,
//              [6]=lease_target_pid, [7]=active_capture_fps, [8..9]=last_takeover_ns,
//              [10]=ring_head, [11]=ring_tail, [12]=takeover_tier, [13]=capability_bits,
//              [14..15]=last_roi_hash.
// u64 indices: [1]=control_epoch (@8), [4]=last_takeover_ns (@32), [7]=last_roi_hash (@56).
const CP_U32_VERSION = 1;
const CP_U64_EPOCH = 1;
const CP_U32_SAFETY_FLAGS = 4;
const CP_U32_LEASE_STATE = 5;
const CP_U32_LEASE_TARGET_PID = 6;
const CP_U32_CAPTURE_FPS = 7;
const CP_U64_LAST_TAKEOVER_NS = 4;
const CP_U32_RING_HEAD = 10;
const CP_U32_RING_TAIL = 11;
const CP_U32_TAKEOVER_TIER = 12;
const CP_U32_CAPABILITY_BITS = 13;
const CP_U64_LAST_ROI_HASH = 7;

// Expected little-endian u32 for ASCII "ANHF" (`0x46484E41` on LE hosts).
const ANHF_MAGIC_U32 = NATIVE_FRAME_MAGIC.readUInt32LE(0);

/**
 * Lock-free `64-byte` cache-line-aligned `ShmemControlPlane` (`ANHF v2`).
 *
 * Uses `Atomics` on `SharedArrayBuffer` (`Uint32Array` & `BigUint64Array`) with exact
 * cross-language C/Rust/C#/Swift ABI alignment so physical takeover, anti-cheat lockout,
 * voice stop, and modal guard bits invalidate every in-flight HID command atomically
 * BEFORE the OS HID syscall executes.
 */
export class ShmemControlPlane {
  readonly buffer: SharedArrayBuffer;
  readonly byteOffset: number;
  private readonly bytes: Uint8Array;
  private readonly u32: Uint32Array;
  private readonly u64: BigUint64Array;
  private osShmFd: number | null = null;
  private osShmPath: string | null = null;
  private osShmUnlinkOnClose = false;
  private readonly osScratch64 = Buffer.allocUnsafe(SHMEM_CONTROL_PLANE_BYTES);

  constructor(
    backing?: SharedArrayBuffer,
    byteOffset = 0,
    options: { initialize?: boolean; shmFilePath?: string; unlinkOnClose?: boolean } = {},
  ) {
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % 8 !== 0) {
      throw new ShmemValidationError(
        "INVALID_OFFSET",
        `ShmemControlPlane byteOffset must be a non-negative 8-byte aligned integer (got ${byteOffset}).`,
      );
    }
    const sab = backing ?? new SharedArrayBuffer(SHMEM_CONTROL_PLANE_BYTES);
    if (byteOffset + SHMEM_CONTROL_PLANE_BYTES > sab.byteLength) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SharedArrayBuffer (${sab.byteLength} bytes) too small for 64-byte ShmemControlPlane at offset ${byteOffset}.`,
      );
    }
    this.buffer = sab;
    this.byteOffset = byteOffset;
    this.bytes = new Uint8Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES);
    this.u32 = new Uint32Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES / 4);
    this.u64 = new BigUint64Array(sab, byteOffset, SHMEM_CONTROL_PLANE_BYTES / 8);

    const shouldInit = options.initialize ?? backing === undefined;
    if (shouldInit) {
      this.bytes.fill(0);
      this.bytes.set(NATIVE_FRAME_MAGIC, 0);
      Atomics.store(this.u32, CP_U32_VERSION, SHMEM_CONTROL_PLANE_VERSION);
      Atomics.store(this.u64, CP_U64_EPOCH, 1n);
    } else {
      this.validateHeader();
    }
    if (options.shmFilePath) {
      this.attachOsShmemFile(options.shmFilePath, { unlinkOnClose: options.unlinkOnClose });
    }
  }

  /** Returns the attached cross-process OS `0o600` shared-memory file path, if attached. */
  shmFilePath(): string | null {
    return this.osShmPath;
  }

  /** Returns true when synchronized against a real cross-process OS shared-memory file. */
  isOsShmBacked(): boolean {
    return this.osShmFd !== null && this.osShmPath !== null;
  }

  /**
   * Ensures this control plane is attached to a real owner-only `0o600` cross-process OS
   * shared-memory file (`XDG_RUNTIME_DIR` / `/dev/shm` on Linux, per-user runtime dir on
   * macOS/Windows) suitable for concurrent `mmap` by Rust `astra-reflex` & `linux-hands`.
   */
  ensureOsShmemAttached(
    options: {
      filePath?: string;
      prefix?: string;
      unlinkOnClose?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): string {
    if (this.osShmFd !== null && this.osShmPath !== null) {
      if (!options.filePath || options.filePath === this.osShmPath) {
        return this.osShmPath;
      }
    }
    const targetPath =
      options.filePath ?? createDefaultOsShmemFilePath(options.prefix ?? "anhf-v2", options.env);
    return this.attachOsShmemFile(targetPath, {
      unlinkOnClose: options.unlinkOnClose ?? options.filePath === undefined,
    });
  }

  /**
   * Attaches this `ShmemControlPlane` to a symlink-proof owner-only `0o600` cross-process OS
   * shared-memory file (`4,160` bytes) via `openNoFollowSync`. All subsequent reads pull from
   * the shared OS kernel page cache (`pread`) and all mutations write straight back (`pwrite`
   * in-place, never truncating an active `mmap`'d region) so concurrent Rust `mmap` processes
   * observe every epoch / `TAKEOVER_ABORT` / `ANTICHEAT_HID_LOCKED` bit flip immediately.
   */
  attachOsShmemFile(filePath: string, options: { unlinkOnClose?: boolean } = {}): string {
    const safePath = assertSafeShmemFilePath(filePath);
    if (this.osShmFd !== null && this.osShmPath === safePath) {
      return safePath;
    }
    const fd = openNoFollowSync(safePath, fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new ShmemValidationError("INVALID_PATH", "SHM target is not a regular file.");
      }
      if (process.platform !== "win32") {
        if ((st.mode & 0o022) !== 0) {
          throw new ShmemValidationError(
            "INVALID_PATH",
            `Refused group/world-writable SHM file (mode ${(st.mode & 0o777).toString(8)}).`,
          );
        }
        if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
          throw new ShmemValidationError(
            "INVALID_PATH",
            "Refused SHM file not owned by current user.",
          );
        }
        if ((st.mode & 0o077) !== 0) {
          fchmodSync(fd, 0o600);
        }
      }

      if (st.size < SHMEM_CONTROL_PLANE_BYTES) {
        const initial = Buffer.alloc(SHMEM_REGION_BYTES);
        this.serializeHeaderInto(initial);
        let written = 0;
        while (written < initial.byteLength) {
          const n = writeSync(fd, initial, written, initial.byteLength - written, written);
          if (n <= 0) break;
          written += n;
        }
      } else {
        const probe = Buffer.alloc(SHMEM_CONTROL_PLANE_BYTES);
        const nRead = readSync(fd, probe, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
        const allZeroMagic =
          nRead < 4 || (probe[0] === 0 && probe[1] === 0 && probe[2] === 0 && probe[3] === 0);
        if (allZeroMagic) {
          const initial = Buffer.alloc(SHMEM_REGION_BYTES);
          this.serializeHeaderInto(initial);
          let written = 0;
          while (written < initial.byteLength) {
            const n = writeSync(fd, initial, written, initial.byteLength - written, written);
            if (n <= 0) break;
            written += n;
          }
        } else {
          // Validate existing header fail-closed before attaching.
          const existing = ShmemControlPlane.fromBytes(probe);
          if (st.size < SHMEM_REGION_BYTES) {
            ftruncateSync(fd, SHMEM_REGION_BYTES);
          }
          const remoteSnap = existing.snapshot();
          const localEpoch = Atomics.load(this.u64, CP_U64_EPOCH);
          const localFlags = Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
          if (remoteSnap.controlEpoch > localEpoch) {
            this.applyAuthoritativeHeaderBuffer(probe);
          } else if (localEpoch > remoteSnap.controlEpoch) {
            this.serializeHeaderInto(this.osScratch64);
            writeSync(fd, this.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
          } else if (remoteSnap.safetyFlags !== localFlags) {
            const merged = (remoteSnap.safetyFlags | localFlags) & ALL_SHMEM_SAFETY_FLAGS;
            Atomics.store(this.u32, CP_U32_SAFETY_FLAGS, merged >>> 0);
            this.serializeHeaderInto(this.osScratch64);
            writeSync(fd, this.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
          }
        }
      }
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on error path
      }
      throw err;
    }

    this.closeOsShmemFile();
    this.osShmFd = fd;
    this.osShmPath = safePath;
    this.osShmUnlinkOnClose = options.unlinkOnClose === true;
    return safePath;
  }

  /** Pulls any newer cross-process Rust `mmap` state from the attached OS SHM file into SAB. */
  syncFromOsFile(): boolean {
    const fd = this.osShmFd;
    if (fd === null) return false;
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, this.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
    } catch {
      return false;
    }
    if (bytesRead < SHMEM_CONTROL_PLANE_BYTES) return false;
    if (
      this.osScratch64[0] !== NATIVE_FRAME_MAGIC[0] ||
      this.osScratch64[1] !== NATIVE_FRAME_MAGIC[1] ||
      this.osScratch64[2] !== NATIVE_FRAME_MAGIC[2] ||
      this.osScratch64[3] !== NATIVE_FRAME_MAGIC[3]
    ) {
      return false;
    }
    const ver = this.osScratch64.readUInt32LE(4);
    if (ver !== SHMEM_CONTROL_PLANE_VERSION) return false;

    const remoteEpoch = this.osScratch64.readBigUInt64LE(8);
    const localEpoch = Atomics.load(this.u64, CP_U64_EPOCH);
    if (remoteEpoch > localEpoch) {
      this.applyAuthoritativeHeaderBuffer(this.osScratch64);
      return true;
    }
    if (remoteEpoch === localEpoch) {
      const remoteFlags = (this.osScratch64.readUInt32LE(16) >>> 0) & ALL_SHMEM_SAFETY_FLAGS;
      const localFlags = Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
      if ((remoteFlags & ~localFlags) !== 0) {
        Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, remoteFlags);
      }
      const remoteHead = this.osScratch64.readUInt32LE(40) >>> 0;
      const remoteTail = this.osScratch64.readUInt32LE(44) >>> 0;
      const localHead = Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0;
      const localTail = Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0;
      if (((remoteHead - localHead) | 0) > 0) {
        Atomics.store(this.u32, CP_U32_RING_HEAD, remoteHead);
      }
      if (((remoteTail - localTail) | 0) > 0) {
        Atomics.store(this.u32, CP_U32_RING_TAIL, remoteTail);
      }
      const remoteTakeoverNs = this.osScratch64.readBigUInt64LE(32);
      if (remoteTakeoverNs > Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS)) {
        Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, remoteTakeoverNs);
      }
      const remoteRoi = this.osScratch64.readBigUInt64LE(56);
      if (remoteRoi !== 0n && remoteRoi !== Atomics.load(this.u64, CP_U64_LAST_ROI_HASH)) {
        Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, remoteRoi);
      }
      return true;
    }
    return false;
  }

  /** Writes the 64-byte control plane header in-place to the attached OS SHM file (never truncates). */
  syncToOsFile(): void {
    const fd = this.osShmFd;
    if (fd === null) return;
    this.serializeHeaderInto(this.osScratch64);
    try {
      writeSync(fd, this.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
    } catch {
      // Best-effort sync if descriptor was closed concurrently during teardown.
    }
  }

  /** Writes one 64-byte `ActionCommandRing` slot in-place into the attached OS SHM file. */
  writeRingSlotToOsFile(slotIndex: number, slotBytes: Uint8Array): void {
    const fd = this.osShmFd;
    if (fd === null) return;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) return;
    const offset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    try {
      writeSync(fd, slotBytes, 0, Math.min(ACTION_SLOT_BYTES, slotBytes.byteLength), offset);
    } catch {
      // ignore closed fd during teardown
    }
  }

  /** Reads one 64-byte `ActionCommandRing` slot from the attached OS SHM file into `out`. */
  readRingSlotFromOsFile(slotIndex: number, out: Uint8Array): boolean {
    const fd = this.osShmFd;
    if (fd === null) return false;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) return false;
    const offset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    try {
      const n = readSync(fd, out, 0, Math.min(ACTION_SLOT_BYTES, out.byteLength), offset);
      return n >= ACTION_SLOT_BYTES;
    } catch {
      return false;
    }
  }

  /** Closes the attached OS SHM descriptor (and unlinks the per-session file when owned). */
  closeOsShmemFile(): void {
    const fd = this.osShmFd;
    const path = this.osShmPath;
    const shouldUnlink = this.osShmUnlinkOnClose;
    this.osShmFd = null;
    this.osShmPath = null;
    this.osShmUnlinkOnClose = false;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore double-close
      }
    }
    if (shouldUnlink && path) {
      try {
        unlinkSync(path);
      } catch {
        // ignore already-removed SHM file
      }
    }
  }

  private applyAuthoritativeHeaderBuffer(buf: Buffer): void {
    const remoteEpoch = buf.readBigUInt64LE(8);
    const remoteFlags = (buf.readUInt32LE(16) >>> 0) & ALL_SHMEM_SAFETY_FLAGS;
    const rawLease = buf.readUInt32LE(20) >>> 0;
    const leaseState =
      rawLease <= ShmemLeaseState.LOCKED_ANTICHEAT ? rawLease : ShmemLeaseState.NONE;
    const targetPid = buf.readUInt32LE(24) >>> 0;
    const captureFps = Math.min(MAX_CAPTURE_FPS, buf.readUInt32LE(28) >>> 0);
    const lastTakeoverNs = buf.readBigUInt64LE(32);
    const ringHead = buf.readUInt32LE(40) >>> 0;
    const ringTail = buf.readUInt32LE(44) >>> 0;
    const rawTier = buf.readUInt32LE(48) >>> 0;
    const takeoverTier =
      rawTier <= ShmemTakeoverTier.X11_XI2 ? rawTier : ShmemTakeoverTier.NONE;
    const capBits = buf.readUInt32LE(52) >>> 0;
    const lastRoiHash = buf.readBigUInt64LE(56);

    Atomics.store(this.u32, CP_U32_SAFETY_FLAGS, remoteFlags);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, leaseState);
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, targetPid);
    Atomics.store(this.u32, CP_U32_CAPTURE_FPS, captureFps);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, lastTakeoverNs);
    Atomics.store(this.u32, CP_U32_RING_HEAD, ringHead);
    Atomics.store(this.u32, CP_U32_RING_TAIL, ringTail);
    Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, takeoverTier);
    Atomics.store(this.u32, CP_U32_CAPABILITY_BITS, capBits);
    Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, lastRoiHash);
    Atomics.store(this.u64, CP_U64_EPOCH, remoteEpoch);
  }

  private serializeHeaderInto(out: Buffer): void {
    out.writeUInt32LE(ANHF_MAGIC_U32, 0);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_VERSION) >>> 0, 4);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_EPOCH), 8);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0, 16);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0, 20);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0, 24);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0, 28);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS), 32);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0, 40);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0, 44);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0, 48);
    out.writeUInt32LE(Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0, 52);
    out.writeBigUInt64LE(Atomics.load(this.u64, CP_U64_LAST_ROI_HASH), 56);
  }

  /** Verifies magic `"ANHF"` and `version === 2` fail-closed. */
  validateHeader(): void {
    const magicOk =
      this.bytes[0] === NATIVE_FRAME_MAGIC[0] &&
      this.bytes[1] === NATIVE_FRAME_MAGIC[1] &&
      this.bytes[2] === NATIVE_FRAME_MAGIC[2] &&
      this.bytes[3] === NATIVE_FRAME_MAGIC[3];
    if (!magicOk) {
      throw new ShmemValidationError("BAD_MAGIC", "Invalid ShmemControlPlane magic header.");
    }
    const version = Atomics.load(this.u32, CP_U32_VERSION);
    if (version !== SHMEM_CONTROL_PLANE_VERSION) {
      throw new ShmemValidationError(
        "UNSUPPORTED_VERSION",
        `Unsupported ShmemControlPlane version: ${version} (expected ${SHMEM_CONTROL_PLANE_VERSION}).`,
      );
    }
  }

  controlEpoch(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_EPOCH);
  }

  bumpControlEpoch(): bigint {
    this.syncFromOsFile();
    const next = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return next;
  }

  safetyFlags(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  setSafetyFlag(flag: number): number {
    const clean = assertValidUint32(flag, "safetyFlag", ALL_SHMEM_SAFETY_FLAGS);
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, clean);
    this.syncToOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  clearSafetyFlag(flag: number): number {
    const clean = assertValidUint32(flag, "safetyFlag", ALL_SHMEM_SAFETY_FLAGS);
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~clean >>> 0);
    this.syncToOsFile();
    return Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0;
  }

  leaseState(): ShmemLeaseStateCode {
    this.syncFromOsFile();
    return (Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0) as ShmemLeaseStateCode;
  }

  leaseTargetPid(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0;
  }

  activeCaptureFps(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0;
  }

  lastTakeoverNs(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS);
  }

  ringHead(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0;
  }

  ringTail(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0;
  }

  takeoverTier(): ShmemTakeoverTierCode {
    this.syncFromOsFile();
    return (Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0) as ShmemTakeoverTierCode;
  }

  capabilityBits(): number {
    this.syncFromOsFile();
    return Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0;
  }

  setCapabilityBits(bits: number): void {
    const clean = assertValidUint32(bits, "capabilityBits");
    this.syncFromOsFile();
    Atomics.store(this.u32, CP_U32_CAPABILITY_BITS, clean);
    this.syncToOsFile();
  }

  lastRoiHash(): bigint {
    this.syncFromOsFile();
    return Atomics.load(this.u64, CP_U64_LAST_ROI_HASH);
  }

  setLastRoiHash(hash: bigint): void {
    if (hash < 0n || hash > 0xffff_ffff_ffff_ffffn) {
      throw new ShmemValidationError("INVALID_VALUE", "ROI hash must fit in uint64.");
    }
    this.syncFromOsFile();
    Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, hash);
    this.syncToOsFile();
  }

  /** Updates lease state, target PID, and capture FPS; refuses active states while anti-cheat locked. */
  setLeaseState(
    state: ShmemLeaseStateCode,
    targetPid?: number,
    captureFps?: number,
  ): { ok: boolean; reason?: string; epoch: bigint } {
    assertValidUint32(state, "leaseState", ShmemLeaseState.LOCKED_ANTICHEAT);
    this.syncFromOsFile();
    const activeRequested =
      state === ShmemLeaseState.ACTIVE_DESKTOP || state === ShmemLeaseState.ACTIVE_GAME_REFLEX;
    if (
      activeRequested &&
      ((Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0) &
        ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !==
        0
    ) {
      return {
        ok: false,
        reason: "Refused active lease while SHM ANTICHEAT_HID_LOCKED is set.",
        epoch: Atomics.load(this.u64, CP_U64_EPOCH),
      };
    }
    if (targetPid !== undefined) {
      Atomics.store(
        this.u32,
        CP_U32_LEASE_TARGET_PID,
        assertValidUint32(targetPid, "leaseTargetPid"),
      );
    }
    if (captureFps !== undefined) {
      Atomics.store(
        this.u32,
        CP_U32_CAPTURE_FPS,
        assertValidUint32(captureFps, "activeCaptureFps", MAX_CAPTURE_FPS),
      );
    }
    Atomics.store(this.u32, CP_U32_LEASE_STATE, state);
    if (activeRequested) {
      Atomics.and(
        this.u32,
        CP_U32_SAFETY_FLAGS,
        ~(
          ShmemSafetyFlags.TAKEOVER_ABORT |
          ShmemSafetyFlags.MODAL_GUARD_PAUSE |
          ShmemSafetyFlags.VOICE_PAUSE
        ) >>> 0,
      );
    }
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { ok: true, epoch };
  }

  /**
   * Hardware/OS physical user takeover path (`< 2 ms` hardware / `~6–15 ms` zero-priv Wayland):
   * Atomically sets `TAKEOVER_ABORT`, revokes active lease, records monotonic timestamp & tier,
   * and increments `control_epoch` so 100% of queued/in-flight HID commands abort pre-syscall.
   */
  triggerPhysicalTakeover(
    tier: ShmemTakeoverTierCode = ShmemTakeoverTier.LINUX_EVDEV_FASTPATH,
    nowNs: bigint = defaultNowNs(),
  ): { epoch: bigint; takeoverNs: bigint } {
    assertValidUint32(tier, "takeoverTier", ShmemTakeoverTier.X11_XI2);
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.TAKEOVER_ABORT);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.REVOKED_TAKEOVER);
    Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, tier);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch, takeoverNs: nowNs };
  }

  /**
   * Hard fail-closed anti-cheat lockout (`< 10 µs` SHM bit flip):
   * Sets `ANTICHEAT_HID_LOCKED`, transitions lease to `LOCKED_ANTICHEAT`, zeroes capture FPS
   * and target PID, clears `CAPTURE_ACTIVE`, and bumps `control_epoch`.
   */
  triggerAntiCheatLock(nowNs: bigint = defaultNowNs()): { epoch: bigint; lockNs: bigint } {
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.ANTICHEAT_HID_LOCKED);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.LOCKED_ANTICHEAT);
    Atomics.store(this.u32, CP_U32_CAPTURE_FPS, 0);
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, 0);
    Atomics.and(this.u32, CP_U32_CAPABILITY_BITS, ~ShmemCapabilityBits.CAPTURE_ACTIVE >>> 0);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch, lockNs: nowNs };
  }

  /** Clears `ANTICHEAT_HID_LOCKED` after the protected game process has exited. */
  releaseAntiCheatLock(): bigint {
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~ShmemSafetyFlags.ANTICHEAT_HID_LOCKED >>> 0);
    Atomics.compareExchange(
      this.u32,
      CP_U32_LEASE_STATE,
      ShmemLeaseState.LOCKED_ANTICHEAT,
      ShmemLeaseState.NONE,
    );
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return epoch;
  }

  /** Pauses pending actions fail-closed on unexpected UAC/password/banking/CJK modal popups. */
  triggerModalGuardPause(nowNs: bigint = defaultNowNs()): { epoch: bigint } {
    this.syncFromOsFile();
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, ShmemSafetyFlags.MODAL_GUARD_PAUSE);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { epoch };
  }

  clearModalGuardPause(): bigint {
    this.syncFromOsFile();
    Atomics.and(this.u32, CP_U32_SAFETY_FLAGS, ~ShmemSafetyFlags.MODAL_GUARD_PAUSE >>> 0);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return epoch;
  }

  /**
   * Mode-aware voice barge-in control:
   * - `ACTING_DESKTOP` (`mode = "desktop"`): pauses pending clicks immediately (`VOICE_PAUSE` + `PAUSED_VOICE`).
   * - `ACTING_GAME_REFLEX` (`mode = "game_reflex"`): keeps dodging autonomously while listening
   *   unless `explicitStop === true` (*"stop" / "pause" / "hands off"*), in which case it
   *   atomically sets `VOICE_PAUSE | TAKEOVER_ABORT` and bumps `control_epoch` immediately (`< 1 ms`).
   */
  triggerVoiceBargeIn(
    mode: "desktop" | "game_reflex",
    explicitStop: boolean,
    nowNs: bigint = defaultNowNs(),
  ): { paused: boolean; halted: boolean; epoch: bigint } {
    this.syncFromOsFile();
    if (mode === "game_reflex" && !explicitStop) {
      return { paused: false, halted: false, epoch: Atomics.load(this.u64, CP_U64_EPOCH) };
    }
    const flags = explicitStop
      ? ShmemSafetyFlags.VOICE_PAUSE | ShmemSafetyFlags.TAKEOVER_ABORT
      : ShmemSafetyFlags.VOICE_PAUSE;
    Atomics.or(this.u32, CP_U32_SAFETY_FLAGS, flags);
    Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.PAUSED_VOICE);
    Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, nowNs);
    const epoch = Atomics.add(this.u64, CP_U64_EPOCH, 1n) + 1n;
    this.syncToOsFile();
    return { paused: true, halted: explicitStop, epoch };
  }

  /** Mirrors a validated remote `ShmemControlPlaneSnapshot` (monotonically preserving safety locks). */
  applyRemoteSnapshot(remote: ShmemControlPlaneSnapshot): void {
    this.syncFromOsFile();
    const localEpoch = Atomics.load(this.u64, CP_U64_EPOCH);
    const targetEpoch = remote.controlEpoch > localEpoch ? remote.controlEpoch : localEpoch;
    Atomics.store(this.u64, CP_U64_EPOCH, targetEpoch);
    // Safety flags are fail-closed monotonic on remote takeover / anti-cheat lock bits.
    const criticalMask =
      ShmemSafetyFlags.TAKEOVER_ABORT |
      ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
      ShmemSafetyFlags.MODAL_GUARD_PAUSE;
    const mergedFlags =
      ((Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0) & criticalMask) |
      (remote.safetyFlags & ALL_SHMEM_SAFETY_FLAGS);
    Atomics.store(this.u32, CP_U32_SAFETY_FLAGS, mergedFlags >>> 0);
    if (
      (mergedFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0 ||
      remote.leaseState === ShmemLeaseState.LOCKED_ANTICHEAT
    ) {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.LOCKED_ANTICHEAT);
      Atomics.store(this.u32, CP_U32_CAPTURE_FPS, 0);
    } else if (
      (mergedFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0 ||
      remote.leaseState === ShmemLeaseState.REVOKED_TAKEOVER
    ) {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, ShmemLeaseState.REVOKED_TAKEOVER);
    } else {
      Atomics.store(this.u32, CP_U32_LEASE_STATE, remote.leaseState);
      Atomics.store(
        this.u32,
        CP_U32_CAPTURE_FPS,
        Math.min(MAX_CAPTURE_FPS, remote.activeCaptureFps >>> 0),
      );
    }
    Atomics.store(this.u32, CP_U32_LEASE_TARGET_PID, remote.leaseTargetPid >>> 0);
    if (remote.lastTakeoverNs > Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS)) {
      Atomics.store(this.u64, CP_U64_LAST_TAKEOVER_NS, remote.lastTakeoverNs);
    }
    if (remote.takeoverTier !== ShmemTakeoverTier.NONE) {
      Atomics.store(this.u32, CP_U32_TAKEOVER_TIER, remote.takeoverTier >>> 0);
    }
    if (remote.lastRoiHash !== 0n) {
      Atomics.store(this.u64, CP_U64_LAST_ROI_HASH, remote.lastRoiHash);
    }
    this.syncToOsFile();
  }

  snapshot(): ShmemControlPlaneSnapshot {
    this.syncFromOsFile();
    this.validateHeader();
    return {
      magic: NATIVE_FRAME_MAGIC_ASCII,
      version: Atomics.load(this.u32, CP_U32_VERSION) >>> 0,
      controlEpoch: Atomics.load(this.u64, CP_U64_EPOCH),
      safetyFlags: Atomics.load(this.u32, CP_U32_SAFETY_FLAGS) >>> 0,
      leaseState: (Atomics.load(this.u32, CP_U32_LEASE_STATE) >>> 0) as ShmemLeaseStateCode,
      leaseTargetPid: Atomics.load(this.u32, CP_U32_LEASE_TARGET_PID) >>> 0,
      activeCaptureFps: Atomics.load(this.u32, CP_U32_CAPTURE_FPS) >>> 0,
      lastTakeoverNs: Atomics.load(this.u64, CP_U64_LAST_TAKEOVER_NS),
      ringHead: Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0,
      ringTail: Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0,
      takeoverTier: (Atomics.load(this.u32, CP_U32_TAKEOVER_TIER) >>> 0) as ShmemTakeoverTierCode,
      capabilityBits: Atomics.load(this.u32, CP_U32_CAPABILITY_BITS) >>> 0,
      lastRoiHash: Atomics.load(this.u64, CP_U64_LAST_ROI_HASH),
    };
  }

  /** Serializes the exact 64-byte little-endian `ShmemControlPlane` for SHM/pipe transport. */
  toBytes(): Buffer {
    const snap = this.snapshot();
    const out = Buffer.alloc(SHMEM_CONTROL_PLANE_BYTES);
    out.writeUInt32LE(ANHF_MAGIC_U32, 0);
    out.writeUInt32LE(snap.version, 4);
    out.writeBigUInt64LE(snap.controlEpoch, 8);
    out.writeUInt32LE(snap.safetyFlags >>> 0, 16);
    out.writeUInt32LE(snap.leaseState >>> 0, 20);
    out.writeUInt32LE(snap.leaseTargetPid >>> 0, 24);
    out.writeUInt32LE(snap.activeCaptureFps >>> 0, 28);
    out.writeBigUInt64LE(snap.lastTakeoverNs, 32);
    out.writeUInt32LE(snap.ringHead >>> 0, 40);
    out.writeUInt32LE(snap.ringTail >>> 0, 44);
    out.writeUInt32LE(snap.takeoverTier >>> 0, 48);
    out.writeUInt32LE(snap.capabilityBits >>> 0, 52);
    out.writeBigUInt64LE(snap.lastRoiHash, 56);
    return out;
  }

  /** Parses and strictly validates a 64-byte `ShmemControlPlane` buffer fail-closed. */
  static fromBytes(raw: Buffer | Uint8Array): ShmemControlPlane {
    if (raw.byteLength < SHMEM_CONTROL_PLANE_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `ShmemControlPlane buffer too short (${raw.byteLength} < ${SHMEM_CONTROL_PLANE_BYTES}).`,
      );
    }
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (
      buf[0] !== NATIVE_FRAME_MAGIC[0] ||
      buf[1] !== NATIVE_FRAME_MAGIC[1] ||
      buf[2] !== NATIVE_FRAME_MAGIC[2] ||
      buf[3] !== NATIVE_FRAME_MAGIC[3]
    ) {
      throw new ShmemValidationError("BAD_MAGIC", "Invalid ShmemControlPlane magic bytes.");
    }
    const version = buf.readUInt32LE(4);
    if (version !== SHMEM_CONTROL_PLANE_VERSION) {
      throw new ShmemValidationError(
        "UNSUPPORTED_VERSION",
        `Unsupported ShmemControlPlane version: ${version}.`,
      );
    }
    const fps = buf.readUInt32LE(28);
    if (fps > MAX_CAPTURE_FPS) {
      throw new ShmemValidationError(
        "INVALID_VALUE",
        `Out-of-bounds active_capture_fps (${fps} > ${MAX_CAPTURE_FPS}).`,
      );
    }
    const sab = new SharedArrayBuffer(SHMEM_CONTROL_PLANE_BYTES);
    new Uint8Array(sab).set(buf.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
    return new ShmemControlPlane(sab, 0, { initialize: false });
  }
}

/**
 * Lock-free 64-slot binary `ActionCommandRing` (`ANHF v2`) sharing a `4,160-byte`
 * `SharedArrayBuffer` with its `64-byte` `ShmemControlPlane`.
 *
 * Pre-commit validation structurally enforces:
 *   `cmd.epoch === control_epoch && safety_flags === 0 && preCommitRoiHashMatches`
 * immediately before invoking any OS HID syscall, guaranteeing `0` post-takeover clicks
 * and `0` mid-click modal misclicks.
 */
export class ActionCommandRing {
  readonly buffer: SharedArrayBuffer;
  readonly controlPlane: ShmemControlPlane;
  private readonly view: DataView;
  private readonly u32: Uint32Array;
  private readonly u64: BigUint64Array;
  private nextSeq = 1;

  constructor(
    backing?: SharedArrayBuffer,
    options: { initialize?: boolean; shmFilePath?: string; unlinkOnClose?: boolean } = {},
  ) {
    const sab = backing ?? new SharedArrayBuffer(SHMEM_REGION_BYTES);
    if (sab.byteLength < SHMEM_REGION_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `ActionCommandRing requires at least ${SHMEM_REGION_BYTES} bytes (got ${sab.byteLength}).`,
      );
    }
    this.buffer = sab;
    this.controlPlane = new ShmemControlPlane(sab, 0, {
      initialize: options.initialize ?? backing === undefined,
      ...(options.shmFilePath ? { shmFilePath: options.shmFilePath } : {}),
      ...(options.unlinkOnClose !== undefined ? { unlinkOnClose: options.unlinkOnClose } : {}),
    });
    this.view = new DataView(sab);
    this.u32 = new Uint32Array(sab);
    this.u64 = new BigUint64Array(sab);
  }

  /** Attaches this ring + control plane to an owner-only `0o600` cross-process OS SHM file. */
  attachOsShmemFile(filePath: string, options: { unlinkOnClose?: boolean } = {}): string {
    return this.controlPlane.attachOsShmemFile(filePath, options);
  }

  /** Ensures this ring + control plane is attached to a real `0o600` cross-process OS SHM file. */
  ensureOsShmemAttached(
    options: {
      filePath?: string;
      prefix?: string;
      unlinkOnClose?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): string {
    return this.controlPlane.ensureOsShmemAttached(options);
  }

  /** Closes the attached OS SHM file (and unlinks it if owned by this ring). */
  closeOsShmemFile(): void {
    this.controlPlane.closeOsShmemFile();
  }

  pendingCount(): number {
    const head = this.controlPlane.ringHead();
    const tail = this.controlPlane.ringTail();
    return (head - tail) >>> 0;
  }

  /** Enqueues one validated 64-byte binary command slot into the lock-free ring. */
  enqueue(cmd: ActionCommandInput): ActionEnqueueResult {
    if (!VALID_ACTION_OPCODES.has(cmd.opcode)) {
      return { ok: false, reason: `Unsupported action opcode: ${String(cmd.opcode)}.` };
    }
    const flags = cmd.flags ?? ActionCommandFlags.NONE;
    if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff) {
      return { ok: false, reason: `Invalid action flags: ${String(flags)}.` };
    }
    let xFp: number;
    let yFp: number;
    try {
      xFp = assertValidCoordNorm(cmd.xNorm ?? 0, "xNorm");
      yFp = assertValidCoordNorm(cmd.yNorm ?? 0, "yNorm");
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const buttonOrKeycode = cmd.buttonOrKeycode ?? 0;
    if (
      !Number.isFinite(buttonOrKeycode) ||
      !Number.isInteger(buttonOrKeycode) ||
      buttonOrKeycode < 0 ||
      buttonOrKeycode > 0xffff_ffff
    ) {
      return { ok: false, reason: "Invalid buttonOrKeycode." };
    }
    const aux = cmd.aux ?? 0;
    if (!Number.isFinite(aux) || !Number.isInteger(aux) || aux < -10_000 || aux > 10_000) {
      return { ok: false, reason: "Invalid aux parameter (out of bounds or non-finite)." };
    }
    const targetPid = cmd.targetPid ?? 0;
    if (!Number.isInteger(targetPid) || targetPid < 0 || targetPid > 0xffff_ffff) {
      return { ok: false, reason: "Invalid targetPid." };
    }
    const expectedRoiHash = cmd.expectedRoiHash ?? 0n;
    if (expectedRoiHash < 0n || expectedRoiHash > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid expectedRoiHash." };
    }

    const epoch = cmd.epoch ?? this.controlPlane.controlEpoch();
    if (typeof epoch !== "bigint" || epoch < 0n || epoch > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid epoch (must be unsigned 64-bit bigint)." };
    }
    const enqueuedNs = cmd.enqueuedNs ?? defaultNowNs();
    if (typeof enqueuedNs !== "bigint" || enqueuedNs < 0n || enqueuedNs > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid enqueuedNs (must be unsigned 64-bit bigint)." };
    }

    if (this.controlPlane.isOsShmBacked()) {
      this.controlPlane.syncFromOsFile();
    }
    const head = Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0;
    const tail = Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0;
    const used = (head - tail) >>> 0;
    if (used >= ACTION_RING_SLOTS) {
      return { ok: false, reason: "ActionCommandRing is full (64 slots occupied)." };
    }

    const slotIndex = head & (ACTION_RING_SLOTS - 1);
    const slotByteOffset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    const slotU32Offset = slotByteOffset >>> 2;
    const slotU64Offset = slotByteOffset >>> 3;
    const seq = this.nextSeq++;

    Atomics.store(this.u64, slotU64Offset + 0, epoch);
    Atomics.store(this.u64, slotU64Offset + 1, expectedRoiHash);
    Atomics.store(this.u64, slotU64Offset + 2, enqueuedNs);
    this.view.setUint32(slotByteOffset + 24, seq >>> 0, true);
    this.view.setUint16(slotByteOffset + 28, cmd.opcode, true);
    this.view.setUint16(slotByteOffset + 30, flags, true);
    this.view.setInt32(slotByteOffset + 32, xFp, true);
    this.view.setInt32(slotByteOffset + 36, yFp, true);
    this.view.setUint32(slotByteOffset + 40, buttonOrKeycode >>> 0, true);
    this.view.setInt32(slotByteOffset + 44, aux, true);
    this.view.setUint32(slotByteOffset + 48, targetPid >>> 0, true);
    Atomics.store(this.u64, slotU64Offset + 7, 0n);
    Atomics.store(this.u32, slotU32Offset + 13, ActionCommandStatus.QUEUED);

    // Publish slot by advancing ring_head with release semantics.
    Atomics.store(this.u32, CP_U32_RING_HEAD, (head + 1) >>> 0);
    if (this.controlPlane.isOsShmBacked()) {
      this.controlPlane.writeRingSlotToOsFile(
        slotIndex,
        new Uint8Array(this.buffer, slotByteOffset, ACTION_SLOT_BYTES),
      );
      this.controlPlane.syncToOsFile();
    }
    return { ok: true, slotIndex, seq, epoch };
  }

  /** Reads one slot by index `[0..63]` with strict bounds validation. */
  readSlot(slotIndex: number): DecodedActionCommand {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ACTION_RING_SLOTS) {
      throw new ShmemValidationError(
        "INVALID_OFFSET",
        `ActionCommandRing slotIndex out of range: ${slotIndex}.`,
      );
    }
    const base = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    if (this.controlPlane.isOsShmBacked()) {
      const slotBuf = new Uint8Array(this.buffer, base, ACTION_SLOT_BYTES);
      this.controlPlane.readRingSlotFromOsFile(slotIndex, slotBuf);
    }
    const u32Base = base >>> 2;
    const u64Base = base >>> 3;
    const xNormFp = this.view.getInt32(base + 32, true);
    const yNormFp = this.view.getInt32(base + 36, true);
    return {
      slotIndex,
      epoch: Atomics.load(this.u64, u64Base + 0),
      expectedRoiHash: Atomics.load(this.u64, u64Base + 1),
      enqueuedNs: Atomics.load(this.u64, u64Base + 2),
      seq: this.view.getUint32(base + 24, true),
      opcode: this.view.getUint16(base + 28, true) as ActionCommandOpcodeCode,
      flags: this.view.getUint16(base + 30, true),
      xNormFp,
      yNormFp,
      xNorm: xNormFp / ACTION_COORD_FP_SCALE,
      yNorm: yNormFp / ACTION_COORD_FP_SCALE,
      buttonOrKeycode: this.view.getUint32(base + 40, true),
      aux: this.view.getInt32(base + 44, true),
      targetPid: this.view.getUint32(base + 48, true),
      status: Atomics.load(this.u32, u32Base + 13) as ActionCommandStatusCode,
      completedNs: Atomics.load(this.u64, u64Base + 7),
    };
  }

  /**
   * Consumes the next queued slot and enforces the full epoch + safety + ROI + modal
   * pre-commit fence strictly BEFORE invoking `executor`.
   *
   * Returns `null` when the ring is empty.
   */
  consumeAndCommit(
    executor: (cmd: DecodedActionCommand) => void,
    hooks: ActionPreCommitHooks = {},
  ): ActionCommitReceipt | null {
    if (this.controlPlane.isOsShmBacked()) {
      this.controlPlane.syncFromOsFile();
    }
    const tail = Atomics.load(this.u32, CP_U32_RING_TAIL) >>> 0;
    const head = Atomics.load(this.u32, CP_U32_RING_HEAD) >>> 0;
    if (tail === head) return null;

    const nowNsFn = hooks.nowNs ?? defaultNowNs;
    const slotIndex = tail & (ACTION_RING_SLOTS - 1);
    const slotByteOffset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    const slotU32Offset = slotByteOffset >>> 2;
    const slotU64Offset = slotByteOffset >>> 3;
    const decoded = this.readSlot(slotIndex);

    const finalize = (
      status: ActionCommandStatusCode,
      committed: boolean,
      reason?: string,
    ): ActionCommitReceipt => {
      const doneNs = nowNsFn();
      Atomics.store(this.u64, slotU64Offset + 7, doneNs);
      Atomics.store(this.u32, slotU32Offset + 13, status);
      Atomics.store(this.u32, CP_U32_RING_TAIL, (tail + 1) >>> 0);
      if (this.controlPlane.isOsShmBacked()) {
        this.controlPlane.writeRingSlotToOsFile(
          slotIndex,
          new Uint8Array(this.buffer, slotByteOffset, ACTION_SLOT_BYTES),
        );
        this.controlPlane.syncToOsFile();
      }
      const latencyNs = doneNs >= decoded.enqueuedNs ? doneNs - decoded.enqueuedNs : 0n;
      return {
        committed,
        status,
        slotIndex,
        seq: decoded.seq,
        cmdEpoch: decoded.epoch,
        liveEpoch: this.controlPlane.controlEpoch(),
        safetyFlags: this.controlPlane.safetyFlags(),
        latencyNs,
        ...(reason ? { reason } : {}),
      };
    };

    // 1. Validate decoded wire bounds & opcode fail-closed.
    if (
      !VALID_ACTION_OPCODES.has(decoded.opcode) ||
      decoded.xNormFp < 0 ||
      decoded.xNormFp > ACTION_COORD_FP_SCALE ||
      decoded.yNormFp < 0 ||
      decoded.yNormFp > ACTION_COORD_FP_SCALE
    ) {
      return finalize(ActionCommandStatus.ABORTED_BOUNDS, false, "Corrupted or out-of-bounds action slot.");
    }

    // 2. Anti-cheat hard lockout check (never bypassed).
    const flags = this.controlPlane.safetyFlags();
    const lease = this.controlPlane.leaseState();
    if (
      (flags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0 ||
      lease === ShmemLeaseState.LOCKED_ANTICHEAT
    ) {
      return finalize(
        ActionCommandStatus.ABORTED_ANTICHEAT,
        false,
        "Blocked by SHM ANTICHEAT_HID_LOCKED.",
      );
    }

    // 3. Physical user takeover abort check.
    if (
      (flags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0 ||
      lease === ShmemLeaseState.REVOKED_TAKEOVER
    ) {
      return finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        "Aborted pre-syscall due to physical user TAKEOVER_ABORT.",
      );
    }

    // 4. Existing or live sensitive modal guard check (UAC/password/banking/CJK).
    if ((flags & ShmemSafetyFlags.MODAL_GUARD_PAUSE) !== 0) {
      return finalize(
        ActionCommandStatus.ABORTED_MODAL,
        false,
        "Aborted pre-syscall due to SHM MODAL_GUARD_PAUSE.",
      );
    }
    if (hooks.checkModal) {
      const modalRes = hooks.checkModal();
      if (modalRes.blocked) {
        this.controlPlane.triggerModalGuardPause(nowNsFn());
        return finalize(
          ActionCommandStatus.ABORTED_MODAL,
          false,
          modalRes.reason || "Aborted pre-syscall due to unexpected sensitive modal.",
        );
      }
    }

    // 5. Mode-aware voice pause check.
    const allowGameReflex =
      (decoded.flags & ActionCommandFlags.ALLOW_GAME_REFLEX) !== 0 &&
      lease === ShmemLeaseState.ACTIVE_GAME_REFLEX;
    if ((flags & ShmemSafetyFlags.VOICE_PAUSE) !== 0 && !allowGameReflex) {
      return finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        "Paused pre-syscall due to VOICE_PAUSE.",
      );
    }

    // 6. Strict monotonic control_epoch fence.
    const liveEpoch = this.controlPlane.controlEpoch();
    if (decoded.epoch !== liveEpoch) {
      return finalize(
        ActionCommandStatus.ABORTED_EPOCH,
        false,
        `Epoch mismatch (cmd=${decoded.epoch.toString()} !== live=${liveEpoch.toString()}).`,
      );
    }

    // 7. Pre-commit ROI hash check (defeats desktop TOCTOU / modal swap).
    const requiresRoi =
      (decoded.flags & ActionCommandFlags.REQUIRE_ROI_MATCH) !== 0 ||
      decoded.expectedRoiHash !== 0n;
    if (requiresRoi) {
      const liveHash = hooks.liveRoiHash ? hooks.liveRoiHash() : this.controlPlane.lastRoiHash();
      if (decoded.expectedRoiHash === 0n || liveHash === 0n || decoded.expectedRoiHash !== liveHash) {
        return finalize(
          ActionCommandStatus.ABORTED_ROI_MISMATCH,
          false,
          "Pre-commit ROI hash mismatch (screen changed before HID syscall).",
        );
      }
    }

    // 8. Target PID lease boundary check.
    const leasedPid = this.controlPlane.leaseTargetPid();
    if (leasedPid > 0 && decoded.targetPid > 0 && leasedPid !== decoded.targetPid) {
      return finalize(
        ActionCommandStatus.ABORTED_BOUNDS,
        false,
        `Target PID ${decoded.targetPid} outside leased PID ${leasedPid}.`,
      );
    }

    // 9. Final atomic pre-syscall fence immediately before invoking OS HID dispatch.
    const finalBlockingMask = allowGameReflex
      ? ShmemSafetyFlags.TAKEOVER_ABORT |
        ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
        ShmemSafetyFlags.MODAL_GUARD_PAUSE
      : ALL_SHMEM_SAFETY_FLAGS;
    const recheckEpoch = this.controlPlane.controlEpoch();
    const recheckFlags = this.controlPlane.safetyFlags();
    if (recheckEpoch !== decoded.epoch || (recheckFlags & finalBlockingMask) !== 0) {
      const status =
        (recheckFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0
          ? ActionCommandStatus.ABORTED_ANTICHEAT
          : (recheckFlags & ShmemSafetyFlags.MODAL_GUARD_PAUSE) !== 0
            ? ActionCommandStatus.ABORTED_MODAL
            : recheckEpoch !== decoded.epoch
              ? ActionCommandStatus.ABORTED_EPOCH
              : ActionCommandStatus.ABORTED_SAFETY;
      return finalize(status, false, "Final atomic pre-syscall fence aborted command.");
    }

    // All safety, epoch, ROI, modal, and anti-cheat fences passed: dispatch OS HID syscall.
    // Advance ring_tail even if executor throws so a failed HID dispatch is NEVER replayed.
    try {
      executor(decoded);
    } catch (err) {
      finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }
    return finalize(ActionCommandStatus.COMMITTED, true);
  }

  /** Serializes the entire `4,160-byte` SHM control plane + ring region for file/IPC handoff. */
  toRegionBytes(): Buffer {
    return Buffer.from(new Uint8Array(this.buffer, 0, SHMEM_REGION_BYTES));
  }

  /** Loads and strictly validates a `4,160-byte` SHM control plane + ring buffer. */
  static fromRegionBytes(raw: Buffer | Uint8Array): ActionCommandRing {
    if (raw.byteLength < SHMEM_REGION_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SHM region buffer too short (${raw.byteLength} < ${SHMEM_REGION_BYTES}).`,
      );
    }
    // Validate magic + version first fail-closed.
    ShmemControlPlane.fromBytes(raw.subarray(0, SHMEM_CONTROL_PLANE_BYTES));
    const sab = new SharedArrayBuffer(SHMEM_REGION_BYTES);
    new Uint8Array(sab).set(raw.subarray(0, SHMEM_REGION_BYTES));
    return new ActionCommandRing(sab, { initialize: false });
  }
}

function ensureOwnerOnlyShmemDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ShmemValidationError(
      "INVALID_PATH",
      `Refused SHM runtime directory that is a symlink or non-directory: ${dirPath}`,
    );
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused SHM runtime directory not owned by current user: ${dirPath}`,
      );
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dirPath, 0o700);
    }
  }
  assertSafeShmemFilePath(join(dirPath, "probe.shm"));
  return dirPath;
}

/**
 * Resolves a symlink-free, owner-only `0o700` per-user OS shared-memory runtime directory:
 * - Linux: `$XDG_RUNTIME_DIR/astra-navi` -> `/dev/shm/astra-navi-<uid>` -> `realpath(tmpdir)/astra-navi-shm-<uid>`
 * - macOS / Windows: per-user `realpath(tmpdir)/astra-navi-shm-<uid>`
 */
export function resolveDefaultOsShmemDir(env: NodeJS.ProcessEnv = process.env): string {
  const uidSuffix =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const candidates: string[] = [];

  if (process.platform === "linux") {
    const xdg = env["XDG_RUNTIME_DIR"]?.trim();
    if (xdg && isAbsolute(xdg) && !CONTROL_CHARS_RE.test(xdg) && !hasTraversalSegment(xdg)) {
      try {
        const st = lstatSync(xdg);
        if (
          !st.isSymbolicLink() &&
          st.isDirectory() &&
          (typeof process.getuid !== "function" || st.uid === process.getuid()) &&
          (st.mode & 0o022) === 0
        ) {
          candidates.push(join(realpathSync(xdg), "astra-navi"));
        }
      } catch {
        // Fall through to /dev/shm
      }
    }
    try {
      const shmSt = lstatSync("/dev/shm");
      if (!shmSt.isSymbolicLink() && shmSt.isDirectory()) {
        candidates.push(join("/dev/shm", `astra-navi-${uidSuffix}`));
      }
    } catch {
      // Fall through to realpath(tmpdir())
    }
  }

  try {
    candidates.push(join(realpathSync(tmpdir()), `astra-navi-shm-${uidSuffix}`));
  } catch {
    candidates.push(join(tmpdir(), `astra-navi-shm-${uidSuffix}`));
  }

  let lastErr: unknown = null;
  for (const dir of candidates) {
    try {
      return ensureOwnerOnlyShmemDir(dir);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new ShmemValidationError("INVALID_PATH", "Unable to provision owner-only OS SHM directory.");
}

/** Allocates a unique symlink-free `0o600` OS shared-memory file path in the per-user runtime dir. */
export function createDefaultOsShmemFilePath(
  prefix = "anhf-v2",
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "anhf-v2";
  const dir = resolveDefaultOsShmemDir(env);
  return join(dir, `${safePrefix}-${process.pid}-${randomBytes(8).toString("hex")}.shm`);
}

function assertSafeShmemFilePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "Refused unsafe SHM file path.");
  }
  if (!isAbsolute(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "SHM file path must be absolute.");
  }
  if (hasTraversalSegment(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "SHM file path must not contain '..' traversal.");
  }
  const parent = dirname(trimmed);
  const ancestors: string[] = [];
  let cur = parent;
  for (;;) {
    ancestors.push(cur);
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(dir);
    } catch {
      throw new ShmemValidationError("INVALID_PATH", `SHM parent directory unavailable: ${dir}`);
    }
    if (st.isSymbolicLink()) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused SHM file under symlinked ancestor directory: ${dir}`,
      );
    }
    if (!st.isDirectory()) {
      throw new ShmemValidationError("INVALID_PATH", `SHM ancestor is not a directory: ${dir}`);
    }
  }
  return trimmed;
}

async function assertOwnerOnlyRegularShmemFile(
  handle: Awaited<ReturnType<typeof openNoFollow>>,
): Promise<void> {
  const st = await handle.stat();
  if (!st.isFile()) {
    throw new ShmemValidationError("INVALID_PATH", "SHM target is not a regular file.");
  }
  if (process.platform !== "win32") {
    if ((st.mode & 0o022) !== 0) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused group/world-writable SHM file (mode ${(st.mode & 0o777).toString(8)}).`,
      );
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new ShmemValidationError("INVALID_PATH", "Refused SHM file not owned by current user.");
    }
  }
}

/**
 * Persists a `ShmemControlPlane` (`64` bytes) or full `ActionCommandRing` (`4,160` bytes)
 * to a symlink-proof owner-only file using `openNoFollow` (never follows links on any OS).
 */
export async function writeShmemRegionFile(
  filePath: string,
  source: ShmemControlPlane | ActionCommandRing,
): Promise<void> {
  const safePath = assertSafeShmemFilePath(filePath);
  const data = source instanceof ActionCommandRing ? source.toRegionBytes() : source.toBytes();
  const handle = await openNoFollow(safePath, fsConstants.O_WRONLY | fsConstants.O_CREAT, 0o600);
  try {
    await assertOwnerOnlyRegularShmemFile(handle);
    const st = await handle.stat();
    let written = 0;
    while (written < data.byteLength) {
      const res = await handle.write(data, written, data.byteLength - written, written);
      if (res.bytesWritten <= 0) break;
      written += res.bytesWritten;
    }
    if (st.size > data.byteLength && data.byteLength === SHMEM_REGION_BYTES) {
      await handle.truncate(data.byteLength);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Reads and validates a `64-byte` `ShmemControlPlane` from a symlink-proof file using `openNoFollow`.
 */
export async function readShmemControlPlaneFile(filePath: string): Promise<ShmemControlPlane> {
  const safePath = assertSafeShmemFilePath(filePath);
  const handle = await openNoFollow(safePath, fsConstants.O_RDONLY);
  try {
    await assertOwnerOnlyRegularShmemFile(handle);
    const buf = Buffer.alloc(SHMEM_CONTROL_PLANE_BYTES);
    const { bytesRead } = await handle.read(buf, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
    if (bytesRead < SHMEM_CONTROL_PLANE_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SHM control plane file truncated (${bytesRead} < ${SHMEM_CONTROL_PLANE_BYTES}).`,
      );
    }
    return ShmemControlPlane.fromBytes(buf);
  } finally {
    await handle.close();
  }
}

/**
 * Reads and validates a full `4,160-byte` `ActionCommandRing` region using `openNoFollow`.
 */
export async function readShmemRegionFile(filePath: string): Promise<ActionCommandRing> {
  const safePath = assertSafeShmemFilePath(filePath);
  const handle = await openNoFollow(safePath, fsConstants.O_RDONLY);
  try {
    await assertOwnerOnlyRegularShmemFile(handle);
    const buf = Buffer.alloc(SHMEM_REGION_BYTES);
    let offset = 0;
    while (offset < SHMEM_REGION_BYTES) {
      const { bytesRead } = await handle.read(buf, offset, SHMEM_REGION_BYTES - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset < SHMEM_REGION_BYTES) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `SHM region file truncated (${offset} < ${SHMEM_REGION_BYTES}).`,
      );
    }
    return ActionCommandRing.fromRegionBytes(buf);
  } finally {
    await handle.close();
  }
}

export interface ZeroCopyDamageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ZeroCopyCaptureDamageMeta {
  readonly frameSeq: number;
  readonly capturedNs: bigint;
  readonly width: number;
  readonly height: number;
  readonly roiHash: bigint;
  readonly transport: "dxgi_nt_handle" | "pipewire_dmabuf" | "pipewire_memfd" | "iosurface_xpc";
  readonly dirtyRects: readonly ZeroCopyDamageRect[];
  readonly moveRectCount: number;
  readonly fastSkip: boolean;
}
