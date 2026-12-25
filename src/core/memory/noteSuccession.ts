import { contentWords } from "../memoryProvenance.ts";
import {
  comparePeople,
  type NoteSubject,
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
  /** What no longer holds, when a newer note plainly says so. */
  outdated?: "home" | "change";
}

export interface NoteSuccession {
  /** Overtaken notes, by id, with the id of the newer note: left out of answers about today. */
  replacedBy: ReadonlyMap<string, string>;
  /** Notes to show with their age, by id. Every replaced note has an entry too. */
  ages: ReadonlyMap<string, NoteAge>;
}

/** The words written after a note for its age. */
export function describeNoteAge(age: NoteAge): string {
  const since =
    age.outdated === "home"
      ? ", the home in it has changed since"
      : age.outdated === "change"
        ? ", this has changed since"
        : "";
  return `(saved ${age.saved}${since})`;
}

const NAME = String.raw`\p{Lu}[\p{L}\p{N}-]*`;
const PLACE = String.raw`(?:the\s+)?${NAME}(?:\s+(?:(?:de|del|la|le|am|of|upon)\s+)?${NAME}){0,3}`;
const YEAR = String.raw`(?:19|20)\d\d`;
const MONTH =
  "(?:January|February|March|April|May|June|July|(?:August|(?:Septem|Octo|Novem|Decem)ber))";
const DATE = String.raw`(?:${YEAR}-\d\d-\d\d|(?:the\s+)?\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}|${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?)(?:,?\s+${YEAR})?`;
const WHEN =
  String.raw`on\s+${DATE}|in\s+(?:early\s+|late\s+|mid-)?${MONTH}(?:\s+${YEAR})?|in\s+${YEAR}|` +
  String.raw`in\s+(?:the\s+)?(?:spring|summer|autumn|fall|winter)(?:\s+of\s+${YEAR})?|` +
  String.raw`at\s+the\s+(?:start|beginning|end)\s+of\s+(?:the\s+(?:month|year)|${MONTH})|` +
  String.raw`(?:last|this)\s+(?:week(?:end)?|month|spring|summer|autumn|fall|winter|\p{Lu}\p{Ll}+day)|` +
  String.raw`(?:yesterday|today)(?:\s+(?:morning|afternoon|evening))?|now|recently|` +
  String.raw`(?:an?|two|three|four|five|six|\d+)\s+(?:days?|weeks?|months?)\s+ago`;
const HIS = "(?:his|her|their|my|our)";
const FAMILY =
  "(?:wife|husband|partner|girlfriend|boyfriend|family|kids?|children|sons?|daughters?|cats?|dogs?)";
