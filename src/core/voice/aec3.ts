import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  computeErleDb,
  computeRms,
  evaluateRoomCalibration,
  generateCalibrationTone,
  type RoomCalibrationReport,
} from "./aec.ts";

/**
 * `VO-5`: Full-Duplex AEC3 (PBFDAF Dual-Filter), Polyphase Anti-Aliasing FIR Decimator,
 * 1-Click `pactl` PipeWire `module-echo-cancel` Toggle (Zero-Duplicate Canonical AEC Track),
 * and Live-Room Calibration Runner.
 *
 * Security & DSP invariants:
 * - Zero shell interpolation: every PipeWire command executes via `execFile("pactl", args)` ONLY.
 * - Canonical AEC track: queries `pactl list short modules` before loading so Astra NEVER
 *   stacks duplicate native PipeWire `module-echo-cancel` instances.
 * - Polyphase windowed-sinc FIR anti-aliasing decimation (48 kHz -> 16 kHz, etc.) with
 *   persistent per-phase delay lines for clickless streaming.
 * - Dual-filter (main + shadow) Partitioned Block Frequency-Domain Adaptive Filter (PBFDAF)
 *   with double-talk detection and optional residual echo suppression (RES).
 */

const execFileAsync = promisify(execFile);
const SAFE_AUDIO_NODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const CANONICAL_PIPEWIRE_AEC_NODE = "astra_aec";

// --- 1. Polyphase Anti-Aliasing FIR Decimator -----------------------------

export interface PolyphaseFirDecimatorOptions {
  /** Input sample rate in Hz (e.g. 48_000). */
  inputSampleRate: number;
  /** Output sample rate in Hz (e.g. 16_000). Must evenly divide `inputSampleRate`. */
  outputSampleRate: number;
  /** Filter taps per polyphase branch (default 24; higher gives steeper stopband). */
  tapsPerPhase?: number;
  /** Normalized cutoff relative to output Nyquist `(0.25..0.48)`, default `0.42`. */
  cutoffRatio?: number;
}

/**
 * Streaming Polyphase Anti-Aliasing FIR Decimator (Blackman-windowed sinc prototype).
 * Decimates by integer factor `M = inputSampleRate / outputSampleRate` (e.g. `48 kHz -> 16 kHz`,
 * `M = 3`) while attenuating out-of-band aliasing energy before AEC3 / VAD / ASR.
 */
export class PolyphaseFirDecimator {
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly factor: number;
  readonly tapsPerPhase: number;
  readonly prototypeLength: number;

  private readonly phases: Float32Array[];
  private readonly delayLine: Float32Array;
  private delayPos = 0;
  private phaseAccum = 0;

  constructor(options: PolyphaseFirDecimatorOptions) {
    const inSr = Math.round(options.inputSampleRate);
    const outSr = Math.round(options.outputSampleRate);
    if (!Number.isFinite(inSr) || !Number.isFinite(outSr) || inSr <= 0 || outSr <= 0) {
      throw new Error("PolyphaseFirDecimator requires positive inputSampleRate and outputSampleRate.");
    }
    if (inSr < outSr || inSr % outSr !== 0) {
      throw new Error(
        `PolyphaseFirDecimator requires an integer decimation ratio (got ${inSr} -> ${outSr}).`,
      );
    }
    this.inputSampleRate = inSr;
    this.outputSampleRate = outSr;
    this.factor = inSr / outSr;
    this.tapsPerPhase = Math.max(4, Math.min(64, Math.round(options.tapsPerPhase ?? 24)));
    this.prototypeLength = this.factor * this.tapsPerPhase;

    const cutoffRatio = Math.max(0.25, Math.min(0.48, options.cutoffRatio ?? 0.42));
    const fc = cutoffRatio / this.factor; // Cycles per input sample
    const proto = new Float32Array(this.prototypeLength);
    const center = (this.prototypeLength - 1) / 2;
    let sum = 0;
    for (let n = 0; n < this.prototypeLength; n += 1) {
      const x = n - center;
      const sinc = Math.abs(x) < 1e-9 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      const frac = this.prototypeLength > 1 ? n / (this.prototypeLength - 1) : 0.5;
      // Blackman window for > 55 dB stopband attenuation
      const win = 0.42 - 0.5 * Math.cos(2 * Math.PI * frac) + 0.08 * Math.cos(4 * Math.PI * frac);
      const val = sinc * win;
      proto[n] = val;
      sum += val;
    }
    if (Math.abs(sum) > 1e-12) {
      for (let n = 0; n < this.prototypeLength; n += 1) {
        proto[n] = (proto[n] ?? 0) / sum;
      }
    }

    this.phases = Array.from({ length: this.factor }, (_, p) => {
      const branch = new Float32Array(this.tapsPerPhase);
      for (let k = 0; k < this.tapsPerPhase; k += 1) {
        branch[k] = proto[k * this.factor + p] ?? 0;
      }
      return branch;
    });
    this.delayLine = new Float32Array(this.prototypeLength);
  }

  /** Resets persistent streaming filter state. */
  reset(): void {
    this.delayLine.fill(0);
    this.delayPos = 0;
    this.phaseAccum = 0;
  }

  /** Decimates `input` into a freshly sized output `Float32Array`. */
  process(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    if (this.factor === 1) return new Float32Array(input);
    const maxOut = Math.floor((this.phaseAccum + input.length) / this.factor);
    const out = new Float32Array(maxOut);
    const written = this.processInto(input, out);
    return written === out.length ? out : out.subarray(0, written);
  }

