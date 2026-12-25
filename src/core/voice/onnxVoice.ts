import { resolve } from "node:path";
import {
  HelperModelNotDownloadedError,
  helperModelsMissing,
  NEVER_DOWNLOAD,
  type HelperModelKey,
  type MayDownloadHelper,
} from "../helperModels.ts";
import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import type { LanguageCode } from "../languages.ts";
import { MIB, type OnnxPoolRegistration, type ResourceGovernor } from "../resourceGovernor.ts";
import {
  DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  padTrailingSilence,
} from "../voiceCloneStudio.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import type {
  ProsodyHints,
  SpeechContext,
  SpokenAudio,
  SpokenAudioStreamChunk,
  VoiceBackend,
} from "./backend.ts";
import { extractExpressiveCues } from "./expressiveAudio.ts";
import {
  disposeKokoro,
  kokoroFiles,
  type KokoroLikeEngine,
  type KokoroQuantization,
} from "./kokoroModel.ts";
import { loadKokoro } from "./kokoroProcess.ts";
import { pauseAfterMs, trimSilence } from "./speechEdges.ts";
import { sameOriginRedirectsOnly } from "../sameOriginFetch.ts";

export type { KokoroLikeEngine, KokoroQuantization } from "./kokoroModel.ts";

export interface SpokenAudioChunk extends SpokenAudioStreamChunk {
  chunkIndex: number;
  text: string;
  cues: ExpressiveCueFrame[];
}

export interface OnnxVoicePreset {
  id: string;
  label: string;
  kokoroVoice: string;
  speedMultiplier: number;
  languages: readonly LanguageCode[];
}

export const ONNX_VOICE_PRESETS: Record<string, OnnxVoicePreset> = {
  astra: {
    id: "astra",
    label: "Astra Clear (ONNX)",
    kokoroVoice: "af_heart",
    speedMultiplier: 1.0,
    languages: ["en"],
  },
  bright: {
    id: "bright",
    label: "Bright Navigator (ONNX)",
    kokoroVoice: "af_bella",
    speedMultiplier: 1.06,
    languages: ["en"],
  },
  calm: {
    id: "calm",
    label: "Calm Bridge (ONNX)",
    kokoroVoice: "bf_emma",
    speedMultiplier: 0.94,
    languages: ["en"],
  },
  warm: {
    id: "warm",
    label: "Warm Companion (ONNX)",
    kokoroVoice: "af_nicole",
    speedMultiplier: 0.98,
    languages: ["en"],
  },
  crisp: {
    id: "crisp",
    label: "Crisp Telemetry (ONNX)",
    kokoroVoice: "af_sky",
    speedMultiplier: 1.04,
    languages: ["en"],
  },
  narrator: {
    id: "narrator",
    label: "Station Narrator (ONNX)",
    kokoroVoice: "bm_george",
    speedMultiplier: 0.96,
    languages: ["en"],
  },
};

const SHARED_KOKORO_ENGINES = new Map<string, Promise<KokoroLikeEngine>>();
/** How the shared engines leave the pool that counts them. */
const SHARED_KOKORO_POOL_ENTRIES = new Map<string, () => void>();
/** The engines that have made a clause since they were loaded; the first one takes longer. */
const WARMED_KOKORO_ENGINES = new WeakSet<KokoroLikeEngine>();
/**
 * How long a letter takes an engine here, smoothed over the last pieces. Kept by the engine: the
 * daemon has a voice object for every request and one engine behind them all.
 */
const MS_PER_LETTER = new WeakMap<KokoroLikeEngine, number>();

/** Resolves an Astra voice design name or custom raw Kokoro voice ID to an ONNX voice profile. */
export function resolveOnnxVoicePreset(
  voiceOrDesign: string,
  language: LanguageCode = "en",
): { kokoroVoice: string; speedMultiplier: number } {
  void language;
  const key = voiceOrDesign.trim().toLowerCase();
  const preset = ONNX_VOICE_PRESETS[key];
  if (preset) {
    return { kokoroVoice: preset.kokoroVoice, speedMultiplier: preset.speedMultiplier };
  }
  return {
    kokoroVoice: voiceOrDesign.trim() || "af_heart",
    speedMultiplier: 1.0,
  };
}

