import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkSqliteSymlinkError,
  isRecord,
  LEGACY_TURN_CONTEXTS,
  parseStringArrayJson,
  readFileNoFollow,
  readFileNoFollowSync,
  SEALED_FIELD_PREFIX,
  turnFieldContext,
  weekdayToken,
  withSqliteProbeHandle,
  writeAtomicPrivateFileSync,
} from "./cryptoPrimitives.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { tokenize } from "./memoryText.ts";
import {
  listUnsealedExtraTables,
  metaFlag,
  metaText,
  readMetaDuringMigration,
  SEALED_CONTEXT,
  sealExtraColumnsSync,
  tryReadMetaDuringMigration,
  verifyExtraColumnsSealed,
  type RowMeta,
} from "./sealedColumns.ts";
import type { HerStore } from "./store.ts";

export type HerStoreOpener = (
  file: string,
  options: { encryptedStore: EncryptedStore },
) => Promise<HerStore>;

let registeredHerStoreOpener: HerStoreOpener | null = null;

/**
 * Registers `HerStore.open` without creating a static value-import cycle between
 * `encryptedStore.ts` and `store.ts`.
 */
export function registerHerStoreOpener(opener: HerStoreOpener): void {
  registeredHerStoreOpener = opener;
}

export function getHerStoreOpener(): HerStoreOpener | null {
  return registeredHerStoreOpener;
}

const BLIND_TOKEN_RE = /^bt_[0-9a-f]{24}$/;

/**
 * What tells one pre-migration backup from another. Random: a file name is readable to
 * anyone holding the disk, so it does not say when the migration happened.
 */
function migrationTimestamp(): string {
  return randomBytes(8).toString("hex");
}

function isRowFtsUnblinded(words: unknown): boolean {
  if (typeof words !== "string") return false;
  const trimmed = words.trim();
  if (!trimmed) return false;
  for (const tok of trimmed.split(/\s+/)) {
    if (tok && !BLIND_TOKEN_RE.test(tok)) return true;
  }
  return false;
}

function hasUnblindedFtsRows(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`SELECT ${column} AS w FROM ${table}`).all() as { w?: unknown }[];
  for (const row of rows) {
    if (isRowFtsUnblinded(row.w)) return true;
  }
  return false;
}

function listDatabaseTables(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name?: unknown }[]
    )
      .map((row) => (typeof row.name === "string" ? row.name : ""))
      .filter(Boolean),
  );
}

