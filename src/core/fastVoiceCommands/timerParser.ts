import {
  MAX_TIMER_DURATION_MS,
  MIN_TIMER_DURATION_MS,
  formatDurationWords,
  joinSpoken,
} from "./earconsAndTimers.ts";
import {
  TIMER_UNIT_MS,
  lowAt,
  readBareAmount,
  readTimerDuration,
  scanTimerItems,
  tokenizeTimerText,
} from "./timerTokenizer.ts";
import type {
  FastVoiceTimerClarifyReason,
  FastVoiceTimerSpec,
  ParsedFastVoiceCommand,
  TimerItem,
  TimerReference,
  TimerSegmentReading,
  TimerToken,
  TimerUnit,
  TimerWordItem,
} from "./types.ts";

const LABEL_STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "my",
  "our",
  "your",
  "me",
  "us",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "for",
  "of",
  "to",
  "on",
  "in",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "but",
  "so",
  "then",
  "also",
  "because",
  "as",
  "if",
  "until",
  "till",
  "when",
  "while",
  "please",
  "thanks",
  "thank",
  "you",
  "now",
  "timer",
  "timers",
  "set",
  "start",
  "put",
  "add",
  "create",
  "make",
  "run",
  "begin",
  "give",
  "another",
  "second",
  "new",
  "quick",
  "short",
  "long",
  "countdown",
  "more",
  "extra",
  "one",
  "um",
  "uh",
  "er",
  "hmm",
  "okay",
  "ok",
  "well",
  "just",
  "called",
  "named",
  "labeled",
  "labelled",
  "is",
  "are",
  "was",
  "be",
  "i",
  "i'm",
  "im",
  "up",
  "again",
  "instead",
  "actually",
  "no",
  "wait",
  "right",
  "away",
]);
const LABEL_LEAD_WORDS: ReadonlySet<string> = new Set(["the", "my", "our", "your"]);
const LABEL_NAMING_WORDS: ReadonlySet<string> = new Set(["called", "named", "labeled", "labelled"]);
const LABEL_INTRO_WORDS: ReadonlySet<string> = new Set(["for", ...LABEL_NAMING_WORDS]);
const REQUEST_OPENERS: ReadonlySet<string> = new Set([
  "another",
  "one",
  "a",
  "an",
  "second",
  "2nd",
  "more",
  "timer",
]);
const TIMER_TRAILING_FILLERS: ReadonlySet<string> = new Set([
  "please",
  "thanks",
  "thank",
  "you",
  "now",
  "right",
  "away",
  "ok",
  "okay",
  "instead",
]);
const GENERIC_TIMER_NAMES: ReadonlySet<string> = new Set([
  "active",
  "current",
  "running",
  "next",
  "last",
  "only",
  "that",
  "this",
]);

function isLabelWord(item: TimerItem | undefined): item is TimerWordItem {
  return item?.kind === "word" && !LABEL_STOP_WORDS.has(item.low);
}

/** Up to three name words from `start`, after an optional "the" / "my". */
function readLabelAt(
  items: readonly TimerItem[],
  start: number,
): { label: string; end: number } | null {
  const isLeadWord = (item: TimerItem | undefined): boolean =>
    item?.kind === "word" && LABEL_LEAD_WORDS.has(item.low);
  let at = start;
  while (isLeadWord(items[at])) at += 1;
  const words: string[] = [];
  while (words.length < 3) {
    const item = items[at];
    if (!isLabelWord(item)) break;
    words.push(item.raw);
    at += 1;
  }
  return words.length > 0 ? { label: words.join(" "), end: at } : null;
}

/** The timer's name in one request: "called tea", "for the pasta", "a pasta timer". */
function extractTimerLabel(items: readonly TimerItem[]): string | null {
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (item?.kind === "word" && LABEL_NAMING_WORDS.has(item.low)) {
      const named = readLabelAt(items, k + 1);
      if (named) return named.label;
    }
  }
  let opensRequest = true;
  let previous: TimerItem | undefined;
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (!item || item.kind === "punct") continue;
    if (item.kind === "word" && item.low === "for") {
      const afterTime =
        previous?.kind === "time" ||
        previous?.kind === "bare" ||
        (previous?.kind === "word" && previous.low === "timer");
      if (afterTime || opensRequest) {
        const forLabel = readLabelAt(items, k + 1);
        if (forLabel) return forLabel.label;
      }
    }
    opensRequest = opensRequest && item.kind === "word" && REQUEST_OPENERS.has(item.low);
    previous = item;
  }
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (item?.kind !== "word" || item.low !== "timer") continue;
    const words: string[] = [];
    for (let back = k - 1; back >= 0 && words.length < 3; back -= 1) {
      const before = items[back];
      if (!isLabelWord(before)) break;
      words.unshift(before.raw);
    }
    if (words.length > 0) return words.join(" ");
  }
  return null;
}

