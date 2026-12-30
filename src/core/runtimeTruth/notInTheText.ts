import type { ChatHistoryItem } from "node-llama-cpp";
import type { LanguageCode } from "../languages.ts";
import { TOOLS_DEF } from "../permissions/toolsAndSets.ts";
import { isDeclinedOrFailedToolResult } from "../toolFailureWords.ts";
import { writtenIn, type WrittenIn } from "../writtenIn.ts";
import { ALL_MONTHS, countOf, datesIn, Given, nearestYear, readingsOf, type SaidDate, type SaidSum, SHORT_MONTH, sumsIn, THOUSANDS_IN_WORDS_RE, withoutDays } from "./datesAndAmounts.ts";
import { numbersInDigits } from "./numbersInDigits.ts";
import { asksForAStory, contentWords } from "./turnEvidence.ts";
import { DaysOfLine, followsFromDays, weekdayBefore } from "./workedOutDays.ts";
import { centsIn, followsFromSums, isMisread, isOfTime, isOfTwo, isTotalOfEach, isTwice, sharesIn, type SumsToGoOn, timesIn, wayOfSaying } from "./workedOutSums.ts";

/**
 * "The meeting was on 24 December 2026", said of minutes that give no date. What a document says is
 * his to rely on, and nothing compared it: a date or a sum of money that she has from nowhere looked
 * as good as the others. No sentence is taken out for it. He is told below the answer which of them
 * the text does not have, and only where neither the text, nor he, nor anything else in the talk
 * gives it and she did not work it out either.
 */

const READS_A_TEXT: ReadonlySet<string> = new Set([TOOLS_DEF.readFile, TOOLS_DEF.readWebPage]);
/** So many of his messages back a text still counts as the one that was just read. */
const MESSAGES_BACK = 3;
const MOST_NAMED = 3;
const MOST_READ = 12_000;
/** A list of forty points has a date and a sum in each. Nobody reads more. */
const MOST_FIGURES = 200;
/** "Two hours at 65 are 130, with the part 590, with the tax 708, without the deposit 558." */
const MOST_STEPS_OF_HERS = 4;

