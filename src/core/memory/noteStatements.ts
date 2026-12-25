import {
  fold,
  isReported,
  maybeTheUser,
  partiesBefore,
  SOMEONE,
  tellingWords,
  THE_USER,
  TIME_WORDS,
  withoutOwner,
  wordSet,
  type Party,
} from "./noteParties.ts";
import { foldPlace, placeKinds, type PlaceKind } from "./placeNames.ts";
import type { Memory } from "./schemas.ts";

/**
 * What a saved note states about where someone lives or what they switched from and to.
 *
 * A statement is "plain" only when the sentence is read to its end and every part of it is
 * known to leave the meaning as it is ("last week", "with his wife", "for a new job"). Anything
 * else ("after university", "on his laptop", "in the game") may turn it into a story from long
 * ago, a second home or a change in one place only, so the statement is not plain.
 */

/** Verbs and small words of a home statement; beside them the note says nothing else. */
const HOME_WORDS = wordSet(
  "live lives lived living based reside resides resided residing moved relocated home house flat " +
    "apartment condo studio villa cottage place room city town village suburb suburbs outskirts " +
    "area neighbourhood neighborhood district downtown central centre center north south east " +
    "west northern southern eastern western part own small big large little nice quiet alone",
);

/** The move or change may be undone, unreal, or only for part of the time. */
const UNSETTLED =
  /\b(?:temporar(?:y|ily)|briefly|until|for\s+now|holidays?|vacation|trips?|visiting|on\s+a\s+visit|conference|returned|(?:came|went|is|was|then|later|and)\s+back|back\s+again|originally|at\s+first|(?:years|decades|long)\s+ago|as\s+an?\s+(?:child|kid|baby|teen\w*|student|boy|girl)|when\s+\p{L}+\s+(?:was|were)|\d0s|eighties|nineties|used\s+to|might|maybe|perhaps|if|but|instead|never|almost|nearly|not|during|weekdays?|weekends|on\s+the\s+weekend|part[\s-]time|(?:most|half|part)\s+of\s+(?:the|his|her|their|my))\b|\bfor\s+(?:a|an|the|one|two|three|four|five|six|some|several|a\s+few|a\s+couple\s+of|\d+)\s+(?:\p{L}+\s+)?(?:days?|nights?|weeks?|weekend|months?|summer|winter|spring|autumn|fall|semester|term|years?|bit|while)\b|(?:\p{L}|\d)-(?:day|week|month)\b/iu;
/**
 * Words with which a note goes on to say that the move or change did not last. "Back" may also
 * be a back that hurts; then both notes stay for nothing, which does no harm.
 */
