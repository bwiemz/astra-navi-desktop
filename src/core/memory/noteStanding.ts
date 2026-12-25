import { contentWords, sharedWordShare } from "../memoryProvenance.ts";
import { mayDisagree, negationCount } from "../polarity.ts";
import {
  compareOpenings,
  DETERMINERS,
  FILLER,
  fold,
  isReported,
  namesWho,
  readTelling,
  TIME_WORDS,
  userNamesFrom,
  withRolesOf,
  wordSet,
  wordsOf,
} from "./noteParties.ts";
import { sentencesOf } from "./noteStatements.ts";
import { placeKinds } from "./placeNames.ts";

/**
 * How an older note stands to one that is saved without naming the note it corrects. Taking
 * its place makes her forget it, so it has to be plain that both speak of the same matter.
 */

/** How much two notes must share before a denial in one can be about the other. */
const SAME_STATEMENT_SHARE = 0.6;
const RELATED_WORD_SHARE = 0.45;

/** Tells of a word, as `contentWords` writes it, whether it names a place in one of the texts. */
function placesIn(texts: readonly string[]): (word: string) => boolean {
  const places = new Set(
    texts
      .flatMap(wordsOf)
      .filter((raw) => /^\p{Lu}/u.test(raw) && placeKinds(raw).length > 0)
      .flatMap((raw) => [...contentWords(raw)]),
  );
  return (word) => places.has(word);
}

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

