import { contentWords } from "./runtimeTruth/turnEvidence.ts";

/**
 * "List all the points" of a text that numbers them itself. Asked for one note on each, a small
 * model still wrote several on some, none on others and remarks on the whole between them, and read
 * on in the middle of an item it no longer knew the name of. The app sees the numbers in the text:
 * it puts each note to its item, and only the items that have none yet are read once more.
 */
export interface NumberedItem {
  readonly number: number;
  readonly text: string;
}

export interface NumberedText {
  readonly items: readonly NumberedItem[];
  /** What stands before the first item and after the last. */
  readonly before: string;
  readonly after: string;
  /** "point" in "Point 7: the garden beds". */
  readonly label: string;
}

/** "Point 7: the garden beds", "7. garden", "**7)** garden", "## 7 – garden". */
const BEGINS_ITEM_RE = /^([ \t>#*_-]{0,8}(?:(\p{L}{2,12})[ \t])?(?:n[or]\.[ \t]?|#)?)(\d{1,3})([*_]{0,2}[.:)．、：）]|[ \t][\u2013\u2014-](?=[ \t]))(?!\d)/gimu;
const FEWEST_ITEMS = 3;
const PARAGRAPH_RE = /\n[ \t]*\n/;

/** The items of a text whose numbers go up one by one, each of them once. Two such lists, or a gap, are none. */
export function numberedText(content: string): NumberedText | undefined {
  const kinds = new Map<string, { number: number; at: number; label: string }[]>();
  for (const { 1: lead = "", 2: label = "", 3: digits = "", 4: mark = "", index: at } of content.matchAll(BEGINS_ITEM_RE)) {
    const kind = `${lead.toLowerCase()}|${mark}`;
    const held = kinds.get(kind) ?? [];
    held.push({ number: Number(digits), at, label: label.toLowerCase() });
    kinds.set(kind, held);
  }
  const [found] = [...kinds.values()]
    .filter((held) => held.length >= FEWEST_ITEMS && held.every(({ number }, index) => number === (held[0]?.number ?? 0) + index))
    .sort((a, b) => b.length - a.length);
  if (found === undefined) return undefined;
  const items = found.map(({ number, at }, index) => ({ number, text: content.slice(at, found[index + 1]?.at) }));
  // The last item ends where the others do: after as many paragraphs.
  const last = items.pop();
  if (last === undefined) return undefined;
  const most = Math.max(...items.map(({ text }) => text.trim().split(PARAGRAPH_RE).length));
  const text = last.text.split(PARAGRAPH_RE).slice(0, most).join("\n\n");
  const after = last.text.split(PARAGRAPH_RE).slice(most).join("\n\n");
  return { items: [...items, { number: last.number, text }], before: content.slice(0, found[0]?.at), after, label: found[0]?.label ?? "" };
}

/** "1 to 30", "7, 28 to 30". */
export function inRanges(numbers: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last?.[1] === number - 1) last[1] = number;
    else ranges.push([number, number]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}${to === from + 1 ? ", " : " to "}${to}`)).join(", ");
}

/** What the reader is told of them. They are numbers and nothing else of the text. */
export function askForItems(numbers: readonly number[]): string {
  return `The data numbers its items, and it holds these: ${inRanges(numbers)}. Go through them in that order and make one point of each item. Begin it with its number and a colon, as "7: ", then say what the item is about and all that the data says on it: who, what, when, how much. Never spread an item over several points, and make no point of anything else: a date, a place or who was there goes into the summary.`;
}

const HAS_NUMBER_RE = /^[^\p{L}\p{N}]{0,6}(?:(\p{L}{2,12})[ \t]+)?(?:n[or]\.[ \t]?|#)?(\d{1,3})(?:[*_]{0,2}[ \t]*[.:)\]．、：）](?!\d)|[ \t]+[\u2013\u2014-][ \t]|(?=[ \t]))[*_ \t]*/iu;
const LABELS: ReadonlySet<string> = new Set("point item number no nr task topic entry step punkt aufgabe schritt thema nummer".split(" "));

/** The number that a point begins with, and the point without it. "30 people came" begins with none. */
function numberOf(point: string, label: string): { number?: number; said: string } {
  const [all = "", named, digits] = HAS_NUMBER_RE.exec(point) ?? [];
  if (digits === undefined) return { said: point };
  const isNamed = named !== undefined && (LABELS.has(named.toLowerCase()) || named.toLowerCase() === label);
  const isMarked = named === undefined && !/\d[ \t]*$/.test(all);
  return isNamed || isMarked ? { number: Number(digits), said: point.slice(all.length).trim() || point } : { said: point };
}

const ENOUGH_SHARED = 0.45;
/** A word that the text has nowhere counts a little: the reader has words of its own. */
const OF_ITS_OWN = 0.3;
/** So much more has to speak for another item than for the one whose number a point has. */
const CLEARLY_MORE = 0.3;
const MOST_CHARS = 600;
const MOST_PASSES = 4;

/** Numbers of two digits and more, "1,200" and "1200" as one: a cost, a date. */
const figuresIn = (text: string): string[] => [...new Set((text.replace(/(?<=\d)[.,' ](?=\d{3}(?!\d))/g, "").match(/\d{2,}/g) ?? []))];

/** What a text says, to be compared: its words and its figures. */
const saidIn = (text: string): Set<string> => new Set([...contentWords(text), ...figuresIn(text)]);

/** What was noted on each item. */
class NotesOnItems {
  private readonly text: NumberedText;
  private readonly words: Map<number, ReadonlySet<string>>;
  private readonly around: ReadonlySet<string>;
  private readonly heldBy = new Map<string, number>();
  private readonly notes = new Map<number, string>();
  private readonly beside: string[] = [];
  /** The item that a list ended at when it was full: more may be said of it. */
  private cutAt: number | undefined;

  constructor(text: NumberedText) {
    this.text = text;
    this.words = new Map(text.items.map((item) => [item.number, saidIn(item.text)]));
    this.around = saidIn(`${text.before}\n${text.after}`);
    for (const words of this.words.values()) for (const word of words) this.heldBy.set(word, (this.heldBy.get(word) ?? 0) + 1);
  }

  /** How much of what is said stands in the item, where a word of many items says little. */
  private share(said: ReadonlySet<string>, held: ReadonlySet<string>): number {
    let [all, shared] = [0, 0];
    for (const word of said) {
      const count = this.heldBy.get(word);
      const weight = count === undefined ? OF_ITS_OWN : 1 / count;
      all += weight;
      if (held.has(word)) shared += weight;
    }
    return all === 0 ? 0 : shared / all;
  }

  private itemOf(said: string, number: number | undefined): number | undefined {
    const words = saidIn(said);
    let best = { number: undefined as number | undefined, share: 0 };
    for (const [one, held] of this.words) {
      const share = this.share(words, held);
      if (share > best.share) best = { number: one, share };
    }
    const own = number === undefined ? undefined : this.words.get(number);
    if (own !== undefined && best.share < this.share(words, own) + CLEARLY_MORE) return number;
    return best.share >= ENOUGH_SHARED ? best.number : own && number;
  }

  /** Takes over what one reading noted. */
  add(points: readonly string[], endsEarly: boolean): void {
    const read = new Map<number, string>();
    let last: number | undefined;
    for (const point of points) {
      const { number, said } = numberOf(point, this.text.label);
      const item = this.itemOf(said, number);
      if (item === undefined) {
        if (this.isSaidAround(said) && !this.beside.includes(said)) this.beside.push(said);
        continue;
      }
      last = item;
      const held = read.get(item);
      if (held === undefined) read.set(item, said);
      else if (!held.toLowerCase().includes(said.toLowerCase())) read.set(item, `${held.replace(/[.;,\s]{1,4}$/, "")}; ${said}`.slice(0, MOST_CHARS));
    }
    this.cutAt = endsEarly ? last : undefined;
    for (const [item, said] of read) {
      const before = this.notes.get(item);
      if (before === undefined || this.leftOut(item, said) <= this.leftOut(item, before)) this.notes.set(item, said);
    }
  }

  private isSaidAround(said: string): boolean {
    const words = [...saidIn(said)];
    const known = words.filter((word) => this.around.has(word)).length;
    return words.length > 1 && known / words.length >= 0.6 && figuresIn(said).every((figure) => this.around.has(figure));
  }

  /** How many figures of the item are not in what was noted on it. */
  private leftOut(item: number, said: string): number {
    const text = this.text.items.find(({ number }) => number === item)?.text ?? "";
    const held = figuresIn(said);
    return figuresIn(text.replace(BEGINS_ITEM_RE, "")).filter((figure) => !held.includes(figure)).length;
  }

  get missing(): NumberedItem[] {
    return this.text.items.filter(({ number }) => !this.notes.has(number));
  }

  /** What is to be read again: the missing ones, and once those of which a figure was left out. */
  toRead(withFigures: boolean): NumberedItem[] {
    const { items } = this.text;
    const short = withFigures ? items.filter(({ number }) => this.leftOut(number, this.notes.get(number) ?? "") > 0 && this.notes.has(number)) : [];
    // Where most of them have none, the reader did not take them for a part of the answer.
    const again = short.length * 3 <= items.length ? short : [];
    return items.filter((item) => !this.notes.has(item.number) || item.number === this.cutAt || again.includes(item));
  }

  all(): string[] {
    const { items } = this.text;
    return [...items.flatMap(({ number }) => (this.notes.has(number) ? [`${number}: ${this.notes.get(number)}`] : [])), ...this.beside];
  }
}

interface OneReading {
  readonly points: readonly string[];
  readonly endsEarly: boolean;
}

/** Reads on until each item has its note. `read` is given only the items that are still to be read. */
export async function readEachItem(
  text: NumberedText,
  first: OneReading,
  read: (content: string, numbers: readonly number[]) => Promise<OneReading | undefined>,
): Promise<{ points: string[]; missing: number[] }> {
  const notes = new NotesOnItems(text);
  notes.add(first.points, first.endsEarly);
  const lastItem = text.items.at(-1);
  for (let pass = 0; pass < MOST_PASSES; pass += 1) {
    const open = notes.toRead(pass === 0);
    if (open.length === 0) break;
    const left = notes.missing.length;
    // What stands after the last item was not read either where the list ended before it.
    const tail = left > 0 && lastItem !== undefined && open.includes(lastItem) ? `\n\n${text.after}` : "";
    const next = await read(`${open.map((item) => item.text.trim()).join("\n\n")}${tail}`, open.map(({ number }) => number));
    if (next === undefined) break;
    notes.add(next.points, next.endsEarly);
    if (pass > 0 && notes.missing.length === left) break;
  }
  return { points: notes.all(), missing: notes.missing.map(({ number }) => number) };
}

/** What she is told of the numbers, beside `notesOnly`. */
export function aboutTheNumbers(text: NumberedText, missing: readonly number[]): string {
  const all = `The text has ${text.items.length} numbered items, ${inRanges(text.items.map(({ number }) => number))}`;
  return missing.length === 0 ? `\n(${all}, and each has its note above.)` : `\n(${all}. There is no note on ${inRanges(missing)}: say so.)`;
}
