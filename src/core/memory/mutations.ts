import { randomBytes } from "node:crypto";
import { insertEpisodeRow } from "../episodeRows.ts";
import {
  addressTermsFor,
  canProvenanceOverwriteSlot,
  deriveProvenanceEnvelope,
  RELATED_SHARE,
  sharedWordShare,
} from "../memoryProvenance.ts";
import {
  editedByHim,
  madeOfMessages,
  stoodUnder,
  takeBack,
  writtenByHim,
} from "./madeOf.ts";
import {
  activeSameMemory,
  assertMemoryWriteAllowed,
  inferProvenanceClass,
  isActiveMemory,
  isGraphEdgeExcluded,
  isHeldForReview,
  isProtectedNote,
  isUntrustedOrLocalOnlyMemory,
  normalize,
  normalizeEntity,
  normalizeField,
  normalizeTag,
  oneLine,
  resolveIncomingProvenance,
} from "./policy.ts";
import { adoptAsHisMemory, clearReviewBetween, releaseReviewState } from "./review.ts";
import {
  MAX_CONNECTOR_ITEM_IDS,
  MAX_POINT_CHARS,
  MAX_POINTS,
  MemoryContractError,
  type AddGraphEdgeInput,
  type BiTemporalEdge,
  type CorrectionResult,
  type EpisodeRecorder,
  type Memory,
  type MemoryKind,
  type MemorySource,
  type MemoryStoreContext,
  type MessagesBehind,
  type PreferenceMutationResult,
  type ProvenanceClass,
  type ReviewDecision,
  type SaveInput,
  type SetAsideReason,
  type TypedPreferenceMutation,
} from "./schemas.ts";
import { syncSingleMemoryToDb, upsertEdgeRow, upsertFactRows } from "./storage.ts";

