import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { removeSaveLeftovers } from "../durableFile.ts";
import {
  ACCEPT_LEFTOVER_OWNER_RULES_ENV,
  ACCEPT_UNSEALED_ROWS_ENV,
  acceptLeftoverOwnerRulesFromEnv,
  acceptUnsealedRowsFromEnv,
  createEncryptedPreMigrationBackup,
  EncryptedStore,
  readFileNoFollow,
  UnsealedFileRefusedError,
} from "../encryptedStore.ts";
import { searchableText, tokenize } from "../memoryText.ts";
import {
  metaFlag,
  metaNumber,
  metaText,
  openRequiredMeta,
  sealMeta,
  type RowMeta,
} from "../sealedColumns.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import { resolveDefaultEncryptedStoreOptions } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { forgetOpenedEdges } from "./openedEdges.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isGraphEdgeExcluded,
  normalizeTag,
  oneLine,
} from "./policy.ts";
import {
  describeLeftover,
  FileSchema,
  LEFTOVER_IMPORT_TAG,
  MAX_POINT_CHARS,
  MAX_POINTS,
  MemoryContractError,
  ownerRuleMeta,
  type BiTemporalEdge,
  type LeftoverImport,
  type Memory,
  type MemoryFileData,
  type MemoryStoreContext,
  type ReopenedNote,
  type SqlFactRow,
} from "./schemas.ts";
import { forgetInJournal } from "./tombstones.ts";

