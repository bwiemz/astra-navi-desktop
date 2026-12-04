import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import { LANGUAGES, type LanguageCode } from "../languages.ts";
import type {
  ParalinguisticCue,
  S2sStreamChunk,
  StreamingS2sTransport,
} from "../multimodal.ts";
import {
  DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  encodePcm16Wav,
  padTrailingSilence,
} from "../voiceCloneStudio.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import type { SpokenAudio, VoiceBackend } from "./backend.ts";
import { extractExpressiveCues } from "./expressiveAudio.ts";
import { sameOriginRedirectsOnly } from "../sameOriginFetch.ts";

/**
 * Experimental Multilingual Streaming GPU Voice & Full-Duplex R&D Backends (Apache-2.0 tier):
 *
 * - `faster-qwen3-tts` / `qwentts.cpp` (`Qwen3-TTS` 0.6B / 1.7B): sub-100ms chunked PCM
 *   and step-by-step text streaming over localhost or private LAN endpoints, with explicit
 *   checkpoint-role selection (Base / VoiceDesign / CustomVoice), default 0.5 s trailing
 *   silence padding on zero-shot reference clips, and optional x-vector-only mode.
 * - `Qwen3-ASR-0.6B` / `Qwen3-ASR-1.7B`: multilingual EN / JA / ZH HTTP & vLLM-compatible
 *   batch and streaming ASR + code-switch span tagger.
 * - Opt-in Full-Duplex Voice Call / Hangout Mode sidecar transport (`Haru-4B` / `MiniCPM-o 4.5`)
 *   while keeping turn-based STT -> LLM -> TTS as the default tool-calling backbone.
 *
 * All remote HTTP endpoints are strictly constrained to loopback/private LAN hosts via
 * `isPrivateLanHost()` to prevent SSRF or unintended external voice exfiltration.
 */

export type Qwen3TtsTier = "qwen3-tts-0.6b" | "qwen3-tts-1.7b";
export type Qwen3TtsEngine = "faster-qwen3-tts" | "qwentts-cpp" | "qwen3-http";
export type Qwen3TtsCheckpointRole = "base" | "voice-design" | "custom-voice";

export interface Qwen3CheckpointRoleDescriptor {
  role: Qwen3TtsCheckpointRole;
  label: string;
  description: string;
  supportedTiers: readonly Qwen3TtsTier[];
  requiresReferenceClip: boolean;
  supportsXVectorOnly: boolean;
  supportsVoiceDesignPrompt: boolean;
  exampleCheckpoints: readonly string[];
}

export const QWEN3_TTS_CHECKPOINT_ROLES: Record<
  Qwen3TtsCheckpointRole,
  Qwen3CheckpointRoleDescriptor
> = {
  base: {
    role: "base",
    label: "Base (Zero-Shot Voice Clone)",
    description:
      "Zero-shot speaker cloning from a 3–15 s reference clip (padded with 0.5 s trailing silence by default). Supports full ICL conditioning with transcript or transcript-free x-vector-only mode.",
    supportedTiers: ["qwen3-tts-0.6b", "qwen3-tts-1.7b"],
    requiresReferenceClip: true,
    supportsXVectorOnly: true,
    supportsVoiceDesignPrompt: false,
    exampleCheckpoints: ["Qwen3-TTS-12Hz-0.6B-Base", "Qwen3-TTS-12Hz-1.7B-Base"],
  },
  "voice-design": {
    role: "voice-design",
    label: "VoiceDesign (Prompt-Driven Timbre)",
    description:
      "Synthesizes a brand-new persona voice directly from a natural-language timbre/style description without needing a reference WAV clip (1.7B checkpoint only).",
    supportedTiers: ["qwen3-tts-1.7b"],
    requiresReferenceClip: false,
    supportsXVectorOnly: false,
    supportsVoiceDesignPrompt: true,
    exampleCheckpoints: ["Qwen3-TTS-12Hz-1.7B-VoiceDesign"],
  },
  "custom-voice": {
    role: "custom-voice",
    label: "CustomVoice (Built-In Curated Speakers)",
    description:
      "Fast multi-speaker preset checkpoint with curated named speakers and optional style/emotion instructions; lowest first-audio overhead with zero reference clip encoding.",
    supportedTiers: ["qwen3-tts-0.6b", "qwen3-tts-1.7b"],
    requiresReferenceClip: false,
    supportsXVectorOnly: false,
    supportsVoiceDesignPrompt: false,
    exampleCheckpoints: ["Qwen3-TTS-12Hz-0.6B-CustomVoice", "Qwen3-TTS-12Hz-1.7B-CustomVoice"],
  },
};

export interface Qwen3CheckpointValidation {
  ok: boolean;
  errors: string[];
  descriptor: Qwen3CheckpointRoleDescriptor;
}