export async function saveMemoryMutation(
  ctx: MemoryStoreContext,
  input: SaveInput,
): Promise<{ memory: Memory; merged: boolean }> {
  ctx.assertWritable();
  const provenanceClass = assertMemoryWriteAllowed({
    text: input.text,
    points: input.points,
    subject: input.subject,
    field: input.field,
    value: input.value,
    reason: input.reason,
    sourceExcerpt: input.sourceExcerpt,
    provenanceClass: input.provenanceClass,
    source: input.source,
    readOutsideText: input.readOutsideText,
    ownerConfirmed: input.ownerConfirmed,
    autonomous: input.autonomous,
    enforcePoisonCheck: input.enforcePoisonCheck,
  });

  const text = oneLine(input.text);
  if (text.length === 0) throw new Error("A memory needs some text.");
  const now = input.ingestedAt ?? new Date().toISOString();
  const validFrom = input.validFrom ?? now;
  const tags = [...new Set((input.tags ?? []).map((t) => normalizeTag(t)).filter(Boolean))];

  if (
    ctx.exclusionPolicy?.isMemoryExcluded({
      sourceExcerpt: input.sourceExcerpt,
      tags: input.tags,
      text: input.text,
      points: input.points,
      reason: input.reason,
      value: input.value,
      subject: input.subject,
      field: input.field,
    }) ||
    ctx.exclusionPolicy?.isMemoryExcluded({
      sourceExcerpt: input.sourceExcerpt,
      tags,
      text,
      points: input.points,
      reason: input.reason,
      value: input.value,
      subject: input.subject,
      field: input.field,
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked saving memory matching ExclusionPolicy.",
    );
  }

  // What he writes in by hand, and what comes from elsewhere, is of no message of his.
  const isOfMessage = input.source !== "user-edited" && input.source !== "imported";
  const behind: MessagesBehind =
    input.behind ?? (() => (isOfMessage ? [input.createdAt ?? now] : []));

  const key = normalize(text);
  const existing =
    (input.id ? ctx.memories.find((m) => m.id === input.id) : undefined) ??
    (input.validUntil === undefined || input.validUntil === null
      ? activeSameMemory(ctx.memories, input.kind, input.namespace, key)
      : undefined);
  if (existing) {
    // Untrusted or local-only words (read from a connector, imported) that restate a trusted
    // note leave that note exactly as it is. Taking on their marks would move the owner's
    // note out of her instructions and sync, and delete it with that connector's data.
    if (
      input.id === undefined &&
      isUntrustedOrLocalOnlyMemory({ ...input, provenanceClass, tags }) &&
      !isUntrustedOrLocalOnlyMemory(existing)
    ) {
      return { memory: existing, merged: true };
    }
    const existingProv = inferProvenanceClass(existing);
    if (
      provenanceClass !== "owner_direct" &&
      (existingProv === "owner_direct" || existing.pinned === true) &&
      (input.pinned === false || normalize(existing.text) !== key || existing.value !== input.value)
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Cannot downgrade, overwrite, or unpin an owner_direct/pinned memory from non-owner provenance.",
      );
    }
    const nextTags =
      input.source === "learned" &&
      (existing.pinned === true || existing.source === "user-edited")
        ? tags.filter((t) => t !== "learned")
        : tags;
    existing.tags = [...new Set([...existing.tags, ...nextTags])];
    // His own words matching her guess make it his: held or not, it becomes a note he told
    // her (a held one is also released and its question settled).
    if (
      existingProv === "agent_inferred" &&
      input.heldForReview !== true &&
      provenanceClass === "owner_direct"
    ) {
      existing.provenanceClass = "owner_direct";
      existing.source = "explicit";
      existing.tags = existing.tags.filter((t) => t !== "learned");
      if (input.reason) existing.reason = oneLine(input.reason).slice(0, 240);
      else delete existing.reason;
      if (existing.heldForReview === true) {
        delete existing.heldForReview;
        if (existing.reviewNeeded?.code === "inferred_vs_owner") {
          clearReviewBetween(ctx.memories, existing.id, [...existing.reviewNeeded.conflictsWith]);
        }
      }
    }
    if (input.points && input.points.length > 0 && existing.points.length === 0) {
      existing.points = input.points
        .map((p) => oneLine(p).slice(0, MAX_POINT_CHARS))
        .filter(Boolean)
        .slice(0, MAX_POINTS);
      madeOfMessages(existing, existing.points, behind);
    }
    if (input.pinned !== undefined) existing.pinned = input.pinned;
    if (input.source && !existing.source) existing.source = input.source;
    if (!existing.provenanceClass) {
      existing.provenanceClass =
        existingProv === "owner_direct" ? "owner_direct" : provenanceClass;
    }
    if (input.reason && !existing.reason) existing.reason = oneLine(input.reason).slice(0, 240);
    if (input.sourceExcerpt && !existing.sourceExcerpt) {
      existing.sourceExcerpt = oneLine(input.sourceExcerpt).slice(0, 240);
      madeOfMessages(existing, [], behind, existing.sourceExcerpt);
    }
    // He wrote the same in by hand: it stays, whatever message she had it from.
    if (input.source === "user-edited") writtenByHim(existing, [text, ...(input.points ?? [])]);
    if (input.sourceTurnId && !existing.sourceTurnId) existing.sourceTurnId = input.sourceTurnId;
    if (input.visibility !== undefined) existing.visibility = input.visibility;
    if (input.sensitivity !== undefined) existing.sensitivity = input.sensitivity;
    existing.updatedAt = input.updatedAt ?? now;
    syncSingleMemoryToDb(ctx, existing);
    await ctx.persist();
    return { memory: existing, merged: true };
  }

  const cleanReason = input.reason ? oneLine(input.reason).slice(0, 240) : "";
  const cleanExcerpt = input.sourceExcerpt ? oneLine(input.sourceExcerpt).slice(0, 240) : "";
  const normSubject = input.subject ? normalizeEntity(input.subject) : undefined;
  const normField = input.field ? normalizeField(input.field) : undefined;
  const cleanValue = input.value ? oneLine(input.value).slice(0, 300) : undefined;
  const cleanPoints = (input.points ?? [])
    .map((p) => oneLine(p).slice(0, MAX_POINT_CHARS))
    .filter(Boolean)
    .slice(0, MAX_POINTS);
  const createdAt = input.createdAt ?? now;
  const updatedAt = input.updatedAt ?? now;
  const memory: Memory = {
    id: input.id?.trim() || randomBytes(4).toString("hex"),
    kind: input.kind,
    text,
    points: cleanPoints,
    tags,
    createdAt,
    updatedAt,
    hits: input.hits ?? 0,
    provenanceClass,
    validFrom,
    validUntil: input.validUntil ?? null,
    ingestedAt: now,
    invalidatedByEpisodeId: input.invalidatedByEpisodeId ?? null,
    ...(input.supersededById !== undefined ? { supersededById: input.supersededById } : {}),
    ...(input.provenanceBadgeClass !== undefined
      ? { provenanceBadgeClass: input.provenanceBadgeClass }
      : {}),
    ...(input.householdMemberId !== undefined
      ? { householdMemberId: input.householdMemberId }
      : {}),
    ...(input.toolReceiptSha256 !== undefined
      ? { toolReceiptSha256: input.toolReceiptSha256 }
      : {}),
    ...(input.toolVerifiedAt !== undefined ? { toolVerifiedAt: input.toolVerifiedAt } : {}),
    ...(input.quotedThirdParty === true ? { quotedThirdParty: true } : {}),
    ...(input.untrustedSourceUri !== undefined
      ? { untrustedSourceUri: input.untrustedSourceUri }
      : {}),
    ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.heldForReview === true ? { heldForReview: true } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(cleanReason ? { reason: cleanReason } : {}),
    ...(cleanExcerpt ? { sourceExcerpt: cleanExcerpt } : {}),
    ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
    ...(normSubject ? { subject: normSubject } : {}),
    ...(normField ? { field: normField } : {}),
    ...(cleanValue ? { value: cleanValue } : {}),
    ...(input.trust !== undefined ? { trust: input.trust } : {}),
    ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
    ...(input.classification !== undefined ? { classification: input.classification } : {}),
    ...(input.connectorKind !== undefined ? { connectorKind: input.connectorKind } : {}),
    ...(input.connectorUri !== undefined ? { connectorUri: input.connectorUri } : {}),
    ...(input.connectorItemIds && input.connectorItemIds.length > 0
      ? { connectorItemIds: [...new Set(input.connectorItemIds)].slice(-MAX_CONNECTOR_ITEM_IDS) }
      : {}),
  };
  if (isOfMessage) madeOfMessages(memory, [text, ...cleanPoints], behind, cleanExcerpt);
  ctx.memories.push(memory);
  syncSingleMemoryToDb(ctx, memory);
  await ctx.persist();
  return { memory, merged: false };
}

