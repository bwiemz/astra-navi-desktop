import type * as TransformersModule from "@huggingface/transformers";
import type { Tensor as TransformersTensor } from "@huggingface/transformers";
import {
  HELPER_MODELS,
  helperModelsMissing,
  isHelperModelNotDownloaded,
  NEVER_DOWNLOAD,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type ResourceGovernor,
} from "../core/resourceGovernor.ts";
import { ShipEars, SILENCE_LEVEL, type EarsSpawn } from "../core/shipEars.ts";
import type { ClipProcessOptions, ClipProcessResult } from "../core/transcriber.ts";
import { loadFromVerifiedHub } from "../core/verifiedHub.ts";

export const ONNX_POOL_SUBTITLES_VAD_ID = "liveSubtitles:vad";
/** Conservative CPU RAM footprint estimate for Silero VAD fp32 ONNX session. */
export const ESTIMATED_SUBTITLES_VAD_RAM_BYTES = 48 * MIB;

let transformersPromise: Promise<typeof TransformersModule> | null = null;

function loadTransformers(): Promise<typeof TransformersModule> {
  transformersPromise ??= import("@huggingface/transformers").catch((error: unknown) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}
import {
  computeSamplesRms,
  DEFAULT_LIVE_SUBTITLES_CONFIG,
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
  formatLiveSubtitlesStatusDetail,
  resolveLiveSubtitlesPauseReason,
  SUBTITLE_SAMPLE_RATE,
  SUBTITLE_VAD_FRAME,
  SubtitleCaptionBuffer,
  UtteranceChunker,
  type LiveSubtitlesConfig,
  type LiveSubtitlesMode,
  type LiveSubtitlesOverlayBackend,
  type LiveSubtitlesOverlayPayload,
  type LiveSubtitlesPauseReason,
  type LiveSubtitlesSpeaker,
  type LiveSubtitlesState,
  type LiveSubtitlesStatus,
  type LiveSubtitlesTelemetry,
  type UtteranceChunkEvent,
} from "../shared/liveSubtitles.ts";
import type { SubtitlesOverlayTarget } from "./subtitlesOverlay.ts";

export interface SubtitleTranscriberLike {
  modelMissing(): boolean;
  isLoaded(): boolean;
  warm(): Promise<void>;
  process(samples: Float32Array, options?: ClipProcessOptions): Promise<ClipProcessResult>;
}

export interface SubtitleVadScorer {
  scoreFrame(frame: Float32Array, track: "speaker" | "local"): Promise<number>;
  reset(track?: "speaker" | "local"): void;
  dispose?(): Promise<void>;
}

interface SileroVadModel {
  (inputs: Record<string, TransformersTensor>): Promise<{
    output: TransformersTensor;
    stateN: TransformersTensor;
  }>;
  dispose?: () => Promise<void> | void;
}

/**
 * Fallback energy-based voice probability estimator used when Silero VAD is neither on disk
 * nor permitted to download (never downloads unasked).
 */
export function estimateEnergySpeechProbability(frame: Float32Array): number {
  const rms = computeSamplesRms(frame);
  if (rms < SILENCE_LEVEL) return 0;
  if (rms >= 0.025) return 0.9;
  if (rms >= 0.012) return 0.65;
  if (rms >= 0.006) return 0.42;
  return 0.15;
}

interface LoadedSubtitleVad {
  model: SileroVadModel;
  TensorCtor: (typeof TransformersModule)["Tensor"];
}

/**
 * Lazily loads the verified pinned Silero VAD ONNX model when available on disk (or allowed),
 * falling back cleanly to energy-based VAD without ever initiating an unapproved download.
 * Keeps independent recurrent states for the speaker (`remote`/`media`) and `local` mic tracks
 * and registers cleanly in `ResourceGovernor.onnxPool` without eager `@huggingface/transformers` import.
 */
export class AdaptiveSubtitleVad implements SubtitleVadScorer {
  private readonly cacheDir: string;
  private readonly mayDownload: MayDownloadHelper;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly customLoader?: () => Promise<LoadedSubtitleVad | null>;
  private modelPromise: Promise<LoadedSubtitleVad | null> | null = null;
  private srTensor: TransformersTensor | null = null;
  private speakerState: TransformersTensor | null = null;
  private localState: TransformersTensor | null = null;

  constructor(
    cacheDir: string,
    mayDownload: MayDownloadHelper,
    options?: {
      resourceGovernor?: ResourceGovernor;
      loader?: () => Promise<LoadedSubtitleVad | null>;
    },
  ) {
    this.cacheDir = cacheDir;
    this.mayDownload = mayDownload;
    this.resourceGovernor = options?.resourceGovernor;
    this.customLoader = options?.loader;
  }

  reset(track?: "speaker" | "local"): void {
    if (!track || track === "speaker") {
      this.speakerState = null;
    }
    if (!track || track === "local") {
      this.localState = null;
    }
  }

  async dispose(): Promise<void> {
    const pending = this.modelPromise;
    this.modelPromise = null;
    this.srTensor = null;
    this.speakerState = null;
    this.localState = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_SUBTITLES_VAD_ID);
    if (pending) {
      await pending
        .then((loaded) => loaded?.model.dispose?.())
        .catch(() => undefined);
    }
  }

  async scoreFrame(frame: Float32Array, track: "speaker" | "local"): Promise<number> {
    if (frame.length !== SUBTITLE_VAD_FRAME) {
      return estimateEnergySpeechProbability(frame);
    }
    // Pure digital silence bypasses ONNX inference completely for near-zero idle CPU.
    const rms = computeSamplesRms(frame);
    if (rms < SILENCE_LEVEL * 0.85) return 0;

    const loaded = await this.loadModel();
    if (!loaded) {
      return estimateEnergySpeechProbability(frame);
    }
    const leased = this.resourceGovernor?.onnxPool.acquire(ONNX_POOL_SUBTITLES_VAD_ID) ?? false;
    try {
      const { model, TensorCtor } = loaded;
      this.srTensor ??= new TensorCtor(
        "int64",
        BigInt64Array.from([BigInt(SUBTITLE_SAMPLE_RATE)]),
        [],
      );
      const prevState =
        track === "local"
          ? (this.localState ??= new TensorCtor("float32", new Float32Array(2 * 128), [2, 1, 128]))
          : (this.speakerState ??= new TensorCtor("float32", new Float32Array(2 * 128), [
              2,
              1,
              128,
            ]));
      const result = await model({
        input: new TensorCtor("float32", frame, [1, SUBTITLE_VAD_FRAME]),
        sr: this.srTensor,
        state: prevState,
      });
      if (track === "local") this.localState = result.stateN;
      else this.speakerState = result.stateN;
      const prob = Number(result.output.data[0]);
      return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
    } catch {
      return estimateEnergySpeechProbability(frame);
    } finally {
      if (leased) this.resourceGovernor?.onnxPool.release(ONNX_POOL_SUBTITLES_VAD_ID);
    }
  }

  private loadModel(): Promise<LoadedSubtitleVad | null> {
    if (this.modelPromise) return this.modelPromise;
    const vadRepo = HELPER_MODELS.vad.repo;
    if (!this.customLoader) {
      const missing = helperModelsMissing(["vad"], this.cacheDir, this.mayDownload);
      if (missing.length > 0) {
        this.modelPromise = Promise.resolve(null);
        return this.modelPromise;
      }
    }
    const loading = (async (): Promise<LoadedSubtitleVad | null> => {
      await this.resourceGovernor?.onnxPool.prepareAllocation({
        id: ONNX_POOL_SUBTITLES_VAD_ID,
        label: "LiveSubtitles Silero VAD",
        estimatedRamBytes: ESTIMATED_SUBTITLES_VAD_RAM_BYTES,
      });
      if (this.customLoader) {
        const custom = await this.customLoader();
        if (custom) {
          this.resourceGovernor?.onnxPool.register({
            id: ONNX_POOL_SUBTITLES_VAD_ID,
            label: "LiveSubtitles Silero VAD",
            owner: "liveSubtitles",
            executionProvider: "cpu",
            estimatedRamBytes: ESTIMATED_SUBTITLES_VAD_RAM_BYTES,
            estimatedVramBytes: 0,
            idleEvictMs: DEFAULT_ONNX_IDLE_EVICT_MS,
            priority: 25,
            dispose: () => this.dispose(),
          });
        }
        return custom;
      }
      const { AutoModel, env, Tensor } = await loadTransformers();
      const model = await loadFromVerifiedHub(
        env,
        {
          repos: [vadRepo],
          cacheDir: this.cacheDir,
          mayDownload: this.mayDownload("vad"),
        },
        async () =>
          (await AutoModel.from_pretrained(vadRepo, {
            config: { model_type: "custom" } as never,
            dtype: "fp32",
          })) as unknown as SileroVadModel,
      );
      this.resourceGovernor?.onnxPool.register({
        id: ONNX_POOL_SUBTITLES_VAD_ID,
        label: "LiveSubtitles Silero VAD",
        owner: "liveSubtitles",
        executionProvider: "cpu",
        estimatedRamBytes: ESTIMATED_SUBTITLES_VAD_RAM_BYTES,
        estimatedVramBytes: 0,
        idleEvictMs: DEFAULT_ONNX_IDLE_EVICT_MS,
        priority: 25,
        dispose: () => this.dispose(),
      });
      return { model, TensorCtor: Tensor };
    })().catch(() => null);
    this.modelPromise = loading;
    return loading;
  }
}

