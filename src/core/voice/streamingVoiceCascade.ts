import { performance } from "node:perf_hooks";
import {
  createHoldBackchannelNodCue,
  HOLD_HESITATION_NOD_TRIGGER_MS,
  type HoldBackchannelNodCue,
} from "../../shared/gestures.ts";
import type { LanguageCode } from "../languages.ts";
import {
  OMNI_AUDIO_MAX_DURATION_SEC,
  scrubAudioBuffer,
  withLiveUtteranceOmniEar,
  type LiveUtteranceOmniEarOptions,
  type LiveUtteranceOmniEarResult,
} from "../omniAudioInput.ts";
import { withoutSecrets } from "../secrets.ts";
import { computeRms } from "./aec.ts";
import {
  Aec3EchoCanceller,
  PolyphaseFirDecimator,
  type Aec3EchoCancellerOptions,
  type Aec3Telemetry,
} from "./aec3.ts";
import type { VoiceBackend } from "./backend.ts";
import {
  selectStreamingTtsTier,
  stripUnsupportedParalinguisticTags,
  type StreamingTtsProfileId,
  type StreamingTtsTierSelectionOptions,
  type StreamingTtsTierSelectionResult,
} from "./expressiveGpuTts.ts";
import {
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
  type MoonshineStreamingEvent,
  type MoonshineV2StreamingGateOptions,
  type SmartTurnEndpointDecision,
  type SmartTurnHoldHesitationEvent,
  type SmartTurnV3EndpointDetectorOptions,
  type SmartTurnV3Telemetry,
} from "./listener.ts";
import {
  hasAudiblePcmSamples,
  Speaker,
  type SpeakerAudioMeta,
  type SpeakerAudioOnsetEvent,
} from "./speaker.ts";
import { SelfEchoDetector, type SelfEchoDetectorOptions } from "./selfEcho.ts";
import type { ThinkerTalkerDuplexCoordinator } from "./thinkerTalkerDuplex.ts";

/**
 * `H1.4b` Streaming Voice Cascade:
 * Live mic `PolyphaseFirDecimator` + full-duplex `Aec3EchoCanceller` ->
 * `MoonshineV2StreamingGate` (CPU incremental ASR) ->
 * `SmartTurnV3EndpointDetector` (semantic VAD turn-ending with hesitation patience) ->
 * `SpeculativeReadOnlyPrefetcher` (strictly read-only allowlisted mid-utterance prefetch) ->
 * sentence-incremental `Speaker` TTS (`Kokoro-82M` CPU 0-VRAM default, Apache-2.0 `Qwen3-TTS-0.6B`,
 * opt-in MIT `Chatterbox Turbo`) -> optional taint-guarded Omni Ear utterance clip routing.
 *
 * Security & privacy invariants:
 * - Zero top-level ML/sharp imports; zero disk writes; all audio capture buffers stay in RAM and
 *   are zeroed via `scrubAudioBuffer` (`fill(0)`) on turn commit, reset, Hands-Off, or dispose.
 * - `SpeculativeReadOnlyPrefetcher` enforces a hard allowlist of strictly read-only intents,
 *   refuses any mutating/egress/shell/write kind, blocks on `handsOff` or audio-tainted cloud paths,
 *   and aborts immediately on barge-in.
 * - Full-duplex barge-in cancels active TTS synthesis and in-flight prefetches synchronously.
 */

export const CASCADE_SAMPLE_RATE = 16_000;
const MAX_CAPTURE_SAMPLES = CASCADE_SAMPLE_RATE * OMNI_AUDIO_MAX_DURATION_SEC;
const DEFAULT_PREFETCH_TTL_MS = 8_000;
const MAX_PREFETCH_ENTRIES = 8;

function resampleTo16k(samples: Float32Array, sampleRate: number): Float32Array {
  const safeRate = Math.max(1, Math.round(sampleRate));
  if (safeRate === CASCADE_SAMPLE_RATE || samples.length === 0) {
    return new Float32Array(samples);
  }
  const ratio = safeRate / CASCADE_SAMPLE_RATE;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = i * ratio;
    const lo = Math.min(samples.length - 1, Math.floor(srcIdx));
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = srcIdx - lo;
    out[i] = (samples[lo] ?? 0) * (1 - frac) + (samples[hi] ?? 0) * frac;
  }
  return out;
}

// --- 1. Strictly Read-Only Mid-Utterance Speculative Prefetcher -----------

export const SPECULATIVE_PREFETCH_ALLOWED_KINDS = [
  "memory_recall",
  "active_window_context",
  "calendar_read",
  "build_status_read",
  "git_status_read",
] as const;

export type SpeculativePrefetchKind = (typeof SPECULATIVE_PREFETCH_ALLOWED_KINDS)[number];

const ALLOWED_PREFETCH_KIND_SET: ReadonlySet<string> = new Set(SPECULATIVE_PREFETCH_ALLOWED_KINDS);

export interface SpeculativePrefetchRequest {
  kind: SpeculativePrefetchKind;
  query: string;
  signal: AbortSignal;
}

export interface SpeculativePrefetchEntry {
  key: string;
  kind: SpeculativePrefetchKind;
  query: string;
  startedAtMs: number;
  completedAtMs: number | null;
  expiresAtMs: number;
  durationMs: number | null;
  result: unknown;
  status: "in_flight" | "ready" | "aborted" | "failed";
}

export interface SpeculativePrefetchDecision {
  allowed: boolean;
  triggered: boolean;
  kind: string;
  key: string | null;
  reason: string;
}

export interface SpeculativePrefetchStats {
  triggeredCount: number;
  hitCount: number;
  blockedCount: number;
  abortedCount: number;
  totalSavedMs: number;
  cachedEntries: number;
  handsOff: boolean;
}

export type SpeculativeReadOnlyExecutor = (
  req: SpeculativePrefetchRequest,
) => Promise<unknown> | unknown;

export interface SpeculativeReadOnlyPrefetcherOptions {
  /** Strictly read-only executor handlers keyed by allowlisted `SpeculativePrefetchKind`. */
  executors?: Partial<Record<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>>;
  /** Minimum stabilized prefix length before triggering a prefetch (default `12`). */
  minPrefixChars?: number;
  /** RAM cache TTL in ms (default `8_000`, capped at `30_000`). */
  ttlMs?: number;
  /** Optional clock override in ms (defaults to `performance.now`). */
  nowMs?: () => number;
}

/**
 * Classifies a stabilized partial speech prefix into a strictly read-only prefetch intent,
 * or returns `null` when no safe read-only prefetch applies.
 */
