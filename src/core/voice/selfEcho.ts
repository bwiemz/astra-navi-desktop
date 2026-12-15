import { computeRms } from "./aec.ts";
import { scrubAudioBuffer } from "../omniAudioInput.ts";

/**
 * Acoustic & lexical self-echo detector preventing Astra's own loudspeaker TTS output
 * from falsely self-interrupting active speech or looping back as a user utterance,
 * while preserving immediate sub-150 ms barge-in for genuine human speech / double-talk.
 *
 * Pure TypeScript — zero external/ML dependencies, RAM-only audio ring scrubbed on clear/reset.
 */

const SAMPLE_RATE_16K = 16_000;
const DEFAULT_MAX_REF_SAMPLES = SAMPLE_RATE_16K * 2; // 2 seconds @ 16 kHz
const DEFAULT_MAX_LAG_SAMPLES = 32;
const DEFAULT_CORRELATION_THRESHOLD = 0.58;
const DEFAULT_DOUBLE_TALK_RESIDUAL_RMS = 0.025;
const DEFAULT_MIN_REF_RMS = 0.004;
const DEFAULT_LEXICAL_WINDOW_MS = 6_000;
const DEFAULT_LEXICAL_OVERLAP_THRESHOLD = 0.72;
const MAX_SPOKEN_HISTORY = 8;

/** Short stop/control imperatives that MUST NEVER be suppressed as self-echo. */
const BARGE_IN_IMPERATIVE_RE =
  /^(?:stop|wait|hold on|hang on|cancel|quiet|hush|shut up|never ?mind|pause|mute|hands off|excuse me|hey|no|nope)(?:\s+(?:please|astra|talking|speaking|now|that|it))?$/i;

export interface SelfEchoDetectorOptions {
  maxRefSamples?: number;
  maxLagSamples?: number;
  correlationThreshold?: number;
  doubleTalkResidualRms?: number;
  minRefRms?: number;
  lexicalWindowMs?: number;
  lexicalOverlapThreshold?: number;
  nowMs?: () => number;
}

export interface AcousticSelfEchoEvaluation {
  isSelfEcho: boolean;
  micRms: number;
  refRms: number;
  maxCorrelation: number;
  bestLagSamples: number;
  unexplainedResidualRms: number;
  reason:
    | "no-reference-energy"
    | "low-mic-energy"
    | "correlated-self-echo"
    | "double-talk-residual"
    | "uncorrelated-user-speech";
}

export interface LexicalSelfEchoEvaluation {
  isSelfEcho: boolean;
  overlapRatio: number;
  matchedTokens: number;
  candidateTokens: number;
  reason:
    | "empty"
    | "barge-in-imperative"
    | "too-short"
    | "no-recent-speech"
    | "spoken-echo-match"
    | "distinct-user-speech";
}

interface SpokenHistoryEntry {
  tokens: string[];
  atMs: number;
}

