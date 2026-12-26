/**
 * What an undo did, in the words every screen, the voice and the command line use. They say
 * what was put back and what was not: never that it worked when nothing came back.
 */

/** Why a place is not as it was before (`LeftWhy` in the core). */
type LeftWhy =
  | "changed"
  | "noCopy"
  | "noNewCopy"
  | "otherName"
  | "ownFile"
  | "owner"
  | "rights"
  | "kept"
  | "holdsHis"
  | "unsafe";

/** Why something new stays where it is (`KeptBecause` in the core). */
type KeptBecause = "taken" | "changed" | "source" | "noCopy" | "elsewhere";

interface LeftPlace {
  path: string;
  why?: LeftWhy;
  because?: KeptBecause;
  /** The place it had, when something went back there and it stays beside it. */
  wasAt?: string;
}

/** What the words are made from: an undo's result, as far as they need it. */
export interface UndoOutcome {
  ok: boolean;
  restoredPaths: readonly string[];
  removedPaths: readonly string[];
  skippedPaths: readonly LeftPlace[];
  partial?: boolean;
  unchanged?: true;
  onlyFolder?: true;
  stopped?: "already" | "noNewCopy" | "cutOff";
  /** How far one that was cut off came. */
  progress?: { done: number; total: number };
  /** The folder it was all done in, and his home: a place in one is named from there. */
  folders?: readonly string[];
}

/** In place of the name of a private place, which is not repeated. */
export const PRIVATE_PLACE = "a private place";

type NotAsBefore = Exclude<LeftWhy, "kept" | "holdsHis">;

const LEFT: Record<NotAsBefore, string> = {
  changed: "changed again since then",
  noCopy: "there was no copy of it",
  noNewCopy: "no copy of how it is now could be kept first",
  otherName: "its other name keeps the new text",
  ownFile: "it is a file of its own now, no longer one with its other name",
  owner: "it belongs to someone else now",
  rights: "it keeps the rights it was given since then",
  unsafe: "it could not be put back safely",
};

/** Of what stays because it may be the only one left, for one and for several. */
const KEPT: Record<KeptBecause, readonly [one: string, several: string]> = {
  taken: [
    "something else is at its old place now",
    "something else is at their old places now",
  ],
  changed: [
    "what was there before was changed again since then",
    "what was there before was changed again since then",
  ],
  source: [
    "the file it was copied from is gone or was changed",
    "the files they were copied from are gone or were changed",
  ],
  noCopy: [
    "it may be all that is left of something that could not be put back",
    "they may be all that is left of something that could not be put back",
  ],
  elsewhere: ["it came from somewhere else", "they came from somewhere else"],
};

/** This many places are named; the others are counted. */
const NAMED = 3;
/** In so many sentences at most. */
const SENTENCES = 2;

function plain(name: string): string {
  // A name may hold signs that show nothing or turn what follows around.
  const text = name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").replaceAll('"', "'");
  return `"${text.length > 60 ? `${text.slice(0, 59)}…` : text}"`;
}

function nameOf(path: string): string {
  if (path === PRIVATE_PLACE) return path;
  return plain(path.replace(/(?<![\\/])[\\/]+$/, "").replace(/^.*[\\/]/s, "") || path);
}

function listed(names: readonly string[]): string {
  const more = names.length - NAMED;
  if (more > 0) return `${names.slice(0, NAMED).join(", ")} and ${more} more`;
  return names.join(", ");
}

/** ` in "Pictures/Holiday"`, or nothing for the folder it was all done in. */
function inFolder(path: string, folders: readonly string[]): string {
  const folder = path.replace(/[\\/][^\\/]*$/, "");
  const around = folders.find(
    (one) => folder === one || (folder.startsWith(one) && /^[\\/]/.test(folder.slice(one.length))),
  );
  const names = folder.slice(around?.length ?? 0).split(/[\\/]+/).filter(Boolean);
  return names.length === 0 ? "" : ` in ${plain(names.slice(-2).join("/"))}`;
}

