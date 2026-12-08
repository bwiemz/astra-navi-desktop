import { existsSync } from "node:fs";
import { join } from "node:path";
import type * as TransformersModule from "@huggingface/transformers";
import type {
  AudioInputDeviceInfo,
  CallHushingNativeFrame,
  CallHushingSource,
} from "../../shared/nativeVoiceIpc.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type OnnxPoolRegistration,
  type ResourceGovernor,
} from "../resourceGovernor.ts";

/**
 * `VO-6`: Single-Pass CPU NMT Live Subtitles Pipeline & Win/macOS Calls Mic Routing Hook.
 *
 * Security & resource invariants:
 * - Strictly RAM-only, `0` VRAM (`executionProvider: "cpu"`), registered in
 *   `ResourceGovernor.onnxPool` with 5-min idle eviction (`300_000 ms`) and `withLease` scoping.
 * - ZERO top-level static imports of `onnxruntime-node`, `@huggingface/transformers`,
 *   `kokoro-js`, `node-llama-cpp`, or `sharp` — runtime module loads strictly via lazy `await import(...)`.
 * - Single-pass CPU NMT translation (no cascading multi-hop LLM calls) feeding a bounded
 *   streaming sentence display contract (`StreamingSubtitleDisplayFrame`).
 * - Instant pause & in-memory caption wipe on `handsOff` or `screenLocked`.
 * - Cross-platform Calls mic routing hook (`win32` WASAPI / `darwin` CoreAudio / `linux` PipeWire)
 *   with fail-closed `includeMicInCalls: false` default.
 */

export const LIVE_SUBTITLES_NMT_POOL_ID = "liveSubtitles:nmt";
export const LIVE_SUBTITLES_NMT_ESTIMATED_RAM_BYTES = 240 * MIB;

export type NmtLanguagePair = "ja-en" | "zh-en" | "auto-en";

export interface NmtTranslationRequest {
  text: string;
  sourceLang: string;
  targetLang: string;
  signal?: AbortSignal;
}

export interface NmtSessionLike {
  translate(req: NmtTranslationRequest): Promise<string>;
  dispose(): Promise<void> | void;
}

export interface StreamingSubtitleInput {
  utteranceId: string;
  speaker: "media" | "remote" | "local";
  speakerLabel?: string;
  text: string;
  sourceLang: string;
  targetLang?: string;
  isFinal: boolean;
  timestampMs?: number;
}

export interface StreamingSubtitleDisplayFrame {
  utteranceId: string;
  speaker: "media" | "remote" | "local";
  speakerLabel: string;
  sourceLang: string;
  targetLang: string;
  originalText: string;
  translatedText: string;
  translated: boolean;
  isFinal: boolean;
  passCount: 1;
  latencyMs: number;
  updatedAtMs: number;
}

export interface SinglePassLiveSubtitlesNmtOptions {
  /** Local model cache directory for ONNX NMT weights. */
  cacheDir?: string;
  /** Optional explicit local NMT model directory (e.g. Opus-MT / NLLB quantized ONNX). */
  modelDir?: string;
  /** Target display language (default `"en"`). */
  targetLang?: string;
  /** Maximum active sentences retained in the streaming display buffer (default 6). */
  maxDisplaySentences?: number;
  /** Shared `ResourceGovernor` registering NMT in `onnxPool` (`0` VRAM, 5-min idle evict). */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  onnxPoolSessionId?: string;
  estimatedRamBytes?: number;
  idleEvictMs?: number;
  /** Injectable NMT session factory for deterministic tests or custom ONNX/CT2 CPU engines. */
  loadSession?: () => Promise<NmtSessionLike>;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Optional live listener notified on every streaming display frame update. */
  onFrame?: (frame: StreamingSubtitleDisplayFrame, window: readonly StreamingSubtitleDisplayFrame[]) => void;
}

let transformersLazyPromise: Promise<typeof TransformersModule> | null = null;

/** Strictly lazy dynamic import of `@huggingface/transformers` (zero top-level static ML import). */
async function loadTransformersLazy(): Promise<typeof TransformersModule> {
  transformersLazyPromise ??= import("@huggingface/transformers").catch((err: unknown) => {
    transformersLazyPromise = null;
    throw err;
  });
  return transformersLazyPromise;
}

