import type { ChatHistoryItem } from "node-llama-cpp";
import { stripFoldedBranchMarkup } from "../contextFolding.ts";
import { buildOpenAiToolNameMap, type OpenAiToolNameMap } from "../openaiBackend.ts";
import {
  buildThinkingChatTemplateKwargs,
  detectThinkingTemplateFamily,
  doesThinkingStepShiftSystemPrefix,
  isAlwaysThinkingTemplateModel,
  isEffortInSystemPrefixModel,
  THINKING_KWARGS_REJECTION_RE,
} from "../thinkingTemplateControl.ts";
import {
  WORD_LOGIT_BIAS_CARRIER_BRAND,
  type ParsedServerStepTimings,
  type WireMessage,
  type WordLogitBias,
  type WordLogitBiasCarrier,
} from "./types.ts";

export const THINK_REJECTION_RE = THINKING_KWARGS_REJECTION_RE;
export {
  buildThinkingChatTemplateKwargs,
  detectThinkingTemplateFamily,
  doesThinkingStepShiftSystemPrefix,
  isAlwaysThinkingTemplateModel,
  isEffortInSystemPrefixModel,
};

/** Wraps word-level logit bias entries so `LocalEngine.wordBias()` can forward them to `ManagedLlamaChatSession`. */
export function createWordLogitBiasCarrier(
  words: readonly WordLogitBias[],
): WordLogitBiasCarrier {
  return {
    [WORD_LOGIT_BIAS_CARRIER_BRAND]: words.map((entry) => ({
      text: entry.text,
      logit: entry.logit,
    })),
  };
}

function isWordLogitBiasEntry(value: unknown): value is WordLogitBias {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["text"] === "string" &&
    rec["text"].length > 0 &&
    typeof rec["logit"] === "number" &&
    Number.isFinite(rec["logit"])
  );
}

/** Extracts word-level bias entries or a pre-resolved numeric `logit_bias` map from `options.tokenBias`. */
export function resolvePromptBiasInput(raw: unknown): {
  words: readonly WordLogitBias[] | null;
  directMap: Record<string, number> | null;
} {
  if (!raw) return { words: null, directMap: null };
  let evaluated: unknown = raw;
  if (typeof raw === "function") {
    try {
      evaluated = (raw as () => unknown)();
    } catch {
      return { words: null, directMap: null };
    }
  }
  if (!evaluated) return { words: null, directMap: null };
  if (Array.isArray(evaluated)) {
    const words = evaluated.filter(isWordLogitBiasEntry);
    return { words: words.length > 0 ? words : null, directMap: null };
  }
  if (typeof evaluated === "object") {
    const rec = evaluated as Record<string, unknown>;
    const branded = rec[WORD_LOGIT_BIAS_CARRIER_BRAND];
    if (Array.isArray(branded)) {
      const words = branded.filter(isWordLogitBiasEntry);
      return { words: words.length > 0 ? words : null, directMap: null };
    }
    const direct: Record<string, number> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (/^\d+$/.test(k) && typeof v === "number" && Number.isFinite(v)) {
        direct[k] = v;
      }
    }
    if (Object.keys(direct).length > 0) {
      return { words: null, directMap: direct };
    }
  }
  return { words: null, directMap: null };
}

export function extractThoughtTokensBudget(budgets: unknown): number | null {
  if (!budgets || typeof budgets !== "object") return null;
  const raw = (budgets as { thoughtTokens?: unknown }).thoughtTokens;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.trunc(raw));
}

/**
 * Strips `<think>...</think>` blocks and any unclosed trailing `<think>...` block in linear time
 * (preserving ordinary text outside thinking tags).
 */
export function stripThinkingBlocks(raw: string): string {
  if (!raw || !raw.toLowerCase().includes("<think>")) return raw;
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/^\s+/, "");
}

/**
 * Stateful streaming filter that strips `<think>...</think>` blocks even when opening or
 * closing tags arrive split across SSE chunk boundaries.
 */
export class StreamingThinkStripper {
  private inThink = false;
  private pending = "";
  private sawThink = false;

  get hadThinkBlocks(): boolean {
    return this.sawThink;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    let buf = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (buf.length > 0) {
      if (this.inThink) {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf("</think>");
        if (closeIdx !== -1) {
          buf = buf.slice(closeIdx + "</think>".length);
          this.inThink = false;
          continue;
        }
        // Keep up to 7 trailing chars in case `</think>` spans across chunks.
        const keep = Math.min(buf.length, "</think>".length - 1);
        this.pending = buf.slice(buf.length - keep);
        return out;
      }

      const lower = buf.toLowerCase();
      const openIdx = lower.indexOf("<think>");
      if (openIdx !== -1) {
        out += buf.slice(0, openIdx);
        buf = buf.slice(openIdx + "<think>".length);
        this.inThink = true;
        this.sawThink = true;
        continue;
      }

      // Check for a partial `<think>` prefix at the end of the buffer.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1 && buf.length - lastLt < "<think>".length) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think>".startsWith(tail)) {
          out += buf.slice(0, lastLt);
          this.pending = buf.slice(lastLt);
          return out;
        }
      }

      out += buf;
      return out;
    }
    return out;
  }

  flush(): string {
    if (this.inThink) {
      this.pending = "";
      return "";
    }
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}

export function redactToken(text: string, token: string | null): string {
  if (!token) return text;
  return text.split(token).join("[hidden]");
}

