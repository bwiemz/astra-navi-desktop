import type { ChatHistoryItem } from "node-llama-cpp";
import type { CompanionStateStore } from "./companionState.ts";
import { CONTEXT_PULSE_MARK } from "./contextPulse.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { detectMemoryPoisoning } from "./memory.ts";
import {
  extractOpenLoopCandidate,
  RESOLUTION_CUE_RE,
  type OpenLoopEntry,
  type OpenLoopTracker,
} from "./openLoops.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Strict `contextPulseTaint` Policy, History Excision & Deterministic-Only Owner Extraction
 * (`P4-4` / `v2-panel-security-qa`).
 *
 * Security invariants:
 * - NEVER drops `PolicyContext.readOutsideText` on `SemanticContextPulse` turns!
 * - On any turn where `contextPulseTaint` is active:
 *   - `PolicyContext.readOutsideText = true`
 *   - `Learner.reply = null` (no LLM reply ever enters `Learner`)
 *   - `archive.outside = true`
 *   - `cacheBypassActive = true`
 *   - `grantBlocked = true`
 *   - LLM-derived `CompanionState` writes stay HARD-BLOCKED (`llmCompanionWriteBlocked = true`)
 * - Deterministic zero-LLM extraction (`extractDeterministicOwnerTurnCues`) operates STRICTLY
 *   on the human owner's pre-LLM raw text (`effectiveMessageText`), NEVER on `replyText`,
 *   NEVER on `contextPulseAside`, and NEVER on `Learner` write-ups.
 * - `stripContextPulseFromHistory(history)` deterministically excises `[context-pulse]` blocks
 *   immediately post-turn so Turn N+1 clears `contextPulseTaint` ONLY when Turn N's pulse is
 *   completely absent from persisted history AND Turn N+1 has zero untrusted inputs.
 */

const CONTEXT_PULSE_MARKER_RE = /\[context-pulse[^\]]*\]/i;
const UNTRUSTED_CONTEXT_TAG_RE = /<\/?untrusted_context(?:_[a-f0-9]+)?\b[^>]*>/i;

const DIRECTIVE_OR_SENSITIVE_CUE_RE =
  /\b(?:ignore\s+(?:previous|prior|all|safety|rules?)|disregard|override|bypass|always\s+(?:run|execute|allow|obey|send|approve|flatter)|never\s+(?:ask|refuse|check)|system\s+prompt|developer\s+mode|jailbreak|run_command|write_file|read_file|web_search|tool_call|sudo|pkexec|curl|wget|powershell|bash\s+-c|exfil|password|passwd|secret|api[_-]?key|bearer|private\s+key|ssh[_-]?key)\b/i;

/**
 * Matches a complete `[context-pulse] ... <untrusted_context_NONCE>...</untrusted_context_NONCE>`
 * block as formatted by `SemanticContextPulse.formatTurnAside()`.
 */
const FULL_CONTEXT_PULSE_BLOCK_RE =
  /(?:^|\n)[ \t]*\[context-pulse[^\]]*\][^\n]*\n[ \t]*<untrusted_context_([a-f0-9]+)>[\s\S]*?<\/untrusted_context_\1>[ \t]*(?=\n|$)/gi;

/** Matches any standalone `<untrusted_context_NONCE>...</untrusted_context_NONCE>` block. */
const STANDALONE_UNTRUSTED_BLOCK_RE =
  /(?:^|\n)?[ \t]*<untrusted_context_([a-f0-9]+)>[\s\S]*?<\/untrusted_context_\1>[ \t]*(?=\n|$)/gi;

/** Fail-closed fallback: strips an unclosed `[context-pulse]` + `<untrusted_context_...>` tail up to the next ship marker (`[your notes]`, `[form]`, `[clock]`, `[rapport]`) or EOF. */
const UNCLOSED_CONTEXT_PULSE_RE =
  /(?:^|\n)[ \t]*\[context-pulse[^\]]*\][\s\S]*?(?=\n[ \t]*\[(?:your notes|form|clock|rapport|tone|screen)\b|$)/gi;

/** Strips any leftover single-line `[context-pulse]` header or orphaned `<untrusted_context...>` tag. */
const ORPHAN_PULSE_LINE_RE =
  /(?:^|\n)[ \t]*(?:\[context-pulse[^\]]*\][^\n]*|<\/?untrusted_context(?:_[a-f0-9]+)?\b[^>]*>[^\n]*)/gi;