function splitFirstClauseEarly(clause: string): string[] {
  const words = clause.split(/\s+/).filter(Boolean);
  if (words.length < 8) return [clause];

  const minSplit = 3;
  const maxSplit = Math.min(7, words.length - 1);
  // Prefer an early comma / dash pause boundary between words 3 and 7.
  for (let i = minSplit - 1; i < maxSplit; i += 1) {
    const w = words[i] ?? "";
    if (/[,—–]$/.test(w) || w === "—" || w === "–") {
      return [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")].filter(Boolean);
    }
  }
  // Next prefer splitting just before a coordinating conjunction between words 4 and 7.
  for (let i = minSplit; i < maxSplit; i += 1) {
    const w = (words[i] ?? "").toLowerCase();
    if (w === "and" || w === "but" || w === "so" || w === "while" || w === "because") {
      return [words.slice(0, i).join(" "), words.slice(i).join(" ")].filter(Boolean);
    }
  }
  // Fallback: flush after 6 words so first audio arrives rapidly without starving later context.
  return [words.slice(0, 6).join(" "), words.slice(6).join(" ")].filter(Boolean);
}

/** Every piece takes as long to make as about this many letters more: the silence around it. */
const LETTERS_PER_CALL = 20;
/** Room for a piece that takes longer than the ones before it did. */
const SLOWER_THAN_USUAL = 1.3;

/**
 * Whether she would fall silent before the whole of `clause` could be made. Only then is its
 * start worth cutting off and saying first: a phrase said in two pieces sounds broken.
 */
function runsOutBefore(engine: KokoroLikeEngine, clause: string, context?: SpeechContext): boolean {
  if (!context?.soundAheadMs) return true;
  const perLetter = MS_PER_LETTER.get(engine) ?? Number.POSITIVE_INFINITY;
  const needed = (clause.length + LETTERS_PER_CALL) * perLetter * SLOWER_THAN_USUAL;
  return context.soundAheadMs() < needed;
}

function noteTime(engine: KokoroLikeEngine, clause: string, tookMs: number): void {
  const now = tookMs / (clause.length + LETTERS_PER_CALL);
  const before = MS_PER_LETTER.get(engine) ?? now;
  MS_PER_LETTER.set(engine, before * 0.6 + now * 0.4);
}

/**
 * Splits input text along sentence/clause boundaries for low-latency CPU audio streaming. The
 * start of a long first clause is cut off as well, so sound begins sooner, unless
 * `firstClauseEarly` is false.
 */
export function splitStreamingClauses(
  text: string,
  options: { firstClauseEarly?: boolean } = {},
): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const raw = clean
    .split(/(?<=[.!?;:。！？])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (raw.length === 0) return [clean];
  if (options.firstClauseEarly === false) return raw;
  const first = raw[0];
  if (!first) return raw;
  return [...splitFirstClauseEarly(first), ...raw.slice(1)];
}

/**
 * Embedded Zero-Python Multi-Voice ONNX TTS Backend (`kokoro-js`).
 *
 * Lightweight CPU streaming winner: shares one cached ONNX Runtime session per
 * `(cacheDir, quantization)` across all voice presets (`0 MB` VRAM) and swaps
 * voice embeddings without allocating duplicate ~255 MB ORT sessions. The session lives in a
 * process of its own (kokoroProcess.ts), so making a clause stops nothing here.
 */
export class OnnxVoice implements VoiceBackend {
  readonly label: string;
  private readonly cacheDir: string;
  private readonly cacheKey: string;
  private readonly voice: string;
  private readonly speed: number;
  private readonly quantization: KokoroQuantization;
  private readonly usesSharedEngine: boolean;
  private readonly loadEngine: (cacheDir: string) => Promise<KokoroLikeEngine>;
  private readonly mayDownload: MayDownloadHelper;
  private readonly customEngine: boolean;
  private readonly resourceGovernorSource?: ResourceGovernor | (() => ResourceGovernor | null);
  private readonly onnxPoolSessionId: string;
  private engine: Promise<KokoroLikeEngine> | null = null;
  private synthesizing = false;

  static sharedCacheSize(): number {
    return SHARED_KOKORO_ENGINES.size;
  }

  static async disposeSharedEngines(): Promise<void> {
    const pendingList = [...SHARED_KOKORO_ENGINES.values()];
    SHARED_KOKORO_ENGINES.clear();
    for (const leavePool of SHARED_KOKORO_POOL_ENTRIES.values()) leavePool();
    SHARED_KOKORO_POOL_ENTRIES.clear();
    for (const pending of pendingList) {
      try {
        const instance = await pending;
        await disposeKokoro(instance);
      } catch {
        // Ignore teardown errors from failed loads.
      }
    }
  }

  constructor(options: {
    cacheDir: string;
    voice: string;
    speed: number;
    quantization?: KokoroQuantization;
    loadEngine?: (cacheDir: string) => Promise<KokoroLikeEngine>;
    shareSession?: boolean;
    /** Optional `ResourceGovernor` (or lazy getter) registering Kokoro in `onnxPool` for 5-min idle eviction. */
    resourceGovernor?: ResourceGovernor | (() => ResourceGovernor | null);
    /** Optional custom `onnxPool` session identifier (default `"voice:tts:kokoro"`). */
    onnxPoolSessionId?: string;
    /**
     * Whether Kokoro may be fetched from Hugging Face when it is not on disk: the user's own
     * yes. Without it (the default) only files already here are read.
     */
    mayDownload?: MayDownloadHelper;
  }) {
    this.cacheDir = options.cacheDir;
    this.voice = options.voice;
    // One that is no number would reach the model, and the length of every pause.
    this.speed = Number.isFinite(options.speed) ? options.speed : 1;
    this.quantization = options.quantization ?? "q8";
    this.cacheKey = `${resolve(options.cacheDir)}::${this.quantization}`;
    this.usesSharedEngine = options.shareSession ?? options.loadEngine === undefined;
    this.label = `embedded ONNX voice (${this.quantization})`;
    this.mayDownload = options.mayDownload ?? NEVER_DOWNLOAD;
    this.customEngine = options.loadEngine !== undefined;
    this.resourceGovernorSource = options.resourceGovernor;
    this.onnxPoolSessionId = options.onnxPoolSessionId ?? "voice:tts:kokoro";
    const mayDownload = this.mayDownload;
    const quant = this.quantization;
    this.loadEngine =
      options.loadEngine ??
      (async (dir) => {
        // Not here and not allowed: refused before the library is asked, so nothing is fetched.
        const files = kokoroFiles(quant);
        if (helperModelsMissing(["kokoro"], dir, mayDownload, () => files).length > 0) {
          throw new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]);
        }
        return loadKokoro({
          cacheDir: dir,
          quantization: quant,
          mayDownload: mayDownload("kokoro"),
        });
      });
  }

  supports(language: LanguageCode): boolean {
    const key = this.voice.trim().toLowerCase();
    const preset = ONNX_VOICE_PRESETS[key];
    if (preset) return preset.languages.includes(language);
    return (
      language === "en" ||
      (language === "ja" && key.startsWith("jf_")) ||
      (language === "zh" && key.startsWith("zf_"))
    );
  }

  /** True when the ONNX session is already loaded or shared in memory (hot worker reuse). */
  isWarm(): boolean {
    return this.engine !== null || (this.usesSharedEngine && SHARED_KOKORO_ENGINES.has(this.cacheKey));
  }

  async warm(options: { primeInference?: boolean } = {}): Promise<void> {
    const tts = await this.getEngine();
    // Its process may have ended since it was warmed: it is loaded and warmed again then.
    const warmed = WARMED_KOKORO_ENGINES.has(tts) && tts.isLoaded?.() !== false;
    // A sentence that came while it loaded is a better trial than one nobody hears, which it
    // would only have to wait for.
    if (options.primeInference === true && !warmed && !this.synthesizing) {
      WARMED_KOKORO_ENGINES.add(tts);
      const resolved = resolveOnnxVoicePreset(this.voice, "en");
      const pool = this.resolveOnnxPool();
      const runPrimer = () =>
        tts.generate("Hi.", {
          voice: resolved.kokoroVoice,
          speed: Math.max(0.5, Math.min(2.0, this.speed * resolved.speedMultiplier)),
        });
      try {
        if (pool) {
          await pool.withLease(this.onnxPoolSessionId, runPrimer);
        } else {
          await runPrimer();
        }
      } catch {
        WARMED_KOKORO_ENGINES.delete(tts);
      }
    }
  }

  /** Kokoro, while it is neither on this computer nor allowed to be downloaded. */
  modelsMissing(): readonly HelperModelKey[] {
    // An engine handed in from outside (tests, benchmarks) reads no model files of ours.
    if (this.customEngine) return [];
    const files = kokoroFiles(this.quantization);
    return helperModelsMissing(["kokoro"], this.cacheDir, this.mayDownload, () => files);
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: SpokenAudio[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
    }
    if (chunks.length === 0) {
      return { samples: new Float32Array(0), sampleRate: 24_000 };
    }
    const first = chunks[0];
    if (chunks.length === 1 && first) {
      return { samples: first.samples, sampleRate: first.sampleRate };
    }
    const sampleRate = first?.sampleRate ?? 24_000;
    const total = chunks.reduce((sum, chunk) => sum + chunk.samples.length, 0);
    const merged = new Float32Array(total);
    let cursor = 0;
    for (const chunk of chunks) {
      merged.set(chunk.samples, cursor);
      cursor += chunk.samples.length;
    }
    return { samples: merged, sampleRate };
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
    context?: SpeechContext,
  ): AsyncGenerator<SpokenAudioChunk> {
    if (!this.supports(language)) {
      throw new Error(
        `${this.label} does not bundle voices for "${language}"; route JA/ZH to Qwen3StreamingTtsBackend or FullVoice.`,
      );
    }
    const uncut = splitStreamingClauses(sentence, { firstClauseEarly: false });
    if (uncut.length === 0) return;
    this.synthesizing = true;
    const pool = this.resolveOnnxPool();
    try {
      const tts = await this.getEngine();
      // Asked only now: loading takes time, and what she still has to say runs out meanwhile.
      const clauses = runsOutBefore(tts, uncut[0] ?? "", context)
        ? splitStreamingClauses(sentence)
        : uncut;
      const runGenerate = async (
        clause: string,
        opts: { voice: string; speed: number; signal?: AbortSignal },
      ): Promise<{ audio: Float32Array; sampling_rate: number }> => {
        const generate = () => tts.generate(clause, opts);
        const sound = await (pool ? pool.withLease(this.onnxPoolSessionId, generate) : generate());
        WARMED_KOKORO_ENGINES.add(tts);
        return sound;
      };
      const resolved = resolveOnnxVoicePreset(this.voice, language);
      const speedScale =
        prosody?.speedScale !== undefined && Number.isFinite(prosody.speedScale)
          ? Math.max(0.75, Math.min(1.35, prosody.speedScale))
          : 1.0;
      const speed = Math.max(0.5, Math.min(2.0, this.speed * resolved.speedMultiplier * speedScale));
      const failures: unknown[] = [];
      for (let i = 0; i < clauses.length; i += 1) {
        const clause = clauses[i];
        if (!clause) continue;
        if (context?.signal?.aborted) return;
        try {
          const began = performance.now();
          const audio = await runGenerate(clause, {
            voice: resolved.kokoroVoice,
            speed,
            ...(context?.signal ? { signal: context.signal } : {}),
          });
          noteTime(tts, clause, performance.now() - began);
          const goesOn = i + 1 < clauses.length || context?.continues === true;
          const samples = trimSilence(
            audio.audio,
            audio.sampling_rate,
            pauseAfterMs(clause, goesOn) / speed,
          );
          yield {
            chunkIndex: i,
            text: clause,
            samples,
            sampleRate: audio.sampling_rate,
            cues: extractExpressiveCues(samples, audio.sampling_rate),
          };
        } catch (error) {
          if (error instanceof HelperModelNotDownloadedError) throw error;
          if (context?.signal?.aborted) return;
          // The clauses after it are still spoken.
          failures.push(error);
        }
      }
      // What could be said has been said; that a part of it is missing is told all the same.
      if (failures.length > 0) throw failures[0];
    } finally {
      this.synthesizing = false;
    }
  }

  async rest(): Promise<void> {
    const pending = this.engine;
    this.engine = null;
    // A shared engine stays for whichever voice speaks next, and so does its place in the pool,
    // which puts it away after a quiet while.
    if (this.usesSharedEngine) return;
    this.resolveOnnxPool()?.unregister(this.onnxPoolSessionId);
    if (pending) {
      try {
        const instance = await pending;
        await disposeKokoro(instance);
      } catch {
        // Ignore teardown errors from failed custom loaders.
      }
    }
  }

  restIfIdle(): Promise<void> {
    if (this.synthesizing) return Promise.resolve();
    return this.rest();
  }

  dispose(): Promise<void> {
    return this.rest();
  }

  private resolveOnnxPool() {
    const gov =
      typeof this.resourceGovernorSource === "function"
        ? this.resourceGovernorSource()
        : this.resourceGovernorSource;
    return gov?.onnxPool ?? null;
  }

  private async evictFromPool(): Promise<void> {
    const pending = this.engine;
    this.engine = null;
    if (this.usesSharedEngine) {
      const shared = SHARED_KOKORO_ENGINES.get(this.cacheKey);
      SHARED_KOKORO_POOL_ENTRIES.delete(this.cacheKey);
      if (shared) {
        SHARED_KOKORO_ENGINES.delete(this.cacheKey);
        try {
          const instance = await shared;
          await disposeKokoro(instance);
        } catch {
          // Ignore teardown errors from failed loads.
        }
      }
      return;
    }
    if (pending) {
      try {
        const instance = await pending;
        await disposeKokoro(instance);
      } catch {
        // Ignore teardown errors from failed loads.
      }
    }
  }

  private buildPoolRegistration(): OnnxPoolRegistration {
    const ramMb = this.quantization === "fp32" ? 420 : this.quantization === "q4" ? 180 : 255;
    return {
      id: this.onnxPoolSessionId,
      label: `Kokoro-82M TTS (${this.quantization}, ONNX)`,
      owner: "voice",
      executionProvider: "cpu",
      estimatedRamBytes: ramMb * MIB,
      estimatedVramBytes: 0,
      priority: 15,
      inUse: () => this.synthesizing,
      dispose: () => this.evictFromPool(),
    };
  }

  private registerPoolSession(): void {
    const pool = this.resolveOnnxPool();
    if (!pool) return;
    pool.register(this.buildPoolRegistration());
    if (!this.usesSharedEngine) return;
    SHARED_KOKORO_POOL_ENTRIES.set(this.cacheKey, () => pool.unregister(this.onnxPoolSessionId));
  }

  private async prepareAndLoadEngine(): Promise<KokoroLikeEngine> {
    const pool = this.resolveOnnxPool();
    const reg = this.buildPoolRegistration();
    if (pool) {
      await pool.prepareAllocation({
        id: reg.id,
        label: reg.label,
        estimatedRamBytes: reg.estimatedRamBytes,
      });
    }
    const instance = await this.loadEngine(this.cacheDir);
    this.registerPoolSession();
    return instance;
  }

  private getEngine(): Promise<KokoroLikeEngine> {
    if (this.usesSharedEngine) {
      let shared = SHARED_KOKORO_ENGINES.get(this.cacheKey);
      if (!shared) {
        shared = this.prepareAndLoadEngine();
        SHARED_KOKORO_ENGINES.set(this.cacheKey, shared);
        const created = shared;
        created.catch(() => {
          if (SHARED_KOKORO_ENGINES.get(this.cacheKey) === created) {
            SHARED_KOKORO_ENGINES.delete(this.cacheKey);
          }
        });
      } else {
        this.registerPoolSession();
      }
      this.engine = shared;
      return shared;
    }

    if (!this.engine) {
      const pending = this.prepareAndLoadEngine();
      this.engine = pending;
      pending.catch(() => {
        if (this.engine === pending) this.engine = null;
      });
    } else {
      this.resolveOnnxPool()?.touch(this.onnxPoolSessionId);
    }
    return this.engine;
  }
}

