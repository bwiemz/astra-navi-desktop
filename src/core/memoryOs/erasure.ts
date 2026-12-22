import { compileErasureTokenMatcher } from "../memory/policy.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  decryptVaultEntryInternal,
  deriveCompartmentAesKey,
  digestErasureIdentifierImpl,
  rebuildMemoryOsIndexes,
} from "./helpers.ts";
import type { CompartmentVaultEntry, MemoryOsState } from "./schemas.ts";
import type {
  CompartmentShredResult,
  MemoryOsIndexes,
  ProvenanceSubgraphPurgeResult,
} from "./types.ts";

export function pruneDanglingReferences(
  state: MemoryOsState,
  dropSet: ReadonlySet<string>,
): void {
  if (dropSet.size === 0) return;
  for (const f of state.coreWorking.facts) {
    f.provenanceParents = f.provenanceParents.filter((p) => !dropSet.has(p));
  }
  for (const s of state.coreWorking.scratchpad) {
    s.provenanceParents = s.provenanceParents.filter((p) => !dropSet.has(p));
  }
  for (const e of state.episodicEvents) {
    e.provenanceParents = e.provenanceParents.filter((p) => !dropSet.has(p));
    if (e.supersededById && dropSet.has(e.supersededById)) {
      e.supersededById = null;
    }
  }
  for (const n of state.semanticNotes) {
    n.links = n.links.filter((l) => !dropSet.has(l.targetId));
    n.provenanceParents = n.provenanceParents.filter((p) => !dropSet.has(p));
  }
  for (const sk of state.proceduralSkills) {
    sk.provenanceParents = sk.provenanceParents.filter((p) => !dropSet.has(p));
  }
  for (const r of state.resourceArtifacts) {
    r.provenanceParents = r.provenanceParents.filter((p) => !dropSet.has(p));
  }
  for (const v of state.compartmentVault.entries) {
    v.provenanceParents = v.provenanceParents.filter((p) => !dropSet.has(p));
  }
}

export function recordErasedDigests(state: MemoryOsState, ids: readonly string[]): void {
  const existing = new Set(state.erasedNodeIdDigests);
  for (const id of ids) {
    const d = digestErasureIdentifierImpl(id);
    if (!existing.has(d)) {
      existing.add(d);
      state.erasedNodeIdDigests.push(d);
    }
  }
  if (state.erasedNodeIdDigests.length > 10_000) {
    state.erasedNodeIdDigests.splice(0, state.erasedNodeIdDigests.length - 10_000);
  }
}

/**
 * Cryptographically shreds a compartment:
 * 1. Zeroizes compartment salt & derived key buffers in memory (`fill(0)`),
 * 2. Deletes the compartment key record and bumps `erasedCompartments` epoch,
 * 3. Purges ALL vault entries and ALL records across Tiers 1–5 tagged with `compartmentId`,
 * (Caller persists durably so zero bytes of the compartment key or payloads remain on disk.)
 */