  /**
   * Zero-allocation streaming decimation writing into caller-supplied `output`.
   * Returns exact number of decimated samples written.
   */
  processInto(input: Float32Array, output: Float32Array): number {
    if (input.length === 0) return 0;
    if (this.factor === 1) {
      const n = Math.min(input.length, output.length);
      output.set(input.subarray(0, n), 0);
      return n;
    }

    const L = this.prototypeLength;
    const M = this.factor;
    const P = this.tapsPerPhase;
    let outIdx = 0;

    for (let i = 0; i < input.length; i += 1) {
      this.delayLine[this.delayPos] = input[i] ?? 0;
      this.phaseAccum += 1;

      if (this.phaseAccum >= M) {
        this.phaseAccum = 0;
        if (outIdx < output.length) {
          let acc = 0;
          // Sum across all M polyphase branches aligned to current circular delayPos.
          for (let p = 0; p < M; p += 1) {
            const branch = this.phases[p];
            if (!branch) continue;
            for (let k = 0; k < P; k += 1) {
              const tapIndex = k * M + p;
              let idx = this.delayPos - tapIndex;
              if (idx < 0) idx += L;
              acc += (branch[k] ?? 0) * (this.delayLine[idx] ?? 0);
            }
          }
          output[outIdx] = acc;
          outIdx += 1;
        }
      }

      this.delayPos += 1;
      if (this.delayPos >= L) this.delayPos = 0;
    }

    return outIdx;
  }
}

// --- 2. Radix-2 In-Place FFT Helper (Zero External Dependencies) ----------

class Radix2Fft {
  readonly size: number;
  private readonly bitRev: Uint16Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;

  constructor(size: number) {
    if (size < 2 || (size & (size - 1)) !== 0) {
      throw new Error(`Radix2Fft size must be a power of 2 (got ${size}).`);
    }
    this.size = size;
    this.bitRev = new Uint16Array(size);
    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i += 1) {
      let rev = 0;
      let v = i;
      for (let b = 0; b < bits; b += 1) {
        rev = (rev << 1) | (v & 1);
        v >>= 1;
      }
      this.bitRev[i] = rev;
    }
    const half = size >> 1;
    this.cosTable = new Float32Array(half);
    this.sinTable = new Float32Array(half);
    for (let i = 0; i < half; i += 1) {
      const angle = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }
  }

  forward(re: Float32Array, im: Float32Array): void {
    this.transform(re, im, false);
  }

  inverse(re: Float32Array, im: Float32Array): void {
    this.transform(re, im, true);
    const invN = 1 / this.size;
    for (let i = 0; i < this.size; i += 1) {
      re[i] = (re[i] ?? 0) * invN;
      im[i] = (im[i] ?? 0) * invN;
    }
  }

  private transform(re: Float32Array, im: Float32Array, inverse: boolean): void {
    const n = this.size;
    for (let i = 0; i < n; i += 1) {
      const j = this.bitRev[i] ?? 0;
      if (j > i) {
        const tr = re[i] ?? 0;
        re[i] = re[j] ?? 0;
        re[j] = tr;
        const ti = im[i] ?? 0;
        im[i] = im[j] ?? 0;
        im[j] = ti;
      }
    }

    const sign = inverse ? -1 : 1;
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < half; k += 1) {
          const tableIdx = k * step;
          const wr = this.cosTable[tableIdx] ?? 1;
          const wi = sign * (this.sinTable[tableIdx] ?? 0);
          const uIdx = i + k;
          const vIdx = uIdx + half;
          const vr = re[vIdx] ?? 0;
          const vi = im[vIdx] ?? 0;
          const tr = wr * vr - wi * vi;
          const ti = wr * vi + wi * vr;
          const ur = re[uIdx] ?? 0;
          const ui = im[uIdx] ?? 0;
          re[uIdx] = ur + tr;
          im[uIdx] = ui + ti;
          re[vIdx] = ur - tr;
          im[vIdx] = ui - ti;
        }
      }
    }
  }
}

// --- 3. PBFDAF / AEC3 Dual-Filter Echo Canceller Core ---------------------

export interface Aec3EchoCancellerOptions {
  /** Sample rate in Hz (default 16_000). */
  sampleRate?: number;
  /** Sub-block size `N` (power of 2, default 128 = 8 ms at 16 kHz). */
  blockSize?: number;
  /** Number of frequency-domain partitions (default 16 = 128 ms echo tail at 16 kHz). */
  numPartitions?: number;
  /** Main filter NLMS step size (default 0.35). */
  mainStepSize?: number;
  /** Shadow filter NLMS step size (default 0.65). */
  shadowStepSize?: number;
  /** Enable post-filter Residual Echo Suppression (default true). */
  enableRes?: boolean;
  /** Minimum gain floor for RES post-filter (default 0.12). */
  resMinGain?: number;
}

export interface Aec3Telemetry {
  sampleRate: number;
  blockSize: number;
  numPartitions: number;
  tailMs: number;
  framesProcessed: number;
  erleDb: number;
  converged: boolean;
  doubleTalkActive: boolean;
  shadowCopies: number;
}

/**
 * WebRTC-AEC3-inspired Partitioned Block Frequency-Domain Adaptive Filter (PBFDAF)
 * with dual main/shadow filters, coherence double-talk protection, and smooth RES post-filter.
 */
export class Aec3EchoCanceller {
  readonly sampleRate: number;
  readonly blockSize: number;
  readonly fftSize: number;
  readonly numBins: number;
  readonly numPartitions: number;

  private readonly fft: Radix2Fft;
  private readonly mainStepSize: number;
  private readonly shadowStepSize: number;
  private readonly enableRes: boolean;
  private readonly resMinGain: number;

