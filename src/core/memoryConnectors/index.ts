import { createHash, randomBytes } from "node:crypto";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, tokenize, type MemoryStore } from "../memory.ts";
import {
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  lookupKey,
  metaContext,
  metaText,
  openMeta,
  SEALED_CONTEXT,
  sealMeta,
  tryReadMetaDuringMigration,
  type RowMeta,
} from "../sealedColumns.ts";
import { withoutSecrets } from "../secrets.ts";
import { ftsQuery, type HerStore } from "../store.ts";
import { withoutUnseen } from "../unseen.ts";
import { BrowserHistoryConnector } from "./browserHistory.ts";
import { CalendarConnector } from "./calendar.ts";
import { ChatConnector } from "./chat.ts";
import { EmailConnector, MAX_EMAIL_BODY_CHARS } from "./email.ts";
import { FilesConnector } from "./files.ts";
import type { ScreenTimelineConnector } from "./screenTimeline.ts";
import { TranscriptConnector } from "./transcripts.ts";
import {
  CONNECTOR_KINDS,
  CONNECTOR_SCOPE_PROMPTS,
  connectorConfigKey,
  normalizeConnectorRecord,
  requireSingleConnectorKind,
  type ConnectorContext,
  type ConnectorIngestResult,
  type ConnectorKind,
  type ConnectorOptInState,
  type ConnectorScopePrompt,
  type ConnectorStatusView,
  type MemoryConnector,
  type MemoryConnectorRecord,
} from "./types.ts";

export * from "./types.ts";
export {
  frameUntrustedConnectorRecords,
  sanitizeConnectorFragment,
  type FrameConnectorOptions,
} from "./quarantine.ts";
export { FilesConnector, type FilesConnectorOptions } from "./files.ts";
export { EmailConnector, MAX_EMAIL_BODY_CHARS, type EmailConnectorOptions } from "./email.ts";
export { ChatConnector, type ChatConnectorOptions } from "./chat.ts";
export {
  BrowserHistoryConnector,
  type BrowserHistoryConnectorOptions,
} from "./browserHistory.ts";
export { CalendarConnector, type CalendarConnectorOptions } from "./calendar.ts";
export { TranscriptConnector, type TranscriptConnectorOptions } from "./transcripts.ts";
export {
  computeDHash64,
  computeTextFrameHash64,
  DEFAULT_VISUAL_RETENTION_DAYS,
  DHASH_DEDUP_HAMMING_THRESHOLD,
  formatDHash64Hex,
  hammingDistance64,
  MAX_SINGLE_VISUAL_THUMBNAIL_BYTES,
  MAX_VISUAL_RETENTION_DAYS,
  MAX_VISUAL_THUMBNAIL_RING_BYTES,
  MIN_VISUAL_RETENTION_DAYS,
  SCREEN_TIMELINE_INTERVAL_MS,
  ScreenTimelineConnector,
  VISUAL_EPISODIC_COMPARTMENT_ID,
  VISUAL_EPISODIC_DB_FILE,
  VISUAL_EPISODIC_THUMBS_SEALED_FILE,
  type ActiveWindowInfo,
  type ObserveOutcome,
  type ScreenTimelineConnectorOptions,
  type ScreenTimelineEntry,
  type ScreenTimelineObserver,
  type VisualCaptureResult,
  type VisualEpisodicFrameInput,
  type VisualEpisodicRecord,
  type VisualEpisodicStatus,
  type VisualErasureResult,
  type VisualPixelBuffer,
  type VisualPreGateVerdict,
} from "./screenTimeline.ts";
export {
  isValidIban,
  isValidLuhn,
  scrubVisualEpisodicPii,
  scrubVisualEpisodicPiiSync,
  tryCreateLocalOnnxPiiSession,
  verifyPinnedOnnxModelFile,
  type VisualPiiOnnxRunner,
  type VisualPiiOnnxSpan,
  type VisualPiiRedactionCounts,
  type VisualPiiScrubOptions,
  type VisualPiiScrubResult,
} from "./visualPiiScrubber.ts";
export { registerMemorySubsystem, type MemorySubsystemDeps } from "../memoryExport.ts";

/** What a purge removed. */
export interface ConnectorPurgeResult {
  /** The connector purged, or null for a single item. */
  kind: ConnectorKind | null;
  /** Connector items removed from the index in memory and from her.db. */
  itemIds: string[];
  /** Long-term notes removed because they came from, or were saved after reading, this data. */
  memoryIds: string[];
  /** Screen timeline entries cleared from RAM. */
  ramEntries: number;
}

export interface EnableConnectorOptions {
  scopePromptConfirmed?: unknown;
  sources?: readonly string[];
  approvedRoots?: readonly string[];
}

export interface MemoryConnectorManagerOptions {
  dataDir: string;
  memoryStore: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  connectors?: readonly MemoryConnector[];
  workspaceDir?: string;
  enforceOptIn?: boolean;
  initialStates?: Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>>;
  onStateChanged?: (states: Record<ConnectorKind, ConnectorOptInState>) => void | Promise<void>;
  screenTimeline?: ScreenTimelineConnector;
  /** The most new or changed items one run takes in; `MAX_CONNECTOR_ITEMS_PER_RUN` if not given. */
  maxItemsPerRun?: number;
}

/**
 * The most new or changed items one ingest takes in. A source file may be 8 MB and a
 * connector may have 64 of them, so without a cap one run could write hundreds of thousands
 * of items into her.db and its word index in one go. 5,000 takes in a typical export (a
 * year of personal mail, months of a chat) in one run and keeps one run's writing to tens of
 * megabytes and seconds. What is left over is taken in by the next run: items already kept
 * unchanged are passed over and do not count.
 */
export const MAX_CONNECTOR_ITEMS_PER_RUN = 5000;

/** Connectors that make one item of each source file, so an older item of that file is a copy. */
const ONE_ITEM_PER_SOURCE: ReadonlySet<ConnectorKind> = new Set(["files", "transcript"]);

/**
 * What a run kept of one source, for telling an older version's copies (`collapseCopies`):
 * for each text an item says, the times of those items, and whether any had no time of its
 * own (a connector gives such an item the time it was read, so not one before the run).
 */
type KeptTexts = Map<string, { times: Set<string>; timeless: boolean }>;

/**
 * What an item says, as a digest kept in its sealed `meta`: equal digests mean the item read
 * again is the one already kept, and need not be written again. When it was read is left out.
 */
function contentDigest(record: MemoryConnectorRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        record.sourceKind,
        record.sourceUri,
        record.title ?? "",
        record.text,
        record.tags,
        record.metadata ?? {},
        record.provenanceClass,
      ]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

/** "1 item", "2 items". */
function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

function sanitizeMetadataValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 24) return undefined;
  if (typeof value === "string") {
    return withoutSecrets(withoutUnseen(value)).replace(/\s+/g, " ").trim();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    return value.map((item) => sanitizeMetadataValue(item, seen, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeMetadataValue(v, seen, depth + 1);
    }
    return out;
  }
  return value;
}

