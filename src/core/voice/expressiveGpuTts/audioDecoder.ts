import { ExpressiveGpuTtsError, MAX_WAV_HEADER_SCAN_BYTES } from "./errors.ts";
import type { DecodedPcmFrame } from "./types.ts";

function decodePcm16InterleavedToMono(
  bytes: Uint8Array,
  channels: number,
): Float32Array {
  const safeChannels = Math.max(1, channels);
  const frameBytes = safeChannels * 2;
  const frameCount = Math.floor(bytes.byteLength / frameBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, frameCount * frameBytes);
  const out = new Float32Array(frameCount);
  if (safeChannels === 1) {
    for (let i = 0; i < frameCount; i += 1) {
      out[i] = view.getInt16(i * 2, true) / 32768;
    }
    return out;
  }
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const base = i * frameBytes;
    for (let ch = 0; ch < safeChannels; ch += 1) {
      sum += view.getInt16(base + ch * 2, true) / 32768;
    }
    out[i] = sum / safeChannels;
  }
  return out;
}

/**
 * Incremental decoder handling both raw `pcm_s16le` byte streams and streaming `RIFF/WAVE`
 * responses (including split headers and extra chunks before `"data"`).
 */
export class StreamingAudioChunkDecoder {
  private readonly defaultSampleRate: number;
  private mode: "detect" | "wav-header" | "pcm";
  private headerBuf: Buffer = Buffer.alloc(0);
  private carry: Buffer = Buffer.alloc(0);
  private sampleRate: number;
  private channels = 1;
  private remainingWavDataBytes: number | null = null;

  constructor(options: { defaultSampleRate: number; expectedFormat: "pcm_s16le" | "wav" }) {
    this.defaultSampleRate = Math.max(8_000, Math.round(options.defaultSampleRate));
    this.sampleRate = this.defaultSampleRate;
    this.mode = options.expectedFormat === "wav" ? "wav-header" : "detect";
  }

  push(chunk: Uint8Array): DecodedPcmFrame | null {
    if (chunk.byteLength === 0) return null;
    let incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    if (this.mode === "detect") {
      this.headerBuf = Buffer.concat([this.headerBuf, incoming]);
      const riffMagic = Buffer.from("RIFF", "ascii");
      const checkLen = Math.min(4, this.headerBuf.length);
      let couldBeRiff = true;
      for (let i = 0; i < checkLen; i += 1) {
        if (this.headerBuf[i] !== riffMagic[i]) {
          couldBeRiff = false;
          break;
        }
      }
      if (couldBeRiff && this.headerBuf.length < 4) return null;
      if (couldBeRiff && this.headerBuf.length >= 4) {
        this.mode = "wav-header";
        incoming = this.headerBuf;
        this.headerBuf = Buffer.alloc(0);
      } else {
        this.mode = "pcm";
        incoming = this.headerBuf;
        this.headerBuf = Buffer.alloc(0);
      }
    }

    if (this.mode === "wav-header") {
      this.headerBuf = Buffer.concat([this.headerBuf, incoming]);
      const parsed = this.tryParseWavHeader(this.headerBuf);
      if (!parsed) {
        if (this.headerBuf.length > MAX_WAV_HEADER_SCAN_BYTES) {
          throw new ExpressiveGpuTtsError("http-error", "Malformed or truncated WAV header from TTS server.");
        }
        return null;
      }
      this.sampleRate = parsed.sampleRate;
      this.channels = parsed.channels;
      this.remainingWavDataBytes = parsed.dataSize > 0 && parsed.dataSize < 0x7fffffff ? parsed.dataSize : null;
      this.mode = "pcm";
      incoming = this.headerBuf.subarray(parsed.dataOffset);
      this.headerBuf = Buffer.alloc(0);
      if (incoming.length === 0) return null;
    }

    if (this.remainingWavDataBytes !== null) {
      if (this.remainingWavDataBytes <= 0) return null;
      if (incoming.length > this.remainingWavDataBytes) {
        incoming = incoming.subarray(0, this.remainingWavDataBytes);
      }
      this.remainingWavDataBytes -= incoming.length;
    }

    const combined = this.carry.length > 0 ? Buffer.concat([this.carry, incoming]) : incoming;
    const frameBytes = this.channels * 2;
    const usable = combined.length - (combined.length % frameBytes);
    this.carry = combined.subarray(usable);
    if (usable === 0) return null;

    const samples = decodePcm16InterleavedToMono(combined.subarray(0, usable), this.channels);
    if (samples.length === 0) return null;
    return { samples, sampleRate: this.sampleRate };
  }

  private tryParseWavHeader(
    buf: Buffer,
  ): { sampleRate: number; channels: number; dataOffset: number; dataSize: number } | null {
    if (buf.length < 12) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WAVE") {
      throw new ExpressiveGpuTtsError("http-error", "Expected RIFF/WAVE header from expressive TTS endpoint.");
    }
    let offset = 12;
    let sampleRate = this.defaultSampleRate;
    let channels = 1;

    while (offset + 8 <= buf.length) {
      const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;

      if (chunkId === "fmt ") {
        if (bodyStart + chunkSize > buf.length) return null;
        if (chunkSize >= 16) {
          const audioFormat = buf.readUInt16LE(bodyStart);
          channels = buf.readUInt16LE(bodyStart + 2);
          sampleRate = buf.readUInt32LE(bodyStart + 4);
          const bitsPerSample = buf.readUInt16LE(bodyStart + 14);
          if (audioFormat !== 1 || bitsPerSample !== 16) {
            throw new ExpressiveGpuTtsError(
              "http-error",
              `Unsupported WAV encoding (format=${audioFormat}, bits=${bitsPerSample}); expected 16-bit PCM.`,
            );
          }
        }
      } else if (chunkId === "data") {
        return {
          sampleRate: sampleRate > 0 ? sampleRate : this.defaultSampleRate,
          channels: Math.max(1, Math.min(8, channels)),
          dataOffset: bodyStart,
          dataSize: chunkSize,
        };
      }

      const padded = chunkSize + (chunkSize % 2);
      if (bodyStart + padded > buf.length) return null;
      offset = bodyStart + padded;
    }

    return null;
  }
}
