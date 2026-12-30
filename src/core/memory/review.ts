import { randomBytes } from "node:crypto";
import {
  applyArchivedErasures,
  findArchivedErasures,
  type ArchivedErasures,
} from "../archivedTurns.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { withoutExcerpt, withoutWhatWasMade } from "./madeOf.ts";
import {
  compileErasureTokenMatcher,
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  isProtectedNote,
  normalizeEntity,
  normalizeField,
  oneLine,
} from "./policy.ts";
import { withoutSecrets } from "../secrets.ts";
import { recordDreamingTombstonesInDb } from "./tombstones.ts";
import {
  ACTR_RESTORED_SENTINEL,
  MemoryContractError,
  REVIEW_QUESTIONS,
  SET_ASIDE_KEEP_MS,
  setAsideExpired,
  type BiTemporalEdge,
  type ForgetOptions,
  type Memory,
  type MemoryKind,
  type MemoryStoreContext,
  type ReopenedNote,
  type ReviewCode,
  type SetAsideInput,
} from "./schemas.ts";
import {
  deleteFactsFromDb,
  syncSingleMemoryToDb,
  upsertEdgeRow,
  countVectorRowsOfNotes,
  deleteRowsOfNotes,
  upsertFactRows,
  writeReopenedToDb,
} from "./storage.ts";

/**
 * Stores an untrusted `outside_tainted` candidate strictly inside selective quarantine
 * (never active memory, never in `all()` / `snapshot()` / `Recall`), enabling audit & review.
 */
export async function quarantineTaintedCandidateMutation(
  ctx: MemoryStoreContext,
  input: {
    kind: MemoryKind;
    text: string;
    reason: string;
    sourceTurnId?: string;
    namespace?: string;
    at?: string;
  },
): Promise<Memory> {
  ctx.assertWritable();
  const text = oneLine(input.text);
  if (text.length === 0) throw new Error("A memory needs some text.");
  const now = input.at ?? new Date().toISOString();
  const memory: Memory = {
    id: randomBytes(4).toString("hex"),
    kind: input.kind,
    text,
    points: [],
    tags: ["quarantined"],
    createdAt: now,
    updatedAt: now,
    hits: 0,
    provenanceClass: "outside_tainted",
    validFrom: now,
    validUntil: null,
    ingestedAt: now,
    invalidatedByEpisodeId: null,
    ...(input.sourceTurnId ? { sourceTurnId: input.sourceTurnId } : {}),
    ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    quarantined: true,
    quarantineReason: oneLine(input.reason).slice(0, 240),
  };
  ctx.memories.push(memory);
  syncSingleMemoryToDb(ctx, memory);
  await ctx.persist();
  return memory;
}

/**
 * Bi-temporally invalidates a fact and its linked edges without erasing belief lineage. With
 * `setAside` the note is set aside: what invalidating it changed is kept with it, so
 * `restoreSetAside` can bring it back as it was (until `SET_ASIDE_KEEP_DAYS` have passed).
 */
export async function invalidateFactMutation(
  ctx: MemoryStoreContext,
  id: string,
  options: {
    episodeId?: number | null;
    supersededById?: string | null;
    at?: string;
    readOutsideText?: boolean;
    ownerConfirmed?: boolean;
    setAside?: SetAsideInput;
  } = {},
): Promise<boolean> {
  ctx.assertWritable();
  if (ctx.rules.some((r) => r.id === id)) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules cannot be invalidated via memory tools.",
    );
  }
  if (options.readOutsideText === true && options.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Cannot invalidate facts on a readOutsideText-tainted turn without explicit owner confirmation.",
    );
  }
  const memory = ctx.memories.find((m) => m.id === id);
  if (!memory) return false;
  if (memory.validUntil !== undefined && memory.validUntil !== null) return false;
  const at = options.at ?? new Date().toISOString();
  const priorUpdatedAt = memory.updatedAt;
  const priorInvalidatedByEpisodeId = memory.invalidatedByEpisodeId ?? null;
  memory.validUntil = at;
  memory.invalidatedByEpisodeId = options.episodeId ?? null;
  if (options.supersededById !== undefined) {
    memory.supersededById = options.supersededById;
  } else if (options.setAside?.causeId) {
    memory.supersededById = options.setAside.causeId;
  }
  memory.updatedAt = at;
  // A closed note is not waiting on him; if it comes back it must not come back hidden.
  delete memory.heldForReview;

  const touchedEdges: BiTemporalEdge[] = [];
  for (const edge of ctx.edges) {
    if (edge.factId === id && edge.validUntil === null) {
      edge.validUntil = at;
      edge.invalidatedByEpisodeId = options.episodeId ?? null;
      touchedEdges.push(edge);
    }
  }
  if (options.setAside) {
    const { by, how, causeId, gaveCause } = options.setAside;
    memory.setAside = {
      by,
      how,
      causeId,
      at,
      episodeId: options.episodeId ?? null,
      priorUpdatedAt,
      priorInvalidatedByEpisodeId,
      edgeIds: touchedEdges.map((edge) => edge.id),
      ...(gaveCause ? { gaveCause: { hits: gaveCause.hits, tags: [...gaveCause.tags] } } : {}),
    };
  }

  const db = ctx.graphDb();
  if (db) {
    db.together(() => {
      upsertFactRows(db, ctx.encryptedStore, [memory]);
      for (const edge of touchedEdges) {
        upsertEdgeRow(db, ctx.encryptedStore, edge);
      }
    });
    db.settle();
  }
  // Closing this note may leave a held guess with nothing it is waiting on.
  await ctx.releaseOrphanedHolds();
  await ctx.persist();
  return true;
}