export function shredCompartmentMutation(
  state: MemoryOsState,
  indexes: MemoryOsIndexes,
  compartmentId: string,
  nowMs: number,
): CompartmentShredResult {
  const cleanId = compartmentId.trim();
  const shreddedAt = new Date(nowMs).toISOString();

  let keyDestroyed = false;
  let prevEpoch = 0;
  const compIdx = state.compartmentVault.compartments.findIndex(
    (c) => c.compartmentId === cleanId,
  );
  const comp = compIdx >= 0 ? state.compartmentVault.compartments[compIdx] : undefined;
  if (comp) {
    prevEpoch = comp.epoch;
    // Explicitly derive & zeroize key + salt buffers before dropping references.
    const masterKey = Buffer.from(state.masterKeyB64, "base64");
    const saltBuf = Buffer.from(comp.saltB64, "base64");
    const derived = deriveCompartmentAesKey(masterKey, saltBuf, comp.compartmentId, comp.epoch);
    derived.fill(0);
    saltBuf.fill(0);
    masterKey.fill(0);
    state.compartmentVault.compartments.splice(compIdx, 1);
    keyDestroyed = true;
  }

  const existingErased = state.compartmentVault.erasedCompartments.find(
    (e) => e.compartmentId === cleanId,
  );
  const bumpedEpoch = Math.max(prevEpoch, existingErased?.lastEpoch ?? 0) + 1;
  if (existingErased) {
    existingErased.lastEpoch = bumpedEpoch;
    existingErased.shreddedAt = shreddedAt;
  } else {
    state.compartmentVault.erasedCompartments.push({
      compartmentId: cleanId,
      lastEpoch: bumpedEpoch,
      shreddedAt,
    });
  }

  const purgedIds: string[] = [];

  const keptVault: CompartmentVaultEntry[] = [];
  let purgedVaultEntries = 0;
  for (const e of state.compartmentVault.entries) {
    if (e.compartmentId === cleanId) {
      purgedVaultEntries += 1;
      purgedIds.push(e.entryId);
    } else {
      keptVault.push(e);
    }
  }
  state.compartmentVault.entries = keptVault;

  const beforeCore = state.coreWorking.facts.length;
  state.coreWorking.facts = state.coreWorking.facts.filter((f) => {
    if (f.compartmentId === cleanId) {
      purgedIds.push(f.id);
      return false;
    }
    return true;
  });
  const purgedCoreFacts = beforeCore - state.coreWorking.facts.length;

  const beforeScratch = state.coreWorking.scratchpad.length;
  state.coreWorking.scratchpad = state.coreWorking.scratchpad.filter((s) => {
    if (s.compartmentId === cleanId) {
      purgedIds.push(s.id);
      return false;
    }
    return true;
  });
  const purgedScratchpad = beforeScratch - state.coreWorking.scratchpad.length;

  const beforeEp = state.episodicEvents.length;
  state.episodicEvents = state.episodicEvents.filter((e) => {
    if (e.compartmentId === cleanId) {
      purgedIds.push(e.id);
      return false;
    }
    return true;
  });
  const purgedEpisodicEvents = beforeEp - state.episodicEvents.length;

  const beforeSem = state.semanticNotes.length;
  state.semanticNotes = state.semanticNotes.filter((n) => {
    if (n.compartmentId === cleanId) {
      purgedIds.push(n.id);
      return false;
    }
    return true;
  });
  const purgedSemanticNotes = beforeSem - state.semanticNotes.length;

  const beforeProc = state.proceduralSkills.length;
  state.proceduralSkills = state.proceduralSkills.filter((p) => {
    if (p.compartmentId === cleanId) {
      purgedIds.push(p.id);
      return false;
    }
    return true;
  });
  const purgedProceduralSkills = beforeProc - state.proceduralSkills.length;

  const beforeRes = state.resourceArtifacts.length;
  state.resourceArtifacts = state.resourceArtifacts.filter((r) => {
    if (r.compartmentId === cleanId) {
      purgedIds.push(r.id);
      return false;
    }
    return true;
  });
  const purgedResourceArtifacts = beforeRes - state.resourceArtifacts.length;

  const purgedSet = new Set(purgedIds);
  pruneDanglingReferences(state, purgedSet);
  recordErasedDigests(state, [cleanId, ...purgedIds]);
  const compDigest = digestErasureIdentifierImpl(cleanId);
  if (!state.erasedCompartmentDigests.includes(compDigest)) {
    state.erasedCompartmentDigests.push(compDigest);
  }
  rebuildMemoryOsIndexes(indexes, state);

  return {
    compartmentId: cleanId,
    keyDestroyed,
    bumpedEpoch,
    purgedVaultEntries,
    purgedCoreFacts,
    purgedScratchpad,
    purgedEpisodicEvents,
    purgedSemanticNotes,
    purgedProceduralSkills,
    purgedResourceArtifacts,
    purgedIds,
    shreddedAt,
  };
}

