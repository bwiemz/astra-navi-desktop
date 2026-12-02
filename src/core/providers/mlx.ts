import type { ChatHistoryItem, ChatModelResponse } from "node-llama-cpp";
import { MlxBackend, MLX_MODELS, type MlxChatMessage, type MlxToolDefinition } from "../mlxEngine.ts";
import {
  buildOpenAiToolNameMap,
  parseClaimDecisionScore,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
} from "../openaiBackend.ts";
import {
  normalizeMessagesToSimple,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./types.ts";

const MAX_TOOL_STEPS = 8;

function historyToMlxMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
): MlxChatMessage[] {
  const out: MlxChatMessage[] = [];
  if (systemPrompt.trim()) {
    out.push({ role: "system", content: systemPrompt });
  }
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      out.push({ role: "user", content: item.text });
      continue;
    }
    if (item.type === "model") {
      const textParts: string[] = [];
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          textParts.push(part);
        } else if (typeof part === "object" && part.type === "functionCall") {
          textParts.push(
            `[Tool ${part.name}]: ${typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? "")}`,
          );
        }
      }
      if (textParts.length > 0) {
        out.push({ role: "assistant", content: textParts.join("") });
      }
    }
  }
  return out;
}

class MlxChatSession implements ChatSessionLike {
  private readonly backend: MlxBackend;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];

  constructor(backend: MlxBackend, systemPrompt: string) {
    this.backend = backend;
    this.systemPrompt = systemPrompt;
  }

  getChatHistory(): ChatHistoryItem[] {
    return [{ type: "system", text: this.systemPrompt }, ...this.history];
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((i) => i.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((i) => i.type !== "system");
  }

  async prompt(text: string, options: ChatSessionPromptOptions = {}): Promise<string> {
    const userItem: ChatHistoryItem = { type: "user", text };
    const nameMap: OpenAiToolNameMap = buildOpenAiToolNameMap(Object.keys(options.functions ?? {}));
    const tools: MlxToolDefinition[] = Object.entries(options.functions ?? {}).map(([real, fn]) => ({
      type: "function",
      function: {
        name: nameMap.realToWire.get(real) ?? real,
        description: fn.description ?? "",
        parameters:
          fn.params && typeof fn.params === "object"
            ? (fn.params as Record<string, unknown>)
            : { type: "object", properties: {} },
      },
    }));

    const wire = historyToMlxMessages(this.systemPrompt, [...this.history, userItem]);
    const modelResponseParts: ChatModelResponse["response"] = [];
    let finalAssistantText = "";

    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (options.signal?.aborted) break;
      const result = await this.backend.chatStream({
        messages: wire,
        ...(tools.length > 0 ? { tools } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onTextChunk ? { onDelta: options.onTextChunk } : {}),
      });
      if (result.text) {
        finalAssistantText += result.text;
        modelResponseParts.push(result.text);
      }
      if (result.toolCalls.length === 0 || !options.functions) break;
      wire.push({ role: "assistant", content: result.text });
      for (const call of result.toolCalls) {
        const realName = nameMap.wireToReal.get(call.name) ?? call.name;
        const fn = options.functions[realName];
        let params: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(call.argumentsJson || "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            params = parsed as Record<string, unknown>;
          }
        } catch {
          params = {};
        }
        let resultText: string;
        if (!fn) {
          resultText = `That failed: unknown tool "${realName}".`;
        } else {
          try {
            const raw = await fn.handler(params as never);
            resultText = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
          } catch (err) {
            resultText = `That failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        modelResponseParts.push({
          type: "functionCall",
          name: realName,
          params,
          result: resultText,
        });
        wire.push({ role: "tool", content: resultText, tool_call_id: call.id });
      }
    }

    this.history.push(userItem, { type: "model", response: modelResponseParts });
    return finalAssistantText;
  }

  async decide(
    checkSpec: unknown,
    extra?: { signal?: AbortSignal },
  ): Promise<{ claimed: { value: number } }> {
    const lastModel = [...this.history].reverse().find((item) => item.type === "model");
    const lastReply =
      lastModel && lastModel.type === "model"
        ? lastModel.response.filter((p): p is string => typeof p === "string").join("").trim()
        : "";
    if (!lastReply) return { claimed: { value: 0 } };
    const spec = (typeof checkSpec === "object" && checkSpec !== null ? checkSpec : {}) as Record<
      string,
      unknown
    >;
    const claimed = (
      typeof spec["claimed"] === "object" && spec["claimed"] !== null ? spec["claimed"] : {}
    ) as Record<string, unknown>;
    const instruction =
      typeof claimed["instruction"] === "string"
        ? claimed["instruction"]
        : "Does the reply claim an action was carried out?";
    const res = await this.backend.chatStream({
      messages: [
        {
          role: "system",
          content: 'Reply ONLY with JSON {"claimed": <number 0.0..1.0>} and nothing else.',
        },
        { role: "user", content: `${instruction}\n\nReply:\n${lastReply.slice(0, 4000)}` },
      ],
      temperature: 0,
      maxTokens: 256,
      signal: extra?.signal,
    });
    return { claimed: { value: parseClaimDecisionScore(res.text) ?? 0 } };
  }

  dispose(): void {
    this.backend.rest();
  }
}

export interface MlxAdapterOptions {
  baseUrl?: string;
  modelId?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
}

export class MlxAdapter implements ProviderAdapter {
  readonly id = "mlx" as const;
  readonly locality = "local-loopback" as const;
  private readonly options: MlxAdapterOptions;
  private readonly backend: MlxBackend;

  constructor(options: MlxAdapterOptions = {}) {
    this.options = options;
    this.backend = new MlxBackend(options);
  }

  getBaseUrl(): string {
    return this.backend.baseUrl.toString();
  }

  withOverrides(overrides: { baseUrl?: string; modelId?: string }): MlxAdapter {
    return new MlxAdapter({
      ...this.options,
      ...(overrides.baseUrl ? { baseUrl: overrides.baseUrl } : {}),
      ...(overrides.modelId ? { modelId: overrides.modelId } : {}),
    });
  }

  getModelSpec(modelId = this.backend.modelId): ModelSpec {
    const known = Object.values(MLX_MODELS).find((m) => m.repoId === modelId);
    return {
      provider: "mlx",
      modelId,
      label: known?.label ?? `${modelId} (Apple MLX)`,
      locality: "local-loopback",
      baseUrl: this.backend.baseUrl.toString(),
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: known?.maxContext ?? 32_768,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const res = await this.backend.isAvailable();
    return { ok: res.available, ...(res.reason ? { reason: res.reason } : {}) };
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    const modelId = req.modelId ?? this.backend.modelId;
    const backend =
      modelId === this.backend.modelId
        ? this.backend
        : new MlxBackend({ ...this.options, modelId });
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const messages: MlxChatMessage[] = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...turns.map((t) => ({
        role: t.role,
        content: t.content,
        ...(t.toolCallId ? { tool_call_id: t.toolCallId } : {}),
      })),
    ];
    const result = await backend.chatStream({
      messages,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal: req.signal,
      onDelta: req.onTextChunk,
    });
    return {
      text: result.text,
      provider: "mlx",
      modelId,
      locality: "local-loopback",
    };
  }

  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
  }): ChatSessionLike {
    const backend =
      options.modelId && options.modelId !== this.backend.modelId
        ? new MlxBackend({ ...this.options, modelId: options.modelId })
        : this.backend;
    return new MlxChatSession(backend, options.systemPrompt);
  }

  dispose(): void {
    this.backend.dispose();
  }
}