export interface VoiceShootoutEntry {
  id: "kokoro-82m" | "qwen3-tts-0.6b";
  tier: "lightweight-cpu" | "multilingual-streaming";
  license: "Apache-2.0";
  pythonRequired: false;
  languages: readonly LanguageCode[];
  approxFootprintMb: number;
  strengths: string;
}

/** Winning zero-Python local TTS backends retained after real-hardware shootout pruning. */
export const ONNX_SHOOTOUT_CATALOG: readonly VoiceShootoutEntry[] = [
  {
    id: "kokoro-82m",
    tier: "lightweight-cpu",
    license: "Apache-2.0",
    pythonRequired: false,
    languages: ["en"],
    approxFootprintMb: 88,
    strengths: "Quantized CPU ONNX via kokoro-js in its own process (0 MB VRAM, clause streaming, EN).",
  },
  {
    id: "qwen3-tts-0.6b",
    tier: "multilingual-streaming",
    license: "Apache-2.0",
    pythonRequired: false,
    languages: ["en", "ja", "zh"],
    approxFootprintMb: 620,
    strengths: "LAN-gated chunked PCM streaming + native EN/JA/ZH code-switching + 3s zero-shot clone.",
  },
];

// --- Lightweight CPU Streaming TTS Adapters (Kyutai Pocket TTS / Kokoro-82M) ---

