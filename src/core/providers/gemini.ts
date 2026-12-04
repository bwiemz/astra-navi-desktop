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

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

function geminiEndpoint(baseUrl: string, modelId: string, stream: boolean): string {
  const safeModel = encodeURIComponent(modelId);
  const root = baseUrl.endsWith("/v1beta") ? baseUrl : `${baseUrl}/v1beta`;
  return stream
    ? `${root}/models/${safeModel}:streamGenerateContent?alt=sse`
    : `${root}/models/${safeModel}:generateContent`;
}

function convertTools(
  functions: ChatSessionModelFunctions | undefined,
  nameMap: OpenAiToolNameMap,
): Record<string, unknown>[] {
  if (!functions || Object.keys(functions).length === 0) return [];
  const declarations: Record<string, unknown>[] = [];
  for (const [realName, fn] of Object.entries(functions)) {
    const rawParams = fn.params as Record<string, unknown> | undefined;
    declarations.push({
      name: nameMap.realToWire.get(realName) ?? realName,
      description: fn.description ?? "",
      parameters:
        rawParams && typeof rawParams === "object"
          ? rawParams
          : { type: "object", properties: {} },
    });
  }
  return [{ functionDeclarations: declarations }];
}

function historyToGeminiContents(
  history: readonly ChatHistoryItem[],
  nameMap: OpenAiToolNameMap,
): GeminiContent[] {
  const out: GeminiContent[] = [];
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      out.push({ role: "user", parts: [{ text: item.text }] });
      continue;
    }
    if (item.type === "model") {
      const modelParts: GeminiPart[] = [];
      const toolResponses: GeminiPart[] = [];
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          modelParts.push({ text: part });
        } else if (typeof part === "object" && part.type === "functionCall") {
          const wireName = nameMap.realToWire.get(part.name) ?? part.name;
          modelParts.push({
            functionCall: {
              name: wireName,
              args: (part.params as Record<string, unknown>) ?? {},
            },
          });
          toolResponses.push({
            functionResponse: {
              name: wireName,
              response: {
                result:
                  typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
              },
            },
          });
        }
      }
      if (modelParts.length > 0) out.push({ role: "model", parts: modelParts });
      if (toolResponses.length > 0) out.push({ role: "user", parts: toolResponses });
    }
  }
  return out;
}

export interface GeminiAdapterOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

