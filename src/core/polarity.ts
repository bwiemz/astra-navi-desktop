/**
 * Telling "the same thing said twice" from "the opposite thing".
 *
 * Sentence embeddings score "I am allergic to penicillin" and "I am not allergic to
 * penicillin" as near-identical, so a similarity threshold alone will happily merge a fact
 * with its own denial. Anything that decides two notes are duplicates must also ask this
 * module whether one of them says the reverse of the other; when it does, the pair is a
 * contradiction for the user to settle, never a duplicate to merge.
 *
 * The test is deliberately simple and leans towards "these disagree": a false alarm costs
 * the user one look at two notes, a missed one silently throws a true fact away.
 */

/** Words that turn a statement into its denial. Compared after lower-casing. */
const NEGATION_WORDS: ReadonlySet<string> = new Set([
  "not",
  "no",
  "never",
  "none",
  "nobody",
  "nothing",
  "nowhere",
  "neither",
  "nor",
  "without",
  "cannot",
  "cant",
  "dont",
  "doesnt",
  "didnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "wont",
  "wouldnt",
  "shouldnt",
  "couldnt",
  "hasnt",
  "havent",
  "hadnt",
  "aint",
  "stopped",
  "quit",
  "nicht",
  "kein",
  "keine",
  "pas",
  "jamais",
  "nunca",
  "nada",
]);

/** Negating characters inside a run of Chinese or Japanese, which has no spaces between words. */
const CJK_NEGATION = /ない|ません|不|没/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Pairs of words that say opposite things about the same subject. */
const OPPOSITES: readonly (readonly [string, string])[] = [
  ["like", "dislike"],
  ["likes", "dislikes"],
  ["liked", "disliked"],
  ["love", "hate"],
  ["loves", "hates"],
  ["loved", "hated"],
  ["able", "unable"],
  ["allowed", "forbidden"],
  ["enabled", "disabled"],
  ["enable", "disable"],
  ["prefers", "avoids"],
  ["prefer", "avoid"],
  ["safe", "unsafe"],
  ["allergic", "tolerant"],
];

const OPPOSITE_OF: ReadonlyMap<string, string> = new Map(
  OPPOSITES.flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
);

/**
 * Words of a sentence, lower-cased, with contractions kept whole and their apostrophe
 * dropped ("doesn't" → "doesnt"), so a negation written either way is seen.
 */
function words(text: string): string[] {
  const out: string[] = [];
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu)) {
    out.push(match[0].replace(/['’]/g, ""));
  }
  return out;
}

/** How many denials a sentence carries; an odd count reverses it. */
export function negationCount(text: string): number {
  let count = 0;
  for (const word of words(text)) {
    if (NEGATION_WORDS.has(word) || (CJK.test(word) && CJK_NEGATION.test(word))) count += 1;
  }
  return count;
}

/**
 * True when one sentence states the reverse of the other: one is negated and the other is
 * not, or they differ by a pair of opposite words ("likes" against "dislikes").
 */
export function oppositePolarity(a: string, b: string): boolean {
  if (negationCount(a) % 2 !== negationCount(b) % 2) return true;
  const wordsA = new Set(words(a));
  const wordsB = new Set(words(b));
  for (const word of wordsA) {
    const opposite = OPPOSITE_OF.get(word);
    if (
      opposite !== undefined &&
      wordsB.has(opposite) &&
      !wordsA.has(opposite) &&
      !wordsB.has(word)
    ) {
      return true;
    }
  }
  return false;
}
