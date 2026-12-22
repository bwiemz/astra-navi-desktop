import type {
  OmniAudioFormat,
  OmniAudioInputPayload,
  OmniAudioValidationCode,
} from "./types.ts";

export const OMNI_AUDIO_MAX_DURATION_SEC = 30;
export const OMNI_AUDIO_MIN_DURATION_SEC = 0.05;
export const OMNI_AUDIO_MIN_SAMPLE_RATE = 8_000;
export const OMNI_AUDIO_MAX_SAMPLE_RATE = 48_000;
export const OMNI_AUDIO_MAX_CHANNELS = 2;
/** 10 MiB hard byte cap (generously covers 30 s of 48 kHz stereo 16-bit PCM = ~5.76 MiB + headers). */
export const OMNI_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
/** Maximum samples per channel (30 s at 48 kHz). */
export const OMNI_AUDIO_MAX_SAMPLES = OMNI_AUDIO_MAX_SAMPLE_RATE * OMNI_AUDIO_MAX_DURATION_SEC;

export class OmniAudioValidationError extends Error {
  readonly code: OmniAudioValidationCode;

  constructor(code: OmniAudioValidationCode, message: string) {
    super(message);
    this.name = "OmniAudioValidationError";
    this.code = code;
  }
}

/**
 * Explicitly zeroes a Buffer, TypedArray, DataView, or ArrayBuffer in RAM (`fill(0)`)
 * so raw audio waveforms do not linger in process memory after inference or validation failure.
 */
export function scrubAudioBuffer(
  buf: ArrayBufferView | ArrayBuffer | null | undefined,
): boolean {
  if (!buf) return false;
  if (buf instanceof ArrayBuffer) {
    new Uint8Array(buf).fill(0);
    return true;
  }
  if (Buffer.isBuffer(buf)) {
    buf.fill(0);
    return true;
  }
  if (ArrayBuffer.isView(buf)) {
    new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(0);
    return true;
  }
  return false;
}

const VALID_OPUS_SAMPLE_RATES = new Set([8_000, 12_000, 16_000, 24_000, 48_000]);

