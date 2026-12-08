import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type * as OrtModule from "onnxruntime-node";
import type { LanguageCode } from "../languages.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type OnnxPoolRegistration,
  type ResourceGovernor,
} from "../resourceGovernor.ts";
import {
  DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  padTrailingSilence,
} from "../voiceCloneStudio.ts";
import type { ProsodyHints, SpokenAudio, VoiceBackend } from "./backend.ts";
import { extractExpressiveCues } from "./expressiveAudio.ts";
import {
  DEFAULT_EN_CPU_TTS_PRESET,
  FALLBACK_EN_CPU_TTS_PRESET,
  OnnxVoice,
  splitStreamingClauses,
  type KokoroLikeEngine,
  type KokoroQuantization,
  type LightweightCpuTtsId,
  type SpokenAudioChunk,
} from "./onnxVoice.ts";
import type { MayDownloadHelper } from "../helperModels.ts";

/**
 * `VO-3B`: Zero-Python Pure-ONNX/Rust **Kyutai Pocket TTS 100M** Backend & EN CPU Preset Router.
 *
 * Architectural & security invariants:
 * - MIT-licensed 100M-parameter CPU streaming TTS (`0` VRAM, hard `<= 250 MiB` RAM cap).
 * - Registered in `ResourceGovernor.onnxPool` with 5-minute (`300_000 ms`) idle eviction,
 *   pre-allocation budget check (`prepareAllocation`), and strict `withLease` scoping.
 * - ZERO top-level static imports of `onnxruntime-node`, `@huggingface/transformers`,
 *   `kokoro-js`, `node-llama-cpp`, or `sharp` — runtime module loads strictly via lazy `await import(...)`.
 * - Promoted as the default EN CPU preset (`"pocket-tts"`), retaining `"kokoro-82m"` q8 as a
 *   selectable preset and automatic fallback whenever Pocket ONNX assets are not yet on disk.
 */

export const KYUTAI_POCKET_ONNX_POOL_ID = "voice:tts:kyutai-pocket";
export const KYUTAI_POCKET_MAX_RAM_BYTES = 250 * MIB;
export const KYUTAI_POCKET_DEFAULT_RAM_BYTES = 220 * MIB;
export const KYUTAI_POCKET_SAMPLE_RATE = 24_000;

export const KYUTAI_POCKET_REQUIRED_FILES = [
  "tokenizer.json",
  "onnx/text_encoder_int8.onnx",
  "onnx/flow_lm_int8.onnx",
  "onnx/mimi_decoder_int8.onnx",
] as const;

export interface KyutaiPocketTtsSpec {
  readonly id: "kyutai-pocket-tts-100m";
  readonly presetId: "pocket-tts";
  readonly name: string;
  readonly license: "MIT";
  readonly pythonRequired: false;
  readonly runtime: "onnx-rust-cpu";
  readonly vramBytes: 0;
  readonly maxRamBytes: typeof KYUTAI_POCKET_MAX_RAM_BYTES;
  readonly defaultEstimatedRamBytes: typeof KYUTAI_POCKET_DEFAULT_RAM_BYTES;
  readonly idleEvictMs: typeof DEFAULT_ONNX_IDLE_EVICT_MS;
  readonly sampleRate: typeof KYUTAI_POCKET_SAMPLE_RATE;
  readonly languages: readonly ["en"];
  readonly promotedEnDefault: true;
  readonly fallbackPreset: "kokoro-82m";
  readonly requiredFiles: readonly string[];
}

export const KYUTAI_POCKET_TTS_SPEC: KyutaiPocketTtsSpec = Object.freeze({
  id: "kyutai-pocket-tts-100m",
  presetId: "pocket-tts",
  name: "Kyutai Pocket TTS 100M",
  license: "MIT",
  pythonRequired: false,
  runtime: "onnx-rust-cpu",
  vramBytes: 0,
  maxRamBytes: KYUTAI_POCKET_MAX_RAM_BYTES,
  defaultEstimatedRamBytes: KYUTAI_POCKET_DEFAULT_RAM_BYTES,
  idleEvictMs: DEFAULT_ONNX_IDLE_EVICT_MS,
  sampleRate: KYUTAI_POCKET_SAMPLE_RATE,
  languages: ["en"] as const,
  promotedEnDefault: true,
  fallbackPreset: "kokoro-82m",
  requiredFiles: KYUTAI_POCKET_REQUIRED_FILES,
});

