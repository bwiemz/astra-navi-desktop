import type { BrainModel } from "../models.ts";
import {
  buildAudioTaintContext,
  OmniAudioValidationError,
  scrubAudioBuffer,
  validateAndBuildOmniAudioInput,
  type AudioTaintContext,
  type OmniAudioInputPayload,
  type OmniAudioTaintSource,
} from "../omniAudioInput.ts";
import { GIB, MIB } from "../resourceGovernor.ts";
import type {
  OmniAudioSource,
  OmniAudioTransportEnvelope,
  OmniAudioValidationResult,
  OpenAiMultimodalContentPart,
} from "./types.ts";

// ---------- P5-1: `libmtmd` RAM-Only Omni Audio+Vision Transport ----------

/** Strict upper bound on a single RAM-only `input_audio` clip sent to `libmtmd` (30 seconds). */
export const MAX_OMNI_AUDIO_DURATION_MS = 30_000 as const;
/** Strict upper bound on decoded 16 kHz PCM WAV payload bytes (2 MiB, covers 30s 16-bit PCM WAV + header). */
export const MAX_OMNI_AUDIO_WAV_BYTES = 2 * 1024 * 1024;
const MAX_OMNI_AUDIO_BASE64_CHARS = Math.ceil((MAX_OMNI_AUDIO_WAV_BYTES * 4) / 3) + 64;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function toAudioTaintSource(source?: OmniAudioSource): OmniAudioTaintSource {
  return source === "ambient" ? "ambient-audio" : "omni-audio-input";
}

/**
 * Validates raw WAV bytes through `omniAudioInput.ts` (`validateAndBuildOmniAudioInput`) and wraps
 * the scrubbable `OmniAudioInputPayload` + frozen `AudioTaintContext` into an `OmniAudioTransportEnvelope`.
 */