export type SubtitleTranslationBackend = "cpu-nmt" | "glossary" | "idle-llm" | "custom";

export interface SubtitleTranslateLineRequest {
  text: string;
  sourceLanguage: string | null;
  targetLanguage: string;
  speaker: LiveSubtitlesSpeaker;
  mode: LiveSubtitlesMode;
  isFinal: boolean;
  signal?: AbortSignal;
}

export interface SubtitleTranslateLineResult {
  translatedText: string;
  backend: SubtitleTranslationBackend;
  /** GPU VRAM bytes consumed by this translation pass (0 for CPU/glossary NMT). */
  vramBytes?: number;
}

/**
 * Pluggable non-contending dual-line translator (`V-6b`).
 * Prefer a tiny 0-VRAM CPU/glossary NMT pass or an idle-only local LLM strictly gated on
 * `!isBrainTurnActive()` so live subtitles never contend with `LocalEngine` chat turns.
 */
export type SubtitleLineTranslator = (
  request: SubtitleTranslateLineRequest,
) =>
  | Promise<SubtitleTranslateLineResult | string | null>
  | SubtitleTranslateLineResult
  | string
  | null;

export interface NonContendingSubtitleTranslatorOptions {
  /** Preferred 0-VRAM CPU NMT pass (e.g. ONNX Marian/NLLB/CTranslate2 on CPU). */
  cpuNmt?: (
    request: SubtitleTranslateLineRequest,
  ) => Promise<string | null> | string | null;
  /** Optional custom 0-VRAM phrase glossary merged over the built-in gaming/stream glossary. */
  glossary?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Include built-in 0-VRAM JA→EN gaming/stream phrase glossary (default true). */
  useBuiltInGlossary?: boolean;
  /**
   * Optional idle-only local LLM translator fallback. Strictly skipped whenever
   * `isBrainTurnActive()` or `isLocalLlmBusy()` returns true so `LocalEngine` turns never stall.
   */
  idleLlmTranslate?: (
    request: SubtitleTranslateLineRequest,
  ) => Promise<string | null> | string | null;
  /** Live predicate returning true while `LocalEngine` / `Brain` is executing a chat turn. */
  isBrainTurnActive?: () => boolean;
  /** Optional live guard returning true when GPU/local LLM is busy (e.g. fullscreen game). */
  isLocalLlmBusy?: () => boolean;
  /** Callback notified when an idle-LLM pass is skipped to avoid contending with `LocalEngine`. */
  onContentionSkipped?: () => void;
}

export interface SubtitleTranslationStats {
  translatedLinesCount: number;
  skippedContendingCount: number;
  lastTranslationBackend: SubtitleTranslationBackend | null;
}

