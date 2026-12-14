import { createHash } from "node:crypto";
import type { EpisodeRecord } from "./episodic.ts";
import type { BiTemporalEdge, Memory, ProvenanceClass } from "./memory.ts";

/**
 * H2.1b HippoRAG-2 Passage-Anchored Dual-Node Personalized PageRank (arXiv:2502.14802)
 * + Calibrated `NO_VERIFIED_RECORD` Retrieval Sentinel.
 *
 * Pure leaf module (zero value imports from `memory.ts` / `episodic.ts` / `recall.ts`) so
 * `memory.ts`, `episodic.ts`, and `recall.ts` can all invoke it with zero circular imports.
 *
 * Dual-Node Architecture:
 * - **Entity / Phrase nodes (`entity:<norm>`)**: extracted from bi-temporal `memory_edges`,
 *   structured `(subject, field, value)` triples, and meaningful CJK/Latin query terms.
 * - **Immutable Verbatim Passage nodes (`passage:<memoryId>`, `episode:<episodeId>`)**: anchor
 *   each memory/episode to its exact verbatim passage text + SHA-256 digest (`passageHash`),
 *   preventing multi-hop summary drift while preserving full provenance.
 */

export const MEMORY_STATUS_NO_VERIFIED_RECORD = "[MEMORY_STATUS: NO_VERIFIED_RECORD]" as const;
export const DEFAULT_HIPPORAG_DAMPING = 0.5;
export const DEFAULT_HIPPORAG_ITERATIONS = 20;
export const DEFAULT_HIPPORAG_TOLERANCE = 1e-5;
export const DEFAULT_HIPPORAG_VERIFIED_FLOOR = 0.08;
export const MAX_HIPPORAG_NODES = 2_048;

export interface VerbatimPassageNode {
  nodeId: string;
  sourceType: "memory" | "episode";
  sourceId: string;
  verbatimPassage: string;
  passageSha256: string;
  provenanceClass: ProvenanceClass;
  entities: string[];
  updatedAt: string;
}

export interface HippoRagPassageHit {
  sourceType: "memory" | "episode";
  sourceId: string;
  pprScore: number;
  normalizedScore: number;
  verbatimPassage: string;
  passageSha256: string;
  anchoredEntities: string[];
  provenanceClass: ProvenanceClass;
  hops: 1 | 2 | 3;
}

export interface HippoRagPprResult {
  hits: HippoRagPassageHit[];
  seedEntities: string[];
  seedPassages: string[];
  iterations: number;
  topScore: number;
  verifiedRecordStatus: "VERIFIED_RECORD" | "NO_VERIFIED_RECORD";
  statusMarker: string | null;
}

export interface HippoRagPprOptions {
  /** Teleportation damping factor alpha in (0, 1) (default 0.5 per HippoRAG-2). */
  damping?: number;
  /** Maximum power-iteration steps (default 20). */
  maxIterations?: number;
  /** Convergence L1 tolerance (default 1e-5). */
  tolerance?: number;
  /** Maximum passage hits returned (default 12). */
  limit?: number;
  /** Calibrated score floor below which `NO_VERIFIED_RECORD` is emitted (default 0.08). */
  verifiedFloor?: number;
  /** Optional direct semantic/lexical passage seed weights keyed by `memoryId`. */
  passageSeedWeights?: ReadonlyMap<string, number>;
  /** Optional extra seed entities extracted upstream. */
  extraSeedEntities?: readonly string[];
}

export function normalizeHippoEntity(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._/-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
}

/** Computes immutable SHA-256 over a verbatim passage string. */
export function computeVerbatimPassageSha256(passage: string): string {
  return createHash("sha256").update(passage, "utf8").digest("hex");
}

function extractCjkAndLatinTerms(text: string): string[] {
  const out = new Set<string>();
  // Latin / numeric words (>= 2 chars)
  for (const m of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9._/-]{1,48}/g)) {
    const tok = m[0];
    if (tok && tok.length >= 2) out.add(tok);
  }
  // CJK contiguous runs + 2-char bigrams for Japanese/Chinese recall
  for (const m of text.matchAll(/[\u3040-\u30ff\u4e00-\u9fff]{2,24}/g)) {
    const run = m[0];
    if (!run) continue;
    out.add(run);
    if (run.length <= 8) {
      for (let i = 0; i < run.length - 1; i += 1) {
        out.add(run.slice(i, i + 2));
      }
    }
  }
  return [...out];
}