/** What is still there of what she made, where, and why. */
function staysInWords(
  stays: ReadonlyMap<string, LeftPlace>,
  folders: readonly string[],
): string {
  const groups = new Map<string, { names: string[]; where: string; why: readonly [string, string] }>();
  const beside: string[] = [];
  for (const { path, why, because = "noCopy", wasAt } of stays.values()) {
    if (wasAt !== undefined) {
      const [one] = KEPT[because];
      beside.push(` What was in ${nameOf(wasAt)} is in ${nameOf(path)} now, because ${one}.`);
      continue;
    }
    const where = why === "holdsHis" ? "" : inFolder(path, folders);
    const key = why === "holdsHis" ? "his" : `${because} ${where}`;
    const group = groups.get(key) ?? {
      names: [],
      where,
      why:
        why === "holdsHis"
          ? (["something else is in it now", "something else is in them now"] as const)
          : KEPT[because],
    };
    groups.set(key, group);
    group.names.push(nameOf(path));
  }
  const told = [...groups.values()].sort((a, b) => b.names.length - a.names.length);
  const sentences = told.slice(0, SENTENCES).map(({ names, where, why: [one, several] }) => {
    const place = where || " there";
    if (names.length === 1) return ` ${names[0] ?? ""} is still${place}, because ${one}.`;
    const all =
      names.length > NAMED
        ? `${names.length} files are still${place} (${listed(names)})`
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""} are still${place}`;
    return ` ${all}, because ${several}.`;
  });
  const more = told.slice(SENTENCES).reduce((sum, { names }) => sum + names.length, 0);
  if (more > 0) sentences.push(` ${more} more ${more === 1 ? "is" : "are"} still there as well.`);
  const others = beside.length - NAMED;
  if (others > 0) {
    beside.splice(NAMED, others, ` So ${others === 1 ? "is one more" : `are ${others} more`}.`);
  }
  return [...sentences, ...beside].join("");
}

function leftInWords(
  left: ReadonlyMap<string, NotAsBefore>,
  stays: ReadonlyMap<string, LeftPlace>,
): string {
  const others = new Set([...stays.keys()].map(nameOf));
  // Of two with one name, one that could not come back and one that stays, it says which.
  const named = (path: string): string =>
    others.has(nameOf(path)) ? plain(path.split(/[\\/]+/).slice(-2).join("/")) : nameOf(path);
  return listed([...left].map(([path, why]) => `${named(path)} (${LEFT[why]})`));
}

/** One sentence or two about one undo, or about all those of one task. */
export function undoWords(outcomes: readonly UndoOutcome[]): string {
  const now = outcomes.filter((outcome) => outcome.stopped !== "already");
  const results = now.length > 0 ? now : outcomes;
  const cutOff = results.find((result) => result.stopped === "cutOff");
  if (cutOff) {
    const { done, total } = cutOff.progress ?? { done: 0, total: 0 };
    const far = total > 0 ? ` after ${count(done)} of ${count(total)}` : "";
    return `The undo was cut off${far}. Press Undo again to finish it.`;
  }
  const restored = new Set(results.flatMap((result) => result.restoredPaths));
  const removed = new Set(results.flatMap((result) => result.removedPaths));
  const left = new Map<string, NotAsBefore>();
  const stays = new Map<string, LeftPlace>();
  for (const place of results.flatMap((result) => result.skippedPaths)) {
    const { path, why = "unsafe" } = place;
    if (left.has(path) || stays.has(path)) continue;
    if (why === "kept" || why === "holdsHis") stays.set(path, place);
    else left.set(path, why);
  }
  const elsewhere = results.some((result) => result.onlyFolder)
    ? " What it changed outside its folder, if anything, stays as it is."
    : "";
  const still = staysInWords(stays, results[0]?.folders ?? []);
  const back = restored.size + removed.size;
  if (back > 0 && results.every((result) => result.ok || result.unchanged)) {
    const files = `${restored.size === 1 ? "One file is" : `${restored.size} files are`} as before`;
    const words =
      restored.size === 0
        ? "What was new is gone again"
        : `${files}${removed.size > 0 ? ", and what was new is gone again" : ""}`;
    return `Undone. ${words}.${elsewhere}`;
  }
  if (back > 0) {
    const but =
      left.size > 0
        ? ` Not as before: ${leftInWords(left, stays)}.`
        : still === ""
          ? " The copy from before did not hold everything."
          : "";
    return `Only partly undone: ${back} put back.${but}${still}${elsewhere}`;
  }
  if (results.length > 0 && results.every((result) => result.unchanged)) {
    return `There was nothing to undo: everything is as it was before.${elsewhere}`;
  }
  if (left.size + stays.size > 0) {
    const changed = [...left.values()].every((why) => why === "changed");
    if (changed && stays.size === 0) {
      return "Nothing was undone: the files were changed again since then.";
    }
    const but = left.size > 0 ? ` Not as before: ${leftInWords(left, stays)}.` : "";
    return `Nothing was undone.${but}${still}`;
  }
  const stopped = results.find((result) => result.stopped)?.stopped;
  return stopped === "already"
    ? "Nothing was undone: it had been undone before."
    : stopped === "noNewCopy"
      ? "Nothing was undone: no copy of how it is now could be kept first."
      : "Nothing was undone: the copy from before can't be used.";
}

/** "Putting back 1,200 of 50,000", while an undo is at work. */
export const undoingWords = ({ done, total }: { done: number; total: number }): string =>
  total > 0 ? `Putting back ${count(done)} of ${count(total)}` : "Looking at what can be put back";

const count = (number: number): string => number.toLocaleString("en-US");
