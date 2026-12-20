import { MEMORY_STATUS_NO_VERIFIED_RECORD, normalizeHippoEntity, type SynonymyEdge } from "./hippoRagPpr.ts";
import type { Memory } from "./memory.ts";

/**
 * Phase v7.1 Track 1 — Bounded `MemR3` Evidence-Gap Controller (`arXiv:2512.20237`).
 *
 * Runs strictly on CPU with **0 LLM calls** inside `Recall.hybridSearch`:
 * 1. Evaluates whether the initial hybrid retrieval hits fully cover the query's target entities
 *    and relation cues, or whether a multi-hop bridge / synonymy gap exists.
 * 2. Executes **at most 1 targeted secondary hop** (`MAX_MEMR3_SECONDARY_HOPS = 1`) using
 *    extracted bridge entities from top hits + precomputed `entity_edges` + `synonymy_edges`
 *    (`cos >= 0.84`).
 * 3. If verified evidence still falls below the calibrated floor after the bounded hop, emits
 *    `verifiedRecordStatus: "NO_VERIFIED_RECORD"` and `[MEMORY_STATUS: NO_VERIFIED_RECORD]`.
 *
 * Pure leaf module (zero value imports from `memory.ts` / `recall.ts` / `store.ts` -> 0 SCCs).
 */

export const MAX_MEMR3_SECONDARY_HOPS = 1 as const;

export interface MemR3CandidateHit {
  readonly memory: Memory;
  readonly score: number;
  readonly graphHops?: number;
  readonly channels?: {
    readonly semantic: number;
    readonly lexical: number;
    readonly trigram: number;
    readonly graph: number;
    readonly temporal: number;
  };
}

export interface MemR3SecondaryHopInput {
  readonly bridgeEntities: readonly string[];
  readonly excludeIds: ReadonlySet<string>;
  readonly limit: number;
}

export interface MemR3EvaluationInput<THit extends MemR3CandidateHit> {
  readonly query: string;
  readonly initialHits: readonly THit[];
  readonly synonymyEdges?: readonly SynonymyEdge[];
  readonly limit: number;
  readonly minVerifiedScore: number;
  readonly expandSecondaryHop: (input: MemR3SecondaryHopInput) => readonly THit[];
}

export interface MemR3EvaluationResult<THit extends MemR3CandidateHit> {
  readonly hits: THit[];
  readonly secondaryHopExecuted: boolean;
  readonly secondaryHopCount: 0 | 1;
  readonly bridgeEntitiesUsed: readonly string[];
  readonly evidenceGapDetected: boolean;
  readonly verifiedRecordStatus: "VERIFIED_RECORD" | "NO_VERIFIED_RECORD";
  readonly statusMarker: string | null;
  readonly latencyMs: number;
}

const MULTI_HOP_QUERY_CUE_RE =
  /\b(?:which\s+(?:programming\s+)?language|written\s+in|built\s+with|uses?\s+which|runs?\s+on|powered\s+by|depends?\s+on|belongs?\s+to|located\s+in|based\s+in|who\s+(?:is|runs|maintains|owns)|what\s+(?:engine|framework|stack|database|tool|city|language|distro|os))\b|どの(?:言語|エンジン|フレームワーク)|什么(?:语言|引擎|框架)/i;

const BRIDGE_ENTITY_STOPWORDS = new Set([
  "captain",
  "owner",
  "user",
  "astra",
  "project",
  "main",
  "indie",
  "studio",
  "codenamed",
  "called",
  "named",
  "uses",
  "written",
  "engine",
  "language",
  "current",
  "currently",
  "today",
  "this",
  "that",
  "with",
  "from",
]);

function extractCapitalizedBridgePhrases(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([A-Z][a-zA-Z0-9_-]{2,}(?:\s+[A-Z][a-zA-Z0-9_-]{2,}){0,2})\b/g)) {
    const raw = (m[1] ?? "").trim();
    const norm = normalizeHippoEntity(raw);
    if (!norm || norm.length < 3 || BRIDGE_ENTITY_STOPWORDS.has(norm)) continue;
    out.add(norm);
    for (const part of norm.split(" ")) {
      if (part.length >= 3 && !BRIDGE_ENTITY_STOPWORDS.has(part)) out.add(part);
    }
  }
  return [...out];
}

function extractQueryTargetTerms(query: string): string[] {
  const out: string[] = [];
  for (const m of query.toLowerCase().matchAll(/[a-z0-9]{3,}|[\u3040-\u30ff\u4e00-\u9fff]{2,}/g)) {
    const tok = m[0] ?? "";
    if (!tok || BRIDGE_ENTITY_STOPWORDS.has(tok)) continue;
    if (
      tok === "which" ||
      tok === "what" ||
      tok === "where" ||
      tok === "when" ||
      tok === "does" ||
      tok === "about" ||
      tok === "have" ||
      tok === "your"
    ) {
      continue;
    }
    out.push(tok);
  }
  return [...new Set(out)];
}