export function inferSpeculativeReadOnlyKind(partialText: string): SpeculativePrefetchKind | null {
  const clean = partialText.trim();
  if (clean.length < 8) return null;
  if (/\b(?:calendar|schedule|meeting|today'?s\s+events|agenda|appointment)\b/i.test(clean)) {
    return "calendar_read";
  }
  if (/\b(?:build|compile|compiler|tests?\s+(?:pass|fail|status)|ci\s+status)\b/i.test(clean)) {
    return "build_status_read";
  }
  if (/\b(?:git\s+status|branch|uncommitted|diff|repo\s+status)\b/i.test(clean)) {
    return "git_status_read";
  }
  if (/\b(?:this\s+window|on\s+my\s+screen|active\s+window|looking\s+at|right\s+here)\b/i.test(clean)) {
    return "active_window_context";
  }
  if (/\b(?:remember|did\s+i|last\s+time|what\s+was|my\s+notes|earlier)\b/i.test(clean)) {
    return "memory_recall";
  }
  return null;
}

/** Checks whether a prefetch kind belongs to the strictly read-only allowlist. */
export function isSpeculativePrefetchKindAllowed(kind: string): kind is SpeculativePrefetchKind {
  return ALLOWED_PREFETCH_KIND_SET.has(kind);
}

/**
 * Mid-utterance speculative read-only prefetcher (`H1.4b`).
 *
 * Security invariants:
 * - Hard allowlist (`SPECULATIVE_PREFETCH_ALLOWED_KINDS`); every non-allowlisted / mutating /
 *   network-egress kind is refused fail-closed.
 * - Blocked whenever `handsOff === true` or `audioTaintCloudRequested === true`.
 * - Synchronous `abortAll()` on barge-in or turn reset; synchronous `setHandsOff(true)` aborts
 *   all in-flight work and clears all cached RAM entries.
 */
export class SpeculativeReadOnlyPrefetcher {
  private readonly executors = new Map<SpeculativePrefetchKind, SpeculativeReadOnlyExecutor>();
  private readonly minPrefixChars: number;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, SpeculativePrefetchEntry>();
  private readonly inFlight = new Map<string, AbortController>();
  private readonly promises = new Map<string, Promise<SpeculativePrefetchEntry>>();
  private handsOff = false;
  private triggeredCount = 0;
  private hitCount = 0;
  private blockedCount = 0;
  private abortedCount = 0;
  private totalSavedMs = 0;

  constructor(options: SpeculativeReadOnlyPrefetcherOptions = {}) {
    this.minPrefixChars = Math.max(4, Math.trunc(options.minPrefixChars ?? 12));
    this.ttlMs = Math.max(500, Math.min(30_000, Math.trunc(options.ttlMs ?? DEFAULT_PREFETCH_TTL_MS)));
    this.nowMs = options.nowMs ?? (() => performance.now());
    if (options.executors) {
      for (const [kind, fn] of Object.entries(options.executors)) {
        if (!isSpeculativePrefetchKindAllowed(kind)) {
          throw new Error(
            `SpeculativeReadOnlyPrefetcher refused non-allowlisted kind "${kind}".`,
          );
        }
        if (typeof fn === "function") {
          this.executors.set(kind, fn);
        }
      }
    }
  }

  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    if (this.handsOff) {
      this.abortAll();
      this.cache.clear();
    }
  }

  /** Synchronously cancels all in-flight speculative prefetches (e.g., on barge-in). */
  abortAll(): number {
    let aborted = 0;
    for (const [key, controller] of this.inFlight.entries()) {
      controller.abort();
      const entry = this.cache.get(key);
      if (entry && entry.status === "in_flight") {
        entry.status = "aborted";
      }
      aborted += 1;
    }
    this.inFlight.clear();
    this.promises.clear();
    this.abortedCount += aborted;
    return aborted;
  }

  dispose(): void {
    this.abortAll();
    this.cache.clear();
  }

  getStats(): SpeculativePrefetchStats {
    this.pruneExpired(this.nowMs());
    return {
      triggeredCount: this.triggeredCount,
      hitCount: this.hitCount,
      blockedCount: this.blockedCount,
      abortedCount: this.abortedCount,
      totalSavedMs: Number(this.totalSavedMs.toFixed(2)),
      cachedEntries: this.cache.size,
      handsOff: this.handsOff,
    };
  }

  /**
   * Attempts to launch a strictly read-only speculative prefetch for a stabilized partial prefix.
   * Refuses non-allowlisted kinds, Hands-Off, cloud-egress requests under audio taint, or short prefixes.
   */
  trigger(input: {
    kind: string;
    query: string;
    audioTaint?: boolean;
    requiresCloudEgress?: boolean;
  }): SpeculativePrefetchDecision {
    const now = this.nowMs();
    this.pruneExpired(now);

    if (this.handsOff) {
      this.blockedCount += 1;
      return {
        allowed: false,
        triggered: false,
        kind: input.kind,
        key: null,
        reason: "Blocked speculative prefetch while Hands-Off is active.",
      };
    }

    if (!isSpeculativePrefetchKindAllowed(input.kind)) {
      this.blockedCount += 1;
      return {
        allowed: false,
        triggered: false,
        kind: input.kind,
        key: null,
        reason: `Blocked non-read-only speculative prefetch kind "${input.kind}".`,
      };
    }
    const allowedKind: SpeculativePrefetchKind = input.kind;

    if (input.requiresCloudEgress === true) {
      this.blockedCount += 1;
      return {
        allowed: false,
        triggered: false,
        kind: input.kind,
        key: null,
        reason:
          input.audioTaint === true
            ? "Blocked cloud-egress speculative prefetch under WhisperInject audioTaint."
            : "Blocked speculative prefetch requiring cloud egress (local read-only only).",
      };
    }

    const cleanQuery = withoutSecrets(input.query).trim().slice(0, 200);
    if (cleanQuery.length < this.minPrefixChars) {
      return {
        allowed: true,
        triggered: false,
        kind: input.kind,
        key: null,
        reason: "Stable prefix shorter than minPrefixChars threshold.",
      };
    }

    const executor = this.executors.get(input.kind);
    if (!executor) {
      return {
        allowed: true,
        triggered: false,
        kind: input.kind,
        key: null,
        reason: `No local read-only executor registered for "${input.kind}".`,
      };
    }

    const key = `${input.kind}:${cleanQuery.toLowerCase()}`;
    // Deduplicate growing partials of the same read-only kind within the active TTL window
    // so a streaming utterance doesn't re-trigger calendar/git/build reads on every 160 ms hop.
    for (const [existingKey, existing] of this.cache.entries()) {
      if (
        existing.kind === allowedKind &&
        (existing.status === "ready" || existing.status === "in_flight") &&
        now < existing.expiresAtMs &&
        (cleanQuery.toLowerCase().startsWith(existing.query.toLowerCase()) ||
          existing.query.toLowerCase().startsWith(cleanQuery.toLowerCase()))
      ) {
        return {
          allowed: true,
          triggered: false,
          kind: allowedKind,
          key: existingKey,
          reason: "Speculative prefetch already in-flight or cached for this utterance prefix.",
        };
      }
    }

    const controller = new AbortController();
    const entry: SpeculativePrefetchEntry = {
      key,
      kind: allowedKind,
      query: cleanQuery,
      startedAtMs: now,
      completedAtMs: null,
      expiresAtMs: now + this.ttlMs,
      durationMs: null,
      result: null,
      status: "in_flight",
    };

    this.cache.set(key, entry);
    this.evictOverflow();
    this.inFlight.set(key, controller);
    this.triggeredCount += 1;

    let rawResult: Promise<unknown> | unknown;
    try {
      rawResult = executor({ kind: allowedKind, query: cleanQuery, signal: controller.signal });
    } catch (syncErr) {
      rawResult = Promise.reject(syncErr);
    }

    const task = Promise.resolve(rawResult)
      .then((res) => {
        if (controller.signal.aborted || this.handsOff) {
          entry.status = "aborted";
          return entry;
        }
        const finished = this.nowMs();
        entry.completedAtMs = finished;
        entry.durationMs = Math.max(0, finished - entry.startedAtMs);
        entry.result = res;
        entry.status = "ready";
        return entry;
      })
      .catch(() => {
        entry.status = controller.signal.aborted ? "aborted" : "failed";
        return entry;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.promises.set(key, task);
    return {
      allowed: true,
      triggered: true,
      kind: input.kind,
      key,
      reason: `Started local read-only speculative prefetch "${input.kind}".`,
    };
  }

  /**
   * Consumes the best matching ready or in-flight speculative prefetch for the committed turn,
   * returning the prefetched result and exact latency saved (`savedMs`).
   */
  async consumeForUtterance(
    finalText: string,
    preferredKind?: SpeculativePrefetchKind,
  ): Promise<{ hit: boolean; entry: SpeculativePrefetchEntry | null; savedMs: number }> {
    const now = this.nowMs();
    this.pruneExpired(now);
    if (this.handsOff) return { hit: false, entry: null, savedMs: 0 };

    const normalizedFinal = finalText.trim().toLowerCase();
    let bestKey: string | null = null;
    let bestQueryLen = -1;

    for (const [key, entry] of this.cache.entries()) {
      if (entry.status !== "ready" && entry.status !== "in_flight") continue;
      if (preferredKind && entry.kind !== preferredKind) continue;
      const q = entry.query.toLowerCase();
      if (normalizedFinal.includes(q) || q.includes(normalizedFinal)) {
        if (q.length > bestQueryLen) {
          bestQueryLen = q.length;
          bestKey = key;
        }
      }
    }

    if (!bestKey) return { hit: false, entry: null, savedMs: 0 };
    const pending = this.promises.get(bestKey);
    const entry = pending ? await pending : this.cache.get(bestKey);
    if (!entry || entry.status !== "ready") {
      return { hit: false, entry: null, savedMs: 0 };
    }

    const commitTime = this.nowMs();
    const waitAtCommitMs = Math.max(0, (entry.completedAtMs ?? commitTime) - commitTime);
    const savedMs = Math.max(0, (entry.durationMs ?? 0) - waitAtCommitMs);
    this.hitCount += 1;
    this.totalSavedMs += savedMs;
    this.cache.delete(bestKey);
    this.promises.delete(bestKey);
    return { hit: true, entry: { ...entry }, savedMs: Number(savedMs.toFixed(2)) };
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.cache.entries()) {
      if (now >= entry.expiresAtMs && entry.status !== "in_flight") {
        this.cache.delete(key);
        this.promises.delete(key);
      }
    }
  }

  private evictOverflow(): void {
    while (this.cache.size > MAX_PREFETCH_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      const ctrl = this.inFlight.get(oldestKey);
      ctrl?.abort();
      this.inFlight.delete(oldestKey);
      this.promises.delete(oldestKey);
      this.cache.delete(oldestKey);
    }
  }
}

// --- 2. End-to-End Streaming Voice Cascade --------------------------------

export interface StreamingVoiceLatencyReport {
  aecMs: number;
  asrPartialMs: number;
  semanticVadMs: number;
  prefetchSavedMs: number;
  llmFirstTokenMs: number;
  ttsFirstChunkMs: number;
  totalE2eMs: number;
  /** Real monotonic timestamp of first audible PCM output (`null` if silent/aborted/failed). */
  firstAudioOutAtMs: number | null;
  /** Real first-audible latency from speech input end (`null` if no audible audio played). */
  firstAudibleLatencyMs: number | null;
  /** Text dispatch latency from speech input end (separate from audio playback onset). */
  textDispatchLatencyMs: number | null;
  ttsProfileId: StreamingTtsProfileId;
  bargeInCount: number;
  erleDb: number;
}

export interface StreamingVoiceMicStepResult {
  cleaned16k: Float32Array;
  aecMs: number;
  bargeInTriggered: boolean;
  selfEchoSuppressed?: boolean;
  voiced: boolean;
  partialEvent: MoonshineStreamingEvent | null;
  endpointDecision: SmartTurnEndpointDecision | null;
  finalEvent: MoonshineStreamingEvent | null;
  prefetchDecision: SpeculativePrefetchDecision | null;
  committedPrefetch: { hit: boolean; kind: SpeculativePrefetchKind | null; savedMs: number } | null;
  /** True when a Smart Turn v3 hesitation hold (`> 600 ms`) emitted a subtle non-interrupting avatar nod. */
  holdNodTriggered?: boolean;
  /** Non-interrupting avatar backchannel nod cue emitted on Smart Turn v3 hesitation hold (`> 600 ms`). */
  holdNodCue?: HoldBackchannelNodCue | null;
}

export interface StreamingVoiceReplyResult {
  spokenText: string;
  sanitizedText: string;
  ttsTier: StreamingTtsTierSelectionResult;
  chunkCount: number;
  totalSamples: number;
  llmFirstTokenMs: number;
  ttsFirstChunkMs: number;
  totalReplyMs: number;
  abortedByBargeIn: boolean;
  /** Optional turn ID associated with this spoken reply. */
  turnId?: string;
  speechInputEndedAtMs: number | null;
  turnCommittedAtMs: number | null;
  firstLlmTokenAtMs: number | null;
  textDispatchedAtMs: number | null;
  /** Real monotonic onset timestamp when the first non-silent PCM audio chunk played (`null` if silent/aborted/failed). */
  firstAudioOutAtMs: number | null;
  /** Real first-audible latency (`firstAudioOutAtMs - speechInputEndedAtMs`, or `null` if no audible audio played). */
  firstAudibleLatencyMs: number | null;
}

/** Structural hook matching `ReceiptBoundUtteranceBus` without introducing circular imports. */
export interface StreamingVoiceUtteranceBusSink {
  recordTurnMilestone?(
    turnId: string,
    patch: {
      speechInputEndedAtMs?: number;
      turnCommittedAtMs?: number;
      firstLlmTokenAtMs?: number;
      verificationReleasedAtMs?: number;
      textDispatchedAtMs?: number;
      muted?: boolean;
    },
  ): unknown;
  recordFirstAudioOut?(
    turnId: string,
    actualAudioOutMs?: number,
    meta?: {
      chunkId?: number;
      sampleRate?: number;
      sampleCount?: number;
      leadingSilenceMs?: number;
      hasAudibleAudio?: boolean;
      source?: "first_audio_frame" | "playback_start_ack" | "pcm_synthesized";
    },
  ): unknown;
}

export interface StreamingVoiceCascadeOptions {
  /** Input mic sample rate in Hz (e.g. `48_000` or `16_000`; default `16_000`). */
  inputSampleRate?: number;
  /** Optional AEC3 options (`blockSize`, `numPartitions`, `enableRes`). */
  aec3Options?: Aec3EchoCancellerOptions;
  /** Optional `SelfEchoDetector` instance or tuning options preventing Astra's own TTS from self-interrupting. */
  selfEcho?: SelfEchoDetector | SelfEchoDetectorOptions;
  /** Moonshine v2 streaming gate options (`decodeStep` or `decodeWindow` required). */
  moonshine: Omit<MoonshineV2StreamingGateOptions, "autoFlushOnSilence">;
  /** Optional Pipecat `smart-turn-v3` semantic VAD endpointing options. */
  smartTurn?: SmartTurnV3EndpointDetectorOptions;
  /** Optional read-only speculative prefetcher options. */
  prefetcher?: SpeculativeReadOnlyPrefetcherOptions;
  /** Streaming TTS backend used by `Speaker` for sentence-incremental synthesis (CPU 0-VRAM Kokoro-82M default). */
  ttsBackend?: VoiceBackend;
  /** Optional opt-in GPU TTS backend (e.g., cached local `Qwen3-TTS-12Hz-0.6B-Base`) auto-selected when VRAM headroom allows and auto-yielded on Game Mode. */
  gpuTtsBackend?: VoiceBackend;
  /** Primary spoken language (default `"en"`). */
  language?: LanguageCode;
  /** Streaming TTS tier selection policy inputs (defaults to CPU `Kokoro-82M`). */
  ttsTierOptions?: StreamingTtsTierSelectionOptions;
  /** RMS threshold for speech activity / barge-in detection (default `0.02`). */
  bargeInRmsThreshold?: number;
  /** Minimum RMS considered voiced speech (default `0.015`). */
  minSpeechRms?: number;
  /** Called whenever full-duplex barge-in cancels active playback & prefetches. */
  onBargeIn?: (event: { atMs: number; rms: number; doubleTalk: boolean }) => void;
  /** Called on Smart Turn v3 hesitation holds (`> 600 ms`) to emit a subtle non-interrupting avatar nod. */
  onHoldHesitation?: (event: SmartTurnHoldHesitationEvent) => void;
  /** Enable subtle non-interrupting avatar backchannel nods on hesitation holds (`> 600 ms`, default `true`). */
  holdNodEnabled?: boolean;
  /** Hesitation pause threshold in ms before emitting a backchannel nod (default `600 ms`). */
  holdNodTriggerMs?: number;
  /** Called with each sentence-incremental TTS chunk as soon as synthesized. */
  onTtsChunk?: (samples: Float32Array, sampleRate: number, meta?: SpeakerAudioMeta) => void;
  /** Optional Phase v8.1 Policy-Split Thinker-Talker coordinator synchronized on barge-in. */
  duplexCoordinator?: ThinkerTalkerDuplexCoordinator | null;
  /** Optional high-resolution clock in ms (defaults to `performance.now`). */
  nowMs?: () => number;
}

/**
 * Full-duplex Streaming Voice Cascade (`H1.4b`):
 * 1. `PolyphaseFirDecimator` (if `inputSampleRate > 16 kHz`) + `Aec3EchoCanceller`
 * 2. Live barge-in monitor + `MoonshineV2StreamingGate` incremental ASR
 * 3. `SmartTurnV3EndpointDetector` semantic turn-ending (hesitation hold vs fast commit)
 * 4. `SpeculativeReadOnlyPrefetcher` mid-utterance read-only prefetch
 * 5. Sentence-incremental `Speaker` TTS with `selectStreamingTtsTier` + paralinguistic tag safety
 * 6. Bounded RAM utterance capture + taint-guarded `withLiveUtteranceOmniEar` clip routing
 */
export class StreamingVoiceCascade {
  readonly inputSampleRate: number;
  private readonly decimator: PolyphaseFirDecimator | null;
  private readonly aec3: Aec3EchoCanceller;
  readonly selfEcho: SelfEchoDetector;
  private readonly moonshine: MoonshineV2StreamingGate;
  private readonly smartTurn: SmartTurnV3EndpointDetector;
  private readonly prefetcher: SpeculativeReadOnlyPrefetcher;
  private readonly ttsBackend?: VoiceBackend;
  private readonly gpuTtsBackend?: VoiceBackend;
  private readonly language: LanguageCode;
  private ttsTierOptions: StreamingTtsTierSelectionOptions;
  private readonly bargeInRmsThreshold: number;
  private readonly minSpeechRms: number;
  private readonly onBargeIn?: (event: { atMs: number; rms: number; doubleTalk: boolean }) => void;
  private readonly onHoldHesitation?: (event: SmartTurnHoldHesitationEvent) => void;
  private readonly onTtsChunk?: (
    samples: Float32Array,
    sampleRate: number,
    meta?: SpeakerAudioMeta,
  ) => void;
  private readonly nowMs: () => number;

  // Bounded RAM-only utterance ring (<= 30 s @ 16 kHz) for semantic VAD & opt-in Omni Ear
  private readonly utteranceRing = new Float32Array(MAX_CAPTURE_SAMPLES);
  private utteranceFilled = 0;
  private utteranceWritePos = 0;
  private holdNodEmittedForUtterance = false;
  private holdNodCount = 0;

  // Playback reference FIFO for AEC3 echo cancellation during active TTS
  private playbackRefQueue: Float32Array[] = [];
  private playbackActive = false;
  private activeSpeaker: Speaker | null = null;
  private duplexCoordinator: ThinkerTalkerDuplexCoordinator | null = null;
  private activeReplyAbort: AbortController | null = null;
  private activeReplyAborted = false;

  // Live turn tracking & latency telemetry
  private handsOff = false;
  private locked = false;
  private speechMs = 0;
  private silenceMs = 0;
  private lastAecMs = 0;
  private lastAsrPartialMs = 0;
  private lastSemanticVadMs = 0;
  private lastPrefetchSavedMs = 0;
  private lastLlmFirstTokenMs = 0;
  private lastTtsFirstChunkMs = 0;
  private lastSpeechInputEndedAtMs: number | null = null;
  private lastTurnCommittedAtMs = 0;
  private lastTotalE2eMs = 0;
  private lastFirstAudioOutAtMs: number | null = null;
  private lastFirstAudibleLatencyMs: number | null = null;
  private lastTextDispatchLatencyMs: number | null = null;
  private bargeInCount = 0;

  constructor(options: StreamingVoiceCascadeOptions) {
    this.inputSampleRate = Math.round(options.inputSampleRate ?? CASCADE_SAMPLE_RATE);
    this.decimator =
      this.inputSampleRate !== CASCADE_SAMPLE_RATE
        ? new PolyphaseFirDecimator({
            inputSampleRate: this.inputSampleRate,
            outputSampleRate: CASCADE_SAMPLE_RATE,
          })
        : null;
    this.aec3 = new Aec3EchoCanceller({
      sampleRate: CASCADE_SAMPLE_RATE,
      ...options.aec3Options,
    });
    this.selfEcho =
      options.selfEcho instanceof SelfEchoDetector
        ? options.selfEcho
        : new SelfEchoDetector(options.selfEcho);
    this.moonshine = new MoonshineV2StreamingGate({
      ...options.moonshine,
      sampleRate: CASCADE_SAMPLE_RATE,
      autoFlushOnSilence: false,
    });
    this.smartTurn = new SmartTurnV3EndpointDetector({
      ...options.smartTurn,
      ...(options.holdNodEnabled !== undefined ? { holdNodEnabled: options.holdNodEnabled } : {}),
      ...(options.holdNodTriggerMs !== undefined
        ? { holdNodTriggerMs: options.holdNodTriggerMs }
        : { holdNodTriggerMs: options.smartTurn?.holdNodTriggerMs ?? HOLD_HESITATION_NOD_TRIGGER_MS }),
    });
    this.prefetcher = new SpeculativeReadOnlyPrefetcher(options.prefetcher);
    this.ttsBackend = options.ttsBackend;
    this.gpuTtsBackend = options.gpuTtsBackend;
    this.language = options.language ?? "en";
    this.ttsTierOptions = { ...(options.ttsTierOptions ?? {}) };
    this.bargeInRmsThreshold = Math.max(0.005, options.bargeInRmsThreshold ?? 0.02);
    this.minSpeechRms = Math.max(0.002, options.minSpeechRms ?? 0.015);
    this.onBargeIn = options.onBargeIn;
    this.onHoldHesitation = options.onHoldHesitation;
    this.onTtsChunk = options.onTtsChunk;
    this.duplexCoordinator = options.duplexCoordinator ?? null;
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  /** Live telemetry from the active `SmartTurnV3EndpointDetector`. */
  getSmartTurnTelemetry(): SmartTurnV3Telemetry {
    return this.smartTurn.getTelemetry();
  }

  /** Updates the Smart Turn v3 turn-completion threshold dynamically (`0.35..0.95`). */
  setSmartTurnThreshold(threshold: number): number {
    return this.smartTurn.setCompleteThreshold(threshold);
  }

  /** Enables or disables subtle non-interrupting avatar backchannel nods on hesitation holds (`> 600 ms`). */
  setHoldNodEnabled(enabled: boolean): boolean {
    return this.smartTurn.setHoldNodEnabled(enabled);
  }

  /** Synchronously enforces Hands-Off: cancels playback/prefetches and zeroes capture RAM. */
  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    this.prefetcher.setHandsOff(this.handsOff || this.locked);
    if (this.handsOff) {
      this.cancelActiveReply();
      this.resetUtteranceState();
    }
  }

  /** Synchronously enforces vault/screen lock: cancels playback/prefetches and zeroes capture RAM. */
  setLocked(locked: boolean): void {
    this.locked = Boolean(locked);
    this.prefetcher.setHandsOff(this.handsOff || this.locked);
    if (this.locked) {
      this.cancelActiveReply();
      this.resetUtteranceState();
    }
  }

  /** Updates TTS tier selection inputs (e.g., Game Mode toggle, co-resident brain change). */
  updateTtsTierOptions(patch: Partial<StreamingTtsTierSelectionOptions>): StreamingTtsTierSelectionResult {
    this.ttsTierOptions = { ...this.ttsTierOptions, ...patch };
    return this.resolveTtsTier();
  }

  /** Evaluates the current streaming TTS tier (`kokoro-82m` CPU default vs opt-in GPU tiers). */
  resolveTtsTier(
    override: Partial<StreamingTtsTierSelectionOptions> = {},
  ): StreamingTtsTierSelectionResult {
    return selectStreamingTtsTier({
      ...this.ttsTierOptions,
      ...override,
      handsOff: this.handsOff || override.handsOff === true,
    });
  }

  /** Feeds synthesized far-end playback samples (resampled to 16 kHz) into the AEC3 & self-echo reference queues. */
  pushPlaybackReference(
    samples: Float32Array,
    sampleRate = CASCADE_SAMPLE_RATE,
    options?: { skipSelfEcho?: boolean },
  ): void {
    if (samples.length === 0) return;
    const samples16k = resampleTo16k(samples, sampleRate);
    this.playbackRefQueue.push(samples16k);
    if (options?.skipSelfEcho !== true) {
      this.selfEcho.pushPlaybackReference(samples16k, CASCADE_SAMPLE_RATE);
    }
    this.playbackActive = true;
  }

  /** Marks far-end playback complete and clears pending AEC3 / self-echo reference frames. */
  markPlaybackEnded(): void {
    this.playbackActive = false;
    for (const chunk of this.playbackRefQueue) {
      scrubAudioBuffer(chunk);
    }
    this.playbackRefQueue = [];
    this.selfEcho.clearAudioRef();
  }

  /** Active `AbortSignal` for the in-flight `streamReplyToSpeech` turn (null when idle). */
  get activeReplySignal(): AbortSignal | null {
    return this.activeReplyAbort?.signal ?? null;
  }

  /** Synchronously interrupts active TTS output, aborts in-flight reply generation, and cancels prefetches. */
  cancelActiveReply(): boolean {
    const hadAbort = this.activeReplyAbort !== null && !this.activeReplyAbort.signal.aborted;
    const hadWork = this.playbackActive || this.activeSpeaker !== null || hadAbort;
    this.activeReplyAborted = true;
    if (this.activeReplyAbort) {
      if (!this.activeReplyAbort.signal.aborted) {
        this.activeReplyAbort.abort();
      }
      this.activeReplyAbort = null;
    }
    this.activeSpeaker?.stop();
    this.activeSpeaker = null;
    this.markPlaybackEnded();
    this.prefetcher.abortAll();
    if (this.duplexCoordinator) {
      this.duplexCoordinator.resolveTask({ action: "keep_reflex", reason: "cascade_barge_in" });
    }
    return hadWork;
  }

  attachDuplexCoordinator(coordinator: ThinkerTalkerDuplexCoordinator | null): void {
    this.duplexCoordinator = coordinator;
  }

  /**
   * Processes one live microphone frame through:
   * Decimation -> AEC3 echo cancellation -> SelfEchoDetector guard -> Barge-in check ->
   * Moonshine v2 streaming gate -> Mid-utterance speculative read-only prefetch -> Smart-Turn v3.
   */
  async processMicFrame(
    rawMicFrame: Float32Array,
    options: {
      refFrame16k?: Float32Array;
      vadProbability?: number;
      prefetchKindHint?: string;
    } = {},
  ): Promise<StreamingVoiceMicStepResult> {
    if (this.handsOff || this.locked || rawMicFrame.length === 0) {
      return {
        cleaned16k: new Float32Array(0),
        aecMs: 0,
        bargeInTriggered: false,
        selfEchoSuppressed: false,
        voiced: false,
        partialEvent: null,
        endpointDecision: null,
        finalEvent: null,
        prefetchDecision: null,
        committedPrefetch: null,
      };
    }

    const aecStart = this.nowMs();
    const mic16k = this.decimator ? this.decimator.process(rawMicFrame) : rawMicFrame;
    const ref16k = options.refFrame16k ?? this.consumePlaybackRef(mic16k.length);
    const echoCheck = this.playbackActive
      ? this.selfEcho.evaluateAcousticEcho(mic16k, ref16k)
      : null;
    const cleaned16k = this.aec3.process(mic16k, ref16k);
    const aecMs = Math.max(0, this.nowMs() - aecStart);
    this.lastAecMs = aecMs;

    const aecTelemetry = this.aec3.getTelemetry();
    const rms = computeRms(cleaned16k);
    const selfEchoSuppressed = Boolean(this.playbackActive && echoCheck?.isSelfEcho);

    // If Astra's own loudspeaker playback is all the mic hears, NEVER self-interrupt or feed
    // her own speech into ASR as user input!
    if (selfEchoSuppressed) {
      return {
        cleaned16k: new Float32Array(cleaned16k.length),
        aecMs,
        bargeInTriggered: false,
        selfEchoSuppressed: true,
        voiced: false,
        partialEvent: null,
        endpointDecision: null,
        finalEvent: null,
        prefetchDecision: null,
        committedPrefetch: null,
      };
    }

    const voiced =
      options.vadProbability !== undefined
        ? options.vadProbability >= 0.45
        : rms >= this.minSpeechRms;

    let bargeInTriggered = false;
    if (
      this.playbackActive &&
      (aecTelemetry.doubleTalkActive || rms >= this.bargeInRmsThreshold)
    ) {
      bargeInTriggered = true;
      this.bargeInCount += 1;
      this.cancelActiveReply();
      // Reset stale pre-barge-in capture/ASR state cleanly for the new interrupting utterance.
      this.resetUtteranceState();
      this.onBargeIn?.({
        atMs: this.nowMs(),
        rms,
        doubleTalk: aecTelemetry.doubleTalkActive,
      });
    }

    const frameMs = (cleaned16k.length / CASCADE_SAMPLE_RATE) * 1000;
    if (voiced || this.moonshine.isSpeaking) {
      this.appendUtteranceSampleBuffer(cleaned16k);
    }

    if (voiced) {
      this.speechMs += frameMs;
      this.silenceMs = 0;
      this.holdNodEmittedForUtterance = false;
    } else if (this.moonshine.isSpeaking) {
      if (this.silenceMs === 0) {
        this.lastSpeechInputEndedAtMs = this.nowMs();
      }
      this.silenceMs += frameMs;
    }

    const asrStart = this.nowMs();
    const partialEvent = await this.moonshine.pushFrame(cleaned16k, options.vadProbability);
    if (partialEvent) {
      this.lastAsrPartialMs = Math.max(0, this.nowMs() - asrStart);
    }

    // Mid-utterance speculative read-only prefetch on stabilized partial prefix
    let prefetchDecision: SpeculativePrefetchDecision | null = null;
    if (partialEvent && !partialEvent.isFinal && partialEvent.stablePrefix.trim().length > 0) {
      const kind =
        options.prefetchKindHint ?? inferSpeculativeReadOnlyKind(partialEvent.stablePrefix);
      if (kind) {
        prefetchDecision = this.prefetcher.trigger({
          kind,
          query: partialEvent.stablePrefix,
          audioTaint: true,
        });
      }
    }

    // Semantic VAD turn-ending once user pauses after active speech
    let endpointDecision: SmartTurnEndpointDecision | null = null;
    let finalEvent: MoonshineStreamingEvent | null = null;
    let committedPrefetch: StreamingVoiceMicStepResult["committedPrefetch"] = null;
    let holdNodTriggered = false;
    let holdNodCue: HoldBackchannelNodCue | null = null;

    if (!voiced && this.moonshine.isSpeaking && this.silenceMs > 0) {
      const vadStart = this.nowMs();
      const trailingAudio = this.readUtteranceBufferCopy();
      try {
        endpointDecision = await this.smartTurn.evaluate({
          audio16k: trailingAudio,
          silenceMs: this.silenceMs,
          speechMs: this.speechMs,
          partialText: this.moonshine.latestText,
          sampleRate: CASCADE_SAMPLE_RATE,
        });
      } finally {
        scrubAudioBuffer(trailingAudio);
      }
      this.lastSemanticVadMs = Math.max(0, this.nowMs() - vadStart);

      if (
        endpointDecision.decision === "hold-hesitation" &&
        this.smartTurn.holdNodEnabled &&
        this.silenceMs > this.smartTurn.holdNodTriggerMs &&
        !this.holdNodEmittedForUtterance
      ) {
        this.holdNodEmittedForUtterance = true;
        this.holdNodCount += 1;
        holdNodTriggered = true;
        holdNodCue = createHoldBackchannelNodCue();
        this.onHoldHesitation?.({
          silenceMs: this.silenceMs,
          speechMs: this.speechMs,
          completenessProbability: endpointDecision.completenessProbability,
          source: endpointDecision.source,
          cue: holdNodCue,
          atMs: this.nowMs(),
        });
      }

      if (endpointDecision.decision === "commit") {
        finalEvent = await this.moonshine.flush();
        this.lastTurnCommittedAtMs = this.nowMs();
        if (finalEvent?.text) {
          const preferredKind = inferSpeculativeReadOnlyKind(finalEvent.text) ?? undefined;
          const consumed = await this.prefetcher.consumeForUtterance(finalEvent.text, preferredKind);
          this.lastPrefetchSavedMs = consumed.savedMs;
          committedPrefetch = {
            hit: consumed.hit,
            kind: consumed.entry?.kind ?? null,
            savedMs: consumed.savedMs,
          };
        }
        this.speechMs = 0;
        this.silenceMs = 0;
        this.holdNodEmittedForUtterance = false;
      }
    }

    return {
      cleaned16k,
      aecMs,
      bargeInTriggered,
      selfEchoSuppressed: false,
      voiced,
      partialEvent,
      endpointDecision,
      finalEvent,
      prefetchDecision,
      committedPrefetch,
      holdNodTriggered,
      holdNodCue,
    };
  }

  /**
   * Streams LLM reply text deltas incrementally into `Speaker` (`firstClauseFlush: true`),
   * stripping unsupported paralinguistic tags on non-Chatterbox tiers, feeding synthesized
   * audio into the AEC3 & SelfEchoDetector reference queues, and aborting synchronously
   * via `AbortController` on barge-in.
   */
  async streamReplyToSpeech(
    replyDeltas: AsyncIterable<string> | Iterable<string>,
    options: {
      ttsBackend?: VoiceBackend;
      tierOverride?: Partial<StreamingTtsTierSelectionOptions>;
      signal?: AbortSignal;
      turnId?: string;
      speechInputEndedAtMs?: number;
      utteranceBus?: StreamingVoiceUtteranceBusSink;
      muted?: boolean;
      onAbortController?: (controller: AbortController) => void;
      onChunk?: (samples: Float32Array, sampleRate: number, meta?: SpeakerAudioMeta) => void;
      onFirstAudioFrame?: (event: SpeakerAudioOnsetEvent) => void;
    } = {},
  ): Promise<StreamingVoiceReplyResult> {
    const startedAt = this.nowMs();
    const ttsTier = this.resolveTtsTier(options.tierOverride);
    const backend =
      options.ttsBackend ??
      (ttsTier.selected.device === "gpu" && this.gpuTtsBackend
        ? this.gpuTtsBackend
        : this.ttsBackend);
    if (!backend) {
      throw new Error("StreamingVoiceCascade.streamReplyToSpeech requires a VoiceBackend.");
    }

    // Cancel any stale active reply controller cleanly before starting this turn
    this.activeReplyAbort?.abort();
    const replyAbort = new AbortController();
    this.activeReplyAbort = replyAbort;
    options.onAbortController?.(replyAbort);

    const onExternalAbort = (): void => {
      this.cancelActiveReply();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        this.cancelActiveReply();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    this.activeReplyAborted = replyAbort.signal.aborted;
    const turnId = options.turnId?.trim() || undefined;
    const speechInputEndedAtMs =
      typeof options.speechInputEndedAtMs === "number" && Number.isFinite(options.speechInputEndedAtMs)
        ? options.speechInputEndedAtMs
        : this.lastSpeechInputEndedAtMs ??
          (this.lastTurnCommittedAtMs > 0 ? this.lastTurnCommittedAtMs : startedAt);
    const turnCommittedAtMs = this.lastTurnCommittedAtMs > 0 ? this.lastTurnCommittedAtMs : null;
    if (turnId && options.utteranceBus) {
      options.utteranceBus.recordTurnMilestone?.(turnId, {
        speechInputEndedAtMs,
        ...(turnCommittedAtMs !== null ? { turnCommittedAtMs } : {}),
        ...(options.muted === true ? { muted: true } : {}),
      });
    }

    let rawText = "";
    let sanitizedAll = "";
    let firstTokenAt: number | null = null;
    let textDispatchedAt: number | null = null;
    let firstAudibleAudioAt: number | null = null;
    let chunkCount = 0;
    let totalSamples = 0;

    let synthError: unknown = null;
    const speaker = new Speaker({
      backend,
      language: this.language,
      firstClauseFlush: true,
      audioOnsetNowMs: this.nowMs,
      onAudio: (samples, sampleRate, meta) => {
        if (this.activeReplyAborted || replyAbort.signal.aborted || this.handsOff || options.muted) {
          return;
        }
        chunkCount += 1;
        totalSamples += samples.length;
        if (meta?.text) {
          this.selfEcho.recordSpokenText(meta.text);
        }
        // Push reference into AEC3 + SelfEchoDetector for echo cancellation & self-echo suppression
        this.pushPlaybackReference(samples, sampleRate);
        options.onChunk?.(samples, sampleRate, meta);
        this.onTtsChunk?.(samples, sampleRate, meta);
      },
      onFirstAudioFrame: (event) => {
        if (this.activeReplyAborted || replyAbort.signal.aborted || this.handsOff || options.muted) {
          return;
        }
        if (firstAudibleAudioAt === null) {
          firstAudibleAudioAt = event.audioOutAtMs;
        }
        if (turnId && options.utteranceBus) {
          options.utteranceBus.recordFirstAudioOut?.(turnId, event.audioOutAtMs, {
            chunkId: event.chunkId,
            sampleRate: event.sampleRate,
            sampleCount: event.sampleCount,
            leadingSilenceMs: event.leadingSilenceMs,
            hasAudibleAudio: true,
            source: event.source,
          });
        }
        options.onFirstAudioFrame?.(event);
      },
      onError: (_msg, err) => {
        synthError = err ?? new Error(_msg);
      },
    });
    if (turnId) {
      speaker.setActiveTurnId(turnId);
    }
    this.activeSpeaker = speaker;

    const pushCleanDelta = (delta: string): void => {
      if (!delta || this.activeReplyAborted || replyAbort.signal.aborted || this.handsOff) return;
      if (firstTokenAt === null) {
        firstTokenAt = this.nowMs();
        if (turnId && options.utteranceBus) {
          options.utteranceBus.recordTurnMilestone?.(turnId, { firstLlmTokenAtMs: firstTokenAt });
        }
      }
      rawText += delta;
      const sanitized = ttsTier.selected.supportsParalinguisticTags
        ? delta
        : (() => {
            const hadLead = /^\s/.test(delta);
            const hadTrail = /\s$/.test(delta);
            const stripped = stripUnsupportedParalinguisticTags(delta, ttsTier.selected.id);
            if (!stripped) return hadLead || hadTrail ? " " : "";
            return `${hadLead ? " " : ""}${stripped}${hadTrail ? " " : ""}`;
          })();
      if (sanitized) {
        sanitizedAll += sanitized;
        if (!options.muted) {
          if (textDispatchedAt === null) {
            textDispatchedAt = this.nowMs();
            if (turnId && options.utteranceBus) {
              options.utteranceBus.recordTurnMilestone?.(turnId, {
                textDispatchedAtMs: textDispatchedAt,
              });
            }
          }
          speaker.push(sanitized, turnId ? { turnId } : undefined);
        }
      }
    };

    const abortRace = new Promise<"aborted">((resolveAbort) => {
      if (replyAbort.signal.aborted) {
        resolveAbort("aborted");
        return;
      }
      replyAbort.signal.addEventListener("abort", () => resolveAbort("aborted"), { once: true });
    });

    try {
      if (Symbol.asyncIterator in replyDeltas) {
        const iterator = replyDeltas[Symbol.asyncIterator]();
        try {
          while (!this.activeReplyAborted && !replyAbort.signal.aborted && !this.handsOff) {
            const nextStep = await Promise.race([iterator.next(), abortRace]);
            if (nextStep === "aborted" || this.activeReplyAborted || replyAbort.signal.aborted || this.handsOff) {
              break;
            }
            if (nextStep.done) break;
            pushCleanDelta(nextStep.value);
          }
        } finally {
          if ((this.activeReplyAborted || replyAbort.signal.aborted) && typeof iterator.return === "function") {
            void Promise.resolve(iterator.return()).catch(() => undefined);
          }
        }
      } else {
        for (const delta of replyDeltas) {
          if (this.activeReplyAborted || replyAbort.signal.aborted || this.handsOff) break;
          pushCleanDelta(delta);
        }
      }

      if (!this.activeReplyAborted && !replyAbort.signal.aborted && !this.handsOff && !options.muted) {
        speaker.end();
        // Wait for Speaker's async synthesis queue to drain cleanly (exiting immediately on abort)
        const waitDeadline = this.nowMs() + 15_000;
        while (
          !speaker.quiet &&
          !this.activeReplyAborted &&
          !replyAbort.signal.aborted &&
          !this.handsOff &&
          this.nowMs() < waitDeadline
        ) {
          await Promise.race([
            new Promise<void>((resolveWait) => setTimeout(resolveWait, 2)),
            abortRace,
          ]);
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeSpeaker === speaker) {
        this.activeSpeaker = null;
      }
      if (this.activeReplyAbort === replyAbort) {
        this.activeReplyAbort = null;
      }
    }
    if (synthError && !this.activeReplyAborted) {
      throw synthError instanceof Error ? synthError : new Error(String(synthError));
    }

    const finishedAt = this.nowMs();
    const llmFirstTokenMs = firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : 0;
    const ttsFirstChunkMs = firstAudibleAudioAt !== null ? Math.max(0, firstAudibleAudioAt - startedAt) : 0;
    const totalReplyMs = Math.max(0, finishedAt - startedAt);
    const firstAudibleLatencyMs =
      firstAudibleAudioAt !== null
        ? Number(Math.max(0, firstAudibleAudioAt - speechInputEndedAtMs).toFixed(2))
        : null;
    const textDispatchLatencyMs =
      textDispatchedAt !== null
        ? Number(Math.max(0, textDispatchedAt - speechInputEndedAtMs).toFixed(2))
        : null;
    this.lastLlmFirstTokenMs = llmFirstTokenMs;
    this.lastTtsFirstChunkMs = ttsFirstChunkMs;
    this.lastFirstAudioOutAtMs = firstAudibleAudioAt;
    this.lastFirstAudibleLatencyMs = firstAudibleLatencyMs;
    this.lastTextDispatchLatencyMs = textDispatchLatencyMs;
    if (firstAudibleAudioAt !== null) {
      this.lastTotalE2eMs =
        this.lastTurnCommittedAtMs > 0
          ? Math.max(0, firstAudibleAudioAt - this.lastTurnCommittedAtMs)
          : ttsFirstChunkMs;
    } else {
      this.lastTotalE2eMs = 0;
    }
    void hasAudiblePcmSamples;

    return {
      spokenText: rawText.trim(),
      sanitizedText: sanitizedAll.trim(),
      ttsTier,
      chunkCount,
      totalSamples,
      llmFirstTokenMs: Number(llmFirstTokenMs.toFixed(2)),
      ttsFirstChunkMs: Number(ttsFirstChunkMs.toFixed(2)),
      totalReplyMs: Number(totalReplyMs.toFixed(2)),
      abortedByBargeIn: this.activeReplyAborted,
      ...(turnId ? { turnId } : {}),
      speechInputEndedAtMs,
      turnCommittedAtMs,
      firstLlmTokenAtMs: firstTokenAt,
      textDispatchedAtMs: textDispatchedAt,
      firstAudioOutAtMs: firstAudibleAudioAt,
      firstAudibleLatencyMs,
    };
  }

  /**
   * Routes the captured RAM-only utterance clip through taint-guarded `withLiveUtteranceOmniEar`
   * into an approved Apache-2.0 native-ear model (`Gemma 4 E4B`, `Gemma 4 12B Unified`, or
   * `Qwen3-Omni-30B-A3B-Thinker`) and zeroes the capture buffer unconditionally in `finally`.
   */
  async routeCapturedUtteranceToOmniEar<TResult>(
    options: Omit<LiveUtteranceOmniEarOptions, "samples" | "bytes" | "format" | "sampleRate">,
    dispatch: Parameters<typeof withLiveUtteranceOmniEar<TResult>>[1],
  ): Promise<LiveUtteranceOmniEarResult<TResult>> {
    const clip = this.readUtteranceBufferCopy();
    try {
      return await withLiveUtteranceOmniEar(
        {
          ...options,
          handsOff: this.handsOff || options.handsOff === true,
          samples: clip,
          sampleRate: CASCADE_SAMPLE_RATE,
          scrubInputOnFinish: true,
        },
        dispatch,
      );
    } finally {
      scrubAudioBuffer(clip);
      this.clearUtteranceCaptureBuffer();
    }
  }

  getLatencyReport(): StreamingVoiceLatencyReport {
    const aec = this.aec3.getTelemetry();
    const tts = this.resolveTtsTier();
    return {
      aecMs: Number(this.lastAecMs.toFixed(2)),
      asrPartialMs: Number(this.lastAsrPartialMs.toFixed(2)),
      semanticVadMs: Number(this.lastSemanticVadMs.toFixed(2)),
      prefetchSavedMs: Number(this.lastPrefetchSavedMs.toFixed(2)),
      llmFirstTokenMs: Number(this.lastLlmFirstTokenMs.toFixed(2)),
      ttsFirstChunkMs: Number(this.lastTtsFirstChunkMs.toFixed(2)),
      totalE2eMs: Number(this.lastTotalE2eMs.toFixed(2)),
      firstAudioOutAtMs: this.lastFirstAudioOutAtMs,
      firstAudibleLatencyMs: this.lastFirstAudibleLatencyMs,
      textDispatchLatencyMs: this.lastTextDispatchLatencyMs,
      ttsProfileId: tts.selected.id,
      bargeInCount: this.bargeInCount,
      erleDb: aec.erleDb,
    };
  }

  getStatus(): {
    handsOff: boolean;
    playbackActive: boolean;
    inputSampleRate: number;
    aec3: Aec3Telemetry;
    ttsTier: StreamingTtsTierSelectionResult;
    prefetcher: SpeculativePrefetchStats;
    latency: StreamingVoiceLatencyReport;
    smartTurn: SmartTurnV3Telemetry;
    holdNodCount: number;
  } {
    return {
      handsOff: this.handsOff,
      playbackActive: this.playbackActive,
      inputSampleRate: this.inputSampleRate,
      aec3: this.aec3.getTelemetry(),
      ttsTier: this.resolveTtsTier(),
      prefetcher: this.prefetcher.getStats(),
      latency: this.getLatencyReport(),
      smartTurn: this.smartTurn.getTelemetry(),
      holdNodCount: this.holdNodCount,
    };
  }

  /** Zeroes captured utterance audio and resets ASR / turn cursors. */
  resetUtteranceState(): void {
    this.moonshine.reset();
    this.speechMs = 0;
    this.silenceMs = 0;
    this.holdNodEmittedForUtterance = false;
    this.clearUtteranceCaptureBuffer();
  }

  async dispose(): Promise<void> {
    this.cancelActiveReply();
    this.resetUtteranceState();
    this.prefetcher.dispose();
    await this.moonshine.dispose();
    await this.smartTurn.disposeOnnxSession();
    this.decimator?.reset();
    this.aec3.reset();
  }

  private consumePlaybackRef(length: number): Float32Array {
    const out = new Float32Array(length);
    let offset = 0;
    while (offset < length && this.playbackRefQueue.length > 0) {
      const head = this.playbackRefQueue[0];
      if (!head) {
        this.playbackRefQueue.shift();
        continue;
      }
      const need = length - offset;
      if (head.length <= need) {
        out.set(head, offset);
        offset += head.length;
        scrubAudioBuffer(head);
        this.playbackRefQueue.shift();
      } else {
        out.set(head.subarray(0, need), offset);
        this.playbackRefQueue[0] = head.subarray(need);
        offset += need;
      }
    }
    return out;
  }

  private appendUtteranceSampleBuffer(samples: Float32Array): void {
    const cap = this.utteranceRing.length;
    if (samples.length >= cap) {
      this.utteranceRing.set(samples.subarray(samples.length - cap), 0);
      this.utteranceWritePos = 0;
      this.utteranceFilled = cap;
      return;
    }
    const first = Math.min(samples.length, cap - this.utteranceWritePos);
    this.utteranceRing.set(samples.subarray(0, first), this.utteranceWritePos);
    const rem = samples.length - first;
    if (rem > 0) {
      this.utteranceRing.set(samples.subarray(first), 0);
      this.utteranceWritePos = rem;
    } else {
      this.utteranceWritePos = (this.utteranceWritePos + first) % cap;
    }
    this.utteranceFilled = Math.min(cap, this.utteranceFilled + samples.length);
  }

  private readUtteranceBufferCopy(): Float32Array {
    const count = this.utteranceFilled;
    if (count === 0) return new Float32Array(0);
    const out = new Float32Array(count);
    const cap = this.utteranceRing.length;
    const start = (this.utteranceWritePos - count + cap) % cap;
    if (start + count <= cap) {
      out.set(this.utteranceRing.subarray(start, start + count), 0);
    } else {
      const first = cap - start;
      out.set(this.utteranceRing.subarray(start, cap), 0);
      out.set(this.utteranceRing.subarray(0, count - first), first);
    }
    return out;
  }

  private clearUtteranceCaptureBuffer(): void {
    scrubAudioBuffer(this.utteranceRing);
    this.utteranceFilled = 0;
    this.utteranceWritePos = 0;
  }
}
