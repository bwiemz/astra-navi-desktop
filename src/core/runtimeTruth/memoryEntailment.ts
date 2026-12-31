import { normalizeProvenanceText } from "../memoryProvenance.ts";
import { datesIn } from "./datesAndAmounts.ts";

// ─── 5. Write-Time Memory Entailment Gate & Retrieval Abstention Sentinel ───────

/** Injected into recall context when retrieval falls below calibrated confidence floor. */
export const NO_VERIFIED_MEMORY_SENTINEL = "[MEMORY_STATUS: NO_VERIFIED_RECORD]" as const;

export function shouldAbstainMemoryRecall(
  topScore: number | null | undefined,
  minConfidence = 0.25,
): boolean {
  if (typeof topScore !== "number" || !Number.isFinite(topScore)) return true;
  return topScore < minConfidence;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "user",
  "captain",
  "owner",
  "prefers",
  "likes",
  "uses",
  "lives",
  "works",
  "has",
  "have",
  "was",
  "were",
  "are",
  "not",
]);

function significantTokens(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
  return [...new Set(tokens)];
}

const SPOKEN_UNITS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
] as const;
const SPOKEN_TENS = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
] as const;

/** The ways a whole number from 0 to 100 is said in English words ("25" → "twenty-five", "twenty five"). */
function spokenForms(num: string): string[] {
  if (!/^\d{1,3}$/.test(num)) return [];
  const n = Number(num);
  if (n < 20) return [SPOKEN_UNITS[n] ?? ""].filter(Boolean);
  if (n < 100) {
    const tens = SPOKEN_TENS[Math.floor(n / 10)] ?? "";
    const unit = SPOKEN_UNITS[n % 10] ?? "";
    return n % 10 === 0 ? [tens] : [`${tens}-${unit}`, `${tens} ${unit}`];
  }
  return n === 100 ? ["a hundred", "one hundred"] : [];
}

/**
 * True when `sourceLower` says `num` in words, as a whole word: "three", but not the "one" in "someone",
 * nor the "five" or "twenty" in "twenty-five".
 */
function saidInWords(num: string, sourceLower: string): boolean {
  return spokenForms(num).some((form) =>
    new RegExp(`(?<![\\w-])${form}(?![\\w-])`).test(sourceLower),
  );
}

/**
 * True when `sourceLower` holds `num` as a whole number: "4" is in "4 monitors", but not in "2024", "14"
 * or "1.4". A plain substring test found almost any single digit in the dates and ids tool output prints.
 * "85" and "85.00" are one number.
 */
function saidInDigits(num: string, sourceLower: string): boolean {
  const escaped = num.replace(/^(\d+)\.00?$/, "$1").replaceAll(".", "\\.");
  return new RegExp(`(?<!\\d)(?<!\\d\\.)${escaped}(?!\\d)(?!\\.(?!00?(?!\\.?\\d))\\d)`).test(sourceLower);
}

const MONTH_NAME =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH_PREFIXES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/**
 * `text` with every writing of `today` (its local date) taken out: 2026-12-14, 12/14/2026, 14/12,
 * December 14, 2026, Dec 14, 14 December, the 14th of December and 2026年12月14日. Her prompt tells her
 * "Today is <local date>" and the remember tool asks for the date on an episode note, so that date is
 * not a number he never said. Any other date stays in and still has to be in his words.
 */
