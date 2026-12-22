import type { ModelSpec, ProviderKind } from "./types.ts";

/**
 * Curated cloud API model catalog kept strictly separate from `ROLLING_MODEL_CATALOG`
 * (`src/core/models.ts`, which remains Apache-2.0 / MIT GGUF-only for download & VRAM checks).
 */
export const CLOUD_MODEL_CATALOG: readonly ModelSpec[] = [
  {
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6 (Anthropic)",
    locality: "remote-internet",
    baseUrl: "https://api.anthropic.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.003,
    costPer1kOutputUsd: 0.015,
  },
  {
    provider: "anthropic",
    modelId: "claude-opus-4-6",
    label: "Claude Opus 4.6 (Anthropic)",
    locality: "remote-internet",
    baseUrl: "https://api.anthropic.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.005,
    costPer1kOutputUsd: 0.025,
  },
  {
    provider: "anthropic",
    modelId: "claude-haiku-4-5",
    label: "Claude Haiku 4.5 (Anthropic)",
    locality: "remote-internet",
    baseUrl: "https://api.anthropic.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.001,
    costPer1kOutputUsd: 0.005,
  },
  {
    provider: "openai",
    modelId: "gpt-4.1",
    label: "GPT-4.1 (OpenAI)",
    locality: "remote-internet",
    baseUrl: "https://api.openai.com/v1",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 1_000_000,
    costPer1kInputUsd: 0.002,
    costPer1kOutputUsd: 0.008,
  },
  {
    provider: "openai",
    modelId: "gpt-4o",
    label: "GPT-4o (OpenAI)",
    locality: "remote-internet",
    baseUrl: "https://api.openai.com/v1",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 128_000,
    costPer1kInputUsd: 0.0025,
    costPer1kOutputUsd: 0.01,
  },
  {
    provider: "openai",
    modelId: "o3-mini",
    label: "o3-mini (OpenAI)",
    locality: "remote-internet",
    baseUrl: "https://api.openai.com/v1",
    supportsTools: true,
    supportsVision: false,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.0011,
    costPer1kOutputUsd: 0.0044,
  },
  {
    provider: "openai",
    modelId: "o4-mini",
    label: "o4-mini (OpenAI)",
    locality: "remote-internet",
    baseUrl: "https://api.openai.com/v1",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.0011,
    costPer1kOutputUsd: 0.0044,
  },
  {
    provider: "gemini",
    modelId: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro (Google)",
    locality: "remote-internet",
    baseUrl: "https://generativelanguage.googleapis.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 1_000_000,
    costPer1kInputUsd: 0.00125,
    costPer1kOutputUsd: 0.01,
  },
  {
    provider: "gemini",
    modelId: "gemini-2.5-flash",
    label: "Gemini 2.5 Flash (Google)",
    locality: "remote-internet",
    baseUrl: "https://generativelanguage.googleapis.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 1_000_000,
    costPer1kInputUsd: 0.00015,
    costPer1kOutputUsd: 0.0006,
  },
];

export function listCloudModels(provider?: ProviderKind): ModelSpec[] {
  return provider
    ? CLOUD_MODEL_CATALOG.filter((m) => m.provider === provider)
    : [...CLOUD_MODEL_CATALOG];
}

/**
 * Pricing fallback for retired/historical cloud model IDs so cost-audit history and existing
 * records keep accurate USD figures without exposing retired models in `CLOUD_MODEL_CATALOG`.
 */
const LEGACY_CLOUD_MODEL_SPECS: readonly ModelSpec[] = [
  {
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
    label: "Claude Sonnet 4.5 (Anthropic, legacy)",
    locality: "remote-internet",
    baseUrl: "https://api.anthropic.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.003,
    costPer1kOutputUsd: 0.015,
  },
  {
    provider: "anthropic",
    modelId: "claude-opus-4-5",
    label: "Claude Opus 4.5 (Anthropic, legacy)",
    locality: "remote-internet",
    baseUrl: "https://api.anthropic.com",
    supportsTools: true,
    supportsVision: true,
    supportsStructuredOutput: true,
    contextWindow: 200_000,
    costPer1kInputUsd: 0.005,
    costPer1kOutputUsd: 0.025,
  },
];

export function findCloudModelSpec(provider: ProviderKind, modelId: string): ModelSpec | null {
  const wanted = modelId.trim().toLowerCase();
  return (
    CLOUD_MODEL_CATALOG.find(
      (entry) => entry.provider === provider && entry.modelId.toLowerCase() === wanted,
    ) ??
    LEGACY_CLOUD_MODEL_SPECS.find(
      (entry) => entry.provider === provider && entry.modelId.toLowerCase() === wanted,
    ) ??
    null
  );
}