function downsampleTo16k(samples: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === SAMPLE_RATE_16K || sampleRate <= 0) return samples.slice();
  const ratio = sampleRate / SAMPLE_RATE_16K;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(samples.length - 1, idx + 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

function tokenizeNormalized(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/'+/g, "")
    .split(/\s+/)
    .map((tok) => tok.trim())
    .filter((tok) => tok.length > 0);
}

export class SelfEchoDetector {
  private readonly maxRefSamples: number;
  private readonly maxLagSamples: number;
  private readonly correlationThreshold: number;
  private readonly doubleTalkResidualRms: number;
  private readonly minRefRms: number;
  private readonly lexicalWindowMs: number;
  private readonly lexicalOverlapThreshold: number;
  private readonly nowMs: () => number;

  private refBuffer = new Float32Array(0);
  private readonly spokenHistory: SpokenHistoryEntry[] = [];
  private suppressedAcousticCount = 0;
  private suppressedTranscriptCount = 0;

  constructor(options: SelfEchoDetectorOptions = {}) {
    this.maxRefSamples = Math.max(512, options.maxRefSamples ?? DEFAULT_MAX_REF_SAMPLES);
    this.maxLagSamples = Math.max(0, Math.min(256, options.maxLagSamples ?? DEFAULT_MAX_LAG_SAMPLES));
    this.correlationThreshold = options.correlationThreshold ?? DEFAULT_CORRELATION_THRESHOLD;
    this.doubleTalkResidualRms = options.doubleTalkResidualRms ?? DEFAULT_DOUBLE_TALK_RESIDUAL_RMS;
    this.minRefRms = options.minRefRms ?? DEFAULT_MIN_REF_RMS;
    this.lexicalWindowMs = Math.max(500, options.lexicalWindowMs ?? DEFAULT_LEXICAL_WINDOW_MS);
    this.lexicalOverlapThreshold =
      options.lexicalOverlapThreshold ?? DEFAULT_LEXICAL_OVERLAP_THRESHOLD;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Pushes synthesized TTS playback audio into the bounded 16 kHz reference ring. */
  pushPlaybackReference(samples: Float32Array, sampleRate = SAMPLE_RATE_16K): void {
    if (samples.length === 0) return;
    const resampled = downsampleTo16k(samples, sampleRate);
    const combined = new Float32Array(this.refBuffer.length + resampled.length);
    combined.set(this.refBuffer);
    combined.set(resampled, this.refBuffer.length);
    scrubAudioBuffer(this.refBuffer);
    scrubAudioBuffer(resampled);
    if (combined.length > this.maxRefSamples) {
      const trimmed = combined.slice(combined.length - this.maxRefSamples);
      scrubAudioBuffer(combined);
      this.refBuffer = trimmed;
    } else {
      this.refBuffer = combined;
    }
  }

  /** Consumes `sampleCount` reference samples from the head of the playback ring (or null if empty). */
  consumePlaybackReference(sampleCount: number): Float32Array | null {
    if (sampleCount <= 0 || this.refBuffer.length === 0) return null;
    const take = Math.min(sampleCount, this.refBuffer.length);
    const out = new Float32Array(sampleCount);
    out.set(this.refBuffer.subarray(0, take));
    const remaining = this.refBuffer.slice(take);
    scrubAudioBuffer(this.refBuffer);
    this.refBuffer = remaining;
    return out;
  }

  /** Records a TTS chunk that Astra is speaking so leaked self-speech transcripts can be suppressed. */
  recordSpokenText(text: string, atMs = this.nowMs()): void {
    const tokens = tokenizeNormalized(text);
    if (tokens.length === 0) return;
    this.spokenHistory.push({ tokens, atMs });
    while (this.spokenHistory.length > MAX_SPOKEN_HISTORY) {
      this.spokenHistory.shift();
    }
  }

  /**
   * Determines whether `micFrame16k` during active playback is purely Astra's own acoustic echo.
   * Returns `isSelfEcho: false` immediately whenever genuine human speech (uncorrelated energy
   * or strong double-talk residual) is present.
   */
  evaluateAcousticEcho(
    micFrame16k: Float32Array,
    explicitRefFrame16k?: Float32Array | null,
  ): AcousticSelfEchoEvaluation {
    const n = micFrame16k.length;
    const micRms = computeRms(micFrame16k);
    if (n === 0 || micRms < 1e-4) {
      return {
        isSelfEcho: false,
        micRms,
        refRms: 0,
        maxCorrelation: 0,
        bestLagSamples: 0,
        unexplainedResidualRms: micRms,
        reason: "low-mic-energy",
      };
    }

    const ref =
      explicitRefFrame16k && explicitRefFrame16k.length > 0
        ? explicitRefFrame16k
        : this.refBuffer.length > 0
          ? this.refBuffer.subarray(0, Math.min(n, this.refBuffer.length))
          : null;

    if (!ref || ref.length === 0) {
      return {
        isSelfEcho: false,
        micRms,
        refRms: 0,
        maxCorrelation: 0,
        bestLagSamples: 0,
        unexplainedResidualRms: micRms,
        reason: "no-reference-energy",
      };
    }

    const refRms = computeRms(ref);
    if (refRms < this.minRefRms) {
      return {
        isSelfEcho: false,
        micRms,
        refRms,
        maxCorrelation: 0,
        bestLagSamples: 0,
        unexplainedResidualRms: micRms,
        reason: "no-reference-energy",
      };
    }

    const maxLag = Math.min(this.maxLagSamples, Math.max(0, Math.min(n, ref.length) - 32));
    let bestCorr = 0;
    let bestLag = 0;
    let bestAlpha = 0;

    for (let lag = 0; lag <= maxLag; lag += 1) {
      const len = Math.min(n - lag, ref.length);
      if (len < 32) break;
      let dot = 0;
      let micSq = 0;
      let refSq = 0;
      for (let i = 0; i < len; i += 1) {
        const m = micFrame16k[i + lag] ?? 0;
        const r = ref[i] ?? 0;
        dot += m * r;
        micSq += m * m;
        refSq += r * r;
      }
      const denom = Math.sqrt(micSq * refSq);
      if (denom <= 1e-9) continue;
      const corr = Math.abs(dot) / denom;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
        bestAlpha = refSq > 1e-9 ? Math.max(-1.8, Math.min(1.8, dot / refSq)) : 0;
      }
    }

    // Estimate residual human-speech energy after subtracting the best linear echo projection
    const overlapLen = Math.min(n - bestLag, ref.length);
    let residSq = 0;
    for (let i = 0; i < overlapLen; i += 1) {
      const m = micFrame16k[i + bestLag] ?? 0;
      const r = ref[i] ?? 0;
      const diff = m - bestAlpha * r;
      residSq += diff * diff;
    }
    const unexplainedResidualRms = overlapLen > 0 ? Math.sqrt(residSq / overlapLen) : micRms;

    if (bestCorr >= this.correlationThreshold) {
      if (unexplainedResidualRms < this.doubleTalkResidualRms) {
        this.suppressedAcousticCount += 1;
        return {
          isSelfEcho: true,
          micRms,
          refRms,
          maxCorrelation: Number(bestCorr.toFixed(4)),
          bestLagSamples: bestLag,
          unexplainedResidualRms: Number(unexplainedResidualRms.toFixed(5)),
          reason: "correlated-self-echo",
        };
      }
      return {
        isSelfEcho: false,
        micRms,
        refRms,
        maxCorrelation: Number(bestCorr.toFixed(4)),
        bestLagSamples: bestLag,
        unexplainedResidualRms: Number(unexplainedResidualRms.toFixed(5)),
        reason: "double-talk-residual",
      };
    }

    return {
      isSelfEcho: false,
      micRms,
      refRms,
      maxCorrelation: Number(bestCorr.toFixed(4)),
      bestLagSamples: bestLag,
      unexplainedResidualRms: Number(unexplainedResidualRms.toFixed(5)),
      reason: "uncorrelated-user-speech",
    };
  }

  /**
   * Checks whether an ASR transcript is a leaked echo of Astra's own recently spoken TTS reply.
   * Never suppresses short stop/barge-in imperatives or genuinely distinct user utterances.
   */
  isSpokenEchoTranscript(transcript: string, nowMs = this.nowMs()): LexicalSelfEchoEvaluation {
    const trimmed = transcript.trim();
    if (!trimmed) {
      return {
        isSelfEcho: false,
        overlapRatio: 0,
        matchedTokens: 0,
        candidateTokens: 0,
        reason: "empty",
      };
    }
    if (BARGE_IN_IMPERATIVE_RE.test(trimmed)) {
      return {
        isSelfEcho: false,
        overlapRatio: 0,
        matchedTokens: 0,
        candidateTokens: tokenizeNormalized(trimmed).length,
        reason: "barge-in-imperative",
      };
    }
    const candidateTokens = tokenizeNormalized(trimmed);
    if (candidateTokens.length < 3) {
      return {
        isSelfEcho: false,
        overlapRatio: 0,
        matchedTokens: 0,
        candidateTokens: candidateTokens.length,
        reason: "too-short",
      };
    }

    // Prune expired entries outside the acoustic echo tail window
    const cutoff = nowMs - this.lexicalWindowMs;
    while (this.spokenHistory.length > 0 && (this.spokenHistory[0]?.atMs ?? 0) < cutoff) {
      this.spokenHistory.shift();
    }
    if (this.spokenHistory.length === 0) {
      return {
        isSelfEcho: false,
        overlapRatio: 0,
        matchedTokens: 0,
        candidateTokens: candidateTokens.length,
        reason: "no-recent-speech",
      };
    }

    const recentTokenBag = new Set<string>();
    for (const entry of this.spokenHistory) {
      for (const tok of entry.tokens) recentTokenBag.add(tok);
    }

    let matched = 0;
    for (const tok of candidateTokens) {
      if (recentTokenBag.has(tok)) matched += 1;
    }
    const overlapRatio = matched / candidateTokens.length;
    if (overlapRatio >= this.lexicalOverlapThreshold) {
      this.suppressedTranscriptCount += 1;
      return {
        isSelfEcho: true,
        overlapRatio: Number(overlapRatio.toFixed(3)),
        matchedTokens: matched,
        candidateTokens: candidateTokens.length,
        reason: "spoken-echo-match",
      };
    }

    return {
      isSelfEcho: false,
      overlapRatio: Number(overlapRatio.toFixed(3)),
      matchedTokens: matched,
      candidateTokens: candidateTokens.length,
      reason: "distinct-user-speech",
    };
  }

  /** Scrubs the active playback audio reference buffer without erasing the short lexical tail. */
  clearAudioRef(): void {
    scrubAudioBuffer(this.refBuffer);
    this.refBuffer = new Float32Array(0);
  }

  /** Fully resets both acoustic audio ring and spoken lexical history. */
  reset(): void {
    this.clearAudioRef();
    this.spokenHistory.length = 0;
  }

  getStats(): {
    suppressedAcousticCount: number;
    suppressedTranscriptCount: number;
    bufferedRefSamples: number;
    trackedSpokenChunks: number;
  } {
    return {
      suppressedAcousticCount: this.suppressedAcousticCount,
      suppressedTranscriptCount: this.suppressedTranscriptCount,
      bufferedRefSamples: this.refBuffer.length,
      trackedSpokenChunks: this.spokenHistory.length,
    };
  }
}