/** Validates tier, checkpoint role, x-vector-only flag, and voice-design prompt coherence. */
export function validateQwen3CheckpointConfig(options: {
  tier: Qwen3TtsTier;
  checkpointRole: Qwen3TtsCheckpointRole;
  xVectorOnly?: boolean;
  voiceDesignPrompt?: string;
  hasReferenceClip?: boolean;
}): Qwen3CheckpointValidation {
  const descriptor = QWEN3_TTS_CHECKPOINT_ROLES[options.checkpointRole];
  const errors: string[] = [];

  if (!descriptor.supportedTiers.includes(options.tier)) {
    errors.push(
      `Checkpoint role "${options.checkpointRole}" requires ${descriptor.supportedTiers.join(" or ")} (got "${options.tier}").`,
    );
  }
  if (options.xVectorOnly && !descriptor.supportsXVectorOnly) {
    errors.push(`x-vector-only mode is only supported on the "base" checkpoint role.`);
  }
  if (options.checkpointRole === "voice-design" && !options.voiceDesignPrompt?.trim()) {
    errors.push(`Checkpoint role "voice-design" requires a non-empty voiceDesignPrompt description.`);
  }
  if (
    options.checkpointRole === "base" &&
    options.hasReferenceClip === false
  ) {
    errors.push(`Checkpoint role "base" requires a reference audio clip before cloning.`);
  }

  return { ok: errors.length === 0, errors, descriptor };
}

export interface QwenTtsCppArgsOptions {
  modelPath: string;
  checkpointRole: Qwen3TtsCheckpointRole;
  speaker?: string;
  voiceDesignPrompt?: string;
  referenceAudioPath?: string;
  referenceText?: string;
  xVectorOnly?: boolean;
  stepStreaming?: boolean;
  port?: number;
  host?: string;
}