const TAKEN_BACK =
  /\b(?:back|returned|home\s+again|(?:go|goes|went|gone)\s+home|fell\s+(?:through|apart)|(?:did|has|had|have|does|do)(?:n['’]t|\s+not)\s+(?:work|last|happen|go|stay|like)\w*|call(?:ed|s)\s+(?:it\s+|the\s+\p{L}+\s+)?off|cancell?ed|chang(?:ed|es)\s+(?:his|her|their|my|our)\s+minds?|moved\s+(?:home|on|out|away|again)|left(?=\s*(?:$|[.,;!)]|again|it\b|there\b|soon|after|since))|memories|regret(?:s|ted)?|no\s+longer|any\s?more|after\s+all)\b|(?:^|[.!?;]\s+)(?:but|however|unfortunately|sadly)\b/iu;

/** Words of a life told from its start, or of a made-up one: the move in it may be long past. */
const LIFE_STORY =
  /\b(?:born|had\s+(?:moved|relocated)|gr[eo]w(?:ing)?\s+up|raised|childhood|young(?:er)?|aged?|teens?|teenage\w*|(?:early|mid|late|his|her|their|my|our)[\s-]+(?:twenties|thirties|forties|fifties|sixties)|school|college|uni(?:versity)?|stud(?:y|ies|ied|ying|ents?)|graduat\w+|degree|apprentice\w*|intern(?:ship)?|ex|war|army|military|first|once|story|novel|film|movie|games?|dream\w*|imagin\w+)\b/i;
/** Words of a stay that ends, or of a roof for the time being: his home may be elsewhere. */
const STAY =
  /\b(?:while|guests?|semesters?|sabbatical|gap\s+year|exchange|erasmus|program(?:me)?|sublet\w*|hotels?|hostels?|airbnb|renovat\w*|refurbish\w*|projects?|assignment|secondment|placement|burn(?:ed|t)\s+down|flood(?:ed)?|second\s+(?:home|flat|house))\b/i;
const WITH_PARENTS =
  /\b(?:parents?|mother|father|mum|mom|dad|grand(?:parents|mother|father|ma|pa))\b/i;

const NAME = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*(?:\s+(?:(?:de|da|do|del|la|am|es|upon)\s+)?\p{Lu}[\p{L}\p{M}'’.-]*){0,3}`;
const HIS = String.raw`(?:his|her|their|my|our|the|an?)`;
const COUNT = String.raw`(?:an?|one|two|three|four|five|six|\d+|some|a\s+few|a\s+couple\s+of|several)`;
const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|" +
  "sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day";
const SEASON = "(?:spring|summer|autumn|fall|winter)";

const part = (source: string, flags = "iu"): RegExp =>
  new RegExp(String.raw`^(?:${source})(?![\p{L}\p{N}])`, flags);

const RECENTLY = part(
  "(?:just|only)?\\s*(?:now|(?:today|yesterday)(?:\\s+(?:morning|afternoon|evening))?|tonight|recently|lately|already|finally|officially|" +
    "permanently|for\\s+good|together|alone)",
);
const ON_A_DATE = part(
  `${COUNT}\\s+(?:days?|weeks?|months?)\\s+ago|earlier(?:\\s+(?:today|this\\s+\\p{L}+))?|` +
    `(?:this|last)\\s+(?:morning|night|week|weekend|month|year|${SEASON}|${WEEKDAY}|${MONTH})|` +
    `on\\s+(?:the\\s+)?(?:${WEEKDAY}|(?:\\d{1,2}(?:st|nd|rd|th)?(?:\\s+of)?\\s+)?${MONTH}` +
    `(?:\\s+\\d{1,2}(?:st|nd|rd|th)?(?!\\d))?|\\d[\\d./-]*(?:st|nd|rd|th)?)(?:,?\\s+(?:19|20)\\d\\d)?|` +
    `(?:in|at|around|since)\\s+(?:(?:the|early|mid|late|start|end|beginning|of)[\\s-]+){0,4}` +
    `(?:${MONTH}|${SEASON}|(?:19|20)\\d\\d)(?:\\s+(?:of\\s+)?(?:19|20)\\d\\d)?`,
);
const REASON = part(String.raw`(?:because|since|due\s+to)\b.*|as\s+(?:he|she|they|i|we)\b.*`);
/** What holds now does not take the statement back: "and works at Siemens". */
const AND_NOW = part(
  String.raw`and\s+(?:(?:he|she|it|they|I|we|now|currently|really|already|still|also)\s+){0,3}` +
    // A verb, not a name: "and Paris" is a second home.
    String.raw`(?:is|are|am|has|have|(?!(?:was|his|its|this|does|as|always)\b)\p{Ll}{2,}s)\b.*`,
  "u",
);
const SOMEONE_ALONG = String.raw`(?:${HIS}\s+(?:(?:two|three|four|new|little|older|younger)\s+)?\p{Ll}[\p{Ll}'’-]*(?:\s+\p{Lu}[\p{L}\p{M}'’-]*)?|\p{Lu}[\p{L}\p{M}'’-]*|(?:two\s+|three\s+)?(?:kids|children|family|friends))`;
/** "With his wife Mia and their two kids". */
const COMPANY = part(
  String.raw`[Ww]ith\s+${SOMEONE_ALONG}(?:(?:,|,?\s+and)\s+${SOMEONE_ALONG}){0,4}`,
  "u",
);
const PURPOSE = part(
  String.raw`(?:for|to\s+(?:start|join|take))\s+(?:${HIS}\s+)?(?:new\s+)?(?:work|love|job|position|role)` +
    String.raw`(?:\s+(?:at|with)\s+[\p{L}\p{M}'’.-]+)?|to\s+(?:be|live|join|work\s+(?:at|for|with|as|in))\b.*`,
);
const FROM_PLACE = part(String.raw`from\s+(?:the\s+)?${NAME}(?:,\s*${NAME})?`, "u");
const PART_OF_TOWN = new RegExp(String.raw`^\(${NAME}\)`, "u");
const NEARBY = part(
  String.raw`(?:near|close\s+to|next\s+to|not\s+far\s+from)\s+[^,;:()]+|` +
    String.raw`which\s+(?:he|she|they|i|we)\s+(?:really\s+)?(?:likes?|loves?|enjoys?|hates?)`,
);
/** "After ten years in Oslo", "after leaving Norway", "after his divorce". */
const AFTER_A_HOME = part(
  String.raw`after\s+(?:(?:${COUNT}|\p{Ll}+)\s+years\s+in\s+\p{L}+|(?:leaving|selling|moving)\b[^,;:()]*|` +
    String.raw`(?:${HIS}\s+)?(?:divorce|separation|breakup|break-up|wedding|retirement))`,
);

const AFTER_CHANGE: readonly RegExp[] = [RECENTLY, ON_A_DATE, REASON, AND_NOW];
const AFTER_MOVE: readonly RegExp[] = [...AFTER_CHANGE, COMPANY, PURPOSE, FROM_PLACE, PART_OF_TOWN];
/** What someone is somewhere "for" now may end there ("for work"), so that is not among them. */
const AFTER_NOW_LIVES: readonly RegExp[] = [
  ...AFTER_CHANGE,
  COMPANY,
  PART_OF_TOWN,
  NEARBY,
  AFTER_A_HOME,
];

/** True when the end of a sentence is made of `known` parts only. */
function endsPlainly(tail: string, known: readonly RegExp[]): boolean {
  let rest = tail;
  for (let step = 0; step < 8; step += 1) {
    rest = rest.replace(/^[\s,–—]+/, "");
    if (/^[\s.!;)]*$/.test(rest)) return true;
    const found = known.map((one) => one.exec(rest)?.[0]).find((match) => match);
    if (found === undefined) return false;
    rest = rest.slice(found.length);
  }
  return false;
}

/** One statement of where someone lives or has moved to, up to the end of the place's name. */
const HOME_CLAIM = new RegExp(
  String.raw`(?<![\p{L}\p{N}'’-])(?:(?<moved>[Mm]oved|[Rr]elocated)(?:\s+in\s+with\s+[^,;:.]{1,40}?\s+in|(?<how>(?:(?!\b(?:moved|relocated)\b)[^;:]){0,60}?)\s+(?:in)?to)|(?<lives>[Ll]ives?|[Ll]iving|[Ll]ived|[Rr]esides?|[Rr]esiding|[Rr]esided|[Bb]ased)(?:\s+(?:alone|together|mostly|with\s[^,;:]{1,30}?))?\s+(?<where>in|at|on|near))\s+(?<lead>(?:[\p{Ll}][\p{Ll}'’-]*\s+){0,5}?)(?<place>${NAME})`,
  "gu",
);
/** "moved the server to Frankfurt" moves a thing; "moved house from Oslo to Berlin" moves him. */
const MOVED_HIMSELF = new RegExp(
  String.raw`^(?:\s+(?:house|home|flat|apartment|out|back|over|away|abroad|again|permanently|recently|together|(?:last|this)\s+\p{L}+|in\s+\p{Lu}?\p{L}*\s?(?:\d{4})?|with\s+(?:(?:his|her|their|my|the)\s+)?\p{L}+(?:\s+and\s+(?:(?:his|her|their|my|the)\s+)?\p{L}+)?|from\s+(?:the\s+)?(?<from>${NAME})(?:,\s*${NAME})?,?))+$`,
  "u",
);
const IN_COUNTRY =
  /^(?:,?\s+|\s*\()(?:the\s+)?(\p{Lu}[\p{L}\p{M}]*(?:\s+\p{Lu}[\p{L}\p{M}]*)?)\)?/u;

const NO_LONGER = /\bno\s+longer\s*$/i;
const LEFT_AFTER = new RegExp(String.raw`^[\s,]+from\s+(?:the\s+)?(${NAME})`, "u");
/** No note about a home needs more; a longer list of them is read as uncertain. */
const MAX_HOMES = 8;

const CHANGE_VERBS = "switched|moved|relocated|upgraded|migrated|changed|transitioned";
const ARTICLES = String.raw`(?:(?:the|an?|my|his|her|their|our|old|new)\s+)*`;
const THING = String.raw`[\p{L}\p{N}][\p{L}\p{N} ._+#-]{1,30}?`;
const THING_END = String.raw`(?=[,;:!?()–—]|\.(?:\s|$)|$|\s+(?:in|on|at|for|from|by|to|if|until|over|last|this|because|since|due|and|then|but|with|without|when|while|whenever|where|as|after|before|during|only|mostly|except|yesterday|today|recently|now|earlier|permanently|completely|together|again|an?|one|two|three|four|five|six|some|several|\d+\s+\p{L}+\s+ago)\b)`;
const CHANGED_FROM_TO = new RegExp(
  String.raw`\b(?<verb>${CHANGE_VERBS})\b(?<what>(?:(?!\b(?:${CHANGE_VERBS})\b)[^.!?;\n]){0,60}?)\bfrom\s+${ARTICLES}(?<old>${THING})\s+(?:over\s+)?to\s+${ARTICLES}(?<now>${THING})${THING_END}`,
  "iu",
);
const REPLACED_WITH = new RegExp(
  String.raw`\breplaced\s+${ARTICLES}(?<old>${THING})\s+with\s+${ARTICLES}(?<now>${THING})${THING_END}`,
  "iu",
);

/** Only a note with one of these words can state a home or a change; most have none. */
const MAY_STATE = new RegExp(
  String.raw`\b(?:${CHANGE_VERBS}|replaced|based|liv(?:es?|ed|ing)|resid(?:es?|ed|ing))\b`,
  "i",
);

export function mayState(text: string): boolean {
  return MAY_STATE.test(text);
}

export interface HomeClaim {
  parties: readonly Party[];
  /**
   * "moved" and "now" state a new home and "lives" a present one; "left" says a home is one no
   * more, where "past" only tells of a time there.
   */
  tense: "moved" | "now" | "lives" | "left" | "past";
  /** The place's name as the note writes it, and folded for comparing. */
  written: string;
  place: string;
  kinds: readonly PlaceKind[];
  /** The folded name of the place he left, when the sentence gives one. */
  from: string | null;
  /** False when the sentence leaves room for another reading. */
  plain: boolean;
  /**
   * Other places a plain statement of a move names, folded: a stop on the way, or a home from
   * before. What holds "now" does so whatever came before it, so none are kept for that.
   */
  elsewhere: readonly string[];
  /** Latest year the sentence names. */
  year: number | null;
}

export interface Change {
  /** Who and what changed; `who` is empty when the user did. */
  who: ReadonlySet<string>;
  what: ReadonlySet<string>;
  /** What sort of thing the values are ("switched browsers"), which names no certain one. */
  sort: ReadonlySet<string>;
  /** True when the sentence plainly says that the user made the change. */
  byUser: boolean;
  from: string;
  to: string;
  /** Where or for what it holds, when only there: "at home", "for Rust". */
  limits: ReadonlySet<string>;
  plain: boolean;
  year: number | null;
}

export interface NoteReading {
  /** The note's text as `foldPlace` writes it, and only in lower case. */
  folded: string;
  lower: string;
  savedMs: number;
  homes: readonly HomeClaim[];
  change: Change | null;
  /** What the note says besides who lives where. */
  besidesHomes: boolean;
}

/** Splits into sentences; a dot after "St" or "Dr" ends none. */
export function sentencesOf(text: string): string[] {
  const sentences: string[][] = [];
  let endsInTitle = false;
  for (const piece of text.split(/(?<=[.!?;])\s+|\n+/u).map((one) => one.trim())) {
    if (piece === "") continue;
    if (endsInTitle) sentences.at(-1)?.push(piece);
    else sentences.push([piece]);
    endsInTitle = /\b(?:St|Mt|Ft|Dr|Mr|Mrs|Ms|Jr)\.$/.test(piece.slice(-5));
  }
  return sentences.map((pieces) => pieces.join(" "));
}

/** Finds the place in a run of capitalised words ("Berlin Germany", "Berlin Monday"). */
function readPlace(run: string): { place: string; kinds: readonly PlaceKind[]; known: boolean } {
  const words = run.replace(/(?<![.'’-])[.'’-]+$/u, "").split(/\s+/);
  for (let count = words.length; count > 0; count -= 1) {
    const place = words.slice(0, count).join(" ");
    const kinds = placeKinds(place);
    if (kinds.length === 0) continue;
    const rest = words.slice(count).join(" ");
    const known =
      rest === "" || TIME_WORDS.has(fold(words[count] ?? "")) || placeKinds(rest).length > 0;
    return { place, kinds, known };
  }
  return { place: words.join(" "), kinds: [], known: false };
}

/** Every known place a sentence names, folded. The country after a city is left out. */
function placesIn(sentence: string): string[] {
  const runs = sentence.matchAll(new RegExp(String.raw`(${NAME})(?:,\s*${NAME})?`, "gu"));
  return [...runs]
    .map(([, run = ""]) => readPlace(run))
    .filter(({ kinds }) => kinds.length > 0)
    .map(({ place }) => foldPlace(place));
}

/** The latest year a sentence names; "last year" counts from when the note was saved. */
function latestYear(sentence: string, savedMs: number): number | null {
  const years = [...sentence.matchAll(/\b(?:19|20)\d\d\b/g)].map((match) => Number(match[0]));
  if (/\blast\s+year\b/i.test(sentence) && Number.isFinite(savedMs)) {
    years.push(new Date(savedMs).getUTCFullYear() - 1);
  }
  return years.length > 0 ? Math.max(...years) : null;
}

interface Around {
  /** Reads the rest of the note after this sentence. */
  after: () => string;
  /** True once an earlier sentence began to give someone's words. */
  reported: boolean;
}

function readHomes(
  sentence: string,
  { after, reported }: Around,
  savedMs: number,
  userNames: ReadonlySet<string>,
): HomeClaim[] {
  const matches = sentence.matchAll(HOME_CLAIM);
  let match = matches.next().value;
  // Most sentences with "lives" or "moved" name no place; the rest is only read for those that do.
  if (!match) return [];
  const claims: HomeClaim[] = [];
  const settled = !UNSETTLED.test(sentence) && !STAY.test(sentence);
  const lifeStory = LIFE_STORY.test(sentence);
  const withParents = WITH_PARENTS.test(sentence);
  const year = latestYear(sentence, savedMs);
  let end = 0;
  let parties: readonly Party[] = [];
  for (; match && claims.length <= MAX_HOMES; match = matches.next().value) {
    const { moved, how = "", lives = "", where = "in", lead = "" } = match.groups ?? {};
    const run = match.groups?.["place"] ?? "";
    const upToVerb = sentence.slice(end, match.index);
    const before = upToVerb.replace(NO_LONGER, "");
    end = match.index + match[0].length;
    const tail = sentence.slice(end);
    const named = partiesBefore(before, userNames, { goesOn: parties.length > 0, reported });
    if (named.length > 0) parties = named;
    if (parties.length === 0) parties = [SOMEONE];
    const himself = how.trim() === "" ? null : MOVED_HIMSELF.exec(how);
    // "moved from his parents' house to Berlin" may be a new home; "moved the server" is none.
    if (how.trim() !== "" && !himself && !/^\s+from\b/.test(how)) continue;
    if (TIME_WORDS.has(fold(run.split(/\s+/)[0] ?? ""))) continue;
    const { place, kinds, known } = readPlace(run);
    const country = IN_COUNTRY.exec(tail);
    const inCountry = country !== null && placeKinds(country[1] ?? "").length > 0;
    const rest = inCountry ? tail.slice(country[0].length) : tail;
    let tense: HomeClaim["tense"];
    if (moved) tense = "moved";
    else if (before !== upToVerb || /\bused\s+to\s*$/i.test(before)) tense = "left";
    else if (/\b(?:was|were)\s*$/i.test(before)) tense = "past";
    else if (/^(?:lived|resided)$/i.test(lives)) {
      tense =
        /\b(?:has|have|['’]s|['’]ve)\s*$/i.test(before) && /^\s*,?\s*(?:since|for)\b/i.test(tail)
          ? "lives"
          : "past";
    } else if (/\b(?:now|currently|presently)\s*$/i.test(before) || /^\s*,?\s*now\b/i.test(rest)) {
      tense = "now";
    } else tense = "lives";
    const isNews = tense === "moved" || tense === "now";
    const kindsFound: readonly PlaceKind[] =
      kinds.length > 0 ? kinds : inCountry || tense !== "moved" ? ["city"] : [];
    const left = himself?.groups?.["from"] ?? (moved ? LEFT_AFTER.exec(rest)?.[1] : undefined);
    const from = left ? foldPlace(readPlace(left).place) : null;
    const folded = foldPlace(place);
    const plain =
      settled &&
      (tense === "now"
        ? // "Grew up in Leeds and now lives in Berlin", but not "now lives in Berlin for college".
          !LIFE_STORY.test(rest)
        : // His mother may move at any time; that he moved with her is long ago.
          !(lifeStory || (withParents && parties.some(({ words }) => words.size === 0)))) &&
      !(isNews && TAKEN_BACK.test(`${tail} ${after()}`)) &&
      (himself !== null || how.trim() === "") &&
      // "Moved to Florence's" is into her flat.
      !/['’]s\.?$/u.test(run) &&
      // "now lives at Oak Avenue 3" may be a street of the same city.
      where === "in" &&
      (known || kinds.length === 0) &&
      [...tellingWords(lead, userNames)].every((word) => HOME_WORDS.has(word)) &&
      endsPlainly(rest, tense === "now" ? AFTER_NOW_LIVES : AFTER_MOVE);
    const elsewhere =
      plain && tense !== "now"
        ? placesIn(sentence).filter(
            (one) =>
              one !== folded &&
              one !== from &&
              // "Captain and Charlotte moved": a person here, though also a city.
              !parties.some(({ words }) => words.has(one)),
          )
        : [];
    claims.push({
      parties,
      tense,
      written: place,
      place: folded,
      kinds: kindsFound,
      from,
      plain,
      elsewhere,
      year,
    });
  }
  return claims;
}

function readChange(
  sentence: string,
  { after, reported }: Around,
  savedMs: number,
  userNames: ReadonlySet<string>,
): Change | null {
  if (!/\b(?:from|replaced)\b/i.test(sentence)) return null;
  const match = CHANGED_FROM_TO.exec(sentence) ?? REPLACED_WITH.exec(sentence);
  const { verb = "", what = "", old = "", now = "" } = match?.groups ?? {};
  const from = old.trim();
  const to = now.trim();
  if (!match || from.toLowerCase() === to.toLowerCase()) return null;
  const changed = tellingWords(what, userNames);
  // Moving from one place to another is a new home, which `readHomes` reads.
  const aboutPlaces = placeKinds(from).length > 0 || placeKinds(to).length > 0;
  if (/^(?:moved|relocated)$/i.test(verb) && changed.size === 0 && aboutPlaces) return null;
  const before = sentence.slice(0, match.index);
  const tail = sentence.slice(match.index + match[0].length);
  const parties = partiesBefore(before, userNames, { reported });
  const byUser = parties.length > 0 && parties.every((party) => party === THE_USER);
  // "switched browsers" tells what Chrome is; "switched the workstation" which thing it was on.
  const isSort =
    changed.size === 1 &&
    !TIME_WORDS.has(fold(from)) &&
    !/\b(?:the|an?|his|her|their|my|our|its|this|that)\b|['’]s\b/i.test(what);
  const endsHere = endsPlainly(tail, AFTER_CHANGE);
  const limits = endsHere ? new Set<string>() : tellingWords(tail, userNames);
  return {
    who: byUser ? new Set() : tellingWords(before, userNames),
    what: isSort ? new Set() : changed,
    sort: isSort ? changed : new Set(),
    byUser,
    from,
    to,
    limits,
    plain:
      !parties.some(maybeTheUser) &&
      !UNSETTLED.test(sentence) &&
      !TAKEN_BACK.test(`${tail} ${after()}`) &&
      (endsHere || limits.size > 0) &&
      !holdsPhrase(`${before} ${tail}`, from),
    year: latestYear(sentence, savedMs),
  };
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** True when `text` has `phrase` as whole words, in any case. */
export function holdsPhrase(text: string, phrase: string): boolean {
  // Asked for every pair of notes, so without building a pattern each time.
  const inside = text.toLowerCase();
  const wanted = phrase.toLowerCase();
  if (wanted === "") return false;
  for (let at = inside.indexOf(wanted); at >= 0; at = inside.indexOf(wanted, at + 1)) {
    const [before, after] = [inside.charAt(at - 1), inside.charAt(at + wanted.length)];
    if (!LETTER_OR_DIGIT.test(before) && !LETTER_OR_DIGIT.test(after)) return true;
  }
  return false;
}

export function readNote(memory: Memory, userNames: ReadonlySet<string>): NoteReading {
  const savedMs = Date.parse(memory.updatedAt);
  const basics = { folded: foldPlace(memory.text), lower: memory.text.toLowerCase(), savedMs };
  if (!mayState(memory.text)) return { ...basics, homes: [], change: null, besidesHomes: true };
  let homes: HomeClaim[] = [];
  let change: Change | null = null;
  let reported = false;
  const sentences = sentencesOf(memory.text);
  for (const [index, sentence] of sentences.entries()) {
    if (mayState(sentence)) {
      const around = { after: () => sentences.slice(index + 1).join(" "), reported };
      if (homes.length <= MAX_HOMES) {
        homes.push(...readHomes(sentence, around, savedMs, userNames));
      }
      change ??= readChange(sentence, around, savedMs, userNames);
    }
    reported ||= isReported(sentence, userNames);
  }
  if (homes.length > MAX_HOMES) {
    homes = homes.slice(0, MAX_HOMES).map((claim) => ({ ...claim, plain: false }));
    return { ...basics, homes, change, besidesHomes: true };
  }
  return { ...basics, homes, change, besidesHomes: saysMore(memory, homes, userNames) };
}

/** What is left of a note without the places, the people who live there and the words for it. */
function saysMore(
  memory: Memory,
  homes: readonly HomeClaim[],
  userNames: ReadonlySet<string>,
): boolean {
  if (memory.points.length > 0 || homes.length === 0) return true;
  let left = memory.text;
  for (const claim of homes) left = left.replace(claim.written, " ");
  left = left.replace(new RegExp(NAME, "gu"), (run) => {
    const { place, known } = readPlace(run);
    return known ? run.replace(place, " ") : run;
  });
  const people = new Set(
    homes.flatMap((claim) => claim.parties.flatMap((party) => [...party.words])),
  );
  return [...tellingWords(left, userNames)].some(
    (word) => !HOME_WORDS.has(word) && !people.has(word) && !people.has(withoutOwner(word)),
  );
}
