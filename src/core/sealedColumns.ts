import { createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EncryptedStore } from "./encryptedStore.ts";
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
 * What stays readable, and why:
 * - `episodes.kind`, `episodes.mode`, `actions.by`, `actions.asked`, `standing_orders.tell_when`:
 *   small fixed vocabularies, not anything the user typed or ran.
 * - every timestamp, sequence number and count: needed for ordering and pruning in SQL.
 * - `episode_thresholds.context_bucket` is a keyed digest (see `keyedDigest`), so lookups by
 *   bucket still work; the bucket's words come back from the sealed `episodes` rows.
 * - `cost_audit`: its task id, kind, provider, model, source kind and data kinds (fixed
 *   vocabularies and generated ids, filtered on in SQL), counts and costs. What she saw and
 *   whom it went to are sealed here; the digest of what she saw is keyed by `CostAuditLog`.
 */

const SEALED_PREFIX = "enc:v1:";

interface TextColumn {
  table: string;
  /** The column that names a row: the context of each sealed value is bound to it. */
  key: string;
  column: string;
  context(key: string | number): string;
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
} as const;

const TEXT_COLUMNS: readonly TextColumn[] = [
  { table: "episodes", key: "id", column: "active_app", context: SEALED_CONTEXT.episodeApp },
  {
    table: "episodes",
    key: "id",
    column: "context_bucket",
    context: SEALED_CONTEXT.episodeBucket,
  },
  {
    table: "episodes",
    key: "id",
    column: "action_key",
    context: SEALED_CONTEXT.episodeActionKey,
  },
  { table: "actions", key: "id", column: "tool", context: SEALED_CONTEXT.actionTool },
  { table: "actions", key: "id", column: "outcome", context: SEALED_CONTEXT.actionOutcome },
  ...(["title", "check_json", "value", "baseline"] as const).map((field): TextColumn => ({
    table: "standing_orders",
    key: "id",
    column: field,
    context: (id) => SEALED_CONTEXT.orderField(id, field),
  })),
  { table: "play_sessions", key: "id", column: "game", context: () => SEALED_CONTEXT.playGame },
  { table: "play_open", key: "singleton", column: "game", context: () => SEALED_CONTEXT.playGame },
  { table: "cost_audit", key: "seq", column: "seen_summary", context: SEALED_CONTEXT.costSeen },
  {
    table: "cost_audit",
    key: "seq",
    column: "disclosed_targets",
    context: SEALED_CONTEXT.costTargets,
  },
];

interface VectorColumn {
  table: string;
  keys: readonly string[];
  column: string;
}

const VECTOR_COLUMNS: readonly VectorColumn[] = [
  { table: "turns", keys: ["id"], column: "vector" },
  { table: "memory_vectors", keys: ["id", "kind"], column: "vector" },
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
/** The stores whose content key was made by this process, not found on disk. */
const madeHere = new WeakSet<EncryptedStore>();

/**
 * Whether `enc`'s content key was made by this process, rather than found on disk from an
 * earlier start. Only then can nothing keyed with it be older than this start: a record
 * chained with plain SHA-256 found now is an older version's, and keying it is a migration.
 * Found on disk, the install was keying already, and a plain chain was put there by someone.
 */
export function contentKeyIsNew(enc: EncryptedStore): boolean {
  contentKey(enc);
  return madeHere.has(enc);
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
    key = randomBytes(CONTENT_KEY_BYTES);
    enc.writeEncryptedSync(CONTENT_KEY_FILE, key);
    if (!enc.readEncryptedSync(CONTENT_KEY_FILE).equals(key)) {
      throw new Error(`Could not verify the newly written "${CONTENT_KEY_FILE}".`);
    }
    madeHere.add(enc);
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
 * Seals, in place, every plaintext value of the columns above. Cached note vectors with a
 * plain SHA-1 digest are dropped instead: they are worked out again from the notes, which
 * cannot be done for a digest without the text. Call inside a transaction.
 */
export function sealExtraColumnsSync(store: HerStore, enc: EncryptedStore): void {
  for (const spec of TEXT_COLUMNS) {
    if (!store.hasTable(spec.table) || !hasColumn(store, spec.table, spec.column)) continue;
    const rows = store.all<{ k: string | number; v: string | null }>(
      `SELECT ${spec.key} AS k, ${spec.column} AS v FROM ${spec.table}
       WHERE ${spec.column} IS NOT NULL AND ${spec.column} != '' AND ${spec.column} NOT LIKE '${SEALED_PREFIX}%'`,
    );
    for (const row of rows) {
      if (row.v === null) continue;
      store.run(
        `UPDATE ${spec.table} SET ${spec.column} = ? WHERE ${spec.key} = ?`,
        enc.sealField(row.v, spec.context(row.k)),
        row.k,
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

// ---------- key rotation ----------

export interface ExtraColumnsSnapshot {
  text: {
    table: string;
    key: string;
    column: string;
    keyValue: string | number;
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
    if (!store.hasTable(spec.table) || !hasColumn(store, spec.table, spec.column)) continue;
    const rows = store.all<{ k: string | number; v: string | null }>(
      `SELECT ${spec.key} AS k, ${spec.column} AS v FROM ${spec.table} WHERE ${spec.column} LIKE '${SEALED_PREFIX}%'`,
    );
    for (const row of rows) {
      if (row.v === null) continue;
      const context = spec.context(row.k);
      snapshot.text.push({
        table: spec.table,
        key: spec.key,
        column: spec.column,
        keyValue: row.k,
        plain: enc.unsealField(row.v, context),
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
      `UPDATE ${item.table} SET ${item.column} = ? WHERE ${item.key} = ?`,
      enc.sealField(item.plain, item.context),
      item.keyValue,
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
