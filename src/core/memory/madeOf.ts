import { createHash } from "node:crypto";
import { normalize } from "./policy.ts";
import type { Memory, MessagesBehind } from "./schemas.ts";

/**
 * Which of his messages a note was made of, text by text (its own words, each point, the excerpt),
 * so that "forget that last message" takes what was made of that message and nothing else. A text
 * is known by a digest: the words themselves stay in the note alone.
 */

/** What tells a text from another without giving it away. */
export const markOf = (text: string): string =>
  createHash("sha256").update(normalize(text)).digest("hex").slice(0, 16);

const marksOf = (note: Memory): Set<string> =>
  new Set([note.text, ...note.points, note.sourceExcerpt ?? ""].filter(Boolean).map(markOf));

function keepMarks(note: Memory, made: ReadonlyMap<string, ReadonlySet<string>>): void {
  const there = marksOf(note);
  note.madeOf = [...made].flatMap(([at, marks]) => {
    const parts = [...marks].filter((mark) => there.has(mark));
    return parts.length > 0 ? [{ at, parts }] : [];
  });
}

const marksByMessage = (note: Memory): Map<string, Set<string>> =>
  new Map((note.madeOf ?? []).map(({ at, parts }) => [at, new Set(parts)]));

/** Writes down what these texts, just put into the note, were made of. */
export function madeOfMessages(
  note: Memory,
  texts: readonly (string | undefined)[],
  behind: MessagesBehind,
): void {
  const made = marksByMessage(note);
  for (const text of texts) {
    if (!text) continue;
    for (const at of behind(text)) made.set(at, (made.get(at) ?? new Set()).add(markOf(text)));
  }
  keepMarks(note, made);
}

/** A digest of all that this message is behind in her notes: another one once some of it changed. */
export function markOfMade(notes: readonly Memory[], message: string): string {
  const made = notes.flatMap(({ id, madeOf = [] }) =>
    madeOf.filter(({ at }) => at === message).map(({ parts }) => [id, ...parts].join()),
  );
  return markOf(made.sort().join("\n"));
}

/** Whether a text of a note may be of one of these messages as well as of one of those. */
export function madeOfBoth(
  notes: readonly Memory[],
  these: ReadonlySet<string>,
  those: ReadonlySet<string>,
): boolean {
  return notes.some(({ madeOf = [] }) => {
    const partsOf = (messages: ReadonlySet<string>): string[] =>
      madeOf.filter(({ at }) => messages.has(at)).flatMap(({ parts }) => parts);
    const ofThese = partsOf(these);
    return partsOf(those).some((part) => ofThese.includes(part));
  });
}

/** Changes the words of a note: what comes in place of a text is made of what that one was. */
export function editedFrom(note: Memory, edit: () => void): void {
  const before = marksOf(note);
  edit();
  if (!note.madeOf) return;
  const after = marksOf(note);
  const made = marksByMessage(note);
  for (const marks of made.values()) {
    if (![...marks].some((mark) => !after.has(mark))) continue;
    for (const mark of after) if (!before.has(mark)) marks.add(mark);
  }
  keepMarks(note, made);
}

/**
 * Takes out of a note what was made of a message said between `from` and `until` (ms). "gone": it
 * is made of it, or nothing else is left, and the caller drops it. "less": it lost some of it.
 */
export function withoutWhatWasMade(
  note: Memory,
  from: number,
  until: number,
): "gone" | "less" | "same" {
  const isThen = (at: string): boolean => Date.parse(at) >= from && Date.parse(at) <= until;
  if (!note.madeOf) {
    // From before this was written down: all there is to go by is when she made it.
    const isHis = note.source === "user-edited" || note.source === "imported";
    return !isHis && isThen(note.createdAt) ? "gone" : "same";
  }
  const made = new Set(note.madeOf.filter(({ at }) => isThen(at)).flatMap(({ parts }) => parts));
  if (made.size === 0) return "same";
  const isMade = (text: string): boolean => made.has(markOf(text));
  const points = note.points.filter((point) => !isMade(point));
  if (isMade(note.text) || (points.length === 0 && note.points.length > 0)) return "gone";
  note.points = points;
  if (note.sourceExcerpt && isMade(note.sourceExcerpt)) delete note.sourceExcerpt;
  keepMarks(note, marksByMessage(note));
  return "less";
}

/** Takes the excerpt out, the only words of a talk a note has as they were said. Null: none. */
export function withoutExcerpt(note: Memory, until: number): string | null {
  const { sourceExcerpt, madeOf = [], createdAt } = note;
  if (!sourceExcerpt) return null;
  const mark = markOf(sourceExcerpt);
  const said = madeOf.filter(({ parts }) => parts.includes(mark)).map(({ at }) => Date.parse(at));
  if (!(Math.max(...(said.length > 0 ? said : [Date.parse(createdAt)])) <= until)) return null;
  delete note.sourceExcerpt;
  if (note.madeOf) keepMarks(note, marksByMessage(note));
  return sourceExcerpt;
}
