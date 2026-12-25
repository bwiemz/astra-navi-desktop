import { contentWords } from "../memoryProvenance.ts";
import { mayDisagree, negationCount } from "../polarity.ts";
import {
  comparePeople,
  type NoteSubject,
  type Person,
  rolesLike,
  roleWords,
  subjectOf,
} from "./noteSubject.ts";

/**
 * Whether an older note may stand beside a new one that shares its words. The remember tool
 * finds the note a correction means by the words the two share; this file knows the few cases
 * in which such a note is still true: it is about someone else, he adds to it, he denies
 * something else, or it is about another day. Everything not plainly one of these is left open.
 */

const stemOf = (word: string): string => [...contentWords(word)][0] ?? word;
const ROLE_STEMS = new Map([...roleWords()].map(([word, same]) => [stemOf(word), stemOf(same)]));

/** The words of a text that say something, one for "goes" and "go", and for "mum" and "mother". */
function tellingWords(text: string, addressTerms: readonly string[] = []): Set<string> {
  const words = new Set<string>();
  for (const word of contentWords(text, addressTerms)) {
    if (word.startsWith("_") || /^(?:min|mine|myself)$/.test(word)) continue;
    const plain = (ROLE_STEMS.get(word) ?? word).replace(/^(\d+)(?:st|nd|rd|th)$/, "$1");
    words.add(plain.replace(/(?<=..)e$/, "").replace(/y$/, "i"));
  }
  return words;
}

const without = (words: Iterable<string>, others: ReadonlySet<string>): string[] =>
  [...words].filter((word) => !others.has(word));
const isIn =
  (words: ReadonlySet<string>) =>
  (word: string): boolean =>
    words.has(word);

const TIME_WORDS =
  "monday tuesday wednesday thursday friday saturday sunday weekend weekday january february " +
  "march april may june july august september october november december spring summer autumn " +
  "winter christmas easter noon midnight morning afternoon evening night tonight today tomorrow";
const TIMES = tellingWords(`${TIME_WORDS} ${TIME_WORDS.replaceAll(/\w+/g, "$&s")}`);
const NUMBERS = tellingWords(
  "two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty hundred half",
);
const isTime = (word: string): boolean => TIMES.has(word) || /^(?:19|20)\d\d$/.test(word);
const isNumber = (word: string): boolean =>
  /\d/.test(word) || NUMBERS.has(word) || /^[ap]m$/.test(word);
const isOther = (word: string): boolean => !isTime(word) && !isNumber(word);

const NOBODY: Person = { him: false, role: "", name: "", which: "", of: "" };
const whoIn = ({ people }: NoteSubject): Person => people[0] ?? NOBODY;
/** The words for whom a note is about. */
const wordsFor = ({ role, name }: Person): Set<string> => tellingWords(`${role} ${name}`);

function areTwo(
  older: NoteSubject,
  newer: NoteSubject,
  oldWords: ReadonlySet<string>,
  newWords: ReadonlySet<string>,
): boolean {
  if (older.people.length === 0 || newer.people.length === 0) return false;
  // "Captain and Mia" is neither of the two.
  if (older.people.length > 1 || newer.people.length > 1) {
    return older.people.length !== newer.people.length;
  }
  const [one, other] = [whoIn(older), whoIn(newer)];
  const sameness = comparePeople(one, other);
  if (sameness !== "different") return sameness === "part";
  if (one.of !== other.of || (!one.him && !other.him)) return true;
  // "Captain has a sister named Mia" and "Captain's sister is named Mira" are about one.
  return ![...wordsFor(other)].some(isIn(oldWords)) && ![...wordsFor(one)].some(isIn(newWords));
}

const SENTENCE_END = /[.!?](?=\s)|\n/u;
const CLAUSE_END =
  /,(?!\s*(?:too|as\s+well)\b)|[;:!?\n()]|\.(?=\s|$)|\s(?:and|but|because|while|-)\s|\s(?=(?:instead\s+of|rather\s+than)\s)/iu;
