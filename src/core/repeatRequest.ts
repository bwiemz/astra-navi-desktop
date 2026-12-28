import { isByHand } from "./repeatLimit.ts";
import { deedsOfCommand } from "./runtimeTruth/callWords.ts";

/**
 * How often a request asks for one action ("skip 3 tracks", "ring it until I find it"). The tool
 * loop stops a second call of the same action unless it was asked for.
 *
 * A number or an "until" counts only where he speaks of that action: "text my phone that I'm at
 * work until six" and "skip this song and mute the notifications until lunch" ask for one of each.
 */

import { wordsIn } from "./commandWords.ts";

type Asked = "next" | "previous" | "ring" | "send" | "remind";

const ASKED_FOR_BY: Readonly<Record<string, Asked>> = {
  "sound next": "next",
  "sound previous": "previous",
  "sound prev": "previous",
  "phone ring": "ring",
  "phone ping": "ring",
  "phone send_text": "send",
  "phone send_link": "send",
  "phone send_file": "send",
  set_reminder: "remind",
};

/** What he calls each action when he asks for it. */
const CALLED: Readonly<Record<Asked, RegExp>> = {
  next: /\b(?:skip|next|forward|advance|jump|ahead|salta|siguiente|saute|passe|suivant|nächst|weiter)|überspring|スキップ|次|飛ば|跳|下一|切歌|건너|다음|넘|пропусти|следующ|дальше|pomiń|następn/iu,
  previous:
    /\b(?:back|previous|last|rewind|anterior|zurück|vorig)|précédent|戻|前の|上一|이전/iu,
  ring: /\b(?:ring|ping|call|buzz|beep|sonar|suena|sonner|sonne|klingel)|läute|鳴ら|响|響|울/iu,
  remind: /\b(?:timers?|alarms?|remind\w*|wake|recuérda|recordatorio|alarma|temporizador|minuteur|rappel\w*|wecker|erinner\w*|stell)|タイマー|アラーム|リマインダー|闹钟|计时|提醒|타이머|알람|напомни|таймер|будильник/iu,
  send: /\b(?:text|send|message\b|manda|envoie|schick|sende)|envía|送|发|發|보내/iu,
};

/** The word that says what a call does, where it is one of the above under another name. */
const ASKED_BY_VERB: ReadonlyMap<string, Asked> = new Map([
  ["next", "next"],
  ["skip", "next"],
  ["previous", "previous"],
  ["ring", "ring"],
  ["send", "send"],
  ["post", "send"],
  ["text", "send"],
  ["mail", "send"],
]);

/** What a call does in the words of whoever made it: "restart" for `systemctl restart nginx`. */
function verbsOf(toolName: string, params: Record<string, unknown>): string[] {
  const command = params["command"];
  if (typeof command === "string") {
    const known = wordsOf(command).filter((word) => ASKED_BY_VERB.has(word));
    // Every script is started. What it does is in its name, if anywhere.
    return [...known, ...deedsOfCommand(command)].filter((word) => word !== "start");
  }
  if (toolName === "operate") return ["click", "press", "tap"];
  return wordsOf(toolName.split(/[.:/]|__/).at(-1) ?? "").slice(0, 1);
}

function saidOf(verbs: readonly string[], asked: Asked | undefined): RegExp | undefined {
  const forms = verbs.map((verb) => String.raw`${verb}(?:s|ing|${verb.at(-1) ?? ""}ing)?`);
  const own = forms.length > 0 ? String.raw`(?<!\p{L})(?:${forms.join("|")})(?!\p{L})` : "";
  const parts = [own, asked === undefined ? "" : CALLED[asked].source].filter((part) => part !== "");
  return parts.length > 0 ? new RegExp(parts.join("|"), "iu") : undefined;
}

/** Another thing to do, so the clause is not about the action asked about. */
const ANOTHER_TASK_RE =
  /\b(?:mute|unmute|turn|set|read|open|close|remind|tell|show|play|pause|write|search|watch|text|send|call|ring|skip|start|run|check)\b/i;

