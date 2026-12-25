/**
 * How often in a row a request asks for one action ("skip 3 tracks", "ring it until I find it").
 * The tool loop stops a stuttered second call of the same action unless it was asked for.
 *
 * A number or an "until" counts only where he speaks of that action: "text my phone that I'm at
 * work until six" and "skip this song and mute the notifications until lunch" ask for one of each.
 */

type Asked = "next" | "previous" | "ring" | "send";

const ASKED_FOR_BY: Readonly<Record<string, Asked>> = {
  "sound next": "next",
  "sound previous": "previous",
  "sound prev": "previous",
  "phone ring": "ring",
  "phone ping": "ring",
  "phone send_text": "send",
  "phone send_link": "send",
  "phone send_file": "send",
};

/** What he calls each action when he asks for it. */
const CALLED: Readonly<Record<Asked, RegExp>> = {
  next: /\b(?:skip|next|forward|advance|jump|ahead|salta|siguiente|saute|passe|suivant|nächst|weiter)|überspring|スキップ|次|飛ば|跳|下一|切歌|건너|다음|넘/iu,
  previous:
    /\b(?:back|previous|last|rewind|anterior|zurück|vorig)|précédent|戻|前の|上一|이전/iu,
  ring: /\b(?:ring|ping|call|buzz|beep|sonar|suena|sonner|sonne|klingel)|läute|鳴ら|响|響|울/iu,
  send: /\b(?:text|send|message\b|manda|envoie|schick|sende)|envía|送|发|發|보내/iu,
};

/** Another thing to do, so the clause is not about the action asked about. */
const ANOTHER_TASK_RE =
  /\b(?:mute|unmute|turn|set|read|open|close|remind|tell|show|play|pause|write|search|watch|text|send|call|ring|skip|start|run|check)\b/i;

/** "…, and once more", "… do it twice", "…, three times": goes on about what was named before. */
const GOES_ON_RE =
  /\b(?:it|that|this|them|one|ones|again|more|another|both|twice|thrice|double|times|stop|keep\s+going)\b|^\s*(?:until|till)\b/i;

const COUNT_WORDS: ReadonlyMap<string, number> = new Map(
  [
    "two dos deux zwei dois duas due 二 两 兩 두",
    "three tres trois drei três tre 三 세",
    "four cuatro quatre vier quatro quattro 四 네",
    "five cinco cinq fünf cinque 五 다섯",
    "six seis sechs sei 六 여섯",
    "seven siete sept sieben 七 일곱",
    "eight ocho huit acht 八 여덟",
    "nine nueve neuf neun 九 아홉",
    "ten diez dix zehn 十 열",
  ].flatMap((words, index) => words.split(" ").map((word): [string, number] => [word, index + 2])),
);

const COUNT_WORD = [...COUNT_WORDS.keys()].join("|");
const COUNT = String.raw`(?<![\p{L}\p{N}.])(\d{1,2}|${COUNT_WORD})`;
const TIMES = String.raw`(?:times|veces|fois|mal|vezes|volte)`;
const SONGS = String.raw`(?:tracks?|songs?|canciones|temas|chansons|morceaux|titres|lieder|titel|faixas|músicas|brani|canzoni)`;
const SPAN = String.raw`(?:s|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|%|percent)`;
/** "Three times a day" says how often he does it, not how often she should. */
const NOT_A_HABIT = String.raw`(?!\s+(?:(?:a|per|each|every|al|por|par|am|pro)\s+(?:day|week|month|year|hour|night|día|dia|semana|jour|semaine|mois|tag|woche|monat)|daily|weekly|täglich))`;

/** "Three times", "3x", "zweimal", "two more songs", "三回", "두 번". */
const COUNTED_RE = new RegExp(
  String.raw`${COUNT}\s*(?:x|(?:more\s+|weitere\s+)?(?:${TIMES}|${SONGS}|messages|texts))(?![\p{L}\p{N}])${NOT_A_HABIT}|(?<!\d)(\d{1,2}|${COUNT_WORD})\s*(?:回|曲|次|首|つ|번|곡)`,
  "iu",
);