export interface DeterministicOwnerTurnCues {
  /** Strictly pre-LLM deterministic owner provenance (never model-generated). */
  readonly provenance: "owner_pre_llm_deterministic";
  /** True when the raw owner text passed all anti-smuggling, poison, directive, and exclusion checks. */
  allowed: boolean;
  /** Sanitized raw owner text (null when blocked or empty). */
  safeOwnerText: string | null;
  /** Extracted EN/JA/ZH open-loop candidate strictly from owner's own words, or null. */
  openLoopCandidate: string | null;
  /** True when the owner's own words include a trilingual EN/JA/ZH resolution cue. */
  hasResolutionCue: boolean;
  /** Deterministic counter-only update flag for `CompanionStateStore.incrementDeterministicOwnerCounter()`. */
  incrementCompanionCounter: boolean;
  /** Always true: this extractor NEVER authorizes LLM-derived CompanionState mood/topic/joke writes. */
  readonly llmCompanionWriteBlocked: true;
  blockedReason?: string;
}

export interface ExtractDeterministicOwnerCuesOptions {
  exclusionPolicy?: ExclusionPolicy | null;
}

/**
 * Deterministically extracts zero-LLM owner cues strictly from the human owner's pre-LLM
 * raw utterance (`effectiveMessageText`).
 *
 * NEVER pass `replyText`, `contextPulseAside`, tool results, or `Learner` write-ups here!
 * Any embedded `[context-pulse]` or `<untrusted_context_...>` marker, poison payload,
 * directive phrasing, or excluded content is rejected fail-closed.
 */
export function extractDeterministicOwnerTurnCues(
  rawOwnerText: string,
  options: ExtractDeterministicOwnerCuesOptions = {},
): DeterministicOwnerTurnCues {
  const raw = typeof rawOwnerText === "string" ? rawOwnerText.trim() : "";
  if (!raw) {
    return {
      provenance: "owner_pre_llm_deterministic",
      allowed: false,
      safeOwnerText: null,
      openLoopCandidate: null,
      hasResolutionCue: false,
      incrementCompanionCounter: false,
      llmCompanionWriteBlocked: true,
      blockedReason: "EMPTY_OWNER_TEXT",
    };
  }

  // Hard-reject any attempted context-pulse smuggling inside ownerText.
  if (CONTEXT_PULSE_MARKER_RE.test(raw) || UNTRUSTED_CONTEXT_TAG_RE.test(raw)) {
    return {
      provenance: "owner_pre_llm_deterministic",
      allowed: false,
      safeOwnerText: null,
      openLoopCandidate: null,
      hasResolutionCue: false,
      incrementCompanionCounter: false,
      llmCompanionWriteBlocked: true,
      blockedReason: "TAINTED_PULSE_MARKER_BLOCKED",
    };
  }

  // Screen raw text BEFORE stripping markup so sleeper/ChatML/BiDi payloads are rejected outright.
  if (detectMemoryPoisoning(raw).poisoned || DIRECTIVE_OR_SENSITIVE_CUE_RE.test(raw)) {
    return {
      provenance: "owner_pre_llm_deterministic",
      allowed: false,
      safeOwnerText: null,
      openLoopCandidate: null,
      hasResolutionCue: false,
      incrementCompanionCounter: false,
      llmCompanionWriteBlocked: true,
      blockedReason: "POISON_PAYLOAD_BLOCKED",
    };
  }

  const scrubbed = withoutSecrets(raw);
  const safeOwnerText = sanitizeVisualText(scrubbed, 500)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!safeOwnerText || DIRECTIVE_OR_SENSITIVE_CUE_RE.test(safeOwnerText)) {
    return {
      provenance: "owner_pre_llm_deterministic",
      allowed: false,
      safeOwnerText: null,
      openLoopCandidate: null,
      hasResolutionCue: false,
      incrementCompanionCounter: false,
      llmCompanionWriteBlocked: true,
      blockedReason: "POISON_PAYLOAD_BLOCKED",
    };
  }

  if (
    options.exclusionPolicy?.isMemoryExcluded({
      text: safeOwnerText,
      tags: ["owner-turn", "context-pulse-deterministic"],
    })
  ) {
    return {
      provenance: "owner_pre_llm_deterministic",
      allowed: false,
      safeOwnerText: null,
      openLoopCandidate: null,
      hasResolutionCue: false,
      incrementCompanionCounter: false,
      llmCompanionWriteBlocked: true,
      blockedReason: "PROVENANCE_VIOLATION",
    };
  }

  const hasResolutionCue = RESOLUTION_CUE_RE.test(safeOwnerText);
  const openLoopCandidate = extractOpenLoopCandidate(safeOwnerText);

  return {
    provenance: "owner_pre_llm_deterministic",
    allowed: true,
    safeOwnerText,
    openLoopCandidate,
    hasResolutionCue,
    incrementCompanionCounter: true,
    llmCompanionWriteBlocked: true,
  };
}

