import { isActiveMemory, isHeldForReview, isUntrustedOrLocalOnlyMemory } from "./policy.ts";
import { foldPlace, placeKinds, type PlaceKind } from "./placeNames.ts";
import type { Memory } from "./schemas.ts";

/**
 * Which saved notes a newer note has overtaken: "Captain lives in Oslo" once "Captain moved to
 * Berlin" is saved, or "Captain uses VS Code" once he "switched from VS Code to Zed".
 *
 * Leaving a note out makes her forget it, so a note is left out only when nothing is in doubt:
 * both notes are about the same person or thing, the newer one plainly states the new home (a
 * known place, not an app, a day or a team) or the change, and the older one says nothing else.
 * In doubt both notes stay, each with the day it was saved, for her to weigh. Notes about
 * different people never touch each other.
 *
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

const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/** Words notes use for the user himself. His own name is added when it is known. */
const USER_WORDS = wordSet("captain user owner i we me us myself");
const SUBJECT_PRONOUNS = wordSet("he she they it who someone somebody everyone");
const OTHERS_POSSESSIVES = wordSet("his her their its");
/** "Captain's family moved" may or may not include him. */
const FAMILY_WORDS = wordSet("family household");

const TIME_WORDS = wordSet(
  "monday tuesday wednesday thursday friday saturday sunday weekend weekends weekday weekdays " +
    "january february march april may june july august september october november december " +
    "jan feb mar apr jun jul aug sep sept oct nov dec spring summer autumn fall winter " +
    "christmas easter noon midnight morning afternoon evening tonight today yesterday tomorrow " +
    "last this week weeks month months year years day days early late mid moment",
);

/** Words that say neither who a sentence is about nor anything else worth keeping. */
const FILLER = wordSet(
  "a an the of in on at to for with from by as is are was were be been has have had having " +
    "and both all my our your his her their its that there here since then also just recently " +
    "now finally later already currently presently officially permanently actually still " +
    "completely fully entirely over back again together ago right about around main current " +
    "new old used",
);

/** Verbs and small words of a home statement; beside them the note says nothing else. */
const HOME_WORDS = wordSet(
  "live lives lived living based reside resides resided residing moved relocated home house flat " +
    "apartment condo studio villa cottage place room city town village suburb suburbs outskirts " +
    "area neighbourhood neighborhood district downtown central centre center north south east " +
    "west northern southern eastern western own small big large little nice quiet alone",
);

/** Verbs that only say someone has or uses a thing. */
const STATE_WORDS = wordSet(
  "use uses using run runs running drive drives driving work works working own owns play plays " +
    "playing drink drinks drinking prefer prefers keep keeps",
);

/** "Captain says Jo quit and moved to Lisbon": the mover is not the one the sentence opens with. */
const SOMEONE_ELSES_STORY =
  /\b(?:says?|said|tells?|told|thinks?|thought|heard?|hears|mention(?:s|ed)|knows?|knew|believes?|hopes?|wishes|asked|glad|happy|sad|sorry|worried|surprised|because|when|while|after|before|if|that|who|whose|whom|where)\b/i;

/** The move may be undone, unreal or a memory from long ago. */
const UNSETTLED =
  /\b(?:temporar(?:y|ily)|briefly|until|for\s+now|holidays?|vacation|(?:work|business|road|day)\s+trip|visiting|on\s+a\s+visit|conference|returned|(?:came|went|is|was)\s+back|originally|at\s+first|(?:years|decades|long)\s+ago|as\s+an?\s+(?:child|kid|baby|teen\w*|student|boy|girl)|when\s+\p{L}+\s+(?:was|were)|\d0s|eighties|nineties|used\s+to|might|maybe|perhaps|if|but|instead)\b|\bfor\s+(?:a|an|the|one|two|three|four|five|six|some|several|a\s+few|a\s+couple\s+of|\d+)\s+(?:\p{L}+\s+)?(?:days?|nights?|weeks?|weekend|months?|summer|winter|spring|autumn|fall|semester|term|years?)\b/iu;

const MONTH_OR_YEAR =
  "(?:early|mid|late|the|end|beginning|of|\\s|-)*(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|" +
  "may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|" +
  "spring|summer|autumn|fall|winter|(?:19|20)\\d\\d)";