/** "Skip ahead three", "these two": songs with the word left out, never a stretch of time. */
const COUNTED_SONGS_RE = new RegExp(
  String.raw`(?<!\p{L})(?:skip|jump|advance|forward|ahead|back|next|previous|last|these|those)\s+${COUNT}(?![\p{L}\p{N}])(?!\s*${SPAN}(?!\p{L}))`,
  "iu",
);

const TWO_RE = new RegExp(
  String.raw`\b(?:twice|double|both|(?:a|the\s+next|the\s+last)\s+couple(?!\s+(?:of\s+)?${SPAN}\b))\b`,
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
const A_FEW_SONGS_RE = new RegExp(String.raw`\b(?:several|a\s+few)\b(?!\s+(?:more\s+)?${SPAN}\b)`, "i");
const UNTIL_RE = /\b(?:until|till|bis|hasta\s+que)\b|\bjusqu|まで(?!に)|直到|까지/i;
const ONCE_MORE_RE = /\b(?:again|once\s+more|one\s+more|another)\b|もう一/i;

const CLAUSE_END_RE =
  /[,;:.!?、。，；！？\n]+|(?<!\b(?:again|over))\s+(?:and|then|but|y|luego|et|puis|und|dann)\s+/iu;

/** The request without what the call itself carries: a text to send may hold any words. */
function withoutArguments(request: string, params: Record<string, unknown>): string {
  let rest = request.replace(/[^\S\n]+/g, " ");
  for (const [name, value] of Object.entries(params)) {
    if (name === "action" || typeof value !== "string") continue;
    const given = value.trim();
    if (given.length < 2 || given.length > rest.length) continue;
    rest = rest.replace(new RegExp(given.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), " ");
  }
  return rest;
}

function countIn(match: RegExpExecArray | null): number {
  const raw = (match?.[1] ?? match?.[2] ?? "").toLowerCase();
  return /^\d+$/.test(raw) ? Math.max(1, Number.parseInt(raw, 10)) : (COUNT_WORDS.get(raw) ?? 1);
}

/** `Infinity` when he gives no number, `1` when nothing asks for more than one. */
export function extractRequestedRepeatCount(
  userPrompt: string | undefined,
  toolName: string,
  params: Record<string, unknown>,
): number {
  const clauses = withoutArguments(userPrompt ?? "", params)
    .split(CLAUSE_END_RE)
    .filter((clause) => clause.trim().length > 0);
  const action = typeof params["action"] === "string" ? params["action"].trim() : "";
  const asked = ASKED_FOR_BY[`${toolName.trim()} ${action}`.toLowerCase()];
  const called = asked && CALLED[asked];
  // Asked for in words that are not on the list, any clause may be the one.
  const named = called !== undefined && clauses.some((clause) => called.test(clause));
  const songs = asked === "next" || asked === "previous";

  let count = 1;
  let askedBefore = false;
  for (const clause of clauses) {
    const names = named ? called.test(clause) : true;
    if (!names && (ANOTHER_TASK_RE.test(clause) || !(GOES_ON_RE.test(clause) || COUNTED_RE.test(clause)))) {
      continue;
    }
    if (
      AS_OFTEN_AS_IT_TAKES_RE.test(clause) ||
      (songs && A_FEW_SONGS_RE.test(clause)) ||
      // "Mute it until six" and "text him that I work until six" tell of a time, not of repeating.
      ((songs || asked === "ring") && UNTIL_RE.test(clause)) ||
      (askedBefore && ONCE_MORE_RE.test(clause))
    ) {
      return Number.POSITIVE_INFINITY;
    }
    // "Next song, then two more songs" makes three.
    const already = askedBefore && /\bmore\b/i.test(clause) ? 1 : 0;
    count = Math.max(
      count,
      countIn(COUNTED_RE.exec(clause)) + already,
      songs ? countIn(COUNTED_SONGS_RE.exec(clause)) : 1,
      /\bthrice\b/i.test(clause) ? 3 : 1,
      TWO_RE.test(clause) || (askedBefore && AND_THE_NEXT_RE.test(clause)) ? 2 : 1,
    );
    askedBefore ||= names;
  }
  return count;
}