/** "…, and once more", "… do it twice", "…, three times": goes on about what was named before. */
const GOES_ON_RE =
  /\b(?:it|that|this|them|one|ones|again|more|another|both|twice|thrice|double|times|stop|keep\s+going)\b|^\s*(?:until|till|bis|hasta\s+que)\b|^\s*jusqu/i;

const COUNT_WORDS: ReadonlyMap<string, number> = new Map(
  [
    "two dos deux zwei dois duas due 二 两 兩 두 два две dwa dwie",
    "three tres trois drei três tre 三 세 три trzy",
    "four cuatro quatre vier quatro quattro 四 네 четыре cztery",
    "five cinco cinq fünf cinque 五 다섯 пять pięć",
    "six seis sechs sei 六 여섯",
    "seven siete sept sieben 七 일곱",
    "eight ocho huit acht 八 여덟",
    "nine nueve neuf neun 九 아홉",
    "ten diez dix zehn 十 열",
    "eleven once onze elf",
    "twelve doce douze zwölf",
    "thirteen trece treize dreizehn",
    "fourteen catorce quatorze vierzehn",
    "fifteen quince quinze fünfzehn",
    "sixteen dieciséis seize sechzehn",
    "seventeen diecisiete siebzehn",
    "eighteen dieciocho achtzehn",
    "nineteen diecinueve neunzehn",
    "twenty veinte vingt zwanzig venti vinte 二十 스무 двадцать dwadzieścia",
  ]
    .flatMap((words, index) => words.split(" ").map((word): [string, number] => [word, index + 2]))
    // "Once" is English far more often than it is Spanish for eleven.
    .filter(([word]) => word !== "once")
    .concat([
      ["half a dozen", 6],
      ["dozen", 12],
      ["thirty", 30],
      ["forty", 40],
      ["fifty", 50],
      ["a hundred", 100],
    ]),
);

/** The longer first: "二十" is not "二". */
const COUNT_WORD = [...COUNT_WORDS.keys()].sort((one, other) => other.length - one.length).join("|");
const COUNT = String.raw`(?<![\p{L}\p{N}.])(\d{1,2}|${COUNT_WORD})`;
const TIMES = String.raw`(?:times|veces|fois|mal|vezes|volte)`;
const SONGS = String.raw`(?:tracks?|songs?|canciones|temas|chansons|morceaux|titres|lieder|titel|faixas|músicas|brani|canzoni|песни|песен|трека|треков|piosenki|piosenek|utwory)`;
const SPAN = String.raw`(?:s|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|%|percent)`;
/** "Three times a day" says how often he does it, not how often she should. */
const NOT_A_HABIT = String.raw`(?!\s+(?:this\s+(?:week|month|year|morning)\b|last\s+(?:week|month|year|night)\b|yesterday\b|(?:a|per|each|every|al|por|par|am|pro)\s+(?:day|week|month|year|hour|night|día|dia|semana|jour|semaine|mois|tag|woche|monat)|daily|weekly|täglich))`;

/** "Three times", "3x", "x3", "zweimal", "two more songs", "三回", "두 번"; not "number 2 of ten songs". */
const COUNTED_RE = new RegExp(
  String.raw`(?<!\bof\s+)${COUNT}\s*(?:[x×]|(?:more\s+|weitere\s+)?(?:${TIMES}|${SONGS}|messages|texts))(?![\p{L}\p{N}])${NOT_A_HABIT}|(?<!\d)(\d{1,2}|${COUNT_WORD})\s*(?:回|曲|次|首|つ|번|곡)|(?<![\p{L}\p{N}])[x×]\s*(\d{1,2})(?![\p{L}\p{N}])`,
  "iu",
);

/** "Skip ahead three", "these two": songs with the word left out, never a stretch of time. */
const COUNTED_SONGS_RE = new RegExp(
  String.raw`(?<!\p{L})(?:skip|jump|advance|forward|ahead|back|next|previous|last|these|those)\s+(?:by\s+)?${COUNT}(?![\p{L}\p{N}])(?!\s*${SPAN}(?!\p{L}))`,
  "iu",
);