/** She says what it would be, what she would do, or that it is not so. */
const HER_OWN_THOUGHT_RE =
  /(?<![\p{L}\p{M}])(?:(?<!(?<!\p{L})(?:that|this|it|which|they)[ \t])would|would(?![ \t](?:be|make|mean|fall|come|leave|total)(?!\p{L}))|could|might|maybe|perhaps|probably|guess|i (?:estimate|suggest|propose)|my (?:estimate|suggestion|proposal|guess)|rough estimate|for example|for instance|e\.g|such as|let's|let us|i'll|i will|i can|i'd|shall|should i|you should|want me|würden?|könnten?|vielleicht|wahrscheinlich|schätz\w*|beispielsweise|zum beispiel|z\.b|soll ich|peut-être|probablement|environ|par exemple|quizás?|probablemente|por ejemplo|forse|probabilmente|per esempio|ad esempio|talvez|provavelmente|por exemplo)(?![\p{L}\p{M}])|たぶん|おそらく|もし|例えば|たとえば|もしかし|也许|可能|如果|例如|比如|估计/iu;
/** Not the month. */
const MAY_RE = /(?<![\p{L}\p{M}])may (?:be|have|cost|take|also|still|not|well|fall|differ|vary|rise|increase|reach|mean|need|even|only|want|come|go|get)(?!\p{L})/u;
const SAYS_NOT_RE =
  /(?<![\p{L}\p{M}])(?:not|no|never|nor|neither|nothing|none|cannot|nowhere|nicht|nichts|kein\p{L}*|weder|nirgends|pas|aucune?|rien|ni|ningun[ao]?|ningún|nada|nunca|non|nessun[ao]?|niente|não|nenhuma?)(?![\p{L}\p{M}])|n't(?![\p{L}])|ない|ません|なし|[没沒不无無]/iu;
/** "Not including the bills", "no later than 5 May", and "no" is "in the" in Portuguese: all of them give the figure. */
const GIVES_IT_YET_RE = /(?<!\p{L})(?:not (?:including|included|incl|only|until|before|later)|no (?:later|less|more|fewer) than|nicht (?:inbegriffen|enthalten|nur|vor|später)|non (?:compris|inclus|incluso|incluse|solo|oltre)|pas (?:compris|inclus)|no (?:incluid[oa]s?|más tarde|solo)|não (?:incluíd[oa]s?|só))(?!\p{L})/giu;
const saysNot = (sentence: string): boolean => {
  const said = sentence.replace(GIVES_IT_YET_RE, " ");
  return SAYS_NOT_RE.test(said) && SAYS_NOT_RE.test(writtenIn(said, "en") === "pt" ? said.replace(/(?<!\p{L})no(?!\p{L})/giu, " ") : said);
};
/** "It will be refitted from 19 July, so you can't use it then": the part with the figure denies nothing. */
function clauseWith(sentence: string, said: string): string {
  const at = sentence.indexOf(said);
  if (at < 0) return sentence;
  const before = sentence.slice(0, at);
  const from = Math.max(0, ...[...before.matchAll(CLAUSE_END_RE)].map((end) => end.index + end[0].length));
  const after = sentence.slice(at + said.length);
  return `${before.slice(from)}${said}${after.slice(0, after.search(CLAUSE_END_RE) >>> 0)}`;
}
const CLAUSE_END_RE = /[,;:](?=[ \t])|[ \t][–—-][ \t]|[，、；：]|[()]/g;

/** "Over 500 euros", "30 more than that", "at that rate": no figure of the text. */
const COMPARES_RE =
  /(?<![\p{L}\p{M}])(?:more|less|fewer|extra|over|under|above|below|at least|at most|up to|sav\p{L}+|differences?|converted|exchange|at (?:that|the|this|today's) rate|mehr|weniger|mindestens|höchstens|über|unter|umgerechnet|kurs|differenz|différence|moins|au moins|jusqu|diferencia|menos|más de|hasta|differenza|cambio|tasso|meno|almeno|fino a|diferença|até)(?![\p{L}\p{M}])|差額|以上|以下|超え|未満|相差|超过|至少/iu;
const IS_ABOUT_RE =
  /(?<![\p{L}\p{M}])(?:about|around|roughly|approximately|approx|nearly|almost|some|ca|circa|etwa|ungefähr|rund|knapp|fast|environ|presque|unos|casi|alrededor|aproximadamente|quasi|cerca)(?![\p{L}\p{M}])|[~≈]|約|およそ|くらい|ぐらい|ほど|约|大约|左右|差不多/iu;
/** Something new is to be made of the text: its dates and sums may be her own. */
const IS_TO_BE_MADE_RE =
  /(?:^|[.!?,;:]|(?<!\p{L})(?:please|and|then|to|you|me|bitte|und|dann))\s*(?:draft|compose|plan|schedule|suggest|propose|calculate|compute|convert|estimate|invent|imagine|brainstorm|forecast|predict|make up|entwirf|plane|berechne|rechne|schätze|schlag\p{L}* vor|erfinde|formuliere|verfasse)(?!\p{L})/iu;
const WRITE_RE = /(?<!\p{L})(?:write|schreib(?:e|en)?)(?!\p{L})/iu;
const OF_THE_SAME_RE = /(?<!\p{L})(?:summar|overview|list|points?|down|zusammenfassung|übersicht|punkte|auf(?!\p{L}))/iu;
const isToBeMade = (request: string): boolean =>
  asksForAStory(request) || IS_TO_BE_MADE_RE.test(request) || (WRITE_RE.test(request) && !OF_THE_SAME_RE.test(request));

const SENTENCE_END_RE = new RegExp(
  [
    String.raw`(?<=[\p{L})"'”’*_%€$£][.!?]["'”’)*_]{0,3})(?<!(?<!\p{L})(?:no|nr|st|approx|ca|dr|mr|mrs|ms|vs)\.)(?:(?<!(?<!\p{L})(?:${SHORT_MONTH})\.)|(?=[ \t]+\D))[ \t]+`,
    // "24. Dezember" goes on.
    String.raw`(?<=\d[.!?]["'”’)*_]{0,3})[ \t]+(?!(?:${ALL_MONTHS})(?!\p{L})|\d)`,
    // After a call her words go on without a blank.
    String.raw`(?<=\p{L}{2}[.!?])(?=\p{L}{2,}['’ ])`,
    String.raw`(?<=[。！？])|\n+`,
  ].join("|"),
  "iu",
);
const inSentences = (text: string): string[] => text.split(SENTENCE_END_RE).filter((sentence) => sentence.trim() !== "");
/** A program that she wrote, an address and a path are no statements. */
const withoutCode = (reply: string): string =>
  reply.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\1|$(?![\s\S]))/gm, "\n").replace(/`[^`\n]*`|\bhttps?:\/\/\S+|(?<![\p{L}\d.])(?:~|[a-z]:)?[\\/][\p{L}\d._-]+[\\/]\S*|(?<![\p{L}\d_-])[\p{L}\d_-]+\.(?:txt|md|pdf|docx?|xlsx?|csv|json|ics|html?|log)\b/giu, " ");

/** The line below what the reader noted. The figures stand as the reader wrote them. */
const NOT_WRITTEN = "(Not in the text itself, so leave out or say so: ";
const NOT_WRITTEN_RE = /\n?\(Not in the text itself, so leave out or say so: ([^\n]{1,400})\)/g;
const BETWEEN = "; ";

export interface Compared {
  /** What the text says, line by line. */
  readonly text: string;
  /** Whatever else gives a date or a sum: his words, her instructions, the rest of the talk. */
  readonly others?: () => string;
  readonly request?: string;
  readonly now?: Date;
  /** What was said just before his question: "On which date is that?" goes on from there. */
  readonly before?: string;
  /** Her answer is on that text only: a sentence that shares no word with it is on it as well. */
  readonly isAllOnIt?: boolean;
}

/** One figure in what she said, with the sentence and the one before it. */
interface Figure {
  readonly said: string;
  readonly date?: SaidDate;
  readonly sum?: SaidSum;
  readonly sentence: string;
  readonly around: string;
  readonly after: string;
}

/** "Your closing balance is 3,617.56", said of a table that writes its sums without a sign of money too. */
const BARE_SUM_RE = /(?<![\p{L}\d.,:/€$£¥-])(\d{1,3}(?:[., ]\d{3})+[.,]\d\d|\d{2,}[.,]\d\d)(?![\d€$£¥%°²³]|[.,:/]\d|[ \t]?(?:%|°|uhr|h|[ap]\.?m|[kmcg]?[mg]²?|kwh?|[kmgt]i?b|[mg]hz|l|ml|km\/h|mph|percent|prozent|points?|times|x)(?!\p{L}))/giu;
const COULD_BE_A_TIME_RE = /^(?:[01]?\d|2[0-4])[.,][0-5]\d$/;
const isTable = (text: string): boolean => sumsIn(text).length < LEAST_IN_A_TABLE && [...text.matchAll(/\d[.,]\d\d(?![\d.,/:]\d|\d)/g)].length >= LEAST_IN_A_TABLE;
const LEAST_IN_A_TABLE = 4;
function bareSumsIn(sentence: string): SaidSum[] {
  const rest = sumsIn(sentence).reduce((text, { said }) => text.replaceAll(said, " "), sentence);
  return [...rest.matchAll(BARE_SUM_RE)].flatMap(([said]) => (COULD_BE_A_TIME_RE.test(said) ? [] : [{ said, currency: "", values: readingsOf(said) }]));
}

function figuresIn(reply: string, isOnATable: boolean): Figure[] {
  const sentences = inSentences(withoutCode(reply.normalize("NFKC").replaceAll("’", "'")).slice(0, MOST_READ));
  return sentences.flatMap((sentence, at) => {
    if (!/\d/.test(sentence) || /[?]["')*_ ]*$/.test(sentence) || HER_OWN_THOUGHT_RE.test(sentence) || MAY_RE.test(sentence)) return [];
    // "£450. That's the excess for water": the next one says what it is.
    const after = sentences[at + 1] ?? "";
    const next = aboutIn(sentence).size === 0 ? after : "";
    const around = `${sentences[at - 1] ?? ""} ${sentence} ${next}`;
    const isDenied = saysNot(sentence);
    const isLetBe = ({ said }: { readonly said: string }): boolean => isDenied && saysNot(clauseWith(sentence, said));
    return [
      ...datesIn(sentence).filter((date) => !isLetBe(date)).map((date) => ({ said: date.said, date, sentence, around, after })),
      ...[...sumsIn(sentence), ...(isOnATable ? bareSumsIn(sentence) : [])].filter((sum) => !isLetBe(sum)).map((sum) => ({ said: sum.said, sum, sentence, around, after })),
    ];
  });
}

const OF_A_DATE_RE = new RegExp(String.raw`^(?:${SHORT_MONTH}|date|time|euro|dollar|pound|cost|price)$`, "iu");
/** The clause that says on what condition: "If the meeting was on 24 December, …". */
const isInAnIf = (sentence: string, said: string): boolean =>
  /(?:(?<!\p{L})(?:if|when|wenn|falls|sollten?|si|se|quando|cuando)(?!\p{L})|もし|如果|要是)[^,;:，、]*$/iu.test(sentence.slice(0, Math.max(0, sentence.indexOf(said))).replace(/,[ \t]*(?:the|dem|den|der|le|el|il)?[ \t]*$/iu, " "));

/** What a sentence is about, without the words that every sentence with a date or a sum has. */
function aboutIn(text: string): Set<string> {
  const words = contentWords(text);
  for (const word of words) if (/^\d/.test(word) || OF_A_DATE_RE.test(word)) words.delete(word);
  return words;
}

/** "The old one was put in on 3 Oct 1998. A new one costs 2,500 euros." */
const MOST_LINES_OF_ALL = 60;
const MOST_LINES_OF_A_NOTE = 25;
const GOES_ON_RE =
  /^\W*(?:it|its|this|that|they|these|those|he|she|his|her|their|one|er|sie|es|das|dies\p{L}*|sein\p{L}*|ihr\p{L}*|il|elle|ils|elles|ce|cela|son|sa|ses|leur|él|ella|su|sus|esto|eso|lui|lei|suo|sua|questo|ele|ela|seu|isso)(?!\p{L})|(?<!\p{L})(?:one|ones)(?!\p{L})/iu;

/** "7. The garden beds. Deniz reported …": what the sentences after it are about. */
const MOST_IN_A_HEADING = 6;
function headingOf(sentences: readonly string[]): string {
  const at = /^\W*\d{1,3}\W*$/.test(sentences[0] ?? "") ? 1 : 0;
  const first = (sentences[at] ?? "").replace(ITEM_NUMBER_RE, " ").trim();
  return sentences.length > at + 1 && first.split(/\s+/).length <= MOST_IN_A_HEADING ? first : "";
}

/** "CORSO FIDANZATI", with the lines on it right below. */
const isShortTitle = (line: string): boolean => !/\d|[.!?;,|\t]|^[ \t]*[-*•]/.test(line) && line.trim().split(/\s+/).length <= MOST_IN_A_HEADING;

/** A sentence of the text. What is read of it is kept: every figure of hers asks for it. */
class Line {
  readonly text: string;
  readonly words: ReadonlySet<string>;
  readonly days: DaysOfLine;
  private readonly known = new Map<string, unknown>();

  constructor(text: string, before = "", heading = "") {
    this.text = numbersInDigits(text);
    this.words = contentWords(`${heading} ${GOES_ON_RE.test(text) ? before : ""} ${text}`);
    this.days = new DaysOfLine(this.text);
  }

  private once<T>(what: string, read: () => T): T {
    if (!this.known.has(what)) this.known.set(what, read());
    return this.known.get(what) as T;
  }

  /** The sums with their currency. */
  get sums(): readonly SaidSum[] {
    return this.once("sums", () => sumsIn(this.text));
  }

  /** Its other numbers: a receipt and a table give their sums so, "2 hours at 65" what is to be multiplied. */
  get bare(): readonly number[] {
    return this.once("bare", () => bareIn(this.sums.reduce((text, { said }) => text.replaceAll(said, " "), this.text)));
  }

  /** What can be a sum of money in it. */
  get prices(): readonly number[] {
    return this.once("prices", () => [...this.sums.map(valueOf), ...timesIn(this.text), ...centsIn(this.text), ...this.bare.filter((one) => one >= LEAST_PRICE)]);
  }

  dates(now: Date): ReturnType<Given["dates"]> {
    return this.once("dates", () => new Given(this.text).dates(now));
  }
}

/** Without a sign of money a smaller number is how many of them. */
const LEAST_PRICE = 13;
const valueOf = ({ values }: SaidSum): number => values[0] ?? 0;
const MOST_COUNTS = 60;
/** "The next one is on 7 January": a month or a year after that. */
const NEXT_RE = /(?<!\p{L})(?:next|again|nächste\p{L}*|wieder|prochaine?s?|próxim[ao]s?|prossim[aoie]|di nuovo)(?!\p{L})|次|下一|下次|再/iu;
/** The day of the letter stands at its top, the day of the purchase soon after. */
const DAYS_AT_THE_TOP = 4;
const MOST_DAYS = 200;

/** A day or a sum that is not in the text and comes of what is. */
class WorkedOut {
  readonly lines: readonly Line[];
  private readonly request: Line;
  /** "On which date is that?" is on what was said before it. */
  private readonly asked: string;
  private readonly now: Date;
  private readonly language: WrittenIn | null;
  private readonly currencies: ReadonlySet<string>;
  private readonly sums: readonly number[];
  private readonly total: number;
  /** "Cost" and "bill" in a list of what everything costs: they tell no line from another. */
  private readonly common: ReadonlySet<string>;
  private readonly inLines = new Map<string, number>();
  /** "Point 7: the garden beds" */
  private readonly items = new Map<number, readonly Line[]>();
  private readonly ofEach = new Map<string, readonly (readonly number[])[]>();
  private readonly shares: readonly number[];
  private readonly hers = new Map<string, Line>();
  private readonly hersWithoutDates = new Map<string, DaysOfLine>();
  private daysOfText: ReturnType<Given["dates"]> | undefined;
  /** What she said rightly goes on: "that is 590, with the tax 708". */
  private readonly saidDays: ReturnType<Given["dates"]> = [];
  private readonly saidSums = new Set<number>();

  constructor({ text, request = "", before = "", now = new Date() }: Compared) {
    this.asked = askedIn(request).length > 0 ? request : `${before} ${request}`;
    this.language = writtenIn(text.slice(0, MOST_READ), "en");
    let above = "";
    this.lines = text.normalize("NFKC").split("\n").flatMap((line, at, all) => {
      if (line.trim() === "") {
        above = "";
        return [];
      }
      const sentences = inSentences(line);
      const isHeading = (all[at - 1] ?? "").trim() === "" && isShortTitle(line);
      const heading = headingOf(sentences) || above;
      if (isHeading) above = line;
      const lines = sentences.map((sentence, at) => new Line(sentence, sentences[at - 1], at < 4 * MOST_IN_A_HEADING ? heading : ""));
      const number = numberOfItem(line);
      if (number !== undefined) this.items.set(number, [...(this.items.get(number) ?? []), ...lines]);
      return lines;
    });
    this.request = new Line(request);
    this.now = now;
    const sums = this.lines.flatMap((line) => line.sums);
    this.currencies = new Set(sums.map((one) => one.currency));
    this.sums = [...new Set(sums.map(valueOf))];
    this.total = sums.reduce((total, one) => total + valueOf(one), 0);
    this.shares = [...new Set(sharesIn(`${numbersInDigits(text)}\n${request}`))].slice(0, MOST_COUNTS);
    const { inLines } = this;
    for (const line of this.lines) for (const word of line.words) inLines.set(word, (inLines.get(word) ?? 0) + 1);
    this.common = new Set(this.lines.length < 6 ? [] : [...inLines].flatMap(([word, count]) => (count * 3 > this.lines.length ? [word] : [])));
  }

  /** The lines that speak of the same thing. In another language no words can be compared: all of them. */
  linesOn({ around }: Figure): readonly Line[] {
    const words = [...aboutIn(around)];
    const withOneOf = (some: readonly string[]): readonly Line[] => this.lines.filter((line) => some.some((word) => line.words.has(word)));
    const said = writtenIn(around, "en");
    const isForeign = this.language !== null && said !== null && said !== this.language;
    // Of two languages they have only names in common.
    if (isForeign && this.lines.length <= MOST_LINES_OF_ALL) return this.lines;
    const own = withOneOf(words.filter((word) => !this.common.has(word)));
    const same = own.length > 0 ? own : withOneOf(words);
    return isForeign && same.length === 0 ? this.lines : same;
  }

  /** Those that share a word with it that stands in few lines, and not in the title. */
  linesOnlyOn({ around }: Figure, lines: readonly Line[]): readonly Line[] {
    const isSmall = this.lines.length < 6 || (lines.length === this.lines.length && lines.length <= MOST_LINES_OF_ALL);
    if (isSmall) return lines;
    const about = askedIn(withoutDays(around)).length > 0 ? around : this.asked;
    const words = [...aboutIn(about)].filter((word) => !this.common.has(word) && !this.lines[0]?.words.has(word));
    return lines.filter((line) => line === this.lines[0] || words.some((word) => line.words.has(word)));
  }

  /** "Ana reported …": of what stands in many lines, those with the word that stands in the fewest. */
  closestTo({ around }: Figure, lines: readonly Line[]): readonly Line[] {
    const written = [...aboutIn(around)].flatMap((word) => { const count = this.inLines.get(word); return count === undefined ? [] : [[word, count] as const]; });
    const fewest = Math.min(...written.map(([, count]) => count));
    const rare = written.filter(([, count]) => count <= Math.max(FEW_LINES, 1.5 * fewest));
    const close = lines.filter((line) => rare.some(([word]) => line.words.has(word)));
    return close.length > 0 ? close : lines;
  }

  /**
   * "The roof, the piano and the party", "points 1, 4 and 7": the sums that the text gives for each of
   * them. None where one of them is not found.
   */
  private sumsOfEach(named: string): readonly (readonly number[])[] {
    const known = this.ofEach.get(named) ?? this.findSumsOfEach(named);
    this.ofEach.set(named, known);
    return known;
  }

  private findSumsOfEach(named: string): readonly (readonly number[])[] {
    const numbers = itemsNamedIn(named);
    const each = numbers.length > 1
      ? numbers.map((number) => this.items.get(number) ?? [])
      : withoutSums(named).split(PART_RE).map((part) => aboutIn(part)).filter((words) => words.size > 0).map((words) => this.linesMostLike(words));
    const sums = each.map((lines) => [...new Set(lines.flatMap((line) => line.sums.map(valueOf)))]);
    return each.length > 1 && each.length <= MOST_ITEMS && sums.every((some) => some.length > 0) ? sums : [];
  }

  private linesMostLike(words: ReadonlySet<string>): readonly Line[] {
    const like = this.lines.map((line) => [...words].filter((word) => line.words.has(word) && !this.common.has(word)).length);
    const most = Math.max(0, ...like);
    return most === 0 ? [] : this.lines.filter((line, at) => like[at] === most && line.sums.length > 0);
  }

  /** "It is 165 euros", said of the piano that he asked about, and one line speaks of it. */
  isAskedOf(question: string): boolean {
    const asked = askedIn(question);
    if (asked.length > 0) return this.lines.some((line) => 2 * asked.filter((word) => line.words.has(word)).length > asked.length);
    const said = askedIn(this.asked);
    return this.lines.some((line) => said.filter((word) => line.words.has(word) && !this.common.has(word)).length >= LEAST_SHARED);
  }

  /** What he asked about, and what she says of it after that: "£450. That's the excess for water." */
  linesAround(figure: Figure, lines: readonly Line[]): readonly Line[] {
    const same = new Set([...lines, ...this.linesOn({ ...figure, around: this.asked }), ...this.linesOn({ ...figure, around: figure.after })]);
    return same.size === lines.length ? [] : this.lines.filter((line) => same.has(line));
  }

  /** What is right in her answer can be gone on from. */
  add({ date, sum }: Figure): void {
    if (sum) this.saidSums.add(valueOf(sum));
    for (const [month, day] of date?.days ?? []) {
      if (day !== undefined) this.saidDays.push({ year: date?.year ?? nearestYear(this.now, month, day), month, day });
    }
  }

  /** With the line before and the one after each: a heading, "winter" above "summer". */
  private withNext(lines: readonly Line[]): readonly Line[] {
    const taken = new Set(lines);
    return this.lines.filter((line, at) => taken.has(line) || [this.lines[at - 1], this.lines[at + 1]].some((other) => other !== undefined && taken.has(other)));
  }

  private get days(): ReturnType<Given["dates"]> {
    this.daysOfText ??= [...new Map(this.lines.flatMap((line) => line.dates(this.now)).map((day) => [`${day.year}-${day.month}-${day.day}`, day])).values()].slice(0, MOST_DAYS);
    return this.daysOfText;
  }

  date(figure: Figure, date: SaidDate, lines: readonly Line[], isOneStep = false): boolean {
    const { around, sentence } = figure;
    const hers = this.hersWithoutDates.get(around) ?? new DaysOfLine(datesIn(around).reduce((text, { said }) => text.replaceAll(said, " "), numbersInDigits(around)));
    this.hersWithoutDates.set(around, hers);
    const near = [...this.withNext(lines), this.request].map((line) => line.days);
    const isNext = NEXT_RE.test(around);
    const isOf = (month: number, day: number): boolean => {
      const named = weekdayBefore(sentence, date.said);
      const years = date.year === undefined ? [-1, 0, 1].map((off) => this.now.getFullYear() + off) : [date.year];
      return named === null || years.some((year) => named === new Date(year, month - 1, day).getDay());
    };
    const days = date.days.filter(([month, day]) => day === undefined || isOf(month, day));
    if (days.length === 0) return false;
    const onIt = lines.flatMap((line) => line.dates(this.now));
    if (isNext && days.some(([month, day]) => onIt.some((one) => one.day === day && (month - one.month + 12) % 12 <= 1))) return true;
    return followsFromDays({ ...date, days }, {
      lines: near,
      ends: this.withNext(lines).filter((line) => line.days.isUpTo).flatMap((line) => line.dates(this.now)),
      steps: [...lines.map((line) => line.days), this.request.days, ...(FROM_NOW_RE.test(around) ? [] : [hers])].flatMap((line) => line.steps),
      allSteps: this.lines.flatMap((line) => line.days.steps),
      all: this.days,
      hers,
      isOneStep,
      onIt: [...this.linesOnlyOn(figure, lines), this.request].map((line) => line.days),
      today: { year: this.now.getFullYear(), month: this.now.getMonth() + 1, day: this.now.getDate() },
      isFortnightly: this.lines.some((line) => line.days.isFortnightly),
      isMonthly: (day) => this.lines.some((line) => line.days.isMonthlyOn(day)),
      from: [
        { year: this.now.getFullYear(), month: this.now.getMonth() + 1, day: this.now.getDate() },
        ...[...this.withNext(lines), this.request].flatMap((line) => line.dates(this.now)),
        ...this.days.slice(0, DAYS_AT_THE_TOP),
        ...this.saidDays,
      ],
    });
  }

  sum(figure: Figure, sum: SaidSum, on: readonly Line[]): boolean {
    const { sentence, around } = figure;
    if (COMPARES_RE.test(sentence)) return true;
    // In a currency that the text does not have: it was changed into that.
    if (this.currencies.size > 0 && sum.currency !== "" && !this.currencies.has(sum.currency)) return true;
    // "£175. Five hours of the hall come to £157.50, and the heating adds £17.50."
    const way = wayOfSaying(aboutIn(sentence).size === 0 ? around : sentence);
    const lines = way === "several" && on.length <= MOST_LINES_TOGETHER ? on : this.closestTo(figure, on);
    const near = [...lines, this.request];
    if (sum.values.some((value) => value % 100 === 0) && near.some((line) => THOUSANDS_IN_WORDS_RE.test(line.text) && line.prices.every((one) => one < 1000))) return true;
    const hers = this.hers.get(around) ?? new Line(around);
    this.hers.set(around, hers);
    const each = [sentence, this.request.text].map((named) => this.sumsOfEach(named)).find((some) => some.length > 0);
    if (each) {
      if (isTotalOfEach(sum, each)) return true;
      // Of these and nothing else, and it is not their total.
      const isNothingElse = [sentence, this.request.text, ...lines.map((line) => line.text)].every((text) => sharesIn(text).length === 0);
      if (TOTAL_RE.test(sentence) && isNothingElse && hers.bare.length === 0 && this.saidSums.size === 0) return false;
    }
    // She says what stands there, and it stands there otherwise.
    const there = [...new Set(lines.flatMap((line) => line.sums.map(valueOf)))];
    const isOneDigitOff = way !== "several" || !Number.isInteger(valueOf(sum));
    if (isMisread(valueOf(sum), there.filter((one) => !this.saidSums.has(one)), !isOneDigitOff)) return isOfTwo(valueOf(sum), [...there, ...this.saidSums]);
    const ways = lines.map((line) => wayOfSaying(line.text));
    const givenBy = (some: readonly Line[], how: typeof way): SumsToGoOn => ({
      rows: some.map((line) => [...line.sums.map(valueOf), ...line.bare]),
      near: some.flatMap((line) => line.prices),
      his: this.request.prices,
      said: [...this.saidSums],
      together: this.lines.map((line) => line.sums.map(valueOf)).filter((sums) => sums.length > 1 && sums.length <= FEW_SUMS),
      all: this.sums,
      total: this.total,
      counts: [...new Set(some.flatMap((line) => line.bare))].filter((count) => Number.isInteger(count)).slice(0, MOST_COUNTS),
      herCounts: hers.bare,
      shares: [...this.shares, ...sharesIn(sentence)],
      isAbout: IS_ABOUT_RE.test(sentence),
      isDoubled: [sentence, ...some.map((line) => line.text)].some(isTwice),
      way: how,
      isOfTime: isOfTime(sentence),
    });
    if (followsFromSums(sum, givenBy(near, way === "plain" && ways.includes("several") && lines.length <= FEW_LINES ? "several" : way))) return true;
    // "The whole job", and no line of that call says "job".
    return way === "several" && this.sums.length <= FEW_SUMS && followsFromSums(sum, givenBy([...this.lines, this.request], way));
  }
}

/** "Which is three days from now": that follows from the day, and the day not from that. */
const FROM_NOW_RE = /(?<!\p{L})(?:from (?:now|today)|ab heute|à partir d'aujourd'hui|de aujourd|desde hoy|da oggi|a partir de hoje)(?!\p{L})/iu;
const LEAST_SHARED = 2;
/** Words of a question that do not say what it is on. */
const ASKS_ON_RE = /^(?:exactly|due|sure|again|mean|tell|know|genau\p{L}*|wann|sicher|fällig|exactement|quand|cuándo|cuando|quando|exactamente|esattamente|exatamente)$/iu;
const askedIn = (question: string): string[] => [...aboutIn(question)].filter((word) => !ASKS_ON_RE.test(word));
const MOST_ITEMS = 12;
const TOTAL_RE = /(?<!\p{L})(?:together|(?:in |a |the )total|altogether|in all|combined|zusammen|insgesamt|en tout|au total|ensemble|en total|juntos|in totale|insieme|no total)(?!\p{L})|合計|合わせて|一共|总共|共计/iu;
const PART_RE = /[,;、，]|(?<!\p{L})(?:and|und|et|y|e|plus|with|mit|avec|con|com)(?!\p{L})|[和与とや]/iu;
const withoutSums = (text: string): string => sumsIn(text).reduce((rest, { said }) => rest.replaceAll(said, " "), text);
const NUMBER_OF_ITEM_RE = /^[ \t>*•#-]*(?:\p{L}{2,12}[ \t]+)?(\d{1,3})[.):](?=[ \t]|$)/u;
const numberOfItem = (line: string): number | undefined => { const [, number] = NUMBER_OF_ITEM_RE.exec(line) ?? []; return number === undefined ? undefined : Number(number); };
/** "Points 1, 4 and 7", "items 3 to 5" */
const ITEMS_NAMED_RE = /(?<!\p{L})(?:points|items|numbers|nos?\.?|nr\.?|punkten?|nummern|puntos|punti|pontos|números|numeri|positionen)[ \t]+(\d{1,3}(?:[ \t]?(?:,|and|to|-|–|&|und|bis|et|à|y|a|e|al)[ \t]?(?:and[ \t]|und[ \t])?\d{1,3}){1,20})/iu;
function itemsNamedIn(text: string): number[] {
  const [, named = ""] = ITEMS_NAMED_RE.exec(text) ?? [];
  const [, from, to] = /^(\d+)[ \t]?(?:to|-|–|bis|à|a|al)[ \t]?(\d+)$/.exec(named) ?? [];
  if (from !== undefined && to !== undefined) return Array.from({ length: Math.min(100, Math.max(0, Number(to) - Number(from) + 1)) }, (_, at) => Number(from) + at);
  return [...named.matchAll(/\d+/g)].map(([number]) => Number(number));
}

/** "The rest is raised by its friends": the text itself says of these lines that one is to be added up. */
const FEW_LINES = 4;
const MOST_LINES_TOGETHER = 12;
const FEW_SUMS = 6;
const TIME_OR_SHARE_RE = /\d{1,2}[:h]\d\d(?::\d\d)?|\d{1,2}[ \t]?(?:[ap]\.?m\b|uhr|h\b|°)|(?<!\d)\d+(?:[.,]\d+)?[ \t]?(?:%|percent)/giu;
/** "rope,18.5,130": the commas stand between the fields. */
const isRow = (line: string): boolean => !/[\t|]/.test(line) && /[,;][^,;]+[,;]/.test(line) && !/[,;][ \t]/.test(line);
const BARE_RE = /(?<![\p{Script=Latin}\d.,/:-])\d{1,3}(?:[.,' ]\d{3})+(?:[.,]\d{1,2})?(?![\d.,]*\d)|(?<![\p{Script=Latin}\d/:-]|\d[.,])\d+(?:[.,]\d{1,2})?(?![\d/:-])/gu;
/** "7. The garden beds", "point 7": which one, not how many. */
const ITEM_NUMBER_RE =
  /^[ \t]*(?:[-*•][ \t]*)?\d{1,3}[.):](?=[ \t]|$)|(?<!\p{L})(?:points?|items?|no\.?|numbers?|page|section|chapter|step|room|paragraph|punkt|nr\.?|seite|abschnitt|punto|página|pagina|número|numero|ponto|§|#)[ \t]?\d{1,3}(?![\d.,]*\d)|第\d{1,3}/giu;
/** The numbers of a line that belong to no date and no time, small ones in words too. */
function bareIn(written: string): number[] {
  const line = written.replace(ITEMS_NAMED_RE, " ").replace(ITEM_NUMBER_RE, " ");
  const rest = withoutDays(isRow(line) ? line.replace(/[,;]/g, " ; ") : line).replace(TIME_OR_SHARE_RE, " ");
  const inWords = [...rest.matchAll(/\p{L}+/gu)].map(([word]) => (/^(?:an?|ein\p{L}*|un[aeo]?|uma?|[seo]|se[it]|si|die[zc]i?)$/iu.test(word) ? 0 : countOf(word)));
  return [...[...rest.matchAll(BARE_RE)].map(([written]) => readingsOf(written)[0] ?? 0), ...inWords].filter((value) => value > 0);
}

/** "As of today, 29 December": her clock says so. */
const BY_THE_CLOCK_RE =
  /(?<!\p{L})(?:today|tonight|tomorrow|yesterday|now|currently|as of|so far|left|ago|away|already|heute|morgen|gestern|jetzt|aktuell|derzeit|stand|aujourd'hui|demain|hier|maintenant|hoy|mañana|ayer|ahora|oggi|domani|ieri|adesso|ora|hoje|amanhã|ontem|agora|noch|übrig|il y a|quedan|hace|faltan|mancano|faltam)(?!\p{L})|今日|明日|昨日|現在|今天|明天|昨天|现在|目前|あと|还有/iu;

/** "The Eiffel Tower was finished on 31 March 1889": from what she knows. */
const isHistory = ({ date }: Figure, now: Date): boolean => date?.year !== undefined && date.year < now.getFullYear() - 1;

/** The dates and sums in `reply` that the text does not have, nor anything else, as she wrote them. */
export function notInTheText(reply: string, compared: Compared): string[] {
  const { request = "", now = new Date() } = compared;
  if (compared.text.trim() === "" || isToBeMade(request)) return [];
  const figures = figuresIn(reply, isTable(compared.text)).slice(0, MOST_FIGURES);
  if (figures.length === 0) return [];
  const isGiven = (given: Given) => ({ date, sum, sentence }: Figure): boolean =>
    date ? given.hasDate(date, now) : sum !== undefined && given.hasSum(sum, IS_ABOUT_RE.test(sentence));
  const inText = new Given(compared.text);
  // "£23 a seat", and the club meets on the 23rd.
  const pricesInText = new Given(withoutDays(compared.text));
  const isInText = (figure: Figure): boolean => isInAnIf(figure.sentence, figure.said) || isGiven(figure.date ? inText : pricesInText)(figure) || (figure.sum !== undefined && isWrittenSum(figure.sum));
  const written = sumsIn(compared.text.normalize("NFKC"));
  const isWrittenSum = (sum: SaidSum): boolean => written.some((one) => one.values.some((value) => sum.values.includes(value)));
  let missing = figures.filter((figure) => !isInText(figure));
  if (missing.length === 0) return [];
  const workedOut = new WorkedOut(compared);
  for (const figure of figures) if (!missing.includes(figure)) workedOut.add(figure);
  let isAsked: boolean | undefined;
  const isOnIt = ({ sentence }: Figure): boolean =>
    compared.isAllOnIt === true || (askedIn(withoutDays(sentence)).length === 0 && (isAsked ??= workedOut.isAskedOf(request)));
  // One step of hers can be the ground of another, which may stand before it.
  for (let round = 0; round < MOST_STEPS_OF_HERS && missing.length > 0; round += 1) {
    const found = missing.filter((figure) => {
      const same = workedOut.linesOn(figure);
      if (same.length === 0 && (!isOnIt(figure) || isHistory(figure, now))) return true;
      const isWorkedOut = (lines: readonly Line[]): boolean =>
        figure.date ? workedOut.date(figure, figure.date, lines) : figure.sum !== undefined && workedOut.sum(figure, figure.sum, lines);
      const wider = figure.date || same.length === 0 ? workedOut.linesAround(figure, same) : [];
      if (isWorkedOut(same.length > 0 || figure.date ? same : workedOut.lines)) return true;
      if (wider.length > 0 && isWorkedOut(wider)) return true;
      // "Until 13 January": of a short text it can be only this or that.
      return figure.date !== undefined && same.length === 0 && workedOut.lines.length <= MOST_LINES_OF_A_NOTE && workedOut.date(figure, figure.date, workedOut.lines, true);
    });
    for (const figure of found) workedOut.add(figure);
    if (found.length === 0) break;
    missing = missing.filter((figure) => !found.includes(figure));
  }
  if (missing.length === 0) return [];
  const others = new Given(compared.others?.() ?? "");
  // "As of today, 29 December": from the clock.
  const byTheClock = new Given("");
  for (const days of [-1, 0, 1]) byTheClock.addDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
  const isOfToday = (figure: Figure): boolean => figure.date !== undefined && BY_THE_CLOCK_RE.test(figure.sentence) && isGiven(byTheClock)(figure);
  return [...new Set(missing.filter((figure) => !isGiven(others)(figure) && !isOfToday(figure)).map(({ said }) => said))];
}

/** What the reader noted of a text, and below it which of its dates and sums the text does not have. */
export function withWhatIsNotWritten(notes: string, content: string, question?: string | null): string {
  const missing = notInTheText(notes, { text: content, others: () => question ?? "", isAllOnIt: true });
  return missing.length === 0 ? notes : `${notes}\n${NOT_WRITTEN}${missing.slice(0, 8).join(BETWEEN)})`;
}

/** The notes without that line and without what it names: neither says that the text has it. */
function asWritten(notes: string): string {
  let text = notes.replace(NOT_WRITTEN_RE, "");
  if (text === notes) return notes;
  for (const [, named = ""] of notes.matchAll(NOT_WRITTEN_RE)) for (const figure of named.split(BETWEEN)) text = text.normalize("NFKC").replaceAll(figure, " ");
  return text;
}

type Note = (figures: readonly string[], isOne: boolean) => string;

const joined = (figures: readonly string[], and: string): string =>
  figures.length < 2 ? (figures[0] ?? "") : `${figures.slice(0, -1).join(", ")} ${and} ${figures.at(-1)}`;

const NOTES: Readonly<Record<WrittenIn, Note>> = {
  en: (figures, isOne) => `I can't find ${joined(figures, "or")} in the text I read, so please check ${isOne ? "that" : "those"}.`,
  de: (figures) => `In dem Text, den ich gelesen habe, finde ich ${joined(figures, "und")} nicht, prüf das also bitte nach.`,
  fr: (figures) => `Je ne trouve pas ${joined(figures, "ni")} dans le texte que j'ai lu, vérifie donc ce point.`,
  es: (figures) => `No encuentro ${joined(figures, "ni")} en el texto que he leído, así que compruébalo, por favor.`,
  it: (figures) => `Non trovo ${joined(figures, "né")} nel testo che ho letto, quindi ricontrolla, per favore.`,
  pt: (figures) => `Não encontro ${joined(figures, "nem")} no texto que li, por isso confirma, por favor.`,
  ja: (figures) => `読んだ文章に「${figures.join("」「")}」は見当たらないので、確認してください。`,
  zh: (figures) => `我读到的文本里没有找到“${figures.join("”“")}”，请核对一下。`,
};

