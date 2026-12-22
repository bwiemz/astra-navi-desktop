import {
  containsFoldedBranchMarkup,
  isFoldedBranchEcho,
  StreamingFoldBranchStripper,
  stripFoldedBranchMarkup,
} from "../contextFolding.ts";
import { StreamingJsonParamGuard } from "../grammarGuard.ts";
import {
  StreamingToolParamGuardError,
  type SharedModelStepResult,
} from "../sharedToolLoop.ts";
import {
  approxTokens,
  formatProviderStreamError,
  StreamingThinkStripper,
  stripThinkingBlocks,
} from "./thinkingAndMessages.ts";
import type { ChatSessionPromptOptions, OpenAiToolNameMap } from "./types.ts";

export interface ReadOpenAiStepResponseParams {
  res: Response;
  host: string;
  options: ChatSessionPromptOptions;
  nameMap: OpenAiToolNameMap;
  addOutputTokens: (count: number) => void;
  abortStep: (reason: unknown) => void;
  cleanupStepSignal: () => void;
}

export async function readOpenAiStepResponse(
  params: ReadOpenAiStepResponseParams,
): Promise<SharedModelStepResult> {
  const { res, host, options, nameMap, addOutputTokens, abortStep, cleanupStepSignal } = params;
  const contentType = res.headers.get("content-type") ?? "";
  if (!res.body || contentType.includes("application/json")) {
    try {
      const data = (await res.json()) as {
        error?: unknown;
        choices?: {
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      if (data.error !== undefined && data.error !== null) {
        throw new Error(
          `OpenAI-compatible server (${host}) error: ${formatProviderStreamError(data.error)}`,
        );
      }
      const msg = data.choices?.[0]?.message;
      const finishReason =
        typeof data.choices?.[0]?.finish_reason === "string"
          ? data.choices[0].finish_reason
          : null;
      const rawContent = typeof msg?.content === "string" ? msg.content : "";
      const reasoningContent =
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
      if (text) {
        addOutputTokens(approxTokens(text));
        options.onTextChunk?.(text);
      }
      return {
        text,
        reasoning: reasoningContent,
        hadThinking:
          reasoningContent.trim().length > 0 || rawContent.toLowerCase().includes("<think>"),
        ...(hadFoldedBranchEcho ? { hadFoldedBranchEcho: true } : {}),
        toolCalls: calls,
        textAlreadyStreamed: true,
        finishReason,
        truncatedByLength: finishReason === "length",
      };
    } finally {
      cleanupStepSignal();
    }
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
  let currentEventType = "";
  let finishReason: string | null = null;
  let streamError: Error | null = null;
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  const forwardedParamCalls = new Map<number, string>();

  const handleLine = (line: string): void => {
    if (trippedGuardError || streamError) return;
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
    if (
      currentEventType === "error" ||
      (chunk["error"] !== undefined && chunk["error"] !== null)
    ) {
      streamError = new Error(
        `OpenAI-compatible server (${host}) stream error: ${formatProviderStreamError(chunk["error"] ?? chunk)}`,
      );
      return;
    }
    const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    if (!first) return;
    if (typeof first["finish_reason"] === "string" && first["finish_reason"].length > 0) {
      finishReason = first["finish_reason"];
    }
    const delta = first["delta"] as Record<string, unknown> | undefined;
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
      addOutputTokens(approxTokens(reasoningDelta));
      options.onResponseChunk?.({ type: "segment", segmentType: "thought" });
    }

    if (typeof delta["content"] === "string" && delta["content"].length > 0) {
      if (inReasoningSegment) {
        inReasoningSegment = false;
        options.onResponseChunk?.({
          type: "segment",
          segmentType: "thought",
          segmentEndTime: Date.now(),
        });
      }
      const unthink = thinkStripper.push(delta["content"]);
      const visible = unthink.length > 0 ? foldStripper.push(unthink) : "";
      if (visible.length > 0) {
        fullText += visible;
        addOutputTokens(approxTokens(visible));
        options.onTextChunk?.(visible);
      }
    }

    const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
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
        const realName = nameMap.wireToReal.get(acc.name) ?? acc.name;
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
          abortStep(trippedGuardError);
          break;
        }
        forwardedParamCalls.set(idx, realName);
        options.onFunctionCallParamsChunk?.({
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
      if (trippedGuardError || streamError) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1 && !trippedGuardError && !streamError) {
        handleLine(buffer.slice(0, newlineIdx));
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
      }
      if (trippedGuardError || streamError) break;
    }
    if (!trippedGuardError && !streamError && buffer.trim()) handleLine(buffer);
    if (streamError) throw streamError;
    if (inReasoningSegment) {
      inReasoningSegment = false;
      options.onResponseChunk?.({
        type: "segment",
        segmentType: "thought",
        segmentEndTime: Date.now(),
      });
    }
  } catch (readErr) {
    if (trippedGuardError && !options.signal?.aborted) {
      throw trippedGuardError;
    }
    throw readErr;
  } finally {
    if (trippedGuardError || streamError) {
      await reader.cancel().catch(() => undefined);
    }
    // Always close every forwarded tool-param stream (`done: true`) — including on guard trip
    // or read error — so outer turn-scoped `StreamingJsonParamGuard`s (e.g. in `Brain`) reset
    // cleanly before the next recovered tool step on `callIndex: 0`.
    for (const [idx, fnName] of forwardedParamCalls.entries()) {
      options.onFunctionCallParamsChunk?.({
        callIndex: idx,
        functionName: fnName,
        paramsChunk: "",
        done: true,
      });
    }
    reader.releaseLock();
    cleanupStepSignal();
  }

  if (trippedGuardError && !options.signal?.aborted) {
    throw trippedGuardError;
  }

  const thinkTail = thinkStripper.flush();
  const foldTail =
    (thinkTail.length > 0 ? foldStripper.push(thinkTail) : "") + foldStripper.flush();
  if (foldTail.length > 0) {
    fullText += foldTail;
    addOutputTokens(approxTokens(foldTail));
    options.onTextChunk?.(foldTail);
  }

  const toolCalls = [...toolAcc.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, entry]) => entry.name.length > 0)
    .map(([, entry]) => ({
      id: entry.id,
      wireName: entry.name,
      argumentsJson: entry.args || "{}",
    }));

  return {
    text: fullText,
    reasoning: reasoningText,
    hadThinking: reasoningText.trim().length > 0 || thinkStripper.hadThinkBlocks,
    ...(foldStripper.hadFoldedBranch ? { hadFoldedBranchEcho: true } : {}),
    toolCalls,
    textAlreadyStreamed: true,
    finishReason,
    truncatedByLength: finishReason === "length",
  };
}