/** "Three timers of 10 minutes", "two 5 minute timers"; "a 10 minute timer" is one. */
const COUNTED_REMINDERS_RE = new RegExp(
  String.raw`${COUNT}(?!\s*-?\s*${SPAN}(?!\p{L}))(?:\s+[\p{L}\p{N}-]+){0,3}?\s+(?:timers|alarms|reminders|temporizadores|alarmas|recordatorios|minuteurs|rappels|timer|wecker|erinnerungen)(?!\p{L})`,
  "iu",
);
/** "Make two test posts": a connector is asked for such things. */
const COUNTED_POSTS_RE = new RegExp(
  String.raw`${COUNT}(?:\s+[\p{L}\p{N}-]+){0,2}?\s+(?:posts|comments|messages|e-?mails|replies|copies)(?!\p{L})`,
  "iu",
);

/** "Buy three tickets", "add five empty rows"; not "text Tom to buy three tickets". */
const COUNTED_NEW_THINGS_RE = new RegExp(
  String.raw`(?<!\bto\s+)\b(buy|order|book|create|make|add|put|open|print)\s+${COUNT}((?:\s+[\p{L}\p{N}-]+){0,4})`,
  "iu",
);

function wordsOf(text: string): string[] {
  return text
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.replace(/(?<=\p{L}{2})s$/u, ""))
    .filter((word) => word !== "");
}

/**
 * How many he asks for of the one thing that this call makes or sends: three with `buy_ticket`. A
 * call that carries a number may mean them all by it, and is made once.
 */
function countOfThings(clause: string, toolName: string, params: Record<string, unknown>): number {
  const posts = countIn(COUNTED_POSTS_RE.exec(clause));
  const [, verb = "", count = "", things = ""] = COUNTED_NEW_THINGS_RE.exec(clause) ?? [];
  if (posts === 1 && count === "") return 1;
  const given = Object.values(params).map((value) => wordsOf(String(value)));
  if (given.flat().some((word) => countOf(word) > 1)) return 1;
  const called = new Set([
    ...wordsOf(toolName),
    ...(typeof params["command"] === "string" ? wordsOf(params["command"]) : []),
    // A longer text may speak of anything.
    ...given.filter((words) => words.length <= 3).flat(),
  ]);
  const isThis = wordsOf(`${verb} ${things}`).some((word) => word.length > 2 && called.has(word));
  return Math.max(posts, isThis ? countOf(count) : 1);
}

/** "The song after the next one" */
const AFTER_THE_NEXT_RE = /\b(?:songs?|tracks?|one)\s+after\s+(?:the\s+)?next\b/i;

const TWICE_RE = new RegExp(String.raw`\btwice${NOT_A_HABIT}\b`, "i");
const TWO_RE = new RegExp(
  String.raw`\b(?:twice${NOT_A_HABIT}|double|both|(?:a|the\s+next|the\s+last)\s+couple(?!\s+(?:of\s+)?${SPAN}\b))\b`,
  "i",
);

/** The end of "skip this one and the one after it". */
const AND_THE_NEXT_RE =
  /^\s*(?:also\s+)?the\s+(?:next\s+one|one\s+(?:after|before|behind)(?:\s+(?:it|that|this))?)(?:\s+(?:too|as\s+well|please))*\s*$/i;

/** Without a number: the step ceiling is then the only limit. */
const AS_OFTEN_AS_IT_TAKES_RE = new RegExp(
  String.raw`\b(?:repeatedly|over\s+and\s+over|again\s+and\s+again|keep(?:\s+on)?\s+\w+ing|(?:don'?t|do\s+not|never)\s+stop(?!\s+(?:the|my|your)\b)|(?:several|multiple|many|a\s+few)\s+(?:more\s+)?(?:times|${SONGS}|messages|texts))\b|何度も|一直|계속`,
  "iu",
);
const A_FEW_SONGS_RE = new RegExp(
  String.raw`\b(?:several|a\s+few)\b(?!\s+(?:more\s+)?${SPAN}\b)|\bsome\s+(?:more\s+|of\s+(?:these|those|the)\s+)?(?:songs|tracks)\b`,
  "i",
);
const UNTIL_RE = /\b(?:until|till|bis|hasta\s+que)\b|\bjusqu|まで(?!に)|直到|까지/i;
const ONCE_MORE_RE = /\b(?:again|once\s+more|one\s+more|another)\b|もう一/i;

