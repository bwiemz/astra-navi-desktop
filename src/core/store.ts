import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";
import {
  createSqlitePreMigrationBackupSync,
  detectExistingCiphertextSync,
  EncryptedStore,
  hasSealedRowsMarker,
  migrateStorePlaintextToSealedSync,
  probeSqliteMigrationNeedSync,
} from "./encryptedStore.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { resolveDefaultEncryptedStoreOptions } from "./secrets.ts";
import { isSealedVector, openVectorBytes, sealVectorBytes } from "./sealedColumns.ts";

/**
 * Her records in one database file on this computer: the conversations word for word
 * and the record of what she did. They used to be a plain file each, read whole into
 * memory when she started and written out whole again whenever old lines were let go.
 *
 * A database gives three things those files could not: a change is written all at once
 * or not at all, so a crash half-way cannot leave half a record; a search by word goes
 * through an index and not through every line; and old entries are let go one at a
 * time.
 *
 * It is SQLite, which is part of the runtime she is built on: nothing is installed for
 * it and nothing listens on the network. The file can be read by this account only.
 * What is forgotten is overwritten in the file, not merely unlisted.
 *
 * Each table belongs to the class that reads and writes it (`ConversationArchive`,
 * `ActionLog`); this file only opens the database and brings its layout up to date.
 */

/**
 * How the layout came to be, one step a version. A step is never edited once it has
 * been out: a database made by an older version is brought forward by the steps after
 * its own.
 *
 * The index of words is told to take a forgotten entry's words out there and then
 * ('secure-delete'). Left to itself it only marks them as gone, and they stay readable
 * in the file until it next tidies itself: measured, with the leaner kind of index that
 * keeps no copy of the words, one forgotten entry was still in the file afterwards.
 */
