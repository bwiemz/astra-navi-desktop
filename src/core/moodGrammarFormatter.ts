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
// One line break and `\s*` hold every further one. `(?:\r?\n)+\s*` tried all ways to share them out,
// which took most of a minute for a few thousand empty lines of a model that was stuck.
const HALLUCINATED_NEXT_TURN_RE =
  /\r?\n\s*(?:captain|user|owner)\s*:\s*[\s\S]*$/i;
const LINE_START_SPEAKER_TURN_RE = /^\s*(?:captain|user|owner)\s*:/i;
const META_COMMENTARY_LINE_RE =
  /\r?\n\s*[（(][^）)\n]{4,100}(?:トーン|返して|おやすみ|note to self|meta note)[^）)\n]{0,40}[）)]\s*$/iu;
const LINE_META_COMMENTARY_RE =
  /^\s*[（(][^）)\n]{4,100}(?:トーン|返して|おやすみ|note to self|meta note)[^）)\n]{0,40}[）)]\s*$/iu;
const COMPACT_GREETING_OR_FAREWELL_RE =
  /^(?:(?:hi|hey|hello|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|bye|goodbye|see\s+you|catch\s+you|gotta\s+head\s+out|heading\s+out|going\s+offline|unplugging|logging\s+off|mute\s+you|put\s+you\s+away)\b|(?:おはよう|こんにちは|こんばんは|おやすみ|またね|じゃあね|バイバイ|寝るね)|(?:你好|早安|晚上好|晚安|拜拜|再见|先走了|下线|关电脑))/i;
const THIRD_PERSON_SLIP_EN_RE =
  /\b(tell|show|ask|give|send|ping|update)\s+me\b|\bwith\s+me\b/gi;
const THIRD_PERSON_SLIP_ZH_RE = /(交给|告诉|问|找)我(?!们)/gu;
const THIRD_PERSON_SLIP_JA_RE = /(?:私|わたし|あたし)(?!たち|達)([にをへ])/gu;
const THIRD_PERSON_SELF_REF_RE = /\bAstra\b|阿斯特拉|アストラ/;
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

/**
 * Returns true when a short conversational greeting or farewell should honor Astra's compact
 * `<= 3` sentence budget deterministically without ever truncating longer technical replies.
 */
export function detectCompactGreetingOrFarewell(userText: string | undefined): boolean {
  if (!userText) return false;
  const trimmed = userText.trim();
  if (trimmed.length === 0 || trimmed.length > 140) return false;
  if (COMPACT_GREETING_OR_FAREWELL_RE.test(trimmed)) return true;
  return /\b(?:bye|goodbye|good\s*night|heading\s+to\s+bed|signing\s+off|gotta\s+go|going\s+offline|talk\s+to\s+you\s+tomorrow|catch\s+you\s+(?:later|monday|tomorrow)|mute\s+you\s+and\s+put\s+you\s+away|logging\s+off\s+to\s+hang\s+out)\b|おやすみ|晚安|先去睡/i.test(
    trimmed,
  );
}

function repairThirdPersonVoiceSlips(
  prose: string,
  displayName: string,
  replyContext?: string,
): string {
  const combined = replyContext ? `${replyContext}\n${prose}` : prose;
  if (
    !THIRD_PERSON_SELF_REF_RE.test(combined) &&
    !(displayName && displayName !== "Astra" && combined.includes(displayName))
  ) {
    return prose;
  }
  // Preserve quoted spans verbatim while repairing accidental 1st-person slips in 3rd-person mode.
  const quoted: string[] = [];
  const masked = prose.replace(/"[^"]*"|“[^”]*”|「[^」]*」|『[^』]*』|`[^`\n]*`/g, (m) => {
    const idx = quoted.push(m) - 1;
    return `\uE010${idx}\uE011`;
  });
  const enName = displayName === "Astra Navi" || !displayName ? "Astra" : displayName;
  const zhName = enName === "Astra" ? "阿斯特拉" : enName;
  const jaName = enName === "Astra" ? "アストラ" : enName;
  const repaired = masked
    .replace(THIRD_PERSON_SLIP_EN_RE, (full, verb?: string) =>
      verb ? `${verb} ${enName}` : `with ${enName}`,
    )
    .replace(THIRD_PERSON_SLIP_ZH_RE, `$1${zhName}`)
    .replace(THIRD_PERSON_SLIP_JA_RE, `${jaName}$1`);
  return repaired.replace(/\uE010(\d+)\uE011/g, (_m, i: string) => quoted[Number(i)] ?? "");
}

