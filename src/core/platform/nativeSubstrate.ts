import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import { windowsSystemProgram } from "../windowsPrograms.ts";

// ---------- Unified Binary Framing Protocol (ANHF v1) ----------

export const NATIVE_FRAME_MAGIC_ASCII = "ANHF" as const;
export const NATIVE_FRAME_MAGIC = Buffer.from(NATIVE_FRAME_MAGIC_ASCII, "ascii");
export const NATIVE_PROTOCOL_VERSION = 1 as const;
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
  if (version !== NATIVE_PROTOCOL_VERSION) {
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
  if (version !== NATIVE_PROTOCOL_VERSION) {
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
  onDegraded?: (reason: string) => void;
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
  private readonly onDegraded?: (reason: string) => void;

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
    this.onDegraded = options.onDegraded;
    this.decoder = new NativeFrameDecoder(this.maxFrameBytes);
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
