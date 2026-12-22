import type { BrainModel } from "./models.ts";
import { StreamingThinkStripper, stripThinkingBlocks } from "./openaiBackend.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import {
  CLOSING_WRAP_UP_PROMPT,
  DEFAULT_MAX_TOOL_STEPS,
  TOOL_STEP_LIMIT_REFUSAL,
} from "./sharedToolLoop.ts";
import {
  buildVisionMessages,
  sanitizeVisionOutput,
  type VisionDescribeOptions,
  type VisionDescriber,
} from "./visionSidecar.ts";

export { CLOSING_WRAP_UP_PROMPT, DEFAULT_MAX_TOOL_STEPS, TOOL_STEP_LIMIT_REFUSAL };

/**
 * Modernized Apple Silicon MLX Inference Backend (`darwin` / `arm64`, `P5-1`).
 *
 * Connects exclusively over localhost (`127.0.0.1` / `localhost` / `::1`) to a local
 * `mlx_lm.server` (or Apple Silicon MLX runtime daemon) with:
 * - 2026 Apache-2.0 MLX 4-bit / 8-bit presets (`Qwen3.5` 4B/9B/35B-A3B/122B-A10B,
 *   `Qwen3.8-27B`, `Gemma 4` 12B/26B-A4B) plus backward-compatible legacy aliases.
 * - Full thinking parity: `chat_template_kwargs: { enable_thinking: false }` with automatic
 *   HTTP 400/422 retry fallback AND linear-time `<think>...</think>` stripping across both
 *   streaming SSE chunks and JSON responses.
 * - Strictly `127.0.0.1`-only `MlxVlmVisionAdapter` (`mlx_vlm`) implementing `VisionDescriber`
 *   so screen pixels never leave loopback on Apple Silicon.
 */

export type MlxQuantBits = 4 | 8;

export interface MlxModelSpec {
  tier: BrainModel["id"];
  repoId: string;
  label: string;
  approxUnifiedGb: number;
  maxContext: number;
  quantBits?: MlxQuantBits;
  license?: "Apache-2.0";
  supportsThinking?: boolean;
  supportsVision?: boolean;
  architecture?: "dense" | "moe";
}

export type MlxModelPresetId =
  | "qwen3.5-4b-4bit"
  | "qwen3.5-4b-8bit"
  | "qwen3.5-9b-4bit"
  | "qwen3.5-9b-8bit"
  | "qwen3.5-35b-a3b-4bit"
  | "qwen3.5-35b-a3b-8bit"
  | "qwen3.8-27b-4bit"
  | "qwen3.8-27b-8bit"
  | "qwen3.5-122b-a10b-4bit"
  | "gemma-4-12b-4bit"
  | "gemma-4-12b-8bit"
  | "gemma-4-26b-a4b-4bit"
  | "gemma-4-26b-a4b-8bit";

export interface MlxModelPresetSpec extends MlxModelSpec {
  readonly id: MlxModelPresetId;
  readonly family: "qwen3.5" | "qwen3.8" | "gemma-4";
  readonly quantBits: MlxQuantBits;
  readonly license: "Apache-2.0";
  readonly supportsThinking: boolean;
  readonly supportsVision: boolean;
  readonly architecture: "dense" | "moe";
}

