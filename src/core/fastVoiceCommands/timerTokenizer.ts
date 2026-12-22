import type {
  TimerAtom,
  TimerDuration,
  TimerItem,
  TimerNumber,
  TimerToken,
  TimerUnit,
} from "./types.ts";

export const TIMER_UNIT_MS: Readonly<Record<TimerUnit, number>> = { h: 3_600_000, m: 60_000, s: 1_000 };
const TIMER_UNIT_RANK: Readonly<Record<TimerUnit, number>> = { h: 3, m: 2, s: 1 };

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const TENS_WORDS: ReadonlySet<string> = new Set([
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
]);

const TIMER_TOKEN_RE = /\d+\.\d+|[a-z0-9]+(?:['-][a-z0-9]+)*|[,;:.!?]/gi;

export function tokenizeTimerText(text: string): TimerToken[] {
  const tokens: TimerToken[] = [];
  for (const match of text.replace(/[‘’]/g, "'").matchAll(TIMER_TOKEN_RE)) {
    const raw = match[0];
    tokens.push({ raw, low: raw.toLowerCase(), punct: /^[,;:.!?]$/.test(raw) });
  }
  return tokens;
}

export function lowAt(tokens: readonly TimerToken[], index: number): string {
  return tokens[index]?.low ?? "";
}

function onesValue(word: string): number | null {
  const value = WORD_NUMBERS[word];
  return value !== undefined && value >= 1 && value <= 9 ? value : null;
}

function readTimerNumber(tokens: readonly TimerToken[], i: number): TimerNumber | null {
  const tok = tokens[i];
  if (!tok || tok.punct) return null;
  const word = tok.low;
  if (/^\d+(?:\.\d+)?$/.test(word)) {
    return { value: Number(word), end: i + 1, article: false, digits: true };
  }
  if (word === "a" || word === "an") {
    if (lowAt(tokens, i + 1) === "couple") {
      const end = lowAt(tokens, i + 2) === "of" ? i + 3 : i + 2;
      return { value: 2, end, article: false, digits: false };
    }
    return { value: 1, end: i + 1, article: true, digits: false };
  }
  const hyphenated = /^([a-z]+)-([a-z]+)$/.exec(word);
  if (hyphenated) {
    const tensWord = hyphenated[1] ?? "";
    const tens = WORD_NUMBERS[tensWord];
    const ones = onesValue(hyphenated[2] ?? "");
    return TENS_WORDS.has(tensWord) && tens !== undefined && ones !== null
      ? { value: tens + ones, end: i + 1, article: false, digits: false }
      : null;
  }
  const value = WORD_NUMBERS[word];
  if (value === undefined) return null;
  if (TENS_WORDS.has(word)) {
    const ones = onesValue(lowAt(tokens, i + 1));
    if (ones !== null) return { value: value + ones, end: i + 2, article: false, digits: false };
  }
  return { value, end: i + 1, article: false, digits: false };
}

function timerUnitOf(word: string, afterDigits: boolean): TimerUnit | null {
  if (/^(?:hours?|hrs?)$/.test(word)) return "h";
  if (/^(?:minutes?|mins?)$/.test(word)) return "m";
  if (/^(?:seconds?|secs?)$/.test(word)) return "s";
  if (afterDigits && (word === "h" || word === "m" || word === "s")) return word;
  return null;
}

function readTimerUnit(
  tokens: readonly TimerToken[],
  i: number,
  afterDigits: boolean,
): TimerUnit | null {
  const tok = tokens[i];
  return tok && !tok.punct ? timerUnitOf(tok.low, afterDigits) : null;
}

function isAndAHalf(tokens: readonly TimerToken[], i: number): boolean {
  return (
    lowAt(tokens, i) === "and" && lowAt(tokens, i + 1) === "a" && lowAt(tokens, i + 2) === "half"
  );
}

const GLUED_DURATION_RE = /^(\d+(?:\.\d+)?)(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)$/;
const HYPHENATED_DURATION_RE =
  /^([a-z0-9]+(?:-[a-z]+)?)-(hours?|hrs?|minutes?|mins?|seconds?|secs?)$/;

/** "5-minute", "ten-minute", "twenty-five-minute", as speech-to-text often writes them. */
function readHyphenatedDuration(word: string): { amount: number; unit: TimerUnit } | null {
  const match = HYPHENATED_DURATION_RE.exec(word);
  if (!match) return null;
  const amountWord = match[1] ?? "";
  const num = readTimerNumber([{ raw: amountWord, low: amountWord, punct: false }], 0);
  const unit = timerUnitOf(match[2] ?? "", false);
  return num && num.end === 1 && !num.article && unit ? { amount: num.value, unit } : null;
}

/** One amount in one unit: "ten minutes", "a minute and a half", "two and a half hours", "half an hour", "10min". */
function readTimerAtom(tokens: readonly TimerToken[], i: number): TimerAtom | null {
  const tok = tokens[i];
  if (!tok || tok.punct) return null;
  const halfAt =
    (tok.low === "a" || tok.low === "an") && lowAt(tokens, i + 1) === "half" ? i + 1 : i;
  if (lowAt(tokens, halfAt) === "half") {
    const article = lowAt(tokens, halfAt + 1);
    const unitAt = article === "a" || article === "an" ? halfAt + 2 : halfAt + 1;
    const unit = readTimerUnit(tokens, unitAt, false);
    return unit ? { amount: 0.5, unit, end: unitAt + 1, more: false } : null;
  }
  let amount: number;
  let unit: TimerUnit | null;
  let end: number;
  let more = false;
  const glued = GLUED_DURATION_RE.exec(tok.low);
  const hyphenated = glued ? null : readHyphenatedDuration(tok.low);
  if (glued) {
    amount = Number(glued[1]);
    unit = timerUnitOf(glued[2] ?? "", true);
    end = i + 1;
  } else if (hyphenated) {
    ({ amount, unit } = hyphenated);
    end = i + 1;
  } else {
    const num = readTimerNumber(tokens, i);
    if (!num) return null;
    let at = num.end;
    if (!num.article && isAndAHalf(tokens, at)) {
      const halfUnit = readTimerUnit(tokens, at + 3, false);
      return halfUnit
        ? { amount: num.value + 0.5, unit: halfUnit, end: at + 4, more: false }
        : null;
    }
    const filler = lowAt(tokens, at);
    if ((filler === "more" || filler === "extra") && readTimerUnit(tokens, at + 1, num.digits)) {
      more = true;
      at += 1;
    }
    amount = num.value;
    unit = readTimerUnit(tokens, at, num.digits);
    end = at + 1;
    // "a second one" / "a second timer" asks for another timer, not for one second.
    if (num.article && unit === "s" && ["one", "timer"].includes(lowAt(tokens, end))) return null;
  }
  if (!unit) return null;
  if (isAndAHalf(tokens, end)) {
    amount += 0.5;
    end += 3;
  }
  return { amount, unit, end, more };
}

export function readTimerDuration(tokens: readonly TimerToken[], i: number): TimerDuration | null {
  const first = readTimerAtom(tokens, i);
  if (!first) return null;
  let ms = first.amount * TIMER_UNIT_MS[first.unit];
  let { end, more } = first;
  let last = first;
  let parts = 1;
  for (;;) {
    let at = end;
    if (lowAt(tokens, at) === ",") at += 1;
    if (lowAt(tokens, at) === "and") at += 1;
    const next = startsAnotherTimer(tokens, at) ? null : readTimerAtom(tokens, at);
    if (
      !next ||
      !Number.isInteger(last.amount) ||
      TIMER_UNIT_RANK[next.unit] >= TIMER_UNIT_RANK[last.unit]
    ) {
      break;
    }
    ms += next.amount * TIMER_UNIT_MS[next.unit];
    end = next.end;
    more = more || next.more;
    last = next;
    parts += 1;
  }
  return { ms, unit: parts === 1 ? first.unit : null, end, more };
}

/** A number with no unit, accepted only right after a correction or "another (one) for". */
export function readBareAmount(
  tokens: readonly TimerToken[],
  i: number,
): { amount: number; end: number } | null {
  const num = readTimerNumber(tokens, i);
  if (!num || num.article) return null;
  if (isAndAHalf(tokens, num.end)) return { amount: num.value + 0.5, end: num.end + 3 };
  return { amount: num.value, end: num.end };
}

const PAUSE_WORDS: readonly (readonly string[])[] = [["wait"], ["hold", "on"], ["hang", "on"]];
const PAUSE_SPANS: readonly (readonly string[])[] = [
  ["a", "second"],
  ["a", "sec"],
  ["a", "minute"],
  ["a", "moment"],
  ["one", "second"],
  ["one", "sec"],
  ["one", "minute"],
];

/**
 * Words that take back the time said before them: "actually make that", "no", "I mean". A pause
 * that names a unit ("wait a second", "hold on a minute") is hesitation, never a time.
 */
const CORRECTION_LEADS: readonly (readonly string[])[] = [
  ["actually"],
  ["no"],
  ["nope"],
  ...PAUSE_WORDS,
  ...PAUSE_WORDS.flatMap((pause) => PAUSE_SPANS.map((span) => [...pause, ...span])),
  ...PAUSE_SPANS.map((span) => ["just", ...span]),
  ["sorry"],
  ["oops"],
  ["or", "rather"],
  ["rather"],
  ["scratch", "that"],
  ["correction"],
  ["i", "mean"],
  ["i", "meant"],
  ["make", "that"],
  ["make", "it"],
  ["change", "that", "to"],
  ["change", "it", "to"],
  ["let's", "do"],
  ["let's", "say"],
  ["let's", "make", "it"],
  ["lets", "do"],
  ["lets", "say"],
];

/** Words that may follow a correction before the new time: "actually, set it to ...". */
const CORRECTION_TAILS: readonly (readonly string[])[] = [
  ["set", "it", "to"],
  ["set", "it", "for"],
  ["do"],
  ["it's"],
  ["its"],
  ["that's"],
  ["to"],
  ["for"],
  ["um"],
  ["uh"],
];

function phraseLengthAt(
  tokens: readonly TimerToken[],
  i: number,
  phrases: readonly (readonly string[])[],
): number {
  let best = 0;
  for (const phrase of phrases) {
    if (phrase.length > best && phrase.every((word, k) => lowAt(tokens, i + k) === word)) {
      best = phrase.length;
    }
  }
  return best;
}

/**
 * Length of a correction lead at `i`, or 0. "make that" / "make it" followed by a timer's name
 * ("make that pasta timer 12 minutes") is an edit of that timer, not a correction.
 */
function correctionLeadAt(tokens: readonly TimerToken[], i: number): number {
  const length = phraseLengthAt(tokens, i, CORRECTION_LEADS);
  if (length < 2 || lowAt(tokens, i + length - 2) !== "make") return length;
  for (let k = i + length; k < i + length + 4; k += 1) {
    const tok = tokens[k];
    if (!tok || tok.punct) break;
    if (tok.low === "timer") return 0;
    if (readTimerNumber(tokens, k)?.article === false) break;
  }
  return length;
}

/** Reads a run of correction words starting at `i`; returns where it ends, or null. */
function readCorrection(tokens: readonly TimerToken[], i: number): number | null {
  const lead = correctionLeadAt(tokens, i);
  if (lead === 0) return null;
  let end = i + lead;
  for (;;) {
    let at = end;
    while (tokens[at]?.punct) at += 1;
    const length = correctionLeadAt(tokens, at) || phraseLengthAt(tokens, at, CORRECTION_TAILS);
    if (length === 0) break;
    end = at + length;
  }
  return end;
}

const SPLIT_JOINERS: ReadonlySet<string> = new Set([",", "and", "plus", "then", "also"]);
const SPLIT_VERBS: ReadonlySet<string> = new Set(["set", "start", "add", "make", "create", "put"]);

/** True when a second timer starts at `at`: "another", "a second", "one for", "a pasta timer". */
function startsAnotherTimer(tokens: readonly TimerToken[], at: number): boolean {
  const first = lowAt(tokens, at);
  const second = lowAt(tokens, at + 1);
  if (first === "another") return true;
  if (first === "a" && (second === "second" || second === "2nd")) {
    return ["one", "timer", "for", "called", "named"].includes(lowAt(tokens, at + 2));
  }
  if (first === "one" && ["for", "of", "called", "named"].includes(second)) return true;
  if (first === "one" && second === "more") {
    return ["timer", "for", "called", "named", "one"].includes(lowAt(tokens, at + 2));
  }
  if (first === "a" || first === "an" || first === "one") {
    for (let k = at + 1; k <= at + 4; k += 1) {
      const tok = tokens[k];
      if (!tok || tok.punct || tok.low === "and") return false;
      if (tok.low === "timer") return true;
    }
  }
  return false;
}

/** Reads a boundary between two timer requests ("and another for ..."); returns where the next starts. */
function readTimerSplit(tokens: readonly TimerToken[], i: number): number | null {
  const first = lowAt(tokens, i);
  if (first !== "," && first !== "and" && first !== "plus" && first !== "then") return null;
  let at = i;
  while (SPLIT_JOINERS.has(lowAt(tokens, at))) at += 1;
  if (SPLIT_VERBS.has(lowAt(tokens, at))) at += 1;
  return startsAnotherTimer(tokens, at) ? at : null;
}

export function scanTimerItems(tokens: readonly TimerToken[], allowSplits: boolean): TimerItem[] {
  const items: TimerItem[] = [];
  let i = 0;
  let splits = 0;
  let bareAllowed = false;
  while (i < tokens.length) {
    const split = allowSplits ? readTimerSplit(tokens, i) : null;
    if (split !== null) {
      items.push({ kind: "split" });
      splits += 1;
      bareAllowed = false;
      i = split;
      continue;
    }
    const correction = readCorrection(tokens, i);
    if (correction !== null) {
      items.push({ kind: "correction" });
      bareAllowed = true;
      i = correction;
      continue;
    }
    const time = readTimerDuration(tokens, i);
    if (time) {
      items.push({ kind: "time", ms: time.ms, unit: time.unit, more: time.more });
      bareAllowed = false;
      i = time.end;
      continue;
    }
    const bare = bareAllowed ? readBareAmount(tokens, i) : null;
    if (bare) {
      items.push({ kind: "bare", amount: bare.amount });
      bareAllowed = false;
      i = bare.end;
      continue;
    }
    const tok = tokens[i];
    if (!tok) break;
    if (tok.punct) {
      items.push({ kind: "punct" });
    } else {
      const numeric = readTimerNumber(tokens, i)?.article === false;
      items.push({ kind: "word", raw: tok.raw, low: tok.low, numeric });
      bareAllowed = splits > 0 && (tok.low === "for" || tok.low === "of");
    }
    i += 1;
  }
  return items;
}
