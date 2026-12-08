/**
 * Pure browser-safe OpenAI-compatible inference preset metadata.
 * Kept free of Node built-ins (`node:*`) and Electron imports so renderer and preload
 * bundles never externalize Node modules.
 *
 * Phase 5 (`P5-1`) integrator note (`p5-integrator`):
 * When widening persisted config schemas to accept `"vllm"` and `"sglang"` directly:
 * 1. Replace hardcoded `z.enum(["ollama", "lm-studio", "llama-server", "custom"])` in
 *    `src/core/config.ts` and `src/main/settingsSchema.ts` with `z.enum(ALL_OPENAI_SERVER_PRESET_IDS)`.
 * 2. Update `VALID_OPENAI_PRESETS` in `src/daemon/handlers/cloudCascadeHandlers.ts` to `ALL_OPENAI_SERVER_PRESET_IDS`.
 * 3. Widen `OpenAiServerPreset` here to `ExtendedOpenAiServerPreset` and merge `ENTERPRISE_OPENAI_SERVER_PRESETS`.
 */

export type InferenceProvider = "local" | "openai-compatible";
export type EnterpriseOpenAiServerPreset = "vllm" | "sglang" | "vllm-omni";
export type OpenAiServerPreset =
  | "ollama"
  | "lm-studio"
  | "llama-server"
  | EnterpriseOpenAiServerPreset
  | "custom";
export type ExtendedOpenAiServerPreset = OpenAiServerPreset;

/** Minimum remote enterprise VRAM (GiB) required before `vllm-omni` Talker audio-out is permitted. */
export const MIN_VLLM_OMNI_TALKER_VRAM_GB = 48 as const;

export interface OpenAiPresetMetadata {
  readonly label: string;
  readonly defaultUrl: string;
  readonly placeholderModel: string;
  readonly enterprise?: boolean;
  readonly requiresPinnedMtlsOnLan?: boolean;
  readonly features?: {
    readonly pagedAttention?: boolean;
    readonly radixAttentionPrefixCache?: boolean;
    readonly supportsMtp?: boolean;
    readonly reasoningParser?: string;
    readonly supportsPrefixCacheHints?: boolean;
    readonly supportsThinkerAudioIn?: boolean;
    readonly supportsTalkerAudioOut?: boolean;
    readonly minTalkerVramGb?: number;
  };
  readonly recommendedServerFlags?: readonly string[];
}

export interface EnterpriseOpenAiPresetMetadata extends OpenAiPresetMetadata {
  readonly id: EnterpriseOpenAiServerPreset;
  readonly enterprise: true;
  readonly requiresPinnedMtlsOnLan: true;
  readonly features: {
    readonly pagedAttention: boolean;
    readonly radixAttentionPrefixCache: boolean;
    readonly supportsMtp: boolean;
    readonly reasoningParser?: string;
    readonly supportsPrefixCacheHints: boolean;
    readonly supportsThinkerAudioIn?: boolean;
    readonly supportsTalkerAudioOut?: boolean;
    readonly minTalkerVramGb?: number;
  };
  readonly recommendedServerFlags: readonly string[];
}

export const OPENAI_SERVER_PRESETS: Record<
  OpenAiServerPreset,
  { label: string; defaultUrl: string; placeholderModel: string }
> = {
  ollama: {
    label: "Ollama",
    defaultUrl: "http://127.0.0.1:11434/v1",
    placeholderModel: "qwen3.5:9b",
  },
  "lm-studio": {
    label: "LM Studio",
    defaultUrl: "http://127.0.0.1:1234/v1",
    placeholderModel: "qwen3.5-9b-instruct",
  },
  "llama-server": {
    label: "llama-server (llama.cpp)",
    defaultUrl: "http://127.0.0.1:8080/v1",
    placeholderModel: "qwen3.5-9b",
  },
  vllm: {
    label: "vLLM (PagedAttention / MTP / reasoning_parser)",
    defaultUrl: "https://127.0.0.1:8000/v1",
    placeholderModel: "Qwen/Qwen3.5-35B-A3B",
  },
  sglang: {
    label: "SGLang (RadixAttention Prefix Cache)",
    defaultUrl: "https://127.0.0.1:30000/v1",
    placeholderModel: "Qwen/Qwen3.5-35B-A3B",
  },
  "vllm-omni": {
    label: "vLLM-Omni (Enterprise Pinned-mTLS Thinker Audio-In / 48 GB+ Talker)",
    defaultUrl: "https://127.0.0.1:8091/v1",
    placeholderModel: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
  },
  custom: {
    label: "Custom OpenAI-compatible",
    defaultUrl: "",
    placeholderModel: "model-id",
  },
};