/** Selectively quarantines a memory and its edges, immediately dropping it from active search. */
export async function quarantineMutation(
  ctx: MemoryStoreContext,
  id: string,
  reason: string,
  options: { at?: string } = {},
): Promise<boolean> {
  ctx.assertWritable();
  if (ctx.rules.some((r) => r.id === id)) {
    throw new MemoryContractError("OWNER_RULES_IMMUTABLE", "Owner Rules cannot be quarantined.");
  }
  const memory = ctx.memories.find((m) => m.id === id);
  if (!memory) return false;
  memory.quarantined = true;
  memory.quarantineReason = oneLine(reason).slice(0, 240);
  memory.updatedAt = options.at ?? new Date().toISOString();

  const touchedEdges: BiTemporalEdge[] = [];
  for (const edge of ctx.edges) {
    if (edge.factId === id) {
      edge.quarantined = true;
      touchedEdges.push(edge);
    }
  }
  const db = ctx.graphDb();
  if (db) {
    db.together(() => {
      upsertFactRows(db, ctx.encryptedStore, [memory]);
      for (const edge of touchedEdges) upsertEdgeRow(db, ctx.encryptedStore, edge);
    });
    db.settle();
  }
  await ctx.persist();
  return true;
}

/** Selectively quarantines every fact & edge originating from a compromised turn ID. */
export async function quarantineByTurnMutation(
  ctx: MemoryStoreContext,
  sourceTurnId: string,
  reason: string,
): Promise<string[]> {
  ctx.assertWritable();
  const ids: string[] = [];
  for (const memory of ctx.memories) {
    if (memory.sourceTurnId === sourceTurnId && memory.quarantined !== true) {
      memory.quarantined = true;
      memory.quarantineReason = oneLine(reason).slice(0, 240);
      ids.push(memory.id);
    }
  }
  const touchedEdges: BiTemporalEdge[] = [];
  for (const edge of ctx.edges) {
    if (edge.sourceTurnId === sourceTurnId && !edge.quarantined) {
      edge.quarantined = true;
      touchedEdges.push(edge);
    }
  }
  if (ids.length === 0 && touchedEdges.length === 0) return [];
  const db = ctx.graphDb();
  if (db) {
    const touched = new Set(ids);
    db.together(() => {
      upsertFactRows(
        db,
        ctx.encryptedStore,
        ctx.memories.filter((m) => touched.has(m.id)),
      );
      for (const edge of touchedEdges) upsertEdgeRow(db, ctx.encryptedStore, edge);
    });
    db.settle();
  }
  await ctx.persist();
  return ids;
}

/** Releases a quarantined entry back to active memory ONLY with explicit owner confirmation. */
export async function releaseQuarantineMutation(
  ctx: MemoryStoreContext,
  id: string,
  authority: {
    ownerConfirmed: boolean;
    readOutsideText?: boolean;
    promoteToOwnerDirect?: boolean;
  },
): Promise<boolean> {
  ctx.assertWritable();
  if (authority.ownerConfirmed !== true || authority.readOutsideText === true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Releasing a quarantined memory requires explicit owner confirmation on an untainted turn.",
    );
  }
  const memory = ctx.memories.find((m) => m.id === id);
  if (!memory || memory.quarantined !== true) return false;
  memory.quarantined = false;
  memory.quarantineReason = undefined;
  if (authority.promoteToOwnerDirect || inferProvenanceClass(memory) === "outside_tainted") {
    memory.provenanceClass = "owner_direct";
  }
  memory.updatedAt = new Date().toISOString();

  const touchedEdges: BiTemporalEdge[] = [];
  for (const edge of ctx.edges) {
    if (edge.factId === id) {
      edge.quarantined = false;
      if (edge.provenanceClass === "outside_tainted") {
        edge.provenanceClass = "owner_direct";
      }
      touchedEdges.push(edge);
    }
  }
  const db = ctx.graphDb();
  if (db) {
    db.together(() => {
      upsertFactRows(db, ctx.encryptedStore, [memory]);
      for (const edge of touchedEdges) upsertEdgeRow(db, ctx.encryptedStore, edge);
    });
  }
  await ctx.persist();
  return true;
}

/**
 * Marks notes that disagree with each other so the owner can settle it. Each note keeps
 * its text, validity and provenance; only the "needs your review" mark is added. Returns
 * the IDs that were marked.
 */
export async function flagForReviewMutation(
  ctx: MemoryStoreContext,
  ids: readonly string[],
  code: ReviewCode,
  options: { at?: string } = {},
): Promise<string[]> {
  ctx.assertWritable();
  const at = options.at ?? new Date().toISOString();
  // Only notes the owner can see take part: an excluded note never gets, or causes, a mark.
  const group = [...new Set(ids)].filter((id) => {
    const memory = ctx.memories.find((m) => m.id === id);
    return memory !== undefined && ctx.exclusionPolicy?.isMemoryExcluded(memory) !== true;
  });
  if (group.length < 2) return [];
  const flagged: string[] = [];
  for (const id of group) {
    const memory = ctx.memories.find((m) => m.id === id);
    if (!memory) continue;
    // A pair the owner said may both stand is not asked about again.
    const others = group.filter(
      (other) => other !== id && !reviewDismissedBetweenMemories(ctx.memories, id, other),
    );
    if (others.length === 0) continue;
    const prior = memory.reviewNeeded;
    memory.reviewNeeded = {
      code: prior?.code ?? code,
      conflictsWith: [...new Set([...(prior?.conflictsWith ?? []), ...others])].slice(0, 16),
      flaggedAt: prior?.flaggedAt ?? at,
    };
    flagged.push(id);
  }
  if (flagged.length > 0) await ctx.persist();
  return flagged;
}