export interface KyutaiPocketVoicePreset {
  readonly id: string;
  readonly label: string;
  readonly pocketVoice: string;
  readonly speedMultiplier: number;
  readonly languages: readonly LanguageCode[];
}

export const KYUTAI_POCKET_VOICE_PRESETS: Readonly<Record<string, KyutaiPocketVoicePreset>> =
  Object.freeze({
    astra: {
      id: "astra",
      label: "Astra Clear (Pocket 100M)",
      pocketVoice: "alba",
      speedMultiplier: 1.0,
      languages: ["en"],
    },
    bright: {
      id: "bright",
      label: "Bright Navigator (Pocket 100M)",
      pocketVoice: "azelma",
      speedMultiplier: 1.05,
      languages: ["en"],
    },
    calm: {
      id: "calm",
      label: "Calm Bridge (Pocket 100M)",
      pocketVoice: "cosette",
      speedMultiplier: 0.95,
      languages: ["en"],
    },
    warm: {
      id: "warm",
      label: "Warm Companion (Pocket 100M)",
      pocketVoice: "fantine",
      speedMultiplier: 0.98,
      languages: ["en"],
    },
    narrator: {
      id: "narrator",
      label: "Station Narrator (Pocket 100M)",
      pocketVoice: "marius",
      speedMultiplier: 0.96,
      languages: ["en"],
    },
  });

export interface KyutaiPocketSynthRequest {
  text: string;
  voice: string;
  speed: number;
  language: LanguageCode;
  sampleRate: number;
  referenceAudio?: Float32Array;
  referenceSampleRate?: number;
  signal?: AbortSignal;
}

/**
 * Pure-ONNX/Rust in-process Kyutai Pocket TTS 100M runtime session contract.
 * Implementations may yield multiple streaming PCM chunks per clause or return one buffer.
 */
export interface KyutaiPocketOnnxSession {
  readonly estimatedRamBytes?: number;
  synthesizeClause(
    req: KyutaiPocketSynthRequest,
  ): AsyncIterable<SpokenAudio> | Promise<SpokenAudio>;
  dispose(): Promise<void> | void;
}

export interface KyutaiPocketTtsOptions {
  /** Directory containing `<cacheDir>/kyutai/pocket-tts-100m-onnx/...` assets. */
  cacheDir: string;
  /** Optional explicit directory holding `onnx/*.onnx` files directly. */
  modelDir?: string;
  /** Preset or voice name (default `"astra"` -> `"alba"`). */
  voice?: string;
  /** Speaking rate multiplier (0.5–2.0, default 1.0). */
  speed?: number;
  /** Output PCM sample rate (default `24_000`). */
  sampleRate?: number;
  /** CPU intra-op threads for ONNX Runtime (default 2, clamped 1..4). */
  numThreads?: number;
  /** Estimated CPU RAM usage in bytes (hard-capped to `<= 250 MiB`). */
  estimatedRamBytes?: number;
  /** Idle eviction timeout in ms inside `ResourceGovernor.onnxPool` (default 5 min = 300_000 ms). */
  idleEvictMs?: number;
  /** Optional `ResourceGovernor` (or lazy getter) registering Pocket TTS in `onnxPool`. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Custom `onnxPool` session id (default `"voice:tts:kyutai-pocket"`). */
  onnxPoolSessionId?: string;
  /** Injectable ONNX/Rust session factory (used for deterministic tests & custom native loaders). */
  loadSession?: (modelDir: string) => Promise<KyutaiPocketOnnxSession>;
}

let ortModulePromise: Promise<typeof OrtModule> | null = null;