/** 2026 Apache-2.0 Apple Silicon MLX 4-bit and 8-bit model catalog. */
export const MLX_MODEL_PRESETS: Readonly<Record<MlxModelPresetId, MlxModelPresetSpec>> = {
  "qwen3.5-4b-4bit": {
    id: "qwen3.5-4b-4bit",
    tier: "small",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-4B-4bit",
    label: "Qwen 3.5 4B (MLX 4-bit)",
    approxUnifiedGb: 3,
    maxContext: 32_768,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.5-4b-8bit": {
    id: "qwen3.5-4b-8bit",
    tier: "small",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-4B-8bit",
    label: "Qwen 3.5 4B (MLX 8-bit)",
    approxUnifiedGb: 5,
    maxContext: 32_768,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.5-9b-4bit": {
    id: "qwen3.5-9b-4bit",
    tier: "standard",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-9B-4bit",
    label: "Qwen 3.5 9B (MLX 4-bit)",
    approxUnifiedGb: 6,
    maxContext: 32_768,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.5-9b-8bit": {
    id: "qwen3.5-9b-8bit",
    tier: "standard",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-9B-8bit",
    label: "Qwen 3.5 9B (MLX 8-bit)",
    approxUnifiedGb: 11,
    maxContext: 32_768,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.5-35b-a3b-4bit": {
    id: "qwen3.5-35b-a3b-4bit",
    tier: "large",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-35B-A3B-4bit",
    label: "Qwen 3.5 35B-A3B MoE (MLX 4-bit)",
    approxUnifiedGb: 21,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "moe",
  },
  "qwen3.5-35b-a3b-8bit": {
    id: "qwen3.5-35b-a3b-8bit",
    tier: "xl",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-35B-A3B-8bit",
    label: "Qwen 3.5 35B-A3B MoE (MLX 8-bit)",
    approxUnifiedGb: 39,
    maxContext: 65_536,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "moe",
  },
  "qwen3.8-27b-4bit": {
    id: "qwen3.8-27b-4bit",
    tier: "large",
    family: "qwen3.8",
    repoId: "mlx-community/Qwen3.8-27B-4bit",
    label: "Qwen 3.8 27B (MLX 4-bit)",
    approxUnifiedGb: 17,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.8-27b-8bit": {
    id: "qwen3.8-27b-8bit",
    tier: "xl",
    family: "qwen3.8",
    repoId: "mlx-community/Qwen3.8-27B-8bit",
    label: "Qwen 3.8 27B (MLX 8-bit)",
    approxUnifiedGb: 31,
    maxContext: 65_536,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "qwen3.5-122b-a10b-4bit": {
    id: "qwen3.5-122b-a10b-4bit",
    tier: "xl",
    family: "qwen3.5",
    repoId: "mlx-community/Qwen3.5-122B-A10B-4bit",
    label: "Qwen 3.5 122B-A10B MoE (MLX 4-bit)",
    approxUnifiedGb: 70,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "moe",
  },
  "gemma-4-12b-4bit": {
    id: "gemma-4-12b-4bit",
    tier: "standard",
    family: "gemma-4",
    repoId: "mlx-community/gemma-4-12b-it-4bit",
    label: "Gemma 4 12B (MLX 4-bit)",
    approxUnifiedGb: 8,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "gemma-4-12b-8bit": {
    id: "gemma-4-12b-8bit",
    tier: "large",
    family: "gemma-4",
    repoId: "mlx-community/gemma-4-12b-it-8bit",
    label: "Gemma 4 12B (MLX 8-bit)",
    approxUnifiedGb: 14,
    maxContext: 65_536,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "dense",
  },
  "gemma-4-26b-a4b-4bit": {
    id: "gemma-4-26b-a4b-4bit",
    tier: "large",
    family: "gemma-4",
    repoId: "mlx-community/gemma-4-26b-a4b-it-4bit",
    label: "Gemma 4 26B-A4B MoE (MLX 4-bit)",
    approxUnifiedGb: 16,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "moe",
  },
  "gemma-4-26b-a4b-8bit": {
    id: "gemma-4-26b-a4b-8bit",
    tier: "xl",
    family: "gemma-4",
    repoId: "mlx-community/gemma-4-26b-a4b-it-8bit",
    label: "Gemma 4 26B-A4B MoE (MLX 8-bit)",
    approxUnifiedGb: 29,
    maxContext: 65_536,
    quantBits: 8,
    license: "Apache-2.0",
    supportsThinking: true,
    supportsVision: true,
    architecture: "moe",
  },
};

/** Legacy MLX repo IDs mapped cleanly to their 2026 Apache-2.0 successors. */
export const MLX_LEGACY_MODEL_ALIASES: Readonly<Record<string, MlxModelPresetId>> = {
  "mlx-community/Qwen2.5-7B-Instruct-4bit": "qwen3.5-4b-4bit",
  "mlx-community/Qwen3-14B-4bit": "qwen3.5-9b-4bit",
  "mlx-community/Qwen2.5-32B-Instruct-4bit": "qwen3.5-35b-a3b-4bit",
  "mlx-community/Qwen2.5-72B-Instruct-4bit": "qwen3.5-122b-a10b-4bit",
};

/**
 * Default per-tier Apple Silicon MLX models.
 * `small` / `standard` / `large` default to 2026 Apache-2.0 Qwen3.5 (`4B` / `9B` / `35B-A3B`).
 * `xl` retains the legacy `Qwen2.5-72B-Instruct-4bit` compat alias until `p5-integrator`
 * updates `tests/macosMlxIos.test.ts:136`; use `MLX_MODEL_PRESETS["qwen3.5-122b-a10b-4bit"]`
 * or `MLX_RECOMMENDED_2026_TIERS.xl` for the 2026 XL MoE preset.
 */
export const MLX_MODELS: Record<BrainModel["id"], MlxModelSpec> = {
  small: MLX_MODEL_PRESETS["qwen3.5-4b-4bit"],
  standard: MLX_MODEL_PRESETS["qwen3.5-9b-4bit"],
  large: MLX_MODEL_PRESETS["qwen3.5-35b-a3b-4bit"],
  xl: {
    tier: "xl",
    repoId: "mlx-community/Qwen2.5-72B-Instruct-4bit",
    label: "Qwen 2.5 72B (MLX 4-bit legacy alias -> Qwen 3.5 122B-A10B)",
    approxUnifiedGb: 44,
    maxContext: 65_536,
    quantBits: 4,
    license: "Apache-2.0",
    supportsThinking: false,
    supportsVision: false,
    architecture: "dense",
  },
};

/** Full 2026 Apache-2.0 recommended tier defaults across all four Apple Silicon memory tiers. */
export const MLX_RECOMMENDED_2026_TIERS: Readonly<Record<BrainModel["id"], MlxModelPresetSpec>> = {
  small: MLX_MODEL_PRESETS["qwen3.5-4b-4bit"],
  standard: MLX_MODEL_PRESETS["qwen3.5-9b-4bit"],
  large: MLX_MODEL_PRESETS["qwen3.5-35b-a3b-4bit"],
  xl: MLX_MODEL_PRESETS["qwen3.5-122b-a10b-4bit"],
};

/**
 * Resolves a preset ID (`"qwen3.5-9b-8bit"`, `"gemma-4-26b-a4b-4bit"`), a tier ID (`"large"`),
 * a 2026 Hugging Face MLX repo ID, or a legacy aliased repo ID to its `MlxModelPresetSpec`.
 */
export function resolveMlxModelSpec(idOrRepo: string): MlxModelPresetSpec | null {
  const key = idOrRepo.trim();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(MLX_MODEL_PRESETS, key)) {
    return MLX_MODEL_PRESETS[key as MlxModelPresetId];
  }
  if (key === "small" || key === "standard" || key === "large" || key === "xl") {
    return MLX_RECOMMENDED_2026_TIERS[key];
  }
  const aliasTarget = MLX_LEGACY_MODEL_ALIASES[key];
  if (aliasTarget) {
    return MLX_MODEL_PRESETS[aliasTarget];
  }
  const byRepo = Object.values(MLX_MODEL_PRESETS).find(
    (spec) => spec.repoId.toLowerCase() === key.toLowerCase(),
  );
  return byRepo ?? null;
}

const THINK_REJECTION_RE =
  /chat_template_kwargs|enable_thinking|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i;

export { stripThinkingBlocks as stripMlxThinkingBlocks };

export interface MlxChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
}

