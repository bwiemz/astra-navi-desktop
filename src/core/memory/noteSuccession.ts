import {
  fold,
  namesIn,
  openingPerson,
  sameParties,
  subjectsOf,
  tellingWords,
  USER_WORDS,
  wordSet,
  wordsOf,
} from "./noteParties.ts";
import {
  holdsPhrase,
  mayState,
  readNote,
  type Change,
  type HomeClaim,
  type NoteReading,
} from "./noteStatements.ts";
import { isActiveMemory, isHeldForReview, isUntrustedOrLocalOnlyMemory } from "./policy.ts";
import type { Memory } from "./schemas.ts";

/**
 * Which saved notes a newer note has overtaken: "Captain lives in Oslo" once "Captain moved to
 * Berlin" is saved, or "Captain uses VS Code" once he "switched from VS Code to Zed".
 *
 * Leaving a note out makes her forget it, so a note is left out only when nothing is in doubt:
 * both notes are about the same person or thing (`noteParties.ts`), the newer one plainly states
 * the new home or the change (`noteStatements.ts`), and the older one says nothing else.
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

/** Verbs that only say someone has or uses a thing. */
const STATE_WORDS = wordSet(
  "use uses using run runs running drive drives driving work works working own owns play plays " +
    "playing drink drinks drinking prefer prefers keep keeps",
);
/** An older note with one of these holds in one place only: "uses Chrome at work". */
const ONLY_THERE =
  /\b(?:at|for|from)\s+(?:(?:his|her|their|my|the)\s+)?(?:work|home|school|office)\b/;

const TELLS_HIS_NAME =
  /^(?:Captain|(?:The )?[Uu]ser|(?:The )?[Oo]wner|I|My)(?:['’]s)?\s+(?:(?:real|first|full|given)\s+)?(?:name\s+is|is\s+(?:called|named)|am\s+called|goes\s+by)\s+(\p{Lu}[\p{L}'’-]+)/u;

/** What every filter asks of every note, kept because a turn asks it several times. */
interface Glance {
  text: string;
  /** False when the note can state no home and no change. */
  mayState: boolean;
  /** The user's names, when the note tells them. */
  names: readonly string[];
}
const glances = new WeakMap<Memory, Glance>();

function glanceAt(memory: Memory): Glance {
  const { text } = memory;
  const kept = glances.get(memory);
  if (kept?.text === text) return kept;
  const told = TELLS_HIS_NAME.exec(text)?.[1];
  const glance = { text, mayState: mayState(text), names: told ? namesIn(told) : [] };
  glances.set(memory, glance);
  return glance;
}