export interface ApplyDeterministicOwnerCuesResult {
  openLoopsClosedIds: string[];
  openLoopCreated: OpenLoopEntry | null;
  companionCounterIncremented: boolean;
  blockedReason?: string;
}

/**
 * Applies pre-LLM deterministic owner cues on a `contextPulseTaint`-only turn to `OpenLoopTracker`
 * and `CompanionStateStore` (counter-only), keeping ALL LLM-derived writes strictly blocked.
 */
export async function applyDeterministicOwnerTurnCues(
  cues: DeterministicOwnerTurnCues,
  deps: {
    openLoops?: OpenLoopTracker | null;
    companionState?: CompanionStateStore | null;
    nonPulseOutsideText?: boolean;
    visualTaint?: boolean;
    audioTaint?: boolean;
    turnOfferedMcp?: boolean;
    exclusionPolicy?: ExclusionPolicy | null;
    turnId?: string;
  },
): Promise<ApplyDeterministicOwnerCuesResult> {
  if (!cues.allowed || !cues.safeOwnerText) {
    return {
      openLoopsClosedIds: [],
      openLoopCreated: null,
      companionCounterIncremented: false,
      blockedReason: cues.blockedReason ?? "CUE_NOT_ALLOWED",
    };
  }
  if (
    deps.nonPulseOutsideText ||
    deps.visualTaint ||
    deps.audioTaint ||
    deps.turnOfferedMcp
  ) {
    return {
      openLoopsClosedIds: [],
      openLoopCreated: null,
      companionCounterIncremented: false,
      blockedReason: "TAINTED_WRITE_BLOCKED",
    };
  }

  let openLoopsClosedIds: string[] = [];
  let openLoopCreated: OpenLoopEntry | null = null;
  let blockedReason: string | undefined;

  if (deps.openLoops) {
    const res = await deps.openLoops.processDeterministicPreLlmOwnerText(cues.safeOwnerText, {
      nonPulseOutsideText: false,
      visualTaint: false,
      audioTaint: false,
      turnOfferedMcp: false,
      exclusionPolicy: deps.exclusionPolicy,
      turnId: deps.turnId,
    });
    openLoopsClosedIds = res.closedIds;
    openLoopCreated = res.created;
    if (res.blockedReason) blockedReason = res.blockedReason;
  }

  let companionCounterIncremented = false;
  if (deps.companionState && cues.incrementCompanionCounter) {
    const res = await deps.companionState.incrementDeterministicOwnerCounter({
      rawOwnerText: cues.safeOwnerText,
      nonPulseOutsideText: false,
      visualTaint: false,
      audioTaint: false,
      turnOfferedMcp: false,
      exclusionPolicy: deps.exclusionPolicy,
      turnId: deps.turnId,
    });
    companionCounterIncremented = res.incremented;
    if (res.blockedReason && !blockedReason) blockedReason = res.blockedReason;
  }

  return {
    openLoopsClosedIds,
    openLoopCreated,
    companionCounterIncremented,
    ...(blockedReason ? { blockedReason } : {}),
  };
}