function memoryVerbatimPassage(memory: Memory): string {
  const excerpt = memory.sourceExcerpt?.trim();
  if (excerpt && excerpt.length > 0) return excerpt;
  const parts = [memory.text.trim(), ...memory.points.map((p) => p.trim()).filter(Boolean)];
  return parts.join(" | ");
}

function provenanceTrustWeight(prov: ProvenanceClass | undefined): number {
  switch (prov) {
    case "owner_direct":
      return 1.25;
    case "agent_inferred":
      return 1.0;
    case "imported":
    case "peer_synced":
      return 0.75;
    default:
      return 0.0;
  }
}

/**
 * Builds immutable verbatim passage nodes from verified memories and optional clean episodes,
 * anchoring each passage to its extracted entities and SHA-256 digest.
 */
export function buildVerbatimPassageNodes(
  memories: readonly Memory[],
  edges: readonly BiTemporalEdge[],
  episodes: readonly EpisodeRecord[] = [],
): VerbatimPassageNode[] {
  const entitiesByFactId = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.validUntil !== null || edge.quarantined || edge.provenanceClass === "outside_tainted") {
      continue;
    }
    if (!edge.factId) continue;
    const set = entitiesByFactId.get(edge.factId) ?? new Set<string>();
    const src = normalizeHippoEntity(edge.sourceEntity);
    const dst = normalizeHippoEntity(edge.targetEntity);
    if (src) set.add(src);
    if (dst) set.add(dst);
    entitiesByFactId.set(edge.factId, set);
  }

  const nodes: VerbatimPassageNode[] = [];
  for (const mem of memories) {
    if (
      mem.quarantined === true ||
      mem.validUntil != null ||
      mem.setAside != null ||
      mem.tainted === true ||
      mem.trust === "untrusted"
    ) {
      continue;
    }
    const prov = mem.provenanceClass ?? "owner_direct";
    if (prov === "outside_tainted" || prov === "passive_os_event") continue;
    const verbatim = memoryVerbatimPassage(mem);
    if (!verbatim) continue;
    const entSet = new Set<string>(entitiesByFactId.get(mem.id) ?? []);
    if (mem.subject) {
      const s = normalizeHippoEntity(mem.subject);
      if (s) entSet.add(s);
    }
    if (mem.value) {
      const v = normalizeHippoEntity(mem.value);
      if (v) entSet.add(v);
    }
    if (mem.field) {
      const f = normalizeHippoEntity(mem.field);
      if (f) entSet.add(f);
    }
    for (const tag of mem.tags) {
      const t = normalizeHippoEntity(tag);
      if (t && t.length >= 2 && t !== "learned" && t !== "dreaming-triple") {
        entSet.add(t);
      }
    }
    nodes.push({
      nodeId: `passage:${mem.id}`,
      sourceType: "memory",
      sourceId: mem.id,
      verbatimPassage: verbatim,
      passageSha256: computeVerbatimPassageSha256(verbatim),
      provenanceClass: prov,
      entities: [...entSet],
      updatedAt: mem.updatedAt,
    });
  }

  for (const ep of episodes) {
    if (
      ep.tainted === true ||
      ep.audioTaint === true ||
      ep.visualTaint === true ||
      ep.contextPulseTaint === true ||
      ep.passiveOsEvent === true ||
      ep.provenanceClass === "outside_tainted" ||
      ep.provenanceClass === "passive_os_event"
    ) {
      continue;
    }
    if (ep.validUntil) continue;
    const verbatim = [
      ep.summary.trim(),
      ep.context?.transcriptExcerpt?.trim() ?? "",
      ep.context?.fileUri?.trim() ?? "",
      ep.context?.calendarEvent?.trim() ?? "",
    ]
      .filter(Boolean)
      .join(" | ");
    if (!verbatim) continue;
    const entSet = new Set<string>();
    for (const tok of extractCjkAndLatinTerms(verbatim).slice(0, 12)) {
      const norm = normalizeHippoEntity(tok);
      if (norm.length >= 2) entSet.add(norm);
    }
    if (ep.activeApp) {
      const app = normalizeHippoEntity(ep.activeApp);
      if (app) entSet.add(app);
    }
    for (const p of ep.context?.participants ?? []) {
      const pn = normalizeHippoEntity(p);
      if (pn) entSet.add(pn);
    }
    nodes.push({
      nodeId: `episode:${ep.id}`,
      sourceType: "episode",
      sourceId: String(ep.id),
      verbatimPassage: verbatim,
      passageSha256: computeVerbatimPassageSha256(verbatim),
      provenanceClass: ep.provenanceClass ?? "owner_direct",
      entities: [...entSet],
      updatedAt: ep.at,
    });
  }

  return nodes;
}

