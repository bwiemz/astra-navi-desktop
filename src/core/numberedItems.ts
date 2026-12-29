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

/** Which items the reader is asked for, and whether it left out much of them before. */
export interface ItemsAsked {
  readonly numbers: readonly number[];
  readonly again?: boolean;
}

/** What the reader is told of them. They are numbers and nothing else of the text. */
export function askForItems({ numbers, again }: ItemsAsked): string {
  return `${again ? "An earlier reading left out who does what, by which day and what it costs. " : ""}The data numbers its items, and it holds these: ${inRanges(numbers)}. Go through them in that order and make one point of each item. Begin it with its number and a colon, as "7: ", then say what the item is about and all that the data says on it: who, what, when, how much. Never spread an item over several points, and make no point of anything else: a date, a place or who was there goes into the summary.`;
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

const WORD_RE = /(?<![\p{L}\p{N}])\p{L}[\p{L}\p{M}'’-]+/gu;

/**
 * The names and days in a text: what is written with a capital also within a sentence, and nowhere
 * without. In a language that writes every noun so, they cannot be told from the rest.
 */
function namesOf(text: string): ReadonlySet<string> {
  const small = new Set<string>();
  const within = new Set<string>();
  let count = 0;
  for (const { 0: word, index: at } of text.matchAll(WORD_RE)) {
    count += 1;
    if (!/^\p{Lu}/u.test(word)) small.add(word.toLowerCase());
    else if (/[\p{L}\p{N},][ \t]$/u.test(text.slice(Math.max(0, at - 2), at))) within.add(word.toLowerCase());
  }
  const names = [...within].filter((word) => word.length > 2 && !small.has(word));
  return new Set(names.length * 4 > small.size && count > 200 && names.length > 60 ? [] : names);
}

/** "29 agenda items", counted by the reader: the app knows how many there are. */
const COUNT_OF_ITEMS_RE =
  /\b(?:\d{1,3}|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen)\s+((?:[\p{L}-]+\s+){0,2}?(?:items|points|topics|entries|matters|tasks))\b/giu;

/** The summary without a count of the items that the text itself does not give. */
export function withoutCounts(summary: string, { items, before, after }: NumberedText): string {
  const text = `${before}\n${items.map((item) => item.text).join("\n")}\n${after}`.toLowerCase();
  return summary.replace(COUNT_OF_ITEMS_RE, (all, rest: string) => {
    if (Number.parseInt(all, 10) === items.length || text.includes(all.toLowerCase())) return all;
    return /^\p{Lu}/u.test(all) ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : rest;
  });
}
/** A remark on all of them, which is said of none: "For each point, a member reported the costs." */
const OF_ALL_ITEMS_RE = /\b(?:each|every|all)\s+(?:of\s+the\s+)?(?:\p{L}+\s+)?(?:points?|items?|topics?|entry|entries|matters?|tasks?)\b|\b(?:items|points|topics|matters)\s+(?:were|are)\b/iu;

/** What a text says, to be compared: its words and its figures. */
const saidIn = (text: string): Set<string> => new Set([...contentWords(text), ...figuresIn(text)]);

/** What was noted on each item. */
class NotesOnItems {
  private readonly text: NumberedText;
  private readonly words: Map<number, ReadonlySet<string>>;
  private readonly around: ReadonlySet<string>;
  private readonly heldBy = new Map<string, number>();
  /** The names, days and figures of each item. */
  private readonly details: Map<number, readonly string[]>;
  private readonly notes = new Map<number, string>();
  private readonly beside: string[] = [];
  /** The item that a list ended at when it was full: more may be said of it. */
  private cutAt: number | undefined;

  constructor(text: NumberedText) {
    this.text = text;
    this.words = new Map(text.items.map((item) => [item.number, saidIn(item.text)]));
    this.around = saidIn(`${text.before}\n${text.after}`);
    const names = namesOf(`${text.before}\n${text.items.map((item) => item.text).join("\n")}`);
    this.details = new Map(
      text.items.map((item) => {
        const said = item.text.replace(BEGINS_ITEM_RE, "");
        const words = [...new Set([...said.matchAll(WORD_RE)].map(([word]) => word.toLowerCase()))];
        return [item.number, [...figuresIn(said), ...words.filter((word) => names.has(word))]];
      }),
    );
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
    const all = points.map((point) => numberOf(point, this.text.label));
    // Where it gives the items their numbers, a point without one is a remark on the whole.
    const givesNumbers = all.filter(({ number }) => number !== undefined).length * 2 >= all.length;
    for (const { number, said } of all) {
      const isRemark = number === undefined && (givesNumbers || OF_ALL_ITEMS_RE.test(said));
      const item = isRemark ? undefined : this.itemOf(said, number);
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
      if (before === undefined || this.leftOut(item, said).length <= this.leftOut(item, before).length) this.notes.set(item, said);
    }
  }

  private isSaidAround(said: string): boolean {
    const words = [...saidIn(said)];
    const known = words.filter((word) => this.around.has(word)).length;
    return words.length > 1 && known / words.length >= 0.6 && figuresIn(said).every((figure) => this.around.has(figure));
  }

  /** The names, days and figures of the item that are not in what was noted on it. */
  private leftOut(item: number, said: string): string[] {
    const held = new Set([...figuresIn(said), ...[...said.matchAll(WORD_RE)].map(([word]) => word.toLowerCase().replace(/['’]s$/, ""))]);
    return (this.details.get(item) ?? []).filter((detail) => !held.has(detail));
  }

  /** Whether a figure, or more than half of its names and days, are missing in the note on an item. */
  private isShort(item: number): boolean {
    const said = this.notes.get(item);
    if (said === undefined) return false;
    const left = this.leftOut(item, said);
    return left.some((detail) => /^\d/.test(detail)) || left.length * 2 > (this.details.get(item)?.length ?? 0);
  }

  get missing(): NumberedItem[] {
    return this.text.items.filter(({ number }) => !this.notes.has(number));
  }

  /** What is to be read again: the missing ones, and once those of which much was left out. */
  toRead(withShort: boolean): NumberedItem[] {
    return this.text.items.filter(({ number }) => !this.notes.has(number) || number === this.cutAt || (withShort && this.isShort(number)));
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
  read: (content: string, items: ItemsAsked) => Promise<OneReading | undefined>,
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
    const next = await read(`${open.map((item) => item.text.trim()).join("\n\n")}${tail}`, { numbers: open.map(({ number }) => number), again: open.length > left });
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
