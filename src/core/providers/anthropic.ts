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

interface AnthropicBlock {
  type: "text" | "thinking" | "tool_use" | "tool_result";
  text?: string;
  thinking?: string;
  signature?: string;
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
      const prev = wire.at(-1);
      if (prev && prev.role === "user") {
        if (typeof prev.content === "string") {
          prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
        } else if (Array.isArray(prev.content)) {
          prev.content.push({ type: "text", text: item.text });
        }
      } else {
        wire.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      let pendingBlocks: AnthropicBlock[] = [];
      let pendingResults: AnthropicBlock[] = [];
      const flushPendingTools = (): void => {
        if (pendingResults.length === 0) return;
        wire.push({ role: "assistant", content: pendingBlocks });
        wire.push({ role: "user", content: pendingResults });
        pendingBlocks = [];
        pendingResults = [];
      };
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          const clean = stripFoldedBranchMarkup(part);
          if (clean.length === 0) continue;
          if (pendingResults.length > 0) {
            flushPendingTools();
          }
          pendingBlocks.push({ type: "text", text: clean });
        } else if (typeof part === "object" && part.type === "functionCall") {
          counter += 1;
          const id = `toolu_hist_${counter}`;
          pendingBlocks.push({
            type: "tool_use",
            id,
            name: nameMap.realToWire.get(part.name) ?? part.name,
            input: (part.params as Record<string, unknown>) ?? {},
          });
          pendingResults.push({
            type: "tool_result",
            tool_use_id: id,
            content:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (pendingResults.length > 0) {
        flushPendingTools();
      } else if (pendingBlocks.length > 0) {
        wire.push({ role: "assistant", content: pendingBlocks });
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
                    if (typeof block.thinking === "string") block.thinking = scrub(block.thinking);
                    if (typeof block.content === "string") block.content = scrub(block.content);
                    if (block.input && typeof block.input === "object") {
                      block.input = scrubJsonValueStrings(block.input, scrub) as Record<
                        string,
                        unknown
                      >;
                    }
                  }
                }
              }
            }
          }
          const foldStripper = new StreamingFoldBranchStripper();
          const stepRes = await this.adapter.sendMessagesRequest({
            modelId: this.modelId,
            system: effectiveSystem,
            messages: wire,
            tools: req.allowTools ? tools : [],
            dataClassification: this.dataClassification,
            maxTokens: req.maxTokens ?? options.maxTokens ?? 1024,
            ...(options.temperature !== undefined && anthropicModelSupportsTemperature(this.modelId)
              ? { temperature: options.temperature }
              : {}),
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
              ...(tc.malformedArguments ? { malformedArguments: true } : {}),
            })),
            textAlreadyStreamed: true,
            finishReason: stepRes.stopReason ?? null,
            truncatedByLength: stepRes.stopReason === "max_tokens",
          };
        },
        appendToolTurn: (stepRes, executions) => {
          const assistantBlocks: AnthropicBlock[] = [];
          const thinkingBlocks = Array.isArray(stepRes.thinkingBlocks)
            ? (stepRes.thinkingBlocks as AnthropicBlock[])
            : [];
          if (thinkingBlocks.length > 0) {
            assistantBlocks.push(...thinkingBlocks);
          } else if (stepRes.reasoning) {
            assistantBlocks.push({ type: "thinking", thinking: stepRes.reasoning });
          }
          if (stepRes.text) assistantBlocks.push({ type: "text", text: stepRes.text });
          for (const exec of executions) {
            assistantBlocks.push({
              type: "tool_use",
              id: exec.call.id,
              name: exec.call.wireName,
              input: exec.call.params ?? exec.params,
            });
          }
          wire.push({ role: "assistant", content: assistantBlocks });

          const resultBlocks: AnthropicBlock[] = executions.map((exec) => ({
            type: "tool_result",
            tool_use_id: exec.call.id,
            content: exec.resultText,
          }));
          wire.push({ role: "user", content: resultBlocks });
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = wire[wire.length - 1];
          if (last && last.role === "user") {
            if (Array.isArray(last.content)) {
              last.content.push({ type: "text", text: wrapUpPrompt });
            } else {
              last.content = `${last.content}\n\n${wrapUpPrompt}`;
            }
          } else {
            wire.push({ role: "user", content: wrapUpPrompt });
          }
        },
        appendAssistantMessage: (assistantText) => {
          wire.push({ role: "assistant", content: assistantText });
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
      ...(anthropicModelSupportsTemperature(this.modelId) ? { temperature: 0 } : {}),
      signal: extra?.signal,
      stream: false,
    });
    return { claimed: { value: parseClaimDecisionScore(res.text) ?? 0 } };
  }

  dispose(): void {
    // Stateless HTTP client.
  }
}

