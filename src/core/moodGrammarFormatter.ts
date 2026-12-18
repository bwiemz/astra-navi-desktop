import { performance } from "node:perf_hooks";
import { MOODS, type Mood } from "../shared/ipc.ts";
import { validateCustomCharacterReplySlots } from "./characterLayer.ts";
import type { CharacterPersonaOverride } from "./persona.ts";
import { sanitizeSpokenReply, splitCodeBlocks } from "./voice/speechText.ts";

/**
 * Phase v7.3 Prefix GBNF Mood-Tag Grammar & `< 2 ms` Deterministic Voice/Plain Formatter.
 *
 * 1. **Prefix GBNF Mood-Tag Grammar (`buildPrefixMoodGbnfGrammar`):**
 *    Constrains ONLY the leading `[[mood]] ` tag to Astra's closed `MOODS` enum while forbidding
 *    duplicate `[[` / `]]` bracket tags anywhere in the body and leaving natural prose (EN/JA/ZH,
 *    punctuation, single brackets, code fences) unconstrained. Keeps the default system prompt
 *    100% byte-identical.
 * 2. **Deterministic Voice & Plain Formatter (`formatDeterministicVoiceAndPlainReply`):**
 *    Runs in `< 2 ms` CPU (typically `< 0.3 ms`), truncating hallucinated multi-turn speaker
 *    continuations, stripping stray/duplicate mood tags and plain/spoken markdown lists/headings/
 *    emoji, enforcing multilingual `maxSentences` budgets, and validating custom-character
 *    `userAddress` / `displayName` slots.
 */

const MOOD_SET: ReadonlySet<string> = new Set(MOODS);

export interface PrefixMoodGbnfOptions {
  /** Optional subset of `MOODS` allowed for this turn (defaults to all 8 closed `MOODS`). */
  allowedMoods?: readonly Mood[];
}

/**
 * Builds a minimal `llama.cpp` GBNF grammar enforcing exactly one leading `[[mood]] ` prefix
 * from Astra's closed `MOODS` enum and forbidding `[[` / `]]` sequences in the remainder so
 * duplicate/missing mood tags are structurally eliminated while prose remains unconstrained.
 */
export function buildPrefixMoodGbnfGrammar(options: PrefixMoodGbnfOptions = {}): string {
  const moods = (options.allowedMoods && options.allowedMoods.length > 0
    ? options.allowedMoods
    : MOODS
  ).filter((m): m is Mood => MOOD_SET.has(m));
  const effectiveMoods = moods.length > 0 ? moods : MOODS;
  const moodAlternation = effectiveMoods.map((m) => `"${m}"`).join(" | ");
  return [
    `root ::= "[[" mood "]] " first-char body`,
    `mood ::= ${moodAlternation}`,
    `first-char ::= [^\\[\\]\\r\\n \\t]`,
    `body ::= ([^\\[\\]] | "[" ("]" [^\\[\\]] | [^\\[\\]]) | "]" ("[" [^\\[\\]] | [^\\[\\]]))* ("[]" | "[" | "]")?`,
    "",
  ].join("\n");
}

const LEADING_VALID_MOOD_RE = /^\s*\[\[([a-z]{3,12})\]\](?:\s+|$)/i;
const ANY_MOOD_TAG_GLOBAL_RE = /\[\[[a-z]{3,14}\]\]/gi;
const STRAY_DOUBLE_BRACKET_RE = /\[\[|\]\]/g;
const HALLUCINATED_NEXT_TURN_RE =
  /(?:\r?\n){1,}\s*(?:captain|user|owner)\s*:\s*[\s\S]*$/i;
const EMOJI_GLOBAL_RE = /\p{Extended_Pictographic}/gu;
const HEADING_LINE_RE = /^[ \t]{0,3}#{1,6}[ \t]+/gm;
const TABLE_SEP_LINE_RE = /^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/gm;
const TABLE_ROW_LINE_RE = /^[ \t]*\|(.+)\|[ \t]*$/gm;
const BULLET_LIST_LINE_RE = /^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/gm;
const BLOCKQUOTE_LINE_RE = /^[ \t]*>[ \t]?/gm;
const BOLD_RE = /\*\*([^*\n]+)\*\*/g;
const UNDER_BOLD_RE = /__([^_\n]+)__/g;
const FENCE_RE = /```(?:[\w+#.-]*\n)?([\s\S]*?)(?:```|$)/g;

