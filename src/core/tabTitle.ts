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

/** A window's title, ready to be looked for in many rows. */
export interface PageTitle {
  letters: string;
  /** One of its words is an address; and one with a path. */
  hasAddress: boolean;
  hasPath: boolean;
}

export function pageTitle(title: string, isAddress: (word: string) => boolean): PageTitle {
  const addresses = title.split(/\s+/).filter(isAddress);
  return {
    letters: lettersOf(title),
    hasAddress: addresses.length > 0,
    hasPath: addresses.some((word) => word.includes("/")),
  };
}

/**
 * Where in `row`, words that stand together in a toolbar, the window's `title` is. A tab may show
 * only its start. Null when the row has no more of it than an address: "example.com" of "example.com -
 * Search" is in the bar as well.
 */
export function titleSpan(
  row: readonly (SeenWord & { isAddress: boolean })[],
  title: PageTitle,
): { left: number; right: number } | null {
  const words = row.map((word) => ({ ...word, letters: lettersOf(word.text) }));
  let span: { left: number; right: number } | null = null;
  let longest = 0;
  for (const [i, first] of words.entries()) {
    let length = 0;
    let wrong = 0;
    let beside = 0;
    for (let at = i; at < words.length; at += 1) {
      const word = words[at] ?? first;
      // An address is the bar's, unless the title has one as well, and with a path if that has one.
      const isBars = !title.hasAddress || (word.text.includes("/") && !title.hasPath);
      if (word.isAddress && isBars) break;
      const wrongHere = wrongLetters(word.letters, title.letters, length);
      // The mark before a title, and the button behind it, are not its own.
      if (wrongHere === word.letters.length && (word.letters || length === 0)) break;
      length += word.letters.length;
      wrong += wrongHere;
      if (!isLikely(wrong, length)) break;
      if (!word.isAddress) beside += word.letters.length;
      if (beside < TITLE_LETTERS || length <= longest) continue;
      longest = length;
      span = { left: first.left, right: word.right };
    }
  }
  return span;
}
