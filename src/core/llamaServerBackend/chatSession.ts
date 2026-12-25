import type { ChatHistoryItem } from "node-llama-cpp";
import {
  estimateTextTokens,
  estimateWireTokens,
  fitWireMessagesToContext,
  isWireContextOverflowError,
  parseReportedContextLimit,
  parseReportedRequestTokens,
  type WireContextFitResult,
} from "../contextFit.ts";
import {
  ContextFoldTracker,
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldWireSubTrajectories,
  SessionKvPrefixStabilizer,
  type ContextFoldStats,
  type KvPrefixMetrics,
} from "../contextFolding.ts";
import {
  withScrubbedOmniAudioPayload,
  type OmniAudioInputPayload,
} from "../omniAudioInput.ts";
import {
  buildOpenAiToolNameMap,
  convertFunctionsToOpenAiTools,
  parseClaimDecisionScore,
  scrubSerializedJsonArguments,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
  type OpenAiToolSpec,
} from "../openaiBackend.ts";
import {
  FOLDED_BRANCH_ECHO_RECOVERY_NUDGE,
  runSharedToolLoop,
  type SharedModelStepResult,
} from "../sharedToolLoop.ts";
import {
  prepareMultimodalUserContent,
  scrubMultimodalAudioParts,
} from "./omniAudio.ts";
import { PromptTokens } from "./promptTokens.ts";
import {
  CHAT_SLOT_ID,
  LOOPBACK_LLAMA_HOST,
  STATELESS_SLOT_ID,
  type ManagedLlamaChatStepInput,
  type ManagedLlamaSessionPromptOptions,
  type OpenAiMultimodalContentPart,
  type PostChatCompletionOptions,
  type RunningConnection,
  type StepMetricsCapture,
  type TokenLogprobEntry,
  type WireMessage,
} from "./types.ts";
import { historyToWireMessages } from "./wireAndThinking.ts";

export interface ManagedLlamaChatSessionHost {
  ensureStarted(
    signal?: AbortSignal,
    options?: { readonly forActiveTurn?: boolean },
  ): Promise<RunningConnection>;
  isEffectiveHandsOff(override?: boolean): boolean;
  createLoopbackProbeClientConfig(): { baseUrl: string; fetchImpl: typeof fetch } | null;
  runStatelessVerifier(input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    modelId?: string;
    signal?: AbortSignal;
  }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }>;
  runChatStep(
    conn: RunningConnection,
    input: ManagedLlamaChatStepInput,
  ): Promise<SharedModelStepResult>;
  postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader?: string,
    requestOpts?: PostChatCompletionOptions,
  ): Promise<Response>;
  beginActiveTurn(kind?: "chat" | "stateless"): void;
  endActiveTurn(kind?: "chat" | "stateless"): void;
  runInActiveTurn?<T>(kind: "chat" | "stateless", fn: () => Promise<T>): Promise<T>;
  getContextSize?(): number;
  /** The slot for a request that is no part of the conversation; see `chatSlot.ts`. */
  slotForOther?(
    conn: RunningConnection,
    messages: readonly WireMessage[],
    maxTokens: number,
  ): number;
  /** Has the server read a request ahead, if nothing else runs. */
  readAhead?(step: ManagedLlamaChatStepInput, signal?: AbortSignal): Promise<boolean>;
  /** What requests to this server come to. */
  promptTokens?(conn: RunningConnection): PromptTokens;
  /** The tools a step that may use none is sent with; see `ChatSlot.toolsUnused`. */
  toolsUnused?(
    conn: RunningConnection,
    step: Pick<
      ManagedLlamaChatStepInput,
      "model" | "messages" | "options" | "forceDisableThinking"
    >,
    known: readonly unknown[],
  ): readonly unknown[];
}

/** How much of the context a request and the reply may take together while it is estimated. */
const ESTIMATED_SHARE = 0.95;