  // Far-end overlap-save buffer & partitioned frequency-domain delay line
  private readonly prevRef: Float32Array;
  private readonly xHistRe: Float32Array[];
  private readonly xHistIm: Float32Array[];
  private histHead = 0;

  // Dual adaptive filters: main (stable) + shadow (fast tracker)
  private readonly mainWRe: Float32Array[];
  private readonly mainWIm: Float32Array[];
  private readonly shadowWRe: Float32Array[];
  private readonly shadowWIm: Float32Array[];

  // Per-bin smoothed far-end power spectrum
  private readonly powerEst: Float32Array;

  // Pre-allocated scratch buffers (zero allocation inside processBlock)
  private readonly tmpRe: Float32Array;
  private readonly tmpIm: Float32Array;
  private readonly mainErrBlock: Float32Array;
  private readonly shadowErrBlock: Float32Array;
  private readonly mainOutRe: Float32Array;
  private readonly mainOutIm: Float32Array;
  private readonly shadowOutRe: Float32Array;
  private readonly shadowOutIm: Float32Array;
  private readonly resBinGain: Float32Array;

  // Smoothed energy & convergence telemetry
  private smoothMicPower = 1e-6;
  private smoothErrPower = 1e-6;
  private smoothShadowErrPower = 1e-6;
  private smoothRefPower = 1e-6;
  private smoothEchoPower = 1e-6;
  private framesProcessed = 0;
  private shadowCopies = 0;
  private doubleTalkActive = false;
  private lastErleDb = 0;

