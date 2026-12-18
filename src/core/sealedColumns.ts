import { createHmac, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedFieldRejectedError } from "./sealedFieldError.ts";
import type { HerStore } from "./store.ts";

/**
 * The her.db columns sealed beside the ones `EncryptedStore` has always sealed (turns,
 * notes, episode summaries and contexts, connector items, action details), and the keyed
 * digests that replace plain SHA-1/SHA-256 digests of what she keeps.
 *
 * Kept here, apart from `encryptedStore.ts`, so that its migration and key rotation only
 * need one call each into this file:
 * - `listUnsealedExtraTables` / `sealExtraColumnsSync`: plaintext rows left by an older
 *   version are sealed in place when the store is opened.
 * - `snapshotExtraColumns` / `applyExtraColumns`: `rotateKey()` reads them under the old
 *   key and seals them again under the new one.
 *
 * What stays readable in her.db, and nothing else (layout 6):
 * - the layout itself (table and column names), and how many rows each table has;
 * - whole-number row ids and sequence numbers, which say in what order rows were written;
 * - ids she makes at random (a note's, an edge's, a rule's, a standing order's);
 * - keyed digests (`hm1:` + HMAC-SHA256 under the sealed content key): chain links, a
 *   vector's freshness check, and the columns SQL looks a row up by (`LOOKUP_COLUMNS`);
 * - the blinded words of the search indexes (`bt_` + keyed HMAC of one word each);
 * - whether a value is there at all, and how long its sealed form is.
 *
 * Everything else a row says (when, what kind, by whom, how often, for whom) is kept in one
 * sealed JSON object per row, its `meta` column (`META_TABLES`): one envelope a row and not
 * one a column, which is a fraction of the time to open and of the room on disk. SQL can no
 * longer order or filter by those; the classes that own the tables order by row id and
 * filter after opening.
 */

const SEALED_PREFIX = "enc:v1:";

type RowKey = string | number;

interface TextColumn {
  table: string;
  /** The columns that name a row: the context of each sealed value is bound to them. */
  keys: readonly string[];
  column: string;
  context(keys: readonly RowKey[]): string;
}

/** Contexts each writer uses, so a sealed value cannot be moved to another row unnoticed. */
export const SEALED_CONTEXT = {
  episodeApp: (id: number | string): string => `ep:${id}:active_app`,
  episodeBucket: (id: number | string): string => `ep:${id}:context_bucket`,
  episodeActionKey: (id: number | string): string => `ep:${id}:action_key`,
  actionTool: (id: number | string): string => `action:${id}:tool`,
  actionOutcome: (id: number | string): string => `action:${id}:outcome`,
  orderField: (id: number | string, field: string): string => `order:${id}:${field}`,
  playGame: "play:game",
  costSeen: (seq: number | string): string => `cost:${seq}:seen_summary`,
  costTargets: (seq: number | string): string => `cost:${seq}:disclosed_targets`,
  connectorSetAside: (id: number | string): string => `connector_set_aside:${id}`,
  memoryOsPayload: (id: number | string): string => `mos:${id}:payload`,
  entityEdgePayload: (id: number | string): string => `eedge:${id}:payload`,
  synonymyEdgePayload: (id: number | string): string => `syn:${id}:payload`,
} as const;

/**
 * The tables with a `meta` column, and the columns that name a row in each. The context of a
 * row's sealed `meta` is made of those values, which are row ids, random ids or keyed digests:
 * a context is kept readable beside the ciphertext, so nothing else may go into it.
 */
export const META_TABLES: readonly { table: string; keys: readonly string[] }[] = [
  { table: "turns", keys: ["id"] },
  { table: "actions", keys: ["id"] },
  { table: "action_snapshots", keys: ["seq"] },
  { table: "play_sessions", keys: ["id"] },
  { table: "play_open", keys: ["singleton"] },
  { table: "standing_orders", keys: ["id"] },
  { table: "episodes", keys: ["id"] },
  { table: "episode_feedback", keys: ["id"] },
  { table: "episode_thresholds", keys: ["context_bucket"] },
  { table: "memory_facts", keys: ["id"] },
  { table: "memory_edges", keys: ["id"] },
  { table: "owner_rules", keys: ["id"] },
  { table: "connector_items", keys: ["id"] },
  { table: "screen_timeline", keys: ["id"] },
  { table: "sync_tombstones", keys: ["id", "namespace"] },
  { table: "sync_meta", keys: ["key"] },
  { table: "sync_applied", keys: ["namespace", "origin_node_id", "record_key"] },
  { table: "sync_peer_copies", keys: ["origin_node_id", "record_key"] },
  { table: "cost_audit", keys: ["seq"] },
  { table: "dreaming_journal", keys: ["id"] },
  { table: "dreaming_tombstones", keys: ["fingerprint"] },
  { table: "memory_os_notes", keys: ["id"] },
  { table: "entity_edges", keys: ["id"] },
  { table: "synonymy_edges", keys: ["id"] },
];

