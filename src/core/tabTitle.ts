import type { SeenWord } from "./sight/types.ts";

/**
 * Tells the title of the page, as a tab or a title bar shows it, from an address: the desktop tells
 * the title of every window, so where the same words stand in its toolbar they are no address.
 */

/** Letters and digits alone: a reader gets the spaces and signs between them wrong first. */
const lettersOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** How many letters of `read` are not those of `title` from its letter `at` on. */
const wrongLetters = (read: string, title: string, at = 0): number =>
  read.split("").filter((letter, i) => letter !== title[at + i]).length;

/** One letter in five may be misread. */
const isLikely = (wrong: number, letters: number): boolean => wrong <= letters / 5;

/** Whether a page's `title` starts with what was read as `address`: some pages are called so. */
export function startsTitle(address: string, title: string): boolean {
  const read = lettersOf(address);
  return read.length > 0 && isLikely(wrongLetters(read, lettersOf(title)), read.length);
}

/** So many letters beside those of an address have to be the title's as well. */
const TITLE_LETTERS = 3;

/**
 * Where in `row`, words that stand together in a toolbar, the window's `title` is. A tab may show
 * only its start. Null when the row has no more of it than an address: "example.com" of "example.com -
 * Search" is in the bar as well.
 */
export function titleSpan(
  row: readonly SeenWord[],
  title: string,
  isAddress: (word: string) => boolean,
): { left: number; right: number } | null {
  const addresses = title.split(/\s+/).filter(isAddress);
  const hasPath = addresses.some((word) => word.includes("/"));
  const wanted = lettersOf(title);
  let span: { left: number; right: number } | null = null;
  let longest = 0;
  for (const [i, first] of row.entries()) {
    let length = 0;
    let wrong = 0;
    let beside = 0;
    for (const word of row.slice(i)) {
      // An address is the bar's, unless the title has one as well, and with a path if that has one.
      const isBars = addresses.length === 0 || (word.text.includes("/") && !hasPath);
      if (isAddress(word.text) && isBars) break;
      const letters = lettersOf(word.text);
      const wrongHere = wrongLetters(letters, wanted, length);
      // The mark before a title, and the button behind it, are not its own.
      if (wrongHere === letters.length && (letters || length === 0)) break;
      length += letters.length;
      wrong += wrongHere;
      if (!isLikely(wrong, length)) break;
      if (!isAddress(word.text)) beside += letters.length;
      if (beside < TITLE_LETTERS || length <= longest) continue;
      longest = length;
      span = { left: first.left, right: word.right };
    }
  }
  return span;
}
