import { createCipheriv, randomBytes } from "node:crypto";
import {
  DEFAULT_SYNONYMY_COSINE,
  type EncryptedHippoRagSqliteIndex,
} from "../hippoRagPpr.ts";
import { isUntrustedOrLocalOnlyMemory, type MemoryStore } from "../memory.ts";
import { isBriefCurrent } from "../sleepTimeDreaming.ts";
import { pruneDanglingReferences } from "./erasure.ts";
import {
  cloneProceduralSkill,
  cloneSemanticNote,
  compartmentAad,
  decryptVaultEntryInternal,
  deriveCompartmentAesKey,
  digestErasureIdentifierImpl,
  emptyMemoryOsState,
  indexEpisodicRecord,
  rebuildMemoryOsIndexes,
  slotKey,
} from "./helpers.ts";
import {
  DEFAULT_COMPARTMENT_ID,
  type BitemporalEpisodicRecord,
  type MemoryOsState,
  type ProceduralSkillRecord,
} from "./schemas.ts";
import { coreBriefIn, dropCoreBrief, mirrorIdOf } from "./noteMirror.ts";
import type { MemoryOsIndexes, MemoryOsPortableExportSnapshot } from "./types.ts";

/**
 * Mirrors verified non-quarantined facts & skills from `MemoryStore` into the 6-Tier Memory OS
 * without mutating `MemoryStore`, importing untrusted/tainted rows, or resurrecting erased items.
 * Synchronizes additions, edits/updates, bitemporal invalidations, and `forget`/quarantine removals.
 */