/**
 * The live view of a note's review mark: the question to put to the owner and the other
 * notes involved that still exist, are current and are not excluded. Null when the note
 * has no mark, is itself excluded, or none of its counterparts is left.
 */
export function reviewOfMemory(
  memories: readonly Memory[],
  exclusionPolicy: ExclusionPolicy | null,
  memory: Memory,
): {
  code: ReviewCode;
  question: string;
  conflictsWith: Memory[];
  flaggedAt: string;
} | null {
  const mark = memory.reviewNeeded;
  if (!mark) return null;
  if (exclusionPolicy?.isMemoryExcluded(memory)) return null;
  if (memory.validUntil !== undefined && memory.validUntil !== null) return null;
  const others = mark.conflictsWith
    .map((id) => memories.find((m) => m.id === id))
    .filter(
      (m): m is Memory =>
        m !== undefined &&
        (m.validUntil ?? null) === null &&
        exclusionPolicy?.isMemoryExcluded(m) !== true,
    );
  if (others.length === 0) return null;
  return {
    code: mark.code,
    question: REVIEW_QUESTIONS[mark.code],
    conflictsWith: others,
    flaggedAt: mark.flaggedAt,
  };
}

/**
 * Notes waiting for the owner to settle a disagreement, with the other notes involved.
 * A mark whose every counterpart has been forgotten, invalidated or excluded is not listed.
 */
export function needingReviewMemories(
  memories: readonly Memory[],
  exclusionPolicy: ExclusionPolicy | null,
  namespace?: string,
): {
  memory: Memory;
  code: ReviewCode;
  question: string;
  conflictsWith: Memory[];
  flaggedAt: string;
}[] {
  const out: {
    memory: Memory;
    code: ReviewCode;
    question: string;
    conflictsWith: Memory[];
    flaggedAt: string;
  }[] = [];
  for (const memory of memories) {
    if (namespace !== undefined && memory.namespace !== namespace) continue;
    const review = reviewOfMemory(memories, exclusionPolicy, memory);
    if (review) out.push({ memory, ...review });
  }
  return out;
}

/** True when the owner said these two notes may both stand and neither has changed since. */
export function reviewDismissedBetweenMemories(
  memories: readonly Memory[],
  a: string,
  b: string,
): boolean {
  const first = memories.find((m) => m.id === a);
  const second = memories.find((m) => m.id === b);
  return (
    first?.reviewDismissed?.includes(b) === true || second?.reviewDismissed?.includes(a) === true
  );
}

/** A guess of hers that he chose on the review list becomes a note he told her. */
export function adoptAsHisMemory(ctx: MemoryStoreContext, memory: Memory): void {
  if (inferProvenanceClass(memory) !== "agent_inferred") return;
  memory.provenanceClass = "owner_direct";
  memory.source = "explicit";
  memory.tags = memory.tags.filter((t) => t !== "learned");
  memory.reason = "You chose this on your review list.";
  syncSingleMemoryToDb(ctx, memory);
}

/**
 * The active note he told her (or pinned) that holds the slot `subject` + `field`, if any.
 * Gathered notes, closed notes, held notes and the like are ignored. A namespace left out, on
 * either side, matches any: a guess with none is checked against his notes in every namespace.
 */
export function protectedSlotHolderMemory(
  memories: readonly Memory[],
  subject: string,
  field: string,
  namespace?: string,
): Memory | undefined {
  const wantSubject = normalizeEntity(subject);
  const wantField = normalizeField(field);
  if (!wantSubject || !wantField) return undefined;
  return memories.find(
    (m) =>
      isActiveMemory(m) &&
      !isHeldForReview(m) &&
      isProtectedNote(m) &&
      (namespace === undefined || m.namespace === undefined || m.namespace === namespace) &&
      m.subject === wantSubject &&
      m.field === wantField,
  );
}

/** Takes `id` and `partners` off each other's review marks; a mark left empty goes. */
export function clearReviewBetween(
  memories: readonly Memory[],
  id: string,
  partners: readonly string[],
): void {
  const memory = memories.find((m) => m.id === id);
  if (memory?.reviewNeeded) {
    const rest = memory.reviewNeeded.conflictsWith.filter((other) => !partners.includes(other));
    if (rest.length === 0) delete memory.reviewNeeded;
    else memory.reviewNeeded = { ...memory.reviewNeeded, conflictsWith: rest };
  }
  for (const partnerId of partners) {
    const partner = memories.find((m) => m.id === partnerId);
    if (!partner?.reviewNeeded) continue;
    const rest = partner.reviewNeeded.conflictsWith.filter((other) => other !== id);
    if (rest.length === 0) delete partner.reviewNeeded;
    else partner.reviewNeeded = { ...partner.reviewNeeded, conflictsWith: rest };
  }
}

