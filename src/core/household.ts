import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type * as OrtModule from "onnxruntime-node";
import { cosineSimilarity } from "./hygiene.ts";

let ortCache: Promise<typeof OrtModule> | null = null;
async function loadOrt(): Promise<typeof OrtModule> {
  if (!ortCache) {
    ortCache = import("onnxruntime-node").catch((err) => {
      ortCache = null;
      throw err;
    });
  }
  return ortCache;
}

/**
 * Multi-User Household Isolation, CPU-Only CAM++ Speaker Attribution & Opt-In Diarization.
 *
 * - Cryptographic device identity (paired Station devices / local console) isolates memory
 *   namespaces, calendars, and privileged desktop/fleet tools between the owner and members.
 * - CPU-only CAM++ (`sherpa-onnx` / `WeSpeaker`) speaker-embedding matching over 80-bin
 *   log-Mel Fbank features provides convenience room personalization with explicit spoken
 *   uncertainty (`"probably Alex"`) and emits structured `authTier: "voice_hint_only"` (AAL0).
 * - HARD SECURITY INVARIANT (`ASVspoof 5` + NIST SP 800-63B): Voiceprints (`voice_campp`,
 *   `voice_heuristic`, `voice_hint_only`) are strictly AAL0 routing hints ONLY and can NEVER
 *   unlock `owner_vault`, `OWNER_ONLY_TOOLS`, private work memory, or destructive commands.
 *   Privileged voice requests return a pending 1-tap cryptographic confirmation challenge for
 *   paired Phone/Watch or local desktop console.
 * - Optional overlapping multi-speaker diarization (`pyannote/speaker-diarization-community-1`,
 *   `CC-BY-4.0` weights / `pyannote.audio` MIT) is strictly disabled by default and requires
 *   explicit `CC-BY-4.0` license consent before enablement (`CC-BY-NC-*`/`CC-BY-SA-*` permanently blocked).
 */

export type HouseholdRole = "owner" | "member";

export type HouseholdAuthSource =
  | "paired_device"
  | "local_console"
  | "voice_hint_only"
  | "voice_campp"
  | "voice_heuristic"
  | "unverified";

export type RoomSpeakerAuthTier = "voice_hint_only";

export type SpeakerEmbeddingMethod =
  | "campp-sherpa-onnx"
  | "calibrated-fbank-cpu"
  | "acoustic-fallback";

/** Verified real 40-hex upstream commit SHAs (resolved live via git ls-remote / HF API). */
export const SPEAKER_ATTRIBUTION_UPSTREAM_PINS = Object.freeze({
  sherpaOnnx: Object.freeze({
    repo: "k2-fsa/sherpa-onnx",
    url: "https://github.com/k2-fsa/sherpa-onnx",
    commitSha: "0dc98a4e00cfdc3a69ab8ef27b3bb6aa8c96cc33",
    spdxLicense: "Apache-2.0",
  }),
  weSpeaker: Object.freeze({
    repo: "wenet-e2e/wespeaker",
    url: "https://github.com/wenet-e2e/wespeaker",
    commitSha: "9fecd6cb4f47475d01761d87c826298dff4ef18c",
    spdxLicense: "Apache-2.0",
  }),
  weSpeakerCampplus: Object.freeze({
    repo: "Wespeaker/wespeaker-voxceleb-campplus",
    url: "https://huggingface.co/Wespeaker/wespeaker-voxceleb-campplus",
    commitSha: "acf623ad8ca746e50baa432255cf8fc57c669c45",
    spdxLicense: "Apache-2.0",
    modelFile: "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
  }),
  pyannoteAudio: Object.freeze({
    repo: "pyannote/pyannote-audio",
    url: "https://github.com/pyannote/pyannote-audio",
    commitSha: "8edacbbfe59c081a444ea86af2c3bf70ba4a8e1d",
    spdxLicense: "MIT",
  }),
  pyannoteDiarizationCommunity1: Object.freeze({
    repo: "pyannote/speaker-diarization-community-1",
    url: "https://huggingface.co/pyannote/speaker-diarization-community-1",
    commitSha: "3533c8cf8e369892e6b79ff1bf80f7b0286a54ee",
    spdxLicense: "CC-BY-4.0",
    optInOnly: true,
    gated: true,
  }),
});

export interface HouseholdProfile {
  userId: string;
  displayName: string;
  role: HouseholdRole;
  voiceEmbedding?: readonly number[];
  /** Optional 192-D / 512-D L2-normalized CAM++ / calibrated Fbank speaker embedding (AAL0 hint only). */
  camppEmbedding?: readonly number[];
  deviceIds: string[];
  memoryNamespace: string;
  calendarIds: string[];
}

export interface RoomPrivacyRule {
  readonly roomId: string;
  readonly label?: string;
  /** When true, every turn from this room is forced strictly into `guest` mode regardless of voice match. */
  readonly guestModeOnly: boolean;
  /** When false, even matched household members cannot read/write their `member:<id>` partition from this room. */
  readonly allowMemberMemories: boolean;
  /** Optional Wyoming Voice PE satellite ID bound to this room. */
  readonly satelliteId?: string;
}

export interface RoomSpeakerAttribution {
  readonly roomId: string;
  readonly probableSpeaker: string | null;
  readonly probableDisplayName: string | null;
  readonly confidence: number;
  readonly margin: number;
  /** Hard-enforced AAL0 invariant: room/voice speaker attribution is ALWAYS a routing hint only. */
  readonly authTier: RoomSpeakerAuthTier;
  readonly ambiguous: boolean;
  readonly method: SpeakerEmbeddingMethod;
  readonly spokenIdentity: string;
  readonly guestFallback: boolean;
  readonly overlappingSpeakers?: readonly string[];
  readonly reason: string;
}

export const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "remote",
  "operate",
  "run_command",
  "start_mission",
  "plan_mission",
  "look_at_screen",
  "notifications",
  "tidy_storage",
  "listen_to_pc",
]);

/** Safe room-utility capabilities permitted during fail-closed `guest` turns. */
export const GUEST_SAFE_ROOM_UTILITIES: ReadonlySet<string> = new Set([
  "lights",
  "room_lights",
  "timers",
  "set_timer",
  "weather",
  "get_weather",
  "music",
  "play_music",
  "general_qa",
]);

/** Protected owner memory partitions that voiceprints can NEVER mount or read. */
export const OWNER_CRYPTO_PARTITIONS: ReadonlySet<string> = new Set([
  "owner_vault",
  "owner_work",
  "owner_projects",
]);

export interface HouseholdAuthRequest {
  tool: string;
  targetNamespace?: string;
  targetCalendarId?: string;
  isDestructive?: boolean;
  /** Origin of the identity claim. Voice/CAM++ sources are unconditionally blocked from privileged tools. */
  authSource?: HouseholdAuthSource;
  /** Explicit flag for actions requiring cryptographic owner proof (paired device or local confirmation). */
  requiresCryptographicAuth?: boolean;
}

export interface OwnerVoiceConfirmationChallenge {
  readonly challengeId: string;
  readonly nonceHex: string;
  readonly roomId: string;
  readonly satelliteId: string | null;
  readonly tool: string;
  readonly targetNamespace: string | null;
  readonly claimedSpeakerId: string | null;
  readonly authTier: RoomSpeakerAuthTier;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly confirmationChannels: readonly ("paired_phone" | "paired_watch" | "local_console")[];
  readonly status: "pending" | "approved" | "expired" | "denied";
}

export interface HouseholdAuthDecision {
  allowed: boolean;
  reason?: string;
  requiresOwnerConfirmation?: boolean;
  fallbackPrincipal?: "guest";
  challenge?: OwnerVoiceConfirmationChallenge;
}

const DEFAULT_MIN_SPEAKER_COSINE = 0.78;
const AMBIGUITY_MARGIN = 0.05;
const VOICEPRINT_BINS = 16;
const DEFAULT_CHALLENGE_TTL_MS = 120_000;

export const CAMPP_MODEL_ID = "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx";
export const CAMPP_DEFAULT_MIN_COSINE = 0.68;
export const CAMPP_DEFAULT_AMBIGUITY_MARGIN = 0.06;