function assertSafeCliArg(value: string, label: string): string {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Unsafe control character in qwentts.cpp ${label}.`);
    }
  }
  return value;
}

/** Builds argv for a local loopback `qwentts.cpp` streaming server without shell interpolation. */
export function buildQwenTtsCppArgs(options: QwenTtsCppArgsOptions): string[] {
  const host = options.host ?? "127.0.0.1";
  if (!isPrivateLanHost(host)) {
    throw new Error(`Refusing non-LAN qwentts.cpp bind host "${host}".`);
  }
  const args: string[] = [
    "--model",
    assertSafeCliArg(options.modelPath, "modelPath"),
    "--checkpoint-role",
    options.checkpointRole,
    "--host",
    host,
    "--port",
    String(Math.max(1, Math.min(65535, Math.round(options.port ?? 9090)))),
  ];
  if (options.stepStreaming !== false) {
    args.push("--step-stream");
  }
  if (options.speaker?.trim()) {
    args.push("--speaker", assertSafeCliArg(options.speaker.trim(), "speaker"));
  }
  if (options.checkpointRole === "voice-design" && options.voiceDesignPrompt?.trim()) {
    args.push(
      "--voice-design",
      assertSafeCliArg(options.voiceDesignPrompt.trim().slice(0, 400), "voiceDesignPrompt"),
    );
  }
  if (options.checkpointRole === "base" && options.referenceAudioPath?.trim()) {
    args.push("--ref-audio", assertSafeCliArg(options.referenceAudioPath.trim(), "referenceAudioPath"));
    if (options.xVectorOnly) {
      args.push("--x-vector-only");
    } else if (options.referenceText?.trim()) {
      args.push("--ref-text", assertSafeCliArg(options.referenceText.trim().slice(0, 300), "referenceText"));
    }
  }
  return args;
}

export interface Qwen3VoiceCloneReference {
  audioPcm16Base64: string;
  sampleRate: number;
  transcript: string;
  trailingSilenceSec: number;
  xVectorOnly: boolean;
}

export interface Qwen3StreamingTtsOptions {
  endpointUrl: string;
  tier?: Qwen3TtsTier;
  /** Streaming backend wire mode: `faster-qwen3-tts` (default), `qwentts-cpp`, or `qwen3-http`. */
  engine?: Qwen3TtsEngine;
  /** Explicit checkpoint role: `base` (clone), `voice-design` (1.7B prompt), or `custom-voice` (presets). */
  checkpointRole?: Qwen3TtsCheckpointRole;
  /** Natural-language timbre prompt when using `checkpointRole: "voice-design"`. */
  voiceDesignPrompt?: string;
  /** When true on `base` role, extracts speaker x-vector without ICL reference transcript. */
  xVectorOnly?: boolean;
  /** Default trailing silence appended to reference clips (seconds, default 0.5 s). */
  referenceTrailingSilenceSec?: number;
  /** Minimum characters per step when streaming incremental LLM text tokens (default 18). */
  stepStreamMinChars?: number;
  speaker?: string;
  sampleRate?: number;
  authToken?: string;
  fetchImpl?: typeof fetch;
  /** Optional CPU fallback (e.g. `OnnxVoice`) used for English while GPU VRAM is yielded to games. */
  yieldFallbackBackend?: VoiceBackend;
}

export interface Qwen3StreamChunk extends SpokenAudio {
  chunkIndex: number;
  cues: ExpressiveCueFrame[];
  stepText?: string;
}

export interface CodeSwitchSpan {
  language: "en" | "ja" | "zh";
  text: string;
}

function assertPrivateEndpoint(endpointUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error(`Invalid voice service URL "${endpointUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported voice service scheme "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Voice service URL must not embed credentials.");
  }
  if (!isPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refusing non-LAN voice endpoint host "${parsed.hostname}"; only loopback/private LAN hosts are allowed.`,
    );
  }
  return parsed;
}

function encodePcm16Base64(samples: Float32Array): string {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  return buf.toString("base64");
}

function decodePcm16Bytes(raw: Uint8Array): Float32Array {
  const count = Math.floor(raw.byteLength / 2);
  const view = new DataView(raw.buffer, raw.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/** Segments mixed-script text into English (`en`), Japanese (`ja`), and Chinese (`zh`) runs. */
export function detectCodeSwitchSpans(text: string): CodeSwitchSpan[] {
  const spans: CodeSwitchSpan[] = [];
  const kanaRe = /[\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
  const hanRe = /\p{Script=Han}/u;
  const hasKanaOverall = kanaRe.test(text);

  let currentLang: "en" | "ja" | "zh" | null = null;
  let buf = "";

  for (const ch of text) {
    let lang: "en" | "ja" | "zh" | null = currentLang;
    if (kanaRe.test(ch)) {
      lang = "ja";
    } else if (hanRe.test(ch)) {
      lang = currentLang === "ja" || hasKanaOverall ? "ja" : "zh";
    } else if (/[A-Za-z0-9]/.test(ch)) {
      lang = "en";
    } else if (currentLang === null) {
      lang = "en";
    }

    if (lang !== currentLang && buf.trim()) {
      if (currentLang) spans.push({ language: currentLang, text: buf.trim() });
      buf = ch;
      currentLang = lang;
    } else {
      buf += ch;
      if (currentLang === null) currentLang = lang;
    }
  }
  if (buf.trim() && currentLang) {
    spans.push({ language: currentLang, text: buf.trim() });
  }
  return spans;
}

export class Qwen3StreamingTtsBackend implements VoiceBackend {
  readonly label: string;
  readonly engine: Qwen3TtsEngine;
  readonly checkpointRole: Qwen3TtsCheckpointRole;
  private readonly baseUrl: URL;
  private readonly tier: Qwen3TtsTier;
  private readonly speaker: string;
  private readonly sampleRate: number;
  private readonly voiceDesignPrompt?: string;
  private readonly defaultXVectorOnly: boolean;
  private readonly defaultTrailingSilenceSec: number;
  private readonly stepStreamMinChars: number;
  private readonly authToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly yieldFallbackBackend?: VoiceBackend;
  private referenceVoice: Qwen3VoiceCloneReference | null = null;
  private gpuYielded = false;

  constructor(options: Qwen3StreamingTtsOptions) {
    this.baseUrl = assertPrivateEndpoint(options.endpointUrl);
    this.tier = options.tier ?? "qwen3-tts-0.6b";
    this.engine = options.engine ?? "faster-qwen3-tts";
    this.checkpointRole = options.checkpointRole ?? "custom-voice";
    this.voiceDesignPrompt = options.voiceDesignPrompt?.trim() || undefined;
    this.defaultXVectorOnly = options.xVectorOnly === true;
    this.defaultTrailingSilenceSec =
      options.referenceTrailingSilenceSec !== undefined &&
      Number.isFinite(options.referenceTrailingSilenceSec)
        ? Math.max(0, Math.min(3, options.referenceTrailingSilenceSec))
        : DEFAULT_REFERENCE_TRAILING_SILENCE_SEC;
    this.stepStreamMinChars = Math.max(6, Math.round(options.stepStreamMinChars ?? 18));

    const check = validateQwen3CheckpointConfig({
      tier: this.tier,
      checkpointRole: this.checkpointRole,
      xVectorOnly: this.defaultXVectorOnly,
      voiceDesignPrompt: this.voiceDesignPrompt,
    });
    if (!check.ok) {
      throw new Error(`Invalid Qwen3-TTS checkpoint configuration: ${check.errors.join(" ")}`);
    }

    this.label = `${this.tier} (${this.engine}/${this.checkpointRole})`;
    this.speaker = options.speaker ?? "astra";
    this.sampleRate = options.sampleRate ?? 24_000;
    this.authToken = options.authToken;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.yieldFallbackBackend = options.yieldFallbackBackend;
  }

  getCheckpointDescriptor(): Qwen3CheckpointRoleDescriptor {
    return QWEN3_TTS_CHECKPOINT_ROLES[this.checkpointRole];
  }

  getReferenceVoice(): Qwen3VoiceCloneReference | null {
    return this.referenceVoice ? { ...this.referenceVoice } : null;
  }

  supports(language: LanguageCode): boolean {
    if (this.gpuYielded) {
      return Boolean(this.yieldFallbackBackend?.supports(language));
    }
    return language in LANGUAGES;
  }

  isGpuYielded(): boolean {
    return this.gpuYielded;
  }

  async yieldGpu(): Promise<void> {
    this.gpuYielded = true;
    const url = new URL("/v1/tts/unload", this.baseUrl);
    try {
      await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({ model: this.tier, engine: this.engine }),
      });
    } catch {
      // Best-effort unload: server may already be stopped or omit /v1/tts/unload.
    }
  }

  resumeGpu(): void {
    this.gpuYielded = false;
  }

  /**
   * Registers an up-to-15-second reference clip for zero-shot Qwen3-TTS voice cloning,
   * automatically appending 0.5 s trailing silence padding by default to prevent cutoff artifacts.
   * When `xVectorOnly` is true, transcript conditioning is omitted.
   */
  setReferenceVoice(
    samples: Float32Array,
    sampleRate: number,
    transcript = "",
    options: { trailingSilenceSec?: number; xVectorOnly?: boolean } = {},
  ): void {
    const maxSamples = Math.min(samples.length, Math.max(1, Math.round(sampleRate * 15)));
    const clipped = samples.subarray(0, maxSamples);
    const trailingSilenceSec =
      options.trailingSilenceSec !== undefined && Number.isFinite(options.trailingSilenceSec)
        ? Math.max(0, Math.min(3, options.trailingSilenceSec))
        : this.defaultTrailingSilenceSec;
    const xVectorOnly = options.xVectorOnly ?? this.defaultXVectorOnly;
    const padded = padTrailingSilence(clipped, sampleRate, trailingSilenceSec);
    this.referenceVoice = {
      audioPcm16Base64: encodePcm16Base64(padded),
      sampleRate,
      transcript: xVectorOnly ? "" : transcript.trim().slice(0, 300),
      trailingSilenceSec,
      xVectorOnly,
    };
  }

  clearReferenceVoice(): void {
    this.referenceVoice = null;
  }

  async warm(): Promise<void> {
    this.gpuYielded = false;
    const url = new URL("/health", this.baseUrl);
    const res = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`${this.label} warmup failed with HTTP ${res.status}.`);
    }
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;
    return headers;
  }

  async synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio> {
    const chunks: Qwen3StreamChunk[] = [];
    for await (const chunk of this.synthesizeStream(sentence, language)) {
      chunks.push(chunk);
    }
    const total = chunks.reduce((acc, c) => acc + c.samples.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk.samples, offset);
      offset += chunk.samples.length;
    }
    return {
      samples: merged,
      sampleRate: chunks[0]?.sampleRate ?? this.sampleRate,
    };
  }

  /**
   * Step-by-step text streaming for `faster-qwen3-tts` / `qwentts.cpp`:
   * incrementally flushes short natural phrase steps as LLM deltas arrive so first audio
   * starts before the full sentence finishes generating.
   */
  async *synthesizeTextStream(
    textStream: AsyncIterable<string>,
    language: LanguageCode,
    options: { minStepChars?: number; flushOnPunctuation?: boolean } = {},
  ): AsyncGenerator<Qwen3StreamChunk> {
    const minChars = Math.max(4, Math.round(options.minStepChars ?? this.stepStreamMinChars));
    const flushPunct = options.flushOnPunctuation !== false;
    let buffer = "";
    let globalChunkIndex = 0;

    const emitStep = async function* (
      self: Qwen3StreamingTtsBackend,
      stepText: string,
      stepIndex: number,
      isFinalStep: boolean,
    ): AsyncGenerator<Qwen3StreamChunk> {
      const clean = stepText.trim();
      if (!clean) return;
      for await (const chunk of self.synthesizeStreamInternal(clean, language, {
        streamMode: "step-by-step",
        stepIndex,
        isFinalStep,
      })) {
        yield {
          ...chunk,
          chunkIndex: globalChunkIndex,
          stepText: clean,
        };
        globalChunkIndex += 1;
      }
    };

    let stepIndex = 0;
    for await (const delta of textStream) {
      if (!delta) continue;
      buffer += delta;
      const shouldFlush =
        (flushPunct &&
          (/(?:[,.;:!?—–]\s+|[、。！？]\s*)$/.test(buffer)) &&
          buffer.trim().length >= 4) ||
        (buffer.trim().length >= minChars && /\s$/.test(buffer));
      if (shouldFlush) {
        const piece = buffer;
        buffer = "";
        yield* emitStep(this, piece, stepIndex, false);
        stepIndex += 1;
      }
    }
    if (buffer.trim()) {
      yield* emitStep(this, buffer, stepIndex, true);
    }
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode,
  ): AsyncGenerator<Qwen3StreamChunk> {
    yield* this.synthesizeStreamInternal(sentence, language, {
      streamMode: "sentence",
    });
  }

  private async *synthesizeStreamInternal(
    sentence: string,
    language: LanguageCode,
    stepMeta: { streamMode: "sentence" | "step-by-step"; stepIndex?: number; isFinalStep?: boolean },
  ): AsyncGenerator<Qwen3StreamChunk> {
    const clean = sentence.trim();
    if (!clean) return;
    if (this.gpuYielded) {
      if (!this.yieldFallbackBackend?.supports(language)) {
        throw new Error(`${this.label} is paused while a fullscreen game is active.`);
      }
      const streamable = this.yieldFallbackBackend as VoiceBackend & {
        synthesizeStream?(
          text: string,
          lang: LanguageCode,
        ): AsyncIterable<{
          chunkIndex?: number;
          samples: Float32Array;
          sampleRate: number;
          cues?: ExpressiveCueFrame[];
        }>;
      };
      if (typeof streamable.synthesizeStream === "function") {
        let fallbackIndex = 0;
        for await (const chunk of streamable.synthesizeStream(clean, language)) {
          yield {
            chunkIndex: chunk.chunkIndex ?? fallbackIndex,
            samples: chunk.samples,
            sampleRate: chunk.sampleRate,
            cues: chunk.cues ?? extractExpressiveCues(chunk.samples, chunk.sampleRate),
          };
          fallbackIndex += 1;
        }
        return;
      }
      const spoken = await this.yieldFallbackBackend.synthesize(clean, language);
      yield {
        chunkIndex: 0,
        samples: spoken.samples,
        sampleRate: spoken.sampleRate,
        cues: extractExpressiveCues(spoken.samples, spoken.sampleRate),
      };
      return;
    }

    const url = new URL("/v1/tts/stream", this.baseUrl);
    const spans = detectCodeSwitchSpans(clean);
    const xVectorOnly = this.referenceVoice?.xVectorOnly ?? this.defaultXVectorOnly;
    const res = await this.fetchImpl(url.toString(), {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        model: this.tier,
        engine: this.engine,
        checkpoint_role: this.checkpointRole,
        stream_mode: stepMeta.streamMode,
        ...(stepMeta.stepIndex !== undefined ? { step_index: stepMeta.stepIndex } : {}),
        ...(stepMeta.isFinalStep !== undefined ? { is_final_step: stepMeta.isFinalStep } : {}),
        text: clean,
        language,
        spans,
        speaker: this.speaker,
        sample_rate: this.sampleRate,
        format: "pcm_s16le",
        x_vector_only: xVectorOnly,
        ...(this.voiceDesignPrompt ? { voice_design_prompt: this.voiceDesignPrompt } : {}),
        ...(this.referenceVoice
          ? {
              reference_voice: {
                audioPcm16Base64: this.referenceVoice.audioPcm16Base64,
                sampleRate: this.referenceVoice.sampleRate,
                transcript: this.referenceVoice.transcript,
                trailing_silence_sec: this.referenceVoice.trailingSilenceSec,
                x_vector_only: this.referenceVoice.xVectorOnly,
              },
            }
          : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`${this.label} synthesis failed with HTTP ${res.status}.`);
    }

    if (!res.body) {
      const ab = await res.arrayBuffer();
      const samples = decodePcm16Bytes(new Uint8Array(ab));
      yield {
        chunkIndex: 0,
        samples,
        sampleRate: this.sampleRate,
        cues: extractExpressiveCues(samples, this.sampleRate),
      };
      return;
    }

    const reader = res.body.getReader();
    let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let chunkIndex = 0;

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

      const samples = decodePcm16Bytes(combined.subarray(0, evenLen));
      yield {
        chunkIndex,
        samples,
        sampleRate: this.sampleRate,
        cues: extractExpressiveCues(samples, this.sampleRate),
      };
      chunkIndex += 1;
    }
  }

  async rest(): Promise<void> {
    await this.yieldGpu();
  }

  async dispose(): Promise<void> {
    this.referenceVoice = null;
    await this.yieldGpu();
    await this.yieldFallbackBackend?.dispose().catch(() => undefined);
  }
}

export type Qwen3AsrModel = "Qwen3-ASR-0.6B" | "Qwen3-ASR-1.7B" | (string & {});
export type Qwen3AsrApiStyle = "native" | "vllm-openai";

export interface Qwen3AsrResult {
  text: string;
  language: string;
  spans: CodeSwitchSpan[];
}

export interface Qwen3AsrStreamEvent extends Qwen3AsrResult {
  delta: string;
  isFinal: boolean;
  chunkIndex: number;
}

export class Qwen3AsrMultilingualClient {
  private readonly baseUrl: URL;
  private readonly model: Qwen3AsrModel;
  private readonly apiStyle: Qwen3AsrApiStyle;
  private readonly authToken?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    endpointUrl: string;
    model?: Qwen3AsrModel;
    apiStyle?: Qwen3AsrApiStyle;
    authToken?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = assertPrivateEndpoint(options.endpointUrl);
    this.model = options.model ?? "Qwen3-ASR-0.6B";
    this.apiStyle = options.apiStyle ?? "native";
    this.authToken = options.authToken;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  async transcribePcm(
    samples: Float32Array,
    sampleRate = 16_000,
    hintLanguages: readonly ("en" | "ja" | "zh")[] = ["en", "ja", "zh"],
    signal?: AbortSignal,
  ): Promise<Qwen3AsrResult> {
    if (this.apiStyle === "vllm-openai") {
      return this.transcribeVllmOpenAi(samples, sampleRate, hintLanguages, signal);
    }

    const url = new URL("/v1/asr/transcribe", this.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;

    const res = await this.fetchImpl(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        sample_rate: sampleRate,
        languages: hintLanguages,
        pcm_s16le_base64: encodePcm16Base64(samples),
      }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Qwen3-ASR HTTP ${res.status}.`);
    }
    const data = (await res.json()) as { text?: string; language?: string };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    return {
      text,
      language: typeof data.language === "string" ? data.language : "auto",
      spans: detectCodeSwitchSpans(text),
    };
  }

  private async transcribeVllmOpenAi(
    samples: Float32Array,
    sampleRate: number,
    hintLanguages: readonly ("en" | "ja" | "zh")[],
    signal?: AbortSignal,
  ): Promise<Qwen3AsrResult> {
    const url = new URL("/v1/audio/transcriptions", this.baseUrl);
    const headers: Record<string, string> = {};
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;

    const wav = encodePcm16Wav(samples, sampleRate);
    const form = new FormData();
    form.set("model", this.model);
    form.set("response_format", "verbose_json");
    if (hintLanguages.length === 1 && hintLanguages[0]) {
      form.set("language", hintLanguages[0]);
    }
    form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");

    const res = await this.fetchImpl(url.toString(), {
      method: "POST",
      headers,
      body: form,
      signal,
    });
    if (!res.ok) {
      throw new Error(`Qwen3-ASR vLLM HTTP ${res.status}.`);
    }
    const data = (await res.json()) as { text?: string; language?: string };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    return {
      text,
      language: typeof data.language === "string" ? data.language : "auto",
      spans: detectCodeSwitchSpans(text),
    };
  }

  /**
   * Streams PCM audio chunks through a local Qwen3-ASR HTTP or vLLM streaming endpoint,
   * yielding incremental partial and final multilingual transcripts with code-switch spans.
   */
  async *transcribeStream(
    pcmChunks: AsyncIterable<Float32Array>,
    options: {
      sampleRate?: number;
      hintLanguages?: readonly ("en" | "ja" | "zh")[];
      signal?: AbortSignal;
    } = {},
  ): AsyncGenerator<Qwen3AsrStreamEvent> {
    const sampleRate = options.sampleRate ?? 16_000;
    const hintLanguages = options.hintLanguages ?? ["en", "ja", "zh"];

    if (this.apiStyle === "vllm-openai") {
      // Collect rolling window and stream incremental vLLM OpenAI SSE or chunked responses.
      const collected: Float32Array[] = [];
      let totalLen = 0;
      let prevText = "";
      let chunkIndex = 0;
      for await (const chunk of pcmChunks) {
        if (options.signal?.aborted) break;
        if (chunk.length === 0) continue;
        collected.push(chunk);
        totalLen += chunk.length;
        const merged = new Float32Array(totalLen);
        let offset = 0;
        for (const c of collected) {
          merged.set(c, offset);
          offset += c.length;
        }
        const partial = await this.transcribeVllmOpenAi(
          merged,
          sampleRate,
          hintLanguages,
          options.signal,
        );
        const delta = partial.text.startsWith(prevText)
          ? partial.text.slice(prevText.length).trimStart()
          : partial.text;
        prevText = partial.text;
        yield {
          ...partial,
          delta,
          isFinal: false,
          chunkIndex,
        };
        chunkIndex += 1;
      }
      if (prevText) {
        yield {
          text: prevText,
          delta: "",
          language: "auto",
          spans: detectCodeSwitchSpans(prevText),
          isFinal: true,
          chunkIndex,
        };
      }
      return;
    }

    const chunksBase64: string[] = [];
    for await (const chunk of pcmChunks) {
      if (options.signal?.aborted) return;
      if (chunk.length > 0) chunksBase64.push(encodePcm16Base64(chunk));
    }
    if (chunksBase64.length === 0) return;

    const url = new URL("/v1/asr/stream", this.baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;

    const res = await this.fetchImpl(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        sample_rate: sampleRate,
        languages: hintLanguages,
        chunks_pcm_s16le_base64: chunksBase64,
        stream: true,
      }),
      signal: options.signal,
    });
    if (!res.ok) {
      throw new Error(`Qwen3-ASR stream HTTP ${res.status}.`);
    }

    if (!res.body) {
      const data = (await res.json()) as { text?: string; language?: string };
      const text = typeof data.text === "string" ? data.text.trim() : "";
      yield {
        text,
        delta: text,
        language: typeof data.language === "string" ? data.language : "auto",
        spans: detectCodeSwitchSpans(text),
        isFinal: true,
        chunkIndex: 0,
      };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    let accumulated = "";
    let chunkIndex = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
        if (payload === "[DONE]") return;
        let parsed: { text?: string; delta?: string; language?: string; is_final?: boolean; final?: boolean };
        try {
          parsed = JSON.parse(payload) as typeof parsed;
        } catch {
          continue;
        }
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        const nextText =
          typeof parsed.text === "string"
            ? parsed.text.trim()
            : `${accumulated}${delta}`.trim();
        const effectiveDelta =
          delta || (nextText.startsWith(accumulated) ? nextText.slice(accumulated.length).trimStart() : nextText);
        accumulated = nextText;
        yield {
          text: accumulated,
          delta: effectiveDelta,
          language: typeof parsed.language === "string" ? parsed.language : "auto",
          spans: detectCodeSwitchSpans(accumulated),
          isFinal: parsed.is_final === true || parsed.final === true,
          chunkIndex,
        };
        chunkIndex += 1;
      }
    }
  }
}

