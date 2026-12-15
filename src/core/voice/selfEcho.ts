import { computeRms } from "./aec.ts";
import { scrubAudioBuffer } from "../omniAudioInput.ts";

// What she said, timed per word, and the rule that decides whether words the microphone heard
// are her own speech coming back. Pure: time comes only from the injected `now`, and nothing here
// starts a timer. Epoch milliseconds throughout (the listener, the renderer's playback acks and
// the voice controller all use the OS wall clock).

/** How long after her audio ends a word that starts is still taken as the echo of it. */
const START_GRACE_MS = 250;
/** How far before the utterance's start her words are still compared. */
const LOOKBACK_MS = 800;
/** How long a segment or an unacked chunk is kept. */
const KEEP_MS = 15_000;
/**
 * An ack time further back than SKEW_BEHIND_MS, or further ahead than SKEW_AHEAD_MS, is replaced by
 * now(). Both processes read the same OS clock, so a time far ahead is a long queue (the speaker
 * has no backpressure, and a long reply schedules its later chunks minutes out), not skew.
 */
const SKEW_BEHIND_MS = 5_000;
const SKEW_AHEAD_MS = 1_800_000;
const MIN_WORDS = 3;
const MATCH_SHARE = 0.8;
const STRETCH_FACTOR = 1.5;

export interface SelfEchoAck {
  chunkId?: number;
  text?: string;
  startedAtMs: number;
  durationMs?: number;
  /** "scheduled" when queued for playback, "started" when the audio really began. */
  phase?: "scheduled" | "started";
}

interface Segment {
  chunkId?: number;
  text: string;
  start: number;
  durationMs: number;
  /** Set when her audio was cut or drained here: nothing after it was played. */
  cutAt?: number;
  /** Set when this was outside text she read out, not her own wording. */
  outsideText?: true;
}

interface Pending {
  text: string;
  durationMs: number;
  sentAt: number;
  outsideText?: true;
}

interface TimedWord {
  word: string;
  at: number;
}