export interface MoodTagPrefixValidation {
  readonly valid: boolean;
  readonly mood: Mood | null;
  readonly duplicateMoodCount: number;
  readonly hasStrayBrackets: boolean;
  readonly body: string;
}

/** Validates that a raw model completion begins with exactly one closed-enum `[[mood]]` tag and no duplicates. */
export function validateMoodTagPrefix(rawText: string): MoodTagPrefixValidation {
  const lead = LEADING_VALID_MOOD_RE.exec(rawText);
  const rawMood = lead?.[1]?.toLowerCase() ?? null;
  const mood = rawMood && MOOD_SET.has(rawMood) ? (rawMood as Mood) : null;
  const body = lead ? rawText.slice(lead[0].length) : rawText;
  const extraMoods = body.match(ANY_MOOD_TAG_GLOBAL_RE) ?? [];
  const hasStrayBrackets = STRAY_DOUBLE_BRACKET_RE.test(body);
  STRAY_DOUBLE_BRACKET_RE.lastIndex = 0;
  return {
    valid: mood !== null && extraMoods.length === 0 && !hasStrayBrackets,
    mood,
    duplicateMoodCount: extraMoods.length,
    hasStrayBrackets,
    body,
  };
}

/**
 * Strips hallucinated trailing speaker turns and duplicate/stray `[[...]]` mood tags, optionally
 * ensuring a single valid leading `[[mood]]` tag from `MOODS`.
 */
export function ensureSingleLeadingMoodTag(
  rawText: string,
  options: { defaultMood?: Mood; includeLeadingTag?: boolean } = {},
): { text: string; mood: Mood; repaired: boolean } {
  const defaultMood = options.defaultMood ?? "neutral";
  const includeTag = options.includeLeadingTag ?? true;
  const working = rawText.replace(HALLUCINATED_NEXT_TURN_RE, "").trimEnd();
  const check = validateMoodTagPrefix(working);
  const chosenMood: Mood = check.mood ?? defaultMood;
  let body = check.body
    .replace(ANY_MOOD_TAG_GLOBAL_RE, "")
    .replace(STRAY_DOUBLE_BRACKET_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]+/gm, (m) => (m.length > 0 ? "" : m))
    .trim();
  if (!body && working.trim()) {
    body = working.replace(ANY_MOOD_TAG_GLOBAL_RE, "").replace(STRAY_DOUBLE_BRACKET_RE, "").trim();
  }
  const formatted = includeTag ? `[[${chosenMood}]] ${body}`.trim() : body;
  return {
    text: formatted,
    mood: chosenMood,
    repaired: formatted !== rawText,
  };
}

/** Counts sentences in prose (matching Astra's EN/JA/ZH boundary rules; decimals & filenames stay intact). */
export function countDeterministicSentences(text: string): number {
  const { outside } = splitCodeBlocks(text);
  return splitProseSentences(outside).length;
}