/**
 * Runs bounded MemR3 retrieval gap detection and at most 1 zero-LLM targeted secondary hop.
 */
export function runMemR3Controller<THit extends MemR3CandidateHit>(
  input: MemR3EvaluationInput<THit>,
): MemR3EvaluationResult<THit> {
  const t0 = performance.now();
  const initial = [...input.initialHits];
  const existingIds = new Set(initial.map((h) => h.memory.id));
  const queryTerms = extractQueryTargetTerms(input.query);
  const queryHasMultiHopCue = MULTI_HOP_QUERY_CUE_RE.test(input.query);

  // Check whether top initial hits already cover the query's target slots cleanly.
  const combinedInitialText = initial
    .slice(0, Math.max(3, input.limit))
    .map((h) => `${h.memory.text} ${h.memory.points.join(" ")}`.toLowerCase())
    .join(" ");
  const missingQueryTerms = queryTerms.filter((t) => !combinedInitialText.includes(t));
  const topScore = initial[0]?.score ?? 0;

  // Collect candidate bridge entities from top initial hits + synonymy edges (`cos >= 0.84`).
  const bridgeSet = new Set<string>();
  for (const hit of initial.slice(0, 4)) {
    if (hit.memory.subject) {
      const s = normalizeHippoEntity(hit.memory.subject);
      if (s && !BRIDGE_ENTITY_STOPWORDS.has(s)) bridgeSet.add(s);
    }
    if (hit.memory.value) {
      const v = normalizeHippoEntity(hit.memory.value);
      if (v && !BRIDGE_ENTITY_STOPWORDS.has(v)) bridgeSet.add(v);
    }
    for (const phrase of extractCapitalizedBridgePhrases(hit.memory.text)) {
      bridgeSet.add(phrase);
    }
  }
  for (const qt of queryTerms) {
    const normQt = normalizeHippoEntity(qt);
    if (normQt) bridgeSet.add(normQt);
  }
  // Expand bridge entities through precomputed dense synonymy edges (`cos >= 0.84`).
  if (input.synonymyEdges && input.synonymyEdges.length > 0 && bridgeSet.size > 0) {
    const snapshotBridges = [...bridgeSet];
    for (const edge of input.synonymyEdges) {
      if (edge.cosine < 0.84) continue;
      const a = normalizeHippoEntity(edge.nodeA);
      const b = normalizeHippoEntity(edge.nodeB);
      if (!a || !b) continue;
      if (snapshotBridges.includes(a)) bridgeSet.add(b);
      if (snapshotBridges.includes(b)) bridgeSet.add(a);
    }
  }

  const evidenceGapDetected =
    initial.length === 0 ||
    topScore < input.minVerifiedScore ||
    (queryHasMultiHopCue && initial.length < Math.max(3, input.limit)) ||
    (missingQueryTerms.length > 0 && bridgeSet.size > 0 && initial.length > 0);

  let secondaryHopExecuted = false;
  let secondaryHopCount: 0 | 1 = 0;
  const bridgeEntitiesUsed = [...bridgeSet].slice(0, 12);
  let merged = initial;

  // Strictly bounded: AT MOST 1 targeted secondary hop, 0 LLM calls.
  if (evidenceGapDetected && bridgeEntitiesUsed.length > 0) {
    secondaryHopExecuted = true;
    secondaryHopCount = MAX_MEMR3_SECONDARY_HOPS;
    const secondaryHits = input.expandSecondaryHop({
      bridgeEntities: bridgeEntitiesUsed,
      excludeIds: existingIds,
      limit: Math.max(2, input.limit),
    });
    if (secondaryHits.length > 0) {
      const byId = new Map<string, THit>();
      for (const h of initial) byId.set(h.memory.id, h);
      for (const h of secondaryHits) {
        const prev = byId.get(h.memory.id);
        if (!prev || h.score > prev.score) {
          byId.set(h.memory.id, h);
        }
      }
      merged = [...byId.values()].sort((a, b) => b.score - a.score);
    }
  }

  const finalHits = merged.slice(0, input.limit);
  const hasVerified =
    finalHits.length > 0 && (finalHits[0]?.score ?? 0) >= input.minVerifiedScore;

  return {
    hits: hasVerified ? finalHits : [],
    secondaryHopExecuted,
    secondaryHopCount,
    bridgeEntitiesUsed,
    evidenceGapDetected,
    verifiedRecordStatus: hasVerified ? "VERIFIED_RECORD" : "NO_VERIFIED_RECORD",
    statusMarker: hasVerified ? null : MEMORY_STATUS_NO_VERIFIED_RECORD,
    latencyMs: Math.max(0, performance.now() - t0),
  };
}