const ONES: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};
const TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/** Words with the character offset where each starts; number words are read as digits. */
function scanWords(text: string): { word: string; offset: number }[] {
  const raw: { word: string; offset: number }[] = [];
  for (const m of text.matchAll(WORD_PATTERN)) {
    raw.push({ word: m[0].toLowerCase().replace(/['’]/g, ""), offset: m.index });
  }
  const out: { word: string; offset: number }[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const cur = raw[i];
    if (!cur) continue;
    const tens = TENS[cur.word];
    if (tens !== undefined) {
      const next = raw[i + 1]?.word;
      const ones = next === undefined ? undefined : ONES[next];
      if (ones !== undefined && ones >= 1 && ones <= 9) {
        out.push({ word: String(tens + ones), offset: cur.offset });
        i += 1;
        continue;
      }
      out.push({ word: String(tens), offset: cur.offset });
      continue;
    }
    const ones = ONES[cur.word];
    out.push({ word: ones === undefined ? cur.word : String(ones), offset: cur.offset });
  }
  return out;
}

/** Normalised words: lower case, punctuation dropped, number words as digits ("twenty five" is "25"). */
export function echoWords(text: string): string[] {
  return scanWords(text).map((w) => w.word);
}

function segmentEnd(seg: Segment): number {
  const natural = seg.start + seg.durationMs;
  return seg.cutAt === undefined ? natural : Math.max(seg.start, Math.min(natural, seg.cutAt));
}

/** Each word's start time: the segment start plus the share of its characters before the word. */
function segmentWords(seg: Segment): TimedWord[] {
  const total = Math.max(1, seg.text.length);
  const words: TimedWord[] = [];
  for (const { word, offset } of scanWords(seg.text)) {
    const at = seg.start + (offset / total) * seg.durationMs;
    if (seg.cutAt !== undefined && at >= seg.cutAt) continue;
    words.push({ word, at });
  }
  return words;
}

/** Longest common subsequence length of two word lists. */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = x === b[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, cur[j - 1] ?? 0);
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

export class SelfEcho {
  private readonly now: () => number;
  private segments: Segment[] = [];
  private readonly pending = new Map<number, Pending>();

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** A speaker chunk was sent for playback; it counts once acked. */
  noteSent(
    chunkId: number,
    text: string,
    durationMs: number,
    options: { outsideText?: boolean } = {},
  ): void {
    this.prune();
    this.pending.set(chunkId, {
      text,
      durationMs,
      sentAt: this.now(),
      ...(options.outsideText === true ? { outsideText: true as const } : {}),
    });
  }

  /**
   * The renderer's playback ack: matched by chunkId, else (only when it names no chunk) by text
   * among pending chunks. A "started" ack for a chunk already acked re-times its segment to when
   * the audio really began, unless a cut has clipped the segment.
   */
  ack(ack: SelfEchoAck): void {
    this.prune();
    const now = this.now();
    const startedAt =
      ack.startedAtMs < now - SKEW_BEHIND_MS || ack.startedAtMs > now + SKEW_AHEAD_MS
        ? now
        : ack.startedAtMs;
    if (ack.phase === "started" && ack.chunkId !== undefined) {
      const seg = this.segments.find((s) => s.chunkId === ack.chunkId);
      if (seg) {
        if (seg.cutAt === undefined) {
          seg.start = startedAt;
          if (ack.durationMs !== undefined) seg.durationMs = ack.durationMs;
        }
        return;
      }
    }
    let id = ack.chunkId !== undefined && this.pending.has(ack.chunkId) ? ack.chunkId : undefined;
    if (id === undefined && ack.chunkId === undefined && ack.text !== undefined) {
      const wanted = echoWords(ack.text).join(" ");
      for (const [pid, p] of this.pending) {
        if (echoWords(p.text).join(" ") === wanted) {
          id = pid;
          break;
        }
      }
    }
    const chunk = id === undefined ? undefined : this.pending.get(id);
    if (id === undefined || chunk === undefined) return;
    this.pending.delete(id);
    this.segments.push({
      chunkId: id,
      text: chunk.text,
      start: startedAt,
      durationMs: ack.durationMs ?? chunk.durationMs,
      ...(chunk.outsideText ? { outsideText: true as const } : {}),
    });
  }

  /** A voiced filler: audible from now() for durationMs. */
  noteHeardNow(text: string, durationMs: number): void {
    this.prune();
    this.segments.push({ text, start: this.now(), durationMs });
  }

  /** Her audio was stopped now: clip every played segment, drop acked-but-not-started and pending chunks. */
  cut(): void {
    this.prune();
    this.pending.clear();
    this.clip(true);
  }

  /** The renderer drained (often a gap between sentences): clip only started segments; keep the rest. */
  playbackIdle(): void {
    this.prune();
    this.clip(false);
  }

  isEcho(
    words: string,
    speechStartAt: number | undefined,
    speechEndAt: number | undefined,
  ): boolean {
    this.prune();
    if (speechStartAt === undefined) return false;
    const spoken = echoWords(words);
    if (spoken.length < MIN_WORDS) return false;
    const endAt = speechEndAt ?? this.now();

    const audible = this.segments.some(
      (seg) => seg.start <= speechStartAt && speechStartAt <= segmentEnd(seg) + START_GRACE_MS,
    );
    if (!audible) return false;

    const hers = this.segments
      .flatMap(segmentWords)
      .filter((w) => w.at >= speechStartAt - LOOKBACK_MS && w.at <= endAt)
      .sort((a, b) => a.at - b.at)
      .map((w) => w.word);
    const need = Math.ceil(MATCH_SHARE * spoken.length);
    const stretch = Math.floor(STRETCH_FACTOR * spoken.length);
    // A longer stretch never matches fewer words, so the full-length window at each start covers
    // every shorter one that starts there.
    for (let i = 0; i + need <= hers.length; i += 1) {
      if (lcsLength(spoken, hers.slice(i, i + stretch)) >= need) return true;
    }
    return false;
  }

  /** True when speech starting at speechStartAt falls inside audio of hers that was outside text. */
  startsInOutsideText(speechStartAt: number | undefined): boolean {
    this.prune();
    if (speechStartAt === undefined) return false;
    return this.segments.some(
      (seg) =>
        seg.outsideText === true &&
        seg.start <= speechStartAt &&
        speechStartAt <= segmentEnd(seg) + START_GRACE_MS,
    );
  }

  /** Clip started segments at now(). With `dropUnstarted`, segments that had not started go too. */
  private clip(dropUnstarted: boolean): void {
    const now = this.now();
    this.segments = this.segments.filter((seg) => {
      if (seg.start >= now) return !dropUnstarted;
      if (seg.cutAt === undefined || seg.cutAt > now) seg.cutAt = now;
      return true;
    });
  }

  private prune(): void {
    const now = this.now();
    this.segments = this.segments.filter((seg) => segmentEnd(seg) + KEEP_MS >= now);
    for (const [id, p] of this.pending) {
      if (p.sentAt + KEEP_MS < now) this.pending.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// A second, separate check from main (#184): `SelfEchoDetector`, acoustic and lexical, used by the
// streaming cascade, the listener and voiceControl's barge-in path. `SelfEcho` above is next's
// (G17/G18, G26). The sync kept both as they were; combining them is 3a98d3's call, after it.
// ---------------------------------------------------------------------------------------------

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
  recordSpokenText(text: string, atMs = this.nowMs(), chunkId?: number): void {
    const tokens = tokenizeNormalized(text);
    if (tokens.length === 0) return;
    this.spokenHistory.push({
      tokens,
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
    for (const entry of this.spokenHistory) {
      const span = this.heardSpan(entry);
      if (!span || span.from > nowMs) continue;
      if (span.from <= speechStartAt && speechStartAt <= span.to + ECHO_START_GRACE_MS) {
        startedWhileHeard = true;
      }
      if (span.to < speechStartAt - ECHO_LOOKBACK_MS) continue;
      for (const tok of entry.tokens) recentTokenBag.add(tok);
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