/** The context a row's `meta` is sealed under. */
export function metaContext(table: string, keys: readonly RowKey[]): string {
  return `meta:${table}:${keys.join("|")}`;
}

/**
 * The columns SQL finds rows by. With an `EncryptedStore` each holds the keyed digest of its
 * value (`lookupKey`), never the value: a device id, a connector's kind, the id of a turn,
 * the app and hour a threshold is for. The value itself, where it is needed back, is in the
 * row's sealed `meta`.
 */
export const LOOKUP_COLUMNS: readonly { table: string; column: string; purpose: string }[] = [
  { table: "episodes", column: "source_turn_id", purpose: "episode-turn" },
  { table: "episode_thresholds", column: "context_bucket", purpose: "episode-bucket" },
  { table: "connector_items", column: "source_kind", purpose: "connector-kind" },
  { table: "connector_items_set_aside", column: "source_kind", purpose: "connector-kind" },
  { table: "sync_tombstones", column: "id", purpose: "sync-key" },
  { table: "sync_tombstones", column: "origin_node_id", purpose: "sync-node" },
  { table: "sync_meta", column: "key", purpose: "sync-meta" },
  { table: "sync_applied", column: "origin_node_id", purpose: "sync-node" },
  { table: "sync_applied", column: "record_key", purpose: "sync-key" },
  { table: "sync_peer_copies", column: "origin_node_id", purpose: "sync-node" },
  { table: "sync_peer_copies", column: "record_key", purpose: "sync-key" },
  { table: "dreaming_tombstones", column: "fingerprint", purpose: "dreaming-tombstone" },
  { table: "memory_os_notes", column: "id", purpose: "mos-note-id" },
  { table: "entity_edges", column: "source_hash", purpose: "entity-edge-src" },
  { table: "entity_edges", column: "target_hash", purpose: "entity-edge-dst" },
  { table: "entity_edges", column: "fact_id", purpose: "entity-edge-fact" },
  { table: "synonymy_edges", column: "node_a_hash", purpose: "syn-node" },
  { table: "synonymy_edges", column: "node_b_hash", purpose: "syn-node" },
];

function single(
  table: string,
  column: string,
  context: (id: RowKey) => string,
  key = "id",
): TextColumn {
  return { table, keys: [key], column, context: ([id]) => context(id ?? "") };
}

const TEXT_COLUMNS: readonly TextColumn[] = [
  single("episodes", "active_app", SEALED_CONTEXT.episodeApp),
  single("episodes", "context_bucket", SEALED_CONTEXT.episodeBucket),
  single("episodes", "action_key", SEALED_CONTEXT.episodeActionKey),
  single("actions", "tool", SEALED_CONTEXT.actionTool),
  single("actions", "outcome", SEALED_CONTEXT.actionOutcome),
  ...(["title", "check_json", "value", "baseline"] as const).map((field) =>
    single("standing_orders", field, (id) => SEALED_CONTEXT.orderField(id, field)),
  ),
  single("play_sessions", "game", () => SEALED_CONTEXT.playGame),
  single("play_open", "game", () => SEALED_CONTEXT.playGame, "singleton"),
  single("cost_audit", "seen_summary", SEALED_CONTEXT.costSeen, "seq"),
  single("cost_audit", "disclosed_targets", SEALED_CONTEXT.costTargets, "seq"),
  // A connector item that did not open when its id was changed, kept whole in one sealed value.
  single("connector_items_set_aside", "row", SEALED_CONTEXT.connectorSetAside),
  single("memory_os_notes", "payload", SEALED_CONTEXT.memoryOsPayload),
  single("entity_edges", "payload", SEALED_CONTEXT.entityEdgePayload),
  single("synonymy_edges", "payload", SEALED_CONTEXT.synonymyEdgePayload),
  ...META_TABLES.map(({ table, keys }): TextColumn => ({
    table,
    keys,
    column: "meta",
    context: (values) => metaContext(table, values),
  })),
];

