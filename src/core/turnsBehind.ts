import { contentWords } from "./memoryProvenance.ts";

/** What of a turn a note can be written from. */
export interface TurnWritten {
  readonly said: string;
  readonly reply: string | null;
  readonly did: readonly { readonly tool: string; readonly detail: string }[];
}

export interface WrittenFrom<T> {
  /** Every turn a text of the write-up may have been made from. */
  behind(text: string): readonly T[];
  /** The turn that shares the most words with it; the first of those that share as many. */
  closest(text: string): T | undefined;
}

/** How a write-up names him, and "me" and "my", which every message has. */
const NAMES_HIM = contentWords("I my captain owner");
/** `contentWords` leaves it out, and it can be all that a message says. */
const SAYS_NOT = /\b(?:no|not|nor|cannot)\b|n['\u2019]t\b/i;
/** A message of fewer words ("He is as well") says what it says with those of others. */
const FEW_WORDS = 3;

/**
 * Of a stretch of talk written up at once, the turns a text of the write-up may be from. Whether
 * it can stand without a message is read off its words, and she writes in words of her own: only
 * a text that other messages say every word of, and this one says none of, is surely not from it.
 */
export function writtenFrom<T extends TurnWritten>(
  turns: readonly T[],
  addressTerms: readonly string[] = [],
): WrittenFrom<T> {
  const wordsOf = (text: string): Set<string> => {
    const words = new Set([...contentWords(text, addressTerms)].filter((w) => !NAMES_HIM.has(w)));
    if (SAYS_NOT.test(text)) words.add("not");
    return words;
  };
  const his = turns.map(({ said, did }) =>
    wordsOf([said, ...did.flatMap(({ tool, detail }) => [tool, detail])].join("\n")),
  );
  const hers = turns.map(({ reply }) => wordsOf(reply ?? ""));
  const saysIt = (word: string): readonly T[] => {
    const said = turns.filter((_, i) => his[i]?.has(word));
    if (said.length > 0) return said;
    // Hers alone: what he said to it next can be what makes it so.
    return turns.filter((_, i) => hers[i]?.has(word) || hers[i - 1]?.has(word));
  };
  return {
    behind(text) {
      const sayers = [...wordsOf(text)].map(saysIt);
      if (sayers.length === 0 || sayers.some((who) => who.length === 0)) return turns;
      const any = new Set(sayers.flat());
      return turns.filter((turn, i) => any.has(turn) || (his[i]?.size ?? 0) < FEW_WORDS);
    },
    closest(text) {
      const words = [...wordsOf(text)];
      const shared = turns.map(
        (_, i) => words.filter((word) => his[i]?.has(word) || hers[i]?.has(word)).length,
      );
      return turns[shared.indexOf(Math.max(...shared))];
    },
  };
}
