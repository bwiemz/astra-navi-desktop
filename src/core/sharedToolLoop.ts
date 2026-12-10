import type { ChatModelResponse, ChatSessionModelFunctions } from "node-llama-cpp";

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
 * Concise direct-answer recovery nudge used when a backend must instruct the model in-prompt
 * to skip thinking/reasoning and emit visible text immediately.
 */
export const EMPTY_REPLY_RECOVERY_NUDGE =
  "/no_think\nDo not output internal reasoning or <think> tags. Reply directly with visible text now.";

/** Minimum output token budget granted to the bounded 1-shot empty-reply recovery step. */
export const RECOVERY_MIN_MAX_TOKENS = 1_536;

export interface SharedToolCall {
  /** Wire-level tool call ID (e.g. `call_0`, `toolu_0`, `gem_call_0`). */
  id: string;
  /** Wire-level tool name (mapped back to internal tool name via `resolveToolName`). */
  wireName: string;
  /** Raw serialized JSON arguments for wire protocols using JSON strings (OpenAI / llama-server / MLX). */
  argumentsJson?: string;
  /** Pre-parsed argument object for wire protocols using structured objects (Anthropic / Gemini). */
  params?: Record<string, unknown>;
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
  /** Whether tool definitions may be offered in this model call (`false` during closing wrap-up). */
  allowTools: boolean;
  /** Optional maxTokens override (bumped to `>= RECOVERY_MIN_MAX_TOKENS` during empty-reply recovery). */
  maxTokens?: number;
  /** True once at least one tool turn has completed in the current reply. */
  isPostToolStep: boolean;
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
  /**
   * True when the transport already streamed `text` to `onTextChunk`. When false/omitted and
   * `text` is non-empty, `runSharedToolLoop` forwards `text` to `onTextChunk` uniformly.
   */
  textAlreadyStreamed?: boolean;
}

export interface SharedToolExecutionRecord {
  call: SharedToolCall;
  realName: string;
  params: Record<string, unknown>;
  resultText: string;
  status: "executed" | "unknown" | "error" | "skipped-parallel-limit" | "cancelled";
}

export interface SharedToolLoopOptions {
  /** Tool definitions available for this turn. */
  functions?: ChatSessionModelFunctions;
  /** Maximum tool steps before the mandatory tool-free closing wrap-up turn (default: 14). */
  maxToolSteps?: number;
  /** Optional per-step cap on parallel tool executions (extra calls receive a skipped wire reply). */
  maxParallelFunctionCalls?: number;
  /** Base maxTokens for this turn (used to compute recovery retry headroom). */
  maxTokens?: number;
  /** AbortSignal checked before every step, recovery retry, tool execution, and wrap-up turn. */
  signal?: AbortSignal;
  /** Streaming text callback forwarded uniformly when a step returns non-streamed text. */
  onTextChunk?: (chunk: string) => void;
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
}

export interface SharedToolLoopResult {
  text: string;
  modelResponseParts: ChatModelResponse["response"];
  stepsExecuted: number;
  toolStepsExecuted: number;
  usedWrapUp: boolean;
  usedEmptyReplyRecovery: boolean;
}

/** Validates an optional step-ceiling override, defaulting to `DEFAULT_MAX_TOOL_STEPS` (14). */
export function resolveMaxToolSteps(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 1) {
    return Math.trunc(override);
  }
  return DEFAULT_MAX_TOOL_STEPS;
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
  let exhaustedToolSteps = false;

  const recordStepText = (stepResult: SharedModelStepResult): void => {
    if (!stepResult.text) return;
    if (!stepResult.textAlreadyStreamed) {
      options.onTextChunk?.(stepResult.text);
    }
    finalAssistantText += stepResult.text;
    modelResponseParts.push(stepResult.text);
  };

  const invokeStepWithBoundedEmptyRecovery = async (
    req: Omit<SharedModelStepRequest, "disableThinkingForRecovery">,
  ): Promise<SharedModelStepResult> => {
    const first = await options.executeStep({
      ...req,
      disableThinkingForRecovery: false,
    });
    stepsExecuted += 1;

    const hasToolCalls = !req.isWrapUp && first.toolCalls.length > 0 && hasFunctions;
    const isEmptyVisible = first.text.trim().length === 0;
    const shouldRecover = !options.signal?.aborted && isEmptyVisible && !hasToolCalls;

    if (shouldRecover) {
      usedEmptyReplyRecovery = true;
      const recovery = await options.executeStep({
        ...req,
        disableThinkingForRecovery: true,
        maxTokens: Math.max(baseMaxTokens, RECOVERY_MIN_MAX_TOKENS),
      });
      stepsExecuted += 1;
      return recovery;
    }

    return first;
  };

  for (let step = 0; step < maxToolSteps; step += 1) {
    if (options.signal?.aborted) break;

    const stepResult = await invokeStepWithBoundedEmptyRecovery({
      step,
      isWrapUp: false,
      allowTools: hasFunctions,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      isPostToolStep: toolStepsExecuted > 0,
    });

    recordStepText(stepResult);

    if (stepResult.toolCalls.length === 0 || !hasFunctions || !functions) {
      break;
    }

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

      const parsedParams = parseToolCallArguments(call.argumentsJson, call.params);
      const fn = functions[realName];
      let resultText: string;
      let status: SharedToolExecutionRecord["status"];

      if (!fn) {
        resultText = formatUnknownToolError(realName);
        status = "unknown";
      } else {
        try {
          const rawResult = await fn.handler(parsedParams as never);
          resultText =
            typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? "");
          status = "executed";
        } catch (error) {
          resultText = formatToolError(error);
          status = "error";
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

    options.appendToolTurn(stepResult, executions);

    if (step === maxToolSteps - 1) {
      exhaustedToolSteps = true;
    }
  }

  // Mandatory tool-free closing wrap-up turn when all tool steps are consumed without a final
  // text reply so no backend ever exits silently with an empty string "".
  if (exhaustedToolSteps && !options.signal?.aborted) {
    usedWrapUp = true;
    options.appendWrapUpPrompt(CLOSING_WRAP_UP_PROMPT);
    const wrapUpResult = await invokeStepWithBoundedEmptyRecovery({
      step: maxToolSteps,
      isWrapUp: true,
      allowTools: false,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      isPostToolStep: true,
    });
    recordStepText(wrapUpResult);
  }

  return {
    text: finalAssistantText,
    modelResponseParts,
    stepsExecuted,
    toolStepsExecuted,
    usedWrapUp,
    usedEmptyReplyRecovery,
  };
}
