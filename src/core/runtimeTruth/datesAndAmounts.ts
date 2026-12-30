import { numbersInDigits } from "./numbersInDigits.ts";

/**
 * The dates and the sums of money in a text. What she writes is read strictly: only what can be
 * nothing else. What she was given is read as widely as it can be: "24-26 Dec", "12/24", a calendar
 * with the month above its days. So a figure is only ever said to be missing where no reading has it.
 */

const list = (words: string): string[] => words.split(" ");

/** January first; short forms that are common words of a language are in `ALSO_MONTHS`. */
const MONTHS: readonly (readonly string[])[] = [
  "january januar jänner janvier enero gennaio janeiro jan janv ene",
  "february februar feber février fevrier febrero febbraio fevereiro feb févr fév febr fev",
  "march märz maerz mars marzo março mar mär mrz",
  "april avril abril aprile apr avr abr",
  "may mai mayo maggio maio",
  "june juni juin junio giugno junho jun giu",
  "july juli juillet julio luglio julho jul juil lug",
  "august août aout agosto aug",
  "september septembre septiembre settembre setembro sep sept sett",
  "october oktober octobre octubre ottobre outubro oct okt ott",
  "november novembre noviembre novembro nov",
  "december dezember décembre decembre diciembre dicembre dezembro dec dez déc dic",
].map(list);
const ALSO_MONTHS: readonly (readonly [string, number])[] = [["gen", 1], ["mag", 5], ["ago", 8], ["set", 9], ["out", 10]];

const MONTH_OF: ReadonlyMap<string, number> = new Map([...MONTHS.flatMap((names, at) => names.map((name) => [name, at + 1] as const)), ...ALSO_MONTHS]);
const oneOf = (names: readonly string[]): string => [...names].sort((a, b) => b.length - a.length).join("|");
const MONTH = `(${oneOf(MONTHS.flat())})(?![\\p{L}\\p{M}])`;
/** "24, 25 and 26 December", "Dec 24-26": the days that are set beside a month, one or several. */
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th|er|\.|º|ª)?(?![\d:])`;
const AND = String.raw`[ \t]{0,2}(?:[,/&+\u2013\u2014-]|and|or|to|till?|through|und|oder|bis|et|ou|au|y|al?|e|o)[ \t]{0,2}(?:and |und |the |den |le |el )?`;
const DAYS = String.raw`${DAY}(?:${AND}${DAY}){0,8}`;
const ANY_MONTH = `(${oneOf([...MONTH_OF.keys()])})(?![\\p{L}\\p{M}])`;
const BESIDE_MONTH_RE = new RegExp(String.raw`(?<!\d)(?:(${DAYS})[ \t-]{0,2}(?:of |de |di |d')?)?(?<![\p{L}\p{M}])${ANY_MONTH}\.?(?:[ \t-](?:the )?(${DAYS}))?(?:,?[ \t-](?:de |del )?(\d{4})(?!\d))?`, "giu");
export const SHORT_MONTH = MONTHS.flatMap((names) => names.filter((name) => name.length <= 5)).join("|");
export const ALL_MONTHS = MONTHS.flat().join("|");

export interface SaidDate {
  /** As it is written. */
  readonly said: string;
  readonly year?: number;
  /** Month and day; two readings where it can be both, none of a day where only the month is said. */
  readonly days: readonly (readonly [month: number, day: number | undefined])[];
}

const DAYS_OF_MONTH: readonly number[] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isDay = (month: number, day: number): boolean => day >= 1 && day <= (DAYS_OF_MONTH[month - 1] ?? 0);
/** January is 1; 0 for what is no month. */
export const monthOf = (name: string): number => MONTH_OF.get(name.toLowerCase()) ?? 0;
const yearOf = (digits: string | undefined): number | undefined => {
  if (digits === undefined) return undefined;
  const year = Number(digits.replace(/\D/g, ""));
  return year < 100 ? 2000 + year : year;
};

const YEAR = String.raw`(?:1[4-9]|20)\d\d(?!\d)`;
const DAY_MONTH_RE = new RegExp(String.raw`(?<![\p{L}\d.,:/€$£¥-])(\d{1,2})(?:st|nd|rd|th|er|\.|º|ª)?[ \t-]{0,2}(?:of |de |di |d')?${MONTH}\.?(?:,?[ \t-](?:de |del )?(${YEAR}|'\d\d(?!\d)))?`, "giu");
const MONTH_DAY_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])${MONTH}\.?[ \t](?:the )?(\d{1,2})(?:st|nd|rd|th)?(?![\p{L}\d%€$£¥]|[.:,]\d|[ \t]?[€$£¥])(?:,?[ \t](${YEAR}))?`, "giu");
const MONTH_YEAR_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])${MONTH}\.?,?[ \t](?:de |del |of )?(${YEAR})`, "giu");
const ISO_RE = /(?<![\d./-])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/g;
const NUMERIC_RE = /(?<![\d./-])(\d{1,2})([./-])(\d{1,2})\2(\d{4})(?!\d)|(?<![\d./-])(\d{1,2})\/(\d{1,2})\/(\d\d)(?![\d/])/g;
const HAN_DATE_RE = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号號]/g;

