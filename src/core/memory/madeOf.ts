import { createHash, randomBytes } from "node:crypto";
import { RELATED_SHARE, sharedWordShare } from "../memoryProvenance.ts";
import { isActiveMemory, normalize } from "./policy.ts";
import { MAX_POINTS, type Memory, type MessagesBehind } from "./schemas.ts";

/**
 * Which of his messages a note was made of, text by text (its own words, each point, the excerpt),
 * so that "forget that last message" takes what was made of that message and nothing else. A text
 * is known by a digest: the words themselves stay in the note alone. A text of no message is his
 * own: he typed it in.
 */

/** What tells a text from another without giving it away. */
export const markOf = (text: string): string =>
  createHash("sha256").update(normalize(text)).digest("hex").slice(0, 16);

interface Made {
  readonly parts: Set<string>;
  /** Of what was made of it, what he typed over: it is not in the note, and he did not take it out. */
  readonly over: Set<string>;
}

const linesOf = (note: Memory): string[] => [note.text, ...note.points];

const madeBy = (note: Memory): Map<string, Made> =>
  new Map(
    (note.madeOf ?? []).map(({ at, parts, over }) => [
      at,
      { parts: new Set(parts), over: new Set(over) },
    ]),
  );

function keepMarks(note: Memory, made: ReadonlyMap<string, Made>): void {
  const there = new Set([...linesOf(note), note.sourceExcerpt ?? ""].filter(Boolean).map(markOf));
  note.madeOf = [...made].flatMap(([at, { parts, over }]) => {
    const left = [...parts].filter((mark) => there.has(mark));
    if (left.length + over.size === 0) return [];
    return [{ at, parts: left, ...(over.size > 0 ? { over: [...over] } : {}) }];
  });
}

/** Writes down what these texts, just put into the note, were made of, and what it quotes. */
export function madeOfMessages(
  note: Memory,
  texts: readonly string[],
  behind: MessagesBehind,
  excerpt = "",
): void {
  const made = madeBy(note);
  const isOf = (text: string, messages: readonly string[]): void => {
    for (const at of messages) {
      const of = made.get(at) ?? { parts: new Set(), over: new Set() };
      made.set(at, of);
      of.parts.add(markOf(text));
    }
  };
  for (const text of texts) isOf(text, behind(text));
  if (excerpt) isOf(excerpt, behind(excerpt, true));
  keepMarks(note, made);
}

/**
 * A digest of all that this message is behind in the notes she holds: another one once he took
 * some of it out, "" for nothing. A quoted line is left out, a later message can bring its own.
 */
export function markOfMade(notes: readonly Memory[], message: string): string {
  const all = new Set<string>();
  for (const note of notes) {
    const of = note.madeOf?.find(({ at }) => at === message);
    if (!of || !isActiveMemory(note)) continue;
    const quoted = note.sourceExcerpt ? markOf(note.sourceExcerpt) : "";
    for (const mark of [...of.parts, ...(of.over ?? [])]) if (mark !== quoted) all.add(mark);
  }
  return all.size === 0 ? "" : markOf([...all].sort().join("\n"));
}

/** What he typed in the place of what: the lines between two that stayed, in their order. */
function typedOver(before: readonly string[], after: readonly string[]): [string, string][] {
  const between = (lines: readonly string[], others: readonly string[]): Map<string, string[]> => {
    const stayed = new Set(others.map(markOf));
    const gaps = new Map<string, string[]>();
    let above = "";
    for (const line of lines) {
      if (stayed.has(markOf(line))) above = markOf(line);
      else gaps.set(above, [...(gaps.get(above) ?? []), line]);
    }
    return gaps;
  };
  const typed = between(after, before);
  return [...between(before, after)].flatMap(([above, lines]) =>
    lines.flatMap((line, i): [string, string][] => {
      const text = typed.get(above)?.[i];
      return text === undefined ? [] : [[line, text]];
    }),
  );
}

/**
 * He changes the words of a note: what he types is his own. Only what he puts in the place of a
 * text that was made of one message alone is still what he said there.
 */
export function editedByHim(note: Memory, edit: () => void): void {
  const { text, points } = note;
  edit();
  if (!note.madeOf) return;
  const made = madeBy(note);
  for (const [was, is] of [...typedOver([text], [note.text]), ...typedOver(points, note.points)]) {
    const of = [...made.values()].filter(({ parts }) => parts.has(markOf(was)));
    if (of.length === 1) of[0]?.parts.add(markOf(is));
    else for (const { over } of of) over.add(markOf(was));
  }
  keepMarks(note, made);
}

/** He wrote the same in by hand: these texts of the note are his own now. */
export function writtenByHim(note: Memory, texts: readonly string[]): void {
  const made = madeBy(note);
  for (const { parts, over } of made.values()) {
    for (const mark of texts.map(markOf)) if (parts.delete(mark)) over.add(mark);
  }
  keepMarks(note, made);
}

