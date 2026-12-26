import { contentWords } from "./memoryProvenance.ts";

/** What of a turn a note can be written from. */
export interface TurnWritten {
  readonly said: string;
  readonly reply: string | null;
  readonly did: readonly { readonly tool: string; readonly detail: string }[];
}

/**
 * Finds the turn of a stretch that shares the most words with a text written from it; the first
 * of those that share as many. Good enough to put a line of the talk under a note, not to say
 * that the text is of no other turn: a question holds the same words as the answer to it.
 */
export function closestTurn<T extends TurnWritten>(
  turns: readonly T[],
  addressTerms: readonly string[] = [],
): (text: string) => T | undefined {
  const wordsOf = (text: string): Set<string> => contentWords(text, addressTerms);
  const inTurn = turns.map(({ said, reply, did }) =>
    wordsOf([said, reply ?? "", ...did.flatMap(({ tool, detail }) => [tool, detail])].join("\n")),
  );
  return (text) => {
    const words = [...wordsOf(text)];
    const shared = inTurn.map((its) => words.filter((word) => its.has(word)).length);
    return turns[shared.indexOf(Math.max(...shared))];
  };
}