/**
 * Executes HippoRAG-2 Passage-Anchored Dual-Node Personalized PageRank over verified
 * entity/phrase nodes and immutable verbatim passage/episode nodes.
 *
 * When top passage confidence falls below `verifiedFloor`, emits
 * `verifiedRecordStatus: "NO_VERIFIED_RECORD"` and `[MEMORY_STATUS: NO_VERIFIED_RECORD]`.
 */
export function runHippoRagPpr(
  query: string,
  memories: readonly Memory[],
  edges: readonly BiTemporalEdge[],
  episodes: readonly EpisodeRecord[] = [],
  options: HippoRagPprOptions = {},
): HippoRagPprResult {
  const alpha = Math.max(0.05, Math.min(0.95, options.damping ?? DEFAULT_HIPPORAG_DAMPING));
  const maxIter = Math.max(1, Math.min(64, options.maxIterations ?? DEFAULT_HIPPORAG_ITERATIONS));
  const tol = Math.max(1e-7, options.tolerance ?? DEFAULT_HIPPORAG_TOLERANCE);
  const limit = Math.max(1, options.limit ?? 12);
  const verifiedFloor = Math.max(0, options.verifiedFloor ?? DEFAULT_HIPPORAG_VERIFIED_FLOOR);

  const passageNodes = buildVerbatimPassageNodes(memories, edges, episodes);
  if (passageNodes.length === 0) {
    return {
      hits: [],
      seedEntities: [],
      seedPassages: [],
      iterations: 0,
      topScore: 0,
      verifiedRecordStatus: "NO_VERIFIED_RECORD",
      statusMarker: MEMORY_STATUS_NO_VERIFIED_RECORD,
    };
  }

  // Adjacency map: nodeId -> Map<neighborNodeId, edgeWeight>
  const adj = new Map<string, Map<string, number>>();
  const addUndirectedEdge = (a: string, b: string, weight: number): void => {
    if (a === b || weight <= 0) return;
    if (adj.size >= MAX_HIPPORAG_NODES && (!adj.has(a) || !adj.has(b))) return;
    let mapA = adj.get(a);
    if (!mapA) {
      mapA = new Map<string, number>();
      adj.set(a, mapA);
    }
    mapA.set(b, (mapA.get(b) ?? 0) + weight);
    let mapB = adj.get(b);
    if (!mapB) {
      mapB = new Map<string, number>();
      adj.set(b, mapB);
    }
    mapB.set(a, (mapB.get(a) ?? 0) + weight);
  };

  const passageByNodeId = new Map<string, VerbatimPassageNode>();
  const entityToPassages = new Map<string, Set<string>>();

  // 1. Register passage nodes & entity <-> passage anchoring edges
  for (const pNode of passageNodes) {
    passageByNodeId.set(pNode.nodeId, pNode);
    if (!adj.has(pNode.nodeId)) adj.set(pNode.nodeId, new Map<string, number>());
    const trustW = provenanceTrustWeight(pNode.provenanceClass);
    for (const ent of pNode.entities) {
      const eId = `entity:${ent}`;
      const set = entityToPassages.get(ent) ?? new Set<string>();
      set.add(pNode.nodeId);
      entityToPassages.set(ent, set);
      addUndirectedEdge(eId, pNode.nodeId, trustW);
    }
  }

  // 2. Register active bi-temporal entity <-> entity edges (and fact-anchored passage bridges)
  for (const edge of edges) {
    if (edge.validUntil !== null || edge.quarantined || edge.provenanceClass === "outside_tainted") {
      continue;
    }
    const src = normalizeHippoEntity(edge.sourceEntity);
    const dst = normalizeHippoEntity(edge.targetEntity);
    if (!src || !dst) continue;
    const srcId = `entity:${src}`;
    const dstId = `entity:${dst}`;
    const w = Math.max(0.1, edge.weight) * provenanceTrustWeight(edge.provenanceClass);
    addUndirectedEdge(srcId, dstId, w);
    if (edge.factId) {
      const pId = `passage:${edge.factId}`;
      if (passageByNodeId.has(pId)) {
        addUndirectedEdge(srcId, pId, w * 0.9);
        addUndirectedEdge(dstId, pId, w * 0.9);
      }
    }
  }

  // 3. Downweight overly generic hub entities (e.g., "owner") via inverse-log degree scaling
  for (const [ent, linked] of entityToPassages) {
    if (linked.size <= 2) continue;
    const eId = `entity:${ent}`;
    const neighbors = adj.get(eId);
    if (!neighbors) continue;
    const scale = 1 / Math.log2(linked.size + 1);
    for (const [nbr, w] of neighbors) {
      const nextW = w * scale;
      neighbors.set(nbr, nextW);
      const rev = adj.get(nbr);
      if (rev?.has(eId)) rev.set(eId, nextW);
    }
  }

  // 4. Construct Dual-Node Personalization Vector `v` (seed entities + seed verbatim passages)
  const lowerQuery = query.toLowerCase();
  const queryTerms = extractCjkAndLatinTerms(query);
  const seedEntityWeights = new Map<string, number>();

  for (const ent of options.extraSeedEntities ?? []) {
    const norm = normalizeHippoEntity(ent);
    if (norm && adj.has(`entity:${norm}`)) {
      seedEntityWeights.set(norm, Math.max(seedEntityWeights.get(norm) ?? 0, 1.0));
    }
  }

  for (const nodeId of adj.keys()) {
    if (!nodeId.startsWith("entity:")) continue;
    const ent = nodeId.slice("entity:".length);
    if (ent.length < 2 || ent === "owner") continue;
    if (lowerQuery.includes(ent)) {
      const specificity = Math.min(2.0, 0.7 + ent.length / 16);
      seedEntityWeights.set(ent, Math.max(seedEntityWeights.get(ent) ?? 0, specificity));
      continue;
    }
    const entTokens = extractCjkAndLatinTerms(ent);
    if (entTokens.length > 0 && queryTerms.length > 0) {
      const overlap = entTokens.filter((t) => queryTerms.includes(t)).length;
      if (overlap > 0) {
        const ratio = overlap / entTokens.length;
        if (ratio >= 0.5) {
          seedEntityWeights.set(ent, Math.max(seedEntityWeights.get(ent) ?? 0, 0.75 * ratio));
        }
      }
    }
  }

  const seedPassageWeights = new Map<string, number>();
  if (options.passageSeedWeights) {
    for (const [memId, weight] of options.passageSeedWeights) {
      const pId = `passage:${memId}`;
      if (weight > 0 && passageByNodeId.has(pId)) {
        seedPassageWeights.set(pId, Math.max(seedPassageWeights.get(pId) ?? 0, weight));
      }
    }
  }
  for (const pNode of passageNodes) {
    if (queryTerms.length === 0) continue;
    const lowerPassage = pNode.verbatimPassage.toLowerCase();
    let matched = 0;
    for (const term of queryTerms) {
      if (lowerPassage.includes(term)) matched += 1;
    }
    if (matched > 0) {
      const lexRatio = matched / queryTerms.length;
      if (lexRatio >= 0.34) {
        seedPassageWeights.set(
          pNode.nodeId,
          Math.max(seedPassageWeights.get(pNode.nodeId) ?? 0, 0.85 * lexRatio),
        );
      }
    }
  }

  const rawTeleport = new Map<string, number>();
  for (const [ent, w] of seedEntityWeights) {
    rawTeleport.set(`entity:${ent}`, w);
  }
  for (const [pId, w] of seedPassageWeights) {
    rawTeleport.set(pId, (rawTeleport.get(pId) ?? 0) + w * 0.65);
  }

  let teleportSum = 0;
  for (const w of rawTeleport.values()) teleportSum += w;

  if (teleportSum <= 0) {
    return {
      hits: [],
      seedEntities: [],
      seedPassages: [],
      iterations: 0,
      topScore: 0,
      verifiedRecordStatus: "NO_VERIFIED_RECORD",
      statusMarker: MEMORY_STATUS_NO_VERIFIED_RECORD,
    };
  }

  const teleport = new Map<string, number>();
  for (const [nodeId, w] of rawTeleport) {
    teleport.set(nodeId, w / teleportSum);
  }

  // Precompute outgoing weight sums for column-stochastic transitions
  const allNodes = [...adj.keys()];
  const outSum = new Map<string, number>();
  for (const node of allNodes) {
    let sum = 0;
    for (const w of adj.get(node)?.values() ?? []) sum += w;
    outSum.set(node, sum);
  }

  // 5. Personalized PageRank Power Iteration
  let rank = new Map<string, number>(teleport);
  let iterations = 0;
  for (let iter = 0; iter < maxIter; iter += 1) {
    iterations = iter + 1;
    const next = new Map<string, number>();
    let danglingMass = 0;

    for (const [nodeId, mass] of rank) {
      if (mass <= 0) continue;
      const deg = outSum.get(nodeId) ?? 0;
      if (deg <= 0) {
        danglingMass += mass;
        continue;
      }
      const neighbors = adj.get(nodeId);
      if (!neighbors) continue;
      const share = ((1 - alpha) * mass) / deg;
      for (const [nbr, edgeW] of neighbors) {
        next.set(nbr, (next.get(nbr) ?? 0) + share * edgeW);
      }
    }

    // Teleportation + dangling mass redistribution
    for (const [seedId, tWeight] of teleport) {
      next.set(seedId, (next.get(seedId) ?? 0) + (alpha + (1 - alpha) * danglingMass) * tWeight);
    }

    let delta = 0;
    for (const node of allNodes) {
      delta += Math.abs((next.get(node) ?? 0) - (rank.get(node) ?? 0));
    }
    rank = next;
    if (delta < tol) break;
  }

  // Shortest hop distance from any seed node (1, 2, or 3)
  const hopDist = new Map<string, number>();
  const bfsQueue: string[] = [];
  for (const seedId of teleport.keys()) {
    hopDist.set(seedId, 0);
    bfsQueue.push(seedId);
  }
  for (let head = 0; head < bfsQueue.length; head += 1) {
    const cur = bfsQueue[head];
    if (!cur) continue;
    const d = hopDist.get(cur) ?? 0;
    if (d >= 4) continue;
    for (const nbr of adj.get(cur)?.keys() ?? []) {
      if (!hopDist.has(nbr)) {
        hopDist.set(nbr, d + 1);
        bfsQueue.push(nbr);
      }
    }
  }

  // Collect passage & episode hits sorted by PPR score
  const rawHits: { node: VerbatimPassageNode; score: number; hops: 1 | 2 | 3 }[] = [];
  let maxPpr = 0;
  for (const [pNodeId, pNode] of passageByNodeId) {
    const score = rank.get(pNodeId) ?? 0;
    if (score <= 0) continue;
    const d = hopDist.get(pNodeId);
    if (d === undefined) continue;
    const hops: 1 | 2 | 3 = d <= 1 ? 1 : d === 2 ? 2 : 3;
    if (score > maxPpr) maxPpr = score;
    rawHits.push({ node: pNode, score, hops });
  }

  rawHits.sort((a, b) => b.score - a.score);

  const hits: HippoRagPassageHit[] = rawHits.slice(0, limit).map((item) => ({
    sourceType: item.node.sourceType,
    sourceId: item.node.sourceId,
    pprScore: Number(item.score.toFixed(6)),
    normalizedScore: maxPpr > 0 ? Number((item.score / maxPpr).toFixed(5)) : 0,
    verbatimPassage: item.node.verbatimPassage,
    passageSha256: item.node.passageSha256,
    anchoredEntities: [...item.node.entities],
    provenanceClass: item.node.provenanceClass,
    hops: item.hops,
  }));

  const topScore = hits[0]?.pprScore ?? 0;
  const verified = hits.length > 0 && topScore >= verifiedFloor;

  return {
    hits: verified ? hits : [],
    seedEntities: [...seedEntityWeights.keys()],
    seedPassages: [...seedPassageWeights.keys()],
    iterations,
    topScore,
    verifiedRecordStatus: verified ? "VERIFIED_RECORD" : "NO_VERIFIED_RECORD",
    statusMarker: verified ? null : MEMORY_STATUS_NO_VERIFIED_RECORD,
  };
}