export type LightweightCpuTtsId = "pocket-tts" | "kokoro-82m";

export const DEFAULT_EN_CPU_TTS_PRESET: LightweightCpuTtsId = "pocket-tts";
export const FALLBACK_EN_CPU_TTS_PRESET: LightweightCpuTtsId = "kokoro-82m";

export interface LightweightCpuTtsDescriptor {
  id: LightweightCpuTtsId;
  label: string;
  license: "MIT" | "Apache-2.0";
  defaultEnPreset: boolean;
  vramMb: 0;
  approxCpuRamMb: number;
  sampleRate: number;
  supportsStreamingChunks: true;
  supportsVoiceConditioning: boolean;
  languages: readonly LanguageCode[];
  notes: string;
}

/** Promoted zero-Python CPU-only streaming TTS preset catalog (0 MB VRAM). */
export const LIGHTWEIGHT_CPU_TTS_CATALOG: readonly LightweightCpuTtsDescriptor[] = [
  {
    id: "pocket-tts",
    label: "Kyutai Pocket TTS 100M (ONNX/Rust CPU)",
    license: "MIT",
    defaultEnPreset: true,
    vramMb: 0,
    approxCpuRamMb: 220,
    sampleRate: 24_000,
    supportsStreamingChunks: true,
    supportsVoiceConditioning: true,
    languages: ["en"],
    notes:
      "Promoted EN CPU default preset (MIT, <= 250 MiB RAM, 0 MB VRAM, sub-100ms streaming with optional voice conditioning); falls back cleanly to Kokoro-82M q8 if ONNX assets are not yet downloaded.",
  },
  {
    id: "kokoro-82m",
    label: "Kokoro-82M q8 (ONNX CPU)",
    license: "Apache-2.0",
    defaultEnPreset: false,
    vramMb: 0,
    approxCpuRamMb: 255,
    sampleRate: 24_000,
    supportsStreamingChunks: true,
    supportsVoiceConditioning: false,
    languages: ["en"],
    notes:
      "Selectable CPU ONNX preset and automatic fallback synthesizer with shared session pooling.",
  },
];

