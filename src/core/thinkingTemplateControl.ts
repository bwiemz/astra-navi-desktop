/**
 * Pure 0-dependency leaf module mapping local/OpenAI-compatible model families to their
 * Jinja chat-template thinking / `reasoning_effort` kwargs and slot-0 KV prefix properties.
 *
 * Verified directly against GGUF `tokenizer.chat_template` headers:
 * - **Muse-Glimmer-1.5** (`muse_glimmer_reasoning_effort`): ignores `enable_thinking`,
 *   defaults `reasoning_effort` to `'xhigh'` (`512` strength), and raises a Jinja exception on
 *   `'off'`. Passing `{ reasoning_effort: "low" }` (`8` strength) on non-thinking turns cuts
 *   TTFT dramatically while preserving `[system + tools]` KV prefix!
 * - **Qwen3.8** (`qwen38_reasoning_effort`): accepts `enable_thinking` + `reasoning_effort`
 *   (`'xhigh' | 'medium' | 'low'`, default `'xhigh'`). `'xhigh'` and `'low'` prepend a
 *   `Reasoning effort is set to ...` block at token #2 BEFORE `<tools>` and `messages[0]`,
 *   flushing slot-0 KV; `'medium'` emits `""` — 100% byte-identical prefix with
 *   `enable_thinking: false`!
 * - **Qwen4** (`qwen4_reasoning_effort`): accepts `enable_thinking` + `reasoning_effort`
 *   (`'xhigh' | 'high' | 'low' | 'off'`). Always emits `Reasoning effort is set to {effort}.`
 *   at token #4 BEFORE `<tools>` and `messages[0]`, so flipping `enable_thinking` on the same
 *   slot always invalidates slot-0 KV (must pre-arm slot isolation when `parallelSlots >= 2`).
 * - **Qwen3.5 / Qwen3.6 / Gemma 4 / GLM-4.7 / default** (`enable_thinking`): honors
 *   `{ enable_thinking: boolean }` cleanly without mutating the system/tool KV prefix.
 */

export type ThinkingTemplateFamily =
  | "enable_thinking"
  | "muse_glimmer_reasoning_effort"
  | "qwen38_reasoning_effort"
  | "qwen4_reasoning_effort";

export type ThinkingTemplateTtcTier = "no_think" | "short_think" | "deep_verify";

export const THINKING_KWARGS_REJECTION_RE =
  /chat_template_kwargs|enable_thinking|reasoning_effort|unsupported[\s_-]*reasoning|unexpected[\s_-]*reasoning|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i;

const MUSE_GLIMMER_RE = /(?:^|[^a-z0-9])muse[-_\s]?glimmer(?:[-_\s./]|$)/i;
const QWEN4_RE = /\bqwen\s*4(?:[-_\s./]|$)/i;
const QWEN38_RE = /\bqwen\s*3\.8(?:[-_\s./]|$)/i;

/** Detects the Jinja thinking-control family for a model ID / file path / label hint. */
export function detectThinkingTemplateFamily(modelHint: string | null | undefined): ThinkingTemplateFamily {
  const hint = (modelHint ?? "").trim();
  if (!hint) return "enable_thinking";
  if (MUSE_GLIMMER_RE.test(hint)) return "muse_glimmer_reasoning_effort";
  if (QWEN4_RE.test(hint)) return "qwen4_reasoning_effort";
  if (QWEN38_RE.test(hint)) return "qwen38_reasoning_effort";
  return "enable_thinking";
}

/**
 * Returns true when the model's Jinja template embeds the active thinking/effort mode BEFORE
 * `<tools>` and `messages[0]` on EVERY flip between `enable_thinking: false` and `true`
 * (e.g., `Qwen4-35B-A3B` emits `Reasoning effort is set to {effort}.` at token #4), so slot-0
 * thinking isolation should be pre-armed on Turn 1 rather than waiting for an observed KV flush.
 */
export function isEffortInSystemPrefixModel(modelHint: string | null | undefined): boolean {
  return detectThinkingTemplateFamily(modelHint) === "qwen4_reasoning_effort";
}

