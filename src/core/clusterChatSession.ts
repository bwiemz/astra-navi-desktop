import { randomUUID } from "node:crypto";
import type { ChatHistoryItem, ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";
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
      const text = item.response
        .filter((part: unknown): part is string => typeof part === "string")
        .join("");
      if (text) out.push({ role: "assistant", content: text });
    }
  }
  return out;
}

export class ClusterRoutedChatSession implements ChatSessionLike {
  readonly leavesMachine = true;
  private readonly opts: ClusterRoutedChatSessionOptions;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private lastRouteMetadata: {
    peerId: string | null;
    failedOverToLocal: boolean;
    localFallbackProvider: string | null;
    negotiatedGroup: string | null;
    toolStepsExecuted: number;
    beforeModelStepCalls: number;
  } | null = null;

  constructor(opts: ClusterRoutedChatSessionOptions) {
    this.opts = opts;
    this.systemPrompt = opts.systemPrompt;
    this.history = [{ type: "system", text: opts.systemPrompt }];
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
    const wrappedOnTextChunk = (delta: string): void => {
      if (delta) currentStepStreamedText += delta;
      options?.onTextChunk?.(delta);
    };

    try {
      const loopResult = await runSharedToolLoop({
        functions: options?.functions,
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
          const activeFunctions = allowTools ? options?.functions : undefined;
          const wireTools = allowTools ? serializeFunctionsToOpenAiTools(activeFunctions) : [];
          const turnId = `cluster-turn-${randomUUID().slice(0, 12)}-s${step}`;
          let stepStreamed = "";
          const res = await this.opts.modelRouter.dispatchClusterTurnWithFailover({
            taskId: this.opts.taskId,
            conversationId: this.opts.taskId,
            turnId,
            ...(this.opts.peerId ? { peerId: this.opts.peerId } : {}),
            ...(this.opts.modelId ? { modelId: this.opts.modelId } : {}),
            ...(this.opts.localModelId ? { localModelId: this.opts.localModelId } : {}),
            ...(this.opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: this.opts.idleTimeoutMs } : {}),
            ...(this.opts.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: this.opts.firstTokenTimeoutMs } : {}),
            systemPrompt: stepSystemPrompt,
            prompt: safeWireText,
            messages: stepMessages,
            ...(wireTools.length > 0 ? { tools: wireTools } : {}),
            ...(activeFunctions ? { providerTools: activeFunctions } : {}),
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
          for (const exec of executions) {
            workingMessages.push({
              role: "tool",
              toolCallId: exec.call.id,
              content: exec.resultText,
            });
          }
        },
        appendWrapUpPrompt: (wrapUpText) => {
          workingMessages.push({ role: "user", content: wrapUpText });
        },
        appendAssistantMessage: (assistantText) => {
          workingMessages.push({ role: "assistant", content: assistantText });
        },
      });

      this.lastRouteMetadata = {
        peerId: lastPeerId,
        failedOverToLocal: anyFailedOver,
        localFallbackProvider: lastLocalProvider,
        negotiatedGroup: lastNegotiatedGroup,
        toolStepsExecuted: loopResult.toolStepsExecuted,
        beforeModelStepCalls,
      };
      completedNormally = true;
      return loopResult.text;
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
