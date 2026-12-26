import { contentWords } from "../memoryProvenance.ts";
import {
  comparePeople,
  type NoteSubject,
  type Person,
  roleOf,
  rolesAround,
  type Sameness,
  subjectOf,
} from "./noteSubject.ts";
import { foldPlace, placeKinds } from "./placeNames.ts";
import { isActiveMemory, isHeldForReview, isUntrustedOrLocalOnlyMemory } from "./policy.ts";
import type { Memory } from "./schemas.ts";

/**
 * Which saved notes a newer note has overtaken: "Captain lives in Oslo" once "Captain moved to
 * Berlin" is saved, or "Captain uses VS Code" once he "switched from VS Code to Zed".
 *
 * Leaving a note out makes her forget it. So the newer note has to be one of the few plain
 * sentences below from its first word to its last, about the same person, and the older one may
 * say nothing else. Whatever does not fit keeps both notes, each with the day it was saved.
 * Nothing is deleted or rewritten here; this only decides how notes are shown.
 */

/** What to write beside a note that is shown although a newer one bears on it. */
export interface NoteAge {
  /** The day the note was last saved (YYYY-MM-DD). */
  saved: string;
  /**
   * What no longer holds, when a newer note plainly says so. "Home, it seems" when he "moved to"
   * a name that is in no list of places: it is read as one, and she can tell Weimar from Slack.
   */
  outdated?: "home" | "home, it seems" | "change";
}

export interface NoteSuccession {
  /** Overtaken notes, by id, with the id of the newer note: left out of answers about today. */
  replacedBy: ReadonlyMap<string, string>;
  /** Notes to show with their age, by id. Every replaced note has an entry too. */
  ages: ReadonlyMap<string, NoteAge>;
}

/** The words written after a note for its age. */
export function describeNoteAge(age: NoteAge): string {
  const since = {
    home: ", the home in it has changed since",
    "home, it seems": ", it seems the home in it has changed since",
    change: ", this has changed since",
  };
  return `(saved ${age.saved}${age.outdated ? since[age.outdated] : ""})`;
}

// Every pattern below is read against text with single spaces, and none of them may cost more than
// the length of the text asks for: no repeat holds another that fits the same words.
const NAME = String.raw`\p{Lu}[\p{L}\p{N}-]*`;
const PLACE = String.raw`(?:the\s)?${NAME}(?:\s(?:(?:de|del|la|le|am|of|upon)\s)?${NAME}){0,3}`;
const YEAR = String.raw`(?:19|20)\d\d`;
const MONTH =
  "(?:January|February|March|April|May|June|July|(?:August|(?:Septem|Octo|Novem|Decem)ber))";
const DATE = String.raw`(?:${YEAR}-\d\d-\d\d|(?:the\s)?\d{1,2}(?:st|nd|rd|th)?\s(?:of\s)?${MONTH}|${MONTH}\s\d{1,2}(?:st|nd|rd|th)?)(?:,?\s${YEAR})?`;
const WHEN =
  String.raw`on\s${DATE}|in\s(?:early\s|late\s|mid-)?${MONTH}(?:\s${YEAR})?|in\s${YEAR}|` +
  String.raw`in\s(?:the\s)?(?:spring|summer|autumn|fall|winter)(?:\sof\s${YEAR})?|` +
  String.raw`at\sthe\s(?:start|beginning|end)\sof\s(?:the\s(?:month|year)|${MONTH})|` +
  String.raw`(?:last|this)\s(?:week(?:end)?|month|spring|summer|autumn|fall|winter|\p{Lu}\p{Ll}+day)|` +
  String.raw`(?:yesterday|today)(?:\s(?:morning|afternoon|evening))?|now|recently|` +
  String.raw`(?:an?|two|three|four|five|six|\d+)\s(?:days?|weeks?|months?)\sago`;
const HIS = "(?:his|her|their|my|our)";
const FAMILY =
  "(?:wife|husband|partner|girlfriend|boyfriend|family|kids?|children|sons?|daughters?|cats?|dogs?)";