export class ManagedLlamaChatSession implements ChatSessionLike {
  readonly supportsWordLogitBias = true;
  readonly supportsRawGbnfGrammar = true;
  private readonly backend: ManagedLlamaChatSessionHost;
  private readonly modelId: string;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private learnedContextTokens: number | null = null;
  private inputTokens = 0;
  private outputTokens = 0;
  private lastContextSize: number | null = null;
  private lastTools: readonly unknown[] = [];
  /** What decides the slot and the first lines of a prompt, as in the last turn that offered tools. */
  private lastTurn: {
    readonly toolNames: readonly string[];
    readonly step: Pick<ManagedLlamaChatStepInput, "tools" | "options" | "forceDisableThinking">;
  } | null = null;
  private promptTokens: PromptTokens = new PromptTokens(async () => null);
  private readonly kvPrefixStabilizer = new SessionKvPrefixStabilizer<OpenAiToolSpec>();
  private readonly foldTracker = new ContextFoldTracker({
    preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  });

  constructor(backend: ManagedLlamaChatSessionHost, modelId: string, systemPrompt: string) {
    this.backend = backend;
    this.modelId = modelId;
    this.systemPrompt = systemPrompt;
  }

  getKvPrefixMetrics(): KvPrefixMetrics {
    return this.kvPrefixStabilizer.getMetrics();
  }

  getContextFoldStats(): ContextFoldStats {
    return this.foldTracker.getStats();
  }

  getLoopbackProbeClientConfig(): { baseUrl: string; fetchImpl: typeof fetch } | null {
    return this.backend.createLoopbackProbeClientConfig();
  }

  /** Runs a stateless Tier-2 (`deep_verify`) candidate check strictly on `id_slot: 1` (never touches slot-0 KV). */
  async verifyCandidateStateless(input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }> {
    return this.backend.runStatelessVerifier({
      ...input,
      modelId: this.modelId,
    });
  }

  getChatHistory(): ChatHistoryItem[] {
    return [{ type: "system", text: this.systemPrompt }, ...this.history];
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((item) => item.type !== "system");
    this.kvPrefixStabilizer.reset();
  }

  meter(): {
    input: number;
    output: number;
    held: number;
    size: number;
    kept: number;
    fixed?: number;
  } {
    const nameMap = this.nameMapFor([]);
    const wire = historyToWireMessages(this.systemPrompt, this.history, nameMap);
    const held = this.promptTokens.count(wire, this.lastTools);
    const fixed = this.promptTokens.fixed(wire, this.lastTools);
    const size =
      this.learnedContextTokens ??
      this.lastContextSize ??
      this.backend.getContextSize?.() ??
      16_384;
    return {
      input: this.inputTokens,
      output: this.outputTokens,
      held,
      size,
      kept: 0,
      ...(fixed === null ? {} : { fixed }),
    };
  }

  async readAhead(signal?: AbortSignal): Promise<boolean> {
    const last = this.lastTurn;
    if (!last || !this.backend.readAhead || this.history.length === 0) return false;
    const nameMap = this.nameMapFor(last.toolNames);
    return this.backend.readAhead(
      {
        model: this.modelId,
        // What he writes next takes the place of the last message; all before it stays read.
        messages: historyToWireMessages(
          this.systemPrompt,
          [...this.history, { type: "user", text: "." }],
          nameMap,
        ),
        ...last.step,
        nameMap,
      },
      signal,
    );
  }