  constructor(options: Aec3EchoCancellerOptions = {}) {
    this.sampleRate = Math.max(8_000, Math.min(48_000, Math.round(options.sampleRate ?? 16_000)));
    const blockSize = options.blockSize ?? 128;
    if (blockSize < 32 || blockSize > 512 || (blockSize & (blockSize - 1)) !== 0) {
      throw new Error(`Aec3EchoCanceller blockSize must be a power of 2 in 32..512 (got ${blockSize}).`);
    }
    this.blockSize = blockSize;
    this.fftSize = blockSize * 2;
    this.numBins = blockSize + 1;
    this.numPartitions = Math.max(4, Math.min(48, Math.round(options.numPartitions ?? 16)));
    this.mainStepSize = Math.max(0.05, Math.min(0.55, options.mainStepSize ?? 0.35));
    this.shadowStepSize = Math.max(0.1, Math.min(0.65, options.shadowStepSize ?? 0.5));
    this.enableRes = options.enableRes !== false;
    this.resMinGain = Math.max(0.02, Math.min(0.5, options.resMinGain ?? 0.12));

    this.fft = new Radix2Fft(this.fftSize);
    this.prevRef = new Float32Array(this.blockSize);
    this.xHistRe = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));
    this.xHistIm = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));
    this.mainWRe = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));
    this.mainWIm = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));
    this.shadowWRe = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));
    this.shadowWIm = Array.from({ length: this.numPartitions }, () => new Float32Array(this.numBins));

    this.powerEst = new Float32Array(this.numBins);
    this.tmpRe = new Float32Array(this.fftSize);
    this.tmpIm = new Float32Array(this.fftSize);
    this.mainErrBlock = new Float32Array(this.blockSize);
    this.shadowErrBlock = new Float32Array(this.blockSize);
    this.mainOutRe = new Float32Array(this.fftSize);
    this.mainOutIm = new Float32Array(this.fftSize);
    this.shadowOutRe = new Float32Array(this.fftSize);
    this.shadowOutIm = new Float32Array(this.fftSize);
    this.resBinGain = new Float32Array(this.numBins).fill(1);
  }

  reset(): void {
    this.prevRef.fill(0);
    this.histHead = 0;
    for (let p = 0; p < this.numPartitions; p += 1) {
      this.xHistRe[p]?.fill(0);
      this.xHistIm[p]?.fill(0);
      this.mainWRe[p]?.fill(0);
      this.mainWIm[p]?.fill(0);
      this.shadowWRe[p]?.fill(0);
      this.shadowWIm[p]?.fill(0);
    }
    this.powerEst.fill(0);
    this.resBinGain.fill(1);
    this.smoothMicPower = 1e-6;
    this.smoothErrPower = 1e-6;
    this.smoothShadowErrPower = 1e-6;
    this.smoothRefPower = 1e-6;
    this.smoothEchoPower = 1e-6;
    this.framesProcessed = 0;
    this.shadowCopies = 0;
    this.doubleTalkActive = false;
    this.lastErleDb = 0;
  }

  getTelemetry(): Aec3Telemetry {
    return {
      sampleRate: this.sampleRate,
      blockSize: this.blockSize,
      numPartitions: this.numPartitions,
      tailMs: Number((((this.blockSize * this.numPartitions) / this.sampleRate) * 1000).toFixed(1)),
      framesProcessed: this.framesProcessed,
      erleDb: Number(this.lastErleDb.toFixed(2)),
      converged: this.framesProcessed >= 8 && this.lastErleDb >= 6,
      doubleTalkActive: this.doubleTalkActive,
      shadowCopies: this.shadowCopies,
    };
  }

  /** Processes an arbitrary-length mic + speaker reference frame pair, returning echo-cancelled audio. */
  process(micFrame: Float32Array, refFrame: Float32Array): Float32Array {
    const len = micFrame.length;
    if (len === 0) return new Float32Array(0);
    const out = new Float32Array(len);
    const N = this.blockSize;
    const micChunk = new Float32Array(N);
    const refChunk = new Float32Array(N);
    const outChunk = new Float32Array(N);

    for (let offset = 0; offset < len; offset += N) {
      const count = Math.min(N, len - offset);
      micChunk.fill(0);
      refChunk.fill(0);
      micChunk.set(micFrame.subarray(offset, offset + count), 0);
      const refAvail = Math.max(0, Math.min(count, refFrame.length - offset));
      if (refAvail > 0) {
        refChunk.set(refFrame.subarray(offset, offset + refAvail), 0);
      }
      this.processBlock(micChunk, refChunk, outChunk);
      out.set(outChunk.subarray(0, count), offset);
    }
    return out;
  }

  /**
   * Core zero-allocation `blockSize`-sample PBFDAF AEC3 step writing into `outBlock`.
   */
  processBlock(micBlock: Float32Array, refBlock: Float32Array, outBlock: Float32Array): void {
    const N = this.blockSize;
    const K = this.fftSize;
    const B = this.numBins;
    const P = this.numPartitions;

    // 1. Build 2N overlap-save far-end reference FFT block: [prevRef, refBlock]
    for (let i = 0; i < N; i += 1) {
      this.tmpRe[i] = this.prevRef[i] ?? 0;
      const r = refBlock[i] ?? 0;
      this.tmpRe[N + i] = r;
      this.prevRef[i] = r;
    }
    this.tmpIm.fill(0);
    this.fft.forward(this.tmpRe, this.tmpIm);

    this.histHead = (this.histHead + P - 1) % P;
    const curXRe = this.xHistRe[this.histHead];
    const curXIm = this.xHistIm[this.histHead];
    if (curXRe && curXIm) {
      for (let b = 0; b < B; b += 1) {
        curXRe[b] = this.tmpRe[b] ?? 0;
        curXIm[b] = this.tmpIm[b] ?? 0;
      }
    }

    // 2. Partitioned frequency-domain convolution for BOTH main and shadow filters
    this.mainOutRe.fill(0);
    this.mainOutIm.fill(0);
    this.shadowOutRe.fill(0);
    this.shadowOutIm.fill(0);

    for (let p = 0; p < P; p += 1) {
      const histIdx = (this.histHead + p) % P;
      const xr = this.xHistRe[histIdx];
      const xi = this.xHistIm[histIdx];
      const mwr = this.mainWRe[p];
      const mwi = this.mainWIm[p];
      const swr = this.shadowWRe[p];
      const swi = this.shadowWIm[p];
      if (!xr || !xi || !mwr || !mwi || !swr || !swi) continue;

      for (let b = 0; b < B; b += 1) {
        const xrb = xr[b] ?? 0;
        const xib = xi[b] ?? 0;
        const mwrb = mwr[b] ?? 0;
        const mwib = mwi[b] ?? 0;
        this.mainOutRe[b] = (this.mainOutRe[b] ?? 0) + (mwrb * xrb - mwib * xib);
        this.mainOutIm[b] = (this.mainOutIm[b] ?? 0) + (mwrb * xib + mwib * xrb);

        const swrb = swr[b] ?? 0;
        const swib = swi[b] ?? 0;
        this.shadowOutRe[b] = (this.shadowOutRe[b] ?? 0) + (swrb * xrb - swib * xib);
        this.shadowOutIm[b] = (this.shadowOutIm[b] ?? 0) + (swrb * xib + swib * xrb);
      }
    }

    // Reconstruct conjugate-symmetric upper spectrum for real IFFT
    for (let b = 1; b < N; b += 1) {
      const mirror = K - b;
      this.mainOutRe[mirror] = this.mainOutRe[b] ?? 0;
      this.mainOutIm[mirror] = -(this.mainOutIm[b] ?? 0);
      this.shadowOutRe[mirror] = this.shadowOutRe[b] ?? 0;
      this.shadowOutIm[mirror] = -(this.shadowOutIm[b] ?? 0);
    }

    this.fft.inverse(this.mainOutRe, this.mainOutIm);
    this.fft.inverse(this.shadowOutRe, this.shadowOutIm);

    // 3. Compute overlap-save linear error blocks (second half N..2N-1) & block energies
    let micPow = 0;
    let refPow = 0;
    let mainErrPow = 0;
    let shadowErrPow = 0;
    let echoPow = 0;
    for (let i = 0; i < N; i += 1) {
      const d = micBlock[i] ?? 0;
      const r = refBlock[i] ?? 0;
      const yMain = this.mainOutRe[N + i] ?? 0;
      const yShadow = this.shadowOutRe[N + i] ?? 0;
      const eMain = d - yMain;
      const eShadow = d - yShadow;
      this.mainErrBlock[i] = eMain;
      this.shadowErrBlock[i] = eShadow;
      micPow += d * d;
      refPow += r * r;
      mainErrPow += eMain * eMain;
      shadowErrPow += eShadow * eShadow;
      echoPow += yMain * yMain;
    }
    micPow /= N;
    refPow /= N;
    mainErrPow /= N;
    shadowErrPow /= N;
    echoPow /= N;

    this.smoothMicPower = 0.85 * this.smoothMicPower + 0.15 * micPow;
    this.smoothRefPower = 0.85 * this.smoothRefPower + 0.15 * refPow;
    this.smoothErrPower = 0.85 * this.smoothErrPower + 0.15 * mainErrPow;
    this.smoothShadowErrPower = 0.85 * this.smoothShadowErrPower + 0.15 * shadowErrPow;
    this.smoothEchoPower = 0.85 * this.smoothEchoPower + 0.15 * echoPow;

    // 4. Dual-filter shadow -> main promotion if shadow outperforms main cleanly
    const farEndActive = refPow > 1e-6 || this.smoothRefPower > 2e-6;
    if (
      farEndActive &&
      shadowErrPow < mainErrPow * 0.88 &&
      shadowErrPow < micPow * 0.92
    ) {
      for (let p = 0; p < P; p += 1) {
        const dstRe = this.mainWRe[p];
        const srcRe = this.shadowWRe[p];
        const dstIm = this.mainWIm[p];
        const srcIm = this.shadowWIm[p];
        if (dstRe && srcRe) dstRe.set(srcRe);
        if (dstIm && srcIm) dstIm.set(srcIm);
      }
      this.mainErrBlock.set(this.shadowErrBlock);
      mainErrPow = shadowErrPow;
      this.shadowCopies += 1;
    }

    // 5. Double-talk detector: triggers ONLY after filter has converged or when near-end
    //    energy unmistakably exceeds the acoustic echo coupling ceiling, so initial filter
    //    adaptation is never prematurely frozen.
    const convergedOnce =
      this.framesProcessed >= 16 && this.smoothEchoPower > 1e-5 && this.lastErleDb >= 6;
    const acousticCeilingExceeded =
      farEndActive && micPow > this.smoothRefPower * 1.8 && micPow > 1e-4;
    this.doubleTalkActive =
      acousticCeilingExceeded ||
      (convergedOnce &&
        farEndActive &&
        mainErrPow > this.smoothEchoPower * 1.15 &&
        micPow > this.smoothEchoPower * 1.6);

    // 6. Update per-bin far-end normalization spectrum (fast tracking >= instantaneous power so step <= mu < 1)
    for (let b = 0; b < B; b += 1) {
      let totalBinPow = 0;
      for (let p = 0; p < P; p += 1) {
        const xr = this.xHistRe[p]?.[b] ?? 0;
        const xi = this.xHistIm[p]?.[b] ?? 0;
        totalBinPow += xr * xr + xi * xi;
      }
      const prev = this.powerEst[b] ?? 0;
      const smoothed = this.framesProcessed === 0 ? totalBinPow : 0.45 * prev + 0.55 * totalBinPow;
      this.powerEst[b] = Math.max(smoothed, totalBinPow);
    }

    // 7. Adapt shadow filter whenever far-end is active; adapt main filter cautiously under double-talk
    if (farEndActive) {
      const effectiveMainMu = this.doubleTalkActive ? this.mainStepSize * 0.08 : this.mainStepSize;
      this.adaptFilter(this.mainWRe, this.mainWIm, this.mainErrBlock, effectiveMainMu);
      this.adaptFilter(this.shadowWRe, this.shadowWIm, this.shadowErrBlock, this.shadowStepSize);
    }

    // 8. Optional smooth Residual Echo Suppression (RES) post-filter (disabled during double-talk)
    let frameGain = 1.0;
    if (this.enableRes && farEndActive && !this.doubleTalkActive && this.framesProcessed >= 6) {
      const residualRatio = mainErrPow / Math.max(1e-9, mainErrPow + echoPow * 1.6);
      frameGain = Math.max(this.resMinGain, Math.min(1.0, residualRatio));
    }

    let outPow = 0;
    for (let i = 0; i < N; i += 1) {
      const sample = (this.mainErrBlock[i] ?? 0) * frameGain;
      const clamped = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      outBlock[i] = clamped;
      outPow += clamped * clamped;
    }
    outPow /= N;

    this.framesProcessed += 1;
    if (farEndActive && !this.doubleTalkActive && this.smoothMicPower > 1e-7) {
      const blendedOutPow = Math.max(1e-12, 0.7 * (this.smoothErrPower * frameGain * frameGain) + 0.3 * outPow);
      this.lastErleDb = 10 * Math.log10((this.smoothMicPower + 1e-12) / (blendedOutPow + 1e-12));
    }
  }

  private adaptFilter(
    wRe: Float32Array[],
    wIm: Float32Array[],
    errBlock: Float32Array,
    stepSize: number,
  ): void {
    const N = this.blockSize;
    const B = this.numBins;
    const P = this.numPartitions;
    let avgBinPow = 0;
    for (let b = 0; b < B; b += 1) {
      avgBinPow += this.powerEst[b] ?? 0;
    }
    avgBinPow /= B;
    // WebRTC AEC3-style +/-2-bin local spectral max + gentle mean floor prevents overlap-save
    // window sidelobe amplification on narrowband/tonal speech while preserving fast chirp &
    // broadband convergence.
    const binFloor = Math.max(1e-2, avgBinPow * 0.01);

    // Overlap-save zero-padded error spectrum: [0..0, errBlock]
    this.tmpRe.fill(0, 0, N);
    for (let i = 0; i < N; i += 1) {
      this.tmpRe[N + i] = errBlock[i] ?? 0;
    }
    this.tmpIm.fill(0);
    this.fft.forward(this.tmpRe, this.tmpIm);

    // Save error spectrum into mainOutRe/Im scratch (unused after step 3) so time-domain constraint can reuse tmpRe/tmpIm.
    for (let b = 0; b < B; b += 1) {
      this.mainOutRe[b] = this.tmpRe[b] ?? 0;
      this.mainOutIm[b] = this.tmpIm[b] ?? 0;
    }

    for (let p = 0; p < P; p += 1) {
      const histIdx = (this.histHead + p) % P;
      const xr = this.xHistRe[histIdx];
      const xi = this.xHistIm[histIdx];
      const wr = wRe[p];
      const wi = wIm[p];
      if (!xr || !xi || !wr || !wi) continue;

      // Compute exact constrained gradient: IFFT(conj(X_p) * E / norm) -> zero [N..2N-1] -> FFT -> add to W_p.
      for (let b = 0; b < B; b += 1) {
        const er = this.mainOutRe[b] ?? 0;
        const ei = this.mainOutIm[b] ?? 0;
        const xrb = xr[b] ?? 0;
        const xib = xi[b] ?? 0;
        let localMax = this.powerEst[b] ?? 0;
        const bLo = Math.max(0, b - 2);
        const bHi = Math.min(B - 1, b + 2);
        for (let nb = bLo; nb <= bHi; nb += 1) {
          const v = this.powerEst[nb] ?? 0;
          if (v > localMax) localMax = v;
        }
        const norm = localMax + binFloor;
        const scale = stepSize / norm;
        this.tmpRe[b] = scale * (xrb * er + xib * ei);
        this.tmpIm[b] = scale * (xrb * ei - xib * er);
      }
      for (let b = 1; b < N; b += 1) {
        const mirror = this.fftSize - b;
        this.tmpRe[mirror] = this.tmpRe[b] ?? 0;
        this.tmpIm[mirror] = -(this.tmpIm[b] ?? 0);
      }
      this.fft.inverse(this.tmpRe, this.tmpIm);
      this.tmpRe.fill(0, N, this.fftSize);
      this.tmpIm.fill(0);
      this.fft.forward(this.tmpRe, this.tmpIm);

      for (let b = 0; b < B; b += 1) {
        wr[b] = (wr[b] ?? 0) + (this.tmpRe[b] ?? 0);
        wi[b] = (wi[b] ?? 0) + (this.tmpIm[b] ?? 0);
      }
    }
  }
}