/**
 * Tracks `HouseholdProfile` clones returned by voice/CAM++ matching so even if a caller
 * forgets to pass `authSource: "voice_campp"` or `"voice_hint_only"`, voice-derived profiles
 * can NEVER escalate to privileged, destructive, or `owner_vault` actions.
 */
const VOICE_DERIVED_PROFILES = new WeakSet<HouseholdProfile>();

export function isVoiceOrUnverifiedSource(
  profile: HouseholdProfile | null,
  authSource?: HouseholdAuthSource,
): boolean {
  if (
    authSource === "voice_hint_only" ||
    authSource === "voice_campp" ||
    authSource === "voice_heuristic" ||
    authSource === "unverified"
  ) {
    return true;
  }
  return profile !== null && VOICE_DERIVED_PROFILES.has(profile);
}

export function isOwnerCryptoPartition(namespace: string | undefined): boolean {
  if (!namespace) return false;
  const norm = namespace.trim().toLowerCase();
  return (
    OWNER_CRYPTO_PARTITIONS.has(norm) ||
    norm.startsWith("owner_vault") ||
    norm.startsWith("owner_work") ||
    norm.startsWith("owner_projects")
  );
}

function tagVoiceDerivedProfile(profile: HouseholdProfile): HouseholdProfile {
  const clone: HouseholdProfile = {
    ...profile,
    deviceIds: [...profile.deviceIds],
    calendarIds: [...profile.calendarIds],
    ...(profile.voiceEmbedding ? { voiceEmbedding: [...profile.voiceEmbedding] } : {}),
    ...(profile.camppEmbedding ? { camppEmbedding: [...profile.camppEmbedding] } : {}),
  };
  VOICE_DERIVED_PROFILES.add(clone);
  return clone;
}

/** Formats explicit spoken uncertainty for speaker-ID personalization (never asserts certainty). */
export function formatSpokenSpeakerUncertainty(
  displayName: string | null,
  confidence: number,
  threshold = CAMPP_DEFAULT_MIN_COSINE,
): string {
  const name = displayName?.trim() ?? "";
  if (!name || !Number.isFinite(confidence) || confidence < threshold) {
    return "someone I'm not sure I recognize";
  }
  if (confidence >= threshold + 0.08) {
    return `probably ${name}`;
  }
  return `possibly ${name}`;
}

export function l2Normalize(vec: readonly number[] | Float32Array): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    if (!Number.isFinite(v)) return [];
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) return [];
  const out = new Array<number>(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = Number(((vec[i] ?? 0) / norm).toFixed(6));
  }
  return out;
}

function goertzelPower(samples: Float32Array, freqHz: number, sampleRate = 16_000): number {
  const n = samples.length;
  if (n === 0) return 0;
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i += 1) {
    // Hann window broadens mainlobe to ~31 Hz on 32 ms frames so natural pitch vibrato matches cleanly.
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1));
    const s0 = (samples[i] ?? 0) * w + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return Math.max(0, power) / n;
}

/**
 * Extracts a deterministic, L2-normalized 24-dimensional acoustic voice-print vector
 * from 16 kHz mono PCM (16 frame-averaged log-spaced spectral Goertzel filterbank bins
 * across 100-3800 Hz, 4 temporal energy quartiles, and 4 ZCR distribution features).
 */
export function extractVoicePrint(pcm16k: Float32Array): number[] {
  if (pcm16k.length < 256) return [];
  const window = pcm16k.length > 16_000 ? pcm16k.subarray(0, 16_000) : pcm16k;
  let sumSq = 0;
  for (let i = 0; i < window.length; i += 1) {
    const s = window[i] ?? 0;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / window.length);
  if (!Number.isFinite(rms) || rms < 1e-4) return [];

  const features: number[] = [];
  const fMin = 100;
  const fMax = 3800;
  const frameSize = Math.min(512, window.length);
  const frameStep = Math.max(128, Math.floor(frameSize / 2));
  const frameStarts: number[] = [];
  for (let start = 0; start + frameSize <= window.length; start += frameStep) {
    frameStarts.push(start);
  }
  if (frameStarts.length === 0) frameStarts.push(0);

  for (let b = 0; b < VOICEPRINT_BINS; b += 1) {
    const freq = fMin * Math.pow(fMax / fMin, b / (VOICEPRINT_BINS - 1));
    let totalPower = 0;
    for (const start of frameStarts) {
      totalPower += goertzelPower(window.subarray(start, start + frameSize), freq, 16_000);
    }
    features.push(Math.log1p((totalPower / frameStarts.length) * 100));
  }

  // 4 temporal energy quartile ratios + 4 ZCR quartile ratios.
  const qLen = Math.max(1, Math.floor(window.length / 4));
  for (let q = 0; q < 4; q += 1) {
    const start = q * qLen;
    const end = q === 3 ? window.length : Math.min(window.length, start + qLen);
    let qSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = window[i] ?? 0;
      qSq += s * s;
    }
    const qRms = Math.sqrt(qSq / Math.max(1, end - start));
    features.push(Math.min(2, qRms / rms) * 0.25);
  }
  for (let q = 0; q < 4; q += 1) {
    const start = q * qLen;
    const end = q === 3 ? window.length : Math.min(window.length, start + qLen);
    let zc = 0;
    for (let i = start + 1; i < end; i += 1) {
      const a = window[i - 1] ?? 0;
      const b = window[i] ?? 0;
      if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) zc += 1;
    }
    features.push((zc / Math.max(1, end - start)) * 0.5);
  }

  return l2Normalize(features);
}

// --- Real 80-Bin Triangular Log-Mel Filterbank & 192-D Calibrated CPU Embedding ---

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

/** In-place iterative Cooley-Tukey radix-2 FFT (power-of-two `re.length`). */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i += 1) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i] ?? 0;
      const ti = im[i] ?? 0;
      re[i] = re[j] ?? 0;
      im[i] = im[j] ?? 0;
      re[j] = tr;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wCos = Math.cos(angle);
    const wSin = Math.sin(angle);
    for (let start = 0; start < n; start += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < half; k += 1) {
        const uIdx = start + k;
        const vIdx = uIdx + half;
        const uRe = re[uIdx] ?? 0;
        const uIm = im[uIdx] ?? 0;
        const vRe = (re[vIdx] ?? 0) * curRe - (im[vIdx] ?? 0) * curIm;
        const vIm = (re[vIdx] ?? 0) * curIm + (im[vIdx] ?? 0) * curRe;
        re[uIdx] = uRe + vRe;
        im[uIdx] = uIm + vIm;
        re[vIdx] = uRe - vRe;
        im[vIdx] = uIm - vIm;
        const nextRe = curRe * wCos - curIm * wSin;
        curIm = curRe * wSin + curIm * wCos;
        curRe = nextRe;
      }
    }
  }
}

interface RawFbankMatrix {
  readonly rawLogMel: Float32Array;
  readonly cmnLogMel: Float32Array;
  readonly frames: number;
  readonly bins: number;
  readonly rms: number;
}