async function createDefaultCpuNmtSession(modelDir: string): Promise<NmtSessionLike> {
  const onnxMarker = join(modelDir, "config.json");
  if (!modelDir || !existsSync(onnxMarker)) {
    throw new Error(
      `Local CPU NMT ONNX model is not downloaded at "${modelDir || "(unset)"}"; single-pass pass-through fallback active.`,
    );
  }
  const transformers = await loadTransformersLazy();
  const translator = await transformers.pipeline("translation", modelDir, {
    device: "cpu",
    dtype: "q8",
    local_files_only: true,
  });

  let disposed = false;
  return {
    async translate(req): Promise<string> {
      if (disposed) throw new Error("NMT session disposed.");
      if (req.signal?.aborted) throw new Error("NMT translation aborted.");
      const out = await translator(req.text);
      const first = Array.isArray(out) ? out[0] : out;
      const translated =
        first && typeof first === "object" && "translation_text" in first
          ? String((first as { translation_text: unknown }).translation_text)
          : req.text;
      return translated.trim() || req.text;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const maybeDispose = (translator as unknown as { dispose?: () => Promise<void> | void })
        .dispose;
      if (typeof maybeDispose === "function") {
        await Promise.resolve(maybeDispose.call(translator));
      }
    },
  };
}

/**
 * Single-Pass CPU NMT Live Subtitles Pipeline (`0` VRAM, lazy ONNX in `ResourceGovernor.onnxPool`).
 * Translates each incoming partial or final ASR utterance in a single CPU NMT pass and emits
 * updated `StreamingSubtitleDisplayFrame` entries with instant `handsOff`/lock pause & RAM clear.
 */
export class SinglePassLiveSubtitlesNmt {
  readonly vramBytes = 0;
  readonly executionProvider = "cpu" as const;

  private readonly modelDir: string;
  private readonly targetLang: string;
  private readonly maxDisplaySentences: number;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onnxPoolSessionId: string;
  private readonly estimatedRamBytes: number;
  private readonly idleEvictMs: number;
  private readonly customLoader?: () => Promise<NmtSessionLike>;
  private readonly now: () => number;
  private readonly onFrame?: SinglePassLiveSubtitlesNmtOptions["onFrame"];

  private sessionPromise: Promise<NmtSessionLike> | null = null;
  private frames: StreamingSubtitleDisplayFrame[] = [];
  private handsOff = false;
  private screenLocked = false;
  private disposed = false;
  private totalTranslated = 0;

  constructor(options: SinglePassLiveSubtitlesNmtOptions = {}) {
    this.modelDir = options.modelDir?.trim()
      ? options.modelDir.trim()
      : options.cacheDir
        ? join(options.cacheDir, "nmt-cpu-onnx")
        : "";
    this.targetLang = (options.targetLang ?? "en").trim().toLowerCase() || "en";
    this.maxDisplaySentences = Math.max(1, Math.min(24, Math.round(options.maxDisplaySentences ?? 6)));
    this.resourceGovernorSource = options.resourceGovernor;
    this.onnxPoolSessionId = options.onnxPoolSessionId ?? LIVE_SUBTITLES_NMT_POOL_ID;
    this.estimatedRamBytes = Math.max(
      16 * MIB,
      Math.min(512 * MIB, Math.round(options.estimatedRamBytes ?? LIVE_SUBTITLES_NMT_ESTIMATED_RAM_BYTES)),
    );
    this.idleEvictMs = Math.max(0, Math.round(options.idleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS));
    this.customLoader = options.loadSession;
    this.now = options.now ?? (() => Date.now());
    this.onFrame = options.onFrame;
  }

  /** Pauses live subtitle NMT immediately and clears in-memory captions when `handsOff` or locked. */
  syncPrivacyGate(state: { handsOff?: boolean; screenLocked?: boolean }): void {
    if (typeof state.handsOff === "boolean") this.handsOff = state.handsOff;
    if (typeof state.screenLocked === "boolean") this.screenLocked = state.screenLocked;
    if (this.isPaused()) {
      this.clearDisplay();
    }
  }