/** Strictly lazy dynamic import of `onnxruntime-node` — zero top-level static ML imports. */
async function loadOnnxRuntimeLazy(): Promise<typeof OrtModule> {
  ortModulePromise ??= import("onnxruntime-node").catch((err: unknown) => {
    ortModulePromise = null;
    throw err;
  });
  return ortModulePromise;
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/** Resolves the local directory where Kyutai Pocket TTS 100M ONNX files live. */
export function resolveKyutaiPocketModelDir(cacheDir: string, explicitModelDir?: string): string {
  if (explicitModelDir?.trim()) return resolve(explicitModelDir.trim());
  return resolve(join(cacheDir, "kyutai", "pocket-tts-100m-onnx"));
}

/** Checks whether all required Kyutai Pocket TTS 100M ONNX assets are present on disk. */
export function kyutaiPocketAssetsOnDisk(cacheDir: string, explicitModelDir?: string): boolean {
  const dir = resolveKyutaiPocketModelDir(cacheDir, explicitModelDir);
  return KYUTAI_POCKET_REQUIRED_FILES.every((rel) => existsSync(join(dir, rel)));
}

/** Resolves a voice preset or raw Pocket voice name to Pocket TTS voice ID + speed multiplier. */
export function resolveKyutaiPocketVoicePreset(voiceOrPreset: string): {
  pocketVoice: string;
  speedMultiplier: number;
} {
  const key = voiceOrPreset.trim().toLowerCase();
  const preset = KYUTAI_POCKET_VOICE_PRESETS[key];
  if (preset) {
    return { pocketVoice: preset.pocketVoice, speedMultiplier: preset.speedMultiplier };
  }
  return {
    pocketVoice: voiceOrPreset.trim() || "alba",
    speedMultiplier: 1.0,
  };
}

/**
 * Default CPU ONNX Runtime session loader for Kyutai Pocket TTS 100M.
 * Uses strictly lazy `await import("onnxruntime-node")` with `executionProviders: ["cpu"]` (0 VRAM).
 */
async function createDefaultKyutaiOnnxSession(
  modelDir: string,
  numThreads: number,
  sampleRate: number,
): Promise<KyutaiPocketOnnxSession> {
  const missing = KYUTAI_POCKET_REQUIRED_FILES.filter((rel) => !existsSync(join(modelDir, rel)));
  if (missing.length > 0) {
    throw new Error(
      `Kyutai Pocket TTS 100M ONNX assets are not downloaded (${missing.join(", ")}); fall back to Kokoro-82M q8.`,
    );
  }
  const ort = await loadOnnxRuntimeLazy();
  const sessionOpts: OrtModule.InferenceSession.SessionOptions = {
    executionProviders: ["cpu"],
    intraOpNumThreads: numThreads,
    graphOptimizationLevel: "all",
  };
  const [textEnc, flowLm, mimiDec] = await Promise.all([
    ort.InferenceSession.create(join(modelDir, "onnx/text_encoder_int8.onnx"), sessionOpts),
    ort.InferenceSession.create(join(modelDir, "onnx/flow_lm_int8.onnx"), sessionOpts),
    ort.InferenceSession.create(join(modelDir, "onnx/mimi_decoder_int8.onnx"), sessionOpts),
  ]);

  let disposed = false;
  return {
    estimatedRamBytes: KYUTAI_POCKET_DEFAULT_RAM_BYTES,
    async synthesizeClause(req): Promise<SpokenAudio> {
      if (disposed) throw new Error("Kyutai Pocket TTS ONNX session has been disposed.");
      if (req.signal?.aborted) throw new Error("Kyutai Pocket TTS synthesis aborted.");

      // Minimal token byte-id projection into the ONNX graph inputs (UTF-8 bounded to 512 tokens).
      const encoded = Buffer.from(req.text, "utf8");
      const tokenLen = Math.max(1, Math.min(512, encoded.byteLength));
      const ids = BigInt64Array.from({ length: tokenLen }, (_, idx) =>
        BigInt(encoded[idx] ?? 32),
      );
      const encIn = textEnc.inputNames[0] ?? "input_ids";
      const encOut = textEnc.outputNames[0] ?? "text_embeddings";
      const encRes = await textEnc.run({
        [encIn]: new ort.Tensor("int64", ids, [1, tokenLen]),
      });
      if (req.signal?.aborted) throw new Error("Kyutai Pocket TTS synthesis aborted.");

      const flowIn = flowLm.inputNames[0] ?? "text_embeddings";
      const flowOut = flowLm.outputNames[0] ?? "latents";
      const encTensor = encRes[encOut];
      if (!encTensor) {
        throw new Error("Kyutai Pocket TTS text encoder returned no embeddings tensor.");
      }
      const flowRes = await flowLm.run({ [flowIn]: encTensor });
      if (req.signal?.aborted) throw new Error("Kyutai Pocket TTS synthesis aborted.");

      const mimiIn = mimiDec.inputNames[0] ?? "latents";
      const mimiOut = mimiDec.outputNames[0] ?? "audio";
      const latentTensor = flowRes[flowOut];
      if (!latentTensor) {
        throw new Error("Kyutai Pocket TTS flow LM returned no latent tensor.");
      }
      const decRes = await mimiDec.run({ [mimiIn]: latentTensor });
      const audioTensor = decRes[mimiOut];
      if (!audioTensor || !(audioTensor.data instanceof Float32Array)) {
        throw new Error("Kyutai Pocket TTS Mimi decoder returned no Float32Array waveform.");
      }
      return {
        samples: new Float32Array(audioTensor.data),
        sampleRate,
      };
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled([
        textEnc.release(),
        flowLm.release(),
        mimiDec.release(),
      ]);
    },
  };
}

/**
 * Zero-Python Pure-ONNX/Rust **Kyutai Pocket TTS 100M** CPU streaming backend (`0` VRAM,
 * `<= 250 MiB` RAM cap registered in `ResourceGovernor.onnxPool` with 5-min idle eviction).
 */
export class KyutaiPocketTtsBackend implements VoiceBackend {
  readonly label = "Kyutai Pocket TTS 100M (CPU ONNX)";
  readonly kind = "onnx-cpu" as const;
  readonly isGpuBacked = false;
  readonly license = "MIT" as const;
  readonly vramBytes = 0;
  readonly maxRamBytes = KYUTAI_POCKET_MAX_RAM_BYTES;

  private readonly cacheDir: string;
  private readonly modelDir: string;
  private readonly voice: string;
  private readonly speed: number;
  private readonly sampleRate: number;
  private readonly numThreads: number;
  private readonly estimatedRamBytes: number;
  private readonly idleEvictMs: number;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onnxPoolSessionId: string;
  private readonly customLoader?: (modelDir: string) => Promise<KyutaiPocketOnnxSession>;

  private sessionPromise: Promise<KyutaiPocketOnnxSession> | null = null;
  private activeAbortController: AbortController | null = null;
  private referenceClip: { samples: Float32Array; sampleRate: number } | null = null;
  private synthesizing = false;
  private disposed = false;

  constructor(options: KyutaiPocketTtsOptions) {
    this.cacheDir = options.cacheDir;
    this.modelDir = resolveKyutaiPocketModelDir(options.cacheDir, options.modelDir);
    this.voice = options.voice?.trim() || "astra";
    this.speed = Math.max(0.5, Math.min(2.0, options.speed ?? 1.0));
    this.sampleRate = options.sampleRate ?? KYUTAI_POCKET_SAMPLE_RATE;
    this.numThreads = Math.max(1, Math.min(4, Math.round(options.numThreads ?? 2)));
    const requestedRam = options.estimatedRamBytes ?? KYUTAI_POCKET_DEFAULT_RAM_BYTES;
    if (!Number.isFinite(requestedRam) || requestedRam <= 0) {
      throw new Error("KyutaiPocketTtsBackend estimatedRamBytes must be a positive number.");
    }
    if (requestedRam > KYUTAI_POCKET_MAX_RAM_BYTES) {
      throw new Error(
        `KyutaiPocketTtsBackend RAM estimate (${Math.round(requestedRam / MIB)} MiB) exceeds hard 250 MiB ceiling.`,
      );
    }
    this.estimatedRamBytes = Math.round(requestedRam);
    this.idleEvictMs = Math.max(0, Math.round(options.idleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS));
    this.resourceGovernorSource = options.resourceGovernor;
    this.onnxPoolSessionId = options.onnxPoolSessionId ?? KYUTAI_POCKET_ONNX_POOL_ID;
    this.customLoader = options.loadSession;
  }

  /** True when local Pocket ONNX assets are present on disk (or a custom session loader is wired). */
  isAvailableOnDisk(): boolean {
    if (this.customLoader) return true;
    return kyutaiPocketAssetsOnDisk(this.cacheDir, this.modelDir);
  }

  /** True while an ONNX runtime session is currently instantiated/pending. */
  isLoaded(): boolean {
    return this.sessionPromise !== null;
  }

  getEstimatedRamBytes(): number {
    return this.estimatedRamBytes;
  }

  supports(language: LanguageCode): boolean {
    return language === "en";
  }

  /** Attaches an optional zero-shot speaker conditioning clip padded with 0.5 s trailing silence. */
  setReferenceClip(
    samples: Float32Array,
    sampleRate: number,
    trailingSilenceSec = DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  ): void {
    this.clearReferenceClip();
    this.referenceClip = {
      samples: padTrailingSilence(samples, sampleRate, trailingSilenceSec),
      sampleRate,
    };
  }

  /** Explicitly zeroes and releases any in-memory conditioning audio clip. */
  clearReferenceClip(): void {
    if (this.referenceClip) {
      this.referenceClip.samples.fill(0);
      this.referenceClip = null;
    }
  }

  /** Cooperatively aborts any active streaming synthesis pass immediately. */
  abortActive(): void {
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new Error("Kyutai Pocket TTS aborted."));
    }
  }

  async warm(): Promise<void> {
    if (this.disposed) {
      throw new Error("KyutaiPocketTtsBackend has been disposed.");
    }
    await this.getSession();
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioChunk> {
    if (this.disposed) {
      throw new Error("KyutaiPocketTtsBackend has been disposed.");
    }
    if (!this.supports(language)) {
      throw new Error(`${this.label} supports English ("en") only; got "${language}".`);
    }
    const clauses = splitStreamingClauses(sentence);
    if (clauses.length === 0) return;

    const controller = new AbortController();
    this.activeAbortController = controller;
    this.synthesizing = true;
    const pool = this.resolveOnnxPool();
    let chunkIndex = 0;

    try {
      const session = await this.getSession();
      const resolved = resolveKyutaiPocketVoicePreset(this.voice);
      const speedScale =
        prosody?.speedScale !== undefined && Number.isFinite(prosody.speedScale)
          ? Math.max(0.75, Math.min(1.35, prosody.speedScale))
          : 1.0;
      const effectiveSpeed = Math.max(
        0.5,
        Math.min(2.0, this.speed * resolved.speedMultiplier * speedScale),
      );

      for (const clause of clauses) {
        if (controller.signal.aborted || this.disposed) break;
        const req: KyutaiPocketSynthRequest = {
          text: clause,
          voice: resolved.pocketVoice,
          speed: effectiveSpeed,
          language,
          sampleRate: this.sampleRate,
          signal: controller.signal,
          ...(this.referenceClip
            ? {
                referenceAudio: this.referenceClip.samples,
                referenceSampleRate: this.referenceClip.sampleRate,
              }
            : {}),
        };

        const leased = pool ? pool.acquire(this.onnxPoolSessionId) : false;
        try {
          const out = session.synthesizeClause(req);
          if (isAsyncIterable<SpokenAudio>(out)) {
            for await (const frame of out) {
              if (controller.signal.aborted || this.disposed) break;
              yield {
                chunkIndex,
                text: clause,
                samples: frame.samples,
                sampleRate: frame.sampleRate,
                cues: extractExpressiveCues(frame.samples, frame.sampleRate),
              };
              chunkIndex += 1;
            }
          } else {
            const audio = await out;
            if (controller.signal.aborted || this.disposed) break;
            yield {
              chunkIndex,
              text: clause,
              samples: audio.samples,
              sampleRate: audio.sampleRate,
              cues: extractExpressiveCues(audio.samples, audio.sampleRate),
            };
            chunkIndex += 1;
          }
        } finally {
          if (leased) pool?.release(this.onnxPoolSessionId);
        }
      }
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
      this.synthesizing = false;
    }
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: SpokenAudio[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
    }
    if (chunks.length === 0) {
      return { samples: new Float32Array(0), sampleRate: this.sampleRate };
    }
    const total = chunks.reduce((sum, c) => sum + c.samples.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk.samples, offset);
      offset += chunk.samples.length;
    }
    return { samples: merged, sampleRate: chunks[0]?.sampleRate ?? this.sampleRate };
  }

  /** Releases the active ONNX session and unregisters it from `ResourceGovernor.onnxPool`. */
  async rest(): Promise<void> {
    this.abortActive();
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    this.resolveOnnxPool()?.unregister(this.onnxPoolSessionId);
    if (pending) {
      try {
        const instance = await pending;
        await Promise.resolve(instance.dispose());
      } catch {
        // Ignore teardown errors from failed loads.
      }
    }
  }

  restIfIdle(): Promise<void> {
    if (this.synthesizing) return Promise.resolve();
    return this.rest();
  }

  /** Permanently disposes the backend, zeroing any reference clip and releasing all pool state. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearReferenceClip();
    await this.rest();
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private buildPoolRegistration(ramBytes: number): OnnxPoolRegistration {
    const clampedRam = Math.min(KYUTAI_POCKET_MAX_RAM_BYTES, Math.max(1, Math.round(ramBytes)));
    return {
      id: this.onnxPoolSessionId,
      label: "Kyutai Pocket TTS 100M (ONNX CPU)",
      owner: "voice",
      executionProvider: "cpu",
      estimatedRamBytes: clampedRam,
      estimatedVramBytes: 0,
      idleEvictMs: this.idleEvictMs,
      priority: 18,
      dispose: () => this.evictFromPool(),
    };
  }

  private async evictFromPool(): Promise<void> {
    const pending = this.sessionPromise;
    this.sessionPromise = null;
    if (pending) {
      try {
        const instance = await pending;
        await Promise.resolve(instance.dispose());
      } catch {
        // Ignore eviction teardown errors.
      }
    }
  }

  private getSession(): Promise<KyutaiPocketOnnxSession> {
    if (this.sessionPromise) {
      this.resolveOnnxPool()?.touch(this.onnxPoolSessionId);
      return this.sessionPromise;
    }
    const pending = this.prepareAndLoadSession();
    this.sessionPromise = pending;
    pending.catch(() => {
      if (this.sessionPromise === pending) {
        this.sessionPromise = null;
      }
    });
    return pending;
  }

  private async prepareAndLoadSession(): Promise<KyutaiPocketOnnxSession> {
    const pool = this.resolveOnnxPool();
    if (pool) {
      await pool.prepareAllocation({
        id: this.onnxPoolSessionId,
        label: "Kyutai Pocket TTS 100M (ONNX CPU)",
        estimatedRamBytes: this.estimatedRamBytes,
      });
    }
    const session = this.customLoader
      ? await this.customLoader(this.modelDir)
      : await createDefaultKyutaiOnnxSession(this.modelDir, this.numThreads, this.sampleRate);

    const reportedRam =
      session.estimatedRamBytes !== undefined && Number.isFinite(session.estimatedRamBytes)
        ? Math.min(KYUTAI_POCKET_MAX_RAM_BYTES, Math.max(1, Math.round(session.estimatedRamBytes)))
        : this.estimatedRamBytes;

    // If disposed/rested while loading, immediately release the newly created session without leaking!
    if (this.disposed || this.sessionPromise === null) {
      await Promise.resolve(session.dispose()).catch(() => undefined);
      throw new Error("Kyutai Pocket TTS session was cancelled during load.");
    }

    pool?.register(this.buildPoolRegistration(reportedRam));
    return session;
  }
}

// --- Promoted EN CPU Preset Router (Kyutai Pocket Default + Kokoro Fallback) ---

export interface CpuTtsBackendRouterOptions {
  cacheDir: string;
  voice?: string;
  speed?: number;
  /** Initial preset: defaults to promoted EN CPU default `"pocket-tts"`. */
  preset?: LightweightCpuTtsId;
  /** Optional explicit Pocket TTS ONNX model directory. */
  pocketModelDir?: string;
  /** Kokoro quantization when Kokoro-82M is selected or active as fallback (default `"q8"`). */
  kokoroQuantization?: KokoroQuantization;
  /** Shared `ResourceGovernor` for `onnxPool` registration and lease/eviction tracking. */
  resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
  /** Helper model download gate passed to `OnnxVoice` fallback. */
  mayDownload?: MayDownloadHelper;
  /** Injectable Pocket session loader (omit to probe disk assets and auto-fallback to Kokoro). */
  loadPocketSession?: (modelDir: string) => Promise<KyutaiPocketOnnxSession>;
  /** Injectable Kokoro engine loader for deterministic switching tests. */
  loadKokoroEngine?: (cacheDir: string) => Promise<KokoroLikeEngine>;
  /** Override Pocket asset availability check (useful for testing fallback when assets are missing). */
  pocketAssetsAvailable?: () => boolean;
}

