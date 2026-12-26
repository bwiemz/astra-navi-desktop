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

/** A row with what its sealed `meta` says, and its other columns opened when asked for. */
export interface OpenedRow {
  readonly meta: Readonly<Record<string, unknown>>;
  text(column: string): string;
}

export interface WordRows {
  readonly table: string;
  readonly key: string;
  /** Only the rows this says yes to; all of them by default. */
  readonly where?: (row: OpenedRow) => boolean;
  /** When what a row holds was put there; when the row was written, by default. */
  readonly at?: (row: OpenedRow) => unknown;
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
  { table, key, parts = [], where = () => true, at = writtenAt }: WordRows,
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
    const opened = openedRow(row, enc);
    if (!where(opened)) return [];
    const time = at(opened);
    const id = row[key] ?? null;
    const words = [...wordsInRow(row, enc), ...(inParts.get(id) ?? [])];
    const when = typeof time === "string" || typeof time === "number" ? time : null;
    return goes(erased, words, when) ? [{ id, words }] : [];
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

function openedRow(row: Row, enc: EncryptedStore | null): OpenedRow {
  const text = (column: string): string => {
    const value = row[column];
    if (typeof value !== "string") return "";
    try {
      const context = enc?.sealedFieldContext(value);
      return enc && context !== undefined ? enc.openSealedField(value, context) : value;
    } catch {
      return "";
    }
  };
  let meta: unknown = null;
  try {
    meta = JSON.parse(text("meta") || "{}");
  } catch {
    // Not a value she wrote: nothing is known of when it was.
  }
  return { meta: (meta ?? {}) as Record<string, unknown>, text };
}

/** When the newest row of a table was written (ms); NaN when there is none, or it has no time. */
export function lastWrittenAt(db: HerStore, table: string): number {
  if (!db.isOpen || !db.hasTable(table)) return Number.NaN;
  const [row] = db.all<Row>(`SELECT * FROM ${table} ORDER BY rowid DESC LIMIT 1`);
  const at = row && writtenAt(openedRow(row, db.getEncryptedStore()));
  return typeof at === "string" ? Date.parse(at) : Number.NaN;
}

const writtenAt = ({ meta }: OpenedRow): unknown =>
  meta["at"] ?? meta["createdAt"] ?? meta["timestamp"];
