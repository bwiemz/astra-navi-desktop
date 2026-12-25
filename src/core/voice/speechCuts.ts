/**
 * When a sentence is worth cutting to be heard sooner, and where. A phrase said in two pieces
 * sounds broken, so it is only done while she would otherwise fall silent.
 */

/** Every piece takes as long to make as about this many letters more: the silence around it. */
const LETTERS_PER_CALL = 20;
/** Room for a piece that takes longer than the ones before it did. */
const SLOWER_THAN_USUAL = 1.3;

/** How long a voice takes for a text, learned from the last ones it made. */
export class SpeechPace {
  private msPerLetter: number | null = null;

  /** Milliseconds `text` may well take; endless while nothing is known. */
  expect(text: string): number {
    if (this.msPerLetter === null) return Number.POSITIVE_INFINITY;
    return (text.length + LETTERS_PER_CALL) * this.msPerLetter * SLOWER_THAN_USUAL;
  }

  note(text: string, tookMs: number): void {
    const now = tookMs / (text.length + LETTERS_PER_CALL);
    this.msPerLetter = this.msPerLetter === null ? now : this.msPerLetter * 0.6 + now * 0.4;
  }
}

/** Nothing shorter is worth a piece of its own. */
const LEAST_LETTERS = 4;
/** As many letters as it takes until there is enough to hear to make the rest meanwhile. */
export const LETTERS_TO_BEGIN_WITH = 23;

const ABBREVIATION_RE = /(?:^|[^\p{L}\p{N}])(?:Mr|Mrs|Ms|Dr|vs|etc|e\.g|i\.e|approx|No)\.$/iu;
const SPACED_MARKS = ".!?…,;:";
const FULL_WIDTH_MARKS = "。！？，、；：";
const CLOSING_MARKS = "」』”’）)\"'";

/**
 * How much of the beginning of `text` to say first: up to its first pause or, with
 * `insidePhrase`, up to a blank once there is enough to begin with. -1 when it has no such place.
 */
export function beginningOf(text: string, insidePhrase: boolean): number {
  let blank = -1;
  for (let i = 0; i < text.length - 1; i += 1) {
    const char = text[i] ?? "";
    if (/\s/.test(char)) {
      if (insidePhrase && i >= LETTERS_TO_BEGIN_WITH) return i + 1;
      blank = i;
      continue;
    }
    const fullWidth = FULL_WIDTH_MARKS.includes(char);
    if (i < LEAST_LETTERS || (!fullWidth && !SPACED_MARKS.includes(char))) continue;
    let after = i + 1;
    while (CLOSING_MARKS.includes(text[after] ?? " ")) after += 1;
    const next = text[after] ?? "";
    if (next === "") return -1;
    const abbreviation =
      char === "." && ABBREVIATION_RE.test(text.slice(Math.max(0, i - 8), i + 1));
    if ((fullWidth || /\s/.test(next)) && !abbreviation) return after;
    // Not a pause: "1,000", "9:30", "v2.5", "Dr. Lee". What stands before it can be said, though.
    if (!insidePhrase || char === ":" || (char === "." && /[\p{L}\p{N}]/u.test(next))) continue;
    if (blank >= LEAST_LETTERS) return blank + 1;
    if (abbreviation) return after;
  }
  return -1;
}