  isPaused(): boolean {
    return this.handsOff || this.screenLocked;
  }

  isLoaded(): boolean {
    return this.sessionPromise !== null;
  }

  getTotalTranslated(): number {
    return this.totalTranslated;
  }

  getDisplayFrames(): readonly StreamingSubtitleDisplayFrame[] {
    return [...this.frames];
  }

  clearDisplay(): void {
    this.frames = [];
  }

  /**
   * Executes a single-pass CPU NMT translation on an incoming streaming ASR segment and updates
   * the bounded rolling display window. Returns `null` immediately when paused (`handsOff`/lock)
   * or empty.
   */
  async processSegment(
    input: StreamingSubtitleInput,
    signal?: AbortSignal,
  ): Promise<StreamingSubtitleDisplayFrame | null> {
    if (this.disposed || this.isPaused()) return null;
    const cleanText = input.text.replace(/\s+/g, " ").trim();
    if (!cleanText) return null;

    const srcLang = input.sourceLang.trim().toLowerCase() || "auto";
    const tgtLang = (input.targetLang ?? this.targetLang).trim().toLowerCase() || "en";
    const startedMs = this.now();

    let translatedText = cleanText;
    let translated = false;

    if (srcLang !== tgtLang) {
      const pool = this.resolveOnnxPool();
      const session = await this.getSession();
      if (this.disposed || this.isPaused() || signal?.aborted) return null;

      const runTranslate = (): Promise<string> =>
        session.translate({
          text: cleanText,
          sourceLang: srcLang,
          targetLang: tgtLang,
          signal,
        });

      translatedText = pool
        ? await pool.withLease(this.onnxPoolSessionId, runTranslate)
        : await runTranslate();
      translated = translatedText !== cleanText || srcLang !== tgtLang;
      this.totalTranslated += 1;
    }

    if (this.disposed || this.isPaused() || signal?.aborted) return null;

    const updatedAtMs = input.timestampMs ?? this.now();
    const speakerLabel =
      input.speakerLabel?.trim() ||
      (input.speaker === "local" ? "You" : input.speaker === "remote" ? "Caller" : "Media");

    const frame: StreamingSubtitleDisplayFrame = {
      utteranceId: input.utteranceId,
      speaker: input.speaker,
      speakerLabel,
      sourceLang: srcLang,
      targetLang: tgtLang,
      originalText: cleanText,
      translatedText,
      translated,
      isFinal: input.isFinal,
      passCount: 1,
      latencyMs: Math.max(0, this.now() - startedMs),
      updatedAtMs,
    };

    const existingIdx = this.frames.findIndex((f) => f.utteranceId === frame.utteranceId);
    if (existingIdx >= 0) {
      this.frames[existingIdx] = frame;
    } else {
      this.frames.push(frame);
      while (this.frames.length > this.maxDisplaySentences) {
        this.frames.shift();
      }
    }

    this.onFrame?.(frame, this.getDisplayFrames());
    return frame;
  }