/**
 * A note whose words changed is a new statement: its marks and the owner's "keep both" with
 * other notes no longer apply, on either side, and the next pass looks at it afresh. A guess
 * held against it stays held and flagged against it: he settles that against his new words.
 */
export function releaseReviewState(memories: readonly Memory[], id: string): void {
  const memory = memories.find((m) => m.id === id);
  if (!memory) return;
  if (memory.reviewNeeded) {
    const released = memory.reviewNeeded.conflictsWith.filter((other) => {
      const partner = memories.find((m) => m.id === other);
      return partner === undefined || !isHeldForReview(partner);
    });
    clearReviewBetween(memories, id, released);
  }
  delete memory.reviewDismissed;
  for (const other of memories) {
    if (!other.reviewDismissed?.includes(id)) continue;
    const rest = other.reviewDismissed.filter((entry) => entry !== id);
    if (rest.length === 0) delete other.reviewDismissed;
    else other.reviewDismissed = rest;
  }
}

/** Forgotten notes leave the review marks, and the "keep both" lists, of other notes. */
export function dropFromReviews(memories: readonly Memory[], ids: readonly string[]): void {
  const gone = new Set(ids);
  for (const memory of memories) {
    if (memory.reviewDismissed?.some((id) => gone.has(id))) {
      const kept = memory.reviewDismissed.filter((id) => !gone.has(id));
      if (kept.length === 0) delete memory.reviewDismissed;
      else memory.reviewDismissed = kept;
    }
    if (!memory.reviewNeeded) continue;
    const rest = memory.reviewNeeded.conflictsWith.filter((id) => !gone.has(id));
    if (rest.length === memory.reviewNeeded.conflictsWith.length) continue;
    if (rest.length === 0) delete memory.reviewNeeded;
    else memory.reviewNeeded = { ...memory.reviewNeeded, conflictsWith: rest };
  }
}

/**
 * Notes set aside and still restorable, newest first. An excluded note is not listed; one whose
 * keeping time is over is left out (and forgotten by `purgeExpiredSetAside`).
 */
export function setAsideNotesQuery(
  memories: readonly Memory[],
  exclusionPolicy: ExclusionPolicy | null,
  now: Date = new Date(),
): Memory[] {
  return memories
    .filter(
      (m) =>
        m.setAside !== undefined &&
        (m.validUntil ?? null) !== null &&
        !setAsideExpired(m, now) &&
        exclusionPolicy?.isMemoryExcluded(m) !== true,
    )
    .sort((a, b) => (b.setAside?.at ?? "").localeCompare(a.setAside?.at ?? ""));
}

/** When a set-aside note is forgotten for good, or null when it is not set aside. */
export function setAsideUntilIso(memory: Memory): string | null {
  if (!memory.setAside) return null;
  const ms = Date.parse(memory.setAside.at);
  return new Date((Number.isFinite(ms) ? ms : 0) + SET_ASIDE_KEEP_MS).toISOString();
}

/**
 * `restoreSetAside` in memory only, with no wait: the caller writes the store rows (with
 * `writeReopenedToDb`) and the file. Null when the note is not set aside or its time is over.
 */
export function reopenSetAsideMemory(
  memories: readonly Memory[],
  edges: readonly BiTemporalEdge[],
  id: string,
  now: Date,
): ReopenedNote | null {
  const memory = memories.find((m) => m.id === id);
  const record = memory?.setAside;
  if (!memory || !record || (memory.validUntil ?? null) === null) return null;
  if (setAsideExpired(memory, now)) return null;
  memory.validUntil = null;
  memory.invalidatedByEpisodeId = record.priorInvalidatedByEpisodeId;
  memory.updatedAt = record.priorUpdatedAt;
  delete memory.supersededById;
  delete memory.setAside;

  const reopened = new Set(record.edgeIds);
  const touchedEdges: BiTemporalEdge[] = [];
  for (const edge of edges) {
    if (edge.factId !== id || !reopened.has(edge.id) || edge.validUntil === null) continue;
    edge.validUntil = null;
    edge.invalidatedByEpisodeId = null;
    touchedEdges.push(edge);
  }

  const cause = memories.find((m) => m.id === record.causeId);
  if (cause) {
    if (record.gaveCause) {
      const given = new Set(record.gaveCause.tags);
      cause.hits = Math.max(0, cause.hits - record.gaveCause.hits);
      cause.tags = cause.tags.filter((tag) => !given.has(tag));
    }
    // The owner's word that both stand: dreaming leaves the pair alone from now on.
    const dismiss = (note: Memory, other: string): void => {
      note.reviewDismissed = [...new Set([...(note.reviewDismissed ?? []), other])].slice(-64);
    };
    dismiss(memory, cause.id);
    dismiss(cause, memory.id);
  } else if (record.how === "actr_decay") {
    // Restored from ACT-R decay archival: protect from immediate re-archival on future passes.
    memory.reviewDismissed = [
      ...new Set([...(memory.reviewDismissed ?? []), ACTR_RESTORED_SENTINEL]),
    ].slice(-64);
  }
  return { memory, cause, edges: touchedEdges };
}