export interface CpuTtsStreamRunner {
  synthesizeClause(
    text: string,
    options: {
      language: LanguageCode;
      voice: string;
      speed: number;
      referenceAudio?: Float32Array;
      referenceSampleRate?: number;
    },
  ): AsyncIterable<SpokenAudio> | Promise<SpokenAudio>;
  warm?(): Promise<void>;
  dispose?(): Promise<void>;
}

function assertPrivateCpuTtsEndpoint(endpointUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error(`Invalid CPU TTS endpoint URL "${endpointUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported CPU TTS endpoint scheme "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("CPU TTS endpoint URL must not embed credentials.");
  }
  if (!isPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refusing non-LAN CPU TTS endpoint host "${parsed.hostname}"; only loopback/private LAN hosts are allowed.`,
    );
  }
  return parsed;
}

function decodePcm16Le(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function encodePcm16LeBase64(samples: Float32Array): string {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return buf.toString("base64");
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

export interface PocketTtsOptions {
  voice?: string;
  speed?: number;
  sampleRate?: number;
  /** Optional loopback/private-LAN Pocket TTS HTTP streaming server. */
  endpointUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  /** Optional in-process CPU runner for embedded or unit-tested execution. */
  runner?: CpuTtsStreamRunner;
  languages?: readonly LanguageCode[];
}

/**
 * Lightweight CPU-only Pocket TTS streaming backend (`0 MB` VRAM).
 * Supports clause-by-clause / chunked PCM16 streaming and optional voice conditioning
 * with automatic 0.5 s trailing silence padding.
 */
export class PocketTtsStreamingBackend implements VoiceBackend {
  readonly label = "pocket-tts (CPU stream)";
  readonly vramBytes = 0;
  private readonly voice: string;
  private readonly speed: number;
  private readonly sampleRate: number;
  private readonly baseUrl: URL | null;
  private readonly authToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runner?: CpuTtsStreamRunner;
  private readonly supportedLanguages: ReadonlySet<LanguageCode>;
  private referenceClip: { samples: Float32Array; sampleRate: number } | null = null;

  constructor(options: PocketTtsOptions = {}) {
    this.voice = options.voice?.trim() || "alba";
    this.speed = Math.max(0.5, Math.min(2.0, options.speed ?? 1.0));
    this.sampleRate = options.sampleRate ?? 24_000;
    this.baseUrl = options.endpointUrl ? assertPrivateCpuTtsEndpoint(options.endpointUrl) : null;
    this.authToken = options.authToken;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.runner = options.runner;
    this.supportedLanguages = new Set(options.languages ?? ["en"]);
    if (!this.baseUrl && !this.runner) {
      throw new Error("PocketTtsStreamingBackend requires either an in-process runner or a local endpointUrl.");
    }
  }

  supports(language: LanguageCode): boolean {
    return this.supportedLanguages.has(language);
  }

  /** Registers an optional conditioning clip with default 0.5 s trailing silence padding. */
  setReferenceClip(
    samples: Float32Array,
    sampleRate: number,
    trailingSilenceSec = DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  ): void {
    this.referenceClip = {
      samples: padTrailingSilence(samples, sampleRate, trailingSilenceSec),
      sampleRate,
    };
  }

  clearReferenceClip(): void {
    this.referenceClip = null;
  }

  async warm(): Promise<void> {
    if (this.runner?.warm) {
      await this.runner.warm();
      return;
    }
    if (this.baseUrl) {
      const headers: Record<string, string> = {};
      if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;
      const res = await this.fetchImpl(new URL("/health", this.baseUrl).toString(), {
        method: "GET",
        headers,
      });
      if (!res.ok) throw new Error(`${this.label} warmup failed with HTTP ${res.status}.`);
    }
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
  ): AsyncGenerator<SpokenAudioChunk> {
    if (!this.supports(language)) {
      throw new Error(`${this.label} does not support language "${language}".`);
    }
    const clauses = splitStreamingClauses(sentence);
    if (clauses.length === 0) return;
    const speedScale =
      prosody?.speedScale !== undefined && Number.isFinite(prosody.speedScale)
        ? Math.max(0.75, Math.min(1.35, prosody.speedScale))
        : 1.0;
    const effectiveSpeed = Math.max(0.5, Math.min(2.0, this.speed * speedScale));

    let chunkIndex = 0;
    for (const clause of clauses) {
      if (this.runner) {
        const out = this.runner.synthesizeClause(clause, {
          language,
          voice: this.voice,
          speed: effectiveSpeed,
          ...(this.referenceClip
            ? {
                referenceAudio: this.referenceClip.samples,
                referenceSampleRate: this.referenceClip.sampleRate,
              }
            : {}),
        });
        if (isAsyncIterable<SpokenAudio>(out)) {
          for await (const frame of out) {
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
          yield {
            chunkIndex,
            text: clause,
            samples: audio.samples,
            sampleRate: audio.sampleRate,
            cues: extractExpressiveCues(audio.samples, audio.sampleRate),
          };
          chunkIndex += 1;
        }
        continue;
      }

      if (!this.baseUrl) continue;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;
      const res = await this.fetchImpl(new URL("/v1/tts/stream", this.baseUrl).toString(), {
        method: "POST",
        headers,
        body: JSON.stringify({
          engine: "pocket-tts",
          device: "cpu",
          text: clause,
          language,
          voice: this.voice,
          speed: this.speed,
          sample_rate: this.sampleRate,
          format: "pcm_s16le",
          ...(this.referenceClip
            ? {
                reference_pcm_s16le_base64: encodePcm16LeBase64(this.referenceClip.samples),
                reference_sample_rate: this.referenceClip.sampleRate,
              }
            : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`${this.label} synthesis failed with HTTP ${res.status}.`);
      }
      if (!res.body) {
        const samples = decodePcm16Le(new Uint8Array(await res.arrayBuffer()));
        yield {
          chunkIndex,
          text: clause,
          samples,
          sampleRate: this.sampleRate,
          cues: extractExpressiveCues(samples, this.sampleRate),
        };
        chunkIndex += 1;
        continue;
      }

      const reader = res.body.getReader();
      let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const combined = new Uint8Array(carry.byteLength + value.byteLength);
        combined.set(carry, 0);
        combined.set(value, carry.byteLength);
        const evenLen = combined.byteLength - (combined.byteLength % 2);
        carry = combined.slice(evenLen);
        if (evenLen === 0) continue;
        const samples = decodePcm16Le(combined.subarray(0, evenLen));
        yield {
          chunkIndex,
          text: clause,
          samples,
          sampleRate: this.sampleRate,
          cues: extractExpressiveCues(samples, this.sampleRate),
        };
        chunkIndex += 1;
      }
    }
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: SpokenAudio[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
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

  async rest(): Promise<void> {
    await this.runner?.dispose?.();
  }

  async dispose(): Promise<void> {
    this.referenceClip = null;
    await this.rest();
  }
}