/** "may" and "march" are words as well: a month only with a capital. */
const isMonth = (name: string): boolean => !/^(?:may|march|mar)$/.test(name);

/** The dates that a sentence of hers gives. */
export function datesIn(text: string): SaidDate[] {
  const found: SaidDate[] = [];
  const taken = new Set<number>();
  const add = ({ 0: said, index: from }: RegExpExecArray, year: string | undefined, days: SaidDate["days"]): void => {
    const real = days.filter(([month, day]) => isDay(month, day ?? 1));
    const places = Array.from({ length: said.length }, (_, at) => from + at);
    if (real.length === 0 || places.some((place) => taken.has(place))) return;
    for (const place of places) taken.add(place);
    const known = yearOf(year);
    found.push({ said: said.trim().replace(/[.,]$/, ""), ...(known === undefined ? {} : { year: known }), days: real });
  };
  const month = (name = ""): number => (isMonth(name) ? (MONTH_OF.get(name.toLowerCase()) ?? 0) : 0);
  for (const one of text.matchAll(DAY_MONTH_RE)) add(one, one[3], [[month(one[2]), Number(one[1])]]);
  for (const one of text.matchAll(MONTH_DAY_RE)) add(one, one[3], [[month(one[1]), Number(one[2])]]);
  for (const one of text.matchAll(MONTH_YEAR_RE)) add(one, one[2], [[month(one[1]), undefined]]);
  for (const one of text.matchAll(ISO_RE)) add(one, one[1], [[Number(one[3]), Number(one[4])]]);
  for (const one of text.matchAll(NUMERIC_RE)) {
    const [a, b] = [Number(one[1] ?? one[5]), Number(one[3] ?? one[6])];
    add(one, one[4] ?? one[7], [[b, a], [a, b]]);
  }
  for (const one of text.matchAll(HAN_DATE_RE)) add(one, one[1], [[Number(one[2]), Number(one[3])]]);
  return found;
}

export interface SaidSum {
  readonly said: string;
  readonly currency: string;
  /** "1,200" is 1200 to one and 1.2 to another. */
  readonly values: readonly number[];
}

/** "4万8千", "8万6500" */
const HAN_SUM_RE = /(?<![\d.,])(\d{1,4}(?:\.\d+)?)万(?:(\d)千(\d{1,3})?|(\d,\d{3}|\d{1,4}))(?!\d)/g;
const hanSum = (_: string, tens = "0", thousands = "0", rest = "0", other = "0"): string =>
  String(Math.round(Number(tens) * 1e4 + Number(thousands) * 1e3 + Number(rest) + Number(other.replace(",", ""))));

