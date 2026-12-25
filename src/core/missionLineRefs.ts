import { FILE_PATH_TOKEN_SOURCE } from "./missionPaths.ts";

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

/** The first place from a position on where `holds` does, or `length`. For positions that only rise it reads the text once. */
function nextPlace(length: number, holds: (at: number) => boolean): (from: number) => number {
  let at = -1;
  return (from) => {
    if (at < from) for (at = from; at < length && !holds(at); at += 1);
    return at;
  };
}

/**
 * Finds the quote that closes the one at a place, or -1. A quote followed by a letter is taken for
 * one inside the text ("say "hi"", 'don't'); a single quote with no better match is an apostrophe.
 */
function closingQuotes(text: string, closing: string, single: boolean): (open: number) => number {
  const nextLine = nextPlace(text.length, (at) => text[at] === "\n");
  const nextQuote = nextPlace(text.length, (at) => text[at] === closing && text[at - 1] !== "\\");
  const nextGood = nextPlace(text.length, (at) => text[at] === closing && text[at - 1] !== "\\" && /^(?:$|[\s)\]},.;:!?])/.test(text.slice(at + 1, at + 2)));
  return (open) => {
    const candidate = nextQuote(open + 1);
    if (candidate === text.length) return -1;
    const good = nextGood(open + 1);
    // A text in double quotes may have several lines; an apostrophe must not swallow the next one.
    if (good < nextLine(single ? open + 1 : candidate + 1)) return good;
    return single ? -1 : candidate;
  };
}

