import { FILE_PATH_TOKEN_SOURCE, onOneLine, wordsIn } from "./missionPaths.ts";
import { findNumberedReferences, maskQuotedText, mergeSpans, tidyGoal, type FoundReference, type LineSpan } from "./missionLineRefs.ts";

/**
 * Lines a goal says not to change (`src/core/missionLineProtections.ts`).
 *
 * "Leave line 3 alone", "line 4 must stay the same" and "don't change anything except line 3" are
 * taken out of a goal and kept by the edits themselves; read as an ordinary rule, "don't change
 * line 3" would forbid every write. Such a rule often names more than lines: in "don't touch line 3
 * and the docs folder" only the line is taken out, and the rest stays a rule of its own.
 */

interface LineProtection {
  readonly spans: readonly LineSpan[];
  /** The file it is about; every file the goal edits when none was named. */
  readonly file?: string;
  readonly words: string;
  /** "Nothing except line 3": the lines that may change. The spans are then all the others. */
  readonly only?: readonly LineSpan[];
}

interface GoalWithoutLineProtections {
  readonly protections: readonly LineProtection[];
  /** The goal without those lines, for reading the steps and the other rules. */
  readonly rest: string;
}

/** Past the last line any file has. */
const NO_LAST_LINE = 1_000_000_000;

const CONNECTIVE_SOURCE = "(?:[,;]\\s*)?(?:\\b(?:and|but|then|while|also|please|yet|though)\\s+){0,3}";
const KEEP_VERBS = "leave|leaving|keep|keeping|preserve|preserving|protect|protecting|skip|skipping|ignore|ignoring|exclude|excluding|omit|omitting|spare|sparing";
const EXCEPT_SOURCE = "except(?:\\s+for)?|other\\s+than|apart\\s+from|aside\\s+from|besides|save\\s+for";
const KEEP_SOURCE = `(?:${KEEP_VERBS}|not|never|${EXCEPT_SOURCE})\\s+`;
const NEGATION_SOURCE = "(?:do\\s+not|don't|don\u2019t|dont|must\\s+not|mustn't|should\\s+not|shouldn't|never|without|avoid|not)";
const TOUCH_SOURCE = "(?:ever\\s+)?(?:touch|chang|edit|modify|alter|updat|replac|delet|remov|overwrit|rewrit|affect|writ|mess\\s+with|break)(?:e|es|ing|ying|y)?";
const HANDS_OFF_SOURCE = `(${NEGATION_SOURCE})\\s+${TOUCH_SOURCE}\\s+`;
const EXCEPT_LEAD_RE = new RegExp(`^[\\s,;]*(?:${EXCEPT_SOURCE})\\s+$`, "i");
const LEAD_RE = new RegExp(`(${CONNECTIVE_SOURCE})\\b(?:${HANDS_OFF_SOURCE}|${KEEP_SOURCE})`, "gi");

const KEPT_TAIL_RE =
  /^\s+(?:alone|untouched|unchanged|unmodified|unedited|intact|as[\s-]is|as\s+(?:it|they)\s+(?:is|are|was|were)|the\s+(?:way\s+(?:it|they)\s+(?:is|are)|same)|exactly\s+as\s+(?:it|they)\s+(?:is|are)|out(?:\s+of\s+(?:it|this))?|be)\b/i;
const MUST_STAY_RE =
  /^\s+(?:(?:(?:must|should|has\s+to|have\s+to|needs?\s+to|is\s+to|are\s+to)\s+(?:stay|remain|be\s+(?:left|kept))|stays?|remains?)(?:\s+(?:the\s+same|as\s+(?:it|they)\s+(?:is|are)|as[\s-]is|unchanged|untouched|alone|intact))?|(?:must|should|has\s+to|have\s+to|needs?\s+to|is\s+to|are\s+to)\s+not\s+(?:be\s+)?(?:chang|touch|edit|modif|alter)(?:e|ed|ied)?)\b/i;
