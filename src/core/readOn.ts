import { contentWords } from "./runtimeTruth/turnEvidence.ts";

/**
 * What goes with a reader's notes, and reading on where a list of points had no more room.
 *
 * Asked for all points of a text with 30 of them, a small model wrote several notes on each, so the
 * list was full after the tenth. Where he wants all of it, the text after the last point noted is
 * read again on its own, and so on to its end.
 */

/** "List all the points", "give me every task in it", "alle Punkte". */
const WANTS_ALL_RE =
  /\b(?:all|every|each|everything|complete|completely|entire|full|whole|list|enumerate|alle[nrs]?|alles|jede[nrs]?|vollständig\p{L}*|sämtliche\p{L}*|liste|tous|toutes|chaque|complète?|todos|todas|cada|completa?)\b|全部|全て|すべて|一覧|全ての|所有|列出|每个|每一/iu;

export function asksForAll(question: string | undefined): boolean {
  return question !== undefined && WANTS_ALL_RE.test(question.slice(0, 600));
}

/** What the reader is told where he wants all of a text, and where he wants one thing of it. */
export const ONE_POINT_EACH =
  "Go through the data from its start to its end and make one point of each item in it, with all that it says on that item: who, what, when, how much. Never spread an item over several points. Where the data numbers its items, begin the point with that number. What is no such item, like a date, a place or who was there, goes into the summary and is no point.";
export const THE_ANSWER_FIRST =
  "Begin the points with all that the data says on that, word for word and complete: who, what, when, how much, every name, number and date of it. If it says nothing on that, say so in the summary. Then the rest, shorter, and not one point for each item of a list.";

/** A line longer than this is taken sentence by sentence. */
const LONG_LINE = 400;
/** Points looked at for where the reader stopped: one of them may be about something said earlier. */
const LAST_POINTS = 3;
/** How much of what a point says has to stand in a piece of the text. */
const ENOUGH_SHARED = 0.45;

/** Up to here a line is read once more from its start, where its first words say what it is about. */
const ONE_ITEM = 1_500;

interface Piece {
  /** Where to read on after it: at its end, or at the heading that what follows it belongs to. */
  readonly end: number;
  readonly words: ReadonlySet<string>;
}

function piecesOf(content: string): Piece[] {
  const pieces: Piece[] = [];
  let at = 0;
  const lines = content.split("\n");
  lines.forEach((line, index) => {
    const start = at;
    const parts = line.length > LONG_LINE ? line.split(/(?<=[.!?]\s)|(?<=[。！？])/) : [line];
    const isHeading = parts.length === 1 && !lines[index - 1]?.trim() && Boolean(lines[index + 1]?.trim());
    parts.forEach((part, place) => {
      at += part.length;
      const isWithin = isHeading || (place < parts.length - 1 && line.length <= ONE_ITEM);
      if (/[\p{L}\p{N}]/u.test(part)) pieces.push({ end: isWithin && start > 0 ? start : at, words: contentWords(part) });
    });
    at += 1;
  });
  return pieces;
}

/**
 * What of `content` comes after the last of `points`, which the reader wrote going through it in
 * order. Undefined where that cannot be told, or where it would be all of it again.
 */
export function textAfter(content: string, points: readonly string[]): string | undefined {
  const pieces = piecesOf(content);
  const held = new Map<string, number>();
  for (const { words } of pieces) for (const word of words) held.set(word, (held.get(word) ?? 0) + 1);
  /** A word that stands everywhere in the text says little about the place. */
  const weight = (word: string): number => 1 / (held.get(word) ?? Infinity);
  const ends = points.slice(-LAST_POINTS).flatMap((point) => {
    const words = [...contentWords(point)].filter((word) => held.has(word));
    const all = words.reduce((sum, word) => sum + weight(word), 0);
    if (words.length < 2) return [];
    let best = { share: 0, end: -1 };
    for (const piece of pieces) {
      const share = words.reduce((sum, word) => (piece.words.has(word) ? sum + weight(word) : sum), 0) / all;
      if (share > best.share) best = { share, end: piece.end };
    }
    return best.share >= ENOUGH_SHARED ? [best.end] : [];
  });
  if (ends.length === 0) return undefined;
  ends.sort((a, b) => a - b);
  // Of three the middle one: twice the same item does less harm than one that is left out.
  const end = ends[ends.length === LAST_POINTS ? 1 : 0] ?? 0;
  return end > 0 ? content.slice(end) : undefined;
}

/** The same point in other marks or capitals, and one that a point before it holds in full, say nothing new. */
export function eachOnce(points: readonly string[]): string[] {
  const held: string[] = [];
  return points.filter((point) => {
    const letters = point.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const isHeld = held.some((one) => one === letters || (letters.length > 12 && ` ${one} `.includes(` ${letters} `)));
    held.push(letters);
    return !isHeld;
  });
}

const NOT_ITS_OWN_WORDS = "and not its own words.";

/** Below this, notes hold about all that a text says. */
const SHORT_TEXT_CHARS = 1_200;

/**
 * What she is told with the notes on a longer text. Without it she takes them for the text, and
 * says that something is not in it which the reader only left out.
 */
export function notesOnly(chars: number, readChars: number, continues: boolean, endEarly: boolean): string {
  const cut = continues || chars > readChars;
  if (!cut && !endEarly && chars <= SHORT_TEXT_CHARS) return "";
  const read = Math.min(chars, readChars);
  const of = cut ? `${read} characters of a longer text` : `a text of ${read} characters`;
  return `\n(The reading worked. These are a reader's notes on ${of}, written for this question, ${NOT_ITS_OWN_WORDS}${endEarly ? " They stop before the text does, so a list made from them is not complete: say that there is more in the text. The text itself is not cut off." : ""} Pass on all that they say on what was asked, with each name, number and date. Number a list only as the notes do. What they leave out may still be in it: never guess it and never say that it is not there. Read it again when Captain asks for that. Answer without a word about notes, a reader or a quarantine: Captain knows of none of them.)`;
}

/** Whether what a tool gave her are a reader's notes on a longer text. */
export function areNotesOnly(result: string): boolean {
  return result.includes(NOT_ITS_OWN_WORDS);
}
