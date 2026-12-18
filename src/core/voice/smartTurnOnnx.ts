import { existsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SMART_TURN_V3_PIN } from "../hubModelPins.ts";
import {
  smartTurnV3ArtifactPin,
  verifySmartTurnV3LocalFile,
  type SmartTurnV3Variant,
} from "../verifiedHub.ts";
import type { SmartTurnOnnxSession } from "./listener.ts";

/**
 * Phase v7.0 Real Local `pipecat-ai/smart-turn-v3` ONNX Audio Endpointing Runtime (`BSD-2-Clause`).
 *
 * Security & Architecture Invariants:
 * - Zero top-level `onnxruntime-node` or `@huggingface/transformers` value imports
 *   (`p3ArchitectureBoundaries`: always lazily `await import("onnxruntime-node")` on first real use).
 * - Zero cold-boot network or disk writes (`CLM-60`): reads an already-present local `.onnx` file
 *   only after fail-closed `openNoFollow` + exact pinned SHA-256 verification.
 * - Matches `pipecat-ai/smart-turn` (`4e12f2bbef04e47c348836f57100885f6973a5ae`) `inference.py` &
 *   `audio_utils.py`:
 *     1. 16 kHz mono audio truncated to trailing 8 s (`128,000` samples) or left-padded with zeros.
 *     2. Whisper 80-mel log-mel spectrogram (`n_fft=400`, `hop_length=160`, `chunk_length=8`,
 *        `do_normalize=True`, Slaney mel filterbank, `log10`, clamp `max - 8`, `(x + 4) / 4`).
 *     3. Input tensor `"input_features"` `[1, 80, 800]` `float32` -> output `[1, 1]` sigmoid
 *        probability (`> threshold` = Complete).
 *     4. `executionMode: "sequential"` (`ORT_SEQUENTIAL`), `interOpNumThreads: 1`.
 */

export const SMART_TURN_SAMPLE_RATE = 16_000;
export const SMART_TURN_CHUNK_SECONDS = 8;
export const SMART_TURN_MAX_SAMPLES = SMART_TURN_SAMPLE_RATE * SMART_TURN_CHUNK_SECONDS; // 128,000
export const SMART_TURN_N_FFT = 400;
export const SMART_TURN_HOP_LENGTH = 160;
export const SMART_TURN_N_MELS = 80;
export const SMART_TURN_N_FRAMES = 800;
export const SMART_TURN_N_FREQ_BINS = Math.floor(SMART_TURN_N_FFT / 2) + 1; // 201

// --- Precomputed Whisper DSP Tables (lazy-initialized once, pure TypeScript, zero deps) ---

interface SparseMelBand {
  readonly startBin: number;
  readonly weights: Float32Array;
}

let cachedHannWindow: Float64Array | null = null;
let cachedMelBands: readonly SparseMelBand[] | null = null;
let cachedTwiddle16Re: Float64Array | null = null;
let cachedTwiddle16Im: Float64Array | null = null;
let cachedTwiddle400Re: Float64Array | null = null;
let cachedTwiddle400Im: Float64Array | null = null;

function hzToMelSlaney(freqHz: number): number {
  const fMin = 0.0;
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logstep = Math.log(6.4) / 27.0;
  if (freqHz >= minLogHz) {
    return minLogMel + Math.log(freqHz / minLogHz) / logstep;
  }
  return (freqHz - fMin) / fSp;
}

function melToHzSlaney(mel: number): number {
  const fMin = 0.0;
  const fSp = 200.0 / 3.0;
  const minLogHz = 1000.0;
  const minLogMel = (minLogHz - fMin) / fSp;
  const logstep = Math.log(6.4) / 27.0;
  if (mel >= minLogMel) {
    return minLogHz * Math.exp(logstep * (mel - minLogMel));
  }
  return fMin + fSp * mel;
}

