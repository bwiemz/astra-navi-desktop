/**
 * What an undo did, in the words every screen, the voice and the command line use. They say
 * what was put back and what was not: never that it worked when nothing came back.
 */

/** Why a place is not as it was before (`LeftWhy` in the core). */
type LeftWhy = "changed" | "noCopy" | "noNewCopy" | "otherName" | "owner" | "rights" | "unsafe";

/** What the words are made from: an undo's result, as far as they need it. */
export interface UndoOutcome {
  ok: boolean;
  restoredPaths: readonly string[];
  removedPaths: readonly string[];
  skippedPaths: readonly { path: string; why?: LeftWhy }[];
  partial?: boolean;
  unchanged?: true;
  onlyFolder?: true;
  stopped?: "already" | "noNewCopy";
}

/** In place of the name of a private place, which is not repeated. */
export const PRIVATE_PLACE = "a private place";

const LEFT: Record<LeftWhy, string> = {
  changed: "changed again since then",
  noCopy: "there was no copy of it",
  noNewCopy: "no copy of how it is now could be kept first",
  otherName: "its other name keeps the new text",
  owner: "it belongs to someone else now",
  rights: "it keeps the rights it was given since then",
  unsafe: "it could not be put back safely",
};
/** This many places are named; the others are counted. */
const NAMED = 3;

function nameOf(path: string): string {
  if (path === PRIVATE_PLACE) return path;
  const name = path.replace(/(?<![\\/])[\\/]+$/, "").replace(/^.*[\\/]/s, "") || path;
  // A name may hold signs that show nothing or turn what follows around.
  const plain = name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").replaceAll('"', "'");
  return `"${plain.length > 60 ? `${plain.slice(0, 59)}…` : plain}"`;
}

function leftInWords(left: ReadonlyMap<string, LeftWhy>): string {
  const named = [...left].slice(0, NAMED).map(([path, why]) => `${nameOf(path)} (${LEFT[why]})`);
  const more = left.size - named.length;
  return more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
}

/** One sentence or two about one undo, or about all those of one task. */
export function undoWords(outcomes: readonly UndoOutcome[]): string {
  const now = outcomes.filter((outcome) => outcome.stopped !== "already");
  const results = now.length > 0 ? now : outcomes;
  const restored = new Set(results.flatMap((result) => result.restoredPaths));
  const removed = new Set(results.flatMap((result) => result.removedPaths));
  const left = new Map<string, LeftWhy>();
  for (const { path, why = "unsafe" } of results.flatMap((result) => result.skippedPaths)) {
    if (!left.has(path)) left.set(path, why);
  }
  const elsewhere = results.some((result) => result.onlyFolder)
    ? " What it changed outside its folder, if anything, stays as it is."
    : "";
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
    return `Only partly undone: ${back} put back. ${
      left.size > 0
        ? `Not as before: ${leftInWords(left)}.`
        : "The copy from before did not hold everything."
    }${elsewhere}`;
  }
  if (results.length > 0 && results.every((result) => result.unchanged)) {
    return `There was nothing to undo: everything is as it was before.${elsewhere}`;
  }
  if (left.size > 0) {
    return [...left.values()].every((why) => why === "changed")
      ? "Nothing was undone: the files were changed again since then."
      : `Nothing was undone. Not as before: ${leftInWords(left)}.`;
  }
  const stopped = results.find((result) => result.stopped)?.stopped;
  return stopped === "already"
    ? "Nothing was undone: it had been undone before."
    : stopped === "noNewCopy"
      ? "Nothing was undone: no copy of how it is now could be kept first."
      : "Nothing was undone: the copy from before can't be used.";
}
