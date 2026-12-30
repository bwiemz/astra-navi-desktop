import { ALL_MONTHS, countOf, COUNT_WORDS, monthOf, type SaidDate } from "./datesAndAmounts.ts";

/**
 * A day that no text writes and that follows from what it writes: "by Friday", "in two weeks",
 * "within 24 months of the purchase", "until the end of January". It is worked out again from the
 * days that are given. A word such as "week" alone lets no other day be.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const NO_LETTER_BEFORE = String.raw`(?<![\p{L}\p{M}])`;
const NO_LETTER_AFTER = String.raw`(?![\p{L}\p{M}])`;
const words = (names: string, flags = "iu"): RegExp => new RegExp(`${NO_LETTER_BEFORE}(?:${names})${NO_LETTER_AFTER}`, flags);

/** Sunday first. In Japanese and Chinese a single sign: "24日(木)", "木 大掃除", "星期四". */
const WEEKDAYS: readonly RegExp[] = [
  ["sun(?:day)?s?|sonntags?|dimanche|domingo|domenica", "[日天]"],
  ["mon(?:day)?s?|montags?|lundi|lunes|lunedì|segunda", "[月一]"],
  ["tue(?:s(?:day)?)?s?|dienstags?|mardi|martes|martedì|terça", "[火二]"],
  ["wed(?:nesday)?s?|mittwochs?|mercredi|miércoles|mercoledì|quarta", "[水三]"],
  ["thu(?:rs(?:day)?)?s?|donnerstags?|jeudi|jueves|giovedì|quinta", "[木四]"],
  ["fri(?:day)?s?|freitags?|vendredi|viernes|venerdì|sexta", "[金五]"],
  ["sat(?:urday)?s?|samstags?|sonnabends?|samedi|sábado|sabato", "[土六]"],
].map(([names = "", sign = ""]) => {
  const inJapanese = sign.slice(0, 2).concat("]");
  return new RegExp(String.raw`${NO_LETTER_BEFORE}(?:${names})${NO_LETTER_AFTER}|${inJapanese}曜|(?:星期|周|週|礼拜)${sign}|(?<![\p{Script=Han}\dかヶカケ])${inJapanese}(?![\p{Script=Han}\d])`, "giu");
});

/** The weekday that stands directly before these words, or null. */
export function weekdayBefore(sentence: string, said: string): number | null {
  const before = sentence.slice(0, Math.max(0, sentence.indexOf(said))).slice(-24);
  const ends = WEEKDAYS.map((re) => Math.max(-1, ...[...before.matchAll(re)].map((found) => found.index + found[0].length)));
  const last = Math.max(...ends);
  return last > 0 && /^[,. \t]*(?:the|den|dem|der|le|el|il|dia|di)?[ \t]*$/iu.test(before.slice(last)) ? ends.indexOf(last) : null;
}

/** "The second Tuesday of March" */
const NTHS: readonly (readonly [RegExp, number])[] = [
  [/^(?:first|1st|erste|premier|primer|primo|prim|第[1一])/, 1],
  [/^(?:second|2nd|zweite|deuxi|segundo|secondo|第[2二])/, 2],
  [/^(?:third|3rd|dritte|troisi|tercer|terz|terceir|第[3三])/, 3],
  [/^(?:fourth|4th|vierte|quatri|cuarto|quart|第[4四])/, 4],
];
const NTH_RE = /(?:(?<!\p{L})(?:first|1st|second|2nd|third|3rd|fourth|4th|(?:erste|zweite|dritte|vierte)[nmrs]?|premi[eè]re?|deuxième|troisième|quatrième|primer|segundo|tercer|cuarto|prim[oa]|secondo|terz[oa]|quart[oa]|primeir[oa]|terceir[oa])[ \t]+|第[1-4一二三四]个?)$/iu;
const isNth = (date: Date, which: string): boolean => NTHS.every(([re, nth]) => !re.test(which) || Math.ceil(date.getDate() / 7) === nth);