const FORBIDDEN_MAGIC_PREFIXES: readonly { label: string; bytes: readonly number[] }[] = [
  { label: "HTML/XML", bytes: [0x3c, 0x21] }, // <!
  { label: "SVG/XML", bytes: [0x3c, 0x73, 0x76, 0x67] }, // <svg
  { label: "XML", bytes: [0x3c, 0x3f, 0x78, 0x6d, 0x6c] }, // <?xml
  { label: "PDF", bytes: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  { label: "ELF", bytes: [0x7f, 0x45, 0x4c, 0x46] }, // \x7fELF
  { label: "PE/MZ", bytes: [0x4d, 0x5a] }, // MZ
  { label: "PNG", bytes: [0x89, 0x50, 0x4e, 0x47] }, // \x89PNG
  { label: "JPEG", bytes: [0xff, 0xd8, 0xff] },
  { label: "ZIP", bytes: [0x50, 0x4b, 0x03, 0x04] },
];

function startsWithMagic(buf: Buffer, seq: readonly number[]): boolean {
  if (buf.byteLength < seq.length) return false;
  for (let i = 0; i < seq.length; i += 1) {
    if (buf[i] !== seq[i]) return false;
  }
  return true;
}

export function assertNoForbiddenNonAudioMagic(buf: Buffer, format: OmniAudioFormat): void {
  for (const sig of FORBIDDEN_MAGIC_PREFIXES) {
    if (startsWithMagic(buf, sig.bytes)) {
      throw new OmniAudioValidationError(
        format === "opus" ? "invalid-opus-header" : "invalid-wav-header",
        `Refused non-audio ${sig.label} payload disguised as ${format}.`,
      );
    }
  }
}

export interface ParsedAudioHeader {
  sampleRate: number;
  channels: 1 | 2;
  sampleCount: number;
  durationSec: number;
}

export function validateWavHeader(buf: Buffer): ParsedAudioHeader {
  if (buf.byteLength < 44) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      "WAV payload is shorter than the 44-byte RIFF/WAVE header.",
    );
  }
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      "WAV payload does not begin with a valid RIFF/WAVE header.",
    );
  }
  const declaredRiffSize = buf.readUInt32LE(4);
  if (declaredRiffSize < 36 || declaredRiffSize > OMNI_AUDIO_MAX_BYTES) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      `WAV RIFF chunk size (${declaredRiffSize}) is out of bounds.`,
    );
  }

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let foundFmt = false;
  let foundData = false;
  let dataBytes = 0;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (dataStart + chunkSize > buf.byteLength) {
      throw new OmniAudioValidationError(
        "invalid-wav-header",
        `Truncated WAV chunk "${chunkId}" (declared ${chunkSize} bytes, only ${buf.byteLength - dataStart} remaining).`,
      );
    }

    if (chunkId === "fmt ") {
      if (chunkSize < 16) {
        throw new OmniAudioValidationError("invalid-wav-header", "WAV fmt chunk is truncated.");
      }
      audioFormat = buf.readUInt16LE(dataStart);
      channels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
      blockAlign = buf.readUInt16LE(dataStart + 12);
      bitsPerSample = buf.readUInt16LE(dataStart + 14);
      foundFmt = true;
    } else if (chunkId === "data") {
      dataBytes = chunkSize;
      foundData = true;
      break;
    }

    const padded = chunkSize + (chunkSize % 2);
    offset = dataStart + padded;
  }

  if (!foundFmt || !foundData) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      "WAV payload is missing a valid fmt or data chunk.",
    );
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      `Unsupported WAV audio format (${audioFormat}); only PCM (1) and IEEE float (3) are accepted.`,
    );
  }
  if (channels !== 1 && channels !== 2) {
    throw new OmniAudioValidationError(
      "invalid-channels",
      `Unsupported WAV channel count (${channels}); expected 1 or 2.`,
    );
  }
  if (sampleRate < OMNI_AUDIO_MIN_SAMPLE_RATE || sampleRate > OMNI_AUDIO_MAX_SAMPLE_RATE) {
    throw new OmniAudioValidationError(
      "invalid-sample-rate",
      `WAV sample rate (${sampleRate} Hz) outside allowed ${OMNI_AUDIO_MIN_SAMPLE_RATE}–${OMNI_AUDIO_MAX_SAMPLE_RATE} Hz range.`,
    );
  }
  const validBits = audioFormat === 3 ? bitsPerSample === 32 : bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32;
  if (!validBits) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      `Unsupported WAV bit depth (${bitsPerSample}-bit for format ${audioFormat}).`,
    );
  }
  const bytesPerFrame = (bitsPerSample / 8) * channels;
  if (blockAlign !== bytesPerFrame || dataBytes === 0 || dataBytes % bytesPerFrame !== 0) {
    throw new OmniAudioValidationError(
      "invalid-wav-header",
      "WAV data chunk length or blockAlign does not match sample frame size.",
    );
  }

  const sampleCount = dataBytes / bytesPerFrame;
  const durationSec = sampleCount / sampleRate;
  return {
    sampleRate,
    channels,
    sampleCount,
    durationSec,
  };
}

