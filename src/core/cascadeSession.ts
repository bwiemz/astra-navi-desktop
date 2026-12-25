import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import {
  buildStitchPrompt,
  EscalationRefusedError,
  type CascadeController,
  type PlannedToolCall,
} from "./cascade.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import { OffMachineRefusedError } from "./modelCallGate.ts";
import type {
  BeforeModelStepHook,
  ChatSessionLike,
  ChatSessionPromptOptions,
} from "./openaiBackend.ts";
import { LOCAL_ONLY_RESULT_TOOLS } from "./permissions.ts";

export function stripMemoriesForCloud(systemPrompt: string): string {
  return systemPrompt.replace(
    /<memories>[\s\S]*?<\/memories>/gi,
    "<memories>\n(excluded — off-machine model)\n</memories>",
  );
}

export function stripNotesForCloud(promptText: string): string {
  return promptText.replace(
    /\n*\[your notes\](?:\s*\(from your own memory;[^)]*\))?[\s\S]*?(?=\n+\[form\]|$)/gi,
    "",
  );
}

export interface EscalationInput {
  text: string;
  primaryReply: string;
  toolResults: readonly { tool: string; result: string }[];
  plannedToolCalls: readonly PlannedToolCall[];
  /**
   * The session has read something that stays on this computer (a memory, a connector
   * record...), in this turn or an earlier one: any reply of it may quote that.
   */
  sessionReadLocalOnly: boolean;
}

export type EscalationSessionFactory = (input: EscalationInput) => Promise<{
  session: ChatSessionLike;
  targetLabel: string;
  leavesMachine: boolean;
} | null>;

/** True when a history item records a call to a tool whose result stays on this computer. */
function callsLocalOnlyTool(item: ChatHistoryItem): boolean {
  return (
    item.type === "model" &&
    item.response.some(
      (part) =>
        typeof part === "object" &&
        part.type === "functionCall" &&
        LOCAL_ONLY_RESULT_TOOLS.has(part.name),
    )
  );
}

export class CascadeAwareSession implements ChatSessionLike {
  private readonly primary: ChatSessionLike;
  private readonly escalateSessionFactory?: EscalationSessionFactory;
  private readonly cascadeController: CascadeController;
  private readonly userAddress?: () => string;
  private readonly home?: string;
  private readonly userName?: string;
  private readonly isSessionLocalOnly?: () => boolean;
  /** Set once any turn of this session ran a local-only tool; cleared with its history. */
  private readLocalOnly = false;

  constructor(
    primary: ChatSessionLike,
    cascadeController: CascadeController,
    escalateSessionFactory?: EscalationSessionFactory,
    userAddress?: () => string,
    home?: string,
    userName?: string,
    isSessionLocalOnly?: () => boolean,
  ) {
    this.primary = primary;
    this.isSessionLocalOnly = isSessionLocalOnly;
    this.cascadeController = cascadeController;
    this.escalateSessionFactory = escalateSessionFactory;
    this.userAddress = userAddress;
    this.home = home;
    this.userName = userName;
  }

  getChatHistory() {
    return this.primary.getChatHistory();
  }

  setChatHistory(items: ReturnType<ChatSessionLike["getChatHistory"]>): void {
    // A new conversation starts afresh; carried-over turns are checked when it escalates.
    if (items.every((item) => item.type === "system")) this.readLocalOnly = false;
    this.primary.setChatHistory(items);
  }

  meter(): ReturnType<NonNullable<ChatSessionLike["meter"]>> {
    return this.primary.meter?.() ?? null;
  }

  async readAhead(
    ...asked: Parameters<NonNullable<ChatSessionLike["readAhead"]>>
  ): Promise<boolean> {
    return (await this.primary.readAhead?.(...asked)) ?? false;
  }

  startOfNext(
    toolsOfNext?: ChatSessionModelFunctions,
  ): ReturnType<NonNullable<ChatSessionLike["startOfNext"]>> {
    return this.primary.startOfNext?.(toolsOfNext) ?? null;
  }