// --- 4. 1-Click PipeWire `pactl module-echo-cancel` Canonical Toggle ------

export type PactlExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface PipeWireModuleEntry {
  id: number;
  name: string;
  args: string;
  isCanonicalAstra: boolean;
}

export interface PipeWireAecToggleOptions {
  /** Desired state: `true` to ensure canonical AEC is active, `false` to unload Astra's module. */
  enabled: boolean;
  /** Canonical PipeWire node name prefix (default `"astra_aec"`). */
  nodeName?: string;
  /** Optional explicit capture `source_master` node name. */
  captureTarget?: string;
  /** Optional explicit playback `sink_master` node name. */
  playbackTarget?: string;
  /** Current OS platform (defaults to `process.platform`; non-Linux returns clean unsupported status). */
  platform?: NodeJS.Platform;
  /** Injectable `execFile` wrapper for deterministic unit testing. */
  execFileFn?: PactlExecFileFn;
}

export interface PipeWireAecToggleResult {
  ok: boolean;
  supported: boolean;
  enabled: boolean;
  canonicalTrack: true;
  moduleId: number | null;
  alreadyLoaded: boolean;
  deduplicated: boolean;
  duplicateNativeAecDetected: boolean;
  activeEchoCancelModules: PipeWireModuleEntry[];
  message: string;
}

