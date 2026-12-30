import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import { assertDataDirWritable } from "../dataDirFreeze.ts";
import { KeyUnavailableError, type EncryptedStore } from "../encryptedStore.ts";
import { notesMirroredIn, parseMemoryOs, takeNotesOutOf } from "../memoryOs/noteMirror.ts";
import {
  MAX_SEALED_COPY_BYTES,
  readRegularFileBounded,
  writeAtomicPrivate,
} from "../profileBackup/cryptoAndFiles.ts";
import {
  copySealer,
  databaseFromBytes,
  openPreRestoreCopy,
  preRestoreCopies,
  rewritePreRestoreCopy,
  type PreRestoreCopy,
} from "../profileBackup/preRestoreCopies.ts";
import { isTransientSealedReadError } from "../sealedFile.ts";
import { ensureLocalCopyKey, PRE_RESTORE_BACKUPS_DIR } from "../snapshotVault.ts";
import { dropFromReviews, withSetAsideHistoryIds } from "./review.ts";
import type { ForgottenNotes, Memory, MemoryFileData } from "./schemas.ts";
import { NOTE_TABLES } from "./storage.ts";
import { journalRowsOf, type JournalRow } from "./tombstones.ts";

/** What is still to be taken out of the copies, sealed, beside the folders they are in. */
export const FORGET_IN_COPIES_FILE = "forget-in-copies.enc";

/** One forget, as it is written down. */
interface Forgotten {
  /** The notes that go. */
  readonly ids: readonly string[];
  /** Digests of their words: a copy can have the same note under another id. */
  readonly marks: readonly string[];
  /** Whether what was set aside for one of them goes as well. */
  readonly history: boolean;
  /** Notes in whose place another stands, by id: the same one as it is now, or what he typed. */
  readonly now: Readonly<Record<string, string>>;
  /** Digest of the file of her own notes, which still had them: it changes when that is saved. */
  readonly before?: string | undefined;
}
const FileSchema = lazySchema(() =>
  z.object({
    version: z.literal(1),
    forgotten: z.array(
      z.object({
        ids: z.array(z.string()),
        marks: z.array(z.string()),
        history: z.boolean(),
        now: z.record(z.string(), z.string()),
        before: z.string().optional(),
      }),
    ),
  }),
);

/** A digest of the words of a note, whatever its id. A topic is not the skill of the same title. */
function markOf({ kind, text }: Pick<Memory, "kind" | "text">): string {
  const words = text.trim().toLowerCase().replace(/\s+/g, " ");
  const of = kind === "topic" || kind === "skill" ? kind : "note";
  return createHash("sha256").update(`${of}\n${words}`, "utf8").digest("hex");
}

type CopiedNotes = Partial<MemoryFileData> & { memories: Memory[] };

/** Her notes as the file has them, whatever version wrote it; null for anything else. */
function notesIn(contents: Buffer): CopiedNotes | null {
  const parsed = JSON.parse(contents.toString("utf8")) as Partial<CopiedNotes> | null;
  const isNote = (note: unknown): boolean =>
    typeof note === "object" && note !== null && typeof (note as Memory).id === "string";
  return Array.isArray(parsed?.memories) && parsed.memories.every(isNote)
    ? (parsed as CopiedNotes)
    : null;
}

/** Takes it out of `notes`, and returns the ids of what went or changed. */
function takeOut(
  notes: CopiedNotes,
  { ids, marks, history, now }: Forgotten,
  current: (id: string) => Memory | undefined,
): string[] {
  const asked = new Set(ids);
  const words = new Set(marks);
  const named = notes.memories
    .filter((note) => asked.has(note.id) || words.has(markOf(note)))
    .map((note) => note.id);
  const gone = history ? withSetAsideHistoryIds(notes.memories, named) : new Set(named);
  const standsNow = new Map(Object.entries(now));
  const changed = new Set<string>();
  notes.memories = notes.memories.flatMap((note) => {
    const next = standsNow.get(note.id);
    if (next === undefined && !gone.has(note.id)) return [note];
    const instead = next === undefined ? undefined : current(next);
    if (instead && JSON.stringify(instead) === JSON.stringify(note)) return [note];
    changed.add(note.id);
    return instead ? [instead] : [];
  });
  if (changed.size === 0) return [];
  const left = new Set(notes.memories.map((note) => note.id));
  if (notes.edges) {
    notes.edges = notes.edges.filter(
      ({ factId }) => factId === null || !changed.has(factId) || left.has(factId),
    );
  }
  dropFromReviews(
    notes.memories,
    [...changed].filter((id) => !left.has(id)),
  );
  return [...changed];
}

