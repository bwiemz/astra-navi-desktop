/**
 * Who a saved note is about: the user, "Captain's sister Anna", "Jo and his wife", or a thing
 * such as "the main workstation". Used to tell whether two notes can bear on each other at all
 * (see `noteSuccession.ts`), so every doubt is kept: a party that may be someone else is marked
 * unclear, and unclear parties are never taken to be the same.
 */

export const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/** Words notes use for the user himself. His own name is added when it is known. */
export const USER_WORDS = wordSet("captain user owner i we me us myself");
const SUBJECT_PRONOUNS = wordSet("he she they it who which someone somebody everyone");
const OTHERS_POSSESSIVES = wordSet("his her their its");
export const DETERMINERS = wordSet("a an the my our your his her their its this that");
/** "Captain's family moved" may or may not include him, nor is "the owner" plainly him. */
const PERHAPS_HIM = wordSet("family household owner new old");
/** His new girlfriend is not the one he had, though both are his girlfriend. */
const QUALIFIERS = wordSet("new old");
/** Several people under one word. One of them can move, or eat meat, without the others. */
const PLURALS = wordSet(
  "parents grandparents children sons daughters sisters brothers siblings cousins friends " +
    "colleagues neighbours",
);
const COLLECTIVES = wordSet("family household team crew band company group");
/** Relatives and friends of whom one may have many: "Captain's cousin" can be two people. */
const ONE_OF_MANY = wordSet("friend colleague neighbour cousin aunt uncle niece nephew client");

/** "Mia has a son" tells of Mia, while "Mia has (moved)" only leads up to the verb. */
const HELPING_VERBS = wordSet("am is are was were be been being has have had having");
/** Words that may stand between a helping verb and the one it helps. */
const ADVERBS = wordSet(
  "both all also just recently now finally later already currently presently officially " +
    "permanently actually still completely fully entirely since then",
);

export const TIME_WORDS = wordSet(
  "monday tuesday wednesday thursday friday saturday sunday weekend weekends weekday weekdays " +
    "january february march april may june july august september october november december " +
    "jan feb mar apr jun jul aug sep sept oct nov dec spring summer autumn fall winter " +
    "christmas easter noon midnight morning afternoon evening tonight today yesterday tomorrow " +
    "last this week weeks month months year years day days early late mid moment",
);

/** Words that say neither who a sentence is about nor anything else worth keeping. */
export const FILLER = wordSet(
  "a an the of in on at to for with from by as is are was were be been has have had having " +
    "and both all my our your his her their its that there here since then also just recently " +
    "now finally later already currently presently officially permanently actually still " +
    "completely fully entirely over back again together ago right about around main current " +
    "new old used",
);

/**
 * Words that may stand before a colon and only announce what follows: "Good news:". After any
 * other ("Anna wrote:", "Rumour:") it is not known who speaks, nor whether it is so.
 */
const ANNOUNCEMENTS = wordSet(
  "news update note info fyi fact reminder correction important good great big small quick " +
    "latest life personal home address location residence move moving",
);

interface Role {
  /** What one is to the user; a girlfriend and a wife are both his partner. */
  relation: string;
  /** "f" or "m" where the word tells, else empty. */
  sex: string;
  /** The word its synonyms are written as. */
  word: string;
}

/** Relation, sex where the word tells it, and the words: those of one entry mean the same. */
const ROLE_WORDS =
  "parent f mother mom mum mommy mummy mama|parent m father dad daddy papa|parent - parent|" +
  "parent - parents|grandparent f grandmother grandma granny|grandparent m grandfather grandpa|" +
  "grandparent - grandparents|stepparent f stepmother|stepparent m stepfather|" +
  "partner f wife|partner f girlfriend|partner f fiancee fiancée|partner m husband|" +
  "partner m boyfriend|partner m fiance fiancé|partner - partner spouse|ex - ex|" +
  "child m son|child f daughter|child - child kid|child - baby|child m sons|child f daughters|" +
  "child - children kids|stepchild m stepson|stepchild f stepdaughter|" +
  "sibling f sister|sibling m brother|sibling - sibling|sibling f sisters|sibling m brothers|" +
  "sibling - siblings|aunt - aunt|uncle - uncle|cousin - cousin|cousin - cousins|niece - niece|" +
  "nephew - nephew|friend - friend|friend - friends|boss - boss manager director supervisor|" +
  "colleague - colleague coworker co-worker teammate|colleague - colleagues coworkers teammates|" +
  "assistant - assistant|client - client|neighbour - neighbour neighbor|" +
  "neighbour - neighbours neighbors|flatmate - flatmate roommate housemate|" +
  "landlord m landlord|landlord f landlady|tenant - tenant|doctor - doctor|dentist - dentist|" +
  "therapist - therapist|lawyer - lawyer|accountant - accountant|teacher - teacher|" +
  "tutor - tutor|coach - coach trainer|nanny - nanny babysitter|dog - dog puppy|cat - cat kitten";

