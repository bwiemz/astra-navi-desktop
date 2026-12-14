import type { RoutingMode } from "../../core/dataRoutingPolicy.ts";
import type { OpenAiServerPreset } from "../../core/openaiBackend.ts";
import type { ProviderKind } from "../../core/providers/index.ts";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../../shared/openaiPresets.ts";

/**
 * What the daemon's model and routing RPCs accept (`cloudCascadeHandlers.ts`, and a turn's model
 * override in `runtime.ts`): provider kinds, routing modes and OpenAI-compatible server presets.
 */
export const VALID_PROVIDER_KINDS: readonly ProviderKind[] = [
  "local-llama",
  "mlx",
  "openai",
  "anthropic",
  "gemini",
];
export const VALID_ROUTING_MODES: readonly RoutingMode[] = [
  "local-only",
  "local-or-lan",
  "cloud-redacted",
  "cloud-allowed",
];
export const VALID_OPENAI_PRESETS: readonly OpenAiServerPreset[] = ALL_OPENAI_SERVER_PRESET_IDS;

export function isValidProviderKind(value: string): value is ProviderKind {
  return (VALID_PROVIDER_KINDS as readonly string[]).includes(value);
}

export function isValidRoutingMode(value: string): value is RoutingMode {
  return (VALID_ROUTING_MODES as readonly string[]).includes(value);
}

export function isValidOpenAiPreset(value: string): value is OpenAiServerPreset {
  return (VALID_OPENAI_PRESETS as readonly string[]).includes(value);
}