/** Brings a set-aside note back as it was before being set aside. */
export async function restoreSetAsideMutation(
  ctx: MemoryStoreContext,
  id: string,
  now: Date = new Date(),
): Promise<{ restored: boolean; causeId: string | null }> {
  ctx.assertWritable();
  const reopened = reopenSetAsideMemory(ctx.memories, ctx.edges, id, now);
  if (!reopened) return { restored: false, causeId: null };
  const db = ctx.graphDb();
  if (db) {
    db.together(() => writeReopenedToDb(db, ctx.encryptedStore, reopened));
    db.settle();
  }
  await ctx.persist();
  return { restored: true, causeId: reopened.cause?.id ?? null };
}

/** Forgets every set-aside note whose keeping time is over. */
export async function purgeExpiredSetAsideMutation(
  ctx: MemoryStoreContext,
  now: Date = new Date(),
): Promise<string[]> {
  // Only notes still set aside: one that is current again is never forgotten by this.
  const due = ctx.memories
    .filter(
      (m) =>
        m.setAside !== undefined && (m.validUntil ?? null) !== null && setAsideExpired(m, now),
    )
    .map((m) => m.id);
  if (due.length === 0) return [];
  await ctx.forgetIds(due, { byHerself: true });
  return due;
}

/**
 * `ids` and every note, active or closed, that was set aside because of one of them (its
 * `setAside.causeId`) or is a skill as it was before, and so on until nothing new is added.
 */
export function withSetAsideHistoryIds(
  memories: readonly Memory[],
  ids: readonly string[],
): Set<string> {
  const all = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of memories) {
      const before = m.kind === "skill" ? m.supersededById : undefined;
      const cause = m.setAside?.causeId ?? before ?? undefined;
      if (all.has(m.id) || cause === undefined || !all.has(cause)) continue;
      all.add(m.id);
      grew = true;
    }
  }
  return all;
}

/**
 * The note that stands for `id` now: the note itself while it is current, else the note that
 * replaced it (its `setAside.causeId`), followed along until a current one that is not itself
 * held. Undefined when the trail ends at a forgotten note or one closed with no replacement.
 */
function standingVersionOfMemory(memories: readonly Memory[], id: string): Memory | undefined {
  const seen = new Set<string>();
  let note = memories.find((m) => m.id === id);
  if (note && (note.validUntil ?? null) === null) return note;
  while (note && !seen.has(note.id)) {
    seen.add(note.id);
    const causeId = note.setAside?.causeId;
    note = causeId === undefined ? undefined : memories.find((m) => m.id === causeId);
    if (note && (note.validUntil ?? null) === null) {
      return isHeldForReview(note) ? undefined : note;
    }
  }
  return undefined;
}

/** Moves a held guess's review link, on both sides, from a closed note to its replacement. */
function repointHoldMemory(
  ctx: MemoryStoreContext,
  guess: Memory,
  fromId: string,
  toId: string,
): void {
  if (guess.reviewNeeded) {
    const moved = guess.reviewNeeded.conflictsWith.map((id) => (id === fromId ? toId : id));
    guess.reviewNeeded = { ...guess.reviewNeeded, conflictsWith: [...new Set(moved)] };
  }
  const from = ctx.memories.find((m) => m.id === fromId);
  if (from?.reviewNeeded) {
    const rest = from.reviewNeeded.conflictsWith.filter((id) => id !== guess.id);
    if (rest.length === 0) delete from.reviewNeeded;
    else from.reviewNeeded = { ...from.reviewNeeded, conflictsWith: rest };
    syncSingleMemoryToDb(ctx, from);
  }
  const to = ctx.memories.find((m) => m.id === toId);
  if (to) {
    const prior = to.reviewNeeded;
    to.reviewNeeded = {
      code: prior?.code ?? "inferred_vs_owner",
      conflictsWith: [...new Set([...(prior?.conflictsWith ?? []), guess.id])].slice(0, 16),
      flaggedAt: prior?.flaggedAt ?? new Date().toISOString(),
    };
    syncSingleMemoryToDb(ctx, to);
  }
  syncSingleMemoryToDb(ctx, guess);
}

/**
 * A held guess waits on the notes it contradicts. A note of his that was closed and replaced
 * (corrected, merged by dreaming) hands the guess on to its replacement: he still settles it,
 * now against his current word. When none of them is left (forgotten, or closed with nothing
 * active in its place), the guess comes back into view; it stays what it was, her reading.
 */
export async function releaseOrphanedHoldsMutation(ctx: MemoryStoreContext): Promise<void> {
  if (ctx.holdsInFlight > 0) return;
  let changed = false;
  for (const m of ctx.memories) {
    if (m.heldForReview !== true) continue;
    const partners = m.reviewNeeded?.conflictsWith ?? [];
    let standing = false;
    for (const pid of partners) {
      const now = standingVersionOfMemory(ctx.memories, pid);
      if (!now || now.id === m.id) continue;
      standing = true;
      if (now.id !== pid) {
        repointHoldMemory(ctx, m, pid, now.id);
        changed = true;
      }
    }
    if (standing) continue;
    delete m.heldForReview;
    delete m.reviewNeeded;
    syncSingleMemoryToDb(ctx, m);
    changed = true;
  }
  if (changed) await ctx.persist();
}