const MONTH_WORD = String.raw`(?:${ALL_MONTHS})(?!\p{L})`;
const NEAR_BY = 14;
/** The month that is set beside a weekday, as in "the first Saturday in March". */
const OF_MONTH_RE = new RegExp(String.raw`^[ \t,]*(?:in|of|im|des|de|en|di|a|em|du)?[ \t]*(${MONTH_WORD})`, "iu");
/** A day of the month directly beside the weekday: "Thursday 21st", "Do 24.", "24日(木)". */
const DAY_AFTER_RE = /^[,. \t]*(?:the |den |der |dem |le |el |il |dia )?\d{1,2}(?![\d:]|[ \t]?(?:[ap]m|uhr|h)(?!\p{L}))/iu;
const DAY_BEFORE_RE = /(?:\d{1,2}(?:st|nd|rd|th|日|\.)?|\d{4})[,. \t]{0,2}[（(]?$/iu;

const UNITS: readonly (readonly [names: string, days: number, months: number])[] = [
  ["days?|(?:arbeits|werk|kalender)?tage?n?|jours?|días?|giorni?|dias?", 1, 0],
  ["weeks?|wochen?|semaines?|semanas?|settiman[ae]", 7, 0],
  ["fortnights?|quinzaine|quincena", 14, 0],
  ["months?|monate?n?|mois|mes(?:es)?|mes[ei]|mês", 0, 1],
  ["quarters?|quartale?n?|trimestres?|trimestr[ei]", 0, 3],
  ["years?|jahre?n?|ans?|années?|años?|ann[oi]|anos?", 0, 12],
];
const UNIT = UNITS.map(([names]) => `(${names})`).join("|");
const COUNT = String.raw`\d{1,3}|${COUNT_WORDS}|an?|eine?[mnrs]?|une?|una|uno|uma?|half an?|halbe[ns]?|demi|medio|mezzo|meio`;
const STEP_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}\d.,:/])(?:(${COUNT})(?:[ \t]?[-–][ \t]?|[ \t](?:to|or|bis|oder|à|ou|a|o|e)[ \t]))?(${COUNT})[ \t-]{1,2}(?:(?!${UNIT})\p{L}+[ \t]+)?(?:${UNIT})${NO_LETTER_AFTER}`,
  "giu",
);
const HOURS_RE = /(?<![\d.,:])(24|48|72|96)[ \t-]?(?:h|hrs?|hours?|stunden|heures?|horas?|ore|時間|小时)(?![\p{L}])/giu;
const HAN_STEP_RE = /(?<!\d)(\d{1,3}|[一二三四五六七八九十两半])(?:([かヶカケ个個箇])?(月)|(日|天|週|周|年)(間|间|以内|内|後|后|前|くらい|ほど|目)?)/gu;
/** "A month before", "three weeks ago", "vor 3 Wochen": back from there. */
const BACK_AFTER_RE = /^[ \t]?(?:\p{L}+[ \t])?(?:before|earlier|ago|prior|vorher|davor|zuvor|avant|plus tôt|antes|atrás|prima|fa|mais cedo)(?!\p{L})|^前/iu;
const BACK_BEFORE_RE = /(?<!\p{L})(?:vor|il y a|hace|há|ago)[ \t]$/iu;
/** "Up 12 days", "for three weeks": it can be until now, or from now on. */
const FOR_SO_LONG_RE = /(?<!\p{L})(?:up|for|since|last|past|already|seit|schon|lang|depuis|pendant|desde|durante|por|da|per|há|ya|già)[ \t]$/iu;
/** So long before the end at the latest. */
const NOTICE_RE = /(?<!\p{L})(?:notice|cancel|kündig|frist|préavis|résili|preaviso|preavviso|disdetta|aviso|avisa|antecedên|antelación|anticipo|avance|in advance|rescis)|通知|解約|解约/iu;
/** Days that are worked days only. */
const WORKED_RE = /(?<!\p{L})(?:working|business|work|werktag|arbeitstag|ouvr|lavorativ|hábil|labor|úte|útil)|営業日|工作日/iu;

const HOLIDAYS: readonly (readonly [RegExp, readonly (readonly [month: number, from: number, to: number])[]])[] = [
  [words("christmas|xmas|weihnacht\\p{L}*|heiligabend|noël|navidad|nochebuena|natale|natal|vigilia"), [[12, 24, 26]]],
  [words("boxing day|santo stefano|stephanstag"), [[12, 26, 26]]],
  [words("new year\\p{L}*(?:'s)?|silvester|neujahr\\p{L}*|nouvel an|saint-sylvestre|año nuevo|nochevieja|capodanno|ano novo|réveillon"), [[12, 31, 31], [1, 1, 2]]],
  [words("easter|ostern|oster\\p{L}+|pâques|pascua|semana santa|pasqua|páscoa"), [[3, 20, 31], [4, 1, 27]]],
  [words("pentecost|whitsun|pfingst\\p{L}*|pentecôte|ascension|himmelfahrt"), [[4, 30, 30], [5, 1, 31], [6, 1, 15]]],
  [words("valentine\\p{L}*(?:'s)?|valentinstag|saint-valentin|san valentín|san valentino"), [[2, 14, 14]]],
  [words("halloween"), [[10, 31, 31]]],
  [words("thanksgiving"), [[11, 22, 28], [10, 8, 14]]],
  [/クリスマス|圣诞|聖誕/u, [[12, 24, 25]]],
  [/大晦日|大みそか/u, [[12, 31, 31]]],
  [/元日|元旦|正月|新年/u, [[12, 31, 31], [1, 1, 3]]],
  [/春节|春節/u, [[1, 20, 31], [2, 1, 21]]],
]; // prettier-ignore
const TODAY_RE = new RegExp(
  `${words("today|tonight|tomorrow|yesterday|day after|day before|heute|morgen|übermorgen|gestern|vorgestern|aujourd'hui|demain|hier|lendemain|veille|hoy|mañana|ayer|oggi|domani|ieri|dopodomani|hoje|amanhã|ontem").source}|今日|明日|昨日|明後日|翌日|今天|明天|昨天|后天|次日`,
  "iu",
);
const WEEKEND_RE = new RegExp(`${words("week-?ends?|wochenendes?|fin de semana|fine settimana|fim de semana").source}|週末|周末`, "iu");
/** "At the end of the month", "Ende Januar", "early March", "月末". */
const EDGE = String.raw`(?:end|start|beginning|middle|mid|early|late|ende|anfang|mitte|fin|fine|début|milieu|finales?|principios|mediados|inizio|metà|fim|início|meados)`;
const EDGE_OF_MONTH_RE = new RegExp(
  String.raw`${NO_LETTER_BEFORE}${EDGE}[ \t-]+(?:\p{L}{1,3}[ \t]+){0,2}(?:(${MONTH_WORD})|\p{L}{0,8}[ \t]?(?:month|monats?|mois|mes|mese|mês)${NO_LETTER_AFTER})|(\d{1,2})月[ \t]?(?:末|初|上旬|中旬|下旬)|[月]末|月底|月初`,
  "giu",
);
const EDGE_OF_QUARTER_RE = /(?<!\p{L})(?:quarter|quartal\p{L}*|trimestre)(?!\p{L})|季度|四半期/iu;
const QUARTER_ENDS: readonly string[] = ["1-1", "3-31", "4-1", "6-30", "7-1", "9-30", "10-1", "12-31"];
/** Again and again: on the same day of each month, or on the same weekday. */
const MONTHLY_RE = new RegExp(
  `${words("(?:every|each|per|a|jede[nmrs]?|chaque|par|cada|al|ogni|por)[ \\t]+(?:month|monat|mois|mes|mese|mês)|(?:of the|of each|of every) month|(?:des|jeden|im) monats?|du mois|del mese?|do mês|monthly|monatlich\\p{L}*|mensuel\\p{L}*|mensual\\p{L}*|mensil\\p{L}*|mensal|mensais|mensalmente|instal\\p{L}*|raten").source}|毎月|每月`,
  "iu",
);
/** "KW 9", "week 9", "weeks 4-6", "第9週" */
const WEEK_RE = /(?<!\p{L})(?:kws?\.?|kalenderwochen?|(?:calendar )?weeks?|cw|semaines?|semanas?|settiman[ae]|wk\.?)[ \t]?(\d{1,2})(?!\d|[.,:/]\d|[ \t]?(?:[€$£¥₹%]|eur|pounds?|dollars?|francs?|chf|usd|gbp|hours?|times|days))(?:[ \t]?(?:-|–|bis|to|and|und|au|à|a|al|e|et|y)[ \t]?(?:kw[ \t]?)?(\d{1,2})(?!\d))?|第(\d{1,2})[周週]/giu;
/** The week of the year that has its Thursday. */
function weekOf(date: Date): number {
  const thursday = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 3 - ((date.getDay() + 6) % 7));
  return 1 + Math.floor(Math.round((thursday.getTime() - new Date(thursday.getFullYear(), 0, 1).getTime()) / DAY_MS) / 7);
}
const FORTNIGHTLY_RE =
  /(?<!\p{L})(?:bi-?weekly|fortnightly|every (?:two|2|other|second) weeks?|every fortnight|14-tägig|(?:alle|jede) (?:zwei|2|zweite) wochen?|toutes les (?:deux|2) semaines|cada (?:dos|2) semanas|quincenal\p{L}*|ogni (?:due|2) settimane|a cada (?:duas|2) semanas|quinzenal\p{L}*)(?!\p{L})|隔週|每两周|每隔一周/iu;
/** "Next Tuesday", "this Friday": of a day about now. */
const NEXT_WEEKDAY_RE = /(?<!\p{L})(?:next|this|coming|nächste[nrms]?|kommende[nrms]?|diese[nrms]?|prochain|próximo|este|prossim[oa]|quest[oa]|próxima|esta)(?!\p{L})|今度|来週|下周|这周/iu;
const NEXT_WEEK_RE = /(?<!\p{L})(?:next week|(?:der )?(?:nächste[nr]?|kommende[nr]?) woche|semaine prochaine|(?:la )?próxima semana|semana que viene|prossima settimana|settimana prossima|semana que vem)(?!\p{L})|来週|下周|下週|下星期/iu;
const mondayOf = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7)).getTime();
const LAST_RE = /(?<!\p{L})(?:last|past|previous|ago|yesterday|letzte\p{L}*|vorige\p{L}*|vergangene\p{L}*|gestern|dernière?|passée?|hier|pasad[ao]|último|última|ayer|scors[ao]|ieri|passad[ao]|ontem)(?!\p{L})|先週|先月|昨日|上周|上週|昨天/iu;
const WEEKLY_RE = new RegExp(`${words("(?:every|each|jede[nmrs]?|chaque|cada|ogni|tous les|todos los|tutti i|todas as)[ \\t]+\\p{L}+|weekly|wöchentlich|hebdomadaire|semanal\\p{L}*|settimanal\\p{L}*").source}|毎週|每周|每星期`, "iu");
/** Up to and with that day, so from the next one on; or from it, so the last one before. */
const UP_TO_RE = new RegExp(
  `${words("until|till|til|through|thru|to|by|before|from|closed|closes|away|bis|vor|ab|geschlossen|jusqu'?\\p{L}*|au|avant|dès|fermé\\p{L}*|hasta|al|antes|desde|cerrad[oa]|fino|entro|chius[oa]|dal|até|desde|fechad[oa]").source}|まで|から|至|到|[–-]`,
  "iu",
);

const DAY_NUMBER_RE = /(?<![\d.,])\d{1,2}(?![\d%]|[.,]\d)/g;

export interface Day {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const asDate = ({ year, month, day }: Day): Date => new Date(year, month - 1, day, 12);
const asDay = (date: Date): Day => ({ year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() });
const keyOf = ({ year, month, day }: Day): string => `${year}-${month}-${day}`;

/** So many days or months from a day on. */
export interface Step {
  readonly days: number;
  readonly months: number;
  readonly areWorked: boolean;
}

/** What a line says of days, without the days that it writes out. */
export class DaysOfLine {
  readonly text: string;
  private held: readonly Step[] | undefined;
  private weeksNamed: readonly number[] | undefined;

  /** `text` with its numbers in digits. */
  constructor(text: string) {
    this.text = text;
  }

  get steps(): readonly Step[] {
    this.held ??= stepsIn(this.text);
    return this.held;
  }

  /** "By Friday" gives a day near by, "Thursday 21st January" only that one, "the first Monday in April" one of April. */
  fitsWeekday(date: Date, isNear: boolean, isItsYear = true): boolean {
    const { text } = this;
    if (this.weeks.length > 0) return this.isInWeek(date);
    for (const { 0: named, index: at } of text.matchAll(WEEKDAYS[date.getDay()] ?? /$^/g)) {
      const after = text.slice(at + named.length, at + named.length + 24);
      const before = text.slice(Math.max(0, at - 8), at);
      if (WEEKLY_RE.test(text.slice(Math.max(0, at - 12), at + named.length))) return true;
      if (DAY_AFTER_RE.test(after) || DAY_BEFORE_RE.test(before)) continue;
      const month = OF_MONTH_RE.exec(after)?.[1];
      const which = NTH_RE.exec(text.slice(Math.max(0, at - 14), at))?.[0].toLowerCase();
      if (month !== undefined && which !== undefined && !isNth(date, which)) continue;
      if (month === undefined ? isNear : isItsYear && monthOf(month) === date.getMonth() + 1) return true;
    }
    return false;
  }

  /** "KW 9" */
  private get weeks(): readonly number[] {
    this.weeksNamed ??= [...this.text.matchAll(WEEK_RE)].flatMap(([, first, last, sign]) => [first, last, sign].flatMap((week) => (week === undefined ? [] : [Number(week)])));
    return this.weeksNamed;
  }

  /** "Monday of week 9", "weeks 4 to 6" */
  isInWeek(date: Date): boolean {
    const { weeks } = this;
    if (weeks.length === 0) return false;
    const week = weekOf(date);
    const isOne = weeks.includes(week) || (weeks.length === 2 && week > (weeks[0] ?? 0) && week < (weeks[1] ?? 0));
    const named = WEEKDAYS.flatMap((re, day) => ([...this.text.matchAll(re)].length > 0 ? [day] : []));
    return isOne && (named.length === 0 || named.includes(date.getDay()) || (named.length > 1 && date.getDay() > Math.min(...named) && date.getDay() < Math.max(...named)));
  }

  namesWeekday(date: Date): boolean {
    return [...this.text.matchAll(WEEKDAYS[date.getDay()] ?? /$^/g)].length > 0;
  }

  /** "Friday of next week" */
  get isOfNextWeek(): boolean {
    return NEXT_WEEK_RE.test(this.text);
  }

  /** "Last Friday" */
  get isPast(): boolean {
    return LAST_RE.test(this.text);
  }

  get isFortnightly(): boolean {
    return FORTNIGHTLY_RE.test(this.text);
  }

  isMonthlyOn(day: number): boolean {
    return MONTHLY_RE.test(this.text) && [...this.text.matchAll(DAY_NUMBER_RE)].some(([number]) => Number(number) === day);
  }

  /** Whether it gives the end or the start of a time: "until 6 January", "13-16 Feb". */
  get isUpTo(): boolean {
    return UP_TO_RE.test(this.text);
  }

  /** A holiday, the end of a month or of a quarter. */
  names({ month, day }: Omit<Day, "year">): boolean {
    const { text } = this;
    if (HOLIDAYS.some(([re, days]) => days.some(([m, from, to]) => m === month && day >= from && day <= to) && re.test(text))) return true;
    if (day <= 2 || (day >= 14 && day <= 16) || day >= 28) {
      for (const [, name, number] of text.matchAll(EDGE_OF_MONTH_RE)) {
        const isOf = name === undefined ? (number === undefined ? undefined : Number(number)) : monthOf(name);
        if (isOf === undefined || isOf === month) return true;
      }
    }
    return QUARTER_ENDS.includes(`${month}-${day}`) && EDGE_OF_QUARTER_RE.test(text);
  }
}

function stepsIn(text: string): Step[] {
  const steps: Step[] = [];
  const isOfNotice = NOTICE_RE.test(text);
  const add = (count: number, days: number, months: number, at: number, end: number, areWorked = false): void => {
    if (count <= 0) return;
    const before = text.slice(Math.max(0, at - 10), at);
    const isBack = BACK_AFTER_RE.test(text.slice(end, end + 24)) || BACK_BEFORE_RE.test(before);
    for (const way of isBack ? [-1] : isOfNotice || FOR_SO_LONG_RE.test(before) ? [1, -1] : [1]) steps.push({ days: way * count * days, months: way * count * months, areWorked });
  };
  for (const found of text.matchAll(STEP_RE)) {
    const at = found.index;
    const end = at + found[0].length;
    // Two counts, then the group for each unit; the units within the look-ahead never match.
    const units = found.slice(-UNITS.length);
    const unit = UNITS[units.findIndex((one) => one !== undefined)];
    if (!unit) continue;
    for (const count of [found[1], found[2]]) if (count !== undefined) add(countOf(count), unit[1], unit[2], at, end, WORKED_RE.test(text.slice(at, end + 16)));
  }
  for (const { 0: all, 1: hours, index: at } of text.matchAll(HOURS_RE)) add(Number(hours) / 24, 1, 0, at, at + all.length);
  for (const { 0: all, 1: count = "", 2: isCounted, 3: month, 4: unit, 5: after, index: at } of text.matchAll(HAN_STEP_RE)) {
    const back = after === "前" ? at + all.length - 1 : at + all.length;
    if (month !== undefined) {
      if (isCounted !== undefined) add(countOf(count), 0, 1, at, back);
    } else if (unit === "年") add(countOf(count), 0, 12, at, back);
    else if (unit !== "日" || after !== undefined) add(countOf(count), unit === "日" || unit === "天" ? 1 : 7, 0, at, back);
  }
  return steps;
}

/** The days to which these steps lead from there. The day before is the last one of such a time. */
function reached(from: Day, { days, months, areWorked }: Step): Day[] {
  const start = asDate(from);
  if (months !== 0) {
    const whole = Math.trunc(months);
    const to = new Date(start.getFullYear(), start.getMonth() + whole, 1, 12);
    const last = new Date(to.getFullYear(), to.getMonth() + 1, 0).getDate();
    to.setDate(Math.min(start.getDate(), last));
    const more = Math.round((months - whole) * 30);
    return [0, -1].map((off) => asDay(new Date(to.getTime() + (off + more) * DAY_MS)));
  }
  const most = areWorked ? Math.sign(days) * Math.ceil(Math.abs(days) / 5) * 2 : 0;
  const offs = [0, -1, ...Array.from({ length: Math.abs(most) }, (_, at) => Math.sign(most) * (at + 1))];
  return offs.map((off) => asDay(new Date(start.getTime() + (days + off) * DAY_MS)));
}

/** From so many days times so many steps on nobody can say that a day does not come of them. */
const MOST_REACHED = 400;

export interface DaysToGoOn {
  /** The lines that name a day: a weekday, a holiday, the end of a month. */
  readonly lines: readonly DaysOfLine[];
  /** How far on they lead, those of her own sentence among them. */
  readonly steps: readonly Step[];
  /** Those of the whole text: "24 months" stands in one line, "three more years" in the next. */
  readonly allSteps: readonly Step[];
  /** Whether a line of the text sets that day of each month: "on the 1st of every month". */
  readonly isMonthly?: (day: number) => boolean;
  /** The first and last days of the times that are given. */
  readonly ends: readonly Day[];
  /** Every day that the text gives, for "on Friday" and "the weekend before". */
  readonly all: readonly Day[];
  /** Where a weekday may be read from: the lines on that very thing. */
  readonly onIt: readonly DaysOfLine[];
  readonly today: Day;
  /** Nothing says what it is about: only one step from a day of the text, or a weekday that comes next. */
  readonly isOneStep: boolean;
  /** What she says around it. */
  readonly hers: DaysOfLine;
  /** Whether it goes on every two weeks. */
  readonly isFortnightly: boolean;
  /** The days that are given: today, those of the text that are near by, and those that she said rightly. */
  readonly from: readonly Day[];
}

const MOST_STEPS = 4;
const MOST_BASES = 8;
const isSameStep = (one: Step, other: Step): boolean => one.days === other.days && one.months === other.months;
const eachOnce = (steps: readonly Step[]): Step[] => steps.filter((step, at) => steps.findIndex((other) => isSameStep(step, other)) === at);

/** Whether she can have worked that date out of what is given. */
export function followsFromDays(date: SaidDate, { lines, steps: nearSteps, allSteps, from, ends, all: ofText, hers, onIt, today, isFortnightly, isMonthly, isOneStep }: DaysToGoOn): boolean {
  const bases = [...new Map(from.map((day) => [keyOf(day), day])).values()];
  const times = bases.map((day) => asDate(day).getTime());
  const timesOfText = ofText.map((day) => asDate(day).getTime());
  const steps = eachOnce(nearSteps);
  if (steps.length * bases.length > MOST_REACHED) return true;
  const once = steps.flatMap((step) => bases.flatMap((day) => reached(day, step)));
  const others = eachOnce([...nearSteps, ...allSteps.filter(({ months }) => months !== 0)]);
  const isMany = isOneStep || others.length > MOST_STEPS || bases.length > MOST_BASES;
  const twice = isMany ? [] : steps.flatMap((step) => others.flatMap((other) => (isSameStep(step, other) ? [] : bases.flatMap((day) => reached(day, step)).flatMap((day) => reached(day, other)))));
  const all = [...once, ...twice];
  return date.days.some(([month, day]) => {
    if (day === undefined) return all.some((one) => one.month === month && (date.year === undefined || one.year === date.year));
    if (all.some((one) => one.month === month && one.day === day && (date.year === undefined || one.year === date.year))) return true;
    // "Every five years", and it was last done on that day.
    if (date.year !== undefined && ofText.some((one) => one.month === month && one.day === day && others.some(({ days, months }) => days === 0 && months > 0 && months === Math.abs((date.year ?? 0) - one.year) * 12))) return true;
    if (isMonthly?.(day) || lines.some((line) => line.names({ month, day }))) return true;
    const years = date.year === undefined ? [...new Set(bases.map(({ year }) => year))].flatMap((year) => [year, year + 1]) : [date.year];
    return years.some((year) => {
      const said = asDate({ year, month, day });
      const away = times.map((time) => Math.round((said.getTime() - time) / DAY_MS));
      const isWithin = (most: number): boolean => away.some((days) => Math.abs(days) <= most);
      const awayFromText = timesOfText.map((time) => Math.round((said.getTime() - time) / DAY_MS));
      if (times.some((time) => Math.abs(said.getTime() - time) < 200 * DAY_MS) && lines.some((line) => line.isInWeek(said))) return true;
      if (isOneStep) {
        const isNextWeek = lines.some((line) => NEXT_WEEKDAY_RE.test(line.text));
        return isNextWeek && [...times, ...timesOfText].some((time) => said.getTime() > time && said.getTime() - time < 8.5 * DAY_MS) && lines.some((line) => NEXT_WEEKDAY_RE.test(line.text) && line.fitsWeekday(said, true));
      }
      if (isFortnightly && awayFromText.some((days) => days % 14 === 0)) return true;
      // "Off from Saturday to Sunday", of a week that the text gives from Monday to Friday.
      if ([0, 1, 6].includes(said.getDay()) && awayFromText.some((days) => Math.abs(days) <= 3) && hers.namesWeekday(said)) return true;
      if (ends.some((day) => Math.abs(said.getTime() - asDate(day).getTime()) < 1.5 * DAY_MS)) return true;
      if (isWithin(2) && onIt.some((line) => TODAY_RE.test(line.text))) return true;
      if ([0, 6].includes(said.getDay()) && isWithin(NEAR_BY) && onIt.some((line) => WEEKEND_RE.test(line.text))) return true;
      const most = steps.length > 0 ? 2 * NEAR_BY : NEAR_BY;
      const isNearText = awayFromText.some((days) => Math.abs(days) <= most);
      // From today on. Before it only where a text without any date says "last Friday".
      const fromToday = Math.round((said.getTime() - asDate(today).getTime()) / DAY_MS);
      const inWeeks = (time: number): number => Math.round((mondayOf(said) - mondayOf(new Date(time))) / DAY_MS / 7);
      const isThatWeek = (line: DaysOfLine): boolean => !line.isOfNextWeek || [asDate(today).getTime(), ...timesOfText].some((time) => inWeeks(time) === 1);
      const isNearToday = (line: DaysOfLine): boolean => (fromToday >= 0 ? fromToday <= most : ofText.length === 0 && line.isPast && fromToday >= -most);
      // "The second Tuesday of March", of a text without any date: of the March that is nearest.
      const isItsYear = ofText.length > 0 || Math.abs(fromToday) <= 183;
      return onIt.some((line) => line.fitsWeekday(said, (isNearText || isNearToday(line)) && isThatWeek(line), isItsYear));
    });
  });
}
