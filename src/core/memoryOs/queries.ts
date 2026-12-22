import {
  cloneProceduralSkill,
  cloneSemanticNote,
  computeStats,
  normalizeKey,
  parseTimestampMs,
  slotKey,
  tokenizeMemoryText,
} from "./helpers.ts";
import type {
  BitemporalEpisodicRecord,
  MemoryOsState,
  ProceduralSkillRecord,
  SemanticNote,
} from "./schemas.ts";
import type {
  BitemporalQueryOptions,
  MemoryOsIndexes,
  MemoryOsInspectionSnapshot,
  SemanticTraversalHit,
} from "./types.ts";

export function buildInspectionSnapshot(
  state: MemoryOsState,
  options: { limit?: number; compartmentId?: string } = {},
): MemoryOsInspectionSnapshot {
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 25)));
  const compFilter = options.compartmentId?.trim() || undefined;
  const stats = computeStats(state);
  const matchComp = <T extends { compartmentId: string }>(item: T): boolean =>
    !compFilter || item.compartmentId === compFilter;

  const coreFacts = state.coreWorking.facts
    .filter(matchComp)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.priority - a.priority)
    .slice(0, limit)
    .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] }));

  const scratchpad = state.coreWorking.scratchpad
    .filter(matchComp)
    .slice(-limit)
    .reverse()
    .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] }));

  const episodicEvents = state.episodicEvents
    .filter(matchComp)
    .slice()
    .sort((a, b) => Date.parse(b.ingestedAt) - Date.parse(a.ingestedAt))
    .slice(0, limit)
    .map((e) => ({
      ...e,
      tags: [...e.tags],
      provenanceParents: [...e.provenanceParents],
    }));

  const semanticNotes = state.semanticNotes
    .filter(matchComp)
    .slice(-limit)
    .reverse()
    .map((n) => cloneSemanticNote(n));

  const proceduralSkills = state.proceduralSkills
    .filter(matchComp)
    .slice(-limit)
    .reverse()
    .map((sk) => cloneProceduralSkill(sk));

  const resourceArtifacts = state.resourceArtifacts
    .filter(matchComp)
    .slice(-limit)
    .reverse()
    .map((r) => ({
      ...r,
      tags: [...r.tags],
      provenanceParents: [...r.provenanceParents],
    }));

  const entryCountByComp = new Map<string, number>();
  for (const entry of state.compartmentVault.entries) {
    entryCountByComp.set(
      entry.compartmentId,
      (entryCountByComp.get(entry.compartmentId) ?? 0) + 1,
    );
  }
  const compartments = state.compartmentVault.compartments
    .filter((c) => !compFilter || c.compartmentId === compFilter)
    .slice(0, limit)
    .map((c) => ({
      compartmentId: c.compartmentId,
      label: c.label,
      epoch: c.epoch,
      entryCount: entryCountByComp.get(c.compartmentId) ?? 0,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));

  return {
    stats,
    tiers: {
      coreFacts,
      scratchpad,
      episodicEvents,
      semanticNotes,
      proceduralSkills,
      resourceArtifacts,
      compartments,
      erasedCompartmentCount: state.compartmentVault.erasedCompartments.length,
    },
  };
}