/** Parses `pactl list short modules` output and returns all loaded `module-echo-cancel` entries. */
export function parsePactlEchoCancelModules(
  stdout: string,
  canonicalNodeName = CANONICAL_PIPEWIRE_AEC_NODE,
): PipeWireModuleEntry[] {
  const entries: PipeWireModuleEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+/);
    const idStr = parts[0]?.trim() ?? "";
    const name = parts[1]?.trim() ?? "";
    const args = parts.slice(2).join(" ").trim();
    if (!/^\d+$/.test(idStr)) continue;
    if (name !== "module-echo-cancel") continue;
    const id = Number.parseInt(idStr, 10);
    const isCanonicalAstra =
      args.includes(`source_name=${canonicalNodeName}_source`) ||
      args.includes(`sink_name=${canonicalNodeName}_sink`) ||
      args.includes("source_name=aichan_aec_source");
    entries.push({ id, name, args, isCanonicalAstra });
  }
  return entries;
}

function defaultPactlExec(
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options?.timeout ?? 4_000,
    maxBuffer: options?.maxBuffer ?? 512 * 1024,
  });
}

function sanitizePipeWireNodeName(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed && SAFE_AUDIO_NODE_RE.test(trimmed)) return trimmed;
  return fallback;
}

/**
 * Inspects currently loaded PipeWire/PulseAudio `module-echo-cancel` modules strictly via
 * `execFile("pactl", ["list", "short", "modules"])` (zero shell interpolation).
 */
