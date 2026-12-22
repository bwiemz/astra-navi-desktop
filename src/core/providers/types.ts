import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import type { AudioTaintContext } from "../omniAudioInput.ts";
import { classifyInferenceEndpoint, type ChatSessionLike } from "../openaiBackend.ts";

export type ProviderKind = "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
export type ProviderLocality = "local-gguf" | "local-loopback" | "private-lan" | "remote-internet";
export type DataClassification = "public" | "workspace" | "private" | "local-only";

export interface ModelSpec {
  provider: ProviderKind;
  modelId: string;
  label: string;
  locality: ProviderLocality;
  baseUrl?: string;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsStructuredOutput: boolean;
  contextWindow: number;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
}

export interface SimpleProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
}

export interface ProviderCompletionRequest {
  taskId: string;
  modelId?: string;
  systemPrompt?: string;
  messages: readonly ChatHistoryItem[] | readonly SimpleProviderMessage[];
  tools?: ChatSessionModelFunctions;
  responseSchema?: Record<string, unknown>;
  dataClassification: DataClassification;
  maxTokens?: number;
  temperature?: number;
  /** Sampling seed, where the provider takes one (her code-fix tries, R61); others ignore it. */
  seed?: number;
  signal?: AbortSignal;
  onTextChunk?: (delta: string) => void;
}

export interface ProviderResponse {
  text: string;
  provider: ProviderKind;
  modelId: string;
  locality: ProviderLocality;
  usage?: { inputTokens: number; outputTokens: number; estimatedCostUsd?: number };
  toolCalls?: { id: string; name: string; params: Record<string, unknown> }[];
  /** Present when audio input was processed (WhisperInject `audioTaint` propagation). */
  audioTaint?: AudioTaintContext;
  /** Provider finish/stop reason when reported (e.g. `"length"`, `"max_tokens"`, `"MAX_TOKENS"`). */
  finishReason?: string | null;
  /** True when generation stopped at the output token ceiling. */
  truncatedByLength?: boolean;
}

export interface ProviderAdapter {
  readonly id: ProviderKind;
  readonly locality: ProviderLocality;
  getModelSpec(modelId: string): ModelSpec;
  isAvailable(): Promise<{ ok: boolean; reason?: string }>;
  /**
   * False when answering would first have to fetch the model (a local model not yet on disk).
   * Work the router moves here from where it was bound is never given to such an adapter.
   */
  readyWithoutDownload?(): boolean;
  complete(req: ProviderCompletionRequest): Promise<ProviderResponse>;
  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike;
  dispose?(): Promise<void> | void;
}

/**
 * The address an adapter sends a model's requests to, as the adapter itself reports it.
 * What is shown for a route (badge, consent) is described from this, never from a binding.
 */
export function adapterBaseUrl(adapter: ProviderAdapter, modelId: string): string | undefined {
  return adapter.getModelSpec(modelId).baseUrl?.trim() || undefined;
}

export function isLocalOnlyLocality(locality: ProviderLocality): boolean {
  return locality === "local-gguf" || locality === "local-loopback";
}

/** Fail-closed guard inside every ProviderAdapter preventing `local-only` payloads from crossing LAN/internet. */
export function assertProviderClassificationAllowed(
  dataClassification: DataClassification,
  locality: ProviderLocality,
  providerId: ProviderKind,
): void {
  if (dataClassification === "local-only" && !isLocalOnlyLocality(locality)) {
    throw new Error(
      `Fail-closed routing violation: "${dataClassification}" data cannot be dispatched to ${providerId} (${locality}).`,
    );
  }
}

export function validateProviderEndpointUrl(
  rawUrl: string,
  fallbackUrl: string,
): { baseUrl: string; host: string; locality: Exclude<ProviderLocality, "local-gguf"> } {
  const effective = rawUrl.trim() || fallbackUrl;
  const checked = classifyInferenceEndpoint(effective);
  if (!checked.ok) {
    throw new Error(`Unsafe provider endpoint URL: ${checked.reason}`);
  }
  const normalizedBase = effective.replace(/(?<!\/)\/+$/, "");
  return {
    baseUrl: normalizedBase,
    host: checked.host,
    locality: checked.scope,
  };
}

export function normalizeMessagesToSimple(
  messages: readonly ChatHistoryItem[] | readonly SimpleProviderMessage[],
  systemPrompt?: string,
): { system: string; turns: SimpleProviderMessage[] } {
  const systemParts: string[] = [];
  if (systemPrompt?.trim()) systemParts.push(systemPrompt.trim());
  const turns: SimpleProviderMessage[] = [];

  for (const item of messages) {
    if ("role" in item) {
      if (item.role === "system") {
        if (item.content.trim()) systemParts.push(item.content.trim());
      } else {
        turns.push(item);
      }
      continue;
    }
    if (item.type === "system") {
      if (typeof item.text === "string" && item.text.trim()) systemParts.push(item.text.trim());
    } else if (item.type === "user") {
      turns.push({ role: "user", content: item.text });
    } else if (item.type === "model") {
      const textParts: string[] = [];
      for (const part of item.response) {
        if (typeof part === "string") textParts.push(part);
        else if (part.type === "functionCall") {
          textParts.push(
            `[Tool ${part.name}]: ${typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? "")}`,
          );
        }
      }
      if (textParts.length > 0) {
        turns.push({ role: "assistant", content: textParts.join("") });
      }
    }
  }

  return { system: systemParts.join("\n\n"), turns };
}
