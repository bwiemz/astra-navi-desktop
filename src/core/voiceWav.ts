import { spawn } from "node:child_process";

/** Maximum uploaded voice clip size (2 MiB — ~64 seconds of 16 kHz mono 16-bit PCM WAV). */
export const MAX_VOICE_BYTES = 2 * 1024 * 1024;
/** Target sample rate expected by ClipTranscriber (Whisper). */
export const VOICE_SAMPLE_RATE = 16_000;
/** Maximum decoded audio length accepted for transcription (60 seconds at 16 kHz). */
export const MAX_VOICE_SAMPLES = VOICE_SAMPLE_RATE * 60;
const MIN_VOICE_SAMPLES = 800; // 50 ms at 16 kHz

const FFMPEG_MIMES = new Set(["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg"]);
const WAV_MIMES = new Set(["audio/wav", "audio/wave", "audio/x-wav"]);

/** Encodes 16 kHz mono float32 PCM samples (clamped to [-1, 1]) as a 16-bit RIFF/WAVE Buffer. */
export function encodeWav16kMono(samples: Float32Array): Buffer {
  const dataBytes = samples.length * 2;
  const out = Buffer.alloc(44 + dataBytes);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16); // PCM fmt chunk size
  out.writeUInt16LE(1, 20); // AudioFormat = PCM
  out.writeUInt16LE(1, 22); // NumChannels = 1
  out.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  out.writeUInt32LE(VOICE_SAMPLE_RATE * 2, 28); // ByteRate
  out.writeUInt16LE(2, 32); // BlockAlign
  out.writeUInt16LE(16, 34); // BitsPerSample
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const pcm = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, pcm)), 44 + i * 2);
  }
  return out;
}

function readSample(
  data: Buffer,
  offset: number,
  audioFormat: number,
  bitsPerSample: number,
): number {
  if (audioFormat === 3 && bitsPerSample === 32) {
    const val = data.readFloatLE(offset);
    return Number.isFinite(val) ? Math.max(-1, Math.min(1, val)) : 0;
  }
  switch (bitsPerSample) {
    case 8:
      return (data.readUInt8(offset) - 128) / 128;
    case 16:
      return data.readInt16LE(offset) / 32768;
    case 24: {
      const b0 = data.readUInt8(offset);
      const b1 = data.readUInt8(offset + 1);
      const b2 = data.readUInt8(offset + 2);
      const raw = (b2 << 16) | (b1 << 8) | b0;
      const signed = (raw & 0x800000) !== 0 ? raw | ~0xffffff : raw;
      return signed / 8388608;
    }
    case 32:
      return data.readInt32LE(offset) / 2147483648;
    default:
      return 0;
  }
}

