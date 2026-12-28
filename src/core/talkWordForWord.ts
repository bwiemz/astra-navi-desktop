import type { MemoryStore } from "./memory.ts";
import type { HerStore } from "./store.ts";
import { EPISODE_ROWS, rowsOfWords, type OpenedRow } from "./wordsInRows.ts";
import { allWords, type Erased, type WordsKept } from "./wordsKept.ts";

/** The context of a moment that is a talk with her on his phone, while this PC was out of reach. */
export const OFFLINE_CHAT_BUCKET = "mobile:offline-chat";

/** A moment that is talk itself: said to her on the phone, or told him by her. */
const isTalk = ({ meta, text }: OpenedRow): boolean =>
  meta["kind"] === "proactive_alert" || text("context_bucket") === OFFLINE_CHAT_BUCKET;

/**
 * What of her moments, her notes and her record of the night goes with the talk it is from, while
 * the rest of them stays: with all of it ("Forget our conversations") each line kept as it was
 * said, with his last message what she wrote down of having learned from it and of telling him
 * what it asked for. An erase by a word takes a whole moment or note, through a report of its own
 * (`REPORTED_PLACES`).
 */
export function talkWordForWord(of: {
  readonly store: () => HerStore | null;
  readonly memory: () => MemoryStore | null;
}): WordsKept {
  /** She wrote of a note that has gone, as with the message it was made of. */
  const isOfNoNote = ({ memoryId, status }: OpenedRow["meta"]): boolean =>
    typeof memoryId === "string" && status !== "forgotten" && !of.memory()?.get(memoryId);
  const lines = allWords(rowsOfWords(of.store, { ...EPISODE_ROWS, where: isTalk }), {
    find: () =>
      Promise.resolve(
        (of.memory()?.allHistory() ?? []).flatMap(({ sourceExcerpt }) => sourceExcerpt ?? []),
      ),
    drop: async ({ until }) => {
      const taken = await of.memory()?.forgetExcerpts(until);
      return { dropped: taken?.length ?? 0 };
    },
  });
  const cameOfIt = allWords(
    rowsOfWords(of.store, {
      ...EPISODE_ROWS,
      where: ({ meta }) => meta["kind"] === "memory_mutation",
    }),
    rowsOfWords(of.store, {
      ...EPISODE_ROWS,
      where: ({ meta }) => typeof meta["askedAt"] === "string",
      at: ({ meta }) => meta["askedAt"],
    }),
    rowsOfWords(of.store, {
      table: "dreaming_journal",
      key: "id",
      at: ({ meta }) => meta["sourceTurnAt"] ?? (isOfNoNote(meta) ? meta["at"] : null),
    }),
  );
  const which = (erased: Erased): WordsKept => {
    if (erased.since !== undefined) return cameOfIt;
    return erased.everything === true ? lines : allWords();
  };
  return {
    find: (erased) => which(erased).find(erased),
    drop: (erased) => which(erased).drop(erased),
  };
}