/**
 * Applies a typed preference/fact mutation `(subject, field, value, source_event)` by
 * bi-temporally invalidating superseded active facts and graph edges (`valid_until = now`,
 * `invalidated_by_episode_id`) instead of duplicating contradictory notes.
 */
export async function applyPreferenceMutationOp(
  ctx: MemoryStoreContext,
  mutation: TypedPreferenceMutation,
  options: { episodic?: EpisodeRecorder } = {},
): Promise<PreferenceMutationResult> {
  ctx.assertWritable();
  const subject = normalizeEntity(mutation.subject);
  const field = normalizeField(mutation.field);
  const value = oneLine(mutation.value).slice(0, 300);
  if (!subject || !field || !value) {
    throw new Error("Typed preference mutation requires non-empty subject, field, and value.");
  }

  const rawDisplayText =
    mutation.text ?? `${mutation.subject.trim()} ${mutation.field.trim()}: ${mutation.value}`;
  const displayText = oneLine(rawDisplayText);
  const relationStrings = (mutation.relations ?? []).flatMap((r) => [r.relation, r.target]);
  const provenanceClass = assertMemoryWriteAllowed({
    text: rawDisplayText,
    points: relationStrings,
    subject: mutation.subject,
    field: mutation.field,
    value: mutation.value,
    reason: mutation.reason,
    provenanceClass: mutation.provenanceClass,
    source: mutation.source,
    readOutsideText: mutation.readOutsideText,
    ownerConfirmed: mutation.ownerConfirmed,
    autonomous: mutation.autonomous,
    enforcePoisonCheck:
      mutation.autonomous === true || mutation.provenanceClass !== "owner_direct",
  });

  const relationExcluded = (mutation.relations ?? []).some((rel) => {
    const relName = normalizeField(rel.relation);
    const relTarget = normalizeEntity(rel.target);
    return (
      isGraphEdgeExcluded(ctx.exclusionPolicy, {
        sourceEntity: mutation.value,
        relation: rel.relation,
        targetEntity: rel.target,
      }) ||
      (Boolean(relName && relTarget) &&
        isGraphEdgeExcluded(ctx.exclusionPolicy, {
          sourceEntity: normalizeEntity(value),
          relation: relName,
          targetEntity: relTarget,
        }))
    );
  });

  if (
    relationExcluded ||
    ctx.exclusionPolicy?.isMemoryExcluded({
      tags: [...(mutation.tags ?? []), ...relationStrings],
      text: rawDisplayText,
      points: relationStrings.length > 0 ? relationStrings : undefined,
      reason: mutation.reason,
      subject: mutation.subject,
      field: mutation.field,
      value: mutation.value,
    }) ||
    ctx.exclusionPolicy?.isMemoryExcluded({
      tags: [...(mutation.tags ?? []), ...relationStrings],
      text: displayText,
      points: relationStrings.length > 0 ? relationStrings : undefined,
      reason: mutation.reason,
      subject: mutation.subject,
      field: mutation.field,
      value: mutation.value,
    }) ||
    isGraphEdgeExcluded(ctx.exclusionPolicy, {
      sourceEntity: subject,
      relation: field,
      targetEntity: normalizeEntity(value),
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked saving preference mutation matching ExclusionPolicy.",
    );
  }

  const at = mutation.source_event.at ?? new Date().toISOString();
  const ingestedAt = new Date().toISOString();
  const namespace = mutation.namespace;

  // Identify currently active records for the same (subject, field, namespace).
  const activeMatching = ctx.memories.filter(
    (m) =>
      isActiveMemory(m) &&
      m.subject === subject &&
      m.field === field &&
      m.namespace === namespace,
  );

  // Protect pinned / owner_direct records against unauthorized non-owner overwrite.
  for (const existing of activeMatching) {
    const existingProv = inferProvenanceClass(existing);
    const isProtected = existing.pinned === true || existingProv === "owner_direct";
    if (isProtected && provenanceClass !== "owner_direct") {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        `Cannot overwrite protected (${existingProv}) fact "${subject}.${field}" from ${provenanceClass} provenance.`,
      );
    }
  }

  // Exact same value already active -> bump hit count without duplicating.
  const sameValue = activeMatching.find(
    (m) => m.value !== undefined && normalize(m.value) === normalize(value),
  );
  if (sameValue && activeMatching.length === 1) {
    sameValue.hits += 1;
    sameValue.updatedAt = at;
    syncSingleMemoryToDb(ctx, sameValue);
    await ctx.persist();
    const existingEdgeIds = ctx.edges
      .filter((e) => e.factId === sameValue.id && e.validUntil === null && !e.quarantined)
      .map((e) => e.id);
    return {
      memory: sameValue,
      created: false,
      invalidatedIds: [],
      invalidatedEdgeIds: [],
      episodeId: mutation.source_event.episodeId ?? null,
      edgeIds: existingEdgeIds,
    };
  }

  // Obtain or create an auditable episode ID for bi-temporal invalidation lineage.
  let episodeId: number | null = mutation.source_event.episodeId ?? null;
  if (episodeId === null && options.episodic) {
    episodeId = options.episodic.recordEpisode({
      at,
      kind: "memory_mutation",
      contextBucket: mutation.source_event.contextBucket ?? "memory:mutation:general",
      activeApp: mutation.source_event.activeApp ?? "memory_graph",
      mode: mutation.source_event.mode ?? "active",
      summary: mutation.source_event.summary ?? `Updated ${subject}.${field} to "${value}"`,
      actionKey: `${subject}.${field}`,
      sourceTurnId: mutation.source_event.turnId ?? null,
      provenanceClass,
      readOutsideText: mutation.readOutsideText,
      ownerConfirmed: mutation.ownerConfirmed,
    });
  } else if (episodeId === null) {
    const db = ctx.graphDb();
    if (db && db.hasTable("episodes")) {
      const enc = ctx.encryptedStore ?? db.getEncryptedStore();
      const plainSummary = (
        mutation.source_event.summary ?? `Updated ${subject}.${field} to "${value}"`
      ).slice(0, 300);
      const episodeBucket = mutation.source_event.contextBucket ?? "memory:mutation:general";
      const episodeApp = mutation.source_event.activeApp ?? "memory_graph";
      episodeId = db.together(() =>
        insertEpisodeRow(db, enc, {
          at,
          kind: "memory_mutation",
          contextBucket: episodeBucket,
          activeApp: episodeApp,
          mode: mutation.source_event.mode ?? "active",
          summary: plainSummary,
          actionKey: `${subject}.${field}`,
          sourceTurnId: mutation.source_event.turnId ?? null,
          provenanceClass,
          validFrom: at,
          ingestedAt,
        }),
      );
    }
  }

  const invalidatedIds: string[] = [];
  for (const old of activeMatching) {
    old.validUntil = at;
    old.invalidatedByEpisodeId = episodeId;
    old.updatedAt = at;
    invalidatedIds.push(old.id);
  }

  const invalidatedEdgeIds: string[] = [];
  const targetNamespace = namespace ?? "";
  for (const edge of ctx.edges) {
    if (edge.validUntil !== null || edge.quarantined) continue;
    if (
      edge.namespace === targetNamespace &&
      ((edge.sourceEntity === subject && edge.relation === field) ||
        (edge.factId !== null && invalidatedIds.includes(edge.factId)))
    ) {
      edge.validUntil = at;
      edge.invalidatedByEpisodeId = episodeId;
      invalidatedEdgeIds.push(edge.id);
    }
  }

  const tags = [
    ...new Set([...(mutation.tags ?? []), field].map((t) => normalizeTag(t)).filter(Boolean)),
  ];
  const cleanReason = mutation.reason ? oneLine(mutation.reason).slice(0, 240) : "";
  const memory: Memory = {
    id: randomBytes(4).toString("hex"),
    kind: mutation.kind ?? "preference",
    text: displayText,
    points: [],
    tags,
    createdAt: at,
    updatedAt: at,
    hits: 0,
    ...(mutation.pinned !== undefined ? { pinned: mutation.pinned } : {}),
    source:
      mutation.source ??
      (provenanceClass === "agent_inferred"
        ? "learned"
        : provenanceClass === "imported"
          ? "imported"
          : "explicit"),
    provenanceClass,
    ...(cleanReason ? { reason: cleanReason } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    subject,
    field,
    value,
    validFrom: at,
    validUntil: null,
    ingestedAt,
    invalidatedByEpisodeId: null,
    sourceTurnId: mutation.source_event.turnId ?? null,
  };
  const behind = mutation.behind ?? (() => [at]);
  madeOfMessages(memory, [displayText], behind);
  for (const old of activeMatching) {
    old.supersededById = memory.id;
  }
  ctx.memories.push(memory);

  const primaryEdge: BiTemporalEdge = {
    id: `edge-${randomBytes(5).toString("hex")}`,
    sourceEntity: subject,
    relation: field,
    targetEntity: normalizeEntity(value),
    factId: memory.id,
    namespace: targetNamespace,
    provenanceClass,
    sourceTurnId: mutation.source_event.turnId ?? null,
    validFrom: at,
    validUntil: null,
    ingestedAt,
    invalidatedByEpisodeId: null,
    quarantined: false,
    weight: 1.0,
  };
  const newEdges: BiTemporalEdge[] = [primaryEdge];
  for (const rel of mutation.relations ?? []) {
    const relName = normalizeField(rel.relation);
    const relTarget = normalizeEntity(rel.target);
    if (!relName || !relTarget) continue;
    newEdges.push({
      id: `edge-${randomBytes(5).toString("hex")}`,
      sourceEntity: normalizeEntity(value),
      relation: relName,
      targetEntity: relTarget,
      factId: memory.id,
      namespace: targetNamespace,
      provenanceClass,
      sourceTurnId: mutation.source_event.turnId ?? null,
      validFrom: at,
      validUntil: null,
      ingestedAt,
      invalidatedByEpisodeId: null,
      quarantined: false,
      weight: 0.9,
    });
  }
  ctx.edges.push(...newEdges);

  const db = ctx.graphDb();
  if (db) {
    db.together(() => {
      upsertFactRows(db, ctx.encryptedStore, [...activeMatching, memory]);
      for (const edge of ctx.edges) {
        if (invalidatedEdgeIds.includes(edge.id)) {
          upsertEdgeRow(db, ctx.encryptedStore, edge);
        }
      }
      for (const edge of newEdges) {
        upsertEdgeRow(db, ctx.encryptedStore, edge);
      }
    });
    if (invalidatedIds.length > 0) db.settle();
  }

  await ctx.persist();
  return {
    memory,
    created: true,
    invalidatedIds,
    invalidatedEdgeIds,
    episodeId,
    edgeIds: newEdges.map((e) => e.id),
  };
}

/** Adds a bi-temporal entity-graph edge enforcing taint, provenance, and ExclusionPolicy contracts. */
export async function addGraphEdgeMutation(
  ctx: MemoryStoreContext,
  input: AddGraphEdgeInput,
): Promise<BiTemporalEdge> {
  ctx.assertWritable();
  const sourceEntity = normalizeEntity(input.sourceEntity);
  const relation = normalizeField(input.relation);
  const targetEntity = normalizeEntity(input.targetEntity);
  if (!sourceEntity || !relation || !targetEntity) {
    throw new Error("Graph edge requires non-empty sourceEntity, relation, and targetEntity.");
  }
  const provenanceClass = assertMemoryWriteAllowed({
    text: `${input.sourceEntity} ${input.relation} ${input.targetEntity}`,
    subject: input.sourceEntity,
    field: input.relation,
    value: input.targetEntity,
    provenanceClass: input.provenanceClass,
    readOutsideText: input.readOutsideText,
    ownerConfirmed: input.ownerConfirmed,
    autonomous: input.autonomous,
  });
  if (
    isGraphEdgeExcluded(ctx.exclusionPolicy, {
      sourceEntity: input.sourceEntity,
      relation: input.relation,
      targetEntity: input.targetEntity,
    }) ||
    isGraphEdgeExcluded(ctx.exclusionPolicy, {
      sourceEntity,
      relation,
      targetEntity,
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked adding graph edge matching ExclusionPolicy.",
    );
  }
  const now = new Date().toISOString();
  const edge: BiTemporalEdge = {
    id: `edge-${randomBytes(5).toString("hex")}`,
    sourceEntity,
    relation,
    targetEntity,
    factId: input.factId ?? null,
    namespace: input.namespace ?? "",
    provenanceClass,
    sourceTurnId: input.sourceTurnId ?? null,
    validFrom: input.validFrom ?? now,
    validUntil: null,
    ingestedAt: input.ingestedAt ?? now,
    invalidatedByEpisodeId: null,
    quarantined: false,
    weight: input.weight ?? 1.0,
  };
  ctx.edges.push(edge);
  const db = ctx.graphDb();
  if (db) {
    upsertEdgeRow(db, ctx.encryptedStore, edge);
  }
  await ctx.persist();
  return { ...edge };
}

/**
 * Adds to what is known about a topic or a task, or starts a new note for it.
 */
export async function learnMemoryMutation(
  ctx: MemoryStoreContext,
  kind: "topic" | "skill",
  title: string,
  points: readonly string[],
  options: {
    existingId?: string;
    replace?: boolean;
    source?: MemorySource;
    provenanceClass?: ProvenanceClass;
    sourceTurnId?: string;
    reason?: string;
    sourceExcerpt?: string;
    readOutsideText?: boolean;
    ownerConfirmed?: boolean;
    autonomous?: boolean;
    /** See `SaveInput.behind`. */
    behind?: MessagesBehind;
  } = {},
): Promise<{ memory: Memory; created: boolean }> {
  ctx.assertWritable();
  const provenanceClass = assertMemoryWriteAllowed({
    text: title,
    points,
    reason: options.reason,
    sourceExcerpt: options.sourceExcerpt,
    provenanceClass: options.provenanceClass,
    source: options.source ?? "learned",
    readOutsideText: options.readOutsideText,
    ownerConfirmed: options.ownerConfirmed,
    autonomous: options.autonomous ?? options.source === "learned",
  });

  const cleanTitle = oneLine(title).slice(0, 120);
  const cleanPoints = points
    .map((point) => oneLine(point).slice(0, MAX_POINT_CHARS))
    .filter(Boolean);
  if (cleanTitle.length === 0) throw new Error("A topic or task needs a name.");
  const now = new Date().toISOString();
  const cleanReason = options.reason ? oneLine(options.reason).slice(0, 240) : "";
  const cleanExcerpt = options.sourceExcerpt ? oneLine(options.sourceExcerpt).slice(0, 240) : "";
  const behind = options.behind ?? (() => [now]);

  if (
    ctx.exclusionPolicy?.isMemoryExcluded({
      text: title,
      points,
      reason: options.reason,
      sourceExcerpt: options.sourceExcerpt,
    }) ||
    ctx.exclusionPolicy?.isMemoryExcluded({
      text: cleanTitle,
      points: cleanPoints,
      reason: cleanReason || undefined,
      sourceExcerpt: cleanExcerpt || undefined,
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked learning memory matching ExclusionPolicy.",
    );
  }

  const existing =
    (options.existingId
      ? ctx.memories.find(
          (m) => isActiveMemory(m) && m.id === options.existingId && m.kind === kind,
        )
      : undefined) ??
    ctx.memories.find(
      (m) => isActiveMemory(m) && m.kind === kind && normalize(m.text) === normalize(cleanTitle),
    ) ??
    ctx.memories.find((m) => isActiveMemory(m) && m.kind === kind && stoodUnder(m, cleanTitle));
  if (existing) {
    const existingProv = inferProvenanceClass(existing);
    const userProtected =
      existing.pinned === true ||
      existing.source === "user-edited" ||
      existingProv === "owner_direct";
    if (
      userProtected &&
      (provenanceClass === "imported" ||
        provenanceClass === "peer_synced" ||
        provenanceClass === "outside_tainted")
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        `Cannot overwrite protected (${existingProv}) ${kind} "${existing.text}" from ${provenanceClass} provenance.`,
      );
    }
    const lostHers = existing.under !== undefined;
    if (lostHers) takeBack(existing, cleanTitle, cleanPoints, behind);
    if (
      lostHers ||
      (userProtected && (provenanceClass !== "owner_direct" || options.source === "learned"))
    ) {
      // Never overwrite or evict pinned, user-edited, or owner_direct skill/topic points
      // with automatic or non-owner output.
      if (!existing.provenanceClass && existingProv === "owner_direct") {
        existing.provenanceClass = "owner_direct";
      }
      existing.hits += 1;
      existing.updatedAt = now;
      syncSingleMemoryToDb(ctx, existing);
      await ctx.persist();
      return { memory: existing, created: false };
    }
    // A point she knew before is not of the message that says it again.
    const known = new Set(existing.points.map(normalize));
    const fresh = cleanPoints.filter((point) => !known.has(normalize(point)));
    if (options.replace && cleanPoints.length > 0 && !userProtected) {
      const again = new Set(cleanPoints.map(normalize));
      if (existing.points.some((point) => !again.has(normalize(point)))) {
        keepStepsBefore(ctx, existing, now);
      }
      existing.points = cleanPoints.slice(0, MAX_POINTS);
    } else {
      // The newest points are kept when a topic outgrows its space.
      existing.points = [...existing.points, ...fresh].slice(-MAX_POINTS);
    }
    if (options.source && !existing.source) existing.source = options.source;
    if (!existing.provenanceClass) {
      existing.provenanceClass =
        existingProv === "owner_direct" ? "owner_direct" : provenanceClass;
    }
    if (cleanReason && !existing.reason) existing.reason = cleanReason;
    const excerpt = userProtected ? "" : cleanExcerpt;
    if (excerpt) existing.sourceExcerpt = excerpt;
    madeOfMessages(existing, fresh, behind, excerpt);
    if (options.sourceTurnId && !existing.sourceTurnId)
      existing.sourceTurnId = options.sourceTurnId;
    existing.hits += 1;
    existing.updatedAt = now;
    syncSingleMemoryToDb(ctx, existing);
    await ctx.persist();
    return { memory: existing, created: false };
  }

  const memory: Memory = {
    id: randomBytes(4).toString("hex"),
    kind,
    text: cleanTitle,
    points: cleanPoints.slice(0, MAX_POINTS),
    tags: [],
    createdAt: now,
    updatedAt: now,
    hits: 1,
    provenanceClass,
    validFrom: now,
    validUntil: null,
    ingestedAt: now,
    invalidatedByEpisodeId: null,
    ...(options.sourceTurnId !== undefined ? { sourceTurnId: options.sourceTurnId } : {}),
    ...(options.source ? { source: options.source } : {}),
    ...(cleanReason ? { reason: cleanReason } : {}),
    ...(cleanExcerpt ? { sourceExcerpt: cleanExcerpt } : {}),
  };
  madeOfMessages(memory, [cleanTitle, ...memory.points], behind, cleanExcerpt);
  ctx.memories.push(memory);
  syncSingleMemoryToDb(ctx, memory);
  await ctx.persist();
  return { memory, created: true };
}

/**
 * Keeps a skill as it is before newer steps take the place of its own, closed: these hold again
 * when the message the newer ones came from is forgotten. One such copy at most.
 */
function keepStepsBefore(ctx: MemoryStoreContext, skill: Memory, now: string): void {
  const kept = ctx.memories.find((m) => m.kind === skill.kind && m.supersededById === skill.id);
  const id = kept?.id ?? randomBytes(4).toString("hex");
  const copy: Memory = { ...structuredClone(skill), id, validUntil: now, supersededById: skill.id };
  delete copy.reviewNeeded;
  delete copy.reviewDismissed;
  if (kept) ctx.memories[ctx.memories.indexOf(kept)] = copy;
  else ctx.memories.push(copy);
  syncSingleMemoryToDb(ctx, copy);
}

/**
 * Adds a copy of `memory` as it stands, under a fresh id, and returns that id. The copy keeps
 * the note's kind, provenance, tags, namespace, pinned state and dates; it carries none of the
 * note's review or set-aside state. The caller closes it.
 */
function insertEditCopyMemory(ctx: MemoryStoreContext, memory: Memory): string {
  const copy: Memory = {
    ...structuredClone(memory),
    id: randomBytes(4).toString("hex"),
    validUntil: null,
    invalidatedByEpisodeId: null,
  };
  delete copy.reviewNeeded;
  delete copy.reviewDismissed;
  delete copy.setAside;
  delete copy.heldForReview;
  ctx.memories.push(copy);
  syncSingleMemoryToDb(ctx, copy);
  return copy.id;
}

export async function updateMemoryMutation(
  ctx: MemoryStoreContext,
  id: string,
  text: string,
  options: {
    kind?: MemoryKind;
    points?: readonly string[];
    reason?: string;
    readOutsideText?: boolean;
    ownerConfirmed?: boolean;
  } = {},
): Promise<Memory | null> {
  ctx.assertWritable();
  if (ctx.rules.some((r) => r.id === id)) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules cannot be modified via memory.update().",
    );
  }
  if (options.readOutsideText === true && options.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Cannot update memories on a readOutsideText-tainted turn without explicit owner confirmation.",
    );
  }
  const memory = ctx.memories.find((m) => m.id === id);
  if (!memory) return null;
  const trimmed = oneLine(text);
  if (trimmed.length === 0) throw new Error("A memory needs some text.");
  const nextPoints = options.points
    ? options.points
        .map((point) => oneLine(point).slice(0, MAX_POINT_CHARS))
        .filter(Boolean)
        .slice(0, MAX_POINTS)
    : memory.points;
  const nextReason =
    options.reason !== undefined
      ? oneLine(options.reason).slice(0, 240) || undefined
      : memory.reason || "Edited directly by you in Memory Manager.";
  if (
    ctx.exclusionPolicy?.isMemoryExcluded({
      sourceExcerpt: memory.sourceExcerpt,
      tags: memory.tags,
      text: trimmed,
      points: nextPoints,
      reason: nextReason,
      value: memory.value,
      subject: memory.subject,
      field: memory.field,
    }) ||
    ctx.exclusionPolicy?.isMemoryExcluded({
      text,
      points: options.points,
      reason: options.reason,
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      "Blocked updating memory to match ExclusionPolicy.",
    );
  }
  if (trimmed !== memory.text) {
    // Kept as it was, closed, so an edit can be taken back. Inserted directly: `save` would
    // merge this copy (same words as the note) straight back into the note being edited.
    const copyId = insertEditCopyMemory(ctx, memory);
    await ctx.invalidateFact(copyId, {
      setAside: { by: "owner_edit", how: "edited", causeId: id },
    });
    releaseReviewState(ctx.memories, id);
  }
  editedByHim(memory, () => {
    memory.text = trimmed;
    if (options.points) memory.points = nextPoints;
  });
  if (options.kind) memory.kind = options.kind;
  memory.source = "user-edited";
  memory.provenanceClass = "owner_direct";
  // He has decided what this note says; it is no longer held back.
  delete memory.heldForReview;
  if (options.reason !== undefined) {
    memory.reason = nextReason;
  } else if (!memory.reason) {
    memory.reason = "Edited directly by you in Memory Manager.";
  }
  memory.updatedAt = new Date().toISOString();
  syncSingleMemoryToDb(ctx, memory);
  // Editing a note he told her can leave a held guess with no note to wait on.
  await ctx.releaseOrphanedHolds();
  await ctx.persist();
  return memory;
}