/** What may follow the place without giving the name another meaning ("the Berlin office"). */
const PLAIN_TAIL = new RegExp(
  "^(?:\\s*$|\\s*[,.;:!?()–—]|\\s+(?:(?:and|with|because|since|after|when|where|just|now|today|" +
    "yesterday|recently|earlier|permanently|together|alone|from|last|this|on\\s+(?:\\d|the\\s+\\d|" +
    "(?:mon|tues|wednes|thurs|fri|satur|sun)day)|(?:a|an|one|two|three|four|five|six|\\d+|some|" +
    "a\\s+few|a\\s+couple\\s+of)\\s+(?:days?|weeks?|months?|years?)\\s+ago|to\\s+(?:be|live|work|" +
    "study|start|join)|for\\s+(?:good|work|love|school|college|university|(?:(?:his|her|their|my|" +
    `the|a|an)\\s+)?(?:new\\s+)?(?:job|studies|degree))|in\\s+${MONTH_OR_YEAR})(?![\\p{L}\\p{N}])))`,
  "iu",
);

const NAME = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*(?:\s+(?:(?:de|da|do|del|la|am|es|upon)\s+)?\p{Lu}[\p{L}\p{M}'’.-]*){0,3}`;
/** One statement of where someone lives or has moved to, up to the end of the place's name. */
const HOME_CLAIM = new RegExp(
  String.raw`(?<![\p{L}\p{N}'’-])(?:(?<moved>[Mm]oved|[Rr]elocated)(?<how>(?:(?!\b(?:moved|relocated)\b)[^;:]){0,60}?)\s+(?:in)?to|(?<lives>[Ll]ives?|[Ll]iving|[Ll]ived|[Rr]esides?|[Rr]esiding|[Rr]esided|[Bb]ased)(?:\s+(?:alone|together|mostly|with\s[^,;:]{1,30}?))?\s+(?<where>in|at|on|near))\s+(?<lead>(?:[\p{Ll}][\p{Ll}'’-]*\s+){0,5}?)(?<place>${NAME})`,
  "gu",
);
/** "moved the server to Frankfurt" moves a thing; "moved house from Oslo to Berlin" moves him. */
const MOVED_HIMSELF = new RegExp(
  String.raw`^(?:\s+(?:house|home|flat|apartment|out|back|over|away|abroad|again|permanently|recently|together|(?:last|this)\s+\p{L}+|in\s+\p{Lu}?\p{L}*\s?(?:\d{4})?|with\s+(?:(?:his|her|their|my|the)\s+)?\p{L}+(?:\s+and\s+(?:(?:his|her|their|my|the)\s+)?\p{L}+)?|from\s+(?:the\s+)?(?<from>${NAME})(?:,\s*${NAME})?,?))+$`,
  "u",
);

const NO_LONGER = /\bno\s+longer\s*$/i;
const LEFT_AFTER = new RegExp(String.raw`^\s+from\s+(?:the\s+)?(${NAME})`, "u");

const CHANGE_VERBS = "switched|moved|relocated|upgraded|migrated|changed|transitioned";
const ARTICLES = String.raw`(?:(?:the|an?|my|his|her|their|our|old|new)\s+)*`;
const THING = String.raw`[\p{L}\p{N}][\p{L}\p{N} ._+#-]{1,30}?`;
const THING_END = String.raw`(?=[,;:!?()]|\.(?:\s|$)|$|\s+(?:in|on|at|for|last|this|because|since|and|with|when|as|after|yesterday|today|recently|now)\b)`;
const CHANGED_FROM_TO = new RegExp(
  String.raw`\b(?<verb>${CHANGE_VERBS})\b(?<what>(?:(?!\b(?:${CHANGE_VERBS})\b)[^.!?;\n]){0,60}?)\bfrom\s+${ARTICLES}(?<old>${THING})\s+(?:over\s+)?to\s+${ARTICLES}(?<now>${THING})${THING_END}`,
  "iu",
);
const REPLACED_WITH = new RegExp(
  String.raw`\breplaced\s+${ARTICLES}(?<old>${THING})\s+with\s+${ARTICLES}(?<now>${THING})${THING_END}`,
  "iu",
);

const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Anything below can only matter for a note with one of these words; most have none. */
const MAY_BEAR = new RegExp(
  String.raw`\b(?:${CHANGE_VERBS}|replaced|based|liv(?:es?|ed|ing)|resid(?:es?|ed|ing))\b`,
  "i",
);

/** Someone or something a sentence is about, by the words that single them out. */
interface Party {
  /** Empty for the user himself. */
  words: ReadonlySet<string>;
  /** False when the words may stand for someone else: a pronoun, or more than a plain name. */
  clear: boolean;
  /** True when they may well include the user: a bare name could be his own. */
  mayBeUser: boolean;
}

const THE_USER: Party = { words: new Set(), clear: true, mayBeUser: true };
/** Someone the words do not tell: "He moved to Lisbon" can mean anyone they talked about. */
const SOMEONE: Party = { words: new Set(), clear: false, mayBeUser: true };

interface HomeClaim {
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
  /** The folded name of the place he left, when the sentence gives one, and whether it is known. */
  from: string | null;
  fromKnown: boolean;
  /** False when the sentence leaves room for another reading. */
  plain: boolean;
  /** Latest year the sentence names. */
  year: number | null;
}

interface Change {
  /** Who and what changed; empty when the sentence only says that the user did. */
  who: ReadonlySet<string>;
  what: ReadonlySet<string>;
  from: string;
  to: string;
  plain: boolean;
}

interface NoteReading {
  /** The note's text as `foldPlace` writes it, and only in lower case. */
  folded: string;
  lower: string;
  savedMs: number;
  homes: readonly HomeClaim[];
  change: Change | null;
  /** What the note says besides who lives where. */
  besidesHomes: boolean;
}

function wordsOf(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*['’]?/gu) ?? [];
}

function fold(word: string): string {
  return word
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/'(?:ve|m|d|ll|re)$/, "")
    .replace(/(?<=s)'$/, "'s")
    .replace(/'$/, "");
}

const withoutOwner = (word: string): string => word.replace(/'s$/, "");

function isFiller(word: string): boolean {
  return FILLER.has(word) || TIME_WORDS.has(word) || /^[\d.-]+(?:st|nd|rd|th)?$/.test(word);
}

/** The words of `text` that say something: no filler, no time, no word for the user. */
function tellingWords(text: string, userNames: ReadonlySet<string>): Set<string> {
  const telling = new Set<string>();
  for (const raw of wordsOf(text)) {
    const word = fold(raw);
    if (!isFiller(word) && !userNames.has(withoutOwner(word)) && !SUBJECT_PRONOUNS.has(word)) {
      telling.add(word);
    }
  }
  return telling;
}

/** Reads who a few words name, or null when they name nobody ("last week", "has recently"). */
function partyOf(text: string, userNames: ReadonlySet<string>, hisIsClear: boolean): Party | null {
  const words: string[] = [];
  let user = false;
  let userOwns = false;
  let unclear = false;
  let allNames = true;
  for (const raw of wordsOf(text)) {
    const word = fold(raw);
    if (userNames.has(withoutOwner(word))) {
      if (word.endsWith("'s")) userOwns = true;
      else user = true;
    } else if (SUBJECT_PRONOUNS.has(withoutOwner(word))) {
      unclear = true;
    } else if (OTHERS_POSSESSIVES.has(word)) {
      if (!hisIsClear) unclear = true;
      allNames = false;
    } else if (!isFiller(word)) {
      words.push(word);
      if (!/^\p{Lu}/u.test(raw)) allNames = false;
    }
  }
  if (words.length === 0) {
    // "Captain's moved": the 's is "has".
    if (!user && !userOwns && !unclear) return null;
    return unclear ? SOMEONE : THE_USER;
  }
  const last = words.pop() ?? "";
  words.push(withoutOwner(last));
  const bareName = allNames && !userOwns && !words.some((word) => word.endsWith("'s"));
  return {
    words: new Set(words),
    // The user named beside other words ("Captain says Jo") leaves open who is meant.
    clear: !unclear && !user,
    mayBeUser: user || bareName || words.every((word) => FAMILY_WORDS.has(word)),
  };
}

/**
 * Everyone the words before a verb name; empty when they name nobody. `goesOn` says the
 * sentence already told of a home: "... with Mia and now lives in Paris" is about the same one.
 */
function partiesBefore(text: string, userNames: ReadonlySet<string>, goesOn = false): Party[] {
  const pieces = text.split(/\s*(?:[,&()]|\b(?:and|then|but)\b)\s*/iu);
  const parties: Party[] = [];
  let onlyUserSoFar = false;
  let last: Party | null = null;
  for (const piece of pieces) {
    last = partyOf(piece, userNames, onlyUserSoFar);
    if (!last) continue;
    onlyUserSoFar = last.words.size === 0 && last.clear && (onlyUserSoFar || parties.length === 0);
    parties.push(last);
  }
  const lead = parties[0];
  if (last || !lead || pieces.length === 1) return parties;
  if (goesOn) return [];
  // "Captain sold the flat and" (moved): the verb goes with the one who opens the sentence.
  const opening =
    wordsOf(text)
      .map(fold)
      .find((word) => !isFiller(word)) ?? "";
  return userNames.has(opening) && !SOMEONE_ELSES_STORY.test(text) ? [THE_USER] : [lead];
}

type Sameness = "same" | "different" | "unsure";

function compareParties(a: Party, b: Party): Sameness {
  if (a.words.size === 0 && b.words.size === 0) return a.clear && b.clear ? "same" : "unsure";
  if (a.words.size === 0 || b.words.size === 0) {
    const [user, other] = a.words.size === 0 ? [a, b] : [b, a];
    return !user.clear || other.mayBeUser ? "unsure" : "different";
  }
  const shared = [...a.words].filter((word) => b.words.has(word)).length;
  if (shared === 0) return "different";
  if (!a.clear || !b.clear) return "unsure";
  if (shared === a.words.size && shared === b.words.size) return "same";
  // "sister Anna" and "sister Mia" each say what the other does not; "Anna" may be either.
  return shared < a.words.size && shared < b.words.size ? "different" : "unsure";
}

/** Whether a newer statement is about everyone an older one is about. */
function sameParties(older: readonly Party[], newer: readonly Party[]): Sameness {
  const found = older.map((one): Sameness => {
    const each = newer.map((other) => compareParties(one, other));
    return each.includes("same") ? "same" : each.includes("unsure") ? "unsure" : "different";
  });
  if (found.length > 0 && found.every((one) => one === "same")) return "same";
  return found.some((one) => one !== "different") ? "unsure" : "different";
}

/** People (and pets) a note names by what they are to the user. */
const PEOPLE = wordSet(
  "friend friends sister sisters brother brothers sibling siblings mother father mom mum dad " +
    "parent parents wife husband spouse partner girlfriend boyfriend fiance fiancee ex son sons " +
    "daughter daughters child children kid kids baby grandmother grandfather grandma grandpa " +
    "grandparents aunt uncle cousin cousins niece nephew stepmother stepfather stepson " +
    "stepdaughter boss manager colleague colleagues coworker co-worker teammate assistant client " +
    "neighbour neighbor neighbours neighbors flatmate roommate housemate landlord landlady tenant " +
    "doctor dentist therapist lawyer accountant teacher tutor coach trainer nanny babysitter " +
    "dog cat puppy kitten",
);

/** The person other than the user a note opens with ("Captain's friend Jo ..."), if any. */
function openingPerson(
  text: string,
  userNames: ReadonlySet<string>,
): { role: string | null; name: string | null } | null {
  const raw = wordsOf(text).slice(0, 7);
  const words = raw.map((word) => withoutOwner(fold(word)));
  const isName = (index: number): boolean =>
    /^\p{Lu}/u.test(raw[index] ?? "") && !userNames.has(words[index] ?? "");
  const owned = userNames.has(words[0] ?? "") && fold(raw[0] ?? "").endsWith("'s");
  if (owned || OTHERS_POSSESSIVES.has(words[0] ?? "") || /^(?:my|our)$/.test(words[0] ?? "")) {
    // "Captain's best friend Jo", "Captain's older sister".
    const at = words.findIndex((word, index) => index > 0 && index < 4 && PEOPLE.has(word));
    if (at < 0) return null;
    return { role: words[at] ?? null, name: isName(at + 1) ? (words[at + 1] ?? null) : null };
  }
  const goesOn = /^(?:no|not|never|will|can|has|is|was|\p{Ll}+(?:s|ed|n't))$/u;
  // "Zed is Captain's editor now" opens with a thing of his, not with another person.
  const aboutUser = wordsOf(text).some((word) => userNames.has(withoutOwner(fold(word))));
  if (isName(0) && !aboutUser && !isFiller(words[0] ?? "") && goesOn.test(raw[1] ?? "")) {
    return { role: null, name: words[0] ?? null };
  }
  return null;
}

/**
 * True when two notes plainly open with different people, so neither can correct the other:
 * "Captain's friend Jo moved to Berlin" says nothing against "Captain lives in Berlin". A name
 * put right ("sister Mia" for "sister Mira", all else alike) is still the same person.
 */
export function aboutSomeoneElse(a: string, b: string, addressTerms: readonly string[]): boolean {
  const userNames = new Set([...USER_WORDS, ...addressTerms.map(fold)]);
  if (CJK_LETTER.test(a) || CJK_LETTER.test(b)) return false;
  const [one, other] = [openingPerson(a, userNames), openingPerson(b, userNames)];
  if (!one && !other) return false;
  if (!one || !other) {
    const person = one ?? other;
    const elsewhere = new Set(wordsOf(one ? b : a).map((word) => withoutOwner(fold(word))));
    return ![person?.role, person?.name].some((word) => word && elsewhere.has(word));
  }
  if (one.name && one.name === other.name) return false;
  const by = one.name && other.name ? "name" : "role";
  const [mine, theirs] = [one[by], other[by]];
  if (!mine || !theirs || mine === theirs) return false;
  const without = (text: string, person: string): string =>
    wordsOf(text)
      .map((word) => withoutOwner(fold(word)))
      .filter((word) => word !== person)
      .join(" ");
  return without(a, mine) !== without(b, theirs);
}

/** Splits into sentences; a dot after "St" or "Dr" ends none. */
function sentencesOf(text: string): string[] {
  const out: string[] = [];
  for (const piece of text.split(/(?<=[.!?;])\s+|\n+/u)) {
    const previous = out.at(-1);
    if (previous !== undefined && /\b(?:St|Mt|Ft|Dr|Mr|Mrs|Ms|Jr)\.$/.test(previous)) {
      out[out.length - 1] = `${previous} ${piece}`;
    } else if (piece.trim()) {
      out.push(piece.trim());
    }
  }
  return out;
}

/** Finds the place in a run of capitalised words ("Berlin Germany", "Berlin Monday"). */
function readPlace(run: string): { place: string; kinds: readonly PlaceKind[]; known: boolean } {
  const words = run.replace(/[.'’-]+$/u, "").split(/\s+/);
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

function latestYear(sentence: string): number | null {
  const years = [...sentence.matchAll(/\b(?:19|20)\d\d\b/g)].map((match) => Number(match[0]));
  return years.length > 0 ? Math.max(...years) : null;
}

function readHomes(sentence: string, userNames: ReadonlySet<string>): HomeClaim[] {
  const claims: HomeClaim[] = [];
  let end = 0;
  let parties: readonly Party[] = [];
  for (const match of sentence.matchAll(HOME_CLAIM)) {
    const { moved, how = "", lives = "", where = "in", lead = "" } = match.groups ?? {};
    const run = match.groups?.["place"] ?? "";
    const upToVerb = sentence.slice(end, match.index);
    const before = upToVerb.replace(NO_LONGER, "");
    const tail = sentence.slice(match.index + match[0].length);
    end = match.index + match[0].length;
    const named = partiesBefore(before, userNames, parties.length > 0);
    if (named.length > 0) parties = named;
    if (parties.length === 0) parties = [SOMEONE];
    const himself = how.trim() === "" ? null : MOVED_HIMSELF.exec(how);
    // "moved from his parents' house to Berlin" may be a new home; "moved the server" is none.
    if (how.trim() !== "" && !himself && !/^\s+from\b/.test(how)) continue;
    const first = fold(run.split(/\s+/)[0] ?? "");
    if (TIME_WORDS.has(first)) continue;
    const { place, kinds, known } = readPlace(run);
    const country = /^,?\s+(?:the\s+)?(\p{Lu}[\p{L}\p{M}]*(?:\s+\p{Lu}[\p{L}\p{M}]*)?)/u.exec(
      tail,
    )?.[1];
    const inCountry = country !== undefined && placeKinds(country).length > 0;
    let tense: HomeClaim["tense"];
    if (moved) tense = "moved";
    else if (before !== upToVerb || /\bused\s+to\s*$/i.test(before)) tense = "left";
    else if (/\b(?:was|were)\s*$/i.test(before)) tense = "past";
    else if (/^(?:lived|resided)$/i.test(lives)) {
      tense =
        /\b(?:has|have|['’]s|['’]ve)\s*$/i.test(before) && /^\s*,?\s*(?:since|for)\b/i.test(tail)
          ? "lives"
          : "past";
    } else if (/\b(?:now|currently|presently)\s*$/i.test(before) || /^\s*,?\s*now\b/i.test(tail)) {
      tense = "now";
    } else tense = "lives";
    const kindsFound: readonly PlaceKind[] =
      kinds.length > 0 ? kinds : inCountry || tense !== "moved" ? ["city"] : [];
    const left = himself?.groups?.["from"] ?? LEFT_AFTER.exec(tail)?.[1];
    const from = left ? readPlace(left).place : null;
    claims.push({
      parties,
      tense,
      written: place,
      place: foldPlace(place),
      kinds: kindsFound,
      from: from === null ? null : foldPlace(from),
      fromKnown: from !== null && placeKinds(from).length > 0,
      plain:
        (himself !== null || how.trim() === "") &&
        // "now lives at Oak Avenue 3" may be a street of the same city.
        where === "in" &&
        (known || kinds.length === 0) &&
        [...tellingWords(lead, userNames)].every((word) => HOME_WORDS.has(word)) &&
        (inCountry || PLAIN_TAIL.test(tail)) &&
        !UNSETTLED.test(sentence),
      year: latestYear(sentence),
    });
  }
  return claims;
}

function readChange(sentence: string, userNames: ReadonlySet<string>): Change | null {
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
  const rest = `${before} ${sentence.slice(match.index + match[0].length)}`;
  const parties = partiesBefore(before, userNames);
  const saidByPronoun = parties.some((party) => party.words.size === 0 && !party.clear);
  return {
    who: tellingWords(before, userNames),
    what: changed,
    from,
    to,
    plain: !saidByPronoun && !UNSETTLED.test(sentence) && !holdsPhrase(rest, from),
  };
}

function holdsPhrase(text: string, phrase: string): boolean {
  // Most notes do not have it at all, which is far cheaper to see than building the pattern.
  if (!text.toLowerCase().includes(phrase.toLowerCase())) return false;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

function readNote(memory: Memory, userNames: ReadonlySet<string>): NoteReading {
  const basics = {
    folded: foldPlace(memory.text),
    lower: memory.text.toLowerCase(),
    savedMs: Date.parse(memory.updatedAt),
  };
  if (!MAY_BEAR.test(memory.text))
    return { ...basics, homes: [], change: null, besidesHomes: true };
  const sentences = sentencesOf(memory.text);
  const homes = sentences.flatMap((sentence) => readHomes(sentence, userNames));
  let change: Change | null = null;
  for (const sentence of sentences) change ??= readChange(sentence, userNames);
  // What is left without the places, the people who live there and the words that say so.
  let left = memory.text;
  for (const claim of homes) left = left.replace(claim.written, " ");
  left = left.replace(new RegExp(NAME, "gu"), (run) => {
    const { place, known } = readPlace(run);
    return known ? run.replace(place, " ") : run;
  });
  const people = new Set(
    homes.flatMap((claim) => claim.parties.flatMap((party) => [...party.words])),
  );
  const besidesHomes =
    memory.points.length > 0 ||
    [...tellingWords(left, userNames)].some(
      (word) => !HOME_WORDS.has(word) && !people.has(word) && !people.has(withoutOwner(word)),
    );
  return { ...basics, homes, change, besidesHomes };
}

/** Every word the user goes by: the fixed ones, how he is addressed, and a name saved in a note. */
function namesOfUser(memories: readonly Memory[], userAddress: string | undefined): Set<string> {
  const names = new Set(USER_WORDS);
  const add = (name: string): void => {
    for (const word of wordsOf(name).map(fold)) {
      if (word.length > 1 && !isFiller(word)) names.add(word);
    }
  };
  if (userAddress) add(userAddress);
  for (const memory of memories) {
    if (memory.subject === "owner" && /^(?:first_|full_|nick)?name$/.test(memory.field ?? "")) {
      add(memory.value ?? "");
      continue;
    }
    const told =
      /^(?:Captain|(?:The )?[Uu]ser|(?:The )?[Oo]wner|I|My)(?:['’]s)?\s+(?:(?:real|first|full|given)\s+)?(?:name\s+is|is\s+(?:called|named)|am\s+called|goes\s+by)\s+(\p{Lu}[\p{L}'’-]+)/u.exec(
        memory.text,
      );
    if (told?.[1]) add(told[1]);
  }
  return names;
}

/** True when `newer` was saved after `older`, by date and, for the same instant, by order. */
function savedAfter(
  newer: Memory,
  newerMs: number,
  older: Memory,
  olderMs: number,
  order: ReadonlyMap<string, number>,
): boolean {
  if (Number.isFinite(newerMs) && Number.isFinite(olderMs) && newerMs !== olderMs) {
    return newerMs > olderMs;
  }
  const byText = newer.updatedAt.localeCompare(older.updatedAt);
  if (byText !== 0) return byText > 0;
  return (order.get(newer.id) ?? 0) > (order.get(older.id) ?? 0);
}

type Verdict = "none" | "unsure" | "outdated" | "replaced";
const WEIGHT: Record<Verdict, number> = { none: 0, unsure: 1, outdated: 2, replaced: 3 };

function judgeHomes(older: Memory, olderReading: NoteReading, newerReading: NoteReading): Verdict {
  if (olderReading.homes.length === 0 || newerReading.homes.length === 0) return "none";
  let worst: Verdict = "none";
  const raise = (verdict: Verdict): void => {
    if (WEIGHT[verdict] > WEIGHT[worst]) worst = verdict;
  };
  for (const claim of newerReading.homes) {
    if (claim.tense !== "left") continue;
    for (const home of olderReading.homes) {
      if (home.tense === "left" || home.place !== claim.place) continue;
      const who = sameParties(home.parties, claim.parties);
      if (who !== "different") raise(who === "same" ? "outdated" : "unsure");
    }
  }
  const news = newerReading.homes.filter(({ tense }) => tense !== "left" && tense !== "past");
  const newPlaces = new Set(news.map((claim) => claim.place));
  for (const claim of news) {
    const homes = olderReading.homes
      .map((home) => ({ home, who: sameParties(home.parties, claim.parties) }))
      .filter(({ who }) => who !== "different");
    if (homes.length === 0 || holdsPhrase(olderReading.folded, claim.place)) continue;
    for (const { home, who } of homes) {
      const leftHome = claim.from === home.place;
      const plainly =
        who === "same" &&
        claim.plain &&
        // Someone can have two homes: only a move, or "now", says the old one is over.
        claim.tense !== "lives" &&
        // A country said after a city may be the same home seen from further away.
        (leftHome ||
          claim.kinds.includes("city") ||
          (claim.kinds.includes("region") && home.kinds.includes("region"))) &&
        (claim.from === null || leftHome || claim.fromKnown) &&
        (newPlaces.size === 1 || claim.tense === "now") &&
        // "... but kept his home in Oslo"; that he left it is no such mention.
        !holdsPhrase(withoutLeaving(newerReading.folded, home.place), home.place) &&
        // A move from before the older note was saved says nothing about today.
        (claim.year === null || claim.year >= new Date(older.updatedAt).getUTCFullYear());
      if (!plainly) raise("unsure");
      else if (home.tense === "left") continue;
      else if (home.tense !== "lives" && home.tense !== "now") raise("outdated");
      else raise(olderReading.besidesHomes || older.pinned === true ? "outdated" : "replaced");
    }
  }
  return worst;
}

/** A folded text without the words that tell he left `place`. */
function withoutLeaving(folded: string, place: string): string {
  if (!folded.includes(place)) return folded;
  return folded
    .replace(/\b(?:from|left|leaving)\s+(?:the\s+)?(?=\p{L})/gu, "\u0000")
    .replaceAll(`\u0000${place}`, " ");
}

function judgeChange(
  older: Memory,
  olderReading: NoteReading,
  change: Change,
  userNames: ReadonlySet<string>,
): Verdict {
  const from = change.from.replace(/\s+v?[\d.]+$/i, "");
  if (!olderReading.lower.includes(from.toLowerCase())) return "none";
  if (!holdsPhrase(older.text, from) || holdsPhrase(older.text, change.to)) return "none";
  const ofValue = new Set(wordsOf(from).map(fold));
  const said = [...tellingWords(older.text, userNames)].filter((word) => !ofValue.has(word));
  const about = new Set([...change.who, ...change.what]);
  const shared = [...about].filter((word) => said.includes(word)).length;
  const besides =
    older.points.length > 0 || said.some((word) => !about.has(word) && !STATE_WORDS.has(word));
  if (shared === about.size && !besides && change.plain) {
    return older.pinned === true ? "outdated" : "replaced";
  }
  // "Captain switched his editor from VS Code": the older note need not have named the editor.
  const mayBeIt = shared > 0 || about.size === 0 || (change.who.size === 0 && !besides);
  return mayBeIt ? "unsure" : "none";
}

/** Topics and skills are titles, and an owner rule is his word: neither is ever overtaken. */
function takesPart(memory: Memory): boolean {
  const kind: string = memory.kind;
  return kind !== "topic" && kind !== "skill" && kind !== "owner_rule";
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
  const userNames = namesOfUser(sources, userAddress);
  const readings = new Map<string, NoteReading>();
  const read = (memory: Memory): NoteReading => {
    const known = readings.get(memory.id);
    if (known) return known;
    const reading = readNote(memory, userNames);
    readings.set(memory.id, reading);
    return reading;
  };
  // A guess waiting for him, or a note from outside, must not hide what he said.
  const newerNotes = sources
    .filter(
      (memory) =>
        takesPart(memory) &&
        MAY_BEAR.test(memory.text) &&
        isActiveMemory(memory) &&
        memory.quarantined !== true &&
        !isHeldForReview(memory) &&
        !isUntrustedOrLocalOnlyMemory({ ...memory, quarantined: false }),
    )
    .map((memory) => ({ memory, reading: read(memory) }))
    .filter(({ reading }) => reading.homes.length > 0 || reading.change !== null);
  if (newerNotes.length === 0) return { replacedBy, ages };
  const shownIds = new Set(shown.map((memory) => memory.id));
  const savedOn = (memory: Memory): string => memory.updatedAt.slice(0, 10);
  for (const older of shown) {
    if (!takesPart(older)) continue;
    const olderReading = read(older);
    let worst: Verdict = "none";
    for (const { memory: newer, reading } of newerNotes) {
      if (worst === "replaced") break;
      if (
        newer.id === older.id ||
        // "Captain" in another family member's notes is another person.
        newer.namespace !== older.namespace ||
        newer.householdMemberId !== older.householdMemberId ||
        !savedAfter(newer, reading.savedMs, older, olderReading.savedMs, order)
      ) {
        continue;
      }
      const byHome = judgeHomes(older, olderReading, reading);
      const byChange = reading.change
        ? judgeChange(older, olderReading, reading.change, userNames)
        : "none";
      const verdict = WEIGHT[byHome] >= WEIGHT[byChange] ? byHome : byChange;
      if (verdict === "none") continue;
      if (verdict === "unsure" && shownIds.has(newer.id) && !ages.has(newer.id)) {
        ages.set(newer.id, { saved: savedOn(newer) });
      }
      if (WEIGHT[verdict] <= WEIGHT[worst]) continue;
      worst = verdict;
      ages.set(older.id, {
        saved: savedOn(older),
        ...(verdict === "unsure" ? {} : { outdated: verdict === byHome ? "home" : "change" }),
      });
      if (verdict === "replaced") replacedBy.set(older.id, newer.id);
    }
  }
  return { replacedBy, ages };
}