export function syncFromMemoryStoreMutation(
  state: MemoryOsState,
  indexes: MemoryOsIndexes,
  memoryStore: MemoryStore,
  nowMs: number,
): {
  mutated: boolean;
  importedFacts: number;
  importedSkills: number;
  updatedFacts: number;
  updatedSkills: number;
  removedFacts: number;
  removedSkills: number;
} {
  const exclusionPolicy = memoryStore.getExclusionPolicy();
  const history = memoryStore.allHistory();

  const erasedNodeDigests = new Set(state.erasedNodeIdDigests);
  const activeCompartmentSet = new Set(
    state.compartmentVault.compartments.map((c) => c.compartmentId),
  );
  const erasedCompDigests = new Set<string>([
    ...state.erasedCompartmentDigests,
    ...state.compartmentVault.erasedCompartments
      .filter((e) => !activeCompartmentSet.has(e.compartmentId))
      .map((e) => digestErasureIdentifierImpl(e.compartmentId)),
  ]);
  const isErased = (memId: string, compId: string): boolean =>
    erasedNodeDigests.has(digestErasureIdentifierImpl(memId)) ||
    erasedNodeDigests.has(digestErasureIdentifierImpl(`mem-${memId}`)) ||
    erasedCompDigests.has(digestErasureIdentifierImpl(compId));

  const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);

  const clampStr = (raw: string | undefined | null, max: number, fallback: string): string => {
    const trimmed = (raw ?? "").trim();
    const out = trimmed.length > 0 ? trimmed : fallback;
    return out.length > max ? out.slice(0, max) : out;
  };
  const clampTags = (tags: readonly string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of tags) {
      const t = raw.trim().slice(0, 80);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
      if (out.length >= 32) break;
    }
    return out;
  };
  const clampSteps = (points: readonly string[], fallback: string): string[] => {
    const src = points.length > 0 ? points : [fallback];
    const out = src
      .map((s) => s.trim().slice(0, 500))
      .filter((s) => s.length > 0)
      .slice(0, 64);
    return out.length > 0 ? out : [clampStr(fallback, 500, "skill")];
  };
  const fallbackIso = new Date(nowMs).toISOString();

  // Track newest active replacement per (compartmentId, entity, attribute) for supersession linkage.
  const activeSlotWinner = new Map<string, string>();
  for (const mem of history) {
    if (mem.kind === "skill") continue;
    if (mem.validUntil !== undefined && mem.validUntil !== null) continue;
    if (isUntrustedOrLocalOnlyMemory(mem) || exclusionPolicy?.isMemoryExcluded(mem)) continue;
    const compId = clampStr(mem.namespace, 96, DEFAULT_COMPARTMENT_ID);
    if (isErased(mem.id, compId)) continue;
    const entity = clampStr(mem.subject, 160, "owner");
    const attribute = clampStr(mem.field, 160, clampStr(mem.kind, 160, "fact"));
    activeSlotWinner.set(
      slotKey(compId, entity, attribute),
      mirrorIdOf(mem.id),
    );
  }

  const retainedEpisodicIds = new Set<string>();
  const retainedSkillIds = new Set<string>();
  const skillById = new Map(state.proceduralSkills.map((s) => [s.id, s]));

  let importedFacts = 0;
  let importedSkills = 0;
  let updatedFacts = 0;
  let updatedSkills = 0;
  let removedFacts = 0;
  let removedSkills = 0;
  let mutated = false;
  let needsReindex = false;

  for (const mem of history) {
    if (isUntrustedOrLocalOnlyMemory(mem) || exclusionPolicy?.isMemoryExcluded(mem)) continue;
    const compId = clampStr(mem.namespace, 96, DEFAULT_COMPARTMENT_ID);
    if (isErased(mem.id, compId)) continue;
    const mirrorId = mirrorIdOf(mem.id);
    const provenanceParent = clampStr(mem.id, 128, mirrorId);
    const invalidatedAt =
      mem.validUntil !== undefined && mem.validUntil !== null
        ? mem.validUntil.trim().slice(0, 64) || null
        : null;

    if (mem.kind === "skill") {
      if (invalidatedAt !== null) continue;
      retainedSkillIds.add(mirrorId);
      const nextName = clampStr(mem.text, 180, "skill");
      const nextDesc = (mem.reason ?? "").slice(0, 1000);
      const nextTrigger = clampStr(mem.text, 240, nextName);
      const nextSteps = clampSteps(mem.points, mem.text);
      const nextVerified = mem.provenanceClass === "owner_direct" || mem.source === "explicit";
      const nextTags = clampTags(mem.tags);
      const nextCreatedAt = clampStr(mem.createdAt, 64, fallbackIso);
      const nextUpdatedAt = clampStr(mem.updatedAt, 64, nextCreatedAt);
      const nextHits = Math.max(0, Math.trunc(mem.hits));
      const existingSkill = skillById.get(mirrorId);
      if (!existingSkill) {
        const createdSkill: ProceduralSkillRecord = {
          id: mirrorId,
          name: nextName,
          description: nextDesc,
          triggerPattern: nextTrigger,
          steps: nextSteps,
          preconditions: [],
          verified: nextVerified,
          successCount: nextHits,
          failureCount: 0,
          tags: nextTags,
          compartmentId: compId,
          provenanceParents: [provenanceParent],
          createdAt: nextCreatedAt,
          updatedAt: nextUpdatedAt,
        };
        state.proceduralSkills.push(createdSkill);
        skillById.set(mirrorId, createdSkill);
        importedSkills += 1;
        mutated = true;
      } else if (
        existingSkill.name !== nextName ||
        existingSkill.description !== nextDesc ||
        existingSkill.triggerPattern !== nextTrigger ||
        !arraysEqual(existingSkill.steps, nextSteps) ||
        existingSkill.verified !== nextVerified ||
        existingSkill.successCount !== nextHits ||
        !arraysEqual(existingSkill.tags, nextTags) ||
        existingSkill.compartmentId !== compId ||
        existingSkill.updatedAt !== nextUpdatedAt
      ) {
        existingSkill.name = nextName;
        existingSkill.description = nextDesc;
        existingSkill.triggerPattern = nextTrigger;
        existingSkill.steps = nextSteps;
        existingSkill.verified = nextVerified;
        existingSkill.successCount = nextHits;
        existingSkill.tags = nextTags;
        existingSkill.compartmentId = compId;
        existingSkill.updatedAt = nextUpdatedAt;
        updatedSkills += 1;
        mutated = true;
      }
      continue;
    }

    const existingEp = indexes.episodicById.get(mirrorId);
    // Only retain invalidated MemoryStore notes if they were already mirrored (preserving
    // bitemporal supersession lineage) or if they have explicit typed-mutation metadata.
    if (invalidatedAt !== null && !existingEp && !(mem.subject && mem.field)) {
      continue;
    }
    retainedEpisodicIds.add(mirrorId);

    const nextEntity = clampStr(mem.subject, 160, "owner");
    const nextAttribute = clampStr(mem.field, 160, clampStr(mem.kind, 160, "fact"));
    const rawMemValue = mem.value?.trim() || "";
    const staleEditedValue =
      mem.source === "user-edited" &&
      rawMemValue.length > 0 &&
      !mem.text.toLowerCase().includes(rawMemValue.toLowerCase());
    const nextValue = (!staleEditedValue && rawMemValue ? rawMemValue : mem.text).slice(0, 4000);
    const nextSummary = mem.text.slice(0, 4000);
    const nextSourceTurnId = mem.sourceTurnId ? mem.sourceTurnId.slice(0, 128) : null;
    const nextTags = clampTags(mem.tags);
    const nextConfidence = mem.provenanceClass === "owner_direct" ? 1 : 0.85;
    const nextValidFrom = clampStr(mem.validFrom ?? mem.createdAt, 64, fallbackIso);
    const nextValidTo = invalidatedAt;
    const nextIngestedAt = clampStr(mem.ingestedAt ?? mem.createdAt, 64, nextValidFrom);
    const nextSupersededAt = invalidatedAt;
    const slotWinner = activeSlotWinner.get(slotKey(compId, nextEntity, nextAttribute));
    const nextSupersededById =
      invalidatedAt !== null && slotWinner && slotWinner !== mirrorId
        ? slotWinner.slice(0, 128)
        : null;

    if (!existingEp) {
      const ep: BitemporalEpisodicRecord = {
        id: mirrorId,
        entity: nextEntity,
        attribute: nextAttribute,
        value: nextValue,
        summary: nextSummary,
        compartmentId: compId,
        sourceTurnId: nextSourceTurnId,
        turnNumber: 0,
        provenanceParents: [provenanceParent],
        tags: nextTags,
        confidence: nextConfidence,
        validFrom: nextValidFrom,
        validTo: nextValidTo,
        explicitValidTo: null,
        ingestedAt: nextIngestedAt,
        supersededAt: nextSupersededAt,
        supersededById: nextSupersededById,
      };
      state.episodicEvents.push(ep);
      indexEpisodicRecord(indexes, ep);
      if (invalidatedAt === null) importedFacts += 1;
      else updatedFacts += 1;
      mutated = true;
    } else if (
      existingEp.entity !== nextEntity ||
      existingEp.attribute !== nextAttribute ||
      existingEp.value !== nextValue ||
      existingEp.summary !== nextSummary ||
      existingEp.compartmentId !== compId ||
      existingEp.sourceTurnId !== nextSourceTurnId ||
      !arraysEqual(existingEp.tags, nextTags) ||
      existingEp.confidence !== nextConfidence ||
      existingEp.validFrom !== nextValidFrom ||
      existingEp.validTo !== nextValidTo ||
      existingEp.supersededAt !== nextSupersededAt ||
      existingEp.supersededById !== nextSupersededById
    ) {
      existingEp.entity = nextEntity;
      existingEp.attribute = nextAttribute;
      existingEp.value = nextValue;
      existingEp.summary = nextSummary;
      existingEp.compartmentId = compId;
      existingEp.sourceTurnId = nextSourceTurnId;
      existingEp.tags = nextTags;
      existingEp.confidence = nextConfidence;
      existingEp.validFrom = nextValidFrom;
      existingEp.validTo = nextValidTo;
      existingEp.explicitValidTo = null;
      existingEp.supersededAt = nextSupersededAt;
      existingEp.supersededById = nextSupersededById;
      updatedFacts += 1;
      mutated = true;
      needsReindex = true;
    }
  }

  // Propagate deletions (`forget`), quarantine, untrusted/local-only marks, and exclusions.
  const removedIds = new Set<string>();
  const nextEpisodic: BitemporalEpisodicRecord[] = [];
  for (const ep of state.episodicEvents) {
    if (ep.id.startsWith("mem-") && !retainedEpisodicIds.has(ep.id)) {
      removedIds.add(ep.id);
      removedFacts += 1;
      mutated = true;
      needsReindex = true;
    } else {
      nextEpisodic.push(ep);
    }
  }
  if (removedFacts > 0) {
    state.episodicEvents = nextEpisodic;
  }

  const nextSkills: ProceduralSkillRecord[] = [];
  for (const sk of state.proceduralSkills) {
    if (sk.id.startsWith("mem-") && !retainedSkillIds.has(sk.id)) {
      removedIds.add(sk.id);
      removedSkills += 1;
      mutated = true;
    } else {
      nextSkills.push(sk);
    }
  }
  if (removedSkills > 0) {
    state.proceduralSkills = nextSkills;
  }

  if (removedIds.size > 0) {
    pruneDanglingReferences(state, removedIds);
  }
  const brief = coreBriefIn(state);
  if (brief) {
    const madeOf = new Set(brief.provenanceParents);
    const notes = history.filter((note) => madeOf.has(note.id));
    if (!isBriefCurrent(brief.value, notes, exclusionPolicy)) {
      dropCoreBrief(state);
      mutated = true;
    }
  }
  if (needsReindex) {
    rebuildMemoryOsIndexes(indexes, state);
  }

  return {
    mutated,
    importedFacts,
    importedSkills,
    updatedFacts,
    updatedSkills,
    removedFacts,
    removedSkills,
  };
}

