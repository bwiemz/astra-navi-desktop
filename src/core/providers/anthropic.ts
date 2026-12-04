import type { ChatHistoryItem, ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";
import {
  buildOpenAiToolNameMap,
  classifyInferenceEndpoint,
  parseClaimDecisionScore,
  scrubJsonValueStrings,
  type BeforeModelStepHook,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
} from "../openaiBackend.ts";
import { sameOriginRedirectsOnly } from "../sameOriginFetch.ts";
import { findCloudModelSpec } from "./catalog.ts";
import {
  assertProviderClassificationAllowed,
  normalizeMessagesToSimple,
  validateProviderEndpointUrl,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderLocality,
  type ProviderResponse,
} from "./types.ts";

const MAX_TOOL_STEPS = 8;

interface AnthropicBlock {
  type: "text" | "tool_use" | "tool_result";
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
}

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
}

interface AnthropicToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

function messagesEndpoint(baseUrl: string): string {
  return baseUrl.endsWith("/v1") ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
}

function convertTools(
  functions: ChatSessionModelFunctions | undefined,
  nameMap: OpenAiToolNameMap,
): AnthropicToolSpec[] {
  if (!functions) return [];
  const out: AnthropicToolSpec[] = [];
  for (const [realName, fn] of Object.entries(functions)) {
    const rawParams = fn.params as Record<string, unknown> | undefined;
    out.push({
      name: nameMap.realToWire.get(realName) ?? realName,
      description: fn.description ?? "",
      input_schema:
        rawParams && typeof rawParams === "object"
          ? rawParams
          : { type: "object", properties: {} },
    });
  }
  return out;
}

function historyToAnthropicWire(
  history: readonly ChatHistoryItem[],
  nameMap: OpenAiToolNameMap,
): AnthropicWireMessage[] {
  const wire: AnthropicWireMessage[] = [];
  let counter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      wire.push({ role: "user", content: item.text });
      continue;
    }
    if (item.type === "model") {
      const assistantBlocks: AnthropicBlock[] = [];
      const toolResults: AnthropicBlock[] = [];
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          assistantBlocks.push({ type: "text", text: part });
        } else if (typeof part === "object" && part.type === "functionCall") {
          counter += 1;
          const id = `toolu_hist_${counter}`;
          assistantBlocks.push({
            type: "tool_use",
            id,
            name: nameMap.realToWire.get(part.name) ?? part.name,
            input: (part.params as Record<string, unknown>) ?? {},
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: id,
            content:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (assistantBlocks.length > 0) {
        wire.push({ role: "assistant", content: assistantBlocks });
      }
      if (toolResults.length > 0) {
        wire.push({ role: "user", content: toolResults });
      }
    }
  }
  return wire;
}

export interface AnthropicAdapterOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