/**
 * Saves a guess that contradicts a note he told her, held: she cannot see it until he settles
 * it. Both notes are put on the review list (`inferred_vs_owner`). The told note is untouched.
 */
export async function holdConflictingGuessMutation(
  ctx: MemoryStoreContext,
  input: SaveInput,
  conflictsWithId: string,
): Promise<Memory> {
  // Between the save and the review marks the new note is held with no partner on file; a
  // sweep of orphaned holds must not read that gap as "nothing left to wait for".
  ctx.holdsInFlight += 1;
  try {
    const { memory, merged } = await ctx.save({ ...input, heldForReview: true });
    if (merged && !isHeldForReview(memory)) {
      // The guess matched a note already on file. His own (or a pinned) note is left as it
      // is, neither held nor flagged; the caller can tell by the note it gets back.
      if (isProtectedNote(memory)) return memory;
      const stored = ctx.memories.find((m) => m.id === memory.id);
      if (stored) {
        stored.heldForReview = true;
        await ctx.persist();
      }
    }
    await ctx.flagForReview([conflictsWithId, memory.id], "inferred_vs_owner");
    return ctx.memories.find((m) => m.id === memory.id) ?? memory;
  } finally {
    ctx.holdsInFlight -= 1;
  }
}

/**
 * Corrects a note: the old one is closed onto the set-aside list (restorable for
 * `SET_ASIDE_KEEP_DAYS`) and the new text takes its place. When the old note rests on his word
 * and the new one is only a guess, the guess is saved held instead and the old note stays.
 */