export function validatePcm16Header(
  buf: Buffer,
  sampleRate: number | undefined,
  channels: 1 | 2 | undefined,
): ParsedAudioHeader {
  const ch = channels ?? 1;
  if (ch !== 1 && ch !== 2) {
    throw new OmniAudioValidationError(
      "invalid-channels",
      `Invalid PCM16LE channel count (${String(ch)}); expected 1 or 2.`,
    );
  }
  if (
    typeof sampleRate !== "number" ||
    !Number.isInteger(sampleRate) ||
    sampleRate < OMNI_AUDIO_MIN_SAMPLE_RATE ||
    sampleRate > OMNI_AUDIO_MAX_SAMPLE_RATE
  ) {
    throw new OmniAudioValidationError(
      "invalid-sample-rate",
      `PCM16LE sample rate (${String(sampleRate)}) must be an integer between ${OMNI_AUDIO_MIN_SAMPLE_RATE} and ${OMNI_AUDIO_MAX_SAMPLE_RATE} Hz.`,
    );
  }
  const bytesPerFrame = 2 * ch;
  if (buf.byteLength % bytesPerFrame !== 0) {
    throw new OmniAudioValidationError(
      "invalid-pcm-alignment",
      `PCM16LE byte length (${buf.byteLength}) is not aligned to ${bytesPerFrame}-byte frames.`,
    );
  }
  const sampleCount = buf.byteLength / bytesPerFrame;
  const durationSec = sampleCount / sampleRate;
  return {
    sampleRate,
    channels: ch,
    sampleCount,
    durationSec,
  };
}

function parseOggOpusDuration(buf: Buffer): ParsedAudioHeader {
  // Verify first OggS page contains OpusHead identification header (RFC 7845).
  if (buf.byteLength < 47 || buf.toString("ascii", 0, 4) !== "OggS") {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      "OggOpus payload does not begin with a valid OggS header.",
    );
  }
  const version = buf.readUInt8(4);
  if (version !== 0) {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      `Unsupported Ogg page version (${version}).`,
    );
  }
  const pageSegments = buf.readUInt8(26);
  const headerPayloadOffset = 27 + pageSegments;
  if (headerPayloadOffset + 19 > buf.byteLength) {
    throw new OmniAudioValidationError("invalid-opus-header", "Truncated OggOpus OpusHead page.");
  }
  if (buf.toString("ascii", headerPayloadOffset, headerPayloadOffset + 8) !== "OpusHead") {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      "Ogg container does not contain an OpusHead identification packet.",
    );
  }
  const opusVersion = buf.readUInt8(headerPayloadOffset + 8);
  if ((opusVersion & 0xf0) !== 0) {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      `Unsupported OpusHead major version (${opusVersion}).`,
    );
  }
  const channels = buf.readUInt8(headerPayloadOffset + 9);
  if (channels !== 1 && channels !== 2) {
    throw new OmniAudioValidationError(
      "invalid-channels",
      `Unsupported OggOpus channel count (${channels}); expected 1 or 2.`,
    );
  }
  const preSkip = buf.readUInt16LE(headerPayloadOffset + 10);
  const inputSampleRate = buf.readUInt32LE(headerPayloadOffset + 12);
  const effectiveSampleRate =
    inputSampleRate >= OMNI_AUDIO_MIN_SAMPLE_RATE && inputSampleRate <= OMNI_AUDIO_MAX_SAMPLE_RATE
      ? inputSampleRate
      : 48_000;

  // Walk OggS pages to read the last valid granule position (RFC 7845 granules are always at 48 kHz).
  let offset = 0;
  let maxGranule = 0n;
  let pageCount = 0;
  while (offset + 27 <= buf.byteLength && pageCount < 4096) {
    if (buf.toString("ascii", offset, offset + 4) !== "OggS") {
      throw new OmniAudioValidationError(
        "invalid-opus-header",
        `Corrupted OggS page framing at byte offset ${offset}.`,
      );
    }
    const segCount = buf.readUInt8(offset + 26);
    if (offset + 27 + segCount > buf.byteLength) {
      throw new OmniAudioValidationError("invalid-opus-header", "Truncated Ogg segment table.");
    }
    const granule = buf.readBigInt64LE(offset + 6);
    if (granule > 0n && granule > maxGranule) {
      maxGranule = granule;
    }
    let bodyLen = 0;
    for (let i = 0; i < segCount; i += 1) {
      bodyLen += buf.readUInt8(offset + 27 + i);
    }
    const nextOffset = offset + 27 + segCount + bodyLen;
    if (nextOffset > buf.byteLength) {
      throw new OmniAudioValidationError("invalid-opus-header", "Truncated Ogg page body.");
    }
    offset = nextOffset;
    pageCount += 1;
  }

  const samplesAt48k = maxGranule > BigInt(preSkip) ? Number(maxGranule - BigInt(preSkip)) : 0;
  const durationSec = samplesAt48k > 0 ? samplesAt48k / 48_000 : 0;
  return {
    sampleRate: effectiveSampleRate,
    channels,
    sampleCount: Math.round(durationSec * effectiveSampleRate),
    durationSec,
  };
}

