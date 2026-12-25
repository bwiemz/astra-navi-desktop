import type { ChatHistoryItem, ChatModelResponse } from "node-llama-cpp";
import {
  containsFoldedBranchMarkup,
  isFoldedBranchEcho,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
} from "../contextFolding.ts";
import { MlxBackend, MLX_MODELS, type MlxChatMessage, type MlxToolDefinition } from "../mlxEngine.ts";
import {
  buildOpenAiToolNameMap,
  parseClaimDecisionScore,
  scrubSerializedJsonArguments,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
} from "../openaiBackend.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  EMPTY_REPLY_RECOVERY_NUDGE,
  FOLDED_BRANCH_ECHO_RECOVERY_NUDGE,
  runSharedToolLoop,
  type SharedModelStepResult,
} from "../sharedToolLoop.ts";
import {
  normalizeMessagesToSimple,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./types.ts";

export { DEFAULT_MAX_TOOL_STEPS };

function buildMlxNoThinkRecoveryMessages(messages: readonly MlxChatMessage[]): MlxChatMessage[] {
  const copy: MlxChatMessage[] = messages.map((msg) => ({ ...msg }));
  const first = copy[0];
  if (first && first.role === "system") {
    const existing = first.content ?? "";
    first.content = existing.includes("/no_think")
      ? `${existing}\n\nDo not output internal reasoning or <think> tags. Reply directly now.`
      : `${EMPTY_REPLY_RECOVERY_NUDGE}\n\n${existing}`;
  } else {
    copy.unshift({ role: "system", content: EMPTY_REPLY_RECOVERY_NUDGE });
  }
  return copy;
}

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
      const prev = out.at(-1);
      if (prev && prev.role === "user") {
        prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
      } else {
        out.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      const textParts: string[] = [];
      for (const part of item.response) {
        if (typeof part === "string" && part.length > 0) {
          const clean = stripFoldedBranchMarkup(part);
          if (clean.length > 0) textParts.push(clean);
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
          const stepMessages = req.foldedBranchEchoRecovery
            ? (() => {
                const copy = wire.map((msg) => ({ ...msg }));
                const first = copy[0];
                if (first && first.role === "system") {
                  const existing = first.content ?? "";
                  first.content = existing
                    ? `${existing}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
                    : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
                } else {
                  copy.unshift({ role: "system", content: FOLDED_BRANCH_ECHO_RECOVERY_NUDGE });
                }
                return copy;
              })()
            : req.disableThinkingForRecovery
              ? buildMlxNoThinkRecoveryMessages(wire)
              : wire;
          if (options.beforeModelStep) {
            const currentSystem =
              stepMessages[0]?.role === "system"
                ? (stepMessages[0].content ?? "")
                : this.systemPrompt;
            const hookRes = await options.beforeModelStep({
              step: req.step,
              kind: "prompt",
              provider: "mlx",
              locality: "local-loopback",
              host: this.backend.baseUrl.host,
              systemPrompt: currentSystem,
              messages: stepMessages,
            });
            if (hookRes?.systemPrompt !== undefined) {
              if (stepMessages[0]?.role === "system") {
                stepMessages[0].content = hookRes.systemPrompt;
              } else if (hookRes.systemPrompt.trim()) {
                stepMessages.unshift({ role: "system", content: hookRes.systemPrompt });
              }
            }
            if (hookRes?.scrubText) {
              for (const msg of stepMessages) {
                if (typeof msg.content === "string") {
                  msg.content = hookRes.scrubText(msg.content);
                }
                if (typeof msg.reasoning_content === "string") {
                  msg.reasoning_content = hookRes.scrubText(msg.reasoning_content);
                }
                if (Array.isArray(msg.tool_calls)) {
                  for (const tc of msg.tool_calls) {
                    if (typeof tc.function?.arguments === "string") {
                      tc.function.arguments = scrubSerializedJsonArguments(
                        tc.function.arguments,
                        hookRes.scrubText,
                      );
                    }
                  }
                }
              }
            }
          }
          const foldStripper = new StreamingFoldBranchStripper();
          const result = await this.backend.chatStream({
            messages: stepMessages,
            ...(req.allowTools && tools.length > 0 ? { tools } : {}),
            ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
            ...((req.maxTokens ?? options.maxTokens) !== undefined
              ? { maxTokens: req.maxTokens ?? options.maxTokens }
              : {}),
            enableThinking: false,
            ...(options.signal ? { signal: options.signal } : {}),
            onDelta: (chunk: string) => {
              const clean = foldStripper.push(chunk);
              if (clean) wrappedOnTextChunk(clean);
            },
          });
          const foldTail = foldStripper.flush();
          if (foldTail) wrappedOnTextChunk(foldTail);
          const hadFoldedBranchEcho =
            foldStripper.hadFoldedBranch ||
            containsFoldedBranchMarkup(result.text) ||
            isFoldedBranchEcho(result.text);
          return {
            text: hadFoldedBranchEcho ? stripFoldedBranchMarkup(result.text) : result.text,
            reasoning: result.reasoning ?? "",
            hadThinking: result.hadThinkBlocks === true,
            ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
            toolCalls: result.toolCalls.map((tc) => ({
              id: tc.id,
              wireName: tc.name,
              argumentsJson: tc.argumentsJson,
            })),
            textAlreadyStreamed: true,
            finishReason: result.finishReason,
            truncatedByLength: result.finishReason === "length",
          };
        },
        appendToolTurn: (stepRes, executions) => {
          wire.push({
            role: "assistant",
            content: stepRes.text || null,
            ...(stepRes.reasoning ? { reasoning_content: stepRes.reasoning } : {}),
            tool_calls: stepRes.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.wireName, arguments: call.argumentsJson ?? "{}" },
            })),
          });
          for (const exec of executions) {
            wire.push({ role: "tool", content: exec.resultText, tool_call_id: exec.call.id });
          }
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          wire.push({ role: "user", content: wrapUpPrompt });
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
      ...(result.finishReason ? { finishReason: result.finishReason } : {}),
      ...(result.finishReason === "length" ? { truncatedByLength: true } : {}),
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