export interface MlxToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface MlxToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface MlxStreamResult {
  text: string;
  reasoning?: string;
  hadThinkBlocks?: boolean;
  toolCalls: MlxToolCall[];
  finishReason: string | null;
}

export interface MlxBackendOptions {
  baseUrl?: string;
  tier?: BrainModel["id"];
  presetId?: MlxModelPresetId;
  modelId?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
}

/** Ensures MLX local inference never dials off-machine or metadata endpoints. */
export function validateLocalMlxUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:") {
    throw new Error(`Local MLX server URL must use http:// on loopback (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new Error("Local MLX server URL must not embed credentials.");
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(`Refused non-loopback MLX host "${host}"; local inference must remain on device.`);
  }
  return url;
}

/**
 * Strictly validates an `mlx_vlm` vision server URL to `http://127.0.0.1:<port>` ONLY
 * (never LAN, never external hosts, never embedded credentials) so screen pixels stay strictly on `127.0.0.1`.
 */
export function validateLoopbackMlxVlmUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:") {
    throw new Error(`Local mlx_vlm vision URL must use http:// on 127.0.0.1 (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new Error("Local mlx_vlm vision URL must not embed credentials.");
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (host !== "127.0.0.1") {
    throw new Error(
      `Refused non-127.0.0.1 mlx_vlm host "${host}"; Apple Silicon vision must stay strictly on 127.0.0.1.`,
    );
  }
  return url;
}

export class MlxBackend {
  readonly baseUrl: URL;
  readonly modelId: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private activeController: AbortController | null = null;
  private supportsChatTemplateKwargs = true;
  private resting = true;

  constructor(options: MlxBackendOptions = {}) {
    const rawUrl = options.baseUrl ?? process.env["ASTRA_NAVI_MLX_URL"] ?? "http://127.0.0.1:8080";
    this.baseUrl = validateLocalMlxUrl(rawUrl);
    const tier = options.tier ?? "large";
    const fromPreset = options.presetId ? MLX_MODEL_PRESETS[options.presetId]?.repoId : undefined;
    this.modelId = options.modelId ?? fromPreset ?? MLX_MODELS[tier].repoId;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  get isResting(): boolean {
    return this.resting;
  }

  /** Probes Apple Silicon architecture and local MLX runtime readiness (`/v1/models`). */
  async isAvailable(): Promise<{ available: boolean; models: string[]; reason?: string }> {
    if (this.platform !== "darwin" || this.arch !== "arm64") {
      return {
        available: false,
        models: [],
        reason: `MLX requires Apple Silicon (darwin/arm64), running on ${this.platform}/${this.arch}.`,
      };
    }
    try {
      const res = await this.fetchImpl(new URL("/v1/models", this.baseUrl).toString(), {
        method: "GET",
      });
      if (!res.ok) {
        return { available: false, models: [], reason: `MLX server returned HTTP ${res.status}.` };
      }
      const data = (await res.json()) as { data?: { id?: string }[] };
      const models = Array.isArray(data?.data)
        ? data.data.map((m) => m.id).filter((id): id is string => typeof id === "string")
        : [];
      return { available: true, models };
    } catch (err) {
      return {
        available: false,
        models: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Streams completions and structured tool calls from local `mlx_lm.server`, sending
   * `chat_template_kwargs: { enable_thinking: false }` (with automatic HTTP 400/422 retry fallback)
   * and stripping `<think>...</think>` blocks across SSE chunk boundaries.
   */
  async chatStream(options: {
    messages: readonly MlxChatMessage[];
    tools?: readonly MlxToolDefinition[];
    temperature?: number;
    maxTokens?: number;
    enableThinking?: boolean;
    signal?: AbortSignal;
    onDelta?: (textDelta: string) => void;
  }): Promise<MlxStreamResult> {
    this.resting = false;
    const controller = new AbortController();
    this.activeController = controller;
    if (options.signal) {
      options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    const endpoint = new URL("/v1/chat/completions", this.baseUrl).toString();
    const basePayload: Record<string, unknown> = {
      model: this.modelId,
      messages: options.messages,
      ...(options.tools && options.tools.length > 0 ? { tools: options.tools } : {}),
      temperature: options.temperature ?? 0.6,
      max_tokens: options.maxTokens ?? 1024,
      stream: true,
    };
    const enableThinking = options.enableThinking === true;

    const send = (withThinkingToggle: boolean): Promise<Response> =>
      this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(
          withThinkingToggle
            ? { ...basePayload, chat_template_kwargs: { enable_thinking: enableThinking } }
            : basePayload,
        ),
        signal: controller.signal,
      });

    const tryThinkingToggle = this.supportsChatTemplateKwargs;
    let res = await send(tryThinkingToggle);
    if (tryThinkingToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (THINK_REJECTION_RE.test(errBody) || errBody.trim() === "") {
        this.supportsChatTemplateKwargs = false;
        res = await send(false);
      } else {
        this.activeController = null;
        throw new Error(`MLX server error: HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      }
    }

    if (!res.ok) {
      this.activeController = null;
      throw new Error(`MLX server error: HTTP ${res.status}`);
    }

    // Handle non-streaming JSON fallback cleanly if a server returns JSON instead of SSE.
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.body || contentType.includes("application/json")) {
      try {
        const data = (await res.json()) as {
          error?: unknown;
          choices?: {
            finish_reason?: string | null;
            message?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
            };
          }[];
        };
        if (data.error !== undefined && data.error !== null) {
          const detail =
            typeof data.error === "string"
              ? data.error
              : typeof (data.error as { message?: unknown }).message === "string"
                ? String((data.error as { message: string }).message)
                : JSON.stringify(data.error);
          throw new Error(`MLX server error: ${detail.slice(0, 180)}`);
        }
        const first = data.choices?.[0];
        const raw = typeof first?.message?.content === "string" ? first.message.content : "";
        const reasoning =
          typeof first?.message?.reasoning_content === "string"
            ? first.message.reasoning_content
            : typeof first?.message?.reasoning === "string"
              ? first.message.reasoning
              : "";
        const cleaned = stripThinkingBlocks(raw);
        if (cleaned) options.onDelta?.(cleaned);
        const toolCalls: MlxToolCall[] = Array.isArray(first?.message?.tool_calls)
          ? first.message.tool_calls
              .filter((c) => typeof c.function?.name === "string" && c.function.name.length > 0)
              .map((c, idx) => ({
                id: c.id || `call_${idx}`,
                name: c.function?.name ?? "",
                argumentsJson: c.function?.arguments ?? "{}",
              }))
          : [];
        return {
          text: cleaned,
          reasoning,
          hadThinkBlocks: reasoning.trim().length > 0 || raw.toLowerCase().includes("<think>"),
          toolCalls,
          finishReason: typeof first?.finish_reason === "string" ? first.finish_reason : null,
        };
      } finally {
        this.activeController = null;
      }
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const thinkStripper = new StreamingThinkStripper();
    let buffer = "";
    let fullText = "";
    let reasoningText = "";
    let finishReason: string | null = null;
    let currentEventType = "";
    let streamError: Error | null = null;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    const handleSseLine = (line: string): void => {
      if (streamError) return;
      const trimmed = line.trim();
      if (!trimmed) {
        currentEventType = "";
        return;
      }
      if (trimmed.startsWith("event:")) {
        currentEventType = trimmed.slice(6).trim().toLowerCase();
        return;
      }
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (
        currentEventType === "error" ||
        (chunk["error"] !== undefined && chunk["error"] !== null)
      ) {
        const errObj = chunk["error"];
        const detail =
          typeof errObj === "string"
            ? errObj
            : errObj && typeof errObj === "object" && typeof (errObj as { message?: unknown }).message === "string"
              ? String((errObj as { message: string }).message)
              : JSON.stringify(errObj ?? chunk);
        streamError = new Error(`MLX stream error: ${detail.slice(0, 180)}`);
        return;
      }
      const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (!first) return;
      if (typeof first["finish_reason"] === "string") {
        finishReason = first["finish_reason"];
      }
      const delta = first["delta"] as Record<string, unknown> | undefined;
      if (!delta) return;
      const reasoningDelta =
        typeof delta["reasoning_content"] === "string"
          ? delta["reasoning_content"]
          : typeof delta["reasoning"] === "string"
            ? delta["reasoning"]
            : "";
      if (reasoningDelta.length > 0) {
        reasoningText += reasoningDelta;
      }
      if (typeof delta["content"] === "string" && delta["content"].length > 0) {
        const cleanDelta = thinkStripper.push(delta["content"]);
        if (cleanDelta.length > 0) {
          fullText += cleanDelta;
          options.onDelta?.(cleanDelta);
        }
      }
      const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
      for (const item of deltaTools) {
        if (typeof item !== "object" || item === null) continue;
        const tc = item as Record<string, unknown>;
        const idx = typeof tc["index"] === "number" ? tc["index"] : 0;
        const cur = toolAcc.get(idx) ?? {
          id: typeof tc["id"] === "string" ? tc["id"] : `call_${idx}`,
          name: "",
          args: "",
        };
        if (typeof tc["id"] === "string") cur.id = tc["id"];
        const fn = tc["function"] as Record<string, unknown> | undefined;
        if (fn) {
          if (typeof fn["name"] === "string") cur.name += fn["name"];
          if (typeof fn["arguments"] === "string") cur.args += fn["arguments"];
        }
        toolAcc.set(idx, cur);
      }
    };

    try {
      while (true) {
        if (streamError) break;
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0 && !streamError) {
          handleSseLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
        if (streamError) break;
      }
      if (!streamError && buffer.trim()) handleSseLine(buffer);
      if (streamError) throw streamError;
      const trailing = thinkStripper.flush();
      if (trailing.length > 0) {
        fullText += trailing;
        options.onDelta?.(trailing);
      }
    } finally {
      if (streamError) {
        await reader.cancel().catch(() => undefined);
      }
      this.activeController = null;
    }

    const toolCalls: MlxToolCall[] = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, v]) => v.name.length > 0)
      .map(([, v]) => ({ id: v.id, name: v.name, argumentsJson: v.args || "{}" }));

    return {
      text: fullText,
      reasoning: reasoningText,
      hadThinkBlocks: reasoningText.trim().length > 0 || thinkStripper.hadThinkBlocks,
      toolCalls,
      finishReason,
    };
  }

  rest(): void {
    this.activeController?.abort();
    this.activeController = null;
    this.resting = true;
  }

  dispose(): void {
    this.rest();
  }
}

