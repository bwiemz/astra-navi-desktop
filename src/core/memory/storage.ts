import { randomBytes } from "node:crypto";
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
          return;
        }
        ctx.syncToStore();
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

/** Synchronizes in-memory facts, edges, owner rules, and FTS5 trigram/word indexes to SQLite v5. */
export function syncMemoryStoreToDb(ctx: MemoryStoreContext): void {
  const db = ctx.graphDb();
  if (!db) return;
  const hasTrigrams = db.hasTable("memory_trigrams");
  const hasWords = db.hasTable("memory_words");
  const hasOwnerRules = db.hasTable("owner_rules");

  db.together(() => {
    for (const memory of ctx.memories) {
      upsertFactRow(db, ctx.encryptedStore, memory, hasWords, hasTrigrams);
    }
    for (const edge of ctx.edges) {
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

export function upsertFactRow(
  db: HerStore,
  enc: EncryptedStore | null,
  memory: Memory,
  hasWords: boolean,
  hasTrigrams: boolean,
): void {
  const provenance = inferProvenanceClass(memory);
  const storedSubject =
    enc && memory.subject
      ? enc.sealField(memory.subject, `fact:${memory.id}:subject`)
      : (memory.subject ?? "");
  const storedField =
    enc && memory.field
      ? enc.sealField(memory.field, `fact:${memory.id}:field`)
      : (memory.field ?? "");
  const storedValue =
    enc && memory.value
      ? enc.sealField(memory.value, `fact:${memory.id}:value`)
      : (memory.value ?? "");
  const storedText = enc ? enc.sealField(memory.text, `fact:${memory.id}:text`) : memory.text;
  const storedQuarantineReason =
    enc && memory.quarantineReason
      ? enc.sealField(memory.quarantineReason, `fact:${memory.id}:quarantine_reason`)
      : (memory.quarantineReason ?? null);
  // Its kind, where it came from, when it held and whether it is set aside are kept
  // together in the row's sealed `meta`: only the id is readable in the row.
  db.run(
    `INSERT OR REPLACE INTO memory_facts (id, subject, field, value, text, quarantine_reason, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    memory.id,
    storedSubject,
    storedField,
    storedValue,
    storedText,
    storedQuarantineReason,
    sealMeta(enc, "memory_facts", [memory.id], {
      kind: memory.kind,
      namespace: memory.namespace ?? "",
      provenanceClass: provenance,
      sourceTurnId: memory.sourceTurnId ?? null,
      episodeId: null,
      validFrom: memory.validFrom ?? memory.createdAt,
      validUntil: memory.validUntil ?? null,
      ingestedAt: memory.ingestedAt ?? memory.createdAt,
      invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
      quarantined: memory.quarantined ? 1 : 0,
      confidence: 1.0,
      hits: memory.hits,
    }),
  );
  const active = isActiveMemory(memory);
  if (hasWords) {
    db.run("DELETE FROM memory_words WHERE id = ?", memory.id);
    if (active) {
      const raw = searchableText(memory);
      const ftsWords = enc
        ? tokenize(raw)
            .map((t) => enc.blindToken(t))
            .filter(Boolean)
            .join(" ")
        : `${raw} ${tokenize(raw).join(" ")}`.trim();
      if (ftsWords)
        db.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", memory.id, ftsWords);
    }
  }
  if (hasTrigrams) {
    db.run("DELETE FROM memory_trigrams WHERE id = ?", memory.id);
    if (active && !enc) {
      const raw = searchableText(memory).trim();
      if (raw) db.run("INSERT INTO memory_trigrams (id, words) VALUES (?, ?)", memory.id, raw);
    }
  }
}

export function upsertEdgeRow(
  db: HerStore,
  enc: EncryptedStore | null,
  edge: BiTemporalEdge,
): void {
  const storedSource = enc
    ? enc.sealField(edge.sourceEntity, `edge:${edge.id}:source`)
    : edge.sourceEntity;
  const storedRelation = enc
    ? enc.sealField(edge.relation, `edge:${edge.id}:relation`)
    : edge.relation;
  const storedTarget = enc
    ? enc.sealField(edge.targetEntity, `edge:${edge.id}:target`)
    : edge.targetEntity;
  const storedNamespace =
    enc && edge.namespace
      ? enc.sealField(edge.namespace, `edge:${edge.id}:namespace`)
      : edge.namespace;
  db.run(
    `INSERT OR REPLACE INTO memory_edges (
      id, source_entity, relation, target_entity, fact_id, namespace, meta
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    edge.id,
    storedSource,
    storedRelation,
    storedTarget,
    edge.factId,
    storedNamespace,
    sealMeta(enc, "memory_edges", [edge.id], {
      provenanceClass: edge.provenanceClass,
      sourceTurnId: edge.sourceTurnId,
      validFrom: edge.validFrom,
      validUntil: edge.validUntil,
      ingestedAt: edge.ingestedAt,
      invalidatedByEpisodeId: edge.invalidatedByEpisodeId,
      quarantined: edge.quarantined ? 1 : 0,
      weight: edge.weight,
    }),
  );
}

export function syncSingleMemoryToDb(ctx: MemoryStoreContext, memory: Memory): void {
  const db = ctx.graphDb();
  if (!db) return;
  upsertFactRow(
    db,
    ctx.encryptedStore,
    memory,
    db.hasTable("memory_words"),
    db.hasTable("memory_trigrams"),
  );
}

/** The store rows of a reopened note; inside the caller's transaction. */
export function writeReopenedToDb(
  db: HerStore,
  enc: EncryptedStore | null,
  reopened: ReopenedNote,
): void {
  const hasWords = db.hasTable("memory_words");
  const hasTrigrams = db.hasTable("memory_trigrams");
  upsertFactRow(db, enc, reopened.memory, hasWords, hasTrigrams);
  if (reopened.cause) upsertFactRow(db, enc, reopened.cause, hasWords, hasTrigrams);
  for (const edge of reopened.edges) upsertEdgeRow(db, enc, edge);
}

/** `reopened`: notes brought back by the same step, written in the deletion's transaction. */
export function deleteFactsFromDb(
  ctx: MemoryStoreContext,
  ids: readonly string[],
  reopened: readonly ReopenedNote[] = [],
): void {
  if (ids.length === 0) return;
  const db = ctx.db && ctx.db.isOpen ? ctx.db : null;
  if (!db) return;
  const hasFacts = db.hasTable("memory_facts");
  const hasEdges = db.hasTable("memory_edges");
  const hasWords = db.hasTable("memory_words");
  const hasTrigrams = db.hasTable("memory_trigrams");
  const hasVectors = db.hasTable("memory_vectors");
  const graph = reopened.length > 0 ? ctx.graphDb() : null;
  db.together(() => {
    if (graph) for (const note of reopened) writeReopenedToDb(graph, ctx.encryptedStore, note);
    for (const id of ids) {
      if (hasFacts) db.run("DELETE FROM memory_facts WHERE id = ?", id);
      if (hasEdges) db.run("DELETE FROM memory_edges WHERE fact_id = ?", id);
      if (hasWords) db.run("DELETE FROM memory_words WHERE id = ?", id);
      if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
      if (hasVectors) db.run("DELETE FROM memory_vectors WHERE id = ?", id);
    }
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
