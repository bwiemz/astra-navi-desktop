import { randomUUID } from "node:crypto";
import type { ChatHistoryItem, ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";
import { clusterToolDedupeKey, isReadOnlyClusterToolCall } from "./clusterFailoverRouter.ts";
import { fitWireMessagesToContext } from "./contextFit.ts";
import { stripMemoriesForCloud, stripNotesForCloud, type ModelRouter } from "./modelRouter.ts";
import type {
  ChatSessionLike,
  ChatSessionPromptOptions,
  EffectiveInferenceLocality,
} from "./openaiBackend.ts";
import type { SimpleProviderMessage } from "./providers/types.ts";
import { runSharedToolLoop } from "./sharedToolLoop.ts";

/**
 * Stateful `ChatSessionLike` backed by `ModelRouter.dispatchClusterTurnWithFailover(...)`
 * AND Astra's unified `runSharedToolLoop(...)` (`src/core/clusterChatSession.ts`).
 *
 * Preserves full capability parity across Home Cluster LAN peers and local failover routes:
 * - Serializes `options.functions` to OpenAI-compatible wire `tools` for remote peers AND forwards
 *   `providerTools` to local fallback adapters.
 * - Runs `options.beforeModelStep` before EVERY model step (cluster OR local failover).
 * - Executes EVERY emitted tool call through `functions[name].handler(...)` (preserving Astra's
 *   full permission, approval, `ShadowIfc`, `ToolSequenceGuard`, and `MCP10` enforcement).
 * - Honors `maxToolSteps`, `turnTimeBudget` wrap-up, empty-reply recovery, and `AbortSignal`.
 */
export interface ClusterRoutedChatSessionOptions {
  readonly modelRouter: ModelRouter;
  readonly taskId: string;
  readonly systemPrompt: string;
  readonly modelId?: string;
  readonly localModelId?: string;
  readonly peerId?: string;
  readonly peerHost?: string;
  readonly peerLabel?: string;
  readonly contextWindow?: number;
  readonly priorHistoryOmittedCount?: number;
  readonly idleTimeoutMs?: number;
  readonly firstTokenTimeoutMs?: number;
  readonly sessionReadLocalOnly?: () => boolean;
}

function serializeFunctionsToOpenAiTools(
  functions: ChatSessionModelFunctions | undefined,
): Record<string, unknown>[] {
  if (!functions) return [];
  const tools: Record<string, unknown>[] = [];
  for (const [name, fn] of Object.entries(functions)) {
    if (!fn) continue;
    const params =
      fn.params && typeof fn.params === "object"
        ? (fn.params as Record<string, unknown>)
        : { type: "object", properties: {} };
    tools.push({
      type: "function",
      function: {
        name,
        description: typeof fn.description === "string" ? fn.description : "",
        parameters: params,
      },
    });
  }
  return tools;
}

function historyToSimpleMessages(history: readonly ChatHistoryItem[]): SimpleProviderMessage[] {
  const out: SimpleProviderMessage[] = [];
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) {
        const prev = out.at(-1);
        if (prev && prev.role === "user") {
          prev.content = prev.content ? `${prev.content}\n\n${text}` : text;
        } else {
          out.push({ role: "user", content: text });
        }
      }
    } else if (item.type === "model") {
      const textParts: string[] = [];
      const toolResults: { toolCallId?: string; content: string }[] = [];
      for (const part of item.response) {
        if (typeof part === "string") {
          textParts.push(part);
        } else if (typeof part === "object" && part.type === "functionCall") {
          textParts.push(`[tool_calls: ${part.name}(${JSON.stringify(part.params ?? {})})]`);
          toolResults.push({
            content:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
      const joined = textParts.join("\n").trim();
      if (joined) out.push({ role: "assistant", content: joined });
      for (const tr of toolResults) {
        out.push({
          role: "tool",
          ...(tr.toolCallId ? { toolCallId: tr.toolCallId } : {}),
          content: tr.content,
        });
      }
    }
  }
  return out;
}

export class ClusterRoutedChatSession implements ChatSessionLike {
  readonly leavesMachine = true;
  private readonly opts: ClusterRoutedChatSessionOptions;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private learnedContextWindow: number | null;
  private readonly priorHistoryOmittedCount: number;
  private readonly freshPeerNotice: string | null;
  private freshPeerNoticeDisclosed = false;
  private lastRouteMetadata: {
    peerId: string | null;
    failedOverToLocal: boolean;
    localFallbackProvider: string | null;
    negotiatedGroup: string | null;
    toolStepsExecuted: number;
    beforeModelStepCalls: number;
    priorHistoryOmitted: boolean;
    priorHistoryOmittedCount: number;
    freshPeerNotice: string | null;
    learnedContextWindow: number | null;
  } | null = null;

  constructor(opts: ClusterRoutedChatSessionOptions) {
    this.opts = opts;
    this.systemPrompt = opts.systemPrompt;
    this.history = [{ type: "system", text: opts.systemPrompt }];
    this.learnedContextWindow =
      typeof opts.contextWindow === "number" &&
      Number.isFinite(opts.contextWindow) &&
      opts.contextWindow >= 1_024
        ? Math.floor(opts.contextWindow)
        : null;
    this.priorHistoryOmittedCount = Math.max(0, Math.trunc(opts.priorHistoryOmittedCount ?? 0));
    if (this.priorHistoryOmittedCount > 0) {
      const peerName = opts.peerLabel || opts.peerId || opts.peerHost || "Home Cluster peer";
      const noun = this.priorHistoryOmittedCount === 1 ? "message" : "messages";
      this.freshPeerNotice = `[Note: Home Cluster peer "${peerName}" started without prior conversation history (${this.priorHistoryOmittedCount} earlier ${noun} stayed on this computer).]`;
    } else {
      this.freshPeerNotice = null;
    }
  }

  getLastRouteMetadata() {
    return this.lastRouteMetadata;
  }

  getLocalityView(): EffectiveInferenceLocality {
    const modelLabel = this.opts.modelId || this.opts.peerLabel || this.opts.peerId || "home-cluster";
    return {
      provider: "openai",
      scope: "private-lan",
      host: this.opts.peerHost ?? this.opts.peerId ?? null,
      leavesMachine: true,
      label: `${modelLabel} (home-cluster)`,
    };
  }

  getChatHistory(): ChatHistoryItem[] {
    return structuredClone(this.history);
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = structuredClone(items);
    const sys = this.history.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const safeWireText = stripNotesForCloud(text);
    const workingMessages: SimpleProviderMessage[] = [
      ...historyToSimpleMessages(this.history).map((m) =>
        m.role === "user" ? { ...m, content: stripNotesForCloud(m.content) } : m,
      ),
      { role: "user", content: safeWireText },
    ];
    const modelResponseParts: ChatModelResponse["response"] = [];
    const userItem: ChatHistoryItem = { type: "user", text: safeWireText };
    let lastPeerId: string | null = null;
    let anyFailedOver = false;
    let lastLocalProvider: string | null = null;
    let lastNegotiatedGroup: string | null = null;
    let beforeModelStepCalls = 0;
    let completedNormally = false;
    let promptError: unknown = null;
    let currentStepStreamedText = "";
    const priorCompletedToolCalls: { toolName: string; args: Record<string, unknown>; resultText: string }[] = [];
    const priorCompletedByKey = new Map<string, string>();
    const SKIPPED_DUP_PREFIX = "[Already executed earlier in this turn — skipped duplicate call]";
    const dedupedFunctions: ChatSessionModelFunctions | undefined = options?.functions
      ? (() => {
          const wrapped: Record<string, ChatSessionModelFunctions[string]> = {};
          for (const [toolName, fn] of Object.entries(options.functions)) {
            if (!fn) continue;
            wrapped[toolName] = {
              ...fn,
              handler: async (params: unknown) => {
                const argsObj =
                  params && typeof params === "object" && !Array.isArray(params)
                    ? (params as Record<string, unknown>)
                    : {};
                const mutating = !isReadOnlyClusterToolCall(toolName, argsObj);
                const key = mutating ? clusterToolDedupeKey(toolName, argsObj) : "";
                if (anyFailedOver && mutating) {
                  const prev = priorCompletedByKey.get(key);
                  if (prev !== undefined) {
                    return `${SKIPPED_DUP_PREFIX} ${prev}`;
                  }
                }
                const result = await fn.handler(params as never);
                if (anyFailedOver && mutating) {
                  // A new mutating tool ran in between: clear older pre-drop side effects so
                  // subsequent verification runs (e.g. re-running tests after a fix) execute cleanly.
                  priorCompletedByKey.clear();
                  priorCompletedByKey.set(
                    key,
                    typeof result === "string" ? result : JSON.stringify(result ?? ""),
                  );
                }
                return result;
              },
            } as ChatSessionModelFunctions[string];
          }
          return wrapped as ChatSessionModelFunctions;
        })()
      : undefined;
    const wrappedOnTextChunk = (delta: string): void => {
      if (delta) currentStepStreamedText += delta;
      options?.onTextChunk?.(delta);
    };
    const emitNotice =
      this.freshPeerNotice !== null && !this.freshPeerNoticeDisclosed;
    const noticePrefix =
      emitNotice && this.freshPeerNotice ? `${this.freshPeerNotice}\n\n` : "";
    if (emitNotice && noticePrefix) {
      this.freshPeerNoticeDisclosed = true;
      modelResponseParts.push(noticePrefix);
      options?.onTextChunk?.(noticePrefix);
      options?.onResponseChunk?.({ type: "text" });
    }

    try {
      const loopResult = await runSharedToolLoop({
        functions: dedupedFunctions,
        userPrompt: options?.requestWords ?? text,
        maxTokens: options?.maxTokens,
        signal: options?.signal,
        modelResponseParts,
        onTextChunk: (delta: string) => {
          if (!delta) return;
          wrappedOnTextChunk(delta);
          options?.onResponseChunk?.({ type: "text" });
        },
        ...(options?.onDeclinedToolStep
          ? {
              onDeclinedToolStep: () => {
                currentStepStreamedText = "";
                options.onDeclinedToolStep?.();
              },
            }
          : {}),
        onStepTextCommitted: (committedText) => {
          currentStepStreamedText = "";
          options?.onStepTextCommitted?.(committedText);
        },
        shouldWrapUp: options?.turnTimeBudget
          ? () => options.turnTimeBudget?.shouldWrapUp() === true
          : undefined,
        wrapUpPrompt: options?.turnTimeBudget?.wrapUpPrompt
          ? () => options.turnTimeBudget?.wrapUpPrompt?.()
          : undefined,
        executeStep: async ({ step, isWrapUp, maxTokens }) => {
          const allowTools = !isWrapUp;
          let stepSystemPrompt = stripMemoriesForCloud(this.systemPrompt);
          const stepMessages: SimpleProviderMessage[] = [...workingMessages];
          if (options?.beforeModelStep) {
            beforeModelStepCalls += 1;
            const stepHook = await options.beforeModelStep({
              step,
              kind: "prompt",
              provider: "openai",
              locality: "private-lan",
              host: this.opts.peerHost ?? this.opts.peerId ?? null,
              systemPrompt: stepSystemPrompt,
              messages: [...stepMessages],
            });
            if (stepHook && typeof stepHook.systemPrompt === "string") {
              stepSystemPrompt = stripMemoriesForCloud(stepHook.systemPrompt);
            }
            if (stepHook && typeof stepHook.userTurnTail === "string" && stepHook.userTurnTail.trim()) {
              stepMessages.push({ role: "user", content: stripNotesForCloud(stepHook.userTurnTail) });
            }
          }
          const activeFunctions = allowTools ? dedupedFunctions : undefined;
          const wireTools = allowTools ? serializeFunctionsToOpenAiTools(activeFunctions) : [];
          let messagesForDispatch: SimpleProviderMessage[] = stepMessages;
          if (this.learnedContextWindow !== null) {
            const reserveOutput = Math.min(
              typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
                ? Math.floor(maxTokens)
                : 1_024,
              Math.floor(this.learnedContextWindow * 0.25),
            );
            const fitRes = fitWireMessagesToContext(
              [
                ...(stepSystemPrompt ? [{ role: "system" as const, content: stepSystemPrompt }] : []),
                ...stepMessages,
              ],
              wireTools,
              Math.max(1_024, this.learnedContextWindow - reserveOutput),
            );
            messagesForDispatch = fitRes.messages.filter((m) => m.role !== "system");
          }
          const turnId = `cluster-turn-${randomUUID().slice(0, 12)}-s${step}`;
          let stepStreamed = "";
          const res = await this.opts.modelRouter.dispatchClusterTurnWithFailover({
            taskId: this.opts.taskId,
            conversationId: this.opts.taskId,
            turnId,
            ...(this.opts.peerId ? { peerId: this.opts.peerId } : {}),
            ...(this.opts.modelId ? { modelId: this.opts.modelId } : {}),
            ...(this.opts.localModelId ? { localModelId: this.opts.localModelId } : {}),
            ...(this.learnedContextWindow !== null
              ? { contextWindow: this.learnedContextWindow }
              : {}),
            onLearnedContextWindow: (tokens: number) => {
              if (Number.isFinite(tokens) && tokens >= 1_024) {
                this.learnedContextWindow = Math.floor(tokens);
              }
            },
            ...(this.opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: this.opts.idleTimeoutMs } : {}),
            ...(this.opts.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: this.opts.firstTokenTimeoutMs } : {}),
            systemPrompt: stepSystemPrompt,
            prompt: safeWireText,
            messages: messagesForDispatch,
            ...(wireTools.length > 0 ? { tools: wireTools } : {}),
            ...(activeFunctions ? { providerTools: activeFunctions } : {}),
            ...(priorCompletedToolCalls.length > 0
              ? { priorCompletedToolCalls: [...priorCompletedToolCalls] }
              : {}),
            ...(typeof maxTokens === "number" ? { maxTokens } : {}),
            ...(typeof options?.temperature === "number" ? { temperature: options.temperature } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(this.opts.sessionReadLocalOnly?.() ? { sessionReadLocalOnly: true } : {}),
            onTextChunk: (delta: string) => {
              if (!delta) return;
              stepStreamed += delta;
              wrappedOnTextChunk(delta);
              options?.onResponseChunk?.({ type: "text" });
            },
          });
          lastPeerId = res.peerId;
          if (res.failoverTriggered) anyFailedOver = true;
          if (res.localFallbackProvider) lastLocalProvider = res.localFallbackProvider;
          if (res.negotiatedGroup) lastNegotiatedGroup = res.negotiatedGroup;
          const stepText = res.content || stepStreamed;
          const toolCalls = (res.toolCalls ?? []).map((tc) => ({
            id: tc.id,
            wireName: tc.name,
            params: tc.params,
          }));
          const truncatedByLength =
            res.truncatedByLength === true || res.finishReason === "length";
          return {
            text: stepText,
            textAlreadyStreamed: stepStreamed.length > 0,
            toolCalls,
            ...(res.finishReason ? { finishReason: res.finishReason } : {}),
            ...(truncatedByLength ? { truncatedByLength: true } : {}),
          };
        },
        appendToolTurn: (stepResult, executions) => {
          const callSummary = executions
            .map((e) => `${e.realName}(${JSON.stringify(e.params)})`)
            .join(", ");
          workingMessages.push({
            role: "assistant",
            content: stepResult.text
              ? `${stepResult.text}\n[tool_calls: ${callSummary}]`
              : `[tool_calls: ${callSummary}]`,
          });
          const stepRealMutating: Array<{
            key: string;
            toolName: string;
            args: Record<string, unknown>;
            resultText: string;
          }> = [];
          for (const exec of executions) {
            const argsObj =
              exec.params && typeof exec.params === "object" && !Array.isArray(exec.params)
                ? (exec.params as Record<string, unknown>)
                : {};
            const skippedDup = exec.resultText.startsWith(SKIPPED_DUP_PREFIX);
            if (!skippedDup && !isReadOnlyClusterToolCall(exec.realName, argsObj)) {
              stepRealMutating.push({
                key: clusterToolDedupeKey(exec.realName, argsObj),
                toolName: exec.realName,
                args: argsObj,
                resultText: exec.resultText,
              });
            }
            workingMessages.push({
              role: "tool",
              toolCallId: exec.call.id,
              content: exec.resultText,
            });
          }
          if (stepRealMutating.length > 0) {
            // Retain only this step's mutating calls for post-drop dedupe: any earlier step's
            // side-effect (e.g. a prior `npm test` before a `write_file` fix) is now superseded.
            priorCompletedByKey.clear();
            priorCompletedToolCalls.length = 0;
            for (const entry of stepRealMutating) {
              priorCompletedByKey.set(entry.key, entry.resultText);
              priorCompletedToolCalls.push({
                toolName: entry.toolName,
                args: entry.args,
                resultText: entry.resultText,
              });
            }
          }
        },
        appendWrapUpPrompt: (wrapUpText) => {
          workingMessages.push({ role: "user", content: wrapUpText });
        },
        appendAssistantMessage: (assistantText) => {
          workingMessages.push({ role: "assistant", content: assistantText });
        },
      });

      if (anyFailedOver && !loopResult.text.trim() && loopResult.toolStepsExecuted === 0) {
        throw new Error(
          `Home Cluster peer "${lastPeerId ?? this.opts.peerId ?? "cluster"}" could not finish the request and no local fallback reply was produced.`,
        );
      }

      const finalReply = noticePrefix ? `${noticePrefix}${loopResult.text}` : loopResult.text;

      this.lastRouteMetadata = {
        peerId: lastPeerId,
        failedOverToLocal: anyFailedOver,
        localFallbackProvider: lastLocalProvider,
        negotiatedGroup: lastNegotiatedGroup,
        toolStepsExecuted: loopResult.toolStepsExecuted,
        beforeModelStepCalls,
        priorHistoryOmitted: this.priorHistoryOmittedCount > 0,
        priorHistoryOmittedCount: this.priorHistoryOmittedCount,
        freshPeerNotice: this.freshPeerNotice,
        learnedContextWindow: this.learnedContextWindow,
      };
      completedNormally = true;
      return finalReply;
    } catch (err) {
      promptError = err;
      throw err;
    } finally {
      if (!completedNormally && currentStepStreamedText.trim().length > 0) {
        const lastPart = modelResponseParts.at(-1);
        if (lastPart !== currentStepStreamedText) {
          modelResponseParts.push(currentStepStreamedText);
        }
      }
      const preserveFailedExchange = promptError !== null && !options?.signal?.aborted;
      if (completedNormally || modelResponseParts.length > 0 || preserveFailedExchange) {
        this.history.push(userItem);
        this.history.push({
          type: "model",
          response: modelResponseParts,
        });
      }
    }
  }

  async decide(): Promise<{ claimed: { value: number } }> {
    return { claimed: { value: 0 } };
  }

  dispose(): void {
    // Cluster HTTP connections are per-turn; nothing persistent to tear down.
  }
}