/** Whether `held` is known to have none of `ids`. */
const areApart = (ids: ReadonlySet<string>, held: ReadonlySet<string> | null): boolean =>
  held !== null && ![...ids].some((id) => held.has(id));

/** Where a copy of her database has something of a note, and by which column it is found. */
const NOTE_ROWS: readonly { table: string; column: string }[] = [
  ...NOTE_TABLES.map((table) => ({ table, column: "id" })),
  { table: "memory_edges", column: "fact_id" },
];

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (
    db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined
  );
}

/** The ids of the notes a copy of her database has rows of. */
function noteIdsIn(db: DatabaseSync, enc: EncryptedStore): Set<string> {
  const ids = new Set<string>();
  for (const { table, column } of NOTE_ROWS) {
    if (!hasColumn(db, table, column)) continue;
    const rows = db.prepare(`SELECT DISTINCT ${column} AS id FROM ${table}`).iterate();
    for (const { id } of rows as Iterable<{ id: unknown }>) if (typeof id === "string") ids.add(id);
  }
  journalRowsOf(journalIn(db), enc, (id) => ids.add(id));
  return ids;
}

function journalIn(db: DatabaseSync): JournalRow[] {
  if (!hasColumn(db, "dreaming_journal", "meta")) return [];
  return db.prepare("SELECT id, meta FROM dreaming_journal").all() as unknown as JournalRow[];
}

/** A copy of her database without anything of these notes, down to the freed pages. */
function withoutRowsOf(db: DatabaseSync, enc: EncryptedStore, ids: ReadonlySet<string>): Buffer {
  db.exec("PRAGMA secure_delete = ON; BEGIN");
  const told = journalRowsOf(journalIn(db), enc, (id) => ids.has(id)).map((row) => row.id);
  for (const { table, column, of } of [
    ...NOTE_ROWS.map((rows) => ({ ...rows, of: [...ids] })),
    { table: "dreaming_journal", column: "id", of: told },
  ]) {
    if (!hasColumn(db, table, column)) continue;
    db.prepare(`DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`).run(
      JSON.stringify(of),
    );
  }
  db.exec("COMMIT; VACUUM");
  const image = db.serialize();
  return Buffer.from(image.buffer, image.byteOffset, image.byteLength);
}

/** What was found in a copy that has her notes by their ids. */
interface Looked {
  /** The notes it has something of; null when it does not say. */
  readonly held: ReadonlySet<string> | null;
  /** What it holds without any of `ids`; null when it had nothing of them. */
  readonly without: Buffer | null;
}

type Look = (contents: Buffer, enc: EncryptedStore, ids: ReadonlySet<string>) => Looked;

const lookIntoDatabase: Look = (contents, enc, ids) => {
  const db = databaseFromBytes(contents);
  try {
    const held = noteIdsIn(db, enc);
    return { held, without: areApart(ids, held) ? null : withoutRowsOf(db, enc, ids) };
  } finally {
    db.close();
  }
};

const lookIntoMemoryOs: Look = (contents, _enc, ids) => {
  const state = parseMemoryOs(contents);
  const held = notesMirroredIn(state);
  if (areApart(ids, held)) return { held, without: null };
  takeNotesOutOf(state, ids);
  return { held, without: Buffer.from(`${JSON.stringify(state)}\n`, "utf8") };
};

/** The copies beside that of her notes which have them too, told apart by their ids alone. */
const BY_IDS: ReadonlyMap<string, Look> = new Map([
  ["her.db", lookIntoDatabase],
  ["memory-os.enc", lookIntoMemoryOs],
]);

export interface NotesInCopiesOptions {
  readonly dataDir: () => string;
  readonly encryptedStore: () => EncryptedStore | null;
  /** The file of her own notes. */
  readonly ownNotes: () => string;
  /** The note of that id as it is now. */
  readonly current: (id: string) => Memory | undefined;
}

