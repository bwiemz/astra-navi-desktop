import { COUNT_WORDS, readingsOf, type SaidSum } from "./datesAndAmounts.ts";

/**
 * A sum of money that no text writes and that follows from what it writes: a total, what is left of
 * it, two hours at sixty-five, a fifth on top. It is worked out again. How far that goes depends on
 * how she says it: "in total" can be the end of several steps, "a night" is only so much times or by
 * a number, and a plain price has to be the sum or the difference of what stands there.
 */

const ONE_OF_MANY_RE =
  /(?<![\p{L}\p{M}])(?:per|each|every|apiece|averag\p{L}*|half|halves|quarter|third|twice|double|triple|an? (?:day|night|week|month|year|person|piece|head|kilo|litre|hour|seat)|monthly|weekly|yearly|annual\p{L}*|daily|durchschnitt\p{L}*|jeweils|pro|je|doppelt\p{L}*|hälfte|halb\p{L}*|drittel|viertel|im (?:monat|jahr)|monatlich\p{L}*|jährlich\p{L}*|moyenne|chacune?|chaque|double|moitié|tiers|par|promedio|media|cada|doble|mitad|tercio|al (?:mes|año|día|mese|giorno|l'anno)|ognun[ao]|ogni|doppio|metà|a testa|all'anno|mensual\p{L}*|mensil\p{L}*|média|dobro|metade|terço|por (?:mês|ano|dia|noite|mes|noche|persona|pessoa))(?![\p{L}\p{M}])|平均|あたり|ずつ|半分|倍|每|平均|一半|年で|年間|[月日年週]分/iu;
const SEVERAL_RE =
  /(?<![\p{L}\p{M}])(?:total\p{L}*|altogether|sum|combined|together|overall|all in|in all|left|remain\p{L}*|rest|still|balance|percent|vat|tax\p{L}*|incl\p{L}*|excl\p{L}*|with|without|plus|minus|times|adds? up|comes? to|works? out|equals?|both|so(?! far)|therefore|discount\p{L}*|off|insgesamt|zusammen|gesamt\p{L}*|summe|übrig|restlich\p{L}*|rest\p{L}*|noch|prozent|mwst|mehrwertsteuer|ust|steuer|inkl\p{L}*|mit|ohne|also|somit|beide\p{L}*|rabatt|skonto|ensemble|somme|reste\p{L}*|encore|tva|avec|sans|compris\p{L}*|comptant|donc|soit|deux|remise|en tout|suma\p{L}*|juntos?|queda\p{L}*|iva|con|sin|incluid[oa]s?|así que|ambos|descuento|en total|somm[ae]|insieme|rimane\p{L}*|rest\p{L}*|quindi|entrambi|sconto|in tutto|compres[oaie]|inclus[oaie]|soma\p{L}*|falta\p{L}*|com|sem|incluíd\p{L}*|portanto|ou seja|desconto|ao todo)(?![\p{L}\p{M}])|%|[+×=÷]|合計|全部で|合わせ|残り|オーバー|税込|消費税|なので|込み|总共|總共|一共|合计|还剩|剩下|含税|所以|共/iu;
/** "For two", "for the seven nights": so many times. */
const FOR_SO_MANY_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:for|für|pour|para|per|por)[ \t]+(?:\p{L}{1,6}[ \t]+)?(?:both|(?!(?:an?|ein\p{L}*|un[aeo]?|uma?)(?!\p{L}))(?:${COUNT_WORDS})|\d{1,3})(?!\p{L}|[.,]?\d)`, "iu");
const BOTH_RE = /(?<![\p{L}\p{M}])(?:both|couple|pair|two of|half|halves|twice|double|beide\p{L}*|hälfte|halb\p{L}*|doppelt\p{L}*|moitié|double|ambos|mitad|doble|entrambi|metà|doppio|metade|dobro)(?![\p{L}\p{M}])|半分|倍|一半|两/iu;

export const isOfTwo = (text: string): boolean => BOTH_RE.test(text);
export const wayOfSaying = (sentence: string): "plain" | "one of many" | "several" =>
  SEVERAL_RE.test(sentence) || FOR_SO_MANY_RE.test(sentence) ? "several" : ONE_OF_MANY_RE.test(sentence) ? "one of many" : "plain";

const PERCENT_RE = /(\d{1,3}(?:[.,]\d{1,2})?)[ \t]?(?:%|percent|per cent|prozent|pour cent|por ciento|per cento|por cento)/giu;
export const sharesIn = (text: string): number[] => [...text.matchAll(PERCENT_RE)].map(([, share = ""]) => Number(share.replace(",", ".")) / 100).filter((share) => share > 0 && share < 5);
const TIMES_RE = /(?<!\d)(\d{1,3})[ \t]?[x×*][ \t]?(\d{1,6}(?:[.,]\d{1,2})?)/giu;
/** "2 x 39 EUR" */
export const timesIn = (text: string): number[] => [...text.matchAll(TIMES_RE)].map(([, count, one = ""]) => Number(count) * (readingsOf(one)[0] ?? 0));

/** What is not written: a dozen, the weeks and days of a month and of a year. */
const COUNTS: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 24, 30, 52, 365];
const MOST_SUMS = 40;
/** Of more sums than these every total is some of them. */
const MOST_ADDED = 12;
const FEW = 6;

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

/** What the lines of a table give below each other, from some line of it to another. */
function columnsOf(rows: readonly (readonly number[])[]): number[] {
  const totals = new Set<number>();
  const filled = rows.filter((row) => row.length > 0).slice(0, MOST_ROWS);
  const widest = Math.min(MOST_COLUMNS, Math.max(0, ...filled.map((row) => row.length)));
  for (let column = -widest; column < widest; column += 1) {
    const values = filled.flatMap((row) => row.at(column) ?? []);
    for (let from = 0; from < values.length; from += 1) {
      let total = 0;
      for (const value of values.slice(from)) totals.add((total += value));
    }
  }
  return [...totals];
}
const MOST_ROWS = 60;
const MOST_COLUMNS = 5;

export interface SumsToGoOn {
  /** The numbers of each of these lines. */
  readonly rows: readonly (readonly number[])[];
  /** What the lines on the same thing give, what he gave himself, and what she said rightly. */
  readonly near: readonly number[];
  /** All sums of money of the text. */
  readonly all: readonly number[];
  readonly counts: readonly number[];
  readonly shares: readonly number[];
  readonly isAbout: boolean;
  /** "Twice what was planned", "half of it". */
  readonly isDoubled: boolean;
  readonly way: ReturnType<typeof wayOfSaying>;
}

/** Whether she can have worked that sum out of what is given. */
export function followsFromSums({ values }: Pick<SaidSum, "values">, { rows, near: nearSums, all: allSums, counts: written, shares, isAbout, isDoubled, way }: SumsToGoOn): boolean {
  const spans = values.map((value) => spanOf(value, isAbout));
  const is = (value: number): boolean => spans.some(([from, to]) => value >= from && value <= to);
  const near = [...new Set(nearSums)].filter((value) => value > 0);
  const all = [...new Set([...near, ...allSums])].filter((value) => value > 0);
  const added = (sums: readonly number[]): number => sums.reduce((total, one) => total + one, 0);
  if (is(added(nearSums)) || (way !== "plain" && is(added(allSums))) || columnsOf(rows).some(is)) return true;
  if (near.length > MOST_SUMS || all.length > 5 * MOST_SUMS) return way !== "plain";

  const few = near.length <= MOST_ADDED ? totalsOf(near) : null;
  if (few?.some(is)) return true;
  // What the others leave of it.
  if (near.some((one) => near.some((other) => is(one - other)) || few?.some((total) => is(one - total)))) return true;
  if (isDoubled && near.some((one) => is(one * 2) || is(one / 2))) return true;
  if (way === "plain") return false;
  const counts = [...new Set([...written, ...(isDoubled ? [2] : [])])].filter((count) => count > 1 && count <= 1000);
  const isShared = (value: number): boolean =>
    shares.some((share) => is(value * share) || is(value * (1 - share)) || is(value * (1 + share)) || is(value / (1 + share)) || is(value / (1 - share)));
  const isCounted = (value: number, by: readonly number[]): boolean => by.some((count) => is(value * count) || is(value / count));
  if (all.some((one) => isShared(one) || isCounted(one, counts)) || near.some((one) => isCounted(one, COUNTS))) return true;
  if (way === "one of many") return (few ?? []).some((total) => isCounted(total, counts));

  if (all.length <= MOST_ADDED && all.some((one) => all.some((other) => is(one - other) || (other !== one && is(one + other))))) return true;
  // Nobody can say which of so many she added up. With cents it seldom comes out by chance.
  if (counts.length > MOST_SUMS || (few === null && values.every(Number.isInteger))) return true;
  const times = near.flatMap((one) => counts.flatMap((count) => [one * count, one / count]));
  const pairs = [...near, ...times].flatMap((one) => near.flatMap((other) => (one === other ? [] : [one + other, Math.abs(one - other)])));
  const steps = [...times, ...pairs, ...(few ?? [])];
  if (steps.some((value) => is(value) || isShared(value)) || (few ?? []).some((total) => isCounted(total, counts))) return true;
  // With the tax, and without what is paid by then.
  return near.length <= FEW && shares.some((share) => steps.some((value) => near.some((paid) => is(value * (1 + share) - paid) || is(value * (1 - share) - paid))));
}

/** What she may have rounded: 708 for 707.60, 4.7 million for 4,712,000. */
function spanOf(said: number, isAbout: boolean): [from: number, to: number] {
  if (isAbout) return [said * 0.9, said * 1.1];
  let place = 1;
  while (place < said && said % (place * 10) === 0) place *= 10;
  const off = Number.isInteger(said) ? Math.min(Math.max(0.5, place / 2), Math.max(0.5, said * 0.003)) : 0.0051;
  return [said - off, said + off];
}