const HEDGES = "longer anymore actually currently really still";
const HEDGE_WORDS = contentWords(HEDGES);
/** "I don't play anything" denies the cello, too. */
const ANY_AT_ALL = contentWords("anything anyone anybody anywhere either");
/** Words two notes may put differently and still speak of the same thing. */
const REWORDED = contentWords(
  `like love enjoy prefer hate dislike avoid want need use have own keep never without rarely ` +
    `hardly quit stop stopped gave ${HEDGES}`,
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

/** "Not only my sister" is none: it says that there is one more. */
const DENIAL =
  /(?:(?<![\p{L}\p{N}])(?:not|never|no\s+longer|instead\s+of|rather\s+than)|(?<=\p{L}n)['’]t)\s+(?!(?:only|just|merely)\b)((?:(?!\b(?:but|because)\b)[^,.;:!?\n]|(?<=\d)[.,:](?=\d)|(?<=\b(?:St|Dr|Mr|Mrs|Ms))\.){1,60})/giu;

const isMark = (word: string): boolean => word.startsWith("_");
/** "Flying" and "flies" are cut to "fly" and "fli". */
const stemOf = (word: string): string => word.replace(/i$/, "y");

interface Denials {
  /** Each denial as it stands: "on Tuesday" of "not on Tuesday". */
  phrases: readonly string[];
  /** The words of each: "tuesday". */
  denied: readonly ReadonlySet<string>[];
  /** What the text says besides. */
  rest: string;
}

function readDenials(text: string): Denials {
  const phrases: string[] = [];
  const denied: Set<string>[] = [];
  const rest = text.replace(DENIAL, (_whole, what: string) => {
    phrases.push(what);
    denied.push(new Set([...contentWords(what)].filter((word) => !isMark(word)).map(stemOf)));
    return " ";
  });
  return { phrases, denied, rest };
}

/** A sentence of his in which he denies something, with each denial. */
export interface DenyingSentence {
  sentence: string;
  phrases: readonly string[];
  denied: readonly ReadonlySet<string>[];
}

/** "My sister doesn't live in Bern": what he denies of whom. */
interface DeniedOf {
  who: string;
  what: string;
}

const CLAUSE_END = /[,;:!?\n]|\.(?=\s|$)|(?<![\p{L}\p{N}])(?:but|because|while)(?![\p{L}\p{N}])/iu;
const DENIED_OF =
  /^(.{1,60}?)(?:\s+|['’](?=(?:m|re|s)\s))(?:do|does|did|is|are|am|m|re|s|was|were|has|have|had|ca|can|could|wo|will|would)(?:n['’]t|\s+(?:not|never|no\s+longer))(?!\p{L})(.*)$/iu;

/** "My sister" of "my brother lives in Bern and my sister" (doesn't), but not "I" of "Mia and I". */
const AFTER_A_STATEMENT = /^(?:\S+\s+){4,}and\s+(.+)$/iu;

const LEAD_IN = /^\W*(?:(?:no|actually|sorry|oh|wait|hey|well|and|but|so)\b\W*)+/i;
/** Whoever denies more in one message is not putting one note right; it may be a pasted text. */
const DENIALS_READ = 20;

/** What matters in his own message for telling which older note he puts right. */
export interface OwnerMessage {
  denials: readonly DenyingSentence[];
  deniedOf: readonly DeniedOf[];
  /** The words of "my fridge is a Samsung too": what he said of the other thing still holds. */
  additions: readonly ReadonlySet<string>[];
}

/** "Also, ..." only goes on to something else, so it needs a word before it. */
const ADDS_TO_IT =
  /(?<=[\p{L}\p{N}]['’]?\p{L}{0,2}\s)also\b|\b(?:(?:too|as\s+well)\s*(?:[.,;!?]|$)|as\s+well\s+as\b)/iu;
const NOT_ONLY = /(?:\bnot|n['’]t)\s+(?:only|just|merely)\b/iu;
/** "I prefer coffee, my wife does too" adds nothing to what he prefers; "I do, too" is one. */
const PART_OF_A_SENTENCE = /[,;](?!\s*(?:too|also|as\s+well)\b)|\sand\s/iu;

/** The parts of a sentence that say that something holds of one more. */
function additionsIn(sentence: string): string[] {
  if (NOT_ONLY.test(sentence)) return [sentence];
  if (!ADDS_TO_IT.test(sentence)) return [];
  return sentence.split(PART_OF_A_SENTENCE).filter((part) => ADDS_TO_IT.test(part));
}

/** Reads his message once for all the notes it is held against. */
export function readOwnerMessage(said: string): OwnerMessage {
  const denials: DenyingSentence[] = [];
  const deniedOf: DeniedOf[] = [];
  const additions: ReadonlySet<string>[] = [];
  for (const sentence of sentencesOf(said)) {
    for (const part of additionsIn(sentence).slice(0, DENIALS_READ - additions.length)) {
      additions.push(contentWords(part));
    }
    const { phrases, denied } = readDenials(sentence);
    if (denied.length > 0) {
      denials.push({
        sentence: sentence.replace(LEAD_IN, ""),
        phrases: phrases.slice(0, DENIALS_READ),
        denied: denied.slice(0, DENIALS_READ),
      });
    }
    for (const clause of sentence.split(CLAUSE_END)) {
      const [, who, what] = DENIED_OF.exec(clause.trim().replace(LEAD_IN, "")) ?? [];
      if (who === undefined || what === undefined) continue;
      deniedOf.push({ who: AFTER_A_STATEMENT.exec(who)?.[1] ?? who, what });
    }
    if (denials.length >= DENIALS_READ || deniedOf.length >= DENIALS_READ) break;
  }
  return { denials, deniedOf: deniedOf.slice(0, DENIALS_READ), additions };
}

const NUMBERS =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
  "fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty " +
  "ninety hundred thousand once twice half";
/** As he writes them and as `contentWords` does. */
const NUMBER_WORDS: ReadonlySet<string> = new Set([...wordSet(NUMBERS), ...contentWords(NUMBERS)]);
const isTimeWord = (word: string): boolean => TIME_WORDS.has(word) || TIME_WORDS.has(`${word}s`);
const isAmount = (word: string): boolean =>
  /\d/.test(word) || NUMBER_WORDS.has(word) || isTimeWord(word) || /^[ap]m$/.test(word);
/** A day, a month or a year, on each of which he can do the same. */
const isDate = (word: string): boolean => isTimeWord(word) || /^(?:19|20)\d\d$/.test(word);

/** Verbs that only say someone has, uses or does a thing, or no longer: "drives", "sold". */
const ENDING =
  "left|quit|sold|cancell?ed|returned|finished|completed|dropped|deleted|lost|broke|stopped|gave";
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

/** The same said of two things: "his Kindle is in the car" and "his wallet is in the car". */
function saySameOfTwo(
  older: FirstThing,
  newer: FirstThing,
  oldWords: ReadonlySet<string>,
  newWords: ReadonlySet<string>,
): boolean {
  if (!older.determined || !newer.determined) return false;
  if ([...older.words].some((word) => newer.words.has(word))) return false;
  const rest = [...oldWords].filter((word) => !older.words.has(word));
  return (
    rest.length > 0 &&
    rest.every((word) => newWords.has(word) && !newer.words.has(word)) &&
    [...newWords].every((word) => newer.words.has(word) || oldWords.has(word))
  );
}

/** A text without some of its words, for telling whether two say the same but for those. */
function without(text: string, words: ReadonlySet<string>): string {
  return wordsOf(text)
    .filter((raw) => !DETERMINERS.has(fold(raw)))
    .filter((raw) => ![...contentWords(raw)].some((word) => words.has(stemOf(word))))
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
  const isPlace = placesIn([oldText, newText]);
  return names.some((name) => {
    // The day two things are on makes them no one thing.
    if (isTimeWord(name)) return false;
    if (leadInto(oldText, name, addressTerms) === leadInto(newText, name, addressTerms)) {
      return true;
    }
    if (!older.words.has(name) || !newer.words.has(name)) return false;
    if (older.determined && newer.determined && !isPlace(name)) return true;
    // "Captain left Acme" speaks against "works at Acme", as "left Oslo" does against a home.
    return IS_OVER.test(newText) && (!isPlace(name) || A_HOME.test(oldText));
  });
}

/** The words of a note in order, but for its amounts: "has 16 GB of RAM" is "gb ram". */
function tellingInOrder(text: string, addressTerms: readonly string[]): string[] {
  return wordsOf(text)
    .filter((raw) => !isAmount(fold(raw)))
    .flatMap((raw) => [...contentWords(raw, addressTerms)])
    .filter((word) => !isMark(word) && !HEDGE_WORDS.has(word));
}

/**
 * What is left of each of two notes without the words they begin and end with alike: "bought"
 * and "leased" of "bought a BMW" and "leased a BMW".
 */
function whereTheyDiffer(older: readonly string[], newer: readonly string[]): [string[], string[]] {
  const length = Math.min(older.length, newer.length);
  let start = 0;
  while (start < length && older[start] === newer[start]) start += 1;
  let end = 0;
  while (end < length - start && older.at(-1 - end) === newer.at(-1 - end)) end += 1;
  return [older.slice(start, older.length - end), newer.slice(start, newer.length - end)];
}

/** True for "with Kim" and "in Paris", but not for "a BMW" or "reads Dune". */
function isWithOrAt(text: string, name: string, addressTerms: readonly string[]): boolean {
  const words = wordsOf(text);
  const at = words.findIndex((raw) => contentWords(raw, addressTerms).has(name));
  return /^(?:in|at|on|with|for|from|to|near)$/.test(fold(words[at - 1] ?? ""));
}

/** True when each text tells of the user himself, and not of a thing of his. */
function areOfHim(texts: readonly string[], addressTerms: readonly string[]): boolean {
  const userNames = userNamesFrom(addressTerms);
  return texts.every((text) => {
    const telling = readTelling(text, userNames);
    return telling?.who === null && !telling.ofHisThing;
  });
}

/** True for "Kim lent him a drill" and "Jo lent him a drill": each opens with another name. */
function openWithTwo(oldText: string, newText: string, addressTerms: readonly string[]): boolean {
  const [older, newer] = [oldText, newText].map((text) =>
    [...contentWords(wordsOf(text)[0] ?? "", addressTerms)].join(" "),
  );
  return Boolean(older) && Boolean(newer) && older !== newer;
}

/** True when both tell that he does the same: "likes Muse" and "likes Blur". */
function doesAlso(oldText: string, newText: string, addressTerms: readonly string[]): boolean {
  const [older] = tellingInOrder(oldText, addressTerms);
  const [newer] = tellingInOrder(newText, addressTerms);
  return older !== undefined && older === newer && areOfHim([oldText, newText], addressTerms);
}

/**
 * True when two notes that share nothing but a name say the same but for one word or an amount:
 * "Captain has 16 GB of RAM" and "... 32 GB of RAM", "bought a BMW" and "leased a BMW". Not so
 * for whom or where he does something: he can live in Paris and work there, too.
 */
function differInOneWord(
  names: readonly string[],
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
): boolean {
  const older = tellingInOrder(oldText, addressTerms);
  const newer = tellingInOrder(newText, addressTerms);
  const [was, is] = whereTheyDiffer(older, newer);
  if (was.length + is.length === 0) return true;
  if (was.length > 1 || is.length > 1) return false;
  const both = [oldText, newText];
  if (!areOfHim(both, addressTerms)) return false;
  const differing = [...was, ...is];
  if (differing.every((word) => REWORDED.has(word))) return true;
  const things = names.filter((name) => !isTimeWord(name));
  const isPlace = placesIn(both);
  // "In Rome in March" and "in Milan in March": he is in one of them.
  if (things.length === 0) return differing.length === 2 && differing.every(isPlace);
  // "Cancelled Spotify" also puts right that he "subscribed to Spotify".
  const mayBeBoth = (IS_OVER.test(newText) ? [newText] : both).filter((text) =>
    things.every((name) => isPlace(name) || isWithOrAt(text, name, addressTerms)),
  );
  return mayBeBoth.length === 0;
}

export interface NoteStanding {
  /** They are about different people, or about several people and one of them. */
  someoneElse: boolean;
  /** They have enough words in common to be about one matter. */
  related: boolean;
  /** Both can be true: he says "too", or they are about two things of a kind. */
  bothHold: boolean;
  /** The newer one denies what the older one says. */
  denied: boolean;
  /** Both speak of one matter, so a correction can only mean that the older one was wrong. */
  sameMatter: boolean;
  /** They are alike but for what he says is wrong, so he need not say "actually" as well. */
  corrected: boolean;
}

/** Within a new note: "Captain's brother lives in Bern, not his sister". */
const WHO_IT_IS_NOT =
  /(?:,\s*(?:and\s+)?not|\s+instead\s+of|\s+rather\s+than)\s[^,.;:]*(?:,|[.\s]*$)/giu;

/**
 * True when he names the one an older note is about as the wrong one, and the new note says the
 * same of another: "my brother lives in Bern, not my sister", or "my wife speaks Italian, I
 * don't". What else is known of his sister still holds.
 */
function namesTheWrongOne(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
  { denials, deniedOf }: OwnerMessage,
): boolean {
  if (denials.length === 0 && deniedOf.length === 0) return false;
  const nowSaid = newText.replace(WHO_IT_IS_NOT, "");
  if (mayDisagree(nowSaid, oldText)) return false;
  const userNames = userNamesFrom(addressTerms);
  const older = readTelling(oldText, userNames);
  if (!older) return false;
  const told = (text: string): string[] =>
    [...contentWords(text, addressTerms)].filter((word) => !isMark(word));
  const wasTold = new Set(told(older.says));
  const isNamed =
    denials.some(({ phrases }) => phrases.some((one) => namesWho(one, older, userNames) > 0)) ||
    deniedOf.some(
      ({ who, what }) =>
        namesWho(who, older, userNames) === wordsOf(who).length &&
        told(withFormsOf(oldText, what)).every(
          (word) => wasTold.has(word) || HEDGE_WORDS.has(word) || ANY_AT_ALL.has(word),
        ),
    );
  if (!isNamed) return false;
  const inOldWords = withFormsOf(oldText, nowSaid);
  const isTold = told(readTelling(inOldWords, userNames)?.says ?? "");
  const all = new Set(told(inOldWords));
  return (
    (wasTold.size > 0 && [...wasTold].every((word) => all.has(word))) ||
    (isTold.length > 0 && isTold.every((word) => wasTold.has(word)))
  );
}

const QUOTES = /["\u201c\u201d\u201e\u00ab\u00bb>]/;
const SAYS_ONE = /\bone\b/i;

/**
 * True when a note differs from the older one only by a denial, by "one", or in that it is about
 * him, and he says just that in this message: "Actually I don't like jazz", "I play chess, not my
 * wife". Such a note has no word the older one lacks, and so none that shows the change is his.
 * No other word may stand beside it: "my wife doesn't like jazz" and "I don't like jazz before
 * noon" say something else. Nor is it known who speaks in a message that quotes or reports
 * someone.
 */
export function saysTheChange(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
  message: string,
  said: OwnerMessage,
): boolean {
  const userNames = userNamesFrom(addressTerms);
  const note = readTelling(newText, userNames);
  if (!note) return false;
  const told = (text: string): string =>
    [...contentWords(text, addressTerms)]
      .filter((word) => !isMark(word) && !HEDGE_WORDS.has(word))
      .sort()
      .join(" ");
  const asNoted = told(newText);
  const nowOne = SAYS_ONE.test(newText) && !SAYS_ONE.test(oldText);
  const isChange =
    nowOne ||
    mayDisagree(newText, oldText) ||
    (told(readTelling(oldText, userNames)?.says ?? "") === asNoted &&
      namesTheWrongOne(oldText, newText, addressTerms, said));
  if (!isChange) return false;
  const sentences = sentencesOf(message);
  if (sentences.some((one) => QUOTES.test(one) || isReported(one, userNames))) return false;
  return sentences
    .filter((one) => !one.endsWith("?"))
    .flatMap((one) => one.split(CLAUSE_END))
    .map((clause) => clause.trim().replace(LEAD_IN, ""))
    .some(
      (clause) =>
        namesWho(clause, note, userNames) > 0 &&
        told(withFormsOf(newText, clause)) === asNoted &&
        negationCount(clause) % 2 === negationCount(newText) % 2 &&
        (!nowOne || SAYS_ONE.test(clause)),
    );
}

/**
 * True when two notes plainly are about different people, or about several and one of them, and
 * he does not name the older one's as the wrong one.
 */
export function isAboutAnother(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
  said: OwnerMessage,
): boolean {
  return (
    compareOpenings(oldText, newText, addressTerms) === "someone else" &&
    !namesTheWrongOne(oldText, newText, addressTerms, said)
  );
}

const NOTHING_SAID: OwnerMessage = { denials: [], deniedOf: [], additions: [] };
const UNRELATED: NoteStanding = {
  someoneElse: false,
  related: false,
  bothHold: false,
  denied: false,
  sameMatter: false,
  corrected: false,
};

/**
 * Compares an older note with a new one. Words in common are not enough: "Captain's friend Jo
 * moved to Berlin" is about someone else than "Captain lives in Berlin", and a denial speaks
 * only against a note that says the same thing. `said` is his own message: when he says what was
 * wrong ("not Tuesday"), the note that says so is the one he means.
 */
export function standingOf(
  oldText: string,
  newText: string,
  addressTerms: readonly string[],
  said: OwnerMessage = NOTHING_SAID,
): NoteStanding {
  const openings = compareOpenings(oldText, newText, addressTerms);
  if (openings !== "open" && namesTheWrongOne(oldText, newText, addressTerms, said)) {
    return { ...UNRELATED, related: true, sameMatter: true, corrected: true };
  }
  if (openings === "someone else") {
    return { ...UNRELATED, someoneElse: true };
  }
  const inOldWords = withFormsOf(oldText, withRolesOf(oldText, newText));
  const share = sharedWordShare(oldText, inOldWords, addressTerms);
  const oldWords = contentWords(oldText, addressTerms);
  const newWords = contentWords(inOldWords, addressTerms);
  const inNote = readDenials(inOldWords);
  const holds = contentWords(inNote.rest, addressTerms);
  const changed = [...oldWords].filter((word) => !isMark(word) && !holds.has(word)).map(stemOf);
  // "My wife doesn't like sushi" says nothing about a note that he likes it.
  const isOfThisNote = ({ sentence }: DenyingSentence): boolean =>
    compareOpenings(oldText, sentence, addressTerms) !== "someone else";
  const isDenied = (words: ReadonlySet<string>): boolean => changed.some((word) => words.has(word));
  const deniesIt = said.denials.filter((one) => one.denied.some(isDenied) && isOfThisNote(one));
  const denials = [...deniesIt.flatMap(({ denied }) => denied), ...inNote.denied];
  const wrong = new Set(denials.flatMap((words) => [...words]));
  const saysWhatWasWrong = changed.some((word) => wrong.has(word));
  // "Captain has a PS4" and "Captain has a PS5" have no word in common, but he said "not a PS4"
  // and nothing else in them differs, unless it is the hour as well.
  const added = [...newWords].filter((word) => !oldWords.has(word)).map(stemOf);
  const isPutRight =
    saysWhatWasWrong &&
    changed.every((word) => wrong.has(word) || isAmount(word)) &&
    without(oldText, new Set(changed)) === without(inOldWords, new Set(added));
  const related = share >= RELATED_WORD_SHARE || isPutRight;
  if (!related) return UNRELATED;
  const names = new Set(
    namesInside(`${oldText}\n${newText}`).flatMap((name) => [...contentWords(name)]),
  );
  const older = firstThing(oldText, addressTerms);
  const newer = firstThing(inOldWords, addressTerms);
  const denies = mayDisagree(newText, oldText);
  const inBoth = [...oldWords].filter((word) => newWords.has(word));
  const shared = inBoth.filter((word) => !names.has(word));
  const sharedNames = inBoth.filter((word) => names.has(word));
  const newSaysMore = saysMore(inOldWords, oldText, addressTerms);
  // "Uses Firefox at home" and "does not use Firefox at work" can both hold, and so can what is
  // said of "the main server" and "the backup server".
  const isAnotherThing =
    older.determined &&
    newer.determined &&
    [...older.words].some((word) => !newer.words.has(word)) &&
    [...newer.words].some((word) => !older.words.has(word));
  const onlyNew = [...newWords].filter((word) => !isMark(word) && !oldWords.has(word));
  const isAddition = said.additions.some(
    (words) => onlyNew.length === 0 || onlyNew.some((word) => words.has(word)),
  );
  const elsewhere =
    (isAddition &&
      (isAnotherThing ||
        openings === "renamed" ||
        openWithTwo(oldText, inOldWords, addressTerms) ||
        // "I also hate Muse" and "I also don't like Muse" add nothing, and he has one age. "Also
        // on Friday, not on Monday" says itself what was wrong.
        (!denies &&
          !saysWhatWasWrong &&
          onlyNew.length > 0 &&
          onlyNew.every((word) => !isAmount(word) || isDate(word)) &&
          doesAlso(oldText, inOldWords, addressTerms)))) ||
    areTwoOfAKind(older, newer, oldWords, newWords, wrong) ||
    (denies &&
      (onAnotherOccasion(oldText, newText) ||
        (newSaysMore && saysMore(oldText, inOldWords, addressTerms))));
  // "Quit drinking coffee" speaks against "drinks coffee every morning", with every word it has.
  const sameStatement = share >= SAME_STATEMENT_SHARE || (shared.length > 1 && !newSaysMore);
  // "Not St. Mary's" corrects no note that only tells the day, nor "not Monday" one with a place.
  const isOtherDetail = (): boolean => {
    if (saysWhatWasWrong || changed.length === 0) return false;
    const denied = [
      ...said.denials.filter(isOfThisNote).flatMap((one) => one.denied),
      ...inNote.denied,
    ];
    const others = denied.flatMap((words) => [...words]);
    if (others.length === 0) return false;
    return changed.every(isAmount)
      ? !others.some(isAmount)
      : !changed.some(isAmount) && others.every(isAmount);
  };
  const deniesNothing = said.denials.length === 0 && inNote.denied.length === 0;
  const isSameThing =
    openings === "renamed"
      ? // "My dentist is Kim, not Jo" denies Jo, and so not that Kim is his boss.
        deniesNothing
      : shared.length > 0 ||
        // "Actually the sofa is from IKEA": he had named the wrong thing.
        (deniesNothing && saySameOfTwo(older, newer, oldWords, newWords)) ||
        differInOneWord(sharedNames, oldText, inOldWords, addressTerms) ||
        sharesNamedThing(sharedNames, older, newer, oldText, inOldWords, addressTerms);
  // "I'm not free in May" does not say that his birthday is not in May.
  const inOld = new Set([...oldWords].map(stemOf));
  const deniesOldNote = denials.some(
    (words) => isDenied(words) && [...words].every((word) => inOld.has(word)),
  );
  return {
    someoneElse: false,
    related,
    bothHold: elsewhere,
    denied: sameStatement && denies && !elsewhere,
    sameMatter: !elsewhere && (saysWhatWasWrong || (isSameThing && !isOtherDetail())),
    corrected: isPutRight && deniesOldNote && !elsewhere,
  };
}