/**
 * Takes a note he has her forget out of the copies a profile restore kept of what it replaced
 * (`pre-restore-backups/`): out of her notes there, her database, her layered memory, and what
 * her journal told of it. Everything else in a copy stays.
 *
 * What is to go is written down before her own notes are saved without it, so neither a crash
 * nor a copy that is busy ends it: the next forget, or the next start, goes on.
 */
export class NotesInCopies {
  private readonly options: NotesInCopiesOptions;
  private forgotten: Forgotten[] = [];
  /** Whether what an earlier run left was read. */
  private isRead = false;
  private isOnDisk = false;
  private work: Promise<void> = Promise.resolve();
  private readonly told = new Set<string>();
  /** Which notes such a copy has (`BY_IDS`), by its file: each is large, and most hold none of it. */
  private readonly known = new Map<string, { stamp: string; held: Looked["held"] }>();

  constructor(options: NotesInCopiesOptions) {
    this.options = options;
  }

  /** Writes down what goes. Before her notes are saved; `finish` then does it. */
  async remember(
    { gone, outright = false, now }: ForgottenNotes,
    left: readonly Memory[],
  ): Promise<void> {
    const enc = this.options.encryptedStore();
    if (!enc || !existsSync(this.root()) || gone.length + (now?.size ?? 0) === 0) return;
    // Not forgotten: another note of hers says the same.
    const said = new Set(left.map(markOf));
    this.forgotten.push({
      ids: gone.map((note) => note.id),
      marks: outright ? [...new Set(gone.map(markOf))].filter((mark) => !said.has(mark)) : [],
      history: outright,
      now: Object.fromEntries([...(now ?? [])].map(([id, note]) => [id, note.id])),
      before: outright ? await this.ownNotesAsTheyAre() : undefined,
    });
    await this.next(() => this.keep(enc));
  }

  /**
   * The notes he had her forget as she was closed in the middle of it: that is written down, and
   * the file of her own notes is still the one that has them. One he put back since is another.
   */
  async cutShort(): Promise<string[]> {
    const enc = this.options.encryptedStore();
    if (!enc || !existsSync(join(this.root(), FORGET_IN_COPIES_FILE))) return [];
    let ids: string[] = [];
    await this.next(async () => {
      await this.readLeft(enc);
      const own = await this.ownNotesAsTheyAre();
      ids = this.forgotten
        .filter(({ before }) => own !== undefined && before === own)
        .flatMap((one) => one.ids);
    });
    return ids;
  }

  private async ownNotesAsTheyAre(): Promise<string | undefined> {
    const contents = await readFile(this.options.ownNotes()).catch(() => null);
    return contents ? createHash("sha256").update(contents).digest("hex") : undefined;
  }

  /** Takes out what was written down, now or by an earlier run. What is busy is left for later. */
  async finish(): Promise<void> {
    const enc = this.options.encryptedStore();
    if (enc && existsSync(this.root())) await this.next(() => this.takeOutOfAll(enc));
  }

  private root(): string {
    return join(this.options.dataDir(), PRE_RESTORE_BACKUPS_DIR);
  }

  /** One after the other. It is said when it fails, and never keeps her own notes from being saved. */
  private next(step: () => Promise<void>): Promise<void> {
    this.work = this.work.then(step).catch((error: unknown) => {
      console.warn("[memory] a forgotten note is not out of every older copy yet:", error);
    });
    return this.work;
  }

  private async takeOutOfAll(enc: EncryptedStore): Promise<void> {
    await this.readLeft(enc);
    if (this.forgotten.length === 0) return;
    const now = [...this.forgotten];
    const copies = await preRestoreCopies(this.options.dataDir());
    let busy: unknown = null;
    for (const folder of new Set(copies.map((copy) => copy.folder))) {
      try {
        await this.takeOutOf(
          copies.filter((copy) => copy.folder === folder),
          enc,
          now,
        );
      } catch (error) {
        busy ??= error;
      }
    }
    if (busy !== null) throw busy;
    this.forgotten = this.forgotten.filter((one) => !now.includes(one));
    await this.keep(enc);
  }