/** Lists all node/entry IDs tagged with `compartmentId` across all 6 tiers (before shredding). */
export function listIdsInCompartmentSync(state: MemoryOsState, compartmentId: string): string[] {
  const cleanId = compartmentId.trim();
  const ids: string[] = [];
  for (const f of state.coreWorking.facts) {
    if (f.compartmentId === cleanId) ids.push(f.id);
  }
  for (const s of state.coreWorking.scratchpad) {
    if (s.compartmentId === cleanId) ids.push(s.id);
  }
  for (const e of state.episodicEvents) {
    if (e.compartmentId === cleanId) ids.push(e.id);
  }
  for (const n of state.semanticNotes) {
    if (n.compartmentId === cleanId) ids.push(n.id);
  }
  for (const sk of state.proceduralSkills) {
    if (sk.compartmentId === cleanId) ids.push(sk.id);
  }
  for (const r of state.resourceArtifacts) {
    if (r.compartmentId === cleanId) ids.push(r.id);
  }
  for (const v of state.compartmentVault.entries) {
    if (v.compartmentId === cleanId) ids.push(v.entryId);
  }
  return ids;
}

/**
 * Computes BFS transitive closure over `provenanceParents[]` (plus `sourceTurnId` and
 * `supersededById` derivations) across ALL 6 tiers starting from `rootIds`.
 */