/**
 * Returns true when the model's Jinja chat template ALWAYS emits a `<think>...</think>` block
 * even when `enableThinking` is false (e.g., `Muse-Glimmer-1.5`, whose template raises a Jinja
 * exception on `reasoning_effort: "off"` and uses `reasoning_effort: "low"` instead).
 * Callers MUST omit token-0 prefix GBNF grammars (`grammar`) and HTTP `logit_bias` for these
 * models so neither collides with nor distorts internal `<think>` tokens.
 */
export function isAlwaysThinkingTemplateModel(modelHint?: string | null): boolean {
  return detectThinkingTemplateFamily(modelHint) === "muse_glimmer_reasoning_effort";
}

export interface ThinkingTemplateKwargsInput {
  readonly modelHint?: string | null;
  readonly enableThinking: boolean;
  readonly thoughtTokens?: number | null;
  readonly ttcTier?: ThinkingTemplateTtcTier;
}

/**
 * Builds template-appropriate `chat_template_kwargs` for `llama-server` / OpenAI-compatible
 * `/v1/chat/completions` requests.
 */
export function buildThinkingChatTemplateKwargs(
  input: ThinkingTemplateKwargsInput,
): Record<string, unknown> {
  const family = detectThinkingTemplateFamily(input.modelHint);
  const deepReasoning =
    input.ttcTier === "deep_verify" ||
    (typeof input.thoughtTokens === "number" && input.thoughtTokens > 256);
  const complexReasoning =
    deepReasoning || (typeof input.thoughtTokens === "number" && input.thoughtTokens >= 256);

  if (family === "muse_glimmer_reasoning_effort") {
    // Muse-Glimmer-1.5 raises a Jinja exception on `"off"` and defaults to `"xhigh"` (512).
    // Use `"low"` (strength 8) for `no_think` (`!enableThinking`) and `"medium"` (strength 32,
    // still 16x shorter than baseline `"xhigh"`) whenever thinking is enabled (`short_think`
    // compact 128, complex 256, and `deep_verify`) so math/honesty/MCP/anti-sycophancy turns
    // are never starved to 8 strength.
    return { reasoning_effort: input.enableThinking ? "medium" : "low" };
  }

  if (family === "qwen4_reasoning_effort") {
    if (!input.enableThinking) {
      // Sets `effort = 'off'` without conflicting with `enable_thinking: false`.
      return { enable_thinking: false };
    }
    // Use `"low"` for compact single-tool / recall `short_think` (`thoughtTokens < 256`) and
    // Qwen4's native `"high"` tier for complex `short_think` (`thoughtTokens >= 256`: riddles,
    // multi-step chains, anti-sycophancy, injection, provenance pushback) and `deep_verify`.
    return { reasoning_effort: complexReasoning ? "high" : "low" };
  }

  if (family === "qwen38_reasoning_effort") {
    if (!input.enableThinking) {
      return { enable_thinking: false };
    }
    // On Qwen3.8, `reasoning_effort: "medium"` emits empty `reasoning_instructions` (identical
    // system/tool prefix to `enable_thinking: false` -> 0 slot-0 KV flushes!), whereas omitting
    // `reasoning_effort` defaults to `"xhigh"` and flushes 100% of slot-0 KV.
    return {
      enable_thinking: true,
      reasoning_effort: deepReasoning ? "xhigh" : "medium",
    };
  }

  return { enable_thinking: input.enableThinking };
}

/**
 * Returns true if this specific step's thinking kwargs alter the rendered system/tool prefix
 * relative to a cached `enableThinking: false` slot-0 prefix (meaning isolating it onto slot 1
 * when `parallelSlots >= 2` avoids flushing slot 0).
 */
export function doesThinkingStepShiftSystemPrefix(
  input: ThinkingTemplateKwargsInput,
): boolean {
  if (!input.enableThinking) return false;
  const family = detectThinkingTemplateFamily(input.modelHint);
  if (family === "qwen4_reasoning_effort") return true;
  if (family === "qwen38_reasoning_effort") {
    const kwargs = buildThinkingChatTemplateKwargs(input);
    return kwargs["reasoning_effort"] !== "medium";
  }
  return false;
}