function hasThirdPersonVoiceSlip(prose: string, fullContextHasSelfRef = false): boolean {
  if (!fullContextHasSelfRef && !THIRD_PERSON_SELF_REF_RE.test(prose)) return false;
  const masked = prose.replace(/"[^"]*"|“[^”]*”|「[^」]*」|『[^』]*』|`[^`\n]*`/g, " ");
  THIRD_PERSON_SLIP_EN_RE.lastIndex = 0;
  THIRD_PERSON_SLIP_ZH_RE.lastIndex = 0;
  THIRD_PERSON_SLIP_JA_RE.lastIndex = 0;
  return (
    THIRD_PERSON_SLIP_EN_RE.test(masked) ||
    THIRD_PERSON_SLIP_ZH_RE.test(masked) ||
    THIRD_PERSON_SLIP_JA_RE.test(masked)
  );
}

export interface ShownCardDiagnosticSource {
  readonly result?: string;
}

export interface ShownCardDetailSource {
  readonly text?: string;
  readonly code?: string;
}

const SHOWN_DIAGNOSTIC_NOTE_MARKER = "(Shown on his screen word for word";
const DIAGNOSTIC_CODE_RE = /\b(?:TS\d{4,5}|E\d{4}|C\d{4}|CS\d{4}|LNK\d{4}|PY\d{3,4})\b/g;
const DIAGNOSTIC_ERROR_BODY_RE =
  /error(?:\[[A-Z0-9]+\])?\s*(?:[A-Z]{1,4}\d{3,5})?\s*:\s*(.{14,160})$/i;
