import type { ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";
import {
  containsFoldedBranchMarkup,
  ContextFoldTracker,
  isFoldedBranchEcho,
  stripFoldedBranchMarkup,
  type ContextFoldStats,
  type FoldBranchRecord,
} from "./contextFolding.ts";
import { BUDGET_WRAP_UP_PROMPT } from "./turnBudget.ts";
import { resolveClosedWorldToolCall, type ClosedWorldToolSchema } from "./runtimeTruth.ts";

/**
 * Canonical shared agentic tool loop across every inference backend (OpenAI-compatible,
 * Managed loopback `llama-server`, Anthropic, Gemini, Apple MLX, and Local Engine alignment).
 *
 * Guarantees uniform behavior across all backends:
 * 1. Shared step ceiling (`DEFAULT_MAX_TOOL_STEPS = 14`, configurable override for tests).
 * 2. Mandatory tool-free closing wrap-up turn when all tool steps are consumed without a
 *    final text reply, so no backend ever exits silently with `""`.
 * 3. Bounded 1-shot empty-reply recovery (`disableThinkingForRecovery: true`) when a step
 *    returns zero tool calls and empty visible text, never looping.
 * 4. Intra-turn reasoning / thinking block preservation across tool calls via `appendToolTurn`.
 * 5. Uniform `AbortSignal` cancellation, streaming `onTextChunk`, parallel tool-call gating,
 *    argument parsing, tool execution, and error formatting.
 *
 * Architectural invariant: strict leaf module (type-only external import; zero relative value
 * imports) so `MAX_VALUE_IMPORT_SCCS === 0` holds unconditionally across `src/`.
 */

/** Canonical maximum tool-calling steps per reply across every inference backend (aligned with local engine). */
export const DEFAULT_MAX_TOOL_STEPS = 14;

/**
 * Default cap on automatic continuation segments when a productive multi-step text turn hits
 * `maxToolSteps` mid-work (4 continuations = up to 5 segments total, bounded so a turn can
 * never run unboundedly).
 */
export const DEFAULT_MAX_AUTO_CONTINUATIONS = 4;

/**
 * Neutral continuation prompt injected automatically when a productive, non-spoken,
 * user-initiated multi-step turn pauses at the per-segment step ceiling without waiting on
 * user input or tripping any safety/loop guard.
 */
export const STEP_LIMIT_CONTINUATION_PROMPT =
  "You paused at the per-segment tool step checkpoint while working on the user's request. Continue directly from where you left off without repeating completed steps. Stop and report clearly as soon as the task is complete or if you need a decision or action from the user.";

/**
 * Tool-result refusal returned by local tool wrappers (`agentTools.ts`) when a turn exceeds
 * `DEFAULT_MAX_TOOL_STEPS`, prompting the model to stop calling tools and report what it found.
 */
export const TOOL_STEP_LIMIT_REFUSAL =
  "Too many steps for one reply. Stop using tools now and tell the user what you found so far.";

/**
 * Concise tool-free closing wrap-up nudge appended when all `maxToolSteps` tool steps are
 * consumed without producing a final visible text reply.
 */
export const CLOSING_WRAP_UP_PROMPT =
  "You have reached the tool step limit for this reply. Do not call any more tools. Summarize concisely what you found or completed so far and answer the user directly now.";

/**
 * Tool-free closing instruction injected when the Phase v6.1 deterministic approval-escalation
 * budget circuit breaker pauses further tool calls mid-turn.
 */
export const APPROVAL_BUDGET_WRAP_UP_PROMPT =
  "Further tool actions are paused for this turn because the approval-escalation safety budget was reached. " +
  "Do not call any more tools. Answer the user plainly and truthfully in one or two short sentences using only the tool results already observed: " +
  "state what actually succeeded, failed, or could not be done, and let them know further actions are paused until they ask to continue.";

/**
 * Concise direct-answer recovery nudge used when a backend must instruct the model in-prompt
 * to skip thinking/reasoning and emit visible text immediately.
 */
export const EMPTY_REPLY_RECOVERY_NUDGE =
  "/no_think\nDo not output internal reasoning or <think> tags. Reply directly with visible text now.";

/** Minimum output token budget granted to the bounded 1-shot empty-reply recovery step. */
export const RECOVERY_MIN_MAX_TOKENS = 1_536;

/**
 * Explicit corrective retry prompt injected when a model echoes internal `<folded_branch>`
 * archive markup instead of answering the user or invoking a tool.
 */
export const FOLDED_BRANCH_ECHO_RECOVERY_NUDGE =
  "Do not output internal context-archive XML tags or folded-branch markup. Answer the user directly in plain text or call a tool to continue your work.";

/**
 * Clean human-readable fail-safe reply emitted if even the bounded anti-echo retry still
 * produces only internal `<folded_branch>` markup (never persisted as an assistant fold echo).
 */
export const FOLDED_BRANCH_ECHO_SAFE_FALLBACK =
  "I hit an internal context-formatting glitch while preparing that reply. Please send a short follow-up or tell me which step to continue next.";

/**
 * Explicit direct-answer recovery nudge injected when the model attempts a tool call (or emits
 * inline tool-call markup / triggers a server-side tool-parse error) on a turn where zero tools
 * were offered (`offered: []`).
 */
export const NO_TOOLS_DIRECT_ANSWER_NUDGE =
  "No external tools are available in this turn — do not wait for or call any tool. Work out and give the complete final answer directly in plain text now.";

/** Maximum bounded in-turn recoveries from `StreamingJsonParamGuard` oversized/malformed tool-arg aborts. */
export const DEFAULT_MAX_PARAM_GUARD_RECOVERIES = 2;

export type StreamingParamGuardFailureKind = "size" | "depth" | "repetition";

/**
 * Recoverable error thrown when a transport's per-step `StreamingJsonParamGuard` aborts a
 * runaway/oversized streaming tool-call JSON payload mid-stream.
 */
export class StreamingToolParamGuardError extends Error {
  readonly functionName: string;
  readonly wireName: string;
  readonly kind: StreamingParamGuardFailureKind;
  readonly maxBytes: number;

  constructor(
    reason: string,
    meta: {
      functionName: string;
      wireName?: string;
      kind: StreamingParamGuardFailureKind;
      maxBytes: number;
    },
  ) {
    super(reason);
    this.name = "StreamingToolParamGuardError";
    this.functionName = meta.functionName;
    this.wireName = meta.wireName ?? meta.functionName;
    this.kind = meta.kind;
    this.maxBytes = meta.maxBytes;
  }
}

export function isStreamingToolParamGuardError(
  error: unknown,
): error is StreamingToolParamGuardError {
  return error instanceof StreamingToolParamGuardError;
}

export interface SharedToolCall {
  /** Wire-level tool call ID (e.g. `call_0`, `toolu_0`, `gem_call_0`). */
  id: string;
  /** Wire-level tool name (mapped back to internal tool name via `resolveToolName`). */
  wireName: string;
  /** Raw serialized JSON arguments for wire protocols using JSON strings (OpenAI / llama-server / MLX). */
  argumentsJson?: string;
  /** Pre-parsed argument object for wire protocols using structured objects (Anthropic / Gemini). */
  params?: Record<string, unknown>;
  /** True when streamed/serialized JSON tool arguments were invalid or truncated. */
  malformedArguments?: boolean;
  /** Optional provider-specific metadata preserved across intra-turn messages (e.g. Gemini `thoughtSignature`). */
  meta?: Record<string, unknown>;
}

export interface SharedModelStepRequest {
  /** 0-based step index (`0..maxToolSteps - 1` for tool steps; `maxToolSteps` for closing wrap-up). */
  step: number;
  /** True on the mandatory tool-free closing wrap-up step after exhausting `maxToolSteps`. */
  isWrapUp: boolean;
  /** True on the bounded 1-shot empty-reply recovery retry. */
  disableThinkingForRecovery: boolean;
  /** True on the bounded 1-shot anti-echo retry after the model echoed `<folded_branch>` markup. */
  foldedBranchEchoRecovery?: boolean;
  /** Whether tool definitions may be offered in this model call (`false` during closing wrap-up). */
  allowTools: boolean;
  /** Optional maxTokens override (bumped to `>= RECOVERY_MIN_MAX_TOKENS` during empty-reply recovery). */
  maxTokens?: number;
  /** True once at least one tool turn has completed in the current reply. */
  isPostToolStep: boolean;
  /** True when any tool execution in the immediately preceding step errored, refused, or failed. */
  lastToolStepHadError?: boolean;
  /** Internal tool names executed in the immediately preceding step. */
  lastToolNames?: readonly string[];
  /** Bounded text outputs returned by tools in the immediately preceding step. */
  lastToolResultTexts?: readonly string[];
}

export interface SharedModelStepResult {
  /** User-visible text emitted in this step (already stripped of `<think>` blocks / reasoning). */
  text: string;
  /** Tool calls requested by the model in this step (empty when the model finished). */
  toolCalls: SharedToolCall[];
  /** Optional intra-turn reasoning text captured from `reasoning_content` / thinking blocks. */
  reasoning?: string;
  /** Optional provider-specific thinking blocks preserved on intra-turn assistant messages. */
  thinkingBlocks?: unknown[];
  /** True when the step produced `<think>` blocks or reasoning deltas even if visible text was empty. */
  hadThinking?: boolean;
  /** True when the transport detected and stripped internal `<folded_branch>` echo markup in this step. */
  hadFoldedBranchEcho?: boolean;
  /**
   * True when the transport observed a phantom tool call, inline tool-call markup, or server-side
   * SSE error while zero tools were offered (`allowTools === false` / `tools.length === 0`).
   */
  attemptedToolWithoutTools?: boolean;
  /**
   * True when the transport already streamed `text` to `onTextChunk`. When false/omitted and
   * `text` is non-empty, `runSharedToolLoop` forwards `text` to `onTextChunk` uniformly.
   */
  textAlreadyStreamed?: boolean;
  /** Raw provider finish/stop reason (e.g. `"stop"`, `"length"`, `"max_tokens"`, `"MAX_TOKENS"`). */
  finishReason?: string | null;
  /** True when generation ended because it hit the output token limit. */
  truncatedByLength?: boolean;
}

export interface SharedToolExecutionRecord {
  call: SharedToolCall;
  realName: string;
  params: Record<string, unknown>;
  resultText: string;
  status:
    | "executed"
    | "unknown"
    | "error"
    | "skipped-parallel-limit"
    | "skipped-duplicate"
    | "cancelled";
}

export interface SharedToolLoopOptions {
  /** Tool definitions available for this turn. */
  functions?: ChatSessionModelFunctions;
  /** Optional raw user message for this turn used to allow explicitly requested repeat counts. */
  userPrompt?: string;
  /** Opt-out escape hatch for specialized tests that intentionally invoke identical calls repeatedly. */
  disableDuplicateActionGuard?: boolean;
  /** Maximum tool steps before the mandatory tool-free closing wrap-up turn (default: 14). */
  maxToolSteps?: number;
  /** Strict per-turn cap on synthetic recoveries after `StreamingToolParamGuardError` (default: 2). */
  maxParamGuardRecoveries?: number;
  /** Optional per-step cap on parallel tool executions (extra calls receive a skipped wire reply). */
  maxParallelFunctionCalls?: number;
  /** Base maxTokens for this turn (used to compute recovery retry headroom). */
  maxTokens?: number;
  /** AbortSignal checked before every step, recovery retry, tool execution, and wrap-up turn. */
  signal?: AbortSignal;
  /** Streaming text callback forwarded uniformly when a step returns non-streamed text. */
  onTextChunk?: (chunk: string) => void;
  /**
   * Optional hook invoked when a tool step ends with one or more declined/refused tool results
   * (e.g. user declined permission or Hands-Off refused), allowing streaming sinks (`MoodStream`)
   * to discard buffered speculative pre-tool narration before the honest refusal reply arrives.
   */
  onDeclinedToolStep?: (
    stepResult: SharedModelStepResult,
    executions: readonly SharedToolExecutionRecord[],
  ) => void;
  /**
   * Optional hook invoked whenever accepted step text is committed (so verification-hold sinks
   * like `MoodStream` can protect prior answers from being discarded by a later declined step).
   */
  onStepTextCommitted?: (text: string) => void;
  /**
   * Optional pre-allocated response parts array mutated in place as steps complete so callers'
   * `finally` blocks preserve executed tool calls and streamed text even on mid-turn abort/error.
   */
  modelResponseParts?: ChatModelResponse["response"];
  /** Maps wire tool names (e.g. sanitized MCP names) back to internal tool names. */
  resolveToolName?: (wireName: string) => string;
  /** Executes a single model step (including `beforeModelStep` hook + transport request). */
  executeStep: (request: SharedModelStepRequest) => Promise<SharedModelStepResult>;
  /**
   * Appends the assistant's tool-call turn (preserving intra-turn reasoning / thinking blocks)
   * and matching wire tool responses for EVERY call in `executions`.
   */
  appendToolTurn: (
    stepResult: SharedModelStepResult,
    executions: readonly SharedToolExecutionRecord[],
  ) => void;
  /** Appends the concise tool-free closing wrap-up nudge before the final wrap-up step. */
  appendWrapUpPrompt: (wrapUpPrompt: string) => void;
  /** Optional hook to append partial assistant text before requesting a length-limit continuation. */
  appendAssistantMessage?: (text: string) => void;
  /**
   * Asked before every step after the first: true means the turn's time budget (or approval
   * escalation safety budget) is spent, so the loop starts no further tool step and runs a
   * single tool-free wrap-up step.
   */
  shouldWrapUp?: () => boolean;
  /** Optional custom tool-free wrap-up prompt overriding `BUDGET_WRAP_UP_PROMPT` when `shouldWrapUp()` fires. */
  wrapUpPrompt?: () => string | undefined;
  /**
   * Optional 32K pre-rot Context Folding (`FoldAgent`) hook: tracks `branch` / `fold`
   * sub-trajectories and triggers structured compression before context rot / truncation.
   */
  contextFolding?: {
    tracker?: ContextFoldTracker;
    preRotCeilingTokens?: number;
    contextLimitTokens?: number;
    estimateActiveTokens?: () => number;
    foldWireContext?: (reason: "pre-rot" | "branch") =>
      | { folded: boolean; tokensSaved: number; branchesFolded?: number }
      | undefined;
    onFolded?: (record: FoldBranchRecord) => void;
  };
}

export interface SharedToolLoopResult {
  text: string;
  modelResponseParts: ChatModelResponse["response"];
  stepsExecuted: number;
  toolStepsExecuted: number;
  usedWrapUp: boolean;
  usedEmptyReplyRecovery: boolean;
  /** Set to "budget" when the turn's time budget, not the step ceiling or the model, ended the loop. */
  endedBy?: "budget";
  /** True when the anti-echo guard rejected `<folded_branch>` model output and triggered a bounded retry. */
  usedFoldedEchoRecovery?: boolean;
  /** True when a zero-tool turn attempted a phantom tool call and ran a bounded 1-shot direct-answer retry. */
  usedNoToolsDirectRetry?: boolean;
  /** True when even the anti-echo retry failed to produce genuine text/tool calls and a safe fallback was emitted without polluting history. */
  foldedEchoFallbackUsed?: boolean;
  /** Number of bounded in-turn recoveries performed after `StreamingToolParamGuardError`. */
  paramGuardRecoveries?: number;
  /** True when the final reply remained truncated at the output token limit. */
  truncatedByLength?: boolean;
  /** Populated when `contextFolding` was supplied on `SharedToolLoopOptions`. */
  contextFoldStats?: ContextFoldStats;
}

/** Validates an optional step-ceiling override, defaulting to `DEFAULT_MAX_TOOL_STEPS` (14). */
export function resolveMaxToolSteps(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 1) {
    return Math.trunc(override);
  }
  return DEFAULT_MAX_TOOL_STEPS;
}

