import {
  buildOpenAiToolNameMap,
  classifyInferenceEndpoint,
  convertFunctionsToOpenAiTools,
  OpenAiCompatibleSession,
  openAiModelSupportsTemperature,
  probeOpenAiModels,
  usesOpenAiMaxCompletionTokens,
  type ChatSessionLike,
  type InferenceBackendConfig,
  type OpenAiServerPreset,
} from "../openaiBackend.ts";
import { sameOriginRedirectsOnly } from "../sameOriginFetch.ts";
import { findCloudModelSpec } from "./catalog.ts";
import {
  assertProviderClassificationAllowed,
  normalizeMessagesToSimple,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderLocality,
  type ProviderResponse,
} from "./types.ts";

export interface OpenAiAdapterOptions {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  preset?: OpenAiServerPreset;
  fetchImpl?: typeof fetch;
}

export class OpenAiAdapter implements ProviderAdapter {
  readonly id = "openai" as const;
  readonly locality: ProviderLocality;
  private readonly baseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly preset: OpenAiServerPreset;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiAdapterOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").trim() || "https://api.openai.com/v1";
    const checked = classifyInferenceEndpoint(this.baseUrl);
    if (!checked.ok) {
      throw new Error(`Invalid OpenAI endpoint URL: ${checked.reason}`);
    }
    this.apiBaseUrl = checked.apiBaseUrl;
    this.locality = checked.scope;
    this.defaultModel = options.model?.trim() || "gpt-4.1";
    this.apiKey = options.apiKey?.trim() ?? "";
    this.preset = options.preset ?? "custom";
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  getEndpointConfig(): { baseUrl: string; apiBaseUrl: string; preset: OpenAiServerPreset } {
    return { baseUrl: this.baseUrl, apiBaseUrl: this.apiBaseUrl, preset: this.preset };
  }

  /**
   * The same provider with another model, preset or address. The configured key is only
   * ever sent to the address it was configured with: an override that points somewhere
   * else gets no key unless it is given one of its own.
   */
  withOverrides(overrides: {
    baseUrl?: string;
    preset?: OpenAiServerPreset;
    model?: string;
    apiKey?: string;
  }): OpenAiAdapter {
    const baseUrl = overrides.baseUrl ?? this.baseUrl;
    const checked = classifyInferenceEndpoint(baseUrl);
    const sameAddress = checked.ok && checked.apiBaseUrl === this.apiBaseUrl;
    return new OpenAiAdapter({
      baseUrl,
      model: overrides.model ?? this.defaultModel,
      apiKey: overrides.apiKey ?? (sameAddress ? this.apiKey : ""),
      preset: overrides.preset ?? this.preset,
      fetchImpl: this.fetchImpl,
    });
  }