interface VectorColumn {
  table: string;
  keys: readonly string[];
  column: string;
}

const VECTOR_COLUMNS: readonly VectorColumn[] = [
  { table: "turns", keys: ["id"], column: "vector" },
  { table: "memory_vectors", keys: ["id", "kind"], column: "vector" },
  { table: "memory_os_notes", keys: ["id"], column: "vector" },
];

const VECTOR_PREFIX = Buffer.from("anv1:", "utf8");
const VECTOR_CONTEXT = "vector";

/** SQL that picks rows whose vector BLOB is not sealed, without reading every BLOB into JS. */
function unsealedVectorWhere(column: string): string {
  return `${column} IS NOT NULL AND substr(${column}, 1, ${VECTOR_PREFIX.length}) != X'${VECTOR_PREFIX.toString("hex")}'`;
}

/** True for a BLOB written by `sealVectorBytes`. */
export function isSealedVector(blob: unknown): boolean {
  return (
    blob instanceof Uint8Array &&
    blob.byteLength > VECTOR_PREFIX.length &&
    Buffer.from(blob.buffer, blob.byteOffset, VECTOR_PREFIX.length).equals(VECTOR_PREFIX)
  );
}

/** Seals the raw bytes of an embedding: what a vector says about its text is not left readable. */
export function sealVectorBytes(enc: EncryptedStore, bytes: Uint8Array): Uint8Array {
  const envelope = enc.seal(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    VECTOR_CONTEXT,
  );
  return Buffer.concat([VECTOR_PREFIX, Buffer.from(JSON.stringify(envelope), "utf8")]);
}

/** The raw bytes of a sealed embedding, or null when it cannot be opened with this key. */
export function openVectorBytes(enc: EncryptedStore, blob: Uint8Array): Buffer | null {
  if (!isSealedVector(blob)) return null;
  try {
    const json = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
      .subarray(VECTOR_PREFIX.length)
      .toString("utf8");
    return enc.unseal(json, VECTOR_CONTEXT);
  } catch {
    return null;
  }
}

// ---------- keyed digests ----------

/**
 * The key of every keyed digest: 32 random bytes kept sealed in this file. It is not
 * derived from the master key on purpose: `rotateKey()` re-seals the file like any other
 * `.enc` file, so the key itself (and with it the action log's hash chain) survives a key
 * rotation, a profile backup and restore, and a key recovery unchanged.
 */
export const CONTENT_KEY_FILE = "content-key.enc";
export const KEYED_DIGEST_PREFIX = "hm1:";
const CONTENT_KEY_BYTES = 32;
const contentKeys = new WeakMap<EncryptedStore, Buffer>();

/**
 * The upgrade of an older version's plain digests to keyed ones: each part notes itself in
 * her.db's `brought_over` once done (whatever it found), and from then on keys nothing again.
 */
export const ACTIONS_KEYED_MARKER = "actions:keyed";
export const COST_AUDIT_KEYED_MARKER = "cost-audit:keyed";
const KEYED_UPGRADE_MARKERS: readonly string[] = [ACTIONS_KEYED_MARKER, COST_AUDIT_KEYED_MARKER];

/**
 * Sealed beside `content-key.enc`, written just before the key is first made and removed once
 * every part of the upgrade is noted done in her.db (`finishKeyedUpgrade`). While it is there,
 * nothing was keyed before the key was made, so a record chained with plain SHA-256 that has
 * no marker is an older version's, and keying it is a migration. Once it is gone, the install
 * was keying already, and such a record was put there by someone: it is never re-signed.
 *
 * It is a file and not a fact about this process because the key is made by whichever of her
 * programs needs it first (the app, the background service, the CLI, a start cut short), not
 * necessarily the one that then reaches her records: another can find the key there while
 * the upgrade it belongs to has not been done yet. Its content says nothing: `{"v":1}`.
 */
export const CONTENT_KEY_UPGRADE_FILE = "content-key-upgrade.enc";
const CONTENT_KEY_UPGRADE_NOTE = JSON.stringify({ v: 1 });

/**
 * Whether a record chained with plain SHA-256 found now, without its marker, may be keyed as an
 * older version's (`CONTENT_KEY_UPGRADE_FILE`). Makes the content key first when there is none
 * yet (and with it the note). Throws when the note is there and does not open: nothing is
 * then keyed, deleted, or taken for planted.
 */