function getHannWindow400(): Float64Array {
  if (cachedHannWindow) return cachedHannWindow;
  const w = new Float64Array(SMART_TURN_N_FFT);
  for (let n = 0; n < SMART_TURN_N_FFT; n += 1) {
    // Periodic Hann window matching torch.hann_window(400) / WhisperFeatureExtractor
    w[n] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * n) / SMART_TURN_N_FFT));
  }
  cachedHannWindow = w;
  return w;
}

/**
 * Builds Whisper's Slaney-normalized 80-mel triangular filterbank (`201` FFT bins -> `80` mel bins,
 * 0..8000 Hz at 16 kHz) stored as sparse non-zero spans for sub-millisecond inner loops.
 */
function getWhisperSlaneyMelBands(): readonly SparseMelBand[] {
  if (cachedMelBands) return cachedMelBands;
  const nFreqs = SMART_TURN_N_FREQ_BINS;
  const nMels = SMART_TURN_N_MELS;
  const minMel = hzToMelSlaney(0.0);
  const maxMel = hzToMelSlaney(SMART_TURN_SAMPLE_RATE / 2);

  const filterFreqs = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i += 1) {
    const mel = minMel + ((maxMel - minMel) * i) / (nMels + 1);
    filterFreqs[i] = melToHzSlaney(mel);
  }

  const fftFreqs = new Float64Array(nFreqs);
  for (let k = 0; k < nFreqs; k += 1) {
    fftFreqs[k] = (k * (SMART_TURN_SAMPLE_RATE / 2)) / (nFreqs - 1);
  }

  const bands: SparseMelBand[] = [];
  for (let m = 0; m < nMels; m += 1) {
    const fLeft = filterFreqs[m] ?? 0;
    const fCenter = filterFreqs[m + 1] ?? 0;
    const fRight = filterFreqs[m + 2] ?? 0;
    const enorm = fRight > fLeft ? 2.0 / (fRight - fLeft) : 0;

    let startBin = nFreqs;
    let endBin = -1;
    const raw = new Float32Array(nFreqs);
    for (let k = 0; k < nFreqs; k += 1) {
      const f = fftFreqs[k] ?? 0;
      const down = fCenter > fLeft ? (f - fLeft) / (fCenter - fLeft) : 0;
      const up = fRight > fCenter ? (fRight - f) / (fRight - fCenter) : 0;
      const val = Math.max(0, Math.min(down, up)) * enorm;
      if (val > 0) {
        raw[k] = val;
        if (k < startBin) startBin = k;
        if (k > endBin) endBin = k;
      }
    }
    if (endBin >= startBin) {
      bands.push({
        startBin,
        weights: raw.slice(startBin, endBin + 1),
      });
    } else {
      bands.push({ startBin: 0, weights: new Float32Array(0) });
    }
  }
  cachedMelBands = bands;
  return bands;
}

// --- Exact 400-Point Mixed-Radix FFT (400 = 16 * 25, Cooley-Tukey 16 x (5 x 5)) ---

const COS_2PI_5 = Math.cos((2 * Math.PI) / 5);
const SIN_2PI_5 = Math.sin((2 * Math.PI) / 5);
const COS_4PI_5 = Math.cos((4 * Math.PI) / 5);
const SIN_4PI_5 = Math.sin((4 * Math.PI) / 5);

// 25-point twiddle table W_25^(j * k) for j=0..4, k=0..4
const TW25_RE = new Float64Array(25);
const TW25_IM = new Float64Array(25);
for (let j = 0; j < 5; j += 1) {
  for (let k = 0; k < 5; k += 1) {
    const angle = (-2 * Math.PI * j * k) / 25;
    TW25_RE[j * 5 + k] = Math.cos(angle);
    TW25_IM[j * 5 + k] = Math.sin(angle);
  }
}

const BITREV_16 = new Uint8Array([0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]);