function computeRawAndCmnLogMel(
  pcm16k: Float32Array,
  sampleRate = 16_000,
  numBins = 80,
): RawFbankMatrix {
  const frameLen = Math.min(400, Math.max(64, Math.round(sampleRate * 0.025)));
  const frameShift = Math.max(32, Math.round(sampleRate * 0.01));
  if (pcm16k.length < frameLen) {
    return {
      rawLogMel: new Float32Array(numBins),
      cmnLogMel: new Float32Array(numBins),
      frames: 1,
      bins: numBins,
      rms: 0,
    };
  }
  let sumSq = 0;
  for (let i = 0; i < pcm16k.length; i += 1) {
    const s = pcm16k[i] ?? 0;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / pcm16k.length);

  let fftSize = 64;
  while (fftSize < frameLen) fftSize <<= 1;
  const specBins = (fftSize >> 1) + 1;

  // Build triangular Mel filterbank weights (20 Hz .. min(7600, nyquist - 50) Hz).
  const fMin = 20;
  const fMax = Math.min(7600, Math.max(400, sampleRate / 2 - 50));
  const melMin = hzToMel(fMin);
  const melMax = hzToMel(fMax);
  const binPoints = new Float64Array(numBins + 2);
  for (let m = 0; m < numBins + 2; m += 1) {
    const mel = melMin + ((melMax - melMin) * m) / (numBins + 1);
    const hz = melToHz(mel);
    binPoints[m] = (hz * fftSize) / sampleRate;
  }

  // Povey window (Hann^0.85) matching Kaldi / WeSpeaker Fbank convention.
  const win = new Float64Array(frameLen);
  for (let i = 0; i < frameLen; i += 1) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, frameLen - 1));
    win[i] = Math.pow(Math.max(0, hann), 0.85);
  }

  const maxFrames = Math.min(400, Math.floor((pcm16k.length - frameLen) / frameShift) + 1);
  const rawLogMel = new Float32Array(maxFrames * numBins);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const power = new Float64Array(specBins);

  for (let f = 0; f < maxFrames; f += 1) {
    const start = f * frameShift;
    re.fill(0);
    im.fill(0);
    // Pre-emphasis (0.97) + Povey windowing.
    let prev = pcm16k[start] ?? 0;
    re[0] = prev * (win[0] ?? 1);
    for (let i = 1; i < frameLen; i += 1) {
      const cur = pcm16k[start + i] ?? 0;
      re[i] = (cur - 0.97 * prev) * (win[i] ?? 1);
      prev = cur;
    }
    fftRadix2(re, im);
    for (let k = 0; k < specBins; k += 1) {
      const r = re[k] ?? 0;
      const ii = im[k] ?? 0;
      power[k] = (r * r + ii * ii) / fftSize;
    }
    const rowOff = f * numBins;
    for (let m = 0; m < numBins; m += 1) {
      const left = binPoints[m] ?? 0;
      const center = binPoints[m + 1] ?? left + 1;
      const right = binPoints[m + 2] ?? center + 1;
      const kStart = Math.max(0, Math.floor(left));
      const kEnd = Math.min(specBins - 1, Math.ceil(right));
      let energy = 0;
      for (let k = kStart; k <= kEnd; k += 1) {
        let weight = 0;
        if (k >= left && k <= center && center > left) {
          weight = (k - left) / (center - left);
        } else if (k > center && k <= right && right > center) {
          weight = (right - k) / (right - center);
        }
        if (weight > 0) energy += (power[k] ?? 0) * weight;
      }
      rawLogMel[rowOff + m] = Math.log(Math.max(1e-7, energy));
    }
  }

  // Cepstral Mean Normalization (CMN) across time frames per Mel bin for CAM++ ONNX input.
  const cmnLogMel = new Float32Array(rawLogMel.length);
  for (let b = 0; b < numBins; b += 1) {
    let mean = 0;
    for (let f = 0; f < maxFrames; f += 1) mean += rawLogMel[f * numBins + b] ?? 0;
    mean /= maxFrames;
    for (let f = 0; f < maxFrames; f += 1) {
      cmnLogMel[f * numBins + b] = (rawLogMel[f * numBins + b] ?? 0) - mean;
    }
  }

  return { rawLogMel, cmnLogMel, frames: maxFrames, bins: numBins, rms };
}

/**
 * Computes real 80-bin triangular log-Mel filterbank features `(frames x 80)` with pre-emphasis,
 * Povey windowing, radix-2 FFT power spectrum, and per-bin cepstral mean normalization expected
 * by `WeSpeaker` / `3D-Speaker` `CAM++` ONNX models (`[1, T, 80]`).
 */
export function computeCamppFbankFeatures(
  pcm16k: Float32Array,
  sampleRate = 16_000,
  numBins = 80,
): { data: Float32Array; frames: number; bins: number } {
  const res = computeRawAndCmnLogMel(pcm16k, sampleRate, numBins);
  return { data: res.cmnLogMel, frames: res.frames, bins: res.bins };
}

/**
 * Deterministic calibrated 192-dimensional CPU speaker embedding fallback derived directly from
 * 80-bin triangular log-Mel Fbank statistics (80 per-bin spectral means normalized against frame
 * floor + 80 per-bin temporal standard deviations + 32 sub-band spectral-contour delta features).
 * Used cleanly whenever no local CAM++ `.onnx` weights file is installed on disk (0 MB VRAM).
 */
export function extractCalibratedCpuEmbedding(
  pcm16k: Float32Array,
  sampleRate = 16_000,
): number[] {
  if (pcm16k.length < 400) return [];
  const { rawLogMel, frames, bins, rms } = computeRawAndCmnLogMel(pcm16k, sampleRate, 80);
  if (!Number.isFinite(rms) || rms < 1e-4 || frames < 1) return [];

  const binMeans = new Float64Array(bins);
  const binStds = new Float64Array(bins);
  let globalMean = 0;
  for (let b = 0; b < bins; b += 1) {
    let sum = 0;
    for (let f = 0; f < frames; f += 1) sum += rawLogMel[f * bins + b] ?? 0;
    const m = sum / frames;
    binMeans[b] = m;
    globalMean += m;
  }
  globalMean /= bins;

  for (let b = 0; b < bins; b += 1) {
    const m = binMeans[b] ?? 0;
    let varSum = 0;
    for (let f = 0; f < frames; f += 1) {
      const d = (rawLogMel[f * bins + b] ?? 0) - m;
      varSum += d * d;
    }
    binStds[b] = Math.sqrt(varSum / frames);
  }

  // 192-D vector: 80 centered log-Mel bin means + 80 temporal stds + 32 adjacent sub-band slopes.
  const features = new Float32Array(192);
  for (let b = 0; b < 80; b += 1) {
    // Emphasize spectral shape relative to loudness so gain differences do not drift speaker identity.
    features[b] = ((binMeans[b] ?? 0) - globalMean) * 1.0;
    features[80 + b] = (binStds[b] ?? 0) * 0.35;
  }
  for (let g = 0; g < 32; g += 1) {
    const b0 = Math.min(78, Math.floor((g * 78) / 32));
    const b1 = Math.min(79, b0 + 2);
    const slope = (binMeans[b1] ?? 0) - (binMeans[b0] ?? 0);
    features[160 + g] = slope * 0.5;
  }
  return l2Normalize(features);
}

// --- CPU-Only CAM++ (`sherpa-onnx` / `WeSpeaker`) Speaker-Embedding Matcher ---

export type CamppExtractorFn = (
  pcm16k: Float32Array,
  sampleRate: number,
) => Promise<Float32Array | readonly number[]>;

export interface CamppSpeakerMatcherOptions {
  /** Path to a local `sherpa-onnx` / `WeSpeaker` CAM++ `.onnx` model file. */
  modelPath?: string;
  /** Strictly CPU-only provider (`"cpu"`). Passing any non-CPU provider throws. */
  provider?: "cpu";
  /** CPU intra-op threads (default 2). */
  numThreads?: number;
  /** Minimum cosine similarity for a match (default 0.68). */
  minCosine?: number;
  /** Minimum gap over the runner-up speaker to avoid ambiguity (default 0.06). */
  ambiguityMargin?: number;
  /** Injectable `sherpa-onnx` / ONNX CAM++ embedding extractor for runtime binding or deterministic tests. */
  extractor?: CamppExtractorFn;
}

export interface CamppSpeakerMatch {
  matched: boolean;
  userId: string | null;
  displayName: string | null;
  profile: HouseholdProfile | null;
  confidence: number;
  margin: number;
  /** Explicit spoken uncertainty phrasing (e.g. "probably Alex", "possibly Alex"). */
  spokenIdentity: string;
  method: SpeakerEmbeddingMethod;
  readonly provider: "cpu";
  /** Hard-enforced invariant: CAM++ voice ID is NEVER cryptographic authorization. */
  readonly authEligible: false;
  readonly authTier: RoomSpeakerAuthTier;
  reason: string;
}

/**
 * CPU-Only CAM++ (`sherpa-onnx` / `WeSpeaker` / ONNX Runtime CPU) speaker-embedding matcher.
 * Runs exclusively on CPU (`executionProviders: ["cpu"]`, 0 MB VRAM) and exists strictly
 * for AAL0 convenience personalization (`"probably Alex"`) — NEVER cryptographic authorization.
 */
export class CamppSpeakerMatcher {
  readonly provider = "cpu" as const;
  readonly modelPath: string | null;
  readonly minCosine: number;
  readonly ambiguityMargin: number;
  private readonly numThreads: number;
  private readonly customExtractor?: CamppExtractorFn;
  private sessionPromise: Promise<OrtModule.InferenceSession | null> | null = null;