function withoutTodaysDate(text: string, today: Date): string {
  const year = today.getFullYear();
  const month = today.getMonth() + 1;
  const day = today.getDate();
  const isToday = (y: string | undefined, m: number, d: number): boolean =>
    m === month &&
    d === day &&
    (y === undefined || Number(y) === year || (y.length === 2 && Number(y) === year % 100));
  const monthOf = (name: string): number =>
    MONTH_PREFIXES.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  return text
    .replace(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, (all, y: string, m: string, d: string) =>
      Number(y) === year && isToday(undefined, Number(m), Number(d)) ? " " : all,
    )
    .replace(
      /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?\b/g,
      (all, a: string, b: string, y?: string) =>
        isToday(y, Number(a), Number(b)) || isToday(y, Number(b), Number(a)) ? " " : all,
    )
    .replace(
      new RegExp(`\\b${MONTH_NAME}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi"),
      (all, name: string, d: string, y?: string) =>
        isToday(y, monthOf(name), Number(d)) ? " " : all,
    )
    .replace(
      new RegExp(
        `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME}\\.?(?:,?\\s+(\\d{4}))?\\b`,
        "gi",
      ),
      (all, d: string, name: string, y?: string) =>
        isToday(y, monthOf(name), Number(d)) ? " " : all,
    )
    .replace(
      /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g,
      (all, y: string | undefined, m: string, d: string) =>
        isToday(y, Number(m), Number(d)) ? " " : all,
    );
}

/** "1.234,50", "1,234.50" and "1 234" in groups of three, else "85,00" and "85.5"; the group is the mark. */
const NUMBER_RE = /(?<![\d.,])(?:\d{1,3}([.,' \u2009\u202f])\d{3}(?:\1\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d+)*)(?![\d]|[.,]\d)/g;
const IN_GROUPS_RE = /^\d{1,3}(?:([.,' \u2009\u202f])\d{3})(?:\1\d{3})*(?:[.,]\d{1,2})?$/;

/** What a number comes to, whichever sign stands before its cents; undefined for "02.01.2027" and the "01" of a date. */
function valueOf(written: string): number | undefined {
  const mark = IN_GROUPS_RE.exec(written)?.[1];
  const plain = mark === undefined ? written : written.replaceAll(mark, "");
  return /^(?:0|[1-9]\d*)(?:[.,]\d{1,2})?$/.test(plain) ? Number(plain.replace(",", ".")) : undefined;
}

/** `text` without each number that `source` has in another writing: "85,00" is its "85.00". */
function withoutNumbersOf(source: string, text: string): string {
  const given = new Set([...source.matchAll(NUMBER_RE)].flatMap(([written]) => valueOf(written) ?? []));
  return text.replace(NUMBER_RE, (written) => (given.has(valueOf(written) ?? Number.NaN) ? " " : written));
}

/**
 * `text` with each day that `source` gives in another writing taken out: "02.01.2027" and 2027-01-02 are
 * its "2 January 2027". The month and the day have to stand there together. A year that is not the one
 * beside them stays in, so it still has to be in the source itself.
 */
function withoutDaysOf(source: string, text: string): string {
  const said = datesIn(text).filter(({ days }) => days.some(([, day]) => day !== undefined));
  if (said.length === 0) return text;
  const given = datesIn(source).flatMap(({ days, year }) => days.map(([month, day]) => ({ on: `${month}-${day}`, year })));
  return said.reduce((rest, { said: written, days, year }) => {
    const same = given.filter(({ on }) => days.some(([month, day]) => day !== undefined && on === `${month}-${day}`));
    if (same.length === 0) return rest;
    const isKnown = year === undefined || same.some((one) => one.year === year);
    return rest.replace(written, isKnown ? " " : ` ${year} `);
  }, text);
}

/**
 * Write-time provenance entailment check (Zep / HippoRAG 2 anti-memory-hallucination gate):
 * verifies that extracted memory values and numeric tokens actually appear in the immutable
 * verbatim source turn BEFORE writing to long-term memory.
 *
 * A number he said in words ("three") counts for its digits. With `options.today`, that date (the one
 * her prompt gives her) counts as said wherever the note writes it; leave it out where the note is not
 * hers to date, as the overnight memory pass does.
 */
export function verifyMemoryWriteEntailment(
  candidateValue: string,
  verbatimSourceTurn: string,
  options: { today?: Date } = {},
): { entailed: boolean; overlapRatio: number; missingNumbers: string[] } {
  const source = normalizeProvenanceText(verbatimSourceTurn, { keepBreaks: true });
  const sourceLower = source.toLowerCase();
  const normalizedCandidate = normalizeProvenanceText(candidateValue, { keepBreaks: true });
  const candidate = options.today
    ? withoutTodaysDate(normalizedCandidate, options.today)
    : normalizedCandidate;
  const missingIn = (text: string): string[] =>
    [...new Set(text.match(/\b\d+(?:\.\d+)*\b/g) ?? [])].filter(
      (num) => !saidInDigits(num, sourceLower) && !saidInWords(num, sourceLower),
    );
  if (missingIn(candidate).length > 0) {
    const missingNumbers = missingIn(withoutNumbersOf(source, withoutDaysOf(source, candidate)));
    if (missingNumbers.length > 0) return { entailed: false, overlapRatio: 0, missingNumbers };
  }

  const candTokens = significantTokens(candidate);
  if (candTokens.length === 0) {
    const trimmed = candidate.trim().toLowerCase();
    const ok = trimmed.length > 0 && sourceLower.includes(trimmed);
    return { entailed: ok, overlapRatio: ok ? 1 : 0, missingNumbers: [] };
  }
  const matched = candTokens.filter((tok) => sourceLower.includes(tok)).length;
  const overlapRatio = matched / candTokens.length;
  return {
    entailed: overlapRatio >= 0.6,
    overlapRatio,
    missingNumbers: [],
  };
}
