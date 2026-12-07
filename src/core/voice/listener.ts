import { AutoModel, env, pipeline, Tensor } from "@huggingface/transformers";
import {
  extractVoicePrint,
  type HouseholdIsolationManager,
  type HouseholdProfile,
} from "../household.ts";
import {
  computeRms,
  type BargeInController,
  type BargeInEvent,
  type NlmsEchoCanceller,
} from "./aec.ts";
import type { Qwen3AsrMultilingualClient } from "./experimentalMultilingualVoice.ts";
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

export interface MoonshineStreamingEvent {
  text: string;
  stablePrefix: string;
  delta: string;
  isFinal: boolean;
  audioDurationMs: number;
  modelId: string;
}

export interface MoonshineV2StreamingGateOptions {
  tier?: MoonshineV2ModelTier;
  sampleRate?: number;
  /** Minimum new audio ms before re-evaluating streaming partial decode (default 160 ms). */
  hopMs?: number;
  /** Minimum active RMS level when explicit Silero-VAD probability is omitted (default 0.015). */
  minSpeechRms?: number;
  /** Trailing silence ms required to commit a final utterance (default 480 ms). */
  endSilenceMs?: number;
  /** Number of consecutive hypotheses that must agree on a token prefix before committing it (default 2). */
  stabilityWindow?: number;
  decodeWindow: (pcm16k: Float32Array) => Promise<string>;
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
 * Moonshine v2 Streaming ASR Gate:
 * Buffers 16 kHz microphone frames, gates decoding on VAD/RMS speech activity,
 * stabilizes streaming partials across consecutive hop windows, and commits
 * finalized utterances once end-of-speech silence elapses.
 */
export class MoonshineV2StreamingGate {
  readonly modelId: string;
  private readonly sampleRate: number;
  private readonly hopSamples: number;
  private readonly minSpeechRms: number;
  private readonly endSilenceMs: number;
  private readonly stabilityWindow: number;
  private readonly decodeWindow: (pcm16k: Float32Array) => Promise<string>;
  private readonly onPartial?: (event: MoonshineStreamingEvent) => void;
  private readonly onFinal?: (event: MoonshineStreamingEvent) => void;

  private active = false;
  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private samplesSinceDecode = 0;
  private silenceMs = 0;
  private recentHypotheses: string[] = [];
  private committedPrefix = "";

  constructor(options: MoonshineV2StreamingGateOptions) {
    this.modelId = MOONSHINE_V2_STT_MODELS[options.tier ?? "small"];
    this.sampleRate = options.sampleRate ?? SAMPLE_RATE;
    this.hopSamples = Math.max(320, Math.round((this.sampleRate * (options.hopMs ?? 160)) / 1000));
    this.minSpeechRms = Math.max(0.002, options.minSpeechRms ?? 0.015);
    this.endSilenceMs = Math.max(120, options.endSilenceMs ?? 480);
    this.stabilityWindow = Math.max(1, Math.min(5, options.stabilityWindow ?? 2));
    this.decodeWindow = options.decodeWindow;
    this.onPartial = options.onPartial;
    this.onFinal = options.onFinal;
  }

  get isSpeaking(): boolean {
    return this.active;
  }

  reset(): void {
    this.active = false;
    this.chunks = [];
    this.totalSamples = 0;
    this.samplesSinceDecode = 0;
    this.silenceMs = 0;
    this.recentHypotheses = [];
    this.committedPrefix = "";
  }

