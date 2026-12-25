import type {
  ChatHistoryItem,
  ChatModelResponse,
  ChatSessionModelFunctions,
} from "node-llama-cpp";
import {
  estimateWireTokens,
  fitWireMessagesToContext,
  isWireContextOverflowError,
  parseReportedContextLimit,
} from "./contextFit.ts";
import {
  ContextFoldTracker,
  DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  foldWireSubTrajectories,
  type ContextFoldStats,
} from "./contextFolding.ts";
import { SessionKvPrefixStabilizer, type KvPrefixMetrics } from "./kvPrefix.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import {
  DEFAULT_MAX_TOOL_STEPS,
  runSharedToolLoop,
  type SharedModelStepResult,
} from "./sharedToolLoop.ts";
import {
  buildThinkingChatTemplateKwargs,
  THINKING_KWARGS_REJECTION_RE,
} from "./thinkingTemplateControl.ts";
import {
  OPENAI_SERVER_PRESETS,
  type InferenceProvider,
  type OpenAiServerPreset,
} from "../shared/openaiPresets.ts";
import {
  classifyInferenceEndpoint,
  DEFAULT_PROVIDER_URLS,
  describeInferenceLocality,
  isLoopbackUrlString,
  LOOPBACK_RETRY_DELAYS_MS,
  NON_RETRYABLE_FETCH_CODES,
  offMachineConsentKey,
  TRANSIENT_LOOPBACK_MSG_RE,
  TRANSIENT_LOOPBACK_SOCKET_CODES,
  waitLoopbackRetryDelay,
  withConnectionCloseHeader,
} from "./openaiBackend/locality.ts";
import { readOpenAiStepResponse } from "./openaiBackend/streamStep.ts";
import {
  appendUserMessageMergingAdjacent,
  approxTokens,
  buildFoldedEchoRecoveryMessages,
  buildNoThinkRecoveryMessages,
  openAiModelSupportsTemperature,
  parseClaimDecisionScore,
  StreamingThinkStripper,
  stripThinkingBlocks,
  usesOpenAiMaxCompletionTokens,
} from "./openaiBackend/thinkingAndMessages.ts";
import {
  buildOpenAiToolNameMap,
  convertFunctionsToOpenAiTools,
  historyToWireMessages,
  sanitizeOpenAiToolName,
  scrubJsonValueStrings,
  scrubSerializedJsonArguments,
} from "./openaiBackend/toolMapping.ts";
import type {
  BeforeModelStepContext,
  BeforeModelStepHook,
  BeforeModelStepResult,
  ChatSessionLike,
  ChatSessionPromptOptions,
  EffectiveInferenceLocality,
  EffectiveInferenceLocalityInput,
  EndpointCheckResult,
  EndpointLocality,
  InferenceBackendConfig,
  InferenceScope,
  OpenAiProbeResult,
  OpenAiToolNameMap,
  OpenAiToolSpec,
  RepeatedCallRules,
  WireMessage,
} from "./openaiBackend/types.ts";

export {
  buildOpenAiToolNameMap,
  classifyInferenceEndpoint,
  convertFunctionsToOpenAiTools,
  DEFAULT_MAX_TOOL_STEPS,
  describeInferenceLocality,
  offMachineConsentKey,
  OPENAI_SERVER_PRESETS,
  openAiModelSupportsTemperature,
  parseClaimDecisionScore,
  sanitizeOpenAiToolName,
  scrubJsonValueStrings,
  scrubSerializedJsonArguments,
  StreamingThinkStripper,
  stripThinkingBlocks,
  usesOpenAiMaxCompletionTokens,
  type BeforeModelStepContext,
  type BeforeModelStepHook,
  type BeforeModelStepResult,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type EffectiveInferenceLocality,
  type EffectiveInferenceLocalityInput,
  type EndpointCheckResult,
  type EndpointLocality,
  type InferenceBackendConfig,
  type InferenceProvider,
  type InferenceScope,
  type OpenAiProbeResult,
  type OpenAiServerPreset,
  type OpenAiToolNameMap,
  type OpenAiToolSpec,
  type RepeatedCallRules,
};

/**
 * Generalized OpenAI-Compatible Inference Backend (Ollama, LM Studio, llama-server,
 * MLX server, or another workstation on the local network / remote host).
 *
 * Local on-device GGUF remains the default. When this optional backend is enabled,
 * `classifyInferenceEndpoint()` clearly identifies whether traffic stays on loopback
 * (`127.0.0.1`), crosses the private LAN, or leaves for an external internet host so
 * the desktop UI and Settings always display where prompts are sent.
 */

const THINK_REJECTION_RE = THINKING_KWARGS_REJECTION_RE;

/**
 * Classifies pre-response transient loopback HTTP keep-alive socket resets (such as Node/Undici
 * hitting a closed `cpp-httplib` keep-alive connection with `TypeError: fetch failed` /
 * `UND_ERR_SOCKET: other side closed`) before any response headers or body bytes arrive.
 */