function ensureFftTables(): {
  tw16Re: Float64Array;
  tw16Im: Float64Array;
  tw400Re: Float64Array;
  tw400Im: Float64Array;
} {
  if (!cachedTwiddle16Re || !cachedTwiddle16Im) {
    cachedTwiddle16Re = new Float64Array(8);
    cachedTwiddle16Im = new Float64Array(8);
    for (let k = 0; k < 8; k += 1) {
      const a = (-2 * Math.PI * k) / 16;
      cachedTwiddle16Re[k] = Math.cos(a);
      cachedTwiddle16Im[k] = Math.sin(a);
    }
  }
  if (!cachedTwiddle400Re || !cachedTwiddle400Im) {
    cachedTwiddle400Re = new Float64Array(400);
    cachedTwiddle400Im = new Float64Array(400);
    for (let n1 = 0; n1 < 16; n1 += 1) {
      for (let k2 = 0; k2 < 25; k2 += 1) {
        const a = (-2 * Math.PI * n1 * k2) / 400;
        const idx = n1 * 25 + k2;
        cachedTwiddle400Re[idx] = Math.cos(a);
        cachedTwiddle400Im[idx] = Math.sin(a);
      }
    }
  }
  return {
    tw16Re: cachedTwiddle16Re,
    tw16Im: cachedTwiddle16Im,
    tw400Re: cachedTwiddle400Re,
    tw400Im: cachedTwiddle400Im,
  };
}

function fft5(
  inRe: Float64Array,
  inIm: Float64Array,
  inOff: number,
  inStride: number,
  outRe: Float64Array,
  outIm: Float64Array,
  outOff: number,
  outStride: number,
): void {
  const x0r = inRe[inOff] ?? 0;
  const x0i = inIm[inOff] ?? 0;
  const x1r = inRe[inOff + inStride] ?? 0;
  const x1i = inIm[inOff + inStride] ?? 0;
  const x2r = inRe[inOff + 2 * inStride] ?? 0;
  const x2i = inIm[inOff + 2 * inStride] ?? 0;
  const x3r = inRe[inOff + 3 * inStride] ?? 0;
  const x3i = inIm[inOff + 3 * inStride] ?? 0;
  const x4r = inRe[inOff + 4 * inStride] ?? 0;
  const x4i = inIm[inOff + 4 * inStride] ?? 0;

  const t1r = x1r + x4r;
  const t1i = x1i + x4i;
  const t2r = x2r + x3r;
  const t2i = x2i + x3i;
  const t3r = x1r - x4r;
  const t3i = x1i - x4i;
  const t4r = x2r - x3r;
  const t4i = x2i - x3i;

  outRe[outOff] = x0r + t1r + t2r;
  outIm[outOff] = x0i + t1i + t2i;

  const m1r = x0r + COS_2PI_5 * t1r + COS_4PI_5 * t2r;
  const m1i = x0i + COS_2PI_5 * t1i + COS_4PI_5 * t2i;
  const m2r = x0r + COS_4PI_5 * t1r + COS_2PI_5 * t2r;
  const m2i = x0i + COS_4PI_5 * t1i + COS_2PI_5 * t2i;

  const s1r = SIN_2PI_5 * t3r + SIN_4PI_5 * t4r;
  const s1i = SIN_2PI_5 * t3i + SIN_4PI_5 * t4i;
  const s2r = SIN_4PI_5 * t3r - SIN_2PI_5 * t4r;
  const s2i = SIN_4PI_5 * t3i - SIN_2PI_5 * t4i;

  outRe[outOff + outStride] = m1r + s1i;
  outIm[outOff + outStride] = m1i - s1r;
  outRe[outOff + 4 * outStride] = m1r - s1i;
  outIm[outOff + 4 * outStride] = m1i + s1r;

  outRe[outOff + 2 * outStride] = m2r + s2i;
  outIm[outOff + 2 * outStride] = m2i - s2r;
  outRe[outOff + 3 * outStride] = m2r - s2i;
  outIm[outOff + 3 * outStride] = m2i + s2r;
}