export function prependNoThinkRecoveryInstruction(messages: readonly WireMessage[]): WireMessage[] {
  const hint =
    "/no_think\nAnswer directly with visible text (no <think> or reasoning-only output).";
  if (messages[0]?.role === "system" && typeof messages[0].content === "string") {
    const existing = messages[0].content;
    const nextSystem = existing.includes("/no_think")
      ? `${existing}\n\nAnswer directly with visible text (no <think> or reasoning-only output).`
      : `${hint}\n\n${existing}`;
    return [{ ...messages[0], content: nextSystem }, ...messages.slice(1)];
  }
  return [{ role: "system", content: hint }, ...messages];
}

/** Her tools and those of the conversation so far, under the names the server knows them by. */
export function toolNamesOf(
  offered: readonly string[],
  history: readonly ChatHistoryItem[],
): OpenAiToolNameMap {
  const names = new Set(offered);
  for (const item of history) {
    if (item.type !== "model") continue;
    for (const part of item.response) {
      if (typeof part === "object" && part.type === "functionCall") names.add(part.name);
    }
  }
  return buildOpenAiToolNameMap(names);
}

export function historyToWireMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
  nameMap?: OpenAiToolNameMap,
): WireMessage[] {
  const wire: WireMessage[] = [];
  if (systemPrompt.trim()) {
    wire.push({ role: "system", content: systemPrompt });
  }
  let callCounter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const prev = wire.at(-1);
      if (prev && prev.role === "user" && typeof prev.content === "string") {
        prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
      } else {
        wire.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      let pendingTextParts: string[] = [];
      let pendingToolCalls: NonNullable<WireMessage["tool_calls"]> = [];
      let pendingToolResults: WireMessage[] = [];
      const flushPendingTools = (): void => {
        if (pendingToolCalls.length === 0) return;
        wire.push({
          role: "assistant",
          content: pendingTextParts.join("") || null,
          tool_calls: pendingToolCalls,
        });
        wire.push(...pendingToolResults);
        pendingTextParts = [];
        pendingToolCalls = [];
        pendingToolResults = [];
      };
      for (const part of item.response) {
        if (typeof part === "string") {
          const cleanPart = stripFoldedBranchMarkup(part);
          if (cleanPart.length === 0) continue;
          if (pendingToolCalls.length > 0) {
            flushPendingTools();
          }
          pendingTextParts.push(cleanPart);
        } else if (part.type === "functionCall") {
          callCounter += 1;
          const callId = `hist_call_${callCounter}`;
          const wireName = nameMap?.realToWire.get(part.name) ?? part.name;
          pendingToolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: wireName,
              arguments: JSON.stringify(part.params ?? {}),
            },
          });
          pendingToolResults.push({
            role: "tool",
            tool_call_id: callId,
            content:
              typeof part.result === "string"
                ? part.result
                : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (pendingToolCalls.length > 0) {
        flushPendingTools();
      } else if (pendingTextParts.length > 0) {
        wire.push({ role: "assistant", content: pendingTextParts.join("") });
      }
    }
  }
  return wire;
}

export function parseServerStepTimings(
  payload: Record<string, unknown>,
  prev?: ParsedServerStepTimings | null,
): ParsedServerStepTimings | null {
  const timings =
    typeof payload["timings"] === "object" && payload["timings"] !== null
      ? (payload["timings"] as Record<string, unknown>)
      : null;
  const usage =
    typeof payload["usage"] === "object" && payload["usage"] !== null
      ? (payload["usage"] as Record<string, unknown>)
      : null;
  if (!timings && !usage) return prev ?? null;

  const numOrNull = (val: unknown, fallback: number | null): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : fallback;
  const intOrNull = (val: unknown, fallback: number | null): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : fallback;

  let cacheN = intOrNull(timings?.["cache_n"], prev?.cacheN ?? null);
  let promptN = intOrNull(timings?.["prompt_n"], prev?.promptN ?? null);
  const promptMs = numOrNull(timings?.["prompt_ms"], prev?.promptMs ?? null);
  let predictedN = intOrNull(timings?.["predicted_n"], prev?.predictedN ?? null);
  const predictedMs = numOrNull(timings?.["predicted_ms"], prev?.predictedMs ?? null);
  const predictedPerSecond = numOrNull(
    timings?.["predicted_per_second"],
    prev?.predictedPerSecond ?? null,
  );
  const draftN = intOrNull(timings?.["draft_n"], prev?.draftN ?? null);
  const draftNAccepted = intOrNull(timings?.["draft_n_accepted"], prev?.draftNAccepted ?? null);

  if (usage) {
    const details =
      typeof usage["prompt_tokens_details"] === "object" && usage["prompt_tokens_details"] !== null
        ? (usage["prompt_tokens_details"] as Record<string, unknown>)
        : null;
    if (cacheN === null) {
      cacheN = intOrNull(details?.["cached_tokens"], null);
    }
    const usagePrompt = intOrNull(usage["prompt_tokens"], null);
    if (promptN === null && usagePrompt !== null) {
      promptN = cacheN !== null ? Math.max(0, usagePrompt - cacheN) : usagePrompt;
    }
    if (predictedN === null) {
      predictedN = intOrNull(usage["completion_tokens"], null);
    }
  }

  return {
    cacheN,
    promptN,
    promptMs,
    predictedN,
    predictedMs,
    predictedPerSecond,
    draftN,
    draftNAccepted,
  };
}