/** After the final time, only a name ("for the pasta", "pasta timer") and politeness may follow. */
function trailingReadsAsLabel(items: readonly TimerItem[], start: number): boolean {
  let at = start;
  const skipPunct = (): void => {
    while (items[at]?.kind === "punct") at += 1;
  };
  skipPunct();
  let probe = at;
  while (probe - at < 3 && isLabelWord(items[probe])) probe += 1;
  const timerWord = items[probe];
  if (timerWord?.kind === "word" && (timerWord.low === "timer" || timerWord.low === "timers")) {
    at = probe + 1;
  }
  skipPunct();
  const intro = items[at];
  const forWhom = items[at + 1];
  if (
    intro?.kind === "word" &&
    intro.low === "for" &&
    forWhom?.kind === "word" &&
    (forWhom.low === "me" || forWhom.low === "us")
  ) {
    at += 2;
  } else if (intro?.kind === "word" && LABEL_INTRO_WORDS.has(intro.low)) {
    const label = readLabelAt(items, at + 1);
    if (!label) return false;
    at = label.end;
  }
  for (; at < items.length; at += 1) {
    const item = items[at];
    if (item?.kind === "punct") continue;
    if (item?.kind === "word" && TIMER_TRAILING_FILLERS.has(item.low)) continue;
    return false;
  }
  return true;
}

function clarifyTimer(reason: FastVoiceTimerClarifyReason, reply: string): ParsedFastVoiceCommand {
  return { kind: "timer", subcommand: "clarify", reason, reply };
}

export const UNCLEAR_CORRECTION_REPLY =
  "I couldn't tell which time you meant, so I didn't change anything. Please say it again.";

function unclearSplitReply(heard: readonly number[]): string {
  if (heard.length < 2) return UNCLEAR_CORRECTION_REPLY;
  return `I heard ${joinSpoken(heard.map(formatDurationWords))}. Is that one timer or ${heard.length}? Please say it again.`;
}

/** "5 and 10 minutes", "10 or 15 minutes", "5 to 10 minutes": a number left hanging before a time. */
function hasDanglingNumberBeforeTime(items: readonly TimerItem[]): boolean {
  return items.some((item, k) => {
    if (item.kind !== "word" || !item.numeric) return false;
    const joiner = items[k + 1];
    const joined =
      joiner?.kind === "punct" ||
      (joiner?.kind === "word" &&
        (joiner.low === "and" || joiner.low === "or" || joiner.low === "to"));
    return joined && items[k + 2]?.kind === "time";
  });
}

/**
 * What a unit-less number means, in the unit of `reference` (the time it corrects, or the request
 * before it). Null when that is unclear: the reference mixed units, or the result would be over ten
 * times larger or smaller than the reference ("an hour, no make it 20" is not 20 hours).
 */
function bareTimeFrom(amount: number, reference: TimerReference): number | null {
  if (!reference.unit) return null;
  const ms = amount * TIMER_UNIT_MS[reference.unit];
  const ratio = ms / reference.ms;
  return ratio >= 0.1 && ratio <= 10 ? ms : null;
}

/** "five more", "5 minutes extra": time added, not a new length. */
const TIMER_MORE_WORDS: ReadonlySet<string> = new Set(["more", "extra"]);

/** The unit a time was said in, or null when it is not a whole number of it ("a minute and a half"). */
function wholeUnitOf(ms: number, unit: TimerUnit | null): TimerUnit | null {
  return unit !== null && Number.isInteger(ms / TIMER_UNIT_MS[unit]) ? unit : null;
}

/**
 * Reads `text` as nothing but a time value: a time ("15 minutes", used as said), a bare number
 * ("fifteen", in the unit of `reference`; see `bareTimeFrom`), either one with "more" ("five
 * more", "5 more minutes"). `unit` is the unit it was said in, or null when mixed. Null when the
 * text is anything else; `{ unclear: true }` for a bare number that cannot be placed.
 */