  getModelSpec(modelId = this.defaultModel): ModelSpec {
    const cloud = findCloudModelSpec("openai", modelId);
    if (cloud && this.locality === "remote-internet") {
      return { ...cloud, baseUrl: this.apiBaseUrl };
    }
    return {
      provider: "openai",
      modelId,
      label: cloud?.label ?? `${modelId} (OpenAI-compatible)`,
      locality: this.locality,
      baseUrl: this.apiBaseUrl,
      supportsTools: true,
      supportsVision: cloud?.supportsVision ?? true,
      supportsStructuredOutput: true,
      contextWindow: cloud?.contextWindow ?? 128_000,
      ...(cloud?.costPer1kInputUsd !== undefined ? { costPer1kInputUsd: cloud.costPer1kInputUsd } : {}),
      ...(cloud?.costPer1kOutputUsd !== undefined
        ? { costPer1kOutputUsd: cloud.costPer1kOutputUsd }
        : {}),
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    if (this.locality === "remote-internet" && !this.apiKey) {
      return { ok: false, reason: "OpenAI API key is not configured." };
    }
    if (this.locality !== "remote-internet") {
      const probe = await probeOpenAiModels(
        { baseUrl: this.apiBaseUrl, apiKey: this.apiKey },
        { fetchImpl: this.fetchImpl, timeoutMs: 3000 },
      );
      return probe.ok ? { ok: true } : { ok: false, reason: probe.error ?? "Server unreachable." };
    }
    return { ok: true };
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    assertProviderClassificationAllowed(req.dataClassification, this.locality, "openai");
    const modelId = req.modelId?.trim() || this.defaultModel;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const messages = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...turns.map((t) => ({
        role: t.role,
        content: t.content,
        ...(t.toolCallId ? { tool_call_id: t.toolCallId } : {}),
      })),
    ];

    const nameMap = req.tools ? buildOpenAiToolNameMap(Object.keys(req.tools)) : undefined;
    const tools = req.tools ? convertFunctionsToOpenAiTools(req.tools, nameMap) : [];

    const baseBody: Record<string, unknown> = {
      model: modelId,
      messages,
      ...(openAiModelSupportsTemperature(modelId) ? { temperature: req.temperature ?? 0.3 } : {}),
      ...(usesOpenAiMaxCompletionTokens(modelId)
        ? { max_completion_tokens: req.maxTokens ?? 1024 }
        : { max_tokens: req.maxTokens ?? 1024 }),
      stream: false,
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.responseSchema
        ? {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "astra_response",
                strict: true,
                schema: req.responseSchema,
              },
            },
          }
        : {}),
    };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };

    const post = (withThinkingToggle: boolean, bodyOverride: Record<string, unknown> = baseBody): Promise<Response> =>
      this.fetchImpl(`${this.apiBaseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(
          withThinkingToggle
            ? { ...bodyOverride, chat_template_kwargs: { enable_thinking: false } }
            : bodyOverride,
        ),
        signal: req.signal,
      });

    // Preserve Qwen3.5 `enable_thinking: false` + 400/422 retry invariant for compatible servers,
    // and retry with `max_completion_tokens` if an endpoint rejects `max_tokens`.
    const tryThinkingToggle = this.locality !== "remote-internet";
    let activeBody = baseBody;
    let useThinkingToggle = tryThinkingToggle;
    let res = await post(useThinkingToggle, activeBody);
    if (useThinkingToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (/chat_template_kwargs|enable_thinking|extra_body|unknown|unrecognized|additional/i.test(errBody)) {
        useThinkingToggle = false;
        res = await post(false, activeBody);
      } else if (activeBody["max_tokens"] !== undefined && /max_completion_tokens/i.test(errBody)) {
        activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
        delete activeBody["max_tokens"];
        res = await post(useThinkingToggle, activeBody);
      } else {
        throw new Error(`OpenAI provider returned HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      }
    }
    if (res.status === 400 && activeBody["max_tokens"] !== undefined) {
      const errBody = await res.text().catch(() => "");
      if (/max_completion_tokens/i.test(errBody)) {
        activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
        delete activeBody["max_tokens"];
        res = await post(useThinkingToggle, activeBody);
      } else {
        throw new Error(`OpenAI provider returned HTTP ${res.status}: ${errBody.slice(0, 180)}`);
      }
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `OpenAI provider returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
      );
    }

    const data = (await res.json()) as {
      error?: { message?: string } | string;
      choices?: {
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    if (data.error !== undefined && data.error !== null) {
      const detail =
        typeof data.error === "string"
          ? data.error
          : data.error.message ?? JSON.stringify(data.error);
      throw new Error(`OpenAI provider error: ${detail.slice(0, 180)}`);
    }
    const firstChoice = data.choices?.[0];
    const msg = firstChoice?.message;
    const text = typeof msg?.content === "string" ? msg.content : "";
    if (text && req.onTextChunk) req.onTextChunk(text);
    const truncatedByLength = firstChoice?.finish_reason === "length";

    const toolCalls = Array.isArray(msg?.tool_calls)
      ? msg.tool_calls
          .filter(() => !truncatedByLength)
          .map((c, idx) => {
          const wireName = c.function?.name ?? "";
          const realName = nameMap?.wireToReal.get(wireName) ?? wireName;
          let params: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(c.function?.arguments ?? "{}") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              params = parsed as Record<string, unknown>;
            }
          } catch {
            params = {};
          }
          return {
            id: c.id || `call_${idx}`,
            name: realName,
            params,
          };
        })
      : undefined;

    const spec = this.getModelSpec(modelId);
    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    const estimatedCostUsd =
      spec.costPer1kInputUsd !== undefined && spec.costPer1kOutputUsd !== undefined
        ? (inputTokens / 1000) * spec.costPer1kInputUsd +
          (outputTokens / 1000) * spec.costPer1kOutputUsd
        : undefined;

    return {
      text,
      provider: "openai",
      modelId,
      locality: this.locality,
      ...(typeof firstChoice?.finish_reason === "string"
        ? { finishReason: firstChoice.finish_reason }
        : {}),
      ...(truncatedByLength ? { truncatedByLength: true } : {}),
      ...(data.usage
        ? {
            usage: {
              inputTokens,
              outputTokens,
              ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
            },
          }
        : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    assertProviderClassificationAllowed(
      options.dataClassification ?? "workspace",
      this.locality,
      "openai",
    );
    const cfg: InferenceBackendConfig = {
      provider: "openai-compatible",
      preset: this.preset,
      baseUrl: this.apiBaseUrl,
      model: options.modelId?.trim() || this.defaultModel,
      apiKey: this.apiKey,
    };
    const spec = this.getModelSpec(cfg.model);
    return new OpenAiCompatibleSession(cfg, options.systemPrompt, this.fetchImpl, spec.contextWindow);
  }
}
