/**
 * Pure browser-safe OpenAI-compatible inference preset metadata.
 * Kept free of Node built-ins so renderer bundles never externalize `node:crypto`.
 */

export type InferenceProvider = "local" | "openai-compatible";
export type OpenAiServerPreset = "ollama" | "lm-studio" | "llama-server" | "custom";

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
  custom: {
    label: "Custom OpenAI-compatible",
    defaultUrl: "",
    placeholderModel: "model-id",
  },
};