const LAYOUT: readonly string[] = [
  // 1: conversations, the words in them for searching, and the record of what she did.
  `
  CREATE TABLE turns (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    said TEXT NOT NULL,
    reply TEXT NOT NULL,
    outside INTEGER NOT NULL DEFAULT 0,
    vector BLOB
  );
  CREATE VIRTUAL TABLE turn_words USING fts5(
    words,
    tokenize = "unicode61 remove_diacritics 0"
  );
  INSERT INTO turn_words (turn_words, rank) VALUES ('secure-delete', 1);
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    tool TEXT NOT NULL,
    detail TEXT NOT NULL,
    outcome TEXT NOT NULL,
    asked INTEGER NOT NULL DEFAULT 0,
    by TEXT NOT NULL DEFAULT 'her'
  );
  CREATE TABLE brought_over (
    what TEXT PRIMARY KEY,
    at TEXT NOT NULL
  );
  `,
  // 2: indexes, play log, standing orders, and cached note vectors + words.
  `
  CREATE INDEX idx_turns_at ON turns (at);
  CREATE INDEX idx_actions_at ON actions (at);
  CREATE INDEX idx_actions_tool ON actions (tool);
  CREATE TABLE play_sessions (
    id INTEGER PRIMARY KEY,
    game TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL
  );
  CREATE INDEX idx_play_sessions_ended ON play_sessions (ended_at);
  CREATE TABLE play_open (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    game TEXT NOT NULL,
    started_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE TABLE standing_orders (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    check_json TEXT NOT NULL,
    tell_when TEXT NOT NULL,
    value TEXT NOT NULL,
    every_minutes INTEGER NOT NULL,
    repeat INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    baseline TEXT,
    held INTEGER,
    last_checked_at TEXT
  );
  CREATE TABLE memory_vectors (
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    hash TEXT NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (id, kind)
  );
  CREATE VIRTUAL TABLE memory_words USING fts5(
    id UNINDEXED,
    words,
    tokenize = "unicode61 remove_diacritics 0"
  );
  INSERT INTO memory_words (memory_words, rank) VALUES ('secure-delete', 1);
  `,
  // 3: implicit-feedback episodic graph and context threshold calibration.
  `
  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    context_bucket TEXT NOT NULL,
    active_app TEXT NOT NULL,
    mode TEXT NOT NULL,
    summary TEXT NOT NULL,
    action_key TEXT
  );
  CREATE INDEX idx_episodes_bucket_at ON episodes (context_bucket, at);
  CREATE TABLE episode_feedback (
    id INTEGER PRIMARY KEY,
    episode_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    signal TEXT NOT NULL,
    reward REAL NOT NULL,
    delay_ms INTEGER NOT NULL
  );
  CREATE INDEX idx_episode_feedback_ep ON episode_feedback (episode_id);
  CREATE TABLE episode_thresholds (
    context_bucket TEXT PRIMARY KEY,
    ema_reward REAL NOT NULL,
    tau_act REAL NOT NULL,
    tau_speak REAL NOT NULL,
    sample_count INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 4: tamper-evident SHA-256 hash chain columns on actions audit log.
  `
  ALTER TABLE actions ADD COLUMN seq INTEGER;
  ALTER TABLE actions ADD COLUMN prev_hash TEXT;
  ALTER TABLE actions ADD COLUMN entry_hash TEXT;
  ALTER TABLE actions ADD COLUMN approval_sig TEXT;
  `,
  // 5: bi-temporal knowledge graph facts & edges, out-of-band provenance, owner rules, and FTS5 trigram index.
  `
  CREATE TABLE memory_facts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    field TEXT NOT NULL DEFAULT '',
    value TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    namespace TEXT NOT NULL DEFAULT '',
    provenance_class TEXT NOT NULL DEFAULT 'owner_direct',
    source_turn_id TEXT,
    episode_id INTEGER,
    valid_from TEXT NOT NULL,
    valid_until TEXT,
    ingested_at TEXT NOT NULL,
    invalidated_by_episode_id INTEGER,
    quarantined INTEGER NOT NULL DEFAULT 0,
    quarantine_reason TEXT,
    confidence REAL NOT NULL DEFAULT 1.0,
    hits INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_memory_facts_subject_field ON memory_facts (subject, field, valid_until, quarantined);
  CREATE INDEX idx_memory_facts_valid_range ON memory_facts (valid_from, valid_until);
  CREATE INDEX idx_memory_facts_provenance ON memory_facts (provenance_class, quarantined);
  CREATE INDEX idx_memory_facts_source_turn ON memory_facts (source_turn_id);

  CREATE TABLE memory_edges (
    id TEXT PRIMARY KEY,
    source_entity TEXT NOT NULL,
    relation TEXT NOT NULL,
    target_entity TEXT NOT NULL,
    fact_id TEXT,
    namespace TEXT NOT NULL DEFAULT '',
    provenance_class TEXT NOT NULL DEFAULT 'owner_direct',
    source_turn_id TEXT,
    valid_from TEXT NOT NULL,
    valid_until TEXT,
    ingested_at TEXT NOT NULL,
    invalidated_by_episode_id INTEGER,
    quarantined INTEGER NOT NULL DEFAULT 0,
    weight REAL NOT NULL DEFAULT 1.0
  );
  CREATE INDEX idx_memory_edges_source ON memory_edges (source_entity, valid_until, quarantined);
  CREATE INDEX idx_memory_edges_target ON memory_edges (target_entity, valid_until, quarantined);
  CREATE INDEX idx_memory_edges_fact ON memory_edges (fact_id);
  CREATE INDEX idx_memory_edges_valid_range ON memory_edges (valid_from, valid_until);

  CREATE TABLE owner_rules (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    authored_by TEXT NOT NULL DEFAULT 'owner'
  );

  ALTER TABLE episodes ADD COLUMN source_turn_id TEXT;
  ALTER TABLE episodes ADD COLUMN provenance_class TEXT NOT NULL DEFAULT 'owner_direct';
  ALTER TABLE episodes ADD COLUMN valid_from TEXT;
  ALTER TABLE episodes ADD COLUMN valid_until TEXT;
  ALTER TABLE episodes ADD COLUMN ingested_at TEXT;
  ALTER TABLE episodes ADD COLUMN invalidated_by_episode_id INTEGER;

  CREATE VIRTUAL TABLE memory_trigrams USING fts5(
    id UNINDEXED,
    words,
    tokenize = 'trigram'
  );
  INSERT INTO memory_trigrams (memory_trigrams, rank) VALUES ('secure-delete', 1);
  `,
];

/** The newest layout this version knows. A database from a later version is not opened. */
export const LAYOUT_VERSION = LAYOUT.length;

export class StoreFromTheFuture extends Error {
  constructor(found: number) {
    super(
      `Her records were written by a newer version of her (layout ${found}; this one knows ${LAYOUT_VERSION}). They are left untouched.`,
    );
  }
}

export interface HerStoreOptions {
  encryptedStore?: EncryptedStore;
}

export class HerStore {
  readonly filePath: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly encryptedStoreRef: EncryptedStore | null;
  private txDepth = 0;
  private closed = false;
  private sealedBeforeOpen = false;

  /** Opens the database at `file`, making it if need be. `":memory:"` keeps it nowhere. */
  constructor(file: string, options: HerStoreOptions = {}) {
    this.filePath = file;
    const onDisk = file !== ":memory:";
    if (onDisk) {
      // Opening it writes (its side files, a migration): refused once the folder is frozen.
      assertDataDirWritable(file);
      for (const [candidate, label] of [
        [file, "SQLite database"],
        [`${file}-wal`, "WAL file"],
        [`${file}-shm`, "SHM file"],
      ] as const) {
        try {
          const st = lstatSync(candidate);
          if (st.isSymbolicLink()) {
            throw new Error(`Refused symlink ${label} "${basename(candidate)}".`);
          }
          if (!st.isFile()) {
            throw new Error(`Refused non-regular ${label} "${basename(candidate)}".`);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      }
    }
    let resolvedEncryptedStore = options.encryptedStore ?? null;
    if (
      !resolvedEncryptedStore &&
      onDisk &&
      detectExistingCiphertextSync(dirname(file)).length > 0
    ) {
      resolvedEncryptedStore = new EncryptedStore(
        resolveDefaultEncryptedStoreOptions({ dataDir: dirname(file) }),
      );
    }
    this.encryptedStoreRef = resolvedEncryptedStore;
    this.encryptedStoreRef?.verifyKeyAccess();
    if (onDisk && existsSync(file)) {
      const probe = probeSqliteMigrationNeedSync(file, LAYOUT_VERSION, this.encryptedStoreRef);
      if (probe.foundVersion > LAYOUT_VERSION) {
        throw new StoreFromTheFuture(probe.foundVersion);
      }
      if (probe.needsSchemaUpgrade || probe.needsSealMigration) {
        createSqlitePreMigrationBackupSync(file, probe.foundVersion, this.encryptedStoreRef);
      }
    }
    if (onDisk) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(file);
    try {
      // Its side files (the write-ahead log) take their permissions from the main one.
      if (onDisk) chmodSync(file, 0o600);
      // What is deleted is overwritten with zeros: "forget" has to mean it.
      this.db.exec("PRAGMA secure_delete = ON");
      if (onDisk) this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA busy_timeout = 2000");
      this.bringUpToDate();
      this.sealedBeforeOpen = this.encryptedStoreRef !== null && hasSealedRowsMarker(this.db);
      this.migratePlaintextToSealedIfNeeded();
      if (onDisk && this.encryptedStoreRef) {
        let walSize = 0;
        try {
          walSize = lstatSync(`${file}-wal`).size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        if (walSize > 0) {
          const ckpt = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
            | { busy?: number }
            | undefined;
          if (Number(ckpt?.busy ?? 0) !== 0) {
            throw new Error(
              `HerStore open WAL checkpoint was blocked by a busy reader on "${basename(file)}-wal".`,
            );
          }
          try {
            const remainingWalSize = lstatSync(`${file}-wal`).size;
            if (remainingWalSize > 0) {
              throw new Error(
                `HerStore open WAL checkpoint failed to truncate "${basename(file)}-wal" (${remainingWalSize} bytes remain).`,
              );
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        }
      }
      this.encryptedStoreRef?.registerAttachedStore(this);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Seals any remaining plaintext SQLite rows/FTS5 tables and vacuums when `EncryptedStore` is active. */
  migratePlaintextToSealedIfNeeded(): boolean {
    if (this.closed || !this.encryptedStoreRef) return false;
    return migrateStorePlaintextToSealedSync(this, this.db, this.encryptedStoreRef);
  }

  private bringUpToDate(): void {
    const found = Number(this.db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    if (found > LAYOUT_VERSION) throw new StoreFromTheFuture(found);
    for (let version = found; version < LAYOUT_VERSION; version += 1) {
      const step = LAYOUT[version];
      if (step === undefined) break;
      this.db.exec("BEGIN IMMEDIATE");
      this.txDepth += 1;
      try {
        this.db.exec(step);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      } finally {
        this.txDepth = Math.max(0, this.txDepth - 1);
      }
    }
  }

  /** A statement, made ready once and kept: the same text gives the same statement. */
  private statement(sql: string): StatementSync {
    let made = this.statements.get(sql);
    if (!made) {
      made = this.db.prepare(sql);
      this.statements.set(sql, made);
    }
    return made;
  }

  /** Runs a statement that changes something. Returns the id of a row it added. */
  run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.statement(sql).run(...values).lastInsertRowid);
  }

  /** Every row a question finds. */
  all<Row>(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.statement(sql).all(...values) as Row[];
  }

  /** The first row a question finds, or undefined. */
  one<Row>(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.statement(sql).get(...values) as Row | undefined;
  }

  /** Does all of `work` or none of it. */
  together<Result>(work: () => Result): Result {
    const nested = this.txDepth > 0;
    const savepoint = nested ? `sp_${this.txDepth}` : null;
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
    this.txDepth += 1;
    try {
      const result = work();
      this.db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      try {
        if (savepoint) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } else {
          this.db.exec("ROLLBACK");
        }
      } catch {
        // ignore rollback error if SQLite already rolled back
      }
      throw error;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
    }
  }

  /**
   * True when every row was already sealed before this open (as opposed to sealed by this
   * open's migration of an older, plain database). Plain files found next to such a database
   * are unauthenticated leftovers, not data still waiting to be brought over.
   */
  wasSealedBeforeOpen(): boolean {
    return this.sealedBeforeOpen;
  }

  /** True once the named older file has been brought over into the database. */
  wasBroughtOver(what: string): boolean {
    return this.one("SELECT 1 AS found FROM brought_over WHERE what = ?", what) !== undefined;
  }

  noteBroughtOver(what: string, at: Date): void {
    this.run(
      "INSERT OR REPLACE INTO brought_over (what, at) VALUES (?, ?)",
      what,
      at.toISOString(),
    );
  }

  /**
   * After something was forgotten: what was deleted is cleared out of the side file as
   * well, so that it is in no file at all.
   */
  settle(): void {
    if (this.closed) return;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Another reader holds it; the next settle or the close does it.
    }
  }

  /**
   * Reclaims unused pages and truncates the WAL to zero bytes.
   * When `options.strict` is true, throws if closed, inside a transaction, or if the
   * trailing WAL checkpoint reports a busy reader.
   */
  vacuum(options?: { strict?: boolean }): boolean {
    const strict = options?.strict === true;
    if (this.closed) {
      if (strict) throw new Error("Cannot VACUUM a closed HerStore.");
      return false;
    }
    if (this.txDepth > 0) {
      if (strict) throw new Error("Cannot VACUUM inside an active HerStore transaction.");
      return false;
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.db.exec("VACUUM");
      const ckpt = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
        | { busy?: number }
        | undefined;
      if (this.filePath !== ":memory:" && Number(ckpt?.busy ?? 0) !== 0) {
        if (strict) {
          throw new Error("HerStore.vacuum() trailing WAL checkpoint was blocked by a busy reader.");
        }
        return false;
      }
      return true;
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  getEncryptedStore(): EncryptedStore | null {
    return this.encryptedStoreRef;
  }

  /**
   * Idempotently ensures Milestone M2 auxiliary tables (`connector_items`,
   * `connector_words`, `screen_timeline`, `episode_contexts`, `episode_words`,
   * `sync_tombstones`, `sync_meta`, `sync_applied`, `sync_peer_copies`) exist without altering
   * `LAYOUT_VERSION` (5).
   */
  ensureM2Tables(): void {
    if (this.closed) return;
    const hadConnectorWords = this.hasTable("connector_words");
    const hadEpisodeWords = this.hasTable("episode_words");
    this.together(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS connector_items (
          id TEXT PRIMARY KEY,
          source_kind TEXT NOT NULL,
          source_uri TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL,
          provenance_class TEXT NOT NULL DEFAULT 'imported',
          tags_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_connector_items_kind_ts
          ON connector_items (source_kind, timestamp);
        CREATE VIRTUAL TABLE IF NOT EXISTS connector_words USING fts5(
          id UNINDEXED,
          words,
          tokenize = "unicode61 remove_diacritics 0"
        );
        CREATE TABLE IF NOT EXISTS screen_timeline (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL DEFAULT '',
          path TEXT NOT NULL DEFAULT '',
          timestamp TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_screen_timeline_ts ON screen_timeline (timestamp);
        CREATE TABLE IF NOT EXISTS episode_contexts (
          episode_id INTEGER PRIMARY KEY,
          window_title TEXT NOT NULL DEFAULT '',
          file_uri TEXT NOT NULL DEFAULT '',
          calendar_event TEXT NOT NULL DEFAULT '',
          participants_json TEXT NOT NULL DEFAULT '[]',
          transcript_excerpt TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL DEFAULT ''
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS episode_words USING fts5(
          episode_id UNINDEXED,
          words,
          tokenize = "unicode61 remove_diacritics 0"
        );
        CREATE TABLE IF NOT EXISTS sync_tombstones (
          id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          origin_node_id TEXT NOT NULL,
          PRIMARY KEY (id, namespace)
        );
        CREATE TABLE IF NOT EXISTS sync_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_applied (
          namespace TEXT NOT NULL,
          origin_node_id TEXT NOT NULL,
          record_key TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (namespace, origin_node_id, record_key)
        );
        CREATE TABLE IF NOT EXISTS sync_peer_copies (
          origin_node_id TEXT NOT NULL,
          record_key TEXT NOT NULL,
          state TEXT NOT NULL,
          PRIMARY KEY (origin_node_id, record_key)
        );
      `);
      if (!hadConnectorWords) {
        this.db.exec(`INSERT INTO connector_words (connector_words, rank) VALUES ('secure-delete', 1);`);
      }
      if (!hadEpisodeWords) {
        this.db.exec(`INSERT INTO episode_words (episode_words, rank) VALUES ('secure-delete', 1);`);
      }
    });
  }

  /** True when a table or virtual table with `name` exists in the current SQLite layout. */
  hasTable(name: string): boolean {
    if (this.closed) return false;
    return (
      this.one<{ found: number }>(
        "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
        name,
      ) !== undefined
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.encryptedStoreRef?.unregisterAttachedStore(this);
    this.statements.clear();
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // closing all the same
    }
    this.db.close();
  }
}

