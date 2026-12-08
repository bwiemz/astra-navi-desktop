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
 * Multi-User Household Isolation & CPU-Only CAM++ Speaker Personalization.
 *
 * - Cryptographic device identity (paired Station devices / local console) isolates memory
 *   namespaces, calendars, and privileged desktop/fleet tools between the owner and members.
 * - Optional CPU-only CAM++ (`sherpa-onnx`) speaker-embedding matching provides convenience
 *   personalization with explicit spoken uncertainty (e.g. "probably Alex") and is
 *   HARD-ENFORCED NEVER usable as cryptographic authorization for privileged or destructive tools.
 */

export type HouseholdRole = "owner" | "member";

export type HouseholdAuthSource =
  | "paired_device"
  | "local_console"
  | "voice_campp"
  | "voice_heuristic"
  | "unverified";

export interface HouseholdProfile {
  userId: string;
  displayName: string;
  role: HouseholdRole;
  voiceEmbedding?: readonly number[];
  /** Optional 192-D / 512-D L2-normalized CAM++ speaker embedding (convenience only). */
  camppEmbedding?: readonly number[];
  deviceIds: string[];
  memoryNamespace: string;
  calendarIds: string[];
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

export interface HouseholdAuthDecision {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_MIN_SPEAKER_COSINE = 0.78;
const AMBIGUITY_MARGIN = 0.05;
const VOICEPRINT_BINS = 16;

export const CAMPP_MODEL_ID = "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx";
export const CAMPP_DEFAULT_MIN_COSINE = 0.68;
export const CAMPP_DEFAULT_AMBIGUITY_MARGIN = 0.06;

/**
 * Tracks `HouseholdProfile` clones returned by voice/CAM++ matching so even if a caller
 * forgets to pass `authSource: "voice_campp"`, voice-derived profiles can NEVER escalate
 * to privileged or destructive tools.
 */
const VOICE_DERIVED_PROFILES = new WeakSet<HouseholdProfile>();

function isVoiceOrUnverifiedSource(
  profile: HouseholdProfile | null,
  authSource?: HouseholdAuthSource,
): boolean {
  if (
    authSource === "voice_campp" ||
    authSource === "voice_heuristic" ||
    authSource === "unverified"
  ) {
    return true;
  }
  return profile !== null && VOICE_DERIVED_PROFILES.has(profile);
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

// --- CPU-Only CAM++ (`sherpa-onnx`) Speaker-Embedding Matcher --------------

export type CamppExtractorFn = (
  pcm16k: Float32Array,
  sampleRate: number,
) => Promise<Float32Array | readonly number[]>;

export interface CamppSpeakerMatcherOptions {
  /** Path to a local `sherpa-onnx` CAM++ `.onnx` model file (e.g. `3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx`). */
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
  method: "campp-sherpa-onnx" | "acoustic-fallback";
  readonly provider: "cpu";
  /** Hard-enforced invariant: CAM++ voice ID is NEVER cryptographic authorization. */
  readonly authEligible: false;
  reason: string;
}

/** Computes compact 80-bin log-filterbank features `(frames x 80)` expected by 3D-Speaker CAM++ ONNX models. */
export function computeCamppFbankFeatures(
  pcm16k: Float32Array,
  sampleRate = 16_000,
  numBins = 80,
): { data: Float32Array; frames: number; bins: number } {
  const frameLen = Math.min(400, Math.max(64, Math.round(sampleRate * 0.025)));
  const frameShift = Math.max(32, Math.round(sampleRate * 0.01));
  if (pcm16k.length < frameLen) {
    return { data: new Float32Array(numBins), frames: 1, bins: numBins };
  }
  const maxFrames = Math.min(400, Math.floor((pcm16k.length - frameLen) / frameShift) + 1);
  const data = new Float32Array(maxFrames * numBins);
  const fMin = 60;
  const fMax = Math.min(7600, sampleRate / 2 - 100);

  for (let f = 0; f < maxFrames; f += 1) {
    const start = f * frameShift;
    const slice = pcm16k.subarray(start, start + frameLen);
    for (let b = 0; b < numBins; b += 1) {
      const freq = fMin * Math.pow(fMax / fMin, b / Math.max(1, numBins - 1));
      const pwr = goertzelPower(slice, freq, sampleRate);
      data[f * numBins + b] = Math.log(Math.max(1e-6, pwr));
    }
  }
  // Cepstral mean normalization across time frames per bin.
  for (let b = 0; b < numBins; b += 1) {
    let mean = 0;
    for (let f = 0; f < maxFrames; f += 1) mean += data[f * numBins + b] ?? 0;
    mean /= maxFrames;
    for (let f = 0; f < maxFrames; f += 1) {
      data[f * numBins + b] = (data[f * numBins + b] ?? 0) - mean;
    }
  }
  return { data, frames: maxFrames, bins: numBins };
}

/**
 * CPU-Only CAM++ (`sherpa-onnx` / ONNX Runtime CPU) speaker-embedding matcher.
 * Runs exclusively on CPU (`executionProviders: ["cpu"]`, 0 MB VRAM) and exists strictly
 * for convenience personalization ("probably Alex") — NEVER cryptographic authorization.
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

  /** Extracts a L2-normalized CAM++ embedding on CPU (or falls back cleanly to acoustic features). */
  async extractEmbedding(
    pcm16k: Float32Array,
    sampleRate = 16_000,
  ): Promise<{ embedding: number[]; method: "campp-sherpa-onnx" | "acoustic-fallback" }> {
    if (pcm16k.length < 256) {
      return { embedding: [], method: this.customExtractor ? "campp-sherpa-onnx" : "acoustic-fallback" };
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
    return { embedding: extractVoicePrint(pcm16k), method: "acoustic-fallback" };
  }

  /** Computes an averaged L2-normalized centroid embedding across 1+ enrollment clips. */
  async buildEnrollmentCentroid(
    clips: readonly Float32Array[],
    sampleRate = 16_000,
  ): Promise<{ embedding: number[]; method: "campp-sherpa-onnx" | "acoustic-fallback" }> {
    const vectors: number[][] = [];
    let method: "campp-sherpa-onnx" | "acoustic-fallback" = "acoustic-fallback";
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
    method: "campp-sherpa-onnx" | "acoustic-fallback" = "campp-sherpa-onnx",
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
        reason: "Empty or silent audio segment.",
      };
    }

    const scored: { profile: HouseholdProfile; score: number }[] = [];
    for (const profile of profiles) {
      const ref =
        method === "campp-sherpa-onnx"
          ? profile.camppEmbedding ?? profile.voiceEmbedding
          : profile.voiceEmbedding ?? profile.camppEmbedding;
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
      reason: `Matched ${spokenIdentity} (cosine ${bestScore.toFixed(3)}, convenience personalization only).`,
    };
  }