export function createOmniAudioEnvelope(
  bytes: Buffer | Uint8Array,
  options: { source?: OmniAudioSource; now?: Date } = {},
): OmniAudioTransportEnvelope {
  const source = options.source ?? "mic-ptt";
  const payload = validateAndBuildOmniAudioInput({
    bytes,
    format: "wav",
    source: toAudioTaintSource(source),
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    payload,
    pcm16kWavBase64: payload.data.toString("base64"),
    durationMs: Math.round(payload.durationSec * 1000),
    format: "wav",
    source,
    taint: payload.taint,
  };
}

function mapOmniValidationError(err: OmniAudioValidationError): {
  ok: false;
  code:
    | "INVALID_WAV_HEADER"
    | "DURATION_EXCEEDED"
    | "EMPTY_AUDIO"
    | "BYTE_BUDGET_EXCEEDED";
  reason: string;
} {
  if (err.code === "empty-buffer") {
    return { ok: false, code: "EMPTY_AUDIO", reason: err.message };
  }
  if (err.code === "too-large") {
    return { ok: false, code: "BYTE_BUDGET_EXCEEDED", reason: err.message };
  }
  if (err.code === "duration-exceeded" || err.code === "sample-bound-exceeded") {
    return { ok: false, code: "DURATION_EXCEEDED", reason: err.message };
  }
  return { ok: false, code: "INVALID_WAV_HEADER", reason: err.message };
}

function buildCompactRiffPayload(
  decoded: Buffer,
  durationMs: number,
  taint: AudioTaintContext,
): OmniAudioInputPayload {
  const ownedCopy = Buffer.from(decoded);
  let scrubbed = false;
  return {
    type: "input_audio",
    format: "wav",
    mimeType: "audio/wav",
    sampleRate: 16_000,
    channels: 1,
    durationSec: Number((durationMs / 1000).toFixed(3)),
    byteLength: ownedCopy.byteLength,
    sampleCount: Math.max(1, Math.round((durationMs / 1000) * 16_000)),
    data: ownedCopy,
    taint,
    createdAtIso: taint.taintedAtIso,
    scrub(): void {
      if (!scrubbed) {
        scrubAudioBuffer(ownedCopy);
        scrubbed = true;
      }
    },
    isScrubbed(): boolean {
      return scrubbed;
    },
  };
}

/** Detects whether a model identifier/filename supports native `libmtmd` audio input. */
export function isOmniAudioCapableModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
  modelId?: string,
): boolean {
  const haystack = `${modelId ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bgemma[-_.\s]?4[-_.\s]?e[24]b\b|\bqwen[23](?:\.\d+)?[-_.\s]?omni\b|\bminicpm[-_.\s]?o\b|\bultravox\b/i.test(
    haystack,
  );
}

// ---------- P6-1: Opt-In Qwen3-Omni-30B-A3B-Thinker Profile & License Guardrail ----------

/** Default estimated VRAM/RAM constants for `Qwen3-Omni-30B-A3B-Thinker` (`VO-8b`). */
export const QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES = Math.round(18.5 * GIB);
/** Default estimated multimodal vision + 12.5 Hz AuT projector GGUF weights. */
export const QWEN3_OMNI_THINKER_MMPROJ_BYTES = Math.round(1.8 * GIB);
/** Working activation/feature buffer for the 12.5 Hz AuT audio encoder (`640 MiB`). */
export const QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES = 640 * MIB;
/** Default GPU VRAM overhead when optional decoupled `Qwen3-TTS-0.6B` is enabled on 32 GB+ GPUs. */
export const QWEN3_TTS_06B_GPU_VRAM_BYTES = 1024 * MIB;

export interface OmniModelLicenseCheck {
  allowed: boolean;
  blockedModelId: string | null;
  category: "approved" | "non-commercial" | "non-apache-2.0" | "pure-s2s-monolith";
  reason: string;
}

const BLOCKED_OMNI_INFERENCE_MODELS: readonly {
  readonly id: string;
  readonly category: Exclude<OmniModelLicenseCheck["category"], "approved">;
  readonly pattern: RegExp;
  readonly reason: string;
}[] = [
  {
    id: "qwen2.5-omni-3b",
    category: "non-commercial",
    pattern: /\bqwen\s*2\.?5[-_.\s]*omni\b/i,
    reason:
      "Hard-blocked Qwen2.5-Omni-3B (non-commercial research license). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "gemma-3n",
    category: "non-apache-2.0",
    pattern: /\bgemma[-_.\s]*3n\b/i,
    reason:
      "Hard-blocked Gemma 3n (non-Apache-2.0 Gemma Terms of Use). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "minicpm-o",
    category: "non-commercial",
    pattern: /\bminicpm[-_.\s]*o\b/i,
    reason:
      "Hard-blocked MiniCPM-o (restricted commercial license). Use Apache-2.0 Gemma 4 E4B or Qwen3-Omni-30B-A3B-Thinker instead.",
  },
  {
    id: "moshi",
    category: "pure-s2s-monolith",
    pattern: /\bmoshi\b/i,
    reason:
      "Hard-blocked Moshi (pure speech-to-speech monolith without a text-verifiable WhisperInject/tool audit boundary).",
  },
  {
    id: "personaplex",
    category: "pure-s2s-monolith",
    pattern: /\bpersona[-_.\s]*plex\b/i,
    reason:
      "Hard-blocked PersonaPlex (pure speech-to-speech monolith without a text-verifiable WhisperInject/tool audit boundary).",
  },
];

/**
 * License & architecture guardrail for local/LAN omni inference models (`VO-8b`).
 * Hard-blocks `Qwen2.5-Omni-3B` (non-commercial), `Gemma 3n` (non-Apache-2.0), `MiniCPM-o`,
 * `Moshi`, and `PersonaPlex`. Permits Apache-2.0 `Qwen3-Omni-30B-A3B-Thinker` & `Gemma 4 E4B`.
 */
export function checkOmniInferenceModelLicense(
  modelIdOrPath: string,
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
): OmniModelLicenseCheck {
  const haystack = `${modelIdOrPath} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`.trim();
  for (const blocked of BLOCKED_OMNI_INFERENCE_MODELS) {
    if (blocked.pattern.test(haystack)) {
      return {
        allowed: false,
        blockedModelId: blocked.id,
        category: blocked.category,
        reason: blocked.reason,
      };
    }
  }
  return {
    allowed: true,
    blockedModelId: null,
    category: "approved",
    reason: "Model passed omni license guardrail (Apache-2.0 / commercial-safe).",
  };
}

/** Detects whether a model identifier/filename/meta represents `Qwen3-Omni-30B-A3B-Thinker`. */
export function isQwen3OmniThinkerModel(
  modelMeta?: Partial<Pick<BrainModel, "fileName" | "label">> | null,
  modelId?: string,
  modelPath?: string,
): boolean {
  const haystack = `${modelId ?? ""} ${modelPath ?? ""} ${modelMeta?.fileName ?? ""} ${modelMeta?.label ?? ""}`;
  return /\bqwen[-_.\s]?3[-_.\s]?omni(?:[-_.\s]?30b(?:[-_.\s]?a3b)?)?(?:[-_.\s]?thinker)?\b/i.test(
    haystack,
  );
}

/**
 * Validates a RAM-only `OmniAudioTransportEnvelope` fail-closed via `omniAudioInput.ts`
 * (`validateAndBuildOmniAudioInput` + `buildAudioTaintContext`) before emitting `input_audio`:
 * - Requires `handsOff === false` and `supportsAudioInput === true`.
 * - Enforces `format === "wav"`, `0 < durationMs <= 30_000`, strict WAV/RIFF validation,
 *   base64 hygiene, byte budget, and immutable WhisperInject `AudioTaintContext`.
 */
export function validateOmniAudioEnvelope(
  envelope: OmniAudioTransportEnvelope,
  options: {
    handsOff?: boolean;
    supportsAudioInput?: boolean;
    maxBytes?: number;
  } = {},
): OmniAudioValidationResult {
  if (options.handsOff === true) {
    return {
      ok: false,
      code: "HANDS_OFF",
      reason: "Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.",
    };
  }
  if (options.supportsAudioInput !== true) {
    return {
      ok: false,
      code: "AUDIO_UNSUPPORTED",
      reason: "Active model/server does not support libmtmd input_audio transport.",
    };
  }
  const format = envelope.format ?? "wav";
  if (format !== "wav") {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      reason: `Unsupported omniAudio format "${String(format)}": only "wav" is permitted.`,
    };
  }
  const maxBytes = Math.max(
    1,
    Math.min(MAX_OMNI_AUDIO_WAV_BYTES, Math.trunc(options.maxBytes ?? MAX_OMNI_AUDIO_WAV_BYTES)),
  );
  const taintSource = toAudioTaintSource(envelope.source);

  if (envelope.payload) {
    const payload = envelope.payload;
    if (payload.format !== "wav") {
      return {
        ok: false,
        code: "INVALID_FORMAT",
        reason: `Unsupported omniAudio payload format "${String(payload.format)}": only "wav" is permitted.`,
      };
    }
    if (payload.isScrubbed() || payload.byteLength === 0) {
      return {
        ok: false,
        code: "EMPTY_AUDIO",
        reason: "omniAudio payload has already been scrubbed or is empty.",
      };
    }
    const durationMs = Math.round(payload.durationSec * 1000);
    if (durationMs <= 0 || durationMs > MAX_OMNI_AUDIO_DURATION_MS) {
      return {
        ok: false,
        code: "DURATION_EXCEEDED",
        reason: `omniAudio durationMs (${durationMs}) must be > 0 and <= ${MAX_OMNI_AUDIO_DURATION_MS} ms.`,
      };
    }
    if (payload.byteLength > maxBytes) {
      return {
        ok: false,
        code: "BYTE_BUDGET_EXCEEDED",
        reason: `omniAudio decoded size (${payload.byteLength} bytes) exceeds ${maxBytes} byte budget.`,
      };
    }
    return {
      ok: true,
      data: payload.data.toString("base64"),
      format: "wav",
      durationMs,
      decodedBytes: payload.byteLength,
      taint: payload.taint,
      payload,
    };
  }

  if (envelope.wavBytes) {
    if (envelope.wavBytes.byteLength > maxBytes) {
      return {
        ok: false,
        code: "BYTE_BUDGET_EXCEEDED",
        reason: `omniAudio WAV size (${envelope.wavBytes.byteLength} bytes) exceeds ${maxBytes} byte budget.`,
      };
    }
    try {
      const payload = validateAndBuildOmniAudioInput({
        bytes: envelope.wavBytes,
        format: "wav",
        source: taintSource,
      });
      const durationMs = Math.round(payload.durationSec * 1000);
      return {
        ok: true,
        data: payload.data.toString("base64"),
        format: "wav",
        durationMs,
        decodedBytes: payload.byteLength,
        taint: payload.taint,
        payload,
      };
    } catch (error) {
      if (error instanceof OmniAudioValidationError) {
        return mapOmniValidationError(error);
      }
      return {
        ok: false,
        code: "INVALID_WAV_HEADER",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (
    typeof envelope.durationMs !== "number" ||
    !Number.isFinite(envelope.durationMs) ||
    envelope.durationMs <= 0 ||
    envelope.durationMs > MAX_OMNI_AUDIO_DURATION_MS
  ) {
    return {
      ok: false,
      code: "DURATION_EXCEEDED",
      reason: `omniAudio durationMs (${String(envelope.durationMs)}) must be > 0 and <= ${MAX_OMNI_AUDIO_DURATION_MS} ms.`,
    };
  }
  if (typeof envelope.pcm16kWavBase64 !== "string") {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio pcm16kWavBase64 must be a non-empty base64 string.",
    };
  }
  const cleaned = envelope.pcm16kWavBase64.trim();
  if (cleaned.length === 0) {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio pcm16kWavBase64 is empty.",
    };
  }
  const maxB64Chars = Math.min(
    MAX_OMNI_AUDIO_BASE64_CHARS,
    Math.ceil((maxBytes * 4) / 3) + 64,
  );
  if (cleaned.length > maxB64Chars) {
    return {
      ok: false,
      code: "BYTE_BUDGET_EXCEEDED",
      reason: `omniAudio base64 payload (${cleaned.length} chars) exceeds byte budget (${maxBytes} bytes).`,
    };
  }
  if (cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    return {
      ok: false,
      code: "INVALID_BASE64",
      reason: "omniAudio pcm16kWavBase64 is not valid base64.",
    };
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (decodedBytes <= 0) {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      reason: "omniAudio decoded WAV payload is empty.",
    };
  }
  if (decodedBytes > maxBytes) {
    return {
      ok: false,
      code: "BYTE_BUDGET_EXCEEDED",
      reason: `omniAudio decoded size (${decodedBytes} bytes) exceeds ${maxBytes} byte budget.`,
    };
  }

  const decoded = Buffer.from(cleaned, "base64");
  try {
    if (decoded.byteLength >= 44) {
      const payload = validateAndBuildOmniAudioInput({
        bytes: decoded,
        format: "wav",
        source: taintSource,
      });
      return {
        ok: true,
        data: cleaned,
        format: "wav",
        durationMs: Math.min(envelope.durationMs, Math.round(payload.durationSec * 1000)),
        decodedBytes,
        taint: payload.taint,
        payload,
      };
    }
    if (
      decoded.byteLength < 12 ||
      decoded.toString("ascii", 0, 4) !== "RIFF" ||
      decoded.toString("ascii", 8, 12) !== "WAVE"
    ) {
      return {
        ok: false,
        code: "INVALID_WAV_HEADER",
        reason: "omniAudio payload does not begin with a valid RIFF/WAVE header.",
      };
    }
    const taint = envelope.taint ?? buildAudioTaintContext(taintSource);
    const payload = buildCompactRiffPayload(decoded, envelope.durationMs, taint);
    return {
      ok: true,
      data: cleaned,
      format: "wav",
      durationMs: envelope.durationMs,
      decodedBytes,
      taint,
      payload,
    };
  } catch (error) {
    if (error instanceof OmniAudioValidationError) {
      return mapOmniValidationError(error);
    }
    return {
      ok: false,
      code: "INVALID_WAV_HEADER",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    scrubAudioBuffer(decoded);
  }
}

export interface PreparedMultimodalUserContent {
  parts: OpenAiMultimodalContentPart[];
  audioPayload: OmniAudioInputPayload | null;
  audioTaint: AudioTaintContext | null;
}

export function prepareMultimodalUserContent(input: {
  text?: string;
  imagePngBase64?: string | null;
  imageMimeType?: "image/png" | "image/jpeg" | "image/webp";
  omniAudio?: OmniAudioTransportEnvelope | null;
  handsOff?: boolean;
  supportsAudioInput?: boolean;
  supportsVision?: boolean;
  maxAudioBytes?: number;
}): PreparedMultimodalUserContent {
  const parts: OpenAiMultimodalContentPart[] = [];
  if (input.text && input.text.length > 0) {
    parts.push({ type: "text", text: input.text });
  }
  if (input.imagePngBase64 && input.imagePngBase64.trim().length > 0) {
    if (input.supportsVision === false) {
      throw new Error("Refused image_url payload when unified vision (--mmproj) is not active.");
    }
    const mime = input.imageMimeType ?? "image/png";
    parts.push({
      type: "image_url",
      image_url: { url: `data:${mime};base64,${input.imagePngBase64.trim()}` },
    });
  }
  let audioPayload: OmniAudioInputPayload | null = null;
  let audioTaint: AudioTaintContext | null = null;
  if (input.omniAudio) {
    const audioCheck = validateOmniAudioEnvelope(input.omniAudio, {
      handsOff: input.handsOff === true,
      supportsAudioInput: input.supportsAudioInput === true,
      ...(input.maxAudioBytes !== undefined ? { maxBytes: input.maxAudioBytes } : {}),
    });
    if (!audioCheck.ok) {
      throw new Error(audioCheck.reason);
    }
    audioPayload = audioCheck.payload;
    audioTaint = audioCheck.taint;
    parts.push({
      type: "input_audio",
      input_audio: {
        data: audioCheck.data,
        format: audioCheck.format,
      },
    });
  }
  return { parts, audioPayload, audioTaint };
}

/**
 * Builds OpenAI-compatible multimodal user content parts (`text`, `image_url`, and RAM-only
 * `input_audio`) for `libmtmd`-enabled `llama-server`. Throws fail-closed if `omniAudio` is
 * supplied while `handsOff === true`, audio is unsupported, or validation fails.
 */
export function buildMultimodalUserContent(input: {
  text?: string;
  imagePngBase64?: string | null;
  imageMimeType?: "image/png" | "image/jpeg" | "image/webp";
  omniAudio?: OmniAudioTransportEnvelope | null;
  handsOff?: boolean;
  supportsAudioInput?: boolean;
  supportsVision?: boolean;
  maxAudioBytes?: number;
}): OpenAiMultimodalContentPart[] {
  const prepared = prepareMultimodalUserContent(input);
  if (prepared.audioPayload && prepared.audioPayload !== input.omniAudio?.payload) {
    prepared.audioPayload.scrub();
  }
  return prepared.parts;
}

/** Clears RAM-only `input_audio` data strings from an array of wire parts immediately after use. */
export function scrubMultimodalAudioParts(parts: readonly OpenAiMultimodalContentPart[]): void {
  for (const part of parts) {
    if (part.type === "input_audio") {
      part.input_audio.data = "";
    }
  }
}

export interface HibikiMimiByoPolicyInput {
  readonly hibikiMimiByoOptIn: boolean;
  readonly speechEndpointSupported: boolean;
  readonly endpointUrl: string;
}

export interface HibikiMimiByoPolicyDecision {
  readonly allowed: boolean;
  readonly bundled: false;
  readonly spdxWeightsLicense: "CC-BY-4.0";
  readonly spdxCodeLicense: "MIT OR Apache-2.0";
  readonly reason: string;
}

/**
 * Policy gate for opt-in BYO `Hibiki`/`Mimi` (`arXiv:2502.03382`, `CC-BY-4.0` weights)
 * Talker streaming via `llama-server /v1/audio/speech` (`v8.1` Track 1).
 *
 * Weights are NEVER bundled in core; activation requires explicit `hibikiMimiByoOptIn === true`
 * AND a verified `/v1/audio/speech` endpoint. Otherwise Astra falls back to the Apache-2.0
 * streaming PCM Talker cascade.
 */
export function evaluateHibikiMimiByoPolicy(
  input: HibikiMimiByoPolicyInput,
): HibikiMimiByoPolicyDecision {
  if (!input.hibikiMimiByoOptIn) {
    return {
      allowed: false,
      bundled: false,
      spdxWeightsLicense: "CC-BY-4.0",
      spdxCodeLicense: "MIT OR Apache-2.0",
      reason:
        "Hibiki/Mimi CC-BY-4.0 weights are opt-in BYO (default OFF, never bundled). Using Apache-2.0 streaming PCM Talker.",
    };
  }
  if (!input.endpointUrl.trim()) {
    return {
      allowed: false,
      bundled: false,
      spdxWeightsLicense: "CC-BY-4.0",
      spdxCodeLicense: "MIT OR Apache-2.0",
      reason:
        "Hibiki/Mimi BYO opt-in enabled, but no local/pinned-LAN /v1/audio/speech endpoint URL is configured.",
    };
  }
  if (!input.speechEndpointSupported) {
    return {
      allowed: false,
      bundled: false,
      spdxWeightsLicense: "CC-BY-4.0",
      spdxCodeLicense: "MIT OR Apache-2.0",
      reason:
        "Configured endpoint does not expose /v1/audio/speech; falling back to Apache-2.0 streaming PCM Talker.",
    };
  }
  return {
    allowed: true,
    bundled: false,
    spdxWeightsLicense: "CC-BY-4.0",
    spdxCodeLicense: "MIT OR Apache-2.0",
    reason:
      "Hibiki/Mimi BYO opt-in active over verified /v1/audio/speech streaming endpoint (weights user-supplied, CC-BY-4.0).",
  };
}