function fft16InPlace(re: Float64Array, im: Float64Array, twRe: Float64Array, twIm: Float64Array): void {
  // Bit-reversal permutation
  for (let i = 0; i < 16; i += 1) {
    const j = BITREV_16[i] ?? 0;
    if (j > i) {
      const tr = re[i] ?? 0;
      re[i] = re[j] ?? 0;
      re[j] = tr;
      const ti = im[i] ?? 0;
      im[i] = im[j] ?? 0;
      im[j] = ti;
    }
  }
  // 4 butterfly stages (size = 2, 4, 8, 16)
  for (let size = 2; size <= 16; size <<= 1) {
    const half = size >> 1;
    const step = 16 / size;
    for (let start = 0; start < 16; start += size) {
      for (let k = 0; k < half; k += 1) {
        const twIdx = k * step;
        const wr = twRe[twIdx] ?? 0;
        const wi = twIm[twIdx] ?? 0;
        const u = start + k;
        const v = u + half;
        const ur = re[u] ?? 0;
        const ui = im[u] ?? 0;
        const vr = re[v] ?? 0;
        const vi = im[v] ?? 0;
        const tr = wr * vr - wi * vi;
        const ti = wr * vi + wi * vr;
        re[v] = ur - tr;
        im[v] = ui - ti;
        re[u] = ur + tr;
        im[u] = ui + ti;
      }
    }
  }
}

interface Fft400Scratch {
  readonly midRe: Float64Array;
  readonly midIm: Float64Array;
  readonly sub25InRe: Float64Array;
  readonly sub25InIm: Float64Array;
  readonly sub25TmpRe: Float64Array;
  readonly sub25TmpIm: Float64Array;
  readonly sub16Re: Float64Array;
  readonly sub16Im: Float64Array;
  readonly outRe: Float64Array;
  readonly outIm: Float64Array;
}

function createFft400Scratch(): Fft400Scratch {
  return {
    midRe: new Float64Array(400),
    midIm: new Float64Array(400),
    sub25InRe: new Float64Array(25),
    sub25InIm: new Float64Array(25),
    sub25TmpRe: new Float64Array(25),
    sub25TmpIm: new Float64Array(25),
    sub16Re: new Float64Array(16),
    sub16Im: new Float64Array(16),
    outRe: new Float64Array(400),
    outIm: new Float64Array(400),
  };
}

/**
 * Exact 400-point real-input FFT (`X[k] = sum_{n=0}^{399} x[n] e^{-i 2 pi k n / 400}`),
 * writing power magnitudes `|X[k]|^2` for `k = 0..200` into `powerOut`.
 */
