import { randomUUID } from "node:crypto";
import type { ChatHistoryItem } from "node-llama-cpp";
import type { ModelRouter } from "./modelRouter.ts";
import type {
  ChatSessionLike,
  ChatSessionPromptOptions,
} from "./openaiBackend.ts";
import type { SimpleProviderMessage } from "./providers/types.ts";

/**
 * Stateful `ChatSessionLike` backed by `ModelRouter.dispatchClusterTurnWithFailover(...)`
 * (`src/core/clusterChatSession.ts`).
 *
 * Routes ordinary `Brain` chat turns through configured pinned-PQC-TLS LAN Home Cluster peers
 * (`/v1/chat/completions` streaming SSE) with automatic `< 2.0 s` failover to Astra's real
 * local inference adapter whenever a peer drops or its circuit breaker opens.
 */
export interface ClusterRoutedChatSessionOptions {
  readonly modelRouter: ModelRouter;
  readonly taskId: string;
  readonly systemPrompt: string;
  readonly modelId?: string;
  readonly localModelId?: string;
  readonly peerId?: string;
  readonly sessionReadLocalOnly?: () => boolean;
}

function historyToSimpleMessages(history: readonly ChatHistoryItem[]): SimpleProviderMessage[] {
  const out: SimpleProviderMessage[] = [];
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) out.push({ role: "user", content: text });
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
  private readonly opts: ClusterRoutedChatSessionOptions;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private lastRouteMetadata: {
    peerId: string | null;
    failedOverToLocal: boolean;
    localFallbackProvider: string | null;
    negotiatedGroup: string | null;
  } | null = null;

  constructor(opts: ClusterRoutedChatSessionOptions) {
    this.opts = opts;
    this.systemPrompt = opts.systemPrompt;
    this.history = [{ type: "system", text: opts.systemPrompt }];
  }

  getLastRouteMetadata() {
    return this.lastRouteMetadata;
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
    const priorMessages = historyToSimpleMessages(this.history);
    const turnId = `cluster-turn-${randomUUID().slice(0, 12)}`;
    const messages: SimpleProviderMessage[] = [
      ...priorMessages,
      { role: "user", content: text },
    ];
    let streamed = "";
    const res = await this.opts.modelRouter.dispatchClusterTurnWithFailover({
      taskId: this.opts.taskId,
      conversationId: this.opts.taskId,
      turnId,
      ...(this.opts.peerId ? { peerId: this.opts.peerId } : {}),
      ...(this.opts.modelId ? { modelId: this.opts.modelId } : {}),
      ...(this.opts.localModelId ? { localModelId: this.opts.localModelId } : {}),
      systemPrompt: this.systemPrompt,
      prompt: text,
      messages,
      ...(typeof options?.maxTokens === "number" ? { maxTokens: options.maxTokens } : {}),
      ...(typeof options?.temperature === "number" ? { temperature: options.temperature } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(this.opts.sessionReadLocalOnly?.() ? { sessionReadLocalOnly: true } : {}),
      onTextChunk: (delta: string) => {
        if (!delta) return;
        streamed += delta;
        options?.onTextChunk?.(delta);
        options?.onResponseChunk?.({ type: "text" });
      },
    });
    const reply = res.content || streamed;
    if (!streamed && reply) {
      options?.onTextChunk?.(reply);
      options?.onResponseChunk?.({ type: "text" });
    }
    this.lastRouteMetadata = {
      peerId: res.peerId,
      failedOverToLocal: res.failoverTriggered,
      localFallbackProvider: res.localFallbackProvider,
      negotiatedGroup: res.negotiatedGroup,
    };
    this.history.push({ type: "user", text });
    this.history.push({ type: "model", response: [reply] });
    return reply;
  }

  async decide(): Promise<{ claimed: { value: number } }> {
    return { claimed: { value: 0 } };
  }

  dispose(): void {
    // Cluster HTTP connections are per-turn; nothing persistent to tear down.
  }
}