export async function inspectPipeWireAecStatus(options: {
  nodeName?: string;
  platform?: NodeJS.Platform;
  execFileFn?: PactlExecFileFn;
} = {}): Promise<PipeWireAecToggleResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      ok: true,
      supported: false,
      enabled: false,
      canonicalTrack: true,
      moduleId: null,
      alreadyLoaded: false,
      deduplicated: false,
      duplicateNativeAecDetected: false,
      activeEchoCancelModules: [],
      message: `PipeWire pactl AEC toggle applies to Linux only (current platform: ${platform}).`,
    };
  }
  const nodeName = sanitizePipeWireNodeName(options.nodeName, CANONICAL_PIPEWIRE_AEC_NODE);
  const run = options.execFileFn ?? defaultPactlExec;
  try {
    const { stdout } = await run("pactl", ["list", "short", "modules"]);
    const active = parsePactlEchoCancelModules(stdout, nodeName);
    const first = active[0] ?? null;
    return {
      ok: true,
      supported: true,
      enabled: active.length > 0,
      canonicalTrack: true,
      moduleId: first?.id ?? null,
      alreadyLoaded: active.length > 0,
      deduplicated: false,
      duplicateNativeAecDetected: active.length > 1,
      activeEchoCancelModules: active,
      message:
        active.length === 0
          ? "PipeWire native module-echo-cancel is not loaded."
          : active.length === 1 && first
            ? `Canonical PipeWire WebRTC AEC active (module #${first.id}).`
            : `Detected ${active.length} active module-echo-cancel instances; canonical guard will prevent further duplicates.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      supported: false,
      enabled: false,
      canonicalTrack: true,
      moduleId: null,
      alreadyLoaded: false,
      deduplicated: false,
      duplicateNativeAecDetected: false,
      activeEchoCancelModules: [],
      message: `Unable to query PipeWire via pactl: ${msg}`,
    };
  }
}

/**
 * 1-click PipeWire `module-echo-cancel` toggle strictly via `execFile("pactl", ...)` (ZERO shell).
 * Enforces the **canonical AEC track** invariant:
 * - Never loads a second `module-echo-cancel` if one is already active in PipeWire/PulseAudio.
 * - Unloads any duplicate Astra-owned `module-echo-cancel` instances cleanly when disabling.
 */
export async function togglePipeWireAec(
  options: PipeWireAecToggleOptions,
): Promise<PipeWireAecToggleResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      ok: false,
      supported: false,
      enabled: false,
      canonicalTrack: true,
      moduleId: null,
      alreadyLoaded: false,
      deduplicated: false,
      duplicateNativeAecDetected: false,
      activeEchoCancelModules: [],
      message: `PipeWire pactl AEC toggle is only available on Linux (current platform: ${platform}).`,
    };
  }

  const nodeName = sanitizePipeWireNodeName(options.nodeName, CANONICAL_PIPEWIRE_AEC_NODE);
  const run = options.execFileFn ?? defaultPactlExec;

  let existing: PipeWireModuleEntry[];
  try {
    const { stdout } = await run("pactl", ["list", "short", "modules"]);
    existing = parsePactlEchoCancelModules(stdout, nodeName);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      supported: false,
      enabled: false,
      canonicalTrack: true,
      moduleId: null,
      alreadyLoaded: false,
      deduplicated: false,
      duplicateNativeAecDetected: false,
      activeEchoCancelModules: [],
      message: `Failed querying PipeWire modules via pactl: ${msg}`,
    };
  }

  if (options.enabled) {
    // Canonical AEC track invariant: NEVER stack duplicate native PipeWire module-echo-cancel!
    const canonical = existing.find((m) => m.isCanonicalAstra) ?? existing[0];
    if (canonical) {
      return {
        ok: true,
        supported: true,
        enabled: true,
        canonicalTrack: true,
        moduleId: canonical.id,
        alreadyLoaded: true,
        deduplicated: true,
        duplicateNativeAecDetected: existing.length > 1,
        activeEchoCancelModules: existing,
        message: `Reused existing PipeWire module-echo-cancel (#${canonical.id}) — zero duplicate native AEC loaded.`,
      };
    }

    const loadArgs = [
      "load-module",
      "module-echo-cancel",
      "aec_method=webrtc",
      `source_name=${nodeName}_source`,
      `sink_name=${nodeName}_sink`,
    ];
    if (options.captureTarget && SAFE_AUDIO_NODE_RE.test(options.captureTarget.trim())) {
      loadArgs.push(`source_master=${options.captureTarget.trim()}`);
    }
    if (options.playbackTarget && SAFE_AUDIO_NODE_RE.test(options.playbackTarget.trim())) {
      loadArgs.push(`sink_master=${options.playbackTarget.trim()}`);
    }

    try {
      const { stdout } = await run("pactl", loadArgs);
      const idText = stdout.trim().split(/\s+/)[0] ?? "";
      const moduleId = /^\d+$/.test(idText) ? Number.parseInt(idText, 10) : null;
      const loadedEntry: PipeWireModuleEntry | null =
        moduleId !== null
          ? {
              id: moduleId,
              name: "module-echo-cancel",
              args: loadArgs.slice(2).join(" "),
              isCanonicalAstra: true,
            }
          : null;
      return {
        ok: moduleId !== null,
        supported: true,
        enabled: moduleId !== null,
        canonicalTrack: true,
        moduleId,
        alreadyLoaded: false,
        deduplicated: false,
        duplicateNativeAecDetected: false,
        activeEchoCancelModules: loadedEntry ? [loadedEntry] : [],
        message:
          moduleId !== null
            ? `Loaded canonical PipeWire WebRTC AEC (module #${moduleId}).`
            : "pactl load-module did not return a numeric module id.",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        supported: true,
        enabled: false,
        canonicalTrack: true,
        moduleId: null,
        alreadyLoaded: false,
        deduplicated: false,
        duplicateNativeAecDetected: false,
        activeEchoCancelModules: existing,
        message: `Failed loading PipeWire module-echo-cancel: ${msg}`,
      };
    }
  }

  // Disable path: unload canonical Astra module(s) cleanly without touching unrelated system modules.
  const astraModules = existing.filter((m) => m.isCanonicalAstra);
  const remaining = existing.filter((m) => !m.isCanonicalAstra);
  for (const mod of astraModules) {
    try {
      await run("pactl", ["unload-module", String(mod.id)]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        supported: true,
        enabled: true,
        canonicalTrack: true,
        moduleId: mod.id,
        alreadyLoaded: true,
        deduplicated: false,
        duplicateNativeAecDetected: existing.length > 1,
        activeEchoCancelModules: existing,
        message: `Failed unloading PipeWire AEC module #${mod.id}: ${msg}`,
      };
    }
  }
  return {
    ok: true,
    supported: true,
    enabled: remaining.length > 0,
    canonicalTrack: true,
    moduleId: remaining[0]?.id ?? null,
    alreadyLoaded: false,
    deduplicated: false,
    duplicateNativeAecDetected: remaining.length > 1,
    activeEchoCancelModules: remaining,
    message:
      astraModules.length > 0
        ? `Unloaded ${astraModules.length} canonical PipeWire AEC module(s).`
        : remaining.length > 0
          ? "No Astra-managed AEC module to unload (external system AEC module left intact)."
          : "PipeWire module-echo-cancel is already unloaded.",
  };
}