/** The sentence as it stands in the talk, and what it names. */
const NOTE_RES: readonly RegExp[] = Object.values(NOTES).flatMap((note) =>
  [true, false].map((isOne) => new RegExp(note(["\u0001"], isOne).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\u0001", "([^\\n]{1,300}?)"), "u")),
);
/** An earlier answer of hers. What he was told of it that no text has it is not known by it. */
function saidBefore(answer: string): string {
  const named = NOTE_RES.map((note) => note.exec(answer)?.[1]).find((names) => names !== undefined);
  if (named === undefined) return answer;
  return [...datesIn(named), ...sumsIn(named)].reduce((text, { said }) => text.replaceAll(said, " "), answer.normalize("NFKC"));
}

/** "I cannot find this in the file I read, so please check that." */
const SAYS_SO_HERSELF_RE =
  /(?<!\p{L})(?:can't|can’t|cannot|can not|could not|couldn't) find [^.!?\n]{1,120} so please check|finde ich [^.!?\n]{1,120} nicht, prüf|ne trouve pas [^.!?\n]{1,120} vérifie donc|no encuentro [^.!?\n]{1,120} compruébalo|non trovo [^.!?\n]{1,120} ricontrolla|não encontro [^.!?\n]{1,120} confirma|見当たらないので、確認してください|没有找到[^。\n]{1,120}请核对/iu;

const textOfUser = (item: ChatHistoryItem | undefined): string => (item?.type === "user" ? item.text : "");
const asText = (value: unknown): string => (typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? ""));

/** The texts that were read for his last messages, and all the rest that the talk holds. */
function heldBy(history: readonly ChatHistoryItem[]): { readonly read: string[]; readonly rest: string[]; readonly isReadNow: boolean; readonly before: string } {
  const read: string[] = [];
  const rest: string[] = [];
  const his = history.flatMap((item, at) => (item.type === "user" ? [at] : []));
  const recent = his.at(-MESSAGES_BACK) ?? 0;
  const current = his.at(-1) ?? 0;
  let isReadNow = false;
  for (const [at, item] of history.entries()) {
    if (item.type !== "model") {
      rest.push(textOfUser(item));
      continue;
    }
    for (const part of item.response) {
      if (typeof part === "string") {
        // What she says now is what is compared.
        if (at < current) rest.push(saidBefore(part));
      } else if (part.type === "functionCall") {
        const result = asText(part.result);
        rest.push(asText(part.params));
        const isRead = at >= recent && READS_A_TEXT.has(part.name) && !isDeclinedOrFailedToolResult(result);
        (isRead ? read : rest).push(isRead ? asWritten(result) : result);
        isReadNow ||= isRead && at >= current;
      }
    }
  }
  const before = history.slice(his.at(-2) ?? 0, current).map((item) => (item.type === "model" ? item.response.filter((part) => typeof part === "string").join("\n") : textOfUser(item)));
  return { read, rest, isReadNow, before: his.length > 1 ? before.join("\n") : "" };
}

/** The files and pages she read for his last messages. */
export function readLately(history: readonly ChatHistoryItem[]): string {
  return heldBy(history).read.join("\n");
}

/** The sentence below an answer that gives a date or a sum which what she read does not have. */
export function noteOnWhatIsNotInTheText(
  reply: string,
  {
    history,
    instructions,
    request,
    language,
  }: {
    readonly history: readonly ChatHistoryItem[];
    readonly instructions: () => string;
    readonly request: string;
    readonly language: LanguageCode;
  },
): string | null {
  // She learnt the line from the talk and wrote it herself.
  if (!/\d/.test(reply) || SAYS_SO_HERSELF_RE.test(reply)) return null;
  const { read, rest, isReadNow, before } = heldBy(history);
  if (read.length === 0) return null;
  const missing = notInTheText(reply, { text: read.join("\n"), others: () => [...rest, request, instructions()].join("\n"), request, before, isAllOnIt: isReadNow });
  if (missing.length === 0) return null;
  return NOTES[writtenIn(reply, language) ?? "en"](missing.slice(0, MOST_NAMED), missing.length === 1);
}