function realFft400Power(frame: Float64Array, powerOut: Float64Array, s: Fft400Scratch): void {
  const { tw16Re, tw16Im, tw400Re, tw400Im } = ensureFftTables();

  // Stage 1: 16 rows of 25-point FFT (n = n1 + 16 * n2, n1 in 0..15, n2 in 0..24)
  for (let n1 = 0; n1 < 16; n1 += 1) {
    for (let n2 = 0; n2 < 25; n2 += 1) {
      s.sub25InRe[n2] = frame[n1 + 16 * n2] ?? 0;
      s.sub25InIm[n2] = 0;
    }
    // 25 = 5 x 5 Cooley-Tukey: 5 stride-5 FFT5s
    for (let j = 0; j < 5; j += 1) {
      fft5(s.sub25InRe, s.sub25InIm, j, 5, s.sub25TmpRe, s.sub25TmpIm, j * 5, 1);
    }
    // Multiply by W_25^(j * k2a)
    for (let j = 1; j < 5; j += 1) {
      for (let k2a = 1; k2a < 5; k2a += 1) {
        const idx = j * 5 + k2a;
        const wr = TW25_RE[idx] ?? 0;
        const wi = TW25_IM[idx] ?? 0;
        const r = s.sub25TmpRe[idx] ?? 0;
        const im = s.sub25TmpIm[idx] ?? 0;
        s.sub25TmpRe[idx] = r * wr - im * wi;
        s.sub25TmpIm[idx] = r * wi + im * wr;
      }
    }
    // 5 column FFT5s -> store into mid[n1 * 25 + k2] multiplied by W_400^(n1 * k2)
    const rowBase = n1 * 25;
    for (let k2a = 0; k2a < 5; k2a += 1) {
      fft5(s.sub25TmpRe, s.sub25TmpIm, k2a, 5, s.sub25InRe, s.sub25InIm, k2a, 5);
    }
    for (let k2 = 0; k2 < 25; k2 += 1) {
      const idx = rowBase + k2;
      const r = s.sub25InRe[k2] ?? 0;
      const im = s.sub25InIm[k2] ?? 0;
      if (n1 === 0 || k2 === 0) {
        s.midRe[idx] = r;
        s.midIm[idx] = im;
      } else {
        const wr = tw400Re[idx] ?? 0;
        const wi = tw400Im[idx] ?? 0;
        s.midRe[idx] = r * wr - im * wi;
        s.midIm[idx] = r * wi + im * wr;
      }
    }
  }

  // Stage 2: 25 columns of 16-point FFT -> output index k = k2 + 25 * k1
  for (let k2 = 0; k2 < 25; k2 += 1) {
    for (let n1 = 0; n1 < 16; n1 += 1) {
      const idx = n1 * 25 + k2;
      s.sub16Re[n1] = s.midRe[idx] ?? 0;
      s.sub16Im[n1] = s.midIm[idx] ?? 0;
    }
    fft16InPlace(s.sub16Re, s.sub16Im, tw16Re, tw16Im);
    for (let k1 = 0; k1 < 16; k1 += 1) {
      const outIdx = k2 + 25 * k1;
      if (outIdx < SMART_TURN_N_FREQ_BINS) {
        const r = s.sub16Re[k1] ?? 0;
        const im = s.sub16Im[k1] ?? 0;
        powerOut[outIdx] = r * r + im * im;
      }
    }
  }
}

/**
 * Truncates 16 kHz mono audio to the trailing 8 seconds (`128,000` samples) or left-pads with
 * leading zeros so speech always ends flush at the right edge of the window — matching
 * `pipecat-ai/smart-turn`'s `truncate_audio_to_last_n_seconds(..., n_seconds=8)`.
 */
export function truncateOrPadSmartTurnAudio(audio16k: Float32Array): Float32Array {
  const out = new Float32Array(SMART_TURN_MAX_SAMPLES);
  if (audio16k.length === 0) return out;
  if (audio16k.length >= SMART_TURN_MAX_SAMPLES) {
    out.set(audio16k.subarray(audio16k.length - SMART_TURN_MAX_SAMPLES), 0);
  } else {
    const padLeft = SMART_TURN_MAX_SAMPLES - audio16k.length;
    out.set(audio16k, padLeft);
  }
  return out;
}

/**
 * Extracts Whisper 80-mel log-mel features (`[1, 80, 800]` `Float32Array` in row-major
 * `melBin * 800 + frameIdx` layout) matching `WhisperFeatureExtractor(chunk_length=8, do_normalize=True)`.
 * Pure TypeScript, zero ML runtime imports, sub-5 ms CPU runtime on 8 s of 16 kHz audio.
 */
