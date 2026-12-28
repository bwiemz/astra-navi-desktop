import { readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  KEPT_PLACE_IDS,
  KEPT_PLACES,
  listed,
  placeOf,
  REPORTED_PLACES,
  WORD_PLACE_IDS,
  WORD_PLACES,
  type KeptPlaceId,
  type WordPlace,
  type WordPlaceId,
} from "../shared/wordPlaces.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { KeyUnavailableError } from "./encryptedStore.ts";
import {
  opensAs,
  PRE_RESTORE_PURPOSE,
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
} from "./profileBackup/cryptoAndFiles.ts";
import { readPreRestoreBackupFile } from "./profileBackup.ts";
import {
  copiesSetAside,
  isTransientSealedReadError,
  openCopySetAside,
  RetryWhenFree,
} from "./sealedFile.ts";
import { PRE_RESTORE_SEALED_SUFFIX } from "./snapshotVault.ts";
import type { HerStore } from "./store.ts";
import { listPreMigrationBackups } from "./storeMigration.ts";
import { EVERYTHING, type Erased, type WordsDropped, type WordsKept } from "./wordsKept.ts";
import {
  holdsOnlyDigests,
  lastWrittenAt,
  wordsInRow,
  wordsInText,
  type Row,
} from "./wordsInRows.ts";

/** What the cascade asks of the places of `WORD_PLACES` (`PlaceEraser`). */
export type WordPlacesSurface = Pick<
  PlaceEraser,
  "preview" | "erase" | "keptHolding" | "stopWork"
>;

/** The store that keeps the words of each place; null while there is none (nothing is open). */
export type WordStores = Readonly<Record<WordPlaceId, WordsKept | null>>;

/** What an erase came to in one place. */
export interface PlaceErased {
  readonly place: WordPlaceId;
  readonly purgedCount: number;
  /** The file was busy: it is finished as soon as it is free. */
  readonly busy?: boolean;
  /** Damaged copies that do not open, so any of them may hold it. */
  readonly uncheckedCopies?: number;
}

export interface PlacesPreview {
  readonly counts: Partial<Record<WordPlaceId, number>>;
  /** What is left alone on purpose and mentions it. */
  readonly kept: readonly KeptPlaceId[];
  readonly excerpts: readonly { readonly surface: WordPlaceId; readonly snippet: string }[];
}

const SQLITE_MAGIC = "SQLite format 3\0";

/** Whether a table of a database holds it, one of those `looksAt` says yes to. */
function databaseHolds(
  db: DatabaseSync,
  enc: EncryptedStore | null,
  erased: Erased,
  looksAt: (table: string) => boolean = () => true,
): boolean {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
    .all() as { name: string }[];
  return tables
    .filter(({ name }) => looksAt(name))
    .some(({ name }) => {
      const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate();
      for (const row of rows) {
        if (wordsInRow(row as Row, enc).some((text) => erased.holds(text))) return true;
      }
      return false;
    });
}

/** Whether the bytes of a file, a document or a whole database, hold it. */
function bytesHold(bytes: Buffer, enc: EncryptedStore | null, erased: Erased): boolean {
  if (bytes.subarray(0, SQLITE_MAGIC.length).toString("latin1") !== SQLITE_MAGIC) {
    return wordsInText(bytes.toString("utf8")).some((text) => erased.holds(text));
  }
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return databaseHolds(db, enc, erased);
  } finally {
    db.close();
  }
}

/** The word of a file or table name under which the lists know it. */
const stemOf = (name: string): string => name.replace(/\.enc$/, "");