export async function forgetMemoryMutation(
  ctx: MemoryStoreContext,
  id: string,
  { byHerself = false }: ForgetOptions = {},
): Promise<boolean> {
  ctx.assertWritable();
  if (ctx.rules.some((r) => r.id === id)) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules cannot be forgotten via memory tools.",
    );
  }
  if (!ctx.memories.some((m) => m.id === id)) return false;
  const drop = withSetAsideHistoryIds(ctx.memories, [id]);
  const forgotten = ctx.memories.filter((m) => drop.has(m.id));
  const dropped = [...drop];
  ctx.memories = ctx.memories.filter((m) => !drop.has(m.id));
  ctx.edges = ctx.edges.filter((e) => e.factId === null || !drop.has(e.factId));
  recordDreamingTombstonesInDb(ctx.db, forgotten, "owner-forgot");
  deleteFactsFromDb(ctx, dropped);
  dropFromReviews(ctx.memories, dropped);
  if (!byHerself) await ctx.forgetInCopies({ gone: forgotten, outright: true });
  await ctx.releaseOrphanedHolds();
  await ctx.persist();
  await ctx.purgeBackups();
  return true;
}

export async function forgetIdsMutation(
  ctx: MemoryStoreContext,
  ids: readonly string[],
  { byHerself = false }: ForgetOptions = {},
): Promise<number> {
  ctx.assertWritable();
  if (ids.length === 0) return 0;
  for (const id of ids) {
    if (ctx.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules cannot be forgotten via forgetIds().",
      );
    }
  }
  const drop = withSetAsideHistoryIds(ctx.memories, ids);
  const forgotten = ctx.memories.filter((m) => drop.has(m.id));
  const before = ctx.memories.length;
  ctx.memories = ctx.memories.filter((m) => !drop.has(m.id));
  ctx.edges = ctx.edges.filter((e) => e.factId === null || !drop.has(e.factId));
  const removed = before - ctx.memories.length;
  if (removed > 0) {
    const dropped = [...drop];
    recordDreamingTombstonesInDb(ctx.db, forgotten, "owner-forgot");
    deleteFactsFromDb(ctx, dropped);
    dropFromReviews(ctx.memories, dropped);
    if (!byHerself) await ctx.forgetInCopies({ gone: forgotten, outright: true });
    await ctx.releaseOrphanedHolds();
    await ctx.persist();
    await ctx.purgeBackups();
  }
  return removed;
}

function collectMemoryErasureTargets(
  ctx: MemoryStoreContext,
  criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
  },
): {
  purgeIds: string[];
  matchedMemories: Memory[];
  matchedEdgeCount: number;
  turns: ArchivedErasures;
} {
  const idSet = new Set((criteria.targetIds ?? []).map((id) => id.trim()).filter(Boolean));
  const comp = criteria.compartmentId?.trim() || null;
  const proj = criteria.projectId?.trim() || null;
  const scopedTags = new Set<string>();
  if (comp) scopedTags.add(`compartment:${comp.toLowerCase()}`);
  if (proj) scopedTags.add(`project:${proj.toLowerCase()}`);
  const matcher = compileErasureTokenMatcher(criteria.matchTokens);

  const matchedIds = new Set<string>(idSet);
  for (const mem of ctx.memories) {
    if (ctx.rules.some((r) => r.id === mem.id)) continue;
    if (idSet.has(mem.id)) {
      matchedIds.add(mem.id);
      continue;
    }
    if (comp && (mem.namespace ?? "") === comp) {
      matchedIds.add(mem.id);
      continue;
    }
    if (proj && (mem.namespace ?? "") === proj) {
      matchedIds.add(mem.id);
      continue;
    }
    if (
      scopedTags.size > 0 &&
      mem.tags.some((t) => scopedTags.has(t.trim().toLowerCase()))
    ) {
      matchedIds.add(mem.id);
      continue;
    }
    if (mem.sourceTurnId && idSet.has(mem.sourceTurnId)) {
      matchedIds.add(mem.id);
      continue;
    }
    if (matcher.tokens.length > 0) {
      const hay = [
        mem.text,
        ...mem.points,
        ...mem.tags,
        mem.subject ?? "",
        mem.field ?? "",
        mem.value ?? "",
        mem.reason ?? "",
        mem.sourceExcerpt ?? "",
        mem.connectorUri ?? "",
      ].join(" ");
      if (matcher.matches(hay)) {
        matchedIds.add(mem.id);
      }
    }
  }

  const purgeIds = [...matchedIds].filter((id) => !ctx.rules.some((r) => r.id === id));
  const drop = new Set(purgeIds);
  const matchedMemories = ctx.memories.filter((m) => drop.has(m.id));
  const matchedEdgeCount = ctx.edges.filter(
    (e) =>
      (e.factId !== null && drop.has(e.factId)) ||
      drop.has(e.id) ||
      Boolean(comp && e.namespace === comp) ||
      (matcher.tokens.length > 0 && matcher.matches(`${e.sourceEntity} ${e.relation} ${e.targetEntity}`)),
  ).length;

  const db = ctx.db && ctx.db.isOpen ? ctx.db : null;
  const turns = db ? findArchivedErasures(db, matcher) : { gone: [], trimmed: [] };

  return { purgeIds, matchedMemories, matchedEdgeCount, turns };
}

/**
 * Read-only preview for the widened cryptographic erasure cascade surface-1 helper:
 * reports exact whole-term match counts and up to 5 redacted excerpts without mutating state.
 */