export function readTimeValue(
  text: string,
  reference?: { ms: number; unit: TimerUnit | null },
): { ms: number; unit: TimerUnit | null; more: boolean } | { unclear: true } | null {
  const tokens = tokenizeTimerText(text);
  while (tokens.at(-1)?.punct) tokens.pop();
  if (tokens.length === 0) return null;
  const time = readTimerDuration(tokens, 0);
  if (time) {
    const trailingMore = !time.more && TIMER_MORE_WORDS.has(lowAt(tokens, time.end));
    if (time.end + (trailingMore ? 1 : 0) !== tokens.length) return null;
    return {
      ms: Math.round(time.ms),
      unit: wholeUnitOf(time.ms, time.unit),
      more: time.more || trailingMore,
    };
  }
  const bare = readBareAmount(tokens, 0);
  if (!bare) return null;
  const more = TIMER_MORE_WORDS.has(lowAt(tokens, bare.end));
  if (bare.end + (more ? 1 : 0) !== tokens.length) return null;
  const ms = reference ? bareTimeFrom(bare.amount, reference) : null;
  if (ms === null || !reference) return { unclear: true };
  return { ms: Math.round(ms), unit: reference.unit, more };
}

/**
 * The unit of the one time said in `text`, kept for a later bare number. Null when it says no
 * time, more than one (a corrected time counts as another), or a mixed one.
 */
export function spokenTimeUnit(text: string): TimerUnit | null {
  const times = scanTimerItems(tokenizeTimerText(text), false).filter(
    (item) => item.kind === "time" || item.kind === "bare",
  );
  const [only] = times;
  return times.length === 1 && only?.kind === "time" ? wholeUnitOf(only.ms, only.unit) : null;
}

/**
 * Reads one timer request. Each later time must be introduced by a correction, which replaces
 * the time before it; two times with nothing between them is unclear and asks. A bare number
 * takes its unit from the time it corrects, or from `previous`, the request before (undefined
 * when there is none); see `bareTimeFrom`.
 */
function readTimerSegment(
  items: readonly TimerItem[],
  previous: TimerReference | undefined,
): TimerSegmentReading {
  const heard = items.flatMap((item) => (item.kind === "time" ? [item.ms] : []));
  if (hasDanglingNumberBeforeTime(items)) {
    return { kind: "ask", command: clarifyTimer("unclear_split", UNCLEAR_CORRECTION_REPLY) };
  }
  let current: { ms: number; unit: TimerUnit | null; at: number } | null = null;
  let correctionAt = -1;
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (!item) continue;
    if (item.kind === "correction") {
      if (current) correctionAt = k;
      continue;
    }
    if (item.kind !== "time" && item.kind !== "bare") continue;
    if (current && correctionAt < 0) {
      return { kind: "ask", command: clarifyTimer("unclear_split", unclearSplitReply(heard)) };
    }
    let ms: number;
    let unit: TimerUnit | null;
    if (item.kind === "time") {
      ms = item.ms;
      unit = item.unit;
    } else {
      const reference: TimerReference | undefined = current ?? previous;
      if (!reference) return { kind: "unreadable" };
      const resolved = bareTimeFrom(item.amount, reference);
      if (resolved === null) {
        return {
          kind: "ask",
          command: clarifyTimer("unclear_correction", UNCLEAR_CORRECTION_REPLY),
        };
      }
      ms = resolved;
      unit = reference.unit;
    }
    current = { ms, unit, at: k };
    correctionAt = -1;
  }
  if (!current) return { kind: "none" };
  if (correctionAt >= 0) {
    // A correction with no new time after it: a cut-off sentence asks; anything else is not ours.
    const onlyFillers = items
      .slice(correctionAt + 1)
      .every(
        (item) =>
          item.kind === "punct" || (item.kind === "word" && TIMER_TRAILING_FILLERS.has(item.low)),
      );
    return onlyFillers
      ? { kind: "ask", command: clarifyTimer("unclear_correction", UNCLEAR_CORRECTION_REPLY) }
      : { kind: "unreadable" };
  }
  if (!trailingReadsAsLabel(items, current.at + 1)) return { kind: "unreadable" };
  return {
    kind: "time",
    ms: Math.round(current.ms),
    unit: current.unit,
    label: extractTimerLabel(items),
  };
}

