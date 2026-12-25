import type { SQLOutputValue } from "node:sqlite";
import { KeyUnavailableError, type EncryptedStore } from "./encryptedStore.ts";
import type { HerStore } from "./store.ts";
import { goes, textsIn, type Erased, type WordsKept } from "./wordsKept.ts";

/** The app's own values, whatever was said: looked up in, "waiting" would be in every store. */
const OWN_FIELDS = new Set(
  "id kind type status state mode role source origin level tier class category reason phase scope action event version schemaVersion tool surface severity".split(
    " ",
  ),
);

/** The texts of a saved value that someone said, wrote or was shown. */
function wordsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(wordsIn);
  if (value === null || typeof value !== "object") return textsIn(value);
  return Object.entries(value).flatMap(([key, entry]) => {
    if (typeof entry === "string" && OWN_FIELDS.has(key)) return [];
    // A key that is no plain field name ("Anna Berg") was given.
    return [...(/^[a-z]\w*$/.test(key) ? [] : [key]), ...wordsIn(entry)];
  });
}

/** The texts of a document or a log, one JSON value to a line. */
export function wordsInText(text: string): string[] {
  const parsed = (json: string): string[] | null => {
    if (!/^\s*[{["]/.test(json)) return null;
    try {
      return wordsIn(JSON.parse(json));
    } catch {
      return null;
    }
  };
  return parsed(text) ?? text.split("\n").flatMap((line) => parsed(line) ?? [line]);
}

function wordsInCell(value: SQLOutputValue, enc: EncryptedStore | null): string[] {
  if (typeof value !== "string" || value === "") return [];
  const context = enc?.sealedFieldContext(value);
  if (!enc || context === undefined) return wordsInText(value);
  try {
    return wordsInText(enc.openSealedField(value, context));
  } catch (error) {
    if (error instanceof KeyUnavailableError) throw error;
    return [];
  }
}

/** Whether a table is an index of words, which has their digests and no text to look through. */
export const holdsOnlyDigests = (table: string): boolean => table.endsWith("_words");

export type Row = Record<string, SQLOutputValue>;
export const wordsInRow = (row: Row, enc: EncryptedStore | null): string[] =>
  Object.values(row).flatMap((value) => wordsInCell(value, enc));

export interface WordRows {
  readonly table: string;
  readonly key: string;
  /** Tables whose rows belong to a row of `table`: they are looked through, and go, with it. */
  readonly parts?: readonly { readonly table: string; readonly key: string }[];
}

/** A moment she kept, with where he was, on what page, and with whom. */
export const EPISODE_ROWS: WordRows = {
  table: "episodes",
  key: "id",
  parts: ["episode_contexts", "episode_feedback", "episode_words"].map((table) => ({
    table,
    key: "episode_id",
  })),
};

export interface RowHolding {
  readonly id: SQLOutputValue;
  readonly words: readonly string[];
}

/** The rows of a table of her.db that hold it, themselves or in a part. */
export function rowsHolding(
  db: HerStore,
  { table, key, parts = [] }: WordRows,
  erased: Erased,
): RowHolding[] {
  if (!db.isOpen || !db.hasTable(table)) return [];
  const enc = db.getEncryptedStore();
  const inParts = new Map<SQLOutputValue, string[]>();
  for (const part of parts) {
    if (!db.hasTable(part.table) || holdsOnlyDigests(part.table)) continue;
    for (const row of db.all<Row>(`SELECT * FROM ${part.table}`)) {
      const id = row[part.key] ?? null;
      const words = inParts.get(id) ?? [];
      words.push(...wordsInRow(row, enc));
      inParts.set(id, words);
    }
  }
  return db.all<Row>(`SELECT * FROM ${table}`).flatMap((row) => {
    const id = row[key] ?? null;
    const words = [...wordsInRow(row, enc), ...(inParts.get(id) ?? [])];
    return goes(erased, words, writtenAt(row, enc)) ? [{ id, words }] : [];
  });
}

/** Deletes them, and what belongs to them. */
export function deleteRowsHolding(db: HerStore, rows: WordRows, erased: Erased): number {
  const gone = rowsHolding(db, rows, erased);
  if (gone.length === 0) return 0;
  const parts = (rows.parts ?? []).filter(({ table }) => db.hasTable(table));
  db.together(() => {
    for (const { id } of gone) {
      for (const part of parts) db.run(`DELETE FROM ${part.table} WHERE ${part.key} = ?`, id);
      db.run(`DELETE FROM ${rows.table} WHERE ${rows.key} = ?`, id);
    }
  });
  return gone.length;
}

/** The words of the rows of a table of her.db. */
export function rowsOfWords(store: () => HerStore | null, rows: WordRows): WordsKept {
  return {
    find: async (erased) => {
      const db = store();
      return db ? rowsHolding(db, rows, erased).map(({ words }) => words.join(" ")) : [];
    },
    drop: async (erased) => {
      const db = store();
      return { dropped: db ? deleteRowsHolding(db, rows, erased) : 0 };
    },
  };
}

/** When a row was written, as its sealed `meta` says; null when it does not. */
function writtenAt(row: Row, enc: EncryptedStore | null): string | number | null {
  const meta = row["meta"];
  if (typeof meta !== "string" || meta === "") return null;
  try {
    const context = enc?.sealedFieldContext(meta);
    const opened = JSON.parse(
      enc && context !== undefined ? enc.openSealedField(meta, context) : meta,
    ) as Record<string, unknown>;
    const time = opened["at"] ?? opened["createdAt"] ?? opened["timestamp"];
    return typeof time === "string" || typeof time === "number" ? time : null;
  } catch {
    return null;
  }
}