export function previewForErasureCascadeQuery(
  ctx: MemoryStoreContext,
  criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
  },
): {
  memoryCount: number;
  edgeCount: number;
  turnCount: number;
  memoryIds: string[];
  excerpts: Array<{ surface: "memory" | "turn"; id: string; snippet: string }>;
} {
  const plan = collectMemoryErasureTargets(ctx, criteria);
  const excerpts: Array<{ surface: "memory" | "turn"; id: string; snippet: string }> = [];
  for (const mem of plan.matchedMemories) {
    if (excerpts.length >= 5) break;
    excerpts.push({
      surface: "memory",
      id: mem.id,
      snippet: withoutSecrets(oneLine(mem.text)).slice(0, 120),
    });
  }
  for (const { id, said, reply } of plan.turns.gone) {
    if (excerpts.length >= 5) break;
    excerpts.push({
      surface: "turn",
      id: `turn:${id}`,
      snippet: withoutSecrets(oneLine(said || reply)).slice(0, 120),
    });
  }
  return {
    memoryCount: plan.matchedMemories.length,
    edgeCount: plan.matchedEdgeCount,
    turnCount: plan.turns.gone.length,
    memoryIds: plan.matchedMemories.map((m) => m.id),
    excerpts,
  };
}

/**
 * Widened cryptographic erasure cascade surface-1 helper:
 * Removes matching notes, graph edges, FTS5 indexes, and cached vectors by ID, compartment/namespace,
 * sourceTurnId, or whole-term token needles, enforcing SQLite `PRAGMA secure_delete = ON` + `VACUUM`.
 */
export async function purgeForErasureCascadeMutation(
  ctx: MemoryStoreContext,
  criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
  },
): Promise<{ purgedMemoryIds: string[]; purgedVectorRows: number; vacuumed: boolean }> {
  ctx.assertWritable();
  const comp = criteria.compartmentId?.trim() || null;
  const matcher = compileErasureTokenMatcher(criteria.matchTokens);
  const plan = collectMemoryErasureTargets(ctx, criteria);
  const purgeIds = plan.purgeIds;
  const drop = new Set(purgeIds);
  const beforeMem = ctx.memories.length;
  ctx.memories = ctx.memories.filter((m) => !drop.has(m.id));
  const edgesBefore = ctx.edges;
  ctx.edges = ctx.edges.filter(
    (e) =>
      (e.factId === null || !drop.has(e.factId)) &&
      !drop.has(e.id) &&
      !(comp && e.namespace === comp) &&
      !(
        matcher.tokens.length > 0 &&
        matcher.matches(`${e.sourceEntity} ${e.relation} ${e.targetEntity}`)
      ),
  );
  const keptEdges = new Set(ctx.edges);
  const purgedEdgeIds = edgesBefore.filter((e) => !keptEdges.has(e)).map((e) => e.id);
  const removedMemories = beforeMem - ctx.memories.length;

  let purgedVectorRows = 0;
  let vacuumed = false;
  const db = ctx.db && ctx.db.isOpen ? ctx.db : null;
  if (db) {
    db.together(() => {
      purgedVectorRows += countVectorRowsOfNotes(db, purgeIds);
      deleteRowsOfNotes(db, purgeIds);
      if (db.hasTable("memory_edges")) {
        db.deleteRowsOf("memory_edges", "id", [...purgeIds, ...purgedEdgeIds]);
      }
      applyArchivedErasures(db, plan.turns);
    });
    vacuumed = db.vacuum();
  }

  // An edge can match where no note does: while the file still names it, it is back at the next
  // start. So is a note that an earlier try, or a forget, took out of memory only.
  const fileChanges =
    removedMemories > 0 || purgeIds.length > 0 || purgedEdgeIds.length > 0 || ctx.unsaved;
  if (fileChanges) {
    dropFromReviews(ctx.memories, purgeIds);
    await ctx.forgetInCopies({ gone: plan.matchedMemories });
    await ctx.persist();
  }
  const { gone, trimmed } = plan.turns;
  if (fileChanges || gone.length > 0 || trimmed.length > 0) await ctx.purgeBackups();

  return {
    purgedMemoryIds: purgeIds,
    purgedVectorRows,
    vacuumed,
  };
}

/**
 * Before notes made since `cutoff` are taken back: every note that one of them set aside since
 * then (a correction made in that turn: `setAside.by` "conversation") comes back as it was, and
 * a guess held against the note being taken back waits on the restored note again. An edit's
 * kept old version (`owner_edit`) is not brought back: it is history, not a replaced note.
 * In memory only; returns what came back, for the caller to write with the drop.
 */
function restoreSetAsideByCut(
  ctx: MemoryStoreContext,
  drop: ReadonlySet<string>,
  cutoff: number,
): ReopenedNote[] {
  const reopened: ReopenedNote[] = [];
  const now = new Date();
  for (const note of [...ctx.memories]) {
    const aside = note.setAside;
    if (!aside || aside.by === "owner_edit" || drop.has(note.id) || !drop.has(aside.causeId)) {
      continue;
    }
    const at = Date.parse(aside.at);
    if (!Number.isFinite(at) || at < cutoff) continue;
    const back = reopenSetAsideMemory(ctx.memories, ctx.edges, note.id, now);
    if (!back) continue;
    reopened.push(back);
    for (const guess of ctx.memories) {
      if (
        guess.heldForReview === true &&
        !drop.has(guess.id) &&
        guess.reviewNeeded?.conflictsWith.includes(aside.causeId) === true
      ) {
        repointHoldMemory(ctx, guess, aside.causeId, note.id);
      }
    }
  }
  return reopened;
}

