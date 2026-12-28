import type { ChatHistoryItem } from "node-llama-cpp";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../openaiBackend.ts";
import {
  normalizeMessagesToSimple,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./types.ts";

export interface LocalLlamaBridge {
  /**
   * `taskId` is the task the session is for: the model is only fetched for work bound to it. The
   * session is her conversation's own, or with `apart` one that shares nothing with it, which the
   * caller disposes of.
   */
  createNativeSession(
    systemPrompt: string,
    options?: { taskId?: string; apart?: { contextMax?: number } },
  ): Promise<ChatSessionLike>;
  /** One question outside every conversation, or null when it could not be answered now. */
  sideQuestion(
    instructions: string,
    text: string,
    signal?: AbortSignal,
    taskId?: string,
  ): Promise<string | null>;
  isAvailable(): Promise<{ ok: boolean; reason?: string }>;
  /** Whether the model is in memory or on disk now, so using it starts no download. */
  hasModelReady?(): boolean;
  getModelLabel(): string;
  getContextWindow(): number;
}

class DeferredLocalLlamaSession implements ChatSessionLike {
  private readonly bridge: LocalLlamaBridge;
  private readonly taskId: string;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private inner: ChatSessionLike | null = null;
  private disposed = false;

  constructor(bridge: LocalLlamaBridge, systemPrompt: string, taskId: string) {
    this.bridge = bridge;
    this.systemPrompt = systemPrompt;
    this.taskId = taskId;
  }

  private async ensureInner(): Promise<ChatSessionLike> {
    if (this.disposed) throw new Error("LocalLlama session has been disposed.");
    if (!this.inner) {
      this.inner = await this.bridge.createNativeSession(this.systemPrompt, {
        taskId: this.taskId,
      });
      if (this.history.length > 0) {
        const sys = this.inner.getChatHistory().filter((i) => i.type === "system");
        this.inner.setChatHistory([...sys, ...this.history]);
      }
    }
    return this.inner;
  }

  getChatHistory(): ChatHistoryItem[] {
    if (this.inner) return this.inner.getChatHistory();
    return [{ type: "system", text: this.systemPrompt }, ...this.history];
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((i) => i.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((i) => i.type !== "system");
    if (this.inner) {
      this.inner.setChatHistory(items);
    }
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const session = await this.ensureInner();
    const out = await session.prompt(text, options);
    this.history = session.getChatHistory().filter((i) => i.type !== "system");
    return out;
  }

  async decide(
    options: unknown,
    extra?: { functions?: ChatSessionPromptOptions["functions"]; signal?: AbortSignal },
  ): Promise<{ claimed: { value: number } }> {
    const session = await this.ensureInner();
    return session.decide(options, extra);
  }

  meter(): { input: number; output: number; held: number; size: number; kept: number } | null {
    return this.inner?.meter?.() ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.inner?.dispose();
    this.inner = null;
  }
}

export class LocalLlamaAdapter implements ProviderAdapter {
  readonly id = "local-llama" as const;
  readonly locality = "local-gguf" as const;
  private readonly bridge: LocalLlamaBridge;
  private readonly defaultModelId: string;

  constructor(bridge: LocalLlamaBridge, defaultModelId = "auto") {
    this.bridge = bridge;
    this.defaultModelId = defaultModelId;
  }

  getModelSpec(modelId = this.defaultModelId): ModelSpec {
    return {
      provider: "local-llama",
      modelId: modelId || this.defaultModelId,
      label: this.bridge.getModelLabel(),
      locality: "local-gguf",
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: this.bridge.getContextWindow(),
    };
  }

  isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    return this.bridge.isAvailable();
  }

  readyWithoutDownload(): boolean {
    return this.bridge.hasModelReady?.() ?? true;
  }

  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    const modelId = req.modelId ?? this.defaultModelId;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const lastTurn = turns.at(-1);
    const trailingIsUser = lastTurn?.role === "user";

    const single = !req.tools && !req.onTextChunk && turns.length <= 1 && trailingIsUser;
    if (single) {
      const side = await this.bridge.sideQuestion(system, lastTurn.content, req.signal, req.taskId);
      if (side !== null) {
        return {
          text: side,
          provider: "local-llama",
          modelId,
          locality: "local-gguf",
        };
      }
    }

    const priorTurns = trailingIsUser ? turns.slice(0, -1) : turns;
    const promptText = trailingIsUser
      ? lastTurn.content
      : "Continue directly from the completed tool calls and results above without repeating any already-executed tool call.";
    const prior: ChatHistoryItem[] = [];
    for (const t of priorTurns) {
      if (t.role === "user") {
        const prev = prior.at(-1);
        if (prev && prev.type === "user") {
          prev.text = prev.text ? `${prev.text}\n\n${t.content}` : t.content;
        } else {
          prior.push({ type: "user", text: t.content });
        }
      } else {
        const part =
          t.role === "tool"
            ? `[Tool result${t.toolCallId ? ` (${t.toolCallId})` : ""}]: ${t.content}`
            : t.content;
        if (!part) continue;
        const prev = prior.at(-1);
        if (prev && prev.type === "model") {
          prev.response.push(part);
        } else {
          prior.push({ type: "model", response: [part] });
        }
      }
    }

    req.signal?.throwIfAborted();
    // Never her conversation's session: what this call says, text from outside above all, would
    // stay in it, and a session that is open already keeps the instructions it has.
    const session = await this.bridge.createNativeSession(system, {
      taskId: req.taskId,
      apart: single ? {} : { contextMax: this.bridge.getContextWindow() },
    });
    try {
      if (prior.length > 0) {
        session.setChatHistory([{ type: "system", text: system }, ...prior]);
      }
      const text = await session.prompt(promptText, {
        ...(req.tools ? { functions: req.tools } : {}),
        ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onTextChunk ? { onTextChunk: req.onTextChunk } : {}),
      });
      return {
        text,
        provider: "local-llama",
        modelId,
        locality: "local-gguf",
      };
    } finally {
      session.dispose();
    }
  }

  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
  }): ChatSessionLike {
    return new DeferredLocalLlamaSession(this.bridge, options.systemPrompt, options.taskId);
  }
}