export async function correctMemoryMutation(
  ctx: MemoryStoreContext,
  oldId: string,
  input: SaveInput,
  options: { relatedByMeaning?: boolean; addressTerms?: readonly string[] } = {},
): Promise<CorrectionResult> {
  ctx.assertWritable();
  if (ctx.rules.some((r) => r.id === oldId)) return { outcome: "refused", reason: "owner_rule" };
  const old = ctx.memories.find((m) => m.id === oldId);
  if (!old || (old.validUntil ?? null) !== null || isHeldForReview(old)) {
    return { outcome: "refused", reason: "unknown" };
  }
  if (isUntrustedOrLocalOnlyMemory(old)) return { outcome: "refused", reason: "untrusted" };
  if (old.kind !== input.kind) return { outcome: "refused", reason: "unrelated" };
  if (input.namespace !== undefined && input.namespace !== old.namespace) {
    return { outcome: "refused", reason: "unrelated" };
  }
  if (normalize(oneLine(input.text)) === normalize(old.text)) {
    return { outcome: "refused", reason: "same" };
  }
  const addressTerms = options.addressTerms ?? addressTermsFor("Captain");
  const related =
    options.relatedByMeaning === true ||
    sharedWordShare(old.text, input.text, addressTerms) >= RELATED_SHARE;
  if (!related) return { outcome: "refused", reason: "unrelated" };

  const incomingEnvelope = deriveProvenanceEnvelope({
    provenanceClass: resolveIncomingProvenance(input),
    provenanceBadgeClass: input.provenanceBadgeClass,
    householdMemberId: input.householdMemberId,
    toolReceiptSha256: input.toolReceiptSha256,
    toolVerifiedAt: input.toolVerifiedAt,
    quotedThirdParty: input.quotedThirdParty,
    untrustedSourceUri: input.untrustedSourceUri,
    namespace: input.namespace ?? old.namespace,
    trust: input.trust,
    tainted: input.tainted,
    connectorKind: input.connectorKind,
    connectorUri: input.connectorUri,
    source: input.source,
    kind: input.kind,
    tags: input.tags,
  });
  const existingEnvelope = deriveProvenanceEnvelope(old);
  // Hard v7.1 provenance ceiling: [EXTERNAL:untrusted] and [QUOTED:third_party] have 0.0 write
  // authority and can NEVER supersede or overwrite an existing owner/trusted slot.
  if (incomingEnvelope.writeAuthority <= 0) {
    return { outcome: "refused", reason: "untrusted" };
  }
  const inputIsTold =
    resolveIncomingProvenance(input) === "owner_direct" &&
    incomingEnvelope.badgeClass === "owner_told";
  if (
    (isProtectedNote(old) || !canProvenanceOverwriteSlot(incomingEnvelope, existingEnvelope)) &&
    !inputIsTold
  ) {
    const held = await ctx.holdConflictingGuess(
      { ...input, namespace: input.namespace ?? old.namespace },
      oldId,
    );
    // A guess that merged into a note of his own is not held: that note already says it.
    if (!isHeldForReview(held)) return { outcome: "refused", reason: "same" };
    return { outcome: "held", memory: held, keptId: oldId };
  }
  const { memory } = await ctx.save({ ...input, namespace: input.namespace ?? old.namespace });
  if (memory.id === oldId) return { outcome: "refused", reason: "same" };
  const how: SetAsideReason = inputIsTold ? "replaced_by_owner" : "superseded";
  await ctx.invalidateFact(oldId, {
    ownerConfirmed: true,
    supersededById: memory.id,
    setAside: { by: "conversation", how, causeId: memory.id },
  });
  return { outcome: "replaced", memory, replacedId: oldId };
}

