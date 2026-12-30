import { COUNT_WORDS, readingsOf, type SaidSum } from "./datesAndAmounts.ts";

/**
 * A sum of money that no text writes and that follows from what it writes: a total, what is left of
 * it, two hours at sixty-five, a fifth on top. It is worked out again. One such step can be behind any
 * sum, whatever words she uses. Several can be only behind "in total", "with the tax" or "a year":
 * of enough numbers something comes to every sum.
 */

const ONE_OF_MANY_RE =
  /(?<![\p{L}\p{M}])(?:per|each|every|apiece|averag\p{L}*|half|halves|quarter|third|twice|double|triple|an? (?:day|night|week|month|year|person|piece|head|kilo|litre|hour|seat)|monthly|weekly|yearly|annual\p{L}*|daily|durchschnitt\p{L}*|jeweils|pro|je|doppelt\p{L}*|hälfte|halb\p{L}*|drittel|viertel|im (?:monat|jahr)|monatlich\p{L}*|jährlich\p{L}*|moyenne|chacune?|chaque|double|moitié|tiers|par|promedio|media|cada|doble|mitad|tercio|al (?:mes|año|día|mese|giorno|l'anno)|ognun[ao]|ogni|doppio|metà|a testa|all'anno|mensual\p{L}*|mensil\p{L}*|média|dobro|metade|terço|por (?:mês|ano|dia|noite|mes|noche|persona|pessoa))(?![\p{L}\p{M}])|平均|あたり|ずつ|半分|倍|每|平均|一半|年で|年間|[月日年週]分|一年|一个月|一天|半年/iu;
const SEVERAL_RE =
  /(?<![\p{L}\p{M}])(?:total\p{L}*|instead of|altogether|sum|combined|together|overall|all in|in all|left|remain\p{L}*|rest|still|balance|percent|vat|tax(?:es|ed|able|ation|free)?|incl\p{L}*|excl\p{L}*|with|without|plus|minus|times|adds? up|comes? to|works? out|equals?|both|so(?! far)|as well|on top|extra|add(?:s|ed|ing|ition\p{L}*)?|therefore|discount\p{L}*|off|insgesamt|zusammen|zusätzlich|dazu|gesamt\p{L}*|summe|übrig|restlich\p{L}*|rest(?:e|en|er|es|betr\p{L}*|summe)?|noch|prozent|mwst|mehrwertsteuer|ust|steuer|inkl\p{L}*|mit|ohne|also|somit|beide\p{L}*|rabatt|skonto|ensemble|en plus|somme|reste\p{L}*|encore|tva|avec|sans|compris\p{L}*|comptant|donc|soit|deux|remise|en tout|suma\p{L}*|juntos?|además|queda\p{L}*|iva|con|sin|incluid[oa]s?|así que|ambos|descuento|en total|somm[ae]|insieme|in più|rimane\p{L}*|rest(?:o|a|ano|ante|anti)|quindi|entrambi|sconto|in tutto|compres[oaie]|inclus[oaie]|soma\p{L}*|falta\p{L}*|com|sem|incluíd\p{L}*|portanto|também|ou seja|desconto|ao todo)(?![\p{L}\p{M}])|%|[+×=÷]|合計|全部で|合わせ|残り|オーバー|税込|消費税|なので|込み|总共|總共|一共|合计|还剩|剩下|含税|所以|共/iu;
/** "For two", "for the seven nights": so many times. */
const FOR_SO_MANY_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:for|für|pour|para|per|por)[ \t]+(?:\p{L}{1,6}[ \t]+)?(?:both|(?!(?:an?|ein\p{L}*|un[aeo]?|uma?)(?!\p{L}))(?:${COUNT_WORDS})|\d{1,3})(?!\p{L}|[.,]?\d)`, "iu");
const BOTH_RE = /(?<![\p{L}\p{M}])(?:both|couple|pair|two of|half|halves|twice|double|beide\p{L}*|hälfte|halb\p{L}*|doppelt\p{L}*|moitié|double|ambos|mitad|doble|entrambi|metà|doppio|metade|dobro)(?![\p{L}\p{M}])|半分|倍|一半|两/iu;

export const isOfTime = (text: string): boolean => ONE_OF_MANY_RE.test(text);
export const isTwice = (text: string): boolean => BOTH_RE.test(text);
export const wayOfSaying = (sentence: string): "plain" | "one of many" | "several" =>
  SEVERAL_RE.test(sentence) || FOR_SO_MANY_RE.test(sentence) ? "several" : ONE_OF_MANY_RE.test(sentence) ? "one of many" : "plain";

const PERCENT_RE = /(\d{1,3}(?:[.,]\d{1,2})?)[ \t]?(?:%|percent|per cent|prozent|pour cent|por ciento|per cento|por cento)/giu;
export const sharesIn = (text: string): number[] => [...text.matchAll(PERCENT_RE)].map(([, share = ""]) => Number(share.replace(",", ".")) / 100).filter((share) => share > 0 && share < 5);
const CENTS_RE = /(\d{1,4}(?:[.,]\d{1,3})?)[ \t]?(?:ct|cents?|centimes?|céntimos?|centesimi|cêntimos?|pence|p|¢)(?![\p{L}\d]|\.m)/giu;
/** "31.20 ct/kWh" */
export const centsIn = (text: string): number[] => [...text.matchAll(CENTS_RE)].map(([, cents = ""]) => Number(cents.replace(",", ".")) / 100);
const TIMES_RE = /(?<!\d)(\d{1,3})[ \t]?[x×*][ \t]?(\d{1,6}(?:[.,]\d{1,2})?)/giu;
/** "2 x 39 EUR" */
export const timesIn = (text: string): number[] => [...text.matchAll(TIMES_RE)].map(([, count, one = ""]) => Number(count) * (readingsOf(one)[0] ?? 0));

/** What is not written: a dozen, the weeks and days of a month and of a year. */
const COUNTS: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 24, 30, 52, 365];
const MOST_SUMS = 40;
/** Of more sums than these every total is some of them. */
const MOST_ADDED = 8;
/** Where she does not say that it is a total. */
const MOST_ADDED_UNSAID = 5;
const MOST_PAIRED = 12;
const FEW = 6;
const MOST_PAIRS = 400;

/** Every sum of some of these. */
function totalsOf(sums: readonly number[]): number[] {
  let totals = new Set<number>();
  for (const one of sums) {
    const more = new Set(totals).add(one);
    for (const total of totals) more.add(Math.round((total + one) * 100) / 100);
    totals = more;
  }
  return [...totals];
}

/** The same, each of them added or taken off. */
const signedTotalsOf = (sums: readonly number[]): number[] =>
  sums.reduce<number[]>((totals, one) => totals.flatMap((total) => [total, total + one, total - one]), [0]).filter((total) => total > 0);

/** What stands below each other in the lines of a table, counted from the first field and from the last. */
function columnsOf(rows: readonly (readonly number[])[]): number[][] {
  const filled = rows.filter((row) => row.length > 0).slice(0, MOST_ROWS);
  const widest = Math.min(MOST_COLUMNS, Math.max(0, ...filled.map((row) => row.length)));
  return Array.from({ length: 2 * widest }, (_, at) => filled.flatMap((row) => row.at(at - widest) ?? []));
}
/** The totals of a column from some line of it to another. */
function runsOf(column: readonly number[]): number[] {
  const totals: number[] = [];
  for (let from = 0; from < column.length; from += 1) {
    let total = 0;
    for (const value of column.slice(from)) totals.push((total += value));
  }
  return totals;
}
const MOST_ROWS = 60;
const MOST_COLUMNS = 5;

export interface SumsToGoOn {
  /** The numbers of each of these lines. */
  readonly rows: readonly (readonly number[])[];
  /** What the lines on the same thing give and what he gave himself. */
  readonly near: readonly number[];
  /** Only what he gave himself: "I earn 2,400 now". */
  readonly his: readonly number[];
  /** What she said rightly in the same answer. */
  readonly said: readonly number[];
  /** What stands together in one line of the text. */
  readonly together: readonly (readonly number[])[];
  /** All sums of money of the text. */
  readonly all: readonly number[];
  /** What they come to, with those that stand there twice. */
  readonly total: number;
  readonly counts: readonly number[];
  /** Those that she names herself: "11 payments of 85". */
  readonly herCounts: readonly number[];
  readonly shares: readonly number[];
  readonly isAbout: boolean;
  /** "Twice what was planned", "half of it". */
  readonly isDoubled: boolean;
  readonly way: ReturnType<typeof wayOfSaying>;
  /** "A week", "per night", "over the year". */
  readonly isOfTime: boolean;
}

/**
 * Whether she can have worked that sum out of what is given. Where nearly every sum like it could be
 * worked out as well, that says nothing.
 */
export function followsFromSums({ values }: Pick<SaidSum, "values">, given: SumsToGoOn): boolean {
  if (!comesOf(values, given)) return false;
  if (given.way === "several" || isSaidWith(values, given)) return true;
  const [value = 0] = values;
  const step = stepOf(value);
  const like = LIKE_IT.map((times) => value + times * step).filter((one) => one > 0);
  return like.filter((one) => comesOf([one], given)).length <= like.length * MOST_BY_CHANCE;
}
const LIKE_IT = [-12, -11, -9, -8, -7, -6, -4, -3, 3, 4, 6, 7, 8, 9, 11, 12];
const MOST_BY_CHANCE = 0.34;
/** 10 for 260, 1 for 95, 0.05 for 4.35 */
function stepOf(value: number): number {
  if (!Number.isInteger(value)) return Math.round(value * 100) % 5 === 0 ? 0.05 : 0.01;
  let step = 1;
  while (step * 10 < value && value % (step * 10) === 0) step *= 10;
  return step;
}

/** One sum of each of the things that she names, added up. */
export function isTotalOfEach({ values }: Pick<SaidSum, "values">, each: readonly (readonly number[])[]): boolean {
  let totals: readonly number[] = [0];
  for (const sums of each) {
    totals = eachOnce(totals.flatMap((total) => sums.map((sum) => Math.round((total + sum) * 100) / 100)));
    if (totals.length > MOST_PAIRS) return false;
  }
  return totals.some((total) => values.some((value) => Math.abs(total - value) < 0.0051));
}

/** "The 20 stalls at £10 make £200": she names herself what it comes of. */
function isSaidWith(values: readonly number[], { near, said, his, herCounts, isAbout }: SumsToGoOn): boolean {
  const spans = values.map((value) => spanOf(value, isAbout));
  const is = (value: number): boolean => spans.some(([from, to]) => value >= from && value <= to);
  const counts = herCounts.filter((count) => count !== 1);
  if ([...near, ...said].some((one) => counts.some((count) => is(one * count) || is(one / count)))) return true;
  if (his.length <= FEW && his.some((one) => [...near, ...said].some((other) => is(Math.abs(one - other)) || is(one + other)))) return true;
  return is(added(near)) || (said.length <= FEW && signedTotalsOf(said).some(is)) || (near.length <= 2 && signedTotalsOf(near).some(is));
}

function comesOf(values: readonly number[], given: SumsToGoOn): boolean {
  const { rows, said, together, shares, isAbout, isDoubled, way } = given;
  const spans = values.map((value) => spanOf(value, isAbout));
  const is = (value: number): boolean => spans.some(([from, to]) => value >= from && value <= to);
  const isShared = (value: number): boolean =>
    shares.some((share) => is(value * share) || is(value * (1 - share)) || is(value * (1 + share)) || is(value / (1 + share)) || is(value / (1 - share)));
  const isCounted = (value: number, by: readonly number[]): boolean => by.some((count) => is(value * count) || is(value / count));
  const isOfTwoOf = (sums: readonly number[]): boolean => sums.some((one, at) => sums.some((other, to) => is(one - other) || (to > at && is(one + other))));

  const near = eachOnce([...given.near, ...said]);
  const all = eachOnce([...near, ...given.all]);
  if (is(added(given.near)) || (way !== "plain" && (is(given.total) || is(added(given.all))))) return true;
  const columns = columnsOf(rows);
  if (columns.some((column) => is(added(column)) || (way !== "plain" && runsOf(column).some(is)))) return true;
  if (near.length > MOST_SUMS || all.length > 5 * MOST_SUMS) return way !== "plain";

  // One step.
  // With cents it seldom comes out by chance.
  const hasCents = !values.some(Number.isInteger);
  const few = near.length <= (hasCents ? MOST_PAIRED : way === "several" ? MOST_ADDED : MOST_ADDED_UNSAID) ? totalsOf(near) : null;
  if (few?.some(is) || together.some(isOfTwoOf) || (said.length <= MOST_ADDED && totalsOf(said).some(is))) return true;
  if (near.length <= MOST_PAIRED ? isOfTwoOf(near) : columns.some(isOfTwoOf)) return true;
  if (given.his.length <= FEW && given.his.some((one) => all.some((other) => is(one - other) || is(other - one) || is(one + other)))) return true;
  // "That is the 2,316.40 in the account plus the two cheques, less what is agreed."
  if (said.length <= FEW && signedTotalsOf(said).some(is)) return true;
  // What the others leave of it.
  if (near.some((one) => few?.some((total) => is(one - total)))) return true;
  const counts = eachOnce([...given.counts, ...given.herCounts, ...(isDoubled ? [2] : [])]).filter((count) => count !== 1);
  if (near.some((one) => isShared(one) || isCounted(one, counts)) || all.some((one) => isCounted(one, given.herCounts))) return true;
  if (way === "plain") return false;

  // One of all that the text has.
  if (all.some((one) => isShared(one) || isCounted(one, counts)) || (given.isOfTime && near.some((one) => isCounted(one, COUNTS)))) return true;
  if (way === "one of many") return (few ?? []).some((total) => isCounted(total, counts));

  // Several steps.
  if (all.length <= MOST_PAIRED && isOfTwoOf(all)) return true;
  // Nobody can say which of so many she added up.
  if (counts.length > MOST_SUMS || (few === null && !hasCents)) return true;
  const times = near.flatMap((one) => counts.flatMap((count) => [one * count, one / count]));
  const pairs = [...near, ...times].flatMap((one) => near.flatMap((other) => (one === other ? [] : [one + other, Math.abs(one - other)])));
  const shared = pairs.length > MOST_PAIRS ? [] : pairs.flatMap((one) => counts.map((count) => one / count));
  const steps = [...times, ...pairs, ...shared, ...(few ?? [])];
  if (steps.some((value) => is(value) || isShared(value)) || (few ?? []).some((total) => isCounted(total, counts))) return true;
  // With the tax, and without what is paid by then.
  return near.length <= FEW && shares.some((share) => steps.some((value) => near.some((paid) => is(value * (1 + share) - paid) || is(value * (1 - share) - paid))));
}

const eachOnce = (values: readonly number[]): number[] => [...new Set(values)].filter((value) => value > 0);
const added = (sums: readonly number[]): number => sums.reduce((total, one) => total + one, 0);

/** What she may have rounded: 708 for 707.60, 4.7 million for 4,712,000. */
function spanOf(said: number, isAbout: boolean): [from: number, to: number] {
  if (isAbout) return [said * 0.9, said * 1.1];
  let place = 1;
  while (place < said && said % (place * 10) === 0) place *= 10;
  const off = Number.isInteger(said) ? Math.min(Math.max(0.5, place / 2), Math.max(0.5, said * 0.003)) : 0.0051;
  return [said - off, said + off];
}

/** "1,685" where the line says 1,865, "3,600" where it says 3,400: one digit is another one, or two changed places. */
export function isMisread(value: number, written: readonly number[], isSwapOnly = false): boolean {
  const said = digitsOf(value);
  return written.some((one) => {
    const there = digitsOf(one);
    if (there.length !== said.length || Number.isInteger(one) !== Number.isInteger(value)) return false;
    const off = [...said].flatMap((digit, at) => (digit === there[at] ? [] : [at]));
    const [first = 0, second = 0] = off;
    return (off.length === 1 && !isSwapOnly) || (off.length === 2 && second === first + 1 && said[first] === there[second] && said[second] === there[first]);
  });
}
const digitsOf = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(2));
/** 450 of 350 and 100. */
export const isOfTwo = (value: number, sums: readonly number[]): boolean =>
  sums.some((one, at) => sums.some((other, to) => digitsOf(one - other) === digitsOf(value) || (to > at && digitsOf(one + other) === digitsOf(value))));