/** Polite or hesitant openings that do not change what is asked: "okay so um can you ...". */
const TIMER_LEAD_FILLER_RE =
  /^(?:(?:ok(?:ay)?|so|um+|uh+|er+|hmm+|well|alright|right|hey|oh|actually)\b[\s,]*)*(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|i'd\s+like\s+(?:you\s+)?to\s+|i\s+(?:want|need)\s+(?=(?:a|an|another)\s)|let'?s\s+|go\s+ahead\s+and\s+)?/i;

const TIMER_SET_START_RE =
  /^(?:please\s+)?(?:(?:set|start|put|add|create|make|run|begin|give\s+me|timer|another)\b|\d|a\s+|an\s+|(?:one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty|half)\b)/i;

export const TIMER_NOT_A_REQUEST_RE = /\b(?:explain|what\s+is\s+a|how\s+does\s+a|write|code)\b/i;

const TIMER_COUNT_WORDS: Readonly<Record<string, number>> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  both: 2,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
};

/** "set two timers ..." states how many timers are wanted. */
function statedTimerCount(tokens: readonly TimerToken[]): number | null {
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const count = TIMER_COUNT_WORDS[lowAt(tokens, i)];
    if (count !== undefined && lowAt(tokens, i + 1) === "timers") return count;
  }
  return null;
}

export const TIMER_RANGE_WORDS = "Timers can run from 1 second to 24 hours";

export function timerInRange(ms: number): boolean {
  return ms >= MIN_TIMER_DURATION_MS && ms <= MAX_TIMER_DURATION_MS;
}

/** Reads a request for one or more new timers; null when it is not one this parser can read. */
export function parseTimerSet(text: string): ParsedFastVoiceCommand | null {
  const body = text.replace(TIMER_LEAD_FILLER_RE, "");
  if (!TIMER_SET_START_RE.test(body)) return null;
  const tokens = tokenizeTimerText(body);
  const segments: TimerItem[][] = [[]];
  for (const item of scanTimerItems(tokens, true)) {
    if (item.kind === "split") segments.push([]);
    else segments.at(-1)?.push(item);
  }
  const specs: FastVoiceTimerSpec[] = [];
  let previous: TimerReference | undefined;
  for (let s = 0; s < segments.length; s += 1) {
    const reading = readTimerSegment(segments[s] ?? [], previous);
    if (reading.kind === "unreadable") return null;
    if (reading.kind === "ask") return reading.command;
    if (reading.kind === "none") {
      // "set two timers, one for 5 minutes and one for 10": the first part only announces them.
      if (s === 0 && segments.length > 1 && /\btimers\b/i.test(body)) continue;
      if (s === 0) return null;
      return clarifyTimer(
        "missing_time",
        "I didn't catch how long the next timer should be, so I didn't set any. Please say it again.",
      );
    }
    specs.push({ durationMs: reading.ms, label: reading.label ?? "timer" });
    previous = { ms: reading.ms, unit: reading.unit };
  }
  const [first] = specs;
  if (!first) return null;
  const stated = statedTimerCount(tokens);
  if (stated !== null && stated !== specs.length) {
    return clarifyTimer(
      "count_mismatch",
      `You asked for ${stated} timers but I caught ${specs.length}, so I didn't set any. Please say it again.`,
    );
  }
  if (stated === null && specs.length === 1 && /\btimers\b/i.test(body)) {
    return clarifyTimer(
      "count_mismatch",
      "You asked for timers but I caught only one time, so I didn't set any. Please say it again.",
    );
  }
  if (!specs.every((spec) => timerInRange(spec.durationMs))) {
    return clarifyTimer("out_of_range", `${TIMER_RANGE_WORDS}, so I didn't set one.`);
  }
  if (specs.length === 1) {
    return { kind: "timer", subcommand: "set", durationMs: first.durationMs, label: first.label };
  }
  return { kind: "timer", subcommand: "set_many", timers: specs };
}

/**
 * Collapses corrections for an edit: the corrected time takes the first time's place, giving a
 * skeleton like "add # to my timer". Null when the times do not read as one corrected time.
 */