/** The samples at another rate, by straight lines between neighbours. */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const outLength = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i += 1) {
    const src = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(src));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = src - i0;
    const a = input[i0] ?? 0;
    const b = input[i1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Decodes a RIFF/WAVE buffer (PCM 8/16/24/32-bit or IEEE float32) to 16 kHz mono Float32Array. */
export function decodeWavTo16kMono(data: Buffer): Float32Array {
  if (
    data.length < 44 ||
    data.toString("ascii", 0, 4) !== "RIFF" ||
    data.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Voice note is not a valid WAV recording.");
  }

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let foundFmt = false;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= data.length) {
    const id = data.toString("ascii", offset, offset + 4);
    const chunkSize = data.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadAvailable = Math.min(chunkSize, data.length - payloadStart);

    if (id === "fmt " && payloadAvailable >= 16) {
      foundFmt = true;
      audioFormat = data.readUInt16LE(payloadStart);
      channels = data.readUInt16LE(payloadStart + 2);
      sampleRate = data.readUInt32LE(payloadStart + 4);
      bitsPerSample = data.readUInt16LE(payloadStart + 14);
      if (audioFormat === 0xfffe && payloadAvailable >= 40) {
        audioFormat = data.readUInt16LE(payloadStart + 24);
      }
    } else if (id === "data" && payloadAvailable > 0) {
      dataOffset = payloadStart;
      dataLength = payloadAvailable;
    }

    if (chunkSize > data.length - payloadStart) break;
    const padded = chunkSize + (chunkSize % 2);
    offset = payloadStart + padded;
  }

  if (!foundFmt || dataOffset < 0) {
    throw new Error("Voice note WAV header is missing format or audio data.");
  }
  if (channels < 1 || channels > 8) {
    throw new Error("Unsupported channel count in voice note.");
  }
  if (sampleRate < 8_000 || sampleRate > 192_000) {
    throw new Error("Unsupported sample rate in voice note.");
  }
  const supportedPcm =
    audioFormat === 1 &&
    (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const supportedFloat = audioFormat === 3 && bitsPerSample === 32;
  if (!supportedPcm && !supportedFloat) {
    throw new Error("Unsupported WAV encoding in voice note.");
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameBytes = bytesPerSample * channels;
  const numFrames = Math.floor(dataLength / frameBytes);
  const estimatedOut = Math.round((numFrames * VOICE_SAMPLE_RATE) / sampleRate);
  if (estimatedOut < MIN_VOICE_SAMPLES) {
    throw new Error("That voice note was too short to hear.");
  }
  if (estimatedOut > MAX_VOICE_SAMPLES) {
    throw new Error("That voice note is longer than the 60-second limit.");
  }

  const mono = new Float32Array(numFrames);
  for (let frame = 0; frame < numFrames; frame += 1) {
    let sum = 0;
    const frameOffset = dataOffset + frame * frameBytes;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += readSample(data, frameOffset + ch * bytesPerSample, audioFormat, bitsPerSample);
    }
    mono[frame] = sum / channels;
  }

  const resampled = resampleLinear(mono, sampleRate, VOICE_SAMPLE_RATE);
  if (resampled.length < MIN_VOICE_SAMPLES) {
    throw new Error("That voice note was too short to hear.");
  }
  if (resampled.length > MAX_VOICE_SAMPLES) {
    throw new Error("That voice note is longer than the 60-second limit.");
  }
  return resampled;
}

function transcodeViaFfmpeg(
  data: Buffer,
  options?: { minSamples?: number; signal?: AbortSignal },
): Promise<Float32Array> {
  const minSamples = options?.minSamples ?? MIN_VOICE_SAMPLES;
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(new Error("Voice note decoding aborted."));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-ar",
        String(VOICE_SAMPLE_RATE),
        "-ac",
        "1",
        "-f",
        "f32le",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const maxBytes = MAX_VOICE_SAMPLES * 4;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const onAbort = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finishError(new Error("Voice note decoding aborted."));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finishError(new Error("Voice note took too long to decode."));
    }, 15_000);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      finishError(
        new Error(
          missing
            ? "Compressed voice clips need ffmpeg installed; send WAV audio instead."
            : "Could not start audio decoder for voice note.",
        ),
      );
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finishError(new Error("That voice note is longer than the 60-second limit."));
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => {
      if (settled) return;
      cleanup();
      if (code !== 0) {
        settled = true;
        reject(new Error("Could not decode that audio recording."));
        return;
      }
      const raw = Buffer.concat(chunks);
      const usableBytes = raw.length - (raw.length % 4);
      const samples = new Float32Array(usableBytes / 4);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = raw.readFloatLE(i * 4);
      }
      if (samples.length < minSamples) {
        settled = true;
        reject(new Error("That voice note was too short to hear."));
        return;
      }
      settled = true;
      resolve(samples);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(data);
  });
}

let oggCrcTable: Uint32Array | null = null;

function makeOggCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let j = 0; j < 8; j += 1) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table[i] = r >>> 0;
  }
  return table;
}