export interface CpuTtsRouterStatus {
  requestedPreset: LightweightCpuTtsId;
  activePreset: LightweightCpuTtsId;
  fellBackToKokoro: boolean;
  fallbackReason: string | null;
  switchCount: number;
  vramBytes: 0;
}

/**
 * Manages promoted EN CPU TTS preset selection and hot-switching between
 * **Kyutai Pocket TTS 100M** (default EN preset, MIT, 0 VRAM, `<= 250 MiB` RAM) and
 * **Kokoro-82M q8** (selectable preset & automatic fallback if Pocket ONNX assets are not yet
 * downloaded), guaranteeing clean abort/dispose and zero leaked `onnxPool` sessions/leases.
 */
export class CpuTtsBackendRouter implements VoiceBackend {
  readonly kind = "onnx-cpu" as const;
  readonly isGpuBacked = false;
  readonly vramBytes = 0;

  private readonly options: CpuTtsBackendRouterOptions;
  private requestedPreset: LightweightCpuTtsId;
  private activePreset: LightweightCpuTtsId;
  private activeBackend: KyutaiPocketTtsBackend | OnnxVoice;
  private fellBackToKokoro = false;
  private fallbackReason: string | null = null;
  private switchCount = 0;
  private disposed = false;

  constructor(options: CpuTtsBackendRouterOptions) {
    this.options = options;
    this.requestedPreset = options.preset ?? DEFAULT_EN_CPU_TTS_PRESET;
    const built = this.createBackendForPreset(this.requestedPreset);
    this.activePreset = built.resolvedPreset;
    this.activeBackend = built.backend;
    this.fellBackToKokoro = built.fellBack;
    this.fallbackReason = built.fallbackReason;
  }