class GeminiChatSession implements ChatSessionLike {
  private readonly adapter: GeminiAdapter;
  private readonly modelId: string;
  private readonly dataClassification: DataClassification;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];

  constructor(
    adapter: GeminiAdapter,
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
    const contents = historyToGeminiContents([...this.history, userItem], nameMap);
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
          provider: "gemini",
          locality: this.adapter.locality,
          host: this.adapter.host,
          systemPrompt: effectiveSystem,
          messages: contents,
        });
        if (hookRes?.systemPrompt !== undefined) {
          effectiveSystem = hookRes.systemPrompt;
        }
        if (hookRes?.scrubText) {
          const scrub = hookRes.scrubText;
          effectiveSystem = scrub(effectiveSystem);
          for (const entry of contents) {
            for (const part of entry.parts) {
              if (typeof part.text === "string") {
                part.text = scrub(part.text);
              }
              if (part.functionCall?.args && typeof part.functionCall.args === "object") {
                part.functionCall.args = scrubJsonValueStrings(
                  part.functionCall.args,
                  scrub,
                ) as Record<string, unknown>;
              }
              if (part.functionResponse?.response) {
                part.functionResponse.response = scrubJsonValueStrings(
                  part.functionResponse.response,
                  scrub,
                ) as Record<string, unknown>;
              }
            }
          }
        }
      }
      const stepRes = await this.adapter.sendGenerateRequest({
        modelId: this.modelId,
        system: effectiveSystem,
        contents,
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

      const modelParts: GeminiPart[] = [];
      if (stepRes.text) modelParts.push({ text: stepRes.text });
      for (const tc of stepRes.toolCalls) {
        modelParts.push({ functionCall: { name: tc.wireName, args: tc.params } });
      }
      contents.push({ role: "model", parts: modelParts });

      const responseParts: GeminiPart[] = [];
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
        responseParts.push({
          functionResponse: {
            name: tc.wireName,
            response: { result: resultText },
          },
        });
      }
      contents.push({ role: "user", parts: responseParts });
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
    const decideContents: GeminiContent[] = [
      { role: "user", parts: [{ text: `${instruction}\n\nReply:\n${lastReply.slice(0, 4000)}` }] },
    ];
    if (extra?.beforeModelStep) {
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "gemini",
        locality: this.adapter.locality,
        host: this.adapter.host,
        systemPrompt: decideSystem,
        messages: decideContents,
      });
      if (hookRes?.systemPrompt !== undefined) {
        decideSystem = hookRes.systemPrompt;
      }
      if (hookRes?.scrubText) {
        const scrub = hookRes.scrubText;
        decideSystem = scrub(decideSystem);
        for (const entry of decideContents) {
          for (const part of entry.parts) {
            if (typeof part.text === "string") {
              part.text = scrub(part.text);
            }
          }
        }
      }
    }

    const res = await this.adapter.sendGenerateRequest({
      modelId: this.modelId,
      system: decideSystem,
      contents: decideContents,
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

export class GeminiAdapter implements ProviderAdapter {
  readonly id = "gemini" as const;
  readonly locality: ProviderLocality;
  readonly host: string | null;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GeminiAdapterOptions = {}) {
    const validated = validateProviderEndpointUrl(
      options.baseUrl ?? "",
      "https://generativelanguage.googleapis.com",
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
    this.defaultModel = options.model?.trim() || "gemini-2.5-flash";
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  }

  getModelSpec(modelId = this.defaultModel): ModelSpec {
    const known = findCloudModelSpec("gemini", modelId);
    if (known) return { ...known, baseUrl: this.baseUrl, locality: this.locality };
    return {
      provider: "gemini",
      modelId,
      label: `${modelId} (Google Gemini)`,
      locality: this.locality,
      baseUrl: this.baseUrl,
      supportsTools: true,
      supportsVision: true,
      supportsStructuredOutput: true,
      contextWindow: 1_000_000,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.apiKey) {
      return { ok: false, reason: "Gemini API key is not configured." };
    }
    return { ok: true };
  }

  async sendGenerateRequest(params: {
    modelId: string;
    system: string;
    contents: GeminiContent[];
    tools: Record<string, unknown>[];
    responseSchema?: Record<string, unknown>;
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
    assertProviderClassificationAllowed(params.dataClassification, this.locality, "gemini");
    if (!this.apiKey) {
      throw new Error("Gemini API key is required.");
    }

    const useStream = params.stream ?? true;
    const url = geminiEndpoint(this.baseUrl, params.modelId, useStream);

    const generationConfig: Record<string, unknown> = {
      temperature: params.temperature,
      maxOutputTokens: params.maxTokens,
    };
    if (params.responseSchema) {
      generationConfig["responseMimeType"] = "application/json";
      generationConfig["responseSchema"] = params.responseSchema;
    }

    const body: Record<string, unknown> = {
      contents: params.contents,
      generationConfig,
      ...(params.system.trim()
        ? { systemInstruction: { parts: [{ text: params.system }] } }
        : {}),
      ...(params.tools.length > 0 ? { tools: params.tools } : {}),
    };

    // Security invariant: NEVER append `?key=` to URL query strings; always pass `x-goog-api-key` header.
    const res = await this.fetchImpl(url, {
      method: "POST",
      // The key travels in `x-goog-api-key`, which `fetch` would carry on through a redirect.
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const sanitizedErr = errText.replaceAll(this.apiKey, "[hidden]");
      throw new Error(
        `Gemini API returned HTTP ${res.status}${sanitizedErr ? `: ${sanitizedErr.slice(0, 180)}` : ""}`,
      );
    }

    const extractFromPayload = (
      payload: Record<string, unknown>,
      emitDelta: boolean,
    ): {
      text: string;
      toolCalls: { id: string; wireName: string; params: Record<string, unknown> }[];
      inputTokens: number;
      outputTokens: number;
    } => {
      let text = "";
      const toolCalls: { id: string; wireName: string; params: Record<string, unknown> }[] = [];
      const candidates = Array.isArray(payload["candidates"]) ? payload["candidates"] : [];
      const first = candidates[0] as Record<string, unknown> | undefined;
      const content = first?.["content"] as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.["parts"]) ? (content["parts"] as GeminiPart[]) : [];
      for (const part of parts) {
        if (typeof part.text === "string" && part.text.length > 0) {
          text += part.text;
          if (emitDelta) params.onTextChunk?.(part.text);
        } else if (part.functionCall && typeof part.functionCall.name === "string") {
          toolCalls.push({
            id: `gem_call_${toolCalls.length}`,
            wireName: part.functionCall.name,
            params:
              part.functionCall.args && typeof part.functionCall.args === "object"
                ? part.functionCall.args
                : {},
          });
        }
      }
      const usage = payload["usageMetadata"] as Record<string, unknown> | undefined;
      return {
        text,
        toolCalls,
        inputTokens: typeof usage?.["promptTokenCount"] === "number" ? usage["promptTokenCount"] : 0,
        outputTokens:
          typeof usage?.["candidatesTokenCount"] === "number" ? usage["candidatesTokenCount"] : 0,
      };
    };

    const contentType = res.headers.get("content-type") ?? "";
    if (!useStream || !res.body || contentType.includes("application/json")) {
      const json = (await res.json()) as Record<string, unknown>;
      return extractFromPayload(json, true);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolCalls: { id: string; wireName: string; params: Record<string, unknown> }[] = [];

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const extracted = extractFromPayload(chunk, true);
      fullText += extracted.text;
      toolCalls.push(...extracted.toolCalls);
      if (extracted.inputTokens > 0) inputTokens = extracted.inputTokens;
      if (extracted.outputTokens > 0) outputTokens = extracted.outputTokens;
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

    return { text: fullText, toolCalls, inputTokens, outputTokens };
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    const modelId = req.modelId?.trim() || this.defaultModel;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const nameMap = buildOpenAiToolNameMap(Object.keys(req.tools ?? {}));
    const tools = convertTools(req.tools, nameMap);

    const contents: GeminiContent[] = turns.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    }));

    const result = await this.sendGenerateRequest({
      modelId,
      system,
      contents,
      tools,
      responseSchema: req.responseSchema,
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
      provider: "gemini",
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
    assertProviderClassificationAllowed(dataClassification, this.locality, "gemini");
    const modelId = options.modelId?.trim() || this.defaultModel;
    return new GeminiChatSession(
      this,
      modelId,
      options.systemPrompt,
      dataClassification,
    );
  }
}