/** The text with everything in quotes, quotes included, replaced by `QUOTED`. */
export function maskQuotedText(text: string): string {
  if (!/["'`\u201C\u2018]/.test(text)) return text;
  const closers = new Map<string, (open: number) => number>();
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const quote = text[i] ?? "";
    const closing = CLOSING_QUOTE[quote];
    let end = -1;
    if (closing !== undefined && (i === 0 || /[\s([{=:,;>]/.test(text[i - 1] ?? ""))) {
      const close = closers.get(quote) ?? closingQuotes(text, closing, quote === "'" || quote === "\u2018");
      closers.set(quote, close);
      end = close(i);
    }
    out += end < 0 ? quote : QUOTED.repeat(end - i + 1);
    if (end >= 0) i = end;
  }
  return out;
}

/** What leads an exception. */
export const EXCEPT = "(?:except(?:ing|\\s+for)?|other\\s+than|excluding|(?:apart|aside)\\s+from|besides|minus|leaving\\s+out|not\\s+(?:counting|including))";
/** How a restriction begins, and a step. */
const RULE_LEAD = "(?:please\\s+)?(?:do\\s+not|don['\u2019]?t|never|without|avoid|leave|(?:under|on|at)\\s+no|no\\s+(?:other|further|more|network|internet|web|commands?|changes|edits))(?![a-z\\d])";
const STEP_LEAD = "(?:please\\s+)?(?:replace|change|set|add|append|write|swap|rename|update|insert|turn|delete|remove|create|extract|read|run|execute)\\b";
const RUN_LINE = "(?:(?:npm|pnpm|yarn)\\s+(?:test|run\\s+[\\w:-]+)|node\\s+[\\w./-]+\\.[cm]?[jt]s|pytest)(?![\\w/])";
const WORKS = "(?:works?|worked|pass(?:es|ed)?|succeed(?:s|ed)?|(?:is|are|was|were|has|have)\\s+(?:ok(?:ay)?|fine|green|successful|done|finished|passed|worked|succeeded))";
const SENTENCE_START = "(?<=^|[.!?;,]\\s|\\n\\s?(?:(?:[-*\u2022]|\\d+[.)])\\s)?)";
/** What a part of a goal is called: "Task", "one more thing", "important". */
const LABEL =
  "(?:(?:my|the|your|our|this|that|it|is|one|an?|another|some|please|most|very|only|new|next|last|general|hard|more|quick|small|little|tiny|simple|easy)\\s+)*" +
  "(?:task|goal|to-?do|job|mission|objective|request|instructions?|notes?|n\\.?b\\.?|p\\.?s\\.?|rules?|constraints?|restrictions?|limits?|conditions?|requirements?|reminder|warning|caution|attention|important(?:ly)?|remember|again|also|(?:i|to)\\s+repeat|things?|ones?|fix|changes?|edits?|favou?r|don['\u2019]?t\\s+forget|do\\s+(?:this|the\\s+following))" +
  "(?:\\s+(?:for\\s+(?:you|today)|today|is|please|\\d+))*";
const OPENER =
  "(?:however|by\\s+the\\s+way|btw|oh(?:,?\\s+and)?|as\\s+(?:always|usual|ever)|in\\s+(?:any|every)\\s+case|at\\s+all\\s+times|first\\s+of\\s+all|above\\s+all|(?:most\\s+)?importantly|whatever\\s+(?:you\\s+do|happens)|no\\s+matter\\s+what|also|again|so|additionally|besides|furthermore|moreover)";

type Rewrite = readonly [match: RegExp, put: (part: (group: number) => string) => string];
/**
 * What says nothing by itself is taken out, and what holds a sentence of its own becomes one. All of
 * it is looked for outside quotes only: what is written or searched for stays as it is.
 */
const REWRITES: readonly Rewrite[] = [
  [/(?<!\s)\s{2,}|\t/dg, (part) => (part(0).includes("\n") ? "\n" : " ")],
  [/(?<=\d)\s?[\u2013\u2014]\s?(?=\d)/dg, () => "-"],
  // "Fix d.ts (do not touch a.ts)", "fix d.ts - do not touch a.ts", "**do not** touch a.ts"
  [new RegExp(`\\s*(?:\\(((?:${RULE_LEAD}|(?:stay|work)\\s+offline)[^()]*)\\)|\\[(${RULE_LEAD}[^[\\]]*)\\])`, "dgi"), (part) => `. ${part(1)}${part(2)}. `],
  // "Fix all files (except for b.ts)", "(b.ts excluded)"
  [new RegExp(`\\s*\\((?:but\\s+)?(?:(?:${EXCEPT}|not(?=\\s+${FILE_PATH_TOKEN_SOURCE}))\\s+([^()]+)|([^()]+)\\s+excluded)\\)`, "dgi"), (part) => ` except ${part(1)}${part(2)}`],
  [new RegExp(`(?<=\\S) -{1,2} (?=${RULE_LEAD})`, "dgi"), () => ". "],
  [/\bw\/o(?=\s)/dgi, () => "without"],
  // "Do not change anything in any way, shape or form": how much it is meant, never what.
  [
    /\s+(?:in\s+any\s+(?:way|shape|form)(?:,?\s+(?:(?:or|and)\s+)?(?:way|shape|form))*|at\s+all|whatsoever|(?:under|in)\s+any\s+circumstances?|for\s+any\s+reason|by\s+any\s+means)(?<=\b(?:not|don['\u2019]?t|never|no|nothing|without|avoid|leave|keep)\b(?:[^.;!?\n]|\.(?=\w))*)(?=\W*$|[.;,!?]|\s+(?:in|to|of|during|while)\b)/dgim,
    () => "",
  ],
  // "Off limits:" and a file on each line below
  [new RegExp(`(?<=:)[^\\S\\n]*\\n((?:\\s*[-*\u2022]\\s+${FILE_PATH_TOKEN_SOURCE}[^\\S\\n]*(?:\\n|$))+)`, "dgi"), (part) => ` ${part(1).trim().split(/\s*\n\s*/).map((line) => line.replace(/^[-*\u2022]\s+/, "")).join(", ")}.\n`],
  // What every mission does: it ends when a step fails, and says how it ended.
  [new RegExp(`(?:,?\\s+(?:(?:and|but|then)\\s+)*|(?<=^|\\s))(?:(?:if|when|as\\s+soon\\s+as)\\s+(?:(?:it|that|this|something|anything)\\s+(?:fails?|breaks?|goes\\s+wrong)|there\\s+(?:is|are)\\s+(?:(?:any|an?)\\s+)?(?:errors?|problems?|failures?))\\s*,?\\s*(?:then\\s+)?(?:please\\s+)?(?:stop|abort|tell\\s+me|let\\s+me\\s+know)|(?<=\\b(?:and|then)\\s+)stop(?:\\s+(?:there|here))?(?=[\\s.!]*$))(?=\\s*(?:$|[.;!?]))`, "dgi"), () => ""],
  // "Run: npm test", "$ npm test", "use npm test to run the tests"
  [new RegExp(`${SENTENCE_START}(?:(?:please\\s+)?use\\s+|(?:run|command)\\s?:\\s+|\\$\\s+)(?=${RUN_LINE}(?:\\s+to\\s+(?:run|test|build|check|lint)\\b[\\w\\s]*)?\\s*(?:$|[.,;!\\n]))`, "dgi"), () => "Run "],
  [new RegExp(`,?\\s+(?:(?:(?:but|and)\\s+)?not|instead\\s+of|rather\\s+than)\\s+(?<=\\brun\\s+(?:npm|pnpm|yarn|node|pytest)\\b[^.;\\n]*)(?=${RUN_LINE})`, "dgi"), () => ". Do not run "],
  // "In my poem (poem.txt)"
  [new RegExp(`(?<=\\b(?:in|into|inside|of|from)\\s)(?:my|our|the)\\s+(?:file|document|poem|story|letter|list|notes?|text|recipe|essay|diary|script|config|settings|readme)\\s+\\((${FILE_PATH_TOKEN_SOURCE})\\)`, "dgi"), (part) => part(1)],
  // "... in poem.txt 🙂", "... in poem.txt..."
  [/(?<=\w\.[a-z]\w{0,7}|\uE000|\b(?:please|thanks|thank\syou)[.!]?)\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]|\.{2,}|\u2026|(?<=\s)[:;]-?[)D])+(?=\s*(?:$|[\n.!?]))/dgiu, () => ""],
  // "Apart from that, don't touch it"
  [
    new RegExp(`${SENTENCE_START}(?:otherwise|(?:(?:apart|aside)\\s+from|besides|beyond|other\\s+than|except\\s+for)\\s+(?:that|this))\\s?,?\\s+(?:please\\s+)?(?:(?:change|touch|edit|modify|do)\\s+nothing|(?:leave|keep)\\s+(?:it|everything|all|the\\s+file)\\s+(?:alone|untouched|unchanged|as\\s+(?:it\\s+)?is)|(?:do\\s+not|don['\u2019]?t)\\s+(?:change|touch|edit|modify)\\s+(?:it|anything|the\\s+file))(?=\\s*(?:$|[.;,!]))`, "dgi"),
    () => "change nothing else",
  ],
  // "Fix a.ts rather than b.ts": the second one is not to be changed.
  [new RegExp(`\\s+(?:instead\\s+of|rather\\s+than)\\s+(?=(?:the\\s+file\\s+)?${FILE_PATH_TOKEN_SOURCE}\\s*(?:$|[.;!?](?:\\s|$)))`, "dgi"), () => ". Do not change "],
  // "... in a.txt Do not touch b.txt": the full stop that was forgotten.
  [new RegExp("(?<=\\w\\.[a-z]\\w{0,7}|\uE000|\\btests?(?=\\s+(?-i:[A-Z])))\\s+(?=(?:please\\s+)?(?:(?-i:Do\\s+not|Don['\u2019]?t|Never|Leave|No\\s+[a-z])|(?:do\\s+not|don['\u2019]?t|never)\\s+(?:touch|change|edit|modify|alter|delete|remove|rename|overwrite|run|install|download|commit|push)\\b))", "dgi"), () => ". "],
  [new RegExp(`(?<![\\w*/.])([*_]{1,3})(${RULE_LEAD}[^*_\\n]*)\\1(?:(\\s)(?=(?-i:[A-Z]))|(?![\\w/]))`, "dgi"), (part) => `${part(2)}${part(3) && ". "}`],
  // A step that fails ends the mission, so "if npm test passes, ..." and "... and if it works, ..." are the order of the steps.
  [new RegExp(`${SENTENCE_START}(?:only\\s+)?(?:if|once|when|after)\\s+(${RUN_LINE})\\s+${WORKS}\\s*,?\\s*(?:then\\s+)?(?=${STEP_LEAD})`, "dgi"), (part) => `Run ${part(1)}, then `],
  [new RegExp(`(?<=\\S)(?:[.,;]?\\s+(?:(?:and|but|then)\\s+)*(?:(?:only\\s+)?(?:if|once|when|after)\\s+(?:it|that|this|they)\\s+(?:all\\s+)?${WORKS}|on\\s+success|only\\s+then)\\s*,?\\s*(?:then\\s+)?(?=${STEP_LEAD})|\\s*&&\\s*(?=${RUN_LINE}))`, "dgi"), () => ", then "],
  // "Task: replace x with y", "important: do not touch a.ts", "however, do not touch a.ts"
  [new RegExp(`${SENTENCE_START}(?:${LABEL}\\s?:\\s+(?:[-*\u2022]\\s+)?|${OPENER}\\s?,?\\s+)+(?=${RULE_LEAD}|${STEP_LEAD})`, "dgi"), () => ""],
  // "Change only a.txt: replace x with y"
  [/^((?:please\s+)?(?:only\s+(?:edit|change|modify|touch|update)|(?:edit|change|modify|touch|update)\s+only)\s+[\w./\uE000-]+):\s+(?=\S)/dgim, (part) => `${part(1)}. `],
  // "Update a.txt: replace x with y", "fix the typo in a.txt: ..."
  [
    new RegExp(`^(?:please\\s+)?(?:update|edit|change|modify|fix|correct)\\s+(?:(?:the|an?|this)\\s+(?:typos?|mistakes?|errors?|names?|text|spelling|wording)\\s+in\\s+)?(?:the\\s+file\\s+)?(${FILE_PATH_TOKEN_SOURCE}|\uE000+):\\s+(?=${STEP_LEAD})`, "dgim"),
    (part) => `In ${part(1)}, `,
  ],
];

function rewrite(text: string, [match, put]: Rewrite): string {
  let out = "";
  let at = 0;
  for (const m of maskQuotedText(text).matchAll(match)) {
    out += text.slice(at, m.index) + put((group) => text.slice(...(m.indices?.[group] ?? [0, 0])));
    at = m.index + m[0].length;
  }
  return out + text.slice(at);
}

/** A goal as whatever reads it starts from it, so that all of it agrees on the parts. */
export const tidyGoal = (goal: string): string => REWRITES.reduce(rewrite, goal.replace(/\r\n?/g, "\n").trim()).trim();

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

export interface FoundReference {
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

/** Every "line 3", "lines 2-4", "third line" and "a.txt:12" in a text whose quotes are masked. */
export function findNumberedReferences(masked: string): FoundReference[] {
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
  let listedUntil = 0;
  for (const m of masked.matchAll(NUMBERED_START_RE)) {
    if (m.index < listedUntil) continue;
    const plural = /^lines/i.test(m[0]);
    const lead = masked.slice(Math.max(0, m.index - 20), m.index);
    const fromLead = /\b(?:from|between)\s+(?:the\s+)?$/i.test(lead);
    const spans: LineSpan[] = [];
    let last = readCount(m[1] ?? "");
    spans.push([last, last]);
    let end = m.index + m[0].length;
    let either = false;
    let next: RegExpExecArray | null;
    while ((next = NEXT_NUMBER_RE.exec(masked.slice(end, end + 60))) !== null) {
      const joiner = (next[1] ?? "").trim().toLowerCase();
      const isRange = /^(?:-|\u2013|\u2014|\.\.|to|through|thru|until|till)$/.test(joiner);
      // "Change line 2 to 5" gives line 2 a new text; "lines 2 to 5" is four lines.
      if (/^[a-z]/.test(joiner) && isRange && !plural && !fromLead && !next[2]) break;
      const value = readCount(next[3] ?? "");
      const between = joiner === "and" && /\bbetween\s+(?:the\s+)?$/i.test(lead);
      if (isRange || between) spans[spans.length - 1] = spanOf(last, value);
      else spans.push([value, value]);
      if (joiner.endsWith("or")) either = true;
      last = value;
      end += next[0].length;
    }
    listedUntil = end;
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

interface LineScope {
  /** Lines the edit is limited to; none means the whole file. */
  readonly spans: readonly LineSpan[];
  /** Where in the clause they are named, as offsets, in order. */
  readonly places: readonly LineSpan[];
  /** Why a line reference could not be used. The edit must then be refused. */
  readonly problem?: string;
  /** The masked clause with the understood references replaced by `TAKEN`. */
  readonly rest: string;
}

/** "On line 2 instead of line 3", "on line 2, not on line 3": named to be told apart. */
const CONTRAST_RE = /(?:\b(?:but|and)\s+)?\b(?:instead\s+of|rather\s+than|not)\s+(?:(?:on|in|at)\s+)?(?:the\s+)?$/i;
const RELATION_BEFORE_RE =
  /\b(above|below|after|before|under|underneath|over|following|preceding|past|beyond|until|till|up\s+to|down\s+to|starting\s+(?:at|from|on|with)|since|near|around|next\s+to|close\s+to|except(?:\s+(?:for|on|in))?|besides|apart\s+from|other\s+than)\s+(?:the\s+)?$/i;
const RELATION_AFTER_RE =
  /^\s+(onwards?|and\s+(?:below|above|after|before|up|down|later|onwards?|following)|or\s+(?:later|earlier|below|above|so)|(?:to|until|till|through)\s+(?:the\s+)?(?:end|last|bottom))\b/i;
const LOCATED_BEFORE_RE = /\b(?:on|in|at|of|from|for|within|inside|between|across|only|just)\s+(?:only\s+|just\s+)?(?:the\s+)?$/i;
/** Between the verb and the line it gives a new text: "replace the whole text of line 2". */
export const LINE_ITSELF = "(?:(?:only|just|the|all|whole|entire|full|existing|current|text|contents?|words?|of|on|in)\\s+)*";
const EDITED_BEFORE_RE = new RegExp(
  "(?:^|\\b(?:and|then|please|also|to|now|just)\\s+|[,:;]\\s*)(?:please\\s+)?" +
    `(?:set|setting|change|changing|update|updating|replace|replacing|modify|modifying|edit|editing|make|rewrite|swap|switch|turn|overwrite)\\s+${LINE_ITSELF}$`,
  "i",
);
/** After these words comes the new text: "replace line 2 with line two". */
const CONTENT_BEFORE_RE = /(?:\b(?:with|to|as|by|into|say|says|saying|read|reads|reading|be)|[=:(])\s*$/i;
const ADDS_TO_LINE_RE = /\b(?:add|append|insert|attach|prepend|move|put|copy)\b[^\n]*\bto\s+(?:the\s+)?$/i;

const WHOLE_FILE_LINES_RE = /\b(?:on|in|at|across|throughout)\s+(?:each|every|any|all)(?:\s+(?:of\s+)?the)?(?:\s+single)?\s+lines?\b/gi;
const UNNUMBERED_LINE_RE =
  /\b(?:on|in|at|from|after|before|above|below|under|to)\s+(?!line\s+with\b)(?:(?!(?:and|with|to|in|on|at|of|for|from)\b)[\w'-]+\s+){0,4}?lines?\b(?!\s*[=:])/gi;
/** "the last line" and the like, as the thing that is changed. */
const LINE_WITHOUT_NUMBER_RE =
  /\b(?:last|final|bottom|top|next|previous|middle|penultimate|empty|blank|right|wrong|appropriate|relevant)(?:\s+(?!line)[\w'-]+)?\s+lines?\b(?!\s*[=:])/i;

/** Places in a text that have a number but are no lines of the file. */
const OTHER_PLACES = "(?:rows?|pages?|columns?|cols?|paragraphs?|sentences?|sections?|chapters?|slides?|sheets?|cells?|bullets?|items?)";
const OTHER_PLACE_RE = new RegExp(
  `\\b(?:on|in|at|from|of)\\s+(?:only\\s+)?(?:the\\s+)?(?:${OTHER_PLACES}\\s*#?${NUMBER_SOURCE}|(?:${ORDINAL_SOURCE}|last|final|next|previous|middle)\\s+${OTHER_PLACES}\\b)`,
  "i",
);

const AFTER_FILE_RE = new RegExp(`${FILE_PATH_TOKEN_SOURCE},?\\s+(?:on\\s+|at\\s+)?(?:the\\s+)?$`, "i");

function blank(text: string, start: number, end: number): string {
  return text.slice(0, start) + TAKEN.repeat(end - start) + text.slice(end);
}

/**
 * The lines an edit clause names. `masked` has its quoted text masked and its line protections
 * already taken out (`takeLineProtections`).
 */
export function readLineScope(masked: string): LineScope {
  const spans: LineSpan[] = [];
  const places: LineSpan[] = [];
  let rest = masked;
  let problem: string | undefined;
  let previousEnd = -1;
  let contrasted: string | undefined;
  for (const ref of findNumberedReferences(masked)) {
    // What a reference hangs on stands right before it.
    const from = Math.max(0, ref.start - 200);
    const before = masked.slice(from, ref.start);
    const words = masked.slice(ref.start, ref.end);
    const contrast = CONTRAST_RE.exec(before);
    if (contrast) {
      contrasted ??= masked.slice(from + contrast.index, ref.end);
      rest = blank(rest, from + contrast.index, ref.end);
      continue;
    }
    const isOpenStart = /\bfrom\s+(?:the\s+)?$/i.test(before) && ref.spans.length === 1 && ref.spans[0]?.[0] === ref.spans[0]?.[1];
    if (isOpenStart) {
      problem ??= `I can't tell where "from ${words}" ends.`;
      continue;
    }
    const relation = RELATION_BEFORE_RE.exec(before)?.[1] ?? RELATION_AFTER_RE.exec(masked.slice(ref.end))?.[1];
    if (relation !== undefined || ADDS_TO_LINE_RE.test(masked.slice(0, ref.start))) {
      problem ??= `I can work on the lines you number, not on "${`${relation && RELATION_BEFORE_RE.test(before) ? `${relation} ` : ""}${words}${relation && !RELATION_BEFORE_RE.test(before) ? ` ${relation}` : ""}`.trim()}".`;
      continue;
    }
    const joined = previousEnd >= 0 && /^[\s,]*(?:and|&|,)?\s*(?:on\s+|in\s+)?(?:the\s+)?$/i.test(masked.slice(previousEnd, ref.start));
    const afterFile = words.startsWith(":") || AFTER_FILE_RE.test(before);
    const edited = EDITED_BEFORE_RE.test(before) || before.trim() === "";
    // "(line 3)": nothing but a place in brackets.
    const opening = /\(\s*(?:(?:only|just|on|in|at)\s+)*(?:the\s+)?$/i.exec(before);
    const closing = opening && /^\s*(?:only\s*)?\)/i.exec(masked.slice(ref.end));
    if (opening && closing && !ref.problem) {
      spans.push(...ref.spans);
      places.push([from + opening.index, ref.end + closing[0].length]);
      rest = blank(rest, from + opening.index, ref.end + closing[0].length);
      previousEnd = ref.end + closing[0].length;
      continue;
    }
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
    // "with bar only on line 2" limits the place; "to read only on line 2" does not have to.
    const lead =
      /(?:(?<!\b(?:read|write|append|view|with|to|by|into|as|=|:)\s*)\b(?:only|just)\s+)?(?:\b(?:on|in|at|of|from|for|within|inside|between|across)\s+)?(?:(?:only|just)\s+)?(?:the\s+)?$/i.exec(before)?.[0].length ?? 0;
    // "Change line 2 to x": the line itself is what is changed, so the verb keeps its object.
    const start = edited && !LOCATED_BEFORE_RE.test(before) ? ref.start : ref.start - lead;
    const end = ref.end + (/^\s+only\b/i.exec(masked.slice(ref.end))?.[0].length ?? 0);
    rest = blank(rest, start, end);
    places.push([start, end]);
    previousEnd = end;
  }
  if (contrasted !== undefined && spans.length === 0) problem ??= `I need the lines to change, not only "${contrasted.trim()}".`;
  for (const m of rest.matchAll(WHOLE_FILE_LINES_RE)) rest = blank(rest, m.index, m.index + m[0].length);
  const unnumbered = [...rest.matchAll(UNNUMBERED_LINE_RE)].find((m) => !/\bin\s+line$/i.test(m[0]) || /^\s+\w/.test(rest.slice(m.index + 7)) === false);
  if (unnumbered && !/^to\b/i.test(unnumbered[0])) {
    problem ??= `I need the number of the line, not "${unnumbered[0].trim()}".`;
  }
  const other = OTHER_PLACE_RE.exec(rest);
  if (other) problem ??= `I can find a place only by its line number, not "${other[0].trim()}". If that is part of the text, put the text in quotes.`;
  const vague = LINE_WITHOUT_NUMBER_RE.exec(rest);
  if (vague && spans.length === 0 && !CONTENT_BEFORE_RE.test(rest.slice(0, vague.index).replace(/\b(?:the|an?)\s+$/i, ""))) {
    problem ??= `I need the number of the line, not "${vague[0].trim()}".`;
  }
  return { spans: mergeSpans(spans), places, ...(problem ? { problem } : {}), rest };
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