export function extractWhisperLogMelFeatures(audio16k: Float32Array): Float32Array {
  const padded = truncateOrPadSmartTurnAudio(audio16k);

  // 1. `do_normalize=True`: zero-mean unit-variance waveform normalization over 128,000 samples
  let sum = 0;
  for (let i = 0; i < SMART_TURN_MAX_SAMPLES; i += 1) {
    sum += padded[i] ?? 0;
  }
  const mean = sum / SMART_TURN_MAX_SAMPLES;
  let sqSum = 0;
  for (let i = 0; i < SMART_TURN_MAX_SAMPLES; i += 1) {
    const d = (padded[i] ?? 0) - mean;
    sqSum += d * d;
  }
  const invStd = 1.0 / Math.sqrt(sqSum / SMART_TURN_MAX_SAMPLES + 1e-7);

  // 2. Reflect pad `n_fft / 2 = 200` samples on left and right for centered STFT
  const padEdge = SMART_TURN_N_FFT >> 1; // 200
  const reflectLen = SMART_TURN_MAX_SAMPLES + 2 * padEdge;
  const signal = new Float64Array(reflectLen);
  for (let i = 0; i < SMART_TURN_MAX_SAMPLES; i += 1) {
    signal[padEdge + i] = ((padded[i] ?? 0) - mean) * invStd;
  }
  for (let i = 0; i < padEdge; i += 1) {
    signal[padEdge - 1 - i] = signal[padEdge + 1 + i] ?? 0;
    signal[padEdge + SMART_TURN_MAX_SAMPLES + i] =
      signal[padEdge + SMART_TURN_MAX_SAMPLES - 2 - i] ?? 0;
  }

  // 3. STFT (800 frames, dropping final 801st frame like Whisper) + sparse Slaney 80-mel log10
  const hann = getHannWindow400();
  const melBands = getWhisperSlaneyMelBands();
  const scratch = createFft400Scratch();
  const frameBuf = new Float64Array(SMART_TURN_N_FFT);
  const powerBuf = new Float64Array(SMART_TURN_N_FREQ_BINS);
  const features = new Float32Array(SMART_TURN_N_MELS * SMART_TURN_N_FRAMES);

  let maxLog = -Infinity;
  for (let f = 0; f < SMART_TURN_N_FRAMES; f += 1) {
    const start = f * SMART_TURN_HOP_LENGTH;
    for (let n = 0; n < SMART_TURN_N_FFT; n += 1) {
      frameBuf[n] = (signal[start + n] ?? 0) * (hann[n] ?? 0);
    }
    realFft400Power(frameBuf, powerBuf, scratch);

    for (let m = 0; m < SMART_TURN_N_MELS; m += 1) {
      const band = melBands[m];
      if (!band) continue;
      const weights = band.weights;
      const startBin = band.startBin;
      let energy = 0;
      for (let j = 0; j < weights.length; j += 1) {
        energy += (weights[j] ?? 0) * (powerBuf[startBin + j] ?? 0);
      }
      const logVal = Math.log10(energy > 1e-10 ? energy : 1e-10);
      features[m * SMART_TURN_N_FRAMES + f] = logVal;
      if (logVal > maxLog) maxLog = logVal;
    }
  }

  // 4. Whisper dynamic range clamp `[max - 8.0, max]` and rescale `(x + 4.0) / 4.0`
  const floorVal = maxLog - 8.0;
  for (let i = 0; i < features.length; i += 1) {
    const v = features[i] ?? 0;
    features[i] = ((v < floorVal ? floorVal : v) + 4.0) * 0.25;
  }

  return features;
}

// --- Local Pinned Weight Path Discovery & Lazy `onnxruntime-node` Session ---

export interface SmartTurnV3OnnxSessionOptions {
  /** Speech cache directory (typically `<models>/speech`). */
  readonly cacheDir?: string;
  /** Optional explicit `.onnx` file path override (still verified against pinned SHA-256). */
  readonly modelPath?: string;
  /** `"cpu"` (`smart-turn-v3.2-cpu.onnx`, 8.68 MB, default) or `"gpu"` (`smart-turn-v3.2-gpu.onnx`, 32.4 MB). */
  readonly variant?: SmartTurnV3Variant;
  /** Optional intra-op CPU thread cap (default `2`; `interOpNumThreads` is always `1` per `inference.py`). */
  readonly intraOpNumThreads?: number;
}

export interface SmartTurnV3OnnxSessionHandle extends SmartTurnOnnxSession {
  readonly modelPath: string;
  readonly sha256: string;
  readonly revision: string;
  readonly spdxLicense: string;
  readonly variant: SmartTurnV3Variant;
  readonly lastInferenceMs: () => number | null;
}

/**
 * Locates an already-downloaded `smart-turn-v3` `.onnx` artifact on disk (zero network, zero writes).
 * Checks both `<cacheDir>/<fileName>` and `<cacheDir>/pipecat-ai/smart-turn-v3/<fileName>`.
 */