/** "And once more", "over and over until it works", with no word of what. */
const SAYS_ONLY_THAT_RE =
  /^\W*(?:do\s+(?:it|that|this)\s+)?(?:again|(?:once|one)\s+more|repeatedly|over\s+and\s+over|again\s+and\s+again|(?:several|a\s+few)\s+times|keep\s+going|don't\s+stop)\b(?:\s+(?:time|again|please|(?:until|till)\b[\s\S]*))*\W*$/i;

/** "And the next two" are two more than the one named before. */
const BESIDES_THAT_ONE_RE = /\bmore\b|^\s*(?:also\s+)?the\s+(?:next|following)\b/i;

/** "I've heard it three times", "I lost it twice": what he tells is no request. "I wanted two" is. */
const HE_TELLS_RE =
  /\bI(?:\s*'ve|\s+have(?!\s+to\b)|\s+keep|\s+kept)\b[\s\S]*|\b(?:I|we|he|she|they|it|you)\s+(?:just\s+|already\s+|have\s+|has\s+)?(?!(?:need|ask|want|lik|prefer|suppos)ed\b)(?:[a-z]+ed|heard|rang|sent|lost|forgot|left|fell|broke|slept|overslept|saw|went|did|got|had)\b[\s\S]*|\b(?:don't|do\s+not)\s+want\b[\s\S]*/i;

/** "Skip, skip, skip": said three times over, wanted three times. */
const SAID_AGAIN_RE = /(?<!\p{L})(\p{L}{3,})(?:[^\p{L}\p{N}]+\1)+(?!\p{L})/giu;

function timesSaid(request: string, called: RegExp): number {
  return Math.max(
    1,
    ...[...request.matchAll(SAID_AGAIN_RE)]
      .filter(([, word]) => word !== undefined && called.test(word))
      .map(([run]) => run.split(/[^\p{L}\p{N}]+/u).length),
  );
}

const ONE_ONLY = String.raw`(?:only|just|exactly|no\s+more\s+than|nur|genau|höchstens)\s+(?:one|once|einmal|ein(?:e[nrsm]?)?)`;
/** "Send just one text", "a single reminder"; and on its own, "only once, please". */
const ONE_ONLY_RE = new RegExp(String.raw`(?<!\p{L})(?:${ONE_ONLY}|a\s+single)(?!\p{L})`, "iu");
const SAYS_ONLY_ONCE_RE = new RegExp(
  String.raw`^\W*(?:please\s+)?${ONE_ONLY}(?:\s+time)?(?:\s+(?:please|bitte))?\W*$`,
  "iu",
);

const CLAUSE_END_RE =
  /[,;:.!?、。，；！？\n]+|(?<!\b(?:again|over))\s+(?:and|then|but|y|luego|et|puis|und|dann)\s+/iu;

/** What a timer without a text of its own is called. */
const ITS_OWN_NAME_RE = /^(?:timer|alarm|reminder)s?$/i;

/** The request without what the call itself carries: a text to send may hold any words. */
function withoutArguments(request: string, params: Record<string, unknown>): string {
  let rest = request;
  for (const [name, value] of Object.entries(params)) {
    if (name === "action" || typeof value !== "string") continue;
    const given = value.trim().replace(/’/g, "'");
    if (given.length < 2 || given.length > rest.length || ITS_OWN_NAME_RE.test(given)) continue;
    rest = rest.replace(new RegExp(given.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), " ");
  }
  return rest;
}

function countIn(match: RegExpExecArray | null): number {
  return countOf(match?.[1] ?? match?.[2] ?? match?.[3] ?? "");
}

function countOf(word: string): number {
  return /^\d+$/.test(word) ? Math.max(1, Number.parseInt(word, 10)) : (COUNT_WORDS.get(word.toLowerCase()) ?? 1);
}

/** `Infinity` for "until I say stop", `1` for "only once", and undefined when he says nothing of it. */
export function timesHeSays(
  userPrompt: string | undefined,
  toolName: string,
  params: Record<string, unknown>,
): number | undefined {
  // One blank at a time: a clause is looked for from each of them.
  const said = (userPrompt ?? "")
    .replace(/’/g, "'")
    .replace(/[^\S\n]+/g, " ")
    .replace(/(?: ?\n)+ ?/g, "\n");
  const request = withoutArguments(said, params);
  const clauses = request
    .split(CLAUSE_END_RE)
    .map((clause) => clause.replace(HE_TELLS_RE, " "))
    .filter((clause) => clause.trim().length > 0);
  const action = typeof params["action"] === "string" ? params["action"].trim() : "";
  const listed = ASKED_FOR_BY[`${toolName.trim()} ${action}`.trim().toLowerCase()];
  const verbs = listed ? [] : verbsOf(toolName, params);
  const asked = listed ?? verbs.map((verb) => ASKED_BY_VERB.get(verb)).find((one) => one !== undefined);
  const called = saidOf(verbs, asked);
  // Asked for in words that are not on the list, any clause may be the one.
  const named = called !== undefined && clauses.some((clause) => called.test(clause));
  const songs = asked === "next" || asked === "previous";

  // The thing itself may be what the call carries: "three of those mugs" with `{sku: "mug"}`.
  const things = listed ? [] : said.split(CLAUSE_END_RE);
  let count = things.reduce(
    (most, clause) => Math.max(most, countOfThings(clause.replace(HE_TELLS_RE, " "), toolName, params)),
    called && asked ? timesSaid(request, called) : 1,
  );
  let askedBefore = false;
  let isOneOnly = false;
  for (const clause of clauses) {
    isOneOnly ||= SAYS_ONLY_ONCE_RE.test(clause);
    const names = named ? called.test(clause) : true;
    if (!names && (ANOTHER_TASK_RE.test(clause) || !(GOES_ON_RE.test(clause) || COUNTED_RE.test(clause)))) {
      continue;
    }
    const isAlone = called === undefined || !ANOTHER_TASK_RE.test(clause.replace(called, " "));
    // "They keep asking for it, pay the bill" asks for one payment.
    const isAboutIt = listed !== undefined || (named && (names || SAYS_ONLY_THAT_RE.test(clause)));
    if (!isAboutIt) {
      // Only a plain "three times" counts then.
    } else if (
      AS_OFTEN_AS_IT_TAKES_RE.test(clause) ||
      (songs && A_FEW_SONGS_RE.test(clause)) ||
      // "Mute it until six" and "text him that I work until six" tell of a time, not of repeating.
      ((songs || asked === "ring") && UNTIL_RE.test(clause)) ||
      (askedBefore && isAlone && ONCE_MORE_RE.test(clause))
    ) {
      return Number.POSITIVE_INFINITY;
    }
    // "Next song, then two more songs" makes three.
    const already = askedBefore && BESIDES_THAT_ONE_RE.test(clause) ? 1 : 0;
    count = Math.max(
      count,
      countIn(COUNTED_RE.exec(clause)) + already,
      songs ? countIn(COUNTED_SONGS_RE.exec(clause)) + already : 1,
      asked === "remind" ? countIn(COUNTED_REMINDERS_RE.exec(clause)) : 1,
      songs && AFTER_THE_NEXT_RE.test(clause) ? 2 : 1,
      /\bthrice\b/i.test(clause) ? 3 : 1,
      (listed ? TWO_RE : TWICE_RE).test(clause) || (askedBefore && AND_THE_NEXT_RE.test(clause)) ? 2 : 1,
    );
    askedBefore ||= names;
    isOneOnly ||= isAboutIt && ONE_ONLY_RE.test(clause);
  }
  return count > 1 ? count : isOneOnly ? 1 : undefined;
}

/** How often he asks for this call, which is once when he says nothing of it. */
export function extractRequestedRepeatCount(
  userPrompt: string | undefined,
  toolName: string,
  params: Record<string, unknown>,
): number {
  return timesHeSays(userPrompt, toolName, params) ?? 1;
}

/** In the name of a deed these do not say which one it is. */
const NO_DEED_NAME = /^(?:code|for|http|real|run|set|start|the|to)$/;

/** How often he asks for the deed that `named` are the words of; 1 where he does not name it. */
export function timesAskedForDeed(request: string, named: readonly string[]): number {
  const stems = named.filter((word) => !NO_DEED_NAME.test(word)).map((word) => word.slice(0, 5));
  const naming = request
    .split(CLAUSE_END_RE)
    .filter((clause) => wordsIn(clause).some((word) => stems.some((stem) => word.startsWith(stem))));
  return Math.max(1, ...naming.map((clause) => extractRequestedRepeatCount(clause, "", {})));
}

/** More than one of something, or no end given: "flip 5 coins", "click through it", "close them all". */
const SEVERAL_RE =
  /(?<![\d.,:]|\b(?:at|by|until|till|before|after|um|bis|gegen|ab|vor|nach|à|a las)\s)(?:[2-9]|[1-9]\d+)(?![\d.,:]*\d)(?!\s*(?:%|percent|prozent|°|degrees?|grad|s\b|secs?\b|seconds?|sekunden?|m\b|mins?\b|minutes?|minuten?|h\b|hrs?\b|hours?|stunden?|days?|tagen?|am\b|pm\b|o'?clock|uhr|euros?|dollars?|bucks|[€$£]|分|秒|時|时|点|點|小时|小時|度|円|块|元|분|초|시))|\b(?:two|three|four|five|six|seven|eight|nine|ten|dozen|twice|double|triple|thrice|times|few|couple|several|some|both|all|each|every|many|more|lots?|again|until|till|til|while|keep|through|over and over|repeat\w*|random|loop|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|dutzend|mal|mehrere|mehrmals|einige|paar|alle[sn]?|jede[nrsm]?|bis|solange|weiter|immer|nochmal|wieder\w*|dos|tres|cuatro|cinco|varias|varios|todos|todas|cada|hasta|veces|deux|trois|quatre|cinq|plusieurs|tous|toutes|chaque|jusqu\w*|fois)\b|[2-9２-９二三四五六七八九十两兩几幾数數](?:回|度|個|个|枚|本|件|次|遍|首|つ|曲|개|번)|何度|何回|全部|すべて|全て|まで|ずつ|もう|また|続け|繰り返|直到|每|都|再|继续|繼續|反复|多次|여러|모두|계속|까지|다시/iu;

/**
 * How often he wants a call made: what he says of it, and once where his request speaks of one
 * thing done once ("pay the bill"), as her model may ask for it a second time by mistake. Undefined
 * where he may have meant several, for clicks and keys, by which a longer job goes on, and for a
 * command that is not known to do anything of the kind.
 */
export function timesHeWants(request: string, tool: string, args: Record<string, unknown>): number | undefined {
  const said = timesHeSays(request, tool, args);
  // "Wire 50 to Anna": a number that the call carries says how much, and not how often.
  const amounts = new Set(Object.values(args).filter((value) => typeof value === "number"));
  const rest = withoutArguments(request, args).replace(/\d+|\p{L}+/gu, (word) =>
    amounts.has(/^\d/.test(word) ? Number(word) : (COUNT_WORDS.get(word.toLowerCase()) ?? Number.NaN)) ? " " : word,
  );
  if (said !== undefined || isByHand(tool, args) || SEVERAL_RE.test(rest)) return said;
  const command = args["command"];
  return typeof command === "string" && deedsOfCommand(command).length === 0 ? undefined : 1;
}
