import type { SealedDocument, SealedLog } from "./sealedFile.ts";

/**
 * How a store of his or her words takes part in "Erase everything about ...", "Forget our
 * conversations" and "Forget that last message". Each store says itself which of its fields are
 * words (said by someone, or shown to him) and never offers the app's own values of a field
 * ("daily", "waiting"), so that erasing such a word takes nothing with it.
 */

/** Which of what is kept goes. */
export interface Erased {
  /** Whether a text holds what goes. */
  holds(text: string): boolean;
  /** Whether the name of a tool does: only a name he gave (`workflow:letter-to-marten`) can. */
  holdsTool(name: string): boolean;
  /** Only what was put there from this time (ms) on. What has no time stays. */
  readonly since?: number;
  /** What was put there after this time (ms) stays: he said it after he asked. */
  readonly until?: number;
  /** His messages that go: what was made of one goes with it. */
  readonly messages?: readonly string[];
  /** All of it goes, so a damaged copy that can't be looked into goes as well. */
  readonly everything?: boolean;
}

/** What a store let go of. */
export interface WordsDropped {
  readonly dropped: number;
  /** Damaged copies set aside earlier that do not open, so any of them may hold it. */
  readonly unopened?: number;
}

export interface WordsKept {
  /** The words of each thing that goes. */
  find(erased: Erased): Promise<string[]>;
  /**
   * For work that goes on by itself: ends at once what is made of it, without a word, and keeps it
   * out of what other work under way comes back with. Asked of every store before the first is
   * emptied, so that none of it is told or written down meanwhile.
   */
  stop?(erased: Erased): void;
  /**
   * Takes them out of memory at once, and off the disk. Throws while the file is busy; the same
   * call made again then finishes it, and takes nothing more.
   */
  drop(erased: Erased): Promise<WordsDropped>;
}

export type KeptWords = readonly (string | null | undefined)[];

/** What goes when everything does. */
export const EVERYTHING: Erased = { everything: true, holds: () => true, holdsTool: () => true };

function timeOf(at: string | number | null | undefined): number {
  return typeof at === "number" ? at : Date.parse(at ?? "");
}

/** Whether a thing with these words, put there at `at`, goes. */
export function goes(
  erased: Erased,
  words: KeptWords,
  at?: string | number | null,
  tools: readonly string[] = [],
  madeOf?: (message: string) => boolean,
): boolean {
  const ms = timeOf(at);
  if (erased.since !== undefined && !(ms >= erased.since)) return false;
  if (erased.until !== undefined && ms > erased.until) return false;
  return (
    erased.everything === true ||
    words.some((text) => Boolean(text) && erased.holds(text ?? "")) ||
    tools.some((name) => erased.holdsTool(name)) ||
    (madeOf !== undefined && (erased.messages ?? []).some(madeOf))
  );
}

/**
 * For a store that reads its document when it starts: reads it again if it was busy then, and
 * throws while it still is. (`load` may warn and go on: whether it was read is asked of the
 * document.) Nothing was saved since, as the document refuses to be written over unread.
 */
export async function readIfBusyBefore(
  document: SealedDocument | null,
  load: () => Promise<unknown>,
): Promise<void> {
  if (!document?.hasTransientReadFailure()) return;
  await load();
  if (document.hasTransientReadFailure()) {
    throw new Error(
      `"${document.sealedName}" can't be read right now; another program may have it open.`,
    );
  }
}

/** Every text inside a value whose shape is not the app's: what a tool was given, a saved payload. */
export function textsIn(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (typeof value === "number") into.push(String(value));
  else if (Array.isArray(value)) for (const entry of value) textsIn(entry, into);
  else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      // A plain name is the field's own; "Anna Berg" as a key is something given.
      if (!/^[a-z]\w*$/.test(key)) into.push(key);
      textsIn(entry, into);
    }
  }
  return into;
}

export interface KeptList<T> {
  /** Reads what is saved, if that was not done yet. Throws while it can't be read. */
  ready?: () => Promise<unknown>;
  all: () => readonly T[];
  words: (item: T) => KeptWords;
  /**
   * When it was put there. One with no time counts as there when he asked, and as no part of his
   * last message, so every store that is saved gives one: an erase finished late would otherwise
   * take what he added since.
   */
  at: (item: T) => string | number | null | undefined;
  tools?: (item: T) => readonly string[];
  /** Whether the item was made of this message of his. */
  madeOf?: (item: T, message: string) => boolean;
  /** Takes these out of memory. */
  remove: (gone: ReadonlySet<T>) => void;
  /** Saves what is left. Throws when it could not be saved. */
  save?: () => Promise<unknown>;
  /** Whether something the store itself took out of memory is still on the disk. */
  unsaved?: () => boolean;
  /** Where it is saved: a copy she could not read is set aside, and those are looked through too. */
  document?: () => SealedDocument | null;
}