// --- Opt-In Full-Duplex Voice Call / Hangout Mode Sidecar Transport ---------

export type FullDuplexSidecarModel = "haru-4b" | "minicpm-o-4.5";
export type VoiceSessionMode = "turn-based" | "hangout-duplex";

/** Default backbone is always turn-based STT -> LLM -> TTS for reliable tool-calling. */
export const DEFAULT_VOICE_SESSION_MODE: VoiceSessionMode = "turn-based";

export interface VoiceSessionModeDecision {
  mode: VoiceSessionMode;
  allowsToolCalling: boolean;
  requiresTurnBasedHandoff: boolean;
  reason: string;
}

/**
 * Resolves whether a voice conversation uses the default turn-based STT -> LLM -> TTS
 * tool-calling backbone or opt-in full-duplex Hangout Mode (`Haru-4B` / `MiniCPM-o 4.5`).
 */
export function resolveVoiceSessionMode(options: {
  optInHangoutMode?: boolean;
  toolCallingRequired?: boolean;
  sidecarReady?: boolean;
}): VoiceSessionModeDecision {
  if (options.toolCallingRequired) {
    return {
      mode: "turn-based",
      allowsToolCalling: true,
      requiresTurnBasedHandoff: options.optInHangoutMode === true,
      reason:
        "Turn-based STT -> LLM -> TTS remains the authoritative backbone whenever tool calling or desktop actions are required.",
    };
  }
  if (!options.optInHangoutMode) {
    return {
      mode: "turn-based",
      allowsToolCalling: true,
      requiresTurnBasedHandoff: false,
      reason: "Default turn-based STT -> LLM -> TTS voice backbone active.",
    };
  }
  if (options.sidecarReady === false) {
    return {
      mode: "turn-based",
      allowsToolCalling: true,
      requiresTurnBasedHandoff: false,
      reason: "Full-duplex Hangout sidecar unavailable; falling back cleanly to turn-based STT -> LLM -> TTS.",
    };
  }
  return {
    mode: "hangout-duplex",
    allowsToolCalling: false,
    requiresTurnBasedHandoff: false,
    reason: "Opt-in full-duplex Hangout Mode active for low-latency casual conversation.",
  };
}