// --- 5. Live-Room AEC3 Calibration Runner ---------------------------------

export interface LiveRoomCalibrationResult {
  sampleRate: number;
  decimatedFromRate: number | null;
  aec3ErleDb: number;
  nlmsErleDb: number;
  rawMicRms: number;
  aec3ResidualRms: number;
  couplingStatus: RoomCalibrationReport["couplingStatus"];
  bargeInStatus: RoomCalibrationReport["bargeInStatus"];
  bargeInReady: boolean;
  estimatedLagMs: number;
  recommendedMinSnrDb: number;
  recommendedMinResidualRms: number;
  wakePassRate: number;
  notes: string[];
}

/**
 * Runs a full live-room calibration pass combining Polyphase FIR decimation (when `inputSampleRate`
 * is 32 kHz / 48 kHz), PBFDAF AEC3 echo cancellation, and wake-word gate evaluation.
 * If no recorded audio is supplied, executes a deterministic synthetic acoustic self-check.
 */
export function runLiveRoomCalibration(options: {
  reference?: Float32Array;
  recorded?: Float32Array;
  inputSampleRate?: number;
  otherNames?: readonly string[];
} = {}): LiveRoomCalibrationResult {
  const inputRate = Math.round(options.inputSampleRate ?? 16_000);
  const targetRate = 16_000;

  let ref16k: Float32Array;
  let rec16k: Float32Array;
  let decimatedFromRate: number | null = null;

  if (options.reference && options.recorded) {
    if (inputRate > targetRate && inputRate % targetRate === 0) {
      const refDec = new PolyphaseFirDecimator({
        inputSampleRate: inputRate,
        outputSampleRate: targetRate,
      });
      const recDec = new PolyphaseFirDecimator({
        inputSampleRate: inputRate,
        outputSampleRate: targetRate,
      });
      ref16k = refDec.process(options.reference);
      rec16k = recDec.process(options.recorded);
      decimatedFromRate = inputRate;
    } else {
      ref16k = options.reference;
      rec16k = options.recorded;
    }
  } else {
    // Self-check synthetic coupled room echo (24 ms + 41 ms reflections) driven by a
    // deterministic broadband speech-band + harmonic probe so both time-domain NLMS and
    // frequency-domain AEC3 PBFDAF excite the full speech spectrum.
    const tone = generateCalibrationTone(targetRate, 1.6);
    ref16k = new Float32Array(tone.length);
    let lcg = 0x5eed1234;
    let lp = 0;
    for (let i = 0; i < tone.length; i += 1) {
      lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
      const white = (lcg / 0xffffffff) * 2 - 1;
      lp = 0.65 * lp + 0.35 * white;
      ref16k[i] = (tone[i] ?? 0) * 0.55 + lp * 0.35;
    }
    rec16k = new Float32Array(ref16k.length);
    const delay1 = Math.round(targetRate * 0.024);
    const delay2 = Math.round(targetRate * 0.041);
    for (let i = 0; i < ref16k.length; i += 1) {
      const e1 = i >= delay1 ? (ref16k[i - delay1] ?? 0) * 0.55 : 0;
      const e2 = i >= delay2 ? (ref16k[i - delay2] ?? 0) * 0.2 : 0;
      rec16k[i] = e1 + e2;
    }
  }

  const baseReport = evaluateRoomCalibration({
    reference: ref16k,
    recorded: rec16k,
    sampleRate: targetRate,
    otherNames: options.otherNames,
  });

  const len = Math.min(ref16k.length, rec16k.length);
  const aec3 = new Aec3EchoCanceller({ sampleRate: targetRate, blockSize: 128, numPartitions: 16 });
  const aec3Out = aec3.process(rec16k.subarray(0, len), ref16k.subarray(0, len));
  const settle = Math.min(Math.max(0, len - 1), Math.floor(len * 0.4));
  const aec3ErleDb = Number(
    computeErleDb(rec16k.subarray(settle, len), aec3Out.subarray(settle, len)).toFixed(2),
  );
  const aec3ResidualRms = Number(computeRms(aec3Out.subarray(settle, len)).toFixed(5));
  const bestErle = Math.max(aec3ErleDb, baseReport.erleDb);
  const bargeInReady = baseReport.couplingStatus === "isolated" || bestErle >= 6;

  return {
    sampleRate: targetRate,
    decimatedFromRate,
    aec3ErleDb,
    nlmsErleDb: baseReport.erleDb,
    rawMicRms: baseReport.rawMicRms,
    aec3ResidualRms,
    couplingStatus: baseReport.couplingStatus,
    bargeInStatus:
      baseReport.couplingStatus === "isolated"
        ? "ready_isolated"
        : bestErle >= 6
          ? "ready_aec"
          : "needs_aec",
    bargeInReady,
    estimatedLagMs: baseReport.estimatedLagMs,
    recommendedMinSnrDb: baseReport.recommendedMinSnrDb,
    recommendedMinResidualRms: baseReport.recommendedMinResidualRms,
    wakePassRate: baseReport.wakePassRate,
    notes: [
      ...baseReport.notes,
      `AEC3 PBFDAF measured ${aec3ErleDb.toFixed(1)} dB ERLE (residual RMS ${aec3ResidualRms.toFixed(5)}).`,
    ],
  };
}