/** Stands where work that was going came back with something he had erased meanwhile. */
export const ERASED_FROM_RESULT =
  "What came back mentioned something you erased while this was running, so it is not kept.";

/** Whether what a run came back with holds one of the things erased while it was going. */
export function bringsBack(erased: readonly Erased[] | undefined, ...what: unknown[]): boolean {
  if (!erased || erased.length === 0) return false;
  return textsIn(what).some((text) => erased.some((gone) => gone.holds(text)));
}

/** Takes these out of a list that is passed around as it is. */
export function takeOut<T>(list: T[], gone: ReadonlySet<T>): void {
  list.splice(0, list.length, ...list.filter((item) => !gone.has(item)));
}

/** The words of a store that is a list of things, each with a few texts. */
export function listOfWords<T>(list: KeptList<T>): WordsKept {
  // What was taken out of memory is still on the disk until it could be saved once.
  let unsaved = false;
  const { madeOf } = list;
  const going = (erased: Erased): T[] =>
    list
      .all()
      .filter((item) =>
        goes(
          erased,
          list.words(item),
          list.at(item),
          list.tools?.(item),
          madeOf && ((message) => madeOf(item, message)),
        ),
      );
  return {
    async find(erased) {
      await list.ready?.();
      return going(erased).map((item) => list.words(item).filter(Boolean).join(" "));
    },
    async drop(erased) {
      await list.ready?.();
      const gone = new Set(going(erased));
      if (gone.size > 0) list.remove(gone);
      if (list.save && (unsaved || gone.size > 0 || list.unsaved?.())) {
        unsaved = true;
        await list.save();
        unsaved = false;
      }
      const document = list.document?.() ?? null;
      if (document === null || erased.since !== undefined) return { dropped: gone.size };
      if (document.movesAsideOnNextWrite) await document.setAside();
      const aside = await document.dropKeptAside((text) => erased.holds(text), erased.everything);
      return {
        dropped: gone.size + aside.dropped,
        ...(aside.unopened > 0 ? { unopened: aside.unopened } : {}),
      };
    },
  };
}

/** The words of a log, one record to a line. A line that is no record is looked through whole. */
export function logOfWords<T extends object>(
  log: () => SealedLog,
  shape: {
    words: (record: T) => KeptWords;
    at?: (record: T) => string | number | null | undefined;
    tools?: (record: T) => readonly string[];
  },
): WordsKept {
  const wordsOf = (record: unknown): KeptWords =>
    typeof record === "object" && record !== null ? shape.words(record as T) : [String(record)];
  const recordGoes = (erased: Erased, record: unknown): boolean =>
    typeof record === "object" && record !== null
      ? goes(erased, wordsOf(record), shape.at?.(record as T), shape.tools?.(record as T))
      : goes(erased, wordsOf(record));
  return {
    async find(erased) {
      const records = await log().readAll();
      return records
        .filter((record) => recordGoes(erased, record))
        .map((record) => wordsOf(record).filter(Boolean).join(" "));
    },
    drop: (erased) => log().dropRecords((record) => recordGoes(erased, record)),
  };
}

/** Several lists of one store, or stores of one place, as one. */
export function allWords(...parts: readonly WordsKept[]): WordsKept {
  return {
    async find(erased) {
      const found: string[] = [];
      for (const part of parts) found.push(...(await part.find(erased)));
      return found;
    },
    stop(erased) {
      for (const part of parts) part.stop?.(erased);
    },
    async drop(erased) {
      let dropped = 0;
      let unopened = 0;
      const failed: unknown[] = [];
      for (const part of parts) {
        try {
          const done = await part.drop(erased);
          dropped += done.dropped;
          unopened += done.unopened ?? 0;
        } catch (error) {
          failed.push(error);
        }
      }
      // One busy file never keeps the rest from being emptied.
      if (failed.length > 0) throw failed[0];
      return { dropped, ...(unopened > 0 ? { unopened } : {}) };
    },
  };
}