const MAX_META_LEAF_DEPTH = 24;
const MAX_META_LEAF_COUNT = 4096;

function collectNestedMetadataStrings(
  value: unknown,
  stringsOut: string[],
  appsOut: string[],
  seen = new WeakSet<object>(),
  depth = 0,
  keyHint?: string,
): void {
  if (depth > MAX_META_LEAF_DEPTH || stringsOut.length >= MAX_META_LEAF_COUNT) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) {
      stringsOut.push(trimmed);
      if (keyHint && /^(?:app|application|window)$/i.test(keyHint)) {
        appsOut.push(trimmed);
      }
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedMetadataStrings(item, stringsOut, appsOut, seen, depth + 1);
      if (stringsOut.length >= MAX_META_LEAF_COUNT) break;
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    collectNestedMetadataStrings(v, stringsOut, appsOut, seen, depth + 1, k);
    if (stringsOut.length >= MAX_META_LEAF_COUNT) break;
  }
}

function isConnectorRecordExcluded(
  policy: ExclusionPolicy | undefined,
  record: MemoryConnectorRecord,
): boolean {
  if (!policy) return false;
  const metaStrings: string[] = [];
  const metaApps: string[] = [];
  if (record.metadata) {
    collectNestedMetadataStrings(record.metadata, metaStrings, metaApps);
  }
  if (
    policy.isMemoryExcluded({
      sourceUri: record.sourceUri,
      sourceExcerpt: record.title,
      tags: record.tags,
      text: record.text,
      points: metaStrings.length > 0 ? metaStrings : undefined,
    })
  ) {
    return true;
  }
  for (const app of metaApps) {
    if (policy.isExcluded({ app })) return true;
  }
  for (const leaf of metaStrings) {
    if (policy.isExcluded({ path: leaf, url: leaf })) return true;
  }
  return false;
}

function normalizeStringList(values: readonly string[] | undefined, max: number): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed.slice(0, 500));
    if (out.length >= max) break;
  }
  return out;
}

/** In her.db's brought-over list once every item id there is keyed without its kind. */
const ITEM_IDS_UNKINDED = "connector-ids:unkinded";
/** An item id as she keeps it with encryption on (see `keyedItemId`). */
const ITEM_ID = /^conn-k[0-9a-f]{24}$/;
/** As the version before kept one: keyed, but with the connector's kind readable in it. */
const KINDED_ITEM_ID = /^conn-[a-z_]+-k[0-9a-f]{24}$/;
/** Where an item that did not open when its id was changed is kept, sealed, instead of deleted. */
const SET_ASIDE_TABLE = "connector_items_set_aside";

const digestHex = (digest: string): string =>
  digest.slice(KEYED_DIGEST_PREFIX.length, KEYED_DIGEST_PREFIX.length + 24);

/** The id the version before gave an item: `conn-<kind>-k<24 hex>`, which says what read it. */
function kindedItemId(enc: EncryptedStore, kind: ConnectorKind, id: string): string {
  return `conn-${kind}-k${digestHex(keyedDigest(enc, "connector-item-id", id))}`;
}

/** The id kept now for an item the version before kept as `kindedId`. */
function unkindedItemId(enc: EncryptedStore, kindedId: string): string {
  return `conn-k${digestHex(keyedDigest(enc, "connector-item-id:unkinded", kindedId))}`;
}

/**
 * An item's id as she keeps it with encryption on: `conn-k` and 24 hex digits. A connector names
 * an item by a plain SHA-256 of its kind and what it is in its source: a file's path, a
 * message's id or its place in its file, a page and when it was visited
 * (`makeConnectorRecordId`), so with her.db in hand a guess ("this file") could be confirmed
 * against the id without any key. Keyed with her content key it stays the same for the same
 * item, so a second ingest replaces the first (a changed item too), but tells nothing without
 * the key. Which connector read it goes into the digest (through the id the version before
 * gave it, `conn-<kind>-k…`, so that one can be moved to this without the plain id) and is kept
 * in the item's sealed `meta`, not in the id: ids do not say how many items each connector
 * brought in. Whatever `id` looks like, it is keyed: an id a connector made to look keyed is not
 * taken as it is.
 */
export function keyedItemId(enc: EncryptedStore, kind: ConnectorKind, id: string): string {
  return unkindedItemId(enc, kindedItemId(enc, kind, id));
}

/** The kind a stored row's `meta` names, when it is one of hers. */
function kindIn(meta: RowMeta | null): ConnectorKind | null {
  const kind = meta === null ? null : metaText(meta, "sourceKind");
  return kind !== null && (CONNECTOR_KINDS as readonly string[]).includes(kind)
    ? (kind as ConnectorKind)
    : null;
}

interface StoredItemRow {
  id: string;
  source_kind: string;
  source_uri: string;
  title: string;
  text: string;
  tags_json: string;
  metadata_json: string;
  meta: string;
}

/** Each sealed column of a stored item, and the field name its sealing context uses. */
const ITEM_FIELDS = [
  ["source_uri", "source_uri"],
  ["title", "title"],
  ["text", "text"],
  ["tags_json", "tags"],
  ["metadata_json", "metadata"],
] as const;
type ItemColumn = (typeof ITEM_FIELDS)[number][0];

/**
 * Where a stored item kept under an older id moves to: its id now, its kind and `meta` as read,
 * and its columns (`ITEM_FIELDS`) sealed for the new id. Null when it cannot be
 * moved: its `meta` does not open or names no connector of hers, or a column does not open.
 */
function itemMoveTarget(
  enc: EncryptedStore,
  row: StoredItemRow,
): { id: string; kind: ConnectorKind; meta: RowMeta; sealed: Record<ItemColumn, string> } | null {
  const meta = tryReadMetaDuringMigration(enc, "connector_items", [row.id], row.meta);
  const kind = kindIn(meta);
  if (meta === null || kind === null) return null;
  const id = unkindedItemId(
    enc,
    KINDED_ITEM_ID.test(row.id) ? row.id : kindedItemId(enc, kind, row.id),
  );
  try {
    const sealed = {} as Record<ItemColumn, string>;
    for (const [column, field] of ITEM_FIELDS) {
      const value = row[column];
      const plain = enc.isSealedField(value)
        ? enc.unsealField(value, `conn:${row.id}:${field}`)
        : value;
      sealed[column] =
        field === "title" && plain === "" ? "" : enc.sealField(plain, `conn:${id}:${field}`);
    }
    return { id, kind, meta, sealed };
  } catch {
    return null;
  }
}

/**
 * Keeps a stored item that cannot be moved (its `meta` or a column does not open) instead of
 * deleting it: it may hold what the user wrote (their own email, chat or calendar entry) and its
 * source may be gone. Each column is kept opened where it opens and as found where it does not,
 * all of it in one value sealed for a new random id, so nothing of it (its old id, which named
 * its kind) stays readable and a key change seals it again like any other column
 * (`sealedColumns.ts`). Its connector, when that can be told from her keyed digest of it, is kept
 * as that digest, so purging the connector purges it too; when it cannot, no digest is kept, and
 * purging any connector purges it (`setAsideReached`). Nothing reads these rows back: they are
 * kept only until they are deleted. Call inside `store.together`.
 */
