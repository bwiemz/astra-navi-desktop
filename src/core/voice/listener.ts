import { performance } from "node:perf_hooks";
import type * as TransformersModule from "@huggingface/transformers";
import type { Tensor } from "@huggingface/transformers";
import {
  createHoldBackchannelNodCue,
  HOLD_HESITATION_NOD_TRIGGER_MS,
  type HoldBackchannelNodCue,
} from "../../shared/gestures.ts";
import { SMART_TURN_V3_PIN } from "../hubModelPins.ts";
import type {
  HouseholdIsolationManager,
  HouseholdProfile,
  RoomSpeakerAttribution,
} from "../household.ts";
import { MIB, type OnnxPoolRegistration, type ResourceGovernor } from "../resourceGovernor.ts";
import {
  computeRms,
  type BargeInController,
  type BargeInEvent,
  type NlmsEchoCanceller,
} from "./aec.ts";
import type { Qwen3AsrMultilingualClient } from "./experimentalMultilingualVoice.ts";
import type { SelfEchoDetector } from "./selfEcho.ts";
import {
  HELPER_MODELS,
  HelperModelNotDownloadedError,
  helperModelsMissing,
  NEVER_DOWNLOAD,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../helperModels.ts";
import { loadFromVerifiedHub } from "../verifiedHub.ts";

const VAD_MODEL = HELPER_MODELS.vad.repo;
/** Fast, English only. */
export const ENGLISH_STT_MODEL = "onnx-community/moonshine-base-ONNX";
/** Slower, understands many languages. */
export const MULTILINGUAL_STT_MODEL = "onnx-community/whisper-small";
/** Moonshine v2 incremental streaming checkpoints for ultra-low-latency CPU ASR. */
export const MOONSHINE_V2_STT_MODELS = {
  tiny: "UsefulSensors/moonshine-streaming-tiny",
  small: "UsefulSensors/moonshine-streaming-small",
  medium: "UsefulSensors/moonshine-streaming-medium",
} as const;
export type MoonshineV2ModelTier = keyof typeof MOONSHINE_V2_STT_MODELS;

/** Pipecat `smart-turn-v3` semantic endpointing model identifier (`int8` CPU ONNX). */
export const SMART_TURN_V3_MODEL_ID = "pipecat-ai/smart-turn-v3" as const;
export const SMART_TURN_V3_PAUSE_TRIGGER_MS = 180;
export const SMART_TURN_V3_MAX_HOLD_MS = 1_400;
export const SMART_TURN_V3_NEUTRAL_SILENCE_MS = 700;
const SMART_TURN_V3_MAX_AUDIO_MS = 8_000;

export interface MoonshineStreamingEvent {
  text: string;
  stablePrefix: string;
  delta: string;
  isFinal: boolean;
  audioDurationMs: number;
  modelId: string;
}

export interface MoonshineStreamingDecodeState {
  stepIndex: number;
  totalSamples: number;
  windowSamples: number;
  committedPrefix: string;
  isFinal: boolean;
}

export interface MoonshineStreamingGateStats {
  windowCapacitySamples: number;
  ringFilledSamples: number;
  totalSamples: number;
  decodeCalls: number;
  maxDecodedWindowSamples: number;
  committedPrefix: string;
  latestText: string;
}

export interface MoonshineV2StreamingGateOptions {
  tier?: MoonshineV2ModelTier;
  sampleRate?: number;
  /** Minimum new audio ms before re-evaluating streaming partial decode (default 160 ms). */
  hopMs?: number;
  /** Bounded sliding window capacity in ms (default 4000 ms) — prevents O(N^2) re-decoding. */
  windowMs?: number;
  /** Minimum active RMS level when explicit Silero-VAD probability is omitted (default 0.015). */
  minSpeechRms?: number;
  /** Trailing silence ms required to auto-commit when `autoFlushOnSilence` is true (default 480 ms). */
  endSilenceMs?: number;
  /** Whether internal silence duration triggers `flush()` automatically (default `true`). */
  autoFlushOnSilence?: boolean;
  /** Number of consecutive hypotheses that must agree on a token prefix before committing it (default 2). */
  stabilityWindow?: number;
  /**
   * Optional stateful incremental frame decoder receiving ONLY the newly arrived delta samples
   * since the previous decode step (O(hop) per frame). When omitted, falls back to bounded
   * sliding-window `decodeWindow` (O(windowCapacity), never O(N^2)).
   */
  decodeStep?: (deltaPcm16k: Float32Array, state: MoonshineStreamingDecodeState) => Promise<string>;
  /** Bounded sliding-window decoder (receives at most `windowMs` of trailing 16 kHz audio). */
  decodeWindow?: (pcm16k: Float32Array) => Promise<string>;
  /** Optional `ResourceGovernor` (or lazy getter) registering `"voice:stt:moonshine-v2"` in `onnxPool`. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Optional disposer invoked by `ResourceGovernor.onnxPool` after 5-min idle eviction. */
  onDisposeSession?: () => Promise<void> | void;
  onPartial?: (event: MoonshineStreamingEvent) => void;
  onFinal?: (event: MoonshineStreamingEvent) => void;
}

function commonWordPrefix(a: string, b: string): string {
  const wa = a.trim().split(/\s+/).filter(Boolean);
  const wb = b.trim().split(/\s+/).filter(Boolean);
  const shared: string[] = [];
  const limit = Math.min(wa.length, wb.length);
  for (let i = 0; i < limit; i += 1) {
    if (wa[i]?.toLowerCase() !== wb[i]?.toLowerCase()) break;
    shared.push(wa[i] ?? "");
  }
  return shared.join(" ");
}

function mergeOverlappingTranscript(anchor: string, windowText: string): string {
  const cleanAnchor = anchor.trim();
  const cleanWindow = windowText.trim();
  if (!cleanAnchor) return cleanWindow;
  if (!cleanWindow) return cleanAnchor;
  const anchorWords = cleanAnchor.split(/\s+/);
  const windowWords = cleanWindow.split(/\s+/);
  const maxOverlap = Math.min(anchorWords.length, windowWords.length);
  let overlap = 0;
  for (let len = maxOverlap; len >= 1; len -= 1) {
    let matches = true;
    for (let i = 0; i < len; i += 1) {
      if (
        anchorWords[anchorWords.length - len + i]?.toLowerCase() !==
        windowWords[i]?.toLowerCase()
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = len;
      break;
    }
  }
  return [...anchorWords, ...windowWords.slice(overlap)].join(" ");
}

function frameRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Stateful Moonshine v2 Streaming ASR Gate (`VO-1`):
 * Maintains a fixed pre-allocated circular sliding-window ring buffer (zero O(N^2) chunk
 * re-concatenation), supports O(hop) stateful incremental `decodeStep` or bounded sliding-window
 * `decodeWindow`, anchors committed prefixes across window slides, and exposes explicit `flush()`
 * on turn commit.
 */
export class MoonshineV2StreamingGate {
  readonly modelId: string;
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly windowCapacity: number;
  private readonly minSpeechRms: number;
  private readonly endSilenceMs: number;
  private readonly autoFlushOnSilence: boolean;
  private readonly stabilityWindow: number;
  private readonly decodeStep?: (
    deltaPcm16k: Float32Array,
    state: MoonshineStreamingDecodeState,
  ) => Promise<string>;
  private readonly decodeWindow?: (pcm16k: Float32Array) => Promise<string>;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onDisposeSession?: () => Promise<void> | void;
  private readonly onPartial?: (event: MoonshineStreamingEvent) => void;
  private readonly onFinal?: (event: MoonshineStreamingEvent) => void;

  /** Pre-allocated circular sliding-window ring buffer (fixed O(1) memory). */
  private readonly ringBuffer: Float32Array;
  /** Pre-allocated linear scratch view for bounded window reads (zero per-hop heap churn). */
  private readonly scratchWindow: Float32Array;
  /** Pre-allocated incremental delta scratch buffer for stateful `decodeStep`. */
  private deltaScratch: Float32Array;

  private active = false;
  private ringWritePos = 0;
  private ringFilled = 0;
  private totalSamples = 0;
  private samplesSinceDecode = 0;
  private stepIndex = 0;
  private decodeCalls = 0;
  private maxDecodedWindowSamples = 0;
  private silenceMs = 0;
  private recentHypotheses: string[] = [];
  private committedPrefix = "";
  private anchoredPrefix = "";
  private lastHypothesis = "";
  private poolRegistered = false;

  constructor(options: MoonshineV2StreamingGateOptions) {
    if (!options.decodeStep && !options.decodeWindow) {
      throw new Error("MoonshineV2StreamingGate requires either decodeStep or decodeWindow.");
    }
    this.modelId = MOONSHINE_V2_STT_MODELS[options.tier ?? "small"];
    this.sampleRate = options.sampleRate ?? SAMPLE_RATE;
    this.hopSamples = Math.max(320, Math.round((this.sampleRate * (options.hopMs ?? 160)) / 1000));
    const windowMs = Math.max(800, Math.min(12_000, options.windowMs ?? 4_000));
    this.windowCapacity = Math.max(
      this.hopSamples * 2,
      Math.round((this.sampleRate * windowMs) / 1000),
    );
    this.minSpeechRms = Math.max(0.002, options.minSpeechRms ?? 0.015);
    this.endSilenceMs = Math.max(120, options.endSilenceMs ?? 480);
    this.autoFlushOnSilence = options.autoFlushOnSilence ?? true;
    this.stabilityWindow = Math.max(1, Math.min(5, options.stabilityWindow ?? 2));
    this.decodeStep = options.decodeStep;
    this.decodeWindow = options.decodeWindow;
    this.resourceGovernorSource = options.resourceGovernor;
    this.onDisposeSession = options.onDisposeSession;
    this.onPartial = options.onPartial;
    this.onFinal = options.onFinal;

    this.ringBuffer = new Float32Array(this.windowCapacity);
    this.scratchWindow = new Float32Array(this.windowCapacity);
    this.deltaScratch = new Float32Array(Math.max(this.hopSamples * 2, 4096));
  }

  get isSpeaking(): boolean {
    return this.active;
  }

  /** Latest non-empty partial or stabilized hypothesis for real-time semantic endpointing. */
  get latestText(): string {
    return this.lastHypothesis || this.committedPrefix;
  }

  getStats(): MoonshineStreamingGateStats {
    return {
      windowCapacitySamples: this.windowCapacity,
      ringFilledSamples: this.ringFilled,
      totalSamples: this.totalSamples,
      decodeCalls: this.decodeCalls,
      maxDecodedWindowSamples: this.maxDecodedWindowSamples,
      committedPrefix: this.committedPrefix,
      latestText: this.latestText,
    };
  }

  reset(): void {
    this.active = false;
    this.ringWritePos = 0;
    this.ringFilled = 0;
    this.totalSamples = 0;
    this.samplesSinceDecode = 0;
    this.stepIndex = 0;
    this.silenceMs = 0;
    this.recentHypotheses = [];
    this.committedPrefix = "";
    this.anchoredPrefix = "";
    this.lastHypothesis = "";
  }

  async dispose(): Promise<void> {
    this.reset();
    this.resolveOnnxPool()?.unregister("voice:stt:moonshine-v2");
    this.poolRegistered = false;
    await this.onDisposeSession?.();
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private async ensurePoolRegistered(): Promise<void> {
    if (this.poolRegistered) return;
    const pool = this.resolveOnnxPool();
    if (!pool) return;
    this.poolRegistered = true;
    const reg: OnnxPoolRegistration = {
      id: "voice:stt:moonshine-v2",
      label: `Moonshine v2 Streaming ASR (${this.modelId})`,
      owner: "listener",
      executionProvider: "cpu",
      estimatedRamBytes: 120 * MIB,
      estimatedVramBytes: 0,
      priority: 12,
      dispose: async () => {
        this.poolRegistered = false;
        this.reset();
        await this.onDisposeSession?.();
      },
    };
    await pool.prepareAllocation({
      id: reg.id,
      label: reg.label,
      estimatedRamBytes: reg.estimatedRamBytes,
    });
    pool.register(reg);
  }

  private appendToRing(samples: Float32Array): void {
    const cap = this.windowCapacity;
    if (samples.length >= cap) {
      // Frame larger than entire sliding window: anchor committed prefix and keep trailing `cap`.
      if (this.committedPrefix.length > this.anchoredPrefix.length) {
        this.anchoredPrefix = this.committedPrefix;
      }
      this.ringBuffer.set(samples.subarray(samples.length - cap), 0);
      this.ringWritePos = 0;
      this.ringFilled = cap;
      return;
    }

    const willSlide = this.ringFilled + samples.length > cap;
    if (willSlide && this.committedPrefix.length > this.anchoredPrefix.length) {
      // Anchor stabilized words before oldest samples rotate out of the circular window.
      this.anchoredPrefix = this.committedPrefix;
    }

    const firstPart = Math.min(samples.length, cap - this.ringWritePos);
    this.ringBuffer.set(samples.subarray(0, firstPart), this.ringWritePos);
    const remaining = samples.length - firstPart;
    if (remaining > 0) {
      this.ringBuffer.set(samples.subarray(firstPart), 0);
      this.ringWritePos = remaining;
    } else {
      this.ringWritePos = (this.ringWritePos + firstPart) % cap;
    }
    this.ringFilled = Math.min(cap, this.ringFilled + samples.length);
  }

  private readTailFromRing(sampleCount: number, target: Float32Array): Float32Array {
    const count = Math.min(sampleCount, this.ringFilled, target.length);
    if (count <= 0) return target.subarray(0, 0);
    const cap = this.windowCapacity;
    const startPos = (this.ringWritePos - count + cap) % cap;
    if (startPos + count <= cap) {
      target.set(this.ringBuffer.subarray(startPos, startPos + count), 0);
    } else {
      const firstPart = cap - startPos;
      target.set(this.ringBuffer.subarray(startPos, cap), 0);
      target.set(this.ringBuffer.subarray(0, count - firstPart), firstPart);
    }
    return target.subarray(0, count);
  }

  private async runBoundedDecode(isFinal: boolean): Promise<string> {
    await this.ensurePoolRegistered();
    const pool = this.resolveOnnxPool();
    const decodeCore = async (): Promise<string> => {
      this.decodeCalls += 1;
      let rawText: string;
      if (this.decodeStep) {
        const deltaLen = Math.min(
          Math.max(0, this.samplesSinceDecode),
          this.ringFilled,
        );
        if (deltaLen > this.deltaScratch.length) {
          this.deltaScratch = new Float32Array(Math.min(this.windowCapacity, deltaLen));
        }
        const deltaView = this.readTailFromRing(deltaLen, this.deltaScratch);
        this.maxDecodedWindowSamples = Math.max(this.maxDecodedWindowSamples, deltaView.length);
        rawText = (
          await this.decodeStep(deltaView, {
            stepIndex: this.stepIndex,
            totalSamples: this.totalSamples,
            windowSamples: this.ringFilled,
            committedPrefix: this.committedPrefix,
            isFinal,
          })
        ).trim();
      } else if (this.decodeWindow) {
        const windowView = this.readTailFromRing(this.ringFilled, this.scratchWindow);
        this.maxDecodedWindowSamples = Math.max(this.maxDecodedWindowSamples, windowView.length);
        rawText = (await this.decodeWindow(windowView)).trim();
      } else {
        rawText = "";
      }
      this.stepIndex += 1;
      if (!rawText) return this.anchoredPrefix;
      return this.anchoredPrefix ? mergeOverlappingTranscript(this.anchoredPrefix, rawText) : rawText;
    };
    return pool ? pool.withLease("voice:stt:moonshine-v2", decodeCore) : decodeCore();
  }

  async pushFrame(
    samples: Float32Array,
    vadProbability?: number,
  ): Promise<MoonshineStreamingEvent | null> {
    if (samples.length === 0) return null;
    const frameMs = (samples.length / this.sampleRate) * 1000;
    const voiced =
      vadProbability !== undefined
        ? vadProbability >= 0.45
        : frameRms(samples) >= this.minSpeechRms;

    if (!this.active) {
      if (!voiced) return null;
      this.active = true;
      this.silenceMs = 0;
    }

    this.appendToRing(samples);
    this.totalSamples += samples.length;
    this.samplesSinceDecode += samples.length;

    if (voiced) {
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
      if (this.autoFlushOnSilence && this.silenceMs >= this.endSilenceMs) {
        return this.flush();
      }
    }

    if (!voiced || this.samplesSinceDecode < this.hopSamples) return null;

    const hypothesis = await this.runBoundedDecode(false);
    this.samplesSinceDecode = 0;
    if (!hypothesis) return null;
    this.lastHypothesis = hypothesis;

    this.recentHypotheses.push(hypothesis);
    if (this.recentHypotheses.length > this.stabilityWindow) {
      this.recentHypotheses.shift();
    }

    let stable = this.committedPrefix;
    if (this.recentHypotheses.length >= this.stabilityWindow) {
      let prefix = this.recentHypotheses[0] ?? "";
      for (let i = 1; i < this.recentHypotheses.length; i += 1) {
        prefix = commonWordPrefix(prefix, this.recentHypotheses[i] ?? "");
      }
      if (prefix.length > stable.length) {
        stable =
          stable && !prefix.toLowerCase().startsWith(stable.toLowerCase())
            ? mergeOverlappingTranscript(stable, prefix)
            : prefix;
      }
    }

    const delta = stable.startsWith(this.committedPrefix)
      ? stable.slice(this.committedPrefix.length).trim()
      : stable;
    this.committedPrefix = stable;

    const event: MoonshineStreamingEvent = {
      text: hypothesis,
      stablePrefix: stable,
      delta,
      isFinal: false,
      audioDurationMs: Math.round((this.totalSamples / this.sampleRate) * 1000),
      modelId: this.modelId,
    };
    this.onPartial?.(event);
    return event;
  }

  /** Explicitly flushes remaining bounded frames on turn commit and resets sliding-window cursors. */
  async flush(): Promise<MoonshineStreamingEvent | null> {
    if (!this.active || this.totalSamples === 0) {
      this.reset();
      return null;
    }
    const durationMs = Math.round((this.totalSamples / this.sampleRate) * 1000);
    const prevCommitted = this.committedPrefix;
    const prevHypothesis = this.lastHypothesis;
    const decodedFinal = await this.runBoundedDecode(true);
    const finalText = decodedFinal || prevHypothesis;
    this.reset();

    if (!finalText) return null;
    const delta = finalText.startsWith(prevCommitted)
      ? finalText.slice(prevCommitted.length).trim()
      : finalText;
    const event: MoonshineStreamingEvent = {
      text: finalText,
      stablePrefix: finalText,
      delta,
      isFinal: true,
      audioDurationMs: durationMs,
      modelId: this.modelId,
    };
    this.onFinal?.(event);
    return event;
  }
}

// --- Pipecat `smart-turn-v3` Semantic End-of-Turn Endpointing (`VO-1`) ---

export interface SmartTurnOnnxSession {
  /** Scores turn completeness probability `[0, 1]` over trailing `<= 8 s` 16 kHz mono audio. */
  score(audio16k: Float32Array): Promise<number>;
  dispose?(): Promise<void> | void;
}

export interface SmartTurnEndpointInput {
  /** Trailing 16 kHz mono utterance PCM (up to 8 s window). */
  audio16k: Float32Array;
  /** Consecutive trailing silence duration in ms. */
  silenceMs: number;
  /** Accumulated voiced speech duration in ms. */
  speechMs: number;
  /** Optional streaming partial transcript from Moonshine v2 / ASR gate. */
  partialText?: string;
  /** Sample rate in Hz (default 16_000). */
  sampleRate?: number;
}

export type SmartTurnDecisionKind = "continue" | "commit" | "hold-hesitation";

export interface SmartTurnEndpointDecision {
  decision: SmartTurnDecisionKind;
  /** Estimated probability `[0, 1]` that the user's conversational turn is semantically complete. */
  completenessProbability: number;
  /** Scoring engine used (`"onnx-int8"` when opted-in & loaded, else zero-dep prosody/lexical fallback). */
  source: "onnx-int8" | "prosody-lexical-fallback";
  /** Effective silence hold threshold in ms for this utterance (`180..1400 ms`). */
  targetSilenceMs: number;
  /** Human-readable diagnostic rationale. */
  reason: string;
}

export interface SmartTurnHoldHesitationEvent {
  readonly silenceMs: number;
  readonly speechMs: number;
  readonly completenessProbability: number;
  readonly source: SmartTurnEndpointDecision["source"];
  readonly cue: HoldBackchannelNodCue;
  readonly atMs: number;
}

export interface SmartTurnV3Telemetry {
  readonly modelId: string;
  readonly revision: string;
  readonly spdxLicense: string;
  readonly optInOnnx: boolean;
  readonly onnxSessionLoaded: boolean;
  readonly activeSource: "onnx-int8" | "prosody-lexical-fallback";
  readonly p50CpuMs: number | null;
  readonly p95CpuMs: number | null;
  readonly lastInferenceMs: number | null;
  readonly inferenceCount: number;
  readonly completeThreshold: number;
  readonly hesitationThreshold: number;
  readonly holdNodEnabled: boolean;
  readonly holdNodTriggerMs: number;
  readonly holdEventsCount: number;
  readonly commitCount: number;
  readonly lastDecision: SmartTurnDecisionKind | null;
  readonly lastProbability: number | null;
}

export interface SmartTurnV3EndpointDetectorOptions {
  /** Pause length in ms before invoking semantic endpoint scoring (default `180 ms`). */
  pauseTriggerMs?: number;
  /** Maximum graceful hold in ms for mid-thought hesitations (default `1400 ms`). */
  maxHoldMs?: number;
  /** Fallback silence duration in ms when completeness is ambiguous (default `700 ms`). */
  neutralSilenceMs?: number;
  /** Completeness probability threshold for immediate commit at `~180-220 ms` (default `0.65`). */
  completeThreshold?: number;
  /** Completeness probability threshold below which hesitation hold extends to `maxHoldMs` (default `0.4`). */
  hesitationThreshold?: number;
  /** Enable subtle non-interrupting avatar backchannel nods on hesitation holds (`> 600 ms`, default `true`). */
  holdNodEnabled?: boolean;
  /** Hesitation silence threshold in ms before emitting a hold backchannel nod (default `600 ms`). */
  holdNodTriggerMs?: number;
  /** Opt-in flag enabling `smart-turn-v3` `int8` ONNX inference when `loadOnnxSession` is provided (default `false`). */
  optInOnnx?: boolean;
  /** Optional lazy loader for a verified local `smart-turn-v3` `int8` ONNX session. */
  loadOnnxSession?: () => Promise<SmartTurnOnnxSession | null>;
  /** Optional `ResourceGovernor` (or lazy getter) registering `"voice:endpoint:smart-turn-v3"` in `onnxPool`. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
}

const HESITATION_TAIL_RE =
  /(?:\b(?:um+|uh+|uhm+|er+|erm+|hmm+|hm+|ah+|mm+|like|well|you\s+know|i\s+mean)\b[.…,\s]*$|(?:\.\.\.|…)\s*$|(?:えー+と|あのー*|うーん|そのー*|ええと|那个|嗯+|呃+)[、，…\s]*$)/i;
const TRAILING_CONTINUATION_RE =
  /(?:\b(?:and|but|or|so|because|while|although|though|however|if|when|where|which|who|that|to|for|with|from|about|into|onto|then|than|the|a|an|my|your|our|their|is|are|was|were|have|has|had|will|would|can|could|should|must|let's|whether|still|keep|since|until|unless|before|after|under|over)\s*$|[,;:\-—–]\s*$|(?:けど|けれど|ので|から|そして|でも|だから|それで|ていうか|但是|而且|因为|所以|如果|然后|就是|还是)[、，\s]*$)/i;
const TERMINAL_PUNCT_RE = /(?:(?<!\.)[.!?]|[。！？])\s*$/;
const COMPLETE_PHRASE_START_RE =
  /^(?:what|where|when|who|how|why|can|could|would|will|is|are|do|does|did|open|close|mute|unmute|stop|play|pause|resume|set|check|tell|show|find|list|run|start|cancel|hey|hi|hello|thanks|thank\s+you|yes|no|yeah|yep|nope|okay|ok|sure|got\s+it|done|never\s+mind)\b/i;

function estimateQuickF0(frame: Float32Array, sampleRate: number): number {
  const len = frame.length;
  if (len < 64 || sampleRate < 8_000) return 0;
  let zeroLag = 0;
  for (let i = 0; i < len; i += 1) {
    const s = frame[i] ?? 0;
    zeroLag += s * s;
  }
  const rms = Math.sqrt(zeroLag / len);
  if (rms < 0.012 || zeroLag <= 1e-8) return 0;
  const minLag = Math.max(4, Math.floor(sampleRate / 400));
  const maxLag = Math.min(len - 4, Math.floor(sampleRate / 85));
  let bestLag = -1;
  let bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag += 2) {
    let dot = 0;
    let eA = 0;
    let eB = 0;
    const limit = len - lag;
    for (let i = 0; i < limit; i += 2) {
      const a = frame[i] ?? 0;
      const b = frame[i + lag] ?? 0;
      dot += a * b;
      eA += a * a;
      eB += b * b;
    }
    const denom = Math.sqrt(eA * eB);
    const corr = denom > 1e-9 ? dot / denom : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  if (bestLag <= 0 || bestCorr < 0.42) return 0;
  return sampleRate / bestLag;
}

function scoreProsodyAndLexicalCompleteness(input: SmartTurnEndpointInput): {
  probability: number;
  reason: string;
} {
  const sampleRate = input.sampleRate ?? SAMPLE_RATE;
  const partial = (input.partialText ?? "").trim();
  let score = 0.5;
  const cues: string[] = [];
  let lexicalHesitation = false;

  // 1. Lexical turn-completion & hesitation markers
  if (partial.length > 0) {
    if (HESITATION_TAIL_RE.test(partial)) {
      score -= 0.42;
      lexicalHesitation = true;
      cues.push("hesitation-filler");
    } else if (TRAILING_CONTINUATION_RE.test(partial)) {
      score -= 0.36;
      lexicalHesitation = true;
      cues.push("trailing-conjunction");
    } else if (TERMINAL_PUNCT_RE.test(partial)) {
      score += 0.34;
      cues.push("terminal-punctuation");
    } else {
      const words = partial.split(/\s+/).filter(Boolean);
      const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
        partial,
      );
      if ((words.length >= 2 && COMPLETE_PHRASE_START_RE.test(partial)) || (hasCjk && partial.length >= 3)) {
        score += 0.24;
        cues.push("complete-intent-phrase");
      } else if (words.length >= 3 && input.speechMs >= 500) {
        score += 0.16;
        cues.push("multi-word-clause");
      }
    }
  }

  // 2. Prosodic terminal pitch + energy contour over the last voiced region before the pause
  const audio = input.audio16k;
  if (audio.length >= 512) {
    const hop = 320; // 20 ms at 16 kHz
    const tailMax = Math.min(audio.length, Math.round(sampleRate * 1.6));
    const slice = audio.subarray(audio.length - tailMax);
    const frameRmsList: number[] = [];
    const frameF0List: number[] = [];
    let peakRms = 0;
    for (let off = 0; off + hop <= slice.length; off += hop) {
      const sub = slice.subarray(off, Math.min(slice.length, off + hop * 2));
      const rms = frameRms(sub);
      if (rms > peakRms) peakRms = rms;
      frameRmsList.push(rms);
      frameF0List.push(rms >= 0.012 ? estimateQuickF0(sub, sampleRate) : 0);
    }

    if (peakRms >= 0.015) {
      // Locate last active voiced speech frame before the trailing silence
      const activeFloor = Math.max(0.01, peakRms * 0.22);
      let lastActive = frameRmsList.length - 1;
      while (lastActive >= 0 && (frameRmsList[lastActive] ?? 0) < activeFloor) {
        lastActive -= 1;
      }
      if (lastActive >= 4) {
        const regionStart = Math.max(0, lastActive - 18); // up to ~360 ms before silence
        const mid = regionStart + Math.floor((lastActive - regionStart) / 2);
        const earlyF0s: number[] = [];
        const lateF0s: number[] = [];
        let earlyRmsSum = 0;
        let earlyRmsCount = 0;
        let lateRmsSum = 0;
        let lateRmsCount = 0;

        for (let idx = regionStart; idx <= lastActive; idx += 1) {
          const f0 = frameF0List[idx] ?? 0;
          const r = frameRmsList[idx] ?? 0;
          if (idx <= mid) {
            if (f0 > 0) earlyF0s.push(f0);
            earlyRmsSum += r;
            earlyRmsCount += 1;
          } else {
            if (f0 > 0) lateF0s.push(f0);
            lateRmsSum += r;
            lateRmsCount += 1;
          }
        }

        const meanEarlyRms = earlyRmsCount > 0 ? earlyRmsSum / earlyRmsCount : peakRms;
        const meanLateRms = lateRmsCount > 0 ? lateRmsSum / lateRmsCount : peakRms;
        const energyDropRatio = meanEarlyRms > 1e-6 ? meanLateRms / meanEarlyRms : 1;

        if (earlyF0s.length >= 2 && lateF0s.length >= 2) {
          const earlyF0 = earlyF0s.reduce((s, v) => s + v, 0) / earlyF0s.length;
          const lateF0 = lateF0s.reduce((s, v) => s + v, 0) / lateF0s.length;
          const pitchRatio = earlyF0 > 0 ? lateF0 / earlyF0 : 1;

          if (pitchRatio <= 0.94 && energyDropRatio <= 0.85) {
            // Falling declarative cadence + natural energy decay -> end-of-turn!
            score += 0.22;
            cues.push("falling-declarative-cadence");
          } else if (pitchRatio >= 1.1 && !lexicalHesitation) {
            // Clear question rise without hesitation filler -> complete question!
            score += 0.18;
            cues.push("rising-question-cadence");
          } else if (
            (partial.length > 0 || input.speechMs >= 500) &&
            Math.abs(pitchRatio - 1) <= 0.035 &&
            energyDropRatio >= 0.88
          ) {
            // Flat sustained mid-pitch vowel prolongation ("ummm...", "and...") -> hesitation!
            score -= 0.24;
            cues.push("flat-sustained-prolongation");
          }
        } else if (energyDropRatio <= 0.62 && !lexicalHesitation) {
          score += 0.14;
          cues.push("terminal-energy-decay");
        }
      }
    }
  }

  const probability = Number(Math.max(0.02, Math.min(0.98, score)).toFixed(3));
  return {
    probability,
    reason: cues.length > 0 ? cues.join("+") : "neutral-prosody",
  };
}

/**
 * Pluggable Semantic End-of-Turn Detector (`SmartTurnV3EndpointDetector`, `VO-1`):
 * Paired with Silero VAD to evaluate turn completion on a `180 ms` pause:
 * - Uses `smart-turn-v3` `int8` ONNX session (pooled in `ResourceGovernor.onnxPool`) when
 *   opted-in & available,
 * - Falls back seamlessly to zero-dependency prosody + lexical scoring when weights aren't
 *   downloaded yet,
 * - Commits immediately (`~180–220 ms` vs `700 ms` fixed silence) on complete turns,
 * - Extends hold gracefully up to `1,400 ms` on mid-thought hesitations without cutting off!
 */
function percentileMs(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

export class SmartTurnV3EndpointDetector {
  readonly modelId = SMART_TURN_V3_MODEL_ID;
  readonly pauseTriggerMs: number;
  readonly maxHoldMs: number;
  readonly neutralSilenceMs: number;
  private _completeThreshold: number;
  readonly hesitationThreshold: number;
  private _holdNodEnabled: boolean;
  readonly holdNodTriggerMs: number;
  private readonly optInOnnx: boolean;
  private readonly loadOnnxSession?: () => Promise<SmartTurnOnnxSession | null>;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private sessionPromise: Promise<SmartTurnOnnxSession | null> | null = null;
  private sessionLoaded = false;
  private readonly inferenceLatenciesMs: number[] = [];
  private lastInferenceMs: number | null = null;
  private inferenceCount = 0;
  private holdEventsCount = 0;
  private commitCount = 0;
  private lastDecision: SmartTurnDecisionKind | null = null;
  private lastProbability: number | null = null;
  private lastSource: "onnx-int8" | "prosody-lexical-fallback" = "prosody-lexical-fallback";

  constructor(options: SmartTurnV3EndpointDetectorOptions = {}) {
    this.pauseTriggerMs = Math.max(80, Math.min(400, options.pauseTriggerMs ?? SMART_TURN_V3_PAUSE_TRIGGER_MS));
    this.maxHoldMs = Math.max(600, Math.min(3_000, options.maxHoldMs ?? SMART_TURN_V3_MAX_HOLD_MS));
    this.neutralSilenceMs = Math.max(
      this.pauseTriggerMs,
      Math.min(this.maxHoldMs, options.neutralSilenceMs ?? SMART_TURN_V3_NEUTRAL_SILENCE_MS),
    );
    this._completeThreshold = Math.max(0.35, Math.min(0.95, options.completeThreshold ?? 0.65));
    this.hesitationThreshold = Math.max(0.05, Math.min(0.55, options.hesitationThreshold ?? 0.4));
    this._holdNodEnabled = options.holdNodEnabled !== false;
    this.holdNodTriggerMs = Math.max(
      250,
      Math.min(this.maxHoldMs, options.holdNodTriggerMs ?? HOLD_HESITATION_NOD_TRIGGER_MS),
    );
    this.optInOnnx = options.optInOnnx === true;
    this.loadOnnxSession = options.loadOnnxSession;
    this.resourceGovernorSource = options.resourceGovernor;
  }

  get completeThreshold(): number {
    return this._completeThreshold;
  }

  setCompleteThreshold(threshold: number): number {
    if (Number.isFinite(threshold)) {
      this._completeThreshold = Number(Math.max(0.35, Math.min(0.95, threshold)).toFixed(2));
    }
    return this._completeThreshold;
  }

  get holdNodEnabled(): boolean {
    return this._holdNodEnabled;
  }

  setHoldNodEnabled(enabled: boolean): boolean {
    this._holdNodEnabled = Boolean(enabled);
    return this._holdNodEnabled;
  }

  get hasLoadedOnnxSession(): boolean {
    return this.sessionLoaded;
  }

  getTelemetry(): SmartTurnV3Telemetry {
    return {
      modelId: this.modelId,
      revision: SMART_TURN_V3_PIN.hfRevision,
      spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
      optInOnnx: this.optInOnnx,
      onnxSessionLoaded: this.sessionLoaded,
      activeSource: this.sessionLoaded ? "onnx-int8" : this.lastSource,
      p50CpuMs: percentileMs(this.inferenceLatenciesMs, 50),
      p95CpuMs: percentileMs(this.inferenceLatenciesMs, 95),
      lastInferenceMs:
        this.lastInferenceMs !== null ? Number(this.lastInferenceMs.toFixed(2)) : null,
      inferenceCount: this.inferenceCount,
      completeThreshold: this._completeThreshold,
      hesitationThreshold: this.hesitationThreshold,
      holdNodEnabled: this._holdNodEnabled,
      holdNodTriggerMs: this.holdNodTriggerMs,
      holdEventsCount: this.holdEventsCount,
      commitCount: this.commitCount,
      lastDecision: this.lastDecision,
      lastProbability: this.lastProbability,
    };
  }

  private recordLatency(ms: number): void {
    const safe = Math.max(0, ms);
    this.lastInferenceMs = safe;
    this.inferenceCount += 1;
    this.inferenceLatenciesMs.push(safe);
    if (this.inferenceLatenciesMs.length > 64) {
      this.inferenceLatenciesMs.shift();
    }
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private async getOnnxSession(): Promise<SmartTurnOnnxSession | null> {
    if (!this.optInOnnx || !this.loadOnnxSession) return null;
    if (!this.sessionPromise) {
      const load = this.loadOnnxSession;
      const pending = (async (): Promise<SmartTurnOnnxSession | null> => {
        const pool = this.resolveOnnxPool();
        const reg: OnnxPoolRegistration = {
          id: "voice:endpoint:smart-turn-v3",
          label: "Pipecat Smart Turn v3 Endpointing (ONNX int8)",
          owner: "listener",
          executionProvider: "cpu",
          estimatedRamBytes: 24 * MIB,
          estimatedVramBytes: 0,
          priority: 15,
          dispose: () => this.disposeOnnxSession(),
        };
        if (pool) {
          await pool.prepareAllocation({
            id: reg.id,
            label: reg.label,
            estimatedRamBytes: reg.estimatedRamBytes,
          });
        }
        const session = await load();
        if (session) {
          this.sessionLoaded = true;
          this.resolveOnnxPool()?.register(reg);
        }
        return session;
      })().catch(() => {
        this.sessionPromise = null;
        this.sessionLoaded = false;
        return null;
      });
      this.sessionPromise = pending;
    }
    return this.sessionPromise;
  }

  async disposeOnnxSession(): Promise<void> {
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    this.sessionLoaded = false;
    this.resolveOnnxPool()?.unregister("voice:endpoint:smart-turn-v3");
    if (!pending) return;
    try {
      const session = await pending;
      await session?.dispose?.();
    } catch {
      // Ignore teardown errors on already-failed sessions.
    }
  }

  async evaluate(input: SmartTurnEndpointInput): Promise<SmartTurnEndpointDecision> {
    // 1. Do not commit or spend inference CPU before the 180 ms pause window is reached.
    if (input.silenceMs < this.pauseTriggerMs) {
      return {
        decision: "continue",
        completenessProbability: 0,
        source: this.sessionLoaded ? "onnx-int8" : "prosody-lexical-fallback",
        targetSilenceMs: this.pauseTriggerMs,
        reason: "below-pause-trigger",
      };
    }

    // 2. Hard upper bound: commit cleanly once max hesitation hold (1,400 ms) is reached.
    if (input.silenceMs >= this.maxHoldMs) {
      return {
        decision: "commit",
        completenessProbability: 1,
        source: this.sessionLoaded ? "onnx-int8" : "prosody-lexical-fallback",
        targetSilenceMs: this.maxHoldMs,
        reason: "max-hold-timeout",
      };
    }

    // 3. Score turn completeness via opted-in `smart-turn-v3` int8 ONNX session or zero-dep fallback.
    const sampleRate = input.sampleRate ?? SAMPLE_RATE;
    const maxAudioSamples = Math.round((sampleRate * SMART_TURN_V3_MAX_AUDIO_MS) / 1000);
    const boundedAudio =
      input.audio16k.length > maxAudioSamples
        ? input.audio16k.subarray(input.audio16k.length - maxAudioSamples)
        : input.audio16k;

    let probability: number;
    let source: SmartTurnEndpointDecision["source"] = "prosody-lexical-fallback";
    let reason: string;

    const onnx = await this.getOnnxSession();
    if (onnx) {
      const pool = this.resolveOnnxPool();
      const t0 = performance.now();
      try {
        const rawProb = pool
          ? await pool.withLease("voice:endpoint:smart-turn-v3", () => onnx.score(boundedAudio))
          : await onnx.score(boundedAudio);
        this.recordLatency(performance.now() - t0);
        let clampedProb = Math.max(0, Math.min(1, Number.isFinite(rawProb) ? rawProb : 0.5));
        const partial = (input.partialText ?? "").trim();
        const lexicalGuardTriggered =
          partial.length > 0 &&
          (HESITATION_TAIL_RE.test(partial) || TRAILING_CONTINUATION_RE.test(partial));
        if (lexicalGuardTriggered) {
          clampedProb = Math.min(clampedProb, Math.max(0.05, this.hesitationThreshold - 0.05));
        }
        probability = Number(clampedProb.toFixed(3));
        source = "onnx-int8";
        reason = lexicalGuardTriggered
          ? "smart-turn-v3-int8+lexical-hesitation-guard"
          : "smart-turn-v3-int8";
      } catch {
        const fallback = scoreProsodyAndLexicalCompleteness({ ...input, audio16k: boundedAudio });
        probability = fallback.probability;
        reason = `onnx-fallback:${fallback.reason}`;
      }
    } else {
      const t0 = performance.now();
      const fallback = scoreProsodyAndLexicalCompleteness({ ...input, audio16k: boundedAudio });
      this.recordLatency(performance.now() - t0);
      probability = fallback.probability;
      reason = fallback.reason;
    }

    // 4. Turn-commit vs graceful hesitation hold decision
    this.lastSource = source;
    this.lastProbability = probability;

    if (probability >= this._completeThreshold) {
      this.lastDecision = "commit";
      this.commitCount += 1;
      return {
        decision: "commit",
        completenessProbability: probability,
        source,
        targetSilenceMs: this.pauseTriggerMs,
        reason,
      };
    }

    if (probability <= this.hesitationThreshold) {
      this.lastDecision = "hold-hesitation";
      this.holdEventsCount += 1;
      return {
        decision: "hold-hesitation",
        completenessProbability: probability,
        source,
        targetSilenceMs: this.maxHoldMs,
        reason,
      };
    }

    const decision: SmartTurnDecisionKind =
      input.silenceMs >= this.neutralSilenceMs ? "commit" : "continue";
    this.lastDecision = decision;
    if (decision === "commit") this.commitCount += 1;
    return {
      decision,
      completenessProbability: probability,
      source,
      targetSilenceMs: this.neutralSilenceMs,
      reason,
    };
  }
}

const SAMPLE_RATE = 16_000;
const FRAME = 512; // 32 ms, the size the voice detector expects
const FRAME_MS = (FRAME / SAMPLE_RATE) * 1000;
/** Audio kept from just before speech was detected, so first syllables are not clipped. */
const PRE_ROLL_FRAMES = 10;
const END_SILENCE_MS = 700;
const MIN_SPEECH_MS = 250;
const MAX_UTTERANCE_MS = 30_000;
/** About ten seconds of microphone audio waiting to be looked at. */
const MAX_QUEUED_BLOCKS = 80;
/** No audio for this long means that the microphone is off. While it is on, audio comes every 32 ms. */
const MICROPHONE_OFF_AFTER_MS = 2_000;

export type ListenState = "listening" | "hearing" | "transcribing";

export interface ListenerUtteranceAudioStats {
  signalRms: number;
  noiseFloorRms: number;
  speakerCosine?: number;
  /** Structured AAL0 room/voice speaker attribution (`authTier: "voice_hint_only"`). */
  speakerAttribution?: RoomSpeakerAttribution;
}

/**
 * Returns true when recognized STT text contains real spoken content rather than bracketed
 * silence/noise tags. Accepts 2+ alphanumeric/Latin letters OR 1+ CJK (Han/Kana/Hangul) character
 * so 1-character CJK wake names and short replies (e.g. "星", "愛", "あ") are never dropped.
 */
export function hasRecognizedSpeechText(text: string): boolean {
  const cleaned = text.replace(/[[(][^\])]*[\])]/g, "");
  return (
    /[\p{L}\p{N}]{2,}/u.test(cleaned) ||
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(cleaned)
  );
}

export interface ListenerOptions {
  cacheDir: string;
  /**
   * Whether the voice detector and the recogniser may be fetched from Hugging Face when they
   * are not on disk: the user's own yes, for each. Without it (the default) only files already
   * here are read, and listening refuses to start while one is missing.
   */
  mayDownload?: MayDownloadHelper;
  /**
   * The language to expect, by the recogniser's name for it ("japanese", "chinese"), or
   * null for English, which uses the faster English-only recogniser.
   */
  language: string | null;
  onState(state: ListenState): void;
  /** Someone has clearly started talking (used to interrupt her mid-sentence). */
  onSpeechStart(): void;
  /**
   * Optional native end-to-end speech-to-speech handler receiving raw 16 kHz utterance PCM.
   * Return `true` to handle the turn natively and skip cascaded STT transcription.
   */
  onUtteranceAudio?: (audio16k: Float32Array) => Promise<boolean>;
  /**
   * Optional Qwen3-ASR (0.6B/1.7B) LAN/loopback client used for multilingual transcription
   * when configured instead of Whisper-small CPU fallback.
   */
  multilingualAsrClient?: Qwen3AsrMultilingualClient;
  /**
   * Optional Moonshine v2 incremental streaming ASR gate receiving VAD-scored frames.
   */
  streamingAsrGate?: MoonshineV2StreamingGate;
  /**
   * Optional Pipecat `smart-turn-v3` semantic endpoint detector paired with Silero VAD
   * (commits complete turns at `~180-220 ms`, extends hesitations gracefully up to `1,400 ms`).
   */
  endpointDetector?: SmartTurnV3EndpointDetector;
  /**
   * Optional `ResourceGovernor` (or lazy getter) registering Silero VAD and STT sessions
   * in `onnxPool` for 5-min idle eviction.
   */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /**
   * Optional household speaker isolation manager. When enabled, runs CPU-only CAM++ / calibrated
   * 80-bin log-Mel Fbank speaker attribution locally and forwards the matched `HouseholdProfile`
   * (or null) plus structured `speakerAttribution` (`authTier: "voice_hint_only"`) to `onUtterance`.
   */
  household?: HouseholdIsolationManager;
  /** Optional room identifier for desktop microphone attribution (defaults to `"desktop-local"`). */
  roomId?: string;
  /** Optional software NLMS echo canceller applied while `guarded` (speaker playing) is active. */
  aec?: NlmsEchoCanceller;
  /** Supplies matching 16 kHz speaker playback reference frames for `aec`. */
  getRefFrame?: (sampleCount: number) => Float32Array | null;
  /** Optional sub-150ms barge-in controller evaluated per 32ms frame while speaking. */
  bargeIn?: BargeInController;
  /** Optional acoustic self-echo detector preventing Astra's own loudspeaker voice from self-interrupting. */
  selfEcho?: SelfEchoDetector;
  /** Optional callback invoked when `bargeIn` triggers an interruption. */
  onBargeIn?: (event: BargeInEvent) => void;
  /** Optional callback invoked on Smart Turn v3 hesitation hold (`> 600 ms`) for subtle non-interrupting avatar nods. */
  onHoldHesitation?: (event: SmartTurnHoldHesitationEvent) => void;
  onUtterance(
    text: string,
    sttMs?: number,
    speaker?: HouseholdProfile | null,
    audioStats?: ListenerUtteranceAudioStats,
    /**
     * `speechStartAt` is when the first voiced frame was detected (epoch ms); the pre-roll before it
     * is not counted. `speechEndAt` is when his speech ended (epoch ms), not when the endpoint was
     * committed.
     */
    meta?: { speechStartAt?: number; speechEndAt?: number },
  ): void;
  /**
   * Something heard ended without words: too short to count as speech (a click, a cough), or
   * the recogniser found no words in it. Not called for an utterance handled natively.
   */
  onEndedWithoutWords?: () => void;
  /** `error` is what was thrown, so a fixed class can be read from it (never its words). */
  onError(message: string, error?: unknown): void;
}

interface VadModel {
  (inputs: Record<string, Tensor>): Promise<{ output: Tensor; stateN: Tensor }>;
  dispose?: () => Promise<void> | void;
}
type Transcriber = ((
  audio: Float32Array,
  options?: { language: string; task: "transcribe" },
) => Promise<{ text: string } | { text: string }[]>) & {
  dispose?: () => Promise<void> | void;
};

/**
 * Hears the user. Microphone audio comes in as a stream; a voice detector finds where
 * speech starts and stops, and each finished utterance is turned into text. Everything
 * runs on this computer.
 */
export class Listener {
  private readonly options: ListenerOptions;
  private models: Promise<{
    vad: VadModel;
    transcribe: Transcriber;
    TensorCtor: typeof TransformersModule.Tensor;
  }> | null = null;
  private loadedModels: {
    vad: VadModel;
    transcribe: Transcriber;
    TensorCtor: typeof TransformersModule.Tensor;
  } | null = null;
  private vadState: Tensor | null = null;
  private sampleRateTensor: Tensor | null = null;
  private leftover = new Float32Array(0);
  private preRoll: Float32Array[] = [];
  private utterance: Float32Array[] = [];
  private recording = false;
  /** Epoch ms when this utterance's recording began; set at both recording starts. */
  private speechStartedAt = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private announcedStart = false;
  private holdNodEmittedForUtterance = false;
  /** While she is talking, her own voice may leak into the microphone: be harder to trigger. */
  private guarded = false;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private epoch = 0;
  /** Clips being turned into words now; one dropped by a reset still holds the model until done. */
  private transcribing = 0;
  /** Epoch ms of the last microphone audio; 0 once the microphone was switched off. */
  private lastFedAt = 0;
  /** Rolling ambient room noise floor RMS tracked on unvoiced frames for wake-room SNR gating. */
  private noiseFloorRms = 0.006;

  constructor(options: ListenerOptions) {
    this.options = options;
  }

  private resolveOnnxPool() {
    const src = this.options.resourceGovernor;
    const gov = typeof src === "function" ? src() : src;
    return gov?.onnxPool ?? null;
  }

  private sttPoolSessionId(): string {
    return this.options.language === null ? "voice:stt:moonshine" : "voice:stt:whisper";
  }

  /** True when Silero VAD + STT models are already loaded in memory (zero network/disk load). */
  hasLoadedModels(): boolean {
    return this.loadedModels !== null;
  }

  /**
   * Decodes a bounded 16 kHz audio window using the already-loaded local STT pipeline without
   * triggering implicit downloads or failing when models haven't been warmed yet.
   */
  async transcribeWindowIfLoaded(audio16k: Float32Array): Promise<string> {
    if (!this.loadedModels || audio16k.length === 0) return "";
    const pool = this.resolveOnnxPool();
    const sttId = this.sttPoolSessionId();
    const { transcribe } = this.loadedModels;
    const { language } = this.options;
    const run = async (): Promise<string> => {
      const result = await (language === null
        ? transcribe(audio16k)
        : transcribe(audio16k, { language, task: "transcribe" }));
      return (Array.isArray(result) ? (result[0]?.text ?? "") : result.text).trim();
    };
    try {
      return pool ? await pool.withLease(sttId, run) : await run();
    } catch {
      return "";
    }
  }

  /** True while speech is being captured or turned into words: a rebuild now would cut it off. */
  busy(): boolean {
    return this.recording || this.transcribing > 0;
  }

  /**
   * True while the models must stay in memory. The microphone's audio needs both of them: they
   * go together, and one let go between two sentences would be loaded again by the next frame,
   * with what is being said meanwhile waiting for it.
   */
  private inUse(): boolean {
    return this.busy() || Date.now() - this.lastFedAt < MICROPHONE_OFF_AFTER_MS;
  }

  /**
   * Turns a 16 kHz clip into words in turn behind the microphone audio already queued, loading
   * the models first if need be (downloads only as `mayDownload` allows). Unlike
   * `transcribeWindowIfLoaded`, a failure is thrown, not hidden: her self-repair checks with it.
   */
  transcribeQueued(audio16k: Float32Array): Promise<string> {
    const run = this.chain.then(async () => {
      this.transcribing += 1;
      try {
        const { transcribe } = await this.load();
        const { language } = this.options;
        const runStt = () =>
          language === null
            ? transcribe(audio16k)
            : transcribe(audio16k, { language, task: "transcribe" });
        const pool = this.resolveOnnxPool();
        const result = pool
          ? await pool.withLease(this.sttPoolSessionId(), runStt)
          : await runStt();
        return (Array.isArray(result) ? (result[0]?.text ?? "") : result.text).trim();
      } finally {
        this.transcribing -= 1;
      }
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Releases loaded VAD & STT ONNX sessions and unregisters them from `ResourceGovernor.onnxPool`. */
  async dispose(): Promise<void> {
    this.reset();
    const pending = this.models;
    this.models = null;
    this.loadedModels = null;
    const pool = this.resolveOnnxPool();
    pool?.unregister("voice:vad");
    pool?.unregister(this.sttPoolSessionId());
    if (pending) {
      try {
        const loaded = await pending;
        await loaded.vad.dispose?.();
        await loaded.transcribe.dispose?.();
      } catch {
        // Ignore teardown errors from failed loads.
      }
    }
    await this.options.streamingAsrGate?.dispose?.();
    await this.options.endpointDetector?.disposeOnnxSession?.();
  }

  warm(): Promise<void> {
    return this.load().then(() => undefined);
  }

  /** The models listening in this language reads: the voice detector and one recogniser. */
  modelKeys(): HelperModelKey[] {
    return ["vad", this.options.language === null ? "moonshine" : "whisper"];
  }

  /** Those of them that are neither on this computer nor allowed to be downloaded. */
  modelsMissing(): HelperModelKey[] {
    return helperModelsMissing(
      this.modelKeys(),
      this.options.cacheDir,
      this.options.mayDownload ?? NEVER_DOWNLOAD,
    );
  }

  /** Tells the listener whether the assistant is currently speaking through the speakers. */
  setGuarded(guarded: boolean): void {
    this.guarded = guarded;
  }

  /** Feeds microphone audio: mono, 16 kHz, any length. */
  feed(samples: Float32Array): void {
    // If recognition falls behind the microphone, drop audio rather than queue it without end.
    if (this.queued >= MAX_QUEUED_BLOCKS) return;
    this.queued += 1;
    this.lastFedAt = Date.now();
    const epoch = this.epoch;
    this.chain = this.chain
      .then(() => (epoch === this.epoch ? this.process(samples, epoch) : undefined))
      .finally(() => {
        this.queued -= 1;
      })
      .catch((error: unknown) => {
        this.options.onError(error instanceof Error ? error.message : String(error), error);
      });
  }

  /** Drops anything half-heard, for when the microphone is switched off. */
  reset(): void {
    this.epoch += 1;
    this.lastFedAt = 0;
    this.leftover = new Float32Array(0);
    this.preRoll = [];
    this.utterance = [];
    this.recording = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.announcedStart = false;
    this.holdNodEmittedForUtterance = false;
    this.vadState = null;
    this.options.streamingAsrGate?.reset();
  }

  private load(): Promise<{
    vad: VadModel;
    transcribe: Transcriber;
    TensorCtor: typeof TransformersModule.Tensor;
  }> {
    if (!this.models) {
      const stt = this.options.language === null ? ENGLISH_STT_MODEL : MULTILINGUAL_STT_MODEL;
      // Not here and not allowed: refused before the library is asked, so nothing is fetched.
      const missing = this.modelsMissing();
      if (missing.length > 0) {
        return Promise.reject(new HelperModelNotDownloadedError("Listening", missing));
      }
      const mayDownload = this.options.mayDownload ?? NEVER_DOWNLOAD;
      // Only the pinned files of the models, each checked against its digest (verifiedHub.ts).
      // One that is missing or does not match its pin is fetched only once the user has
      // allowed that model.
      const options = {
        repos: [VAD_MODEL, stt],
        cacheDir: this.options.cacheDir,
        mayDownload: {
          [VAD_MODEL]: mayDownload("vad"),
          [stt]: mayDownload(stt === ENGLISH_STT_MODEL ? "moonshine" : "whisper"),
        },
      };
      this.models = import("@huggingface/transformers").then(({ AutoModel, env, pipeline, Tensor }) =>
        loadFromVerifiedHub(env, options, async () => {
          const pool = this.resolveOnnxPool();
          const sttId = this.sttPoolSessionId();
          const sttRamBytes = (stt.includes("moonshine") ? 140 : 340) * MIB;
          if (pool) {
            await pool.prepareAllocation({
              id: "voice:vad",
              label: "Silero VAD (ONNX)",
              estimatedRamBytes: 18 * MIB,
            });
            await pool.prepareAllocation({
              id: sttId,
              label: stt.includes("moonshine")
                ? "Moonshine Base STT (ONNX q8)"
                : "Whisper Small STT (ONNX)",
              estimatedRamBytes: sttRamBytes,
            });
          }
          const vad = (await AutoModel.from_pretrained(VAD_MODEL, {
            // The detector is a plain ONNX graph with no model class of its own.
            config: { model_type: "custom" } as never,
            dtype: "fp32",
          })) as unknown as VadModel;
          const transcribe = (await pipeline("automatic-speech-recognition", stt, {
            device: "cpu",
            dtype: stt.includes("moonshine")
              ? "q8"
              : { encoder_model: "fp32", decoder_model_merged: "q8" },
          })) as unknown as Transcriber;
          const loaded = { vad, transcribe, TensorCtor: Tensor };
          this.loadedModels = loaded;
          if (pool) {
            const disposeLoaded = async (): Promise<void> => {
              if (this.loadedModels !== loaded) return;
              this.models = null;
              this.loadedModels = null;
              pool.unregister("voice:vad");
              pool.unregister(sttId);
              await loaded.vad.dispose?.();
              await loaded.transcribe.dispose?.();
            };
            const vadReg: OnnxPoolRegistration = {
              id: "voice:vad",
              label: "Silero VAD (ONNX)",
              owner: "listener",
              executionProvider: "cpu",
              estimatedRamBytes: 18 * MIB,
              estimatedVramBytes: 0,
              priority: 20,
              inUse: () => this.inUse(),
              dispose: disposeLoaded,
            };
            const sttReg: OnnxPoolRegistration = {
              id: sttId,
              label: stt.includes("moonshine")
                ? "Moonshine Base STT (ONNX q8)"
                : "Whisper Small STT (ONNX)",
              owner: "listener",
              executionProvider: "cpu",
              estimatedRamBytes: sttRamBytes,
              estimatedVramBytes: 0,
              priority: 12,
              inUse: () => this.inUse(),
              dispose: disposeLoaded,
            };
            pool.register(vadReg);
            pool.register(sttReg);
          }
          return loaded;
        }),
      );
      this.models.catch(() => {
        this.models = null;
        this.loadedModels = null;
      });
    }
    return this.models;
  }

  private async process(samples: Float32Array, epoch: number): Promise<void> {
    const loaded = await this.load();
    const { vad } = loaded;
    const TensorCtor =
      loaded.TensorCtor ?? (await import("@huggingface/transformers")).Tensor;
    if (epoch !== this.epoch) return; // the microphone was switched off meanwhile
    this.vadState ??= new TensorCtor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    this.sampleRateTensor ??= new TensorCtor(
      "int64",
      BigInt64Array.from([BigInt(SAMPLE_RATE)]),
      [],
    );
    const joined = new Float32Array(this.leftover.length + samples.length);
    joined.set(this.leftover);
    joined.set(samples, this.leftover.length);

    const pool = this.resolveOnnxPool();
    let offset = 0;
    for (; offset + FRAME <= joined.length; offset += FRAME) {
      let frame: Float32Array = joined.slice(offset, offset + FRAME);
      if (this.guarded && this.options.aec && this.options.getRefFrame) {
        const ref = this.options.getRefFrame(frame.length);
        if (ref && ref.length > 0) {
          frame = this.options.aec.process(frame, ref);
        }
      }
      const vadState = this.vadState;
      const sampleRateTensor = this.sampleRateTensor;
      const runVad = () =>
        vad({
          input: new TensorCtor("float32", frame, [1, FRAME]),
          sr: sampleRateTensor,
          state: vadState,
        });
      const result: { output: Tensor; stateN: Tensor } = pool
        ? await pool.withLease("voice:vad", runVad)
        : await runVad();
      if (epoch !== this.epoch) return;
      this.vadState = result.stateN;
      await this.onFrame(frame, Number(result.output.data[0]), epoch);
      if (epoch !== this.epoch) return;
    }
    this.leftover = joined.slice(offset);
  }

  /** Evaluates one 32ms (512-sample) frame with an externally provided VAD probability (useful in tests/custom VADs). */
  async evaluateScoredFrame(frame: Float32Array, speechProbability: number): Promise<void> {
    let effective = frame;
    let refFrame: Float32Array | null = null;
    if (this.guarded && this.options.getRefFrame) {
      refFrame = this.options.getRefFrame(frame.length);
      if (this.options.aec && refFrame && refFrame.length > 0) {
        effective = this.options.aec.process(frame, refFrame);
      }
    }
    if (this.guarded && this.options.selfEcho && refFrame && refFrame.length > 0) {
      const echo = this.options.selfEcho.evaluateAcousticEcho(frame, refFrame);
      if (echo.isSelfEcho) return;
    }
    await this.onFrame(effective, speechProbability, this.epoch);
  }

  private async onFrame(
    frame: Float32Array,
    speechProbability: number,
    epoch: number,
  ): Promise<void> {
    const startAt = this.guarded ? 0.85 : 0.5;
    const stayAbove = this.guarded ? 0.6 : 0.35;

    if (this.guarded && this.options.bargeIn?.speaking) {
      const residualRms = computeRms(frame);
      const bargeEvent = this.options.bargeIn.processFrame({
        speechProbability,
        residualRms,
      });
      if (bargeEvent !== null) {
        if (!this.recording) {
          this.recording = true;
          this.speechStartedAt = Date.now();
          this.utterance = [...this.preRoll, frame];
          this.preRoll = [];
          this.speechMs = FRAME_MS;
          this.silenceMs = 0;
          this.options.streamingAsrGate?.reset();
        } else {
          this.utterance.push(frame);
          this.speechMs += FRAME_MS;
          this.silenceMs = 0;
        }
        if (this.options.streamingAsrGate) {
          await this.options.streamingAsrGate.pushFrame(frame, speechProbability);
        }
        this.announcedStart = true;
        this.options.onState("hearing");
        this.options.onBargeIn?.(bargeEvent);
        this.options.onSpeechStart();
        return;
      }
    }

    if (!this.recording) {
      if (speechProbability < startAt) {
        const frameEnergy = computeRms(frame);
        this.noiseFloorRms = Math.max(
          0.0005,
          Math.min(0.08, this.noiseFloorRms * 0.92 + frameEnergy * 0.08),
        );
      }
      this.preRoll.push(frame);
      if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();
      if (speechProbability < startAt) return;
      this.recording = true;
      this.speechStartedAt = Date.now();
      this.utterance = [...this.preRoll];
      this.preRoll = [];
      this.speechMs = FRAME_MS;
      this.silenceMs = 0;
      this.announcedStart = false;
      return;
    }

    this.utterance.push(frame);
    if (this.options.streamingAsrGate) {
      await this.options.streamingAsrGate.pushFrame(frame, speechProbability);
    }
    if (speechProbability >= stayAbove) {
      this.speechMs += FRAME_MS;
      this.silenceMs = 0;
      this.holdNodEmittedForUtterance = false;
      // Only once it is clearly speech, not a click or a cough, does it count as talking.
      if (!this.announcedStart && this.speechMs >= (this.guarded ? 480 : MIN_SPEECH_MS)) {
        this.announcedStart = true;
        this.options.onState("hearing");
        this.options.onSpeechStart();
      }
    } else {
      this.silenceMs += FRAME_MS;
    }

    // The time now minus the trailing silence so far: when his speech actually ended. Taken before
    // the endpoint detector runs, so its load or inference time is not counted as silence.
    const speechEndAt = Date.now() - this.silenceMs;
    const speechStartAt = this.speechStartedAt;
    const tooLong = this.utterance.length * FRAME_MS >= MAX_UTTERANCE_MS;
    if (!tooLong) {
      const detector = this.options.endpointDetector;
      if (detector && this.announcedStart) {
        if (this.silenceMs < detector.pauseTriggerMs) return;
        const maxTailFrames = Math.ceil(SMART_TURN_V3_MAX_AUDIO_MS / FRAME_MS);
        const startFrame = Math.max(0, this.utterance.length - maxTailFrames);
        const tailCount = this.utterance.length - startFrame;
        const tailAudio = new Float32Array(tailCount * FRAME);
        for (let i = 0; i < tailCount; i += 1) {
          const chunk = this.utterance[startFrame + i];
          if (chunk) tailAudio.set(chunk, i * FRAME);
        }
        const decision = await detector.evaluate({
          audio16k: tailAudio,
          silenceMs: this.silenceMs,
          speechMs: this.speechMs,
          partialText: this.options.streamingAsrGate?.latestText,
          sampleRate: SAMPLE_RATE,
        });
        if (epoch !== this.epoch) return;
        if (
          decision.decision === "hold-hesitation" &&
          detector.holdNodEnabled &&
          this.silenceMs > detector.holdNodTriggerMs &&
          !this.holdNodEmittedForUtterance
        ) {
          this.holdNodEmittedForUtterance = true;
          this.options.onHoldHesitation?.({
            silenceMs: this.silenceMs,
            speechMs: this.speechMs,
            completenessProbability: decision.completenessProbability,
            source: decision.source,
            cue: createHoldBackchannelNodCue(),
            atMs: Date.now(),
          });
        }
        if (decision.decision !== "commit") return;
      } else if (this.silenceMs < END_SILENCE_MS) {
        return;
      }
    }

    const frames = this.utterance;
    const wasSpeech = this.announcedStart;
    this.recording = false;
    this.speechStartedAt = 0;
    this.utterance = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.announcedStart = false;
    this.holdNodEmittedForUtterance = false;
    if (!wasSpeech) {
      this.options.streamingAsrGate?.reset();
      this.options.onEndedWithoutWords?.();
      return;
    }

    this.options.onState("transcribing");
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((part, index) => audio.set(part, index * FRAME));
    let text = "";
    let sttMs = 0;
    this.transcribing += 1;
    try {
      if (this.options.onUtteranceAudio && (await this.options.onUtteranceAudio(audio))) {
        this.options.streamingAsrGate?.reset();
        return;
      }
      const sttStart = Date.now();
      if (this.options.multilingualAsrClient) {
        this.options.streamingAsrGate?.reset();
        const asrResult = await this.options.multilingualAsrClient.transcribePcm(audio, SAMPLE_RATE);
        sttMs = Date.now() - sttStart;
        text = asrResult.text.trim();
      } else {
        if (this.options.streamingAsrGate && this.options.language === null) {
          const flushed = await this.options.streamingAsrGate.flush();
          if (flushed && hasRecognizedSpeechText(flushed.text)) {
            text = flushed.text.trim();
            sttMs = Date.now() - sttStart;
          }
        }
        if (!text) {
          const { transcribe } = await this.load();
          const { language } = this.options;
          const pool = this.resolveOnnxPool();
          const sttId = this.sttPoolSessionId();
          const runStt = () =>
            language === null ? transcribe(audio) : transcribe(audio, { language, task: "transcribe" });
          // Naming the language stops the recogniser guessing, which it does badly on short phrases.
          const result = pool ? await pool.withLease(sttId, runStt) : await runStt();
          sttMs = Date.now() - sttStart;
          text = (Array.isArray(result) ? (result[0]?.text ?? "") : result.text).trim();
        }
      }
    } finally {
      this.transcribing -= 1;
      // Whatever happened, she is listening again; the window must not stay on "working it out".
      if (epoch === this.epoch) this.options.onState("listening");
    }
    if (epoch !== this.epoch) return;
    // Recognisers label silence and noise with bracketed tags; those are not words.
    // Permit 1-char CJK utterances alongside 2+ alphanumeric words so short CJK wake names never drop.
    if (hasRecognizedSpeechText(text)) {
      let speaker: HouseholdProfile | null | undefined;
      let speakerAttribution: RoomSpeakerAttribution | undefined;
      let speakerCosine: number | undefined;
      if (this.options.household?.enabled) {
        const attributed = await this.options.household.attributeRoomAudio(
          this.options.roomId ?? "desktop-local",
          audio,
          SAMPLE_RATE,
        );
        speaker = attributed.profile;
        speakerAttribution = attributed.attribution;
        speakerCosine = attributed.attribution.confidence;
      }
      const audioStats: ListenerUtteranceAudioStats = {
        signalRms: computeRms(audio),
        noiseFloorRms: this.noiseFloorRms,
        ...(speakerCosine !== undefined ? { speakerCosine } : {}),
        ...(speakerAttribution ? { speakerAttribution } : {}),
      };
      this.options.onUtterance(text, sttMs, speaker, audioStats, { speechStartAt, speechEndAt });
    } else {
      this.options.onEndedWithoutWords?.();
    }
  }
}