export function validateOpusHeader(
  buf: Buffer,
  sampleRate: number | undefined,
  channels: 1 | 2 | undefined,
  explicitDurationSec: number | undefined,
): ParsedAudioHeader {
  assertNoForbiddenNonAudioMagic(buf, "opus");

  if (buf.byteLength >= 4 && buf.toString("ascii", 0, 4) === "OggS") {
    const parsed = parseOggOpusDuration(buf);
    const resolvedDuration =
      parsed.durationSec > 0
        ? parsed.durationSec
        : typeof explicitDurationSec === "number" && Number.isFinite(explicitDurationSec)
          ? explicitDurationSec
          : 0;
    if (resolvedDuration <= 0) {
      throw new OmniAudioValidationError(
        "invalid-opus-header",
        "OggOpus payload has zero/missing granule duration and no valid explicit durationSec.",
      );
    }
    return {
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
      sampleCount: Math.round(resolvedDuration * parsed.sampleRate),
      durationSec: resolvedDuration,
    };
  }

  // Raw Opus packet (RFC 6716 TOC byte validation + explicit durationSec).
  if (buf.byteLength < 2) {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      "Raw Opus payload is too short to contain a valid RFC 6716 TOC header.",
    );
  }
  const toc = buf.readUInt8(0);
  const frameCode = toc & 0x03;
  // Code 3 arbitrary frame count requires a second header byte with count M in 1..48.
  if (frameCode === 3) {
    const frameCountByte = buf.readUInt8(1);
    const frameCount = frameCountByte & 0x3f;
    if (frameCount < 1 || frameCount > 48) {
      throw new OmniAudioValidationError(
        "invalid-opus-header",
        `Invalid raw Opus RFC 6716 frame count (${frameCount}).`,
      );
    }
  }
  const resolvedSr = sampleRate ?? 48_000;
  if (!VALID_OPUS_SAMPLE_RATES.has(resolvedSr)) {
    throw new OmniAudioValidationError(
      "invalid-sample-rate",
      `Opus sample rate (${resolvedSr} Hz) must be one of 8000, 12000, 16000, 24000, or 48000 Hz.`,
    );
  }
  const ch = channels ?? ((toc & 0x04) !== 0 ? 2 : 1);
  if (ch !== 1 && ch !== 2) {
    throw new OmniAudioValidationError(
      "invalid-channels",
      `Unsupported Opus channel count (${String(ch)}).`,
    );
  }
  if (typeof explicitDurationSec !== "number" || !Number.isFinite(explicitDurationSec)) {
    throw new OmniAudioValidationError(
      "invalid-opus-header",
      "Raw (non-Ogg) Opus payloads must provide a finite durationSec for <= 30 s validation.",
    );
  }
  return {
    sampleRate: resolvedSr,
    channels: ch,
    sampleCount: Math.round(explicitDurationSec * resolvedSr),
    durationSec: explicitDurationSec,
  };
}

/**
 * Runs `fn(payload)` and unconditionally scrubs the payload's audio buffer in `finally`.
 */
export async function withScrubbedOmniAudioPayload<TResult>(
  payload: OmniAudioInputPayload,
  fn: (payload: OmniAudioInputPayload) => Promise<TResult> | TResult,
): Promise<TResult> {
  try {
    return await fn(payload);
  } finally {
    payload.scrub();
  }
}