/** Serializes clean, active-only Memory OS state for portable `.anlife` export (zero erased data). */
export function exportPortableSnapshotSync(state: MemoryOsState): MemoryOsPortableExportSnapshot {
  const erasedCompSet = new Set(
    state.compartmentVault.erasedCompartments.map((e) => e.compartmentId),
  );
  const activeComps = state.compartmentVault.compartments.filter(
    (c) =>
      !erasedCompSet.has(c.compartmentId) ||
      c.epoch >
        (state.compartmentVault.erasedCompartments.find(
          (e) => e.compartmentId === c.compartmentId,
        )?.lastEpoch ?? 0),
  );
  const activeCompMap = new Map(activeComps.map((c) => [c.compartmentId, c]));

  const decryptedVaultEntries: MemoryOsPortableExportSnapshot["decryptedVaultEntries"] = [];
  for (const entry of state.compartmentVault.entries) {
    const comp = activeCompMap.get(entry.compartmentId);
    if (!comp || entry.epoch !== comp.epoch) continue;
    const payload = decryptVaultEntryInternal<unknown>(state, comp, entry);
    decryptedVaultEntries.push({
      entryId: entry.entryId,
      compartmentId: entry.compartmentId,
      label: entry.label,
      tags: [...entry.tags],
      provenanceParents: [...entry.provenanceParents],
      payloadJson: JSON.stringify(payload),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
  }

  const isAllowedComp = (compId: string): boolean => {
    if (compId === DEFAULT_COMPARTMENT_ID) return true;
    if (activeCompMap.has(compId)) return true;
    return !erasedCompSet.has(compId);
  };

  return {
    coreWorking: {
      facts: state.coreWorking.facts
        .filter((f) => isAllowedComp(f.compartmentId))
        .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] })),
      scratchpad: state.coreWorking.scratchpad
        .filter((s) => isAllowedComp(s.compartmentId))
        .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] })),
    },
    episodicEvents: state.episodicEvents
      .filter((e) => isAllowedComp(e.compartmentId))
      .map((e) => ({ ...e, provenanceParents: [...e.provenanceParents], tags: [...e.tags] })),
    semanticNotes: state.semanticNotes
      .filter((n) => isAllowedComp(n.compartmentId))
      .map((n) => cloneSemanticNote(n)),
    proceduralSkills: state.proceduralSkills
      .filter((sk) => isAllowedComp(sk.compartmentId))
      .map((sk) => cloneProceduralSkill(sk)),
    resourceArtifacts: state.resourceArtifacts
      .filter((r) => isAllowedComp(r.compartmentId))
      .map((r) => ({ ...r, tags: [...r.tags], provenanceParents: [...r.provenanceParents] })),
    activeCompartments: activeComps.map((c) => ({
      compartmentId: c.compartmentId,
      label: c.label,
      epoch: c.epoch,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    })),
    decryptedVaultEntries,
    erasedCompartmentDigests: [
      ...new Set([
        ...state.compartmentVault.erasedCompartments.map((e) =>
          digestErasureIdentifierImpl(e.compartmentId),
        ),
        ...state.erasedCompartmentDigests,
      ]),
    ].sort(),
    erasedNodeIdDigests: [...state.erasedNodeIdDigests],
  };
}