const MAY_CHANGE_RE =
  /^\s+(?:should|may|must|can|could|will|shall|is\s+(?:allowed|supposed|meant)\s+to|are\s+(?:allowed|supposed|meant)\s+to|is\s+to|are\s+to|gets?|is|are)\s+(?:be\s+)?(?:chang|touch|edit|modif|alter|updat|replac)(?:e|ed|ied|y)?\b/i;
const TOO_RE = /^\s+(?:at\s+all|either|too|as\s+well|please|also)\b/i;
const OF_FILE_RE = new RegExp(`^\\s*(?:,\\s*)?(?:of|in|from)\\s+(?:the\\s+file\\s+)?["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?(?![\\w/])`, "i");

const SEPARATOR_RE = /^\s*(?:,\s*(?:(?:and|or|nor)\s+)?|(?:and|or|nor)\s+|&\s*)(?:also\s+)?/i;
const END_RE = /^\s*(?:$|[.;:!?\n)](?!\w)|(?:but|then|while|so|because|yet|though)\b)/i;
const BEFORE_LINE_RE = /^(?:even\s+)?(?:(?:anything|any\s+text|it|them)\s+)?(?:(?:on|in|at|to|for|from)\s+)?(?:the\s+)?$/i;
const PLACE_LEAD_RE = /^(?:on|in|at)\s/i;

/** Words that start a new part of the sentence instead of naming one more thing. */
const VERBS = new Set(
  wordsIn(`change changing replace replacing set update updating swap substitute modify edit rename make fix write writing create save append add insert delete deleting remove removing erase run running execute
   extract copy move leave leaving keep keeping preserve preserving read open check verify use using commit push publish deploy touch touching put turn switch do don't don\u2019t dont never not no without avoid
   please stop only just must should email send`),
);
/** What an unfinished list may be followed by when something new starts there. */
const NEW_PART_RE = /^(?:on|in|at|then|but|while|so|because|yet|though|line|lines)$/i;
const DETERMINER_RE = /^(?:the|a|an|my|our|its|their|this|that|any|all|every|each|other)$/i;
const ITEM_STOP_RE = /^(?:and|or|nor|but|then|while|so|because|unless|if|when|to|with|by|into|as|should|must|may|can|will|is|are|has|have|alone|untouched|unchanged|unmodified|intact|too|either)$/i;

interface Item {
  readonly start: number;
  readonly end: number;
  /** Where the comma or word before it starts. */
  readonly joinedAt: number;
  readonly ref?: FoundReference;
  readonly file?: string;
  /** "or delete files": something else that is not to be done. */
  readonly action?: true;
}

interface ItemList {
  readonly items: readonly Item[];
  readonly end: number;
  /** False when the list goes on in a way that was not understood. */
  readonly complete: boolean;
}

