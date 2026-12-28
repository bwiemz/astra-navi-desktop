import { performance } from "node:perf_hooks";
import {
  containsFoldedBranchMarkup,
  isFoldedBranchEcho,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
} from "../contextFolding.ts";
import { StreamingJsonParamGuard } from "../grammarGuard.ts";
import type { SpeculativeAcceptanceTracker } from "../kvCompression.ts";
import { estimateWireTokens } from "../contextFit.ts";
import { readPromptProgress, type StreamDeadline } from "../llamaStreamDeadline.ts";
import { fetchLoopbackWithRetry } from "../openaiBackend.ts";
import {
  containsInlineToolCallMarkup,
  StreamingToolParamGuardError,
  type SharedModelStepResult,
} from "../sharedToolLoop.ts";
import type { Slot0ThinkingFlushGuard } from "../ttcRouter.ts";
import { parseCbEvalResidualTelemetry } from "../whiteBoxProbes.ts";
import { chatSlotOf } from "./chatSlot.ts";
import {
  CHAT_SLOT_ID,
  DEFAULT_LLAMA_REPEAT_LAST_N,
  DEFAULT_LLAMA_REPEAT_PENALTY,
  DEFAULT_REQUEST_TIMEOUT_MS,
  FIRST_PERSON_WORDS,
  type ManagedLlamaChatStepInput,
  type ManagedLlamaServerConfig,
  type ParsedServerStepTimings,
  type PostChatCompletionOptions,
  type RunningConnection,
  type WordLogitBias,
  type StepMetricsCapture,
  type StepThinking,
} from "./types.ts";
import {
  buildThinkingChatTemplateKwargs,
  doesThinkingStepShiftSystemPrefix,
  extractThoughtTokensBudget,
  isAlwaysThinkingTemplateModel,
  isEffortInSystemPrefixModel,
  parseServerStepTimings,
  prependNoThinkRecoveryInstruction,
  redactToken,
  resolvePromptBiasInput,
  StreamingThinkStripper,
  stripThinkingBlocks,
  THINK_REJECTION_RE,
} from "./wireAndThinking.ts";

export interface WordBiasHost {
  readonly fetchImpl: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly tokenBiasCache: Map<string, Record<string, number>>;
  readonly tokenBiasWordCache?: Map<string, number | null>;
  readonly tokenBiasInFlight?: Map<string, Promise<Record<string, number>>>;
}

export interface PostChatCompletionHost {
  readonly fetchImpl: typeof fetch;
  readonly requestTimeoutMs?: number;
  getSupportsChatTemplateKwargs(): boolean;
  setSupportsChatTemplateKwargs(supported: boolean): void;
  getActiveTurns(): number;
  scheduleIdleUnload(): void;
}

export interface ChatStepHost extends PostChatCompletionHost {
  readonly slot0FlushGuard: Slot0ThinkingFlushGuard;
  readonly specAcceptanceTracker: SpeculativeAcceptanceTracker;
  readonly now: () => number;
  getRunningBaseKey(): string | null;
  setSpecAutoDisabledBaseKey(key: string): void;
  currentConfig(): ManagedLlamaServerConfig;
  newStreamDeadline(): StreamDeadline;
  resolveWordLogitBias(
    conn: RunningConnection,
    words: readonly WordLogitBias[],
    signal?: AbortSignal,
  ): Promise<Record<string, number>>;
  postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader?: string,
    requestOpts?: PostChatCompletionOptions,
  ): Promise<Response>;
}