/** The tables of `db` that hold values (or search words) that are not sealed. */
export function listUnsealedTablesInDatabase(db: DatabaseSync): string[] {
  const tables = listDatabaseTables(db);
  const found: string[] = [];

  if (
    tables.has("turns") &&
    db
      .prepare("SELECT 1 AS hit FROM turns WHERE said NOT LIKE 'enc:v1:%' OR reply NOT LIKE 'enc:v1:%' LIMIT 1")
      .get() !== undefined
  ) {
    found.push("turns");
  }
  if (tables.has("turn_words") && hasUnblindedFtsRows(db, "turn_words", "words")) {
    found.push("turn_words");
  }

  if (
    tables.has("memory_facts") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM memory_facts
         WHERE text NOT LIKE 'enc:v1:%'
            OR (subject != '' AND subject NOT LIKE 'enc:v1:%')
            OR (field != '' AND field NOT LIKE 'enc:v1:%')
            OR (value != '' AND value NOT LIKE 'enc:v1:%')
            OR (quarantine_reason IS NOT NULL AND quarantine_reason != '' AND quarantine_reason NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("memory_facts");
  }
  if (tables.has("memory_words") && hasUnblindedFtsRows(db, "memory_words", "words")) {
    found.push("memory_words");
  }
  if (
    tables.has("memory_trigrams") &&
    db.prepare("SELECT 1 AS hit FROM memory_trigrams LIMIT 1").get() !== undefined
  ) {
    found.push("memory_trigrams");
  }

  if (
    tables.has("memory_edges") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM memory_edges
         WHERE source_entity NOT LIKE 'enc:v1:%'
            OR relation NOT LIKE 'enc:v1:%'
            OR target_entity NOT LIKE 'enc:v1:%'
            OR (namespace != '' AND namespace NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("memory_edges");
  }

  if (
    tables.has("owner_rules") &&
    db.prepare("SELECT 1 AS hit FROM owner_rules WHERE text NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("owner_rules");
  }

  if (
    tables.has("episodes") &&
    db.prepare("SELECT 1 AS hit FROM episodes WHERE summary NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("episodes");
  }
  if (
    tables.has("episode_contexts") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM episode_contexts
         WHERE (window_title != '' AND window_title NOT LIKE 'enc:v1:%')
            OR (file_uri != '' AND file_uri NOT LIKE 'enc:v1:%')
            OR (calendar_event != '' AND calendar_event NOT LIKE 'enc:v1:%')
            OR (participants_json != '' AND participants_json NOT LIKE 'enc:v1:%')
            OR (transcript_excerpt != '' AND transcript_excerpt NOT LIKE 'enc:v1:%')
            OR (url != '' AND url NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("episode_contexts");
  }
  if (tables.has("episode_words") && hasUnblindedFtsRows(db, "episode_words", "words")) {
    found.push("episode_words");
  }

  if (
    tables.has("connector_items") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM connector_items
         WHERE source_uri NOT LIKE 'enc:v1:%'
            OR (title != '' AND title NOT LIKE 'enc:v1:%')
            OR text NOT LIKE 'enc:v1:%'
            OR tags_json NOT LIKE 'enc:v1:%'
            OR metadata_json NOT LIKE 'enc:v1:%'
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("connector_items");
  }
  if (tables.has("connector_words") && hasUnblindedFtsRows(db, "connector_words", "words")) {
    found.push("connector_words");
  }

  if (
    tables.has("screen_timeline") &&
    db
      .prepare(
        `SELECT 1 AS hit FROM screen_timeline
         WHERE app NOT LIKE 'enc:v1:%'
            OR (title != '' AND title NOT LIKE 'enc:v1:%')
            OR (url != '' AND url NOT LIKE 'enc:v1:%')
            OR (path != '' AND path NOT LIKE 'enc:v1:%')
         LIMIT 1`,
      )
      .get() !== undefined
  ) {
    found.push("screen_timeline");
  }

  if (
    tables.has("actions") &&
    db.prepare("SELECT 1 AS hit FROM actions WHERE detail NOT LIKE 'enc:v1:%' LIMIT 1").get() !==
      undefined
  ) {
    found.push("actions");
  }

  // The columns sealed since (sealedColumns.ts): episode apps, action tools, orders, games, vectors.
  for (const table of listUnsealedExtraTables(db)) {
    if (!found.includes(table)) found.push(table);
  }
  return found;
}

export function hasUnsealedDataInDatabase(db: DatabaseSync): boolean {
  return listUnsealedTablesInDatabase(db).length > 0;
}

/**
 * Written once every row of a database is sealed and bound to its row. After that, a value
 * found unsealed was not written by this store and is refused rather than sealed.
 */
// v3: the columns of sealedColumns.ts are sealed too. A database an older build marked still
// holds them in plain text, so it is sealed once more instead of being refused.
// v4: the cost audit's seen_summary and disclosed_targets joined them.
// v5: layout 6. Every other column a row had is in its sealed `meta`, and the columns SQL
// looks rows up by hold keyed digests.
const SEALED_ROWS_MARKER = "sealed-rows:v5";

/**
 * Whether a note is one she may bring up: still valid, not set aside, not from outside text.
 * A note whose `meta` could not be read (null) is not: what cannot be checked is not indexed.
 */
export function factMetaIsActive(meta: RowMeta | null): boolean {
  return (
    meta !== null &&
    metaText(meta, "validUntil") === null &&
    !metaFlag(meta, "quarantined") &&
    metaText(meta, "provenanceClass") !== "outside_tainted"
  );
}
export const ACCEPT_UNSEALED_ROWS_ENV = "ASTRA_NAVI_ACCEPT_UNSEALED_ROWS";

export function acceptUnsealedRowsFromEnv(): boolean {
  return process.env[ACCEPT_UNSEALED_ROWS_ENV] === "1";
}

/**
 * A separate confirmation, on top of `ASTRA_NAVI_ACCEPT_UNSEALED_ROWS`, before owner rules
 * found in a leftover plain memory file are adopted: they steer her behaviour.
 */
export const ACCEPT_LEFTOVER_OWNER_RULES_ENV = "ASTRA_NAVI_ACCEPT_LEFTOVER_OWNER_RULES";

export function acceptLeftoverOwnerRulesFromEnv(): boolean {
  return process.env[ACCEPT_LEFTOVER_OWNER_RULES_ENV] === "1";
}

/** True once every row of the database has been sealed (and must stay so). */
export function hasSealedRowsMarker(db: DatabaseSync): boolean {
  if (!listDatabaseTables(db).has("brought_over")) return false;
  return (
    db.prepare("SELECT 1 AS hit FROM brought_over WHERE what = ?").get(SEALED_ROWS_MARKER) !==
    undefined
  );
}

/**
 * Whether `db`, which lacks the note that every row is sealed, is a plain her.db: one without
 * any of her sealed-rows notes (an older version that sealed nothing), or one whose words (what
 * was said and replied, notes, owner rules, episode summaries, graph edges) are in the clear,
 * which an older version that sealed rows never left. An older version's her.db, sealed in
 * part, is brought forward and sealed the rest of the way; a plain one only when it is hers
 * (`sealStoreRowsInTransaction`). A note is a plain row, and words copied in sealed were hers.
 */
export function isPlainHerDb(db: DatabaseSync): boolean {
  const tables = listDatabaseTables(db);
  if (
    !tables.has("brought_over") ||
    db
      .prepare("SELECT 1 AS hit FROM brought_over WHERE what LIKE 'sealed-rows:%' LIMIT 1")
      .get() === undefined
  ) {
    return true;
  }
  const clear: readonly (readonly [string, string])[] = [
    ["turns", "said NOT LIKE 'enc:v1:%' OR reply NOT LIKE 'enc:v1:%'"],
    ["memory_facts", "text NOT LIKE 'enc:v1:%'"],
    ["owner_rules", "text NOT LIKE 'enc:v1:%'"],
    ["episodes", "summary NOT LIKE 'enc:v1:%'"],
    [
      "memory_edges",
      "source_entity NOT LIKE 'enc:v1:%' OR relation NOT LIKE 'enc:v1:%' OR target_entity NOT LIKE 'enc:v1:%'",
    ],
  ];
  return clear.some(
    ([table, where]) =>
      tables.has(table) &&
      db.prepare(`SELECT 1 AS hit FROM ${table} WHERE ${where} LIMIT 1`).get() !== undefined,
  );
}

/**
 * Whether the her.db at `dbPath` holds rows that are not sealed (one an older version left plain,
 * as opposed to a new or sealed one). Looked at without changing the file or its side files.
 */
export function herDbHoldsUnsealedRowsSync(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const probe = withSqliteProbeHandle(dbPath, (db) => hasUnsealedDataInDatabase(db));
  return probe.ok && probe.value;
}

/**
 * Whether the her.db at `dbPath` was last opened by an older version that sealed her words but
 * not yet every row (it has none of this version's note that every row is sealed, and is not
 * plain: `isPlainHerDb`). Looked at without changing the file or its side files.
 */
export function isOlderSealedHerDbSync(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const probe = withSqliteProbeHandle(
    dbPath,
    (db) => !hasSealedRowsMarker(db) && !isPlainHerDb(db),
  );
  return probe.ok && probe.value;
}

function sealedTokenContext(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith(SEALED_FIELD_PREFIX)) return undefined;
  try {
    const obj: unknown = JSON.parse(
      Buffer.from(value.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8"),
    );
    return isRecord(obj) && typeof obj["context"] === "string" ? obj["context"] : undefined;
  } catch {
    return undefined;
  }
}

/** True when some turn is still sealed with a context that is not bound to its row. */
function hasLegacyTurnContexts(db: DatabaseSync): boolean {
  if (!listDatabaseTables(db).has("turns")) return false;
  const rows = db
    .prepare("SELECT said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%'")
    .all() as { said?: unknown; reply?: unknown }[];
  return rows.some(
    (row) =>
      sealedTokenContext(row.said) === LEGACY_TURN_CONTEXTS.said ||
      sealedTokenContext(row.reply) === LEGACY_TURN_CONTEXTS.reply,
  );
}

/**
 * A plain (unencrypted) file with content the encrypted store lacks sits next to it, e.g.
 * `memory.json` beside `memory.enc`. It may have been written by an older version after a
 * downgrade, or planted by anyone who can write to the folder, so it is not loaded and is
 * left untouched unless the user opts in.
 */
export class UnsealedFileRefusedError extends Error {
  readonly code = "UNSEALED_FILE_REFUSED" as const;
  readonly file: string;
  constructor(file: string, what: string, hint?: string) {
    super(
      `"${file}" is not encrypted and holds ${what} that the encrypted data does not have. It was written by an older version of Astra Navi or by someone changing the folder, so it was not loaded, and it was left untouched. To bring it in, start Astra Navi once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 (it is added as new, imported entries and never replaces existing ones), or move the file out of the folder.${hint ? ` ${hint}` : ""}`,
    );
    this.name = "UnsealedFileRefusedError";
    this.file = file;
  }
}

/** Unsealed rows turned up in a database whose rows had all been sealed. Nothing was changed. */
export class UnsealedRowsRefusedError extends Error {
  readonly code = "UNSEALED_ROWS_REFUSED" as const;
  readonly tables: string[];
  constructor(tables: readonly string[]) {
    super(
      `her.db contains rows that are not encrypted (${tables.join(", ")}), although every row had been encrypted before. They were written by an older version of Astra Navi or by someone changing the file, so they were not loaded, and nothing was changed. To keep them, start Astra Navi once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 and they will be encrypted.`,
    );
    this.name = "UnsealedRowsRefusedError";
    this.tables = [...tables];
  }
}

/**
 * @param unmarkedRowsAreHers Whether unsealed rows in a file without the sealed-rows note are
 *   hers (the plain her.db an older version left when her data was first sealed): otherwise
 *   they are refused too, and nothing is copied (see `sealStoreRowsInTransaction`).
 */
export function probeSqliteMigrationNeedSync(
  dbPath: string,
  layoutVersion: number,
  enc: EncryptedStore | null,
  unmarkedRowsAreHers = false,
): { foundVersion: number; needsSchemaUpgrade: boolean; needsSealMigration: boolean } {
  const probe = withSqliteProbeHandle(dbPath, (db) => {
    const foundVersion = Number(db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    const needsSchemaUpgrade = foundVersion > 0 && foundVersion < layoutVersion;
    let needsSealMigration = false;
    if (enc !== null) {
      // Refused rows get no copy (nothing is changed) unless explicitly accepted.
      needsSealMigration = sealingWouldChangeRows(
        db,
        acceptUnsealedRowsFromEnv(),
        unmarkedRowsAreHers,
      );
    }
    return { foundVersion, needsSchemaUpgrade, needsSealMigration };
  });

  if (!probe.ok && probe.symlinkRefused) {
    throw probe.error;
  }
  if (probe.empty) {
    return { foundVersion: 0, needsSchemaUpgrade: false, needsSealMigration: false };
  }
  if (!probe.ok) {
    return { foundVersion: 0, needsSchemaUpgrade: false, needsSealMigration: false };
  }
  return probe.value;
}

const PRE_MIGRATION_BACKUP_RE = /^pre-migration\.[^/\\]+\.enc$/;
const PLAINTEXT_DB_BACKUP_RE = /^her\.db\.pre-v\d+\.[^/\\]+\.bak$/;

/** The pre-migration backups in `dataDir`: whole copies of earlier data, made before a migration. */
export function listPreMigrationBackups(dataDir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(resolve(dataDir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (PRE_MIGRATION_BACKUP_RE.test(entry.name) || PLAINTEXT_DB_BACKUP_RE.test(entry.name)),
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Deletes the pre-migration backups in `dataDir`. They hold everything as it was before a
 * migration, so once something has been forgotten they would be the only place it survived.
 */
export async function purgePreMigrationBackups(dataDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of listPreMigrationBackups(dataDir)) {
    const full = join(resolve(dataDir), name);
    const st = await lstat(full).catch(() => null);
    if (!st || !st.isFile()) continue;
    await rm(full, { force: true });
    removed.push(name);
  }
  return removed;
}

export async function createEncryptedPreMigrationBackup(
  tag: string,
  sourcePath: string,
  enc: EncryptedStore,
): Promise<{ backupName: string; sourceBytes: Buffer }> {
  const sourceBytes = await readFileNoFollow(sourcePath);
  const backupName = `pre-migration.${tag}.${migrationTimestamp()}.enc`;
  await enc.writeEncrypted(backupName, sourceBytes);
  const verified = await enc.readEncrypted(backupName);
  if (!verified.equals(sourceBytes)) {
    throw new Error(`Pre-migration encrypted backup verification failed for "${backupName}".`);
  }
  return { backupName, sourceBytes };
}

export function createSqlitePreMigrationBackupSync(
  dbPath: string,
  foundVersion: number,
  enc: EncryptedStore | null,
): { backupPath: string } {
  const symErr = checkSqliteSymlinkError(dbPath);
  if (symErr) throw symErr;

  const walPath = `${dbPath}-wal`;
  let walSize = 0;
  try {
    const walSt = lstatSync(walPath);
    if (walSt.isSymbolicLink()) {
      throw new Error(`Refused symlink WAL file "${basename(walPath)}".`);
    }
    if (!walSt.isFile()) {
      throw new Error(`Refused non-regular WAL file "${basename(walPath)}".`);
    }
    walSize = walSt.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  let sourceBytes: Buffer;
  if (walSize > 0) {
    let bakDir: string | null = null;
    let tmpDb: DatabaseSync | null = null;
    try {
      bakDir = mkdtempSync(join(tmpdir(), "astra-db-bak-"));
      chmodSync(bakDir, 0o700);
      const tmpDbPath = join(bakDir, "her.db");
      const tmpWalPath = `${tmpDbPath}-wal`;
      copyFileSync(dbPath, tmpDbPath);
      copyFileSync(walPath, tmpWalPath);
      tmpDb = new DatabaseSync(tmpDbPath);
      tmpDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      tmpDb.close();
      tmpDb = null;
      sourceBytes = readFileSync(tmpDbPath);
    } finally {
      if (tmpDb) {
        try {
          tmpDb.close();
        } catch {
          // ignore close errors
        }
      }
      if (bakDir) {
        try {
          rmSync(bakDir, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  } else {
    sourceBytes = readFileNoFollowSync(dbPath);
  }

  const stamp = migrationTimestamp();
  if (enc !== null) {
    const backupName = `pre-migration.her-db.${stamp}.enc`;
    enc.writeEncryptedSync(backupName, sourceBytes);
    const verified = enc.readEncryptedSync(backupName);
    if (!verified.equals(sourceBytes)) {
      throw new Error(`Pre-migration encrypted backup verification failed for "${backupName}".`);
    }
    return { backupPath: join(enc.dataDir, backupName) };
  }

  const dir = dirname(dbPath);
  const backupName = `${basename(dbPath)}.pre-v${foundVersion}.${stamp}.bak`;
  const backupPath = join(dir, backupName);
  writeAtomicPrivateFileSync(dir, backupPath, sourceBytes);
  const expectedHash = createHash("sha256").update(sourceBytes).digest("hex");
  const actualHash = createHash("sha256").update(readFileNoFollowSync(backupPath)).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`Pre-migration backup SHA-256 verification failed for "${backupName}".`);
  }
  return { backupPath };
}

function verifyAllSealedRowsInStore(store: HerStore, enc: EncryptedStore): void {
  const unsealOrThrow = (val: string, ctx: string): void => {
    if (!enc.isSealedField(val)) {
      throw new Error(`Expected sealed field for "${ctx}" after migration.`);
    }
    enc.unsealField(val, ctx);
  };

  if (store.hasTable("turns")) {
    for (const row of store.all<{ id: number; said: string; reply: string }>("SELECT id, said, reply FROM turns")) {
      unsealOrThrow(row.said, turnFieldContext(row.id, "said"));
      unsealOrThrow(row.reply, turnFieldContext(row.id, "reply"));
    }
  }

  if (store.hasTable("memory_facts")) {
    for (const row of store.all<{
      id: string;
      subject: string;
      field: string;
      value: string;
      text: string;
      quarantine_reason: string | null;
    }>("SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts")) {
      unsealOrThrow(row.text, `fact:${row.id}:text`);
      if (row.subject) unsealOrThrow(row.subject, `fact:${row.id}:subject`);
      if (row.field) unsealOrThrow(row.field, `fact:${row.id}:field`);
      if (row.value) unsealOrThrow(row.value, `fact:${row.id}:value`);
      if (row.quarantine_reason) unsealOrThrow(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
    }
  }

  if (store.hasTable("memory_edges")) {
    for (const row of store.all<{
      id: string;
      source_entity: string;
      relation: string;
      target_entity: string;
      namespace: string;
    }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")) {
      unsealOrThrow(row.source_entity, `edge:${row.id}:source`);
      unsealOrThrow(row.relation, `edge:${row.id}:relation`);
      unsealOrThrow(row.target_entity, `edge:${row.id}:target`);
      if (row.namespace) unsealOrThrow(row.namespace, `edge:${row.id}:namespace`);
    }
  }

  if (store.hasTable("owner_rules")) {
    for (const row of store.all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")) {
      unsealOrThrow(row.text, `owner_rule:${row.id}:text`);
    }
  }

  if (store.hasTable("episodes")) {
    for (const row of store.all<{ id: number; summary: string }>("SELECT id, summary FROM episodes")) {
      unsealOrThrow(row.summary, `ep:${row.id}:summary`);
    }
  }

  if (store.hasTable("episode_contexts")) {
    for (const row of store.all<{
      episode_id: number;
      window_title: string;
      file_uri: string;
      calendar_event: string;
      participants_json: string;
      transcript_excerpt: string;
      url: string;
    }>(
      "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
    )) {
      if (row.window_title) unsealOrThrow(row.window_title, `ep:${row.episode_id}:window_title`);
      if (row.file_uri) unsealOrThrow(row.file_uri, `ep:${row.episode_id}:file_uri`);
      if (row.calendar_event) unsealOrThrow(row.calendar_event, `ep:${row.episode_id}:calendar_event`);
      if (row.participants_json) unsealOrThrow(row.participants_json, `ep:${row.episode_id}:participants`);
      if (row.transcript_excerpt) unsealOrThrow(row.transcript_excerpt, `ep:${row.episode_id}:transcript`);
      if (row.url) unsealOrThrow(row.url, `ep:${row.episode_id}:url`);
    }
  }

  if (store.hasTable("connector_items")) {
    for (const row of store.all<{
      id: string;
      source_uri: string;
      title: string;
      text: string;
      tags_json: string;
      metadata_json: string;
    }>("SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items")) {
      unsealOrThrow(row.source_uri, `conn:${row.id}:source_uri`);
      if (row.title) unsealOrThrow(row.title, `conn:${row.id}:title`);
      unsealOrThrow(row.text, `conn:${row.id}:text`);
      unsealOrThrow(row.tags_json, `conn:${row.id}:tags`);
      unsealOrThrow(row.metadata_json, `conn:${row.id}:metadata`);
    }
  }

  if (store.hasTable("screen_timeline")) {
    for (const row of store.all<{ id: number; app: string; title: string; url: string; path: string }>(
      "SELECT id, app, title, url, path FROM screen_timeline",
    )) {
      unsealOrThrow(row.app, `st:${row.id}:app`);
      if (row.title) unsealOrThrow(row.title, `st:${row.id}:title`);
      if (row.url) unsealOrThrow(row.url, `st:${row.id}:url`);
      if (row.path) unsealOrThrow(row.path, `st:${row.id}:path`);
    }
  }

  if (store.hasTable("actions")) {
    for (const row of store.all<{ id: number; detail: string }>("SELECT id, detail FROM actions")) {
      unsealOrThrow(row.detail, `action:${row.id}:detail`);
    }
  }
}

/**
 * Whether opening `db` with a key may have anything to decide about its rows: some are not
 * sealed, or it lacks the note that every row was. A look only, taken without the write lock:
 * what is then done is decided again under it (`sealStoreRowsInTransaction`).
 */
export function storeMayNeedSealing(db: DatabaseSync): boolean {
  return !hasSealedRowsMarker(db) || hasUnsealedDataInDatabase(db) || hasLegacyTurnContexts(db);
}

/**
 * Whether sealing would change rows of `db` (so a copy of it is kept first), as opposed to
 * refusing them or only noting that every row is sealed. A look only. `unmarkedRowsAreHers`
 * as for `sealStoreRowsInTransaction`.
 */
export function sealingWouldChangeRows(
  db: DatabaseSync,
  acceptUnsealedRows: boolean = acceptUnsealedRowsFromEnv(),
  unmarkedRowsAreHers = false,
): boolean {
  const plain = hasUnsealedDataInDatabase(db);
  if (!plain && !hasLegacyTurnContexts(db)) return false;
  if (acceptUnsealedRows) return true;
  if (hasSealedRowsMarker(db)) return false;
  return !plain || unmarkedRowsAreHers || !isPlainHerDb(db);
}

/**
 * Seals plaintext rows and binds turn ciphertexts to their rows, once. After that has been
 * recorded, rows found unsealed are refused (`UnsealedRowsRefusedError`) instead of being
 * sealed and trusted, unless `acceptUnsealedRows` (or ASTRA_NAVI_ACCEPT_UNSEALED_ROWS=1).
 * Takes the write lock to decide and to do it; vacuums afterwards when it sealed anything.
 */
export function migrateStorePlaintextToSealedSync(
  store: HerStore,
  db: DatabaseSync,
  enc: EncryptedStore,
  options: { acceptUnsealedRows?: boolean; unmarkedRowsAreHers?: boolean } = {},
): boolean {
  if (!storeMayNeedSealing(db)) return false;
  const { sealed } = store.together(() => sealStoreRowsInTransaction(store, db, enc, options));
  if (sealed) store.vacuum({ strict: true });
  return sealed;
}

/**
 * What `migrateStorePlaintextToSealedSync` does, within a transaction the caller holds: the
 * write lock, taken before anything is looked at. Whether every row was already sealed, and
 * which are not, is read here and not before: another program opening the same file may have
 * sealed it meanwhile, and a plain row that turns up after that must be refused, not sealed and
 * trusted. Everything is checked to open before the caller commits, so a failure undoes it
 * whole. `sealed` says whether rows were changed (the caller then vacuums, once committed);
 * `markerBefore`, whether every row had been sealed before.
 *
 * A file without that note whose rows are not sealed, and that is a plain her.db
 * (`isPlainHerDb`), is sealed only when `unmarkedRowsAreHers` (the one an older version left
 * when her data was first sealed, as it was then: `sealedSince.ts`). Any other (an older
 * plain her.db put in place of hers) is refused the same way, untouched, unless accepted.
 */
export function sealStoreRowsInTransaction(
  store: HerStore,
  db: DatabaseSync,
  enc: EncryptedStore,
  options: { acceptUnsealedRows?: boolean; unmarkedRowsAreHers?: boolean } = {},
): { sealed: boolean; markerBefore: boolean } {
  if (!db.isTransaction) {
    throw new Error("Sealing her.db rows needs the write lock: call it inside store.together.");
  }
  const markerPresent = hasSealedRowsMarker(db);
  const unsealedTables = listUnsealedTablesInDatabase(db);
  const legacyTurns = hasLegacyTurnContexts(db);
  const accepted = options.acceptUnsealedRows ?? acceptUnsealedRowsFromEnv();
  if (markerPresent && (unsealedTables.length > 0 || legacyTurns)) {
    if (!accepted) {
      throw new UnsealedRowsRefusedError([
        ...unsealedTables,
        ...(legacyTurns && !unsealedTables.includes("turns") ? ["turns"] : []),
      ]);
    }
  }
  if (
    !markerPresent &&
    unsealedTables.length > 0 &&
    !options.unmarkedRowsAreHers &&
    !accepted &&
    isPlainHerDb(db)
  ) {
    throw new UnsealedRowsRefusedError(unsealedTables);
  }
  if (unsealedTables.length === 0 && !legacyTurns) {
    if (!markerPresent && store.hasTable("brought_over")) {
      store.noteBroughtOver(SEALED_ROWS_MARKER);
    }
    return { sealed: false, markerBefore: markerPresent };
  }

  const decode = (val: string, ctx: string): string =>
    enc.isSealedField(val) ? enc.unsealField(val, ctx) : val;

  // A savepoint within the caller's transaction.
  store.together(() => {
    // 1. turns + turn_words
    if (store.hasTable("turns")) {
      const hasTurnWords = store.hasTable("turn_words");
      const turnWordsMap = new Map<number, string>();
      if (hasTurnWords) {
        for (const row of store.all<{ rowid: number; words: string }>("SELECT rowid, words FROM turn_words")) {
          turnWordsMap.set(row.rowid, row.words);
        }
      }
      for (const row of store.all<{ id: number; said: string; reply: string }>(
        "SELECT id, said, reply FROM turns",
      )) {
        const saidSealed = enc.isSealedField(row.said);
        const replySealed = enc.isSealedField(row.reply);
        const saidBound = saidSealed && !enc.isLegacyTurnField(row.said, "said");
        const replyBound = replySealed && !enc.isLegacyTurnField(row.reply, "reply");
        const plainSaid = saidSealed
          ? enc.unsealTurnFieldForMigration(row.said, row.id, "said")
          : row.said;
        const plainReply = replySealed
          ? enc.unsealTurnFieldForMigration(row.reply, row.id, "reply")
          : row.reply;
        if (!saidBound || !replyBound) {
          store.run(
            "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
            saidBound ? row.said : enc.sealField(plainSaid, turnFieldContext(row.id, "said")),
            replyBound ? row.reply : enc.sealField(plainReply, turnFieldContext(row.id, "reply")),
            row.id,
          );
        }
        if (hasTurnWords) {
          const existingFts = turnWordsMap.get(row.id);
          if (!saidSealed || !replySealed || isRowFtsUnblinded(existingFts)) {
            store.run("DELETE FROM turn_words WHERE rowid = ?", row.id);
            const blinded = tokenize(`${plainSaid} ${plainReply}`)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            if (blinded) {
              store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", row.id, blinded);
            }
          }
        }
      }
    }

    // 2. memory_facts + memory_words + memory_trigrams
    if (store.hasTable("memory_facts")) {
      const hasMemoryWords = store.hasTable("memory_words");
      const memWordsMap = new Map<string, string>();
      if (hasMemoryWords) {
        for (const row of store.all<{ id: string; words: string }>("SELECT id, words FROM memory_words")) {
          memWordsMap.set(row.id, row.words);
        }
      }
      /** Notes whose words are made again; empty: none are kept. */
      const wordsAgain = new Map<string, string>();
      for (const row of store.all<{
        id: string;
        subject: string;
        field: string;
        value: string;
        text: string;
        quarantine_reason: string | null;
        meta: string;
      }>("SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts")) {
        const textSealed = enc.isSealedField(row.text);
        const subjSealed = !row.subject || enc.isSealedField(row.subject);
        const fieldSealed = !row.field || enc.isSealedField(row.field);
        const valSealed = !row.value || enc.isSealedField(row.value);
        const qReasonSealed =
          row.quarantine_reason === null ||
          row.quarantine_reason === "" ||
          enc.isSealedField(row.quarantine_reason);

        const plainText = decode(row.text, `fact:${row.id}:text`);
        const plainSubj = row.subject ? decode(row.subject, `fact:${row.id}:subject`) : "";
        const plainField = row.field ? decode(row.field, `fact:${row.id}:field`) : "";
        const plainVal = row.value ? decode(row.value, `fact:${row.id}:value`) : "";
        const plainQReason =
          row.quarantine_reason && row.quarantine_reason !== ""
            ? decode(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
            : row.quarantine_reason;

        if (!textSealed || !subjSealed || !fieldSealed || !valSealed || !qReasonSealed) {
          store.run(
            "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
            plainSubj ? (subjSealed ? row.subject : enc.sealField(plainSubj, `fact:${row.id}:subject`)) : "",
            plainField ? (fieldSealed ? row.field : enc.sealField(plainField, `fact:${row.id}:field`)) : "",
            plainVal ? (valSealed ? row.value : enc.sealField(plainVal, `fact:${row.id}:value`)) : "",
            textSealed ? row.text : enc.sealField(plainText, `fact:${row.id}:text`),
            plainQReason
              ? qReasonSealed && row.quarantine_reason !== null
                ? row.quarantine_reason
                : enc.sealField(plainQReason, `fact:${row.id}:quarantine_reason`)
              : plainQReason,
            row.id,
          );
        }

        if (hasMemoryWords) {
          const existingFts = memWordsMap.get(row.id);
          if (
            !textSealed ||
            !subjSealed ||
            !fieldSealed ||
            !valSealed ||
            isRowFtsUnblinded(existingFts)
          ) {
            const active = factMetaIsActive(
              tryReadMetaDuringMigration(enc, "memory_facts", [row.id], row.meta),
            );
            const rawText = [plainText, plainSubj, plainField, plainVal].filter(Boolean).join(" ");
            const blinded = active
              ? tokenize(rawText)
                  .map((t) => enc.blindToken(t))
                  .filter(Boolean)
                  .join(" ")
              : "";
            wordsAgain.set(row.id, blinded);
          }
        }
      }
      store.deleteRowsOf("memory_words", "id", [...wordsAgain.keys()]);
      for (const [id, words] of wordsAgain) {
        if (words) store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", id, words);
      }
    }
    if (store.hasTable("memory_trigrams")) {
      store.run("DELETE FROM memory_trigrams");
    }

    // 3. memory_edges
    if (store.hasTable("memory_edges")) {
      for (const row of store.all<{
        id: string;
        source_entity: string;
        relation: string;
        target_entity: string;
        namespace: string;
      }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")) {
        const srcOk = enc.isSealedField(row.source_entity);
        const relOk = enc.isSealedField(row.relation);
        const tgtOk = enc.isSealedField(row.target_entity);
        const nsOk = !row.namespace || enc.isSealedField(row.namespace);
        if (!srcOk || !relOk || !tgtOk || !nsOk) {
          store.run(
            "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
            srcOk ? row.source_entity : enc.sealField(row.source_entity, `edge:${row.id}:source`),
            relOk ? row.relation : enc.sealField(row.relation, `edge:${row.id}:relation`),
            tgtOk ? row.target_entity : enc.sealField(row.target_entity, `edge:${row.id}:target`),
            row.namespace
              ? nsOk
                ? row.namespace
                : enc.sealField(row.namespace, `edge:${row.id}:namespace`)
              : "",
            row.id,
          );
        }
      }
    }

    // 4. owner_rules
    if (store.hasTable("owner_rules")) {
      for (const row of store.all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")) {
        if (!enc.isSealedField(row.text)) {
          store.run(
            "UPDATE owner_rules SET text = ? WHERE id = ?",
            enc.sealField(row.text, `owner_rule:${row.id}:text`),
            row.id,
          );
        }
      }
    }

    // 5. episode_contexts + episodes + episode_words
    const ctxPlainMap = new Map<
      number,
      {
        windowTitle: string;
        fileUri: string;
        calendarEvent: string;
        participants: string[];
        transcriptExcerpt: string;
        url: string;
        wasUnsealed: boolean;
      }
    >();
    if (store.hasTable("episode_contexts")) {
      for (const row of store.all<{
        episode_id: number;
        window_title: string;
        file_uri: string;
        calendar_event: string;
        participants_json: string;
        transcript_excerpt: string;
        url: string;
      }>(
        "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
      )) {
        const wtOk = !row.window_title || enc.isSealedField(row.window_title);
        const fuOk = !row.file_uri || enc.isSealedField(row.file_uri);
        const ceOk = !row.calendar_event || enc.isSealedField(row.calendar_event);
        const pjOk = !row.participants_json || enc.isSealedField(row.participants_json);
        const teOk = !row.transcript_excerpt || enc.isSealedField(row.transcript_excerpt);
        const urlOk = !row.url || enc.isSealedField(row.url);

        const windowTitle = row.window_title
          ? decode(row.window_title, `ep:${row.episode_id}:window_title`)
          : "";
        const fileUri = row.file_uri ? decode(row.file_uri, `ep:${row.episode_id}:file_uri`) : "";
        const calendarEvent = row.calendar_event
          ? decode(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
          : "";
        const participantsJson = row.participants_json
          ? decode(row.participants_json, `ep:${row.episode_id}:participants`)
          : "[]";
        const transcriptExcerpt = row.transcript_excerpt
          ? decode(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
          : "";
        const url = row.url ? decode(row.url, `ep:${row.episode_id}:url`) : "";

        const wasUnsealed = !wtOk || !fuOk || !ceOk || !pjOk || !teOk || !urlOk;
        if (wasUnsealed) {
          store.run(
            `UPDATE episode_contexts
             SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
                 transcript_excerpt = ?, url = ?
             WHERE episode_id = ?`,
            windowTitle
              ? wtOk
                ? row.window_title
                : enc.sealField(windowTitle, `ep:${row.episode_id}:window_title`)
              : "",
            fileUri
              ? fuOk
                ? row.file_uri
                : enc.sealField(fileUri, `ep:${row.episode_id}:file_uri`)
              : "",
            calendarEvent
              ? ceOk
                ? row.calendar_event
                : enc.sealField(calendarEvent, `ep:${row.episode_id}:calendar_event`)
              : "",
            pjOk
              ? row.participants_json
              : enc.sealField(participantsJson, `ep:${row.episode_id}:participants`),
            transcriptExcerpt
              ? teOk
                ? row.transcript_excerpt
                : enc.sealField(transcriptExcerpt, `ep:${row.episode_id}:transcript`)
              : "",
            url ? (urlOk ? row.url : enc.sealField(url, `ep:${row.episode_id}:url`)) : "",
            row.episode_id,
          );
        }
        ctxPlainMap.set(row.episode_id, {
          windowTitle,
          fileUri,
          calendarEvent,
          participants: parseStringArrayJson(participantsJson),
          transcriptExcerpt,
          url,
          wasUnsealed,
        });
      }
    }

    if (store.hasTable("episodes")) {
      const hasEpWords = store.hasTable("episode_words");
      const epWordsMap = new Map<number, string>();
      if (hasEpWords) {
        for (const row of store.all<{ episode_id: number; words: string }>(
          "SELECT episode_id, words FROM episode_words",
        )) {
          epWordsMap.set(row.episode_id, row.words);
        }
      }
      const wordsAgain = new Map<number, string>();
      for (const ep of store.all<{ id: number; meta: string; active_app: string; summary: string }>(
        "SELECT id, meta, active_app, summary FROM episodes",
      )) {
        const sumOk = enc.isSealedField(ep.summary);
        const plainSummary = sumOk ? enc.unsealField(ep.summary, `ep:${ep.id}:summary`) : ep.summary;
        if (!sumOk) {
          store.run(
            "UPDATE episodes SET summary = ? WHERE id = ?",
            enc.sealField(plainSummary, `ep:${ep.id}:summary`),
            ep.id,
          );
        }
        if (hasEpWords) {
          const ctx = ctxPlainMap.get(ep.id);
          const existingFts = epWordsMap.get(ep.id);
          if (!sumOk || ctx?.wasUnsealed || isRowFtsUnblinded(existingFts)) {
            const rawText = [
              plainSummary,
              enc.isSealedField(ep.active_app)
                ? enc.unsealField(ep.active_app, SEALED_CONTEXT.episodeApp(ep.id))
                : ep.active_app,
              weekdayToken(
                metaText(readMetaDuringMigration(enc, "episodes", [ep.id], ep.meta), "at") ?? "",
              ),
              ctx?.windowTitle ?? "",
              ctx?.fileUri ?? "",
              ctx?.calendarEvent ?? "",
              ...(ctx?.participants ?? []),
              ctx?.transcriptExcerpt ?? "",
              ctx?.url ?? "",
            ]
              .filter(Boolean)
              .join(" ");
            const blinded = tokenize(rawText)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            wordsAgain.set(ep.id, blinded);
          }
        }
      }
      store.deleteRowsOf("episode_words", "episode_id", [...wordsAgain.keys()]);
      for (const [id, words] of wordsAgain) {
        if (words) store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", id, words);
      }
    }

    // 6. connector_items + connector_words
    if (store.hasTable("connector_items")) {
      const hasConnWords = store.hasTable("connector_words");
      const connWordsMap = new Map<string, string>();
      if (hasConnWords) {
        for (const row of store.all<{ id: string; words: string }>(
          "SELECT id, words FROM connector_words",
        )) {
          connWordsMap.set(row.id, row.words);
        }
      }
      const wordsAgain = new Map<string, string>();
      for (const item of store.all<{
        id: string;
        source_uri: string;
        title: string;
        text: string;
        tags_json: string;
        metadata_json: string;
      }>("SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items")) {
        const uriOk = enc.isSealedField(item.source_uri);
        const titleOk = !item.title || enc.isSealedField(item.title);
        const textOk = enc.isSealedField(item.text);
        const tagsOk = enc.isSealedField(item.tags_json);
        const metaOk = enc.isSealedField(item.metadata_json);

        const plainUri = decode(item.source_uri, `conn:${item.id}:source_uri`);
        const plainTitle = item.title ? decode(item.title, `conn:${item.id}:title`) : "";
        const plainText = decode(item.text, `conn:${item.id}:text`);
        const plainTags = decode(item.tags_json, `conn:${item.id}:tags`);
        const plainMeta = decode(item.metadata_json, `conn:${item.id}:metadata`);

        if (!uriOk || !titleOk || !textOk || !tagsOk || !metaOk) {
          store.run(
            `UPDATE connector_items
             SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
             WHERE id = ?`,
            uriOk ? item.source_uri : enc.sealField(plainUri, `conn:${item.id}:source_uri`),
            plainTitle
              ? titleOk
                ? item.title
                : enc.sealField(plainTitle, `conn:${item.id}:title`)
              : "",
            textOk ? item.text : enc.sealField(plainText, `conn:${item.id}:text`),
            tagsOk ? item.tags_json : enc.sealField(plainTags, `conn:${item.id}:tags`),
            metaOk ? item.metadata_json : enc.sealField(plainMeta, `conn:${item.id}:metadata`),
            item.id,
          );
        }

        if (hasConnWords) {
          const existingFts = connWordsMap.get(item.id);
          if (!uriOk || !titleOk || !textOk || isRowFtsUnblinded(existingFts)) {
            const rawForIndex = `${plainTitle} ${plainText} ${plainUri}`;
            const blinded = tokenize(rawForIndex)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ");
            wordsAgain.set(item.id, blinded);
          }
        }
      }
      store.deleteRowsOf("connector_words", "id", [...wordsAgain.keys()]);
      for (const [id, words] of wordsAgain) {
        if (words) store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", id, words);
      }
    }

    // 7. screen_timeline
    if (store.hasTable("screen_timeline")) {
      for (const row of store.all<{ id: number; app: string; title: string; url: string; path: string }>(
        "SELECT id, app, title, url, path FROM screen_timeline",
      )) {
        const appOk = enc.isSealedField(row.app);
        const titleOk = !row.title || enc.isSealedField(row.title);
        const urlOk = !row.url || enc.isSealedField(row.url);
        const pathOk = !row.path || enc.isSealedField(row.path);
        if (!appOk || !titleOk || !urlOk || !pathOk) {
          store.run(
            "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
            appOk ? row.app : enc.sealField(row.app, `st:${row.id}:app`),
            row.title ? (titleOk ? row.title : enc.sealField(row.title, `st:${row.id}:title`)) : "",
            row.url ? (urlOk ? row.url : enc.sealField(row.url, `st:${row.id}:url`)) : "",
            row.path ? (pathOk ? row.path : enc.sealField(row.path, `st:${row.id}:path`)) : "",
            row.id,
          );
        }
      }
    }

    // 8. actions
    if (store.hasTable("actions")) {
      for (const row of store.all<{ id: number; detail: string }>("SELECT id, detail FROM actions")) {
        if (!enc.isSealedField(row.detail)) {
          store.run(
            "UPDATE actions SET detail = ? WHERE id = ?",
            enc.sealField(row.detail, `action:${row.id}:detail`),
            row.id,
          );
        }
      }
    }

    // 9. episode apps, action tools and outcomes, standing orders, games, vectors
    sealExtraColumnsSync(store, enc);

    if (store.hasTable("brought_over")) {
      store.noteBroughtOver(SEALED_ROWS_MARKER);
    }
    // What the rows were before is still in the file until a vacuum has run: owed from this
    // commit on, at every open until it finishes (`HerStore.vacuumOwed`).
    store.noteVacuumOwed();
  });

  // Before the caller commits: a migration that left anything unsealed, or sealed anything
  // that does not open again, is undone whole.
  if (hasUnsealedDataInDatabase(db)) {
    throw new Error("Plaintext-to-sealed SQLite migration left unsealed rows.");
  }
  verifyAllSealedRowsInStore(store, enc);
  verifyExtraColumnsSealed(store, enc);
  return { sealed: true, markerBefore: markerPresent };
}