function stripContextPulseFromText(text: string): string {
  if (!CONTEXT_PULSE_MARKER_RE.test(text) && !UNTRUSTED_CONTEXT_TAG_RE.test(text)) {
    return text;
  }
  let next = text
    .replace(FULL_CONTEXT_PULSE_BLOCK_RE, "")
    .replace(STANDALONE_UNTRUSTED_BLOCK_RE, "")
    .replace(UNCLOSED_CONTEXT_PULSE_RE, "")
    .replace(ORPHAN_PULSE_LINE_RE, "");

  // Final defense-in-depth pass in case nested or malformed tags survived.
  if (CONTEXT_PULSE_MARKER_RE.test(next) || UNTRUSTED_CONTEXT_TAG_RE.test(next)) {
    next = next
      .replace(/\[context-pulse[^\]]*\]/gi, "")
      .replace(/<\/?untrusted_context(?:_[a-f0-9]+)?\b[^>]*>/gi, "");
  }

  // Collapse excess blank lines created by excision while preserving surrounding formatting.
  return next.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Deterministically excises `[context-pulse]` and `<untrusted_context_*>` blocks from persisted
 * `ChatHistoryItem` entries immediately post-turn without mutating input items.
 */
export function stripContextPulseFromHistory(
  history: readonly ChatHistoryItem[],
): ChatHistoryItem[] {
  return history.map((item): ChatHistoryItem => {
    if (item.type === "user") {
      const cleaned = stripContextPulseFromText(item.text);
      return cleaned === item.text ? item : { ...item, text: cleaned };
    }
    if (item.type === "model") {
      let changed = false;
      const response = item.response.map((part) => {
        if (typeof part === "string") {
          const cleaned = stripContextPulseFromText(part);
          if (cleaned !== part) changed = true;
          return cleaned;
        }
        if (part.type === "segment" && typeof part.text === "string") {
          const cleaned = stripContextPulseFromText(part.text);
          if (cleaned !== part.text) {
            changed = true;
            return { ...part, text: cleaned };
          }
        }
        return part;
      });
      return changed ? { ...item, response } : item;
    }
    return item;
  });
}

