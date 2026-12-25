import { FILE_PATH_TOKEN_SOURCE } from "./missionConstraints.ts";

/**
 * Line numbers in a mission goal (`src/core/missionLineRefs.ts`).
 *
 * "on line 2" limits an edit, "leave line 3 alone" protects a line, and "line 2" inside quotes is
 * just text. Every reference to a line ends up as exactly one of: a target, a protected line, or a
 * reported problem. None is dropped, because an edit without its line lands somewhere else.
 */

/** Inclusive, 1-based. */
export type LineSpan = readonly [number, number];

/** Stands for text inside quotes, one for one, so that offsets still fit the original. */
export const QUOTED = "\uE000";
/** Stands for text already understood (a file or line reference), one for one. */
export const TAKEN = "\uE001";

const CLOSING_QUOTE: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "\u201C": "\u201D",
  "\u2018": "\u2019",
};

/**
 * Index of the quote that closes the one at `open`, or -1. A quote followed by a letter is taken
 * for one inside the text ("say "hi"", 'don't'); a single quote with no better match is an
 * apostrophe.
 */
export function closingQuoteIndex(text: string, open: number): number {
  const opening = text[open] ?? "";
  const closing = CLOSING_QUOTE[opening];
  if (closing === undefined) return -1;
  let firstCandidate = -1;
  for (let i = open + 1; i < text.length && text[i] !== "\n"; i += 1) {
    if (text[i] !== closing || text[i - 1] === "\\") continue;
    const next = text[i + 1];
    if (next === undefined || /[\s)\]},.;:!?]/.test(next)) return i;
    if (firstCandidate < 0) firstCandidate = i;
  }
  return opening === "'" || opening === "\u2018" ? -1 : firstCandidate;
}