/** The file a copy in a restore's folder is of; null for anything else there. */
function nameKeptOf(copy: string): string | null {
  const suffix = [PRE_RESTORE_SEALED_SUFFIX, PRE_RESTORE_UNDER_DATA_KEY_SUFFIX].find((end) =>
    copy.endsWith(end),
  );
  return suffix ? copy.slice(0, -suffix.length) : null;
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Her notes: not from talk as a whole, but lines of it can stand beside them. */
const NOTES_FILE = "memory.enc";
const LINE_OF_TALK = /"sourceExcerpt"\s*:\s*"/;

/** Whether a file of this name is one she empties; her.db holds many places at once. */
function isErasedFile(name: string, fromTalkOnly: boolean): boolean {
  if (name === "her.db" || name === NOTES_FILE) return true;
  const places: Readonly<Record<string, WordPlace>> = { ...REPORTED_PLACES, ...WORD_PLACES };
  const id = placeOf(places, "files", stemOf(name)) ?? placeOf(places, "databases", name);
  return id !== null && (!fromTalkOnly || places[id]?.fromTalk === true);
}

/**
 * Whole copies of older data: made before a migration or by a profile restore, and saved files
 * that did not open and were moved aside. One that holds what is erased is deleted; one that does
 * not open is counted, as it may.
 *
 * @param fromTalkOnly Looks only at copies of what talking with her fills. One of her notes is
 *   such a copy when a line of a talk stands beside a note, and is never deleted unread.
 */
export function olderCopies(
  dataDir: string,
  store: () => EncryptedStore | null,
  fromTalkOnly = false,
): WordsKept {
  type Copy = { file: string; of?: string; read: () => Promise<Buffer | null> };
  const copies = async (enc: EncryptedStore | null): Promise<Copy[]> => {
    const names = await namesIn(dataDir);
    const found: Copy[] = listPreMigrationBackups(dataDir).map((name) => ({
      file: join(dataDir, name),
      read: async () =>
        enc && name.endsWith(".enc")
          ? await enc.readEncrypted(name)
          : await readFile(join(dataDir, name)),
    }));
    const stems = new Set(
      names.flatMap((name) => /^(.+)\.unopened-[0-9a-f]+$/.exec(name)?.slice(1) ?? []),
    );
    for (const name of stems) {
      if (!isErasedFile(name, fromTalkOnly)) continue;
      for (const file of await copiesSetAside(dataDir, name)) {
        found.push({
          file,
          of: name,
          read: async () => {
            const text = await openCopySetAside(file, enc, name);
            return text === null ? null : Buffer.from(text, "utf8");
          },
        });
      }
    }
    if (!enc) return found;
    for (const restore of await namesIn(join(dataDir, PRE_RESTORE_PURPOSE))) {
      const folder = join(dataDir, PRE_RESTORE_PURPOSE, restore);
      for (const kept of await namesIn(folder)) {
        const name = nameKeptOf(kept);
        if (name === null || !isErasedFile(name, fromTalkOnly)) continue;
        found.push({
          file: join(folder, kept),
          of: name,
          read: async () => {
            const bytes = await readPreRestoreBackupFile(enc, folder, name);
            // Kept as it was: a sealed file of hers is still sealed inside.
            return name.endsWith(".enc") ? opensAs(enc, bytes, name) : bytes;
          },
        });
      }
    }
    return found;
  };
  const holding = async (erased: Erased): Promise<{ gone: string[]; unopened: number }> => {
    // Older than any message there is a time for.
    if (erased.since !== undefined) return { gone: [], unopened: 0 };
    const enc = store();
    const gone: string[] = [];
    let unopened = 0;
    for (const { file, of, read } of await copies(enc)) {
      const notes = fromTalkOnly && of === NOTES_FILE;
      let bytes: Buffer | null;
      try {
        bytes = await read();
      } catch (error) {
        if (error instanceof KeyUnavailableError || isTransientSealedReadError(error)) throw error;
        bytes = null;
      }
      if (bytes === null) {
        if (erased.everything && !notes) gone.push(file);
        else unopened += 1;
      } else if (notes ? LINE_OF_TALK.test(bytes.toString("utf8")) : bytesHold(bytes, enc, erased)) {
        gone.push(file);
      }
    }
    return { gone, unopened };
  };
  return {
    find: async (erased) => (await holding(erased)).gone.map((file) => basename(file)),
    drop: async (erased) => {
      const { gone, unopened } = await holding(erased);
      for (const file of gone) await rm(file, { force: true });
      return { dropped: gone.length, ...(unopened > 0 ? { unopened } : {}) };
    },
  };
}

/** How many rows are opened before anything else gets a turn: about 10 ms of mails. */
const ROWS_AT_A_TIME = 200;

/** Whether a table of her.db holds it. All her mail can be in one, so it is read in pages. */
async function tableHolds(store: HerStore, table: string, erased: Erased): Promise<boolean> {
  let after = -1;
  while (store.isOpen && store.hasTable(table) && !holdsOnlyDigests(table)) {
    const sealer = store.getEncryptedStore();
    const rows = store.all<Row>(
      `SELECT rowid AS row_number, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      after,
      ROWS_AT_A_TIME,
    );
    if (rows.some((row) => wordsInRow(row, sealer).some((text) => erased.holds(text)))) return true;
    if (rows.length < ROWS_AT_A_TIME) return false;
    after = Number(rows.at(-1)?.["row_number"]);
    await new Promise((resume) => setImmediate(resume));
  }
  return false;
}

/** Looks through the readable files of places left alone on purpose, and names those that hold it. */
export type KeptReadable = Readonly<
  Partial<Record<KeptPlaceId, (erased: Erased) => Promise<readonly string[]>>>
>;

/** Which of the places left alone on purpose mention it. */
async function keptPlacesHolding(
  { dataDir, encryptedStore, herStore, readable }: PlaceEraserOptions,
  erased: Erased,
): Promise<KeptPlaceId[]> {
  const enc = encryptedStore();
  const store = herStore();
  const names = await namesIn(dataDir);
  const holds = async (id: KeptPlaceId): Promise<boolean> => {
    const place: WordPlace = KEPT_PLACES[id];
    const files = await readable?.()[id]?.(erased);
    if (files?.length) return true;
    for (const name of names) {
      if (name.endsWith(".enc") && enc && listed(place, "files", stemOf(name))) {
        if (bytesHold(await enc.readEncrypted(name), enc, erased)) return true;
      } else if (listed(place, "databases", name)) {
        const db = new DatabaseSync(join(dataDir, name), { readOnly: true });
        try {
          if (databaseHolds(db, enc, erased)) return true;
        } finally {
          db.close();
        }
      }
    }
    for (const table of place.tables ?? []) {
      if (store && (await tableHolds(store, table, erased))) return true;
    }
    return false;
  };
  const found: KeptPlaceId[] = [];
  for (const id of KEPT_PLACE_IDS) {
    try {
      if (await holds(id)) found.push(id);
    } catch {
      // It could not be read just now, so it may: he is told where to look.
      found.push(id);
    }
  }
  return found;
}

/** What he has her set up for him, which stays when the message that asked for it goes. */
const SET_UP_FOR_HIM = [
  "reminders",
  "timers",
  "agenda",
  "rituals",
  "orders",
  "missions",
  "queuedWork",
  "outbox",
] as const satisfies readonly WordPlaceId[];

export interface PlaceEraserOptions {
  readonly dataDir: string;
  readonly stores: () => WordStores;
  readonly encryptedStore: () => EncryptedStore | null;
  readonly herStore: () => HerStore | null;
  readonly readable?: () => KeptReadable;
  readonly warn?: (message: string, error: unknown) => void;
  readonly retryDelaysMs?: readonly number[];
}

/**
 * Takes what is erased out of every place of `WORD_PLACES`. A place whose file is busy never keeps
 * the others from being emptied: it is emptied as soon as it is free, of what was there when he
 * asked, and until then `erase` says so.
 */
export class PlaceEraser {
  private readonly options: PlaceEraserOptions;
  private readonly pending: { readonly erased: Erased; readonly places: Set<WordPlaceId> }[] = [];
  private readonly retry: RetryWhenFree;
  private finishing: Promise<void> | null = null;

  constructor(options: PlaceEraserOptions) {
    this.options = options;
    this.retry = new RetryWhenFree(() => this.finish(), options.retryDelaysMs);
  }

  async preview(erased: Erased): Promise<PlacesPreview> {
    const stores = this.options.stores();
    const counts: Partial<Record<WordPlaceId, number>> = {};
    const excerpts: { surface: WordPlaceId; snippet: string }[] = [];
    for (const place of WORD_PLACE_IDS) {
      const found = (await stores[place]?.find(erased)) ?? [];
      if (found.length === 0) continue;
      counts[place] = found.length;
      const [first = ""] = found;
      excerpts.push({ surface: place, snippet: first.replace(/\s+/g, " ").trim() });
    }
    return { counts, kept: await this.keptHolding(erased), excerpts };
  }

  /**
   * Ends the work under way that holds it, before anything is emptied: what that came back with
   * meanwhile would be told, or written down, once more.
   */
  stopWork(erased: Erased, among: readonly WordPlaceId[] = WORD_PLACE_IDS): void {
    const stores = this.options.stores();
    for (const place of among) stores[place]?.stop?.(erased);
  }

  /** Empties `among` (all of them) of it, a busy one as soon as it is free. */
  async erase(
    erased: Erased,
    among: readonly WordPlaceId[] = WORD_PLACE_IDS,
  ): Promise<PlaceErased[]> {
    // What is said from now on was said after he asked.
    const askedAt = Date.now();
    const stores = this.options.stores();
    const places: PlaceErased[] = [];
    const busy = new Set<WordPlaceId>();
    for (const place of among) {
      const store = stores[place];
      if (!store) continue;
      let done: WordsDropped = { dropped: 0 };
      try {
        done = await store.drop(erased);
      } catch (error) {
        busy.add(place);
        this.options.warn?.(`${WORD_PLACES[place].name} could not be erased from yet`, error);
      }
      if (done.dropped === 0 && !done.unopened && !busy.has(place)) continue;
      places.push({
        place,
        purgedCount: done.dropped,
        ...(busy.has(place) ? { busy: true } : {}),
        ...(done.unopened ? { uncheckedCopies: done.unopened } : {}),
      });
    }
    if (busy.size > 0) {
      this.pending.push({ erased: { until: askedAt, ...erased }, places: busy });
      this.retry.schedule();
    }
    return places;
  }

  /** Empties one place of it. Throws while its file is busy: trying again is left to the caller. */
  async empty(place: WordPlaceId, erased: Erased): Promise<void> {
    await this.options.stores()[place]?.drop(erased);
  }

  keptHolding(erased: Erased): Promise<KeptPlaceId[]> {
    return keptPlacesHolding(this.options, erased);
  }

  /**
   * The names of the places left alone on purpose, when his message of that time (ms) goes, in
   * which something was put since.
   */
  async keptSince(since: number): Promise<string[]> {
    const stores = this.options.stores();
    const names: string[] = [];
    for (const place of SET_UP_FOR_HIM) {
      // One that can't be read had nothing put in it since.
      const found = await stores[place]?.find({ ...EVERYTHING, since }).catch(() => []);
      if (found?.length) names.push(WORD_PLACES[place].name);
    }
    for (const [id, look] of Object.entries(this.options.readable?.() ?? {})) {
      const found = await look({ ...EVERYTHING, since }).catch(() => []);
      if (found.length > 0) names.push(KEPT_PLACES[id as KeptPlaceId].name);
    }
    const db = this.options.herStore();
    if (db && lastWrittenAt(db, "actions") >= since) names.push(KEPT_PLACES.actions.name);
    return names;
  }

  /** The places an earlier erase still has to empty. */
  get unfinished(): readonly WordPlaceId[] {
    return [...new Set(this.pending.flatMap(({ places }) => [...places]))];
  }

  /** Empties what was busy; throws while something still is. */
  finish(): Promise<void> {
    this.finishing ??= this.finishPending().finally(() => {
      this.finishing = null;
    });
    return this.finishing;
  }

  private async finishPending(): Promise<void> {
    const stores = this.options.stores();
    let last: unknown = null;
    for (const request of [...this.pending]) {
      for (const place of [...request.places]) {
        const store = stores[place];
        try {
          if (!store) throw new Error("it is closed");
          await store.drop(request.erased);
          request.places.delete(place);
        } catch (error) {
          last = error;
        }
      }
      if (request.places.size === 0) this.pending.splice(this.pending.indexOf(request), 1);
    }
    if (last !== null) throw last;
  }

  /** The last try, as she closes. */
  async stop(): Promise<void> {
    this.retry.stop();
    if (this.pending.length === 0) return;
    await this.finish().catch((error: unknown) => {
      const names = this.unfinished.map((place) => WORD_PLACES[place].name).join(", ");
      this.options.warn?.(`${names} could not be erased from before she closed`, error);
    });
  }
}