/** Reads "line 3, config.env and the docs folder" from `from` on. */
function readList(masked: string, refs: readonly FoundReference[], from: number): ItemList {
  const items: Item[] = [];
  let at = from;
  let joinedAt = from;
  let strong = false;
  const rest = (start: number): string => masked.slice(start, start + 400);
  const goesOn = (end: number): boolean => {
    const text = rest(end);
    return END_RE.test(text) || SEPARATOR_RE.test(text) || KEPT_TAIL_RE.test(text) || MUST_STAY_RE.test(text) || TOO_RE.test(text);
  };
  for (;;) {
    const ref = refs.find((r) => r.start >= at && r.start - at < 40 && BEFORE_LINE_RE.test(masked.slice(at, r.start)));
    let item: Item | null = null;
    if (ref) {
      const file = OF_FILE_RE.exec(rest(ref.end));
      const end = ref.end + (file?.[0].length ?? 0);
      // "a.txt, and on line 3 replace x with y" starts something new.
      const behind = /^\s*,?\s*([\w'\u2019]+)/.exec(rest(end))?.[1]?.toLowerCase() ?? "";
      const isPlace = PLACE_LEAD_RE.test(masked.slice(at, ref.start)) && VERBS.has(behind) && !END_RE.test(rest(end));
      if (items.length === 0 || (goesOn(end) && !isPlace)) item = { start: at, end, joinedAt, ref, ...(file?.[1] ? { file: file[1] } : {}) };
    } else {
      let count = 0;
      let before = "";
      let end = at;
      let action = false;
      let expected = at;
      for (const m of rest(at).matchAll(/[^\s,;!?()]+/g)) {
        const start = at + m.index;
        if (count >= 10 || !/^\s*$/.test(masked.slice(expected, start)) || masked.slice(expected, start).includes("\n")) break;
        const word = m[0].replace(/(?<![.:])[.:]+$/, "");
        const isVerb = VERBS.has(word.toLowerCase()) && !DETERMINER_RE.test(before);
        if (ITEM_STOP_RE.test(word) || (isVerb && !(count === 0 && strong))) break;
        if (isVerb) action = true;
        end = start + word.length;
        expected = start + m[0].length;
        if (word !== m[0]) break;
        count += 1;
        before = m[0];
      }
      if (end > at && goesOn(end)) item = { start: at, end, joinedAt, ...(action ? { action: true as const } : {}) };
    }
    if (!item) {
      const next = /^["'\s]*([\w'\u2019]+)/.exec(rest(at))?.[1]?.toLowerCase() ?? "";
      return { items, end: joinedAt, complete: items.length > 0 && (VERBS.has(next) || NEW_PART_RE.test(next)) };
    }
    items.push(item);
    const last = item.end;
    const separator = SEPARATOR_RE.exec(rest(last));
    if (!separator) return { items, end: last, complete: goesOn(last) };
    joinedAt = last;
    at = last + separator[0].length;
    strong = /\b(?:or|nor)\b/i.test(separator[0]);
  }
}

interface Phrase {
  readonly start: number;
  readonly end: number;
  readonly protections: readonly LineProtection[];
  /** What stays of it in the goal; null when it has to stay as it is. */
  readonly left: string | null;
}

/** The rule that stays when its lines are taken out: `lead` + the other things + `tail`. */
function withoutLines(goal: string, lead: { readonly text: string; readonly negation?: string }, list: ItemList, tail: string): string | null {
  const others = list.items.filter((i) => !i.ref);
  if (others.length === 0) return list.complete ? "" : null;
  const named = list.items.find((i) => i.file !== undefined)?.file;
  let text = "";
  for (const item of others) {
    const words = goal.slice(item.start, item.end).replace(/^nothing\b/i, "anything");
    if (item.action) text += `${text ? `${tail} and ${(lead.negation ?? "don't").toLowerCase()}` : (lead.negation ?? "don't")} ${words}`;
    // "Line 3 of a.txt or any other file" leaves a.txt as the only file that may change.
    else if (named !== undefined && /^(?:(?:any|all|every|the)\s+)?(?:other|remaining)\s+files?$/i.test(words)) return ` don't change any file except ${named}`;
    else if (text) text += `${goal.slice(item.joinedAt, item.start)}${words}`;
    else text = `${lead.text}${lead.negation && /^(?:on|in|at|from|to)\s/i.test(words) ? "anything " : ""}${words}`;
  }
  return others.some((i) => i.action) ? text : `${text}${tail}`;
}

/** A part of the goal as it is quoted back. */
const ownWords = (part: string): string => part.replace(/^[\s,;]+/, "").trim();

const lineProtections = (goal: string, lead: string, tail: string, list: ItemList): LineProtection[] =>
  list.items.flatMap((item) =>
    item.ref
      ? [{ spans: mergeSpans(item.ref.spans), ...(item.file ? { file: item.file } : {}), words: ownWords(onOneLine(`${lead}${goal.slice(item.start, item.end)}${tail}`)) }]
      : [],
  );

const isLine = (r: FoundReference): boolean => r.spans.every(([from]) => from >= 1);

/** "Don't touch the docs folder and line 3", "leave line 3 alone", "but not on line 1". */
function ledPhrase(goal: string, masked: string, refs: readonly FoundReference[], ref: FoundReference): Phrase | null {
  for (const m of [...masked.slice(0, ref.start).matchAll(LEAD_RE)].reverse()) {
    const from = m.index + m[0].length;
    const list = readList(masked, refs, from);
    if (!list.items.some((i) => i.ref === ref)) continue;
    let end = list.end;
    let tail = "";
    let behind: string | undefined;
    for (const re of [MUST_STAY_RE, KEPT_TAIL_RE, OF_FILE_RE, TOO_RE]) {
      const more = re.exec(masked.slice(end));
      if (!more) continue;
      // "Leave line 3 alone in a.txt": the file may also stand behind.
      if (re === OF_FILE_RE) behind = more[1];
      tail += goal.slice(end, end + more[0].length);
      end += more[0].length;
    }
    const complete = list.complete && (END_RE.test(masked.slice(end)) || SEPARATOR_RE.test(masked.slice(end)));
    const lead = goal.slice(m.index, from);
    const items = behind ? list.items.map((i) => (i.ref && !i.file ? { ...i, file: behind } : i)) : list.items;
    // "Replace x with y except on line 3 of a.txt" names the file only here.
    const file = EXCEPT_LEAD_RE.test(lead) ? items.find((i) => i.file)?.file : undefined;
    const isNamedOnlyHere = file !== undefined && !`${goal.slice(0, m.index)}${goal.slice(end)}`.toLowerCase().includes(file.toLowerCase());
    const rest = complete ? withoutLines(goal, { text: lead, ...(m[2] ? { negation: m[2] } : {}) }, { ...list, items, complete }, tail) : null;
    return {
      start: m.index,
      end,
      protections: lineProtections(goal, lead, tail, { ...list, items }),
      left: rest === "" && isNamedOnlyHere ? ` in ${file}` : rest,
    };
  }
  return null;
}

const STANDS_ALONE_RE = new RegExp(`${CONNECTIVE_SOURCE}(?:the\\s+)?$`, "i");

/** "Line 2 must not change", "the docs folder and line 2 must stay the same". */
function stayingPhrase(goal: string, masked: string, refs: readonly FoundReference[], ref: FoundReference): Phrase | null {
  const sentence = Math.max(0, ...[...masked.slice(0, ref.start).matchAll(/[.;!?](?=\s)\s*|\n\s*/g)].map((m) => m.index + m[0].length));
  const own = ref.start - (STANDS_ALONE_RE.exec(masked.slice(0, ref.start))?.[0].length ?? 0);
  for (const [start, from] of [[sentence, sentence], [own, ref.start]] as const) {
    const list = readList(masked, refs, from);
    const tail = list.items.some((i) => i.ref === ref) ? MUST_STAY_RE.exec(masked.slice(list.end)) : null;
    if (!tail) continue;
    const end = list.end + tail[0].length;
    const said = goal.slice(list.end, end);
    return { start, end, protections: lineProtections(goal, "", said, list), left: withoutLines(goal, { text: "" }, { ...list, complete: true }, said) };
  }
  return null;
}

const LINES = "lines?";
const EVERY_SOURCE =
  `(?:any(?:thing|where)|everywhere|nowhere|any(?:\\s+other)?(?:\\s+(?:single\\s+)?(?:${LINES}|text|part))?(?:\\s+else)?|everything(?:\\s+else)?|nothing(?:\\s+else)?|every(?:\\s+other)?(?:\\s+single)?\\s+${LINES}|all(?:\\s+of)?(?:\\s+the)?(?:\\s+other)?(?:\\s+${LINES})?|no(?:\\s+other)?\\s+${LINES}|no\\s+other\\s+(?:part|text)|the\\s+(?:rest|whole\\s+file|other\\s+${LINES})|it\\s+all)`;
const IN_FILE_SOURCE = `(?:\\s+(?:of|in|on|from)\\s+(?:(?:the\\s+file\\s+)?["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?|it|there|the\\s+file|that\\s+file))?`;
/** Stands right before the line in "leave everything except line 3 alone". */
const EVERY_BUT_RE = new RegExp(
  `(${CONNECTIVE_SOURCE})(?:\\b(?:(${NEGATION_SOURCE}\\s+${TOUCH_SOURCE})|(${KEEP_VERBS})|(${TOUCH_SOURCE}))\\s+)?\\b(${EVERY_SOURCE})${IN_FILE_SOURCE}\\s*,?\\s+(?:${EXCEPT_SOURCE}|but(?:\\s+(?:not|for))?|than|outside(?:\\s+of)?)\\s+(?:(?:on|in|at|for|from)\\s+)?(?:the\\s+)?$`,
  "i",
);
const BUT_RE = /\b(?:but(?:\s+(?:not|for))?|than|outside(?:\s+of)?)\s+(?:(?:on|in|at|for|from)\s+)?(?:the\s+)?$/i;
const ONLY_LEAD_RE = new RegExp(`(${CONNECTIVE_SOURCE})\\bonly\\s+(?:(${TOUCH_SOURCE})\\s+)?(?:the\\s+)?$`, "i");

/** "Leave everything except line 3 alone", "nothing but line 3 may change", "only line 3 should change". */
function onlyPhrase(goal: string, masked: string, ref: FoundReference): Phrase | null {
  const before = masked.slice(0, ref.start);
  let end = ref.end;
  const take = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(masked.slice(end));
    if (m) end += m[0].length;
    return m;
  };
  const every = EVERY_BUT_RE.exec(before);
  const only = every ? null : ONLY_LEAD_RE.exec(before);
  const lead = every ?? only;
  if (!lead) return null;
  const [, , negated, kept, , what = ""] = every ?? [];
  const behind = take(OF_FILE_RE)?.[1];
  const mayChange = take(MAY_CHANGE_RE) !== null;
  if (!mayChange) take(KEPT_TAIL_RE);
  const file = behind ?? take(OF_FILE_RE)?.[1];
  take(TOO_RE);
  let start = lead.index;
  if (every) {
    const sentence = before.slice(0, start).split(/[.;!?]\s|\n/).pop() ?? "";
    // "Don't replace it anywhere except on line 3": the whole sentence is the rule.
    const denied = /^any/i.test(what) ? new RegExp(`\\b${NEGATION_SOURCE}\\b`, "i").exec(sentence) : null;
    if (denied) start -= sentence.length - denied.index;
    const forbids = /^no/i.test(what) ? negated === undefined : negated !== undefined || kept !== undefined || denied !== null;
    if (!forbids) {
      // "Change every line but line 3" wants the others changed: there, line 3 is what stays.
      const but = BUT_RE.exec(before);
      const isWhole = (/^[,;]/.test(lead[1] ?? "") || /(?:^|[.,;:!?\n])\s*$/.test(before.slice(0, start))) && END_RE.test(masked.slice(end));
      if (isWhole) return { start, end, protections: [{ spans: mergeSpans(ref.spans), ...(file ? { file } : {}), words: ownWords(goal.slice(start, end)) }], left: "" };
      const words = goal.slice(but?.index ?? 0, end).trim();
      return but ? { start: but.index, end, protections: [{ spans: mergeSpans(ref.spans), ...(file ? { file } : {}), words }], left: file ? ` in ${file}` : "" } : null;
    }
  } else if (!/^\s*(?:$|[.,;!?\n)])/.test(masked.slice(end)) || !(mayChange || (only?.[2] !== undefined && before.slice(0, only.index).trim()))) {
    return null;
  }
  const others: LineSpan[] = [];
  let next = 1;
  for (const [from, to] of mergeSpans(ref.spans)) {
    if (from > next) others.push([next, from - 1]);
    next = to + 1;
  }
  others.push([next, NO_LAST_LINE]);
  const words = ownWords(goal.slice(start, end));
  const inFile = file ?? every?.[6];
  return {
    start,
    end,
    protections: [{ spans: others, ...(inFile ? { file: inFile } : {}), words, only: mergeSpans(ref.spans) }],
    // "Anything except line 3 of a.txt" is about other files too, "anything in a.txt except line 3" is not.
    left: file ? `${lead[1] ?? ""}don't change any file except ${file}` : "",
  };
}

/** "ln 2" and "L3" are lines too. */
function spellOutLines(goal: string): string {
  const masked = maskQuotedText(goal);
  let out = goal;
  for (const m of [...masked.matchAll(/\bl(ns?)\.?\s*(?=#?\d)|(?<=\b(?:on|at|in|only)\s+(?:the\s+)?|\()L(?=\d{1,6}\s*(?:$|[,.;:)-]|(?:of|in|and|or|to)\b))/gi)].reverse()) {
    if (m[1] === undefined && m[0] !== "L") continue;
    out = `${out.slice(0, m.index)}line${/s/i.test(m[1] ?? "") ? "s" : ""} ${out.slice(m.index + m[0].length)}`;
  }
  return out;
}

/**
 * Takes the lines that are to stay as they are out of a goal, and leaves the rest of each rule. A
 * line named together with folders and files is protected like them, wherever it stands in the list.
 */
export function takeLineProtections(raw: string): GoalWithoutLineProtections {
  const goal = spellOutLines(tidyGoal(raw));
  const masked = maskQuotedText(goal);
  const refs = findNumberedReferences(masked);
  const phrases: Phrase[] = [];
  for (const ref of refs) {
    if (!isLine(ref) || phrases.some((p) => ref.start >= p.start && ref.start < p.end)) continue;
    const phrase = onlyPhrase(goal, masked, ref) ?? ledPhrase(goal, masked, refs, ref) ?? stayingPhrase(goal, masked, refs, ref);
    if (phrase && !phrases.some((p) => phrase.start < p.end && p.start < phrase.end)) phrases.push(phrase);
  }
  const protections = phrases.flatMap((p) => p.protections);
  let rest = goal;
  for (const { start, end, left } of [...phrases].sort((a, b) => b.start - a.start)) {
    if (left === null) continue;
    const before = rest.slice(0, start).trimEnd();
    // A sentence that is gone takes its full stop with it.
    const after = left === "" && /(?:^|[.;:!?])$/.test(before) ? rest.slice(end).replace(/^\s*[.,;:!]+/, "") : rest.slice(end);
    rest = `${before}${before && !/^[\s.,;:!?]/.test(left || after) ? " " : ""}${left}${after}`;
  }
  // "Don't change line 3 and replace x": what is left starts with the next step.
  return { protections, rest: rest === goal ? goal : rest.replace(/^[\s.,;:!]+/, "").replace(/^(?:(?:and|but|then|also)\s+)+/i, "").trim() };
}

/** The protections that apply to one file. */
export function protectionsFor(protections: readonly LineProtection[], file: string): LineProtection[] {
  const wanted = file.toLowerCase();
  return protections.filter((p) => {
    if (p.file === undefined) return true;
    const named = p.file.toLowerCase();
    return wanted === named || wanted.endsWith(`/${named}`);
  });
}

/** The lines of one file that are to stay as they are. */
export function protectedLinesFor(protections: readonly LineProtection[], file: string): LineSpan[] {
  return mergeSpans(protectionsFor(protections, file).flatMap((p) => p.spans));
}