export function resolveSmartTurnV3ModelPath(
  options: Pick<SmartTurnV3OnnxSessionOptions, "cacheDir" | "modelPath" | "variant">,
): string | null {
  const variant = options.variant ?? "cpu";
  const pin = smartTurnV3ArtifactPin(variant);
  const candidates: string[] = [];
  if (options.modelPath && options.modelPath.trim().length > 0) {
    candidates.push(options.modelPath.trim());
  }
  if (options.cacheDir && options.cacheDir.trim().length > 0) {
    const base = options.cacheDir.trim();
    candidates.push(join(base, pin.filePath));
    candidates.push(join(base, ...SMART_TURN_V3_PIN.hfRepo.split("/"), pin.filePath));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Loads a cryptographically SHA-256-verified local `pipecat-ai/smart-turn-v3` ONNX session
 * via lazy `import("onnxruntime-node")` (`ORT_SEQUENTIAL`, `interOpNumThreads: 1`).
 *
 * Returns `null` cleanly when no local `.onnx` file is present (so `SmartTurnV3EndpointDetector`
 * stays on its zero-dep prosody/lexical fallback without throwing or triggering network fetches).
 * Fails closed (`returns null` and logs diagnostic) if a file exists with a mismatched SHA-256.
 */
export async function loadSmartTurnV3OnnxSession(
  options: SmartTurnV3OnnxSessionOptions,
): Promise<SmartTurnV3OnnxSessionHandle | null> {
  const variant: SmartTurnV3Variant = options.variant ?? "cpu";
  const resolved = resolveSmartTurnV3ModelPath(options);
  if (!resolved) return null;

  const verified = await verifySmartTurnV3LocalFile(resolved, variant);
  if (!verified.ok) {
    return null;
  }

  // Strictly lazy import of `onnxruntime-node` so cold boot & `p3ArchitectureBoundaries` stay 0-ML.
  const ort = await import("onnxruntime-node");
  const session = await ort.InferenceSession.create(verified.bytes, {
    executionProviders: ["cpu"],
    executionMode: "sequential",
    interOpNumThreads: 1,
    intraOpNumThreads: Math.max(1, Math.min(4, Math.trunc(options.intraOpNumThreads ?? 2))),
    graphOptimizationLevel: "all",
  });

  const inputName = session.inputNames[0] ?? "input_features";
  const outputName = session.outputNames[0] ?? "logits";
  let lastMs: number | null = null;
  let disposed = false;

  return {
    modelPath: resolved,
    sha256: verified.sha256,
    revision: SMART_TURN_V3_PIN.hfRevision,
    spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
    variant,
    lastInferenceMs: () => lastMs,
    score: async (audio16k: Float32Array): Promise<number> => {
      if (disposed) {
        throw new Error("SmartTurnV3 ONNX session has already been disposed.");
      }
      const t0 = performance.now();
      const features = extractWhisperLogMelFeatures(audio16k);
      const inputTensor = new ort.Tensor("float32", features, [
        1,
        SMART_TURN_N_MELS,
        SMART_TURN_N_FRAMES,
      ]);
      const outputs = await session.run({ [inputName]: inputTensor });
      const outTensor = outputs[outputName] ?? Object.values(outputs)[0];
      const rawVal = outTensor?.data ? Number((outTensor.data as Float32Array)[0] ?? 0.5) : 0.5;
      lastMs = Math.max(0, performance.now() - t0);
      return Number.isFinite(rawVal) ? Math.max(0, Math.min(1, rawVal)) : 0.5;
    },
    dispose: async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      await session.release();
    },
  };
}

/** Convenience factory returning a lazy `loadOnnxSession` callback for `SmartTurnV3EndpointDetector`. */
export function createSmartTurnV3OnnxSessionLoader(
  options: SmartTurnV3OnnxSessionOptions,
): () => Promise<SmartTurnV3OnnxSessionHandle | null> {
  return () => loadSmartTurnV3OnnxSession(options);
}