/**
 * Builds a new Memory OS state from a verified portable `.anlife` snapshot, generating fresh
 * local HKDF compartment keys on the destination machine and refusing to resurrect any
 * tombstoned IDs or compartments across multi-hop exports.
 */
export function buildImportedPortableState(
  currentState: MemoryOsState,
  snapshot: MemoryOsPortableExportSnapshot,
  nowMs: number,
): MemoryOsState {
  const preservedCompartmentDigests = new Set<string>([
    ...currentState.compartmentVault.erasedCompartments.map((e) =>
      digestErasureIdentifierImpl(e.compartmentId),
    ),
    ...currentState.erasedCompartmentDigests,
    ...snapshot.erasedCompartmentDigests,
  ]);
  const forbiddenDigests = new Set<string>([
    ...currentState.erasedNodeIdDigests,
    ...snapshot.erasedNodeIdDigests,
    ...preservedCompartmentDigests,
  ]);
  const isForbidden = (id: string, compId: string): boolean =>
    forbiddenDigests.has(digestErasureIdentifierImpl(id)) ||
    forbiddenDigests.has(digestErasureIdentifierImpl(compId));

  const freshState = emptyMemoryOsState(nowMs);
  freshState.compartmentVault.erasedCompartments =
    currentState.compartmentVault.erasedCompartments.map((e) => ({ ...e }));
  freshState.erasedCompartmentDigests = [...preservedCompartmentDigests].sort();
  freshState.erasedNodeIdDigests = [...forbiddenDigests].sort();

  freshState.coreWorking.facts = snapshot.coreWorking.facts
    .filter((f) => !isForbidden(f.id, f.compartmentId))
    .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] }));
  freshState.coreWorking.scratchpad = snapshot.coreWorking.scratchpad
    .filter((s) => !isForbidden(s.id, s.compartmentId))
    .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] }));
  freshState.episodicEvents = snapshot.episodicEvents
    .filter((e) => !isForbidden(e.id, e.compartmentId))
    .map((e) => ({ ...e, provenanceParents: [...e.provenanceParents], tags: [...e.tags] }));
  freshState.semanticNotes = snapshot.semanticNotes
    .filter((n) => !isForbidden(n.id, n.compartmentId))
    .map((n) => cloneSemanticNote(n));
  freshState.proceduralSkills = snapshot.proceduralSkills
    .filter((sk) => !isForbidden(sk.id, sk.compartmentId))
    .map((sk) => cloneProceduralSkill(sk));
  freshState.resourceArtifacts = snapshot.resourceArtifacts
    .filter((r) => !isForbidden(r.id, r.compartmentId))
    .map((r) => ({ ...r, tags: [...r.tags], provenanceParents: [...r.provenanceParents] }));

  // Re-create active compartments with fresh random HKDF salts on destination machine!
  for (const compMeta of snapshot.activeCompartments) {
    if (forbiddenDigests.has(digestErasureIdentifierImpl(compMeta.compartmentId))) continue;
    freshState.compartmentVault.compartments.push({
      compartmentId: compMeta.compartmentId,
      label: compMeta.label,
      epoch: compMeta.epoch,
      saltB64: randomBytes(32).toString("base64"),
      createdAt: compMeta.createdAt,
      updatedAt: compMeta.updatedAt,
    });
  }

  // Re-seal decrypted vault entries under the destination's freshly derived HKDF keys!
  const masterKey = Buffer.from(freshState.masterKeyB64, "base64");
  try {
    for (const plainEntry of snapshot.decryptedVaultEntries) {
      if (isForbidden(plainEntry.entryId, plainEntry.compartmentId)) continue;
      const comp = freshState.compartmentVault.compartments.find(
        (c) => c.compartmentId === plainEntry.compartmentId,
      );
      if (!comp) continue;
      const salt = Buffer.from(comp.saltB64, "base64");
      const derived = deriveCompartmentAesKey(masterKey, salt, comp.compartmentId, comp.epoch);
      try {
        const iv = randomBytes(12);
        const aad = compartmentAad(comp.compartmentId, plainEntry.entryId, comp.epoch);
        const cipher = createCipheriv("aes-256-gcm", derived, iv);
        cipher.setAAD(aad);
        const ct = Buffer.concat([
          cipher.update(Buffer.from(plainEntry.payloadJson, "utf8")),
          cipher.final(),
        ]);
        const tag = cipher.getAuthTag();
        freshState.compartmentVault.entries.push({
          entryId: plainEntry.entryId,
          compartmentId: comp.compartmentId,
          epoch: comp.epoch,
          label: plainEntry.label,
          tags: [...plainEntry.tags],
          provenanceParents: [...plainEntry.provenanceParents],
          ivB64: iv.toString("base64"),
          tagB64: tag.toString("base64"),
          ciphertextB64: ct.toString("base64"),
          createdAt: plainEntry.createdAt,
          updatedAt: plainEntry.updatedAt,
        });
      } finally {
        derived.fill(0);
        salt.fill(0);
      }
    }
  } finally {
    masterKey.fill(0);
  }

  return freshState;
}