export function queryBitemporalSync(
  state: MemoryOsState | null,
  indexes: MemoryOsIndexes,
  nowMs: number,
  options: BitemporalQueryOptions,
): BitemporalEpisodicRecord[] {
  if (!state) return [];

  const asOfIngestedMs = parseTimestampMs(options.asOfIngested);
  const asOfValidMs = parseTimestampMs(options.asOfValid);
  const compartmentFilter = options.compartmentId?.trim() || null;
  const entityNorm = options.entity ? normalizeKey(options.entity) : null;
  const attrNorm = options.attribute ? normalizeKey(options.attribute) : null;
  const queryTokens = options.query ? tokenizeMemoryText(options.query) : [];
  const limit = Math.max(1, options.limit ?? 20);

  // Narrow candidate pool via fast in-memory indexes.
  let candidates: BitemporalEpisodicRecord[];
  if (compartmentFilter && entityNorm && attrNorm) {
    candidates = indexes.episodicBySlot.get(slotKey(compartmentFilter, entityNorm, attrNorm)) ?? [];
  } else if (entityNorm) {
    candidates = indexes.episodicByEntity.get(entityNorm) ?? [];
  } else if (queryTokens.length > 0) {
    const idCounts = new Map<string, number>();
    for (const tok of queryTokens) {
      const ids = indexes.episodicTokenIndex.get(tok);
      if (!ids) continue;
      for (const id of ids) {
        idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
      }
    }
    candidates = [];
    for (const id of idCounts.keys()) {
      const rec = indexes.episodicById.get(id);
      if (rec) candidates.push(rec);
    }
  } else {
    candidates = state.episodicEvents;
  }

  const scored: Array<{ rec: BitemporalEpisodicRecord; score: number; validFromMs: number }> = [];
  for (const rec of candidates) {
    if (compartmentFilter && rec.compartmentId !== compartmentFilter) continue;
    if (entityNorm && normalizeKey(rec.entity) !== entityNorm) continue;
    if (attrNorm && normalizeKey(rec.attribute) !== attrNorm) continue;

    const ingestedMs = Date.parse(rec.ingestedAt);
    const supersededMs = parseTimestampMs(rec.supersededAt);
    const validFromMs = Date.parse(rec.validFrom);

    // Transaction-time filter (asOfIngested)
    if (asOfIngestedMs !== null && ingestedMs > asOfIngestedMs) {
      continue;
    }

    // Was this record already superseded as of `asOfIngestedMs` (or now)?
    const isSupersededAtQueryTime =
      supersededMs !== null && (asOfIngestedMs === null || supersededMs <= asOfIngestedMs);

    if (!options.includeSuperseded) {
      if (asOfValidMs === null) {
        // Current-state query: exclude superseded records (and records explicitly ended before now).
        if (isSupersededAtQueryTime) continue;
        const effEnd = parseTimestampMs(rec.explicitValidTo ?? rec.validTo);
        if (effEnd !== null && effEnd <= nowMs) continue;
      } else {
        // Point-in-time valid query `(asOfValid, asOfIngested)`:
        // If superseded *after* `asOfIngestedMs`, its validTo at `asOfIngestedMs` was still `explicitValidTo`!
        const effectiveValidToMs = isSupersededAtQueryTime
          ? parseTimestampMs(rec.validTo)
          : parseTimestampMs(rec.explicitValidTo);
        if (validFromMs > asOfValidMs) continue;
        if (effectiveValidToMs !== null && asOfValidMs >= effectiveValidToMs) continue;
      }
    }

    let score = rec.confidence;
    if (queryTokens.length > 0) {
      const haystack = `${rec.entity} ${rec.attribute} ${rec.value} ${rec.summary} ${rec.tags.join(" ")}`.toLowerCase();
      let hits = 0;
      for (const tok of queryTokens) {
        if (haystack.includes(tok)) hits += 1;
      }
      if (hits === 0) continue;
      score += hits * 2;
    }

    scored.push({ rec, score, validFromMs });
  }

  scored.sort(
    (a, b) => b.score - a.score || b.validFromMs - a.validFromMs || b.rec.turnNumber - a.rec.turnNumber,
  );
  return scored.slice(0, limit).map(({ rec }) => ({
    ...rec,
    provenanceParents: [...rec.provenanceParents],
    tags: [...rec.tags],
  }));
}

export function attachBidirectionalLink(
  a: SemanticNote,
  b: SemanticNote,
  relation: string,
  weight: number,
  nowIso: string,
): void {
  const cleanRel = relation.trim().slice(0, 96) || "related";
  if (!a.links.some((l) => l.targetId === b.id && l.relation === cleanRel)) {
    if (a.links.length < 128) {
      a.links.push({ targetId: b.id, relation: cleanRel, weight, createdAt: nowIso });
      a.updatedAt = nowIso;
    }
  }
  if (!b.links.some((l) => l.targetId === a.id && l.relation === cleanRel)) {
    if (b.links.length < 128) {
      b.links.push({ targetId: a.id, relation: cleanRel, weight, createdAt: nowIso });
      b.updatedAt = nowIso;
    }
  }
}