  /** Her tools and those of the conversation so far, under the names the server knows them by. */
  private nameMapFor(offered: readonly string[]): OpenAiToolNameMap {
    const names = new Set(offered);
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") names.add(part.name);
      }
    }
    return buildOpenAiToolNameMap(names);
  }

  async prompt(text: string, options: ManagedLlamaSessionPromptOptions = {}): Promise<string> {
    const conn = await this.backend.ensureStarted(options.signal, { forActiveTurn: true });
    const promptTokens = this.backend.promptTokens?.(conn) ?? this.promptTokens;
    this.promptTokens = promptTokens;
    const userItem: ChatHistoryItem = { type: "user", text };
    const nameMap = this.nameMapFor(Object.keys(options.functions ?? {}));
    const wire = historyToWireMessages(this.systemPrompt, [...this.history, userItem], nameMap);
    let ephemeralMultimodalParts: OpenAiMultimodalContentPart[] | null = null;
    let ephemeralAudioPayload: OmniAudioInputPayload | null = null;
    if (options.omniAudio || options.imagePng) {
      const effectiveHandsOff = this.backend.isEffectiveHandsOff(options.handsOff);
      const prepared = prepareMultimodalUserContent({
        text,
        imagePngBase64: options.imagePng ? options.imagePng.toString("base64") : null,
        omniAudio: options.omniAudio ?? null,
        handsOff: effectiveHandsOff,
        supportsAudioInput: conn.supportsAudioInput,
        supportsVision: conn.unifiedVision,
      });
      ephemeralMultimodalParts = prepared.parts;
      ephemeralAudioPayload = prepared.audioPayload;
      if (prepared.audioTaint) {
        options.onAudioTaint?.(prepared.audioTaint);
      }
      const lastMsg = wire[wire.length - 1];
      if (lastMsg && lastMsg.role === "user") {
        lastMsg.content = ephemeralMultimodalParts;
      }
    }
    const tools = convertFunctionsToOpenAiTools(options.functions, nameMap);
    const modelResponseParts: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    let finalAssistantText = "";
    let completedNormally = false;
    let skipHistoryOnFoldFallback = false;
    let promptError: unknown = null;
    let currentStepStreamedText = "";
    const wrappedOnTextChunk = (delta: string): void => {
      if (delta) currentStepStreamedText += delta;
      options.onTextChunk?.(delta);
    };

    const appendUserNoteMerging = (
      source: readonly WireMessage[],
      note: string,
    ): WireMessage[] => {
      const copy = source.map((m) => ({ ...m }));
      const last = copy.at(-1);
      if (last && last.role === "user") {
        if (typeof last.content === "string") {
          last.content = last.content ? `${last.content}\n\n${note}` : note;
        } else if (Array.isArray(last.content)) {
          last.content = [...last.content, { type: "text", text: `\n\n${note}` }];
        } else {
          last.content = note;
        }
      } else {
        copy.push({ role: "user", content: note });
      }
      return copy;
    };

    const buildFoldEchoRecoveryWire = (source: readonly WireMessage[]): WireMessage[] => {
      const copy = source.map((m) => ({ ...m }));
      const first = copy[0];
      if (first && first.role === "system" && typeof first.content === "string") {
        if (!first.content.includes(FOLDED_BRANCH_ECHO_RECOVERY_NUDGE)) {
          first.content = first.content
            ? `${first.content}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
            : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
        }
      } else {
        copy.unshift({ role: "system", content: FOLDED_BRANCH_ECHO_RECOVERY_NUDGE });
      }
      return appendUserNoteMerging(copy, FOLDED_BRANCH_ECHO_RECOVERY_NUDGE);
    };

    const runLoop = async (): Promise<void> => {
      let turnFirstStepSlotId: number | null = null;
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
        executeStep: async (req) => {
          if (options.beforeModelStep) {
            const firstContent = wire[0]?.role === "system" ? wire[0].content : this.systemPrompt;
            const currentSystem =
              typeof firstContent === "string" ? firstContent : this.systemPrompt;
            const hookRes = await options.beforeModelStep({
              step: req.step,
              kind: "prompt",
              provider: "local-llama",
              locality: "local-loopback",
              host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
              systemPrompt: currentSystem,
              messages: wire,
            });
            if (hookRes?.systemPrompt !== undefined) {
              if (wire[0]?.role === "system") wire[0].content = hookRes.systemPrompt;
              else if (hookRes.systemPrompt.trim()) {
                wire.unshift({ role: "system", content: hookRes.systemPrompt });
              }
            }
            if (hookRes?.userTurnTail && hookRes.userTurnTail.trim()) {
              const tailNote = hookRes.userTurnTail.trim();
              const lastMsg = wire.at(-1);
              if (lastMsg && lastMsg.role === "user") {
                if (typeof lastMsg.content === "string") {
                  if (!lastMsg.content.includes(tailNote)) {
                    lastMsg.content = lastMsg.content ? `${lastMsg.content}\n\n${tailNote}` : tailNote;
                  }
                } else if (Array.isArray(lastMsg.content)) {
                  lastMsg.content = [...lastMsg.content, { type: "text", text: `\n\n${tailNote}` }];
                } else {
                  lastMsg.content = tailNote;
                }
              } else if (lastMsg && lastMsg.role === "tool") {
                // Append inside the trailing tool response so messages[0] stays byte-identical
                // without injecting a synthetic `role: "user"` turn mid-tool-cycle.
                if (typeof lastMsg.content === "string") {
                  if (!lastMsg.content.includes(tailNote)) {
                    lastMsg.content = lastMsg.content ? `${lastMsg.content}\n\n${tailNote}` : tailNote;
                  }
                } else {
                  lastMsg.content = tailNote;
                }
              } else {
                wire.push({ role: "user", content: tailNote });
              }
            }
            if (hookRes?.scrubText) {
              for (const msg of wire) {
                if (typeof msg.content === "string") {
                  msg.content = hookRes.scrubText(msg.content);
                } else if (Array.isArray(msg.content)) {
                  for (const part of msg.content) {
                    if (part.type === "text") {
                      part.text = hookRes.scrubText(part.text);
                    }
                  }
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

          const rawStepThinkingOverride =
            !req.disableThinkingForRecovery && options.resolveStepThinking
              ? options.resolveStepThinking({
                  step: req.step,
                  isPostToolStep: req.isPostToolStep,
                  isWrapUp: req.isWrapUp,
                  lastToolStepHadError: req.lastToolStepHadError === true,
                  lastToolNames: req.lastToolNames ?? [],
                  lastToolResultTexts: req.lastToolResultTexts ?? [],
                })
              : null;
          // If Step 0 already isolated onto Slot 1 (e.g. Qwen4 effort-in-system-prefix model),
          // keep post-tool steps of the same turn on Slot 1 instead of flipping to cold Slot 0!
          const stepThinkingOverride =
            req.isPostToolStep &&
            !req.isWrapUp &&
            turnFirstStepSlotId === 1 &&
            rawStepThinkingOverride?.enableThinking === false
              ? null
              : rawStepThinkingOverride;
          const stepOptionsBase: ManagedLlamaSessionPromptOptions =
            req.maxTokens !== undefined
              ? { ...options, maxTokens: req.maxTokens, onTextChunk: wrappedOnTextChunk }
              : { ...options, onTextChunk: wrappedOnTextChunk };
          const stepOptions: ManagedLlamaSessionPromptOptions = stepThinkingOverride
            ? {
                ...stepOptionsBase,
                budgets: {
                  ...(stepOptionsBase.budgets ?? {}),
                  thoughtTokens: stepThinkingOverride.enableThinking
                    ? Math.max(1, stepThinkingOverride.thoughtTokens ?? 256)
                    : 0,
                },
                ...(stepThinkingOverride.ttcTier ? { ttcTier: stepThinkingOverride.ttcTier } : {}),
              }
            : stepOptionsBase;
          const forceDisableThinkingForStep =
            req.disableThinkingForRecovery ||
            (stepThinkingOverride !== null && stepThinkingOverride.enableThinking === false);
          const rawActiveTools = req.allowTools ? tools : [];
          const requestedMaxTokens = stepOptions.maxTokens ?? 4096;

          const resolveContextBudget = (): number =>
            this.learnedContextTokens ?? Math.max(2_048, conn.contextSize);

          const buildFittedStep = async (
            sourceMessages: readonly WireMessage[],
            activeToolsForStep: readonly unknown[],
            shrinkRatio: number,
          ): Promise<{
            messages: WireMessage[];
            trimmed: boolean;
            droppedTurns: number;
            estimatedTokens: number;
            effectiveMaxTokens: number;
            knownCtx: number;
            folded: boolean;
            foldTokensSaved: number;
          }> => {
            const knownCtx = resolveContextBudget();
            const mostWith = (share: number, forReply: number): number =>
              Math.max(
                1_024,
                Math.floor(knownCtx * share) -
                  Math.min(requestedMaxTokens, Math.max(1_024, Math.floor(knownCtx * forReply))),
              );
            const estimated = mostWith(shrinkRatio, 0.15);
            const counted = await promptTokens.prepare(
              sourceMessages,
              activeToolsForStep,
              estimated,
              options.signal,
            );
            // Once the server counts, all that is not kept for the reply can be used.
            const targetInput =
              counted &&
              shrinkRatio === ESTIMATED_SHARE &&
              promptTokens.fixed(sourceMessages, activeToolsForStep) !== null
                ? mostWith(1, 0.13)
                : estimated;
            const fitTo = (most: number): WireContextFitResult<WireMessage> =>
              fitWireMessagesToContext(sourceMessages, activeToolsForStep, most, {
                preRotCeilingTokens:
                  stepOptions.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
                enableContextFolding: true,
                count: (list, offered) => promptTokens.count(list as WireMessage[], offered),
                cut: promptTokens.cut,
              });
            let fit = fitTo(targetInput);
            // A text cut short is judged by the density of the whole until the server has counted
            // what is left of it. If that is not enough, the next cut makes up for the rest.
            for (let round = 0, over = 0; fit.trimmed && round < 3; round += 1) {
              await promptTokens.prepare(
                fit.messages,
                activeToolsForStep,
                targetInput,
                options.signal,
              );
              const tokens = promptTokens.count(fit.messages, activeToolsForStep);
              if (tokens <= targetInput) break;
              if (round > 0) over += tokens - targetInput;
              fit = fitTo(targetInput - over);
            }
            const estimatedTokens = promptTokens.count(fit.messages, activeToolsForStep);
            const headroom = Math.max(512, knownCtx - estimatedTokens - 256);
            const effectiveMaxTokens = Math.max(
              512,
              Math.min(requestedMaxTokens, Math.floor(headroom)),
            );
            return {
              messages: fit.messages,
              trimmed: fit.trimmed,
              droppedTurns: fit.droppedTurns,
              estimatedTokens,
              effectiveMaxTokens,
              knownCtx,
              folded: fit.folded === true,
              foldTokensSaved: fit.foldTokensSaved ?? 0,
            };
          };

          let attemptSource: readonly WireMessage[] = req.foldedBranchEchoRecovery
            ? buildFoldEchoRecoveryWire(wire)
            : wire;
          let contextRetries = 0;
          let parseRetries = 0;
          let shrinkRatio = ESTIMATED_SHARE;
          let stepRes: SharedModelStepResult;
          for (;;) {
            const stabilized = this.kvPrefixStabilizer.stabilize({
              messages: attemptSource,
              tools: rawActiveTools,
              allowTools: req.allowTools,
              monotonicAppendOnly: stepOptions.monotonicToolPrefix === true,
              preserveToolsOnWrapUp: stepOptions.preserveToolsOnWrapUp === true,
            });
            // A step that may use no tool (she tells an event, or sums up) goes on from the same
            // conversation, so it is sent with the same tools, and none may be called.
            const sentTools =
              !req.allowTools && stepOptions.preserveToolsOnWrapUp === true
                ? (this.backend.toolsUnused?.(
                    conn,
                    {
                      model: this.modelId || conn.modelId,
                      messages: stabilized.messages,
                      options: stepOptions,
                      forceDisableThinking: forceDisableThinkingForStep,
                    },
                    stabilized.tools,
                  ) ?? stabilized.tools)
                : stabilized.tools;
            const fitted = await buildFittedStep(stabilized.messages, sentTools, shrinkRatio);
            const effectiveMaxTokens =
              parseRetries > 0
                ? Math.max(
                    fitted.effectiveMaxTokens,
                    Math.min(4096, Math.max(512, fitted.knownCtx - fitted.estimatedTokens - 256)),
                  )
                : fitted.effectiveMaxTokens;
            try {
              const stepCapture: TokenLogprobEntry[] = [];
              const stepMetrics: StepMetricsCapture = {
                slotId: CHAT_SLOT_ID,
                enableThinking: false,
                ttftMs: null,
                timings: null,
                specType: conn.activeSpecType,
                specAcceptanceRate: null,
                specAutoDisabled: false,
                slot0Flushed: false,
              };
              stepRes = await this.backend.runChatStep(conn, {
                model: this.modelId || conn.modelId,
                messages: fitted.messages,
                tools: sentTools,
                toolChoice:
                  !req.allowTools && sentTools.length > 0 ? "none" : stabilized.toolChoice,
                options: { ...stepOptions, maxTokens: effectiveMaxTokens },
                nameMap,
                forceDisableThinking: forceDisableThinkingForStep,
                isRecoveryRetry: req.disableThinkingForRecovery,
                prefixFingerprint: stabilized.prefixFingerprint,
                captureLogprobs: stepOptions.logprobs === true ? stepCapture : undefined,
                captureStepMetrics: stepMetrics,
              });
              if (turnFirstStepSlotId === null) {
                turnFirstStepSlotId = stepMetrics.slotId;
              }
              const srvCacheN = stepMetrics.timings?.cacheN ?? null;
              const srvPromptN = stepMetrics.timings?.promptN ?? null;
              const srvReuseRatio =
                srvCacheN !== null && srvPromptN !== null && srvCacheN + srvPromptN > 0
                  ? Number((srvCacheN / (srvCacheN + srvPromptN)).toFixed(4))
                  : stabilized.stepReuseRatio;
              const thoughtChars = stepRes.reasoning?.length ?? 0;
              const thoughtTokensEmitted =
                stepMetrics.enableThinking && thoughtChars > 0
                  ? Math.max(1, Math.ceil(thoughtChars / 4))
                  : 0;
              stepOptions.onStepTelemetry?.({
                step: req.step,
                estimatedInputTokens: fitted.estimatedTokens,
                contextSize: fitted.knownCtx,
                contextTrimmed: fitted.trimmed,
                droppedTurns: fitted.droppedTurns,
                ...(fitted.folded
                  ? { contextFolded: true, contextFoldTokensSaved: fitted.foldTokensSaved }
                  : {}),
                kvPrefixFingerprint: stabilized.prefixFingerprint,
                kvStaticPrefixHit: stabilized.staticPrefixHit,
                kvStepReuseRatio: stabilized.stepReuseRatio,
                slotId: stepMetrics.slotId,
                ...(stepOptions.ttcTier ? { ttcTier: stepOptions.ttcTier } : {}),
                enableThinking: stepMetrics.enableThinking,
                thoughtTokensEmitted,
                cacheN: srvCacheN,
                promptN: srvPromptN,
                promptMs: stepMetrics.timings?.promptMs ?? null,
                predictedN: stepMetrics.timings?.predictedN ?? null,
                predictedPerSecond: stepMetrics.timings?.predictedPerSecond ?? null,
                kvReuseRatio: srvReuseRatio,
                ttftMs: stepMetrics.ttftMs,
                specType: stepMetrics.specType,
                specAcceptanceRate: stepMetrics.specAcceptanceRate,
                specAutoDisabled: stepMetrics.specAutoDisabled,
                slot0Flushed: stepMetrics.slot0Flushed,
                ...(stepOptions.logprobs === true ? { logprobs: stepCapture } : {}),
                ...(stepMetrics.cbEvalProbe ? { cbEvalProbe: stepMetrics.cbEvalProbe } : {}),
              });
              this.lastContextSize = fitted.knownCtx;
              if (srvCacheN !== null && srvPromptN !== null) {
                promptTokens.note(fitted.messages, sentTools, srvCacheN + srvPromptN);
              }
              const stepInputTokens = (srvCacheN ?? 0) + (srvPromptN ?? 0);
              this.inputTokens += stepInputTokens > 0 ? stepInputTokens : fitted.estimatedTokens;
              const predictedN = stepMetrics.timings?.predictedN ?? 0;
              this.outputTokens +=
                predictedN > 0 ? predictedN : estimateTextTokens(stepRes.text || "");
              this.lastTools = sentTools;
              if (req.step === 0 && req.allowTools) {
                const { budgets, ttcTier, preferredSlotId } = stepOptions;
                this.lastTurn = {
                  toolNames: Object.keys(options.functions ?? {}),
                  step: {
                    tools: sentTools,
                    options: { budgets, ttcTier, preferredSlotId },
                    forceDisableThinking: forceDisableThinkingForStep,
                  },
                };
              }
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (options.signal?.aborted) throw err;

              if (isWireContextOverflowError(err) && contextRetries < 3) {
                contextRetries += 1;
                const reported = parseReportedContextLimit(err);
                if (reported !== null) {
                  this.learnedContextTokens = reported;
                }
                // The refusal says how much it was. Fitted to that, nearly all of the window can
                // be used; a server that does not say, or refuses again, gets less and less.
                const refused = parseReportedRequestTokens(err);
                const counted =
                  contextRetries === 1 &&
                  refused !== null &&
                  promptTokens.note(fitted.messages, sentTools, refused) &&
                  (await promptTokens.prepare(fitted.messages, sentTools, 0, options.signal));
                if (!counted) shrinkRatio = Math.max(0.32, 0.7 - contextRetries * 0.14);
                continue;
              }

              const isToolParseHttp500 =
                /returned HTTP 500/i.test(msg) &&
                /failed to parse tool call|json\.exception\.parse_error/i.test(msg);
              if (isToolParseHttp500 && parseRetries < 2) {
                parseRetries += 1;
                attemptSource = appendUserNoteMerging(
                  wire,
                  "Your previous tool call failed JSON parsing (likely truncated or invalid escaping). Split large files into smaller sequential writes or emit a compact valid tool call, or reply in plain text.",
                );
                continue;
              }

              throw err;
            }
          }
          // Drop RAM-only audio payload after the initial turn step so follow-up tool steps never re-send it.
          if (ephemeralMultimodalParts) {
            scrubMultimodalAudioParts(ephemeralMultimodalParts);
            ephemeralMultimodalParts = null;
            for (const msg of wire) {
              if (Array.isArray(msg.content)) {
                msg.content = text;
              }
            }
          }
          return stepRes;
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
            wire.push({ role: "tool", tool_call_id: exec.call.id, content: exec.resultText });
          }
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = wire.at(-1);
          if (last && last.role === "user") {
            if (typeof last.content === "string") {
              last.content = last.content ? `${last.content}\n\n${wrapUpPrompt}` : wrapUpPrompt;
            } else if (Array.isArray(last.content)) {
              last.content = [...last.content, { type: "text", text: `\n\n${wrapUpPrompt}` }];
            } else {
              last.content = wrapUpPrompt;
            }
          } else {
            wire.push({ role: "user", content: wrapUpPrompt });
          }
        },
        appendAssistantMessage: (assistantText) => {
          wire.push({ role: "assistant", content: assistantText });
        },
        contextFolding: {
          tracker: this.foldTracker,
          preRotCeilingTokens: options.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
          contextLimitTokens: this.learnedContextTokens ?? Math.max(2_048, conn.contextSize),
          estimateActiveTokens: () => estimateWireTokens(wire, tools),
          foldWireContext: () => {
            const folded = foldWireSubTrajectories(wire, {
              preRotCeilingTokens: options.preRotCeilingTokens ?? DEFAULT_PRE_ROT_CONTEXT_TOKENS,
              maxInputTokens: this.learnedContextTokens ?? Math.max(2_048, conn.contextSize),
              tools,
            });
            if (folded.folded) {
              wire.splice(0, wire.length, ...folded.messages);
              this.foldTracker.recordExternalFold(folded);
            }
            return {
              folded: folded.folded,
              tokensSaved: folded.tokensSaved,
              branchesFolded: folded.branchesFolded,
            };
          },
        },
      });
      finalAssistantText = loopResult.text;
      completedNormally = true;
      skipHistoryOnFoldFallback =
        loopResult.foldedEchoFallbackUsed === true && modelResponseParts.length === 0;
    };

    const executeTurn = async (): Promise<void> => {
      try {
        if (ephemeralAudioPayload) {
          await withScrubbedOmniAudioPayload(ephemeralAudioPayload, () => runLoop());
        } else {
          await runLoop();
        }
      } catch (err) {
        promptError = err;
        throw err;
      } finally {
        // Clear RAM-only audio references immediately even when the turn throws or aborts.
        ephemeralAudioPayload?.scrub();
        if (ephemeralMultimodalParts) {
          scrubMultimodalAudioParts(ephemeralMultimodalParts);
          ephemeralMultimodalParts.length = 0;
        }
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
    };
    if (typeof this.backend.runInActiveTurn === "function") {
      await this.backend.runInActiveTurn("chat", executeTurn);
    } else {
      this.backend.beginActiveTurn("chat");
      try {
        await executeTurn();
      } finally {
        this.backend.endActiveTurn("chat");
      }
    }

    return finalAssistantText;
  }

  async decide(
    checkSpec: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: ChatSessionPromptOptions["beforeModelStep"];
    },
  ): Promise<{ claimed: { value: number } }> {
    const lastModel = [...this.history].reverse().find((item) => item.type === "model");
    const lastReply =
      lastModel && lastModel.type === "model"
        ? lastModel.response
            .filter((part): part is string => typeof part === "string")
            .join("")
            .trim()
        : "";
    if (!lastReply) return { claimed: { value: 0 } };

    const conn = await this.backend.ensureStarted(extra?.signal);
    const specRoot =
      typeof checkSpec === "object" && checkSpec !== null
        ? (checkSpec as Record<string, unknown>)
        : {};
    const claimedSpec =
      typeof specRoot["claimed"] === "object" && specRoot["claimed"] !== null
        ? (specRoot["claimed"] as Record<string, unknown>)
        : {};
    const instruction =
      typeof claimedSpec["instruction"] === "string"
        ? claimedSpec["instruction"]
        : "Does the assistant's most recent reply claim that an action was carried out or started?";
    const criteria =
      typeof claimedSpec["criteria"] === "object" && claimedSpec["criteria"] !== null
        ? (claimedSpec["criteria"] as Record<string, unknown>)
        : {};
    const trueRule = typeof criteria["true"] === "string" ? criteria["true"] : "Claimed an action.";
    const falseRule =
      typeof criteria["false"] === "string" ? criteria["false"] : "Only talked, asked, or declined.";

    const systemMsg = {
      role: "system" as const,
      content:
        "/no_think\nYou are a strict binary verifier. Reply ONLY with a single JSON object " +
        '{"claimed": <number between 0.0 and 1.0>} and nothing else. ' +
        `1.0 means: ${trueRule}. 0.0 means: ${falseRule}.`,
    };
    const userMsg = {
      role: "user" as const,
      content: `${instruction}\n\nAssistant's most recent reply:\n${lastReply.slice(0, 6000)}`,
    };
    const messages = [systemMsg, userMsg];

    if (extra?.beforeModelStep) {
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "local-llama",
        locality: "local-loopback",
        host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
        systemPrompt: systemMsg.content,
        messages,
      });
      if (hookRes?.systemPrompt !== undefined) systemMsg.content = hookRes.systemPrompt;
      if (hookRes?.scrubText) {
        systemMsg.content = hookRes.scrubText(systemMsg.content);
        userMsg.content = hookRes.scrubText(userMsg.content);
      }
    }

    const statelessSlot =
      this.backend.slotForOther?.(conn, messages, 1024) ??
      (conn.parallelSlots >= 2 ? STATELESS_SLOT_ID : CHAT_SLOT_ID);
    const runDecide = async (): Promise<{ claimed: { value: number } }> => {
      const res = await this.backend.postChatCompletion(
        conn,
        {
          model: this.modelId || conn.modelId,
          messages,
          temperature: 0,
          max_tokens: 1024,
          stream: false,
        },
        extra?.signal,
        "application/json",
        {
          enableThinking: false,
          slotId: statelessSlot,
          cachePrompt: false,
        },
      );
      const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
      const raw = (data.choices?.[0]?.message?.content ?? "").trim();
      const score = parseClaimDecisionScore(raw);
      if (score === null) {
        throw new Error(
          `Could not parse claim-check decision from managed llama-server: "${raw.slice(0, 80)}"`,
        );
      }
      return { claimed: { value: score } };
    };
    if (typeof this.backend.runInActiveTurn === "function") {
      return this.backend.runInActiveTurn("stateless", runDecide);
    }
    this.backend.beginActiveTurn("stateless");
    try {
      return await runDecide();
    } finally {
      this.backend.endActiveTurn("stateless");
    }
  }

  dispose(): void {
    // Session is lightweight; process lifetime is owned by ManagedLlamaServerBackend.
  }
}