/** What may follow the news without taking any of it back. No text fits it in two ways. */
const PLAIN_TAIL = new RegExp(
  String.raw`^(?:(?:\s?,)?\s?(?:${WHEN}|permanently|for\sgood|` +
    String.raw`with\s(?:${HIS}\s${FAMILY}(?:,?\s${NAME})?|${NAME})(?:,?\sand\s${HIS}\s(?:\p{Ll}+\s)?${FAMILY})?|` +
    String.raw`for\s(?:work|(?:an?|the|${HIS})\s(?:new\s)?(?:job|position))(?:\s(?:at|with)\s${NAME})?)(?![\p{L}\p{N}-]))*` +
    String.raw`(?:(?:\s?,)?\s?(?:because|while\s${NAME}|to\sbe\s(?:closer|nearer)|who\sworks|` +
    String.raw`and\s(?:now\s|currently\s|already\s)?(?:works|lives|loves|likes|enjoys|is\s(?:happy|settling)))\b[^.!?]*)?[\s.!]*$`,
  "u",
);
/** Words that take it back, or put it into another time or a story. */
const DOUBT =
  /\b(?:but|not|no|never|\w+n['’]t|back|again|aber|nicht|wieder|zurück|return\w*|left(?!\s(?:his|her|their|my)\sjob)|cancel\w*|called\soff|mind|go\shome|unfortunately|father|mother|parents|gap|summer\sjob|war|army|school|stud(?:y|i)\w*|games?|novel|story|film|dream\w*|plan\w*|until|only|temporar\w*|moved|switched)\b/i;
const isPlainTail = (tail: string): boolean =>
  /^[\s.!]*$/.test(tail) || (PLAIN_TAIL.test(tail) && !DOUBT.test(tail));
const ONLY_FOR_NOW = /\b(?:because|while|for)\b/;
/** "O2", "iPadOS" and "TickTick" are written as no place is. */
const NO_PLACE = /\d|\p{Ll}\p{Lu}/u;
/** "The standup moved to Friday." */
const A_TIME = new RegExp(String.raw`^(?:${MONTH}|\p{Lu}\p{Ll}+day)\b`, "u");
const TALKS_OF_THE_NEWS = /^(?:It|That|This|The\s(?:move|switch|change))\b/u;

/**
 * Looks for a long pattern only where `word` is found. The patterns here take longer to build
 * than all other work of a turn, and the first of a day would wait for them.
 */
const readWith = (pattern: RegExp, word: RegExp, text: string): RegExpExecArray | null =>
  word.test(text) ? pattern.exec(text) : null;
/** Works something out when it is first asked for. */
function lazily<T>(work: () => T): () => T {
  let kept: { value: T } | undefined;
  return () => (kept ??= { value: work() }).value;
}

const AUX = String.raw`(?:['’](?:s|ve)|\s(?:has|have)|\s(?:was|were)|\s(?:is|are))?(?:\s(?:just|recently|finally|now|already|since)){0,3}`;
/** "To a new flat in", which says no more than the place after it. */
const A_FLAT_IN = String.raw`(?:(?:an?|the|${HIS})\s[\p{Ll}\s]{0,40}?(?:flat|apartment|house)\sin\s)?`;
const MOVED = new RegExp(
  String.raw`^(?<head>.*?)${AUX}\s(?:moved|relocated|shifted)(?:\s(?:back|house))?\s(?:from\s(?<start>${PLACE})(?:,\s?${PLACE})?\s)?(?:in)?to\s${A_FLAT_IN}(?<place>${PLACE})(?<said>.*)$`,
  "u",
);
const LIVES = new RegExp(
  String.raw`^(?<head>.*?)(?:\s(?:is|are|am))?(?:\s(?:now|currently))?\s(?:lives?|living|based|resides?)(?:\s(?:now|currently))?\sin\s${A_FLAT_IN}(?:\p{Ll}+\s)?(?<place>${PLACE})(?<said>.*)$`,
  "u",
);
/** What may stand between the new place and the rest: its country, and where he came from. */
const COUNTRY = new RegExp(
  String.raw`^\s?(?:,\s?${PLACE}|\((?!from\b)${PLACE}\))(?!\s(?:stay|and))`,
  "u",
);
const FROM = new RegExp(String.raw`^\s?\(?from\s(${PLACE})\)?`, "u");
const SINCE = new RegExp(String.raw`\bsince\s(?:${MONTH}\s)?${YEAR}`, "i");
const ARTICLE = new RegExp(
  String.raw`^(?:an?|the|${HIS}|ein(?:e[mnrs]?)?|de[mnr]|die|das|(?:sein|ihr)(?:e[mnrs]?)?)\s`,
  "i",
);
const TOKEN = String.raw`[\p{L}\p{N}](?:[^\s,;:!?()"]*[^\s,;:!?()".'’])?`;
const VALUE = String.raw`(?:(?:an?|the|${HIS})\s)?${TOKEN}(?:\s[\p{Lu}\p{N}](?:[^\s,;:!?()"]*[^\s,;:!?()".'’])?)*`;
const CHANGED = new RegExp(
  String.raw`^(.*?)${AUX}(?:\sbeen)?\s(?:switched|changed|moved|went|gone|migrated|upgraded|transferred|converted)(\s[^,.;:]{1,40}?)?\sfrom\s(.{1,60}?)\sto\s(${VALUE})(.*)$`,
  "u",
);
/** "Captain ist von Vodafone zu O2 gewechselt", "Captain wechselte von Vodafone zu O2". */
const GEWECHSELT = new RegExp(
  String.raw`^(.*?)(?:\s(?:ist|sind|bin|hat|haben|habe)|\swechselte[n]?)(\s(?:mit\s)?(?:de[mnr]|die|das|sein\p{Ll}*|ihr\p{Ll}*)\s[^,.;:]{1,40}?)?` +
    String.raw`\svon\s(.{1,60}?)\s(?:zu[mr]?|auf|nach)\s((?:ein\p{Ll}*\s)?${TOKEN}(?:\s[\p{Lu}\p{N}][^\s,;:!?()".]*)*)(?:\s(?:gewechselt|umgestiegen|umgestellt|gezogen|umgezogen))?(.*)$`,
  "u",
);
const REPLACED = new RegExp(
  String.raw`^(.*?)${AUX}()\sreplaced\s(.{1,60}?)\swith\s(${VALUE})(.*)$`,
  "u",
);
/** Where or for what a change holds: "at work", "on his laptop". */
const SCOPE = /^\s(?:at|on|for)\s(?:(?:his|her|their|my|the)\s)?\p{Ll}+(?!\s(?:at|with)\b)/u;
/** What one does with something that another may take the place of; not "likes" or "knows". */
const USES =
  String.raw`uses?|using|runs?|running|drives?|driving|owns?|plays?|drinks?|drinking|takes?|prefers?|` +
  String.raw`works?\s+(?:at|for)|working\s+(?:at|for)|goes\s+to|banks?\s+with|insured\s+(?:with|by)|` +
  String.raw`(?:be)?nutzt|verwendet|fährt|trinkt|nimmt|arbeitet\s+(?:bei|für)|wohnt\s+in|lebt\s+in`;
const HAS_IT = new RegExp(
  String.raw`\b(?:${USES}|(?:is\s+)?(?:employed\s+)?(?:at|by|with|on)(?=\s*$))\b`,
  "i",
);
/** The words before and after a thing when that is what the note is about, whatever else it says. */
const BEFORE_IT = new RegExp(
  String.raw`(?:\b(?:${USES})|['’]s\s[^,.;:]{1,60}\sis(?:\s+(?:at|with))?)\s+(?:${ARTICLE.source.slice(1)})?$`,
  "i",
);
const AFTER_IT =
  /^(?:[\s.!]*$|[,;.]|\s+(?:and|as|at|because|by|during|every|for|in|on|since|through|to|when|while|with|bei|fürs?|im|in|mit|seit|und)\b)/i;

const LEAD_IN = new RegExp(
  String.raw`^(?:(?:(?:good\s|big\s)?news|update|note|captain):\s?|(?:${WHEN}|because\sof\s[^,:"]{1,40}|to\sbe\scloser\sto\s[^,:"]{1,40}|after\s\p{L}+\s(?:years|months)\sin\s${PLACE}),\s?)+`,
  "u",
);
/** Another one's words, or a clause about somebody else. */
const NOT_SAID_PLAINLY = /\b(?:who|that|which|when|where|while|if|says?|said|told|he|she|they)\b/i;

interface Doer {
  subject: NoteSubject;
  /** The words that name him, her or it. */
  text: string;
}

/**
 * Whom the words before "moved" or "switched" name, or null when that is not plain. A thing
 * ("The NAS was migrated") names nobody and has its words only.
 */
function whoDidIt(head: string, names: ReadonlySet<string>): Doer | null {
  const lead = !/[:,]/.test(head)
    ? ""
    : (LEAD_IN.exec(head.charAt(0).toLowerCase() + head.slice(1))?.[0] ?? "");
  const text = head
    .slice(lead.length)
    .replace(/\s?\((?:and\s)?\p{Lu}\p{L}+\)|,\s?\d+\syears\sold,/gu, "")
    .trim();
  if (/[:"“”?]/.test(text)) return null;
  const whole = subjectOf(text, names);
  if (whole.people.length > 0 && whole.rest.length === 0) return { subject: whole, text };
  if (NOT_SAID_PLAINLY.test(text)) return null;
  // "Captain sold the flat and moved", but not "Captain was born in Leeds and moved"
  if (/\sand$/.test(text)) {
    if (!/^(?:sold|quit|left|got|packed|gave)$/.test(whole.rest[0] ?? "")) return null;
    const named = whole.people.flatMap(({ role, name, of }) => [role, name, of]).join(" ");
    return named === "" || whole.thing !== "" ? null : { subject: whole, text: named };
  }
  // "Mia sold the flat and Captain moved"
  const last = /^.*(?:\band|\bbut|\bso)\s+(.+)$/su.exec(text)?.[1];
  const subject = last === undefined ? whole : subjectOf(last, names);
  if (last === undefined && whole.people.length === 0) return { subject, text };
  if (subject.people.length === 0) return null;
  return subject.rest.length === 0 || subject.thing !== "" ? { subject, text: last ?? text } : null;
}

/** The home a note tells of. */
interface Home {
  /** The whole note, folded like a place, and its words. */
  folded: () => string;
  words: () => ReadonlySet<string>;
  /** Null when it is not plain whose home it is. */
  subject: NoteSubject | null;
  place: string;
  isRegion: boolean;
  /** What else an older note says, as words. */
  besides: () => ReadonlySet<string>;
  /** For a newer note: that the home is new, and that nothing leaves this open. */
  news: () => "plain" | "open" | "none";
  /** False when only the words "moved to" tell that it is a place. */
  isKnown: boolean;
  from: string;
}

interface Change {
  /** Finds what he changed from, with its version, and what he changed to. */
  from: RegExp;
  to: RegExp;
  /** The first word of what he changed from. */
  word: string;
  people: readonly Person[];
  /** Whom and what it is about, and where it holds: an older note has to say just that. */
  about: ReadonlySet<string>;
  /** "Banks" in "switched banks", which the older note need not say. */
  sort: ReadonlySet<string>;
  isPlain: () => boolean;
}

/** What is read from a note, kept with all it was read from: a note changes in place. */
interface Reading {
  text: string;
  names: string;
  home: Home | null;
  change: Change | null;
  /** All its words, once they were needed. */
  words?: ReadonlySet<string>;
  /** The latest year named. What happened before another note was saved is no news to it. */
  year: number;
}

const SAYS_NEWS =
  /\b(?:moved|relocated|shifted|switched|changed|migrated|upgraded|replaced|transferred|converted|(?:went|gone)\s+from|liv(?:es?|ing)|based|resides?|gewechselt|wechselten?|umgestiegen|umgestellt|(?:um)?gezogen)\b/i;
const TELLS_OF_HOME = /moved|relocated|shifted|liv|based|resid/;
const CHANGED_FROM = /\s(?:from|replaced|von)\s/;
const LONGEST_READ = 400;

const sentencesOf = (text: string): string[] =>
  text
    .slice(0, LONGEST_READ)
    .replace(/[^\S\r\n]+/g, " ")
    .replace(/\b(St|Dr|Mrs?)\.\s/g, "$1 ")
    .split(/(?<=[.!?])\s+|[\r\n]+/)
    .filter((sentence) => sentence !== "");

/** The words that tell whom or what a text is about, with "mum" and "mother" as one. */
function wordsOf(text: string, names: ReadonlySet<string>): Set<string> {
  const said = text
    .replace(/^\s*Owner\b/, "")
    .toLowerCase()
    .replace(/[\p{L}-]+/gu, (word) => roleOf(word) ?? word);
  const words = contentWords(said, ["captain", "user", ...names]);
  return new Set([...words].filter((word) => !word.startsWith("_")));
}
const namesOf = ({ people, thing }: NoteSubject): string =>
  [...people.flatMap(({ role, name, of }) => [role, name, of]), thing].join(" ");
const isIn = (words: ReadonlySet<string>) => (word: string) => words.has(word);
const isKnown = (place: string): boolean => placeKinds(place).length > 0;

function readHome(
  sentence: string,
  names: ReadonlySet<string>,
): Omit<Home, "folded" | "words"> | null {
  const moved = readWith(MOVED, /moved|relocated|shifted/, sentence);
  const found = moved ?? readWith(LIVES, /liv|based|resid/, sentence);
  const { head = "", place, said = "", start = "" } = found?.groups ?? {};
  if (place === undefined || A_TIME.test(place)) return null;
  const country = readWith(COUNTRY, /^\s?[,(]/, said)?.[0] ?? "";
  const later = readWith(FROM, /^\s?\(?from\s/, said.slice(country.length));
  const tail = said.slice(country.length + (later?.[0].length ?? 0));
  const from = foldPlace(start || (later?.[1] ?? ""));
  const doer = whoDidIt(head, names);
  // "Moved to Slack": a name that is not known to be a place has to be told as one.
  const isPlace = isKnown(place) || isKnown(from) || country !== "" || moved === null;
  const isNews = moved !== null || /\b(?:now|currently)\b/.test(sentence);
  const isPlain = (): boolean =>
    doer !== null &&
    (isPlace || !NO_PLACE.test(place)) &&
    // "Now lives in Berlin while his flat is renovated"
    (moved !== null || !ONLY_FOR_NOW.test(tail)) &&
    isPlainTail(tail);
  return {
    subject: doer?.subject ?? null,
    place: foldPlace(place),
    isRegion: placeKinds(place)[0] === "region",
    // An older note that he moved says more than where he lives.
    besides: () => {
      const own = doer ? wordsOf(namesOf(doer.subject), names) : new Set<string>();
      const words = [...wordsOf(`${head} ${tail.replace(SINCE, "")}`, names)];
      return new Set([...words.filter((word) => !own.has(word)), ...(moved ? ["moved"] : [])]);
    },
    news: lazily(() => (!isNews ? "none" : isPlain() ? "plain" : "open")),
    isKnown: isPlace,
    from,
  };
}

/** Finds a value as it stands, or with a version after it: "Ubuntu" in "runs Ubuntu 22.04". */
function finderOf(value: string): RegExp {
  const bare = value.replace(ARTICLE, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\p{L}\p{N}])${bare}(?:\s+v?\d[\d.]*)?(?![\p{L}\p{N}])`, "iu");
}

function readChange(sentence: string, names: ReadonlySet<string>): Change | null {
  const found =
    readWith(CHANGED, /\sfrom\s/, sentence) ??
    readWith(REPLACED, /\sreplaced\s/, sentence) ??
    readWith(GEWECHSELT, /\svon\s/, sentence);
  if (!found) return null;
  const [, head = "", object = "", from = "", to = "", rest = ""] = found;
  const doer = whoDidIt(head, names);
  if (!doer) return null;
  // "From oat milk to soy milk": the last word belongs to what he changed to.
  const sort = from.slice(from.lastIndexOf(" "));
  const said = rest.startsWith(sort) ? rest.slice(sort.length) : rest;
  const scope = SCOPE.exec(said)?.[0] ?? "";
  const tail = said.slice(scope.length);
  const isSort = /^\s+\p{Ll}+$/u.test(object);
  return {
    from: finderOf(from),
    word: from.replace(ARTICLE, "").toLowerCase().match(LETTERS)?.[0] ?? "",
    people: doer.subject.people,
    to: finderOf(to),
    about: wordsOf(`${doer.text} ${isSort ? "" : object} ${scope}`, names),
    sort: wordsOf(isSort ? object : "", names),
    isPlain: lazily(() => isPlainTail(tail)),
  };
}

const readings = new WeakMap<Memory, Reading>();

/** Reads a note. Every turn asks about the same notes, so what was read is kept. */
function readingOf(memory: Memory, names: ReadonlySet<string>, namesKey: string): Reading {
  const { text } = memory;
  const kept = readings.get(memory);
  if (kept?.text === text && kept.names === namesKey) return kept;
  const reading: Reading = { text, names: namesKey, home: null, change: null, year: Infinity };
  readings.set(memory, reading);
  if (!SAYS_NEWS.test(text)) return reading;
  const sentences = sentencesOf(text);
  for (const [index, sentence] of sentences.entries()) {
    const home = readHome(sentence, names);
    const change = readChange(sentence, names);
    if (!home && !change) continue;
    const others = sentences.filter((_, at) => at !== index);
    const isOpen =
      others.slice(0, index).some((other) => /\b(?:says?|said|wr[io]tes?|told)\b/.test(other)) ||
      others.slice(index).some((other) => DOUBT.test(other) || TALKS_OF_THE_NEWS.test(other));
    if (home) {
      const { besides, news } = home;
      reading.home = {
        ...home,
        besides: lazily(() => new Set([...besides(), ...wordsOf(others.join(" "), names)])),
        news: isOpen ? () => (news() === "plain" ? "open" : news()) : news,
        folded: lazily(() => foldPlace(text)),
        words: lazily(() => wordsOf(text, names)),
      };
    }
    if (change) reading.change = isOpen ? { ...change, isPlain: () => false } : change;
    break;
  }
  const years = text.match(/\b(?:19|20)\d\d\b/g);
  if (years) reading.year = Math.max(...years.map(Number));
  return reading;
}

const TELLS_HIS_NAME =
  /^(?:Captain|(?:The )?[Uu]ser|(?:The )?[Oo]wner|I|My)(?:['’]s)?\s+(?:(?:real|first|full|given)\s+)?(?:name\s+is|is\s+(?:called|named)|am\s+called|goes\s+by)\s+(\p{Lu}[\p{L}'’-]+)/u;

/** Every word the user goes by: how he is addressed, and a name saved in a note, in lower case. */
export function namesOfUser(
  memories: readonly Memory[],
  userAddress: string | undefined,
): Set<string> {
  const told = memories.map((memory) =>
    memory.subject === "owner" && /^(?:first_|full_|nick)?name$/.test(memory.field ?? "")
      ? memory.value
      : TELLS_HIS_NAME.exec(memory.text)?.[1],
  );
  const words =
    [userAddress, ...told]
      .join(" ")
      .toLowerCase()
      .match(/[\p{L}\p{N}-]+/gu) ?? [];
  // Addressed as "Boss" or "Dad", he may still have a boss and a father.
  const isName = (word: string): boolean =>
    word.length > 1 && !roleOf(word) && !/^(?:the|my|mr|mrs|ms|dr)$/.test(word);
  return new Set(words.filter(isName));
}

type Verdict = "none" | "unsure" | "it seems" | "outdated" | "replaced";
const WEIGHT: Record<Verdict, number> = {
  none: 0,
  unsure: 1,
  "it seems": 2,
  outdated: 3,
  replaced: 4,
};

/** Whether the older note is about the people of the newer one, or some of them. */
function comparePeopleOf(older: NoteSubject | null, newer: NoteSubject | null): Sameness {
  if (!older || !newer) return "unsure";
  if (older.thing !== newer.thing) return "different";
  const found = older.people.map((one) => {
    const compared = newer.people.map((other) => comparePeople(one, other));
    if (compared.includes("same")) return "same";
    return compared.every((sameness) => sameness === "different") ? "different" : "unsure";
  });
  if (found.every((sameness) => sameness === "same")) return "same";
  return found.every((sameness) => sameness === "different") ? "different" : "unsure";
}

function judgeHome(home: Home, news: Home): Verdict {
  if (home.folded().includes(news.place)) return "none";
  const who = comparePeopleOf(home.subject, news.subject);
  if (who === "different") return "none";
  const isFromThere = news.from === home.place;
  // A country said after a city may be the same home seen from further away.
  const isWider = news.isRegion && !home.isRegion;
  if (who === "unsure" || news.news() !== "plain") return "unsure";
  if (!isFromThere && (news.from !== "" || isWider)) return "unsure";
  if (!news.isKnown) return "it seems";
  return [...home.besides()].every(isIn(news.words())) ? "replaced" : "outdated";
}

/** Whether an older note tells what these people have or use, with `found` as the thing. */
function isAboutThat(
  text: string,
  found: RegExpExecArray,
  change: Change,
  names: ReadonlySet<string>,
): boolean {
  const before = text.slice(0, found.index);
  if (!BEFORE_IT.test(before) || !AFTER_IT.test(text.slice(before.length + found[0].length)))
    return false;
  const { people } = subjectOf(text, names);
  if (/\bfavou?rite\b/i.test(before)) return false;
  return change.people.length === 0
    ? change.about.size > 0
    : change.people.every((one) => people.some((other) => comparePeople(one, other) === "same"));
}

/** `wordsWithout` gives the words of the older note without what is changed. */
function judgeChange(
  older: Memory,
  change: Change,
  names: ReadonlySet<string>,
  wordsWithout: (rest: string) => ReadonlySet<string>,
): Verdict {
  const found = change.from.exec(older.text);
  if (!found || change.to.test(older.text)) return "none";
  const said = wordsWithout(older.text.replace(change.from, " "));
  if (![...change.about].every(isIn(said))) return "none";
  if (!change.isPlain()) return "unsure";
  if ([...said].every((word) => change.about.has(word) || change.sort.has(word))) return "replaced";
  // "Captain works for Deloitte in Frankfurt" is over too, and says more than for whom.
  return isAboutThat(older.text, found, change, names) ? "outdated" : "unsure";
}

/** Topics and skills are titles, and an owner rule is his word: neither is ever overtaken. */
function takesPart(memory: Memory): boolean {
  const kind: string = memory.kind;
  return kind !== "topic" && kind !== "skill" && kind !== "owner_rule";
}

/** A guess waiting for him, or a note from outside, must not hide what he said. */
const mayOvertake = (memory: Memory): boolean =>
  isActiveMemory(memory) &&
  memory.quarantined !== true &&
  !isHeldForReview(memory) &&
  !isUntrustedOrLocalOnlyMemory({ ...memory, quarantined: false });

interface Note {
  memory: Memory;
  reading: Reading;
  savedMs: number;
  /** Its place in the store: the later one of two notes saved in the same instant is newer. */
  order: number;
}
const isNewer = (one: Note, other: Note): boolean =>
  one.savedMs === other.savedMs ? one.order > other.order : one.savedMs > other.savedMs;

/** A note is compared with this many of the newest that can bear on it, at most. */
const NOTES_COMPARED = 100;
const LETTERS = /[\p{L}\p{N}]+/gu;

/**
 * Under what the news of a home is kept, so that an older note is held only against news of
 * those it may be about. Two names tell two people apart; a name and a role do not.
 */
function* keysOfNews({ subject }: Home): Iterable<string> {
  if (!subject) yield "someone";
  for (const { him, role, name } of subject?.people ?? []) {
    if (him) yield "him";
    if (name !== "") yield `named ${name}`;
    // "Mia" may be his wife.
    if (!him && role === "") yield "a name";
    if (!him && name === "") yield "a role";
    for (const like of role === "" ? [] : rolesAround(role)) {
      yield name === "" ? `the ${like}` : `a ${like}`;
    }
  }
}

/** Under what the news that may bear on an older note's home is found. */
function* keysOfOlder({ subject }: Home): Iterable<string> {
  yield "someone";
  if (!subject) yield* ["a name", "a role"];
  for (const { him, role, name } of subject?.people ?? []) {
    if (him) yield "him";
    if (name !== "") yield `named ${name}`;
    if (!him && role === "") yield "a role";
    if (!him && name === "") yield* ["a name", `a ${role}`];
    if (role !== "") yield `the ${role}`;
  }
}

const wordsIn = (text: string): readonly string[] => text.toLowerCase().match(LETTERS) ?? [];

/**
 * Tells without reading a note whether it can bear on one of the few that are shown: it has to be
 * newer than the oldest of them, and tell of a home when one of them does, or of a change from
 * something one of them names.
 */
function bearingOn(shown: readonly Note[]): (memory: Memory) => boolean {
  const oldest = Math.min(...shown.map(({ savedMs }) => savedMs));
  const tellOfHome = shown.some(({ reading }) => reading.home !== null);
  const words = new Set(shown.flatMap(({ memory }) => wordsIn(memory.text)));
  return ({ text, updatedAt }) => {
    if (Date.parse(updatedAt) < oldest) return false;
    if (tellOfHome && TELLS_OF_HOME.test(text)) return true;
    // The word after "from", or the next when an article stands between.
    return text
      .split(CHANGED_FROM)
      .slice(1)
      .some((from) => wordsIn(from.slice(0, 200)).slice(0, 2).some(isIn(words)));
  };
}

/**
 * Reads what newer notes in `sources` do to the notes in `shown`. `order` breaks the tie
 * between notes saved in the same instant. With `isPastOnly`, only what was replaced is told:
 * a question about the past needs no more.
 */
export function noteSuccession(
  shown: readonly Memory[],
  sources: readonly Memory[],
  order: ReadonlyMap<string, number>,
  userAddress?: string,
  isPastOnly = false,
): NoteSuccession {
  const replacedBy = new Map<string, string>();
  const ages = new Map<string, NoteAge>();
  const names = namesOfUser(sources, userAddress);
  const namesKey = [...names].join(" ");
  const noteOf = (memory: Memory): Note => ({
    memory,
    reading: readingOf(memory, names, namesKey),
    savedMs: Date.parse(memory.updatedAt),
    order: order.get(memory.id) ?? 0,
  });
  const isNews = (memory: Memory): boolean => takesPart(memory) && SAYS_NEWS.test(memory.text);
  const mayBearOnShown =
    shown === sources ? () => true : bearingOn(shown.filter(takesPart).map(noteOf));
  const newest = sources
    .filter((memory) => isNews(memory) && mayBearOnShown(memory) && mayOvertake(memory))
    .map(noteOf)
    .filter(({ reading: { home, change } }) =>
      isPastOnly ? home?.news() === "plain" || change?.isPlain() : home !== null || change !== null,
    )
    .sort((a, b) => (isNewer(a, b) ? -1 : 1));
  if (newest.length === 0) return { replacedBy, ages };
  const homesOf = new Map<string, Note[]>();
  /** By the first word of what was changed from, then by the last of whom or what it is about. */
  const changesFrom = new Map<string, Map<string, Note[]>>();
  const keep = (map: Map<string, Note[]>, key: string, note: Note): void => {
    const notes = map.get(key);
    if (!notes) map.set(key, [note]);
    else if (notes.length < NOTES_COMPARED && notes.at(-1) !== note) notes.push(note);
  };
  for (const note of newest) {
    const { home, change } = note.reading;
    for (const key of home ? keysOfNews(home) : []) keep(homesOf, key, note);
    if (!change || change.word === "") continue;
    const changes = changesFrom.get(change.word) ?? new Map<string, Note[]>();
    changesFrom.set(change.word, changes);
    keep(changes, [...change.about].at(-1) ?? "", note);
  }
  const changedWords = new RegExp([...changesFrom.keys()].join("|"));
  const shownIds = new Set(shown.map((memory) => memory.id));
  const savedOn = (memory: Memory): string => memory.updatedAt.slice(0, 10);

  for (const older of shown) {
    if (!takesPart(older)) continue;
    const lower = older.text.toLowerCase();
    const mayHaveChanged = changesFrom.size > 0 && changedWords.test(lower);
    // Most notes of a large store end here, before anything is read.
    if (!mayHaveChanged && !SAYS_NEWS.test(older.text)) continue;
    const reading = readingOf(older, names, namesKey);
    const { home } = reading;
    const mayBear = new Set(
      home ? [...keysOfOlder(home)].flatMap((key) => homesOf.get(key) ?? []) : [],
    );
    for (const word of new Set(mayHaveChanged ? lower.match(LETTERS) : [])) {
      const changes = changesFrom.get(word);
      if (!changes) continue;
      reading.words ??= wordsOf(older.text, names);
      for (const about of ["", ...reading.words]) {
        for (const newer of changes.get(about) ?? []) mayBear.add(newer);
      }
    }
    if (mayBear.size === 0) continue;
    const note = noteOf(older);
    const known = new Map<string, ReadonlySet<string>>();
    const wordsWithout = (rest: string): ReadonlySet<string> => {
      const words = known.get(rest) ?? wordsOf(rest.replace(HAS_IT, " "), names);
      known.set(rest, words);
      return words;
    };
    let worst: Verdict = "none";
    for (const newer of mayBear) {
      if (
        newer.memory.id === older.id ||
        // "Captain" in another family member's notes is another person.
        newer.memory.namespace !== older.namespace ||
        newer.memory.householdMemberId !== older.householdMemberId ||
        !isNewer(newer, note)
      ) {
        continue;
      }
      const { reading } = newer;
      const byHome = home && reading.home ? judgeHome(home, reading.home) : "none";
      const byChange = reading.change
        ? judgeChange(older, reading.change, names, wordsWithout)
        : "none";
      let verdict = WEIGHT[byHome] >= WEIGHT[byChange] ? byHome : byChange;
      const outdated =
        verdict === "it seems" ? "home, it seems" : verdict === byHome ? "home" : "change";
      if (WEIGHT[verdict] > 1 && reading.year < new Date(note.savedMs).getUTCFullYear())
        verdict = "unsure";
      if (verdict === "replaced" && (older.pinned === true || older.points.length > 0))
        verdict = "outdated";
      if (verdict === "unsure" && shownIds.has(newer.memory.id) && !ages.has(newer.memory.id)) {
        ages.set(newer.memory.id, { saved: savedOn(newer.memory) });
      }
      if (WEIGHT[verdict] <= WEIGHT[worst]) continue;
      worst = verdict;
      ages.set(older.id, { saved: savedOn(older), ...(verdict === "unsure" ? {} : { outdated }) });
      if (verdict !== "replaced") continue;
      replacedBy.set(older.id, newer.memory.id);
      break;
    }
  }
  return { replacedBy, ages };
}
