/**
 * Who the opening of a note is about: "Captain", "Captain's sister Anna", "Jo and his wife", or
 * a thing of one of them ("Captain's car"). Read from a short word list and capital letters, so
 * anything else is no person at all.
 */

/** People by what they are to him. The words of one entry mean the same. */
const ROLES: ReadonlyMap<string, string> = new Map(
  (
    "mother mum mom mummy mommy mama|father dad daddy papa|parents|grandmother grandma granny|" +
    "grandfather grandpa|grandparents|wife|girlfriend|fiancee fiancée|husband|boyfriend|" +
    "fiance fiancé|partner spouse|ex|son|daughter|kid child baby|sons|daughters|kids children|" +
    "sister|brother|sibling|sisters|brothers|siblings|aunt|uncle|cousin|cousins|niece|nephew|" +
    "friend|friends|boss manager supervisor director|colleague coworker co-worker teammate|" +
    "colleagues coworkers teammates|neighbour neighbor|neighbours neighbors|" +
    "flatmate roommate housemate|landlord landlady|family household|team|owner"
  )
    .split("|")
    .flatMap((entry) => {
      const same = entry.split(" ");
      return same.map((word): [string, string] => [word, same[0] ?? word]);
    }),
);

const pairsOf = (lines: string): readonly string[][] =>
  lines.split("|").map((entry) => entry.split(" "));
/** Two words of one entry may name one person: "my kid" is his son. */
const MAY_BE_ONE = pairsOf(
  "wife girlfriend fiancee partner|husband boyfriend fiance partner|kid son|kid daughter|" +
    "sibling sister|sibling brother|kids sons|kids daughters|siblings sisters|siblings brothers",
);
/** Some people, and one of them. */
const GROUPS = pairsOf(
  "parents mother|parents father|kids son|kids daughter|kids kid|friends friend|" +
    "siblings brother|siblings sister",
);
/** People he may have several of: "Captain's cousin" can be two people. */
const ONE_OF_MANY = /^(?:friend|colleague|neighbour|cousin|aunt|uncle|niece|nephew)$/;

export const roleOf = (word: string): string | undefined => ROLES.get(word);
/** Every word with the one its synonyms are written as. */
export const roleWords = (): Iterable<[string, string]> => ROLES;
const withRole = (entries: readonly string[][], role: string): string[] =>
  entries.filter((entry) => entry.includes(role)).flat();
/** The roles that may stand for this one, itself included. */
export const rolesLike = (role: string): string[] => [
  ...new Set([role, ...withRole(MAY_BE_ONE, role)]),
];
/** The same, with the group they are of, or who is in the group. */
export const rolesAround = (role: string): string[] => [
  ...rolesLike(role),
  ...withRole(GROUPS, role),
];

/** The groups someone is of: a daughter is one of the children. */
export const groupsOf = (role: string): string[] =>
  GROUPS.flatMap(([group = "", ...one]) => (one.includes(role) ? [group] : []));

export interface Person {
  him: boolean;
  /** What someone is to him, as the first of the synonyms; or the "cat" of "his cat Mimi". */
  role: string;
  /** In lower case. */
  name: string;
  /** "Younger" for "his younger brother": which one of several. */
  which: string;
  /** Whose relative: "wife" for "Captain's wife's sister"; empty for his own. */
  of: string;
}

export interface NoteSubject {
  /** Several for "Captain and Mia"; none when the opening names nobody. */
  people: readonly Person[];
  /** What of theirs it is about: "car" for "Captain's car". */
  thing: string;
  /** The words after the subject. */
  rest: readonly string[];
}