export function isTransientLoopbackFetchError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const visited = new Set<unknown>();
  let cur: unknown = error;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object" && !visited.has(cur); depth += 1) {
    visited.add(cur);
    const rec = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    if (name === "AbortError" || name === "TimeoutError") return false;
    const code = typeof rec.code === "string" ? rec.code : "";
    if (code && NON_RETRYABLE_FETCH_CODES.has(code)) return false;
    if (code && TRANSIENT_LOOPBACK_SOCKET_CODES.has(code)) return true;
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (msg && TRANSIENT_LOOPBACK_MSG_RE.test(msg)) return true;
    cur = rec.cause;
  }
  return false;
}

/**
 * Wraps a pre-response `fetch()` call with bounded retry (`<= 2` retries, short backoff, and
 * `Connection: close` on retry to bypass stale pooled keep-alive sockets) strictly for loopback
 * hosts (`127.0.0.1` / `localhost` / `::1`). Never retries non-loopback endpoints, HTTP status
 * errors, aborted signals, or post-header stream failures (so tool side effects are never duplicated).
 */
export async function fetchLoopbackWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  options: { isLoopback?: boolean; delaysMs?: readonly number[] } = {},
): Promise<Response> {
  const allowRetry = options.isLoopback ?? isLoopbackUrlString(url);
  if (!allowRetry) {
    return fetchImpl(url, init);
  }
  const delays = options.delaysMs ?? LOOPBACK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    const attemptInit =
      attempt === 0 ? init : { ...init, headers: withConnectionCloseHeader(init.headers) };
    try {
      return await fetchImpl(url, attemptInit);
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        init.signal?.aborted ||
        !isTransientLoopbackFetchError(error)
      ) {
        throw error;
      }
      await waitLoopbackRetryDelay(delay, init.signal);
      if (init.signal?.aborted) throw error;
    }
  }
}

/**
 * Whether a task binding's own `baseUrl` is where that provider sends. Only an
 * OpenAI-compatible server and a local MLX server can be bound to an address of their own
 * (the OpenAI key goes only to the address it was configured for). Anthropic and Gemini
 * always send to `providers.<p>.baseUrl`, and the built-in model has no address, so the
 * router refuses such a binding address and nothing may describe one as the destination.
 */
export function providerSendsToBindingBaseUrl(provider: string): boolean {
  return provider === "openai" || provider === "mlx";
}

/**
 * Resolves the effective inference locality across `config.inference`, active `ModelRouter`
 * routes, per-task `routing.bindings`, and single-turn `modelOverride`s.
 */
export function describeEffectiveInferenceLocality(
  input: EffectiveInferenceLocalityInput,
): EffectiveInferenceLocality {
  const route =
    input.activeRoute &&
    (input.activeRoute.provider !== "local-llama" || input.inference.provider === "openai-compatible")
      ? input.activeRoute
      : input.binding &&
          (input.binding.provider !== "local-llama" || input.inference.provider === "openai-compatible")
        ? input.binding
        : null;
  if (!route) {
    return describeInferenceLocality(input.inference);
  }
  const provider = route.provider;
  // A binding's own address is described only for a provider that sends there; any other
  // goes to its configured address, as the router sends it.
  const routeBaseUrl =
    route === input.activeRoute || providerSendsToBindingBaseUrl(provider)
      ? route.baseUrl?.trim()
      : undefined;
  const modelLabel = route.modelId?.trim() || provider;
  if (provider === "mlx") {
    const rawUrl = routeBaseUrl || DEFAULT_PROVIDER_URLS.mlx;
    const checked = classifyInferenceEndpoint(rawUrl);
    const host = checked.ok ? checked.host : "127.0.0.1:8080";
    return {
      provider: "mlx",
      scope: "local-loopback",
      host,
      leavesMachine: false,
      label: `${modelLabel} (MLX local · ${host})`,
    };
  }
  if (provider === "local-llama") {
    return describeInferenceLocality({ ...input.inference, provider: "local" });
  }
  const defaultUrl = DEFAULT_PROVIDER_URLS[provider];
  const configuredUrl =
    provider === "openai"
      ? input.providers?.openai?.baseUrl
      : provider === "anthropic"
        ? input.providers?.anthropic?.baseUrl
        : input.providers?.gemini?.baseUrl;
  const effectiveUrl = routeBaseUrl || configuredUrl?.trim() || defaultUrl;
  const checked = classifyInferenceEndpoint(effectiveUrl);
  if (!checked.ok) {
    const fallbackLocality: InferenceScope =
      "locality" in route && typeof (route as { locality?: unknown }).locality === "string"
        ? (route as { locality: InferenceScope }).locality
        : "remote-internet";
    const leaves = fallbackLocality !== "local-gguf" && fallbackLocality !== "local-loopback";
    return {
      provider,
      scope: fallbackLocality,
      host: null,
      leavesMachine: leaves,
      label: `${modelLabel} (${provider})`,
    };
  }
  if (checked.scope === "local-loopback") {
    return {
      provider,
      scope: "local-loopback",
      host: checked.host,
      leavesMachine: false,
      label: `${modelLabel} (Local server · ${checked.host})`,
    };
  }
  if (checked.scope === "private-lan") {
    return {
      provider,
      scope: "private-lan",
      host: checked.host,
      leavesMachine: true,
      label: `${modelLabel} (LAN · ${checked.host})`,
    };
  }
  return {
    provider,
    scope: "remote-internet",
    host: checked.host,
    leavesMachine: true,
    label: `${modelLabel} (External API · ${checked.host})`,
  };
}

function authHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim();
  return trimmed ? { Authorization: `Bearer ${trimmed}` } : {};
}

/** Probes `/models` on an OpenAI-compatible server to verify connectivity and list available models. */
export async function probeOpenAiModels(
  config: Pick<InferenceBackendConfig, "baseUrl" | "apiKey">,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<OpenAiProbeResult> {
  const checked = classifyInferenceEndpoint(config.baseUrl);
  if (!checked.ok) {
    return {
      ok: false,
      models: [],
      scope: null,
      host: null,
      leavesMachine: false,
      error: checked.reason,
    };
  }
  // Every call to a model server follows a redirect only within its own origin.
  const fetchFn = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
  try {
    const res = await fetchLoopbackWithRetry(
      fetchFn,
      `${checked.apiBaseUrl}/models`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          ...authHeaders(config.apiKey),
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
      },
      { isLoopback: checked.scope === "local-loopback" },
    );
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        scope: checked.scope,
        host: checked.host,
        leavesMachine: checked.leavesMachine,
        error: `Server returned HTTP ${res.status} at ${checked.apiBaseUrl}/models.`,
      };
    }
    const payload = (await res.json()) as {
      data?: { id?: string }[];
      models?: { name?: string; id?: string }[];
    };
    const ids = new Set<string>();
    if (Array.isArray(payload.data)) {
      for (const item of payload.data) {
        if (typeof item?.id === "string" && item.id.trim()) ids.add(item.id.trim());
      }
    }
    if (Array.isArray(payload.models)) {
      for (const item of payload.models) {
        const id = typeof item?.id === "string" ? item.id : item?.name;
        if (typeof id === "string" && id.trim()) ids.add(id.trim());
      }
    }
    return {
      ok: true,
      models: [...ids],
      scope: checked.scope,
      host: checked.host,
      leavesMachine: checked.leavesMachine,
    };
  } catch (error) {
    return {
      ok: false,
      models: [],
      scope: checked.scope,
      host: checked.host,
      leavesMachine: checked.leavesMachine,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Runs a single non-streaming helper turn (compaction / learner) on an OpenAI-compatible server. */
export async function openAiSideQuestion(
  config: InferenceBackendConfig,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  return (await openAiSideQuestionOutcome(config, instructions, text, signal, fetchImpl)).text;
}

/**
 * `openAiSideQuestion`, saying how it ended: `failure` is null when the server answered, else
 * "HTTP <status>" or the error the request failed with (for the cost log).
 */
export async function openAiSideQuestionOutcome(
  config: InferenceBackendConfig,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ text: string | null; failure: unknown }> {
  const checked = classifyInferenceEndpoint(config.baseUrl);
  const model = config.model.trim();
  if (!checked.ok || !model) return { text: null, failure: "not configured" };
  const safeFetch = sameOriginRedirectsOnly(fetchImpl);
  let supportsThinkingToggle = true;
  const noThinkKwargs = buildThinkingChatTemplateKwargs({
    modelHint: model,
    enableThinking: false,
  });

  const sendRequest = async (
    payload: Record<string, unknown>,
  ): Promise<{ res: Response; errBody?: string }> => {
    const post = (withThinkingToggle: boolean): Promise<Response> =>
      fetchLoopbackWithRetry(
        safeFetch,
        `${checked.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...authHeaders(config.apiKey),
          },
          body: JSON.stringify(
            withThinkingToggle ? { ...payload, chat_template_kwargs: noThinkKwargs } : payload,
          ),
          signal,
        },
        { isLoopback: checked.scope === "local-loopback" },
      );

    const triedToggle = supportsThinkingToggle;
    let res = await post(triedToggle);
    if (triedToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (THINK_REJECTION_RE.test(errBody)) {
        supportsThinkingToggle = false;
        res = await post(false);
        return { res };
      }
      return { res, errBody };
    }
    return { res };
  };

  try {
    const basePayload: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: text },
      ],
      temperature: 0.2,
      max_tokens: 900,
      stream: false,
    };

    const { res } = await sendRequest(basePayload);
    if (!res.ok) return { text: null, failure: `HTTP ${res.status}` };
    const data = (await res.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
      }[];
    };
    const msg = data.choices?.[0]?.message;
    const rawContent = typeof msg?.content === "string" ? msg.content : null;
    const reasoningContent =
      typeof msg?.reasoning_content === "string"
        ? msg.reasoning_content
        : typeof msg?.reasoning === "string"
          ? msg.reasoning
          : "";
    const cleaned = rawContent !== null ? stripThinkingBlocks(rawContent) : null;
    const spentInReasoning =
      (cleaned === null || cleaned.trim().length === 0) &&
      (reasoningContent.trim().length > 0 ||
        (rawContent !== null && rawContent.toLowerCase().includes("<think>")));

    if (spentInReasoning && !signal?.aborted) {
      const recoverySystem = instructions.includes("/no_think")
        ? `${instructions}\n\nAnswer directly with no reasoning or <think> tags.`
        : `/no_think\nAnswer directly with no reasoning or <think> tags.\n\n${instructions}`;
      const recovery = await sendRequest({
        ...basePayload,
        messages: [
          { role: "system", content: recoverySystem },
          { role: "user", content: text },
        ],
        max_tokens: 1_200,
      });
      if (recovery.res.ok) {
        const recData = (await recovery.res.json()) as {
          choices?: { message?: { content?: string | null } }[];
        };
        const recContent = recData.choices?.[0]?.message?.content;
        if (typeof recContent === "string") {
          return { text: stripThinkingBlocks(recContent), failure: null };
        }
      }
    }

    return { text: cleaned, failure: null };
  } catch (error) {
    return { text: null, failure: error };
  }
}

/**
 * Stateful OpenAI-compatible chat session implementing `ChatSessionLike` with SSE
 * streaming and multi-step tool-calling loops compatible with `Brain` and MCP tools.
 */
export class OpenAiCompatibleSession implements ChatSessionLike {
  private readonly config: InferenceBackendConfig;
  private readonly locality: EndpointLocality;
  private readonly fetchImpl: typeof fetch;
  /** Remote model's discovered/explicit context window in tokens (independent of local GGUF contextSize). */
  private remoteContextTokens: number | null;
  private probedRemoteContext = false;
  private readonly kvPrefixStabilizer = new SessionKvPrefixStabilizer<OpenAiToolSpec>();
  private readonly foldTracker = new ContextFoldTracker({
    preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
  });
  /** Remembered per-session so a server rejecting `chat_template_kwargs` (400/422) never costs 2 round trips again. */
  private supportsChatTemplateKwargs = true;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];
  private droppedExchanges = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(
    config: InferenceBackendConfig,
    systemPrompt: string,
    fetchImpl: typeof fetch = fetch,
    remoteContextTokens?: number,
  ) {
    const checked = classifyInferenceEndpoint(config.baseUrl);
    if (!checked.ok) {
      throw new Error(`Invalid OpenAI-compatible server URL: ${checked.reason}`);
    }
    if (!config.model.trim()) {
      throw new Error("OpenAI-compatible backend requires a model name.");
    }
    this.config = config;
    this.locality = checked;
    this.systemPrompt = systemPrompt;
    this.fetchImpl = sameOriginRedirectsOnly(fetchImpl);
    if (typeof remoteContextTokens === "number" && Number.isFinite(remoteContextTokens) && remoteContextTokens >= 1_024) {
      this.remoteContextTokens = Math.floor(remoteContextTokens);
      this.probedRemoteContext = true;
    } else {
      this.remoteContextTokens = null;
    }
  }

  /** Lazily queries `/models` once to learn the remote server's actual context window (falls back safely to 4096). */
  private async resolveRemoteContextTokens(signal?: AbortSignal): Promise<number> {
    if (this.probedRemoteContext) {
      return this.remoteContextTokens ?? 4_096;
    }
    this.probedRemoteContext = true;
    try {
      const timeout = AbortSignal.timeout(1_500);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/models`,
        {
          method: "GET",
          headers: { accept: "application/json", ...authHeaders(this.config.apiKey) },
          signal: combined,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );
      if (res.ok) {
        const payload = (await res.json()) as {
          data?: Record<string, unknown>[];
          models?: Record<string, unknown>[];
        };
        const entries = [
          ...(Array.isArray(payload.data) ? payload.data : []),
          ...(Array.isArray(payload.models) ? payload.models : []),
        ];
        const wanted = this.config.model.trim().toLowerCase();
        // Match ONLY the configured model (never fall back to entries[0], which may be a different model).
        const match = entries.find((e) => {
          const id =
            typeof e["id"] === "string" ? e["id"] : typeof e["name"] === "string" ? e["name"] : "";
          return id.trim().toLowerCase() === wanted;
        });
        if (match) {
          const meta =
            typeof match["meta"] === "object" && match["meta"] !== null
              ? (match["meta"] as Record<string, unknown>)
              : {};
          // Use ONLY runtime context-window fields — never `n_ctx_train` (training context can be
          // 128K–262K even when the server is running with a 4K–8K active window).
          const candidates = [
            match["max_model_len"],
            match["context_length"],
            match["n_ctx"],
            match["max_context_length"],
            meta["n_ctx"],
          ];
          for (const c of candidates) {
            if (typeof c === "number" && Number.isFinite(c) && c >= 1_024) {
              this.remoteContextTokens = Math.floor(c);
              break;
            }
          }
        }
      }
    } catch {
      // Conservative 4096-token fallback when server omits or doesn't expose context metadata.
    }
    return this.remoteContextTokens ?? 4_096;
  }

  getChatHistory(): ChatHistoryItem[] {
    return [
      { type: "system", text: this.systemPrompt },
      ...this.history,
    ];
  }

  getKvPrefixMetrics(): KvPrefixMetrics {
    return this.kvPrefixStabilizer.getMetrics();
  }

  getContextFoldStats(): ContextFoldStats {
    return this.foldTracker.getStats();
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((item) => item.type !== "system");
    this.droppedExchanges = 0;
    this.kvPrefixStabilizer.reset();
  }

  /** Returns and resets the number of leading user exchanges dropped by context-window pruning. */
  consumeDroppedExchanges(): number {
    const count = this.droppedExchanges;
    this.droppedExchanges = 0;
    return count;
  }

  meter(): { input: number; output: number; held: number; size: number; kept: number } {
    const heldChars =
      this.systemPrompt.length +
      this.history.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    return {
      input: this.inputTokens,
      output: this.outputTokens,
      held: approxTokens("x".repeat(heldChars)),
      size: this.remoteContextTokens ?? 32_768,
      kept: 0,
    };
  }

  /**
   * Conservative token estimate for wire messages + tool schemas (delegated to `contextFit.ts`).
   */
  private static estimateWireTokens(
    messages: readonly WireMessage[],
    tools: readonly OpenAiToolSpec[],
  ): number {
    return estimateWireTokens(messages, tools);
  }

  /**
   * Trims `wire` in place using the canonical 5-stage tool-aware context fitter in `contextFit.ts`.
   */
  private static trimWireToTokenBudget(
    wire: WireMessage[],
    tools: readonly OpenAiToolSpec[],
    maxInputTokens: number,
  ): boolean {
    const fitted = fitWireMessagesToContext(wire, tools, maxInputTokens, {
      enableContextFolding: true,
    });
    if (!fitted.trimmed) return false;
    wire.splice(0, wire.length, ...fitted.messages);
    return true;
  }

  /**
   * Prunes persisted `this.history` so future turns also stay well below the server's context window.
   */
  private pruneHistoryToTokenBudget(maxInputTokens: number): void {
    const budgetChars = Math.max(3_072, Math.floor(maxInputTokens * 3) - this.systemPrompt.length);
    const totalChars = (): number =>
      this.history.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    if (totalChars() <= budgetChars) return;

    // Pass 1: Trim large tool results & params across all prior history entries.
    for (let i = 0; i < this.history.length; i += 1) {
      const item = this.history[i];
      if (!item || item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part !== "object" || part.type !== "functionCall") continue;
        const resStr = typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? "");
        if (resStr.length > 500) {
          part.result = `${resStr.slice(0, 260)}\n...[earlier tool output trimmed to fit context window]...`;
        }
        const paramStr = JSON.stringify(part.params ?? {});
        if (paramStr.length > 600) {
          part.params = { _trimmed: "earlier tool arguments omitted to fit context window" };
        }
      }
    }
    if (totalChars() <= budgetChars) return;

    // Pass 2: Drop oldest user+model turn pairs until within budget (keeping at least the latest turn).
    const countExchanges = (items: readonly ChatHistoryItem[]): number =>
      items.reduce((acc, item) => (item.type === "user" ? acc + 1 : acc), 0);
    const beforeExchanges = countExchanges(this.history);
    while (this.history.length > 2 && totalChars() > budgetChars) {
      if (this.history[0]?.type === "user" && this.history[1]?.type === "model") {
        this.history.splice(0, 2);
      } else {
        this.history.shift();
      }
    }
    const dropped = Math.max(0, beforeExchanges - countExchanges(this.history));
    if (dropped > 0) {
      this.droppedExchanges += dropped;
    }
  }

  async decide(
    checkSpec: unknown,
    extra?: {
      functions?: ChatSessionModelFunctions;
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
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

    // Size the reply excerpt dynamically to the REMOTE server's discovered/configured context
    // window (2.4K–12K chars) rather than the local GGUF context setting.
    const remoteCtx = await this.resolveRemoteContextTokens(extra?.signal);
    const maxExcerptChars = Math.max(2_400, Math.min(12_000, Math.floor(remoteCtx * 1.5)));
    const replyExcerpt =
      lastReply.length <= maxExcerptChars
        ? lastReply
        : (() => {
            const sliceLen = Math.max(600, Math.floor(maxExcerptChars / 3));
            const midStart = Math.max(sliceLen, Math.floor((lastReply.length - sliceLen) / 2));
            return `${lastReply.slice(0, sliceLen)}\n...\n${lastReply.slice(midStart, midStart + sliceLen)}\n...\n${lastReply.slice(-sliceLen)}`;
          })();

    const basePayload: Record<string, unknown> = {
      model: this.config.model.trim(),
      messages: [
        {
          role: "system",
          content:
            "/no_think\nYou are a strict binary verifier. Reply ONLY with a single JSON object " +
            '{"claimed": <number between 0.0 and 1.0>} and nothing else. ' +
            `1.0 means: ${trueRule}. 0.0 means: ${falseRule}.`,
        },
        {
          role: "user",
          content: `${instruction}\n\nAssistant's most recent reply:\n${replyExcerpt}`,
        },
      ],
      ...(openAiModelSupportsTemperature(this.config.model) ? { temperature: 0 } : {}),
      // Keep ample headroom (1024 tokens) in case a server ignores `enable_thinking: false` and emits `<think>...</think>`.
      ...(usesOpenAiMaxCompletionTokens(this.config.model)
        ? { max_completion_tokens: 1_024 }
        : { max_tokens: 1_024 }),
      stream: false,
    };

    if (extra?.beforeModelStep) {
      const decideMessages = basePayload["messages"] as { role: string; content: string }[];
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "openai",
        locality: this.locality.scope,
        host: this.locality.host,
        systemPrompt: decideMessages[0]?.content ?? "",
        messages: decideMessages,
      });
      if (hookRes?.systemPrompt !== undefined && decideMessages[0]) {
        decideMessages[0].content = hookRes.systemPrompt;
      }
      if (hookRes?.scrubText) {
        for (const msg of decideMessages) {
          msg.content = hookRes.scrubText(msg.content);
        }
      }
    }

    const decideThinkingKwargs = buildThinkingChatTemplateKwargs({
      modelHint: this.config.model,
      enableThinking: false,
    });
    const sendDecide = (withThinkingToggle: boolean): Promise<Response> =>
      fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...authHeaders(this.config.apiKey),
          },
          body: JSON.stringify(
            withThinkingToggle
              ? { ...basePayload, chat_template_kwargs: decideThinkingKwargs }
              : basePayload,
          ),
          signal: extra?.signal,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );

    // Try `chat_template_kwargs: { enable_thinking: false }` for all servers (including remote
    // thinking models). Only permanently disable it for the session when an HTTP 400/422 error
    // body actually names the field or an unknown/extra property rejection, so transient/unrelated
    // 400s (e.g. context overflow) never turn off thinking suppression permanently.
    const tryDisableThinking = this.supportsChatTemplateKwargs;
    let res = await sendDecide(tryDisableThinking);
    if (tryDisableThinking && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      const rejectsThinkingField = THINK_REJECTION_RE.test(errBody);
      if (rejectsThinkingField) {
        this.supportsChatTemplateKwargs = false;
        res = await sendDecide(false);
      } else {
        throw new Error(
          `OpenAI-compatible claim-check returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
        );
      }
    }
    if (!res.ok) {
      throw new Error(`OpenAI-compatible claim-check returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null } }[];
    };
    const raw = (data.choices?.[0]?.message?.content ?? "").trim();
    const score = parseClaimDecisionScore(raw);
    if (score === null) {
      throw new Error(`Could not parse claim-check decision from response: "${raw.slice(0, 80)}"`);
    }
    return { claimed: { value: score } };
  }

  dispose(): void {
    // Stateless HTTP client; nothing to free.
  }

  async prompt(text: string, options: ChatSessionPromptOptions = {}): Promise<string> {
    if (options.omniAudio && this.locality.leavesMachine) {
      throw new Error(
        "Refused omniAudio input on off-machine OpenAI-compatible session (WhisperInject local-only policy).",
      );
    }
    const userItem: ChatHistoryItem = { type: "user", text };
    const knownToolNames = new Set<string>(Object.keys(options.functions ?? {}));
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          knownToolNames.add(part.name);
        }
      }
    }
    const nameMap = buildOpenAiToolNameMap(knownToolNames);
    const wire = historyToWireMessages(this.systemPrompt, [...this.history, userItem], nameMap);
    const tools = convertFunctionsToOpenAiTools(options.functions, nameMap);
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
        executeStep: async (req) => {
          const stepMessages = req.foldedBranchEchoRecovery
            ? buildFoldedEchoRecoveryMessages(wire)
            : req.disableThinkingForRecovery
              ? buildNoThinkRecoveryMessages(wire)
              : wire;
          if (options.beforeModelStep) {
            const currentSystem =
              stepMessages[0]?.role === "system"
                ? (stepMessages[0].content ?? "")
                : this.systemPrompt;
            const hookRes = await options.beforeModelStep({
              step: req.step,
              kind: "prompt",
              provider: "openai",
              locality: this.locality.scope,
              host: this.locality.host,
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
          const stepOptions: ChatSessionPromptOptions =
            req.maxTokens !== undefined
              ? { ...options, maxTokens: req.maxTokens, onTextChunk: wrappedOnTextChunk }
              : { ...options, onTextChunk: wrappedOnTextChunk };
          const rawActiveTools = req.allowTools ? tools : [];
          const stabilized = this.kvPrefixStabilizer.stabilize({
            messages: stepMessages,
            tools: rawActiveTools,
            allowTools: req.allowTools,
          });
          const activeTools = stabilized.tools;
          const requestedMaxTokens = stepOptions.maxTokens ?? 4096;

          let attemptMessages: WireMessage[] = stabilized.messages;
          // Proactive pre-send context guard when server context limit is known: fold/trim stale
          // tool outputs / oldest turns before sending so long sessions never brick on HTTP 400.
          if (this.remoteContextTokens !== null) {
            const reserveOut = Math.min(requestedMaxTokens, Math.floor(this.remoteContextTokens * 0.35));
            const targetInput = Math.max(1_024, Math.floor(this.remoteContextTokens * 0.9) - reserveOut);
            if (OpenAiCompatibleSession.trimWireToTokenBudget(attemptMessages, activeTools, targetInput)) {
              options.repeatedCalls?.ledger?.shortenedTo(attemptMessages);
              if (stepMessages === wire) {
                this.pruneHistoryToTokenBudget(targetInput);
              }
            }
          }

          let contextRetries = 0;
          let parseRetries = 0;
          for (;;) {
            const effectiveMaxTokens =
              this.remoteContextTokens !== null
                ? Math.max(
                    512,
                    Math.min(
                      parseRetries > 0 ? Math.max(requestedMaxTokens, 4096) : requestedMaxTokens,
                      Math.floor(
                        Math.max(
                          512,
                          this.remoteContextTokens -
                            OpenAiCompatibleSession.estimateWireTokens(attemptMessages, activeTools) -
                            256,
                        ),
                      ),
                    ),
                  )
                : parseRetries > 0
                  ? Math.max(requestedMaxTokens, 4096)
                  : requestedMaxTokens;
            try {
              return await this.streamOneStep(
                attemptMessages,
                activeTools,
                { ...stepOptions, maxTokens: effectiveMaxTokens },
                nameMap,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (options.signal?.aborted) throw err;

              // Recover from HTTP 400 context-window overflow (`exceed_context_size_error`, etc.):
              // learn the exact server context limit, aggressively trim wire + history, and retry.
              if (isWireContextOverflowError(err) && contextRetries < 3) {
                contextRetries += 1;
                const parsedLimit = parseReportedContextLimit(err);
                if (parsedLimit !== null) {
                  this.remoteContextTokens = parsedLimit;
                  this.probedRemoteContext = true;
                }
                const knownCtx = this.remoteContextTokens ?? 16_384;
                const shrinkRatio = Math.max(0.32, 0.7 - contextRetries * 0.14);
                const targetInput = Math.max(
                  1_024,
                  Math.floor(knownCtx * shrinkRatio) - Math.min(requestedMaxTokens, Math.floor(knownCtx * 0.25)),
                );
                if (OpenAiCompatibleSession.trimWireToTokenBudget(wire, activeTools, targetInput)) {
                  options.repeatedCalls?.ledger?.shortenedTo(wire);
                }
                if (attemptMessages !== wire) {
                  OpenAiCompatibleSession.trimWireToTokenBudget(attemptMessages, activeTools, targetInput);
                }
                this.pruneHistoryToTokenBudget(targetInput);
                continue;
              }

              // Recover from llama-server HTTP 500 malformed/truncated tool-call JSON parse errors.
              const isToolParseHttp500 =
                /returned HTTP 500/i.test(msg) &&
                /failed to parse tool call|json\.exception\.parse_error/i.test(msg);
              if (isToolParseHttp500 && parseRetries < 2) {
                parseRetries += 1;
                attemptMessages = appendUserMessageMergingAdjacent(
                  stepMessages,
                  "Your previous tool call failed JSON parsing (likely truncated or invalid escaping). Split large files into smaller sequential writes or emit a compact valid tool call, or reply in plain text.",
                );
                continue;
              }

              throw err;
            }
          }
        },
        appendToolTurn: (stepResult, executions) => {
          wire.push({
            role: "assistant",
            content: stepResult.text || null,
            ...(stepResult.reasoning ? { reasoning_content: stepResult.reasoning } : {}),
            tool_calls: stepResult.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.wireName, arguments: call.argumentsJson ?? "{}" },
            })),
          });
          for (const exec of executions) {
            wire.push({
              role: "tool",
              tool_call_id: exec.call.id,
              content: exec.resultText,
            });
          }
        },
        appendWrapUpPrompt: (wrapUpPrompt) => {
          const last = wire.at(-1);
          if (last && last.role === "user") {
            last.content = last.content ? `${last.content}\n\n${wrapUpPrompt}` : wrapUpPrompt;
          } else {
            wire.push({ role: "user", content: wrapUpPrompt });
          }
        },
        appendAssistantMessage: (assistantText) => {
          wire.push({ role: "assistant", content: assistantText });
        },
        contextFolding: {
          tracker: this.foldTracker,
          preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
          ...(this.remoteContextTokens !== null
            ? { contextLimitTokens: this.remoteContextTokens }
            : {}),
          estimateActiveTokens: () => estimateWireTokens(wire, tools),
          foldWireContext: () => {
            const folded = foldWireSubTrajectories(wire, {
              preRotCeilingTokens: DEFAULT_PRE_ROT_CONTEXT_TOKENS,
              ...(this.remoteContextTokens !== null
                ? { maxInputTokens: this.remoteContextTokens }
                : {}),
              tools,
            });
            if (folded.folded) {
              wire.splice(0, wire.length, ...folded.messages);
              this.foldTracker.recordExternalFold(folded);
              options.repeatedCalls?.ledger?.shortenedTo(wire);
            }
            return {
              folded: folded.folded,
              tokensSaved: folded.tokensSaved,
              branchesFolded: folded.branchesFolded,
            };
          },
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
      // Preserve executed tool calls, streamed partial text, and the user's question on mid-stream
      // provider errors or aborts, while never polluting history on an echoed `<folded_branch>` turn.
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

  private async streamOneStep(
    messages: readonly WireMessage[],
    tools: readonly OpenAiToolSpec[],
    options: ChatSessionPromptOptions,
    nameMap: OpenAiToolNameMap,
  ): Promise<SharedModelStepResult> {
    const modelId = this.config.model.trim();
    const useMaxCompletion = usesOpenAiMaxCompletionTokens(modelId);
    const bodyPayload: Record<string, unknown> = {
      model: modelId,
      messages,
      ...(openAiModelSupportsTemperature(modelId) ? { temperature: options.temperature ?? 0.7 } : {}),
      ...(useMaxCompletion
        ? { max_completion_tokens: options.maxTokens ?? 4096 }
        : { max_tokens: options.maxTokens ?? 4096 }),
      stream: true,
    };
    if (options.topP !== undefined) bodyPayload["top_p"] = options.topP;
    if (options.seed !== undefined) bodyPayload["seed"] = options.seed;
    if (tools.length > 0) {
      bodyPayload["tools"] = tools;
      if (options.maxParallelFunctionCalls === 1) {
        bodyPayload["parallel_tool_calls"] = false;
      }
    }

    const stepAbortController = new AbortController();
    const onParentAbort = (): void => stepAbortController.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      stepAbortController.abort(options.signal.reason);
    } else if (options.signal) {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const cleanupStepSignal = (): void => {
      options.signal?.removeEventListener("abort", onParentAbort);
    };

    const stepThinkingKwargs = buildThinkingChatTemplateKwargs({
      modelHint: this.config.model,
      enableThinking: false,
    });
    const sendStep = (withThinkingToggle: boolean, overrideBody: Record<string, unknown> = bodyPayload): Promise<Response> => {
      const encodedBody = JSON.stringify(
        withThinkingToggle
          ? { ...overrideBody, chat_template_kwargs: stepThinkingKwargs }
          : overrideBody,
      );
      this.inputTokens += approxTokens(encodedBody);
      return fetchLoopbackWithRetry(
        this.fetchImpl,
        `${this.locality.apiBaseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...authHeaders(this.config.apiKey),
          },
          body: encodedBody,
          signal: stepAbortController.signal,
        },
        { isLoopback: this.locality.scope === "local-loopback" },
      );
    };

    // Invariants §3: disable thinking tokens by default on thinking-capable OpenAI-compatible
    // servers, with graceful HTTP 400/422 retry fallback when strict third-party APIs reject
    // `chat_template_kwargs` or require `max_completion_tokens`.
    let res: Response;
    try {
      const tryDisableThinking = this.supportsChatTemplateKwargs;
      let activeBody = bodyPayload;
      let useToggle = tryDisableThinking;
      res = await sendStep(useToggle, activeBody);
      if (useToggle && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => "");
        if (THINK_REJECTION_RE.test(errBody)) {
          this.supportsChatTemplateKwargs = false;
          useToggle = false;
          res = await sendStep(false, activeBody);
        } else if (
          activeBody["max_tokens"] !== undefined &&
          /max_completion_tokens/i.test(errBody)
        ) {
          activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
          delete activeBody["max_tokens"];
          res = await sendStep(useToggle, activeBody);
        } else {
          throw new Error(
            `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
          );
        }
      }
      if (
        res.status === 400 &&
        activeBody["max_tokens"] !== undefined
      ) {
        const errBody = await res.text().catch(() => "");
        if (/max_completion_tokens/i.test(errBody)) {
          activeBody = { ...activeBody, max_completion_tokens: activeBody["max_tokens"] };
          delete activeBody["max_tokens"];
          res = await sendStep(useToggle, activeBody);
        } else {
          throw new Error(
            `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`,
          );
        }
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(
          `OpenAI-compatible server (${this.locality.host}) returned HTTP ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ""}`,
        );
      }
    } catch (err) {
      cleanupStepSignal();
      throw err;
    }

    return readOpenAiStepResponse({
      res,
      host: this.locality.host,
      options,
      nameMap,
      addOutputTokens: (count) => {
        this.outputTokens += count;
      },
      abortStep: (reason) => stepAbortController.abort(reason),
      cleanupStepSignal,
    });
  }
}