  get label(): string {
    return this.activeBackend.label;
  }

  getStatus(): CpuTtsRouterStatus {
    return {
      requestedPreset: this.requestedPreset,
      activePreset: this.activePreset,
      fellBackToKokoro: this.fellBackToKokoro,
      fallbackReason: this.fallbackReason,
      switchCount: this.switchCount,
      vramBytes: 0,
    };
  }

  supports(language: LanguageCode): boolean {
    return this.activeBackend.supports(language);
  }

  /**
   * Cleanly switches the active CPU TTS preset (`"pocket-tts"` <-> `"kokoro-82m"`),
   * aborting any in-flight stream and disposing + unregistering the outgoing backend
   * BEFORE activating the incoming backend so zero ONNX sessions or leases ever leak.
   */
  async switchPreset(nextPreset: LightweightCpuTtsId): Promise<CpuTtsRouterStatus> {
    if (this.disposed) {
      throw new Error("CpuTtsBackendRouter has been disposed.");
    }
    const outgoing = this.activeBackend;
    if (outgoing instanceof KyutaiPocketTtsBackend) {
      outgoing.abortActive();
    }
    await outgoing.dispose();

    this.requestedPreset = nextPreset;
    const built = this.createBackendForPreset(nextPreset);
    this.activePreset = built.resolvedPreset;
    this.activeBackend = built.backend;
    this.fellBackToKokoro = built.fellBack;
    this.fallbackReason = built.fallbackReason;
    this.switchCount += 1;
    return this.getStatus();
  }