/**
 * First-class Enterprise LAN/Workstation OpenAI-compatible server presets (`P5-1`):
 * - `vllm`: PagedAttention + Multi-Token Prediction (MTP) + `reasoning_parser` (`qwen3`).
 * - `sglang`: RadixAttention automatic prefix-cache reuse hints.
 */
export const ENTERPRISE_OPENAI_SERVER_PRESETS: Readonly<
  Record<EnterpriseOpenAiServerPreset, EnterpriseOpenAiPresetMetadata>
> = {
  vllm: {
    id: "vllm",
    label: "vLLM (PagedAttention / MTP / reasoning_parser)",
    defaultUrl: "https://127.0.0.1:8000/v1",
    placeholderModel: "Qwen/Qwen3.5-35B-A3B",
    enterprise: true,
    requiresPinnedMtlsOnLan: true,
    features: {
      pagedAttention: true,
      radixAttentionPrefixCache: false,
      supportsMtp: true,
      reasoningParser: "qwen3",
      supportsPrefixCacheHints: true,
    },
    recommendedServerFlags: [
      "--enable-prefix-caching",
      "--reasoning-parser",
      "qwen3",
      "--speculative-config",
      '{"method":"mtp","num_speculative_tokens":3}',
    ],
  },
  sglang: {
    id: "sglang",
    label: "SGLang (RadixAttention Prefix Cache)",
    defaultUrl: "https://127.0.0.1:30000/v1",
    placeholderModel: "Qwen/Qwen3.5-35B-A3B",
    enterprise: true,
    requiresPinnedMtlsOnLan: true,
    features: {
      pagedAttention: false,
      radixAttentionPrefixCache: true,
      supportsMtp: true,
      reasoningParser: "qwen3",
      supportsPrefixCacheHints: true,
    },
    recommendedServerFlags: [
      "--enable-radix-attention",
      "--reasoning-parser",
      "qwen3",
    ],
  },
  "vllm-omni": {
    id: "vllm-omni",
    label: "vLLM-Omni (Enterprise Pinned-mTLS Thinker Audio-In / 48 GB+ Talker)",
    defaultUrl: "https://127.0.0.1:8091/v1",
    placeholderModel: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
    enterprise: true,
    requiresPinnedMtlsOnLan: true,
    features: {
      pagedAttention: true,
      radixAttentionPrefixCache: false,
      supportsMtp: true,
      reasoningParser: "qwen3",
      supportsPrefixCacheHints: true,
      supportsThinkerAudioIn: true,
      supportsTalkerAudioOut: true,
      minTalkerVramGb: MIN_VLLM_OMNI_TALKER_VRAM_GB,
    },
    recommendedServerFlags: [
      "--omni",
      "--enable-prefix-caching",
      "--reasoning-parser",
      "qwen3",
    ],
  },
};

export const ALL_OPENAI_SERVER_PRESETS: Readonly<
  Record<ExtendedOpenAiServerPreset, OpenAiPresetMetadata>
> = {
  ...OPENAI_SERVER_PRESETS,
  ...ENTERPRISE_OPENAI_SERVER_PRESETS,
};