/**
 * Returns false for Claude 4.6+ models where Anthropic rejects `temperature` (HTTP 400).
 */
export function anthropicModelSupportsTemperature(modelId: string): boolean {
  const clean = modelId.trim().toLowerCase();
  return !/^claude-(?:sonnet|opus|haiku)-(?:4-[6-9]|4-\d{2,}|[5-9](?:$|-|\.))/.test(clean);
}

const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";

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
    this.defaultModel = options.model?.trim() || DEFAULT_ANTHROPIC_MODEL;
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
    temperature?: number;
    signal?: AbortSignal;
    onTextChunk?: (delta: string) => void;
    onResponseChunk?: ChatSessionPromptOptions["onResponseChunk"];
    stream?: boolean;
  }): Promise<{
    text: string;
    reasoning: string;
    thinkingBlocks: AnthropicBlock[];
    hadThinking: boolean;
    toolCalls: {
      id: string;
      wireName: string;
      params: Record<string, unknown>;
      malformedArguments?: boolean;
    }[];
    inputTokens: number;
    outputTokens: number;
    stopReason?: string | null;
  }> {
    assertProviderClassificationAllowed(params.dataClassification, this.locality, "anthropic");
    if (!this.apiKey) {
      throw new Error("Anthropic API key is required.");
    }

    const useStream = params.stream ?? true;
    const includeTemperature =
      params.temperature !== undefined && anthropicModelSupportsTemperature(params.modelId);
    const buildBody = (withTemp: boolean): Record<string, unknown> => ({
      model: params.modelId,
      max_tokens: params.maxTokens,
      ...(withTemp && params.temperature !== undefined ? { temperature: params.temperature } : {}),
      messages: params.messages,
      stream: useStream,
      ...(params.system.trim() ? { system: params.system } : {}),
      ...(params.tools.length > 0 ? { tools: params.tools } : {}),
    });

    const postOnce = async (withTemp: boolean): Promise<Response> =>
      this.fetchImpl(messagesEndpoint(this.baseUrl), {
        method: "POST",
        // The key travels in `x-api-key`, which `fetch` would carry to wherever a redirect points.
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(buildBody(withTemp)),
        signal: params.signal,
      });

    let res = await postOnce(includeTemperature);
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (includeTemperature && res.status === 400 && /temperature/i.test(errText)) {
        res = await postOnce(false);
        if (!res.ok) {
          const retryErrText = await res.text().catch(() => "");
          throw new Error(
            `Anthropic API returned HTTP ${res.status}${retryErrText ? `: ${retryErrText.slice(0, 180)}` : ""}`,
          );
        }
      } else {
        throw new Error(
          `Anthropic API returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 180)}` : ""}`,
        );
      }
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!useStream || !res.body || contentType.includes("application/json")) {
      const json = (await res.json()) as {
        type?: string;
        error?: { message?: string } | string;
        stop_reason?: string | null;
        content?: AnthropicBlock[];
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      if (json.type === "error" || (json.error !== undefined && json.error !== null)) {
        const detail =
          typeof json.error === "string"
            ? json.error
            : json.error?.message ?? JSON.stringify(json.error ?? json);
        throw new Error(`Anthropic API error: ${detail.slice(0, 180)}`);
      }
      let text = "";
      let reasoning = "";
      const thinkingBlocks: AnthropicBlock[] = [];
      const toolCalls: {
        id: string;
        wireName: string;
        params: Record<string, unknown>;
        malformedArguments?: boolean;
      }[] = [];
      for (const blk of json.content ?? []) {
        if (blk.type === "thinking" && typeof blk.thinking === "string") {
          reasoning += blk.thinking;
          thinkingBlocks.push({
            type: "thinking",
            thinking: blk.thinking,
            ...(typeof blk.signature === "string" && blk.signature.length > 0
              ? { signature: blk.signature }
              : {}),
          });
        } else if (blk.type === "text" && typeof blk.text === "string") {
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
        reasoning,
        thinkingBlocks,
        hadThinking: thinkingBlocks.length > 0 || reasoning.trim().length > 0,
        toolCalls,
        inputTokens: json.usage?.input_tokens ?? 0,
        outputTokens: json.usage?.output_tokens ?? 0,
        stopReason: typeof json.stop_reason === "string" ? json.stop_reason : null,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";
    let reasoningText = "";
    let inThinkingSegment = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | null = null;
    let currentEventType = "";
    let streamError: Error | null = null;
    const blockAcc = new Map<
      number,
      {
        type: "tool_use" | "thinking";
        id: string;
        name: string;
        jsonBuf: string;
        thinkingBuf: string;
        signature: string;
      }
    >();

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
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const evType = ev["type"];
      if (
        currentEventType === "error" ||
        evType === "error" ||
        (ev["error"] !== undefined && ev["error"] !== null)
      ) {
        const errObj = ev["error"];
        const detail =
          typeof errObj === "string"
            ? errObj
            : errObj && typeof errObj === "object" && typeof (errObj as { message?: unknown }).message === "string"
              ? String((errObj as { message: string }).message)
              : JSON.stringify(errObj ?? ev);
        streamError = new Error(`Anthropic stream error: ${detail.slice(0, 180)}`);
        return;
      }
      if (evType === "message_start") {
        const msg = ev["message"] as Record<string, unknown> | undefined;
        const usage = msg?.["usage"] as Record<string, unknown> | undefined;
        if (typeof usage?.["input_tokens"] === "number") inputTokens = usage["input_tokens"];
      } else if (evType === "message_delta") {
        const delta = ev["delta"] as Record<string, unknown> | undefined;
        if (typeof delta?.["stop_reason"] === "string" && delta["stop_reason"].length > 0) {
          stopReason = delta["stop_reason"];
        }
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
            thinkingBuf: "",
            signature: "",
          });
        } else if (cb && cb["type"] === "thinking") {
          const initialThinking = typeof cb["thinking"] === "string" ? cb["thinking"] : "";
          const initialSig = typeof cb["signature"] === "string" ? cb["signature"] : "";
          blockAcc.set(idx, {
            type: "thinking",
            id: "",
            name: "",
            jsonBuf: "",
            thinkingBuf: initialThinking,
            signature: initialSig,
          });
          if (initialThinking) reasoningText += initialThinking;
          inThinkingSegment = true;
          params.onResponseChunk?.({ type: "segment", segmentType: "thought" });
        }
      } else if (evType === "content_block_delta") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const delta = ev["delta"] as Record<string, unknown> | undefined;
        if (!delta) return;
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          if (inThinkingSegment) {
            inThinkingSegment = false;
            params.onResponseChunk?.({
              type: "segment",
              segmentType: "thought",
              segmentEndTime: Date.now(),
            });
          }
          fullText += delta["text"];
          params.onTextChunk?.(delta["text"]);
        } else if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
          const existing = blockAcc.get(idx) ?? {
            type: "thinking" as const,
            id: "",
            name: "",
            jsonBuf: "",
            thinkingBuf: "",
            signature: "",
          };
          existing.thinkingBuf += delta["thinking"];
          blockAcc.set(idx, existing);
          reasoningText += delta["thinking"];
          inThinkingSegment = true;
          params.onResponseChunk?.({ type: "segment", segmentType: "thought" });
        } else if (delta["type"] === "signature_delta" && typeof delta["signature"] === "string") {
          const existing = blockAcc.get(idx);
          if (existing && existing.type === "thinking") {
            existing.signature += delta["signature"];
          }
        } else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          const acc = blockAcc.get(idx);
          if (acc) acc.jsonBuf += delta["partial_json"];
        }
      }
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
      if (inThinkingSegment) {
        inThinkingSegment = false;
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

    const sortedBlocks = [...blockAcc.entries()].sort(([a], [b]) => a - b);
    const thinkingBlocks: AnthropicBlock[] = sortedBlocks
      .filter(([, b]) => b.type === "thinking" && b.thinkingBuf.length > 0)
      .map(([, b]) => ({
        type: "thinking",
        thinking: b.thinkingBuf,
        ...(b.signature.length > 0 ? { signature: b.signature } : {}),
      }));

    const toolCalls = sortedBlocks
      .filter(([, b]) => b.type === "tool_use" && b.name.length > 0)
      .map(([, b]) => {
        let parsedParams: Record<string, unknown> = {};
        let malformedArguments = false;
        const rawJson = b.jsonBuf.trim();
        if (rawJson.length > 0) {
          try {
            const parsed = JSON.parse(rawJson) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedParams = parsed as Record<string, unknown>;
            } else {
              malformedArguments = true;
            }
          } catch {
            malformedArguments = true;
            parsedParams = {};
          }
        }
        return {
          id: b.id,
          wireName: b.name,
          params: parsedParams,
          ...(malformedArguments ? { malformedArguments: true } : {}),
        };
      });

    return {
      text: fullText,
      reasoning: reasoningText,
      thinkingBlocks,
      hadThinking: thinkingBlocks.length > 0 || reasoningText.trim().length > 0,
      toolCalls,
      inputTokens,
      outputTokens,
      stopReason,
    };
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
      ...(result.stopReason ? { finishReason: result.stopReason } : {}),
      ...(result.stopReason === "max_tokens" ? { truncatedByLength: true } : {}),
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