function setItemAside(db: HerStore, enc: EncryptedStore, row: StoredItemRow): string {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${SET_ASIDE_TABLE} (
      id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL DEFAULT '',
      row TEXT NOT NULL
    )`,
  );
  const keep = (value: string, context: string): { plain: string } | { sealed: string } => {
    if (!enc.isSealedField(value)) return { plain: value };
    try {
      return { plain: enc.unsealField(value, context) };
    } catch {
      return { sealed: value };
    }
  };
  const columns: Record<string, { plain: string } | { sealed: string }> = {};
  for (const [column, field] of ITEM_FIELDS) {
    columns[column] = keep(row[column], `conn:${row.id}:${field}`);
  }
  columns["meta"] = keep(row.meta, metaContext("connector_items", [row.id]));
  const kind =
    kindIn(tryReadMetaDuringMigration(enc, "connector_items", [row.id], row.meta)) ??
    CONNECTOR_KINDS.find((k) => lookupKey(enc, "connector-kind", k) === row.source_kind) ??
    null;
  const id = `sa-${randomBytes(8).toString("hex")}`;
  db.run(
    `INSERT INTO ${SET_ASIDE_TABLE} (id, source_kind, row) VALUES (?, ?, ?)`,
    id,
    kind === null ? "" : lookupKey(enc, "connector-kind", kind),
    enc.sealField(JSON.stringify({ id: row.id, columns }), SEALED_CONTEXT.connectorSetAside(id)),
  );
  return id;
}

interface SetAsideRow {
  id: string;
  source_kind: string;
  row: string;
}

/**
 * Whether a purge of `kind` reaches a set-aside row: one kept with that connector's digest, and
 * one whose connector cannot be told (kept with no digest, or with one that names none of her
 * connectors under her key now), which may be that connector's as much as any other's.
 */
function setAsideReached(
  enc: EncryptedStore | null,
  kind: ConnectorKind,
): (row: SetAsideRow) => boolean {
  const own = lookupKey(enc, "connector-kind", kind);
  const told = new Set(CONNECTOR_KINDS.map((k) => lookupKey(enc, "connector-kind", k)));
  return (row) => row.source_kind === own || !told.has(row.source_kind);
}

/** Deletes the set-aside rows `reached` picks, in one transaction. Returns their ids. */
function deleteSetAside(db: HerStore, reached: (row: SetAsideRow) => boolean): string[] {
  if (!db.hasTable(SET_ASIDE_TABLE)) return [];
  const ids = db
    .all<SetAsideRow>(`SELECT id, source_kind, row FROM ${SET_ASIDE_TABLE}`)
    .filter(reached)
    .map((row) => row.id);
  if (ids.length === 0) return [];
  db.together(() => {
    for (const id of ids) db.run(`DELETE FROM ${SET_ASIDE_TABLE} WHERE id = ?`, id);
  });
  return ids;
}

/**
 * Whether `linked`, an id an item was given at some time, names the item kept now as `itemId`:
 * the same id, the id with its kind in it that the version before gave (`conn-<kind>-k…`), or
 * the plain id a connector made before ids were keyed; each of those keys to the one kept now.
 */
function namesItem(enc: EncryptedStore | undefined, itemId: string, linked: string): boolean {
  if (linked === itemId) return true;
  if (enc === undefined || !ITEM_ID.test(itemId) || ITEM_ID.test(linked)) return false;
  if (KINDED_ITEM_ID.test(linked)) return unkindedItemId(enc, linked) === itemId;
  return CONNECTOR_KINDS.some((kind) => keyedItemId(enc, kind, linked) === itemId);
}

/**
 * What a set-aside row kept of the item: the id it had when it was set aside, and where it was
 * read from when that opened. Null when the row does not open with her key now.
 */
function keptInSetAside(
  enc: EncryptedStore | undefined,
  row: SetAsideRow,
): { id: string; sourceUri: string | null } | null {
  if (enc === undefined) return null;
  try {
    const kept = JSON.parse(
      enc.unsealField(row.row, SEALED_CONTEXT.connectorSetAside(row.id)),
    ) as unknown;
    if (typeof kept !== "object" || kept === null) return null;
    const { id, columns } = kept as { id?: unknown; columns?: unknown };
    if (typeof id !== "string") return null;
    const uri =
      typeof columns === "object" && columns !== null
        ? (columns as Record<string, { plain?: unknown } | undefined>)["source_uri"]?.plain
        : undefined;
    return { id, sourceUri: typeof uri === "string" && uri !== "" ? uri : null };
  } catch {
    return null;
  }
}

export class MemoryConnectorManager {
  readonly dataDir: string;
  private readonly memoryStore: MemoryStore;
  private readonly store?: HerStore;
  private readonly encryptedStore?: EncryptedStore;
  private exclusionPolicy?: ExclusionPolicy;
  private readonly connectors: readonly MemoryConnector[];
  private readonly workspaceDir?: string;
  private readonly enforceOptIn: boolean;
  private readonly onStateChanged?: (
    states: Record<ConnectorKind, ConnectorOptInState>,
  ) => void | Promise<void>;
  private readonly screenTimeline?: ScreenTimelineConnector;
  private readonly maxItemsPerRun: number;
  private readonly states = new Map<ConnectorKind, ConnectorOptInState>();
  private readonly indexedRecords = new Map<string, MemoryConnectorRecord>();

  constructor(options: MemoryConnectorManagerOptions) {
    this.dataDir = options.dataDir;
    this.memoryStore = options.memoryStore;
    this.store = options.store;
    this.encryptedStore = options.encryptedStore ?? options.store?.getEncryptedStore() ?? undefined;
    this.exclusionPolicy = options.exclusionPolicy;
    this.connectors = options.connectors ?? [];
    this.workspaceDir = options.workspaceDir;
    this.enforceOptIn = options.enforceOptIn === true;
    this.onStateChanged = options.onStateChanged;
    this.screenTimeline = options.screenTimeline;
    this.maxItemsPerRun =
      options.maxItemsPerRun !== undefined &&
      Number.isInteger(options.maxItemsPerRun) &&
      options.maxItemsPerRun > 0
        ? options.maxItemsPerRun
        : MAX_CONNECTOR_ITEMS_PER_RUN;

    for (const kind of CONNECTOR_KINDS) {
      const init = options.initialStates?.[kind];
      // Fail closed: enabled requires explicit scopeConfirmed === true.
      const scopeConfirmed = init?.scopeConfirmed === true;
      const enabled = init?.enabled === true && scopeConfirmed;
      this.states.set(kind, {
        kind,
        enabled,
        scopeConfirmed,
        scopeConfirmedAt: scopeConfirmed ? (init?.scopeConfirmedAt ?? null) : null,
        sources: normalizeStringList(init?.sources, 64),
        ...(kind === "files"
          ? { approvedRoots: normalizeStringList(init?.approvedRoots, 16) }
          : {}),
      });
    }
  }

  setExclusionPolicy(policy: ExclusionPolicy | undefined): void {
    this.exclusionPolicy = policy;
  }

  getScreenTimeline(): ScreenTimelineConnector | undefined {
    return this.screenTimeline;
  }

  getScopePrompt(rawKind: unknown): ConnectorScopePrompt {
    const kind = requireSingleConnectorKind(rawKind);
    return CONNECTOR_SCOPE_PROMPTS[kind];
  }

  isConnectorEnabled(kind: ConnectorKind): boolean {
    const st = this.states.get(kind);
    return Boolean(st?.enabled && st.scopeConfirmed);
  }

  private toStatusView(state: ConnectorOptInState): ConnectorStatusView {
    const prompt = CONNECTOR_SCOPE_PROMPTS[state.kind];
    return {
      ...state,
      sources: [...state.sources],
      ...(state.approvedRoots ? { approvedRoots: [...state.approvedRoots] } : {}),
      configKey: connectorConfigKey(state.kind),
      title: prompt.title,
      ramOnly: prompt.ramOnly,
      scopePrompt: prompt,
    };
  }

  private getStateOrDefault(kind: ConnectorKind): ConnectorOptInState {
    return (
      this.states.get(kind) ?? {
        kind,
        enabled: false,
        scopeConfirmed: false,
        scopeConfirmedAt: null,
        sources: [],
        ...(kind === "files" ? { approvedRoots: [] } : {}),
      }
    );
  }

  listConnectors(): ConnectorStatusView[] {
    return CONNECTOR_KINDS.map((kind) => this.toStatusView(this.getStateOrDefault(kind)));
  }

  snapshotStates(): Record<ConnectorKind, ConnectorOptInState> {
    const out = {} as Record<ConnectorKind, ConnectorOptInState>;
    for (const kind of CONNECTOR_KINDS) {
      const st = this.getStateOrDefault(kind);
      out[kind] = {
        ...st,
        sources: [...st.sources],
        ...(st.approvedRoots ? { approvedRoots: [...st.approvedRoots] } : {}),
      };
    }
    return out;
  }

  syncStates(nextStates: Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>>): void {
    for (const kind of CONNECTOR_KINDS) {
      const prev = this.getStateOrDefault(kind);
      const patch = nextStates[kind];
      if (!patch) continue;
      const scopeConfirmed = patch.scopeConfirmed === true;
      const enabled = patch.enabled === true && scopeConfirmed;
      this.states.set(kind, {
        kind,
        enabled,
        scopeConfirmed,
        scopeConfirmedAt: scopeConfirmed ? (patch.scopeConfirmedAt ?? prev.scopeConfirmedAt) : null,
        sources:
          patch.sources !== undefined ? normalizeStringList(patch.sources, 64) : prev.sources,
        ...(kind === "files"
          ? {
              approvedRoots:
                patch.approvedRoots !== undefined
                  ? normalizeStringList(patch.approvedRoots, 16)
                  : (prev.approvedRoots ?? []),
            }
          : {}),
      });
    }
    if (this.screenTimeline) {
      const st = this.isConnectorEnabled("screen_timeline");
      this.screenTimeline.setOptInEnabled(st);
    }
  }

  async enableConnector(
    rawKind: unknown,
    options: EnableConnectorOptions = {},
  ): Promise<ConnectorStatusView> {
    const kind = requireSingleConnectorKind(rawKind);
    if (options.scopePromptConfirmed !== true) {
      throw new Error(
        `Explicit scope prompt confirmation (scopePromptConfirmed: true) is required before enabling connector "${kind}".`,
      );
    }
    const prev = this.getStateOrDefault(kind);
    const sources =
      options.sources !== undefined ? normalizeStringList(options.sources, 64) : prev.sources;
    const approvedRoots =
      kind === "files"
        ? options.approvedRoots !== undefined
          ? normalizeStringList(options.approvedRoots, 16)
          : (prev.approvedRoots ?? [])
        : undefined;
    const next: ConnectorOptInState = {
      kind,
      enabled: true,
      scopeConfirmed: true,
      scopeConfirmedAt: new Date().toISOString(),
      sources,
      ...(approvedRoots !== undefined ? { approvedRoots } : {}),
    };
    this.states.set(kind, next);

    if (kind === "screen_timeline" && this.screenTimeline) {
      this.screenTimeline.setOptInEnabled(true);
      await this.screenTimeline.start();
    }

    await this.onStateChanged?.(this.snapshotStates());
    return this.toStatusView(next);
  }

  async disableConnector(rawKind: unknown): Promise<ConnectorStatusView> {
    const kind = requireSingleConnectorKind(rawKind);
    const prev = this.getStateOrDefault(kind);
    const next: ConnectorOptInState = {
      kind,
      enabled: false,
      scopeConfirmed: false,
      scopeConfirmedAt: null,
      sources: [...prev.sources],
      ...(prev.approvedRoots !== undefined ? { approvedRoots: [...prev.approvedRoots] } : {}),
    };
    this.states.set(kind, next);

    if (kind === "screen_timeline" && this.screenTimeline) {
      await this.screenTimeline.stop();
      this.screenTimeline.setOptInEnabled(false);
    }

    await this.onStateChanged?.(this.snapshotStates());
    return this.toStatusView(next);
  }

  private buildConfiguredConnector(kind: ConnectorKind): MemoryConnector | null {
    const existing = this.connectors.find((c) => c.kind === kind);
    if (existing) return existing;
    const state = this.states.get(kind);
    if (!state) return null;
    const enabled = state.enabled && state.scopeConfirmed;
    switch (kind) {
      case "files":
        return new FilesConnector({
          sources: state.sources,
          approvedRoots: state.approvedRoots,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "email":
        return new EmailConnector({
          sources: state.sources,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "chat":
        return new ChatConnector({
          sources: state.sources,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "browser":
        return new BrowserHistoryConnector({
          sources: state.sources,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "calendar":
        return new CalendarConnector({
          sources: state.sources,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "transcript":
        return new TranscriptConnector({
          sources: state.sources,
          exclusionPolicy: this.exclusionPolicy,
          enabled,
        });
      case "screen_timeline":
        return null;
    }
  }

  async ingestConnector(
    rawKind: unknown,
    contextOverride?: ConnectorContext,
  ): Promise<ConnectorIngestResult> {
    const kind = requireSingleConnectorKind(rawKind);
    if (!this.isConnectorEnabled(kind)) {
      throw new Error(`Connector "${kind}" is disabled or lacks scope confirmation.`);
    }
    if (kind === "screen_timeline") {
      return { ingested: 0, skipped: 0, errors: [], records: [] };
    }
    const connector = this.buildConfiguredConnector(kind);
    if (!connector) {
      return { ingested: 0, skipped: 0, errors: [], records: [] };
    }
    const state = this.states.get(kind);
    return this.ingestFromConnectors([connector], {
      ...contextOverride,
      ...(state?.approvedRoots && state.approvedRoots.length > 0 && !contextOverride?.approvedRoots
        ? { approvedRoots: state.approvedRoots }
        : {}),
    });
  }

  async ingestAll(contextOverride?: ConnectorContext): Promise<ConnectorIngestResult> {
    if (this.enforceOptIn) {
      const enabledConnectors: MemoryConnector[] = [];
      for (const kind of CONNECTOR_KINDS) {
        if (kind === "screen_timeline" || !this.isConnectorEnabled(kind)) continue;
        const conn = this.buildConfiguredConnector(kind);
        if (conn) enabledConnectors.push(conn);
      }
      return this.ingestFromConnectors(enabledConnectors, contextOverride);
    }
    const runnable = this.connectors.filter((c) => c.enabled !== false);
    return this.ingestFromConnectors(runnable, contextOverride);
  }

  private async ingestFromConnectors(
    connectorsToRun: readonly MemoryConnector[],
    contextOverride?: ConnectorContext,
  ): Promise<ConnectorIngestResult> {
    const allRecords: MemoryConnectorRecord[] = [];
    const errors: string[] = [];
    let skipped = 0;
    let unchanged = 0;
    let leftOut = 0;
    let truncated = 0;
    let collapsed = 0;

    const context: ConnectorContext = {
      exclusionPolicy:
        contextOverride?.exclusionPolicy ??
        this.exclusionPolicy ??
        this.memoryStore.getExclusionPolicy() ??
        undefined,
      workspaceDir: contextOverride?.workspaceDir ?? this.workspaceDir,
      ...(contextOverride?.approvedRoots ? { approvedRoots: contextOverride.approvedRoots } : {}),
    };

    if (this.store && this.store.isOpen && connectorsToRun.length > 0) {
      this.store.ensureM2Tables();
    }

    for (const connector of connectorsToRun) {
      if (connector.enabled === false) {
        errors.push(`${connector.kind} connector is disabled.`);
        continue;
      }
      const state = this.states.get(connector.kind);
      const effectiveContext: ConnectorContext =
        connector.kind === "files" &&
        !context.approvedRoots &&
        state?.approvedRoots &&
        state.approvedRoots.length > 0
          ? { ...context, approvedRoots: state.approvedRoots }
          : context;
      const runStarted = Date.now();
      const res = await connector.ingest(effectiveContext);
      skipped += res.skipped;
      errors.push(...res.errors);
      truncated += res.truncated ?? 0;
      // Every id this run read, and for each source what its kept items say and when: what
      // an older version kept of the same items under other ids is removed (`collapseCopies`).
      const readIds = new Set<string>();
      const keptBySource = new Map<string, KeptTexts>();
      const keep = (record: MemoryConnectorRecord): void => {
        const texts: KeptTexts = keptBySource.get(record.sourceUri) ?? new Map();
        const kept = texts.get(record.text) ?? { times: new Set<string>(), timeless: false };
        kept.times.add(record.timestamp);
        if (!(Date.parse(record.timestamp) < runStarted)) kept.timeless = true;
        texts.set(record.text, kept);
        keptBySource.set(record.sourceUri, texts);
      };

      for (const rawRecord of res.records) {
        const record = normalizeConnectorRecord(rawRecord);
        if (isConnectorRecordExcluded(context.exclusionPolicy, record)) {
          skipped += 1;
          continue;
        }

        const poison = detectMemoryPoisoning(record.text, [
          ...(record.title ? [record.title] : []),
          ...record.tags,
        ]);
        if (poison.poisoned) {
          skipped += 1;
          errors.push(
            `Blocked poisoned connector payload (${poison.category}): ${poison.reasons[0] ?? "policy"}`,
          );
          continue;
        }

        const sanitizedTags = record.tags.map((t) =>
          withoutSecrets(withoutUnseen(t)).replace(/\s+/g, " ").trim(),
        );
        const sanitizedMeta = record.metadata
          ? (sanitizeMetadataValue(record.metadata) as Record<string, unknown>)
          : undefined;
        const idKey = this.encryptedStore ?? this.store?.getEncryptedStore() ?? undefined;
        const cleanRecord: MemoryConnectorRecord = normalizeConnectorRecord({
          ...record,
          ...(idKey ? { id: keyedItemId(idKey, record.sourceKind, record.id) } : {}),
          ...(record.title
            ? { title: withoutSecrets(withoutUnseen(record.title)).replace(/\s+/g, " ").trim() }
            : {}),
          tags: sanitizedTags,
          ...(sanitizedMeta ? { metadata: sanitizedMeta } : {}),
        });

        readIds.add(cleanRecord.id);
        const digest = contentDigest(cleanRecord);
        if (this.keptUnchanged(cleanRecord, digest)) {
          unchanged += 1;
          this.indexedRecords.set(cleanRecord.id, cleanRecord);
          keep(cleanRecord);
          continue;
        }
        if (allRecords.length >= this.maxItemsPerRun) {
          leftOut += 1;
          continue;
        }

        this.indexedRecords.set(cleanRecord.id, cleanRecord);
        keep(cleanRecord);
        if (this.store && this.store.isOpen) {
          const enc = this.encryptedStore ?? this.store.getEncryptedStore() ?? undefined;
          const storedSourceUri = enc
            ? enc.sealField(cleanRecord.sourceUri, `conn:${cleanRecord.id}:source_uri`)
            : cleanRecord.sourceUri;
          const storedText = enc
            ? enc.sealField(cleanRecord.text, `conn:${cleanRecord.id}:text`)
            : cleanRecord.text;
          const storedTitle =
            enc && cleanRecord.title
              ? enc.sealField(cleanRecord.title, `conn:${cleanRecord.id}:title`)
              : (cleanRecord.title ?? "");
          const tagsJson = JSON.stringify(cleanRecord.tags);
          const storedTagsJson = enc
            ? enc.sealField(tagsJson, `conn:${cleanRecord.id}:tags`)
            : tagsJson;
          const metaJson = JSON.stringify(cleanRecord.metadata ?? {});
          const storedMetaJson = enc
            ? enc.sealField(metaJson, `conn:${cleanRecord.id}:metadata`)
            : metaJson;
          const rawForIndex = `${cleanRecord.title ?? ""} ${cleanRecord.text} ${cleanRecord.sourceUri}`;
          const words = enc
            ? tokenize(rawForIndex).map((t) => enc.blindToken(t)).filter(Boolean).join(" ")
            : `${rawForIndex} ${tokenize(rawForIndex).join(" ")}`.trim();
          const store = this.store;
          // The item and its words together, or neither: an item without them is never found, and
          // the next run would take it for unchanged.
          store.together(() => {
            const known = store.one("SELECT 1 FROM connector_items WHERE id = ?", cleanRecord.id);
            // Which connector it came from is kept as a keyed digest (so that all of one
            // connector's items can be found), and again, with its time, in the sealed `meta`.
            store.run(
              `INSERT OR REPLACE INTO connector_items (
                id, source_kind, source_uri, title, text, tags_json, metadata_json, meta
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              cleanRecord.id,
              lookupKey(enc ?? null, "connector-kind", cleanRecord.sourceKind),
              storedSourceUri,
              storedTitle,
              storedText,
              storedTagsJson,
              storedMetaJson,
              sealMeta(enc ?? null, "connector_items", [cleanRecord.id], {
                sourceKind: cleanRecord.sourceKind,
                timestamp: cleanRecord.timestamp,
                provenanceClass: cleanRecord.provenanceClass,
                digest,
              }),
            );
            // The index finds words, not ids: this reads all of it, so only for an item that was
            // there and can have words in it.
            if (known) store.deleteRowsOf("connector_words", "id", [cleanRecord.id]);
            if (words) {
              store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", cleanRecord.id, words);
            }
          });
        }
        allRecords.push(cleanRecord);
      }
      collapsed += this.collapseCopies(connector.kind, readIds, keptBySource);
    }

    const notices: string[] = [];
    if (leftOut > 0) {
      notices.push(
        `Stopped at ${count(this.maxItemsPerRun, "new or changed item")}, the most one run takes in: ${count(leftOut, "more was", "more were")} not taken in this time. Run it again to bring in the next ones; what is already kept is passed over.`,
      );
    }
    if (truncated > 0) {
      notices.push(
        `${count(truncated, "email was", "emails were")} longer than ${MAX_EMAIL_BODY_CHARS.toLocaleString("en-US")} characters: each was cut there, marked as cut, and the rest was not kept.`,
      );
    }
    if (unchanged > 0) {
      notices.push(`${count(unchanged, "item was", "items were")} already kept unchanged.`);
    }
    if (collapsed > 0) {
      notices.push(
        `${count(collapsed, "copy", "copies")} of items an earlier version had taken in more than once ${collapsed === 1 ? "was" : "were"} removed.`,
      );
    }
    return {
      ingested: allRecords.length,
      skipped,
      errors,
      records: allRecords,
      unchanged,
      leftOut,
      truncated,
      collapsed,
      notices,
    };
  }

  /** Whether `record` is kept already as it is now: same id, same `contentDigest`. */
  private keptUnchanged(record: MemoryConnectorRecord, digest: string): boolean {
    const db = this.store && this.store.isOpen ? this.store : null;
    if (!db) {
      const known = this.indexedRecords.get(record.id);
      return known !== undefined && contentDigest(known) === digest;
    }
    if (!db.hasTable("connector_items")) return false;
    const row = db.one<{ meta: string }>(
      "SELECT meta FROM connector_items WHERE id = ?",
      record.id,
    );
    if (!row) return false;
    const enc = this.encryptedStore ?? db.getEncryptedStore() ?? null;
    try {
      return metaText(openMeta(enc, "connector_items", [record.id], row.meta), "digest") === digest;
    } catch {
      return false;
    }
  }

  /**
   * Removes the copies an older version made of items it took in again: their ids were made
   * with the time they were read, so each ingest added items once more. Only items an older
   * version wrote are looked at (this version keeps a digest in each item's sealed `meta`, and
   * its ids are the same on every reading). One of `kind`, from a source read in this run and
   * under an id this run did not read, is a copy when the connector makes one item per file
   * (files, transcripts); otherwise when it says exactly what an item of that source taken in
   * now says, at the same time, or that item has no time of its own. So a visit to a page at
   * another time, or a message an export no longer holds, is not taken for a copy. A copy a
   * note of hers was saved from is kept, so purging that item still finds the note. Returns
   * how many were removed.
   */
  private collapseCopies(
    kind: ConnectorKind,
    readIds: ReadonlySet<string>,
    keptBySource: ReadonlyMap<string, KeptTexts>,
  ): number {
    const db = this.store && this.store.isOpen ? this.store : null;
    if (keptBySource.size === 0 || !db?.hasTable("connector_items")) return 0;
    const enc = this.encryptedStore ?? db.getEncryptedStore() ?? undefined;
    const open = (value: string, context: string): string | null => {
      try {
        return enc ? enc.openSealedField(value, context) : value;
      } catch {
        return null;
      }
    };
    const copies: string[] = [];
    const rows = db.all<{ id: string; source_uri: string; text: string; meta: string }>(
      "SELECT id, source_uri, text, meta FROM connector_items WHERE source_kind = ?",
      lookupKey(enc ?? null, "connector-kind", kind),
    );
    for (const row of rows) {
      if (readIds.has(row.id)) continue;
      let meta: RowMeta;
      try {
        meta = openMeta(enc ?? null, "connector_items", [row.id], row.meta);
      } catch {
        continue;
      }
      if (metaText(meta, "digest") !== null) continue;
      const sourceUri = open(row.source_uri, `conn:${row.id}:source_uri`);
      const texts = sourceUri === null ? undefined : keptBySource.get(sourceUri);
      if (texts === undefined) continue;
      if (!ONE_ITEM_PER_SOURCE.has(kind)) {
        const said = open(row.text, `conn:${row.id}:text`);
        const kept = said === null ? undefined : texts.get(said);
        const time = metaText(meta, "timestamp") ?? "";
        if (kept === undefined || !(kept.timeless || kept.times.has(time))) continue;
      }
      copies.push(row.id);
    }
    if (copies.length === 0) return 0;
    const linked = this.memoryStore.allHistory().flatMap((m) => m.connectorItemIds ?? []);
    const removable = copies.filter(
      (id) => !linked.some((linkedId) => namesItem(enc, id, linkedId)),
    );
    this.deleteItems(removable);
    return removable.length;
  }

  /**
   * Deletes everything one connector brought in: its items (in memory and in her.db, with
   * their word index, and those set aside when ids changed, with every set-aside item whose
   * connector cannot be told), the screen timeline's RAM entries, and any long-term note that
   * came from it or was saved after reading it. Whether the connector stays enabled is
   * unchanged. The caller drops `memoryIds` from Recall.
   */
  async purgeConnector(rawKind: unknown): Promise<ConnectorPurgeResult> {
    const kind = requireSingleConnectorKind(rawKind);
    const itemIds = new Set<string>();
    for (const [id, record] of this.indexedRecords) {
      if (record.sourceKind === kind) itemIds.add(id);
    }
    const db = this.store && this.store.isOpen ? this.store : null;
    const enc = db ? (this.encryptedStore ?? db.getEncryptedStore()) : null;
    const kindKey = db ? lookupKey(enc, "connector-kind", kind) : "";
    if (db?.hasTable("connector_items")) {
      for (const row of db.all<{ id: string }>(
        "SELECT id FROM connector_items WHERE source_kind = ?",
        kindKey,
      )) {
        itemIds.add(row.id);
      }
    }
    this.deleteItems([...itemIds]);
    // Items set aside, sealed, because they did not open when their ids changed: its own, and
    // those whose connector cannot be told, which may be its.
    if (db) {
      for (const id of deleteSetAside(db, setAsideReached(enc, kind))) itemIds.add(id);
    }

    let ramEntries = 0;
    if (kind === "screen_timeline") {
      ramEntries = this.screenTimeline?.clear() ?? 0;
      // Older builds had a table for it; nothing writes it now, but nothing may be left in it.
      if (db?.hasTable("screen_timeline")) db.run("DELETE FROM screen_timeline");
    }

    const tag = `connector:${kind}`;
    const memoryIds = this.memoryStore
      .allHistory()
      .filter((m) => m.connectorKind === kind || m.tags.some((t) => t.trim().toLowerCase() === tag))
      .map((m) => m.id);
    await this.memoryStore.forgetIds(memoryIds);
    db?.settle();
    return { kind, itemIds: [...itemIds], memoryIds, ramEntries };
  }

  /**
   * Deletes one connector item from every place it is kept (where it was set aside when ids
   * changed included, found there by an id it had then), along with any long-term note
   * recorded as coming from that item. A screen timeline entry (`ram-st-<time>`) is dropped
   * from RAM. The caller drops `memoryIds` from Recall.
   */
  async purgeItem(rawId: unknown): Promise<ConnectorPurgeResult> {
    const given = typeof rawId === "string" ? rawId.trim() : "";
    if (!given) throw new Error("A connector item id is required.");
    // An id the version before gave (from a list shown before the ids changed) names the same item.
    const enc = this.encryptedStore ?? this.store?.getEncryptedStore() ?? undefined;
    const id = enc && KINDED_ITEM_ID.test(given) ? unkindedItemId(enc, given) : given;
    const empty: ConnectorPurgeResult = { kind: null, itemIds: [], memoryIds: [], ramEntries: 0 };

    const ram = /^ram-st-(.+)$/.exec(id);
    if (ram?.[1] !== undefined) {
      const ramEntries = this.screenTimeline?.forgetAt(ram[1]) ?? 0;
      const memoryIds = this.notesSavedFrom(id);
      await this.memoryStore.forgetIds(memoryIds);
      if (memoryIds.length > 0 && this.store?.isOpen) this.store.settle();
      return { ...empty, itemIds: ramEntries > 0 ? [id] : [], memoryIds, ramEntries };
    }

    const db = this.store && this.store.isOpen ? this.store : null;
    // Set aside, sealed, when ids changed (`setItemAside`): found by the id it had then.
    const setAsideUris = new Set<string>();
    const setAside = db
      ? deleteSetAside(db, (stored) => {
          const kept = keptInSetAside(enc, stored);
          if (kept === null || !namesItem(enc, id, kept.id)) return false;
          if (kept.sourceUri !== null) setAsideUris.add(kept.sourceUri);
          return true;
        })
      : [];
    const known = this.indexedRecords.get(id);
    const row = db?.hasTable("connector_items")
      ? db.one<{ id: string; source_uri: string }>(
          "SELECT id, source_uri FROM connector_items WHERE id = ?",
          id,
        )
      : undefined;
    if (!known && !row && setAside.length === 0) {
      // The item may be gone already while a note saved after reading it is still kept.
      const memoryIds = this.notesSavedFrom(id);
      await this.memoryStore.forgetIds(memoryIds);
      if (memoryIds.length > 0) db?.settle();
      return { ...empty, memoryIds };
    }

    const sourceUris = new Set(setAsideUris);
    if (known) sourceUris.add(known.sourceUri);
    else if (row) {
      sourceUris.add(
        enc && enc.isSealedField(row.source_uri)
          ? enc.unsealField(row.source_uri, `conn:${id}:source_uri`)
          : row.source_uri,
      );
    }
    if (known || row) this.deleteItems([id]);
    const fromUri = this.memoryStore
      .allHistory()
      .filter((m) => m.connectorUri !== undefined && sourceUris.has(m.connectorUri))
      .map((m) => m.id);
    const memoryIds = [...new Set([...fromUri, ...this.notesSavedFrom(id)])];
    await this.memoryStore.forgetIds(memoryIds);
    db?.settle();
    return { ...empty, itemIds: [...(known || row ? [id] : []), ...setAside], memoryIds };
  }

  /** How many items are set aside, sealed, because they did not open when their ids changed. */
  setAsideCount(): number {
    const db = this.store && this.store.isOpen ? this.store : null;
    if (!db?.hasTable(SET_ASIDE_TABLE)) return 0;
    return Number(db.one<{ n: number }>(`SELECT count(*) AS n FROM ${SET_ASIDE_TABLE}`)?.n ?? 0);
  }

  /**
   * Deletes every item set aside when ids changed (`setItemAside`), whatever its connector, and
   * nothing else: no note, and no item kept under the id it has now. The caller asks first.
   */
  purgeSetAside(): ConnectorPurgeResult {
    const db = this.store && this.store.isOpen ? this.store : null;
    const itemIds = db ? deleteSetAside(db, () => true) : [];
    if (itemIds.length > 0) db?.settle();
    return { kind: null, itemIds, memoryIds: [], ramEntries: 0 };
  }

  /**
   * Notes saved in a conversation after this connector item was read. A note saved before the
   * item's id last changed names it by an id it had then: its plain id (before ids were keyed)
   * or the id with its kind in it (`conn-<kind>-k…`); each of those keys to this one. Notes are
   * matched this way, not rewritten: they are kept sealed in her notes file, not in her.db.
   */
  private notesSavedFrom(itemId: string): string[] {
    const enc = this.encryptedStore ?? this.store?.getEncryptedStore() ?? undefined;
    return this.memoryStore
      .allHistory()
      .filter((m) => m.connectorItemIds?.some((linked) => namesItem(enc, itemId, linked)) === true)
      .map((m) => m.id);
  }

  /**
   * Once, with encryption on: items an older version stored under another id (their plain-hash
   * id, or the keyed id with their kind in it) are moved to the id kept now (see `keyedItemId`),
   * with their sealed columns and word index, in one transaction under the write lock. An item
   * that cannot be moved (its `meta` or a column does not open) is set aside, sealed, not
   * deleted (`setItemAside`). Returns how many items were moved.
   */
  keyItemIds(): number {
    const db = this.store && this.store.isOpen ? this.store : null;
    const enc = this.encryptedStore;
    if (!db || !enc || db.wasBroughtOver(ITEM_IDS_UNKINDED)) return 0;
    let moved = 0;
    let setAside = 0;
    db.together(() => {
      // Read again under the lock: another program may have moved them meanwhile.
      if (db.wasBroughtOver(ITEM_IDS_UNKINDED)) return;
      if (!db.hasTable("connector_items")) {
        db.noteBroughtOver(ITEM_IDS_UNKINDED);
        return;
      }
      const hasWords = db.hasTable("connector_words");
      const rows = db
        .all<StoredItemRow>(
          "SELECT id, source_kind, source_uri, title, text, tags_json, metadata_json, meta FROM connector_items",
        )
        .filter((row) => !ITEM_ID.test(row.id));
      const oldIds = rows.map((row) => row.id);
      const wordsOf = new Map<string, string[]>();
      if (hasWords) {
        for (const { id, words } of db.all<{ id: string; words: string }>(
          "SELECT id, words FROM connector_words WHERE id IN (SELECT value FROM json_each(?))",
          JSON.stringify(oldIds),
        )) {
          wordsOf.set(id, [...(wordsOf.get(id) ?? []), words]);
        }
        db.deleteRowsOf("connector_words", "id", oldIds);
      }
      const movedWords = new Map<string, string[]>();
      for (const row of rows) {
        // The row's `source_kind` is a keyed digest by now; which connector it is, is in `meta`.
        const target = itemMoveTarget(enc, row);
        const words = wordsOf.get(row.id) ?? [];
        if (target === null) {
          setItemAside(db, enc, row);
          setAside += 1;
        }
        db.run("DELETE FROM connector_items WHERE id = ?", row.id);
        if (target === null) continue;
        const { id: newId, kind, meta, sealed } = target;
        db.run(
          `INSERT OR REPLACE INTO connector_items (
            id, source_kind, source_uri, title, text, tags_json, metadata_json, meta
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          newId,
          lookupKey(enc, "connector-kind", kind),
          sealed.source_uri,
          sealed.title,
          sealed.text,
          sealed.tags_json,
          sealed.metadata_json,
          sealMeta(enc, "connector_items", [newId], { ...meta }),
        );
        if (words.length > 0) movedWords.set(newId, words);
        moved += 1;
      }
      db.deleteRowsOf("connector_words", "id", [...movedWords.keys()]);
      for (const [id, rowsOfWords] of movedWords) {
        for (const words of rowsOfWords) {
          db.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", id, words);
        }
      }
      db.noteBroughtOver(ITEM_IDS_UNKINDED);
    });
    if (setAside > 0) {
      console.warn(
        `[connectors] ${setAside} stored item(s) did not open when their ids were changed; set aside, sealed, until their connector is purged (one whose connector cannot be told goes with any) or "astra connectors set-aside purge" deletes them.`,
      );
    }
    // The old ids are out of the tables; this takes them out of free pages and the side file.
    if (moved + setAside > 0) db.vacuum();
    else db.settle();
    return moved;
  }

  /** Removes connector items from the index in memory, from her.db and from its word index. */
  private deleteItems(ids: readonly string[]): void {
    for (const id of ids) this.indexedRecords.delete(id);
    const db = this.store && this.store.isOpen ? this.store : null;
    if (!db || ids.length === 0) return;
    const hasItems = db.hasTable("connector_items");
    const hasWords = db.hasTable("connector_words");
    db.together(() => {
      if (hasItems) for (const id of ids) db.run("DELETE FROM connector_items WHERE id = ?", id);
      if (hasWords) db.deleteRowsOf("connector_words", "id", ids);
    });
  }

  search(
    query: string,
    limit = 10,
    exclusionOverride?: ExclusionPolicy,
  ): MemoryConnectorRecord[] {
    const policy = exclusionOverride ?? this.exclusionPolicy;
    const tokens = tokenize(query);
    if (tokens.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));

    const candidates = new Map<string, MemoryConnectorRecord>();
    for (const rec of this.indexedRecords.values()) {
      candidates.set(rec.id, rec);
    }

    if (this.store && this.store.isOpen && this.store.hasTable("connector_items")) {
      const enc = this.encryptedStore ?? this.store.getEncryptedStore() ?? undefined;
      const ftsTokens = enc ? tokens.map((t) => enc.blindToken(t)).filter(Boolean) : tokens;
      const expr = ftsQuery(ftsTokens);
      if (expr && this.store.hasTable("connector_words")) {
        const matched = this.store.all<{ id: string }>(
          "SELECT id FROM connector_words WHERE connector_words MATCH ? LIMIT 40",
          expr,
        );
        for (const row of matched) {
          if (candidates.has(row.id)) continue;
          const item = this.store.one<{
            id: string;
            source_uri: string;
            title: string;
            text: string;
            tags_json: string;
            metadata_json: string;
            meta: string;
          }>(
            "SELECT id, source_uri, title, text, tags_json, metadata_json, meta FROM connector_items WHERE id = ?",
            row.id,
          );
          if (!item) continue;
          const itemMeta = openMeta(enc ?? null, "connector_items", [item.id], item.meta);
          // Strict with encryption on: a plaintext or foreign value is refused, not trusted.
          const decode = (val: string, ctx: string): string =>
            enc ? enc.openSealedField(val, ctx) : val;
          const decodedSourceUri = decode(item.source_uri, `conn:${item.id}:source_uri`);
          const decodedText = decode(item.text, `conn:${item.id}:text`);
          const decodedTitle = decode(item.title, `conn:${item.id}:title`);
          const decodedTagsJson = decode(item.tags_json, `conn:${item.id}:tags`);
          const decodedMetaJson = decode(item.metadata_json, `conn:${item.id}:metadata`);
          let parsedTags: string[] = [];
          try {
            const rawTags = JSON.parse(decodedTagsJson);
            if (Array.isArray(rawTags)) parsedTags = rawTags.filter((t): t is string => typeof t === "string");
          } catch {
            parsedTags = [];
          }
          let parsedMeta: Record<string, unknown> | undefined;
          try {
            const rawMeta = JSON.parse(decodedMetaJson);
            if (typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta)) {
              parsedMeta = rawMeta as Record<string, unknown>;
            }
          } catch {
            parsedMeta = undefined;
          }
          candidates.set(
            item.id,
            normalizeConnectorRecord({
              id: item.id,
              sourceKind: (metaText(itemMeta, "sourceKind") ?? "") as ConnectorKind,
              sourceUri: decodedSourceUri,
              title: decodedTitle || undefined,
              text: decodedText,
              timestamp: metaText(itemMeta, "timestamp") ?? "",
              provenanceClass: (metaText(itemMeta, "provenanceClass") ??
                "") as MemoryConnectorRecord["provenanceClass"],
              tags: parsedTags,
              ...(parsedMeta && Object.keys(parsedMeta).length > 0 ? { metadata: parsedMeta } : {}),
            }),
          );
        }
      }
    }

    const qSet = new Set(tokens);
    const scored: { rec: MemoryConnectorRecord; score: number }[] = [];
    for (const rec of candidates.values()) {
      if (this.enforceOptIn && !this.isConnectorEnabled(rec.sourceKind)) {
        continue;
      }
      if (isConnectorRecordExcluded(policy, rec)) {
        continue;
      }
      const hay = new Set(tokenize(`${rec.title ?? ""} ${rec.text} ${rec.sourceUri}`));
      let hits = 0;
      for (const t of qSet) if (hay.has(t)) hits += 1;
      if (hits > 0) scored.push({ rec, score: hits / qSet.size });
    }
    return scored
      .sort((a, b) => b.score - a.score || b.rec.timestamp.localeCompare(a.rec.timestamp))
      .slice(0, safeLimit)
      .map((entry) => entry.rec);
  }
}