export const ALL_OPENAI_SERVER_PRESET_IDS: readonly [
  "ollama",
  "lm-studio",
  "llama-server",
  "vllm",
  "sglang",
  "vllm-omni",
  "custom",
] = ["ollama", "lm-studio", "llama-server", "vllm", "sglang", "vllm-omni", "custom"] as const;

export function isEnterpriseOpenAiServerPreset(
  value: unknown,
): value is EnterpriseOpenAiServerPreset {
  return value === "vllm" || value === "sglang" || value === "vllm-omni";
}

export function isExtendedOpenAiServerPreset(value: unknown): value is ExtendedOpenAiServerPreset {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(ALL_OPENAI_SERVER_PRESETS, value)
  );
}

export function getOpenAiPresetMetadata(preset: string): OpenAiPresetMetadata | null {
  if (!isExtendedOpenAiServerPreset(preset)) return null;
  return ALL_OPENAI_SERVER_PRESETS[preset];
}

export interface EnterpriseRequestHintsOptions {
  enableThinking?: boolean;
  /** Optional non-PII stable static prefix key (hex/alphanumeric only) for prefix-cache routing. */
  staticPrefixCacheKey?: string;
  /** Optional explicit reasoning parser override (defaults to preset's `reasoningParser`, e.g. `"qwen3"`). */
  reasoningParser?: string;
  /** Privacy / Hands-Off gate (when `true`, never advertises audio modalities). */
  handsOff?: boolean;
  /** Remote enterprise GPU VRAM in GiB; Talker audio-out is ONLY permitted on `>= 48 GB` remotes. */
  remoteVramGb?: number;
  /** Opt-in request for Talker audio output on `>= 48 GB` enterprise `vllm-omni` remotes. */
  requestTalkerAudioOut?: boolean;
}

const SAFE_PREFIX_CACHE_KEY_RE = /^[a-zA-Z0-9._-]{4,64}$/;

/**
 * Builds pure, browser-safe OpenAI request body hints tailored to `vllm` (PagedAttention /
 * MTP / `reasoning_parser`), `sglang` (RadixAttention prefix-cache hints), or `vllm-omni`
 * (Thinker audio-in + `>= 48 GB`-gated optional Talker audio-out, strictly honoring `handsOff`).
 */
export function buildEnterprisePresetRequestHints(
  preset: EnterpriseOpenAiServerPreset,
  options: EnterpriseRequestHintsOptions = {},
): Record<string, unknown> {
  const enableThinking = options.enableThinking === true;
  const cleanKey =
    options.staticPrefixCacheKey && SAFE_PREFIX_CACHE_KEY_RE.test(options.staticPrefixCacheKey)
      ? options.staticPrefixCacheKey
      : undefined;

  if (preset === "vllm") {
    const parser = options.reasoningParser?.trim() || ENTERPRISE_OPENAI_SERVER_PRESETS.vllm.features.reasoningParser;
    return {
      chat_template_kwargs: { enable_thinking: enableThinking },
      ...(parser ? { reasoning_parser: parser } : {}),
      ...(cleanKey ? { cache_salt: cleanKey } : {}),
    };
  }

  if (preset === "vllm-omni") {
    const parser =
      options.reasoningParser?.trim() ||
      ENTERPRISE_OPENAI_SERVER_PRESETS["vllm-omni"].features.reasoningParser;
    const allowTalker =
      options.handsOff !== true &&
      options.requestTalkerAudioOut === true &&
      typeof options.remoteVramGb === "number" &&
      Number.isFinite(options.remoteVramGb) &&
      options.remoteVramGb >= MIN_VLLM_OMNI_TALKER_VRAM_GB;
    return {
      chat_template_kwargs: { enable_thinking: enableThinking },
      ...(parser ? { reasoning_parser: parser } : {}),
      ...(cleanKey ? { cache_salt: cleanKey } : {}),
      modalities: allowTalker ? ["text", "audio"] : ["text"],
    };
  }

  return {
    chat_template_kwargs: { enable_thinking: enableThinking },
    ...(cleanKey ? { extra_body: { radix_prefix_cache_key: cleanKey } } : {}),
  };
}
