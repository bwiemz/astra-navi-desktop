import { contentWords, sharedWordShare } from "../memoryProvenance.ts";
import { mayDisagree, negationCount } from "../polarity.ts";
import {
  compareOpenings,
  DETERMINERS,
  FILLER,
  fold,
  TIME_WORDS,
  withRolesOf,
  wordSet,
  wordsOf,
} from "./noteParties.ts";
import { placeKinds } from "./placeNames.ts";

/**
 * How an older note stands to one that is saved without naming the note it corrects. Taking
 * its place makes her forget it, so it has to be plain that both speak of the same matter.
 */

/** How much two notes must share before a denial in one can be about the other. */
const SAME_STATEMENT_SHARE = 0.6;
const RELATED_WORD_SHARE = 0.45;

/** The names in a text, but for the word that opens it. */
function namesInside(text: string): string[] {
  return [...text.matchAll(/(?<=[\p{L}\p{N},] )\p{Lu}[\p{L}\p{N}-]*/gu)].map((match) => match[0]);
}

const OCCASION =
  /\b(?:(?:at|from)\s+(?:work|home|school)|(?:at|in|from)\s+the\s+(?:office|mornings?|evenings?)|(?:at|on|during)\s+(?:the\s+)?(?:weekends?|weekdays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?))\b/giu;

/**
 * True when a denial is about another occasion than the older note, so that both can hold: each
 * has a name or a day the other lacks ("plays tennis on Monday" beside "does not play tennis on
 * Friday"), or it holds only somewhere ("speaks Spanish" beside "does not speak it at work").
 */
function onAnotherOccasion(oldText: string, newText: string): boolean {
  const older = oldText.toLowerCase();
  const onlyThen = deniedPart(newText).toLowerCase().match(OCCASION) ?? [];
  if (onlyThen.some((occasion) => !older.includes(occasion.split(/\s/).at(-1) ?? ""))) return true;
  const particulars = (text: string): string[] => [
    ...namesInside(text).flatMap((name) => [...contentWords(name)]),
    ...(text.match(/\p{L}+/gu) ?? []).map(fold).filter((word) => TIME_WORDS.has(word)),
  ];
  const lacks = (text: string, words: readonly string[]): boolean => {
    const has = new Set([...contentWords(text), ...(text.match(/\p{L}+/gu) ?? []).map(fold)]);
    return words.some((word) => !has.has(word));
  };
  return lacks(oldText, particulars(newText)) && lacks(newText, particulars(oldText));
}

/** Words two notes may put differently and still speak of the same thing. */
const REWORDED = contentWords(
  "like love enjoy prefer hate dislike avoid want need use have own keep never without rarely " +
    "hardly longer anymore actually currently really still quit stop stopped gave",
);
const WHY = /\b(?:because|since|due\s+to|after|for\s+(?:\p{L}+\s+){0,2}(?:reasons?|health))\b.*/iu;
const NEXT_STATEMENT =
  /[,;.]\s|\bbut\b|\band\s+(?=(?:now|no|not|never|does|do|is|are|has|have)\b)/i;

/** What a denial denies, without the reason or what holds in its place. */
function deniedPart(text: string): string {
  const parts = text
    .replace(WHY, "")
    .split(NEXT_STATEMENT)
    .filter((part) => negationCount(part) > 0);
  return parts.length > 0 ? parts.join(" ") : text;
}

/** True when the first text, or what it denies, speaks of something the second one does not. */
function saysMore(text: string, than: string, addressTerms: readonly string[]): boolean {
  const known = contentWords(deniedPart(than), addressTerms);
  return [...contentWords(deniedPart(text), addressTerms)].some(
    (word) => !word.startsWith("_") && !known.has(word) && !REWORDED.has(word),
  );
}

/**
 * The newer text with the forms the older one uses: `contentWords` keeps "study" and "studies",
 * or "go" and "goes", apart.
 */
function withFormsOf(oldText: string, newText: string): string {
  const old = new Set(oldText.toLowerCase().match(/\p{L}+/gu));
  return newText.replace(/(?<!\p{L})\p{Ll}+(?!\p{L})/gu, (word) => {
    if (old.has(word)) return word;
    const forms = [`${word}es`, word.replace(/y$/, "ies"), word.replace(/ies$/, "y")];
    return [...forms, word.replace(/es$/, "")].find((form) => old.has(form)) ?? word;
  });
}