  constructor(options: CamppSpeakerMatcherOptions = {}) {
    if (options.provider !== undefined && options.provider !== "cpu") {
      throw new Error(
        `CAM++ speaker matcher is strictly CPU-only (got provider "${String(options.provider)}").`,
      );
    }
    this.modelPath = options.modelPath?.trim() || null;
    this.numThreads = Math.max(1, Math.min(4, Math.round(options.numThreads ?? 2)));
    this.minCosine = Math.max(0.3, Math.min(0.99, options.minCosine ?? CAMPP_DEFAULT_MIN_COSINE));
    this.ambiguityMargin = Math.max(
      0.01,
      Math.min(0.4, options.ambiguityMargin ?? CAMPP_DEFAULT_AMBIGUITY_MARGIN),
    );
    this.customExtractor = options.extractor;
  }

  hasOnnxModelOnDisk(): boolean {
    return Boolean(this.modelPath && existsSync(this.modelPath));
  }

  private async ensureCpuSession(): Promise<OrtModule.InferenceSession | null> {
    if (!this.modelPath || !existsSync(this.modelPath)) return null;
    if (!this.sessionPromise) {
      const modelPath = this.modelPath;
      const pending = loadOrt()
        .then((ort) =>
          ort.InferenceSession.create(modelPath, {
            // Strictly CPU execution provider: zero GPU VRAM allocation.
            executionProviders: ["cpu"],
            intraOpNumThreads: this.numThreads,
            graphOptimizationLevel: "all",
          }),
        )
        .catch(() => null);
      this.sessionPromise = pending;
    }
    return this.sessionPromise;
  }

  /**
   * Extracts an L2-normalized CAM++ embedding on CPU via lazy `onnxruntime-node` when an ONNX
   * model file is present, falling back cleanly to the deterministic 192-D calibrated log-Mel
   * Fbank CPU embedding extractor when no ONNX model is installed on disk.
   */
  async extractEmbedding(
    pcm16k: Float32Array,
    sampleRate = 16_000,
  ): Promise<{ embedding: number[]; method: SpeakerEmbeddingMethod }> {
    if (pcm16k.length < 256) {
      return {
        embedding: [],
        method: this.customExtractor ? "campp-sherpa-onnx" : "calibrated-fbank-cpu",
      };
    }
    if (this.customExtractor) {
      const raw = await this.customExtractor(pcm16k, sampleRate);
      return { embedding: l2Normalize(raw), method: "campp-sherpa-onnx" };
    }
    const session = await this.ensureCpuSession();
    if (session) {
      const ort = await loadOrt();
      const fbank = computeCamppFbankFeatures(pcm16k, sampleRate, 80);
      const inputName = session.inputNames[0] ?? "feats";
      const outputName = session.outputNames[0] ?? "embs";
      const outputs = await session.run({
        [inputName]: new ort.Tensor("float32", fbank.data, [1, fbank.frames, fbank.bins]),
      });
      const embTensor = outputs[outputName];
      if (embTensor && embTensor.data instanceof Float32Array) {
        return { embedding: l2Normalize(embTensor.data), method: "campp-sherpa-onnx" };
      }
    }
    const calibrated = extractCalibratedCpuEmbedding(pcm16k, sampleRate);
    if (calibrated.length > 0) {
      return { embedding: calibrated, method: "calibrated-fbank-cpu" };
    }
    return { embedding: extractVoicePrint(pcm16k), method: "acoustic-fallback" };
  }

  /** Computes an averaged L2-normalized centroid embedding across 1+ enrollment clips. */
  async buildEnrollmentCentroid(
    clips: readonly Float32Array[],
    sampleRate = 16_000,
  ): Promise<{ embedding: number[]; method: SpeakerEmbeddingMethod }> {
    const vectors: number[][] = [];
    let method: SpeakerEmbeddingMethod = "calibrated-fbank-cpu";
    for (const clip of clips) {
      const res = await this.extractEmbedding(clip, sampleRate);
      if (res.embedding.length > 0) {
        vectors.push(res.embedding);
        method = res.method;
      }
    }
    if (vectors.length === 0) return { embedding: [], method };
    const dim = vectors[0]?.length ?? 0;
    const sum = new Array<number>(dim).fill(0);
    let count = 0;
    for (const vec of vectors) {
      if (vec.length !== dim) continue;
      for (let i = 0; i < dim; i += 1) {
        sum[i] = (sum[i] ?? 0) + (vec[i] ?? 0);
      }
      count += 1;
    }
    if (count === 0) return { embedding: [], method };
    return {
      embedding: l2Normalize(sum.map((v) => v / count)),
      method,
    };
  }

