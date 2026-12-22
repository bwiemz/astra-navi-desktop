import type { BinaryAudioPcmChunk, DecodedNativeFrame, NativeFrame, NativeFrameTypeCode } from "./types.ts";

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

export type { NativeFrameTypeCode };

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