function oggCrc32(buf: Buffer): number {
  const table = (oggCrcTable ??= makeOggCrcTable());
  let crc = 0;
  for (let i = 0; i < buf.length; i += 1) {
    crc = ((crc << 8) ^ (table[((crc >>> 24) ^ (buf[i] ?? 0)) & 0xff] ?? 0)) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage(
  payload: Buffer,
  opts: { headerType: number; granulePosition: bigint; serial: number; sequence: number },
): Buffer {
  const fullSegs = Math.floor(payload.length / 255);
  const rem = payload.length % 255;
  const segCount = fullSegs + 1;
  if (segCount > 255) {
    throw new Error("Opus packet exceeds single Ogg page segment limit.");
  }
  const page = Buffer.alloc(27 + segCount + payload.length);
  page.write("OggS", 0, "ascii");
  page.writeUInt8(0, 4);
  page.writeUInt8(opts.headerType & 0xff, 5);
  page.writeBigInt64LE(opts.granulePosition, 6);
  page.writeUInt32LE(opts.serial >>> 0, 14);
  page.writeUInt32LE(opts.sequence >>> 0, 18);
  page.writeUInt32LE(0, 22);
  page.writeUInt8(segCount, 26);
  for (let i = 0; i < fullSegs; i += 1) {
    page.writeUInt8(255, 27 + i);
  }
  page.writeUInt8(rem, 27 + fullSegs);
  payload.copy(page, 27 + segCount);
  page.writeUInt32LE(oggCrc32(page), 22);
  return page;
}

/**
 * Encapsulates raw mono Opus packets (e.g. 20 ms 48 kHz frames from Android `MediaCodec` or
 * iOS `AVAudioConverter`) into an RFC 7845 OggOpus stream so `ffmpeg` can decode them cleanly.
 */
export function wrapRawOpusPacketsInOgg(
  packets: readonly Buffer[],
  options?: { sampleRate?: number; frameMs?: number },
): Buffer {
  const inputSampleRate = options?.sampleRate ?? 48_000;
  const frameMs = Math.max(2.5, Math.min(120, options?.frameMs ?? 20));
  const ticksPerFrame = BigInt(Math.max(1, Math.round((48_000 * frameMs) / 1000)));
  const serial = 0x41535452;

  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "ascii");
  opusHead.writeUInt8(1, 8); // version
  opusHead.writeUInt8(1, 9); // mono
  opusHead.writeUInt16LE(0, 10); // pre-skip
  opusHead.writeUInt32LE(inputSampleRate >>> 0, 12);
  opusHead.writeInt16LE(0, 16); // output gain
  opusHead.writeUInt8(0, 18); // channel mapping family 0

  const vendor = Buffer.from("astra", "ascii");
  const opusTags = Buffer.alloc(8 + 4 + vendor.length + 4);
  opusTags.write("OpusTags", 0, "ascii");
  opusTags.writeUInt32LE(vendor.length, 8);
  vendor.copy(opusTags, 12);
  opusTags.writeUInt32LE(0, 12 + vendor.length);

  const pages: Buffer[] = [
    buildOggPage(opusHead, { headerType: 0x02, granulePosition: 0n, serial, sequence: 0 }),
    buildOggPage(opusTags, { headerType: 0x00, granulePosition: 0n, serial, sequence: 1 }),
  ];

  const nonEmpty = packets.filter((p) => p.length > 0);
  let granule = 0n;
  for (let i = 0; i < nonEmpty.length; i += 1) {
    const packet = nonEmpty[i];
    if (!packet) continue;
    granule += ticksPerFrame;
    const isLast = i === nonEmpty.length - 1;
    pages.push(
      buildOggPage(packet, {
        headerType: isLast ? 0x04 : 0x00,
        granulePosition: granule,
        serial,
        sequence: i + 2,
      }),
    );
  }
  return Buffer.concat(pages);
}

/**
 * Decodes streamed raw Opus packets (or already-Ogg-encapsulated Opus frames) into
 * 16 kHz mono float32 PCM samples suitable for `ClipTranscriber` (`onVoice`).
 */
export async function decodeOpusFramesTo16kMono(
  packets: readonly Buffer[],
  options?: { sampleRate?: number; frameMs?: number; signal?: AbortSignal },
): Promise<Float32Array> {
  const nonEmpty = packets.filter((p) => p.length > 0);
  if (nonEmpty.length === 0) {
    throw new Error("Opus voice stream contained no audio frames.");
  }
  let totalBytes = 0;
  for (const p of nonEmpty) totalBytes += p.length;
  if (totalBytes > MAX_VOICE_BYTES) {
    throw new Error("Voice stream exceeded the 2 MB size limit.");
  }
  const first = nonEmpty[0];
  const isAlreadyOgg = first !== undefined && first.length >= 4 && first.toString("ascii", 0, 4) === "OggS";
  const container = isAlreadyOgg
    ? Buffer.concat(nonEmpty)
    : wrapRawOpusPacketsInOgg(nonEmpty, options);
  return transcodeViaFfmpeg(container, { minSamples: 1, signal: options?.signal });
}

/** Validates and decodes an uploaded voice note buffer into 16 kHz mono float32 PCM samples. */
export async function decodeAudioTo16kMono(
  data: Buffer,
  contentType: string,
): Promise<Float32Array> {
  if (data.length === 0) throw new Error("Voice note was empty.");
  if (data.length > MAX_VOICE_BYTES) {
    throw new Error("Voice note exceeded the 2 MB size limit.");
  }
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const isWavBytes =
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WAVE";

  if (WAV_MIMES.has(mime) || (isWavBytes && (mime === "" || mime === "application/octet-stream"))) {
    return decodeWavTo16kMono(data);
  }
  if (FFMPEG_MIMES.has(mime)) {
    return transcodeViaFfmpeg(data);
  }
  throw new Error("Send voice notes as WAV audio (or WebM/OGG when ffmpeg is installed).");
}