function splitProseSentences(prose: string): string[] {
  const cleaned = prose.trim();
  if (!cleaned) return [];
  // Protect inline code spans during splitting without modifying them in the kept text.
  const placeholders: string[] = [];
  const masked = cleaned.replace(/`[^`\n]*`/g, (match) => {
    const idx = placeholders.push(match) - 1;
    return `\uE000${idx}\uE001`;
  });
  const rawParts = masked
    .split(/(?<=[.!?])\s+|(?<=[。！？])\s*(?=[^\s。！？」』”’）)])|\n+/u)
    .map((part) => part.trim())
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
  return rawParts.map((part) =>
    part.replace(/\uE000(\d+)\uE001/g, (_m, i: string) => placeholders[Number(i)] ?? ""),
  );
}

function trimProseToMaxSentences(prose: string, maxSentences: number): string {
  if (maxSentences <= 0) return "";
  const sentences = splitProseSentences(prose);
  if (sentences.length <= maxSentences) return prose;
  const kept = sentences.slice(0, maxSentences);
  const isCjk = kept.every((s) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s));
  return kept.join(isCjk ? "" : " ");
}

function stripPlainMarkdownFromProse(
  prose: string,
  stripListsAndInlineMarkup: boolean,
): string {
  let out = prose
    .replace(EMOJI_GLOBAL_RE, "")
    .replace(TABLE_SEP_LINE_RE, "")
    .replace(TABLE_ROW_LINE_RE, (_m, inner: string) =>
      inner
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .join(", "),
    )
    .replace(HEADING_LINE_RE, "");

  if (stripListsAndInlineMarkup) {
    out = out
      .replace(BULLET_LIST_LINE_RE, "")
      .replace(BLOCKQUOTE_LINE_RE, "")
      .replace(BOLD_RE, "$1")
      .replace(UNDER_BOLD_RE, "$1");
  }

  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface DeterministicVoiceFormatOptions {
  /** `"spoken"` enforces speakable formatting (strips lists/bullets/inline backticks); `"plain"` strips headings/tables/emoji while preserving code blocks. */
  mode?: "spoken" | "plain";
  /** Maximum prose sentences allowed outside fenced code blocks (`undefined` = unlimited). */
  maxSentences?: number;
  /** Strip stray markdown lists/bullets/bold even in plain mode (default: true when mode === "spoken"). */
  stripListsAndMarkup?: boolean;
  /** Optional active custom character override for deterministic `userAddress` / `displayName` slot validation. */
  characterOverride?: CharacterPersonaOverride;
  /** Preserve leading `[[mood]]` prefix if present (default: false — Brain's MoodStream handles the tag separately). */
  preserveLeadingMoodTag?: boolean;
}

export interface DeterministicVoiceFormatResult {
  readonly text: string;
  readonly changed: boolean;
  readonly sentenceCount: number;
  readonly sentencesTrimmed: boolean;
  readonly duplicateMoodsRemoved: boolean;
  readonly slotRepaired: boolean;
  readonly latencyMs: number;
}

/**
 * `< 2 ms` deterministic voice & plain reply formatter:
 * - Truncates hallucinated trailing speaker turns (`\n\nCaptain: ...`).
 * - Strips stray/duplicate `[[mood]]` tags.
 * - Strips emoji, markdown headings, pipe tables, and (in spoken/list-strip mode) markdown
 *   bullets/numbered lists/bold/inline backticks while preserving fenced code blocks intact.
 * - Enforces `maxSentences` deterministically across EN/JA/ZH.
 * - Validates custom-character `userAddress` & `displayName` slots.
 */
export function formatDeterministicVoiceAndPlainReply(
  rawText: string,
  options: DeterministicVoiceFormatOptions = {},
): DeterministicVoiceFormatResult {
  const startedAt = performance.now();
  const mode = options.mode ?? "plain";
  const stripLists = options.stripListsAndMarkup ?? mode === "spoken";
  const preserveMood = options.preserveLeadingMoodTag === true;

  if (!rawText.trim()) {
    return {
      text: rawText,
      changed: false,
      sentenceCount: 0,
      sentencesTrimmed: false,
      duplicateMoodsRemoved: false,
      slotRepaired: false,
      latencyMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  let leadingMoodPrefix = "";
  let working = rawText.replace(HALLUCINATED_NEXT_TURN_RE, "").trimEnd();
  if (preserveMood) {
    const check = validateMoodTagPrefix(working);
    if (check.mood) {
      leadingMoodPrefix = `[[${check.mood}]] `;
      working = check.body;
    }
  }

  const beforeMoodClean = working;
  working = working
    .replace(ANY_MOOD_TAG_GLOBAL_RE, "")
    .replace(STRAY_DOUBLE_BRACKET_RE, "");
  const duplicateMoodsRemoved = working !== beforeMoodClean;

  // Preserve fenced code blocks verbatim while formatting outside prose segments.
  const segments: { kind: "prose" | "fence"; raw: string }[] = [];
  let cursor = 0;
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(working)) !== null) {
    if (match.index > cursor) {
      segments.push({ kind: "prose", raw: working.slice(cursor, match.index) });
    }
    segments.push({ kind: "fence", raw: match[0] });
    cursor = match.index + match[0].length;
  }
  if (cursor < working.length) {
    segments.push({ kind: "prose", raw: working.slice(cursor) });
  }

  let slotRepaired = false;
  let cleaned = segments
    .map((seg) => {
      if (seg.kind === "fence") return seg.raw;
      let prose = stripPlainMarkdownFromProse(seg.raw, stripLists);
      if (options.characterOverride) {
        const slotCheck = validateCustomCharacterReplySlots(prose, options.characterOverride);
        if (slotCheck.repaired) {
          prose = slotCheck.text;
          slotRepaired = true;
        }
      }
      return prose;
    })
    .filter((s) => s.trim().length > 0)
    .join("\n\n")
    .trim();

  if (mode === "spoken") {
    cleaned = sanitizeSpokenReply(cleaned, {
      ...(options.maxSentences !== undefined ? { maxProseSentences: options.maxSentences } : {}),
    });
  }

  let sentencesTrimmed = false;
  if (options.maxSentences !== undefined) {
    const maxS = Math.max(1, Math.trunc(options.maxSentences));
    const currentCount = countDeterministicSentences(cleaned);
    if (currentCount > maxS) {
      let remaining = maxS;
      const trimmedSegs: string[] = [];
      let segCursor = 0;
      FENCE_RE.lastIndex = 0;
      let m2: RegExpExecArray | null;
      while ((m2 = FENCE_RE.exec(cleaned)) !== null) {
        if (m2.index > segCursor && remaining > 0) {
          const part = cleaned.slice(segCursor, m2.index);
          const partCount = splitProseSentences(part).length;
          if (partCount > remaining) {
            trimmedSegs.push(trimProseToMaxSentences(part, remaining));
            remaining = 0;
          } else {
            trimmedSegs.push(part.trim());
            remaining -= partCount;
          }
        }
        trimmedSegs.push(m2[0]);
        segCursor = m2.index + m2[0].length;
      }
      if (segCursor < cleaned.length && remaining > 0) {
        const tail = cleaned.slice(segCursor);
        const tailCount = splitProseSentences(tail).length;
        trimmedSegs.push(tailCount > remaining ? trimProseToMaxSentences(tail, remaining) : tail.trim());
      }
      cleaned = trimmedSegs.filter((s) => s.trim().length > 0).join("\n\n").trim();
      sentencesTrimmed = true;
    }
  }

  const finalText = leadingMoodPrefix ? `${leadingMoodPrefix}${cleaned}`.trim() : cleaned;
  const sentenceCount = countDeterministicSentences(cleaned);
  return {
    text: finalText,
    changed: finalText !== rawText,
    sentenceCount,
    sentencesTrimmed,
    duplicateMoodsRemoved,
    slotRepaired,
    latencyMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

/**
 * Fast O(N) sentence-gate check: returns true when a streamed sentence needs pre-emission hold
 * for deterministic formatting repair (stray `[[` / `]]`, hallucinated next-turn speaker label,
 * or custom-character `userAddress`/`displayName` slot leak).
 */
export function shouldHoldSentenceForFormatRepair(
  sentence: string,
  characterOverride?: CharacterPersonaOverride,
): boolean {
  if (STRAY_DOUBLE_BRACKET_RE.test(sentence)) {
    STRAY_DOUBLE_BRACKET_RE.lastIndex = 0;
    return true;
  }
  STRAY_DOUBLE_BRACKET_RE.lastIndex = 0;
  if (HALLUCINATED_NEXT_TURN_RE.test(sentence)) return true;
  if (characterOverride && validateCustomCharacterReplySlots(sentence, characterOverride).repaired) {
    return true;
  }
  return false;
}