/** Loads persisted memories, owner rules, and graph edges, handling encrypted migration and leftovers. */
export async function loadMemoryStore(ctx: MemoryStoreContext): Promise<void> {
  if (
    !ctx.encryptedStore &&
    !ctx.db?.getEncryptedStore() &&
    existsSync(join(dirname(ctx.file), ctx.encryptedEntryName()))
  ) {
    try {
      ctx.encryptedStore = new EncryptedStore(
        resolveDefaultEncryptedStoreOptions({ dataDir: dirname(ctx.file) }),
      );
      if (ctx.db) {
        ctx.encryptedStore.registerAttachedStore(ctx.db);
      }
    } catch (error) {
      ctx.loaded = false;
      ctx.loadError = error;
      throw error;
    }
  }

  if (ctx.encryptedStore) {
    const enc = ctx.encryptedStore;
    try {
      enc.verifyKeyAccess();
      const encName = ctx.encryptedEntryName();
      let encryptedFileRead = false;
      try {
        const rawBuf = await enc.readEncrypted(encName);
        encryptedFileRead = true;
        const parsed = FileSchema.safeParse(JSON.parse(rawBuf.toString("utf8")));
        if (!parsed.success) {
          throw new Error(
            `Encrypted memory file ${encName} is not in the expected format: ${parsed.error.message}`,
          );
        }
        ctx.memories = parsed.data.memories;
        ctx.rules = parsed.data.ownerRules ?? [];
        ctx.edges = parsed.data.edges ?? [];
        if (encName !== basename(ctx.file)) {
          // A plain memory file next to the encrypted one: a crash leftover of the migration
          // (nothing new in it, cleared below), or written by an older version after a
          // downgrade, or planted by anyone who can write to the folder. It is unauthenticated,
          // so anything new in it needs the user's explicit say-so.
          await settleLeftoverPlainFile(ctx, enc);
          dropRowsNotInFile(ctx);
          return;
        }
        ctx.syncToStore();
        dropRowsNotInFile(ctx);
        ctx.loaded = true;
        ctx.loadError = null;
        return;
      } catch (error) {
        // Only a missing encrypted file means "not migrated yet"; any other ENOENT (the
        // folder vanishing mid-write) must not reach the ungated migration below.
        if (encryptedFileRead || (error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      let legacyBytes: Buffer;
      try {
        legacyBytes = await readFileNoFollow(ctx.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          ctx.loaded = true;
          ctx.loadError = null;
          return;
        }
        throw error;
      }
      if (encName !== basename(ctx.file) && !plainCopyIsHers(enc, ctx.file, legacyBytes)) {
        // There is no encrypted memory, and a plain memory file that is not the one an older
        // version left when her data was first sealed (`sealedSince.ts`): written after a
        // downgrade, or planted in place of hers. It is a leftover beside an empty memory,
        // never her notes as they stand: refused untouched, or with the user's say-so
        // brought in as imported, untrusted notes.
        ctx.memories = [];
        ctx.rules = [];
        ctx.edges = [];
        await settleLeftoverPlainFile(ctx, enc);
        return;
      }
      // Backward-compatible migration from legacy plaintext memory.json
      const { sourceBytes } = await createEncryptedPreMigrationBackup("memory", ctx.file, enc);
      const legacyRaw = sourceBytes.toString("utf8");
      const parsed = FileSchema.safeParse(JSON.parse(legacyRaw));
      if (!parsed.success) {
        throw new Error(
          `Memory file ${ctx.file} is not in the expected format: ${parsed.error.message}`,
        );
      }
      ctx.memories = parsed.data.memories;
      ctx.rules = parsed.data.ownerRules ?? [];
      ctx.edges = parsed.data.edges ?? [];
      ctx.syncToStore();
      dropRowsNotInFile(ctx);
      ctx.loaded = true;
      ctx.loadError = null;
      await ctx.persist();
      const verifiedBuf = await enc.readEncrypted(encName);
      const verifiedParsed = FileSchema.safeParse(JSON.parse(verifiedBuf.toString("utf8")));
      if (!verifiedParsed.success) {
        throw new Error(
          `Encrypted memory verification failed for ${encName}: ${verifiedParsed.error.message}`,
        );
      }
      ctx.db?.vacuum({ strict: true });
      if (encName !== basename(ctx.file)) {
        noteBroughtIn(enc, ctx.file);
        await rm(ctx.file, { force: true });
        await removeSaveLeftovers(ctx.file);
      }
      return;
    } catch (error) {
      ctx.loaded = false;
      ctx.loadError = error;
      throw error;
    }
  }

  try {
    let raw: string;
    try {
      raw = (await readFileNoFollow(ctx.file)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        ctx.loaded = true;
        ctx.loadError = null;
        return;
      }
      throw error;
    }
    const parsed = FileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      // Never silently start empty over an unreadable file: the next save would erase it.
      throw new Error(
        `Memory file ${ctx.file} is not in the expected format: ${parsed.error.message}`,
      );
    }
    ctx.memories = parsed.data.memories;
    ctx.rules = parsed.data.ownerRules ?? [];
    ctx.edges = parsed.data.edges ?? [];
    ctx.syncToStore();
    dropRowsNotInFile(ctx);
    ctx.loaded = true;
    ctx.loadError = null;
  } catch (error) {
    ctx.loaded = false;
    ctx.loadError = error;
    throw error;
  }
}

/** The plain memory file left next to the encrypted one, or null when there is none. */
async function readLeftoverPlainFile(file: string): Promise<{
  data: MemoryFileData;
  bytes: Buffer;
} | null> {
  let bytes: Buffer;
  try {
    bytes = await readFileNoFollow(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    json = undefined;
  }
  const parsed = FileSchema.safeParse(json);
  if (!parsed.success) {
    // Refuse loudly rather than back it up and delete it: it may hold notes made meanwhile.
    throw new Error(
      `Memory file ${file} exists next to the encrypted memory but is not in the expected format; it was left untouched. Move it aside to continue.`,
    );
  }
  return { data: parsed.data, bytes };
}

/**
 * Deals with a plain memory file beside her encrypted notes (`ctx.memories` as loaded; none
 * when there is no encrypted memory), then finishes loading. What it holds that her notes do
 * not is refused (`UnsealedFileRefusedError`, the file untouched) unless the user accepts
 * it, and then comes in as imported, untrusted notes; owner rules need their own say-so.
 * A file holding nothing new is removed: the one an older version left when her data was
 * first sealed with a sealed copy of it kept first, as before; any other without one, since
 * it adds nothing and is not hers to keep a copy of.
 */
async function settleLeftoverPlainFile(ctx: MemoryStoreContext, enc: EncryptedStore): Promise<void> {
  const leftover = await readLeftoverPlainFile(ctx.file);
  const plan = leftover ? planLeftoverImport(ctx, leftover.data) : null;
  let imported: LeftoverImport | null = null;
  let keepLeftover = false;
  if (plan && plan.notes.length + plan.rules.length + plan.edges.length > 0) {
    const accepted = ctx.acceptUnsealedRows ?? acceptUnsealedRowsFromEnv();
    const adoptRules =
      accepted && (ctx.acceptLeftoverOwnerRules ?? acceptLeftoverOwnerRulesFromEnv());
    if (!accepted && plan.notes.length + plan.edges.length > 0) {
      notePlainCopyLeft(enc, ctx.file);
      throw new UnsealedFileRefusedError(
        basename(ctx.file),
        describeLeftover(plan),
        plan.rules.length > 0
          ? `Owner rules in it are only adopted with ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 as well.`
          : undefined,
      );
    }
    if (accepted) {
      applyLeftoverImport(ctx, plan, adoptRules);
      imported = plan;
    } else {
      console.warn(
        `[memory] "${basename(ctx.file)}" is not encrypted and holds ${plan.rules.length} owner rule(s) that were not adopted; it was left untouched. Start once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 and ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 to adopt them, or move the file out of the folder.`,
      );
    }
    // Owner rules not adopted stay in the file, for the user to decide on.
    keepLeftover = plan.rules.length > 0 && !adoptRules;
  }
  ctx.syncToStore();
  ctx.loaded = true;
  ctx.loadError = null;
  if (imported !== null) {
    await ctx.persist();
  }
  if (!leftover) return;
  if (keepLeftover) {
    notePlainCopyLeft(enc, ctx.file);
    return;
  }
  // Hers, or accepted by the user: a sealed copy is kept, as of any older file brought over.
  if (imported !== null || plainCopyIsHers(enc, ctx.file, leftover.bytes)) {
    try {
      await createEncryptedPreMigrationBackup("memory", ctx.file, enc);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
    }
    noteBroughtIn(enc, ctx.file);
  }
  await rm(ctx.file, { force: true });
  await removeSaveLeftovers(ctx.file);
}

/**
 * What a leftover plain memory file holds that the encrypted memory does not. Nothing in it
 * may replace or attach to an existing note: a note whose id is taken is added under a new
 * id, and every note and graph edge is marked as imported and untrusted (the file is
 * unauthenticated, whatever it claims about itself).
 */
function planLeftoverImport(ctx: MemoryStoreContext, leftover: MemoryFileData): LeftoverImport {
  const usedIds = new Set(ctx.memories.map((m) => m.id));
  // A note saying what an existing note already says adds nothing: the crash leftover of
  // the migration itself, or a note imported before (if the file could not be removed).
  const said = (m: Pick<Memory, "kind" | "text">): string => `${m.kind}\u0000${m.text}`;
  const known = new Set(ctx.memories.map(said));
  const notes: Memory[] = [];
  /** Leftover note id to the id it is imported under. */
  const importedIds = new Map<string, string>();
  let conflicting = 0;
  for (const memory of leftover.memories) {
    if (known.has(said(memory))) continue;
    known.add(said(memory));
    let id = memory.id;
    if (usedIds.has(id)) {
      conflicting += 1;
      do id = randomBytes(4).toString("hex");
      while (usedIds.has(id));
    }
    usedIds.add(id);
    importedIds.set(memory.id, id);
    // Marked the way other imports are (untrusted, tainted, kept on this machine), whatever
    // the file claims: an older version's notes and planted ones look the same.
    const note: Memory = {
      ...memory,
      id,
      tags: [...new Set([...memory.tags, LEFTOVER_IMPORT_TAG])],
      source: "imported",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      visibility: "private",
    };
    // It may not pin itself into every prompt, or claim another device or a connector.
    delete note.pinned;
    delete note.syncOriginNodeId;
    delete note.connectorKind;
    delete note.connectorUri;
    notes.push(note);
  }
  // A rule whose id is taken is never a replacement; only new rules count.
  const ruleIds = new Set(ctx.rules.map((r) => r.id));
  const rules = (leftover.ownerRules ?? []).filter((rule) => !ruleIds.has(rule.id));
  // Edges come along only with their own imported note (or none), never onto existing ones.
  const edgeIds = new Set(ctx.edges.map((e) => e.id));
  const edges: BiTemporalEdge[] = [];
  for (const edge of leftover.edges ?? []) {
    if (edgeIds.has(edge.id)) continue;
    const factId = edge.factId === null ? null : (importedIds.get(edge.factId) ?? undefined);
    if (factId === undefined) continue;
    edges.push({ ...edge, factId, provenanceClass: "imported" });
  }
  return { notes, conflicting, rules, edges };
}

function applyLeftoverImport(
  ctx: MemoryStoreContext,
  plan: LeftoverImport,
  adoptRules: boolean,
): void {
  ctx.memories.push(...plan.notes);
  ctx.edges.push(...plan.edges);
  if (adoptRules) ctx.rules.push(...plan.rules);
  const ruleNote =
    plan.rules.length === 0
      ? "no owner rules"
      : adoptRules
        ? `${plan.rules.length} owner rule(s) adopted (${plan.rules.map((r) => r.id).join(", ")})`
        : `${plan.rules.length} owner rule(s) NOT adopted and left in the file (set ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 as well to adopt them)`;
  console.warn(
    `[memory] ${ACCEPT_UNSEALED_ROWS_ENV}=1: imported from "${basename(ctx.file)}" ${plan.notes.length} note(s) as new notes tagged "${LEFTOVER_IMPORT_TAG}" (${plan.notes.map((m) => m.id).join(", ") || "none"}; ${plan.conflicting} shared an id with an existing note, which was kept), ${plan.edges.length} graph edge(s), ${ruleNote}.`,
  );
}

/**
 * Goes up when a note or an edge is made into rows in another way than by `tokenize` and
 * `searchableText`, whose own changes show in what `rowDigest` is made of.
 */
const ROW_FORM = 1;

/** The digest kept in a row's sealed `meta`: what the row was made of, and what was stored for it. */
function rowDigest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify([ROW_FORM, ...parts])).digest("base64");
}

/** The `meta` of a row, or null when it cannot be read (damaged, or not this row's). */
function readableMeta(
  enc: EncryptedStore | null,
  table: "memory_facts" | "memory_edges",
  id: string,
  stored: string,
): RowMeta | null {
  try {
    return openRequiredMeta(enc, table, [id], stored);
  } catch {
    return null;
  }
}

interface FactCells {
  subject: string;
  field: string;
  value: string;
  text: string;
  quarantine_reason: string | null;
}

/** What the word index and the trigram index hold for a note; null: no row. */
interface FactIndexRows {
  words: string | null;
  trigrams: string | null;
}

/** A note as it goes into `memory_facts` and the two indexes, before anything of it is sealed. */
interface FactForm {
  cells: FactCells;
  meta: Record<string, unknown>;
  /** The text the indexes are made of and its words, or null for a note no search may find. */
  indexed: { raw: string; words: string[] } | null;
}

function factForm(memory: Memory): FactForm {
  const raw = isActiveMemory(memory) ? searchableText(memory) : null;
  return {
    cells: {
      subject: memory.subject ?? "",
      field: memory.field ?? "",
      value: memory.value ?? "",
      text: memory.text,
      quarantine_reason: memory.quarantineReason ?? null,
    },
    // Its kind, where it came from, when it held and whether it is set aside are kept
    // together in the row's sealed `meta`: only the id is readable in the row.
    meta: {
      kind: memory.kind,
      namespace: memory.namespace ?? "",
      provenanceClass: inferProvenanceClass(memory),
      sourceTurnId: memory.sourceTurnId ?? null,
      episodeId: null,
      validFrom: memory.validFrom ?? memory.createdAt,
      validUntil: memory.validUntil ?? null,
      ingestedAt: memory.ingestedAt ?? memory.createdAt,
      invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
      quarantined: memory.quarantined ? 1 : 0,
      confidence: 1.0,
      hits: memory.hits,
    },
    indexed: raw === null ? null : { raw, words: tokenize(raw) },
  };
}

function factDigest(form: FactForm, stored: FactCells, index: FactIndexRows): string {
  const cells = (from: FactCells): (string | null)[] => [
    from.subject,
    from.field,
    from.value,
    from.text,
    from.quarantine_reason,
  ];
  return rowDigest([cells(form.cells), form.indexed, cells(stored), index.words, index.trigrams]);
}

function writeFactRow(
  db: HerStore,
  enc: EncryptedStore | null,
  memory: Memory,
  form: FactForm,
  hasWords: boolean,
  hasTrigrams: boolean,
): void {
  const sealed = (text: string, column: string): string =>
    enc && text ? enc.sealField(text, `fact:${memory.id}:${column}`) : text;
  const { cells, indexed } = form;
  const stored: FactCells = {
    subject: sealed(cells.subject, "subject"),
    field: sealed(cells.field, "field"),
    value: sealed(cells.value, "value"),
    text: enc ? enc.sealField(cells.text, `fact:${memory.id}:text`) : cells.text,
    quarantine_reason:
      cells.quarantine_reason === null
        ? null
        : sealed(cells.quarantine_reason, "quarantine_reason"),
  };
  const index: FactIndexRows = { words: null, trigrams: null };
  if (indexed && hasWords) {
    const words = enc
      ? indexed.words
          .map((t) => enc.blindToken(t))
          .filter(Boolean)
          .join(" ")
      : `${indexed.raw} ${indexed.words.join(" ")}`.trim();
    index.words = words || null;
  }
  if (indexed && hasTrigrams && !enc) index.trigrams = indexed.raw.trim() || null;
  db.run(
    `INSERT OR REPLACE INTO memory_facts (id, subject, field, value, text, quarantine_reason, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    memory.id,
    stored.subject,
    stored.field,
    stored.value,
    stored.text,
    stored.quarantine_reason,
    sealMeta(enc, "memory_facts", [memory.id], {
      ...form.meta,
      rowDigest: factDigest(form, stored, index),
    }),
  );
  if (index.words !== null) {
    db.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", memory.id, index.words);
  }
  if (index.trigrams !== null) {
    db.run("INSERT INTO memory_trigrams (id, words) VALUES (?, ?)", memory.id, index.trigrams);
  }
}

/** Writes the rows of `memories`, and what the two indexes hold for them. */
export function upsertFactRows(
  db: HerStore,
  enc: EncryptedStore | null,
  memories: readonly Memory[],
): void {
  if (memories.length === 0) return;
  const hasWords = db.hasTable("memory_words");
  const hasTrigrams = db.hasTable("memory_trigrams");
  const ids = memories.map((memory) => memory.id);
  if (hasWords) db.deleteRowsOf("memory_words", "id", ids);
  if (hasTrigrams) db.deleteRowsOf("memory_trigrams", "id", ids);
  for (const memory of memories) {
    writeFactRow(db, enc, memory, factForm(memory), hasWords, hasTrigrams);
  }
}

/** What an index holds for each note: null for one it has more than one row of. */
function indexRowsById(
  db: HerStore,
  table: "memory_words" | "memory_trigrams",
): Map<string, string | null> {
  const rows = new Map<string, string | null>();
  for (const row of db.all<{ id: string; words: string }>(`SELECT id, words FROM ${table}`)) {
    rows.set(row.id, rows.has(row.id) ? null : row.words);
  }
  return rows;
}

/** The notes whose rows are not, to the letter, what `upsertFactRows` once wrote for them. */
function factsToWrite(
  db: HerStore,
  enc: EncryptedStore | null,
  memories: readonly Memory[],
): Memory[] {
  const rows = new Map(
    db
      .all<FactCells & { id: string; meta: string }>(
        "SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts",
      )
      .map((row) => [row.id, row]),
  );
  const words = db.hasTable("memory_words") ? indexRowsById(db, "memory_words") : null;
  const trigrams = db.hasTable("memory_trigrams") ? indexRowsById(db, "memory_trigrams") : null;
  return memories.filter((memory) => {
    const row = rows.get(memory.id);
    const wordsRow = words?.get(memory.id);
    const trigramsRow = trigrams?.get(memory.id);
    if (!row || wordsRow === null || trigramsRow === null) return true;
    const meta = readableMeta(enc, "memory_facts", memory.id, row.meta);
    if (!meta) return true;
    const form = factForm(memory);
    const digest = factDigest(form, row, {
      words: wordsRow ?? null,
      trigrams: trigramsRow ?? null,
    });
    return JSON.stringify(meta) !== JSON.stringify({ ...form.meta, rowDigest: digest });
  });
}

interface EdgeCells {
  source_entity: string;
  relation: string;
  target_entity: string;
  fact_id: string | null;
  namespace: string;
}

function edgeMeta(edge: BiTemporalEdge, stored: EdgeCells): Record<string, unknown> {
  return {
    provenanceClass: edge.provenanceClass,
    sourceTurnId: edge.sourceTurnId,
    validFrom: edge.validFrom,
    validUntil: edge.validUntil,
    ingestedAt: edge.ingestedAt,
    invalidatedByEpisodeId: edge.invalidatedByEpisodeId,
    quarantined: edge.quarantined ? 1 : 0,
    weight: edge.weight,
    rowDigest: rowDigest([
      [edge.sourceEntity, edge.relation, edge.targetEntity, edge.factId, edge.namespace],
      [
        stored.source_entity,
        stored.relation,
        stored.target_entity,
        stored.fact_id,
        stored.namespace,
      ],
    ]),
  };
}

export function upsertEdgeRow(
  db: HerStore,
  enc: EncryptedStore | null,
  edge: BiTemporalEdge,
): void {
  const sealed = (text: string, column: string): string =>
    enc ? enc.sealField(text, `edge:${edge.id}:${column}`) : text;
  const stored: EdgeCells = {
    source_entity: sealed(edge.sourceEntity, "source"),
    relation: sealed(edge.relation, "relation"),
    target_entity: sealed(edge.targetEntity, "target"),
    fact_id: edge.factId,
    namespace: edge.namespace ? sealed(edge.namespace, "namespace") : edge.namespace,
  };
  db.run(
    `INSERT OR REPLACE INTO memory_edges (
      id, source_entity, relation, target_entity, fact_id, namespace, meta
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    edge.id,
    stored.source_entity,
    stored.relation,
    stored.target_entity,
    stored.fact_id,
    stored.namespace,
    sealMeta(enc, "memory_edges", [edge.id], edgeMeta(edge, stored)),
  );
}

/** The edges whose row is not, to the letter, what `upsertEdgeRow` once wrote for it. */
function edgesToWrite(
  db: HerStore,
  enc: EncryptedStore | null,
  edges: readonly BiTemporalEdge[],
): BiTemporalEdge[] {
  const rows = new Map(
    db
      .all<EdgeCells & { id: string; meta: string }>(
        "SELECT id, source_entity, relation, target_entity, fact_id, namespace, meta FROM memory_edges",
      )
      .map((row) => [row.id, row]),
  );
  return edges.filter((edge) => {
    const row = rows.get(edge.id);
    const meta = row ? readableMeta(enc, "memory_edges", edge.id, row.meta) : null;
    return !row || !meta || JSON.stringify(meta) !== JSON.stringify(edgeMeta(edge, row));
  });
}

/**
 * Brings the rows of facts, edges, owner rules and the two search indexes in her.db to what the
 * sealed note file says. A row that already is what would be written is left as it is, so a
 * start costs a read of the rows and not a new seal of every one; a row that is missing, of an
 * older version, damaged or changed by anything else is written again. A row the file does not
 * name stays: `dropRowsNotInFile`.
 */
export function syncMemoryStoreToDb(ctx: MemoryStoreContext): void {
  const db = ctx.graphDb();
  if (!db) return;
  const hasOwnerRules = db.hasTable("owner_rules");

  /** One row an id: should the file name one twice, the last stands. */
  const lastOfEach = <Item extends { id: string }>(items: readonly Item[]): Item[] => [
    ...new Map(items.map((item) => [item.id, item])).values(),
  ];
  const memories = lastOfEach(ctx.memories);
  const edges = lastOfEach(ctx.edges);

  db.together(() => {
    upsertFactRows(db, ctx.encryptedStore, factsToWrite(db, ctx.encryptedStore, memories));
    for (const edge of edgesToWrite(db, ctx.encryptedStore, edges)) {
      upsertEdgeRow(db, ctx.encryptedStore, edge);
    }
    if (hasOwnerRules) {
      const enc = ctx.encryptedStore;
      db.run("DELETE FROM owner_rules");
      for (const rule of ctx.rules) {
        const storedText = enc ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`) : rule.text;
        db.run(
          "INSERT INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
          rule.id,
          storedText,
          sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
        );
      }
    }
  });
}

/** Where her.db has rows of a note, under the note's own id. */
export const NOTE_TABLES = ["memory_facts", "memory_words", "memory_trigrams", "memory_vectors"] as const;

/**
 * Deletes what her.db has of notes and edges that the note file does not name: an erasure that did
 * not reach the row, or a save that ended before the file was written. Nothing else would: an
 * erasure by a word looks through what the file names, while an edge is served from its row.
 *
 * Only for a file read a moment ago, never for a store that has been open for a while (another
 * program may have written since) nor where there was no file: the rows may be all that is left
 * of her notes, so they stay for as long as there is none. Once a new note has made a file, that
 * is what she knows, and the next start clears them: no erasure would find them there. A row that
 * another program is writing right now is back from the file at the next start.
 */
function dropRowsNotInFile(ctx: MemoryStoreContext): void {
  const db = ctx.graphDb();
  if (!db) return;
  const strays = (
    table: "memory_facts" | "memory_edges",
    named: readonly { id: string }[],
  ): string[] => {
    const ids = new Set(named.map((item) => item.id));
    return db
      .all<{ id: string }>(`SELECT id FROM ${table}`)
      .map((row) => row.id)
      .filter((id) => !ids.has(id));
  };
  const notes = strays("memory_facts", ctx.memories);
  const edges = strays("memory_edges", ctx.edges);
  if (notes.length === 0 && edges.length === 0) return;
  db.together(() => {
    for (const table of NOTE_TABLES) if (db.hasTable(table)) db.deleteRowsOf(table, "id", notes);
    db.deleteRowsOf("memory_edges", "id", edges);
  });
  forgetOpenedEdges(db);
  db.vacuum();
}

export function syncSingleMemoryToDb(ctx: MemoryStoreContext, memory: Memory): void {
  const db = ctx.graphDb();
  if (!db) return;
  upsertFactRows(db, ctx.encryptedStore, [memory]);
}

/** The store rows of a reopened note; inside the caller's transaction. */
export function writeReopenedToDb(
  db: HerStore,
  enc: EncryptedStore | null,
  reopened: ReopenedNote,
): void {
  upsertFactRows(db, enc, [reopened.memory, ...(reopened.cause ? [reopened.cause] : [])]);
  for (const edge of reopened.edges) upsertEdgeRow(db, enc, edge);
}

/**
 * Every row her.db has of the notes `ids`: fact, edges, vectors and both search indexes. Her
 * journal keeps that she had learned something, without what.
 */
export function deleteRowsOfNotes(db: HerStore, ids: readonly string[]): void {
  if (ids.length > 0) {
    const forgotten = new Set(ids);
    forgetInJournal(db, (id) => forgotten.has(id));
  }
  for (const table of NOTE_TABLES) if (db.hasTable(table)) db.deleteRowsOf(table, "id", ids);
  if (db.hasTable("memory_edges")) db.deleteRowsOf("memory_edges", "fact_id", ids);
  forgetOpenedEdges(db);
}

/** How many vectors her.db has of the notes `ids`: an erasure says how many it took out. */
export function countVectorRowsOfNotes(db: HerStore, ids: readonly string[]): number {
  if (ids.length === 0 || !db.hasTable("memory_vectors")) return 0;
  const row = db.one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM memory_vectors WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids),
  );
  return Number(row?.c ?? 0);
}

/**
 * `reopened` are notes brought back by the same step, `less` ones that lost some of their words:
 * both are written in the deletion's transaction.
 */
export function deleteFactsFromDb(
  ctx: MemoryStoreContext,
  ids: readonly string[],
  reopened: readonly ReopenedNote[] = [],
  less: readonly Memory[] = [],
): void {
  if (ids.length === 0 && less.length === 0) return;
  const db = ctx.db && ctx.db.isOpen ? ctx.db : null;
  if (!db) return;
  const graph = reopened.length + less.length > 0 ? ctx.graphDb() : null;
  db.together(() => {
    if (graph) for (const note of reopened) writeReopenedToDb(graph, ctx.encryptedStore, note);
    if (graph) upsertFactRows(graph, ctx.encryptedStore, less);
    deleteRowsOfNotes(db, ids);
  });
  db.vacuum();
}

/** Reads SQLite v5 `memory_facts` directly for audit/verification tests. */
export function sqlFactsSnapshotFromDb(
  db: HerStore | null,
  enc: EncryptedStore | null,
): SqlFactRow[] {
  if (!db) return [];
  return db
    .all<{
      id: string;
      subject: string;
      field: string;
      value: string;
      text: string;
      quarantine_reason: string | null;
      meta: string;
    }>("SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts")
    .map((row): SqlFactRow => {
      const meta: RowMeta = openRequiredMeta(enc, "memory_facts", [row.id], row.meta);
      return {
        id: row.id,
        kind: metaText(meta, "kind") ?? "",
        subject: row.subject,
        field: row.field,
        value: row.value,
        text: row.text,
        namespace: metaText(meta, "namespace") ?? "",
        provenance_class: metaText(meta, "provenanceClass") ?? "",
        source_turn_id: metaText(meta, "sourceTurnId"),
        valid_from: metaText(meta, "validFrom") ?? "",
        valid_until: metaText(meta, "validUntil"),
        ingested_at: metaText(meta, "ingestedAt") ?? "",
        invalidated_by_episode_id: metaNumber(meta, "invalidatedByEpisodeId"),
        quarantined: metaFlag(meta, "quarantined") ? 1 : 0,
        quarantine_reason: row.quarantine_reason,
        hits: metaNumber(meta, "hits") ?? 0,
      };
    })
    .sort(
      (a, b) =>
        (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/**
 * Applies a validated external record (from encrypted peer sync or open bundle import),
 * enforcing unconditional poison screening, exclusion policy checks, and `owner_direct`/pinned
 * downgrade protection while preserving bi-temporal fields.
 */
export async function applyExternalRecordMutation(
  ctx: MemoryStoreContext,
  record: Memory,
  options: { allowOverwriteProtected?: boolean } = {},
): Promise<Memory> {
  ctx.assertWritable();
  const poison = detectMemoryPoisoning(record.text, [
    ...record.points,
    ...(record.reason ? [record.reason] : []),
    ...(record.sourceExcerpt ? [record.sourceExcerpt] : []),
    ...(record.subject ? [record.subject] : []),
    ...(record.field ? [record.field] : []),
    ...(record.value ? [record.value] : []),
  ]);
  if (poison.poisoned) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `Blocked suspected memory poisoning (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
    );
  }
  if (
    ctx.exclusionPolicy?.isMemoryExcluded({
      sourceExcerpt: record.sourceExcerpt,
      tags: record.tags,
      text: record.text,
      points: record.points,
      reason: record.reason,
      value: record.value,
      subject: record.subject,
      field: record.field,
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked applying external memory matching ExclusionPolicy.",
    );
  }
  const incomingProv = inferProvenanceClass(record);
  if (incomingProv === "outside_tainted") {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Blocked applying outside_tainted record.",
    );
  }

  const cleanText = oneLine(record.text);
  if (!cleanText) {
    throw new Error("A memory needs some text.");
  }

  const nowMs = Date.now();
  const validUntilMs =
    record.validUntil !== undefined && record.validUntil !== null
      ? Date.parse(record.validUntil)
      : Number.POSITIVE_INFINITY;
  const recordActiveForSlot =
    isActiveMemory(record) ||
    (record.validUntil !== undefined &&
      record.validUntil !== null &&
      (!Number.isFinite(validUntilMs) || validUntilMs > nowMs));

  const existingById = ctx.memories.find((m) => m.id === record.id);
  const existingBySlot =
    record.subject && record.field && recordActiveForSlot
      ? ctx.memories.find(
          (m) =>
            isActiveMemory(m) &&
            m.subject === record.subject &&
            m.field === record.field &&
            (m.namespace ?? "") === (record.namespace ?? "") &&
            m.id !== record.id,
        )
      : undefined;

  for (const target of [existingById, existingBySlot]) {
    if (!target) continue;
    const existingProv = inferProvenanceClass(target);
    const isProtected = existingProv === "owner_direct" || target.pinned === true;
    if (isProtected && !options.allowOverwriteProtected) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        `Cannot overwrite, unpin, or downgrade protected (${existingProv}) memory "${target.id}" from external (${incomingProv}) record.`,
      );
    }
  }

  const next: Memory = {
    ...record,
    text: cleanText,
    points: record.points
      .map((p) => oneLine(p).slice(0, MAX_POINT_CHARS))
      .filter(Boolean)
      .slice(0, MAX_POINTS),
    tags: [...new Set(record.tags.map((t) => normalizeTag(t)).filter(Boolean))],
    provenanceClass: incomingProv,
    validFrom: record.validFrom ?? record.createdAt,
    validUntil: record.validUntil ?? null,
    ingestedAt: record.ingestedAt ?? record.createdAt,
    invalidatedByEpisodeId: record.invalidatedByEpisodeId ?? null,
  };

  if (existingById) {
    const idx = ctx.memories.indexOf(existingById);
    if (idx >= 0) ctx.memories[idx] = next;
  } else {
    ctx.memories.push(next);
  }
  syncSingleMemoryToDb(ctx, next);
  await ctx.persist();
  return next;
}

/** Restores a bi-temporal graph edge during bundle import without bypassing taint or exclusion checks. */
export async function restoreEdgeRecordMutation(
  ctx: MemoryStoreContext,
  edge: BiTemporalEdge,
): Promise<BiTemporalEdge> {
  ctx.assertWritable();
  if (edge.provenanceClass === "outside_tainted" || edge.quarantined) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Blocked importing outside_tainted or quarantined graph edge.",
    );
  }
  if (isGraphEdgeExcluded(ctx.exclusionPolicy, edge)) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked restoring graph edge matching ExclusionPolicy.",
    );
  }
  const existingIdx = ctx.edges.findIndex((e) => e.id === edge.id);
  if (existingIdx >= 0) {
    ctx.edges[existingIdx] = { ...edge };
  } else {
    ctx.edges.push({ ...edge });
  }
  const db = ctx.graphDb();
  if (db) {
    upsertEdgeRow(db, ctx.encryptedStore, edge);
  }
  await ctx.persist();
  return { ...edge };
}