const WORD = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*(?:['’]s?(?!\p{L}))?|,/gu;
/** Words before a name or a role that do not tell who is meant. */
const PASSED_OVER =
  /^(?:the|both|dr|mrs?|ms|herr|frau|\d+|years?)$|^(?:older|younger|elder|oldest|youngest|new|old|best|little|big)$/i;
const WHICH = /^(?:older|younger|elder|oldest|youngest|new|old)$/i;
const NO_NAME =
  /^(?:one|two|three|four|five|some|most|both|an?|it|he|she|they|his|her|their|my|our)$/i;
const OPENING_CHARACTERS = 200;

/** Words notes use for the user himself, beside how she addresses him. */
const HIM = /^(?:captain|user|owner|i|we|me)$/;
const isOwner = (word: string): boolean => /['’]s?$/.test(word);
const bare = (word: string): string => word.replace(/['’]s?$/, "").toLowerCase();
const isCapital = (word: string | undefined): word is string => /^\p{Lu}/u.test(word ?? "");

/** One person read at `start`, with where the words after go on. */
function readPerson(
  words: readonly string[],
  start: number,
  isHim: (word: string) => boolean,
): { person: Person; thing: string; next: number } | null {
  const person: Person = { him: false, role: "", name: "", which: "", of: "" };
  const passOver = (from: number): number => {
    let index = from;
    while (PASSED_OVER.test(words[index] ?? "")) {
      if (WHICH.test(words[index] ?? "")) person.which = bare(words[index] ?? "");
      index += 1;
    }
    return index;
  };
  const isName = (word: string | undefined): word is string =>
    isCapital(word) && !NO_NAME.test(bare(word));
  let at = passOver(start);
  const first = words[at] ?? "";
  if (/^(?:his|her|their|my|our)$/i.test(first)) {
    at = passOver(at + 1);
  } else if (
    isHim(first) &&
    (at === start || /^the user$/i.test(words.slice(start, at + 1).join(" ")))
  ) {
    if (isOwner(first) && at + 1 === words.length) return null;
    if (!isOwner(first)) return { person: { ...person, him: true }, thing: "", next: at + 1 };
    at = passOver(at + 1);
  } else if (isName(first) && !(at === 0 && roleOf(bare(first)))) {
    if (!isOwner(first))
      return { person: { ...person, name: bare(first) }, thing: "", next: at + 1 };
    if (!roleOf(words[at + 1] ?? "")) {
      return {
        person: { ...person, name: bare(first) },
        thing: bare(words[at + 1] ?? ""),
        next: at + 2,
      };
    }
    person.of = bare(first);
    at += 1;
  } else if (!roleOf(bare(first))) {
    return null;
  }
  // "Captain's school friend Ina"
  if (!roleOf(bare(words[at] ?? "")) && roleOf(words[at + 1] ?? "")) at += 1;
  for (;;) {
    const word = words[at] ?? "";
    const role = isCapital(word) && at > 0 ? undefined : roleOf(bare(word));
    const after = passOver(at + 1);
    const next = words[after];
    if (role === undefined) {
      // "Captain's cat Mimi" is Mimi, though a cat is no person.
      if (isName(next) && word !== "" && word !== ",") {
        return {
          person: { ...person, role: bare(word), name: bare(next) },
          thing: "",
          next: after + 1,
        };
      }
      return { person: { ...person, him: person.of === "" }, thing: bare(word), next: at + 1 };
    }
    person.role = role;
    if (!isOwner(word)) {
      if (!isName(next)) return { person, thing: "", next: at + 1 };
      return { person: { ...person, name: bare(next) }, thing: "", next: after + 1 };
    }
    if (!roleOf(bare(next ?? ""))) return { person, thing: bare(next ?? ""), next: after + 1 };
    person.of = role;
    at = after;
  }
}

/** Reads who `text` opens with. `names` are the words for him, in lower case. */
export function subjectOf(text: string, names: Iterable<string> = []): NoteSubject {
  const words = text.slice(0, OPENING_CHARACTERS).match(WORD) ?? [];
  const known = new Set(names);
  // Addressed as "Boss", "the boss" is still another one.
  const isHim = (word: string): boolean =>
    HIM.test(bare(word)) || (isCapital(word) && known.has(bare(word)));
  const people: Person[] = [];
  const first = readPerson(words, 0, isHim);
  if (!first) return { people, thing: "", rest: words };
  people.push(first.person);
  let { next } = first;
  if (first.thing !== "") return { people, thing: first.thing, rest: words.slice(next) };
  // "Captain, Mia and the kids": a list only when an "and" ends it.
  const listed: Person[] = [];
  for (let at = next; at < words.length;) {
    const isLast = words[at] === "and" || words[at + 1] === "and";
    if (!isLast && words[at] !== ",") break;
    const other = readPerson(
      words,
      at + (words[at] === "," && words[at + 1] === "and" ? 2 : 1),
      isHim,
    );
    // "Captain and Mia's son"
    if (!other || other.thing !== "" || other.person.of !== "") break;
    listed.push(other.person);
    at = other.next;
    if (isLast) {
      const [one] = people;
      const [two] = listed;
      if (
        listed.length === 1 &&
        one?.role === "mother" &&
        two?.role === "father" &&
        one.of === two.of
      ) {
        people[0] = { ...one, role: "parents" };
      } else {
        people.push(...listed);
      }
      next = at;
      break;
    }
  }
  return { people, thing: "", rest: words.slice(next) };
}

/** "Part" for his mother and his parents. */
export type Sameness = "same" | "different" | "unsure" | "part";

/** Whether two notes name one person. */
export function comparePeople(a: Person, b: Person): Sameness {
  if (a.him || b.him) return a.him && b.him ? "same" : "different";
  if (a.of !== b.of) return "different";
  const isOneRole = a.role === b.role;
  if (a.name !== "" && b.name !== "") {
    if (a.name !== b.name) return "different";
    return isOneRole || a.role === "" || b.role === "" ? "same" : "unsure";
  }
  if (a.role === "" || b.role === "") return "unsure";
  if (isOneRole) {
    const isOne = a.name === b.name && a.which === b.which && !ONE_OF_MANY.test(a.role);
    return isOne ? "same" : "unsure";
  }
  if (withRole(GROUPS, a.role).includes(b.role)) return "part";
  return rolesLike(a.role).includes(b.role) ? "unsure" : "different";
}

/** How a note stands to the person a question asks about. */
export type WhoseNote = "asked for" | "his own" | "someone else's";

export function whoseNote(text: string, question: string, names: ReadonlySet<string>): WhoseNote {
  const person = subjectOf(text, names).people[0];
  if (!person || person.him) return "his own";
  const words = (question.toLowerCase().match(WORD) ?? []).map(bare);
  const isAskedFor = words.some(
    (word) => word === person.name || rolesLike(roleOf(word) ?? "?").includes(person.role),
  );
  return isAskedFor &&
    (person.of === "" || words.some((word) => (roleOf(word) ?? word) === person.of))
    ? "asked for"
    : "someone else's";
}

/** True for a question about the user's own things, and not about what "she" or "they" did. */
export function asksAboutUser(question: string, names: ReadonlySet<string>): boolean {
  const words = (question.toLowerCase().match(WORD) ?? []).map(bare);
  return (
    words.some(
      (word) => HIM.test(word) || names.has(word) || /^(?:my|mine|our|ours)$/.test(word),
    ) && !words.some((word) => /^(?:he|she|they|him|them|his|her|their)$/.test(word))
  );
}
