import { existsSync } from "node:fs";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ARCHIVED_REPLY_CHARS,
  ARCHIVED_SAID_CHARS,
  archivedWordsWithout,
  turnSearchWords,
} from "./archivedTurns.ts";
import { removeSaveLeftovers, writeFileDurably } from "./durableFile.ts";
import type { Embedder } from "./embedder.ts";
import {
  ACCEPT_UNSEALED_ROWS_ENV,
  acceptUnsealedRowsFromEnv,
  createEncryptedPreMigrationBackup,
  EncryptedStore,
  purgePreMigrationBackups,
  readFileNoFollow,
  SealedFieldRejectedError,
  turnFieldContext,
  UnsealedFileRefusedError,
} from "./encryptedStore.ts";
import {
  tokenize,
  TURN_SOURCE_KINDS,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
  type TurnSourceKind,
} from "./memory.ts";
import type { ErasureMatcher } from "./memory/policy.ts";
import { metaFlag, metaText, openMeta, sealMeta } from "./sealedColumns.ts";
import { resolveDefaultEncryptedStoreOptions } from "./secrets.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import { ftsQuery, packVector, unpackVector, type HerStore } from "./store.ts";

/** The time a page of past exchanges is to end before; anything else asks for the newest ones. */
export function historyBefore(raw: unknown): string | undefined {
  const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** One exchange as it is kept: what the user said and what she answered. */
export interface ArchivedTurn {
  at: string;
  said: string;
  reply: string;
  /** Her reply was written with text from outside (a web page, a file) in the conversation. */
  outside: boolean;
  /** Granular taint latch persisted on the archived turn (`SA-4`). */
  tainted?: boolean;
  /** Audio/transcription taint (`listen_to_pc` / remote voice stream / lecture audio). */
  audioTaint?: boolean;
  /** Semantic context-pulse taint (active window/app/clipboard/browser summary). */
  contextPulseTaint?: boolean;
  /** Visual prompt-injection taint (screen/window capture). */
  visualTaint?: boolean;
  /** Provenance source classification of this archived turn (`SA-4`). */
  sourceKind?: TurnSourceKind;
}

export { TURN_SOURCE_KINDS, type TurnSourceKind };

function parseTurnSourceKind(raw: unknown): TurnSourceKind | undefined {
  if (typeof raw === "string" && (TURN_SOURCE_KINDS as readonly string[]).includes(raw)) {
    return raw as TurnSourceKind;
  }
  return undefined;
}

function turnProvenanceFields(turn: Partial<ArchivedTurn>): Partial<ArchivedTurn> {
  return {
    ...(turn.tainted === true ? { tainted: true } : {}),
    ...(turn.audioTaint === true ? { audioTaint: true } : {}),
    ...(turn.contextPulseTaint === true ? { contextPulseTaint: true } : {}),
    ...(turn.visualTaint === true ? { visualTaint: true } : {}),
    ...(turn.sourceKind !== undefined ? { sourceKind: turn.sourceKind } : {}),
  };
}

/** True ONLY when an archived turn carries zero taint flags and is not from a banned sourceKind. */
export function isArchivedTurnCleanForDreaming(turn: ArchivedTurn): boolean {
  if (
    turn.outside === true ||
    turn.tainted === true ||
    turn.audioTaint === true ||
    turn.contextPulseTaint === true ||
    turn.visualTaint === true
  ) {
    return false;
  }
  if (turn.sourceKind !== undefined) {
    if (UNTRUSTED_DREAMING_SOURCE_KINDS.has(turn.sourceKind)) return false;
    if (turn.sourceKind !== "owner_chat") return false;
  }
  return true;
}

interface Stored extends ArchivedTurn {
  vector: Float32Array | null;
}

/** A stored turn: when it was said and whether outside text was in it are in `meta`. */
interface TurnRow {
  id: number;
  said: string;
  reply: string;
  meta: string;
  vector: Uint8Array | null;
}

export interface Remembered {
  turn: ArchivedTurn;
  score: number;
}

/** As for her notes: scores sit in a narrow band, so the bar is absolute and high. */
const MIN_SCORE = 0.81;
const SHARED_WORD_BONUS = 0.03;
/** The file is tidied (old exchanges dropped) once it has grown this far past its limit. */
const SLACK = 200;

function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A stored exchange as it was said, without its numbers. */
function archivedTurn(turn: Stored): ArchivedTurn {
  return {
    at: turn.at,
    said: turn.said,
    reply: turn.reply,
    outside: turn.outside,
    ...turnProvenanceFields(turn),
  };
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

function sharedWordCount(words: ReadonlySet<string>, turn: ArchivedTurn): number {
  if (words.size === 0) return 0;
  const have = new Set(tokenize(`${turn.said} ${turn.reply}`));
  let shared = 0;
  for (const word of words) if (have.has(word)) shared += 1;
  return shared;
}

function scoreTurn(
  turn: ArchivedTurn,
  turnVector: Float32Array | null,
  queryVector: Float32Array | undefined,
  words: ReadonlySet<string>,
  ftsHit: boolean,
): number {
  const shared = sharedWordCount(words, turn);
  if (queryVector && turnVector && turnVector.length === queryVector.length) {
    return dot(queryVector, turnVector) + (ftsHit || shared > 0 ? SHARED_WORD_BONUS : 0);
  }
  // Without the meaning model: found only when most of the question's words are there.
  return words.size > 0 && shared / words.size >= 0.6 ? MIN_SCORE + 0.01 * shared : 0;
}

/**
 * Everything the two of them have said, kept on this computer so she can answer "what
 * did we decide about that last week?". Her notes hold what was worth learning; this
 * holds the conversations themselves, word for word, and is searched by meaning.
 *
 * Kept in the SQLite store when one is handed in, or in a plain file otherwise.
 */
export interface ConversationArchiveOptions {
  encryptedStore?: EncryptedStore;
  /**
   * Import turns from a leftover plain `conversations.jsonl` found once the archive is
   * encrypted (default: `ASTRA_NAVI_ACCEPT_UNSEALED_ROWS=1`). Without it such a file is
   * refused and left alone.
   */
  acceptUnsealedRows?: boolean;
}

export class ConversationArchive {
  private readonly file: string;
  private readonly embedder: Embedder;
  private readonly limit: number;
  private readonly store: HerStore | null;
  private encryptedStore: EncryptedStore | null;
  private readonly acceptUnsealedRows: boolean | undefined;
  private turns: Stored[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  /**
   * Exchanges handed over and not kept yet: each is first turned into numbers, which takes a
   * moment, or as long as the model for it takes to load. One taken out of here is not kept.
   */
  private readonly waiting = new Set<Stored>();
  private sinceTidy = 0;
  private loaded = false;
  private loadError: unknown = null;

  constructor(
    file: string,
    embedder: Embedder,
    limit = 4000,
    store?: HerStore,
    options: ConversationArchiveOptions = {},
  ) {
    this.file = file;
    this.embedder = embedder;
    this.limit = limit;
    this.store = store ?? null;
    this.encryptedStore = options.encryptedStore ?? store?.getEncryptedStore() ?? null;
    this.acceptUnsealedRows = options.acceptUnsealedRows;
  }

  /**
   * Turns in a leftover plain file (once the archive is encrypted) are unauthenticated: they
   * may come from an older version after a downgrade, or be planted. New ones need the
   * user's say-so; the file is left untouched when refused.
   */
  private assertLeftoverAccepted(missing: number, enc: EncryptedStore): void {
    if (missing === 0 || (this.acceptUnsealedRows ?? acceptUnsealedRowsFromEnv())) return;
    notePlainCopyLeft(enc, this.file);
    throw new UnsealedFileRefusedError(basename(this.file), `${missing} conversation turn(s)`);
  }

  /** The plain conversation file's bytes, or null when there is none. */
  private async readPlainBytesIfAny(): Promise<Buffer | null> {
    try {
      return await readFileNoFollow(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /**
   * A plain conversation file beside the encrypted archive (no database): turns it holds that
   * the archive does not are refused (the file untouched) unless it is hers or the user
   * accepts them; then they are added as new turns, never in place of one she has.
   */
  private async settleLeftoverPlainFile(enc: EncryptedStore): Promise<void> {
    const leftover = await this.readPlainBytesIfAny();
    if (leftover === null) return;
    const hers = plainCopyIsHers(enc, this.file, leftover);
    const missing = this.parseLegacy(leftover.toString("utf8")).filter(
      (turn) => !this.turns.some((kept) => kept.at === turn.at && kept.said === turn.said),
    );
    if (!hers) this.assertLeftoverAccepted(missing.length, enc);
    if (missing.length > 0) {
      this.turns = [...this.turns, ...missing]
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-this.limit);
      await this.rewrite();
      if (!hers) this.logLeftoverImport(missing.length);
    }
    await this.dropPlainFile(enc, hers || missing.length > 0, hers);
  }

  /**
   * Removes the plain conversation file once it has been dealt with. One that was hers (left
   * by an older version when her data was first sealed) or was accepted by the user is kept
   * as a sealed copy first, as any older file brought over is; any other held nothing new and
   * is not hers to keep a copy of.
   */
  private async dropPlainFile(
    enc: EncryptedStore,
    keepCopy: boolean,
    hers: boolean,
  ): Promise<void> {
    if (keepCopy) {
      try {
        await createEncryptedPreMigrationBackup("conversations", this.file, enc);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (hers) noteBroughtIn(enc, this.file);
    await rm(this.file, { force: true });
    await removeSaveLeftovers(this.file);
  }

  private logLeftoverImport(count: number): void {
    console.warn(
      `[archive] ${ACCEPT_UNSEALED_ROWS_ENV}=1: imported ${count} conversation turn(s) from "${basename(this.file)}" as new turns; existing turns were kept as they were.`,
    );
  }

  private encryptedEntryName(): string {
    const base = basename(this.file);
    return base.endsWith(".enc") ? base : `${base.replace(/\.jsonl$/i, "")}.enc`;
  }

  private encryptedFilePath(): string {
    const dir = this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
    return join(dir, this.encryptedEntryName());
  }

  private assertWritable(): void {
    if (this.loadError !== null) {
      if (
        this.loadError instanceof Error &&
        (this.loadError as { code?: unknown }).code === "KEY_UNAVAILABLE"
      ) {
        throw this.loadError;
      }
      const detail =
        this.loadError instanceof Error ? this.loadError.message : String(this.loadError);
      throw new Error(`Refusing to write ConversationArchive after failed load(): ${detail}`, {
        cause: this.loadError,
      });
    }
    const encPath = this.encryptedFilePath();
    if (!this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to write ConversationArchive while encrypted archive "${this.encryptedEntryName()}" exists on disk without an EncryptedStore.`,
      );
    }
    if (!this.loaded && this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to overwrite existing encrypted archive "${this.encryptedEntryName()}" before load() has succeeded.`,
      );
    }
  }

  /**
   * The words of a stored turn. With encryption on, a value that is not sealed for exactly
   * this row is refused (null) rather than trusted: it was not written by this store.
   */
  private openTurnRow(row: { id: number; said: string; reply: string }): {
    said: string;
    reply: string;
  } | null {
    const enc = this.encryptedStore;
    if (!enc) return { said: row.said, reply: row.reply };
    try {
      return {
        said: enc.openTurnField(row.said, row.id, "said"),
        reply: enc.openTurnField(row.reply, row.id, "reply"),
      };
    } catch (error) {
      if (error instanceof SealedFieldRejectedError) {
        console.warn(`[archive] skipped turn ${row.id}: ${error.message}`);
        return null;
      }
      throw error;
    }
  }

  /** Forgetting has to reach the whole copies of older data kept from migrations as well. */
  private async purgeBackups(): Promise<void> {
    const dir = this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
    await purgePreMigrationBackups(dir);
  }

  get count(): number {
    if (this.store) {
      if (!this.store.isOpen) return 0;
      return Number(this.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM turns")?.n ?? 0);
    }
    return this.turns.length;
  }

  private parseLegacy(raw: string): Stored[] {
    const turns: Stored[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (typeof entry["at"] !== "string" || typeof entry["said"] !== "string") continue;
        const packed = typeof entry["v"] === "string" ? Buffer.from(entry["v"], "base64") : null;
        const sourceKind = parseTurnSourceKind(entry["sourceKind"]);
        turns.push({
          at: entry["at"],
          said: entry["said"],
          reply: typeof entry["reply"] === "string" ? entry["reply"] : "",
          outside: entry["outside"] === true,
          ...(entry["tainted"] === true ? { tainted: true } : {}),
          ...(entry["audioTaint"] === true ? { audioTaint: true } : {}),
          ...(entry["contextPulseTaint"] === true ? { contextPulseTaint: true } : {}),
          ...(entry["visualTaint"] === true ? { visualTaint: true } : {}),
          ...(sourceKind !== undefined ? { sourceKind } : {}),
          vector:
            packed && packed.length % 4 === 0 && packed.length > 0
              ? new Float32Array(
                  packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.length),
                )
              : null,
        });
      } catch {
        // one damaged line is not a reason to lose the rest
      }
    }
    return turns;
  }

  /** Call inside `store.together`: the row id is chosen first so the ciphertext can be bound to it. */
  private insertTurnInStore(store: HerStore, turn: Stored): void {
    const enc = this.encryptedStore;
    const vector = turn.vector ? packVector(turn.vector, enc) : null;
    const id = Number(
      store.one<{ next: number }>("SELECT IFNULL(MAX(id), 0) + 1 AS next FROM turns")?.next ?? 1,
    );
    store.run(
      "INSERT INTO turns (id, said, reply, vector, meta) VALUES (?, ?, ?, ?, ?)",
      id,
      enc ? enc.sealField(turn.said, turnFieldContext(id, "said")) : turn.said,
      enc ? enc.sealField(turn.reply, turnFieldContext(id, "reply")) : turn.reply,
      vector,
      sealMeta(enc, "turns", [id], {
        at: turn.at,
        outside: turn.outside ? 1 : 0,
        ...(turn.tainted === true ? { tainted: 1 } : {}),
        ...(turn.audioTaint === true ? { audioTaint: 1 } : {}),
        ...(turn.contextPulseTaint === true ? { contextPulseTaint: 1 } : {}),
        ...(turn.visualTaint === true ? { visualTaint: 1 } : {}),
        ...(turn.sourceKind !== undefined ? { sourceKind: turn.sourceKind } : {}),
      }),
    );
    const ftsWords = turnSearchWords(enc, turn);
    if (ftsWords) {
      store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", id, ftsWords);
    }
  }

  async load(): Promise<void> {
    if (this.store) {
      const store = this.store;
      try {
        if (this.encryptedStore) {
          this.encryptedStore.verifyKeyAccess();
        }
        if (!store.isOpen) {
          this.loaded = true;
          this.loadError = null;
          return;
        }
        if (this.encryptedStore) {
          const enc = this.encryptedStore;
          store.migratePlaintextToSealedIfNeeded();
          const broughtOver = store.wasBroughtOver("conversations.jsonl");
          const plainBytes = await this.readPlainBytesIfAny();
          // Hers only when it is the file an older version left when her data was first sealed
          // (`sealedSince.ts`). Any other (a file an older version wrote after a downgrade, a
          // planted one) is unauthenticated: what is new in it needs the user's say-so, and it
          // never replaces a turn she has.
          const hers = plainBytes !== null && plainCopyIsHers(enc, this.file, plainBytes);
          let toAdd: Stored[] = [];
          if (plainBytes !== null) {
            const turns = this.parseLegacy(plainBytes.toString("utf8"));
            if (hers && !broughtOver) {
              toAdd = turns.slice(-this.limit);
            } else {
              const kept = this.keptTurnKeys(store);
              const missing = turns.filter((turn) => !kept.has(`${turn.at}\u0000${turn.said}`));
              if (!hers) this.assertLeftoverAccepted(missing.length, enc);
              toAdd = missing.slice(-this.limit);
            }
          }
          if (toAdd.length > 0 || !broughtOver) {
            store.together(() => {
              for (const turn of toAdd) this.insertTurnInStore(store, turn);
              if (!broughtOver) store.noteBroughtOver("conversations.jsonl");
            });
            store.settle();
            if (!hers && toAdd.length > 0) this.logLeftoverImport(toAdd.length);
          }
          if (plainBytes !== null) {
            await this.dropPlainFile(enc, hers || toAdd.length > 0, hers);
            store.migratePlaintextToSealedIfNeeded();
            store.vacuum({ strict: true });
          }
          this.loaded = true;
          this.loadError = null;
          return;
        }
        if (store.wasBroughtOver("conversations.jsonl")) {
          this.loaded = true;
          this.loadError = null;
          return;
        }
        let raw: string | null = null;
        try {
          raw = (await readFileNoFollow(this.file)).toString("utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        const imported = raw ? this.parseLegacy(raw).slice(-this.limit) : [];
        store.together(() => {
          for (const turn of imported) this.insertTurnInStore(store, turn);
          store.noteBroughtOver("conversations.jsonl");
        });
        this.loaded = true;
        this.loadError = null;
        return;
      } catch (error) {
        this.loaded = false;
        this.loadError = error;
        throw error;
      }
    }

    if (!this.encryptedStore && existsSync(join(dirname(this.file), this.encryptedEntryName()))) {
      try {
        this.encryptedStore = new EncryptedStore(
          resolveDefaultEncryptedStoreOptions({ dataDir: dirname(this.file) }),
        );
      } catch (error) {
        this.loaded = false;
        this.loadError = error;
        throw error;
      }
    }

    if (this.encryptedStore) {
      const enc = this.encryptedStore;
      try {
        enc.verifyKeyAccess();
        const encName = this.encryptedEntryName();
        let encryptedFileRead = false;
        try {
          const rawEnc = (await enc.readEncrypted(encName)).toString("utf8");
          encryptedFileRead = true;
          const turns = this.parseLegacy(rawEnc);
          this.turns = turns.slice(-this.limit);
          this.loaded = true;
          this.loadError = null;
          if (turns.length > this.limit) await this.rewrite();
          // A plain file next to the encrypted one: a crash leftover, a file an older version
          // wrote after a downgrade, or a planted one.
          if (encName !== basename(this.file)) await this.settleLeftoverPlainFile(enc);
          return;
        } catch (error) {
          // Only a missing encrypted file means "not migrated yet"; any other ENOENT must not
          // reach the ungated migration below.
          if (encryptedFileRead || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        const legacyBytes = await this.readPlainBytesIfAny();
        if (legacyBytes === null) {
          this.loaded = true;
          this.loadError = null;
          return;
        }
        if (encName !== basename(this.file) && !plainCopyIsHers(enc, this.file, legacyBytes)) {
          // No encrypted archive, and a plain file that is not the one an older version left
          // when her data was first sealed (`sealedSince.ts`): a leftover beside an empty
          // archive, never her turns as they stand.
          this.turns = [];
          this.loaded = true;
          this.loadError = null;
          await this.settleLeftoverPlainFile(enc);
          return;
        }
        // Migrate legacy plaintext conversations.jsonl to encrypted conversations.enc
        const { sourceBytes } = await createEncryptedPreMigrationBackup(
          "conversations",
          this.file,
          enc,
        );
        const turns = this.parseLegacy(sourceBytes.toString("utf8"));
        this.turns = turns.slice(-this.limit);
        this.loaded = true;
        this.loadError = null;
        await this.rewrite();
        await enc.readEncrypted(encName);
        if (encName !== basename(this.file)) {
          noteBroughtIn(enc, this.file);
          await rm(this.file, { force: true });
          await removeSaveLeftovers(this.file);
        }
        return;
      } catch (error) {
        this.loaded = false;
        this.loadError = error;
        throw error;
      }
    }

    let raw: string;
    try {
      raw = (await readFileNoFollow(this.file)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        this.loadError = null;
        return;
      }
      this.loaded = false;
      this.loadError = error;
      throw error;
    }
    const turns = this.parseLegacy(raw);
    this.turns = turns.slice(-this.limit);
    this.loaded = true;
    this.loadError = null;
    if (turns.length > this.limit) await this.rewrite();
  }

  /**
   * Every stored exchange as "moment, words said": what a leftover file's turns are compared
   * with. The moment is sealed, so SQL cannot look a turn up by it; the rows are opened once.
   */
  private keptTurnKeys(store: HerStore): Set<string> {
    const keys = new Set<string>();
    for (const row of store.all<Omit<TurnRow, "vector">>(
      "SELECT id, said, reply, meta FROM turns",
    )) {
      const opened = this.openTurnRow(row);
      if (opened) keys.add(`${this.turnMeta(row).at}\u0000${opened.said}`);
    }
    return keys;
  }

  /** When a stored turn was said, and its granular taint / provenance metadata. */
  private turnMeta(
    row: { id: number; meta: string },
  ): Omit<ArchivedTurn, "said" | "reply"> {
    const meta = openMeta(this.encryptedStore ?? null, "turns", [row.id], row.meta);
    const sourceKind = parseTurnSourceKind(metaText(meta, "sourceKind"));
    return {
      at: metaText(meta, "at") ?? "",
      outside: metaFlag(meta, "outside"),
      ...(metaFlag(meta, "tainted") ? { tainted: true } : {}),
      ...(metaFlag(meta, "audioTaint") ? { audioTaint: true } : {}),
      ...(metaFlag(meta, "contextPulseTaint") ? { contextPulseTaint: true } : {}),
      ...(metaFlag(meta, "visualTaint") ? { visualTaint: true } : {}),
      ...(sourceKind !== undefined ? { sourceKind } : {}),
    };
  }

  /** Keeps one finished exchange. */
  async add(turn: ArchivedTurn): Promise<void> {
    this.assertWritable();
    const sourceKind = parseTurnSourceKind(turn.sourceKind);
    const kept: Stored = {
      at: turn.at,
      said: clipText(turn.said, ARCHIVED_SAID_CHARS),
      reply: clipText(turn.reply, ARCHIVED_REPLY_CHARS),
      outside: turn.outside,
      ...turnProvenanceFields({
        tainted: turn.tainted,
        audioTaint: turn.audioTaint,
        contextPulseTaint: turn.contextPulseTaint,
        visualTaint: turn.visualTaint,
        sourceKind,
      }),
      vector: null,
    };
    if (kept.said.length === 0) return;
    this.waiting.add(kept);
    try {
      [kept.vector = null] = await this.embedder.embed(
        [`${kept.said} ${kept.reply}`.slice(0, 900)],
        "passage",
      );
    } catch {
      // Kept without its numbers; it can still be found by its words.
    }
    if (!this.waiting.delete(kept)) return; // forgotten, or erased, meanwhile
    if (this.store) {
      const store = this.store;
      if (!store.isOpen) return;
      let trimmed = false;
      store.together(() => {
        this.insertTurnInStore(store, kept);
        const overflow = store.all<{ id: number }>(
          "SELECT id FROM turns ORDER BY id DESC LIMIT -1 OFFSET ?",
          this.limit,
        );
        for (const row of overflow) {
          store.run("DELETE FROM turn_words WHERE rowid = ?", row.id);
          store.run("DELETE FROM turns WHERE id = ?", row.id);
          trimmed = true;
        }
      });
      if (trimmed) {
        store.settle();
      }
      return;
    }

    this.turns.push(kept);
    if (this.encryptedStore) {
      if (this.turns.length > this.limit) this.turns = this.turns.slice(-this.limit);
      await this.rewrite();
      this.loaded = true;
      return;
    }
    this.sinceTidy += 1;
    if (this.turns.length > this.limit + SLACK || this.sinceTidy > 5000) {
      this.turns = this.turns.slice(-this.limit);
      await this.rewrite();
      return;
    }
    const line = `${JSON.stringify(this.pack(kept))}\n`;
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
      })
      .catch((error: unknown) => console.warn("[archive] could not save the exchange:", error));
    await this.writeChain;
  }

  /**
   * The most recent exchanges, oldest first, as they were said: for showing, not for searching.
   * With `before` (an ISO time) the most recent of those said earlier than that.
   */
  latest(count: number, before?: string): ArchivedTurn[] {
    const wanted = Math.floor(count);
    if (!(wanted > 0)) return [];
    if (!this.store) {
      const said =
        before === undefined ? this.turns : this.turns.filter((turn) => turn.at < before);
      return said.slice(-wanted).map(archivedTurn);
    }
    if (!this.store.isOpen) return [];
    const shown: ArchivedTurn[] = [];
    // The time may be sealed in each row, so the rows are gone through from the newest.
    for (let below = Number.MAX_SAFE_INTEGER; shown.length < wanted; ) {
      const rows = this.store.all<Omit<TurnRow, "vector">>(
        "SELECT id, said, reply, meta FROM turns WHERE id < ? ORDER BY id DESC LIMIT ?",
        below,
        wanted,
      );
      for (const row of rows) {
        // The words first: a row this store did not write is passed over, not looked into.
        const opened = this.openTurnRow(row);
        if (!opened || shown.length >= wanted) continue;
        const meta = this.turnMeta(row);
        if (before === undefined || meta.at < before) shown.push({ ...meta, ...opened });
      }
      const last = rows.at(-1);
      // Without `before` this is one look, as many rows as were asked for.
      if (before === undefined || last === undefined || rows.length < wanted) break;
      below = last.id;
    }
    return shown.reverse();
  }

  /** The past exchanges that best match what is being asked about, best first. */
  async search(query: string, limit = 3): Promise<Remembered[]> {
    const tokens = tokenize(query);
    const words = new Set(tokens.filter((word) => word.length > 2));
    let vector: Float32Array | undefined;
    try {
      [vector] = await this.embedder.embed([query], "query");
    } catch {
      vector = undefined;
    }
    if (this.store) {
      if (!this.store.isOpen) return [];
      const ftsHits = new Set<number>();
      const ftsTokens = this.encryptedStore
        ? tokens.map((t) => this.encryptedStore?.blindToken(t) ?? "").filter(Boolean)
        : tokens;
      const matchExpr = ftsQuery(ftsTokens);
      if (matchExpr) {
        const matched = this.store.all<{ rowid: number }>(
          "SELECT rowid FROM turn_words WHERE turn_words MATCH ? ORDER BY bm25(turn_words) LIMIT 80",
          matchExpr,
        );
        for (const row of matched) ftsHits.add(row.rowid);
      }
      let rows: TurnRow[];
      if (vector || ftsHits.size === 0) {
        rows =
          !vector && words.size === 0
            ? []
            : this.store.all<TurnRow>("SELECT id, said, reply, meta, vector FROM turns");
      } else {
        const ids = [...ftsHits];
        const placeholders = ids.map(() => "?").join(", ");
        rows = this.store.all<TurnRow>(
          `SELECT id, said, reply, meta, vector FROM turns WHERE id IN (${placeholders})`,
          ...ids,
        );
      }
      // A turn is scored on its words and its vector alone; when it was said is opened
      // only for the few that are returned. Its vector already says how much it can score at
      // most, so the words are opened from the most promising turn down, and not at all once
      // no turn that is left could be among those returned.
      const candidates = rows.map((row, place) => {
        const turnVector = unpackVector(row.vector, this.encryptedStore);
        const most =
          vector && turnVector && turnVector.length === vector.length
            ? dot(vector, turnVector) + SHARED_WORD_BONUS
            : Infinity;
        return { row, place, turnVector, most: Number.isNaN(most) ? Infinity : most };
      });
      candidates.sort((a, b) => (a.most === b.most ? a.place - b.place : b.most - a.most));
      let best: { row: TurnRow; place: number; opened: { said: string; reply: string }; score: number }[] =
        [];
      for (const { row, place, turnVector, most } of candidates) {
        const last = best.length >= limit ? best[limit - 1] : undefined;
        if (most < (last?.score ?? MIN_SCORE)) break;
        const opened = this.openTurnRow(row);
        if (!opened) continue;
        const score = scoreTurn(
          { at: "", ...opened, outside: false },
          turnVector,
          vector,
          words,
          ftsHits.has(row.id),
        );
        if (!(score >= MIN_SCORE)) continue;
        best = [...best, { row, place, opened, score }]
          .sort((a, b) => b.score - a.score || a.place - b.place)
          .slice(0, limit);
      }
      return best.map(({ row, opened, score }) => ({
        turn: { ...this.turnMeta(row), ...opened },
        score,
      }));
    }

    const scored: Remembered[] = [];
    for (const turn of this.turns) {
      const score = scoreTurn(turn, turn.vector, vector, words, false);
      if (score >= MIN_SCORE) {
        scored.push({
          turn: {
            at: turn.at,
            said: turn.said,
            reply: turn.reply,
            outside: turn.outside,
            ...turnProvenanceFields(turn),
          },
          score,
        });
      }
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Removes and returns the newest archived turn (for Forget Last Turn / Edit & Resend). */
  async removeLast(): Promise<ArchivedTurn | null> {
    return (await this.newest()?.remove()) ?? null;
  }

  /**
   * The newest exchange, and how to take that very one out, whatever is kept meanwhile. `remove`
   * may be called again after it threw, as while the file is busy: it then does what is left.
   */
  newest(): { readonly turn: ArchivedTurn | null; remove(): Promise<ArchivedTurn | null> } | null {
    this.assertWritable();
    const waiting = [...this.waiting].at(-1);
    if (waiting) {
      const turn = archivedTurn(waiting);
      return {
        turn,
        remove: async () => {
          this.waiting.delete(waiting);
          return turn;
        },
      };
    }
    if (this.store) {
      const store = this.store;
      if (!store.isOpen) return null;
      const latest = store.one<Omit<TurnRow, "vector">>(
        "SELECT id, said, reply, meta FROM turns ORDER BY id DESC LIMIT 1",
      );
      if (!latest) return null;
      const opened = this.openTurnRow(latest);
      const when = opened ? this.turnMeta(latest) : null;
      const turn = opened && when ? { ...when, ...opened } : null;
      return {
        turn,
        remove: async () => {
          store.together(() => {
            store.run("DELETE FROM turn_words WHERE rowid = ?", latest.id);
            store.run("DELETE FROM turns WHERE id = ?", latest.id);
          });
          store.vacuum();
          await this.purgeBackups();
          return turn;
        },
      };
    }
    const last = this.turns.at(-1);
    if (!last) return null;
    const turn = archivedTurn(last);
    return {
      turn,
      remove: async () => {
        await this.writeChain.catch(() => undefined);
        const at = this.turns.indexOf(last);
        if (at >= 0) this.turns.splice(at, 1);
        await this.rewrite();
        await this.purgeBackups();
        return turn;
      },
    };
  }

  /**
   * Takes out what was said in this time (ms), of the latest exchanges. It may be called again
   * after it threw: it then does what is left.
   */
  async removeBetween(since: number, until: number): Promise<void> {
    this.assertWritable();
    const within = ({ at }: { readonly at: string }): boolean =>
      Date.parse(at) >= since && Date.parse(at) <= until;
    for (const turn of this.waiting) if (within(turn)) this.waiting.delete(turn);
    if (this.store) {
      const store = this.store;
      const gone = store
        .all<{ id: number; meta: string }>("SELECT id, meta FROM turns ORDER BY id DESC LIMIT 200")
        .filter((row) => within(this.turnMeta(row)));
      store.together(() => {
        for (const { id } of gone) {
          store.run("DELETE FROM turn_words WHERE rowid = ?", id);
          store.run("DELETE FROM turns WHERE id = ?", id);
        }
      });
      store.vacuum();
    } else {
      await this.writeChain.catch(() => undefined);
      this.turns = this.turns.filter((turn) => !within(turn));
      await this.rewrite();
    }
    await this.purgeBackups();
  }

  /**
   * Erases from the exchanges not kept yet. What an erase takes out of her store would otherwise
   * be written there a moment after it.
   */
  eraseWaiting(matcher: ErasureMatcher): void {
    for (const turn of this.waiting) {
      const left = archivedWordsWithout(turn, matcher);
      if (left === null) this.waiting.delete(turn);
      else Object.assign(turn, { said: left.said, reply: left.reply });
    }
  }

  /** Forgets every past conversation, those still being kept as this is called included. */
  async clear(): Promise<void> {
    this.assertWritable();
    this.waiting.clear();
    if (this.store) {
      const store = this.store;
      if (store.isOpen) {
        store.together(() => {
          store.run("DELETE FROM turn_words");
          store.run("DELETE FROM turns");
        });
        store.vacuum();
      }
      await rm(this.file, { force: true });
      await removeSaveLeftovers(this.file);
      if (this.encryptedStore) {
        await rm(`${this.encryptedStore.dataDir}/${this.encryptedEntryName()}`, { force: true });
      }
      await this.purgeBackups();
      return;
    }
    this.turns = [];
    this.writeChain = this.writeChain
      .then(async () => {
        await rm(this.file, { force: true });
        await removeSaveLeftovers(this.file);
        if (this.encryptedStore) {
          await rm(`${this.encryptedStore.dataDir}/${this.encryptedEntryName()}`, { force: true });
        }
        await this.purgeBackups();
      })
      .catch(() => undefined);
    await this.writeChain;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private pack(turn: Stored): Record<string, unknown> {
    return {
      at: turn.at,
      said: turn.said,
      reply: turn.reply,
      ...(turn.outside ? { outside: true } : {}),
      ...turnProvenanceFields(turn),
      ...(turn.vector
        ? {
            v: Buffer.from(
              turn.vector.buffer,
              turn.vector.byteOffset,
              turn.vector.byteLength,
            ).toString("base64"),
          }
        : {}),
    };
  }

  private rewrite(): Promise<void> {
    this.assertWritable();
    this.sinceTidy = 0;
    const body = this.turns.map((turn) => JSON.stringify(this.pack(turn))).join("\n");
    const enc = this.encryptedStore;
    const encName = this.encryptedEntryName();
    const nextWrite = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (enc) {
          await enc.writeEncrypted(encName, body ? `${body}\n` : "");
          return;
        }
        await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.file, body ? `${body}\n` : "");
      });
    this.writeChain = nextWrite.catch((error: unknown) => {
      if (!enc) {
        console.warn("[archive] could not tidy past conversations:", error);
      }
    });
    return enc ? nextWrite : this.writeChain;
  }
}

/** Writes found exchanges the way she is shown them. */
export function describeRemembered(found: readonly Remembered[], userAddress?: string): string {
  const speaker =
    userAddress === undefined || userAddress.trim() === "Captain" ? "Captain" : "The user";
  return found
    .map(
      ({ turn }) =>
        `[${turn.at.slice(0, 10)}] ${speaker} said: ${turn.said}\n   You answered: ${turn.reply || "(nothing recorded)"}`,
    )
    .join("\n");
}