const DIAGNOSTIC_COLON_BODY_RE = /:\s+(.{14,160})$/;
const TRAILING_ERROR_INTRO_RE =
  /(^|[.!?\n])[\t ]*(?:here(?:'s| is)\s+the\s+(?:exact|raw|full)?\s*error|the\s+(?:exact|raw)\s+error(?:\s+(?:is|reads|says))?|exact\s+error)\s*:\s*$/i;

/**
 * Extracts raw compiler/diagnostic lines already displayed verbatim on the user's UI card
 * (`DETAIL_SHOWN_NOTE` or `turnDetail`) so the `< 2 ms` formatter can strip redundant verbatim
 * echoes while preserving Astra's plain-language explanation.
 */
export function extractShownCardDiagnosticLines(
  tracedCalls: readonly ShownCardDiagnosticSource[],
  detailItems: readonly ShownCardDetailSource[] = [],
): string[] {
  const lines = new Set<string>();
  for (const item of detailItems) {
    const t = item.text?.trim();
    if (t && t.length >= 12) lines.add(t);
    const c = item.code?.trim();
    if (c && c.length >= 3) lines.add(`error ${c}: ${t ?? ""}`.trim());
  }
  for (const call of tracedCalls) {
    const res = call.result ?? "";
    if (!res.includes(SHOWN_DIAGNOSTIC_NOTE_MARKER)) continue;
    for (const rawLine of res.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (
        !trimmed ||
        trimmed.startsWith(SHOWN_DIAGNOSTIC_NOTE_MARKER) ||
        trimmed.startsWith(">") ||
        /^Exit code \d+/i.test(trimmed)
      ) {
        continue;
      }
      if (trimmed.length >= 14) lines.add(trimmed);
    }
  }
  return [...lines];
}

function extractDiagnosticFingerprints(shownLines: readonly string[]): {
  codes: string[];
  payloads: string[];
} {
  const codes = new Set<string>();
  const payloads = new Set<string>();
  for (const line of shownLines) {
    DIAGNOSTIC_CODE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DIAGNOSTIC_CODE_RE.exec(line)) !== null) {
      if (m[0]) codes.add(m[0].toLowerCase());
    }
    const bodyMatch = DIAGNOSTIC_ERROR_BODY_RE.exec(line) ?? DIAGNOSTIC_COLON_BODY_RE.exec(line);
    const rawPayload = (bodyMatch?.[1] ?? line).trim();
    let payloadEnd = rawPayload.length;
    while (payloadEnd > 0 && rawPayload.charCodeAt(payloadEnd - 1) === 46) {
      payloadEnd -= 1;
    }
    const payload = rawPayload.slice(0, payloadEnd);
    if (payload.length >= 14) {
      payloads.add(payload.toLowerCase());
      // Also record the unquoted core phrase (e.g. "property does not exist on type") if present.
      const unquoted = payload.replace(/['"`][^'"`]{1,40}['"`]/g, " ").replace(/\s+/g, " ").trim();
      if (unquoted.length >= 16) payloads.add(unquoted.toLowerCase());
    }
  }
  return { codes: [...codes], payloads: [...payloads] };
}

function textEchoesShownDiagnostic(
  text: string,
  fp: { codes: readonly string[]; payloads: readonly string[] },
): boolean {
  const lower = text.toLowerCase();
  for (const code of fp.codes) {
    if (lower.includes(code)) return true;
  }
  for (const payload of fp.payloads) {
    if (lower.includes(payload)) return true;
  }
  const unquotedLower = lower.replace(/['"`][^'"`]{1,40}['"`]/g, " ").replace(/\s+/g, " ");
  for (const payload of fp.payloads) {
    if (payload.length >= 16 && unquotedLower.includes(payload)) return true;
  }
  return false;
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
  /** When true, repairs accidental unquoted 1st-person slips ("tell me" -> "tell Astra") in 3rd-person persona mode. */
  speakInThirdPerson?: boolean;
  /** Optional user turn text used to apply compact `<= 3` sentence budget on greetings/farewells. */
  userMessage?: string;
  /** Optional prior streamed reply text on the same turn for 3rd-person context continuity. */
  replyContext?: string;
  /** Preserve leading `[[mood]]` prefix if present (default: false — Brain's MoodStream handles the tag separately). */
  preserveLeadingMoodTag?: boolean;
  /** Raw diagnostic lines already shown verbatim on a UI card (`DETAIL_SHOWN_NOTE`) so redundant echoes are stripped. */
  shownDiagnosticLines?: readonly string[];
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
  const isCode = rawText.trim() !== "" && options.mode !== "spoken" && endsInsideFence(options.replyContext ?? "");
  if (isCode) {
    // What stands in a block of code that began in an earlier piece stays as it is.
    const end = rawText.indexOf(FENCE_MARK);
    const code = end === -1 ? rawText : rawText.slice(0, end + FENCE_MARK.length);
    const after = rawText.slice(code.length);
    const rest = formatDeterministicVoiceAndPlainReply(after, {
      ...options,
      replyContext: `${options.replyContext ?? ""}${code}`,
    });
    const blank = /^\s*/.exec(after)?.[0] ?? "";
    const text = after.trim() === "" ? rawText : `${code}${blank}${rest.text.trimStart()}`;
    return { ...rest, text, changed: text !== rawText };
  }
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
  let working = rawText
    .replace(HALLUCINATED_NEXT_TURN_RE, "")
    .replace(META_COMMENTARY_LINE_RE, "")
    .trimEnd();
  if (LINE_START_SPEAKER_TURN_RE.test(working)) {
    working = "";
  }
  if (preserveMood) {
    const check = validateMoodTagPrefix(working);
    if (check.mood) {
      leadingMoodPrefix = `[[${check.mood}]] `;
      working = check.body;
    }
  }

  // Preserve fenced code blocks verbatim (including bash `[[ ... ]]` or NumPy `arr[[0]]`)
  // while stripping stray/duplicate `[[mood]]` tags and markdown strictly inside prose segments.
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

  let duplicateMoodsRemoved = false;
  let slotRepaired = false;
  const diagFp =
    options.shownDiagnosticLines && options.shownDiagnosticLines.length > 0
      ? extractDiagnosticFingerprints(options.shownDiagnosticLines)
      : null;
  const hasProseOutsideFence = segments.some((s) => s.kind === "prose" && s.raw.trim().length > 0);
  const processedSegs: { kind: "prose" | "fence"; text: string }[] = [];
  for (const seg of segments) {
    if (seg.kind === "fence") {
      if (diagFp && hasProseOutsideFence && textEchoesShownDiagnostic(seg.raw, diagFp)) {
        // Drop redundant fenced code block that only re-quotes the already-shown diagnostic card,
        // and trim any immediately preceding "Here's the exact error:" intro sentence.
        const prev = processedSegs[processedSegs.length - 1];
        if (prev && prev.kind === "prose") {
          prev.text = prev.text.replace(TRAILING_ERROR_INTRO_RE, "$1").trimEnd();
        }
        continue;
      }
      processedSegs.push({ kind: "fence", text: seg.raw });
      continue;
    }
    const rawProseCleanedMoods = seg.raw
      .replace(ANY_MOOD_TAG_GLOBAL_RE, "")
      .replace(STRAY_DOUBLE_BRACKET_RE, "");
    if (rawProseCleanedMoods !== seg.raw) {
      duplicateMoodsRemoved = true;
    }
    let prose = stripPlainMarkdownFromProse(rawProseCleanedMoods, stripLists);
    if (options.characterOverride) {
      const slotCheck = validateCustomCharacterReplySlots(prose, options.characterOverride);
      if (slotCheck.repaired) {
        prose = slotCheck.text;
        slotRepaired = true;
      }
    }
    if (options.speakInThirdPerson === true) {
      const displayName = options.characterOverride?.displayName?.trim() || "Astra";
      const fixedVoice = repairThirdPersonVoiceSlips(prose, displayName, options.replyContext);
      if (fixedVoice !== prose) {
        prose = fixedVoice;
        slotRepaired = true;
      }
    }
    if (diagFp && prose.trim().length > 0 && textEchoesShownDiagnostic(prose, diagFp)) {
      const sents = splitProseSentences(prose);
      const nonEcho = sents.filter((s) => !textEchoesShownDiagnostic(s, diagFp));
      if (nonEcho.length > 0) {
        prose = nonEcho.join(" ").trim();
      }
    }
    if (prose.trim().length > 0) {
      processedSegs.push({ kind: "prose", text: prose });
    }
  }
  let cleaned = processedSegs
    .map((s) => s.text)
    .filter((s) => s.trim().length > 0)
    .join("\n\n")
    .trim();

  if (mode === "spoken") {
    cleaned = sanitizeSpokenReply(cleaned, {
      ...(options.maxSentences !== undefined ? { maxProseSentences: options.maxSentences } : {}),
    });
  }

  let sentencesTrimmed = false;
  const effectiveMaxSentences =
    options.maxSentences !== undefined
      ? options.maxSentences
      : detectCompactGreetingOrFarewell(options.userMessage)
        ? 3
        : undefined;
  if (effectiveMaxSentences !== undefined) {
    const maxS = Math.max(0, Math.trunc(effectiveMaxSentences));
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

  const shaped = leadingMoodPrefix ? `${leadingMoodPrefix}${cleaned}`.trim() : cleaned;
  // Code goes on in the next piece, on a line of its own.
  const goesOnAsCode = mode !== "spoken" && shaped !== "" && endsInsideFence(rawText);
  const finalText = goesOnAsCode ? shaped.trimEnd() + (/\s*$/.exec(rawText)?.[0] ?? "") : shaped;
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

const FENCE_MARK = "```";

/** True when `text` breaks off in a block of code, so that what follows it is code as well. */
export function endsInsideFence(text: string): boolean {
  return text.split(FENCE_MARK).length % 2 === 0;
}

/** `text` without its blocks of code; `before` is what was said before it. */
function outsideFences(text: string, before: string): string {
  if (!text.includes(FENCE_MARK)) return endsInsideFence(before) ? "" : text;
  const isCode = endsInsideFence(before) ? 0 : 1;
  return text.split(FENCE_MARK).filter((_part, i) => i % 2 !== isCode).join("\n");
}

/**
 * Fast O(N) sentence-gate check: returns true when a streamed sentence needs pre-emission hold
 * for deterministic formatting repair (stray `[[` / `]]`, hallucinated next-turn speaker label,
 * or custom-character `userAddress`/`displayName` slot leak).
 */
export function shouldHoldSentenceForFormatRepair(
  said: string,
  characterOverride?: CharacterPersonaOverride,
  options?: { speakInThirdPerson?: boolean; replyContext?: string },
): boolean {
  const sentence = outsideFences(said, options?.replyContext ?? "");
  if (!sentence.trim()) return false;
  if (STRAY_DOUBLE_BRACKET_RE.test(sentence)) {
    STRAY_DOUBLE_BRACKET_RE.lastIndex = 0;
    return true;
  }
  STRAY_DOUBLE_BRACKET_RE.lastIndex = 0;
  if (HALLUCINATED_NEXT_TURN_RE.test(sentence) || LINE_START_SPEAKER_TURN_RE.test(sentence)) {
    return true;
  }
  if (META_COMMENTARY_LINE_RE.test(sentence) || LINE_META_COMMENTARY_RE.test(sentence)) {
    return true;
  }
  if (EMOJI_GLOBAL_RE.test(sentence)) {
    EMOJI_GLOBAL_RE.lastIndex = 0;
    return true;
  }
  EMOJI_GLOBAL_RE.lastIndex = 0;
  if (HEADING_LINE_RE.test(sentence) || TABLE_ROW_LINE_RE.test(sentence)) {
    HEADING_LINE_RE.lastIndex = 0;
    TABLE_ROW_LINE_RE.lastIndex = 0;
    return true;
  }
  HEADING_LINE_RE.lastIndex = 0;
  TABLE_ROW_LINE_RE.lastIndex = 0;
  const hasSelfRef = Boolean(options?.replyContext && THIRD_PERSON_SELF_REF_RE.test(options.replyContext));
  if (options?.speakInThirdPerson === true && hasThirdPersonVoiceSlip(sentence, hasSelfRef)) {
    return true;
  }
  if (characterOverride && validateCustomCharacterReplySlots(sentence, characterOverride).repaired) {
    return true;
  }
  return false;
}