/** Joins search tokens into a quoted OR query for FTS5, or null when nothing is searchable. */
export function ftsQuery(tokens: readonly string[]): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    unique.push(`"${token.replaceAll('"', '""')}"`);
    if (unique.length >= 24) break;
  }
  return unique.length > 0 ? unique.join(" OR ") : null;
}

/**
 * Joins search tokens into a quoted OR query for an FTS5 trigram index, keeping only
 * terms of at least 3 code points so SQLite's trigram tokenizer can match substrings.
 */
export function ftsTrigramQuery(tokens: readonly string[]): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token || [...token].length < 3 || seen.has(token)) continue;
    seen.add(token);
    unique.push(`"${token.replaceAll('"', '""')}"`);
    if (unique.length >= 24) break;
  }
  return unique.length > 0 ? unique.join(" OR ") : null;
}

/**
 * A vector's bytes for storing in a BLOB column: sealed when there is an `EncryptedStore`,
 * since an embedding can be turned back into a fair guess at the words it was made from.
 */
export function packVector(vector: Float32Array, enc?: EncryptedStore | null): Uint8Array {
  const raw = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  return enc ? sealVectorBytes(enc, raw) : raw;
}

/**
 * Copies a stored BLOB back into an aligned Float32Array, or null when missing, malformed,
 * or sealed and not openable with `enc` (the caller then works the vector out again).
 */
export function unpackVector(
  blob: Uint8Array | null | undefined,
  enc?: EncryptedStore | null,
): Float32Array | null {
  if (!(blob instanceof Uint8Array)) return null;
  let bytes: Uint8Array = blob;
  if (isSealedVector(blob)) {
    const opened = enc ? openVectorBytes(enc, blob) : null;
    if (!opened) return null;
    bytes = opened;
  }
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  // A copy into a fresh buffer: a Buffer's `slice()` is a view into a shared pool.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}