  thinkingLeadsPrompt(): boolean {
    return this.primary.thinkingLeadsPrompt?.() ?? false;
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    if (options?.omniAudio) this.readLocalOnly = true;
    const priorHistory = this.primary.getChatHistory();
    const cascadeActive =
      this.cascadeController.getConfig().enabled && Boolean(this.escalateSessionFactory);
    const bufferedPrimaryChunks: string[] = [];
    let sawPrimaryTextChunk = false;
    let primaryFlushed = false;
    let emittedEscalationProgress = false;
    const primaryOptions: ChatSessionPromptOptions | undefined = cascadeActive
      ? {
          ...options,
          ...(options?.onTextChunk
            ? {
                onTextChunk: (chunk: string) => {
                  bufferedPrimaryChunks.push(chunk);
                  if (chunk && !emittedEscalationProgress) {
                    emittedEscalationProgress = true;
                    options.onResponseChunk?.({ type: "segment", segmentType: "escalation" });
                  }
                },
              }
            : {}),
          ...(options?.onResponseChunk
            ? {
                onResponseChunk: (chunk) => {
                  if (chunk.type === "text") {
                    sawPrimaryTextChunk = true;
                    if (!emittedEscalationProgress) {
                      emittedEscalationProgress = true;
                      options.onResponseChunk?.({ type: "segment", segmentType: "escalation" });
                    }
                    return;
                  }
                  options.onResponseChunk?.(chunk);
                },
              }
            : {}),
          onStepTextCommitted: undefined,
        }
      : options;
    let primaryReply: string;
    try {
      primaryReply = await this.primary.prompt(text, primaryOptions);
    } catch (primaryErr) {
      if (cascadeActive && options?.signal?.aborted && bufferedPrimaryChunks.length > 0) {
        for (const chunk of bufferedPrimaryChunks) options.onTextChunk?.(chunk);
        if (sawPrimaryTextChunk) options.onResponseChunk?.({ type: "text" });
      }
      throw primaryErr;
    }
    const flushPrimaryToCaller = (): void => {
      if (!cascadeActive || primaryFlushed) return;
      primaryFlushed = true;
      if (options?.onTextChunk) {
        if (bufferedPrimaryChunks.length > 0) {
          for (const chunk of bufferedPrimaryChunks) options.onTextChunk(chunk);
        } else if (primaryReply) {
          options.onTextChunk(primaryReply);
        }
      }
      if (sawPrimaryTextChunk) {
        options?.onResponseChunk?.({ type: "text" });
      }
      if (primaryReply) {
        options?.onStepTextCommitted?.(primaryReply);
      }
    };
    if (!cascadeActive || !this.escalateSessionFactory) {
      return primaryReply;
    }

    const history = this.primary.getChatHistory();
    // What an earlier turn recalled may be repeated in this turn's reply, which a stitched
    // escalation hands on: so the whole session counts, not only this turn's tool calls.
    if (history.some(callsLocalOnlyTool)) this.readLocalOnly = true;
    const sessionReadLocalOnly = this.readLocalOnly || this.isSessionLocalOnly?.() === true;
    const lastModel = [...history].reverse().find((h) => h.type === "model");
    const plannedToolCalls: PlannedToolCall[] = [];
    const toolResults: { tool: string; result: string }[] = [];
    const primaryFunctionCalls: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    if (lastModel && lastModel.type === "model") {
      for (const part of lastModel.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          primaryFunctionCalls.push(part);
          plannedToolCalls.push({ tool: part.name, args: part.params as Record<string, unknown> });
          toolResults.push({
            tool: part.name,
            result:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
    }

    const target = await this.escalateSessionFactory({
      text,
      primaryReply,
      toolResults,
      plannedToolCalls,
      sessionReadLocalOnly,
    });
    if (!target) {
      flushPrimaryToCaller();
      return primaryReply;
    }

    try {
      if (!target.leavesMachine) {
        target.session.setChatHistory(priorHistory);
      }
      const safeText = target.leavesMachine ? stripNotesForCloud(text) : text;
      const rawStitchedPrompt = buildStitchPrompt(
        safeText,
        primaryReply,
        toolResults,
        this.userAddress?.(),
      );
      const stitchedPrompt = target.leavesMachine
        ? scrubTextForCloud(rawStitchedPrompt, new Map(), this.home, this.userName)
        : rawStitchedPrompt;
      let escalatedReply: string;
      let escalatedStreamed = false;
      let escalatedPartial = "";
      const escalationOptions: ChatSessionPromptOptions = {
        ...options,
        ...(options?.omniAudio ? { omniAudio: null } : {}),
        ...(options?.onTextChunk
          ? {
              onTextChunk: (chunk: string) => {
                if (chunk) {
                  escalatedStreamed = true;
                  escalatedPartial += chunk;
                }
                options.onTextChunk?.(chunk);
              },
            }
          : {}),
      };
      const recoverAfterDrop = (): string => {
        if (!escalatedStreamed) {
          flushPrimaryToCaller();
          return primaryReply;
        }
        const rolledBack = options?.onEscalationRollback?.() === true;
        if (rolledBack) {
          flushPrimaryToCaller();
          return primaryReply;
        }
        // Downstream already emitted escalated text: never append the primary reply onto it.
        return escalatedPartial.trim() ? escalatedPartial : primaryReply;
      };
      // The larger model answers the same request once more, with the same tools.
      options?.repeatedCalls?.ledger?.interrupted();
      try {
        escalatedReply = await target.session.prompt(stitchedPrompt, escalationOptions);
      } catch (error) {
        if (options?.signal?.aborted) {
          if (!escalatedStreamed && primaryReply.trim()) {
            flushPrimaryToCaller();
          }
          throw error;
        }
        // Refused before anything was sent (no consent for that model) or failed mid-escalation:
        // roll back held escalated text cleanly and restore the completed primary reply, or keep
        // the already-emitted escalated partial without concatenating both replies.
        if (error instanceof EscalationRefusedError || error instanceof OffMachineRefusedError) {
          this.cascadeController.recordPolicyBlock();
        } else {
          console.warn(
            "[cascade] escalation failed; keeping primary reply:",
            error instanceof Error ? error.message : String(error),
          );
        }
        return recoverAfterDrop();
      }
      if (!escalatedReply.trim()) {
        return recoverAfterDrop();
      }
      this.cascadeController.recordEscalated();
      const escalatedModelItem = [...target.session.getChatHistory()]
        .reverse()
        .find((item) => item.type === "model");
      const escalatedResponse =
        escalatedModelItem && escalatedModelItem.type === "model"
          ? escalatedModelItem.response
          : [escalatedReply];
      const existingCallKeys = new Set<string>();
      for (const part of escalatedResponse) {
        if (typeof part === "object" && part.type === "functionCall") {
          existingCallKeys.add(`${part.name}:${JSON.stringify(part.params ?? {})}`);
        }
      }
      const keptPrimaryCalls = primaryFunctionCalls.filter((part) => {
        if (typeof part !== "object" || part.type !== "functionCall") return false;
        return !existingCallKeys.has(`${part.name}:${JSON.stringify(part.params ?? {})}`);
      });
      // Store the user's real message (never the internal stitch prompt) alongside the final reply.
      this.primary.setChatHistory([
        ...priorHistory,
        { type: "user", text },
        { type: "model", response: [...keptPrimaryCalls, ...escalatedResponse] },
      ]);
      return escalatedReply;
    } finally {
      target.session.dispose();
    }
  }

  decide(
    options: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ) {
    return this.primary.decide(options, extra);
  }

  dispose(): void {
    this.primary.dispose();
  }
}