  private mergeBuffer(): Float32Array {
    const out = new Float32Array(this.totalSamples);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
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

    this.chunks.push(new Float32Array(samples));
    this.totalSamples += samples.length;
    this.samplesSinceDecode += samples.length;

    if (voiced) {
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
      if (this.silenceMs >= this.endSilenceMs) {
        return this.flush();
      }
    }

    if (this.samplesSinceDecode < this.hopSamples) return null;
    this.samplesSinceDecode = 0;

    const hypothesis = (await this.decodeWindow(this.mergeBuffer())).trim();
    if (!hypothesis) return null;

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
        stable = prefix;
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

  async flush(): Promise<MoonshineStreamingEvent | null> {
    if (!this.active || this.totalSamples === 0) {
      this.reset();
      return null;
    }
    const audio = this.mergeBuffer();
    const durationMs = Math.round((audio.length / this.sampleRate) * 1000);
    const prevCommitted = this.committedPrefix;
    this.reset();

    const finalText = (await this.decodeWindow(audio)).trim();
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

export type ListenState = "listening" | "hearing" | "transcribing";

export interface ListenerUtteranceAudioStats {
  signalRms: number;
  noiseFloorRms: number;
  speakerCosine?: number;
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
   * Optional household speaker isolation manager. When enabled, identifies the speaker's
   * voice-print locally and forwards the matched `HouseholdProfile` (or null) to `onUtterance`.
   */
  household?: HouseholdIsolationManager;
  /** Optional software NLMS echo canceller applied while `guarded` (speaker playing) is active. */
  aec?: NlmsEchoCanceller;
  /** Supplies matching 16 kHz speaker playback reference frames for `aec`. */
  getRefFrame?: (sampleCount: number) => Float32Array | null;
  /** Optional sub-150ms barge-in controller evaluated per 32ms frame while speaking. */
  bargeIn?: BargeInController;
  /** Optional callback invoked when `bargeIn` triggers an interruption. */
  onBargeIn?: (event: BargeInEvent) => void;
  onUtterance(
    text: string,
    sttMs?: number,
    speaker?: HouseholdProfile | null,
    audioStats?: ListenerUtteranceAudioStats,
  ): void;
  onError(message: string): void;
}

interface VadModel {
  (inputs: Record<string, Tensor>): Promise<{ output: Tensor; stateN: Tensor }>;
}
type Transcriber = (
  audio: Float32Array,
  options?: { language: string; task: "transcribe" },
) => Promise<{ text: string } | { text: string }[]>;

/**
 * Hears the user. Microphone audio comes in as a stream; a voice detector finds where
 * speech starts and stops, and each finished utterance is turned into text. Everything
 * runs on this computer.
 */
export class Listener {
  private readonly options: ListenerOptions;
  private models: Promise<{ vad: VadModel; transcribe: Transcriber }> | null = null;
  private vadState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
  private readonly sampleRateTensor = new Tensor(
    "int64",
    BigInt64Array.from([BigInt(SAMPLE_RATE)]),
    [],
  );
  private leftover = new Float32Array(0);
  private preRoll: Float32Array[] = [];
  private utterance: Float32Array[] = [];
  private recording = false;
  private speechMs = 0;
  private silenceMs = 0;
  private announcedStart = false;
  /** While she is talking, her own voice may leak into the microphone: be harder to trigger. */
  private guarded = false;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private epoch = 0;
  /** Rolling ambient room noise floor RMS tracked on unvoiced frames for wake-room SNR gating. */
  private noiseFloorRms = 0.006;

  constructor(options: ListenerOptions) {
    this.options = options;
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
    const epoch = this.epoch;
    this.chain = this.chain
      .then(() => (epoch === this.epoch ? this.process(samples, epoch) : undefined))
      .finally(() => {
        this.queued -= 1;
      })
      .catch((error: unknown) => {
        this.options.onError(error instanceof Error ? error.message : String(error));
      });
  }

  /** Drops anything half-heard, for when the microphone is switched off. */
  reset(): void {
    this.epoch += 1;
    this.leftover = new Float32Array(0);
    this.preRoll = [];
    this.utterance = [];
    this.recording = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.announcedStart = false;
    this.vadState = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    this.options.streamingAsrGate?.reset();
  }

  private load(): Promise<{ vad: VadModel; transcribe: Transcriber }> {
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
      this.models = loadFromVerifiedHub(env, options, async () => {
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
        return { vad, transcribe };
      });
      this.models.catch(() => {
        this.models = null;
      });
    }
    return this.models;
  }

  private async process(samples: Float32Array, epoch: number): Promise<void> {
    const { vad } = await this.load();
    if (epoch !== this.epoch) return; // the microphone was switched off meanwhile
    const joined = new Float32Array(this.leftover.length + samples.length);
    joined.set(this.leftover);
    joined.set(samples, this.leftover.length);

    let offset = 0;
    for (; offset + FRAME <= joined.length; offset += FRAME) {
      let frame: Float32Array = joined.slice(offset, offset + FRAME);
      if (this.guarded && this.options.aec && this.options.getRefFrame) {
        const ref = this.options.getRefFrame(frame.length);
        if (ref && ref.length > 0) {
          frame = this.options.aec.process(frame, ref);
        }
      }
      const result = await vad({
        input: new Tensor("float32", frame, [1, FRAME]),
        sr: this.sampleRateTensor,
        state: this.vadState,
      });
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
    if (this.guarded && this.options.aec && this.options.getRefFrame) {
      const ref = this.options.getRefFrame(frame.length);
      if (ref && ref.length > 0) {
        effective = this.options.aec.process(frame, ref);
      }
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
          this.utterance = [...this.preRoll, frame];
          this.preRoll = [];
          this.speechMs = FRAME_MS;
          this.silenceMs = 0;
        } else {
          this.utterance.push(frame);
          this.speechMs += FRAME_MS;
          this.silenceMs = 0;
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
      // Only once it is clearly speech, not a click or a cough, does it count as talking.
      if (!this.announcedStart && this.speechMs >= (this.guarded ? 480 : MIN_SPEECH_MS)) {
        this.announcedStart = true;
        this.options.onState("hearing");
        this.options.onSpeechStart();
      }
    } else {
      this.silenceMs += FRAME_MS;
    }

    const tooLong = this.utterance.length * FRAME_MS >= MAX_UTTERANCE_MS;
    if (this.silenceMs < END_SILENCE_MS && !tooLong) return;

    const frames = this.utterance;
    const wasSpeech = this.announcedStart;
    this.recording = false;
    this.utterance = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.announcedStart = false;
    if (!wasSpeech) return;

    this.options.onState("transcribing");
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((part, index) => audio.set(part, index * FRAME));
    let text: string;
    let sttMs: number;
    try {
      if (this.options.onUtteranceAudio && (await this.options.onUtteranceAudio(audio))) {
        return;
      }
      const sttStart = Date.now();
      if (this.options.multilingualAsrClient) {
        const asrResult = await this.options.multilingualAsrClient.transcribePcm(audio, SAMPLE_RATE);
        sttMs = Date.now() - sttStart;
        text = asrResult.text.trim();
      } else {
        const { transcribe } = await this.load();
        const { language } = this.options;
        // Naming the language stops the recogniser guessing, which it does badly on short phrases.
        const result = await (language === null
          ? transcribe(audio)
          : transcribe(audio, { language, task: "transcribe" }));
        sttMs = Date.now() - sttStart;
        text = (Array.isArray(result) ? (result[0]?.text ?? "") : result.text).trim();
      }
    } finally {
      // Whatever happened, she is listening again; the window must not stay on "working it out".
      if (epoch === this.epoch) this.options.onState("listening");
    }
    if (epoch !== this.epoch) return;
    // Recognisers label silence and noise with bracketed tags; those are not words.
    // Permit 1-char CJK utterances alongside 2+ alphanumeric words so short CJK wake names never drop.
    if (hasRecognizedSpeechText(text)) {
      const speaker = this.options.household?.enabled
        ? this.options.household.identifySpeaker(extractVoicePrint(audio))
        : undefined;
      const audioStats: ListenerUtteranceAudioStats = {
        signalRms: computeRms(audio),
        noiseFloorRms: this.noiseFloorRms,
      };
      this.options.onUtterance(text, sttMs, speaker, audioStats);
    }
  }
}
