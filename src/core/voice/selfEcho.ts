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
/**
 * How long after her audio of a sentence ended speech that starts is still taken as its echo. The
 * window reports when the sound was scheduled to end; the room hears it a little later (output
 * latency, then the room's reverb), so an echo can begin just after. Same value as next's G17 check.
 */
const ECHO_START_GRACE_MS = 250;
/** How far before his speech began her sentences still count: the recogniser hears the pre-roll. */
const ECHO_LOOKBACK_MS = 800;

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
    | "outside-playback"
    | "spoken-echo-match"
    | "distinct-user-speech";
}

/** The window's report that a sentence's audio began, with how long it lasts. */
export interface SpokenPlaybackStart {
  chunkId?: number;
  startedAtMs: number;
  durationMs: number;
}

interface SpokenHistoryEntry {
  tokens: string[];
  /** When a say-as respelled the sentence: the words as the voice said them (judged apart). */
  voiceTokens?: string[];
  /** When it was synthesised and sent to the window: not when it was heard. */
  atMs: number;
  chunkId?: number;
  /** From the window's playback report for this sentence: exact. */
  played?: { from: number; to: number };
  /** Before any such report: from while the window said she was playing, to when it said she stopped. */
  playing?: { from: number; to?: number };
  /** Sent while nothing played, then stopped before it started: it was never heard. */
  dropped?: true;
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
  /** Whether the window says her audio is playing now. */
  private windowPlaying = false;
  /** Once the window has reported a sentence's playback, only such reports time her sentences. */
  private playbackReported = false;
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

  /**
   * Records a sentence sent to the window to be spoken, so a transcript of it heard back can be
   * dropped. Sent is not heard: it counts once the window reports it playing.
   */
  recordSpokenText(text: string, atMs = this.nowMs(), chunkId?: number, alsoSaid?: string): void {
    const tokens = tokenizeNormalized(text);
    if (tokens.length === 0) return;
    const voiceTokens = alsoSaid === undefined ? [] : tokenizeNormalized(alsoSaid);
    const respelled = voiceTokens.length > 0 && voiceTokens.join(" ") !== tokens.join(" ");
    this.spokenHistory.push({
      tokens,
      ...(respelled ? { voiceTokens } : {}),
      atMs,
      ...(chunkId !== undefined ? { chunkId } : {}),
      ...(this.windowPlaying ? { playing: { from: atMs } } : {}),
    });
    while (this.spokenHistory.length > MAX_SPOKEN_HISTORY) {
      this.spokenHistory.shift();
    }
  }

  /** The window's report that a sentence's audio began (`ackPlaybackStart`): when it is heard. */
  notePlaybackStarted(ack: SpokenPlaybackStart): void {
    if (ack.chunkId === undefined) return;
    this.playbackReported = true;
    for (let i = this.spokenHistory.length - 1; i >= 0; i -= 1) {
      const entry = this.spokenHistory[i];
      if (entry?.chunkId !== ack.chunkId) continue;
      entry.played = { from: ack.startedAtMs, to: ack.startedAtMs + Math.max(0, ack.durationMs) };
      return;
    }
  }

  /**
   * Whether the window says it is playing her audio. Every "not playing" is a drain or a stop,
   * and only a stop leaves sentences sent but never started (a drain has played all it was sent):
   * those are dropped, so a later playback does not count them. A reported sentence keeps its
   * span: a drain report can be handled just after the next sentence was queued, which still plays.
   */
  notePlaybackState(playing: boolean, atMs = this.nowMs()): void {
    this.windowPlaying = playing;
    for (const entry of this.spokenHistory) {
      if (playing) {
        if (!entry.playing && !entry.dropped) entry.playing = { from: atMs };
        continue;
      }
      if (!entry.playing && !entry.played) entry.dropped = true;
      if (entry.playing && entry.playing.to === undefined) entry.playing.to = atMs;
    }
  }

  /** Her audio was stopped here: what the window had scheduled after this moment was never heard. */
  notePlaybackStopped(atMs = this.nowMs()): void {
    this.notePlaybackState(false, atMs);
    for (const entry of this.spokenHistory) {
      if (entry.played && entry.played.to > atMs) {
        entry.played.to = Math.max(entry.played.from, atMs);
      }
    }
  }

  /** When the room could hear this sentence, or null if it never played. */
  private heardSpan(entry: SpokenHistoryEntry): { from: number; to: number } | null {
    if (entry.played) return entry.played;
    // Once the window reports each sentence, one with no report never started.
    if (this.playbackReported || entry.dropped || !entry.playing) return null;
    return { from: entry.playing.from, to: entry.playing.to ?? Number.POSITIVE_INFINITY };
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
   *
   * `speechStartAt` is when his speech began (the listener's first voiced frame). Only speech that
   * began while one of her sentences could be heard, or within `ECHO_START_GRACE_MS` after it
   * ended, can be her echo: words he starts after she finished are his, whatever they repeat.
   * Without it, the transcript is judged at `nowMs`, when it arrived.
   */
  isSpokenEchoTranscript(
    transcript: string,
    nowMs = this.nowMs(),
    speechStartAt = nowMs,
  ): LexicalSelfEchoEvaluation {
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

    // Prune sentences last heard (or, never heard, sent) too long before his speech began.
    const cutoff = Math.min(nowMs, speechStartAt) - this.lexicalWindowMs;
    while (this.spokenHistory.length > 0) {
      const oldest = this.spokenHistory[0];
      if (!oldest) break;
      const lastAt = this.heardSpan(oldest)?.to ?? oldest.atMs;
      if (lastAt >= cutoff) break;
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

    // Her echo starts while her audio is heard; the words in it are from sentences heard from
    // just before his speech began (the pre-roll) onwards.
    let startedWhileHeard = false;
    const recentTokenBag = new Set<string>();
    // A respelled sentence also has the words as the voice said them. That is a second bag,
    // judged by the same rule: the two forms are never mixed into one.
    const voiceTokenBag = new Set<string>();
    let anyRespelled = false;
    for (const entry of this.spokenHistory) {
      const span = this.heardSpan(entry);
      if (!span || span.from > nowMs) continue;
      if (span.from <= speechStartAt && speechStartAt <= span.to + ECHO_START_GRACE_MS) {
        startedWhileHeard = true;
      }
      if (span.to < speechStartAt - ECHO_LOOKBACK_MS) continue;
      for (const tok of entry.tokens) recentTokenBag.add(tok);
      if (entry.voiceTokens) anyRespelled = true;
      for (const tok of entry.voiceTokens ?? entry.tokens) voiceTokenBag.add(tok);
    }
    if (!startedWhileHeard) {
      return {
        isSelfEcho: false,
        overlapRatio: 0,
        matchedTokens: 0,
        candidateTokens: candidateTokens.length,
        reason: "outside-playback",
      };
    }

    let matched = 0;
    for (const tok of candidateTokens) {
      if (recentTokenBag.has(tok)) matched += 1;
    }
    if (anyRespelled) {
      let matchedVoice = 0;
      for (const tok of candidateTokens) {
        if (voiceTokenBag.has(tok)) matchedVoice += 1;
      }
      matched = Math.max(matched, matchedVoice);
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
    this.windowPlaying = false;
    this.playbackReported = false;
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