/** Lightweight 0-VRAM built-in Japanese→English callout/dialogue glossary (strictly in RAM). */
export const DEFAULT_JA_EN_SUBTITLE_GLOSSARY: Readonly<Record<string, string>> = {
  おはよう: "Good morning",
  おはようございます: "Good morning",
  こんにちは: "Hello",
  こんばんは: "Good evening",
  お疲れ様: "Good work",
  お疲れ様です: "Good work today",
  お疲れ様でした: "Great job today",
  ありがとう: "Thank you",
  ありがとうございます: "Thank you very much",
  ごめんなさい: "I'm sorry",
  すみません: "Excuse me",
  ちょっと待って: "Wait a second",
  待って: "Wait",
  気をつけて: "Be careful",
  危ない: "Watch out!",
  大丈夫: "It's okay",
  大丈夫ですか: "Are you okay?",
  分かりました: "Understood",
  わかった: "Got it",
  了解: "Roger that",
  ナイス: "Nice!",
  ナイスファイト: "Nice fight!",
  ナイスショット: "Nice shot!",
  やった: "We did it!",
  やばい: "Uh oh!",
  助けて: "Help me!",
  回復して: "Heal me!",
  後ろ: "Behind you!",
  左: "Left!",
  右: "Right!",
  行くぞ: "Let's go!",
  行きましょう: "Let's go!",
  準備完了: "Ready!",
  マッチングしました: "Match found!",
};