export function plainDigestsMayBeKeyed(enc: EncryptedStore): boolean {
  contentKey(enc);
  try {
    return (
      enc.readEncryptedSync(CONTENT_KEY_UPGRADE_FILE).toString("utf8") === CONTENT_KEY_UPGRADE_NOTE
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Removes `CONTENT_KEY_UPGRADE_FILE` once every part of the upgrade is noted done in `store`.
 * Call after a part notes itself; a note left by a program that wrote it late (after another
 * finished) goes the same way at the next start.
 */
export function finishKeyedUpgrade(store: HerStore, enc: EncryptedStore): void {
  if (!KEYED_UPGRADE_MARKERS.every((marker) => store.wasBroughtOver(marker))) return;
  try {
    rmSync(join(enc.dataDir, CONTENT_KEY_UPGRADE_FILE), { force: true });
  } catch (error) {
    // The upgrade is done and noted: the markers, looked at first, hold from now on, so a note
    // that cannot be removed now changes nothing until the next start removes it. Said by its
    // code alone, since a file system error's message holds the path.
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    console.warn(
      `[keys] the note of a finished upgrade to keyed digests could not be removed (${code}); the next start tries again.`,
    );
  }
}

function contentKey(enc: EncryptedStore): Buffer {
  const cached = contentKeys.get(enc);
  if (cached) return cached;
  let key: Buffer | null = null;
  try {
    key = enc.readEncryptedSync(CONTENT_KEY_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (key === null) {
    // The note first: no key is ever on disk without it while the upgrade may be owed.
    enc.writeEncryptedSync(CONTENT_KEY_UPGRADE_FILE, CONTENT_KEY_UPGRADE_NOTE);
    // Made only if no other program of hers made it first; either way she goes on with the
    // one on disk, so every digest keyed by any of her programs is keyed by the same key.
    const fresh = randomBytes(CONTENT_KEY_BYTES);
    const made = enc.createEncryptedSync(CONTENT_KEY_FILE, fresh);
    key = enc.readEncryptedSync(CONTENT_KEY_FILE);
    if (made && !key.equals(fresh)) {
      throw new Error(`Could not verify the newly written "${CONTENT_KEY_FILE}".`);
    }
  }
  if (key.length !== CONTENT_KEY_BYTES) {
    throw new Error(`"${CONTENT_KEY_FILE}" does not hold a ${CONTENT_KEY_BYTES}-byte key.`);
  }
  contentKeys.set(enc, key);
  return key;
}

/**
 * HMAC-SHA256 of `text` under this install's sealed content key, for the places that
 * need the same text to give the same value (a cache's freshness check, a hash chain, an
 * index): unlike a plain SHA-1/SHA-256, it cannot be used to confirm a guess without the key.
 */
export function keyedDigest(enc: EncryptedStore, purpose: string, text: string): string {
  const mac = createHmac("sha256", contentKey(enc));
  mac.update(purpose, "utf8");
  mac.update("\u0000", "utf8");
  mac.update(text, "utf8");
  return `${KEYED_DIGEST_PREFIX}${mac.digest("hex")}`;
}

export function isKeyedDigest(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(KEYED_DIGEST_PREFIX);
}

/**
 * What a lookup column (`LOOKUP_COLUMNS`) holds for `value`: its keyed digest when there is a
 * store, the value itself otherwise. Equal values give equal keys, so `WHERE column = ?` and
 * a primary key still work, and the file does not say what the value was.
 */
export function lookupKey(enc: EncryptedStore | null, purpose: string, value: string): string {
  return enc ? keyedDigest(enc, purpose, value) : value;
}

// ---------- reading and writing ----------

/** A column's text as written: sealed when there is a store, as it is otherwise. */
export function sealText(enc: EncryptedStore | null, value: string, context: string): string {
  return enc ? enc.sealField(value, context) : value;
}

/** Whether `text` is JSON that `schema` accepts: a legacy file that may be dropped once imported. */
export function isWellFormedJson(
  text: string,
  schema: { safeParse(value: unknown): { success: boolean } },
): boolean {
  try {
    return schema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

/**
 * A column's text as read back. With a store it must be sealed for this row (or empty): a
 * plaintext or foreign value is refused, as `EncryptedStore.openSealedField` does for the rest.
 */
export function openText(enc: EncryptedStore | null, value: string, context: string): string {
  return enc ? enc.openSealedField(value, context) : value;
}

/** What a row's `meta` holds once opened. Read it with `metaText`, `metaNumber`, `metaFlag`. */
export type RowMeta = Readonly<Record<string, unknown>>;

/** A row's `meta` as written: one JSON object, sealed for that row when there is a store. */
export function sealMeta(
  enc: EncryptedStore | null,
  table: string,
  keys: readonly RowKey[],
  meta: Record<string, unknown>,
): string {
  return sealText(enc, JSON.stringify(meta), metaContext(table, keys));
}

function parseMeta(text: string): RowMeta {
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as RowMeta)
    : {};
}

/**
 * A row's `meta` as read back. With a store it must be sealed for exactly this row: a
 * plaintext or foreign value is refused (`SealedFieldRejectedError`), not trusted.
 */
export function openMeta(
  enc: EncryptedStore | null,
  table: string,
  keys: readonly RowKey[],
  text: string | null | undefined,
): RowMeta {
  if (!text) return {};
  return parseMeta(openText(enc, text, metaContext(table, keys)));
}

/**
 * A row's `meta` wherever it stands during a migration: sealed for this row already, or
 * still the plain JSON an older layout was brought forward to.
 */
export function readMetaDuringMigration(
  enc: EncryptedStore,
  table: string,
  keys: readonly RowKey[],
  text: string | null | undefined,
): RowMeta {
  return tryReadMetaDuringMigration(enc, table, keys, text) ?? {};
}

/** The same, but null when the row has a `meta` that cannot be read (damaged, or not its own). */
export function tryReadMetaDuringMigration(
  enc: EncryptedStore,
  table: string,
  keys: readonly RowKey[],
  text: string | null | undefined,
): RowMeta | null {
  if (!text) return {};
  try {
    return parseMeta(
      enc.isSealedField(text) ? enc.unsealField(text, metaContext(table, keys)) : text,
    );
  } catch {
    return null;
  }
}

/**
 * A row's `meta` where a missing one must not pass for "nothing to say": whether a note or
 * an episode still stands is kept there, so with a store a row whose `meta` was emptied is
 * refused like any other value that is not sealed for its row.
 */
export function openRequiredMeta(
  enc: EncryptedStore | null,
  table: string,
  keys: readonly RowKey[],
  text: string | null | undefined,
): RowMeta {
  if (enc && !text) throw new SealedFieldRejectedError(metaContext(table, keys), "plaintext");
  return openMeta(enc, table, keys, text);
}

/** A string kept in a row's `meta`, or null when it is not there. */
export function metaText(meta: RowMeta, name: string): string | null {
  const value = meta[name];
  return typeof value === "string" ? value : null;
}

/** A number kept in a row's `meta`, or null when it is not there. */
export function metaNumber(meta: RowMeta, name: string): number | null {
  const value = meta[name];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A yes/no kept in a row's `meta` (written as 1/0 or true/false). */
export function metaFlag(meta: RowMeta, name: string): boolean {
  const value = meta[name];
  return value === true || value === 1;
}

// ---------- migration of rows written by an older version ----------

function tableColumns(db: DatabaseSync | HerStore, table: string): Set<string> {
  const rows =
    "prepare" in db
      ? (db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[])
      : db.all<{ name?: unknown }>(`PRAGMA table_info(${table})`);
  return new Set(rows.map((row) => (typeof row.name === "string" ? row.name : "")));
}

function hasColumn(db: DatabaseSync | HerStore, table: string, column: string): boolean {
  return tableColumns(db, table).has(column);
}

function hasColumns(
  db: DatabaseSync | HerStore,
  table: string,
  columns: readonly string[],
): boolean {
  const found = tableColumns(db, table);
  return columns.every((column) => found.has(column));
}

/** True when any of these columns still holds plaintext, a raw vector, or a plain digest. */
export function listUnsealedExtraTables(db: DatabaseSync): string[] {
  const found = new Set<string>();
  for (const spec of TEXT_COLUMNS) {
    if (found.has(spec.table) || !hasColumn(db, spec.table, spec.column)) continue;
    const hit = db
      .prepare(
        `SELECT 1 AS hit FROM ${spec.table}
         WHERE ${spec.column} IS NOT NULL AND ${spec.column} != '' AND ${spec.column} NOT LIKE '${SEALED_PREFIX}%'
         LIMIT 1`,
      )
      .get();
    if (hit !== undefined) found.add(spec.table);
  }
  for (const spec of LOOKUP_COLUMNS) {
    if (found.has(spec.table) || !hasColumn(db, spec.table, spec.column)) continue;
    const hit = db
      .prepare(
        `SELECT 1 AS hit FROM ${spec.table}
         WHERE ${spec.column} IS NOT NULL AND ${spec.column} != '' AND ${spec.column} NOT LIKE '${KEYED_DIGEST_PREFIX}%'
         LIMIT 1`,
      )
      .get();
    if (hit !== undefined) found.add(spec.table);
  }
  for (const spec of VECTOR_COLUMNS) {
    if (found.has(spec.table) || !hasColumn(db, spec.table, spec.column)) continue;
    const hit = db
      .prepare(
        `SELECT 1 AS hit FROM ${spec.table} WHERE ${unsealedVectorWhere(spec.column)} LIMIT 1`,
      )
      .get();
    if (hit !== undefined) found.add(spec.table);
  }
  if (!found.has("memory_vectors") && hasColumn(db, "memory_vectors", "hash")) {
    const plainDigest = db
      .prepare(
        `SELECT 1 AS hit FROM memory_vectors WHERE hash NOT LIKE '${KEYED_DIGEST_PREFIX}%' LIMIT 1`,
      )
      .get();
    if (plainDigest !== undefined) found.add("memory_vectors");
  }
  return [...found];
}

/**
 * Replaces, in place, every lookup column's plain value by its keyed digest. Done before
 * anything is sealed, since a row's `meta` is sealed under the row's (digested) key. A row
 * whose digest is already taken is a second copy of that row, and is dropped.
 */
function keyLookupColumnsSync(store: HerStore, enc: EncryptedStore): void {
  for (const spec of LOOKUP_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumn(store, spec.table, spec.column)) continue;
    const plainWhere = `${spec.column} IS NOT NULL AND ${spec.column} != '' AND ${spec.column} NOT LIKE '${KEYED_DIGEST_PREFIX}%'`;
    const rows = store.all<{ r: number; v: string }>(
      `SELECT rowid AS r, ${spec.column} AS v FROM ${spec.table} WHERE ${plainWhere}`,
    );
    for (const row of rows) {
      store.run(
        `UPDATE OR IGNORE ${spec.table} SET ${spec.column} = ? WHERE rowid = ?`,
        keyedDigest(enc, spec.purpose, row.v),
        row.r,
      );
    }
    if (rows.length > 0) store.run(`DELETE FROM ${spec.table} WHERE ${plainWhere}`);
  }
}

/**
 * Seals, in place, every plaintext value of the columns above. Cached note vectors with a
 * plain SHA-1 digest are dropped instead: they are worked out again from the notes, which
 * cannot be done for a digest without the text. Call inside a transaction.
 */
export function sealExtraColumnsSync(store: HerStore, enc: EncryptedStore): void {
  keyLookupColumnsSync(store, enc);
  for (const spec of TEXT_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumns(store, spec.table, [spec.column, ...spec.keys]))
      continue;
    const rows = store.all<Record<string, RowKey | null>>(
      `SELECT rowid AS _r, ${spec.keys.join(", ")}, ${spec.column} AS _v FROM ${spec.table}
       WHERE ${spec.column} IS NOT NULL AND ${spec.column} != '' AND ${spec.column} NOT LIKE '${SEALED_PREFIX}%'`,
    );
    for (const row of rows) {
      const value = row["_v"];
      if (typeof value !== "string") continue;
      store.run(
        `UPDATE ${spec.table} SET ${spec.column} = ? WHERE rowid = ?`,
        enc.sealField(value, spec.context(spec.keys.map((k) => row[k] ?? ""))),
        row["_r"] ?? 0,
      );
    }
  }
  if (store.hasTable("memory_vectors")) {
    store.run(`DELETE FROM memory_vectors WHERE hash NOT LIKE '${KEYED_DIGEST_PREFIX}%'`);
  }
  for (const spec of VECTOR_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumn(store, spec.table, spec.column)) continue;
    const keyList = spec.keys.join(", ");
    const rows = store.all<Record<string, unknown>>(
      `SELECT ${keyList}, ${spec.column} AS v FROM ${spec.table} WHERE ${unsealedVectorWhere(spec.column)}`,
    );
    for (const row of rows) {
      const blob = row["v"];
      if (!(blob instanceof Uint8Array) || isSealedVector(blob)) continue;
      store.run(
        `UPDATE ${spec.table} SET ${spec.column} = ? WHERE ${spec.keys.map((k) => `${k} = ?`).join(" AND ")}`,
        sealVectorBytes(enc, blob),
        ...spec.keys.map((k) => row[k] as string | number),
      );
    }
  }
}

/**
 * Opens every sealed value of the columns above with `enc`'s key, and throws on the first
 * that does not open for its own row. Used after a migration, before the old pages are let go.
 */
export function verifyExtraColumnsSealed(store: HerStore, enc: EncryptedStore): void {
  for (const spec of TEXT_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumns(store, spec.table, [spec.column, ...spec.keys]))
      continue;
    const rows = store.all<Record<string, RowKey | null>>(
      `SELECT ${spec.keys.join(", ")}, ${spec.column} AS _v FROM ${spec.table}
       WHERE ${spec.column} IS NOT NULL AND ${spec.column} != ''`,
    );
    for (const row of rows) {
      const value = row["_v"];
      const context = spec.context(spec.keys.map((k) => row[k] ?? ""));
      if (typeof value !== "string" || !enc.isSealedField(value)) {
        throw new Error(`Expected sealed field for "${context}" after migration.`);
      }
      enc.unsealField(value, context);
    }
  }
}

// ---------- key rotation ----------

export interface ExtraColumnsSnapshot {
  text: {
    table: string;
    keys: readonly string[];
    column: string;
    keyValues: RowKey[];
    plain: string;
    context: string;
  }[];
  vectors: {
    table: string;
    keys: readonly string[];
    keyValues: (string | number)[];
    column: string;
    plain: Buffer;
  }[];
}

/** Opens every sealed value of the columns above with the current key. */
export function snapshotExtraColumns(store: HerStore, enc: EncryptedStore): ExtraColumnsSnapshot {
  const snapshot: ExtraColumnsSnapshot = { text: [], vectors: [] };
  for (const spec of TEXT_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumns(store, spec.table, [spec.column, ...spec.keys]))
      continue;
    const rows = store.all<Record<string, RowKey | null>>(
      `SELECT ${spec.keys.join(", ")}, ${spec.column} AS _v FROM ${spec.table} WHERE ${spec.column} LIKE '${SEALED_PREFIX}%'`,
    );
    for (const row of rows) {
      const value = row["_v"];
      if (typeof value !== "string") continue;
      const keyValues = spec.keys.map((k) => row[k] ?? "");
      const context = spec.context(keyValues);
      snapshot.text.push({
        table: spec.table,
        keys: spec.keys,
        column: spec.column,
        keyValues,
        plain: enc.unsealField(value, context),
        context,
      });
    }
  }
  for (const spec of VECTOR_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumn(store, spec.table, spec.column)) continue;
    const rows = store.all<Record<string, unknown>>(
      `SELECT ${spec.keys.join(", ")}, ${spec.column} AS v FROM ${spec.table} WHERE ${spec.column} IS NOT NULL`,
    );
    for (const row of rows) {
      const blob = row["v"];
      if (!(blob instanceof Uint8Array) || !isSealedVector(blob)) continue;
      const plain = openVectorBytes(enc, blob);
      if (!plain) continue;
      snapshot.vectors.push({
        table: spec.table,
        keys: spec.keys,
        keyValues: spec.keys.map((k) => row[k] as string | number),
        column: spec.column,
        plain,
      });
    }
  }
  return snapshot;
}

/** Seals the snapshot again with the store's current key. Call inside a transaction. */
export function applyExtraColumns(
  store: HerStore,
  enc: EncryptedStore,
  snapshot: ExtraColumnsSnapshot,
): void {
  for (const item of snapshot.text) {
    store.run(
      `UPDATE ${item.table} SET ${item.column} = ? WHERE ${item.keys.map((k) => `${k} = ?`).join(" AND ")}`,
      enc.sealField(item.plain, item.context),
      ...item.keyValues,
    );
  }
  for (const item of snapshot.vectors) {
    store.run(
      `UPDATE ${item.table} SET ${item.column} = ? WHERE ${item.keys.map((k) => `${k} = ?`).join(" AND ")}`,
      sealVectorBytes(enc, item.plain),
      ...item.keyValues,
    );
  }
}