  async rest(): Promise<void> {
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    this.resolveOnnxPool()?.unregister(this.onnxPoolSessionId);
    if (pending) {
      try {
        const session = await pending;
        await Promise.resolve(session.dispose());
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearDisplay();
    await this.rest();
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private buildPoolRegistration(): OnnxPoolRegistration {
    return {
      id: this.onnxPoolSessionId,
      label: "Live Subtitles Single-Pass NMT (CPU ONNX)",
      owner: "liveSubtitles",
      executionProvider: "cpu",
      estimatedRamBytes: this.estimatedRamBytes,
      estimatedVramBytes: 0,
      idleEvictMs: this.idleEvictMs,
      priority: 12,
      dispose: () => this.evictFromPool(),
    };
  }

  private async evictFromPool(): Promise<void> {
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    if (pending) {
      try {
        const session = await pending;
        await Promise.resolve(session.dispose());
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  private getSession(): Promise<NmtSessionLike> {
    if (this.sessionPromise) {
      this.resolveOnnxPool()?.touch(this.onnxPoolSessionId);
      return this.sessionPromise;
    }
    const pending = this.prepareAndLoadSession();
    this.sessionPromise = pending;
    pending.catch(() => {
      if (this.sessionPromise === pending) this.sessionPromise = null;
    });
    return pending;
  }

  private async prepareAndLoadSession(): Promise<NmtSessionLike> {
    const pool = this.resolveOnnxPool();
    if (pool) {
      await pool.prepareAllocation({
        id: this.onnxPoolSessionId,
        label: "Live Subtitles Single-Pass NMT (CPU ONNX)",
        estimatedRamBytes: this.estimatedRamBytes,
      });
    }
    const session = this.customLoader
      ? await this.customLoader()
      : await createDefaultCpuNmtSession(this.modelDir);

    if (this.disposed || this.sessionPromise === null) {
      await Promise.resolve(session.dispose()).catch(() => undefined);
      throw new Error("NMT session cancelled during load.");
    }
    pool?.register(this.buildPoolRegistration());
    return session;
  }
}

// --- Win/macOS Calls Mic Routing Hook -------------------------------------

export type CallsMicAudioBackend = "wasapi" | "coreaudio" | "pipewire" | "unsupported";

export interface CallsMicRoutingDecision {
  enabled: boolean;
  platform: NodeJS.Platform;
  backend: CallsMicAudioBackend;
  deviceId: string | null;
  deviceLabel: string | null;
  speakerTrack: "local" | null;
  echoIsolated: boolean;
  callActive: boolean;
  callAppName: string | null;
  reason: string;
}

export interface CallsMicRoutingInput {
  /** Must be `"calls"` to permit local Calls mic routing. */
  subtitlesMode: "ja-en" | "auto-en" | "transcribe" | "calls";
  /** Fail-closed user opt-in (`false` by default). */
  includeMicInCalls: boolean;
  /** Instant pause gates: when true, mic routing is unconditionally blocked. */
  handsOff?: boolean;
  screenLocked?: boolean;
  micMuted?: boolean;
  /** Current OS platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Enumerated audio input devices (e.g. from `MicHotplugState`). */
  devices?: readonly AudioInputDeviceInfo[];
  /** Preferred device ID selected by user in `#sec-voice`. */
  preferredDeviceId?: string;
  /** Optional native substrate frame (WASAPI on Windows / CoreAudio on macOS). */
  nativeCallFrame?: CallHushingNativeFrame | null;
}

function platformToCallsBackend(platform: NodeJS.Platform): CallsMicAudioBackend {
  if (platform === "win32") return "wasapi";
  if (platform === "darwin") return "coreaudio";
  if (platform === "linux") return "pipewire";
  return "unsupported";
}

function resolveCallAppFromNativeFrame(
  frame: CallHushingNativeFrame | null | undefined,
): { active: boolean; appName: string | null; source: CallHushingSource } {
  if (!frame) return { active: false, appName: null, source: "none" };
  const clients = frame.micActiveClients ?? [];
  const firstClient = clients[0];
  const clientName =
    typeof firstClient === "string"
      ? firstClient.trim()
      : firstClient?.appName?.trim() || "";
  const active = frame.micActive === true || clients.length > 0;
  return {
    active,
    appName: clientName || frame.activeApp?.trim() || null,
    source: frame.source ?? "none",
  };
}

/**
 * Resolves Win (WASAPI) / macOS (CoreAudio) / Linux (PipeWire) Calls microphone routing
 * for Live Subtitles `"calls"` mode. Strictly fail-closed when `includeMicInCalls` is false,
 * mode is not `"calls"`, mic is muted, or `handsOff` / `screenLocked` is active.
 */
export function resolveCallsMicRoute(input: CallsMicRoutingInput): CallsMicRoutingDecision {
  const platform = input.platform ?? process.platform;
  const backend = platformToCallsBackend(platform);
  const callInfo = resolveCallAppFromNativeFrame(input.nativeCallFrame);

  if (input.handsOff || input.screenLocked) {
    return {
      enabled: false,
      platform,
      backend,
      deviceId: null,
      deviceLabel: null,
      speakerTrack: null,
      echoIsolated: false,
      callActive: callInfo.active,
      callAppName: callInfo.appName,
      reason: input.handsOff
        ? "Calls mic routing paused while Hands-Off mode is active."
        : "Calls mic routing paused while screen is locked.",
    };
  }

  if (input.subtitlesMode !== "calls") {
    return {
      enabled: false,
      platform,
      backend,
      deviceId: null,
      deviceLabel: null,
      speakerTrack: null,
      echoIsolated: false,
      callActive: callInfo.active,
      callAppName: callInfo.appName,
      reason: `Calls mic routing inactive in "${input.subtitlesMode}" subtitle mode.`,
    };
  }

  if (input.includeMicInCalls !== true) {
    return {
      enabled: false,
      platform,
      backend,
      deviceId: null,
      deviceLabel: null,
      speakerTrack: null,
      echoIsolated: false,
      callActive: callInfo.active,
      callAppName: callInfo.appName,
      reason: "Local mic captioning in Calls mode is off by default (includeMicInCalls=false).",
    };
  }

  if (input.micMuted === true) {
    return {
      enabled: false,
      platform,
      backend,
      deviceId: null,
      deviceLabel: null,
      speakerTrack: null,
      echoIsolated: false,
      callActive: callInfo.active,
      callAppName: callInfo.appName,
      reason: "Calls mic routing muted by user microphone mute switch.",
    };
  }

  if (backend === "unsupported") {
    return {
      enabled: false,
      platform,
      backend,
      deviceId: null,
      deviceLabel: null,
      speakerTrack: null,
      echoIsolated: false,
      callActive: callInfo.active,
      callAppName: callInfo.appName,
      reason: `Unsupported OS platform "${platform}" for Calls mic routing.`,
    };
  }

  const devices = input.devices ?? [];
  const preferredId = input.preferredDeviceId?.trim();
  const matchedPreferred =
    preferredId && preferredId !== "default"
      ? devices.find((d) => d.deviceId === preferredId)
      : undefined;

  // On Windows (WASAPI) and macOS (CoreAudio), prefer the communications mic when user chose default.
  const commDevice =
    platform === "win32" || platform === "darwin"
      ? devices.find((d) => d.isCommunications === true)
      : undefined;
  const defaultDevice = devices.find((d) => d.isDefault) ?? devices[0];
  const chosen = matchedPreferred ?? commDevice ?? defaultDevice ?? null;

  const backendDesc =
    backend === "wasapi"
      ? "Windows WASAPI communications mic route"
      : backend === "coreaudio"
        ? "macOS CoreAudio VoiceProcessingIO mic route"
        : "Linux PipeWire AEC mic route";

  return {
    enabled: true,
    platform,
    backend,
    deviceId: chosen?.deviceId ?? "default",
    deviceLabel: chosen?.label ?? "System default microphone",
    speakerTrack: "local",
    echoIsolated: backend === "wasapi" || backend === "coreaudio" || backend === "pipewire",
    callActive: callInfo.active,
    callAppName: callInfo.appName,
    reason: `Active via ${backendDesc}${callInfo.appName ? ` (call: ${callInfo.appName})` : ""}.`,
  };
}

/**
 * Stateful Win/macOS/Linux Calls mic routing hook coordinating native call frames,
 * device changes, and `handsOff`/lock pauses cleanly for `SinglePassLiveSubtitlesNmt`.
 */
export class CallsMicRoutingHook {
  private lastDecision: CallsMicRoutingDecision;
  private readonly onRouteChange?: (decision: CallsMicRoutingDecision) => void;

  constructor(
    initialInput: CallsMicRoutingInput,
    options?: { onRouteChange?: (decision: CallsMicRoutingDecision) => void },
  ) {
    this.onRouteChange = options?.onRouteChange;
    this.lastDecision = resolveCallsMicRoute(initialInput);
  }

  getCurrentRoute(): CallsMicRoutingDecision {
    return this.lastDecision;
  }

  update(input: CallsMicRoutingInput): CallsMicRoutingDecision {
    const next = resolveCallsMicRoute(input);
    const changed =
      next.enabled !== this.lastDecision.enabled ||
      next.deviceId !== this.lastDecision.deviceId ||
      next.backend !== this.lastDecision.backend ||
      next.callActive !== this.lastDecision.callActive;
    this.lastDecision = next;
    if (changed) {
      this.onRouteChange?.(next);
    }
    return next;
  }
}