export function computeProvenanceClosure(
  state: MemoryOsState,
  rootIds: readonly string[],
): string[] {
  const childrenByParent = new Map<string, Set<string>>();
  const addEdge = (parent: string, child: string): void => {
    if (!parent || !child || parent === child) return;
    let set = childrenByParent.get(parent);
    if (!set) {
      set = new Set();
      childrenByParent.set(parent, set);
    }
    set.add(child);
  };

  for (const f of state.coreWorking.facts) {
    for (const p of f.provenanceParents) addEdge(p, f.id);
  }
  for (const s of state.coreWorking.scratchpad) {
    for (const p of s.provenanceParents) addEdge(p, s.id);
  }
  for (const e of state.episodicEvents) {
    for (const p of e.provenanceParents) addEdge(p, e.id);
    if (e.sourceTurnId) addEdge(e.sourceTurnId, e.id);
  }
  for (const n of state.semanticNotes) {
    for (const p of n.provenanceParents) addEdge(p, n.id);
  }
  for (const sk of state.proceduralSkills) {
    for (const p of sk.provenanceParents) addEdge(p, sk.id);
  }
  for (const r of state.resourceArtifacts) {
    for (const p of r.provenanceParents) addEdge(p, r.id);
  }
  for (const v of state.compartmentVault.entries) {
    for (const p of v.provenanceParents) addEdge(p, v.entryId);
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const root of rootIds) {
    const clean = root.trim();
    if (!clean || visited.has(clean)) continue;
    visited.add(clean);
    queue.push(clean);
  }

  const descendants: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const kids = childrenByParent.get(current);
    if (!kids) continue;
    for (const child of kids) {
      if (visited.has(child)) continue;
      visited.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

function collectTokenHits(
  state: MemoryOsState,
  matchTokens: readonly string[],
  recordExcerpt?: (id: string, text: string) => void,
): Set<string> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  const tokenHits = new Set<string>();
  const containsToken = (text: string): boolean => matcher.matches(text);

  for (const f of state.coreWorking.facts) {
    if (containsToken(`${f.key} ${f.value}`)) {
      tokenHits.add(f.id);
      recordExcerpt?.(f.id, `${f.key}: ${f.value}`);
    }
  }
  for (const s of state.coreWorking.scratchpad) {
    if (containsToken(s.text)) {
      tokenHits.add(s.id);
      recordExcerpt?.(s.id, s.text);
    }
  }
  for (const e of state.episodicEvents) {
    if (containsToken(`${e.entity} ${e.attribute} ${e.value} ${e.summary} ${e.tags.join(" ")}`)) {
      tokenHits.add(e.id);
      recordExcerpt?.(e.id, e.summary || `${e.entity}.${e.attribute}=${e.value}`);
    }
  }
  for (const n of state.semanticNotes) {
    if (containsToken(`${n.title} ${n.content} ${n.keywords.join(" ")} ${n.tags.join(" ")}`)) {
      tokenHits.add(n.id);
      recordExcerpt?.(n.id, `${n.title}: ${n.content}`);
    }
  }
  for (const sk of state.proceduralSkills) {
    if (containsToken(`${sk.name} ${sk.description} ${sk.steps.join(" ")} ${sk.tags.join(" ")}`)) {
      tokenHits.add(sk.id);
      recordExcerpt?.(sk.id, sk.name);
    }
  }
  for (const r of state.resourceArtifacts) {
    if (containsToken(`${r.title} ${r.summary} ${r.uriOrPath} ${r.tags.join(" ")}`)) {
      tokenHits.add(r.id);
      recordExcerpt?.(r.id, `${r.title} (${r.uriOrPath})`);
    }
  }
  // Also scan Tier-6 Encrypted Compartment Vault entries (metadata + decrypted payload when key is active).
  if (matcher.tokens.length > 0 && state.compartmentVault.entries.length > 0) {
    const compMap = new Map(
      state.compartmentVault.compartments.map((c) => [c.compartmentId, c]),
    );
    for (const v of state.compartmentVault.entries) {
      if (containsToken(`${v.entryId} ${v.compartmentId} ${v.label} ${v.tags.join(" ")}`)) {
        tokenHits.add(v.entryId);
        recordExcerpt?.(v.entryId, v.label);
        continue;
      }
      const comp = compMap.get(v.compartmentId);
      if (comp && comp.epoch === v.epoch) {
        try {
          const plain = decryptVaultEntryInternal<unknown>(state, comp, v);
          if (containsToken(JSON.stringify(plain))) {
            tokenHits.add(v.entryId);
            recordExcerpt?.(v.entryId, v.label);
          }
        } catch {
          // Unopenable/shredded vault entry cannot be decrypted; leave to compartment shred.
        }
      }
    }
  }

  return tokenHits;
}

/**
 * Read-only preview of provenance-hypergraph erasure across ALL 6 tiers using whole-term matching.
 * Never mutates state or writes to disk.
 */
export function previewProvenanceSubgraphSync(
  state: MemoryOsState,
  rootIds: readonly string[],
  matchTokens: readonly string[] = [],
): {
  nodeCount: number;
  nodeIds: string[];
  excerpts: Array<{ id: string; snippet: string }>;
} {
  const excerptById = new Map<string, string>();
  const recordExcerpt = (id: string, text: string): void => {
    if (!excerptById.has(id)) {
      excerptById.set(id, withoutSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 120));
    }
  };
  const tokenHits = collectTokenHits(state, matchTokens, recordExcerpt);
  const seedRoots = [...new Set([...rootIds.map((r) => r.trim()).filter(Boolean), ...tokenHits])];
  const descendants = computeProvenanceClosure(state, seedRoots);
  const dropSet = new Set<string>([...seedRoots, ...descendants]);
  const matchedIds: string[] = [];
  const excerpts: Array<{ id: string; snippet: string }> = [];
  const checkNode = (id: string, text: string): void => {
    if (!dropSet.has(id)) return;
    matchedIds.push(id);
    if (excerpts.length < 5) {
      excerpts.push({
        id,
        snippet:
          excerptById.get(id) ?? withoutSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 120),
      });
    }
  };
  for (const f of state.coreWorking.facts) checkNode(f.id, `${f.key}: ${f.value}`);
  for (const s of state.coreWorking.scratchpad) checkNode(s.id, s.text);
  for (const e of state.episodicEvents) {
    checkNode(e.id, e.summary || `${e.entity}.${e.attribute}=${e.value}`);
  }
  for (const n of state.semanticNotes) checkNode(n.id, `${n.title}: ${n.content}`);
  for (const sk of state.proceduralSkills) checkNode(sk.id, sk.name);
  for (const r of state.resourceArtifacts) checkNode(r.id, `${r.title} (${r.uriOrPath})`);
  for (const v of state.compartmentVault.entries) checkNode(v.entryId, v.label);
  return { nodeCount: matchedIds.length, nodeIds: matchedIds, excerpts };
}