export function traverseSemanticGraphSync(
  indexes: MemoryOsIndexes,
  seedIds: readonly string[],
  options: { maxHops?: number; compartmentId?: string; limit?: number } = {},
): SemanticTraversalHit[] {
  const maxHops = Math.max(0, Math.min(6, options.maxHops ?? 2));
  const limit = Math.max(1, options.limit ?? 32);
  const compartmentFilter = options.compartmentId?.trim() || null;

  const visited = new Set<string>();
  const queue: Array<{ id: string; hop: number; path: string[]; score: number }> = [];
  const hits: SemanticTraversalHit[] = [];

  for (const id of seedIds) {
    const note = indexes.semanticById.get(id);
    if (!note || visited.has(id)) continue;
    if (compartmentFilter && note.compartmentId !== compartmentFilter) continue;
    visited.add(id);
    queue.push({ id, hop: 0, path: [id], score: 1 });
  }

  while (queue.length > 0 && hits.length < limit) {
    const curr = queue.shift();
    if (!curr) break;
    const note = indexes.semanticById.get(curr.id);
    if (!note) continue;
    hits.push({
      note: cloneSemanticNote(note),
      hopDistance: curr.hop,
      path: curr.path,
      score: curr.score,
    });
    if (curr.hop >= maxHops) continue;
    for (const link of note.links) {
      if (visited.has(link.targetId)) continue;
      const nextNote = indexes.semanticById.get(link.targetId);
      if (!nextNote) continue;
      if (compartmentFilter && nextNote.compartmentId !== compartmentFilter) continue;
      visited.add(link.targetId);
      queue.push({
        id: link.targetId,
        hop: curr.hop + 1,
        path: [...curr.path, link.targetId],
        score: Number((curr.score * 0.7 * Math.min(2, link.weight)).toFixed(4)),
      });
    }
  }

  return hits;
}

export function querySemanticNotesSync(
  indexes: MemoryOsIndexes,
  query: string,
  options: { compartmentId?: string; maxHops?: number; limit?: number } = {},
): SemanticTraversalHit[] {
  const tokens = tokenizeMemoryText(query);
  if (tokens.length === 0) return [];
  const compartmentFilter = options.compartmentId?.trim() || null;
  const maxHops = Math.max(0, Math.min(4, options.maxHops ?? 2));
  const limit = Math.max(1, options.limit ?? 16);

  const scores = new Map<string, number>();
  for (const tok of tokens) {
    const ids = indexes.semanticTokenIndex.get(tok);
    if (!ids) continue;
    for (const id of ids) {
      const note = indexes.semanticById.get(id);
      if (!note) continue;
      if (compartmentFilter && note.compartmentId !== compartmentFilter) continue;
      scores.set(id, (scores.get(id) ?? 0) + 1);
    }
  }

  const topSeeds = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.min(6, limit));

  const visited = new Set<string>();
  const hits: SemanticTraversalHit[] = [];
  const queue: Array<{ id: string; hop: number; path: string[]; score: number }> = [];

  for (const [id, rawScore] of topSeeds) {
    visited.add(id);
    queue.push({ id, hop: 0, path: [id], score: rawScore });
  }

  while (queue.length > 0 && hits.length < limit) {
    const curr = queue.shift();
    if (!curr) break;
    const note = indexes.semanticById.get(curr.id);
    if (!note) continue;
    note.accessCount += 1;
    hits.push({
      note: cloneSemanticNote(note),
      hopDistance: curr.hop,
      path: curr.path,
      score: curr.score,
    });
    if (curr.hop >= maxHops) continue;
    for (const link of note.links) {
      if (visited.has(link.targetId)) continue;
      const next = indexes.semanticById.get(link.targetId);
      if (!next) continue;
      if (compartmentFilter && next.compartmentId !== compartmentFilter) continue;
      visited.add(link.targetId);
      queue.push({
        id: link.targetId,
        hop: curr.hop + 1,
        path: [...curr.path, link.targetId],
        score: Number((curr.score * 0.65 * Math.min(2, link.weight)).toFixed(4)),
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || a.hopDistance - b.hopDistance);
  return hits.slice(0, limit);
}

export function queryProceduralSkillsSync(
  state: MemoryOsState,
  query: string,
  options: { verifiedOnly?: boolean; compartmentId?: string; limit?: number } = {},
): ProceduralSkillRecord[] {
  const tokens = tokenizeMemoryText(query);
  const limit = Math.max(1, options.limit ?? 10);
  const matches: Array<{ skill: ProceduralSkillRecord; score: number }> = [];
  for (const skill of state.proceduralSkills) {
    if (options.verifiedOnly && !skill.verified) continue;
    if (options.compartmentId && skill.compartmentId !== options.compartmentId) continue;
    if (tokens.length === 0) {
      matches.push({ skill, score: skill.verified ? 2 : 1 });
      continue;
    }
    const hay = `${skill.name} ${skill.description} ${skill.triggerPattern} ${skill.steps.join(" ")} ${skill.tags.join(" ")}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 1;
    }
    if (score > 0) matches.push({ skill, score: score + (skill.verified ? 0.5 : 0) });
  }
  matches.sort((a, b) => b.score - a.score || b.skill.successCount - a.skill.successCount);
  return matches.slice(0, limit).map((m) => cloneProceduralSkill(m.skill));
}