  /** Matches a precomputed embedding against household profiles, failing closed on low confidence or ambiguity. */
  matchEmbedding(
    embedding: readonly number[],
    profiles: readonly HouseholdProfile[],
    method: SpeakerEmbeddingMethod = "campp-sherpa-onnx",
  ): CamppSpeakerMatch {
    if (embedding.length === 0) {
      return {
        matched: false,
        userId: null,
        displayName: null,
        profile: null,
        confidence: 0,
        margin: 0,
        spokenIdentity: formatSpokenSpeakerUncertainty(null, 0, this.minCosine),
        method,
        provider: "cpu",
        authEligible: false,
        authTier: "voice_hint_only",
        reason: "Empty or silent audio segment.",
      };
    }

    const scored: { profile: HouseholdProfile; score: number }[] = [];
    for (const profile of profiles) {
      const ref =
        method === "acoustic-fallback"
          ? profile.voiceEmbedding ?? profile.camppEmbedding
          : profile.camppEmbedding ?? profile.voiceEmbedding;
      if (!ref || ref.length !== embedding.length) continue;
      scored.push({ profile, score: cosineSimilarity(embedding, ref) });
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const runnerUp = scored[1];
    const bestScore = best?.score ?? 0;
    const margin = best ? bestScore - (runnerUp?.score ?? 0) : 0;

    if (!best || bestScore < this.minCosine) {
      return {
        matched: false,
        userId: null,
        displayName: null,
        profile: null,
        confidence: Number(bestScore.toFixed(4)),
        margin: Number(margin.toFixed(4)),
        spokenIdentity: formatSpokenSpeakerUncertainty(null, bestScore, this.minCosine),
        method,
        provider: "cpu",
        authEligible: false,
        authTier: "voice_hint_only",
        reason: `Top cosine similarity (${bestScore.toFixed(3)}) below threshold (${this.minCosine}).`,
      };
    }

    if (runnerUp && margin < this.ambiguityMargin) {
      return {
        matched: false,
        userId: null,
        displayName: null,
        profile: null,
        confidence: Number(bestScore.toFixed(4)),
        margin: Number(margin.toFixed(4)),
        spokenIdentity: formatSpokenSpeakerUncertainty(null, 0, this.minCosine),
        method,
        provider: "cpu",
        authEligible: false,
        authTier: "voice_hint_only",
        reason: `Ambiguous speaker match (margin ${margin.toFixed(3)} < ${this.ambiguityMargin}).`,
      };
    }

    const tagged = tagVoiceDerivedProfile(best.profile);
    const spokenIdentity = formatSpokenSpeakerUncertainty(
      best.profile.displayName,
      bestScore,
      this.minCosine,
    );
    return {
      matched: true,
      userId: best.profile.userId,
      displayName: best.profile.displayName,
      profile: tagged,
      confidence: Number(bestScore.toFixed(4)),
      margin: Number(margin.toFixed(4)),
      spokenIdentity,
      method,
      provider: "cpu",
      authEligible: false,
      authTier: "voice_hint_only",
      reason: `Matched ${spokenIdentity} (cosine ${bestScore.toFixed(3)}, AAL0 convenience hint only).`,
    };
  }

  /** Extracts an embedding on CPU and matches against registered household profiles. */
  async identifyAudio(
    pcm16k: Float32Array,
    profiles: readonly HouseholdProfile[],
    sampleRate = 16_000,
  ): Promise<CamppSpeakerMatch> {
    const { embedding, method } = await this.extractEmbedding(pcm16k, sampleRate);
    const hasDimensionMatch = profiles.some(
      (p) =>
        (p.camppEmbedding && p.camppEmbedding.length === embedding.length) ||
        (p.voiceEmbedding && p.voiceEmbedding.length === embedding.length),
    );
    if (!hasDimensionMatch && profiles.some((p) => (p.voiceEmbedding?.length ?? 0) === 24)) {
      const legacy = extractVoicePrint(pcm16k);
      return this.matchEmbedding(legacy, profiles, "acoustic-fallback");
    }
    return this.matchEmbedding(embedding, profiles, method);
  }

  async dispose(): Promise<void> {
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    if (pending) {
      const session = await pending.catch(() => null);
      await session?.release().catch(() => undefined);
    }
  }
}

// --- Opt-In `pyannote/speaker-diarization-community-1` (`CC-BY-4.0`) Adapter ---

const PERMANENTLY_BLOCKED_DIARIZATION_LICENSES_RE =
  /(?:^|[\s,;(/])(?:CC-BY-NC(?:-[A-Z0-9.]+)?|CC-BY-SA(?:-[A-Z0-9.]+)?|AGPL(?:-[A-Z0-9.]+)?|GPL(?:-[A-Z0-9.]+)?|LGPL(?:-[A-Z0-9.]+)?|PROPRIETARY|NON-COMMERCIAL)(?:$|[\s,;)/])/i;

export interface DiarizationLicenseVerdict {
  readonly allowed: boolean;
  readonly requiresExplicitConsent: boolean;
  readonly permanentlyBlocked: boolean;
  readonly normalizedLicense: string;
  readonly reason: string;
}

/**
 * Enforces commercial & community license compliance for opt-in diarization weights:
 * - Permanently hard-blocks `CC-BY-NC-*`, `CC-BY-SA-*`, `GPL-*`, `AGPL-*`, `Proprietary`.
 * - Permits `Apache-2.0`, `MIT`, `BSD-3-Clause` without extra consent.
 * - Permits `CC-BY-4.0` (`pyannote/speaker-diarization-community-1`) STRICTLY with explicit opt-in consent.
 */
export function validateDiarizationLicense(spdxLicense: string): DiarizationLicenseVerdict {
  const normalized = spdxLicense.trim();
  if (!normalized) {
    return {
      allowed: false,
      requiresExplicitConsent: false,
      permanentlyBlocked: true,
      normalizedLicense: "",
      reason: "Empty or unspecified diarization model license is rejected fail-closed.",
    };
  }
  if (PERMANENTLY_BLOCKED_DIARIZATION_LICENSES_RE.test(normalized)) {
    return {
      allowed: false,
      requiresExplicitConsent: false,
      permanentlyBlocked: true,
      normalizedLicense: normalized,
      reason: `License "${normalized}" is permanently blocked (CC-BY-NC-*, CC-BY-SA-*, copyleft, and proprietary weights are prohibited).`,
    };
  }
  const upper = normalized.toUpperCase();
  if (upper === "APACHE-2.0" || upper === "MIT" || upper === "BSD-3-CLAUSE") {
    return {
      allowed: true,
      requiresExplicitConsent: false,
      permanentlyBlocked: false,
      normalizedLicense: normalized,
      reason: `Permissive license "${normalized}" permitted.`,
    };
  }
  if (upper === "CC-BY-4.0") {
    return {
      allowed: true,
      requiresExplicitConsent: true,
      permanentlyBlocked: false,
      normalizedLicense: "CC-BY-4.0",
      reason:
        "CC-BY-4.0 weights require explicit opt-in user license acceptance before enablement (disabled by default).",
    };
  }
  return {
    allowed: false,
    requiresExplicitConsent: false,
    permanentlyBlocked: true,
    normalizedLicense: normalized,
    reason: `Unrecognized license "${normalized}" is rejected fail-closed.`,
  };
}

export interface DiarizationSegment {
  readonly startSec: number;
  readonly endSec: number;
  readonly speakerId: string | null;
  readonly displayName: string | null;
  readonly confidence: number;
  readonly ambiguous: boolean;
}

export interface DiarizationResult {
  readonly active: boolean;
  readonly modelId: string;
  readonly commitSha: string;
  readonly license: "CC-BY-4.0";
  readonly overlappingDetected: boolean;
  readonly distinctSpeakers: readonly string[];
  readonly segments: readonly DiarizationSegment[];
  readonly reason: string;
}

export type CustomDiarizerRunner = (
  pcm16k: Float32Array,
  sampleRate: number,
  profiles: readonly HouseholdProfile[],
) => Promise<{
  readonly segments: readonly DiarizationSegment[];
  readonly overlappingDetected: boolean;
  readonly distinctSpeakers: readonly string[];
}>;

export interface PyannoteDiarizationStatus {
  readonly enabled: boolean;
  readonly ccBy40ConsentAccepted: boolean;
  readonly modelId: string;
  readonly commitSha: string;
  readonly runtimeRepo: string;
  readonly runtimeCommitSha: string;
  readonly runtimeLicense: "MIT";
  readonly weightsLicense: "CC-BY-4.0";
  readonly blockedLicensesNotice: string;
}

/**
 * Optional opt-in overlapping multi-speaker diarization adapter targeting
 * `pyannote/speaker-diarization-community-1` (`pyannote.audio` MIT, weights `CC-BY-4.0`,
 * verified real 40-hex commit SHA `3533c8cf8e369892e6b79ff1bf80f7b0286a54ee`).
 *
 * Strictly DISABLED by default. Requires explicit `CC-BY-4.0` consent acceptance before
 * enablement; revoking consent immediately disables diarization.
 */
export class PyannoteDiarizationAdapter {
  readonly modelId = SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteDiarizationCommunity1.repo;
  readonly commitSha = SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteDiarizationCommunity1.commitSha;
  readonly runtimeRepo = SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteAudio.repo;
  readonly runtimeCommitSha = SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteAudio.commitSha;
  readonly runtimeLicense = "MIT" as const;
  readonly weightsLicense = "CC-BY-4.0" as const;

  private enabledState = false;
  private consentAccepted = false;
  private readonly customRunner?: CustomDiarizerRunner;

  constructor(options: { customRunner?: CustomDiarizerRunner } = {}) {
    this.customRunner = options.customRunner;
  }

  get enabled(): boolean {
    return this.enabledState && this.consentAccepted;
  }

  get ccBy40ConsentAccepted(): boolean {
    return this.consentAccepted;
  }

  /** Records explicit user acceptance/revocation of `CC-BY-4.0` attribution consent. */
  recordCcBy40Consent(accepted: boolean): PyannoteDiarizationStatus {
    this.consentAccepted = accepted === true;
    if (!this.consentAccepted) {
      this.enabledState = false;
    }
    return this.status();
  }

  /** Enables or disables opt-in diarization, refusing enablement without explicit `CC-BY-4.0` consent. */
  setEnabled(
    enabled: boolean,
    licenseOverride?: string,
  ): { ok: boolean; reason: string; status: PyannoteDiarizationStatus } {
    if (!enabled) {
      this.enabledState = false;
      return {
        ok: true,
        reason: "Opt-in pyannote diarization disabled.",
        status: this.status(),
      };
    }
    const verdict = validateDiarizationLicense(licenseOverride ?? this.weightsLicense);
    if (!verdict.allowed) {
      this.enabledState = false;
      return {
        ok: false,
        reason: verdict.reason,
        status: this.status(),
      };
    }
    if (verdict.requiresExplicitConsent && !this.consentAccepted) {
      this.enabledState = false;
      return {
        ok: false,
        reason:
          "Explicit CC-BY-4.0 license consent is required before enabling pyannote/speaker-diarization-community-1.",
        status: this.status(),
      };
    }
    this.enabledState = true;
    return {
      ok: true,
      reason: `Opt-in pyannote diarization enabled (${this.modelId}@${this.commitSha.slice(0, 10)}, CC-BY-4.0).`,
      status: this.status(),
    };
  }

  status(): PyannoteDiarizationStatus {
    return {
      enabled: this.enabled,
      ccBy40ConsentAccepted: this.consentAccepted,
      modelId: this.modelId,
      commitSha: this.commitSha,
      runtimeRepo: this.runtimeRepo,
      runtimeCommitSha: this.runtimeCommitSha,
      runtimeLicense: this.runtimeLicense,
      weightsLicense: this.weightsLicense,
      blockedLicensesNotice: "CC-BY-NC-* and CC-BY-SA-* weights are permanently blocked.",
    };
  }