/** Every word the user goes by: the fixed ones, how he is addressed, and a name saved in a note. */
export function namesOfUser(
  memories: readonly Memory[],
  userAddress: string | undefined,
): Set<string> {
  const names = new Set([...USER_WORDS, ...namesIn(userAddress ?? "")]);
  for (const memory of memories) {
    if (memory.subject === "owner" && /^(?:first_|full_|nick)?name$/.test(memory.field ?? "")) {
      for (const name of namesIn(memory.value ?? "")) names.add(name);
      continue;
    }
    for (const name of glanceAt(memory).names) names.add(name);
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

/** What was read from a note, with all it was read from: a note changes in place. */
interface KeptReading {
  text: string;
  updatedAt: string;
  hasPoints: boolean;
  names: string;
  reading: NoteReading;
}
/** Every turn asks about the same notes, and reading a note costs far more than comparing two. */
const readings = new WeakMap<Memory, KeptReading>();

function readingOf(memory: Memory, userNames: ReadonlySet<string>, names: string): NoteReading {
  const { text, updatedAt } = memory;
  const hasPoints = memory.points.length > 0;
  const kept = readings.get(memory);
  if (
    kept?.text === text &&
    kept.updatedAt === updatedAt &&
    kept.hasPoints === hasPoints &&
    kept.names === names
  ) {
    return kept.reading;
  }
  const reading = readNote(memory, userNames);
  readings.set(memory, { text, updatedAt, hasPoints, names, reading });
  return reading;
}

type Verdict = "none" | "unsure" | "outdated" | "replaced";
const WEIGHT: Record<Verdict, number> = { none: 0, unsure: 1, outdated: 2, replaced: 3 };

/** What happened before the older note was saved says nothing about today. */
function isLaterNews(year: number | null, older: Memory): boolean {
  return year === null || year >= new Date(older.updatedAt).getUTCFullYear();
}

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
  const movedTo = new Set(
    news.filter(({ tense }) => tense === "moved").map((claim) => claim.place),
  );
  for (const claim of news) {
    if (holdsPhrase(olderReading.folded, claim.place)) continue;
    for (const home of olderReading.homes) {
      const who = sameParties(home.parties, claim.parties);
      if (who === "different") continue;
      const plainly =
        who === "same" &&
        // "... moved to Berlin. Later he moved to Hamburg": neither may be the last word.
        (movedTo.size <= 1 || claim.tense === "now") &&
        statesNewHome(claim, home) &&
        isLaterNews(claim.year, older) &&
        // "... but kept his home in Oslo"; that he left it is no such mention.
        !holdsPhrase(withoutLeaving(newerReading.folded, home.place), home.place);
      if (!plainly) raise("unsure");
      else if (home.tense === "left") continue;
      else if (home.tense !== "lives" && home.tense !== "now") raise("outdated");
      else raise(olderReading.besidesHomes || older.pinned === true ? "outdated" : "replaced");
    }
  }
  return worst;
}

/** Whether a statement plainly says that `home` is over, when it is about the same people. */
function statesNewHome(claim: HomeClaim, home: HomeClaim): boolean {
  const leftHome = claim.from === home.place;
  return (
    claim.plain &&
    // Someone can have two homes: only a move, or "now", says the old one is over.
    claim.tense !== "lives" &&
    // A move from another place, or by way of one, may be older than this home.
    (claim.from === null || leftHome) &&
    claim.elsewhere.every((place) => place === home.place) &&
    // A country said after a city may be the same home seen from further away.
    (leftHome ||
      claim.kinds.includes("city") ||
      (claim.kinds.includes("region") && home.kinds.includes("region")))
  );
}

/** A folded text without the words that tell he left `place`. */
function withoutLeaving(folded: string, place: string): string {
  if (!folded.includes(place)) return folded;
  return folded
    .replace(/\b(?:from|left|leaving)\s+(?:the\s+)?(?=\p{L})/gu, "\u0000")
    .replaceAll(`\u0000${place}`, " ");
}

/** "Browsers" and "browser", "classes" and "class", for comparing. */
const singular = (word: string): string =>
  /(?:ss|xe|sse|she|che)s$/.test(word)
    ? word.replace(/e?s$/, "")
    : word.replace(/ies$/, "y").replace(/(?<=[\p{L}\p{N}]{2}[^s'])s$/u, "");

function judgeChange(
  older: Memory,
  olderReading: NoteReading,
  change: Change,
  userNames: ReadonlySet<string>,
  olderWords: () => ReadonlySet<string>,
): Verdict {
  const from = change.from.replace(/\s+v?[\d.]+$/i, "");
  if (!olderReading.lower.includes(from.toLowerCase())) return "none";
  if (!holdsPhrase(older.text, from) || holdsPhrase(older.text, change.to)) return "none";
  // What he changed says nothing about "Captain's friend Jo uses VS Code".
  if (change.byUser && openingPerson(older.text, userNames)) return "none";
  const ofValue = new Set(wordsOf(from).map(fold));
  const said = new Set([...olderWords()].filter((word) => !ofValue.has(word)).map(singular));
  const about = new Set([...change.who, ...change.what].map(singular));
  const limits = [...change.limits].map(singular);
  const known = new Set([...about, ...limits, ...[...change.sort].map(singular)]);
  const shared = [...about].filter((word) => said.has(word)).length;
  const besides =
    older.points.length > 0 ||
    [...said].some((word) => !known.has(word) && !STATE_WORDS.has(word)) ||
    (limits.length === 0 && ONLY_THERE.test(olderReading.lower));
  const plainly =
    change.plain && isLaterNews(change.year, older) && limits.every((word) => said.has(word));
  if (shared === about.size && !besides && plainly) {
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

interface NewerNote {
  memory: Memory;
  reading: NoteReading;
}

/**
 * With more newer notes than this, a note is compared with this many of the newest and with the
 * newest about the same subject, so that the work grows with the notes and not with their
 * square. What is passed over could only have added a date for a doubt.
 */
const NOTES_COMPARED = 100;

const LETTERS = /[\p{L}\p{N}]+/gu;

/** Returns the newer notes to compare a note with, in the order to do so. */
function chooseNewer(
  newerNotes: readonly NewerNote[],
  order: ReadonlyMap<string, number>,
): (olderReading: NoteReading) => Iterable<NewerNote> {
  if (newerNotes.length <= NOTES_COMPARED) return () => newerNotes;
  const newestFirst = newerNotes.toSorted((a, b) =>
    savedAfter(a.memory, a.reading.savedMs, b.memory, b.reading.savedMs, order) ? -1 : 1,
  );
  const about = new Map<string, NewerNote[]>();
  const file = (key: string, note: NewerNote): void => {
    const notes = about.get(key);
    if (!notes) about.set(key, [note]);
    else if (notes.length < NOTES_COMPARED && notes.at(-1) !== note) notes.push(note);
  };
  for (const note of newestFirst) {
    for (const { parties } of note.reading.homes) {
      for (const subject of parties.flatMap(subjectsOf)) file(`home of ${subject}`, note);
    }
    const [value] = note.reading.change?.from.toLowerCase().match(LETTERS) ?? [];
    if (value !== undefined) file(`changed ${value}`, note);
  }
  const newest = newestFirst.slice(0, NOTES_COMPARED);
  return ({ homes, lower }) => {
    const subjects = homes.flatMap(({ parties }) => parties.flatMap(subjectsOf));
    const keys = [
      ...subjects.map((subject) => `home of ${subject}`),
      ...(lower.match(LETTERS) ?? []).map((word) => `changed ${word}`),
    ];
    return new Set([...keys.flatMap((key) => about.get(key) ?? []), ...newest]);
  };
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
  const names = [...userNames].join(" ");
  const read = (memory: Memory): NoteReading => readingOf(memory, userNames, names);
  // A guess waiting for him, or a note from outside, must not hide what he said.
  const newerNotes = sources
    .filter(
      (memory) =>
        takesPart(memory) &&
        glanceAt(memory).mayState &&
        isActiveMemory(memory) &&
        memory.quarantined !== true &&
        !isHeldForReview(memory) &&
        !isUntrustedOrLocalOnlyMemory({ ...memory, quarantined: false }),
    )
    .map((memory) => ({ memory, reading: read(memory) }))
    .filter(({ reading }) => reading.homes.length > 0 || reading.change !== null);
  if (newerNotes.length === 0) return { replacedBy, ages };
  const shownIds = new Set(shown.map((memory) => memory.id));
  const newerFor = chooseNewer(newerNotes, order);
  const savedOn = (memory: Memory): string => memory.updatedAt.slice(0, 10);
  for (const older of shown) {
    if (!takesPart(older)) continue;
    const olderReading = read(older);
    let words: ReadonlySet<string> | undefined;
    const olderWords = (): ReadonlySet<string> => (words ??= tellingWords(older.text, userNames));
    let worst: Verdict = "none";
    for (const { memory: newer, reading } of newerFor(olderReading)) {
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
        ? judgeChange(older, olderReading, reading.change, userNames, olderWords)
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