function collapseTimerCorrections(
  items: readonly TimerItem[],
): { skeleton: string; ms: number } | null {
  const words: string[] = [];
  let current: TimerReference | null = null;
  let corrected = false;
  for (const item of items) {
    if (item.kind === "word") {
      words.push(item.low);
    } else if (item.kind === "correction") {
      if (current) corrected = true;
    } else if (item.kind === "time" || item.kind === "bare") {
      let next: TimerReference;
      if (item.kind === "time") {
        next = { ms: item.ms, unit: item.unit };
      } else {
        const resolved = current ? bareTimeFrom(item.amount, current) : null;
        if (!current || resolved === null) return null;
        next = { ms: resolved, unit: current.unit };
      }
      if (!current) words.push(item.kind === "time" && item.more ? "# more" : "#");
      else if (!corrected) return null;
      current = next;
      corrected = false;
    } else if (item.kind === "split") {
      return null;
    }
  }
  if (!current || corrected) return null;
  return { skeleton: words.join(" "), ms: Math.round(current.ms) };
}

const SKELETON_LABEL = "([a-z0-9][a-z0-9'_-]*(?: [a-z0-9][a-z0-9'_-]*){0,2})";
const SKELETON_TARGET = `(?:the |my |that |this )?(?:${SKELETON_LABEL} )?timer`;

/** "add 5 minutes to my timer", "give the pasta timer 2 more minutes", "5 more minutes on the timer". */
const TIMER_EXTEND_RES: readonly RegExp[] = [
  new RegExp(
    `^(?:add|put)(?: on)?(?: another| an extra| extra)? #(?: more| extra)? (?:to|on|onto) ${SKELETON_TARGET}$`,
  ),
  new RegExp(`^give ${SKELETON_TARGET}(?: another| an extra)? #(?: more| extra)?$`),
  new RegExp(`^(?:another #|# more|# extra) (?:on|to|for) ${SKELETON_TARGET}$`),
  new RegExp(`^(?:extend|lengthen) ${SKELETON_TARGET} by #$`),
];

/**
 * "give it 5 more minutes": the timer is only implied, so "more" (or "another") must be said, and
 * it is only taken as a timer edit while a timer is running (see `planTimerCommand`).
 */
const TIMER_IMPLICIT_EXTEND_RE = /^give it (?:another #|an extra #|# more|# extra)$/;

/** "change my timer to 15 minutes", "make the pasta timer 12 minutes". */
const TIMER_REPLACE_RES: readonly RegExp[] = [
  new RegExp(`^(?:change|reset|switch|update|adjust) ${SKELETON_TARGET} (?:to|for|into) #$`),
  new RegExp(`^make (?:the |my |that |this )(?:${SKELETON_LABEL} )?timer(?: into| for)? #$`),
];

function timerLabelQuery(raw: string | undefined): string | null {
  const words = (raw ?? "").split(" ").filter((word) => word && !LABEL_LEAD_WORDS.has(word));
  const label = words.join(" ");
  return label && !GENERIC_TIMER_NAMES.has(label) ? label : null;
}

/** Reads an edit of a running timer (extend or replace); null when it is not one. */
export function parseTimerEdit(text: string): ParsedFastVoiceCommand | null {
  const body = text.replace(TIMER_LEAD_FILLER_RE, "");
  const collapsed = collapseTimerCorrections(scanTimerItems(tokenizeTimerText(body), false));
  if (!collapsed) return null;
  const skeleton = collapsed.skeleton
    .replace(/^please /, "")
    .replace(/(?: (?:please|thanks|thank you|now|instead))+$/, "");
  const outOfRange = (): ParsedFastVoiceCommand =>
    clarifyTimer("out_of_range", `${TIMER_RANGE_WORDS}, so I left your timers as they were.`);
  for (const re of TIMER_EXTEND_RES) {
    const match = re.exec(skeleton);
    if (!match) continue;
    if (!timerInRange(collapsed.ms)) return outOfRange();
    const labelQuery = timerLabelQuery(match[1]);
    return {
      kind: "timer",
      subcommand: "extend",
      addMs: collapsed.ms,
      labelQuery,
      implicit: false,
    };
  }
  if (TIMER_IMPLICIT_EXTEND_RE.test(skeleton)) {
    if (!timerInRange(collapsed.ms)) return outOfRange();
    return {
      kind: "timer",
      subcommand: "extend",
      addMs: collapsed.ms,
      labelQuery: null,
      implicit: true,
    };
  }
  for (const re of TIMER_REPLACE_RES) {
    const match = re.exec(skeleton);
    if (!match) continue;
    if (!timerInRange(collapsed.ms)) return outOfRange();
    const labelQuery = timerLabelQuery(match[1]);
    return { kind: "timer", subcommand: "replace", durationMs: collapsed.ms, labelQuery };
  }
  return null;
}
