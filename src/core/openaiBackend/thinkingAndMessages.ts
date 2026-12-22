import { estimateTextTokens } from "../contextFit.ts";
import { FOLDED_BRANCH_ECHO_RECOVERY_NUDGE } from "../sharedToolLoop.ts";
import type { WireMessage } from "./types.ts";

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
  private sawVisible = false;
  private trimLeadingAfterThink = false;
  private _hadThinkBlocks = false;

  get hadThinkBlocks(): boolean {
    return this._hadThinkBlocks;
  }

  private emitVisible(text: string): string {
    if (!text) return "";
    if (!this.sawVisible && this.trimLeadingAfterThink) {
      const trimmed = text.replace(/^\s+/, "");
      if (!trimmed) return "";
      this.trimLeadingAfterThink = false;
      this.sawVisible = true;
      return trimmed;
    }
    this.sawVisible = true;
    return text;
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
          if (!this.sawVisible) this.trimLeadingAfterThink = true;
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
        out += this.emitVisible(buf.slice(0, openIdx));
        buf = buf.slice(openIdx + "<think>".length);
        this.inThink = true;
        this._hadThinkBlocks = true;
        continue;
      }

      // Check for a partial `<think>` prefix at the end of the buffer.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1 && buf.length - lastLt < "<think>".length) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think>".startsWith(tail)) {
          out += this.emitVisible(buf.slice(0, lastLt));
          this.pending = buf.slice(lastLt);
          return out;
        }
      }

      out += this.emitVisible(buf);
      return out;
    }
    return out;
  }

  flush(): string {
    if (this.inThink) {
      this.pending = "";
      return "";
    }
    const rest = this.emitVisible(this.pending);
    this.pending = "";
    return rest;
  }
}

export function buildNoThinkRecoveryMessages(messages: readonly WireMessage[]): WireMessage[] {
  const nudge =
    "/no_think\nDo not output internal reasoning or <think> tags. Reply directly with the final answer now.";
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const first = copy[0];
  if (first && first.role === "system") {
    const existing = first.content ?? "";
    first.content = existing.includes("/no_think")
      ? `${existing}\n\nDo not output internal reasoning or <think> tags. Reply directly now.`
      : `${nudge}\n\n${existing}`;
  } else {
    copy.unshift({ role: "system", content: nudge });
  }
  return copy;
}

export function appendUserMessageMergingAdjacent(
  messages: readonly WireMessage[],
  text: string,
): WireMessage[] {
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const last = copy.at(-1);
  if (last && last.role === "user") {
    last.content = last.content ? `${last.content}\n\n${text}` : text;
  } else {
    copy.push({ role: "user", content: text });
  }
  return copy;
}

export function buildFoldedEchoRecoveryMessages(messages: readonly WireMessage[]): WireMessage[] {
  const copy: WireMessage[] = messages.map((msg) => ({ ...msg }));
  const first = copy[0];
  if (first && first.role === "system") {
    const existing = first.content ?? "";
    if (!existing.includes(FOLDED_BRANCH_ECHO_RECOVERY_NUDGE)) {
      first.content = existing
        ? `${existing}\n\n${FOLDED_BRANCH_ECHO_RECOVERY_NUDGE}`
        : FOLDED_BRANCH_ECHO_RECOVERY_NUDGE;
    }
  } else {
    copy.unshift({ role: "system", content: FOLDED_BRANCH_ECHO_RECOVERY_NUDGE });
  }
  return appendUserMessageMergingAdjacent(copy, FOLDED_BRANCH_ECHO_RECOVERY_NUDGE);
}

export function approxTokens(text: string): number {
  return Math.max(1, estimateTextTokens(text));
}

/**
 * True for OpenAI reasoning / GPT-5 series models that require `max_completion_tokens`
 * instead of `max_tokens` (handles optional provider prefixes like `openai/o3` or `openrouter/openai/o3`).
 */
export function usesOpenAiMaxCompletionTokens(modelId: string): boolean {
  const bare = modelId.trim().replace(/^.+\//, "");
  return /^(?:o1|o3|o4)(?:$|[-.])|^gpt-5(?:$|[-.])/i.test(bare);
}

/**
 * False for OpenAI `o1`/`o3`/`o4` reasoning models that reject custom `temperature` values
 * (handles optional provider prefixes like `openai/o3` or `openrouter/openai/o3`).
 */
export function openAiModelSupportsTemperature(modelId: string): boolean {
  const bare = modelId.trim().replace(/^.+\//, "");
  return !/^(?:o1|o3|o4)(?:$|[-.])/i.test(bare);
}

export function formatProviderStreamError(err: unknown): string {
  if (typeof err === "string") return err.slice(0, 200);
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; type?: unknown; code?: unknown };
    if (typeof rec.message === "string" && rec.message.trim()) {
      return rec.message.slice(0, 200);
    }
  }
  try {
    return JSON.stringify(err).slice(0, 200);
  } catch {
    return String(err).slice(0, 200);
  }
}

/** Parses `{"claimed": 0..1}` or `{"claimed": true|false}` from an OpenAI-compatible claim-check reply. */
export function parseClaimDecisionScore(raw: string): number | null {
  // Strip thinking blocks (e.g. Qwen3/DeepSeek `<think>...</think>`) before inspecting the verdict.
  const withoutThinking = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/i, " ")
    .trim();
  const cleaned = withoutThinking
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;

  const candidates: string[] = [cleaned];
  const braceMatches = cleaned.match(/\{[^{}]*\}/g);
  if (braceMatches) {
    // Prefer the last JSON object in case thinking/prose appeared before the final verdict.
    for (let i = braceMatches.length - 1; i >= 0; i -= 1) {
      const m = braceMatches[i];
      if (m) candidates.push(m);
    }
  }
  const outerBrace = /\{[\s\S]*\}/.exec(cleaned);
  if (outerBrace) candidates.push(outerBrace[0]);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const val = (parsed as Record<string, unknown>)["claimed"];
        if (typeof val === "boolean") return val ? 1 : 0;
        if (typeof val === "number" && Number.isFinite(val)) {
          return Math.max(0, Math.min(1, val));
        }
        if (typeof val === "string") {
          const trimmedVal = val.trim();
          const num = Number(trimmedVal);
          if (trimmedVal !== "" && Number.isFinite(num)) return Math.max(0, Math.min(1, num));
          if (/^(?:true|yes)$/i.test(trimmedVal)) return 1;
          if (/^(?:false|no)$/i.test(trimmedVal)) return 0;
        }
      }
    } catch {
      // Try next fallback below.
    }
  }

  if (/^(?:true|yes)\b/i.test(cleaned)) return 1;
  if (/^(?:false|no)\b/i.test(cleaned)) return 0;
  return null;
}