/** The text with everything in quotes, quotes included, replaced by `QUOTED`. */
export function maskQuotedText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const prev = text[i - 1];
    const mayOpen = prev === undefined || /[\s([{=:,;>]/.test(prev);
    const end = mayOpen ? closingQuoteIndex(text, i) : -1;
    if (end < 0) {
      out += text[i];
      continue;
    }
    out += QUOTED.repeat(end - i + 1);
    i = end;
  }
  return out;
}

const NUMBER_WORDS = [
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
];
const ORDINAL_WORDS = [
  "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
  "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth",
  "eighteenth", "nineteenth", "twentieth",
];

export const NUMBER_SOURCE = `(?:\\d{1,9}|${NUMBER_WORDS.join("|")})(?![\\w]|\\.\\d)`;
const ORDINAL_SOURCE = `(?:\\d{1,9}(?:st|nd|rd|th)|${ORDINAL_WORDS.join("|")})\\b`;

/** "3", "three", "third" or "3rd" as a number; 0 for anything else. */
export function readCount(word: string): number {
  const low = word.toLowerCase();
  const asWord = NUMBER_WORDS.indexOf(low) + 1 || ORDINAL_WORDS.indexOf(low) + 1;
  return asWord || Number.parseInt(low, 10) || 0;
}

interface FoundReference {
  readonly start: number;
  readonly end: number;
  readonly spans: readonly LineSpan[];
  /** Set when the words name lines in a way that cannot be turned into numbers. */
  readonly problem?: string;
}

const NUMBERED_START_RE = new RegExp(`\\blines?\\s+(?:numbers?\\s+|no\\.?\\s*|#\\s*)?(${NUMBER_SOURCE})`, "gi");
const NEXT_NUMBER_RE = new RegExp(
  `^(\\s*(?:-|\u2013|\u2014|\\.\\.|&|\\+)\\s*|\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or|to|through|thru|until|till)\\s+)(lines?\\s+)?#?(${NUMBER_SOURCE})(?!\\s*=)`,
  "i",
);
const ORDINAL_LINES_RE = new RegExp(
  `\\b(${ORDINAL_SOURCE})((?:\\s*(?:-|,|&|\\band\\b|\\bto\\b|\\bthrough\\b)\\s*(?:the\\s+)?${ORDINAL_SOURCE})*)\\s+lines?\\b`,
  "gi",
);
const FIRST_LINES_RE = new RegExp(`\\b(?:first|top)\\s+(${NUMBER_SOURCE})\\s+lines\\b`, "gi");
const FILE_COLON_LINE_RE = new RegExp(
  `(?<![\\w./-])${FILE_PATH_TOKEN_SOURCE}(:(\\d{1,9})(?:-(\\d{1,9}))?)(?![\\w:.]*\\w)`,
  "gi",
);

function spanOf(a: number, b: number): LineSpan {
  return a <= b ? [a, b] : [b, a];
}

function findNumberedReferences(masked: string): FoundReference[] {
  const found: FoundReference[] = [];
  const add = (start: number, end: number, spans: readonly LineSpan[], problem?: string): void => {
    if (found.some((f) => start < f.end && f.start < end)) return;
    const none = spans.some(([from]) => from < 1) ? "Lines are counted from 1, so there is no line 0." : undefined;
    const said = problem ?? none;
    found.push({ start, end, spans, ...(said ? { problem: said } : {}) });
  };

  for (const m of masked.matchAll(FIRST_LINES_RE)) {
    add(m.index, m.index + m[0].length, [[1, readCount(m[1] ?? "")]]);
  }
  for (const m of masked.matchAll(NUMBERED_START_RE)) {
    const plural = /^lines/i.test(m[0]);
    const fromLead = /\b(?:from|between)\s+(?:the\s+)?$/i.test(masked.slice(0, m.index));
    const spans: LineSpan[] = [];
    let last = readCount(m[1] ?? "");
    spans.push([last, last]);
    let end = m.index + m[0].length;
    let either = false;
    let next: RegExpExecArray | null;
    while ((next = NEXT_NUMBER_RE.exec(masked.slice(end))) !== null) {
      const joiner = (next[1] ?? "").trim().toLowerCase();
      const isRange = /^(?:-|\u2013|\u2014|\.\.|to|through|thru|until|till)$/.test(joiner);
      // "Change line 2 to 5" gives line 2 a new text; "lines 2 to 5" is four lines.
      if (/^[a-z]/.test(joiner) && isRange && !plural && !fromLead && !next[2]) break;
      const value = readCount(next[3] ?? "");
      const between = joiner === "and" && /\bbetween\s+(?:the\s+)?$/i.test(masked.slice(0, m.index));
      if (isRange || between) spans[spans.length - 1] = spanOf(last, value);
      else spans.push([value, value]);
      if (joiner.endsWith("or")) either = true;
      last = value;
      end += next[0].length;
    }
    const text = masked.slice(m.index, end);
    add(m.index, end, spans, either ? `"${text}" leaves open which line you mean.` : undefined);
  }
  for (const m of masked.matchAll(ORDINAL_LINES_RE)) {
    const spans: LineSpan[] = [[readCount(m[1] ?? ""), readCount(m[1] ?? "")]];
    for (const more of (m[2] ?? "").matchAll(new RegExp(`(-|\\bto\\b|\\bthrough\\b)?\\s*(?:the\\s+)?(${ORDINAL_SOURCE})`, "gi"))) {
      const value = readCount(more[2] ?? "");
      const from = spans[spans.length - 1]?.[0] ?? value;
      if (more[1]) spans[spans.length - 1] = spanOf(from, value);
      else spans.push([value, value]);
    }
    add(m.index, m.index + m[0].length, spans);
  }
  for (const m of masked.matchAll(FILE_COLON_LINE_RE)) {
    const end = m.index + m[0].length;
    const from = Number(m[2]);
    add(end - (m[1] ?? "").length, end, [spanOf(from, m[3] === undefined ? from : Number(m[3]))]);
  }
  return found.sort((a, b) => a.start - b.start);
}

export interface LineScope {
  /** Lines the edit is limited to; none means the whole file. */
  readonly spans: readonly LineSpan[];
  /** Why a line reference could not be used. The edit must then be refused. */
  readonly problem?: string;
  /** The masked clause with the understood references replaced by `TAKEN`. */
  readonly rest: string;
}

const RELATION_BEFORE_RE =
  /\b(above|below|after|before|under|underneath|over|following|preceding|past|beyond|until|till|up\s+to|down\s+to|starting\s+(?:at|from|on|with)|since|near|around|next\s+to|close\s+to|except(?:\s+(?:for|on|in))?|besides|apart\s+from|other\s+than)\s+(?:the\s+)?$/i;
const RELATION_AFTER_RE =
  /^\s+(onwards?|and\s+(?:below|above|after|before|up|down|later|onwards?|following)|or\s+(?:later|earlier|below|above|so)|(?:to|until|till|through)\s+(?:the\s+)?(?:end|last|bottom))\b/i;
const LOCATED_BEFORE_RE = /\b(?:on|in|at|of|from|for|within|inside|between|across|only|just)\s+(?:only\s+|just\s+)?(?:the\s+)?$/i;
const EDITED_BEFORE_RE =
  /(?:^|\b(?:and|then|please|also|to|now|just)\s+|[,:;]\s*)(?:please\s+)?(?:set|setting|change|changing|update|updating|replace|replacing|modify|modifying|edit|editing|make|rewrite|swap|switch|turn|overwrite)\s+(?:only\s+|just\s+)?(?:the\s+)?(?:text\s+(?:on|of|in)\s+)?$/i;
/** After these words comes the new text: "replace line 2 with line two". */
const CONTENT_BEFORE_RE = /(?:\b(?:with|to|as|by|into|say|says|saying|read|reads|reading|be)|[=:(])\s*$/i;
const ADDS_TO_LINE_RE = /\b(?:add|append|insert|attach|prepend|move|put|copy)\b[^\n]*\bto\s+(?:the\s+)?$/i;

const WHOLE_FILE_LINES_RE = /\b(?:on|in|at|across|from)\s+(?:each|every|any|all)(?:\s+(?:of\s+)?the)?(?:\s+single)?\s+lines?\b/gi;
const UNNUMBERED_LINE_RE =
  /\b(?:on|in|at|from|after|before|above|below|under|to)\s+(?!line\s+with\b)(?:(?!(?:and|with|to|in|on|at|of|for|from)\b)[\w'-]+\s+){0,4}?lines?\b(?!\s*[=:])/gi;
/** "the last line" and the like, as the thing that is changed. */
const LINE_WITHOUT_NUMBER_RE =
  /\b(?:last|final|bottom|top|next|previous|middle|penultimate|empty|blank|right|wrong|appropriate|relevant)(?:\s+(?!line)[\w'-]+)?\s+lines?\b(?!\s*[=:])/i;

function blank(text: string, start: number, end: number): string {
  return text.slice(0, start) + TAKEN.repeat(end - start) + text.slice(end);
}

/**
 * The lines an edit clause names. `masked` has its quoted text masked and its line protections
 * already taken out (`takeLineProtections`).
 */
export function readLineScope(masked: string): LineScope {
  const spans: LineSpan[] = [];
  let rest = masked;
  let problem: string | undefined;
  let previousEnd = -1;
  for (const ref of findNumberedReferences(masked)) {
    const before = masked.slice(0, ref.start);
    const words = masked.slice(ref.start, ref.end);
    const relation = RELATION_BEFORE_RE.exec(before)?.[1] ?? RELATION_AFTER_RE.exec(masked.slice(ref.end))?.[1];
    if (relation !== undefined || ADDS_TO_LINE_RE.test(before)) {
      problem ??= `I can work on the lines you number, not on "${`${relation && RELATION_BEFORE_RE.test(before) ? `${relation} ` : ""}${words}${relation && !RELATION_BEFORE_RE.test(before) ? ` ${relation}` : ""}`.trim()}".`;
      continue;
    }
    const joined = previousEnd >= 0 && /^[\s,]*(?:and|&|,)?\s*(?:on\s+|in\s+)?(?:the\s+)?$/i.test(masked.slice(previousEnd, ref.start));
    const afterFile = words.startsWith(":") || new RegExp(`${FILE_PATH_TOKEN_SOURCE},?\\s+(?:on\\s+|at\\s+)?(?:the\\s+)?$`, "i").test(before);
    const edited = EDITED_BEFORE_RE.test(before) || before.trim() === "";
    const located = LOCATED_BEFORE_RE.test(before) || afterFile || joined;
    if (!edited && !located) {
      if (CONTENT_BEFORE_RE.test(before)) continue;
      problem ??= `I could not tell what "${words}" refers to.`;
      continue;
    }
    if (ref.problem) {
      problem ??= ref.problem;
      continue;
    }
    spans.push(...ref.spans);
    const lead = /(?:\b(?:on|in|at|of|from|for|within|inside|between|across)\s+)?(?:(?:only|just)\s+)?(?:the\s+)?$/i.exec(before)?.[0].length ?? 0;
    // "Change line 2 to x": the line itself is what is changed, so the verb keeps its object.
    const start = edited && !LOCATED_BEFORE_RE.test(before) ? ref.start : ref.start - lead;
    rest = blank(rest, start, ref.end);
    previousEnd = ref.end;
  }
  for (const m of rest.matchAll(WHOLE_FILE_LINES_RE)) rest = blank(rest, m.index, m.index + m[0].length);
  const unnumbered = [...rest.matchAll(UNNUMBERED_LINE_RE)].find((m) => !/\bin\s+line$/i.test(m[0]) || /^\s+\w/.test(rest.slice(m.index + 7)) === false);
  if (unnumbered && !/^to\b/i.test(unnumbered[0])) {
    problem ??= `I need the number of the line, not "${unnumbered[0].trim()}".`;
  }
  const vague = LINE_WITHOUT_NUMBER_RE.exec(rest);
  if (vague && spans.length === 0 && !CONTENT_BEFORE_RE.test(rest.slice(0, vague.index).replace(/\b(?:the|an?)\s+$/i, ""))) {
    problem ??= `I need the number of the line, not "${vague[0].trim()}".`;
  }
  return { spans: mergeSpans(spans), ...(problem ? { problem } : {}), rest };
}

/** Sorted, without overlaps. */
export function mergeSpans(spans: readonly LineSpan[]): LineSpan[] {
  const out: LineSpan[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) out[out.length - 1] = [last[0], Math.max(last[1], to)];
    else out.push([from, to]);
  }
  return out;
}

export function spansInclude(spans: readonly LineSpan[], line: number): boolean {
  return spans.some(([from, to]) => line >= from && line <= to);
}

/** "line 3", "lines 2-4", "lines 2, 4 and 6-8". */
export function describeSpans(spans: readonly LineSpan[]): string {
  const parts = spans.map(([from, to]) => (from === to ? String(from) : `${from}-${to}`));
  const single = spans.length === 1 && spans[0]?.[0] === spans[0]?.[1];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : (parts[0] ?? "");
  return `${single ? "line" : "lines"} ${list}`;
}

export interface LineProtection {
  readonly spans: readonly LineSpan[];
  /** The file it is about; every file the goal edits when none was named. */
  readonly file?: string;
  readonly words: string;
}

export interface GoalWithoutLineProtections {
  readonly protections: readonly LineProtection[];
  /** The goal with those phrases taken out, for reading the steps and the other rules. */
  readonly rest: string;
}

const CONNECTIVE_SOURCE = "(?:[,;]\\s*)?(?:\\b(?:and|but|then|while|also|please|yet|though)\\s+){0,3}";
const KEEP_SOURCE =
  "(?:leave|leaving|keep|keeping|preserve|preserving|protect|protecting|skip|skipping|ignore|ignoring|exclude|excluding|omit|omitting|spare|sparing|not|never|except(?:\\s+for)?|other\\s+than|apart\\s+from|besides|save\\s+for)\\s+(?:(?:on|in|at|for|from)\\s+)?";
const HANDS_OFF_SOURCE =
  "(?:do\\s+not|don't|don\u2019t|dont|must\\s+not|mustn't|should\\s+not|shouldn't|never|without|avoid|not)\\s+(?:ever\\s+)?(?:touch|chang|edit|modify|alter|updat|replac|delet|remov|overwrit|rewrit|affect|writ|mess\\s+with|break)(?:e|es|ing|ying|y)?\\s+(?:anything\\s+|any\\s+text\\s+|it\\s+|them\\s+)?(?:(?:on|in|at|to|from)\\s+)?";
const KEPT_TAIL_RE =
  /^\s+(?:alone|untouched|unchanged|unmodified|unedited|intact|as[\s-]is|as\s+(?:it|they)\s+(?:is|are|was|were)|the\s+(?:way\s+(?:it|they)\s+(?:is|are)|same)|exactly\s+as\s+(?:it|they)\s+(?:is|are)|out(?:\s+of\s+(?:it|this))?|be)\b/i;
const MUST_STAY_RE =
  /^\s+(?:must|should|has\s+to|have\s+to|needs?\s+to|is\s+to|are\s+to)\s+(?:(?:stay|remain|be\s+(?:left|kept))(?:\s+(?:the\s+same|as\s+(?:it|they)\s+(?:is|are)|as[\s-]is|unchanged|untouched|alone|intact))?|not\s+(?:be\s+)?(?:chang|touch|edit|modif|alter)(?:e|ed|ied)?)\b/i;
const OF_FILE_RE = new RegExp(`^\\s*(?:,\\s*)?(?:of|in|from)\\s+["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?(?![\\w/])`, "i");
/** What may follow for the phrase to be complete. A list that goes on ("line 3 or config.env") is not. */
const PHRASE_END_RE = /^\s*(?:$|[.;!?\n)]|,\s*(?!(?:or|nor)\b)|(?:and|but|then|while)\s+(?!\S+\.\w))/i;
const NEXT_IS_FILE_RE = new RegExp(`^\\s*(?:,|and\\b|or\\b|nor\\b|&)\\s*(?:and\\s+|or\\s+)?["'\`]?${FILE_PATH_TOKEN_SOURCE}`, "i");

/**
 * Takes "leave line 3 alone", "but not on line 1", "without touching line 2" and "line 4 must stay
 * the same" out of a goal. The lines are then kept by the edit itself; read as an ordinary rule,
 * "don't change line 3" would forbid every write.
 */
export function takeLineProtections(goal: string): GoalWithoutLineProtections {
  const protections: LineProtection[] = [];
  const masked = maskQuotedText(goal);
  const cuts: LineSpan[] = [];
  const lead = new RegExp(`(?:${CONNECTIVE_SOURCE})?(?:\\b(?:${HANDS_OFF_SOURCE}|${KEEP_SOURCE}))(?:the\\s+)?$`, "i");
  for (const ref of findNumberedReferences(masked)) {
    if (ref.spans.some(([from]) => from < 1)) continue;
    const before = masked.slice(0, ref.start);
    const after = masked.slice(ref.end);
    const spoken = lead.exec(before);
    const stays = MUST_STAY_RE.exec(after);
    if (!spoken && !stays) continue;
    let end = ref.end;
    const takeTail = (re: RegExp): RegExpExecArray | null => {
      const m = re.exec(masked.slice(end));
      if (m) end += m[0].length;
      return m;
    };
    const fileBefore = takeTail(OF_FILE_RE);
    if (!takeTail(MUST_STAY_RE)) takeTail(KEPT_TAIL_RE);
    const file = (fileBefore ?? takeTail(OF_FILE_RE))?.[1];
    const start = spoken ? spoken.index : ref.start - (/\bthe\s+$/i.exec(before)?.[0].length ?? 0);
    const words = goal.slice(start, end).replace(/^[\s,;]+/, "").trim();
    protections.push({ spans: mergeSpans(ref.spans), ...(file ? { file } : {}), words });
    const following = masked.slice(end);
    if (PHRASE_END_RE.test(following) && !NEXT_IS_FILE_RE.test(following)) cuts.push([start, end]);
  }
  let rest = goal;
  for (const [start, end] of [...cuts].reverse()) rest = `${rest.slice(0, start)} ${rest.slice(end)}`;
  if (cuts.length === 0) return { protections, rest: goal };
  // "Don't change line 3. Replace x": what is left starts with the next sentence.
  return { protections, rest: rest.replace(/[ \t]{2,}/g, " ").replace(/^[\s.,;:!]+(?:(?:and|but|then|also)\s+)*/i, "").trim() };
}

/** The protected lines that apply to one file. */
export function protectedLinesFor(protections: readonly LineProtection[], file: string): LineSpan[] {
  const wanted = file.toLowerCase();
  return mergeSpans(
    protections
      .filter((p) => {
        if (p.file === undefined) return true;
        const named = p.file.toLowerCase();
        return wanted === named || wanted.endsWith(`/${named}`);
      })
      .flatMap((p) => p.spans),
  );
}