function canonicalWordsCacheKey(words: readonly WordLogitBias[]): string {
  return [...words]
    .map((w) => `${w.text}:${w.logit}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join("\u0001");
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallback: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    const onAbort = (): void => resolve(fallback);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(fallback);
      },
    );
  });
}

/**
 * Translates a list of `{ text, logit }` word biases (e.g. `FIRST_PERSON_WORDS`) into
 * model-specific single-token IDs once per loaded model instance via parallel `POST /tokenize`
 * requests (with per-model word caching and in-flight deduplication so concurrent turns or
 * retries NEVER post redundant `/tokenize` round-trips).
 * Multi-token words are skipped (matching `LocalEngine.wordBias()`) so subword pieces are never distorted.
 */
export async function resolveWordLogitBiasRequest(
  host: WordBiasHost,
  conn: RunningConnection,
  words: readonly WordLogitBias[],
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  if (words.length === 0) return {};
  const modelInstanceKey = `${conn.modelPath || conn.modelId}\0${conn.apiKey}`;
  const wordsKey = canonicalWordsCacheKey(words);
  const cacheKey = `${modelInstanceKey}\0${wordsKey}`;
  const cached = host.tokenBiasCache.get(cacheKey);
  if (cached) return cached;
  if (signal?.aborted) return {};

  const existingInFlight = host.tokenBiasInFlight?.get(cacheKey);
  if (existingInFlight) {
    return awaitWithAbort(existingInFlight, signal, {});
  }

  const run = (async (): Promise<Record<string, number>> => {
    const timeoutSignal = AbortSignal.timeout(
      Math.min(10_000, Math.max(1_000, host.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)),
    );
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      Authorization: `Bearer ${conn.apiKey}`,
    };

    const uniqueTexts: string[] = [];
    const seenTexts = new Set<string>();
    for (const entry of words) {
      if (!seenTexts.has(entry.text)) {
        seenTexts.add(entry.text);
        uniqueTexts.push(entry.text);
      }
    }

    const tokenIdByText = new Map<string, number | null>();
    const toFetch: string[] = [];
    for (const text of uniqueTexts) {
      const wordKey = `${modelInstanceKey}\0${text}`;
      if (host.tokenBiasWordCache?.has(wordKey)) {
        tokenIdByText.set(text, host.tokenBiasWordCache.get(wordKey) ?? null);
      } else {
        toFetch.push(text);
      }
    }

    let endpointUnavailable = false;
    let sawTransportAbort = false;
    if (toFetch.length > 0) {
      const results = await Promise.all(
        toFetch.map(async (text): Promise<{
          text: string;
          tokenId: number | null;
          unavailable: boolean;
          aborted: boolean;
          cacheable: boolean;
        }> => {
          try {
            const res = await fetchLoopbackWithRetry(
              host.fetchImpl,
              `${conn.baseUrl}/tokenize`,
              {
                method: "POST",
                headers,
                body: JSON.stringify({
                  content: text,
                  add_special: false,
                }),
                signal: timeoutSignal,
              },
              { isLoopback: true },
            );
            if (res.status === 404 || res.status === 405 || res.status === 501) {
              return { text, tokenId: null, unavailable: true, aborted: false, cacheable: false };
            }
            if (!res.ok) {
              return { text, tokenId: null, unavailable: false, aborted: false, cacheable: false };
            }
            const data = (await res.json()) as { tokens?: unknown };
            if (
              Array.isArray(data.tokens) &&
              data.tokens.length === 1 &&
              typeof data.tokens[0] === "number" &&
              Number.isInteger(data.tokens[0]) &&
              data.tokens[0] >= 0
            ) {
              return {
                text,
                tokenId: data.tokens[0],
                unavailable: false,
                aborted: false,
                cacheable: true,
              };
            }
            return { text, tokenId: null, unavailable: false, aborted: false, cacheable: true };
          } catch {
            return {
              text,
              tokenId: null,
              unavailable: !timeoutSignal.aborted,
              aborted: timeoutSignal.aborted,
              cacheable: false,
            };
          }
        }),
      );

      for (const item of results) {
        if (item.unavailable) endpointUnavailable = true;
        if (item.aborted) sawTransportAbort = true;
        if (item.cacheable) {
          tokenIdByText.set(item.text, item.tokenId);
          host.tokenBiasWordCache?.set(`${modelInstanceKey}\0${item.text}`, item.tokenId);
        }
      }
    }

    const resolved: Record<string, number> = {};
    if (!endpointUnavailable) {
      for (const entry of words) {
        const tokenId = tokenIdByText.get(entry.text);
        if (typeof tokenId === "number") {
          const tokenKey = String(tokenId);
          const prev = resolved[tokenKey];
          if (prev === undefined || Math.abs(entry.logit) > Math.abs(prev)) {
            resolved[tokenKey] = entry.logit;
          }
        }
      }
    }

    if (!sawTransportAbort || endpointUnavailable) {
      host.tokenBiasCache.set(cacheKey, resolved);
    }
    return resolved;
  })();

  host.tokenBiasInFlight?.set(cacheKey, run);
  run.finally(() => {
    if (host.tokenBiasInFlight?.get(cacheKey) === run) {
      host.tokenBiasInFlight.delete(cacheKey);
    }
  });

  return awaitWithAbort(run, signal, {});
}

/**
 * Sends a `/v1/chat/completions` request authenticated with the random bearer token,
 * pinning `id_slot` / `cache_prompt` for dual-slot isolation, honoring `enableThinking`
 * (with automatic HTTP 400/422 retry fallback), and attaching `logit_bias` strictly when
 * `enableThinking === false` and the model is not an always-thinking template family.
 */
export async function postChatCompletionRequest(
  host: PostChatCompletionHost,
  conn: RunningConnection,
  baseBody: Record<string, unknown>,
  signal?: AbortSignal,
  acceptHeader = "application/json",
  requestOpts?: PostChatCompletionOptions,
): Promise<Response> {
  const timeoutSignal =
    requestOpts?.deadline?.signal ??
    AbortSignal.timeout(Math.max(1_000, host.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: acceptHeader,
    Authorization: `Bearer ${conn.apiKey}`,
  };

  const enableThinking = requestOpts?.enableThinking === true;
  const bodyModel = typeof baseBody["model"] === "string" ? baseBody["model"] : "";
  const modelHint = `${conn.modelId} ${conn.modelPath}${bodyModel ? ` ${bodyModel}` : ""}`;
  const modelEmitsThinking = enableThinking || isAlwaysThinkingTemplateModel(modelHint);
  const thinkingTemplateKwargs = buildThinkingChatTemplateKwargs({
    modelHint,
    enableThinking,
    thoughtTokens: requestOpts?.thoughtTokens,
    ttcTier: requestOpts?.ttcTier,
  });
  const payloadBase: Record<string, unknown> = { ...baseBody };
  if (typeof requestOpts?.slotId === "number" && Number.isInteger(requestOpts.slotId)) {
    payloadBase["id_slot"] = requestOpts.slotId;
  }
  if (typeof requestOpts?.cachePrompt === "boolean") {
    payloadBase["cache_prompt"] = requestOpts.cachePrompt;
  }
  // Hard invariant: NEVER attach first-person `logit_bias` or token-0 prefix `grammar` when
  // the model emits thinking tokens (`enable_thinking === true` or always-thinking templates
  // such as Muse-Glimmer-1.5), because HTTP `logit_bias` applies across internal thought tokens
  // and token-0 GBNF grammar collides with `<think>` and forces empty output.
  if (modelEmitsThinking) {
    delete payloadBase["logit_bias"];
    delete payloadBase["grammar"];
  } else if (requestOpts?.logitBias && Object.keys(requestOpts.logitBias).length > 0) {
    payloadBase["logit_bias"] = requestOpts.logitBias;
  }

  const send = (withThinkingToggle: boolean): Promise<Response> =>
    fetchLoopbackWithRetry(
      host.fetchImpl,
      `${conn.baseUrl}/v1/chat/completions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(
          withThinkingToggle
            ? { ...payloadBase, chat_template_kwargs: thinkingTemplateKwargs }
            : payloadBase,
        ),
        signal: combinedSignal,
      },
      { isLoopback: true },
    );

  const tryThinkingToggle = host.getSupportsChatTemplateKwargs();
  let res = await send(tryThinkingToggle);
  if (tryThinkingToggle && (res.status === 400 || res.status === 422)) {
    const errBody = await res.text().catch(() => "");
    if (THINK_REJECTION_RE.test(errBody) || errBody.trim() === "") {
      host.setSupportsChatTemplateKwargs(false);
      res = await send(false);
    } else {
      throw new Error(
        `Managed llama-server returned HTTP ${res.status}: ${redactToken(errBody, conn.apiKey).slice(0, 180)}`,
      );
    }
  }
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Managed llama-server returned HTTP ${res.status}${errBody ? `: ${redactToken(errBody, conn.apiKey).slice(0, 180)}` : ""}`,
    );
  }
  if (host.getActiveTurns() === 0) {
    host.scheduleIdleUnload();
  }
  return res;
}

/** To be filled in by the step it is given to. */
export function newStepMetrics(conn: RunningConnection): StepMetricsCapture {
  return {
    slotId: CHAT_SLOT_ID,
    enableThinking: false,
    ttftMs: null,
    timings: null,
    specType: conn.activeSpecType,
    specAcceptanceRate: null,
    specAutoDisabled: false,
    slot0Flushed: false,
  };
}

function stepThinks(
  conn: RunningConnection,
  step: Pick<ManagedLlamaChatStepInput, "options" | "forceDisableThinking">,
): boolean {
  return (
    step.forceDisableThinking !== true &&
    (extractThoughtTokensBudget(step.options.budgets) ?? 0) > 0 &&
    conn.modelSupportsThinking
  );
}

/** What to send another step with for it to go on from this one. */
export function thinkingOf({
  options,
  forceDisableThinking,
}: Pick<ManagedLlamaChatStepInput, "options" | "forceDisableThinking">): StepThinking {
  const { budgets, ttcTier, preferredSlotId } = options;
  return {
    budgets: forceDisableThinking === true ? { thoughtTokens: 0 } : budgets,
    ttcTier,
    preferredSlotId,
  };
}

/**
 * The slot a step of a conversation goes to: slot 0, except where thinking changes the start of
 * the prompt, which would make every change of it read the whole prompt again.
 */
export function chatStepSlot(
  guard: Slot0ThinkingFlushGuard,
  conn: RunningConnection,
  step: Pick<ManagedLlamaChatStepInput, "model" | "options" | "forceDisableThinking">,
): number {
  const modelHint = `${conn.modelId} ${conn.modelPath}${step.model ? ` ${step.model}` : ""}`;
  const enableThinking = stepThinks(conn, step);
  if (isEffortInSystemPrefixModel(modelHint)) guard.preArmEffortPrefixIsolation();
  if (conn.parallelSlots >= 2) {
    if (step.options.preferredSlotId === 1) return 1;
    const shiftsSystemPrefix = doesThinkingStepShiftSystemPrefix({
      modelHint,
      enableThinking,
      thoughtTokens: extractThoughtTokensBudget(step.options.budgets),
      ttcTier: step.options.ttcTier,
    });
    if (shiftsSystemPrefix && guard.snapshot().policy !== "shared-slot0") return 1;
  }
  return guard.selectSlotForStep(enableThinking, conn.parallelSlots);
}

/**
 * Executes a single streaming or JSON chat step on slot 0 (`id_slot: 0`, `cache_prompt: true`),
 * honoring `budgets.thoughtTokens` when the model supports thinking, translating `tokenBias` /
 * `FIRST_PERSON_WORDS` via `POST /tokenize` strictly when `enable_thinking === false`, and
 * stripping `<think>...</think>` + reasoning deltas from user-visible text.
 */
export async function executeManagedLlamaChatStep(
  host: ChatStepHost,
  conn: RunningConnection,
  input: ManagedLlamaChatStepInput,
): Promise<SharedModelStepResult> {
  const requestedThoughtTokens = extractThoughtTokensBudget(input.options.budgets);
  const enableThinking = stepThinks(conn, input);
  const modelHint = `${conn.modelId} ${conn.modelPath}${input.model ? ` ${input.model}` : ""}`;
  const modelEmitsThinking = enableThinking || isAlwaysThinkingTemplateModel(modelHint);
  const noToolAllowed = input.tools.length === 0 || input.toolChoice === "none";
  const stepSlotId = chatStepSlot(host.slot0FlushGuard, conn, input);
  const stepStartedAt = performance.now();
  if (input.captureStepMetrics) {
    input.captureStepMetrics.slotId = stepSlotId;
    input.captureStepMetrics.enableThinking = enableThinking;
    input.captureStepMetrics.specType = conn.activeSpecType;
  }

  const recordStepTimings = (
    timings: ParsedServerStepTimings | null,
    ttftMs: number | null,
  ): void => {
    const slot0Flushed = host.slot0FlushGuard.observeStep({
      slotId: stepSlotId,
      enableThinking,
      cacheN: timings?.cacheN ?? null,
      promptN: timings?.promptN ?? null,
      prefixFingerprint: input.prefixFingerprint ?? null,
    });
    const { cacheN = null, promptN = null, predictedN = null } = timings ?? {};
    chatSlotOf(conn).noteStep({
      slotId: stepSlotId,
      messages: input.messages,
      tools: input.tools,
      tokens:
        cacheN !== null && promptN !== null
          ? cacheN + promptN + (predictedN ?? 0)
          : estimateWireTokens(input.messages, input.tools),
      thinking: thinkingOf(input),
      ahead: input.beforeFirstMessage === true,
    });
    let specAcceptanceRate: number | null = null;
    if (
      timings &&
      typeof timings.draftN === "number" &&
      timings.draftN > 0 &&
      typeof timings.draftNAccepted === "number"
    ) {
      specAcceptanceRate = Number(
        Math.max(0, Math.min(1, timings.draftNAccepted / timings.draftN)).toFixed(4),
      );
      host.specAcceptanceTracker.observe({
        draftN: timings.draftN,
        draftNAccepted: timings.draftNAccepted,
        hasActiveTools: input.tools.length > 0,
        predictedPerSecond: timings.predictedPerSecond,
      });
      const baseKey = host.getRunningBaseKey();
      if (host.specAcceptanceTracker.isDisabled() && baseKey) {
        host.setSpecAutoDisabledBaseKey(baseKey);
      }
    }
    if (input.captureStepMetrics) {
      input.captureStepMetrics.timings = timings;
      input.captureStepMetrics.ttftMs = ttftMs;
      input.captureStepMetrics.specAcceptanceRate = specAcceptanceRate;
      input.captureStepMetrics.specAutoDisabled = host.specAcceptanceTracker.isDisabled();
      input.captureStepMetrics.slot0Flushed = slot0Flushed;
    }
  };

  let logitBias: Record<string, number> | null = null;
  if (!modelEmitsThinking) {
    const parsedBias = resolvePromptBiasInput(input.options.tokenBias);
    if (parsedBias.directMap) {
      logitBias = parsedBias.directMap;
    } else if (parsedBias.words && parsedBias.words.length > 0) {
      logitBias = await host.resolveWordLogitBias(conn, parsedBias.words, input.options.signal);
    } else {
      const cfgBias = host.currentConfig().firstPersonBias;
      if (cfgBias === true) {
        logitBias = await host.resolveWordLogitBias(
          conn,
          FIRST_PERSON_WORDS,
          input.options.signal,
        );
      } else if (Array.isArray(cfgBias) && cfgBias.length > 0) {
        logitBias = await host.resolveWordLogitBias(conn, cfgBias, input.options.signal);
      }
    }
  }

  // Preserve slot-0 KV cache prefix when server honors `chat_template_kwargs: { enable_thinking: false }`;
  // fall back to in-prompt `/no_think` instruction only when the server rejected `chat_template_kwargs`.
  const effectiveMessages =
    input.isRecoveryRetry === true && !host.getSupportsChatTemplateKwargs()
      ? prependNoThinkRecoveryInstruction(input.messages)
      : input.messages;

  // Real CUDA `llama-server` rejects `stream: true` combined with `logprobs: true` + `tools`
  // (HTTP 400: "logprobs is not supported with tools + stream"). Switch to non-streaming JSON
  // for that exact combination; all other turns remain SSE-streaming.
  const useStream = !(input.options.logprobs === true && input.tools.length > 0);
  const bodyPayload: Record<string, unknown> = {
    model: input.model,
    messages: effectiveMessages,
    temperature: input.options.temperature ?? 0.7,
    max_tokens: input.options.maxTokens ?? 4096,
    // Omit `repeat_penalty` and `repeat_last_n` when penalty is neutral (`1.0`): sending
    // `repeat_last_n: 64` keeps llama-server's penalty sampler stage active on every token and
    // slows speculative decode by 12–33% on Qwen4-35B / Muse-Glimmer-1.5 (RTX PRO 4500 probe).
    ...(DEFAULT_LLAMA_REPEAT_PENALTY !== 1.0
      ? {
          repeat_penalty: DEFAULT_LLAMA_REPEAT_PENALTY,
          repeat_last_n: DEFAULT_LLAMA_REPEAT_LAST_N,
        }
      : {}),
    stream: useStream,
    // A `prompt_progress` chunk per batch read: what the step's limit follows (see
    // `llamaStreamDeadline.ts`). A server without it sends none, and the flat limits apply.
    ...(useStream ? { return_progress: true } : {}),
  };
  if (input.options.topP !== undefined) bodyPayload["top_p"] = input.options.topP;
  if (input.options.topK !== undefined) bodyPayload["top_k"] = input.options.topK;
  if (input.options.seed !== undefined) bodyPayload["seed"] = input.options.seed;
  if (input.options.logprobs === true) {
    bodyPayload["logprobs"] = true;
    const topN = Math.max(1, Math.min(20, Math.trunc(input.options.topLogprobs ?? 10)));
    bodyPayload["top_logprobs"] = topN;
  }
  if (input.tools.length > 0) {
    bodyPayload["tools"] = input.tools;
    if (input.toolChoice === "none") {
      bodyPayload["tool_choice"] = "none";
    } else if (input.options.maxParallelFunctionCalls === 1) {
      bodyPayload["parallel_tool_calls"] = false;
    }
  }
  // The server takes a grammar beside tools only when none of them may be called.
  if (
    noToolAllowed &&
    !modelEmitsThinking &&
    typeof input.options.grammar === "string" &&
    input.options.grammar.trim().length > 0
  ) {
    bodyPayload["grammar"] = input.options.grammar;
  }

  const deadline = host.newStreamDeadline();
  const stepAbortController = new AbortController();
  const onParentAbort = (): void => stepAbortController.abort(input.options.signal?.reason);
  if (input.options.signal?.aborted) {
    stepAbortController.abort(input.options.signal.reason);
  } else if (input.options.signal) {
    input.options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const cleanupStepSignal = (): void => {
    input.options.signal?.removeEventListener("abort", onParentAbort);
  };
  let actualStream = useStream;
  let res: Response;
  try {
    res = await host.postChatCompletion(
      conn,
      bodyPayload,
      stepAbortController.signal,
      useStream ? "text/event-stream" : "application/json",
      {
        enableThinking,
        thoughtTokens: requestedThoughtTokens,
        ttcTier: input.options.ttcTier,
        slotId: stepSlotId,
        cachePrompt: true,
        logitBias,
        deadline,
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const canFallbackWithoutLogprobs =
      input.options.logprobs === true &&
      !input.options.signal?.aborted &&
      !deadline.signal.aborted &&
      /HTTP (?:400|422)\b/i.test(msg) &&
      /\blogprobs?\b|top_logprobs/i.test(msg);
    const canFallbackWithoutGrammar =
      typeof bodyPayload["grammar"] === "string" &&
      !input.options.signal?.aborted &&
      !deadline.signal.aborted &&
      /HTTP (?:400|422)\b/i.test(msg) &&
      /\bgrammar\b|gbnf|parse/i.test(msg);
    if (!canFallbackWithoutLogprobs && !canFallbackWithoutGrammar) {
      deadline.dispose();
      cleanupStepSignal();
      throw err;
    }
    // Graceful fallback if a server build rejects `logprobs` or `grammar`: drop the rejected
    // field(s) and retry cleanly so the turn always completes.
    const fallbackPayload: Record<string, unknown> = {
      ...bodyPayload,
      ...(canFallbackWithoutLogprobs ? { stream: true, return_progress: true } : {}),
    };
    if (canFallbackWithoutLogprobs) {
      delete fallbackPayload["logprobs"];
      delete fallbackPayload["top_logprobs"];
      actualStream = true;
    }
    if (canFallbackWithoutGrammar) {
      delete fallbackPayload["grammar"];
    }
    try {
      res = await host.postChatCompletion(
        conn,
        fallbackPayload,
        stepAbortController.signal,
        actualStream ? "text/event-stream" : "application/json",
        {
          enableThinking,
          thoughtTokens: requestedThoughtTokens,
          ttcTier: input.options.ttcTier,
          slotId: stepSlotId,
          cachePrompt: true,
          logitBias,
          deadline,
        },
      );
    } catch (retryErr) {
      deadline.dispose();
      cleanupStepSignal();
      throw retryErr;
    }
  }
  deadline.responded();
  const contentType = res.headers.get("content-type") ?? "";
  if (!actualStream || !res.body || contentType.includes("application/json")) {
    const data = (await res
      .json()
      .finally(() => {
        deadline.dispose();
        cleanupStepSignal();
      })) as Record<string, unknown> & {
      error?: unknown;
      choices?: {
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
        };
        logprobs?: {
          content?: {
            token?: string;
            logprob?: number;
            top_logprobs?: { token?: string; logprob?: number }[];
          }[];
        };
      }[];
    };
    if (data.error !== undefined && data.error !== null) {
      const errDetail =
        typeof data.error === "string"
          ? data.error
          : typeof (data.error as { message?: unknown }).message === "string"
            ? String((data.error as { message: string }).message)
            : JSON.stringify(data.error).slice(0, 200);
      throw new Error(`llama-server error: ${errDetail}`);
    }
    const parsedTimings = parseServerStepTimings(data);
    const nonStreamTtftMs =
      parsedTimings?.promptMs != null
        ? Math.round(parsedTimings.promptMs)
        : Math.round(performance.now() - stepStartedAt);
    recordStepTimings(parsedTimings, nonStreamTtftMs);
    if (input.captureStepMetrics && "astra_cb_eval_probe" in (data as Record<string, unknown>)) {
      const parsedCbEval = parseCbEvalResidualTelemetry(
        (data as Record<string, unknown>)["astra_cb_eval_probe"],
      );
      if (parsedCbEval) {
        input.captureStepMetrics.cbEvalProbe = parsedCbEval;
      }
    }
    if (input.captureLogprobs && Array.isArray(data.choices?.[0]?.logprobs?.content)) {
      for (const item of data.choices[0].logprobs.content) {
        if (typeof item.token === "string" && typeof item.logprob === "number") {
          input.captureLogprobs.push({
            token: item.token,
            logprob: item.logprob,
            ...(Array.isArray(item.top_logprobs)
              ? {
                  topLogprobs: item.top_logprobs.filter(
                    (t): t is { token: string; logprob: number } =>
                      typeof t === "object" &&
                      t !== null &&
                      typeof t.token === "string" &&
                      typeof t.logprob === "number",
                  ),
                }
              : {}),
          });
        }
      }
    }
    const msg = data.choices?.[0]?.message;
    const rawContent = typeof msg?.content === "string" ? msg.content : "";
    const reasoning =
      typeof msg?.reasoning_content === "string"
        ? msg.reasoning_content
        : typeof msg?.reasoning === "string"
          ? msg.reasoning
          : "";
    const unthinkText = stripThinkingBlocks(rawContent);
    const hadFoldedBranchEcho =
      containsFoldedBranchMarkup(unthinkText) || isFoldedBranchEcho(unthinkText);
    const text = hadFoldedBranchEcho ? stripFoldedBranchMarkup(unthinkText) : unthinkText;
    const calls = Array.isArray(msg?.tool_calls)
      ? msg.tool_calls
          .filter((c) => typeof c.function?.name === "string" && c.function.name.length > 0)
          .map((c, idx) => ({
            id: c.id || `call_${idx}`,
            wireName: c.function?.name ?? "",
            argumentsJson: c.function?.arguments ?? "{}",
          }))
      : [];
    const nonStreamFinishReason =
      typeof data.choices?.[0]?.finish_reason === "string" ? data.choices[0].finish_reason : null;
    const attemptedToolWithoutTools =
      noToolAllowed &&
      (calls.length > 0 ||
        nonStreamFinishReason === "tool_calls" ||
        containsInlineToolCallMarkup(text));
    if (text) input.options.onTextChunk?.(text);
    return {
      text,
      reasoning,
      hadThinking: reasoning.trim().length > 0 || rawContent.toLowerCase().includes("<think>"),
      ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
      ...(attemptedToolWithoutTools ? { attemptedToolWithoutTools: true } : {}),
      toolCalls: calls,
      textAlreadyStreamed: true,
      finishReason: nonStreamFinishReason,
      truncatedByLength: nonStreamFinishReason === "length",
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const thinkStripper = new StreamingThinkStripper();
  const foldStripper = new StreamingFoldBranchStripper();
  const stepParamGuard = new StreamingJsonParamGuard();
  let trippedGuardError: StreamingToolParamGuardError | null = null;
  let buffer = "";
  let fullText = "";
  let reasoningText = "";
  let inReasoningSegment = false;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  const forwardedParamCalls = new Map<number, string>();
  const streamTimings: { current: ParsedServerStepTimings | null } = { current: null };
  let firstVisibleTokenMs: number | null = null;
  let streamFinishReason: string | null = null;
  let streamErrorMessage: string | null = null;
  let currentEventType = "";
  /** When this step's reading began, for a server whose progress reports carry no time. */
  let readStartedAt: number | null = null;

  const handleLine = (line: string): void => {
    if (trippedGuardError || streamErrorMessage !== null) return;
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
    const chunkError = chunk["error"];
    if (currentEventType === "error" || (chunkError !== undefined && chunkError !== null)) {
      const errSource = chunkError ?? chunk;
      streamErrorMessage =
        typeof errSource === "string"
          ? errSource
          : typeof (errSource as { message?: unknown }).message === "string"
            ? String((errSource as { message: string }).message)
            : JSON.stringify(errSource).slice(0, 200);
      return;
    }
    if (chunk["timings"] || chunk["usage"]) {
      streamTimings.current = parseServerStepTimings(chunk, streamTimings.current);
    }
    if (input.captureStepMetrics && chunk["astra_cb_eval_probe"] !== undefined) {
      const parsedCbEval = parseCbEvalResidualTelemetry(chunk["astra_cb_eval_probe"]);
      if (parsedCbEval) {
        input.captureStepMetrics.cbEvalProbe = parsedCbEval;
      }
    }
    const progress = readPromptProgress(chunk["prompt_progress"], readStartedAt, host.now());
    if (progress !== null) {
      readStartedAt ??= host.now() - progress.elapsedMs;
      deadline.promptProgress(progress);
      input.options.onPromptProgress?.(progress);
      return;
    }
    deadline.token();
    const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    if (typeof first?.["finish_reason"] === "string" && first["finish_reason"].length > 0) {
      streamFinishReason = first["finish_reason"];
    }
    if (input.captureLogprobs) {
      const lpObj = first?.["logprobs"] as { content?: unknown } | undefined;
      if (Array.isArray(lpObj?.content)) {
        for (const item of lpObj.content) {
          if (typeof item === "object" && item !== null) {
            const rec = item as {
              token?: unknown;
              logprob?: unknown;
              top_logprobs?: unknown;
            };
            if (typeof rec.token === "string" && typeof rec.logprob === "number") {
              const topRaw = Array.isArray(rec.top_logprobs) ? rec.top_logprobs : [];
              const topLogprobs = topRaw.filter(
                (t): t is { token: string; logprob: number } =>
                  typeof t === "object" &&
                  t !== null &&
                  typeof (t as { token?: unknown }).token === "string" &&
                  typeof (t as { logprob?: unknown }).logprob === "number",
              );
              input.captureLogprobs.push({
                token: rec.token,
                logprob: rec.logprob,
                ...(topLogprobs.length > 0 ? { topLogprobs } : {}),
              });
            }
          }
        }
      }
    }
    const delta = first?.["delta"] as Record<string, unknown> | undefined;
    if (!delta) return;

    const reasoningDelta =
      typeof delta["reasoning_content"] === "string"
        ? delta["reasoning_content"]
        : typeof delta["reasoning"] === "string"
          ? delta["reasoning"]
          : "";
    if (reasoningDelta.length > 0) {
      reasoningText += reasoningDelta;
      inReasoningSegment = true;
      input.options.onResponseChunk?.({ type: "segment", segmentType: "thought" });
    }

    if (typeof delta["content"] === "string" && delta["content"].length > 0) {
      if (inReasoningSegment) {
        inReasoningSegment = false;
        input.options.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
      const unthink = thinkStripper.push(delta["content"]);
      const cleanDelta = unthink ? foldStripper.push(unthink) : "";
      if (cleanDelta) {
        if (firstVisibleTokenMs === null) {
          firstVisibleTokenMs = Math.round(performance.now() - stepStartedAt);
        }
        fullText += cleanDelta;
        input.options.onTextChunk?.(cleanDelta);
      }
    }

    const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
    if (deltaTools.length > 0 && firstVisibleTokenMs === null) {
      firstVisibleTokenMs = Math.round(performance.now() - stepStartedAt);
    }
    for (const item of deltaTools) {
      if (trippedGuardError) break;
      const entry = item as {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      };
      const idx = typeof entry.index === "number" ? entry.index : 0;
      const acc = toolAcc.get(idx) ?? {
        id: entry.id ?? `call_${idx}`,
        name: "",
        args: "",
      };
      if (entry.id) acc.id = entry.id;
      if (entry.function?.name) acc.name += entry.function.name;
      if (entry.function?.arguments) {
        acc.args += entry.function.arguments;
        toolAcc.set(idx, acc);
        const realName = input.nameMap.wireToReal.get(acc.name) ?? acc.name;
        const guardCheck = stepParamGuard.pushChunk({
          callIndex: idx,
          functionName: realName || "tool",
          paramsChunk: entry.function.arguments,
          done: false,
        });
        if (!guardCheck.ok) {
          trippedGuardError = new StreamingToolParamGuardError(guardCheck.reason, {
            functionName: realName || "tool",
            wireName: acc.name || realName || "tool",
            kind: guardCheck.kind,
            maxBytes: stepParamGuard.maxParamBytes,
          });
          stepAbortController.abort(trippedGuardError);
          break;
        }
        forwardedParamCalls.set(idx, realName);
        input.options.onFunctionCallParamsChunk?.({
          callIndex: idx,
          functionName: realName,
          paramsChunk: entry.function.arguments,
          done: false,
        });
      } else {
        toolAcc.set(idx, acc);
      }
    }
  };

  try {
    while (true) {
      if (trippedGuardError || streamErrorMessage !== null) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1 && !trippedGuardError && streamErrorMessage === null) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
      if (trippedGuardError || streamErrorMessage !== null) break;
    }
    if (!trippedGuardError && streamErrorMessage === null && buffer.trim()) handleLine(buffer);
    if (inReasoningSegment) {
      inReasoningSegment = false;
      input.options.onResponseChunk?.({
        type: "segment",
        segmentType: "thought",
        segmentEndTime: Date.now(),
      });
    }
    if (!trippedGuardError) {
      const thinkTail = thinkStripper.flush();
      const trailing =
        (thinkTail ? foldStripper.push(thinkTail) : "") + foldStripper.flush();
      if (trailing) {
        fullText += trailing;
        input.options.onTextChunk?.(trailing);
      }
    }
  } catch (readErr) {
    if (trippedGuardError && !input.options.signal?.aborted) {
      throw trippedGuardError;
    }
    throw readErr;
  } finally {
    if (trippedGuardError || streamErrorMessage !== null) {
      await reader.cancel().catch(() => undefined);
    }
    // Always close every forwarded tool-param stream (`done: true`) — including on guard trip
    // or read error — so outer turn-scoped `StreamingJsonParamGuard`s (e.g. in `Brain`) reset
    // cleanly before the next recovered tool step on `callIndex: 0`.
    for (const [idx, fnName] of forwardedParamCalls.entries()) {
      input.options.onFunctionCallParamsChunk?.({
        callIndex: idx,
        functionName: fnName,
        paramsChunk: "",
        done: true,
      });
    }
    deadline.dispose();
    reader.releaseLock();
    cleanupStepSignal();
  }

  if (trippedGuardError && !input.options.signal?.aborted) {
    throw trippedGuardError;
  }

  const toolCalls = [...toolAcc.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, entry]) => entry.name.length > 0)
    .map(([, entry]) => ({
      id: entry.id,
      wireName: entry.name,
      argumentsJson: entry.args || "{}",
    }));

  recordStepTimings(
    streamTimings.current,
    firstVisibleTokenMs ??
      (streamTimings.current?.promptMs != null
        ? Math.round(streamTimings.current.promptMs)
        : Math.round(performance.now() - stepStartedAt)),
  );

  const isPhantomToolErrorWithoutTools =
    streamErrorMessage !== null &&
    noToolAllowed &&
    /tool.?call|function|json\.exception/i.test(streamErrorMessage);
  if (streamErrorMessage !== null && !isPhantomToolErrorWithoutTools) {
    throw new Error(`llama-server stream error: ${streamErrorMessage}`);
  }

  const attemptedToolWithoutTools =
    noToolAllowed &&
    (toolCalls.length > 0 ||
      streamFinishReason === "tool_calls" ||
      isPhantomToolErrorWithoutTools ||
      containsInlineToolCallMarkup(fullText));

  return {
    text: fullText.trimStart(),
    reasoning: reasoningText,
    hadThinking: reasoningText.trim().length > 0 || thinkStripper.hadThinkBlocks,
    ...(foldStripper.hadFoldedBranch ? { hadFoldedBranchEcho: true } : {}),
    ...(attemptedToolWithoutTools ? { attemptedToolWithoutTools: true } : {}),
    toolCalls,
    textAlreadyStreamed: true,
    finishReason: streamFinishReason,
    truncatedByLength: streamFinishReason === "length",
  };
}