/** Validates an optional auto-continuation cap (`0` disables auto-continuation). */
export function resolveMaxAutoContinuations(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return Math.min(12, Math.trunc(override));
  }
  return DEFAULT_MAX_AUTO_CONTINUATIONS;
}

export interface StepLimitContinuationDecisionInput {
  /** True when the turn was cancelled or stopped. */
  aborted: boolean;
  /** True for voice/spoken replies (never auto-continue multi-segment monologues aloud). */
  spoken: boolean;
  /** True when running in dry-run/preview mode. */
  dryRun: boolean;
  /** True when the queued item was an internal event rather than direct user text. */
  isEvent: boolean;
  /** True when this turn itself is an auto-continuation segment of a user turn. */
  isContinuation: boolean;
  /** True for bounded 1-shot empty-reply recovery turns. */
  isEmptyRetry: boolean;
  /** Zero-based count of continuations already taken for the originating user request. */
  continuationIndex: number;
  /** Maximum auto-continuations permitted (default `DEFAULT_MAX_AUTO_CONTINUATIONS = 4`). */
  maxAutoContinuations: number;
  /** Total tool steps invoked in this segment. */
  stepsExecuted: number;
  /** Effective per-segment tool step ceiling (`maxToolSteps`). */
  stepLimit: number;
  /** Number of tool calls that completed cleanly (`ok: true`) in this segment. */
  successfulToolCalls: number;
  /** Number of `ToolLoopGuard` breaks recorded in this segment (must be `0`). */
  loopGuardBreaks: number;
  /** True if the user denied any permission prompt in this segment. */
  userDeclined: boolean;
  /** True if follow-through queued a correction turn. */
  hasPendingFollowUp: boolean;
  /** True if a newer user message is already waiting in the backlog. */
  hasWaitingUserMessage: boolean;
  /** Visible checkpoint summary emitted when the segment paused at `stepLimit`. */
  replyText: string;
}