  /**
   * Runs sliding-window overlapping multi-speaker diarization when opted in.
   * Detects multiple distinct speakers or overlapping speech frames so room attribution can fail
   * closed to `guest` (`ambiguous: true`) with zero persona confusion.
   */
  async diarize(
    pcm16k: Float32Array,
    sampleRate: number,
    profiles: readonly HouseholdProfile[],
    matcher: CamppSpeakerMatcher,
  ): Promise<DiarizationResult> {
    if (!this.enabled) {
      return {
        active: false,
        modelId: this.modelId,
        commitSha: this.commitSha,
        license: this.weightsLicense,
        overlappingDetected: false,
        distinctSpeakers: [],
        segments: [],
        reason: "Opt-in pyannote diarization is disabled (requires explicit CC-BY-4.0 consent).",
      };
    }
    if (this.customRunner) {
      const res = await this.customRunner(pcm16k, sampleRate, profiles);
      return {
        active: true,
        modelId: this.modelId,
        commitSha: this.commitSha,
        license: this.weightsLicense,
        overlappingDetected: res.overlappingDetected || res.distinctSpeakers.length > 1,
        distinctSpeakers: [...res.distinctSpeakers],
        segments: [...res.segments],
        reason:
          res.overlappingDetected || res.distinctSpeakers.length > 1
            ? `Detected overlapping/multi-speaker turn (${res.distinctSpeakers.length} speakers) — failing closed to guest.`
            : "Single-speaker turn confirmed by opt-in diarization.",
      };
    }

    const winSamples = Math.max(400, Math.round(sampleRate * 0.5));
    const hopSamples = Math.max(200, Math.round(sampleRate * 0.25));
    const segments: DiarizationSegment[] = [];
    const seenSpeakers = new Set<string>();
    let ambiguousWindows = 0;

    if (pcm16k.length <= winSamples) {
      const m = await matcher.identifyAudio(pcm16k, profiles, sampleRate);
      if (m.matched && m.userId) seenSpeakers.add(m.userId);
      const isAmbig = !m.matched && m.reason.toLowerCase().includes("ambiguous");
      if (isAmbig) ambiguousWindows += 1;
      segments.push({
        startSec: 0,
        endSec: Number((pcm16k.length / Math.max(1, sampleRate)).toFixed(3)),
        speakerId: m.userId,
        displayName: m.displayName,
        confidence: m.confidence,
        ambiguous: isAmbig,
      });
    } else {
      for (let start = 0; start + winSamples <= pcm16k.length; start += hopSamples) {
        const slice = pcm16k.subarray(start, start + winSamples);
        let sq = 0;
        for (let i = 0; i < slice.length; i += 1) {
          const s = slice[i] ?? 0;
          sq += s * s;
        }
        if (Math.sqrt(sq / slice.length) < 1e-4) continue;
        const m = await matcher.identifyAudio(slice, profiles, sampleRate);
        if (m.matched && m.userId) seenSpeakers.add(m.userId);
        const isAmbig = !m.matched && m.reason.toLowerCase().includes("ambiguous");
        if (isAmbig) ambiguousWindows += 1;
        segments.push({
          startSec: Number((start / sampleRate).toFixed(3)),
          endSec: Number(((start + winSamples) / sampleRate).toFixed(3)),
          speakerId: m.userId,
          displayName: m.displayName,
          confidence: m.confidence,
          ambiguous: isAmbig,
        });
      }
    }

    const distinctSpeakers = [...seenSpeakers];
    const overlappingDetected = distinctSpeakers.length > 1 || ambiguousWindows > 0;
    return {
      active: true,
      modelId: this.modelId,
      commitSha: this.commitSha,
      license: this.weightsLicense,
      overlappingDetected,
      distinctSpeakers,
      segments,
      reason: overlappingDetected
        ? `Multi-speaker or overlapping speech detected (${distinctSpeakers.length} speaker(s), ${ambiguousWindows} ambiguous window(s)) — failing closed to guest.`
        : `Single-speaker turn (${distinctSpeakers[0] ?? "unknown"}).`,
    };
  }
}

export class HouseholdIsolationManager {
  enabled: boolean;
  /** Instant Guest Mode: forces every voice/room turn strictly into fail-closed `guest`. */
  guestMode: boolean;
  readonly diarization: PyannoteDiarizationAdapter;
  private readonly profiles = new Map<string, HouseholdProfile>();
  private readonly roomRules = new Map<string, RoomPrivacyRule>();
  private readonly camppMatcher: CamppSpeakerMatcher;
  private readonly pendingChallenges = new Map<
    string,
    { challenge: OwnerVoiceConfirmationChallenge; expiresAtMs: number; consumed: boolean }
  >();
  private readonly confirmationKey: Buffer;
  private readonly now: () => number;

  constructor(
    options: {
      enabled?: boolean;
      guestMode?: boolean;
      campp?: CamppSpeakerMatcher | CamppSpeakerMatcherOptions;
      diarization?: PyannoteDiarizationAdapter;
      confirmationSecret?: Buffer;
      now?: () => number;
    } = {},
  ) {
    this.enabled = options.enabled ?? false;
    this.guestMode = options.guestMode ?? false;
    this.camppMatcher =
      options.campp instanceof CamppSpeakerMatcher
        ? options.campp
        : new CamppSpeakerMatcher(options.campp);
    this.diarization = options.diarization ?? new PyannoteDiarizationAdapter();
    this.confirmationKey = options.confirmationSecret
      ? Buffer.from(options.confirmationSecret)
      : randomBytes(32);
    this.now = options.now ?? (() => Date.now());
  }

  registerProfile(profile: HouseholdProfile): void {
    this.profiles.set(profile.userId, {
      ...profile,
      deviceIds: [...profile.deviceIds],
      calendarIds: [...profile.calendarIds],
      ...(profile.voiceEmbedding ? { voiceEmbedding: [...profile.voiceEmbedding] } : {}),
      ...(profile.camppEmbedding ? { camppEmbedding: [...profile.camppEmbedding] } : {}),
    });
  }

  removeProfile(userId: string): boolean {
    return this.profiles.delete(userId);
  }

  getProfile(userId: string): HouseholdProfile | null {
    return this.profiles.get(userId) ?? null;
  }

  listProfiles(): HouseholdProfile[] {
    return [...this.profiles.values()];
  }

  setRoomPrivacyRule(rule: RoomPrivacyRule): RoomPrivacyRule {
    const cleanId = rule.roomId.trim();
    if (!cleanId) throw new Error("Room privacy rule requires a non-empty roomId.");
    const stored: RoomPrivacyRule = {
      roomId: cleanId,
      ...(rule.label?.trim() ? { label: rule.label.trim() } : {}),
      guestModeOnly: rule.guestModeOnly === true,
      allowMemberMemories: rule.allowMemberMemories !== false && rule.guestModeOnly !== true,
      ...(rule.satelliteId?.trim() ? { satelliteId: rule.satelliteId.trim() } : {}),
    };
    this.roomRules.set(cleanId, stored);
    return stored;
  }

  removeRoomPrivacyRule(roomId: string): boolean {
    return this.roomRules.delete(roomId.trim());
  }

  getRoomPrivacyRule(roomId: string): RoomPrivacyRule | null {
    return this.roomRules.get(roomId.trim()) ?? null;
  }

  listRoomPrivacyRules(): RoomPrivacyRule[] {
    return [...this.roomRules.values()];
  }

  hasCamppOnnxModelOnDisk(): boolean {
    return this.camppMatcher.hasOnnxModelOnDisk();
  }

  /** Enrolls a household member's CAM++ / calibrated Fbank CPU speaker embedding from 1+ audio samples. */
  async enrollCamppVoice(
    userId: string,
    clips: readonly Float32Array[],
    sampleRate = 16_000,
  ): Promise<{ ok: boolean; dimension: number; method: SpeakerEmbeddingMethod }> {
    const existing = this.profiles.get(userId);
    if (!existing) {
      throw new Error(`Cannot enroll CAM++ voice for unknown household user "${userId}".`);
    }
    const { embedding, method } = await this.camppMatcher.buildEnrollmentCentroid(clips, sampleRate);
    if (embedding.length === 0) {
      return { ok: false, dimension: 0, method };
    }
    this.profiles.set(userId, {
      ...existing,
      camppEmbedding: embedding,
    });
    return { ok: true, dimension: embedding.length, method };
  }