/** What came into a note with her words: what she took it for, why she wrote it and where from. */
const WITH_HER_WORDS = [
  "subject",
  "field",
  "value",
  "reason",
  "sourceExcerpt",
  "sourceTurnId",
] as const satisfies readonly (keyof Memory)[];

/**
 * Takes out of a note what was made of a message said between `from` and `until` (ms). "less": it
 * lost some of it, or all that he had not typed in (`his` is then the note that takes its place).
 * "gone": nothing of it is left, and the caller drops it. "unseen": all of it is his by now, only
 * the digests of what it was before went.
 */
export function withoutWhatWasMade(
  note: Memory,
  from: number,
  until: number,
): { left: "gone" | "less" | "unseen" | "same"; his?: Memory } {
  const isThen = (at: string): boolean => Date.parse(at) >= from && Date.parse(at) <= until;
  if (!note.madeOf) {
    // From before this was written down: all there is to go by is when she made it.
    const isHis = note.source === "user-edited" || note.source === "imported";
    return { left: !isHis && isThen(note.createdAt) ? "gone" : "same" };
  }
  const made = madeBy(note);
  const ofIt = [...made.keys()].filter(isThen).flatMap((at) => made.get(at) ?? []);
  if (ofIt.length === 0) return { left: "same" };
  const isIn = (of: Iterable<Made>, text: string): boolean =>
    [...of].some(({ parts }) => parts.has(markOf(text)));
  const isHis = (text: string): boolean => !isIn(made.values(), text);
  const [text = "", ...points] = linesOf(note).filter((line) => !isIn(ofIt, line));
  const hers = new Map([...made].filter(([at]) => !isThen(at)));
  // A title of hers says nothing without what stood under it.
  const isBare = text === note.text && points.length === 0 && note.points.length > 0;
  if (text === "" || (isBare && !isHis(text))) return { left: "gone" };
  const titleOfHers = text === note.text ? note.under : markOf(note.text);
  if ([text, ...points].every(isHis)) {
    // Closed, it is how a note was before he changed it: what he typed is in that one.
    if (!isActiveMemory(note)) return { left: "gone" };
    const isAsItWas = text === note.text && points.length === note.points.length;
    if (isAsItWas && WITH_HER_WORDS.every((key) => key === "reason" || !note[key])) {
      keepMarks(note, hers);
      return { left: "unseen" };
    }
    const his: Memory = {
      ...note,
      id: randomBytes(4).toString("hex"),
      text,
      points,
      tags: note.tags.filter((tag) => tag !== "learned"),
      under: titleOfHers ?? "",
    };
    for (const key of WITH_HER_WORDS) Reflect.deleteProperty(his, key);
    keepMarks(his, hers);
    return { left: "less", his };
  }
  if (note.sourceExcerpt && isIn(ofIt, note.sourceExcerpt)) delete note.sourceExcerpt;
  Object.assign(note, { text, points }, titleOfHers === undefined ? {} : { under: titleOfHers });
  keepMarks(note, hers);
  return { left: "less" };
}

/** Whether what she writes under this title was in the note until a message was forgotten. */
export const stoodUnder = ({ under, madeOf = [] }: Memory, title: string): boolean =>
  under !== undefined &&
  [under, ...madeOf.flatMap(({ over = [] }) => over)].includes(markOf(title));

/**
 * What of it she writes up again from the other messages comes back after what he typed, but for
 * a point that is about what he typed: his words stand.
 */
export function takeBack(
  note: Memory,
  title: string,
  points: readonly string[],
  behind: MessagesBehind,
): void {
  // A line stands for the title that went.
  const isUntitled = Boolean(note.under);
  const his = isUntitled ? linesOf(note) : note.points;
  const titleWords = title.split(/\s+/);
  const isHis = (point: string): boolean =>
    his.some((line) => sharedWordShare(point, line, titleWords) >= RELATED_SHARE);
  const again = points.filter((point) => !isHis(point));
  note.points = [...his, ...again].slice(0, MAX_POINTS);
  if (isUntitled) note.text = title;
  madeOfMessages(note, isUntitled ? [title, ...again] : again, behind);
  delete note.under;
}

/** Takes the excerpt out, the only words of a talk a note has as they were said. Null: none. */
export function withoutExcerpt(note: Memory, until: number): string | null {
  const { sourceExcerpt, madeOf = [], createdAt } = note;
  if (!sourceExcerpt) return null;
  const mark = markOf(sourceExcerpt);
  const said = madeOf.filter(({ parts }) => parts.includes(mark)).map(({ at }) => Date.parse(at));
  if (!(Math.max(...(said.length > 0 ? said : [Date.parse(createdAt)])) <= until)) return null;
  delete note.sourceExcerpt;
  if (note.madeOf) keepMarks(note, madeBy(note));
  return sourceExcerpt;
}