const BLOCKING_USER_REQUEST_RE =
  /\b(?:what\s+(?:astra|i)\s+needs?\s+from\s+you|need(?:s)?\s+your\s+(?:input|decision|approval|confirmation|help)|can\s+you\s+(?:check|confirm|choose|decide|run|provide|tell\s+me)|could\s+you\s+(?:check|confirm|choose|decide|run|provide)|would\s+you\s+like\s+(?:me\s+to|to)|please\s+(?:confirm|choose|decide|provide|check|let\s+me\s+know)|which\s+option\s+would\s+you|waiting\s+(?:on|for)\s+your\s+(?:input|decision|go-ahead|reply))\b/i;

/**
 * Returns true when a step-limit checkpoint reply explicitly asks the user a question or
 * requests user action/decision — in which case Astra must pause and wait for the user
 * instead of auto-continuing past their question.
 */
export function replyAsksUserForActionOrDecision(replyText: string): boolean {
  const trimmed = replyText.trim();
  if (!trimmed) return false;
  if (BLOCKING_USER_REQUEST_RE.test(trimmed)) return true;
  // Check the closing paragraph/line for a direct question aimed at the user.
  const tailLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3);
  return tailLines.some((line) => line.endsWith("?"));
}

/**
 * Pure eligibility gate deciding whether a text turn that reached the per-segment tool-step
 * ceiling should automatically queue the next bounded continuation segment.
 */
export function shouldAutoContinueStepLimitedTurn(
  input: StepLimitContinuationDecisionInput,
): boolean {
  if (input.aborted || input.spoken || input.dryRun) return false;
  if (input.isEvent && !input.isContinuation) return false;
  if (input.isEmptyRetry) return false;
  if (input.maxAutoContinuations <= 0 || input.continuationIndex >= input.maxAutoContinuations) {
    return false;
  }
  if (input.stepsExecuted < input.stepLimit) return false;
  if (input.successfulToolCalls < 2) return false;
  if (input.loopGuardBreaks > 0) return false;
  if (input.userDeclined) return false;
  if (input.hasPendingFollowUp) return false;
  if (input.hasWaitingUserMessage) return false;
  if (replyAsksUserForActionOrDecision(input.replyText)) return false;
  return true;
}