  /**
   * Identifies a speaker via cosine similarity, failing closed on low confidence or ambiguity.
   * Returned profile is tagged as voice-derived and can NEVER authorize privileged/destructive tools.
   */
  identifySpeaker(
    embedding: readonly number[],
    minCosine = DEFAULT_MIN_SPEAKER_COSINE,
  ): HouseholdProfile | null {
    if (this.guestMode || embedding.length === 0) return null;
    const scored: { profile: HouseholdProfile; score: number }[] = [];
    for (const profile of this.profiles.values()) {
      const ref =
        profile.voiceEmbedding && profile.voiceEmbedding.length === embedding.length
          ? profile.voiceEmbedding
          : profile.camppEmbedding && profile.camppEmbedding.length === embedding.length
            ? profile.camppEmbedding
            : null;
      if (!ref) continue;
      scored.push({
        profile,
        score: cosineSimilarity(embedding, ref),
      });
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (!best || best.score < minCosine) return null;
    const runnerUp = scored[1];
    if (runnerUp && best.score - runnerUp.score < AMBIGUITY_MARGIN) return null;
    return tagVoiceDerivedProfile(best.profile);
  }

  /**
   * Runs CPU-only CAM++ / calibrated-Fbank speaker-embedding matching for convenience personalization
   * (with spoken uncertainty such as `"probably Alex"` and `authEligible: false`).
   */
  async identifySpeakerWithCampp(
    pcm16k: Float32Array,
    sampleRate = 16_000,
  ): Promise<CamppSpeakerMatch> {
    if (this.guestMode) {
      return {
        matched: false,
        userId: null,
        displayName: null,
        profile: null,
        confidence: 0,
        margin: 0,
        spokenIdentity: formatSpokenSpeakerUncertainty(null, 0, this.camppMatcher.minCosine),
        method: this.camppMatcher.hasOnnxModelOnDisk() ? "campp-sherpa-onnx" : "calibrated-fbank-cpu",
        provider: "cpu",
        authEligible: false,
        authTier: "voice_hint_only",
        reason: "Instant Guest Mode is active — forcing fail-closed guest attribution.",
      };
    }
    return this.camppMatcher.identifyAudio(pcm16k, this.listProfiles(), sampleRate);
  }

  /**
   * Produces structured room/voice turn attribution (`{ roomId, probableSpeaker, confidence,
   * authTier: "voice_hint_only", ambiguous }`) across desktop microphones and Wyoming Voice PE
   * room satellites, enforcing instant Guest Mode, room privacy rules, and opt-in `pyannote`
   * overlapping-speaker diarization fail-closed.
   */
  async attributeRoomAudio(
    roomId: string,
    pcm16k: Float32Array,
    sampleRate = 16_000,
    options: { diarization?: PyannoteDiarizationAdapter } = {},
  ): Promise<{
    readonly attribution: RoomSpeakerAttribution;
    readonly profile: HouseholdProfile | null;
    readonly match: CamppSpeakerMatch;
    readonly diarization?: DiarizationResult;
  }> {
    const cleanRoomId = roomId.trim() || "desktop-local";
    const roomRule = this.roomRules.get(cleanRoomId) ?? null;

    if (this.guestMode || roomRule?.guestModeOnly) {
      const reason = this.guestMode
        ? "Instant Guest Mode active — turn restricted strictly to ephemeral guest partition."
        : `Room "${cleanRoomId}" is configured as Guest-Only — forcing fail-closed guest attribution.`;
      const match: CamppSpeakerMatch = {
        matched: false,
        userId: null,
        displayName: null,
        profile: null,
        confidence: 0,
        margin: 0,
        spokenIdentity: formatSpokenSpeakerUncertainty(null, 0, this.camppMatcher.minCosine),
        method: this.camppMatcher.hasOnnxModelOnDisk() ? "campp-sherpa-onnx" : "calibrated-fbank-cpu",
        provider: "cpu",
        authEligible: false,
        authTier: "voice_hint_only",
        reason,
      };
      return {
        attribution: {
          roomId: cleanRoomId,
          probableSpeaker: null,
          probableDisplayName: null,
          confidence: 0,
          margin: 0,
          authTier: "voice_hint_only",
          ambiguous: false,
          method: match.method,
          spokenIdentity: match.spokenIdentity,
          guestFallback: true,
          reason,
        },
        profile: null,
        match,
      };
    }

    const match = await this.camppMatcher.identifyAudio(pcm16k, this.listProfiles(), sampleRate);
    const diarizer = options.diarization ?? this.diarization;
    let diarizationResult: DiarizationResult | undefined;
    if (diarizer.enabled) {
      diarizationResult = await diarizer.diarize(
        pcm16k,
        sampleRate,
        this.listProfiles(),
        this.camppMatcher,
      );
      if (diarizationResult.overlappingDetected) {
        const reason = diarizationResult.reason;
        const overlapMatch: CamppSpeakerMatch = {
          ...match,
          matched: false,
          userId: null,
          displayName: null,
          profile: null,
          spokenIdentity: formatSpokenSpeakerUncertainty(null, 0, this.camppMatcher.minCosine),
          reason,
        };
        return {
          attribution: {
            roomId: cleanRoomId,
            probableSpeaker: null,
            probableDisplayName: null,
            confidence: match.confidence,
            margin: match.margin,
            authTier: "voice_hint_only",
            ambiguous: true,
            method: match.method,
            spokenIdentity: overlapMatch.spokenIdentity,
            guestFallback: true,
            overlappingSpeakers: diarizationResult.distinctSpeakers,
            reason,
          },
          profile: null,
          match: overlapMatch,
          diarization: diarizationResult,
        };
      }
    }

    const isAmbiguous = !match.matched && match.reason.toLowerCase().includes("ambiguous");
    const attribution: RoomSpeakerAttribution = {
      roomId: cleanRoomId,
      probableSpeaker: match.matched ? match.userId : null,
      probableDisplayName: match.matched ? match.displayName : null,
      confidence: match.confidence,
      margin: match.margin,
      authTier: "voice_hint_only",
      ambiguous: isAmbiguous,
      method: match.method,
      spokenIdentity: match.spokenIdentity,
      guestFallback: !match.matched,
      reason: match.reason,
    };
    return {
      attribution,
      profile: match.matched ? match.profile : null,
      match,
      ...(diarizationResult ? { diarization: diarizationResult } : {}),
    };
  }

  resolveDeviceUser(deviceId: string): HouseholdProfile | null {
    for (const profile of this.profiles.values()) {
      if (profile.deviceIds.includes(deviceId)) return profile;
    }
    return null;
  }

  /**
   * Issues a pending 1-tap cryptographic confirmation challenge whenever an owner-privileged
   * tool, destructive command, or `owner_vault` partition is requested from a voice/room turn.
   * Never silently executes!
   */
  issueOwnerVoiceConfirmationChallenge(params: {
    readonly roomId: string;
    readonly satelliteId?: string | null;
    readonly tool: string;
    readonly targetNamespace?: string | null;
    readonly claimedSpeakerId?: string | null;
    readonly ttlMs?: number;
  }): OwnerVoiceConfirmationChallenge {
    const nowMs = this.now();
    const ttlMs = Math.max(10_000, Math.min(300_000, params.ttlMs ?? DEFAULT_CHALLENGE_TTL_MS));
    const challengeId = `hh-confirm-${randomBytes(8).toString("hex")}`;
    const nonceHex = randomBytes(16).toString("hex");
    const challenge: OwnerVoiceConfirmationChallenge = {
      challengeId,
      nonceHex,
      roomId: params.roomId.trim() || "desktop-local",
      satelliteId: params.satelliteId?.trim() || null,
      tool: params.tool,
      targetNamespace: params.targetNamespace?.trim() || null,
      claimedSpeakerId: params.claimedSpeakerId?.trim() || null,
      authTier: "voice_hint_only",
      requestedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      confirmationChannels: ["paired_phone", "paired_watch", "local_console"],
      status: "pending",
    };
    this.pendingChallenges.set(challengeId, {
      challenge,
      expiresAtMs: nowMs + ttlMs,
      consumed: false,
    });
    return challenge;
  }

  /** Signs an owner 1-tap confirmation challenge using the local cryptographic confirmation key. */
  signOwnerConfirmationChallenge(challenge: OwnerVoiceConfirmationChallenge): string {
    return createHmac("sha256", this.confirmationKey)
      .update(
        `${challenge.challengeId}|${challenge.nonceHex}|${challenge.tool}|${challenge.roomId}|${challenge.targetNamespace ?? ""}`,
      )
      .digest("hex");
  }

  /**
   * Redeems a pending 1-tap confirmation challenge strictly with verified cryptographic owner
   * proof (`paired_device` or `local_console`). Voice-derived sources and replays fail closed.
   */
  redeemOwnerConfirmationChallenge(
    challengeId: string,
    proof: {
      readonly authSource: HouseholdAuthSource;
      readonly ownerProfile: HouseholdProfile | null;
      readonly signatureHex: string;
    },
  ): { ok: boolean; reason: string; challenge?: OwnerVoiceConfirmationChallenge } {
    if (
      (proof.authSource !== "paired_device" && proof.authSource !== "local_console") ||
      isVoiceOrUnverifiedSource(proof.ownerProfile, proof.authSource)
    ) {
      return {
        ok: false,
        reason:
          "Confirmation challenge requires cryptographic proof from a paired device or local console (voice hints cannot self-approve).",
      };
    }
    if (!proof.ownerProfile || proof.ownerProfile.role !== "owner") {
      return {
        ok: false,
        reason: "Only the verified household Owner can approve this confirmation challenge.",
      };
    }
    const entry = this.pendingChallenges.get(challengeId);
    if (!entry) {
      return { ok: false, reason: `Unknown confirmation challenge "${challengeId}".` };
    }
    if (entry.consumed) {
      return { ok: false, reason: `Confirmation challenge "${challengeId}" was already redeemed.` };
    }
    if (this.now() > entry.expiresAtMs) {
      entry.consumed = true;
      return {
        ok: false,
        reason: `Confirmation challenge "${challengeId}" expired.`,
        challenge: { ...entry.challenge, status: "expired" },
      };
    }
    const expected = Buffer.from(this.signOwnerConfirmationChallenge(entry.challenge), "utf8");
    const provided = Buffer.from(proof.signatureHex.trim().toLowerCase(), "utf8");
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return {
        ok: false,
        reason: "Invalid cryptographic confirmation signature for Owner challenge.",
      };
    }
    entry.consumed = true;
    const approved: OwnerVoiceConfirmationChallenge = { ...entry.challenge, status: "approved" };
    entry.challenge = approved;
    return {
      ok: true,
      reason: `Owner cryptographic 1-tap confirmation verified via ${proof.authSource}.`,
      challenge: approved,
    };
  }