  /** Out of what one restore kept. Throws while a file of it is busy. */
  private async takeOutOf(
    copies: readonly PreRestoreCopy[],
    enc: EncryptedStore,
    forgotten: readonly Forgotten[],
  ): Promise<void> {
    const ids = new Set(forgotten.flatMap((one) => one.ids));
    const writeNotes: (() => Promise<void>)[] = [];
    for (const copy of copies.filter(({ name }) => /^memory\.(?:enc|json)$/.test(name))) {
      const write = await this.change(copy, enc, (contents) => {
        const notes = notesIn(contents);
        if (!notes) return null;
        const out = forgotten.flatMap((one) => takeOut(notes, one, this.options.current));
        for (const id of out) ids.add(id);
        return out.length > 0 ? Buffer.from(JSON.stringify(notes), "utf8") : null;
      });
      if (write) writeNotes.push(write);
    }
    for (const copy of copies) {
      const look = BY_IDS.get(copy.name);
      if (!look) continue;
      const { size, mtimeMs } = await stat(copy.file);
      const known = this.known.get(copy.file);
      const isSame = known?.stamp === `${size}:${mtimeMs}`;
      if (isSame && areApart(ids, known.held)) continue;
      const write = await this.change(copy, enc, (contents) => {
        const { held, without } = look(contents, enc, ids);
        this.known.set(copy.file, { stamp: `${size}:${mtimeMs}`, held });
        return without;
      });
      await write?.();
    }
    // Her notes last: only they say under which other ids the others have the same words, which
    // the next try has to know as well while one of those is busy.
    for (const write of writeNotes) await write();
  }

  /**
   * What `make` returns, if anything, put in the place of what the copy holds. One that does not
   * open, or holds something else, is said once and left as it is: trying again would not help.
   */
  private async change(
    copy: PreRestoreCopy,
    enc: EncryptedStore,
    make: (contents: Buffer) => Buffer | null,
  ): Promise<(() => Promise<void>) | null> {
    try {
      const opened = await openPreRestoreCopy(enc, copy);
      if (!opened) throw new Error("it is sealed with another key");
      const contents = make(opened.contents);
      return contents && (() => rewritePreRestoreCopy(enc, copy, { ...opened, contents }));
    } catch (error) {
      if (error instanceof KeyUnavailableError || isTransientSealedReadError(error)) throw error;
      if (!this.told.has(copy.file)) {
        this.told.add(copy.file);
        console.warn(`[memory] an older copy of "${copy.name}" could not be looked into:`, error);
      }
      return null;
    }
  }

  /** What an earlier run left, once. Throws while the file is busy. */
  private async readLeft(enc: EncryptedStore): Promise<void> {
    if (this.isRead) return;
    try {
      const file = join(this.root(), FORGET_IN_COPIES_FILE);
      const raw = await readRegularFileBounded(
        file,
        MAX_SEALED_COPY_BYTES,
        "list of forgotten notes",
      );
      this.isOnDisk = true;
      const text = copySealer(enc, this.root()).unseal(raw.toString("utf8"), FORGET_IN_COPIES_FILE);
      const { forgotten } = FileSchema.parse(JSON.parse(text.toString("utf8")));
      this.forgotten.unshift(...forgotten);
    } catch (error) {
      if (error instanceof KeyUnavailableError || isTransientSealedReadError(error)) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[memory] what was left to forget in older copies did not open:", error);
      }
    }
    this.isRead = true;
  }

  /** Has the file say what is left. */
  private async keep(enc: EncryptedStore): Promise<void> {
    await this.readLeft(enc);
    const file = join(this.root(), FORGET_IN_COPIES_FILE);
    assertDataDirWritable(file);
    if (this.forgotten.length === 0) {
      if (this.isOnDisk) await rm(file, { force: true });
      this.isOnDisk = false;
      return;
    }
    ensureLocalCopyKey(enc);
    const text = JSON.stringify({ version: 1, forgotten: this.forgotten });
    const sealed = copySealer(enc, dirname(file)).seal(text, FORGET_IN_COPIES_FILE);
    await writeAtomicPrivate(file, Buffer.from(JSON.stringify(sealed), "utf8"));
    this.isOnDisk = true;
  }
}
