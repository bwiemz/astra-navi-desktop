import type * as TransformersModule from "@huggingface/transformers";
import {
  HELPER_MODELS,
  HelperModelNotDownloadedError,
  helperModelsMissing,
  NEVER_DOWNLOAD,
  type MayDownloadHelper,
} from "./helperModels.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type ResourceGovernor,
} from "./resourceGovernor.ts";
import { loadFromVerifiedHub } from "./verifiedHub.ts";

const MULTILINGUAL_STT_MODEL = HELPER_MODELS.whisper.repo;
export const ONNX_POOL_TRANSCRIBER_ID = "transcriber:whisper";
/** Conservative CPU RAM footprint estimate for Whisper Small fp32/q8 ONNX ASR pipeline. */
export const ESTIMATED_TRANSCRIBER_RAM_BYTES = 360 * MIB;

let transformersPromise: Promise<typeof TransformersModule> | null = null;

function loadTransformers(): Promise<typeof TransformersModule> {
  transformersPromise ??= import("@huggingface/transformers").catch((error: unknown) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}

/**
 * Turns a stretch of recorded sound into words, in whatever language it is in. Used for
 * what the PC played, which need not be the language she and the user speak. The model
 * (the same multilingual one her ears use for Japanese and Chinese) is loaded when first
 * needed and let go after a few quiet minutes. It is fetched from Hugging Face only once the
 * user has allowed it (`helperModels.whisper`); a copy already on this computer is used
 * without asking. Until then a clip is refused, in words that say what it needs.
 */

interface Recogniser {
  (
    audio: Float32Array,
    options: {
      chunk_length_s?: number;
      stride_length_s?: number;
      task: "transcribe" | "translate";
      language?: string;
      no_repeat_ngram_size?: number;
      max_new_tokens?: number;
    },
  ): Promise<{ text: string } | { text: string }[]>;
  processor(audio: Float32Array): Promise<{ input_features: unknown }>;
  tokenizer: { model: { convert_tokens_to_ids(tokens: string[]): number[] } };
  model(
    inputs: Record<string, unknown>,
  ): Promise<{ logits: { dims: number[]; data: Float32Array } }>;
}

export interface ClipProcessOptions {
  /** `"transcribe"` preserves original language; `"translate"` translates speech into English. */
  task?: "transcribe" | "translate";
  /** Explicit Whisper language code (e.g. `"ja"`, `"en"`), or `"auto"` / omitted to auto-detect. */
  language?: string;
  /** When translating non-English speech, also run a transcribe pass to return original-language text. */
  includeOriginal?: boolean;
  /** Suppresses Whisper repetition loops on BGM/SFX when > 0. */
  noRepeatNgramSize?: number;
  /** Caps generated tokens per segment to prevent runaway hallucinations. */
  maxNewTokens?: number;
}

export interface ClipProcessResult {
  text: string;
  originalText: string | null;
  language: string | null;
  task: "transcribe" | "translate";
  translated: boolean;
  latencyMs: number;
}

/**
 * The languages she tells apart by ear. The recogniser knows about a hundred; these are
 * the ones a stream, a game or a call is most likely to be in.
 */
const LANGUAGES_BY_EAR = [
  "en", "ja", "zh", "ko", "es", "fr", "de", "ru", "pt", "it", "id", "vi", "th", "hi", "ar", "tr", "pl", "nl", "uk",
] as const; // prettier-ignore
const RATE = 16_000;

const REST_AFTER_MS = DEFAULT_ONNX_IDLE_EVICT_MS;

/** Recognisers label silence and noise with bracketed tags; those are not words. */
export function withoutSoundTags(text: string): string {
  return text
    .replace(/\[[^\]]{0,40}\]|\([^)]{0,40}\)|♪+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The stretch of the given length with the most sound in it: speech rather than a lead-in of silence. */
export function loudestStretch(samples: Float32Array, length: number): Float32Array {
  if (samples.length <= length) return samples;
  const block = RATE; // compared second by second
  let bestStart = 0;
  let bestEnergy = -1;
  for (let start = 0; start + length <= samples.length; start += block) {
    let energy = 0;
    for (let index = start; index < start + length; index += 16) {
      const value = samples[index] ?? 0;
      energy += value * value;
    }
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }
  return samples.subarray(bestStart, bestStart + length);
}

export interface ClipTranscriberOptions {
  mayDownload?: MayDownloadHelper;
  /** Optional `ResourceGovernor` whose shared `onnxPool` tracks & caps Whisper Small session RAM. */
  resourceGovernor?: ResourceGovernor;
  /** Optional custom recogniser loader (primarily for deterministic offline tests). */
  loader?: () => Promise<Recogniser>;
}

export class ClipTranscriber {
  private readonly cacheDir: string;
  private model: Promise<Recogniser> | null = null;
  private modelLoaded = false;
  private restTimer: NodeJS.Timeout | null = null;
  private busy = 0;
  private readonly mayDownload: MayDownloadHelper;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly customLoader?: () => Promise<Recogniser>;

  /** @param options.mayDownload The user's yes to fetching the model; never by default. */
  constructor(cacheDir: string, options: ClipTranscriberOptions = {}) {
    this.cacheDir = cacheDir;
    this.mayDownload = options.mayDownload ?? NEVER_DOWNLOAD;
    this.resourceGovernor = options.resourceGovernor;
    this.customLoader = options.loader;
  }

  /** True while the model is neither on this computer nor allowed to be downloaded. */
  modelMissing(): boolean {
    return helperModelsMissing(["whisper"], this.cacheDir, this.mayDownload).length > 0;
  }

  /** True once Whisper Small has finished loading into RAM. */
  isLoaded(): boolean {
    return this.modelLoaded;
  }

  /** Pre-loads Whisper Small into RAM so live captions start with minimal first-utterance latency. */
  async warm(): Promise<void> {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    await this.load();
  }

  /** The words in the clip (16 kHz, one channel), or "" when there are none. */
  async transcribe(samples: Float32Array): Promise<string> {
    const result = await this.process(samples, { task: "transcribe", language: "auto" });
    return result.text;
  }

  /**
   * Transcribes or translates a 16 kHz mono clip in RAM using Whisper Small.
   * Supports explicit source languages (e.g. `"ja"`), auto-detection via `languageOf`,
   * `task: "translate"` (into English), and optional dual-line original-language output.
   */
  async process(
    samples: Float32Array,
    options: ClipProcessOptions = {},
  ): Promise<ClipProcessResult> {
    this.busy += 1;
    if (this.restTimer) clearTimeout(this.restTimer);
    const startedAt = Date.now();
    let leased = false;
    try {
      const recognise = await this.load();
      leased = this.resourceGovernor?.onnxPool.acquire(ONNX_POOL_TRANSCRIBER_ID) ?? false;
      const forcedLang =
        typeof options.language === "string" &&
        options.language.trim().length > 0 &&
        options.language.trim().toLowerCase() !== "auto"
          ? options.language.trim().toLowerCase()
          : null;
      const language = forcedLang ?? (await this.languageOf(recognise, samples));
      const requestedTask = options.task ?? "transcribe";
      // Translating English into English adds distortion; keep English as straight transcription.
      const effectiveTask: "transcribe" | "translate" =
        requestedTask === "translate" && language === "en" ? "transcribe" : requestedTask;
      const longClip = samples.length > 28 * RATE;
      const decodeOpts = {
        ...(longClip ? { chunk_length_s: 30, stride_length_s: 5 } : {}),
        ...(language ? { language } : {}),
        ...(options.noRepeatNgramSize && options.noRepeatNgramSize > 0
          ? { no_repeat_ngram_size: options.noRepeatNgramSize }
          : {}),
        ...(options.maxNewTokens && options.maxNewTokens > 0
          ? { max_new_tokens: options.maxNewTokens }
          : {}),
      };
      const primary = await recognise(samples, {
        ...decodeOpts,
        task: effectiveTask,
      });
      const text = withoutSoundTags(
        Array.isArray(primary) ? (primary[0]?.text ?? "") : primary.text,
      );
      let originalText: string | null = null;
      if (
        text.length > 0 &&
        effectiveTask === "translate" &&
        options.includeOriginal === true &&
        language !== null &&
        language !== "en"
      ) {
        const orig = await recognise(samples, {
          ...decodeOpts,
          task: "transcribe",
        });
        const cleanedOrig = withoutSoundTags(
          Array.isArray(orig) ? (orig[0]?.text ?? "") : orig.text,
        );
        if (cleanedOrig && cleanedOrig.toLowerCase() !== text.toLowerCase()) {
          originalText = cleanedOrig;
        }
      }
      return {
        text,
        originalText,
        language,
        task: effectiveTask,
        translated: effectiveTask === "translate",
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    } finally {
      if (leased) this.resourceGovernor?.onnxPool.release(ONNX_POOL_TRANSCRIBER_ID);
      this.busy -= 1;
      if (this.busy === 0) {
        this.restTimer = setTimeout(() => void this.rest(), REST_AFTER_MS);
        this.restTimer.unref();
      }
    }
  }

  /**
   * Which language the clip is spoken in, by the recogniser's own first guess: it is
   * shown the loudest stretch and asked which language mark it would begin with. Left
   * unsaid, it would hear everything as English.
   */
  private async languageOf(recognise: Recogniser, samples: Float32Array): Promise<string | null> {
    try {
      const marks = LANGUAGES_BY_EAR.map((code) => `<|${code}|>`);
      const ids = recognise.tokenizer.model.convert_tokens_to_ids(marks);
      const [start] = recognise.tokenizer.model.convert_tokens_to_ids(["<|startoftranscript|>"]);
      if (start === undefined) return null;
      const { Tensor } = await loadTransformers();
      const { input_features } = await recognise.processor(loudestStretch(samples, 20 * RATE));
      const { logits } = await recognise.model({
        input_features,
        decoder_input_ids: new Tensor("int64", BigInt64Array.from([BigInt(start)]), [1, 1]),
      });
      const vocabulary = logits.dims[logits.dims.length - 1] ?? 0;
      let best: string | null = null;
      let bestScore = -Infinity;
      ids.forEach((id, index) => {
        const score = id < vocabulary ? (logits.data[id] ?? -Infinity) : -Infinity;
        if (score > bestScore) {
          bestScore = score;
          best = LANGUAGES_BY_EAR[index] ?? null;
        }
      });
      return best;
    } catch (error) {
      console.warn("[transcriber] the language could not be told:", error);
      return null;
    }
  }

  async rest(): Promise<void> {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    if (this.busy > 0 || !this.model) return;
    const loaded = this.model;
    this.model = null;
    this.modelLoaded = false;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_TRANSCRIBER_ID);
    await loaded
      .then((recognise) => (recognise as unknown as { dispose?(): Promise<void> }).dispose?.())
      .catch(() => undefined);
  }

  private load(): Promise<Recogniser> {
    if (!this.model) {
      // Not here and not allowed: refused before the library is asked, so nothing is fetched.
      if (!this.customLoader && this.modelMissing()) {
        return Promise.reject(
          new HelperModelNotDownloadedError("Turning recorded sound into words", ["whisper"]),
        );
      }
      // Only the pinned files of the model, each checked against its digest (verifiedHub.ts);
      // one that is missing or does not match is fetched only once the user has allowed it.
      const loading = (async (): Promise<Recogniser> => {
        await this.resourceGovernor?.onnxPool.prepareAllocation({
          id: ONNX_POOL_TRANSCRIBER_ID,
          label: "ClipTranscriber (Whisper Small)",
          estimatedRamBytes: ESTIMATED_TRANSCRIBER_RAM_BYTES,
        });
        if (this.customLoader) {
          return this.customLoader();
        }
        const { env, pipeline } = await loadTransformers();
        return loadFromVerifiedHub(
          env,
          {
            repos: [MULTILINGUAL_STT_MODEL],
            cacheDir: this.cacheDir,
            mayDownload: this.mayDownload("whisper"),
          },
          () =>
            pipeline("automatic-speech-recognition", MULTILINGUAL_STT_MODEL, {
              device: "cpu",
              dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
            }) as unknown as Promise<Recogniser>,
        );
      })();
      this.model = loading;
      loading.then(
        () => {
          if (this.model !== loading) return;
          this.modelLoaded = true;
          this.resourceGovernor?.onnxPool.register({
            id: ONNX_POOL_TRANSCRIBER_ID,
            label: "ClipTranscriber (Whisper Small)",
            owner: "transcriber",
            executionProvider: "cpu",
            estimatedRamBytes: ESTIMATED_TRANSCRIBER_RAM_BYTES,
            estimatedVramBytes: 0,
            idleEvictMs: REST_AFTER_MS,
            priority: 15,
            dispose: () => this.rest(),
          });
        },
        () => {
          if (this.model === loading) {
            this.model = null;
            this.modelLoaded = false;
          }
        },
      );
    }
    return this.model;
  }
}