/**
 * Purges `rootIds` AND every transitive provenance-hypergraph descendant across ALL 6 tiers,
 * removing dangling semantic cross-links & provenance references.
 */
export function purgeProvenanceSubgraphMutation(
  state: MemoryOsState,
  indexes: MemoryOsIndexes,
  rootIds: readonly string[],
  matchTokens: readonly string[] = [],
): ProvenanceSubgraphPurgeResult {
  const tokenHits = collectTokenHits(state, matchTokens);
  const seedRoots = [...new Set([...rootIds.map((r) => r.trim()).filter(Boolean), ...tokenHits])];
  const descendants = computeProvenanceClosure(state, seedRoots);
  const dropSet = new Set<string>([...seedRoots, ...descendants]);

  const beforeCore = state.coreWorking.facts.length;
  state.coreWorking.facts = state.coreWorking.facts.filter((f) => !dropSet.has(f.id));
  const coreFacts = beforeCore - state.coreWorking.facts.length;

  const beforeScratch = state.coreWorking.scratchpad.length;
  state.coreWorking.scratchpad = state.coreWorking.scratchpad.filter((s) => !dropSet.has(s.id));
  const scratchpad = beforeScratch - state.coreWorking.scratchpad.length;

  const beforeEp = state.episodicEvents.length;
  state.episodicEvents = state.episodicEvents.filter(
    (e) => !dropSet.has(e.id) && !(e.sourceTurnId && dropSet.has(e.sourceTurnId)),
  );
  const episodicEvents = beforeEp - state.episodicEvents.length;

  const beforeSem = state.semanticNotes.length;
  state.semanticNotes = state.semanticNotes.filter((n) => !dropSet.has(n.id));
  const semanticNotes = beforeSem - state.semanticNotes.length;

  const beforeProc = state.proceduralSkills.length;
  state.proceduralSkills = state.proceduralSkills.filter((sk) => !dropSet.has(sk.id));
  const proceduralSkills = beforeProc - state.proceduralSkills.length;

  const beforeRes = state.resourceArtifacts.length;
  state.resourceArtifacts = state.resourceArtifacts.filter((r) => !dropSet.has(r.id));
  const resourceArtifacts = beforeRes - state.resourceArtifacts.length;

  const beforeVault = state.compartmentVault.entries.length;
  state.compartmentVault.entries = state.compartmentVault.entries.filter(
    (v) => !dropSet.has(v.entryId),
  );
  const vaultEntries = beforeVault - state.compartmentVault.entries.length;

  pruneDanglingReferences(state, dropSet);
  recordErasedDigests(state, [...dropSet]);
  rebuildMemoryOsIndexes(indexes, state);

  const totalPurgedCount =
    coreFacts +
    scratchpad +
    episodicEvents +
    semanticNotes +
    proceduralSkills +
    resourceArtifacts +
    vaultEntries;

  return {
    rootIds: seedRoots,
    descendantIds: descendants,
    totalPurgedCount,
    purgedByTier: {
      coreFacts,
      scratchpad,
      episodicEvents,
      semanticNotes,
      proceduralSkills,
      resourceArtifacts,
      vaultEntries,
    },
  };
}
