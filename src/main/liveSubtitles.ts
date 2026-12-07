import { AutoModel, env, Tensor } from "@huggingface/transformers";
import {
  HELPER_MODELS,
  helperModelsMissing,
  isHelperModelNotDownloaded,
  NEVER_DOWNLOAD,
  type MayDownloadHelper,
} from "../core/helperModels.ts";
import { ShipEars, SILENCE_LEVEL, type EarsSpawn } from "../core/shipEars.ts";
import type { ClipProcessOptions, ClipProcessResult } from "../core/transcriber.ts";
import { loadFromVerifiedHub } from "../core/verifiedHub.ts";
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
}

interface SileroVadModel {
  (inputs: Record<string, Tensor>): Promise<{ output: Tensor; stateN: Tensor }>;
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

/**
 * Lazily loads the verified pinned Silero VAD ONNX model when available on disk (or allowed),
 * falling back cleanly to energy-based VAD without ever initiating an unapproved download.
 * Keeps independent recurrent states for the speaker (`remote`/`media`) and `local` mic tracks.
 */
class AdaptiveSubtitleVad implements SubtitleVadScorer {
  private readonly cacheDir: string;
  private readonly mayDownload: MayDownloadHelper;
  private modelPromise: Promise<SileroVadModel | null> | null = null;
  private readonly srTensor = new Tensor(
    "int64",
    BigInt64Array.from([BigInt(SUBTITLE_SAMPLE_RATE)]),
    [],
  );
  private speakerState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
  private localState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);

  constructor(cacheDir: string, mayDownload: MayDownloadHelper) {
    this.cacheDir = cacheDir;
    this.mayDownload = mayDownload;
  }

  reset(track?: "speaker" | "local"): void {
    if (!track || track === "speaker") {
      this.speakerState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    }
    if (!track || track === "local") {
      this.localState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    }
  }

  async scoreFrame(frame: Float32Array, track: "speaker" | "local"): Promise<number> {
    if (frame.length !== SUBTITLE_VAD_FRAME) {
      return estimateEnergySpeechProbability(frame);
    }
    // Pure digital silence bypasses ONNX inference completely for near-zero idle CPU.
    const rms = computeSamplesRms(frame);
    if (rms < SILENCE_LEVEL * 0.85) return 0;

    const model = await this.loadModel();
    if (!model) {
      return estimateEnergySpeechProbability(frame);
    }
    try {
      const prevState = track === "local" ? this.localState : this.speakerState;
      const result = await model({
        input: new Tensor("float32", frame, [1, SUBTITLE_VAD_FRAME]),
        sr: this.srTensor,
        state: prevState,
      });
      if (track === "local") this.localState = result.stateN;
      else this.speakerState = result.stateN;
      const prob = Number(result.output.data[0]);
      return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
    } catch {
      return estimateEnergySpeechProbability(frame);
    }
  }

  private loadModel(): Promise<SileroVadModel | null> {
    if (this.modelPromise) return this.modelPromise;
    const vadRepo = HELPER_MODELS.vad.repo;
    const missing = helperModelsMissing(["vad"], this.cacheDir, this.mayDownload);
    if (missing.length > 0) {
      this.modelPromise = Promise.resolve(null);
      return this.modelPromise;
    }
    this.modelPromise = loadFromVerifiedHub(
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
    ).catch(() => null);
    return this.modelPromise;
  }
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
  /** Optional platform check override for spawning local mic `parec` in Calls mode. */
  platform?: NodeJS.Platform;
  /** Optional custom `ShipEars` spawn for deterministic local mic capture tests. */
  spawnLocalMic?: EarsSpawn;
  /** Optional custom VAD scorer for deterministic tests. */
  vad?: SubtitleVadScorer;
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
      new AdaptiveSubtitleVad(options.modelsCacheDir, options.mayDownload ?? NEVER_DOWNLOAD);
  }

  get overlayBackend(): LiveSubtitlesOverlayBackend {
    return this.options.overlay.backend;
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
      this.finalQueue.length = 0;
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
    await this.options.overlay.dispose().catch(() => undefined);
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
    // Drop any queued local decode jobs immediately on mute/disable.
    for (let i = this.finalQueue.length - 1; i >= 0; i -= 1) {
      if (this.finalQueue[i]?.speaker === "local") {
        this.finalQueue.splice(i, 1);
      }
    }
    if (this.latestPartialJob?.speaker === "local") {
      this.latestPartialJob = null;
    }
  }

  private stopAllAndWipe(
    nextState: LiveSubtitlesState,
    pauseReason: LiveSubtitlesPauseReason,
    errorDetail?: string,
  ): void {
    this.epoch += 1;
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

    this.finalQueue.length = 0;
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
    switch (job.mode) {
      case "ja-en":
        return {
          task: "translate",
          language: "ja",
          includeOriginal: isFinal && job.dualLine,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
      case "auto-en":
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
        return {
          task: job.callsTranslateToEnglish ? "translate" : "transcribe",
          language: "auto",
          includeOriginal: isFinal && job.callsTranslateToEnglish && job.dualLine,
          noRepeatNgramSize: 4,
          maxNewTokens: 128,
        };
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

      this.whisperReady = true;
      this.whisperModelMissing = false;
      this.lastLatencyMs = result.latencyMs;
      this.lastLanguage = result.language;
      this.totalChunksProcessed += 1;

      const applied = this.captions.apply({
        speaker: job.speaker,
        text: result.text,
        originalText: result.originalText,
        language: result.language,
        translated: result.translated,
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