const DENIAL =
  /(?:(?<![\p{L}\p{N}])(?:not|instead\s+of|rather\s+than)|n['’]t)\s+(?!(?:only|just|merely)\b)([^,;:!?\n()]+?)(?=[,;:!?\n()]|\.(?:\s|$)|\s(?:and|but|-)\s|$)/giu;
const NOT_ONLY = /(?:\bnot|n['’]t)\s+(?:only|just|merely)\b/iu;
const BARE = /^(?:my\s+)?[\p{L}-]+$/iu;
/** "Also, ..." only goes on to something else, so it needs a word before it. */
const ADDS = /(?<=[\p{L}\p{N}]\s)also\b|\b(?:too|as\s+well)\s*$/iu;
const NAMES_WHO = /\bit\s*(?:['’]s|is|was)\s[^,.;]{1,40}\s(?:who|that)\b/iu;
/** Whoever denies more in one message is not putting one note right; it may be a pasted text. */
const DENIALS_READ = 20;

/** The note she is about to save, with what matters in his message. */
export interface NewNote {
  text: string;
  addressTerms: readonly string[];
  words: ReadonlySet<string>;
  subject: NoteSubject;
  /**
   * The words of each thing he denies ("tuesday" of "not on Tuesday"), those of its sentence, and
   * whether it is nothing but a thing or person ("not my sister", but not "not with my sister").
   */
  denied: readonly {
    what: ReadonlySet<string>;
    sentence: ReadonlySet<string>;
    isBare: boolean;
  }[];
  /** The clauses in which he denies something. */
  denials: readonly string[];
  /** The words of each clause that says that something holds as well. */
  added: readonly ReadonlySet<string>[];
  /** "It's Tim who ..." names another one for what he had said. */
  namesWho: boolean;
}

const namesFrom = (addressTerms: readonly string[]): string[] =>
  addressTerms.map((term) => term.toLowerCase());

export function readNewNote(
  text: string,
  addressTerms: readonly string[],
  hisMessage: string,
): NewNote {
  const message = hisMessage.replaceAll(/\b(Dr|St|Mrs?|Ms)\.\s/g, "$1 ");
  const clauses = message.split(CLAUSE_END);
  const denied = message.split(SENTENCE_END).flatMap((sentence) =>
    [...sentence.matchAll(DENIAL)].slice(0, DENIALS_READ).map((match) => ({
      what: tellingWords(match[1] ?? ""),
      sentence: tellingWords(sentence),
      isBare: BARE.test(match[1] ?? ""),
    })),
  );
  const added = clauses.filter((clause) => ADDS.test(clause));
  return {
    text,
    addressTerms,
    words: tellingWords(text, addressTerms),
    subject: subjectOf(text, namesFrom(addressTerms)),
    denied: denied.filter(({ what }) => what.size > 0).slice(0, DENIALS_READ),
    denials: clauses
      .filter((clause) =>
        negationCount(clause) > 0 ? !NOT_ONLY.test(clause) : /^(?:instead|rather)\b/iu.test(clause),
      )
      .slice(0, DENIALS_READ),
    added: (NOT_ONLY.test(message) ? [message, ...added] : added)
      .slice(0, DENIALS_READ)
      .map((clause) => tellingWords(clause)),
    namesWho: NAMES_WHO.test(message),
  };
}

const HIMSELF = /\b(?:i|me|mine|we|us)\b/iu;
/** Words that say nothing of their own beside a denial. */
const CHANGE = tellingWords(
  "anymore longer now quit stop stopped gave never without currently actually really still yet " +
    "day like love hate enjoy dislike want own rarely hardly one any anything ever sorry " +
    "instead rather",
);
const IS_OVER = /\b(?:any\s?more|any\s+longer|no\s+longer|now|quit|stopped|gave\s+up)\b/iu;

/** "Not my sister", "my sister doesn't": he takes back that the older note is about her. */
function takesBackWho(older: NoteSubject, oldWords: ReadonlySet<string>, note: NewNote): boolean {
  const nameOf = (subject: NoteSubject): Set<string> => {
    const { role, name, of } = whoIn(subject);
    const roles = role === "" ? "" : rolesLike(role).join(" ");
    return tellingWords(`${roles} ${name} ${of} ${subject.thing} older younger best`);
  };
  const self = nameOf(older);
  // "My mother is not a nurse" is not about Kim's mother.
  const { role, name } = whoIn(note.subject);
  const onlyHers = without(self, tellingWords(`${role} ${name}`));
  // What is said of the two has to be one thing.
  const saysMore = without(note.words, oldWords).some((word) => !nameOf(note.subject).has(word));
  if (saysMore && without(oldWords, note.words).some((word) => !self.has(word))) return false;
  if (note.namesWho) return true;
  return note.denials.some((clause) => {
    const words = tellingWords(clause);
    const isMeant = (whoIn(older).him && HIMSELF.test(clause)) || onlyHers.some(isIn(words));
    const more = without(words, oldWords).some((word) => !self.has(word) && !CHANGE.has(word));
    return isMeant && !more;
  });
}

/** True when the two are about different people, and he does not say that he mixed them up. */
export function isAboutAnother(oldText: string, note: NewNote): boolean {
  const older = subjectOf(oldText, namesFrom(note.addressTerms));
  const oldWords = tellingWords(oldText, note.addressTerms);
  if (!areTwo(older, note.subject, oldWords, note.words)) return false;
  const isGroup = older.people.length > 1 || note.subject.people.length > 1;
  return isGroup || !takesBackWho(older, oldWords, note);
}

const REASON =
  /\b(?:because|since|due\s+to|after|or|nor|for\s+(?:\p{L}+\s+){0,2}(?:reasons?|health))\b.*/iu;
const STATEMENT_END =
  /[,;.](?=\s|$)|\bbut\b|\band\s+(?=(?:now|not|never|does|do|is|are|has|have)\b)/iu;

/** The words of what a note denies, without the reason or what holds in its place. */
function deniedWords(note: string, addressTerms: readonly string[]): string[] {
  const parts = note.split(STATEMENT_END).filter((part) => negationCount(part) > 0);
  const denied = (parts.length > 0 ? parts.join(" ") : note).replace(REASON, "");
  return without(tellingWords(denied, addressTerms), CHANGE);
}

/** He can live, work and be born in one place, or do so with one person. */
const PART_OF_LIFE =
  /\b(?:live[sd]?|living|work(?:s|ed|ing)?|born|stud(?:y|ies|ied|ying)|visit(?:s|ed)?|met|moved)\b/iu;
const MOVED = /\b(?:moved|relocated)\s+to\b/iu;
const OF_A_HOME = /\b(?:live[sd]?|living|home|based|mov(?:ed|ing)|relocated|stay(?:s|ed|ing)?)\b/iu;

function arePartsOfALife(oldText: string, newText: string): boolean {
  if (MOVED.test(newText)) return !OF_A_HOME.test(oldText);
  const [older = "", newer = ""] = [oldText, newText].map((text) => PART_OF_LIFE.exec(text)?.[0]);
  if (older === "" || newer === "") return false;
  return older.slice(0, 3).toLowerCase() !== newer.slice(0, 3).toLowerCase();
}

/** "Lisbon is Captain's favourite city" names the one that "Berlin is ..." did. */
const NAMES_THE_ONE = /^\S+\s(?:is|was)\s\S+['’]s\s/u;

export type Standing =
  /** The older note stays true beside the new one. */
  | "both"
  /** He says himself that what the older note says is wrong. */
  | "denied"
  /** The two say the same but for a number or a day. */
  | "number"
  /** None of these: the words the two share decide. */
  | "open";

export function standingOf(oldText: string, note: NewNote): Standing {
  const { text: newText, addressTerms, subject: newer, denied } = note;
  const older = subjectOf(oldText, namesFrom(addressTerms));
  const oldWords = tellingWords(oldText, addressTerms);
  const newWords = new Set(note.words);
  let isCorrectedWho = false;
  if (areTwo(older, newer, oldWords, newWords)) {
    const namesTheOne = NAMES_THE_ONE.test(oldText) && NAMES_THE_ONE.test(newText);
    if (isAboutAnother(oldText, note)) {
      if (!namesTheOne || without(oldWords, newWords).length !== 1) return "both";
    }
    isCorrectedWho = true;
  }
  const deniesSome = isCorrectedWho || denied.some(({ what }) => [...what].some(isIn(oldWords)));
  const [one, other] = [whoIn(older), whoIn(newer)];
  if (!isCorrectedWho && rolesLike(one.role).includes(other.role)) {
    for (const word of tellingWords(`${one.role} ${other.role}`)) {
      oldWords.delete(word);
      newWords.delete(word);
    }
  }
  // He denies something this note does not say.
  if (denied.length > 0 && !deniesSome) return "both";
  const onlyOld = without(oldWords, newWords);
  const onlyNew = without(newWords, oldWords);
  if (mayDisagree(newText, oldText)) {
    if (negationCount(newText) % 2 === 0) {
      const isMore = deniedWords(oldText, addressTerms).some((word) => !newWords.has(word));
      return isMore && without(onlyNew, CHANGE).length > 0 ? "both" : "open";
    }
    const who = wordsFor(other);
    const more = without(deniedWords(newText, addressTerms), oldWords).some((one) => !who.has(one));
    // "I don't use Slack for chat anymore" ends a note that has nothing beside it.
    return more && (!IS_OVER.test(newText) || without(onlyOld, CHANGE).length > 0)
      ? "both"
      : "open";
  }
  const isWho = onlyOld.every(isIn(wordsFor(one)));
  const isWrong = denied.some(
    ({ what, sentence, isBare }) =>
      (isBare || !isWho) &&
      onlyOld.every(isIn(what)) &&
      [...what].every(isIn(oldWords)) &&
      onlyNew.every(isIn(sentence)),
  );
  if (isWrong && onlyNew.length <= onlyOld.length + 1) return "denied";
  if (
    without(onlyNew, CHANGE).some((word) => isTime(word) || !isNumber(word)) &&
    note.added.some((words) => onlyNew.every(isIn(words)))
  ) {
    return "both";
  }
  if (denied.length > 0) {
    if (onlyOld.some((word) => denied.some(({ what }) => what.has(word)))) return "open";
  } else if (!isCorrectedWho && arePartsOfALife(oldText, newText)) {
    return "both";
  }
  if (
    onlyOld.some(isTime) &&
    onlyNew.some(isTime) &&
    onlyOld.some(isOther) &&
    onlyNew.some(isOther)
  ) {
    return "both";
  }
  const isNumberOf = (thing: string, only: readonly string[]): boolean =>
    only.every((word) => !isOther(word) || tellingWords(thing).has(word));
  if (onlyOld.length === 0 || onlyNew.length === 0) return "open";
  if (!isNumberOf(older.thing, onlyOld) || !isNumberOf(newer.thing, onlyNew)) return "open";
  if (older.thing === newer.thing) return "number";
  // "Captain's dog is 12" and "Captain's cat is 5".
  return denied.length === 0 && [onlyOld, onlyNew].every((only) => only.length > 1)
    ? "both"
    : "open";
}