/** Parses tool call arguments uniformly into a plain JSON object. */
export function parseToolCallArguments(
  rawJson?: string,
  preParsed?: Record<string, unknown>,
): Record<string, unknown> {
  if (preParsed && typeof preParsed === "object" && !Array.isArray(preParsed)) {
    return preParsed;
  }
  try {
    const parsed = JSON.parse(rawJson || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty params on malformed JSON.
  }
  return {};
}

const DECLINED_OR_REFUSED_TOOL_RESULT_RE =
  /^(?:The user said no\b|Not done\.|Refused\b|Closed-world resolver rejected\b)/i;

const FAILED_TOOL_RESULT_RE =
  /^(?:That failed(?::| at step \d+ of \d+)|Error:|Failed to\b|Could not\b|Stopped before it finished\b|Not saved\b|Not run\b|Exit code \S+ \(failed\)|It was stopped after running too long|No open window matches|That window is gone|Nothing was (?:set|added|removed|listed|closed|changed|copied|pressed|clicked|typed|filled in|sent|scrolled|heard)|That time could not be understood|No player is open|No running mission|Nothing running has the id|No memory has the id|No installed application matches|There is nothing unused|No phone is (?:paired|in reach)|No machine is called|No other machines have been added|No control matches|Several controls match|This program does not describe)/i;

const INLINE_TOOL_CALL_MARKUP_RE =
  /<tool_call\b|<\/tool_call>|<function=|<\|\s*tool_call\b|<\|\s*call\s*\|>/i;

const INLINE_TOOL_CALL_STRIP_RE =
  /(?:<tool_call\b[\s\S]*?(?:<\/tool_call>|$)|<function=[\s\S]*?(?:<\/function>|$)|<\|\s*tool_call\b[\s\S]*?(?:tool_call\s*\|>|$)|<\|\s*call\s*\|>[\s\S]*$)/gi;

/**
 * Returns true when raw assistant text contains unexecuted inline tool-call markup
 * (e.g. Qwen/Muse `<tool_call>` / `<function=`, Gemma `<|tool_call>` / `<|call|>`).
 */
export function containsInlineToolCallMarkup(text: string): boolean {
  if (!text) return false;
  return INLINE_TOOL_CALL_MARKUP_RE.test(text);
}

/** Strips unexecuted inline tool-call markup blocks from assistant text. */
export function stripInlineToolCallMarkup(text: string): string {
  if (!text || !INLINE_TOOL_CALL_MARKUP_RE.test(text)) return text;
  return text.replace(INLINE_TOOL_CALL_STRIP_RE, "").trim();
}

const SPECULATIVE_PRE_TOOL_NARRATION_RE =
  /^(?:(?:sure|okay|ok|alright|got it|yes|yep|yeah|of course|no problem|understood|hold on|one moment|one sec(?:ond)?|just a moment|hang on)\s*[,!:.-]\s*)*(?:(?:i(?:'m| am|'ll| will|'ve| have)?|astra(?:'s| is|'ll| will| has)?|let me|going to|gonna|about to|now)\s+(?:just\s+|quickly\s+|now\s+)?(?:checking|check|looking|look|searching|search|reading|read|opening|open|running|run|executing|execute|deleting|delete|removing|remove|writing|write|editing|edit|updating|update|saving|save|remembering|remember|sending|send|posting|post|uploading|upload|downloading|download|installing|install|starting|start|stopping|stop|pausing|pause|resuming|resume|skipping|skip|playing|play|setting|set|adding|add|creating|create|calling|call|fetching|fetch|trying|try|doing|do|fixing|fix|moving|move|copying|copy|closing|close|pressing|press|clicking|click|typing|type|scrolling|scroll|locking|lock|switching|switch|toggling|toggle)\b|(?:checking|looking up|searching|reading|opening|running|executing|deleting|removing|writing|editing|updating|saving|remembering|sending|posting|uploading|downloading|installing|starting|stopping|pausing|resuming|skipping|playing|setting|adding|creating|calling|fetching|trying|fixing|moving|copying|closing|pressing|clicking|typing|scrolling|locking|switching|toggling|on it|working on it)\b)/i;

const LEADING_MOOD_TAG_RE = /^(?:\s*\[\[[a-z]{3,14}\]\]\s*)+/i;

/**
 * Splits pre-tool text emitted in the same step as a declined/refused/failed tool call into
 * factual sentences worth retaining vs speculative pre-tool action narration that must be
 * discarded so Astra never falsely claims an unexecuted action.
 */
export function splitRetainedAndSpeculativePreToolText(text: string): {
  retained: string;
  discarded: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { retained: "", discarded: "" };
  const moodMatch = LEADING_MOOD_TAG_RE.exec(trimmed);
  const leadingMood = moodMatch ? moodMatch[0].trim() : "";
  const body = moodMatch ? trimmed.slice(moodMatch[0].length).trim() : trimmed;
  if (!body) return { retained: "", discarded: trimmed };

  const sentences = body
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const sentence of sentences) {
    if (SPECULATIVE_PRE_TOOL_NARRATION_RE.test(sentence)) {
      dropped.push(sentence);
    } else {
      kept.push(sentence);
    }
  }
  if (kept.length === 0) {
    return { retained: "", discarded: trimmed };
  }
  const retainedBody = kept.join(" ");
  return {
    retained: leadingMood ? `${leadingMood} ${retainedBody}` : retainedBody,
    discarded: dropped.join(" "),
  };
}

/**
 * Returns true when a tool execution result represents a permission decline, Hands-Off refusal,
 * or policy rejection where no side effect was performed (meaning any speculative pre-tool
 * narration emitted alongside the call must be discarded rather than prepended to the refusal).
 */
export function isDeclinedOrRefusedToolResult(resultText: string): boolean {
  if (!resultText) return false;
  return DECLINED_OR_REFUSED_TOOL_RESULT_RE.test(resultText.trim());
}

/**
 * Returns true when a tool execution result reports that the requested tool action failed
 * or found no target to act on (e.g. `"That failed: ..."`, `"Exit code 127 (failed)..."`,
 * `"No player is open, so there is nothing to control."`).
 */
export function isFailedToolResult(resultText: string): boolean {
  if (!resultText) return false;
  return FAILED_TOOL_RESULT_RE.test(resultText.trim());
}

/** Returns true when a tool execution result is declined, refused, or failed. */
export function isDeclinedOrFailedToolResult(resultText: string): boolean {
  return isDeclinedOrRefusedToolResult(resultText) || isFailedToolResult(resultText);
}

/**
 * Returns true when a tool execution record represents a declined, refused, failed, errored,
 * unknown, or cancelled tool call where speculative pre-tool narration must not be kept.
 */
export function isDeclinedOrFailedToolExecution(
  exec: Pick<SharedToolExecutionRecord, "status" | "resultText">,
): boolean {
  if (exec.status === "error" || exec.status === "unknown" || exec.status === "cancelled") {
    return true;
  }
  return isDeclinedOrFailedToolResult(exec.resultText);
}

/** Formats an unknown-tool error uniformly across all backends. */
export function formatUnknownToolError(realName: string): string {
  return `That failed: unknown tool "${realName}".`;
}

/** Formats a thrown tool handler error uniformly across all backends. */
export function formatToolError(error: unknown): string {
  return `That failed: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Runs the canonical multi-step agentic tool loop shared across every inference backend.
 */
const REPEAT_WORD_COUNTS: Readonly<Record<string, number>> = {
  once: 1,
  one: 1,
  twice: 2,
  two: 2,
  couple: 2,
  thrice: 3,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const MAX_REQUESTED_REPEAT_COUNT = 10;

const SOUND_ACTION_DEDUP_ONLY = new Set([
  "next",
  "previous",
  "prev",
  "play",
  "pause",
  "play_pause",
  "stop",
  "mute",
  "unmute",
]);

const READ_ONLY_DEDUP_EXEMPT_TOOLS = new Set([
  "read_file",
  "web_search",
  "read_web_page",
  "recall",
  "find_apps",
  "ship_status",
  "calculate",
  "weather",
  "find_files",
  "look_at_screen",
  "self_check",
  "listen_to_pc",
  "notifications",
  "search_connectors",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
  "rlm_python_repl",
  "spawn_scout",
  "list_files",
  "get_time",
]);

const READ_ONLY_SUB_ACTIONS = new Set(["list", "status", "get", "read", "show"]);

const WORKSPACE_MUTATION_TOOLS = new Set([
  "write_file",
  "edit_file",
  "patch_file",
  "apply_patch",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "mkdir",
  "batch_organize",
  "tidy_storage",
  "repair_part",
]);

const DEDUP_FAILED_OUTPUT_RE = /^(?:FAIL(?:\s*\(|\s*:|\b)|FAILED\b)/;

function hasNonEmptyStringParam(params: Record<string, unknown>, key: string): boolean {
  const value = params[key];
  return typeof value === "string" && value.trim().length > 0;
}

function isReadOnlyToolCallForDedup(
  lowerTool: string,
  params: Record<string, unknown>,
): boolean {
  if (READ_ONLY_DEDUP_EXEMPT_TOOLS.has(lowerTool)) return true;
  const action =
    typeof params["action"] === "string" ? params["action"].trim().toLowerCase() : "";
  if (lowerTool === "sound") {
    return action === "now_playing" || action === "get_volume" || action === "status";
  }
  if (lowerTool === "agenda") {
    return action === "" || READ_ONLY_SUB_ACTIONS.has(action);
  }
  if (lowerTool === "missions") {
    if (
      hasNonEmptyStringParam(params, "stop") ||
      hasNonEmptyStringParam(params, "resume") ||
      hasNonEmptyStringParam(params, "pin") ||
      hasNonEmptyStringParam(params, "note") ||
      params["unpin"] === true
    ) {
      return false;
    }
    return action === "" || READ_ONLY_SUB_ACTIONS.has(action);
  }
  if (lowerTool === "reminders") {
    if (hasNonEmptyStringParam(params, "cancel") || hasNonEmptyStringParam(params, "move")) {
      return false;
    }
    return action === "" || READ_ONLY_SUB_ACTIONS.has(action);
  }
  if (lowerTool === "windows") {
    return action === "" || READ_ONLY_SUB_ACTIONS.has(action);
  }
  if (lowerTool === "clipboard") {
    return action === "read" || action === "get";
  }
  if (lowerTool === "operate") {
    return action === "inspect" || action === "list";
  }
  return false;
}

function canonicalizeStableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeStableJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeStableJson(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function parseRepeatCountToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (/^\d+$/.test(clean)) {
    const n = Number.parseInt(clean, 10);
    return Number.isFinite(n) && n >= 1 ? Math.min(MAX_REQUESTED_REPEAT_COUNT, n) : null;
  }
  return REPEAT_WORD_COUNTS[clean] ?? null;
}

/**
 * Extracts an explicit repeat count requested by the user for an action in a single turn
 * (e.g. `"skip 3 tracks"`, `"skip two songs"`, `"twice"`, `"3 times"`). Defaults to `1`.
 */
export function extractRequestedRepeatCount(
  userPrompt: string | undefined,
  toolName: string,
  params: Record<string, unknown>,
): number {
  const prompt = (userPrompt ?? "").trim();
  if (!prompt) return 1;
  const lowerTool = toolName.trim().toLowerCase();
  const actionArg =
    typeof params["action"] === "string" ? params["action"].trim().toLowerCase() : "";

  if (lowerTool === "sound" && (actionArg === "next" || actionArg === "previous" || actionArg === "prev")) {
    const skipMatch =
      /\b(?:skip|jump|advance|forward|back|previous|prev)(?:\s+ahead|\s+back)?\s+(?:a\s+couple\s+of|(\d+|two|three|four|five|six|seven|eight|nine|ten))\s+(?:tracks?|songs?|times?)\b/i.exec(
        prompt,
      );
    if (skipMatch) {
      if (/\ba\s+couple\s+of\b/i.test(skipMatch[0])) return 2;
      const parsed = parseRepeatCountToken(skipMatch[1]);
      if (parsed !== null) return parsed;
    }
  }

  const genericRepeatMatch =
    /\b(?:repeat|do\s+(?:it|that|this))\s+(twice|thrice|(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+times?)\b/i.exec(
      prompt,
    ) ??
    /\b(twice|thrice)\b/i.exec(prompt) ??
    /\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+times\b/i.exec(prompt);
  if (genericRepeatMatch) {
    const tok = genericRepeatMatch[2] ?? genericRepeatMatch[1] ?? "";
    const firstWord = tok.trim().split(/\s+/)[0];
    const parsed = parseRepeatCountToken(firstWord);
    if (parsed !== null) return parsed;
  }

  return 1;
}

/**
 * Computes a deterministic per-turn deduplication key for a tool call.
 * For `sound`, playback actions deduplicate strictly by `action` (ignoring extraneous
 * stray parameters like `level: 40`), while `set_volume` keys on `(action, level)`.
 */
export function buildToolActionDedupKey(
  toolName: string,
  params: Record<string, unknown>,
): string | null {
  const lowerTool = toolName.trim().toLowerCase();
  if (!lowerTool) return null;
  if (isReadOnlyToolCallForDedup(lowerTool, params)) return null;
  if (lowerTool === "sound") {
    const actionArg =
      typeof params["action"] === "string" ? params["action"].trim().toLowerCase() : "";
    if (SOUND_ACTION_DEDUP_ONLY.has(actionArg)) {
      return `sound:${actionArg}`;
    }
    if (actionArg === "set_volume") {
      return `sound:set_volume:${canonicalizeStableJson(params["level"] ?? params["volume"] ?? null)}`;
    }
  }
  if (lowerTool === "run_command") {
    const rawCommand = typeof params["command"] === "string" ? params["command"].trim() : "";
    if (rawCommand) {
      const rawCwd = typeof params["cwd"] === "string" ? params["cwd"].trim() : "";
      return `run_command:${canonicalizeStableJson({
        command: rawCommand,
        ...(rawCwd ? { cwd: rawCwd } : {}),
      })}`;
    }
  }
  return `${lowerTool}:${canonicalizeStableJson(params)}`;
}

export async function runSharedToolLoop(
  options: SharedToolLoopOptions,
): Promise<SharedToolLoopResult> {
  const maxToolSteps = resolveMaxToolSteps(options.maxToolSteps);
  const functions = options.functions;
  const hasFunctions = Boolean(functions && Object.keys(functions).length > 0);
  const baseMaxTokens = options.maxTokens ?? 1_024;
  const modelResponseParts: ChatModelResponse["response"] = options.modelResponseParts ?? [];
  const resolveToolName = options.resolveToolName ?? ((wireName: string) => wireName);

  let finalAssistantText = "";
  let stepsExecuted = 0;
  let toolStepsExecuted = 0;
  let usedWrapUp = false;
  let usedEmptyReplyRecovery = false;
  let usedFoldedEchoRecovery = false;
  let usedNoToolsDirectRetry = false;
  let foldedEchoFallbackUsed = false;
  let paramGuardRecoveries = 0;
  let finalTruncatedByLength = false;
  let exhaustedToolSteps = false;
  let endedByBudget = false;
  let lastToolStepHadError = false;
  let lastToolNames: string[] = [];
  let lastToolResultTexts: string[] = [];
  const maxParamGuardRecoveries =
    typeof options.maxParamGuardRecoveries === "number" &&
    Number.isFinite(options.maxParamGuardRecoveries) &&
    options.maxParamGuardRecoveries >= 0
      ? Math.trunc(options.maxParamGuardRecoveries)
      : DEFAULT_MAX_PARAM_GUARD_RECOVERIES;
  const completedActionCounts = new Map<string, number>();
  const lastCompletedActionResult = new Map<string, string>();
  const foldTracker = options.contextFolding
    ? (options.contextFolding.tracker ??
      new ContextFoldTracker({
        ...(options.contextFolding.preRotCeilingTokens !== undefined
          ? { preRotCeilingTokens: options.contextFolding.preRotCeilingTokens }
          : {}),
      }))
    : null;

  const recordStepText = (stepResult: SharedModelStepResult): void => {
    const cleanText = stripFoldedBranchMarkup(stepResult.text);
    if (!cleanText) return;
    if (!stepResult.textAlreadyStreamed) {
      options.onTextChunk?.(cleanText);
    }
    finalAssistantText += cleanText;
    modelResponseParts.push(cleanText);
    options.onStepTextCommitted?.(cleanText);
  };

  const appendTruncationNotice = (): void => {
    const notice = "\n\n[Response truncated at the output token limit.]";
    finalTruncatedByLength = true;
    options.onTextChunk?.(notice);
    finalAssistantText += notice;
    modelResponseParts.push(notice);
    options.onStepTextCommitted?.(notice);
  };

  const inspectToolCallArguments = (
    call: SharedToolCall,
  ): { ok: true; params: Record<string, unknown> } | { ok: false; reason: string } => {
    if (call.malformedArguments === true) {
      return {
        ok: false,
        reason: "tool arguments were truncated or invalid JSON",
      };
    }
    if (typeof call.argumentsJson === "string") {
      const trimmed = call.argumentsJson.trim();
      if (trimmed.length > 0) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return { ok: true, params: parsed as Record<string, unknown> };
          }
          return { ok: false, reason: "tool arguments must decode to a JSON object" };
        } catch {
          return { ok: false, reason: "tool arguments were truncated or invalid JSON" };
        }
      }
    }
    if (call.params && typeof call.params === "object" && !Array.isArray(call.params)) {
      return { ok: true, params: call.params };
    }
    return { ok: true, params: {} };
  };

  const emitSafeFoldFallback = (): SharedModelStepResult => {
    foldedEchoFallbackUsed = true;
    if (!finalAssistantText.trim()) {
      options.onTextChunk?.(FOLDED_BRANCH_ECHO_SAFE_FALLBACK);
      finalAssistantText = FOLDED_BRANCH_ECHO_SAFE_FALLBACK;
    }
    return { text: "", toolCalls: [], textAlreadyStreamed: true };
  };

  const inspectStepForFoldEcho = (
    stepResult: SharedModelStepResult,
    isWrapUp: boolean,
  ): {
    sanitized: SharedModelStepResult;
    isEchoOnly: boolean;
    hasToolCalls: boolean;
  } => {
    const rawText = stepResult.text ?? "";
    const hadMarkup =
      stepResult.hadFoldedBranchEcho === true ||
      containsFoldedBranchMarkup(rawText) ||
      isFoldedBranchEcho(rawText);
    const cleanedText = stripFoldedBranchMarkup(rawText);
    const hasToolCalls = !isWrapUp && stepResult.toolCalls.length > 0 && hasFunctions;
    const isEchoOnly =
      !hasToolCalls &&
      hadMarkup &&
      (cleanedText.trim().length === 0 || isFoldedBranchEcho(rawText));
    const sanitized: SharedModelStepResult = hadMarkup
      ? {
          ...stepResult,
          text: isEchoOnly ? "" : cleanedText,
          hadFoldedBranchEcho: true,
        }
      : stepResult;
    return { sanitized, isEchoOnly, hasToolCalls };
  };

  const invokeStepWithBoundedEmptyRecovery = async (
    req: Omit<SharedModelStepRequest, "disableThinkingForRecovery" | "foldedBranchEchoRecovery">,
  ): Promise<SharedModelStepResult> => {
    const firstRaw = await options.executeStep({
      ...req,
      disableThinkingForRecovery: false,
      foldedBranchEchoRecovery: false,
    });
    stepsExecuted += 1;

    const firstCheck = inspectStepForFoldEcho(firstRaw, req.isWrapUp);
    if (!options.signal?.aborted && firstCheck.isEchoOnly) {
      usedFoldedEchoRecovery = true;
      const retryRaw = await options.executeStep({
        ...req,
        disableThinkingForRecovery: true,
        foldedBranchEchoRecovery: true,
        maxTokens: Math.max(baseMaxTokens, RECOVERY_MIN_MAX_TOKENS),
      });
      stepsExecuted += 1;
      const retryCheck = inspectStepForFoldEcho(retryRaw, req.isWrapUp);
      if (retryCheck.isEchoOnly || (!retryCheck.hasToolCalls && retryCheck.sanitized.text.trim().length === 0)) {
        return emitSafeFoldFallback();
      }
      return retryCheck.sanitized;
    }

    const first = firstCheck.sanitized;
    const isEmptyVisible = first.text.trim().length === 0;
    const shouldRecover = !options.signal?.aborted && isEmptyVisible && !firstCheck.hasToolCalls;

    if (shouldRecover) {
      usedEmptyReplyRecovery = true;
      const recoveryRaw = await options.executeStep({
        ...req,
        disableThinkingForRecovery: true,
        foldedBranchEchoRecovery: false,
        maxTokens: Math.max(baseMaxTokens, RECOVERY_MIN_MAX_TOKENS),
      });
      stepsExecuted += 1;
      const recoveryCheck = inspectStepForFoldEcho(recoveryRaw, req.isWrapUp);
      if (!options.signal?.aborted && recoveryCheck.isEchoOnly) {
        if (!usedFoldedEchoRecovery) {
          usedFoldedEchoRecovery = true;
          const retryRaw = await options.executeStep({
            ...req,
            disableThinkingForRecovery: true,
            foldedBranchEchoRecovery: true,
            maxTokens: Math.max(baseMaxTokens, RECOVERY_MIN_MAX_TOKENS),
          });
          stepsExecuted += 1;
          const retryCheck = inspectStepForFoldEcho(retryRaw, req.isWrapUp);
          if (retryCheck.isEchoOnly || (!retryCheck.hasToolCalls && retryCheck.sanitized.text.trim().length === 0)) {
            return emitSafeFoldFallback();
          }
          return retryCheck.sanitized;
        }
        return emitSafeFoldFallback();
      }
      return recoveryCheck.sanitized;
    }

    return first;
  };

  for (let step = 0; step < maxToolSteps; step += 1) {
    if (options.signal?.aborted) break;
    if (step > 0 && options.shouldWrapUp?.()) {
      endedByBudget = true;
      break;
    }

    let stepResult: SharedModelStepResult;
    try {
      stepResult = await invokeStepWithBoundedEmptyRecovery({
        step,
        isWrapUp: false,
        allowTools: hasFunctions,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        isPostToolStep: toolStepsExecuted > 0,
        lastToolStepHadError,
        lastToolNames,
        lastToolResultTexts,
      });
    } catch (error) {
      if (
        isStreamingToolParamGuardError(error) &&
        !options.signal?.aborted &&
        hasFunctions &&
        paramGuardRecoveries < maxParamGuardRecoveries
      ) {
        paramGuardRecoveries += 1;
        toolStepsExecuted += 1;
        const realName = resolveToolName(error.wireName || error.functionName);
        const feedback =
          error.kind === "size"
            ? `Tool call aborted: "${realName}" arguments exceeded the ${error.maxBytes}-byte streaming limit. Split large files or edits into smaller sequential chunks (or write a concise file first and then update/append it) instead of sending one oversized payload.`
            : `Tool call aborted: "${realName}" triggered the streaming JSON parameter guard (${error.message}). Emit a compact, valid tool call with smaller/simpler arguments, or answer directly in plain text.`;
        const hasKnownTool = Boolean(functions && functions[realName]);
        if (hasKnownTool) {
          const syntheticCall: SharedToolCall = {
            id: `param_guard_${step}_${paramGuardRecoveries}`,
            wireName: error.wireName || error.functionName,
            argumentsJson: "{}",
            params: {},
          };
          const syntheticStep: SharedModelStepResult = {
            text: "",
            toolCalls: [syntheticCall],
            textAlreadyStreamed: true,
          };
          const syntheticExec: SharedToolExecutionRecord = {
            call: syntheticCall,
            realName,
            params: {},
            resultText: feedback,
            status: "error",
          };
          modelResponseParts.push({
            type: "functionCall",
            name: realName,
            params: {},
            result: feedback,
          });
          options.appendToolTurn(syntheticStep, [syntheticExec]);
        } else {
          options.appendWrapUpPrompt(feedback);
        }
        lastToolStepHadError = true;
        lastToolNames = [realName];
        lastToolResultTexts = [feedback.slice(0, 2048)];
        if (step === maxToolSteps - 1) {
          exhaustedToolSteps = true;
        }
        continue;
      }
      throw error;
    }

    const attemptedToolWhenNoneOffered =
      (!hasFunctions || !functions) &&
      (stepResult.toolCalls.length > 0 ||
        stepResult.attemptedToolWithoutTools === true ||
        containsInlineToolCallMarkup(stepResult.text));
    if (attemptedToolWhenNoneOffered && !usedNoToolsDirectRetry && !options.signal?.aborted) {
      usedNoToolsDirectRetry = true;
      options.onDeclinedToolStep?.(stepResult, []);
      options.appendWrapUpPrompt(NO_TOOLS_DIRECT_ANSWER_NUDGE);
      const directRetry = await invokeStepWithBoundedEmptyRecovery({
        step: step + 1,
        isWrapUp: false,
        allowTools: false,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        isPostToolStep: false,
        lastToolStepHadError: false,
        lastToolNames: [],
        lastToolResultTexts: [],
      });
      recordStepText({
        ...directRetry,
        text: stripInlineToolCallMarkup(directRetry.text),
      });
      break;
    }

    if (stepResult.toolCalls.length === 0 || !hasFunctions || !functions) {
      const cleanRes =
        !hasFunctions || !functions
          ? { ...stepResult, text: stripInlineToolCallMarkup(stepResult.text) }
          : stepResult;
      recordStepText(cleanRes);
      if (cleanRes.truncatedByLength === true) {
        if (
          !options.signal?.aborted &&
          options.appendAssistantMessage &&
          cleanRes.text.trim().length > 0
        ) {
          options.appendAssistantMessage(cleanRes.text);
          options.appendWrapUpPrompt(
            "Your previous reply was cut off at the output token limit. Continue cleanly from exactly where you stopped without repeating earlier text.",
          );
          const cont = await invokeStepWithBoundedEmptyRecovery({
            step: step + 1,
            isWrapUp: false,
            allowTools: false,
            maxTokens: Math.max(baseMaxTokens, RECOVERY_MIN_MAX_TOKENS),
            isPostToolStep: toolStepsExecuted > 0,
            lastToolStepHadError,
            lastToolNames,
            lastToolResultTexts,
          });
          const cleanCont =
            !hasFunctions || !functions
              ? { ...cont, text: stripInlineToolCallMarkup(cont.text) }
              : cont;
          recordStepText(cleanCont);
          if (cleanCont.truncatedByLength === true || cleanCont.text.trim().length === 0) {
            appendTruncationNotice();
          }
        } else {
          appendTruncationNotice();
        }
      }
      break;
    }

    const partsIdxBeforeTools = modelResponseParts.length;
    toolStepsExecuted += 1;

    const limit = Math.max(
      1,
      options.maxParallelFunctionCalls ?? stepResult.toolCalls.length,
    );
    const executions: SharedToolExecutionRecord[] = [];

    for (let idx = 0; idx < stepResult.toolCalls.length; idx += 1) {
      const call = stepResult.toolCalls[idx];
      if (!call) continue;
      const realName = resolveToolName(call.wireName);

      if (options.signal?.aborted) {
        executions.push({
          call,
          realName,
          params: {},
          resultText: "Cancelled before running.",
          status: "cancelled",
        });
        continue;
      }

      if (idx >= limit) {
        executions.push({
          call,
          realName,
          params: {},
          resultText:
            "Skipped: execute one tool call at a time and wait for its result before calling another.",
          status: "skipped-parallel-limit",
        });
        continue;
      }

      const argCheck = inspectToolCallArguments(call);
      const parsedParams = argCheck.ok ? argCheck.params : {};
      const fn = functions[realName];
      let resultText: string;
      let status: SharedToolExecutionRecord["status"];

      if (stepResult.truncatedByLength === true || !argCheck.ok) {
        const why = !argCheck.ok
          ? argCheck.reason
          : "the reply hit the output token limit";
        resultText = `Tool call "${realName}" was NOT executed because ${why}. Emit a smaller, complete tool call or split the work into smaller steps.`;
        status = "error";
      } else if (!fn) {
        resultText = formatUnknownToolError(realName);
        status = "unknown";
      } else {
        const dedupKey =
          options.disableDuplicateActionGuard === true
            ? null
            : buildToolActionDedupKey(realName, parsedParams);
        const allowedCount =
          dedupKey !== null
            ? extractRequestedRepeatCount(options.userPrompt, realName, parsedParams)
            : 1;
        const alreadyCompleted =
          dedupKey !== null ? (completedActionCounts.get(dedupKey) ?? 0) : 0;
        if (dedupKey !== null && alreadyCompleted >= allowedCount) {
          const priorSummary = (lastCompletedActionResult.get(dedupKey) ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 200);
          resultText =
            `Skipped duplicate action: "${realName}" already succeeded ${alreadyCompleted} time(s) this turn` +
            `${priorSummary ? ` (prior result: ${priorSummary})` : ""}. ` +
            "Do not repeat this action again — proceed to the next uncompleted step or finish answering the user.";
          status = "skipped-duplicate";
        } else {
          const cwCheck = resolveClosedWorldToolCall(
            realName,
            parsedParams,
            functions as unknown as Record<string, ClosedWorldToolSchema>,
          );
          if (!cwCheck.ok) {
            resultText = `Closed-world resolver rejected call (${cwCheck.code}): ${cwCheck.reason}`;
            status = "error";
          } else {
            try {
              const rawResult = await fn.handler(parsedParams as never);
              resultText =
                typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? "");
              status = "executed";
              const failedForDedup =
                isDeclinedOrRefusedToolResult(resultText) ||
                isDeclinedOrFailedToolExecution({
                  resultText,
                  status,
                }) ||
                DEDUP_FAILED_OUTPUT_RE.test(resultText.trim());
              if (!failedForDedup) {
                if (dedupKey !== null) {
                  completedActionCounts.set(dedupKey, alreadyCompleted + 1);
                  lastCompletedActionResult.set(dedupKey, resultText);
                }
                if (WORKSPACE_MUTATION_TOOLS.has(realName.trim().toLowerCase())) {
                  for (const key of [...completedActionCounts.keys()]) {
                    if (key.startsWith("run_command:")) {
                      completedActionCounts.delete(key);
                      lastCompletedActionResult.delete(key);
                    }
                  }
                }
              }
            } catch (error) {
              resultText = formatToolError(error);
              status = "error";
            }
          }
        }
      }

      modelResponseParts.push({
        type: "functionCall",
        name: realName,
        params: parsedParams,
        result: resultText,
      });
      executions.push({
        call,
        realName,
        params: parsedParams,
        resultText,
        status,
      });
    }

    const cleanPreToolText = stripFoldedBranchMarkup(stepResult.text);
    const stepHadDeclinedOrRefused = executions.some((e) =>
      isDeclinedOrRefusedToolResult(e.resultText),
    );
    const stepAllDeclinedOrFailed =
      executions.length > 0 && executions.every((e) => isDeclinedOrFailedToolExecution(e));
    if (stepHadDeclinedOrRefused || stepAllDeclinedOrFailed) {
      if (cleanPreToolText.trim().length > 0) {
        const { retained, discarded } = splitRetainedAndSpeculativePreToolText(cleanPreToolText);
        if (retained.length === 0) {
          options.onDeclinedToolStep?.(stepResult, executions);
        } else if (discarded.length > 0) {
          options.onDeclinedToolStep?.(stepResult, executions);
          options.onTextChunk?.(retained);
          finalAssistantText += retained;
          modelResponseParts.splice(partsIdxBeforeTools, 0, retained);
          options.onStepTextCommitted?.(retained);
        } else {
          if (!stepResult.textAlreadyStreamed) {
            options.onTextChunk?.(retained);
          }
          finalAssistantText += retained;
          modelResponseParts.splice(partsIdxBeforeTools, 0, retained);
          options.onStepTextCommitted?.(retained);
        }
      }
    } else if (cleanPreToolText) {
      if (!stepResult.textAlreadyStreamed) {
        options.onTextChunk?.(cleanPreToolText);
      }
      finalAssistantText += cleanPreToolText;
      modelResponseParts.splice(partsIdxBeforeTools, 0, cleanPreToolText);
      options.onStepTextCommitted?.(cleanPreToolText);
    }

    options.appendToolTurn(stepResult, executions);
    lastToolStepHadError = executions.some((e) => e.status !== "executed");
    lastToolNames = executions.map((e) => e.realName);
    lastToolResultTexts = executions.map((e) => e.resultText.slice(0, 4096));

    if (foldTracker && options.contextFolding) {
      for (const exec of executions) {
        foldTracker.recordToolExecution({
          stepIndex: step,
          toolName: exec.realName,
          params: exec.params,
          resultText: exec.resultText,
          status: exec.status,
        });
      }
      const estimatedTokens = options.contextFolding.estimateActiveTokens?.();
      if (
        typeof estimatedTokens === "number" &&
        foldTracker.shouldAutoFold(estimatedTokens, options.contextFolding.contextLimitTokens)
      ) {
        options.contextFolding.foldWireContext?.("pre-rot");
        const foldedRec = foldTracker.foldActiveBranch({ step });
        if (foldedRec) {
          options.contextFolding.onFolded?.(foldedRec);
        }
      }
    }

    if (step === maxToolSteps - 1) {
      exhaustedToolSteps = true;
    }
  }

  // Mandatory tool-free closing wrap-up turn when all tool steps are consumed without a final
  // text reply so no backend ever exits silently with an empty string "".
  if ((exhaustedToolSteps || endedByBudget) && !options.signal?.aborted) {
    usedWrapUp = true;
    options.appendWrapUpPrompt(
      endedByBudget ? (options.wrapUpPrompt?.() ?? BUDGET_WRAP_UP_PROMPT) : CLOSING_WRAP_UP_PROMPT,
    );
    const wrapUpResult = await invokeStepWithBoundedEmptyRecovery({
      step: maxToolSteps,
      isWrapUp: true,
      allowTools: false,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      isPostToolStep: true,
      lastToolStepHadError,
      lastToolNames,
      lastToolResultTexts,
    });
    recordStepText(wrapUpResult);
    if (wrapUpResult.truncatedByLength === true) {
      appendTruncationNotice();
    }
  }

  return {
    text: finalAssistantText,
    modelResponseParts,
    stepsExecuted,
    toolStepsExecuted,
    usedWrapUp,
    usedEmptyReplyRecovery,
    ...(endedByBudget ? { endedBy: "budget" as const } : {}),
    ...(usedFoldedEchoRecovery ? { usedFoldedEchoRecovery: true } : {}),
    ...(usedNoToolsDirectRetry ? { usedNoToolsDirectRetry: true } : {}),
    ...(foldedEchoFallbackUsed ? { foldedEchoFallbackUsed: true } : {}),
    ...(finalTruncatedByLength ? { truncatedByLength: true } : {}),
    ...(paramGuardRecoveries > 0 ? { paramGuardRecoveries } : {}),
    ...(foldTracker ? { contextFoldStats: foldTracker.getStats() } : {}),
  };
}
