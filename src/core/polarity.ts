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
  "mustnt",
  "neednt",
  "shant",
  "oughtnt",
  "mightnt",
  // Softer denials: "I rarely drink coffee" is not "I drink coffee".
  "hardly",
  "barely",
  "rarely",
  "seldom",
  "stopped",
  "quit",
  // "non" also covers English "non smoker" written apart.
  "non",
  "mai",
  "senza",
  "não",
  "nao",
  "sem",
  "sin",
  "jamás",
  "nie",
  "niemals",
  "ohne",
  "nicht",
  "kein",
  "keine",
  "keinen",
  "keinem",
  "keiner",
  "keines",
  "pas",
  "jamais",
  "sans",
  "nunca",
  "nada",
]);

/** Denials written as a phrase: "free of allergies", "gluten-free". */
const NEGATING_PHRASES: readonly RegExp[] = [/\bfree\s+(?:of|from)\b/giu, /\p{L}-free\b/giu];

/**
 * Words that tell a state is over or has changed ("I used to smoke", "not any more"). Two
 * notes alike but for one of these may describe different times; they are not merged.
 */
const CHANGED_STATE = /\bused\s+to\b|\bany\s?more\b|\bno\s+longer\b|\bany\s+longer\b/iu;

/** Prefixes that make a word the opposite of its stem: "nonsmoker", "unhappy", "inconclusive". */
const NEGATING_PREFIXES: readonly string[] = ["non", "un", "in", "dis"];
/** Shorter stems match too many unrelated words ("under" is not "der" negated). */
const MIN_STEM_LENGTH = 4;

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
  ["tolerate", "intolerant"],
  ["tolerates", "intolerant"],
];

const OPPOSITE_OF: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [a, b] of OPPOSITES) {
    map.set(a, [...(map.get(a) ?? []), b]);
    map.set(b, [...(map.get(b) ?? []), a]);
  }
  return map;
})();

/**
 * Words of a sentence, lower-cased, with contractions kept whole and their apostrophe
 * dropped ("doesn't" → "doesnt"), so a negation written either way is seen. A hyphenated
 * negating prefix joins its word ("non-smoker" → "nonsmoker"), as it is often written.
 */
function words(text: string): string[] {
  const out: string[] = [];
  const joined = text.toLowerCase().replace(/\b(non|un|in|dis)-(?=\p{L})/gu, "$1");
  for (const match of joined.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu)) {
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
  for (const phrase of NEGATING_PHRASES) count += [...text.matchAll(phrase)].length;
  return count;
}

/** True when a word in `own` is the prefixed opposite of a word only `other` has. */
function prefixedOpposite(own: ReadonlySet<string>, other: ReadonlySet<string>): boolean {
  for (const word of own) {
    if (other.has(word)) continue;
    for (const prefix of NEGATING_PREFIXES) {
      if (!word.startsWith(prefix)) continue;
      const stem = word.slice(prefix.length);
      if (stem.length >= MIN_STEM_LENGTH && other.has(stem) && !own.has(stem)) return true;
    }
  }
  return false;
}

/**
 * True when one sentence states the reverse of the other: one is negated and the other is
 * not, they differ by a pair of opposite words ("likes" against "dislikes"), or by a
 * negating prefix ("smoker" against "non-smoker").
 */
export function oppositePolarity(a: string, b: string): boolean {
  if (negationCount(a) % 2 !== negationCount(b) % 2) return true;
  const wordsA = new Set(words(a));
  const wordsB = new Set(words(b));
  for (const word of wordsA) {
    for (const opposite of OPPOSITE_OF.get(word) ?? []) {
      if (wordsB.has(opposite) && !wordsA.has(opposite) && !wordsB.has(word)) return true;
    }
  }
  return prefixedOpposite(wordsA, wordsB) || prefixedOpposite(wordsB, wordsA);
}

/**
 * True when two notes that read alike may still not say the same thing, so neither may be
 * merged into or replaced by the other without the owner: they have opposite polarity, carry a
 * different number of denials (in "no como nunca carne" two words make one denial, which
 * parity alone reads as none), or only one tells that something has changed ("used to").
 */
export function mayDisagree(a: string, b: string): boolean {
  return (
    oppositePolarity(a, b) ||
    negationCount(a) !== negationCount(b) ||
    CHANGED_STATE.test(a) !== CHANGED_STATE.test(b)
  );
}
