import { describe, expect, it } from "vitest";
import type { SeenWord } from "../src/core/sight/types.ts";
import { startsTitle, titleSpan } from "../src/core/tabTitle.ts";

const isAddress = (word: string): boolean => /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(word);

/** Words ten units a letter, one space apart. */
function row(text: string): SeenWord[] {
  let left = 0;
  return text.split(" ").map((word) => {
    const seen = { text: word, left, top: 0, right: left + word.length * 10, bottom: 14 };
    left = seen.right + 10;
    return seen;
  });
}

/** The words of `read` that are the title. */
function titleIn(read: string, title: string): string | null {
  const words = row(read);
  const span = titleSpan(words, title, isAddress);
  if (!span) return null;
  return words
    .filter((word) => word.left >= span.left && word.right <= span.right)
    .map((word) => word.text)
    .join(" ");
}

describe("the title of the page in a toolbar", () => {
  it.each([
    [
      "@ dkb.de - Google Search x +",
      "dkb.de - Google Search - Google Chrome",
      "dkb.de - Google Search",
    ],
    // Cut short by the tab, a letter misread, a space lost, and the next tab right behind it.
    ["dkb.de - Goo", "dkb.de - Google Search - Google Chrome", "dkb.de - Goo"],
    ["91 kbe.be - Google Search", "kbc.be - Google Search", "kbe.be - Google Search"],
    ["ing.nlinloggen - Search", "ing.nl inloggen - Search", "ing.nlinloggen - Search"],
    ["Log in to ing.nl x github.com", "Log in to ing.nl", "Log in to ing.nl"],
    ["ing.nl/a - Google Search", "ing.nl/a - Google Search", "ing.nl/a - Google Search"],
    ["5 Overviev x github.com", "Overview", "Overviev"],
  ])("is found in %s", (read, title, found) => {
    expect(titleIn(read, title)).toBe(found);
  });

  it.each([
    // The address alone is in the bar as well, and with a path it can only be the bar's.
    ["C ing.nl", "ing.nl - Inloggen"],
    ["C ing.nl/inloggen", "ing.nl inloggen"],
    ["C mijn.ing.nl Sign in", "ing.nl - Sign in"],
    ["C mijn.ing.nl", "Mijn ING.NL"],
    ["C github.com", "GitHub com"],
    ["C ing.nl", ""],
    ["", "ing.nl - Inloggen"],
  ])("is not found in %s", (read, title) => {
    expect(titleIn(read, title)).toBeNull();
  });

  it("starts with an address when the page is called so", () => {
    expect(startsTitle("paypal.con", "paypal.com - Google Chrome")).toBe(true);
    expect(startsTitle("https://paypal.com", "paypal.com - Google Chrome")).toBe(false);
    expect(startsTitle("mijn.ing.nl", "ing.nl - Google Chrome")).toBe(false);
    expect(startsTitle("ing.nl", "Overview - Google Chrome")).toBe(false);
    expect(startsTitle("", "ing.nl")).toBe(false);
  });
});