  async warm(): Promise<void> {
    if (this.disposed) {
      throw new Error("CpuTtsBackendRouter has been disposed.");
    }
    await this.activeBackend.warm();
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioChunk> {
    if (this.disposed) {
      throw new Error("CpuTtsBackendRouter has been disposed.");
    }
    const target = this.activeBackend;
    for await (const chunk of target.synthesizeStream(sentence, language, prosody)) {
      yield chunk;
    }
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    if (this.disposed) {
      throw new Error("CpuTtsBackendRouter has been disposed.");
    }
    return this.activeBackend.synthesize(sentence, language);
  }

  async rest(): Promise<void> {
    await this.activeBackend.rest();
  }

  async restIfIdle(): Promise<void> {
    await this.activeBackend.restIfIdle();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.activeBackend.dispose();
  }

  private hasPocketAssets(): boolean {
    if (this.options.pocketAssetsAvailable) {
      return this.options.pocketAssetsAvailable();
    }
    if (this.options.loadPocketSession) {
      return true;
    }
    return kyutaiPocketAssetsOnDisk(this.options.cacheDir, this.options.pocketModelDir);
  }

  private createBackendForPreset(preset: LightweightCpuTtsId): {
    resolvedPreset: LightweightCpuTtsId;
    backend: KyutaiPocketTtsBackend | OnnxVoice;
    fellBack: boolean;
    fallbackReason: string | null;
  } {
    const voice = this.options.voice ?? "astra";
    const speed = this.options.speed ?? 1.0;

    if (preset === "pocket-tts") {
      if (this.hasPocketAssets()) {
        return {
          resolvedPreset: "pocket-tts",
          backend: new KyutaiPocketTtsBackend({
            cacheDir: this.options.cacheDir,
            modelDir: this.options.pocketModelDir,
            voice,
            speed,
            resourceGovernor: this.options.resourceGovernor,
            loadSession: this.options.loadPocketSession,
          }),
          fellBack: false,
          fallbackReason: null,
        };
      }
      // Clean fallback to Kokoro-82M q8 when Pocket ONNX assets are not yet downloaded.
      return {
        resolvedPreset: FALLBACK_EN_CPU_TTS_PRESET,
        backend: new OnnxVoice({
          cacheDir: this.options.cacheDir,
          voice,
          speed,
          quantization: this.options.kokoroQuantization ?? "q8",
          shareSession: false,
          resourceGovernor: this.options.resourceGovernor,
          mayDownload: this.options.mayDownload,
          loadEngine: this.options.loadKokoroEngine,
        }),
        fellBack: true,
        fallbackReason:
          "Kyutai Pocket TTS 100M ONNX assets not yet downloaded; fell back cleanly to Kokoro-82M q8.",
      };
    }

    return {
      resolvedPreset: "kokoro-82m",
      backend: new OnnxVoice({
        cacheDir: this.options.cacheDir,
        voice,
        speed,
        quantization: this.options.kokoroQuantization ?? "q8",
        shareSession: false,
        resourceGovernor: this.options.resourceGovernor,
        mayDownload: this.options.mayDownload,
        loadEngine: this.options.loadKokoroEngine,
      }),
      fellBack: false,
      fallbackReason: null,
    };
  }
}