const NUMBER = String.raw`\d{1,4}万(?:\d千\d{0,3}|\d,\d{3}|\d{1,4})(?!\d)|\d{1,3}(?:[.,' ]\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d{1,2})?(?!\d)`;
const TIMES: readonly (readonly [RegExp, number])[] = [
  [/^(?:k|thousand|tausend|tsd|mille|mil|mila|千)$/i, 1e3],
  [/^万$/, 1e4],
  [/^(?:m|mn|mio|millions?|millionen|millones|millón|milioni|milione|milhões|milhão)$/i, 1e6],
  [/^[億亿]$/, 1e8],
  [/^(?:bn|billions?|mrd|milliarden?|milliards?)$/i, 1e9],
];
const TIMES_WORD = String.raw`(?:k|m|mn|mio|bn|mrd|tsd|thousand|tausend|mille|mila|millions?|millionen|millones|millón|milioni|milione|milhões|milhão|billions?|milliarden?|milliards?)(?![\p{L}\d])|[万億亿千]`;
/** One name for what is written in many ways, so that a sum in another currency is seen to be worked out. */
const CURRENCIES: readonly (readonly [name: string, signs: string, words: string])[] = [
  ["euro", "€|ユーロ|欧元|歐元", "euros?|eur"],
  ["dollar", "[$]|ドル|美元|美金", "dollars?|dólares|dollari|usd|cad|aud"],
  ["pound", "£|ポンド|英镑|英鎊", "pounds?|pfund|livres|libras|sterline|gbp|quid"],
  ["franc", "", "francs?|franken|franchi|chf"],
  ["yen", "¥|円", "yen|jpy"],
  ["yuan", "元|人民币", "yuan|rmb|cny"],
  ["rupee", "₹", "rupees?|inr"],
  ["krone", "", "kron(?:er|or|e)|sek|nok|dkk"],
  ["zloty", "", "zloty|złoty|zł|pln"],
];
const SIGNS = CURRENCIES.flatMap(([, signs]) => (signs === "" ? [] : [signs])).join("|");
const WORDS = CURRENCIES.map(([, , words]) => words).join("|");
const SUM_AFTER_RE = new RegExp(String.raw`(?<![\p{Script=Latin}\d.,/:万億亿千-])(${NUMBER})[ \t]?(?:(${TIMES_WORD})[ \t]?(?:de |di |d')?)?(${SIGNS}|(?:${WORDS})(?![\p{L}\d]))`, "giu");
const SUM_BEFORE_RE = new RegExp(String.raw`([€$£¥₹]|(?<![\p{L}\d])(?:eur|usd|gbp|chf|jpy|cny|rmb|inr))[ \t]?(${NUMBER})(?:[ \t]?(${TIMES_WORD}))?`, "giu");
const CURRENCY_RES = CURRENCIES.map(([name, signs, words]) => [name, new RegExp(`^(?:${signs === "" ? words : `${signs}|${words}`})$`, "iu")] as const);
const currencyOf = (written: string): string => CURRENCY_RES.find(([, isWritten]) => isWritten.test(written))?.[0] ?? written.toLowerCase();