function normalizeGlossaryKey(raw: string): string {
  return raw
    .trim()
    .replace(/(?<![。、！？!?.,\s])[。、！？!?.,\s]+$/u, "")
    .replace(/^[「『"']|[」』"']$/gu, "")
    .trim();
}

/** Creates a 0-VRAM CPU glossary translator strictly in RAM (never blocks or allocates GPU VRAM). */
export function createDefaultCpuGlossaryTranslator(
  customGlossary?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  useBuiltIn = true,
): (request: SubtitleTranslateLineRequest) => SubtitleTranslateLineResult | null {
  const dict = new Map<string, string>();
  if (useBuiltIn) {
    for (const [k, v] of Object.entries(DEFAULT_JA_EN_SUBTITLE_GLOSSARY)) {
      dict.set(normalizeGlossaryKey(k), v);
    }
  }
  if (customGlossary) {
    const entries =
      customGlossary instanceof Map
        ? [...customGlossary.entries()]
        : Object.entries(customGlossary);
    for (const [k, v] of entries) {
      const nk = normalizeGlossaryKey(k);
      const nv = v.trim();
      if (nk && nv) dict.set(nk, nv);
    }
  }
  return (request) => {
    if (request.targetLanguage.toLowerCase() !== "en") return null;
    const key = normalizeGlossaryKey(request.text);
    if (!key) return null;
    const hit = dict.get(key);
    if (!hit) return null;
    return { translatedText: hit, backend: "glossary", vramBytes: 0 };
  };
}

/**
 * Builds a tiered `V-6b` non-contending dual-line translator:
 * 1. Preferred 0-VRAM `cpuNmt` pass (works even during active conversation turns).
 * 2. 0-VRAM CPU/glossary lookup (instant, 0 GPU VRAM).
 * 3. Idle-only local LLM pass strictly gated on `!isBrainTurnActive() && !isLocalLlmBusy()`
 *    and `request.isFinal === true` — NEVER contending with active `LocalEngine` chat turns.
 */
export function createNonContendingSubtitleTranslator(
  options: NonContendingSubtitleTranslatorOptions,
): SubtitleLineTranslator {
  const glossaryFn =
    options.useBuiltInGlossary !== false || options.glossary !== undefined
      ? createDefaultCpuGlossaryTranslator(options.glossary, options.useBuiltInGlossary !== false)
      : null;

  return async (request): Promise<SubtitleTranslateLineResult | null> => {
    if (request.signal?.aborted) return null;
    const trimmed = request.text.trim();
    if (!trimmed) return null;

    // 1. Preferred 0-VRAM CPU NMT pass (never contends with LocalEngine GPU/session).
    if (options.cpuNmt) {
      const cpuOut = await options.cpuNmt(request);
      if (request.signal?.aborted) return null;
      const clean = typeof cpuOut === "string" ? cpuOut.trim() : "";
      if (clean) {
        return { translatedText: clean, backend: "cpu-nmt", vramBytes: 0 };
      }
    }

    // 2. 0-VRAM in-RAM glossary pass.
    if (glossaryFn) {
      const hit = glossaryFn(request);
      if (hit) return hit;
    }

    // 3. Idle-only local LLM pass: strictly gated on `!isBrainTurnActive()` & final captions only.
    if (options.idleLlmTranslate && request.isFinal) {
      if (options.isBrainTurnActive?.() === true || options.isLocalLlmBusy?.() === true) {
        options.onContentionSkipped?.();
        return null;
      }
      const llmOut = await options.idleLlmTranslate(request);
      if (request.signal?.aborted) return null;
      const clean = typeof llmOut === "string" ? llmOut.trim() : "";
      if (clean) {
        return { translatedText: clean, backend: "idle-llm" };
      }
    }

    return null;
  };
}

export interface LiveSubtitlesGateState {
  config: LiveSubtitlesConfig;
  handsOff: boolean;
  screenLocked: boolean;
}

export interface LiveSubtitlesControllerOptions {
  /** Cache directory for Whisper/Silero helper models (`<models>/speech`). */
  modelsCacheDir: string;
  /** Helper model download consent predicate (`helperModels.<key>`). */
  mayDownload?: MayDownloadHelper;
  /** Acquires or releases the shared `ShipEars` RAM loopback ring buffer from `Reach`. */
  acquireSpeakerEars(on: boolean): ShipEars | null;
  /** Returns the shared multilingual Whisper transcriber (`ClipTranscriber`). */
  getTranscriber(): SubtitleTranscriberLike | null;
  /** Dedicated click-through overlay window controller. */
  overlay: SubtitlesOverlayTarget;
  /** Optional pluggable non-contending dual-line translator (`V-6b`). */
  translateLine?: SubtitleLineTranslator;
  /** Live predicate returning true while `Brain`/`LocalEngine` is executing a conversation turn. */
  isBrainTurnActive?: () => boolean;
  /**
   * Set true if the provided `translateLine` uses `LocalEngine` directly so the controller skips
   * calling it whenever `isBrainTurnActive()` is true (default false for 0-VRAM CPU/glossary NMT).
   */
  translationContendsWithBrain?: boolean;
  /**
   * When true and `translateLine` is configured, Whisper runs a single fast `transcribe` pass and
   * `translateLine` produces the English dual-line translation (falling back cleanly to source).
   */
  preferExternalDualLineTranslation?: boolean;
  /** Optional platform check override for spawning local mic `parec` in Calls mode. */
  platform?: NodeJS.Platform;
  /** Optional custom `ShipEars` spawn for deterministic local mic capture tests. */
  spawnLocalMic?: EarsSpawn;
  /** Optional custom VAD scorer for deterministic tests. */
  vad?: SubtitleVadScorer;
  /** Optional `ResourceGovernor` whose shared `onnxPool` tracks & caps Silero VAD RAM. */
  resourceGovernor?: ResourceGovernor;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Called whenever Settings-facing status changes. */
  onStatusChange?(status: LiveSubtitlesStatus): void;
  /** Called whenever Stage-facing telemetry changes. */
  onTelemetryChange?(telemetry: LiveSubtitlesTelemetry): void;
}

interface PendingDecodeJob {
  epoch: number;
  speaker: LiveSubtitlesSpeaker;
  event: UtteranceChunkEvent;
  mode: LiveSubtitlesMode;
  dualLine: boolean;
  callsTranslateToEnglish: boolean;
}

const MAX_PENDING_FINALS = 3;

function createChunkerForMode(mode: LiveSubtitlesMode): UtteranceChunker {
  if (mode === "calls") {
    return new UtteranceChunker({
      speechStartProb: 0.42,
      speechStayProb: 0.28,
      preRollFrames: 8,
      minSpeechMs: 280,
      endSilenceMs: 420,
      partialIntervalMs: 1400,
      maxSegmentMs: 6500,
      overlapMs: 500,
    });
  }
  return new UtteranceChunker({
    speechStartProb: 0.45,
    speechStayProb: 0.30,
    preRollFrames: 9,
    minSpeechMs: 320,
    endSilenceMs: 550,
    partialIntervalMs: 1800,
    maxSegmentMs: 8000,
    overlapMs: 600,
  });
}

/**
 * Main-process coordinator for **Live Subtitles & Translation** + **Calls Mode**.
 *
 * Invariants:
 * - Default-Off: zero capture streams, zero timers, zero overlay windows, zero model loads while off.
 * - RAM-only: reuses `ShipEars`'s volatile RAM ring buffer and holds all VAD/chunk/caption state
 *   strictly in memory; zero audio or transcripts are ever written to disk.
 * - Fail-closed Calls local mic: local microphone capture runs ONLY when `enabled`, unpaused,
 *   `mode === "calls"`, `includeMicInCalls === true`, and `!micMuted`.
 * - Instant privacy wipe: disabling, Hands-Off, or screen lock stops capture/mic, zeroes PCM
 *   buffers, clears active captions, increments epoch to discard in-flight decodes, and hides
 *   the click-through overlay immediately.
 */
export class LiveSubtitlesController {
  private readonly options: LiveSubtitlesControllerOptions;
  private readonly vad: SubtitleVadScorer;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly captions = new SubtitleCaptionBuffer();

  private config: LiveSubtitlesConfig = { ...DEFAULT_LIVE_SUBTITLES_CONFIG };
  private handsOff = false;
  private screenLocked = false;
  private micMuted = false;
  private disposed = false;

  private epoch = 0;
  private state: LiveSubtitlesState = "off";
  private pauseReason: LiveSubtitlesPauseReason = null;
  private whisperReady = false;
  private whisperModelMissing = false;
  private captureRunning = false;
  private micActive = false;
  private lastLatencyMs: number | null = null;
  private lastLanguage: string | null = null;
  private lastError: string | null = null;

  private captionCount = 0;
  private partialCount = 0;
  private droppedHallucinations = 0;
  private droppedEchoDuplicates = 0;
  private totalChunksProcessed = 0;
  private translatedLinesCount = 0;
  private skippedContendingCount = 0;
  private lastTranslationBackend: SubtitleTranslationBackend | null = null;
  private activeTranslationAbort: AbortController | null = null;
  private activeTranslationSpeaker: LiveSubtitlesSpeaker | null = null;

  private speakerEars: ShipEars | null = null;
  private unsubscribeSpeaker: (() => void) | null = null;
  private localMicEars: ShipEars | null = null;
  private unsubscribeLocalMic: (() => void) | null = null;

  private speakerChunker: UtteranceChunker = createChunkerForMode("ja-en");
  private localChunker: UtteranceChunker = createChunkerForMode("calls");
  private speakerLeftover = new Float32Array(0);
  private localLeftover = new Float32Array(0);

  private speakerVadChain: Promise<void> = Promise.resolve();
  private localVadChain: Promise<void> = Promise.resolve();
  private readonly finalQueue: PendingDecodeJob[] = [];
  private latestPartialJob: PendingDecodeJob | null = null;
  private decoding = false;

  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusKey = "";
  private lastTelemetryKey = "";

  constructor(options: LiveSubtitlesControllerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.vad =
      options.vad ??
      new AdaptiveSubtitleVad(options.modelsCacheDir, options.mayDownload ?? NEVER_DOWNLOAD, {
        resourceGovernor: options.resourceGovernor,
      });
  }

  get overlayBackend(): LiveSubtitlesOverlayBackend {
    return this.options.overlay.backend;
  }

  /** Returns RAM-only V-6b dual-line translator statistics (0 disk persistence). */
  getTranslationStats(): SubtitleTranslationStats {
    return {
      translatedLinesCount: this.translatedLinesCount,
      skippedContendingCount: this.skippedContendingCount,
      lastTranslationBackend: this.lastTranslationBackend,
    };
  }

  get isActive(): boolean {
    return (
      !this.disposed &&
      this.config.enabled &&
      this.pauseReason === null &&
      this.state !== "off" &&
      this.state !== "paused" &&
      this.state !== "model-missing" &&
      this.state !== "unavailable"
    );
  }

  getStatus(): LiveSubtitlesStatus {
    const detail = formatLiveSubtitlesStatusDetail({
      enabled: this.config.enabled,
      state: this.state,
      mode: this.config.mode,
      pauseReason: this.pauseReason,
      whisperReady: this.whisperReady,
      whisperModelMissing: this.whisperModelMissing,
      captureRunning: this.captureRunning,
      includeMicInCalls: this.config.includeMicInCalls,
      micActive: this.micActive,
      micMuted: this.micMuted,
      overlayBackend: this.overlayBackend,
      lastError: this.lastError,
    });
    return {
      enabled: this.config.enabled,
      state: this.state,
      mode: this.config.mode,
      dualLine: this.config.dualLine,
      includeMicInCalls: this.config.includeMicInCalls,
      callsTranslateToEnglish: this.config.callsTranslateToEnglish,
      micActive: this.micActive,
      micMuted: this.micMuted,
      whisperReady: this.whisperReady,
      whisperModelMissing: this.whisperModelMissing,
      captureRunning: this.captureRunning,
      pauseReason: this.pauseReason,
      overlayBackend: this.overlayBackend,
      lastLatencyMs: this.lastLatencyMs,
      detail,
    };
  }

  getTelemetry(): LiveSubtitlesTelemetry {
    const status = this.getStatus();
    return {
      ...status,
      overlayVisible: this.options.overlay.visible,
      overlayRect: this.options.overlay.rect,
      lastLanguage: this.lastLanguage,
      activeCaptions: this.captions.snapshot(this.now()),
      captionCount: this.captionCount,
      partialCount: this.partialCount,
      droppedHallucinations: this.droppedHallucinations,
      droppedEchoDuplicates: this.droppedEchoDuplicates,
      totalChunksProcessed: this.totalChunksProcessed,
      lastError: this.lastError,
    };
  }

  /** Synchronizes runtime config, Hands-Off, and screen-lock gates cleanly. */
  syncGate(gate: LiveSubtitlesGateState): void {
    if (this.disposed) return;
    const prevMode = this.config.mode;
    const prevEnabled = this.config.enabled;
    const prevPause = this.pauseReason;
    this.config = { ...gate.config };
    this.handsOff = gate.handsOff;
    this.screenLocked = gate.screenLocked;

    if (!this.config.enabled) {
      if (prevEnabled || this.captureRunning || this.micActive || this.options.overlay.visible) {
        this.stopAllAndWipe("off", null);
      } else {
        this.state = "off";
        this.pauseReason = null;
        this.whisperModelMissing = false;
        this.lastError = null;
        this.emitUpdates();
      }
      return;
    }

    const pause = resolveLiveSubtitlesPauseReason({
      handsOff: this.handsOff,
      screenLocked: this.screenLocked,
    });
    if (pause !== null) {
      this.stopAllAndWipe("paused", pause);
      return;
    }

    // Mode changed while active -> rebuild chunker cadence and clear stale captions cleanly.
    if (prevMode !== this.config.mode) {
      this.epoch += 1;
      this.activeTranslationAbort?.abort();
      this.activeTranslationAbort = null;
      this.activeTranslationSpeaker = null;
      for (const pending of this.finalQueue) pending.event.samples.fill(0);
      this.finalQueue.length = 0;
      this.latestPartialJob?.event.samples.fill(0);
      this.latestPartialJob = null;
      this.speakerChunker.reset();
      this.localChunker.reset();
      this.speakerChunker = createChunkerForMode(this.config.mode);
      this.localChunker = createChunkerForMode("calls");
      this.vad.reset();
      this.captions.clear();
      this.clearFadeTimer();
    }

    // Check Whisper availability before opening capture/overlay.
    const transcriber = this.options.getTranscriber();
    if (!transcriber) {
      this.stopAllAndWipe("unavailable", null, "Speech transcriber is not initialized yet.");
      return;
    }
    this.whisperModelMissing = transcriber.modelMissing();
    this.whisperReady = transcriber.isLoaded();
    if (this.whisperModelMissing) {
      this.stopAllAndWipe("model-missing", null);
      return;
    }

    const wasPausedOrOff = !prevEnabled || prevPause !== null || !this.captureRunning;
    this.pauseReason = null;
    this.lastError = null;

    // 1. Acquire shared RAM-only speaker loopback capture via ShipEars.
    this.ensureSpeakerCapture();

    // 2. Acquire or release fail-closed Calls local mic track.
    this.syncLocalMicCapture();

    // 3. Ensure click-through overlay window is visible & anchored.
    if (wasPausedOrOff) {
      this.state = this.whisperReady ? "listening" : "starting";
      void this.options.overlay
        .ensureVisible(this.buildOverlayPayload())
        .then(() => this.emitUpdates())
        .catch(() => undefined);

      // Warm Whisper Small asynchronously in RAM (uses on-disk copy without downloading).
      if (!this.whisperReady) {
        const warmEpoch = this.epoch;
        void transcriber
          .warm()
          .then(() => {
            if (this.disposed || warmEpoch !== this.epoch || !this.config.enabled || this.pauseReason !== null) {
              return;
            }
            this.whisperReady = true;
            this.whisperModelMissing = false;
            if (this.state === "starting") this.state = "listening";
            this.pushOverlayAndEmit();
          })
          .catch((error: unknown) => {
            if (this.disposed || warmEpoch !== this.epoch) return;
            if (isHelperModelNotDownloaded(error)) {
              this.whisperModelMissing = true;
              this.stopAllAndWipe("model-missing", null);
              return;
            }
            this.lastError = error instanceof Error ? error.message : String(error);
            this.state = "error";
            this.pushOverlayAndEmit();
          });
      }
    } else {
      if (this.state === "paused" || this.state === "off") {
        this.state = this.whisperReady ? "listening" : "starting";
      }
      this.options.overlay.push(this.buildOverlayPayload());
    }

    this.emitUpdates();
  }

  /** Mutes or unmutes the optional local mic caption track in Calls mode (fail-closed). */
  setMicMuted(muted: boolean): void {
    if (this.disposed || this.micMuted === muted) return;
    this.micMuted = muted;
    this.syncLocalMicCapture();
    this.pushOverlayAndEmit();
  }

  /** Repositions the overlay cleanly on monitor hot-plug / metrics changes. */
  repositionOverlay(): void {
    if (this.disposed) return;
    this.options.overlay.reposition();
    this.emitUpdates();
  }

  /**
   * Feeds 16 kHz mono PCM speaker audio directly into the live VAD/chunker pipeline.
   * Exposed for deterministic tests and direct audio-tap forwarding.
   */
  feedSpeakerSamples(samples: Float32Array): void {
    if (!this.canProcessAudio() || samples.length === 0) return;
    const copy = new Float32Array(samples);
    const epoch = this.epoch;
    this.speakerVadChain = this.speakerVadChain
      .then(() => (epoch === this.epoch ? this.processAudioTrack(copy, "speaker", epoch) : undefined))
      .catch(() => undefined);
  }

  /**
   * Feeds 16 kHz mono PCM local microphone audio strictly in Calls mode when explicitly enabled
   * (`includeMicInCalls: true`) and unmuted. Fails closed in every other state.
   */
  feedLocalMicSamples(samples: Float32Array): void {
    if (!this.shouldCaptureLocalMic() || samples.length === 0) return;
    const copy = new Float32Array(samples);
    const epoch = this.epoch;
    this.localVadChain = this.localVadChain
      .then(() => (epoch === this.epoch ? this.processAudioTrack(copy, "local", epoch) : undefined))
      .catch(() => undefined);
  }

  /** Waits for currently queued VAD + Whisper jobs to settle (useful in deterministic tests). */
  async drainForTests(): Promise<void> {
    await this.speakerVadChain;
    await this.localVadChain;
    while (this.decoding || this.finalQueue.length > 0 || this.latestPartialJob !== null) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAllAndWipe("off", null);
    await Promise.allSettled([
      this.vad.dispose?.() ?? Promise.resolve(),
      this.options.overlay.dispose(),
    ]);
  }

  private canProcessAudio(): boolean {
    return (
      !this.disposed &&
      this.config.enabled &&
      this.pauseReason === null &&
      !this.whisperModelMissing &&
      this.state !== "off" &&
      this.state !== "paused" &&
      this.state !== "unavailable"
    );
  }

  private shouldCaptureLocalMic(): boolean {
    return (
      this.canProcessAudio() &&
      this.config.mode === "calls" &&
      this.config.includeMicInCalls === true &&
      !this.micMuted
    );
  }

  private ensureSpeakerCapture(): void {
    if (this.unsubscribeSpeaker && this.speakerEars?.running) {
      this.captureRunning = true;
      return;
    }
    this.unsubscribeSpeaker?.();
    this.unsubscribeSpeaker = null;
    const ears = this.options.acquireSpeakerEars(true);
    this.speakerEars = ears;
    if (!ears) {
      this.captureRunning = false;
      this.lastError = "PC speaker audio capture is unavailable.";
      return;
    }
    this.captureRunning = ears.running;
    this.unsubscribeSpeaker = ears.onSamples((chunk) => {
      this.captureRunning = true;
      this.feedSpeakerSamples(chunk);
    });
  }

  private syncLocalMicCapture(): void {
    if (!this.shouldCaptureLocalMic()) {
      this.stopLocalMicCapture();
      return;
    }
    if (this.localMicEars?.running) {
      this.micActive = true;
      return;
    }
    // Spawn RAM-only local mic capture on Linux (or injected test spawn).
    if (this.platform !== "linux" && !this.options.spawnLocalMic) {
      // Cross-platform fallback: accepts frames pushed via `feedLocalMicSamples` when mic is open.
      this.micActive = false;
      return;
    }
    const source = process.env["AI_CHAN_CALL_MIC_SOURCE"]?.trim() || "@DEFAULT_SOURCE@";
    const micEars = new ShipEars({
      seconds: 10,
      source,
      ...(this.options.spawnLocalMic ? { spawn: this.options.spawnLocalMic } : {}),
      onProblem: (msg) => {
        if (this.localMicEars !== micEars) return;
        this.micActive = false;
        this.lastError = `Local mic unavailable (${msg}); continuing with remote call audio.`;
        this.emitUpdates();
      },
    });
    this.localMicEars = micEars;
    this.unsubscribeLocalMic = micEars.onSamples((chunk) => {
      this.feedLocalMicSamples(chunk);
    });
    micEars.start();
    this.micActive = micEars.running;
  }

  private stopLocalMicCapture(): void {
    this.unsubscribeLocalMic?.();
    this.unsubscribeLocalMic = null;
    this.localMicEars?.stop();
    this.localMicEars = null;
    this.micActive = false;
    this.localChunker.reset();
    this.localLeftover.fill(0);
    this.localLeftover = new Float32Array(0);
    this.vad.reset("local");
    // Drop any queued local decode jobs immediately on mute/disable and abort any in-flight local translation.
    if (this.activeTranslationSpeaker === "local") {
      this.activeTranslationAbort?.abort();
      this.activeTranslationAbort = null;
      this.activeTranslationSpeaker = null;
    }
    for (let i = this.finalQueue.length - 1; i >= 0; i -= 1) {
      if (this.finalQueue[i]?.speaker === "local") {
        this.finalQueue[i]?.event.samples.fill(0);
        this.finalQueue.splice(i, 1);
      }
    }
    if (this.latestPartialJob?.speaker === "local") {
      this.latestPartialJob.event.samples.fill(0);
      this.latestPartialJob = null;
    }
  }

  private stopAllAndWipe(
    nextState: LiveSubtitlesState,
    pauseReason: LiveSubtitlesPauseReason,
    errorDetail?: string,
  ): void {
    this.epoch += 1;
    this.activeTranslationAbort?.abort();
    this.activeTranslationAbort = null;
    this.activeTranslationSpeaker = null;
    this.state = nextState;
    this.pauseReason = pauseReason;
    if (errorDetail !== undefined) this.lastError = errorDetail;
    else if (nextState === "off" || nextState === "paused") this.lastError = null;

    this.unsubscribeSpeaker?.();
    this.unsubscribeSpeaker = null;
    this.speakerEars = null;
    this.options.acquireSpeakerEars(false);
    this.captureRunning = false;

    this.stopLocalMicCapture();

    this.speakerChunker.reset();
    this.speakerLeftover.fill(0);
    this.speakerLeftover = new Float32Array(0);
    this.vad.reset();

    for (const pending of this.finalQueue) pending.event.samples.fill(0);
    this.finalQueue.length = 0;
    this.latestPartialJob?.event.samples.fill(0);
    this.latestPartialJob = null;
    this.captions.clear();
    this.clearFadeTimer();

    void this.options.overlay
      .hideAndClear()
      .then(() => this.emitUpdates())
      .catch(() => undefined);
    this.emitUpdates();
  }

  private async processAudioTrack(
    samples: Float32Array,
    track: "speaker" | "local",
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.epoch || !this.canProcessAudio()) return;
    if (track === "local" && !this.shouldCaptureLocalMic()) return;

    const leftover = track === "local" ? this.localLeftover : this.speakerLeftover;
    const joined = new Float32Array(leftover.length + samples.length);
    joined.set(leftover, 0);
    joined.set(samples, leftover.length);
    leftover.fill(0);

    const chunker = track === "local" ? this.localChunker : this.speakerChunker;
    let offset = 0;
    for (; offset + SUBTITLE_VAD_FRAME <= joined.length; offset += SUBTITLE_VAD_FRAME) {
      if (epoch !== this.epoch) {
        joined.fill(0);
        return;
      }
      const frame = joined.slice(offset, offset + SUBTITLE_VAD_FRAME);
      const prob = await this.vad.scoreFrame(frame, track);
      if (epoch !== this.epoch) {
        joined.fill(0);
        return;
      }
      const event = chunker.pushScoredFrame(frame, prob);
      if (event) {
        const speaker: LiveSubtitlesSpeaker =
          track === "local" ? "local" : this.config.mode === "calls" ? "remote" : "media";
        this.enqueueDecode({
          epoch,
          speaker,
          event,
          mode: this.config.mode,
          dualLine: this.config.dualLine,
          callsTranslateToEnglish: this.config.callsTranslateToEnglish,
        });
      }
    }

    const tail = joined.slice(offset);
    joined.fill(0);
    if (track === "local") this.localLeftover = tail;
    else this.speakerLeftover = tail;
  }

  private enqueueDecode(job: PendingDecodeJob): void {
    if (job.epoch !== this.epoch || !this.canProcessAudio()) return;
    if (job.event.kind === "partial") {
      // Latest-wins coalescing for interim partials so slow CPUs never build backlog.
      this.latestPartialJob = job;
    } else {
      // Final commit supersedes any stale partial for the same speaker.
      if (this.latestPartialJob?.speaker === job.speaker) {
        this.latestPartialJob = null;
      }
      if (this.finalQueue.length >= MAX_PENDING_FINALS) {
        this.finalQueue.shift();
      }
      this.finalQueue.push(job);
    }
    void this.runDecodeLoop();
  }

  private async runDecodeLoop(): Promise<void> {
    if (this.decoding) return;
    this.decoding = true;
    try {
      while (!this.disposed) {
        const job = this.finalQueue.shift() ?? this.takeLatestPartial();
        if (!job) break;
        if (job.epoch !== this.epoch || !this.canProcessAudio()) {
          job.event.samples.fill(0);
          continue;
        }
        if (job.speaker === "local" && !this.shouldCaptureLocalMic()) {
          job.event.samples.fill(0);
          continue;
        }
        await this.executeDecodeJob(job);
      }
    } finally {
      this.decoding = false;
      if (this.canProcessAudio() && this.state === "translating") {
        this.state = "listening";
        this.pushOverlayAndEmit();
      }
    }
  }

  private takeLatestPartial(): PendingDecodeJob | null {
    const job = this.latestPartialJob;
    this.latestPartialJob = null;
    return job;
  }

  private buildProcessOptions(job: PendingDecodeJob): ClipProcessOptions {
    const isFinal = job.event.kind === "final";
    const externalDualLine =
      this.options.preferExternalDualLineTranslation === true &&
      this.options.translateLine !== undefined;
    switch (job.mode) {
      case "ja-en":
        if (externalDualLine) {
          return {
            task: "transcribe",
            language: "ja",
            includeOriginal: false,
            noRepeatNgramSize: 4,
            maxNewTokens: 128,
          };
        }
        return {
          task: "translate",
          language: "ja",
          includeOriginal: isFinal && job.dualLine,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
      case "auto-en":
        if (externalDualLine) {
          return {
            task: "transcribe",
            language: "auto",
            includeOriginal: false,
            noRepeatNgramSize: 4,
            maxNewTokens: 128,
          };
        }
        return {
          task: "translate",
          language: "auto",
          includeOriginal: isFinal && job.dualLine,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
      case "transcribe":
        return {
          task: "transcribe",
          language: "auto",
          includeOriginal: false,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
      case "calls":
        if (externalDualLine && job.callsTranslateToEnglish) {
          return {
            task: "transcribe",
            language: "auto",
            includeOriginal: false,
            noRepeatNgramSize: 4,
            maxNewTokens: 128,
          };
        }
        return {
          task: job.callsTranslateToEnglish ? "translate" : "transcribe",
          language: "auto",
          includeOriginal: isFinal && job.callsTranslateToEnglish && job.dualLine,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
    }
  }

  private shouldRunLineTranslator(job: PendingDecodeJob, result: ClipProcessResult): boolean {
    if (!this.options.translateLine) return false;
    const wantsTranslation =
      job.mode === "ja-en" ||
      job.mode === "auto-en" ||
      (job.mode === "calls" && job.callsTranslateToEnglish);
    if (!wantsTranslation) return false;
    const lang = (result.language ?? "").trim().toLowerCase();
    if (lang === "en" && result.translated) return false;
    if (this.options.preferExternalDualLineTranslation === true) return true;
    return job.dualLine && (Boolean(result.originalText?.trim()) || !result.translated);
  }

  private async runOptionalLineTranslation(
    job: PendingDecodeJob,
    result: ClipProcessResult,
  ): Promise<{ text: string; originalText: string | null; translated: boolean }> {
    const fallback = {
      text: result.text,
      originalText: result.originalText ?? null,
      translated: result.translated,
    };
    const translator = this.options.translateLine;
    if (!translator || !this.shouldRunLineTranslator(job, result)) {
      return fallback;
    }
    const sourceLine = (result.originalText?.trim() || result.text.trim());
    if (!sourceLine) return fallback;

    // Never contend with an active LocalEngine brain turn when the configured translator uses the brain LLM.
    if (
      this.options.translationContendsWithBrain === true &&
      this.options.isBrainTurnActive?.() === true
    ) {
      this.skippedContendingCount += 1;
      return fallback;
    }

    const abort = new AbortController();
    this.activeTranslationAbort = abort;
    this.activeTranslationSpeaker = job.speaker;
    try {
      const rawOut = await translator({
        text: sourceLine,
        sourceLanguage: result.language ?? (job.mode === "ja-en" ? "ja" : null),
        targetLanguage: "en",
        speaker: job.speaker,
        mode: job.mode,
        isFinal: job.event.kind === "final",
        signal: abort.signal,
      });
      if (abort.signal.aborted || job.epoch !== this.epoch || !this.canProcessAudio()) {
        return fallback;
      }
      if (job.speaker === "local" && !this.shouldCaptureLocalMic()) {
        return fallback;
      }
      if (rawOut === null || rawOut === undefined) {
        return fallback;
      }
      const translatedText =
        typeof rawOut === "string" ? rawOut.trim() : rawOut.translatedText.trim();
      const backend: SubtitleTranslationBackend =
        typeof rawOut === "string" ? "custom" : rawOut.backend;
      if (!translatedText) return fallback;

      this.translatedLinesCount += 1;
      this.lastTranslationBackend = backend;
      return {
        text: translatedText,
        originalText: job.dualLine ? sourceLine : null,
        translated: true,
      };
    } catch {
      // Never drop a caption if optional NMT/idle-LLM translation fails or aborts.
      return fallback;
    } finally {
      if (this.activeTranslationAbort === abort) {
        this.activeTranslationAbort = null;
        this.activeTranslationSpeaker = null;
      }
    }
  }

  private async executeDecodeJob(job: PendingDecodeJob): Promise<void> {
    const transcriber = this.options.getTranscriber();
    if (!transcriber) {
      job.event.samples.fill(0);
      return;
    }
    this.state = "translating";
    this.emitUpdates();

    try {
      const result = await transcriber.process(job.event.samples, this.buildProcessOptions(job));
      if (job.epoch !== this.epoch || !this.canProcessAudio()) return;
      if (job.speaker === "local" && !this.shouldCaptureLocalMic()) return;

      const translatedCaption = await this.runOptionalLineTranslation(job, result);
      if (job.epoch !== this.epoch || !this.canProcessAudio()) return;
      if (job.speaker === "local" && !this.shouldCaptureLocalMic()) return;

      this.whisperReady = true;
      this.whisperModelMissing = false;
      this.lastLatencyMs = result.latencyMs;
      this.lastLanguage = result.language;
      this.totalChunksProcessed += 1;

      const applied = this.captions.apply({
        speaker: job.speaker,
        text: translatedCaption.text,
        originalText: translatedCaption.originalText,
        language: result.language,
        translated: translatedCaption.translated,
        isFinal: job.event.kind === "final",
        nowMs: this.now(),
        fadeMs: Math.round(this.config.fadeSeconds * 1000),
        maxVisible: job.mode === "calls" ? 3 : 2,
        metrics: {
          rms: job.event.rms,
          voicedRatio: job.event.voicedRatio,
          durationMs: job.event.durationMs,
        },
      });

      if (!applied.accepted) {
        if (applied.reason === "hallucination") this.droppedHallucinations += 1;
        else if (applied.reason === "echo-duplicate") this.droppedEchoDuplicates += 1;
        this.emitUpdates();
        return;
      }

      if (job.event.kind === "final") this.captionCount += 1;
      else this.partialCount += 1;

      this.scheduleFadeTimer();
      this.pushOverlayAndEmit();
    } catch (error: unknown) {
      if (job.epoch !== this.epoch) return;
      if (isHelperModelNotDownloaded(error)) {
        this.whisperModelMissing = true;
        this.stopAllAndWipe("model-missing", null);
        return;
      }
      this.lastError = error instanceof Error ? error.message : String(error);
      this.state = "error";
      this.pushOverlayAndEmit();
    } finally {
      // Zero transient PCM copy immediately after Whisper finishes.
      job.event.samples.fill(0);
    }
  }

  private scheduleFadeTimer(): void {
    this.clearFadeTimer();
    const nowMs = this.now();
    const active = this.captions.snapshot(nowMs);
    if (active.length === 0) return;
    let earliest = Infinity;
    for (const item of active) {
      if (item.expiresAtMs < earliest) earliest = item.expiresAtMs;
    }
    const waitMs = Math.max(50, earliest - nowMs + 25);
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null;
      if (this.disposed) return;
      const changed = this.captions.pruneExpired(this.now());
      if (changed) {
        this.pushOverlayAndEmit();
      }
      this.scheduleFadeTimer();
    }, waitMs);
    this.fadeTimer.unref();
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer) {
      clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private buildOverlayPayload(): LiveSubtitlesOverlayPayload {
    const nowMs = this.now();
    return {
      visible: this.canProcessAudio(),
      mode: this.config.mode,
      dualLine: this.config.dualLine,
      state: this.state,
      micMuted: this.micMuted,
      captions: this.captions.snapshot(nowMs),
      updatedAtMs: nowMs,
    };
  }

  private pushOverlayAndEmit(): void {
    this.options.overlay.push(this.buildOverlayPayload());
    this.emitUpdates();
  }

  private emitUpdates(): void {
    const status = this.getStatus();
    const statusKey = JSON.stringify(status);
    if (statusKey !== this.lastStatusKey) {
      this.lastStatusKey = statusKey;
      this.options.onStatusChange?.(status);
    }
    const telemetry = this.getTelemetry();
    const telemetryKey = JSON.stringify(telemetry);
    if (telemetryKey !== this.lastTelemetryKey) {
      this.lastTelemetryKey = telemetryKey;
      this.options.onTelemetryChange?.(telemetry);
    }
  }
}

export { DEFAULT_LIVE_SUBTITLES_OFF_DETAIL, DEFAULT_LIVE_SUBTITLES_TELEMETRY };
