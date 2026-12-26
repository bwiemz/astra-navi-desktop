import type { ChatHistoryItem, ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";
import {
  containsFoldedBranchMarkup,
  isFoldedBranchEcho,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
} from "../contextFolding.ts";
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
import {
  DEFAULT_MAX_TOOL_STEPS,
  FOLDED_BRANCH_ECHO_RECOVERY_NUDGE,
  runSharedToolLoop,
  type SharedModelStepResult,
} from "../sharedToolLoop.ts";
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

export { DEFAULT_MAX_TOOL_STEPS };

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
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
      const prev = out.at(-1);
      if (prev && prev.role === "user") {
        prev.parts.push({ text: item.text });
      } else {
        out.push({ role: "user", parts: [{ text: item.text }] });
      }
      continue;
    }
    if (item.type === "model") {
      let pendingModelParts: GeminiPart[] = [];
      let pendingToolResponses: GeminiPart[] = [];
      const flushPendingTools = (): void => {
        if (pendingToolResponses.length === 0) return;
        out.push({ role: "model", parts: pendingModelParts });
        out.push({ role: "user", parts: pendingToolResponses });
        pendingModelParts = [];
        pendingToolResponses = [];
      };
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          const clean = stripFoldedBranchMarkup(part);
          if (clean.length === 0) continue;
          if (pendingToolResponses.length > 0) {
            flushPendingTools();
          }
          pendingModelParts.push({ text: clean });
        } else if (typeof part === "object" && part.type === "functionCall") {
          const wireName = nameMap.realToWire.get(part.name) ?? part.name;
          pendingModelParts.push({
            functionCall: {
              name: wireName,
              args: (part.params as Record<string, unknown>) ?? {},
            },
          });
          pendingToolResponses.push({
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
      if (pendingToolResponses.length > 0) {
        flushPendingTools();
      } else if (pendingModelParts.length > 0) {
        out.push({ role: "model", parts: pendingModelParts });
      }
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
    let completedNormally = false;
    let skipHistoryOnFoldFallback = false;
    let promptError: unknown = null;
    let currentStepStreamedText = "";
    const wrappedOnTextChunk = (delta: string): void => {
      if (delta) currentStepStreamedText += delta;
      options.onTextChunk?.(delta);
    };

    try {
      const loopResult = await runSharedToolLoop({
        functions: options.functions,
        userPrompt: options.requestWords ?? text,
        maxToolSteps: options.maxToolSteps,
        maxParallelFunctionCalls: options.maxParallelFunctionCalls,
        maxTokens: options.maxTokens,
        signal: options.signal,
        ...(options.turnTimeBudget
          ? {
              shouldWrapUp: () => options.turnTimeBudget?.shouldWrapUp() === true,
              ...(options.turnTimeBudget.wrapUpPrompt
                ? { wrapUpPrompt: () => options.turnTimeBudget?.wrapUpPrompt?.() }
                : {}),
            }
          : {}),
        onTextChunk: wrappedOnTextChunk,
        ...(options.onDeclinedToolStep
          ? {
              onDeclinedToolStep: () => {
                currentStepStreamedText = "";
                options.onDeclinedToolStep?.();
              },
            }
          : {}),
        onStepTextCommitted: (committedText) => {
          currentStepStreamedText = "";
          options.onStepTextCommitted?.(committedText);
        },
        modelResponseParts,
        resolveToolName: (wireName) => nameMap.wireToReal.get(wireName) ?? wireName,
        executeStep: async (req): Promise<SharedModelStepResult> => {
          let effectiveSystem = this.systemPrompt;
          if (req.foldedBranchEchoRecovery) {
            effectiveSystem = effectiveSystem
              ? `${effectiveSystem}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
              : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
          } else if (req.disableThinkingForRecovery) {
            const nudge =
              "Do not output empty content or reasoning-only output. Reply directly with visible text now.";
            effectiveSystem = effectiveSystem ? `${effectiveSystem}\n\n${nudge}` : nudge;
          }
          if (options.beforeModelStep) {
            const hookRes = await options.beforeModelStep({
              step: req.step,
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
          const foldStripper = new StreamingFoldBranchStripper();
          const stepRes = await this.adapter.sendGenerateRequest({
            modelId: this.modelId,
            system: effectiveSystem,
            contents,
            tools: req.allowTools ? tools : [],
            dataClassification: this.dataClassification,
            maxTokens: req.maxTokens ?? options.maxTokens ?? 1024,
            temperature: options.temperature ?? 0.4,
            signal: options.signal,
            onTextChunk: (chunk) => {
              const clean = foldStripper.push(chunk);
              if (clean) wrappedOnTextChunk(clean);
            },
            onResponseChunk: options.onResponseChunk,
          });
          const foldTail = foldStripper.flush();
          if (foldTail) wrappedOnTextChunk(foldTail);
          const hadFoldedBranchEcho =
            foldStripper.hadFoldedBranch ||
            containsFoldedBranchMarkup(stepRes.text) ||
            isFoldedBranchEcho(stepRes.text);
          return {
            text: hadFoldedBranchEcho ? stripFoldedBranchMarkup(stepRes.text) : stepRes.text,
            reasoning: stepRes.reasoning,
            thinkingBlocks: stepRes.thinkingBlocks,
            hadThinking: stepRes.hadThinking,
            ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
            toolCalls: stepRes.toolCalls.map((tc) => ({
              id: tc.id,
              wireName: tc.wireName,
              params: tc.params,
              ...(tc.thoughtSignature ? { meta: { thoughtSignature: tc.thoughtSignature } } : {}),
            })),
            textAlreadyStreamed: true,
            finishReason: stepRes.finishReason ?? null,
            truncatedByLength: stepRes.finishReason === "MAX_TOKENS",
          };
        },
        appendToolTurn: (stepRes, executions) => {
          const modelParts: GeminiPart[] = [];
          const thoughtParts = Array.isArray(stepRes.thinkingBlocks)
            ? (stepRes.thinkingBlocks as GeminiPart[])
            : [];
          if (thoughtParts.length > 0) {
            modelParts.push(...thoughtParts);
          } else if (stepRes.reasoning) {
            modelParts.push({ text: stepRes.reasoning, thought: true });
          }
          if (stepRes.text) modelParts.push({ text: stepRes.text });
          for (const exec of executions) {
            const thoughtSignature =
              typeof exec.call.meta?.["thoughtSignature"] === "string"
                ? exec.call.meta["thoughtSignature"]
                : undefined;
            modelParts.push({
              functionCall: {
                name: exec.call.wireName,
                args: exec.call.params ?? exec.params,
              },
              ...(thoughtSignature ? { thoughtSignature } : {}),
            });
          }
          contents.push({ role: "model", parts: modelParts });

          const responseParts: GeminiPart[] = executions.map((exec) => ({
            functionResponse: {
              name: exec.call.wireName,
              response: { result: exec.resultText },
            },
          }));
          contents.push({ role: "user", parts: responseParts });
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = contents[contents.length - 1];
          if (last && last.role === "user") {
            last.parts.push({ text: wrapUpPrompt });
          } else {
            contents.push({ role: "user", parts: [{ text: wrapUpPrompt }] });
          }
        },
        appendAssistantMessage: (assistantText) => {
          contents.push({ role: "model", parts: [{ text: assistantText }] });
        },
      });
      completedNormally = true;
      skipHistoryOnFoldFallback =
        loopResult.foldedEchoFallbackUsed === true && modelResponseParts.length === 0;
      return loopResult.text;
    } catch (err) {
      promptError = err;
      throw err;
    } finally {
      if (!completedNormally && !skipHistoryOnFoldFallback && currentStepStreamedText.trim().length > 0) {
        const lastPart = modelResponseParts.at(-1);
        if (lastPart !== currentStepStreamedText) {
          modelResponseParts.push(currentStepStreamedText);
        }
      }
      const preserveFailedExchange = promptError !== null && !options.signal?.aborted;
      if (
        (completedNormally && !skipHistoryOnFoldFallback) ||
        modelResponseParts.length > 0 ||
        preserveFailedExchange
      ) {
        this.history.push(userItem, { type: "model", response: modelResponseParts });
      }
    }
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
    onResponseChunk?: ChatSessionPromptOptions["onResponseChunk"];
    stream?: boolean;
  }): Promise<{
    text: string;
    reasoning: string;
    thinkingBlocks: GeminiPart[];
    hadThinking: boolean;
    toolCalls: {
      id: string;
      wireName: string;
      params: Record<string, unknown>;
      thoughtSignature?: string;
    }[];
    inputTokens: number;
    outputTokens: number;
    finishReason?: string | null;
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

    let inThoughtSegment = false;
    let callCounter = 0;

    const extractFromPayload = (
      payload: Record<string, unknown>,
      emitDelta: boolean,
    ): {
      text: string;
      reasoning: string;
      thinkingBlocks: GeminiPart[];
      toolCalls: {
        id: string;
        wireName: string;
        params: Record<string, unknown>;
        thoughtSignature?: string;
      }[];
      inputTokens: number;
      outputTokens: number;
      finishReason: string | null;
    } => {
      if (payload["error"] !== undefined && payload["error"] !== null) {
        const errObj = payload["error"];
        const rawErr =
          typeof errObj === "string"
            ? errObj
            : errObj && typeof errObj === "object" && typeof (errObj as { message?: unknown }).message === "string"
              ? String((errObj as { message: string }).message)
              : JSON.stringify(errObj);
        throw new Error(`Gemini stream error: ${rawErr.replaceAll(this.apiKey, "[hidden]").slice(0, 180)}`);
      }
      let text = "";
      let reasoning = "";
      const thinkingBlocks: GeminiPart[] = [];
      const toolCalls: {
        id: string;
        wireName: string;
        params: Record<string, unknown>;
        thoughtSignature?: string;
      }[] = [];
      const candidates = Array.isArray(payload["candidates"]) ? payload["candidates"] : [];
      const first = candidates[0] as Record<string, unknown> | undefined;
      const finishReason =
        typeof first?.["finishReason"] === "string" && first["finishReason"].length > 0
          ? first["finishReason"]
          : null;
      const content = first?.["content"] as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.["parts"]) ? (content["parts"] as GeminiPart[]) : [];
      for (const part of parts) {
        if (part.thought === true && typeof part.text === "string" && part.text.length > 0) {
          reasoning += part.text;
          thinkingBlocks.push({
            text: part.text,
            thought: true,
            ...(typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0
              ? { thoughtSignature: part.thoughtSignature }
              : {}),
          });
          if (emitDelta) {
            inThoughtSegment = true;
            params.onResponseChunk?.({ type: "segment", segmentType: "thought" });
          }
        } else if (typeof part.text === "string" && part.text.length > 0) {
          if (emitDelta && inThoughtSegment) {
            inThoughtSegment = false;
            params.onResponseChunk?.({
              type: "segment",
              segmentType: "thought",
              segmentEndTime: Date.now(),
            });
          }
          text += part.text;
          if (emitDelta) params.onTextChunk?.(part.text);
        } else if (part.functionCall && typeof part.functionCall.name === "string") {
          toolCalls.push({
            id: `gem_call_${callCounter++}`,
            wireName: part.functionCall.name,
            params:
              part.functionCall.args && typeof part.functionCall.args === "object"
                ? part.functionCall.args
                : {},
            ...(typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0
              ? { thoughtSignature: part.thoughtSignature }
              : {}),
          });
        }
      }
      const usage = payload["usageMetadata"] as Record<string, unknown> | undefined;
      return {
        text,
        reasoning,
        thinkingBlocks,
        toolCalls,
        inputTokens: typeof usage?.["promptTokenCount"] === "number" ? usage["promptTokenCount"] : 0,
        outputTokens:
          typeof usage?.["candidatesTokenCount"] === "number" ? usage["candidatesTokenCount"] : 0,
        finishReason,
      };
    };

    const contentType = res.headers.get("content-type") ?? "";
    if (!useStream || !res.body || contentType.includes("application/json")) {
      const json = (await res.json()) as Record<string, unknown>;
      const extracted = extractFromPayload(json, true);
      if (inThoughtSegment) {
        inThoughtSegment = false;
        params.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
      return {
        ...extracted,
        hadThinking: extracted.thinkingBlocks.length > 0 || extracted.reasoning.trim().length > 0,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";
    let fullReasoning = "";
    let lastThoughtSignature = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: string | null = null;
    let currentEventType = "";
    let streamError: Error | null = null;
    const toolCalls: {
      id: string;
      wireName: string;
      params: Record<string, unknown>;
      thoughtSignature?: string;
    }[] = [];

    const handleLine = (line: string): void => {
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
      let extracted: ReturnType<typeof extractFromPayload>;
      try {
        if (currentEventType === "error" && chunk["error"] === undefined) {
          throw new Error(`Gemini stream error: ${payload.replaceAll(this.apiKey, "[hidden]").slice(0, 180)}`);
        }
        extracted = extractFromPayload(chunk, true);
      } catch (err) {
        streamError = err instanceof Error ? err : new Error(String(err));
        return;
      }
      fullText += extracted.text;
      fullReasoning += extracted.reasoning;
      for (const blk of extracted.thinkingBlocks) {
        if (blk.thoughtSignature) lastThoughtSignature = blk.thoughtSignature;
      }
      toolCalls.push(...extracted.toolCalls);
      if (extracted.inputTokens > 0) inputTokens = extracted.inputTokens;
      if (extracted.outputTokens > 0) outputTokens = extracted.outputTokens;
      if (extracted.finishReason) finishReason = extracted.finishReason;
    };

    try {
      while (true) {
        if (streamError) break;
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1 && !streamError) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
        if (streamError) break;
      }
      if (!streamError && buffer.trim()) handleLine(buffer);
      if (streamError) throw streamError;
      if (inThoughtSegment) {
        inThoughtSegment = false;
        params.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
    } finally {
      if (streamError) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }

    const thinkingBlocks: GeminiPart[] = fullReasoning
      ? [
          {
            text: fullReasoning,
            thought: true,
            ...(lastThoughtSignature ? { thoughtSignature: lastThoughtSignature } : {}),
          },
        ]
      : [];

    return {
      text: fullText,
      reasoning: fullReasoning,
      thinkingBlocks,
      hadThinking: thinkingBlocks.length > 0 || fullReasoning.trim().length > 0,
      toolCalls,
      inputTokens,
      outputTokens,
      finishReason,
    };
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
      ...(result.finishReason ? { finishReason: result.finishReason } : {}),
      ...(result.finishReason === "MAX_TOKENS" ? { truncatedByLength: true } : {}),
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
