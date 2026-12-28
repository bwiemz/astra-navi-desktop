import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
} from "node-llama-cpp";
import type { ClusterTurnLedger } from "../clusterTurnLedger.ts";
import type { OmniAudioTransportEnvelope, Slot0PrewarmSpec } from "../llamaServerBackend.ts";
import type { AudioTaintContext } from "../omniAudioInput.ts";
import type { InferenceProvider, OpenAiServerPreset } from "../../shared/openaiPresets.ts";

export type InferenceScope = "local-gguf" | "local-loopback" | "private-lan" | "remote-internet";

export interface InferenceBackendConfig {
  provider: InferenceProvider;
  preset: OpenAiServerPreset;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface EndpointLocality {
  ok: true;
  /** Normalized API base ending in `/v1` (or the user's explicit versioned prefix). */
  apiBaseUrl: string;
  host: string;
  scope: Exclude<InferenceScope, "local-gguf">;
  leavesMachine: boolean;
}

export type EndpointCheckResult = EndpointLocality | { ok: false; reason: string };

export interface OpenAiProbeResult {
  ok: boolean;
  models: string[];
  scope: Exclude<InferenceScope, "local-gguf"> | null;
  host: string | null;
  leavesMachine: boolean;
  error?: string;
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
}

export interface OpenAiToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface EffectiveInferenceLocalityInput {
  inference: InferenceBackendConfig;
  /**
   * The route the router resolved: its adapter's provider, and `baseUrl`, the address that
   * adapter sends to (not the binding's), so the description is of the real destination.
   */
  activeRoute?: {
    provider: "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
    modelId: string;
    locality: InferenceScope;
    baseUrl?: string;
  } | null;
  binding?: {
    provider: "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
    modelId: string;
    baseUrl?: string;
  } | null;
  providers?: {
    openai?: { enabled?: boolean; baseUrl?: string; model?: string };
    anthropic?: { enabled?: boolean; baseUrl?: string; model?: string };
    gemini?: { enabled?: boolean; baseUrl?: string; model?: string };
  };
}

export interface EffectiveInferenceLocality {
  provider: "local" | "openai-compatible" | "local-llama" | "mlx" | "openai" | "anthropic" | "gemini";
  scope: InferenceScope;
  host: string | null;
  leavesMachine: boolean;
  label: string;
}

export interface OpenAiToolNameMap {
  /** Maps internal tool name (e.g. `mcp:home-assistant.dim_light`) -> OpenAI wire name (`^[a-zA-Z0-9_-]{1,64}$`). */
  realToWire: Map<string, string>;
  /** Reverse map from OpenAI wire name -> internal tool name. */
  wireToReal: Map<string, string>;
}

export interface BeforeModelStepContext {
  step: number;
  kind: "prompt" | "decide";
  provider?: "openai" | "anthropic" | "gemini" | "mlx" | "local-llama";
  locality?: InferenceScope;
  host?: string | null;
  systemPrompt: string;
  messages: unknown[];
}

export interface BeforeModelStepResult {
  systemPrompt?: string;
  /** Optional step-level directive appended to the current user/turn tail without mutating `messages[0]`. */
  userTurnTail?: string;
  scrubText?: (text: string) => string;
}

export type BeforeModelStepHook = (
  ctx: BeforeModelStepContext,
) => Promise<BeforeModelStepResult | undefined> | Promise<void> | BeforeModelStepResult | undefined;

/** A call that was not made, because it had been made before in this turn. */
export interface HeldCall {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  /** What came of it then, and when; null where that is not certain, or not all of it was done. */
  readonly made: { readonly result: string; readonly endedAt: number } | null;
}

/**
 * What the caller knows about its tools and its user, for holding back calls that already ran
 * when a job is cut off and gone on with (see `ClusterTurnLedger`).
 */
export interface RepeatedCallRules {
  /** True for a tool that changes nothing, going by what its own server declares about it. */
  onlyLooks(toolName: string): boolean;
  /**
   * Runs a call that already ran once in this reply only if the user says yes to it now,
   * whatever they allowed before. `reason` is what they are told.
   */
  askFirst(reason: string, run: () => Promise<unknown>): Promise<unknown>;
  /**
   * Called before a call is run. The function it returns tells, once the call is over, whether
   * a rule, a safety check or the user stopped it before it did anything.
   */
  watchCall(): () => boolean;
  /** Told of a call that was held back, which is a step of the reply like any other. */
  onHeld?(call: HeldCall): void;
  /** How often his own words ask for a deed that these words name: "pay it twice". 1 by default. */
  timesAskedFor?(named: readonly string[]): number;
  /** Told when the turn is cut off, and the model may start its job over from the top. */
  onCut?(): void;
  /** False where nobody is there to be asked (`askFirst`); told by default that somebody is. */
  canAsk?(): boolean;
  /**
   * What was done in this turn so far, for a caller that keeps it over several prompts. Its
   * functions already go through it (`ClusterTurnLedger.guard`); the session only tells it when
   * another model takes over.
   */
  readonly ledger?: ClusterTurnLedger;
}

export interface ChatSessionPromptOptions {
  functions?: ChatSessionModelFunctions;
  /**
   * The request in the person's own words. The prompt also carries notes, the time and what is
   * on screen, and words such as "until" or "three times" in those are nobody's request.
   */
  requestWords?: string;
  maxParallelFunctionCalls?: number;
  /** Optional override for the shared tool-step ceiling (defaults to `DEFAULT_MAX_TOOL_STEPS = 14`). */
  maxToolSteps?: number;
  signal?: AbortSignal;
  stopOnAbortSignal?: boolean;
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  topP?: number;
  topK?: number;
  tokenBias?: unknown;
  budgets?: unknown;
  /** Optional `llama.cpp` GBNF grammar string (attached strictly when `tools.length === 0` and thinking is off). */
  grammar?: string;
  /**
   * The turn's time budget (not `budgets`, the thought-token budget): once it says wrap up, the
   * shared tool loop starts no further tool step and finishes with a tool-free wrap-up.
   */
  turnTimeBudget?: { shouldWrapUp(): boolean; wrapUpPrompt?(): string | undefined };
  beforeModelStep?: BeforeModelStepHook;
  onResponseChunk?: (chunk: { type: string; segmentType?: string; segmentEndTime?: number }) => void;
  onFunctionCallParamsChunk?: (chunk: {
    callIndex: number;
    functionName: string;
    paramsChunk: string;
    done: boolean;
  }) => void;
  onTextChunk?: (chunk: string) => void;
  /** Invoked when a tool step ends with declined/refused tool results so streaming buffers can discard unexecuted pre-tool narration. */
  onDeclinedToolStep?: () => void;
  /**
   * Invoked when an escalated cascade reply fails or returns empty after streaming chunks.
   * Returns `true` strictly when the caller discarded all buffered escalated output without
   * emitting any text to downstream UI/TTS sinks, allowing the completed primary reply to replace it.
   */
  onEscalationRollback?: () => boolean;
  /** Invoked when accepted step text is committed so verification-hold sinks preserve earlier answers. */
  onStepTextCommitted?: (text: string) => void;
  /** Optional RAM-only `libmtmd` audio clip (strictly local-only, never sent off-machine). */
  omniAudio?: OmniAudioTransportEnvelope | null;
  /** Without these, a call held back after the model changed stays blocked for the whole reply. */
  repeatedCalls?: RepeatedCallRules;
  /** Explicit Hands-Off override blocking multimodal audio transport fail-closed. */
  handsOff?: boolean;
  /** Callback invoked with the frozen WhisperInject `AudioTaintContext` when audio input runs. */
  onAudioTaint?: (taint: AudioTaintContext) => void;
}

/** Structural chat session interface shared between `LlamaChatSession` and `OpenAiCompatibleSession`. */
export interface ChatSessionLike {
  getChatHistory(): ChatHistoryItem[];
  setChatHistory(items: ChatHistoryItem[]): void;
  prompt(text: string, options?: ChatSessionPromptOptions): Promise<string>;
  consumeDroppedExchanges?(): number;
  /**
   * `fixed` is what of `held` her instructions and tools take, and `most` the most a request may
   * take of `size` beside its reply, where that is known.
   */
  meter?(): {
    input: number;
    output: number;
    held: number;
    size: number;
    kept: number;
    fixed?: number;
    most?: number;
  } | null;
  /**
   * Has the model read the conversation as it now stands, so that his next message finds it
   * read. Only while nothing else runs, and only on this machine. False when it was not done.
   * `toolsOfNext` gives the tools that message will be offered; without it, those of the last.
   */
  readAhead?(
    signal?: AbortSignal,
    toolsOfNext?: () => Promise<ChatSessionModelFunctions>,
  ): Promise<boolean>;
  /** What his next message goes on from here; null before the first, which the brain knows. */
  startOfNext?(toolsOfNext?: ChatSessionModelFunctions): Slot0PrewarmSpec | null;
  /** Lets go of the requests with a text that `holds` says yes to, kept to count the next one by. */
  forgetRequests?(holds: (text: string) => boolean): void;
  /** Whether the prompt of this model begins with how much it is to think, so that a change of it changes all. */
  thinkingLeadsPrompt?(): boolean;
  decide(
    options: unknown,
    extra?: {
      functions?: ChatSessionModelFunctions;
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ): Promise<{ claimed: { value: number } }>;
  dispose(): void;
}