  listPendingConfirmationChallenges(): OwnerVoiceConfirmationChallenge[] {
    const nowMs = this.now();
    const out: OwnerVoiceConfirmationChallenge[] = [];
    for (const entry of this.pendingChallenges.values()) {
      if (!entry.consumed && nowMs <= entry.expiresAtMs) {
        out.push(entry.challenge);
      }
    }
    return out;
  }

  /**
   * Authorizes an action against household isolation rules.
   *
   * HARD SECURITY INVARIANT (`ASVspoof 5` + NIST SP 800-63B): Voice/CAM++ speaker identification
   * (`authSource: "voice_hint_only"`, `"voice_campp"`, `"voice_heuristic"`, `"unverified"`, or any
   * voice-derived `HouseholdProfile` object) is strictly AAL0 convenience routing and is
   * UNCONDITIONALLY BLOCKED from authorizing privileged (`OWNER_ONLY_TOOLS`), destructive,
   * `owner_vault`/`owner_work`/`owner_projects`, or cryptographic-auth actions — even when the
   * matched voice belongs to the owner (`cosine = 1.0`) or household mode is disabled.
   */
  authorizeAction(
    profile: HouseholdProfile | null,
    req: HouseholdAuthRequest & { roomId?: string; satelliteId?: string | null },
  ): HouseholdAuthDecision {
    const voiceDerived = isVoiceOrUnverifiedSource(profile, req.authSource);
    const targetsOwnerVault = isOwnerCryptoPartition(req.targetNamespace);
    const isPrivileged =
      OWNER_ONLY_TOOLS.has(req.tool) ||
      req.isDestructive === true ||
      req.requiresCryptographicAuth === true ||
      targetsOwnerVault;

    if (voiceDerived && isPrivileged) {
      const challenge = this.issueOwnerVoiceConfirmationChallenge({
        roomId: req.roomId ?? "desktop-local",
        satelliteId: req.satelliteId ?? null,
        tool: req.tool,
        targetNamespace: req.targetNamespace ?? null,
        claimedSpeakerId: profile?.userId ?? null,
      });
      return {
        allowed: false,
        requiresOwnerConfirmation: true,
        fallbackPrincipal: "guest",
        challenge,
        reason: `Voice speaker ID (CAM++ AAL0 hint) is convenience personalization only and can NEVER authorize privileged/destructive tool "${req.tool}" or owner vault access; pending 1-tap cryptographic confirmation (${challenge.challengeId}) sent to paired Phone/Watch or local console.`,
      };
    }

    const roomRule = req.roomId ? (this.roomRules.get(req.roomId.trim()) ?? null) : null;

    if (this.guestMode || roomRule?.guestModeOnly) {
      if (
        GUEST_SAFE_ROOM_UTILITIES.has(req.tool) &&
        !req.isDestructive &&
        !req.requiresCryptographicAuth &&
        !req.targetNamespace &&
        !req.targetCalendarId
      ) {
        return { allowed: true };
      }
      const modeLabel = this.guestMode
        ? "Instant Guest Mode is active"
        : `Room "${roomRule?.roomId ?? req.roomId ?? "room"}" is Guest-Only`;
      return {
        allowed: false,
        fallbackPrincipal: "guest",
        reason: `${modeLabel}: tool "${req.tool}" is blocked (only non-destructive safe room utilities without private namespaces/calendars are allowed).`,
      };
    }

    if (
      roomRule?.allowMemberMemories === false &&
      req.targetNamespace !== undefined &&
      req.targetNamespace.trim().toLowerCase().startsWith("member:")
    ) {
      return {
        allowed: false,
        reason: `Room "${roomRule.roomId}" restricts per-member memory access: namespace "${req.targetNamespace}" denied.`,
      };
    }

    if (!this.enabled) return { allowed: true };
    if (!profile) {
      return {
        allowed: false,
        fallbackPrincipal: "guest",
        reason: "Unidentified speaker or unpaired device blocked under household isolation.",
      };
    }
    if (
      profile.role !== "owner" &&
      (OWNER_ONLY_TOOLS.has(req.tool) || req.isDestructive || targetsOwnerVault)
    ) {
      return {
        allowed: false,
        reason: `Tool "${req.tool}" requires owner privileges.`,
      };
    }
    if (
      req.targetNamespace !== undefined &&
      req.targetNamespace !== profile.memoryNamespace &&
      req.targetNamespace !== "household_shared"
    ) {
      if (!(profile.role === "owner" && targetsOwnerVault && !voiceDerived)) {
        return {
          allowed: false,
          reason: `Cross-user memory namespace "${req.targetNamespace}" denied for "${profile.displayName}".`,
        };
      }
    }
    if (
      req.targetCalendarId !== undefined &&
      !profile.calendarIds.includes(req.targetCalendarId)
    ) {
      return {
        allowed: false,
        reason: `Cross-user calendar "${req.targetCalendarId}" denied for "${profile.displayName}".`,
      };
    }
    return { allowed: true };
  }

  /** Explicit convenience helper enforcing `authSource: "voice_hint_only"` for a `CamppSpeakerMatch`. */
  authorizeFromVoiceMatch(
    match: CamppSpeakerMatch,
    req: Omit<HouseholdAuthRequest, "authSource"> & { roomId?: string; satelliteId?: string | null },
  ): HouseholdAuthDecision {
    return this.authorizeAction(match.profile, {
      ...req,
      authSource: "voice_hint_only",
    });
  }

  async dispose(): Promise<void> {
    this.confirmationKey.fill(0);
    await this.camppMatcher.dispose();
  }
}
