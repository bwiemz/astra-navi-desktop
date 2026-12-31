import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { detectExistingCiphertextSync } from "./cryptoPrimitives.ts";
import { noteDatabaseOpenHere } from "./databasesOpenHere.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { EncryptedStore } from "./encryptedStore.ts";
import { isSealedVector, openVectorBytes, sealVectorBytes } from "./sealedColumns.ts";
import { noteBroughtIn, plainFileIsHers } from "./sealedSince.ts";
import { resolveDefaultEncryptedStoreOptions } from "./secrets.ts";
import {
  createSqlitePreMigrationBackupSync,
  migrateStorePlaintextToSealedSync,
  probeSqliteMigrationNeedSync,
  registerHerStoreOpener,
  sealingWouldChangeRows,
  sealStoreRowsInTransaction,
  storeMayNeedSealing,
} from "./storeMigration.ts";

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
  // 6: nothing a row says is left readable. Every column that held a time, a kind, a name, a
  // count or a device id is folded into one JSON object per row, `meta`, which is sealed when
  // there is an EncryptedStore (see sealedColumns.ts), and the column is dropped. The indexes
  // on those columns go with them: SQL orders by row id, and filters by keyed digest where it
  // must find a row (`source_turn_id`, `source_kind`, the sync tables' keys). The tables an
  // older version made outside these steps are made here first, in their old shape, so that
  // the same statements bring an old database and a new one to the same layout.
  `
  DROP INDEX IF EXISTS idx_turns_at;
  ALTER TABLE turns ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE turns SET meta = json_object('at', at, 'outside', outside);
  ALTER TABLE turns DROP COLUMN at;
  ALTER TABLE turns DROP COLUMN outside;

  DROP INDEX IF EXISTS idx_actions_at;
  DROP INDEX IF EXISTS idx_actions_tool;
  ALTER TABLE actions ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE actions SET meta = json_object('at', at, 'asked', asked, 'by', by);
  ALTER TABLE actions DROP COLUMN at;
  ALTER TABLE actions DROP COLUMN asked;
  ALTER TABLE actions DROP COLUMN by;

  CREATE TABLE IF NOT EXISTS action_snapshots (
    seq INTEGER PRIMARY KEY,
    snapshot_id TEXT,
    dry_run INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE action_snapshots ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE action_snapshots SET meta = json_object('snapshotId', snapshot_id, 'dryRun', dry_run);
  ALTER TABLE action_snapshots DROP COLUMN snapshot_id;
  ALTER TABLE action_snapshots DROP COLUMN dry_run;

  ALTER TABLE brought_over DROP COLUMN at;

  DROP INDEX IF EXISTS idx_play_sessions_ended;
  ALTER TABLE play_sessions ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE play_sessions SET meta = json_object('startedAt', started_at, 'endedAt', ended_at);
  ALTER TABLE play_sessions DROP COLUMN started_at;
  ALTER TABLE play_sessions DROP COLUMN ended_at;
  ALTER TABLE play_open ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE play_open SET meta = json_object('startedAt', started_at, 'lastSeenAt', last_seen_at);
  ALTER TABLE play_open DROP COLUMN started_at;
  ALTER TABLE play_open DROP COLUMN last_seen_at;

  ALTER TABLE standing_orders ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE standing_orders SET meta = json_object(
    'tellWhen', tell_when, 'everyMinutes', every_minutes, 'repeat', repeat,
    'createdAt', created_at, 'expiresAt', expires_at, 'held', held,
    'lastCheckedAt', last_checked_at);
  ALTER TABLE standing_orders DROP COLUMN tell_when;
  ALTER TABLE standing_orders DROP COLUMN every_minutes;
  ALTER TABLE standing_orders DROP COLUMN repeat;
  ALTER TABLE standing_orders DROP COLUMN created_at;
  ALTER TABLE standing_orders DROP COLUMN expires_at;
  ALTER TABLE standing_orders DROP COLUMN held;
  ALTER TABLE standing_orders DROP COLUMN last_checked_at;

  DROP INDEX IF EXISTS idx_episodes_bucket_at;
  ALTER TABLE episodes ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE episodes SET meta = json_object(
    'at', at, 'kind', kind, 'mode', mode, 'sourceTurnId', source_turn_id,
    'provenanceClass', provenance_class, 'validFrom', valid_from, 'validUntil', valid_until,
    'ingestedAt', ingested_at, 'invalidatedByEpisodeId', invalidated_by_episode_id);
  ALTER TABLE episodes DROP COLUMN at;
  ALTER TABLE episodes DROP COLUMN kind;
  ALTER TABLE episodes DROP COLUMN mode;
  ALTER TABLE episodes DROP COLUMN provenance_class;
  ALTER TABLE episodes DROP COLUMN valid_from;
  ALTER TABLE episodes DROP COLUMN valid_until;
  ALTER TABLE episodes DROP COLUMN ingested_at;
  ALTER TABLE episodes DROP COLUMN invalidated_by_episode_id;
  CREATE INDEX idx_episodes_source_turn ON episodes (source_turn_id);

  ALTER TABLE episode_feedback ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE episode_feedback SET meta = json_object(
    'at', at, 'signal', signal, 'reward', reward, 'delayMs', delay_ms);
  ALTER TABLE episode_feedback DROP COLUMN at;
  ALTER TABLE episode_feedback DROP COLUMN signal;
  ALTER TABLE episode_feedback DROP COLUMN reward;
  ALTER TABLE episode_feedback DROP COLUMN delay_ms;

  ALTER TABLE episode_thresholds ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE episode_thresholds SET meta = json_object(
    'emaReward', ema_reward, 'tauAct', tau_act, 'tauSpeak', tau_speak,
    'sampleCount', sample_count, 'updatedAt', updated_at);
  ALTER TABLE episode_thresholds DROP COLUMN ema_reward;
  ALTER TABLE episode_thresholds DROP COLUMN tau_act;
  ALTER TABLE episode_thresholds DROP COLUMN tau_speak;
  ALTER TABLE episode_thresholds DROP COLUMN sample_count;
  ALTER TABLE episode_thresholds DROP COLUMN updated_at;

  DROP INDEX IF EXISTS idx_memory_facts_subject_field;
  DROP INDEX IF EXISTS idx_memory_facts_valid_range;
  DROP INDEX IF EXISTS idx_memory_facts_provenance;
  DROP INDEX IF EXISTS idx_memory_facts_source_turn;
  ALTER TABLE memory_facts ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE memory_facts SET meta = json_object(
    'kind', kind, 'namespace', namespace, 'provenanceClass', provenance_class,
    'sourceTurnId', source_turn_id, 'episodeId', episode_id, 'validFrom', valid_from,
    'validUntil', valid_until, 'ingestedAt', ingested_at,
    'invalidatedByEpisodeId', invalidated_by_episode_id, 'quarantined', quarantined,
    'confidence', confidence, 'hits', hits);
  ALTER TABLE memory_facts DROP COLUMN kind;
  ALTER TABLE memory_facts DROP COLUMN namespace;
  ALTER TABLE memory_facts DROP COLUMN provenance_class;
  ALTER TABLE memory_facts DROP COLUMN source_turn_id;
  ALTER TABLE memory_facts DROP COLUMN episode_id;
  ALTER TABLE memory_facts DROP COLUMN valid_from;
  ALTER TABLE memory_facts DROP COLUMN valid_until;
  ALTER TABLE memory_facts DROP COLUMN ingested_at;
  ALTER TABLE memory_facts DROP COLUMN invalidated_by_episode_id;
  ALTER TABLE memory_facts DROP COLUMN quarantined;
  ALTER TABLE memory_facts DROP COLUMN confidence;
  ALTER TABLE memory_facts DROP COLUMN hits;

  DROP INDEX IF EXISTS idx_memory_edges_source;
  DROP INDEX IF EXISTS idx_memory_edges_target;
  DROP INDEX IF EXISTS idx_memory_edges_valid_range;
  ALTER TABLE memory_edges ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE memory_edges SET meta = json_object(
    'provenanceClass', provenance_class, 'sourceTurnId', source_turn_id,
    'validFrom', valid_from, 'validUntil', valid_until, 'ingestedAt', ingested_at,
    'invalidatedByEpisodeId', invalidated_by_episode_id, 'quarantined', quarantined,
    'weight', weight);
  ALTER TABLE memory_edges DROP COLUMN provenance_class;
  ALTER TABLE memory_edges DROP COLUMN source_turn_id;
  ALTER TABLE memory_edges DROP COLUMN valid_from;
  ALTER TABLE memory_edges DROP COLUMN valid_until;
  ALTER TABLE memory_edges DROP COLUMN ingested_at;
  ALTER TABLE memory_edges DROP COLUMN invalidated_by_episode_id;
  ALTER TABLE memory_edges DROP COLUMN quarantined;
  ALTER TABLE memory_edges DROP COLUMN weight;

  ALTER TABLE owner_rules ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE owner_rules SET meta = json_object(
    'createdAt', created_at, 'updatedAt', updated_at, 'authoredBy', authored_by);
  ALTER TABLE owner_rules DROP COLUMN created_at;
  ALTER TABLE owner_rules DROP COLUMN updated_at;
  ALTER TABLE owner_rules DROP COLUMN authored_by;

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
  DROP INDEX IF EXISTS idx_connector_items_kind_ts;
  ALTER TABLE connector_items ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE connector_items SET meta = json_object(
    'sourceKind', source_kind, 'timestamp', timestamp, 'provenanceClass', provenance_class);
  ALTER TABLE connector_items DROP COLUMN timestamp;
  ALTER TABLE connector_items DROP COLUMN provenance_class;
  CREATE INDEX idx_connector_items_kind ON connector_items (source_kind);

  CREATE TABLE IF NOT EXISTS screen_timeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    timestamp TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0
  );
  DROP INDEX IF EXISTS idx_screen_timeline_ts;
  ALTER TABLE screen_timeline ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE screen_timeline SET meta = json_object('timestamp', timestamp, 'durationMs', duration_ms);
  ALTER TABLE screen_timeline DROP COLUMN timestamp;
  ALTER TABLE screen_timeline DROP COLUMN duration_ms;

  CREATE TABLE IF NOT EXISTS sync_tombstones (
    id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    origin_node_id TEXT NOT NULL,
    PRIMARY KEY (id, namespace)
  );
  ALTER TABLE sync_tombstones ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE sync_tombstones SET meta = json_object(
    'id', id, 'deletedAt', deleted_at, 'originNodeId', origin_node_id);
  ALTER TABLE sync_tombstones DROP COLUMN deleted_at;

  CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE sync_meta ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE sync_meta SET meta = json_object('key', key, 'value', value, 'updatedAt', updated_at);
  ALTER TABLE sync_meta DROP COLUMN value;
  ALTER TABLE sync_meta DROP COLUMN updated_at;

  CREATE TABLE IF NOT EXISTS sync_applied (
    namespace TEXT NOT NULL,
    origin_node_id TEXT NOT NULL,
    record_key TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (namespace, origin_node_id, record_key)
  );
  ALTER TABLE sync_applied ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE sync_applied SET meta = json_object(
    'originNodeId', origin_node_id, 'recordKey', record_key, 'updatedAtMs', updated_at_ms);
  ALTER TABLE sync_applied DROP COLUMN updated_at_ms;

  CREATE TABLE IF NOT EXISTS sync_peer_copies (
    origin_node_id TEXT NOT NULL,
    record_key TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (origin_node_id, record_key)
  );
  ALTER TABLE sync_peer_copies ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE sync_peer_copies SET meta = json_object(
    'originNodeId', origin_node_id, 'recordKey', record_key, 'state', state);
  ALTER TABLE sync_peer_copies DROP COLUMN state;

  CREATE TABLE IF NOT EXISTS cost_audit (
    seq INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    provider TEXT,
    model_id TEXT,
    locality TEXT,
    source_kind TEXT,
    seen_content_hash TEXT,
    seen_summary TEXT,
    disclosed_data_kinds TEXT NOT NULL,
    disclosed_targets TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    prompt_tokens INTEGER,
    estimated_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    snapshot_id TEXT,
    grant_id TEXT,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL
  );
  ALTER TABLE cost_audit ADD COLUMN meta TEXT NOT NULL DEFAULT '';
  UPDATE cost_audit SET meta = json_object(
    'at', at, 'taskId', task_id, 'kind', kind, 'provider', provider, 'modelId', model_id,
    'locality', locality, 'sourceKind', source_kind,
    'disclosedDataKinds',
      CASE WHEN json_valid(disclosed_data_kinds) THEN json(disclosed_data_kinds) ELSE json('[]') END,
    'inputTokens', input_tokens, 'outputTokens', output_tokens, 'promptTokens', prompt_tokens,
    'estimatedTokens', estimated_tokens, 'costUsd', cost_usd, 'dryRun', dry_run,
    'snapshotId', snapshot_id, 'grantId', grant_id);
  ALTER TABLE cost_audit DROP COLUMN at;
  ALTER TABLE cost_audit DROP COLUMN task_id;
  ALTER TABLE cost_audit DROP COLUMN kind;
  ALTER TABLE cost_audit DROP COLUMN provider;
  ALTER TABLE cost_audit DROP COLUMN model_id;
  ALTER TABLE cost_audit DROP COLUMN locality;
  ALTER TABLE cost_audit DROP COLUMN source_kind;
  ALTER TABLE cost_audit DROP COLUMN disclosed_data_kinds;
  ALTER TABLE cost_audit DROP COLUMN input_tokens;
  ALTER TABLE cost_audit DROP COLUMN output_tokens;
  ALTER TABLE cost_audit DROP COLUMN prompt_tokens;
  ALTER TABLE cost_audit DROP COLUMN estimated_tokens;
  ALTER TABLE cost_audit DROP COLUMN cost_usd;
  ALTER TABLE cost_audit DROP COLUMN dry_run;
  ALTER TABLE cost_audit DROP COLUMN snapshot_id;
  ALTER TABLE cost_audit DROP COLUMN grant_id;
  `,
  // 7: Phase v7.1 encrypted SQLite HippoRAG-2 associative memory tables (`memory_os_notes`,
  // `entity_edges`, `synonymy_edges` with precomputed cos >= 0.84 bridges). Every text/payload/meta
  // column is sealed via `EncryptedStore` and every vector BLOB via `sealVectorBytes`; lookup
  // columns store HMAC-SHA256 keyed digests (`lookupKey`) so `her.db` keeps 0 plaintext bytes on disk.
  `
  CREATE TABLE IF NOT EXISTS memory_os_notes (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    vector BLOB,
    meta TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS entity_edges (
    id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL,
    target_hash TEXT NOT NULL,
    fact_id TEXT,
    payload TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_entity_edges_src ON entity_edges (source_hash);
  CREATE INDEX IF NOT EXISTS idx_entity_edges_dst ON entity_edges (target_hash);
  CREATE INDEX IF NOT EXISTS idx_entity_edges_fact ON entity_edges (fact_id);
  CREATE TABLE IF NOT EXISTS synonymy_edges (
    id TEXT PRIMARY KEY,
    node_a_hash TEXT NOT NULL,
    node_b_hash TEXT NOT NULL,
    payload TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_synonymy_edges_a ON synonymy_edges (node_a_hash);
  CREATE INDEX IF NOT EXISTS idx_synonymy_edges_b ON synonymy_edges (node_b_hash);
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
  /** How long opening waits for another program holding the file (`OPEN_WAIT_MS` if not given). */
  openWaitMs?: number;
}

/** How `HerStore.open` waits for another program that holds her.db, leaving the thread free. */
export interface HerStoreYieldingWait {
  /** The longest one try holds the thread waiting (`YIELDING_TRY_MS` if not given). */
  tryMs?: number;
  /** How long the thread is left free between tries (`YIELDING_PAUSE_MS` if not given). */
  pauseMs?: number;
  /** Called once, when a try has found her.db held: to tell the user she is waiting. */
  onWaiting?: () => void;
  /** Gives the wait up: nothing is opened, and the open fails with an `AbortError`. */
  signal?: AbortSignal;
}

/**
 * How long opening waits for another program that holds her.db's write lock. The app, the
 * background service and the `astra` command each open it, and the first to open an older
 * file holds the lock while it brings it forward and seals it: on years of records far longer
 * than the moment a write waits once she is running. The second waits for that and then finds
 * it done, rather than failing to start (a failed start counts towards Safe Mode).
 */
const OPEN_WAIT_MS = 120_000;
/** How long a write waits for another program's once the database is open. */
const WRITE_WAIT_MS = 2_000;
/** The longest `HerStore.open` holds the thread in one try, and the pause between tries. */
const YIELDING_TRY_MS = 500;
const YIELDING_PAUSE_MS = 250;

/** SQLite's "database is locked": another connection holds what this one waited for. */
const SQLITE_BUSY = 5;

/**
 * Noted in `brought_over`, in the transaction that seals rows, and removed once a vacuum has
 * finished: until then the pages the rows had before they were sealed, and free pages an older
 * version left without overwriting what it deleted, can still be read in the file. Every open
 * runs the vacuum while it is noted.
 */
export const VACUUM_OWED_MARKER = "vacuum-owed";

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

/** The tables whose rows belong to a note, an edge, an episode or a connector's item. */
export type OwnedRowsTable =
  | "memory_facts"
  | "memory_edges"
  | "memory_vectors"
  | "memory_words"
  | "memory_trigrams"
  | "connector_words"
  | "episode_words"
  | "entity_edges"
  | "synonymy_edges";

/**
 * Another program (the app, the background service or the `astra` command) held her.db for
 * longer than opening was told to wait for it, most likely while bringing it up to date.
 * Nothing was opened.
 */
export class HerStoreHeldError extends Error {
  readonly code = "HER_STORE_HELD" as const;
  constructor(waitedMs: number, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      `Her records (her.db) were held by another program of hers for longer than ${seconds(waitedMs)} (${why}). It may be bringing them up to date; start her again once it has finished.`,
      { cause },
    );
    this.name = "HerStoreHeldError";
  }
}

/**
 * Runs `work`, a step of opening that waits for another program holding the file; a wait that
 * ran out is told as `HerStoreHeldError`. Anything else is thrown as it is.
 */
function waitingFor<Result>(waitMs: number, work: () => Result): Result {
  try {
    return work();
  } catch (error) {
    const code = (error as { errcode?: unknown }).errcode;
    // The low byte is the primary code: SQLITE_BUSY_RECOVERY, _SNAPSHOT and _TIMEOUT are busy too.
    if (typeof code === "number" && (code & 0xff) === SQLITE_BUSY) {
      throw new HerStoreHeldError(waitMs, error);
    }
    throw error;
  }
}

/** How many bytes the side file (the write-ahead log) of `file` holds: 0 when there is none. */
function sideFileSize(file: string): number {
  try {
    return lstatSync(`${file}-wal`).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return 0;
  }
}

/** What opening the file did to it. */
export interface HerStoreOpened {
  /** Layout steps this open ran: none when the file was already up to date. */
  readonly stepsRun: number;
  /** Whether this open sealed rows (an older or plain file, with her key). */
  readonly sealedRows: boolean;
}

/** What earlier tries of one `HerStore.open` did, for the tries after them. */
interface EarlierTries {
  /** Whether a try was made: the look before opening is not taken again (see `HerStore.open`). */
  tried: boolean;
  /** The key store a try checked her key with: not checked again by a later try given it too. */
  keyChecked: EncryptedStore | null;
  /** The layouts a copy of the file was set aside for: not set aside a second time. */
  backedUp: Set<number>;
  /** What a try that brought the file forward did, when that try did not open it. */
  opened: HerStoreOpened | null;
  /**
   * Whether the side file held something before this open wrote to it (what an earlier run
   * left): taken at the first try, and false once a try has emptied it.
   */
  sideFileHeld: boolean | null;
  /** A try ran the vacuum owed: what is left of it is emptying the side file. */
  vacuumed: boolean;
  /** The last try failed waiting only for the vacuum owed. */
  vacuumLeft: boolean;
  /** The open's time is up: this try opens without waiting for the vacuum owed. */
  vacuumGivenUp: boolean;
  /** Whether unsealed rows without the sealed-rows note are hers, as the first try found. */
  unmarkedRowsAreHers?: boolean;
}

export class HerStore {
  readonly filePath: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly encryptedStoreRef: EncryptedStore | null;
  private txDepth = 0;
  private closed = false;
  private noLongerOpen: (() => void) | null = null;
  private sealedBeforeOpen = false;
  private opened: HerStoreOpened = { stepsRun: 0, sealedRows: false };
  /**
   * Whether rows found unsealed, in a file without the note that every row was sealed, may be
   * sealed as hers: only in the plain her.db an older version left when her data was first
   * sealed, as it was then (`sealedSince.ts`). Any other such file is refused, untouched.
   */
  private unmarkedRowsAreHers = false;

  /**
   * Opens the database at `file`, making it if need be. `":memory:"` keeps it nowhere. While
   * another program holds the file, the thread waits for it, up to `options.openWaitMs`, and then
   * gives up with `HerStoreHeldError`; `HerStore.open` waits without holding the thread.
   * `earlier` is for `HerStore.open` only: what its earlier tries did.
   */
  constructor(file: string, options: HerStoreOptions = {}, earlier?: EarlierTries) {
    this.filePath = file;
    const waitMs = options.openWaitMs ?? OPEN_WAIT_MS;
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
    // Her key is checked once per open, before it waits, as `new HerStore` checks it: in
    // `HerStore.open`, by the first try given this key store. With the side file holding anything
    // (as it does while another program reads her.db) the check reads a copy of the whole file,
    // so not at every try.
    if (this.encryptedStoreRef && earlier?.keyChecked !== this.encryptedStoreRef) {
      this.encryptedStoreRef.verifyKeyAccess();
      if (earlier) earlier.keyChecked = this.encryptedStoreRef;
    }
    // Looked at before anything is written to the file, as it was found.
    this.unmarkedRowsAreHers =
      earlier?.unmarkedRowsAreHers ??
      (onDisk &&
        this.encryptedStoreRef !== null &&
        existsSync(file) &&
        plainFileIsHers(this.encryptedStoreRef, file));
    if (earlier) earlier.unmarkedRowsAreHers = this.unmarkedRowsAreHers;
    // Whether an earlier run left something in the side file: looked at before this open writes
    // to it, at the first try of `HerStore.open`.
    const sideFileHeld =
      earlier?.sideFileHeld ??
      (onDisk && this.encryptedStoreRef !== null && sideFileSize(file) > 0);
    if (earlier) {
      earlier.sideFileHeld = sideFileHeld;
      earlier.vacuumLeft = false;
    }
    // A copy of an older file, as it was, set aside before it is changed: once per open, however
    // many tries `HerStore.open` takes.
    const backUp = (found: number): void => {
      if (earlier?.backedUp.has(found)) return;
      createSqlitePreMigrationBackupSync(file, found, this.encryptedStoreRef);
      earlier?.backedUp.add(found);
    };
    let backedUp = false;
    // The look before opening reads the whole file, a copy of it when its side file holds
    // anything: taken at the first try only. Later tries leave it to the look under the lock.
    if (onDisk && existsSync(file) && earlier?.tried !== true) {
      const probe = probeSqliteMigrationNeedSync(
        file,
        LAYOUT_VERSION,
        this.encryptedStoreRef,
        this.unmarkedRowsAreHers,
      );
      if (probe.foundVersion > LAYOUT_VERSION) {
        throw new StoreFromTheFuture(probe.foundVersion);
      }
      if (probe.needsSchemaUpgrade || probe.needsSealMigration) {
        backUp(probe.foundVersion);
        backedUp = true;
      }
    }
    if (earlier) earlier.tried = true;
    if (onDisk) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    }
    // Until it is open, another program that holds the file is waited for (`OPEN_WAIT_MS`).
    this.db = new DatabaseSync(file, { timeout: waitMs });
    try {
      // Its side files (the write-ahead log) take their permissions from the main one.
      if (onDisk) chmodSync(file, 0o600);
      // What is deleted is overwritten with zeros: "forget" has to mean it.
      this.db.exec("PRAGMA secure_delete = ON");
      waitingFor(waitMs, () => {
        if (onDisk) this.db.exec("PRAGMA journal_mode = WAL");
        this.db.exec("PRAGMA synchronous = NORMAL");
        this.dropForeignTriggers();
        // The look taken above can fail (no room for the copy it reads a write-ahead log
        // from, say) and then says nothing needs doing. An older layout is still never
        // changed without a copy of it as it was: bringing it forward drops columns for good.
        this.opened = this.bringUpToDate(onDisk && !backedUp ? backUp : null);
      });
      // A try of `HerStore.open` that brought the file forward and then had to wait: what it
      // did is what this open did.
      if (earlier) {
        if (this.opened.stepsRun > 0 || this.opened.sealedRows) earlier.opened = this.opened;
        else if (earlier.opened) this.opened = earlier.opened;
      }
      // The plain her.db an older version left is not brought in again once it is sealed.
      if (this.opened.sealedRows && this.unmarkedRowsAreHers && this.encryptedStoreRef) {
        noteBroughtIn(this.encryptedStoreRef, file);
      }
      if (sideFileHeld) {
        // What an earlier run left in the side file (a write cut short, rows from before
        // they were sealed) goes into the database or is dropped, and the file is emptied.
        // A TRUNCATE checkpoint that is not busy has emptied it; what is in it after that
        // was written since, by this open or by another program that has the file open,
        // sealed as all they write, so the file's size is not looked at again.
        const ckpt = waitingFor(
          waitMs,
          () =>
            this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
              { busy?: number } | undefined,
        );
        if (Number(ckpt?.busy ?? 0) !== 0) {
          throw new HerStoreHeldError(
            waitMs,
            new Error(
              `HerStore open WAL checkpoint was blocked by a busy reader on "${basename(file)}-wal".`,
            ),
          );
        }
        if (earlier) earlier.sideFileHeld = false;
      }
      // Rows were sealed (by this open, or by one before it whose vacuum did not finish): the
      // pages they had before, and what an older version deleted without overwriting it, are
      // cleared out of the file and its side file.
      if (this.vacuumOwed()) this.runOwedVacuum(waitMs, earlier);
      this.db.exec(`PRAGMA busy_timeout = ${WRITE_WAIT_MS}`);
      if (onDisk) this.noLongerOpen = noteDatabaseOpenHere(file);
      this.encryptedStoreRef?.registerAttachedStore(this);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * Opens the database as `new HerStore` does, for a program whose thread must not stop (the
   * app, which runs her in its main process): while another program holds the file, each try
   * waits for it at most `wait.tryMs`, and between tries the thread is free for `wait.pauseMs`.
   * Once `options.openWaitMs` (two minutes unless told) have passed since the first try that found
   * the file held gave up, it gives up with the same `HerStoreHeldError`; when `wait.signal`
   * aborts, at once, with an `AbortError`. Either way
   * nothing is opened. The tries together write what one open writes: a copy of an older file,
   * set aside once, and the vacuum owed since rows were sealed, run once, a later try emptying
   * the side file when the try that ran it had to wait for that. When only the vacuum is still
   * waited for at the end, she opens without it, and it stays owed for the next open.
   */
  static async open(
    file: string,
    options: HerStoreOptions = {},
    wait: HerStoreYieldingWait = {},
  ): Promise<HerStore> {
    const limitMs = Math.max(1, options.openWaitMs ?? OPEN_WAIT_MS);
    const tryMs = Math.max(1, Math.min(wait.tryMs ?? YIELDING_TRY_MS, limitMs));
    const pauseMs = Math.max(0, wait.pauseMs ?? YIELDING_PAUSE_MS);
    const earlier: EarlierTries = {
      tried: false,
      keyChecked: null,
      backedUp: new Set<number>(),
      opened: null,
      sideFileHeld: null,
      vacuumed: false,
      vacuumLeft: false,
      vacuumGivenUp: false,
    };
    const abandoned = (): Error => {
      const error = new Error(
        "Opening her records was given up while another program held them. Nothing was opened.",
      );
      error.name = "AbortError";
      return error;
    };
    // The limit counts from the end of the first try that found the file held (at most one try
    // later than the wait began), as `new HerStore`'s (SQLite's busy timeout) starts only after its
    // own work: the first try's key check, look and copy of an older file are not waiting. Counted
    // from before them, they took a short limit's whole length on a busy machine, and she gave up
    // held "for longer than" a limit she had not waited, never having said she was waiting. Set
    // once: a try that does not find the file held opens it or fails for its own reason.
    let heldSince: number | null = null;
    let told = false;
    for (;;) {
      if (wait.signal?.aborted) throw abandoned();
      const leftMs = heldSince === null ? limitMs : limitMs - (Date.now() - heldSince);
      try {
        return new HerStore(
          file,
          { ...options, openWaitMs: Math.max(1, Math.min(tryMs, leftMs)) },
          earlier,
        );
      } catch (error) {
        if (!(error instanceof HerStoreHeldError)) throw error;
        heldSince ??= Date.now();
        if (Date.now() - heldSince >= limitMs) {
          if (!earlier.vacuumLeft) throw new HerStoreHeldError(limitMs, error.cause);
          // Everything else is done: one more try opens it, the vacuum still owed.
          earlier.vacuumGivenUp = true;
          continue;
        }
      }
      if (!told) {
        told = true;
        try {
          wait.onWaiting?.();
        } catch {
          // Telling the user is not a reason to stop waiting.
        }
      }
      try {
        await sleep(pauseMs, undefined, wait.signal ? { signal: wait.signal } : {});
      } catch {
        throw abandoned();
      }
    }
  }

  /** Seals any remaining plaintext SQLite rows/FTS5 tables and vacuums when `EncryptedStore` is active. */
  migratePlaintextToSealedIfNeeded(): boolean {
    if (this.closed || !this.encryptedStoreRef) return false;
    return migrateStorePlaintextToSealedSync(this, this.db, this.encryptedStoreRef, {
      unmarkedRowsAreHers: this.unmarkedRowsAreHers,
    });
  }

  /** What this open did to the file: how many layout steps it ran, and whether it sealed rows. */
  get openedWith(): HerStoreOpened {
    return this.opened;
  }

  /**
   * Brings an older layout forward and, with her key, seals what it holds, in one transaction:
   * no committed state of the file has what a step folds into a new column (step 6's `meta`,
   * written plain by SQL) readable before it is sealed, and a failure leaves the file as it
   * was. What is to be done is read again once the write lock is held: another program opening
   * the same file at the same moment may have done it meanwhile, and then this one does nothing.
   */
  /**
   * She makes no triggers in her.db. One found there was put in by something else, and can
   * keep a write from landing without an error (`RAISE(IGNORE)` on the note that an upgrade
   * is done has the upgrade run, and sign what it finds, at every start). Each is dropped
   * before anything is written; the log says how many, not their names, which are not hers.
   * A newer version's her.db is left as it is (a newer version may make some): she refuses it
   * just after (`bringUpToDate`), and a try that found it older may meet it newer, brought
   * forward while that try waited.
   */
  private dropForeignTriggers(): void {
    const layout = Number(this.db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    if (layout > LAYOUT_VERSION) return;
    const found = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all() as { name?: unknown }[];
    if (found.length === 0) return;
    for (const { name } of found) {
      if (typeof name !== "string") continue;
      this.db.exec(`DROP TRIGGER IF EXISTS "${name.replaceAll('"', '""')}"`);
    }
    console.warn(
      `[store] her.db held ${found.length} trigger(s), which she never makes; removed before anything was written.`,
    );
  }

  private bringUpToDate(backUpFirst: ((found: number) => void) | null): HerStoreOpened {
    const enc = this.encryptedStoreRef;
    const layoutNow = (): number =>
      Number(this.db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    const looked = layoutNow();
    if (looked > LAYOUT_VERSION) throw new StoreFromTheFuture(looked);
    // The usual case, told without waiting for the lock: up to date, and sealed if it should be.
    if (looked === LAYOUT_VERSION && (enc === null || !storeMayNeedSealing(this.db))) {
      this.sealedBeforeOpen = enc !== null;
      return { stepsRun: 0, sealedRows: false };
    }
    return this.together((): HerStoreOpened => {
      const found = layoutNow();
      if (found > LAYOUT_VERSION) throw new StoreFromTheFuture(found);
      const upgrade = found > 0 && found < LAYOUT_VERSION;
      const sealingChanges =
        enc !== null && sealingWouldChangeRows(this.db, undefined, this.unmarkedRowsAreHers);
      if (backUpFirst && (upgrade || sealingChanges)) {
        backUpFirst(found);
      }
      for (let version = found; version < LAYOUT_VERSION; version += 1) {
        const step = LAYOUT[version];
        if (step === undefined) break;
        this.db.exec(step);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      }
      const sealing =
        enc === null
          ? null
          : sealStoreRowsInTransaction(this, this.db, enc, {
              unmarkedRowsAreHers: this.unmarkedRowsAreHers,
            });
      this.sealedBeforeOpen = sealing?.markerBefore ?? false;
      return { stepsRun: LAYOUT_VERSION - found, sealedRows: sealing?.sealed ?? false };
    });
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

  /**
   * Deletes the rows of `table` whose `column` is one of `ids`, in one statement. The word indexes
   * keep a row's id in a column without an index, so every delete by id reads the whole table:
   * one a note is the square of the number of notes.
   */
  deleteRowsOf(
    table: OwnedRowsTable,
    column: "id" | "fact_id" | "episode_id",
    ids: readonly (string | number)[],
  ): void {
    if (ids.length === 0) return;
    this.run(
      `DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    );
  }

  /**
   * Another value after any row of the file has changed, by this program or by another one: what
   * was read under an equal stamp still stands. Null while a transaction is open (its changes can
   * still be taken back) and once the file is closed: nothing may be kept under a null.
   */
  changeStamp(): string | null {
    if (this.closed || this.txDepth > 0) return null;
    const now = this.one<{ own: number; others: number }>(
      "SELECT total_changes() AS own, data_version AS others FROM pragma_data_version",
    );
    return now ? `${Number(now.own)}:${Number(now.others)}` : null;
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
   * `together` for work done in parts, with a turn for the rest of the app between them. Only for
   * a file that nothing else here has open: what another caller wrote through this store meanwhile
   * would be kept or taken back with it.
   */
  async togetherInParts(parts: Iterator<void, void, void>): Promise<void> {
    if (this.txDepth > 0) throw new Error("Work in parts cannot start inside other work.");
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth += 1;
    try {
      while (parts.next().done !== true) await new Promise<void>((next) => setImmediate(next));
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite has taken it back by itself.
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

  /** Notes that `what` was done. When it was done is not kept: nothing reads it. */
  noteBroughtOver(what: string): void {
    this.run("INSERT OR REPLACE INTO brought_over (what) VALUES (?)", what);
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

  /** Notes, in the transaction that seals rows, that a vacuum is owed (`VACUUM_OWED_MARKER`). */
  noteVacuumOwed(): void {
    if (this.hasTable("brought_over")) this.noteBroughtOver(VACUUM_OWED_MARKER);
  }

  /** Whether a vacuum is owed since rows were sealed (`VACUUM_OWED_MARKER`). */
  vacuumOwed(): boolean {
    return this.hasTable("brought_over") && this.wasBroughtOver(VACUUM_OWED_MARKER);
  }

  /**
   * Once a vacuum has finished, with the side file emptied after it: it is no longer owed. Not
   * being able to note that leaves it owed, and the next open runs it again.
   */
  private vacuumPaid(): void {
    try {
      if (!this.vacuumOwed()) return;
      this.run("DELETE FROM brought_over WHERE what = ?", VACUUM_OWED_MARKER);
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      console.warn(
        `[store] A vacuum of her records finished, but could not be noted; the next open runs it again: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The vacuum owed, run as the file is opened, waiting `waitMs` at each step. It writes the whole
   * file into the side file, so `HerStore.open` runs it once, and a later try only empties the
   * side file when the try that ran it had to wait for that. A failure (no room for the copy it
   * makes, another program reading the file) leaves it owed for the next open and does not stop
   * this one, except that in `HerStore.open` a wait that ran out is waited for in another try,
   * until the open's time is up.
   */
  private runOwedVacuum(waitMs: number, earlier: EarlierTries | undefined): void {
    try {
      if (earlier?.vacuumed !== true) {
        waitingFor(waitMs, () => {
          // What can be moved into the file now is; the checkpoint after the vacuum is the one
          // that waits for readers, and must finish.
          this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
          this.db.exec("VACUUM");
        });
        if (earlier) earlier.vacuumed = true;
      }
      const ckpt = waitingFor(
        waitMs,
        () =>
          this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined,
      );
      if (this.filePath !== ":memory:" && Number(ckpt?.busy ?? 0) !== 0) {
        throw new HerStoreHeldError(
          waitMs,
          new Error(
            "The side file could not be emptied after the vacuum: another program is reading her.db.",
          ),
        );
      }
      this.vacuumPaid();
    } catch (error) {
      if (earlier && !earlier.vacuumGivenUp && error instanceof HerStoreHeldError) {
        earlier.vacuumLeft = true;
        throw error;
      }
      console.warn(
        `[store] The vacuum that clears out what sealing her records left did not finish; it is owed, and the next open runs it: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Reclaims unused pages and truncates the WAL to zero bytes. Once it has, a vacuum owed since
   * rows were sealed is no longer owed.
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
      this.vacuumPaid();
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
   * Idempotently ensures the Milestone M2 tables that layout 6 does not make itself: the
   * episode contexts and the word indexes of connector items and episodes. The other M2
   * tables (`connector_items`, `screen_timeline`, `sync_tombstones`, `sync_meta`,
   * `sync_applied`, `sync_peer_copies`) are part of the layout since step 6.
   */
  ensureM2Tables(): void {
    if (this.closed) return;
    const hadConnectorWords = this.hasTable("connector_words");
    const hadEpisodeWords = this.hasTable("episode_words");
    if (hadConnectorWords && hadEpisodeWords && this.hasTable("episode_contexts")) return;
    this.together(() => {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS connector_words USING fts5(
          id UNINDEXED,
          words,
          tokenize = "unicode61 remove_diacritics 0"
        );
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
      `);
      if (!hadConnectorWords) {
        this.db.exec(
          `INSERT INTO connector_words (connector_words, rank) VALUES ('secure-delete', 1);`,
        );
      }
      if (!hadEpisodeWords) {
        this.db.exec(
          `INSERT INTO episode_words (episode_words, rank) VALUES ('secure-delete', 1);`,
        );
      }
    });
  }

  /**
   * Idempotently ensures the Dreaming 2.0 Journal & Tombstone tables inside `her.db` (`SA-4`).
   * Both tables store ONLY random IDs / keyed digests + sealed `meta` envelopes (zero plaintext).
   */
  ensureDreamingJournalTables(): void {
    if (this.closed) return;
    if (this.hasTable("dreaming_journal") && this.hasTable("dreaming_tombstones")) return;
    this.together(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS dreaming_journal (
          id TEXT PRIMARY KEY,
          meta TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS dreaming_tombstones (
          fingerprint TEXT PRIMARY KEY,
          meta TEXT NOT NULL DEFAULT ''
        );
      `);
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
    this.noLongerOpen?.();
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

registerHerStoreOpener((file, options) => HerStore.open(file, options));