export function syncHotIndexToSqliteInternal(
  state: MemoryOsState,
  sqliteIndex: EncryptedHippoRagSqliteIndex,
  vectors?: ReadonlyMap<string, Float32Array>,
  options: { materializeSynonyms?: boolean; minSynonymCosine?: number } = {},
): { notesSynced: number; entityEdgesSynced: number; synonymyEdgesSynced: number } {
  const noteEntries = [
    ...state.semanticNotes.map((n) => ({
      id: n.id,
      tier: "semantic" as const,
      title: n.title,
      content: n.content,
      entities: n.keywords,
      tags: n.tags,
      provenanceClass: "owner_direct" as const,
      updatedAt: n.updatedAt,
      ...(vectors?.get(n.id) ? { vector: vectors.get(n.id) } : {}),
    })),
    ...state.episodicEvents
      .filter((e) => e.supersededAt === null && e.validTo === null)
      .map((e) => ({
        id: e.id,
        tier: "episodic" as const,
        title: `${e.entity} ${e.attribute}`,
        content: e.summary || `${e.entity} ${e.attribute}: ${e.value}`,
        entities: [e.entity, e.attribute, e.value].filter(Boolean),
        tags: e.tags,
        provenanceClass: "owner_direct" as const,
        updatedAt: e.ingestedAt,
        ...(vectors?.get(e.id) ? { vector: vectors.get(e.id) } : {}),
      })),
  ];
  sqliteIndex.upsertNotesBatch(noteEntries);

  const entityEdges = [
    ...state.episodicEvents
      .filter((e) => e.supersededAt === null && e.validTo === null)
      .map((e) => ({
        sourceEntity: e.entity,
        relation: e.attribute,
        targetEntity: e.value,
        factId: e.id,
        provenanceClass: "owner_direct" as const,
        weight: e.confidence,
        validFrom: e.validFrom,
        validUntil: e.validTo,
      })),
    ...state.semanticNotes.flatMap((n) =>
      n.links.map((lnk) => ({
        sourceEntity: n.id,
        relation: lnk.relation,
        targetEntity: lnk.targetId,
        factId: n.id,
        provenanceClass: "owner_direct" as const,
        weight: lnk.weight,
        validFrom: lnk.createdAt,
        validUntil: null,
      })),
    ),
  ];
  const writtenEdges = sqliteIndex.upsertEntityEdgesBatch(entityEdges);
  let synCount = 0;
  if (options.materializeSynonyms === true) {
    const pairs = sqliteIndex.vectorIndex.computeSynonymyPairs({
      minCosine: options.minSynonymCosine ?? DEFAULT_SYNONYMY_COSINE,
    });
    const writtenSyn = sqliteIndex.upsertSynonymyEdgesBatch(pairs);
    synCount = writtenSyn.length;
  }
  return {
    notesSynced: noteEntries.length,
    entityEdgesSynced: writtenEdges.length,
    synonymyEdgesSynced: synCount,
  };
}