/**
 * Before notes are taken back that had taken the place of others by themselves ("editor: Zed"
 * after "editor: VS Code"): those hold again. In memory only, as `restoreSetAsideByCut`.
 */
function restoreSupersededBy(ctx: MemoryStoreContext, drop: ReadonlySet<string>): ReopenedNote[] {
  const reopened: ReopenedNote[] = [];
  for (const memory of ctx.memories) {
    const closedAt = memory.validUntil ?? null;
    if (closedAt === null || memory.setAside || drop.has(memory.id)) continue;
    if (!memory.supersededById || !drop.has(memory.supersededById)) continue;
    memory.validUntil = null;
    memory.invalidatedByEpisodeId = null;
    delete memory.supersededById;
    const edges = ctx.edges.filter((e) => e.factId === memory.id && e.validUntil === closedAt);
    for (const edge of edges) {
      edge.validUntil = null;
      edge.invalidatedByEpisodeId = null;
    }
    reopened.push({ memory, cause: undefined, edges });
  }
  return reopened;
}

/**
 * Takes out of her notes what was made of a message said between `sinceIso` and `untilMs`, and
 * returns the ids of those that went or lost some of it.
 */
export async function forgetCreatedSinceMutation(
  ctx: MemoryStoreContext,
  sinceIso: string,
  untilMs = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  ctx.assertWritable();
  const cutoff = Date.parse(sinceIso);
  if (!Number.isFinite(cutoff)) return [];
  const removedIds: string[] = [];
  const changedIds: string[] = [];
  const unseenIds: string[] = [];
  const typedByHim: Memory[] = [];
  /** What stands in the place of a note now, by its id. */
  const now = new Map<string, Memory>();
  for (const mem of ctx.memories) {
    const steps = mem.kind === "skill" ? mem.points.length : 0;
    const { left, his } = withoutWhatWasMade(mem, cutoff, untilMs);
    // Steps that had taken the place of older ones: the skill as it was before comes back.
    const isReplaced =
      mem.points.length < steps && ctx.memories.some((m) => m.supersededById === mem.id);
    if (left === "gone" || his || isReplaced) removedIds.push(mem.id);
    else if (left === "less") changedIds.push(mem.id);
    else if (left === "unseen") unseenIds.push(mem.id);
    if (his) typedByHim.push(his);
    if (his || left === "less") now.set(mem.id, his ?? mem);
  }
  if (removedIds.length + changedIds.length + unseenIds.length === 0) {
    // An earlier try took them out of memory and could not save that.
    if (ctx.unsavedForget) await saveForgotten(ctx);
    return [];
  }
  const drop = new Set(removedIds);
  // The restore and the drop happen together, with no wait between them: a save or a forget
  // made meanwhile is neither lost nor undone, and no write has both notes standing.
  const reopened = [
    ...restoreSetAsideByCut(ctx, drop, cutoff),
    ...restoreSupersededBy(ctx, drop),
  ];
  for (const { memory } of reopened) now.set(memory.id, memory);
  const gone = ctx.memories.filter((m) => drop.has(m.id));
  ctx.memories = [...ctx.memories.filter((m) => !drop.has(m.id)), ...typedByHim];
  ctx.edges = ctx.edges.filter((e) => e.factId === null || !drop.has(e.factId));
  dropFromReviews(ctx.memories, removedIds);
  const written = [...changedIds, ...unseenIds, ...typedByHim.map(({ id }) => id)];
  ctx.unsavedForget = {
    ids: [...(ctx.unsavedForget?.ids ?? []), ...removedIds],
    changed: [...(ctx.unsavedForget?.changed ?? []), ...written],
    reopened: [...(ctx.unsavedForget?.reopened ?? []), ...reopened],
  };
  await ctx.forgetInCopies({ gone, now });
  await saveForgotten(ctx);
  return [...removedIds, ...changedIds];
}

/**
 * Takes the lines of talk said until then off her notes, which otherwise stay as they are, and
 * returns them.
 */
export async function forgetExcerptsMutation(
  ctx: MemoryStoreContext,
  untilMs: number,
): Promise<string[]> {
  ctx.assertWritable();
  const taken: string[] = [];
  const changed: string[] = [];
  for (const note of ctx.memories) {
    const excerpt = withoutExcerpt(note, untilMs);
    if (excerpt === null) continue;
    taken.push(excerpt);
    changed.push(note.id);
  }
  if (changed.length > 0) {
    const { ids = [], changed: before = [], reopened = [] } = ctx.unsavedForget ?? {};
    ctx.unsavedForget = { ids, changed: [...before, ...changed], reopened };
  }
  if (ctx.unsavedForget) await saveForgotten(ctx);
  return taken;
}

async function saveForgotten(ctx: MemoryStoreContext): Promise<void> {
  const { ids = [], changed = [], reopened = [] } = ctx.unsavedForget ?? {};
  const less = ctx.memories.filter((note) => changed.includes(note.id));
  deleteFactsFromDb(ctx, ids, reopened, less);
  await ctx.releaseOrphanedHolds();
  await ctx.persist();
  if (ctx.unsaved) throw new Error("The second copy of her notes is in use by another program.");
  await ctx.purgeBackups();
  ctx.unsavedForget = null;
}
