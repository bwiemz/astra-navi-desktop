import { contentWords } from "./memoryProvenance.ts";

/** What of a turn a note can be written from. */
export interface TurnWritten {
  readonly said: string;
  readonly reply: string | null;
  readonly did: readonly { readonly tool: string; readonly detail: string }[];
}

/** Words a write-up says of its own accord, and "me" and "my", which every message has. */
const OF_THE_WRITE_UP = contentWords(
  "I my captain owner project prefers likes wants needs uses called named works lives asked said " +
    "talked recommended decided plans try run step",
);

/**
 * Of a stretch of talk written up at once, the turns a text of the write-up was made from: those
 * that alone say one of its words. Where none does, more than one say it, and what the first of
 * them said stands without the later ones. A text that shares no word with any (or next to none)
 * may be of all of them.
 */
export function turnsBehind<T extends TurnWritten>(
  turns: readonly T[],
  addressTerms: readonly string[] = [],
): (text: string) => readonly T[] {
  const wordsOf = (text: string): Set<string> => {
    const words = contentWords(text, addressTerms);
    return new Set([...words].filter((word) => !OF_THE_WRITE_UP.has(word)));
  };
  const said = turns.map(({ said: his, reply, did }) =>
    wordsOf([his, reply ?? "", ...did.flatMap(({ tool, detail }) => [tool, detail])].join("\n")),
  );
  return (text) => {
    const words = [...wordsOf(text)];
    const sayers = words.map((word) => turns.filter((_, i) => said[i]?.has(word)));
    const alone = new Set(sayers.flatMap((who) => (who.length === 1 ? who : [])));
    if (alone.size > 0) return turns.filter((turn) => alone.has(turn));
    const shared = turns.map((turn) => sayers.filter((who) => who.includes(turn)).length);
    const most = Math.max(0, ...shared);
    const tied = turns.filter((_, i) => shared[i] === most);
    return most * 2 > words.length ? tied.slice(0, 1) : tied;
  };
}