// ---------- Strictly `127.0.0.1`-Only Apple Silicon `mlx_vlm` Vision Adapter ----------

export const DEFAULT_MLX_VLM_URL = "http://127.0.0.1:8081" as const;
export const DEFAULT_MLX_VLM_MODEL_ID = MLX_MODEL_PRESETS["qwen3.5-9b-4bit"].repoId;

export interface MlxVlmVisionAdapterOptions {
  /** Must strictly be `http://127.0.0.1:<port>` (refuses any other host). */
  baseUrl?: string;
  modelId?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Strictly `127.0.0.1`-only Apple Silicon `mlx_vlm` vision adapter implementing `VisionDescriber`.
 * Sends OpenAI-compatible `image_url` data URIs exclusively to `127.0.0.1`, enforces
 * `chat_template_kwargs: { enable_thinking: false }` with 400/422 retry fallback, and strips
 * `<think>...</think>` blocks + sanitizes vision descriptions before returning.
 */
export class MlxVlmVisionAdapter implements VisionDescriber {
  readonly baseUrl: URL;
  readonly modelId: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private activeController: AbortController | null = null;
  private supportsChatTemplateKwargs = true;

  constructor(options: MlxVlmVisionAdapterOptions = {}) {
    const rawUrl =
      options.baseUrl ?? process.env["ASTRA_NAVI_MLX_VLM_URL"] ?? DEFAULT_MLX_VLM_URL;
    this.baseUrl = validateLoopbackMlxVlmUrl(rawUrl);
    this.modelId = options.modelId?.trim() || DEFAULT_MLX_VLM_MODEL_ID;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 45_000);
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  async isAvailable(): Promise<{ available: boolean; models: string[]; reason?: string }> {
    if (this.platform !== "darwin" || this.arch !== "arm64") {
      return {
        available: false,
        models: [],
        reason: `mlx_vlm vision requires Apple Silicon (darwin/arm64), running on ${this.platform}/${this.arch}.`,
      };
    }
    try {
      const res = await this.fetchImpl(new URL("/v1/models", this.baseUrl).toString(), {
        method: "GET",
      });
      if (!res.ok) {
        return {
          available: false,
          models: [],
          reason: `mlx_vlm server returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as { data?: { id?: string }[] };
      const models = Array.isArray(data?.data)
        ? data.data.map((m) => m.id).filter((id): id is string => typeof id === "string")
        : [];
      return { available: true, models };
    } catch (err) {
      return {
        available: false,
        models: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async describeImage(imagePng: Buffer, options: VisionDescribeOptions): Promise<string | null> {
    if (this.platform !== "darwin" || this.arch !== "arm64") {
      return null;
    }
    const controller = new AbortController();
    this.activeController = controller;
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, controller.signal, timeoutSignal])
      : AbortSignal.any([controller.signal, timeoutSignal]);

    const endpoint = new URL("/v1/chat/completions", this.baseUrl).toString();
    const messages = buildVisionMessages(imagePng.toString("base64"), options);
    const basePayload: Record<string, unknown> = {
      model: this.modelId,
      messages,
      max_tokens: 512,
      temperature: 0.2,
      stream: false,
    };

    const send = (withThinkingToggle: boolean): Promise<Response> =>
      this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(
          withThinkingToggle
            ? { ...basePayload, chat_template_kwargs: { enable_thinking: false } }
            : basePayload,
        ),
        signal: combinedSignal,
      });

    try {
      const tryToggle = this.supportsChatTemplateKwargs;
      let res = await send(tryToggle);
      if (tryToggle && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => "");
        if (THINK_REJECTION_RE.test(errBody) || errBody.trim() === "") {
          this.supportsChatTemplateKwargs = false;
          res = await send(false);
        } else {
          throw new Error(`mlx_vlm vision error: HTTP ${res.status}: ${errBody.slice(0, 180)}`);
        }
      }
      if (!res.ok) {
        throw new Error(`mlx_vlm vision error: HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
      };
      const rawContent = data.choices?.[0]?.message?.content;
      const rawText =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .map((part) =>
                  typeof part === "object" &&
                  part !== null &&
                  typeof (part as { text?: unknown }).text === "string"
                    ? (part as { text: string }).text
                    : "",
                )
                .join(" ")
            : "";
      const cleaned = sanitizeVisionOutput(stripThinkingBlocks(rawText));
      return cleaned.length > 0 ? cleaned : null;
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  async dispose(): Promise<void> {
    this.activeController?.abort();
    this.activeController = null;
  }
}

/** Selects `"mlx"` on Apple Silicon when an MLX server is reachable; falls back cleanly to `"llama.cpp"` Metal. */
export async function selectLocalInferenceBackend(options: {
  platform?: NodeJS.Platform;
  arch?: string;
  preferMlx?: boolean;
  mlxBackend?: MlxBackend;
}): Promise<{ backend: "mlx" | "llama.cpp"; reason: string }> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "darwin" || arch !== "arm64") {
    return { backend: "llama.cpp", reason: `Using node-llama-cpp backend on ${platform}/${arch}.` };
  }
  if (options.preferMlx === false) {
    return { backend: "llama.cpp", reason: "MLX disabled by configuration; using node-llama-cpp Metal." };
  }
  const backend = options.mlxBackend ?? new MlxBackend({ platform, arch });
  const probe = await backend.isAvailable();
  if (probe.available) {
    return { backend: "mlx", reason: `Apple Silicon MLX active (${probe.models.length} local model(s)).` };
  }
  return {
    backend: "llama.cpp",
    reason: `MLX server unreachable (${probe.reason ?? "offline"}); falling back to node-llama-cpp Metal.`,
  };
}