/** What may follow the news without taking any of it back. */
const PLAIN_TAIL = new RegExp(
  String.raw`^(?:\s*,?\s*(?:${WHEN}|permanently|for\s+good|` +
    String.raw`with\s+(?:${HIS}\s+${FAMILY}(?:,?\s+${NAME}\b,?)?|${NAME})(?:\s+and\s+${HIS}\s+(?:\p{Ll}+\s+)?${FAMILY})?|` +
    String.raw`for\s+(?:work|(?:an?|the|${HIS})\s+(?:new\s+)?(?:job|position))(?:\s+(?:at|with)\s+${NAME})?))*` +
    String.raw`(?:\s*,?\s*(?:because|while\s+${NAME}|to\s+be\s+(?:closer|nearer)|who\s+works|` +
    String.raw`and\s+(?:now\s+|currently\s+|already\s+)?(?:works|lives|loves|likes|enjoys|is\s+(?:happy|settling)))\b[^.!?]*)?[\s.!]*$`,
  "u",
);
/** Words that take it back, or put it into another time or a story. */
const DOUBT =
  /\b(?:but|not|no|never|\w+n['’]t|back|again|return\w*|left(?!\s+(?:his|her|their|my)\s+job)|cancel\w*|called\s+off|mind|go\s+home|unfortunately|father|mother|parents|gap|summer\s+job|war|army|school|stud(?:y|i)\w*|games?|novel|story|film|dream\w*|plan\w*|until|only|temporar\w*|moved|switched)\b/i;
/** The long pattern costs more to build than all other work of a turn: most notes end here. */
const isPlainTail = (tail: string): boolean =>
  /^[\s.!]*$/.test(tail) || (PLAIN_TAIL.test(tail) && !DOUBT.test(tail));
const ONLY_FOR_NOW = /\b(?:because|while|for)\b/;
/** "The standup moved to Friday." */
const A_TIME = new RegExp(String.raw`^(?:${MONTH}|\p{Lu}\p{Ll}+day)\b`, "u");
const TALKS_OF_THE_NEWS = /^(?:It|That|This|The\s+(?:move|switch|change))\b/u;

const AUX = String.raw`(?:['’](?:s|ve)|\s+(?:has|have)|\s+(?:was|were)|\s+(?:is|are))?(?:\s+(?:just|recently|finally|now|already|since))*`;
/** "To a new flat in", which says no more than the place after it. */
const A_FLAT_IN = String.raw`(?:(?:an?|the|${HIS})\s+[\p{Ll}\s]*?(?:flat|apartment|house)\s+in\s+)?`;
const MOVED = new RegExp(
  String.raw`^(?<head>.*?)${AUX}\s+(?:moved|relocated)(?:\s+(?:back|house))?\s+(?:from\s+(?<start>${PLACE})(?:,\s*${PLACE})?\s+)?(?:in)?to\s+${A_FLAT_IN}(?<place>${PLACE})(?<said>.*)$`,
  "u",
);
const LIVES = new RegExp(
  String.raw`^(?<head>.*?)(?:\s+(?:is|are|am))?(?:\s+(?:now|currently))?\s+(?:lives?|living|based|resides?)(?:\s+(?:now|currently))?\s+in\s+${A_FLAT_IN}(?:\p{Ll}+\s+)?(?<place>${PLACE})(?<said>.*)$`,
  "u",
);
/** What may stand between the new place and the rest: its country, and where he came from. */
const COUNTRY = new RegExp(
  String.raw`^\s*(?:,\s*${PLACE}|\((?!from\b)${PLACE}\))(?!\s+(?:stay|and))`,
  "u",
);
const FROM = new RegExp(String.raw`^\s*\(?from\s+(${PLACE})\)?`, "u");
const SINCE = new RegExp(String.raw`\bsince\s+(?:${MONTH}\s+)?${YEAR}`, "i");
const ARTICLE = new RegExp(String.raw`^(?:an?|the|${HIS})\s+`, "i");
const TOKEN = String.raw`[\p{L}\p{N}](?:[^\s,;:!?()"]*[^\s,;:!?()".'’])?`;
const VALUE = String.raw`(?:(?:an?|the|${HIS})\s+)?${TOKEN}(?:\s+[\p{Lu}\p{N}](?:[^\s,;:!?()"]*[^\s,;:!?()".'’])?)*`;
const CHANGED = new RegExp(
  String.raw`^(.*?)${AUX}(?:\s+been)?\s+(?:switched|changed|moved|migrated|upgraded)(\s+[^,.;:]{1,40}?)?\s+from\s+(.{1,60}?)\s+to\s+(${VALUE})(.*)$`,
  "u",
);
const REPLACED = new RegExp(
  String.raw`^(.*?)${AUX}()\s+replaced\s+(.{1,60}?)\s+with\s+(${VALUE})(.*)$`,
  "u",
);
/** Where or for what a change holds: "at work", "on his laptop". */
const SCOPE = /^\s+(?:at|on|for)\s+(?:(?:his|her|their|my|the)\s+)?\p{Ll}+(?!\s+(?:at|with)\b)/u;
const HAS_IT =
  /\b(?:uses?|using|runs?|running|drives?|driving|owns?|plays?|drinks?|drinking|prefers?|works?\s+(?:at|for)|working\s+(?:at|for)|(?:is\s+)?(?:employed\s+)?(?:at|by|with|on)(?=\s*$))\b/i;

const LEAD_IN = new RegExp(
  String.raw`^(?:(?:(?:good\s+|big\s+)?news|update|note|captain):\s*|(?:${WHEN}|because\s+of\s+[^,:"]{1,40}|to\s+be\s+closer\s+to\s+[^,:"]{1,40}|after\s+\p{L}+\s+(?:years|months)\s+in\s+${PLACE}),\s*)+`,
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
    .replace(/\s*\((?:and\s+)?\p{Lu}\p{L}+\)|,\s*\d+\s+years\s+old,/gu, "")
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
  folded: string;
  words: ReadonlySet<string>;
  /** Null when it is not plain whose home it is. */
  subject: NoteSubject | null;
  place: string;
  /** What else an older note says, as words. */
  besides: ReadonlySet<string>;
  /** For a newer note: that the home is new, and that nothing leaves this open. */
  news: "plain" | "open" | "none";
  from: string;
}

interface Change {
  /** Finds what he changed from, with its version, and what he changed to. */
  from: RegExp;
  to: RegExp;
  /** The first word of what he changed from. */
  word: string;
  /** Whom and what it is about, and where it holds: an older note has to say just that. */
  about: ReadonlySet<string>;
  /** "Banks" in "switched banks", which the older note need not say. */
  sort: ReadonlySet<string>;
  isPlain: boolean;
}

/** What is read from a note, kept with all it was read from: a note changes in place. */
interface Reading {
  text: string;
  names: string;
  home: Home | null;
  change: Change | null;
  /** The latest year named. What happened before another note was saved is no news to it. */
  year: number;
}

const SAYS_NEWS =
  /\b(?:moved|relocated|switched|changed|migrated|upgraded|replaced|liv(?:es?|ing)|based|resides?)\b/i;
const LONGEST_READ = 400;

const sentencesOf = (text: string): string[] =>
  text
    .slice(0, LONGEST_READ)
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
  const moved = MOVED.exec(sentence);
  const { head = "", place, said = "", start = "" } = (moved ?? LIVES.exec(sentence))?.groups ?? {};
  if (place === undefined || A_TIME.test(place)) return null;
  const country = COUNTRY.exec(said)?.[0] ?? "";
  const later = FROM.exec(said.slice(country.length));
  const tail = said.slice(country.length + (later?.[0].length ?? 0));
  const from = foldPlace(start || (later?.[1] ?? ""));
  const doer = whoDidIt(head, names);
  const own = doer ? wordsOf(namesOf(doer.subject), names) : new Set<string>();
  const besides = [...wordsOf(`${head} ${tail.replace(SINCE, "")}`, names)];
  // "Moved to Slack": a name that is not known to be a place has to be told as one.
  const isPlace = isKnown(place) || isKnown(from) || country !== "" || !/\bmoved\b/.test(sentence);
  const isPlain =
    doer !== null &&
    isPlace &&
    isPlainTail(tail) &&
    // "Now lives in Berlin while his flat is renovated"
    (moved !== null || !ONLY_FOR_NOW.test(tail));
  return {
    subject: doer?.subject ?? null,
    place: foldPlace(place),
    // An older note that he moved says more than where he lives.
    besides: new Set([...besides.filter((word) => !own.has(word)), ...(moved ? ["moved"] : [])]),
    news: !moved && !/\b(?:now|currently)\b/.test(sentence) ? "none" : isPlain ? "plain" : "open",
    from,
  };
}

/** Finds a value as it stands, or with a version after it: "Ubuntu" in "runs Ubuntu 22.04". */
function finderOf(value: string): RegExp {
  const bare = value.replace(ARTICLE, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\p{L}\p{N}])${bare}(?:\s+v?\d[\d.]*)?(?![\p{L}\p{N}])`, "iu");
}

function readChange(sentence: string, names: ReadonlySet<string>): Change | null {
  const found = CHANGED.exec(sentence) ?? REPLACED.exec(sentence);
  if (!found) return null;
  const [, head = "", object = "", from = "", to = "", said = ""] = found;
  const doer = whoDidIt(head, names);
  if (!doer) return null;
  const scope = SCOPE.exec(said)?.[0] ?? "";
  const tail = said.slice(scope.length);
  const isSort = /^\s+\p{Ll}+$/u.test(object);
  return {
    from: finderOf(from),
    word: from.replace(ARTICLE, "").toLowerCase().match(LETTERS)?.[0] ?? "",
    to: finderOf(to),
    about: wordsOf(`${doer.text} ${isSort ? "" : object} ${scope}`, names),
    sort: wordsOf(isSort ? object : "", names),
    isPlain: isPlainTail(tail),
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
      const besides = new Set([...home.besides, ...wordsOf(others.join(" "), names)]);
      const news = isOpen && home.news === "plain" ? "open" : home.news;
      reading.home = {
        ...home,
        besides,
        news,
        folded: foldPlace(text),
        words: wordsOf(text, names),
      };
    }
    if (change) reading.change = { ...change, isPlain: change.isPlain && !isOpen };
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

type Verdict = "none" | "unsure" | "outdated" | "replaced";
const WEIGHT: Record<Verdict, number> = { none: 0, unsure: 1, outdated: 2, replaced: 3 };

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
  if (home.folded.includes(news.place)) return "none";
  const who = comparePeopleOf(home.subject, news.subject);
  if (who === "different") return "none";
  const isFromThere = news.from === home.place;
  // A country said after a city may be the same home seen from further away.
  const isWider = placeKinds(news.place)[0] === "region" && placeKinds(home.place)[0] !== "region";
  if (who === "unsure" || news.news !== "plain") return "unsure";
  if (!isFromThere && (news.from !== "" || isWider)) return "unsure";
  return [...home.besides].every(isIn(news.words)) ? "replaced" : "outdated";
}

/** `wordsWithout` gives the words of the older note without what is changed. */
function judgeChange(
  older: Memory,
  change: Change,
  wordsWithout: (rest: string) => ReadonlySet<string>,
): Verdict {
  const rest = older.text.replace(change.from, " ");
  if (rest === older.text || change.to.test(older.text)) return "none";
  const said = wordsWithout(rest);
  if (![...change.about].every(isIn(said))) return "none";
  const isAll = [...said].every((word) => change.about.has(word) || change.sort.has(word));
  return isAll && change.isPlain ? "replaced" : "unsure";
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
const ANYONE = "home of ?";

/** Under what a newer note is looked up: whose home it tells of, or the word he changed from. */
function* keysOfHome({ subject }: Home): Iterable<string> {
  if (!subject) yield ANYONE;
  for (const { him, role, name } of subject?.people ?? []) {
    if (him) yield "home of him";
    // "Mia" may be his wife.
    else if (role === "" || name === "") yield ANYONE;
    if (name !== "") yield `home of ${name}`;
    for (const like of role === "" ? [] : rolesAround(role)) yield `home of ${like}`;
  }
}

/**
 * Reads what newer notes in `sources` do to the notes in `shown`. `order` breaks the tie
 * between notes saved in the same instant.
 */
export function noteSuccession(
  shown: readonly Memory[],
  sources: readonly Memory[],
  order: ReadonlyMap<string, number>,
  userAddress?: string,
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
  const newest = sources
    .filter((memory) => takesPart(memory) && SAYS_NEWS.test(memory.text) && mayOvertake(memory))
    .map(noteOf)
    .filter(({ reading }) => reading.home !== null || reading.change !== null)
    .sort((a, b) => (isNewer(a, b) ? -1 : 1));
  if (newest.length === 0) return { replacedBy, ages };
  const newsOn = new Map<string, Note[]>();
  for (const note of newest) {
    const { home, change } = note.reading;
    const value = change?.word;
    for (const key of [...(home ? keysOfHome(home) : []), ...(value ? [`from ${value}`] : [])]) {
      const notes = newsOn.get(key);
      if (!notes) newsOn.set(key, [note]);
      else if (notes.length < NOTES_COMPARED && notes.at(-1) !== note) notes.push(note);
    }
  }
  const hasChanges = newest.some(({ reading }) => reading.change !== null);
  const shownIds = new Set(shown.map((memory) => memory.id));
  const savedOn = (memory: Memory): string => memory.updatedAt.slice(0, 10);

  for (const older of shown) {
    if (!takesPart(older)) continue;
    const note = noteOf(older);
    const { home } = note.reading;
    const words = hasChanges ? (older.text.toLowerCase().match(LETTERS) ?? []) : [];
    const keys = [
      ...(home ? [...keysOfHome(home), ANYONE] : []),
      ...words.map((word) => `from ${word}`),
    ];
    const known = new Map<string, ReadonlySet<string>>();
    const wordsWithout = (rest: string): ReadonlySet<string> => {
      const words = known.get(rest) ?? wordsOf(rest.replace(HAS_IT, " "), names);
      known.set(rest, words);
      return words;
    };
    let worst: Verdict = "none";
    for (const newer of new Set(keys.flatMap((key) => newsOn.get(key) ?? []))) {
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
      const byChange = reading.change ? judgeChange(older, reading.change, wordsWithout) : "none";
      let verdict = WEIGHT[byHome] >= WEIGHT[byChange] ? byHome : byChange;
      const outdated = verdict === byHome ? "home" : "change";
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