/**
 * Settles a flagged note the way the owner chose, so the next dreaming pass does not ask again.
 */
export async function resolveReviewMutation(
  ctx: MemoryStoreContext,
  id: string,
  decision: ReviewDecision,
): Promise<{ resolved: boolean; setAside: string[] }> {
  ctx.assertWritable();
  const memory = ctx.memories.find((m) => m.id === id);
  if (!memory?.reviewNeeded) return { resolved: false, setAside: [] };
  const partners = [...memory.reviewNeeded.conflictsWith];
  // The question "a newer guess disagrees with what you said": whichever note he keeps is his.
  const aboutAGuess =
    memory.reviewNeeded.code === "inferred_vs_owner" ||
    [memory.id, ...partners].some((pid) => {
      const note = ctx.memories.find((m) => m.id === pid);
      return note !== undefined && isHeldForReview(note);
    });
  if (decision.choice === "edit") {
    // The same words again would settle nothing: the next pass would ask the same question.
    if (oneLine(decision.text) === memory.text) {
      throw new Error(
        'The correction is the same as the note. Change its words, or choose "keep" or "both".',
      );
    }
    // Editing releases the note's marks and dismissals (see `update`).
    const updated = await ctx.update(id, decision.text, { ownerConfirmed: true });
    await ctx.releaseOrphanedHolds();
    return { resolved: updated !== null, setAside: [] };
  }
  clearReviewBetween(ctx.memories, id, partners);
  // Whatever stays active is no longer held back: he has seen it and decided.
  delete memory.heldForReview;
  const setAside: string[] = [];
  if (decision.choice === "both") {
    const dismiss = (note: Memory, other: string): void => {
      note.reviewDismissed = [...new Set([...(note.reviewDismissed ?? []), other])].slice(-64);
    };
    for (const partnerId of partners) {
      const partner = ctx.memories.find((m) => m.id === partnerId);
      if (!partner) continue;
      dismiss(memory, partnerId);
      dismiss(partner, id);
      delete partner.heldForReview;
    }
    await ctx.persist();
  } else {
    // Kept over his word, her guess is his word now: the cap on what she picked up herself,
    // and with it the forget that takes his set-aside note along, can no longer remove it.
    if (aboutAGuess) adoptAsHisMemory(ctx, memory);
    await ctx.persist();
    const at = new Date().toISOString();
    for (const partnerId of partners) {
      if (
        await ctx.invalidateFact(partnerId, {
          at,
          ownerConfirmed: true,
          setAside: { by: "review", how: "owner_kept_other", causeId: id },
        })
      ) {
        setAside.push(partnerId);
      }
    }
  }
  await ctx.releaseOrphanedHolds();
  return { resolved: true, setAside };
}