/** People (and pets) a note names by what they are to the user. */
const ROLES: ReadonlyMap<string, Role> = new Map(
  ROLE_WORDS.split("|").flatMap((entry) => {
    const [relation = "", sex = "", word = "", ...synonyms] = entry.split(" ");
    const role: Role = { relation, sex: sex === "-" ? "" : sex, word };
    return [word, ...synonyms].map((each): [string, Role] => [each, role]);
  }),
);

export type Sameness = "same" | "different" | "unsure";

/** A mum is the mother; a girlfriend may be the wife by now, and a kid is a son or a daughter. */
function compareRoles(a: Role, b: Role): Sameness {
  if (a === b) return "same";
  const sexesDiffer = a.sex !== "" && b.sex !== "" && a.sex !== b.sex;
  return a.relation === b.relation && !sexesDiffer ? "unsure" : "different";
}

export function wordsOf(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*['’]?/gu) ?? [];
}

export function fold(word: string): string {
  return word
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/'(?:ve|m|d|ll|re)$/, "")
    .replace(/(?<=s)'$/, "'s")
    .replace(/'$/, "");
}

export const withoutOwner = (word: string): string => word.replace(/'s$/, "");

/** Lower case, and one word for all that mean the same relative ("mum's" is "mother's"). */
function plainWord(word: string): string {
  const role = ROLES.get(withoutOwner(word));
  return role ? role.word + (word.endsWith("'s") ? "'s" : "") : word;
}

function isFiller(word: string): boolean {
  return FILLER.has(word) || isTime(word);
}

function isTime(word: string): boolean {
  return TIME_WORDS.has(word) || /^[\d.-]+(?:st|nd|rd|th)?$/.test(word);
}

const isCapital = (raw: string | undefined): boolean => /^\p{Lu}/u.test(raw ?? "");

/** The names in `address` that single him out: "Boss" or "my friend" may as well be another. */
export function namesIn(address: string): string[] {
  return wordsOf(address)
    .map(fold)
    .filter((word) => word.length > 1 && !isFiller(word) && !ROLES.has(word));
}

/** Every word for the user, with how she addresses him. */
export function userNamesFrom(addressTerms: readonly string[]): ReadonlySet<string> {
  return new Set([...USER_WORDS, ...addressTerms.flatMap(namesIn)]);
}

interface NoteWord {
  raw: string;
  word: string;
  /** True for a word that stands for the user, alone or as an owner ("Captain's"). */
  user: boolean;
  /** True after "the", "his", "Captain's", "new": one of a kind, not a name. */
  determined: boolean;
}

/** The words of a text, each with whether it means the user. */
function readWords(text: string, userNames: ReadonlySet<string>): NoteWord[] {
  let determined = false;
  let anyOne = false;
  return wordsOf(text).map((raw) => {
    const word = plainWord(fold(raw));
    const base = withoutOwner(word);
    // How he is addressed is a common word after "the", "his" or "Captain's" ("the skipper"),
    // and "a user" is any user.
    const isHim = USER_WORDS.has(base) ? !anyOne : userNames.has(base) && !determined;
    const read = { raw, word, user: isHim, determined };
    anyOne = word === "a" || word === "an";
    if (!FILLER.has(word) || DETERMINERS.has(word) || QUALIFIERS.has(word)) {
      determined = DETERMINERS.has(word) || QUALIFIERS.has(word) || word.endsWith("'s");
    }
    return read;
  });
}

/** The words of `text` that say something: no filler, no time, no word for the user. */
export function tellingWords(text: string, userNames: ReadonlySet<string>): Set<string> {
  return new Set(
    readWords(text, userNames)
      .filter(({ word, user }) => !user && !isFiller(word) && !SUBJECT_PRONOUNS.has(word))
      .map(({ word }) => word),
  );
}

/** Someone or something a sentence is about, by the words that single them out. */
export interface Party {
  /** Empty for the user himself. */
  words: ReadonlySet<string>;
  /** False when the words may stand for someone else: a pronoun, or more than a plain name. */
  clear: boolean;
  /** True when they may well include the user. */
  mayBeUser: boolean;
  /** True for a name with nothing to say whose it is ("Mia"). It could be the user's own. */
  bareName: boolean;
}

export const THE_USER: Party = {
  words: new Set(),
  clear: true,
  mayBeUser: true,
  bareName: false,
};
/** Someone the words do not tell: "He moved to Lisbon" can mean anyone they talked about. */
export const SOMEONE: Party = { ...THE_USER, clear: false };

/** Not told who: "he", or "the owner", who may as well be his landlord. */
export function maybeTheUser(party: Party): boolean {
  return (
    party !== THE_USER && party.mayBeUser && [...party.words].every((word) => PERHAPS_HIM.has(word))
  );
}

/** What a sentence says between two joints, when it names someone. */
interface Piece {
  party: Party;
  /** True when it tells something of whom it names: "Mia have a son", "his wife separated". */
  clause: boolean;
  /** An opening before a comma, such as "After ten years in Oslo" or "In the game". */
  opening: "aside" | "setting" | null;
  /** What joins it to the piece before. */
  joints: readonly string[];
}

const ASIDE =
  /^\W*(?:after|since|because|due|thanks|to|for|with|without|following|despite|as|when|once|like|unlike|besides)\b/i;
/** "In the game", "on paper", "in his head": what follows may be so only there. */
const SETTING = /^\W*(?:in|on|at|under|according)\b/i;

/** Reads who a few words name, or null when they name nobody ("last week", "has recently"). */
function readPiece(
  text: string,
  userNames: ReadonlySet<string>,
  hisIsClear: boolean,
  joints: readonly string[],
): Piece | null {
  const words: string[] = [];
  let named = false;
  let userOwns = false;
  let unclear = false;
  let allNames = true;
  let someoneNamed = false;
  let helped = false;
  let clause = false;
  let previous = "";
  for (const { raw, word, user, determined } of readWords(text, userNames)) {
    const owns = word.endsWith("'s");
    if (HELPING_VERBS.has(word)) helped = someoneNamed;
    else if (helped && !ADVERBS.has(word)) clause = true;
    if (user && !(word === "owner" && determined)) {
      if (owns) userOwns = true;
      else named = true;
    } else if (SUBJECT_PRONOUNS.has(withoutOwner(word))) {
      unclear = true;
    } else if (OTHERS_POSSESSIVES.has(word)) {
      if (!hisIsClear) unclear = true;
      allNames = false;
    } else if (
      !isFiller(word) ||
      (userOwns && isTime(word)) ||
      (QUALIFIERS.has(word) && !isTime(previous))
    ) {
      // "Captain's Friday" is a thing of his, not he himself.
      words.push(word);
      if (!isCapital(raw)) {
        allNames = false;
        // "Mia separated", but not "Mia and her kids" nor "his girlfriend Mia".
        if (someoneNamed && !ROLES.has(withoutOwner(word)) && !QUALIFIERS.has(word)) clause = true;
      }
    }
    if (!owns && (user || ROLES.has(word) || SUBJECT_PRONOUNS.has(word))) someoneNamed = true;
    if (!owns && isCapital(raw) && !isFiller(word)) someoneNamed = true;
    previous = word;
  }
  if (words.length === 0) {
    // "Captain's moved": the 's is "has".
    if (!named && !userOwns && !unclear) return null;
    return { party: unclear ? SOMEONE : THE_USER, clause, opening: null, joints };
  }
  words.push(withoutOwner(words.pop() ?? ""));
  const bareName = allNames && !userOwns && !words.some((word) => word.endsWith("'s"));
  const party: Party = {
    words: new Set(words),
    // The user named beside other words ("Captain says Jo") leaves open who is meant.
    clear: !unclear && !named,
    mayBeUser: named || bareName || words.every((word) => PERHAPS_HIM.has(word)),
    bareName,
  };
  const opening = ASIDE.test(text) ? "aside" : SETTING.test(text) ? "setting" : null;
  return { party, clause, opening, joints };
}

/** "Captain says Jo quit and moved to Lisbon": the mover is not the one the sentence opens with. */
const SOMEONE_ELSES_STORY =
  /\b(?:says?|said|tells?|told|thinks?|thought|heard?|hears|mention(?:s|ed)|knows?|knew|believes?|hopes?|wishes|asked|glad|happy|sad|sorry|worried|surprised|because|when|while|after|before|if|that|who|whose|whom|where)\b/i;

/** True when the words name a person besides the user: "is in touch with Kim", "has a brother". */
function namesAnother(text: string, userNames: ReadonlySet<string>): boolean {
  const words = readWords(text, userNames);
  return words.some(({ raw, word, user }, index) => {
    if (user) return false;
    if (ROLES.has(withoutOwner(word))) return true;
    const before = words[index - 1];
    // "at Siemens" and "a Volvo" are no people, nor is the rest of a longer name.
    const isPerson = !before || !/^(?:at|in|for|from|on|an?|the|his|her|my|our)$/.test(before.word);
    return isCapital(raw) && isPerson && !isCapital(before?.user ? "" : before?.raw);
  });
}

const JOINT = /\s*([,&()–—]|\b(?:and|then|but)\b)\s*/iu;
const isAnd = (joint: string): boolean => joint === "and" || joint === "&";
const inDoubt = (party: Party): Party => ({ ...party, clear: false });

/** The pieces that name someone, and what stands between the last of them and the verb. */
function readPieces(
  text: string,
  userNames: ReadonlySet<string>,
): { pieces: Piece[]; toVerb: string[] } {
  const pieces: Piece[] = [];
  let onlyUserSoFar = false;
  let joints: string[] = [];
  // Every other entry is what joins two pieces: a comma, a bracket or "and".
  text.split(JOINT).forEach((part, index) => {
    if (index % 2 === 1) {
      const before = pieces.at(-1);
      if (before && joints.length === 0 && part !== ",") before.opening = null;
      joints.push(part.toLowerCase());
      return;
    }
    const piece = readPiece(part, userNames, onlyUserSoFar, joints);
    if (!piece) return;
    const { words, clear } = piece.party;
    onlyUserSoFar = words.size === 0 && clear && (onlyUserSoFar || pieces.length === 0);
    pieces.push(piece);
    joints = [];
  });
  return { pieces, toVerb: joints };
}

const FIRST_PERSON = /\b(?:I|[Ww]e|[Mm]e|[Uu]s|[Mm]y|[Oo]ur)\b/;

/** True when words before a colon leave open who speaks after it, or whether it is so. */
function isReport(label: string, userNames: ReadonlySet<string>): boolean {
  return readWords(label, userNames).some(
    ({ word, user }) => !user && !isFiller(word) && !ANNOUNCEMENTS.has(word),
  );
}

/** True when a sentence gives what someone said or wrote: "Anna texted: we sold the flat." */
export function isReported(sentence: string, userNames: ReadonlySet<string>): boolean {
  const colon = sentence.lastIndexOf(":");
  return colon > 0 && isReport(sentence.slice(0, colon), userNames);
}

/**
 * Who does what the verb after `text` says; empty when the words name nobody. Those are the
 * ones named right before it: one, or several that share it ("Captain, Mia and the kids").
 * Whoever the sentence tells of earlier is not among them: "Captain and Mia are divorced and
 * she" (moved). When the verb may go with more than one of them, all are returned as unclear.
 *
 * `goesOn` says the sentence already told of a home: "... with Mia and now lives in Paris" is
 * about the same one. `reported` says an earlier sentence began to give someone's words.
 */
export function partiesBefore(
  text: string,
  userNames: ReadonlySet<string>,
  { goesOn = false, reported = false }: { goesOn?: boolean; reported?: boolean } = {},
): Party[] {
  // What follows a colon starts anew: "Captain: my brother" (moved).
  const parts = text.split(":");
  const said = parts
    .map((part, index) => ({ part, index, ...readPieces(part, userNames) }))
    .findLast((one) => one.pieces.length > 0);
  if (!said) return [];
  const parties = actors(said.part, said.pieces, said.toVerb, userNames, goesOn);
  const inDoubtHere =
    (reported && FIRST_PERSON.test(said.part)) ||
    isReport(parts.slice(0, said.index).join(" "), userNames);
  return inDoubtHere ? parties.map(inDoubt) : parties;
}

/** `partiesBefore` for the words after the last colon, as `readPieces` reads them. */
function actors(
  part: string,
  pieces: readonly Piece[],
  toVerb: readonly string[],
  userNames: ReadonlySet<string>,
  goesOn: boolean,
): Party[] {
  const last = pieces.at(-1);
  if (!last) return [];
  const subjects = pieces.filter((piece) => piece.opening === null);
  const everyone = (subjects.length > 0 ? subjects : pieces).map(({ party }) => party);
  if (toVerb.some((joint) => /^(?:and|then|but|&)$/.test(joint))) {
    if (goesOn) return last.clause && last.opening === null ? [inDoubt(last.party)] : [];
    // "Captain sold the flat and" (moved): "and" takes the verb back to the one who opens it.
    const opening = readWords(part, userNames).find(({ word }) => !isFiller(word));
    if (!opening?.user || opening.word.endsWith("'s")) {
      return pieces.length === 1 ? [last.party] : everyone.map(inDoubt);
    }
    const another =
      pieces.length > 1 || SOMEONE_ELSES_STORY.test(part) || namesAnother(part, userNames);
    return [another ? SOMEONE : THE_USER];
  }
  // "Captain, Mia and the kids": one "and", and any commas before it.
  let first = pieces.length - 1;
  let listed = false;
  for (; first > 0; first -= 1) {
    const { joints, clause } = pieces[first] ?? last;
    const before = pieces[first - 1] ?? last;
    listed ||= joints.some(isAnd);
    if (!listed || !joints.every((joint) => joint === "," || isAnd(joint))) break;
    if (clause || before.clause || before.opening !== null) break;
  }
  const movers = pieces.slice(first).map(({ party }) => party);
  const before = pieces[first - 1];
  const settled =
    before === undefined
      ? true
      : // A comma after them leaves open whom the verb goes with: "Captain has a sister, Anna,".
        toVerb.length === 0 && (before.clause || before.opening === "aside");
  if (!settled) {
    // "Captain, my brother" (moved), "Captain's sister, a nurse," (moved).
    const inSetting = pieces.some((piece) => piece.opening === "setting");
    const onlyHim = !inSetting && everyone.every((party) => party === THE_USER);
    return onlyHim ? [THE_USER] : everyone.map(inDoubt);
  }
  // "Captain and Jo's project" is one thing the two of them have.
  const shared = movers.findLastIndex(({ words }) =>
    [...words].some((word) => word.endsWith("'s")),
  );
  return movers.map((party, index) => (index < shared ? inDoubt(party) : party));
}

const TWO_PEOPLE: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["parents", ["mother", "father"]],
  ["grandparents", ["grandmother", "grandfather"]],
]);

interface OneOfThem {
  party: Party;
  /** True when a word for both of them named this one. */
  inBoth: boolean;
}

/** "His parents" are his mother and his father, who may each move alone. */
function oneByOne(party: Party): OneOfThem[] {
  for (const [both, each] of TWO_PEOPLE) {
    if (!party.words.has(both)) continue;
    return each.map((one) => ({
      party: {
        ...party,
        words: new Set([...party.words].map((word) => (word === both ? one : word))),
      },
      inBoth: true,
    }));
  }
  return [{ party, inBoth: false }];
}

function compareParties(a: Party, b: Party): Sameness {
  if (a.words.size === 0 && b.words.size === 0) return a.clear && b.clear ? "same" : "unsure";
  if (a.words.size === 0 || b.words.size === 0) {
    const [user, other] = a.words.size === 0 ? [a, b] : [b, a];
    return !user.clear || other.mayBeUser ? "unsure" : "different";
  }
  const shared = [...a.words].filter((word) => b.words.has(word));
  const [mine, theirs] = [readRoles(a), readRoles(b)];
  if (shared.length === a.words.size && shared.length === b.words.size) {
    const oneOfMany =
      mine.others.length === 0 && mine.roles.some(({ relation }) => ONE_OF_MANY.has(relation));
    return a.clear && b.clear && !oneOfMany ? "same" : "unsure";
  }
  const bothNamed = mine.others.length > 0 && theirs.others.length > 0;
  // "Sister Anna" and "sister Mia" each say what the other does not; "Anna" may be either.
  if (bothNamed) {
    return shared.some((word) => mine.others.includes(word)) ? "unsure" : "different";
  }
  if (mine.roles.length > 0 && theirs.roles.length > 0) {
    // His mother is not "Jo's mother".
    if ([...mine.others, ...theirs.others].some((word) => word.endsWith("'s"))) return "different";
    const alike = mine.roles.some((role) =>
      theirs.roles.some((other) => compareRoles(role, other) !== "different"),
    );
    return alike ? "unsure" : "different";
  }
  // Mia may be his wife; a parent is not called by name.
  const [roles, name] = mine.roles.length > 0 ? [mine.roles, b] : [theirs.roles, a];
  return name.bareName && !roles.some((role) => /parent$/.test(role.relation))
    ? "unsure"
    : "different";
}

function readRoles({ words }: Party): { roles: Role[]; others: string[] } {
  const roles: Role[] = [];
  const others: string[] = [];
  for (const word of words) {
    const role = ROLES.get(word);
    if (role) roles.push(role);
    else if (!QUALIFIERS.has(word)) others.push(word);
  }
  return { roles, others };
}

/** What to look a party up by: its names, else the words for what it is to the user. */
export function subjectsOf(party: Party): readonly string[] {
  if (party.words.size === 0) return [party.clear ? "the user" : "anyone"];
  return oneByOne(party).flatMap((one) => {
    const { others } = readRoles(one.party);
    return others.length > 0 ? others : [...one.party.words];
  });
}

/** Whether a newer statement is about everyone an older one is about. */
export function sameParties(older: readonly Party[], newer: readonly Party[]): Sameness {
  const others = newer.flatMap(oneByOne);
  const found = older.flatMap(oneByOne).map((one): Sameness => {
    const each = others.map((other) => {
      const sameness = compareParties(one.party, other.party);
      // What is told of "his parents" may not hold for his mother alone.
      return sameness === "same" && other.inBoth && !one.inBoth ? "unsure" : sameness;
    });
    return each.includes("same") ? "same" : each.includes("unsure") ? "unsure" : "different";
  });
  if (found.length > 0 && found.every((one) => one === "same")) return "same";
  return found.some((one) => one !== "different") ? "unsure" : "different";
}

const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

interface OpeningPerson {
  role: Role | null;
  name: string | null;
  /** Whose relative it is, when not the user's own: "kim" for "Kim's mother". */
  of: string | null;
}

/** Whether a word goes on with what someone does, by its form: "moved", "doesn't", "will". */
const isVerbLike = (raw = ""): boolean =>
  /^(?:no|not|never|will|can|has|is|was|\p{Ll}+(?:s|ed|n't))$/u.test(raw);

/** Without "the" or "a" before it: "The neighbour's cat". */
function openingWords(text: string, userNames: ReadonlySet<string>): NoteWord[] {
  const words = readWords(text, userNames);
  return /^(?:the|an?)$/.test(words[0]?.word ?? "") ? words.slice(1) : words;
}

interface FoundPerson {
  person: OpeningPerson;
  /** How many of the words name that person. */
  until: number;
}

function findPerson(words: readonly NoteWord[]): FoundPerson | null {
  const [first, second] = words;
  if (!first) return null;
  const roleAt = (index: number): Role | null => {
    const [word, next] = [words[index], words[index + 1]];
    // "Captain's Brother printer" is no brother of his.
    const isBrand =
      index > 0 &&
      /^\p{Lu}[^'’]*$/u.test(word?.raw ?? "") &&
      /^\p{Ll}/u.test(next?.raw ?? "") &&
      !isVerbLike(next?.raw);
    return isBrand ? null : (ROLES.get(withoutOwner(word?.word ?? "")) ?? null);
  };
  const nameAt = (index: number): string | null => {
    const found = words[index];
    return found && !found.user && isCapital(found.raw) && !isFiller(found.word)
      ? withoutOwner(found.word)
      : null;
  };
  const owned = (first.user && first.word.endsWith("'s")) || DETERMINERS.has(first.word);
  if (owned) {
    // "Captain's best friend Jo", "Captain's older sister".
    const at = [1, 2, 3].find((index) => roleAt(index) !== null);
    if (at === undefined) return null;
    const holder = words[at]?.word ?? "";
    if (!holder.endsWith("'s")) {
      const name = nameAt(at + 1);
      return { person: { role: roleAt(at), name, of: null }, until: at + (name ? 2 : 1) };
    }
    // "Captain's wife's BMW" is hers, and not her name; "his brother's wife" is not his brother.
    const relative = roleAt(at + 1);
    if (!relative) return { person: { role: roleAt(at), name: null, of: null }, until: at + 1 };
    const name = nameAt(at + 2);
    const person = { role: relative, name, of: withoutOwner(holder) };
    return { person, until: at + (name ? 3 : 2) };
  }
  if (first.user) return null;
  // "The neighbour's cat", "Jo moved", but not "Client project Atlas".
  if (!first.word.endsWith("'s") && !isVerbLike(second?.raw)) return null;
  if (roleAt(0)) return { person: { role: roleAt(0), name: null, of: null }, until: 1 };
  // "Zed is Captain's editor now" opens with a thing of his, not with another person.
  const name = words.some(({ user }) => user) ? null : nameAt(0);
  if (name === null) return null;
  const relative = first.word.endsWith("'s") ? roleAt(1) : null;
  if (!relative) return { person: { role: null, name, of: null }, until: 1 };
  const own = nameAt(2);
  return { person: { role: relative, name: own, of: name }, until: own ? 3 : 2 };
}

/** The person other than the user a note opens with ("Captain's friend Jo ..."), if any. */
export function openingPerson(text: string, userNames: ReadonlySet<string>): OpeningPerson | null {
  return findPerson(openingWords(text, userNames))?.person ?? null;
}

/** How a note stands to the person a question asks about. */
export type WhoseNote = "asked for" | "his own" | "someone else's";

export function whoseNote(
  text: string,
  question: string,
  userNames: ReadonlySet<string>,
): WhoseNote {
  const person = openingPerson(text, userNames);
  if (!person) return "his own";
  const words = readWords(question, userNames).map(({ word }) => withoutOwner(word));
  const isAskedFor = words.some((word) => {
    const role = ROLES.get(word);
    if (role && person.role && compareRoles(role, person.role) !== "different") return true;
    return word === person.name;
  });
  return isAskedFor && (person.of === null || words.includes(person.of))
    ? "asked for"
    : "someone else's";
}

/** True for a question about the user's own things, and not about what "she" or "they" did. */
export function asksAboutUser(question: string, userNames: ReadonlySet<string>): boolean {
  const words = readWords(question, userNames);
  return (
    words.some(({ word, user }) => user || /^(?:my|mine|our|ours)$/.test(word)) &&
    !words.some(({ word }) => /^(?:he|she|they|him|them|his|her|their)$/.test(word))
  );
}

interface OpeningPeople {
  /** "some of" for "One of Captain's sons", which tells of neither all of them nor a certain one. */
  count: "one" | "several" | "some of";
  /** True when the user is one of them. */
  user: boolean;
  /** The others, by every word that names them. */
  others: readonly string[];
}

const SOME_OF =
  /^\W*(?:only\s+)?(?:one|two|three|some|most|many|half|none|neither|either|each)\s+of\b/i;
/** Words that may stand between those a note opens with: "both Captain and his old friend". */
const BETWEEN_PEOPLE = wordSet("and both all of one two three some most half none each only");

/** Whom a note opens with: "Captain and Mia", "Captain's kids Ella and Max", "Anna". */
function openingPeople(text: string, userNames: ReadonlySet<string>): OpeningPeople {
  const words = readWords(text, userNames);
  const others: string[] = [];
  let user = false;
  let people = 0;
  let inGroup = false;
  let skipped = 0;
  for (const [index, { raw, word, user: isUser }] of words.entries()) {
    const base = withoutOwner(word);
    const owns = word.endsWith("'s");
    const next = words[index + 1];
    const isPlural = PLURALS.has(base);
    if (isUser) {
      if (owns) continue;
      user = true;
      people += 1;
    } else if (BETWEEN_PEOPLE.has(word) || DETERMINERS.has(word) || QUALIFIERS.has(word)) {
      continue;
    } else if (isPlural || (COLLECTIVES.has(base) && (!next || isVerbLike(next.raw)))) {
      inGroup = true;
      others.push(base);
    } else if (ROLES.has(base) || (isCapital(raw) && skipped === 0 && !isFiller(word))) {
      // "Captain and Mia's flat" is one thing.
      if (owns && people > 0) return { count: "one", user, others };
      if (owns) continue;
      const before = words[index - 1];
      // "Sister Anna" is one person, and so is "Captain Marten".
      const goesOn = before?.word.endsWith("'s") !== true && before?.user === true;
      if (!goesOn && !others.includes(before?.word ?? "")) people += 1;
      others.push(base);
    } else if (people === 0 && !inGroup && skipped < 2 && !isFiller(word)) {
      // "Captain's little sister".
      skipped += 1;
    } else break;
  }
  const several = inGroup || people > 1;
  const isPart = others.length > 0 && SOME_OF.test(text);
  return { count: isPart ? "some of" : several ? "several" : "one", user, others };
}

/**
 * True when one text tells of several people and the other of one of them, or of others: what
 * holds for one ("Captain's mother moved") says nothing about them all, nor the other way
 * round. "Captain has dinner with Kim" still tells of both, as "Captain and Kim" does.
 */
function countsDiffer(a: string, b: string, userNames: ReadonlySet<string>): boolean {
  const [one, other] = [openingPeople(a, userNames), openingPeople(b, userNames)];
  if (one.count === other.count) return false;
  if (one.count === "some of" || other.count === "some of") return true;
  const [group, elsewhere] = one.count === "one" ? [other, a] : [one, b];
  const words = readWords(elsewhere, userNames);
  const named = new Set(words.map(({ word }) => withoutOwner(word)));
  const hasUser = words.some(({ word, user }) => user && !word.endsWith("'s"));
  return (group.user && !hasUser) || !group.others.every((name) => named.has(name));
}

/** What a note says, and of whom. */
export interface Telling {
  /** Null for the user himself. */
  who: OpeningPerson | null;
  /** True when it tells of a thing he has: "Captain's car is red". */
  ofHisThing: boolean;
  /** The words after those that name whom it is about. */
  says: string;
}

/** Reads a note about one person; null when it is about a thing, or about several people. */
export function readTelling(text: string, userNames: ReadonlySet<string>): Telling | null {
  const { count, user, others } = openingPeople(text, userNames);
  // "Captain's parents" are one party, "Captain and Mia" are two.
  if (count === "some of" || (count === "several" && (user || others.length > 1))) return null;
  const words = openingWords(text, userNames);
  const found = findPerson(words);
  if (!found && words[0]?.user !== true) return null;
  return {
    who: found?.person ?? null,
    ofHisThing: !found && words[0]?.word.endsWith("'s") === true,
    says: words
      .slice(found?.until ?? 1)
      .map(({ raw }) => raw)
      .join(" "),
  };
}

/**
 * How many words at the start of `phrase` name the one a note is about ("my sister", "Jo", "me"),
 * or 0 when they name someone or something else.
 */
export function namesWho(
  phrase: string,
  { who, ofHisThing, says }: Telling,
  userNames: ReadonlySet<string>,
): number {
  const words = readWords(phrase, userNames);
  const opens = words[0]?.word ?? "";
  if (!who && !ofHisThing) return /^(?:i|we|me|us|myself)$/.test(opens) ? 1 : 0;
  if (!who) {
    if (/^(?:mine|ours)$/.test(opens)) return 1;
    // "My team lead", by the very words "Captain's team lead is ..." opens with.
    const told = wordsOf(says);
    let same = 0;
    while (words[same + 1] && words[same + 1]?.word === fold(told[same] ?? "")) same += 1;
    const isAll = same > 0 && /^(?:my|our)$/.test(opens) && isVerbLike(told[same]);
    return isAll ? same + 1 : 0;
  }
  let until = 0;
  let owned = false;
  for (const [index, { raw, word, determined }] of words.entries()) {
    const base = withoutOwner(word);
    const role = ROLES.get(base);
    const isOwner = base === who.of;
    const isTheirs = role
      ? who.role !== null &&
        compareRoles(role, who.role) !== "different" &&
        // One of his parents is not "his parents".
        PLURALS.has(role.word) === PLURALS.has(who.role.word)
      : base === who.name;
    if (isTheirs || isOwner) {
      until = index + 1;
      owned ||= isOwner;
    } else if (role || (isCapital(raw) && !isFiller(word))) {
      // "My sister Anna" may well be "Captain's sister", but not "Captain's sister Mia".
      if (role || until === 0 || who.name) return 0;
      until = index + 1;
    } else if (until > 0) {
      break;
    } else if (!determined && !FILLER.has(word) && !DETERMINERS.has(word)) {
      return 0;
    }
  }
  if (owned !== (who.of !== null)) return 0;
  // "Not my sister's car" speaks of her car, and only a note about that car is meant.
  const next = words[until];
  const isHers = words[until - 1]?.word.endsWith("'s") === true && next !== undefined;
  return isHers && !wordsOf(says).map(fold).includes(next.word) ? 0 : until;
}

export type Openings = "someone else" | "renamed" | "open";

/**
 * Compares who two notes open with. "someone else": plainly different people, so neither note
 * can correct the other ("Captain's friend Jo moved to Berlin" says nothing against "Captain
 * lives in Berlin", nor "Captain's mother eats meat" against "his parents are vegetarian").
 * "renamed": the notes are alike but for the person, so one puts the name or the relation right
 * ("sister Mia" for "sister Mira", "Captain's cousin is Anna" for "Captain's sister is Anna").
 * "open" for all else.
 */
export function compareOpenings(a: string, b: string, addressTerms: readonly string[]): Openings {
  if (CJK_LETTER.test(a) || CJK_LETTER.test(b)) return "open";
  const userNames = userNamesFrom(addressTerms);
  if (countsDiffer(a, b, userNames)) return "someone else";
  const [one, other] = [openingPerson(a, userNames), openingPerson(b, userNames)];
  if (!one && !other) return "open";
  if (!one || !other) {
    const person = one ?? other;
    const elsewhere = readWords(one ? b : a, userNames).map(({ word }) => withoutOwner(word));
    const mentioned = elsewhere.some((word) => {
      const role = ROLES.get(word);
      if (word === person?.name) return true;
      return role && person?.role ? compareRoles(role, person.role) !== "different" : false;
    });
    return mentioned ? "open" : "someone else";
  }
  // "Kim's mother" is not the user's own.
  if (one.of !== other.of) return "someone else";
  if (one.name && one.name === other.name) return "open";
  const byName = one.name !== null && other.name !== null;
  if (!byName) {
    if (!one.role || !other.role || compareRoles(one.role, other.role) !== "different") {
      return "open";
    }
  }
  const without = (text: string, person: string | undefined): string =>
    readWords(text, userNames)
      .map(({ word }) => withoutOwner(word))
      .filter((word) => word !== person)
      .join(" ");
  const [mine, theirs] = byName ? [one.name, other.name] : [one.role?.word, other.role?.word];
  return without(a, mine ?? undefined) === without(b, theirs ?? undefined)
    ? "renamed"
    : "someone else";
}

/**
 * `b` with its words for a relative as `a` writes them, when they may mean the same person, so
 * that "Captain's mum" and "Captain's mother" count as words in common.
 */
export function withRolesOf(a: string, b: string): string {
  const inA = wordsOf(a).flatMap((raw) => {
    const word = withoutOwner(fold(raw));
    const role = ROLES.get(word);
    return role ? [{ word, role }] : [];
  });
  if (inA.length === 0) return b;
  return b.replace(/\p{L}+(?:-\p{L}+)?/gu, (raw) => {
    const role = ROLES.get(raw.toLowerCase());
    if (!role) return raw;
    return inA.find((one) => compareRoles(one.role, role) !== "different")?.word ?? raw;
  });
}

/** True when two notes plainly open with different people, so neither can correct the other. */
export function aboutSomeoneElse(a: string, b: string, addressTerms: readonly string[]): boolean {
  return compareOpenings(a, b, addressTerms) === "someone else";
}