export interface FullDuplexHangoutOptions {
  endpointUrl: string;
  model: FullDuplexSidecarModel;
  sampleRate?: number;
  authToken?: string;
  systemPersona?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Opt-in local LAN/loopback full-duplex Voice Call / Hangout Mode sidecar client
 * (`Haru-4B` or `MiniCPM-o 4.5`) implementing `StreamingS2sTransport`.
 *
 * Explicitly does NOT perform privileged tool calling (`supportsToolCalling = false`):
 * any task needing desktop/file/MCP tools hands off back to turn-based STT -> LLM -> TTS.
 */
export class FullDuplexHangoutSidecarClient implements StreamingS2sTransport {
  readonly name: string;
  readonly model: FullDuplexSidecarModel;
  readonly endpointHost: string;
  readonly supportsToolCalling = false;
  private readonly baseUrl: URL;
  private readonly sampleRate: number;
  private readonly authToken?: string;
  private readonly systemPersona?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: FullDuplexHangoutOptions) {
    this.baseUrl = assertPrivateEndpoint(options.endpointUrl);
    this.model = options.model;
    this.endpointHost = this.baseUrl.hostname;
    this.name = `hangout-duplex:${options.model}`;
    this.sampleRate = options.sampleRate ?? 24_000;
    this.authToken = options.authToken;
    this.systemPersona = options.systemPersona;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken) h["Authorization"] = `Bearer ${this.authToken}`;
    return h;
  }

  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; model: FullDuplexSidecarModel }> {
    const url = new URL("/health", this.baseUrl);
    try {
      const res = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.headers(),
        signal,
      });
      return { ok: res.ok, model: this.model };
    } catch {
      return { ok: false, model: this.model };
    }
  }

  async notifyInterrupt(): Promise<void> {
    const url = new URL("/v1/duplex/interrupt", this.baseUrl);
    try {
      await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ model: this.model }),
      });
    } catch {
      // Best-effort barge-in cancel notification.
    }
  }

  async *streamTurn(
    pcm16k: Float32Array,
    cue: ParalinguisticCue,
    signal: AbortSignal,
  ): AsyncGenerator<S2sStreamChunk> {
    if (signal.aborted) return;
    const onAbort = (): void => {
      void this.notifyInterrupt();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const url = new URL("/v1/duplex/turn", this.baseUrl);
      const res = await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: this.model,
          input_sample_rate: 16_000,
          output_sample_rate: this.sampleRate,
          pcm_s16le_base64: encodePcm16Base64(pcm16k),
          paralinguistic_cue: {
            mood: cue.mood,
            urgency: cue.urgency,
            hesitation_ratio: cue.hesitationRatio,
            pitch_trend: cue.pitchTrend,
          },
          ...(this.systemPersona ? { system_prompt: this.systemPersona } : {}),
          tool_calling_enabled: false,
          stream: true,
        }),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Full-duplex sidecar (${this.model}) failed with HTTP ${res.status}.`);
      }

      if (!res.body) {
        const data = (await res.json()) as {
          text?: string;
          audio_pcm_s16le_base64?: string;
          sample_rate?: number;
        };
        const audioOut = data.audio_pcm_s16le_base64
          ? decodePcm16Bytes(Buffer.from(data.audio_pcm_s16le_base64, "base64"))
          : undefined;
        yield {
          ...(data.text ? { textDelta: data.text } : {}),
          ...(audioOut ? { audioOut, sampleRate: data.sample_rate ?? this.sampleRate } : {}),
          done: true,
        };
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let carry = "";

      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        const lines = carry.split(/\r?\n/);
        carry = lines.pop() ?? "";
        for (const rawLine of lines) {
          if (signal.aborted) return;
          const line = rawLine.trim();
          if (!line) continue;
          const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
          if (payload === "[DONE]") {
            yield { done: true };
            return;
          }
          let parsed: {
            text_delta?: string;
            textDelta?: string;
            audio_pcm_s16le_base64?: string;
            sample_rate?: number;
            done?: boolean;
          };
          try {
            parsed = JSON.parse(payload) as typeof parsed;
          } catch {
            continue;
          }
          const textDelta = parsed.text_delta ?? parsed.textDelta;
          const audioOut = parsed.audio_pcm_s16le_base64
            ? decodePcm16Bytes(Buffer.from(parsed.audio_pcm_s16le_base64, "base64"))
            : undefined;
          yield {
            ...(textDelta ? { textDelta } : {}),
            ...(audioOut ? { audioOut, sampleRate: parsed.sample_rate ?? this.sampleRate } : {}),
            ...(parsed.done ? { done: true } : {}),
          };
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