const DENIAL =
  /(?:(?<![\p{L}\p{N}])(?:not|never|no\s+longer|instead\s+of|rather\s+than)|(?<=\p{L}n)['’]t)\s+((?:(?!\b(?:but|because)\b)[^,.;:!?\n]|(?<=\d)[.,:](?=\d)){1,60})/giu;

const isMark = (word: string): boolean => word.startsWith("_");
/** "Flying" and "flies" are cut to "fly" and "fli". */
const stemOf = (word: string): string => word.replace(/i$/, "y");

/** The words he says are wrong ("not Tuesday", "I don't live there"), and what else he says. */
function readDenials(text: string): { denied: Set<string>; rest: string } {
  const denied = new Set<string>();
  const rest = text.replace(DENIAL, (_whole, what: string) => {
    for (const word of contentWords(what)) if (!isMark(word)) denied.add(stemOf(word));
    return " ";
  });
  return { denied, rest };
}

const NUMBER_WORDS = wordSet(
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
    "fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty " +
    "ninety hundred thousand once twice half",
);
const isTimeWord = (word: string): boolean => TIME_WORDS.has(word) || TIME_WORDS.has(`${word}s`);
const isAmount = (word: string): boolean =>
  /\d/.test(word) || NUMBER_WORDS.has(word) || isTimeWord(word) || /^[ap]m$/.test(word);

/** Verbs that only say someone has, uses or does a thing, or no longer: "drives", "sold". */
const ENDING =
  "left|quit|sold|cancell?ed|returned|finished|completed|dropped|lost|broke|stopped|gave";
const HAS_OR_HAD = new RegExp(
  String.raw`^(?:uses?|using|runs?|running|drives?|driving|owns?|plays?|playing|works?|working|lives?|living|prefers?|keeps?|up|off|${ENDING})$`,
);
const IS_OVER = new RegExp(String.raw`\b(?:${ENDING})\b`, "i");
const A_HOME = /\b(?:liv(?:es?|ing)|based|home)\b/i;

interface FirstThing {
  /** As `contentWords` writes them. */
  words: ReadonlySet<string>;
  /** True after "the", "his" or "Captain's": a thing of a kind, where "Kim" or "Acme" is none. */
  determined: boolean;
}

/** Tells one thing from another of its kind, though it says little by itself. */
const WHICH_ONE = /^(?:new|old|main)$/;

/** What a note is about: "Captain's gaming PC", "a blue BMW", "Acme" where he works. */
function firstThing(text: string, addressTerms: readonly string[]): FirstThing {
  const words = new Set<string>();
  let determined = false;
  for (const raw of wordsOf(text)) {
    const word = fold(raw);
    const said = contentWords(raw, addressTerms);
    const isJoint =
      DETERMINERS.has(word) || (FILLER.has(word) && !WHICH_ONE.test(word)) || said.size === 0;
    if (words.size > 0 && isJoint) break;
    if (DETERMINERS.has(word) || (said.size === 0 && word.endsWith("'s"))) determined = true;
    if (isJoint || (words.size === 0 && HAS_OR_HAD.test(word))) continue;
    for (const one of said) words.add(one);
  }
  return { words, determined };
}

/** "Captain's car insurance" and "his house insurance" are two things of a kind. */
function areTwoOfAKind(
  older: FirstThing,
  newer: FirstThing,
  oldWords: ReadonlySet<string>,
  newWords: ReadonlySet<string>,
  wrong: ReadonlySet<string>,
): boolean {
  if (!older.determined || !newer.determined) return false;
  const kind = [...older.words].find((word) => newer.words.has(word));
  if (kind === undefined) return false;
  const which = ({ words }: FirstThing): string[] => [...words].slice(0, [...words].indexOf(kind));
  const [one, other] = [which(older), which(newer)];
  if (one.length === 0 || other.length === 0) return false;
  // "The Brother printer, not the HP": he says that it was the wrong one.
  if (one.some((word) => wrong.has(stemOf(word)))) return false;
  // "Dentist appointment" and "doctor appointment" at the same time are one, put right.
  const besides = (words: ReadonlySet<string>, thing: FirstThing): string =>
    [...words]
      .filter((word) => !thing.words.has(word))
      .sort()
      .join(" ");
  return besides(oldWords, older) !== besides(newWords, newer);
}

/** A text without some of its words, for telling whether two say the same but for those. */
function without(text: string, words: ReadonlySet<string>): string {
  return wordsOf(text)
    .filter((raw) => !DETERMINERS.has(fold(raw)))
    .filter((raw) => ![...contentWords(raw)].some((word) => words.has(word)))
    .map(fold)
    .join(" ");
}

/** The words before the one that holds `word`, in lower case: "captain has" before "Spanish". */
function leadInto(text: string, word: string, addressTerms: readonly string[]): string | null {
  const before: string[] = [];
  for (const raw of wordsOf(text)) {
    if (contentWords(raw, addressTerms).has(word)) return before.join(" ");
    before.push(fold(raw));
  }
  return null;
}

/**
 * Tells whether a name that two notes share is what both are about. "Captain's MRI is on
 * Tuesday" and "... on Thursday" speak of the same MRI, but "Captain moved to Paris" says
 * nothing of "Captain's bank is in Paris", nor "Captain's dentist is Kim" of his boss Kim.
 */
function sharesNamedThing(
  names: readonly string[],
  older: FirstThing,
  newer: FirstThing,
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
): boolean {
  return names.some((name) => {
    // The day two things are on makes them no one thing.
    if (isTimeWord(name)) return false;
    if (leadInto(oldText, name, addressTerms) === leadInto(newText, name, addressTerms)) {
      return true;
    }
    if (!older.words.has(name) || !newer.words.has(name)) return false;
    const isPlace = placeKinds(name).length > 0;
    if (older.determined && newer.determined && !isPlace) return true;
    // "Captain left Acme" speaks against "works at Acme", as "left Oslo" does against a home.
    return IS_OVER.test(newText) && (!isPlace || A_HOME.test(oldText));
  });
}

export interface NoteStanding {
  /** They are about different people, or about several people and one of them. */
  someoneElse: boolean;
  /** They have enough words in common to be about one matter. */
  related: boolean;
  /** The newer one denies what the older one says. */
  denied: boolean;
  /** Both speak of one matter, so a correction can only mean that the older one was wrong. */
  sameMatter: boolean;
  /** He said himself that what the older one says is wrong: "not Tuesday". */
  corrected: boolean;
}

const UNRELATED: NoteStanding = {
  someoneElse: false,
  related: false,
  denied: false,
  sameMatter: false,
  corrected: false,
};

/**
 * Compares an older note with a new one. Words in common are not enough: "Captain's friend Jo
 * moved to Berlin" is about someone else than "Captain lives in Berlin", and a denial speaks
 * only against a note that says the same thing. `said` is his own message: when he says what
 * was wrong ("not Tuesday"), the note that says so is the one he means.
 */
export function standingOf(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
  said = "",
): NoteStanding {
  const openings = compareOpenings(oldText, newText, addressTerms);
  if (openings === "someone else") {
    return { ...UNRELATED, someoneElse: true };
  }
  const inOldWords = withFormsOf(oldText, withRolesOf(oldText, newText));
  const share = sharedWordShare(oldText, inOldWords, addressTerms);
  const oldWords = contentWords(oldText, addressTerms);
  const newWords = contentWords(inOldWords, addressTerms);
  const { denied: wrong } = readDenials(`${said}\n${inOldWords}`);
  const holds = contentWords(readDenials(inOldWords).rest, addressTerms);
  const changed = [...oldWords].filter((word) => !isMark(word) && !holds.has(word));
  const saysWhatWasWrong = changed.some((word) => wrong.has(stemOf(word)));
  // "Captain has a PS4" and "Captain has a PS5" have no word in common, but he said "not a PS4".
  const related =
    share >= RELATED_WORD_SHARE ||
    (saysWhatWasWrong &&
      without(oldText, new Set(changed)) ===
        without(inOldWords, new Set([...newWords].filter((word) => !oldWords.has(word)))));
  if (!related) return UNRELATED;
  const names = new Set(
    namesInside(`${oldText}\n${newText}`).flatMap((name) => [...contentWords(name)]),
  );
  const older = firstThing(oldText, addressTerms);
  const newer = firstThing(inOldWords, addressTerms);
  const denies = mayDisagree(newText, oldText);
  const inBoth = [...oldWords].filter((word) => newWords.has(word));
  const shared = inBoth.filter((word) => !names.has(word));
  const newSaysMore = saysMore(inOldWords, oldText, addressTerms);
  // "Uses Firefox at home" and "does not use Firefox at work" can both hold, and so can what is
  // said of "the main server" and "the backup server".
  const elsewhere =
    areTwoOfAKind(older, newer, oldWords, newWords, wrong) ||
    (denies &&
      (onAnotherOccasion(oldText, newText) ||
        (newSaysMore && saysMore(oldText, inOldWords, addressTerms))));
  // "Quit drinking coffee" speaks against "drinks coffee every morning", with every word it has.
  const sameStatement = share >= SAME_STATEMENT_SHARE || (shared.length > 1 && !newSaysMore);
  // "Not St. Mary's" corrects no note that only tells the day, nor "not Monday" one with a place.
  const isOtherDetail =
    !saysWhatWasWrong &&
    wrong.size > 0 &&
    changed.length > 0 &&
    (changed.every(isAmount)
      ? ![...wrong].some(isAmount)
      : !changed.some(isAmount) && [...wrong].every(isAmount));
  const isSameThing =
    openings === "renamed"
      ? wrong.size === 0
      : shared.length > 0 ||
        sharesNamedThing(
          inBoth.filter((word) => names.has(word)),
          older,
          newer,
          oldText,
          inOldWords,
          addressTerms,
        );
  const corrected = saysWhatWasWrong && !elsewhere;
  return {
    someoneElse: false,
    related,
    denied: sameStatement && denies && !elsewhere,
    sameMatter: corrected || (isSameThing && !elsewhere && !isOtherDetail),
    corrected,
  };
}