  /** Extracts an embedding on CPU and matches against registered household profiles. */
  async identifyAudio(
    pcm16k: Float32Array,
    profiles: readonly HouseholdProfile[],
    sampleRate = 16_000,
  ): Promise<CamppSpeakerMatch> {
    const { embedding, method } = await this.extractEmbedding(pcm16k, sampleRate);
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

export class HouseholdIsolationManager {
  enabled: boolean;
  private readonly profiles = new Map<string, HouseholdProfile>();
  private readonly camppMatcher: CamppSpeakerMatcher;

  constructor(options: { enabled?: boolean; campp?: CamppSpeakerMatcher | CamppSpeakerMatcherOptions } = {}) {
    this.enabled = options.enabled ?? false;
    this.camppMatcher =
      options.campp instanceof CamppSpeakerMatcher
        ? options.campp
        : new CamppSpeakerMatcher(options.campp);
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

  listProfiles(): HouseholdProfile[] {
    return [...this.profiles.values()];
  }

  /** Enrolls a household member's CAM++ CPU speaker embedding from 1+ audio samples. */
  async enrollCamppVoice(
    userId: string,
    clips: readonly Float32Array[],
    sampleRate = 16_000,
  ): Promise<{ ok: boolean; dimension: number; method: "campp-sherpa-onnx" | "acoustic-fallback" }> {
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
    if (embedding.length === 0) return null;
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
   * Runs CPU-only CAM++ speaker-embedding matching for convenience personalization
   * (with spoken uncertainty such as `"probably Alex"` and `authEligible: false`).
   */
  async identifySpeakerWithCampp(
    pcm16k: Float32Array,
    sampleRate = 16_000,
  ): Promise<CamppSpeakerMatch> {
    return this.camppMatcher.identifyAudio(pcm16k, this.listProfiles(), sampleRate);
  }

  resolveDeviceUser(deviceId: string): HouseholdProfile | null {
    for (const profile of this.profiles.values()) {
      if (profile.deviceIds.includes(deviceId)) return profile;
    }
    return null;
  }

  /**
   * Authorizes an action against household isolation rules.
   *
   * HARD SECURITY INVARIANT: Voice/CAM++ speaker identification (`authSource: "voice_campp"`,
   * `"voice_heuristic"`, `"unverified"`, or any voice-derived `HouseholdProfile` object) is
   * strictly convenience personalization and is UNCONDITIONALLY BLOCKED from authorizing
   * privileged (`OWNER_ONLY_TOOLS`), destructive, or cryptographic-auth actions — even when
   * the matched voice belongs to the owner or household mode is disabled.
   */
  authorizeAction(
    profile: HouseholdProfile | null,
    req: HouseholdAuthRequest,
  ): HouseholdAuthDecision {
    const voiceDerived = isVoiceOrUnverifiedSource(profile, req.authSource);
    const isPrivileged =
      OWNER_ONLY_TOOLS.has(req.tool) ||
      req.isDestructive === true ||
      req.requiresCryptographicAuth === true;

    if (voiceDerived && isPrivileged) {
      return {
        allowed: false,
        reason: `Voice speaker ID (CAM++) is convenience personalization only and can NEVER authorize privileged or destructive tool "${req.tool}"; require local confirmation or a cryptographically paired device.`,
      };
    }

    if (!this.enabled) return { allowed: true };
    if (!profile) {
      return {
        allowed: false,
        reason: "Unidentified speaker or unpaired device blocked under household isolation.",
      };
    }
    if (profile.role !== "owner" && (OWNER_ONLY_TOOLS.has(req.tool) || req.isDestructive)) {
      return {
        allowed: false,
        reason: `Tool "${req.tool}" requires owner privileges.`,
      };
    }
    if (req.targetNamespace !== undefined && req.targetNamespace !== profile.memoryNamespace) {
      return {
        allowed: false,
        reason: `Cross-user memory namespace "${req.targetNamespace}" denied for "${profile.displayName}".`,
      };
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

  /** Explicit convenience helper enforcing `authSource: "voice_campp"` for a `CamppSpeakerMatch`. */
  authorizeFromVoiceMatch(
    match: CamppSpeakerMatch,
    req: Omit<HouseholdAuthRequest, "authSource">,
  ): HouseholdAuthDecision {
    return this.authorizeAction(match.profile, {
      ...req,
      authSource: "voice_campp",
    });
  }

  async dispose(): Promise<void> {
    await this.camppMatcher.dispose();
  }
}