/** What a number can mean: "1.200,50" is 1200.5, "1,200" is 1200 or 1.2. */
export function readingsOf(written: string): number[] {
  const digits = written.replace(HAN_SUM_RE, hanSum).replace(/[' \u2009]/g, "");
  const marks = digits.replace(/\d/g, "");
  if (marks === "") return [Number(digits)];
  const at = Math.max(digits.lastIndexOf("."), digits.lastIndexOf(","));
  const mark = digits.charAt(at);
  const whole = Number(digits.replace(/[.,]/g, ""));
  const parted = Number(`${digits.slice(0, at).replace(/[.,]/g, "")}.${digits.slice(at + 1)}`);
  if (digits.length - at - 1 !== 3) return [parted];
  return marks.length === 1 ? [whole, parted] : marks.split("").every((one) => one === mark) ? [whole] : [parted];
}

const timesOf = (word: string | undefined): number => (word === undefined ? 1 : (TIMES.find(([is]) => is.test(word))?.[1] ?? 1));

/** The sums of money that a sentence of hers gives. */
export function sumsIn(text: string): SaidSum[] {
  const found: SaidSum[] = [];
  const add = (said: string, currency: string, written: string, times: string | undefined): void => {
    const values = readingsOf(written).map((value) => value * timesOf(times));
    if (values.every((value) => value > 0)) found.push({ said: said.trim(), currency: currencyOf(currency), values });
  };
  for (const [said, written = "", times, currency = ""] of text.matchAll(SUM_AFTER_RE)) add(said, currency, written, times);
  for (const [said, currency = "", written = "", times] of text.matchAll(SUM_BEFORE_RE)) add(said, currency, written, times);
  return found;
}

/** "the twenty-fourth of December"; elsewhere only the first of a month is written so. */
const ORDINALS: ReadonlyMap<string, number> = new Map([
  ...list("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth").map((word, at) => [word, at + 1] as const),
  ...list("first second third fourth fifth sixth seventh eighth ninth").map((word, at) => [`twenty-${word}`, at + 21] as const),
  ["thirtieth", 30], ["thirty-first", 31],
  ...list("ersten erste erster premier primero primo primeiro").map((word) => [word, 1] as const),
]); // prettier-ignore
const ORDINAL_RE = new RegExp(`(?<![\\p{L}-])(${oneOf([...ORDINALS.keys()]).replaceAll("-", "[- ]")})(?![\\p{L}-])`, "giu");
const SMALL_NUMBERS: ReadonlyMap<string, number> = new Map(
  [
    "one two three four five six seven eight nine ten eleven twelve",
    "ein zwei drei vier fünf sechs sieben acht neun zehn elf zwölf",
    "un deux trois quatre cinq six sept huit neuf dix onze douze",
    "un dos tres cuatro cinco seis siete ocho nueve diez once doce",
    "un due tre quattro cinque sei sette otto nove dieci undici dodici",
    "um dois três quatro cinco seis sete oito nove dez onze doze",
    "一 二 三 四 五 六 七 八 九 十 十一 十二",
  ].flatMap((words) => list(words).map((word, at) => [word, at + 1] as const)),
);
export const COUNT_WORDS = oneOf([...SMALL_NUMBERS.keys()].filter((word) => /[a-z]/.test(word)));
/** "Three", "a", "半"; 0 for what is no number. */
export function countOf(word: string): number {
  if (/^\d+$/.test(word)) return Number(word);
  if (/^(?:half|halb|demi|medio|mezzo|meio|半)/i.test(word)) return 0.5;
  return SMALL_NUMBERS.get(word.toLowerCase()) ?? (word === "两" ? 2 : /^(?:an?|ein\p{L}*|un[aeo]?|uma?)$/iu.test(word) ? 1 : 0);
}

const WORD_RE = /\p{L}[\p{L}\p{M}]*/gu;
const NUMBER_RE = /\d+(?:[.,' \u2009]\d+)*/g;
const IN_GROUPS_RE = /^\d{1,3}(?:[.,' \u2009]\d{3})+(?:[.,]\d+)?$|^\d+[.,]\d+$/;
/** "2026,18.5" is a row of a table: every run of up to so many of its parts is read as a number. */
const MOST_PARTS = 5;
const TIMES_AFTER_RE = new RegExp(String.raw`^[ \t]?(${TIMES_WORD})`, "iu");
const CENTS_AFTER_RE = /^[ \t]?(?:ct|cents?|centimes?|céntimos?|centesimi|cêntimos?|centavos?|p|pence)(?![\p{L}\d])/iu;
/** A thousand that no digits stand before, as "two thousand five hundred": such a number is not read. */
export const THOUSANDS_IN_WORDS_RE = /(?<!\d[ \t]?)(?<!\d[.,]\d{1,3}[ \t]?)(?:thousand|tausend|\bmille\b|\bmil\b|mila\b|million|milion|milhõ|hundred|hundert|\bcents?\b|\bcien|[万億亿千百])/iu;
const NUMERIC_DAY_RE = /(?<!\d)(\d{1,2})[./-](\d{1,2})(?:[./-](\d{4}|\d\d))?(?!\d)/g;
const RUN_TOGETHER_RE = /(?<!\d)((?:19|20)\d\d)(\d\d)(\d\d)(?!\d)/g;
const SINCE_1970_RE = /(?<![\d.])(1\d{9})(?:\d{3})?(?![\d.])/g;
const YEAR_MONTH_RE = /(?<![\d./-])((?:19|20)\d\d)[-/.](\d{1,2})(?![\d./-])|(?<![\d./-])(\d{1,2})[-/.]((?:19|20)\d\d)(?!\d)|((?:19|20)\d\d)年(\d{1,2})月/g;
/** "Thursday the 24th", "am 24.", "24日(木)": a day whose month stands elsewhere. "24." alone is the number of an item. */
const DAY_ALONE_RE =
  /(?<!\d)(\d{1,2})(?:st|nd|rd|th|日(?![以間间後后前目分]|まで以))(?!\p{L}\p{M})|(?<!\p{L})(?:am|den|dem|der|zum|vom|bis|seit|the)[ \t](\d{1,2})\.(?!\d)|(?<!\p{L})(?:(?:sun|mon|tue|wed|thu|fri|sat|sonn|diens|mitt|donn|frei|sams|lun|mar|mer|mié|jeu|jue|gio|ven|vie|sam|sáb|sab|dim|dom)\p{L}{0,8}|so|mo|di|mi|do|fr|sa)\.?,?[ \t](?:the |den |der |el |le )?(\d{1,2})(?![\d:])/giu;
/** "12 Yoga" below "March", "| 12 |" and the rows of a calendar. */
const DAY_BELOW_MONTH_RE = /^[ \t>*•|-]*(?:(?:\p{L}{1,10}[.,]?[ \t|]+)?((?:\d{1,2}[ \t|,;]+){3,31}\d{0,2})|(\d{1,2})(?=[ \t|,;:.)]|$)(?![.,:/]\d))/gmu;
const DAY_MS = 24 * 60 * 60 * 1000;
const AROUND_MS = 45 * DAY_MS;
/** No year is given: any fits. */
const ANY_YEAR = 0;

/** Of last year, this one and the next the one in which that day is the least far from now. */
export function nearestYear(now: Date, month: number, day: number): number {
  const away = (year: number): number => Math.abs(new Date(year, month - 1, day).getTime() - now.getTime());
  return [-1, 0, 1].map((off) => now.getFullYear() + off).reduce((best, year) => (away(year) < away(best) ? year : best));
}

const TIME_RE = /(?<![\d.,])\d{1,2}(?:st|nd|rd|th|[:h]\d\d(?::\d\d)?|(?:[.:]\d\d)?[ \t]?(?:[ap]\.?m\b|uhr\b|h\b))(?!\d)/giu;
/** Without its days and times, whose numbers are no sums. The year of the 16th century may be one. */
export const withoutDays = (text: string): string =>
  datesIn(text)
    .filter(({ days }) => days.some(([, day]) => day !== undefined))
    .reduce((rest, { said, year = 0 }) => rest.replaceAll(said, year >= 1900 || year === 0 ? " " : ` ${year} `), text)
    .replace(TIME_RE, " ");

/** What a text gives, read as widely as it can be. */
export class Given {
  private readonly years = new Map<string, Set<number>>();
  private readonly monthsAlone = new Set<number>();
  private readonly daysAlone = new Set<number>();
  /** Each number of four digits that is not the year of a date. */
  private readonly yearsAlone = new Set<number>();
  private readonly whole = new Set<number>();
  private numbers: number[] | undefined;
  private readonly text: string;

  constructor(text: string) {
    this.text = text.normalize("NFKC").replace(ORDINAL_RE, (word) => `${ORDINALS.get(word.toLowerCase().replace(" ", "-")) ?? word}.`);
    this.readDates();
  }

  private add(month: number, day: number | undefined, year = ANY_YEAR): void {
    if (!isDay(month, day ?? 1)) return;
    for (const key of [`${month}`, ...(day === undefined ? [] : [`${month}-${day}`])]) {
      const held = this.years.get(key);
      if (held) held.add(year);
      else this.years.set(key, new Set([year]));
    }
  }

  private readDates(): void {
    const { text } = this;
    for (const { year, days } of datesIn(text)) for (const [month, day] of days) this.add(month, day, year);
    for (const [, a, b, year] of text.matchAll(NUMERIC_DAY_RE)) {
      this.add(Number(a), Number(b), yearOf(year));
      this.add(Number(b), Number(a), yearOf(year));
    }
    for (const [, year, month, day] of text.matchAll(RUN_TOGETHER_RE)) this.add(Number(month), Number(day), Number(year));
    for (const [, y1, m1, m2, y2, y3, m3] of text.matchAll(YEAR_MONTH_RE)) this.add(Number(m1 ?? m2 ?? m3), undefined, Number(y1 ?? y2 ?? y3));
    for (const [, seconds] of text.matchAll(SINCE_1970_RE)) {
      for (const days of [-1, 0, 1]) this.addDay(new Date(Number(seconds) * 1000 + days * DAY_MS));
    }
    const besideMonths: [from: number, to: number][] = [];
    for (const { 0: all, 1: before = "", 2: name = "", 3: after = "", 4: year, index: at } of text.matchAll(BESIDE_MONTH_RE)) {
      const month = MONTH_OF.get(name.toLowerCase()) ?? 0;
      const days = [...`${before} ${after}`.matchAll(/\d{1,2}/g)].map(([day]) => Number(day)).filter((day) => isDay(1, day));
      besideMonths.push([at, at + all.length]);
      for (const day of days) this.add(month, day, yearOf(year));
      if (days.length > 0) continue;
      this.add(month, undefined, yearOf(year));
      this.monthsAlone.add(month);
    }
    let next = 0;
    for (const { 0: all, 1: a, 2: b, 3: c, index: at } of text.matchAll(DAY_ALONE_RE)) {
      const day = a ?? b ?? c ?? "";
      const from = at + all.indexOf(day);
      while ((besideMonths[next]?.[1] ?? Number.POSITIVE_INFINITY) <= from) next += 1;
      if (from < (besideMonths[next]?.[0] ?? Number.POSITIVE_INFINITY)) this.daysAlone.add(Number(day));
    }
    for (const [, inGrid, atStart] of text.matchAll(DAY_BELOW_MONTH_RE)) for (const [number] of (inGrid ?? atStart ?? "").matchAll(/\d+/g)) this.whole.add(Number(number));
    // "On 5 May 1500 people came."
    for (const [, number] of text.matchAll(/(?<![\d.,/:-]|\p{L}[.,]?[ \t])(\d{4})(?![\d/:-])/gu)) this.yearsAlone.add(Number(number));
  }

  /** That day, not all of its month. */
  addDay(date: Date): void {
    const key = `${date.getMonth() + 1}-${date.getDate()}`;
    this.years.set(key, (this.years.get(key) ?? new Set()).add(date.getFullYear()));
  }

  hasDate({ year, days }: SaidDate, now?: Date): boolean {
    return days.some(([month, day]) => {
      const years = this.years.get(day === undefined ? `${month}` : `${month}-${day}`);
      if (years && (year === undefined || years.has(ANY_YEAR) || years.has(year) || this.yearsAlone.has(year))) return true;
      if (day === undefined || years) return false;
      // The month stands above its days, or the day has none beside it.
      if (this.monthsAlone.has(month) && (this.whole.has(day) || this.daysAlone.has(day))) return true;
      return this.daysAlone.has(day) && (now === undefined || this.isAround(now, { year: year ?? nearestYear(now, month, day), month, day }));
    });
  }

  /** "The 24th" is one of the months that the text speaks of, or of those about now. */
  private isAround(now: Date, { year, month, day }: { readonly year: number; readonly month: number; readonly day: number }): boolean {
    const time = new Date(year, month - 1, day).getTime();
    return [now, ...this.dates(now).map((one) => new Date(one.year, one.month - 1, one.day))].some((one) => Math.abs(one.getTime() - time) <= AROUND_MS);
  }

  /** Each day that it gives; `now` says of which year one is that has none. */
  dates(now: Date): { readonly year: number; readonly month: number; readonly day: number }[] {
    return [...this.years].flatMap(([key, years]) => {
      const [month = 0, day] = key.split("-").map(Number);
      if (day === undefined) return [];
      return [...years].map((year) => ({ year: year === ANY_YEAR ? nearestYear(now, month, day) : year, month, day }));
    });
  }

  /** Every number, in each way it can be read. */
  get values(): readonly number[] {
    if (this.numbers) return this.numbers;
    const held = new Set<number>();
    const text = numbersInDigits(this.text).replace(HAN_SUM_RE, hanSum);
    for (const { 0: written, index: at } of text.matchAll(NUMBER_RE)) {
      const after = text.slice(at + written.length, at + written.length + 14);
      const times = timesOf(TIMES_AFTER_RE.exec(after)?.[1]);
      const isCents = CENTS_AFTER_RE.test(after);
      const parts = written.split(/(?<=[.,' \u2009])/);
      const runs = parts.flatMap((_, from) =>
        parts.slice(from, from + MOST_PARTS).map((_part, more) => parts.slice(from, from + more + 1).join("").replace(/[.,' \u2009]$/, "")),
      );
      for (const value of runs.flatMap((run) => (/^\d+$/.test(run) ? [Number(run)] : IN_GROUPS_RE.test(run) ? readingsOf(run) : []))) {
        held.add(value);
        if (times !== 1) held.add(value * times);
        if (isCents) held.add(value / 100);
      }
    }
    for (const [word] of text.matchAll(WORD_RE)) {
      const value = SMALL_NUMBERS.get(word.toLowerCase());
      if (value !== undefined) held.add(value);
    }
    this.numbers = [...held];
    return this.numbers;
  }

  /** `isAbout`: she says that it is only about so much. */
  hasSum({ values }: Pick<SaidSum, "values">, isAbout = false): boolean {
    // "About 3,200" is not about 3, though some write 3.2 so.
    return values.some((value, at) => this.values.some((given) => (at === 0 ? isSameSum(value, given, isAbout) : value === given)));
  }
}

/** 840 for 839.90, 1.2 million for 1,234,567, 600 for 590; not for 640. */
export function isSameSum(said: number, given: number, isAbout: boolean): boolean {
  if (Math.abs(said - given) < 0.005) return true;
  if (given === 0) return false;
  const off = Math.abs(said - given) / given;
  if (isAbout) return off <= 0.15;
  let place = 1;
  while (said % (place * 10) === 0) place *= 10;
  return off <= 0.05 && Math.abs(Math.round(given / place) * place - said) < 0.005;
}

/** Without the days and sums that a text gives, in whatever way it writes them: "02.01.2027" is its "2 January 2027". */
export function withoutGiven(sentence: string, given: Given): string {
  const without = (text: string, said: readonly string[]): string => said.reduce((rest, one) => rest.replace(one, " "), text);
  const days = datesIn(sentence).filter((date) => date.days.some(([, day]) => day !== undefined) && given.hasDate(date));
  const rest = without(sentence, days.map(({ said }) => said));
  return without(rest, sumsIn(rest).filter((sum) => given.hasSum(sum)).map(({ said }) => said));
}