class AnthropicChatSession implements ChatSessionLike {
  private readonly adapter: AnthropicAdapter;
  private readonly modelId: string;
  private readonly dataClassification: DataClassification;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];

  constructor(
    adapter: AnthropicAdapter,
    modelId: string,
    systemPrompt: string,
    dataClassification: DataClassification,
  ) {
    this.adapter = adapter;
    this.modelId = modelId;
    this.systemPrompt = systemPrompt;
    this.dataClassification = dataClassification;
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
    const knownNames = new Set<string>(Object.keys(options.functions ?? {}));
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") knownNames.add(part.name);
      }
    }
    const nameMap = buildOpenAiToolNameMap(knownNames);
    const wire = historyToAnthropicWire([...this.history, userItem], nameMap);
    const tools = convertTools(options.functions, nameMap);
    const modelResponseParts: ChatModelResponse["response"] = [];
    let finalAssistantText = "";

    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (options.signal?.aborted) break;
      let effectiveSystem = this.systemPrompt;
      if (options.beforeModelStep) {
        const hookRes = await options.beforeModelStep({
          step,
          kind: "prompt",
          provider: "anthropic",
          locality: this.adapter.locality,
          host: this.adapter.host,
          systemPrompt: effectiveSystem,
          messages: wire,
        });
        if (hookRes?.systemPrompt !== undefined) {
          effectiveSystem = hookRes.systemPrompt;
        }
        if (hookRes?.scrubText) {
          const scrub = hookRes.scrubText;
          effectiveSystem = scrub(effectiveSystem);
          for (const msg of wire) {
            if (typeof msg.content === "string") {
              msg.content = scrub(msg.content);
            } else if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (typeof block.text === "string") block.text = scrub(block.text);
                if (typeof block.content === "string") block.content = scrub(block.content);
                if (block.input && typeof block.input === "object") {
                  block.input = scrubJsonValueStrings(block.input, scrub) as Record<string, unknown>;
                }
              }
            }
          }
        }
      }
      const stepRes = await this.adapter.sendMessagesRequest({
        modelId: this.modelId,
        system: effectiveSystem,
        messages: wire,
        tools,
        dataClassification: this.dataClassification,
        maxTokens: options.maxTokens ?? 1024,
        temperature: options.temperature ?? 0.4,
        signal: options.signal,
        onTextChunk: options.onTextChunk,
      });

      if (stepRes.text) {
        finalAssistantText += stepRes.text;
        modelResponseParts.push(stepRes.text);
      }
      if (stepRes.toolCalls.length === 0 || !options.functions) break;

      const assistantBlocks: AnthropicBlock[] = [];
      if (stepRes.text) assistantBlocks.push({ type: "text", text: stepRes.text });
      for (const tc of stepRes.toolCalls) {
        assistantBlocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.wireName,
          input: tc.params,
        });
      }
      wire.push({ role: "assistant", content: assistantBlocks });

      const resultBlocks: AnthropicBlock[] = [];
      for (const tc of stepRes.toolCalls) {
        const realName = nameMap.wireToReal.get(tc.wireName) ?? tc.wireName;
        const fn = options.functions[realName];
        let resultText: string;
        if (!fn) {
          resultText = `That failed: unknown tool "${realName}".`;
        } else {
          try {
            const raw = await fn.handler(tc.params as never);
            resultText = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
          } catch (err) {
            resultText = `That failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        modelResponseParts.push({
          type: "functionCall",
          name: realName,
          params: tc.params,
          result: resultText,
        });
        resultBlocks.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: resultText,
        });
      }
      wire.push({ role: "user", content: resultBlocks });
    }

    this.history.push(userItem, { type: "model", response: modelResponseParts });
    return finalAssistantText;
  }

  async decide(
    checkSpec: unknown,
    extra?: { signal?: AbortSignal; beforeModelStep?: BeforeModelStepHook },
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

    let decideSystem = 'Reply ONLY with JSON {"claimed": <number 0.0..1.0>} and nothing else.';
    const decideMessages: AnthropicWireMessage[] = [
      { role: "user", content: `${instruction}\n\nReply:\n${lastReply.slice(0, 4000)}` },
    ];
    if (extra?.beforeModelStep) {
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "anthropic",
        locality: this.adapter.locality,
        host: this.adapter.host,
        systemPrompt: decideSystem,
        messages: decideMessages,
      });
      if (hookRes?.systemPrompt !== undefined) {
        decideSystem = hookRes.systemPrompt;
      }
      if (hookRes?.scrubText) {
        const scrub = hookRes.scrubText;
        decideSystem = scrub(decideSystem);
        for (const msg of decideMessages) {
          if (typeof msg.content === "string") {
            msg.content = scrub(msg.content);
          }
        }
      }
    }

    const res = await this.adapter.sendMessagesRequest({
      modelId: this.modelId,
      system: decideSystem,
      messages: decideMessages,
      tools: [],
      dataClassification: this.dataClassification,
      maxTokens: 256,
      temperature: 0,
      signal: extra?.signal,
      stream: false,
    });
    return { claimed: { value: parseClaimDecisionScore(res.text) ?? 0 } };
  }

  dispose(): void {
    // Stateless HTTP client.
  }
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = "anthropic" as const;
  readonly locality: ProviderLocality;
  readonly host: string | null;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnthropicAdapterOptions = {}) {
    const validated = validateProviderEndpointUrl(
      options.baseUrl ?? "",
      "https://api.anthropic.com",
    );
    this.baseUrl = validated.baseUrl;
    this.locality = validated.locality;
    const checked = classifyInferenceEndpoint(this.baseUrl);
    this.host = checked.ok ? checked.host : (() => {
      try {
        return new URL(this.baseUrl).host || null;
      } catch {
        return null;
      }
    })();
    this.apiKey = options.apiKey?.trim() ?? "";
    this.defaultModel = options.model?.trim() || "claude-sonnet-4-5";
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  getModelSpec(modelId = this.defaultModel): ModelSpec {
    const known = findCloudModelSpec("anthropic", modelId);
    if (known) return { ...known, baseUrl: this.baseUrl, locality: this.locality };
    return {
      provider: "anthropic",
      modelId,
      label: `${modelId} (Anthropic)`,
      locality: this.locality,
      baseUrl: this.baseUrl,
      supportsTools: true,
      supportsVision: true,
      supportsStructuredOutput: true,
      contextWindow: 200_000,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.apiKey) {
      return { ok: false, reason: "Anthropic API key is not configured." };
    }
    return { ok: true };
  }

  async sendMessagesRequest(params: {
    modelId: string;
    system: string;
    messages: AnthropicWireMessage[];
    tools: AnthropicToolSpec[];
    dataClassification: DataClassification;
    maxTokens: number;
    temperature: number;
    signal?: AbortSignal;
    onTextChunk?: (delta: string) => void;
    stream?: boolean;
  }): Promise<{
    text: string;
    toolCalls: { id: string; wireName: string; params: Record<string, unknown> }[];
    inputTokens: number;
    outputTokens: number;
  }> {
    assertProviderClassificationAllowed(params.dataClassification, this.locality, "anthropic");
    if (!this.apiKey) {
      throw new Error("Anthropic API key is required.");
    }

    const useStream = params.stream ?? true;
    const body: Record<string, unknown> = {
      model: params.modelId,
      max_tokens: params.maxTokens,
      temperature: params.temperature,
      messages: params.messages,
      stream: useStream,
      ...(params.system.trim() ? { system: params.system } : {}),
      ...(params.tools.length > 0 ? { tools: params.tools } : {}),
    };

    const res = await this.fetchImpl(messagesEndpoint(this.baseUrl), {
      method: "POST",
      // The key travels in `x-api-key`, which `fetch` would carry to wherever a redirect points.
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Anthropic API returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 180)}` : ""}`,
      );
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!useStream || !res.body || contentType.includes("application/json")) {
      const json = (await res.json()) as {
        content?: AnthropicBlock[];
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      let text = "";
      const toolCalls: { id: string; wireName: string; params: Record<string, unknown> }[] = [];
      for (const blk of json.content ?? []) {
        if (blk.type === "text" && typeof blk.text === "string") {
          text += blk.text;
        } else if (blk.type === "tool_use" && typeof blk.name === "string") {
          toolCalls.push({
            id: blk.id ?? `toolu_${toolCalls.length}`,
            wireName: blk.name,
            params: blk.input && typeof blk.input === "object" ? blk.input : {},
          });
        }
      }
      if (text && params.onTextChunk) params.onTextChunk(text);
      return {
        text,
        toolCalls,
        inputTokens: json.usage?.input_tokens ?? 0,
        outputTokens: json.usage?.output_tokens ?? 0,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const blockAcc = new Map<number, { type: string; id: string; name: string; jsonBuf: string }>();

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const evType = ev["type"];
      if (evType === "message_start") {
        const msg = ev["message"] as Record<string, unknown> | undefined;
        const usage = msg?.["usage"] as Record<string, unknown> | undefined;
        if (typeof usage?.["input_tokens"] === "number") inputTokens = usage["input_tokens"];
      } else if (evType === "message_delta") {
        const usage = ev["usage"] as Record<string, unknown> | undefined;
        if (typeof usage?.["output_tokens"] === "number") outputTokens = usage["output_tokens"];
      } else if (evType === "content_block_start") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const cb = ev["content_block"] as Record<string, unknown> | undefined;
        if (cb && cb["type"] === "tool_use") {
          blockAcc.set(idx, {
            type: "tool_use",
            id: typeof cb["id"] === "string" ? cb["id"] : `toolu_${idx}`,
            name: typeof cb["name"] === "string" ? cb["name"] : "",
            jsonBuf: "",
          });
        }
      } else if (evType === "content_block_delta") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const delta = ev["delta"] as Record<string, unknown> | undefined;
        if (!delta) return;
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          fullText += delta["text"];
          params.onTextChunk?.(delta["text"]);
        } else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          const acc = blockAcc.get(idx);
          if (acc) acc.jsonBuf += delta["partial_json"];
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) handleLine(buffer);
    } finally {
      reader.releaseLock();
    }

    const toolCalls = [...blockAcc.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, b]) => b.type === "tool_use" && b.name.length > 0)
      .map(([, b]) => {
        let parsedParams: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(b.jsonBuf || "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedParams = parsed as Record<string, unknown>;
          }
        } catch {
          parsedParams = {};
        }
        return { id: b.id, wireName: b.name, params: parsedParams };
      });

    return { text: fullText, toolCalls, inputTokens, outputTokens };
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    const modelId = req.modelId?.trim() || this.defaultModel;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const nameMap = buildOpenAiToolNameMap(Object.keys(req.tools ?? {}));
    const tools = convertTools(req.tools, nameMap);

    const wireMessages: AnthropicWireMessage[] = turns.map((t) => ({
      role: t.role === "assistant" ? "assistant" : "user",
      content: t.content,
    }));

    const effectiveSystem = req.responseSchema
      ? `${system}\n\nRespond strictly with valid JSON matching schema: ${JSON.stringify(req.responseSchema)}`.trim()
      : system;

    const result = await this.sendMessagesRequest({
      modelId,
      system: effectiveSystem,
      messages: wireMessages,
      tools,
      dataClassification: req.dataClassification,
      maxTokens: req.maxTokens ?? 1024,
      temperature: req.temperature ?? 0.3,
      signal: req.signal,
      onTextChunk: req.onTextChunk,
      stream: Boolean(req.onTextChunk),
    });

    const spec = this.getModelSpec(modelId);
    const estimatedCostUsd =
      spec.costPer1kInputUsd !== undefined && spec.costPer1kOutputUsd !== undefined
        ? (result.inputTokens / 1000) * spec.costPer1kInputUsd +
          (result.outputTokens / 1000) * spec.costPer1kOutputUsd
        : undefined;

    return {
      text: result.text,
      provider: "anthropic",
      modelId,
      locality: this.locality,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      },
      ...(result.toolCalls.length > 0
        ? {
            toolCalls: result.toolCalls.map((tc) => ({
              id: tc.id,
              name: nameMap.wireToReal.get(tc.wireName) ?? tc.wireName,
              params: tc.params,
            })),
          }
        : {}),
    };
  }

  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    const dataClassification = options.dataClassification ?? "workspace";
    assertProviderClassificationAllowed(dataClassification, this.locality, "anthropic");
    const modelId = options.modelId?.trim() || this.defaultModel;
    return new AnthropicChatSession(
      this,
      modelId,
      options.systemPrompt,
      dataClassification,
    );
  }
}