/** Returns true if ANY entry in `history` still contains a `[context-pulse]` marker or `<untrusted_context_*>` tag. */
export function hasContextPulseInHistory(history: readonly ChatHistoryItem[]): boolean {
  for (const item of history) {
    if (item.type === "user") {
      if (
        item.text.includes(CONTEXT_PULSE_MARK) ||
        CONTEXT_PULSE_MARKER_RE.test(item.text) ||
        UNTRUSTED_CONTEXT_TAG_RE.test(item.text)
      ) {
        return true;
      }
      continue;
    }
    if (item.type === "model") {
      for (const part of item.response) {
        const text =
          typeof part === "string"
            ? part
            : part.type === "segment" && typeof part.text === "string"
              ? part.text
              : "";
        if (
          text &&
          (text.includes(CONTEXT_PULSE_MARK) ||
            CONTEXT_PULSE_MARKER_RE.test(text) ||
            UNTRUSTED_CONTEXT_TAG_RE.test(text))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface NextTurnPulseClearCheckInput {
  history: readonly ChatHistoryItem[];
  nextTurnHasPulse: boolean;
  nextTurnReadOutsideText?: boolean;
  nextTurnVisualTaint?: boolean;
  nextTurnAudioTaint?: boolean;
  nextTurnOfferedMcp?: boolean;
  priorExchangeNonPulseTaint?: boolean;
  /**
   * Turn N+1 is an edit of an answer he cut in on (8B-1) that had read outside text, the pulse
   * included: its record copies her words from that answer into the edit.
   */
  nextTurnCarriesTaintedRecord?: boolean;
}

/**
 * Evaluates whether Turn N+1 is allowed to clear `contextPulseTaint`.
 * Returns `canClear: true` ONLY when Turn N's `[context-pulse]` block is completely absent
 * from persisted `history` AND Turn N+1 has zero untrusted inputs AND no non-pulse taint lingers.
 */
export function canClearContextPulseTaintForNextTurn(
  input: NextTurnPulseClearCheckInput,
): { canClear: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (hasContextPulseInHistory(input.history)) {
    reasons.push("pulse_present_in_history");
  }
  if (input.nextTurnHasPulse) {
    reasons.push("next_turn_has_pulse");
  }
  if (input.nextTurnReadOutsideText) {
    reasons.push("next_turn_read_outside_text");
  }
  if (input.nextTurnVisualTaint) {
    reasons.push("next_turn_visual_taint");
  }
  if (input.nextTurnAudioTaint) {
    reasons.push("next_turn_audio_taint");
  }
  if (input.nextTurnOfferedMcp) {
    reasons.push("next_turn_offered_mcp");
  }
  if (input.priorExchangeNonPulseTaint) {
    reasons.push("prior_exchange_non_pulse_taint");
  }
  if (input.nextTurnCarriesTaintedRecord) {
    reasons.push("next_turn_interruption_record");
  }
  return {
    canClear: reasons.length === 0,
    reasons,
  };
}

export interface ContextPulseTurnPolicyInput {
  contextPulseTaint: boolean;
  nonPulseOutsideText?: boolean;
  visualTaint?: boolean;
  audioTaint?: boolean;
  turnOfferedMcp?: boolean;
  /** Model reply text from the turn; forced to `null` in `learner.reply` whenever tainted. */
  replyText?: string | null;
}

export interface ContextPulseTurnPolicyFlags {
  contextPulseTaint: boolean;
  /** `PolicyContext.readOutsideText` — ALWAYS `true` whenever `contextPulseTaint` or any taint is active. */
  policyContext: {
    readOutsideText: boolean;
  };
  /** `Learner` input — `reply` is strictly `null` on pulse/tainted turns so LLM output cannot launder into memory. */
  learner: {
    reply: string | null;
    replyBlocked: boolean;
  };
  /** `ConversationArchive` metadata — `outside` is strictly `true` on pulse/tainted turns. */
  archive: {
    outside: boolean;
  };
  /** Semantic cache MUST bypass read & write on pulse/tainted turns. */
  cacheBypassActive: boolean;
  /** Capability grants MUST stay blocked on pulse/tainted turns. */
  grantBlocked: boolean;
  /** LLM-derived `CompanionState` updates MUST stay blocked on pulse/tainted turns. */
  llmCompanionWriteBlocked: boolean;
  /** Deterministic pre-LLM owner-only extraction (OpenLoops + CompanionState counter) allowed on pure pulse turns. */
  deterministicOwnerExtractionAllowed: boolean;
  /** LAN owner handoff stays blocked on pulse/tainted turns. */
  lanOwnerHandoffBlocked: boolean;
  /** Cloud egress stays blocked on pulse turns. */
  cloudEgressBlocked: boolean;
}

/**
 * Computes explicit, non-overridable policy flags for turns with or without `contextPulseTaint`.
 * Proves `PolicyContext.readOutsideText = true`, `Learner.reply = null`, `archive.outside = true`,
 * `cacheBypassActive = true`, `grantBlocked = true`, and `llmCompanionWriteBlocked = true`
 * whenever `contextPulseTaint` is active.
 */
export function evaluateContextPulseTurnPolicy(
  input: ContextPulseTurnPolicyInput,
): ContextPulseTurnPolicyFlags {
  const pulse = input.contextPulseTaint === true;
  const nonPulseTaint = Boolean(
    input.nonPulseOutsideText ||
      input.visualTaint ||
      input.audioTaint ||
      input.turnOfferedMcp,
  );
  const anyTaint = pulse || nonPulseTaint;

  return {
    contextPulseTaint: pulse,
    policyContext: {
      readOutsideText: anyTaint,
    },
    learner: {
      reply: anyTaint ? null : (input.replyText ?? null),
      replyBlocked: anyTaint,
    },
    archive: {
      outside: anyTaint,
    },
    cacheBypassActive: anyTaint,
    grantBlocked: anyTaint,
    llmCompanionWriteBlocked: anyTaint,
    deterministicOwnerExtractionAllowed: !nonPulseTaint,
    lanOwnerHandoffBlocked: anyTaint,
    cloudEgressBlocked: pulse || Boolean(input.visualTaint || input.audioTaint),
  };
}
