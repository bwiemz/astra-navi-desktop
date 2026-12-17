import { createHash } from "node:crypto";
import {
  computeLexicalSemanticSimilarity,
  CONFIDENCE_ABSTAIN_MARKER,
  DEFAULT_CONFORMAL_ALPHA,
} from "./conformalCalibration.ts";
import type { Embedder } from "./embedder.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Phase v5.3 Track 1: Offline / Async-Only Multi-Sample `ACSE` (`arXiv:2605.04295`)
 * (`src/core/asyncAcseCalibration.ts`).
 *
 * Implements distribution-free Split-Conformal Prediction over semantic clusters:
 * 1. Multi-sample semantic clustering (embedder cosine or deterministic lexical/numeric-aware
 *    similarity kernel) grouping candidate generations into equivalence clusters `C_1..C_K`.
 * 2. Probability- and kernel-weighted cluster support + normalized semantic entropy producing
 *    calibrated nonconformity scores `s(x, c) in [0, 1]`.
 * 3. Finite-sample split-conformal quantile `q_hat` with exact `(n + 1)` correction at target
 *    miscoverage `alpha`, guaranteeing finite-sample coverage `>= 1 - alpha` under exchangeability.
 *
 * HARD LATENCY GUARDRAIL (LOCKED):
 * - Strictly restricted to `"offline_eval" | "background_audit" | "async_high_stakes"`.
 * - ANY call with `turnMode: "live_voice"` or `"interactive_voice"` (or any unrecognized mode)
 *   fails closed immediately with `ACSE_LIVE_VOICE_FORBIDDEN` BEFORE drawing a single sample so
 *   multi-sample calibration NEVER adds latency to live voice turns!
 */

export const ACSE_LIVE_VOICE_FORBIDDEN = "ACSE_LIVE_VOICE_FORBIDDEN" as const;
export const DEFAULT_ACSE_SIMILARITY_THRESHOLD = 0.78 as const;
export const DEFAULT_ACSE_MIN_CALIBRATION_ITEMS = 20 as const;
export const MAX_ACSE_SAMPLES_PER_ITEM = 32 as const;

export type AcseAllowedTurnMode = "offline_eval" | "background_audit" | "async_high_stakes";
export type AcseTurnMode = AcseAllowedTurnMode | "live_voice" | "interactive_voice";

const ALLOWED_ACSE_TURN_MODES: ReadonlySet<string> = new Set<AcseAllowedTurnMode>([
  "offline_eval",
  "background_audit",
  "async_high_stakes",
]);

/** Error thrown when multi-sample ACSE is invoked in a forbidden turn mode (e.g. live voice). */
export class AcseLiveVoiceForbiddenError extends Error {
  readonly code = ACSE_LIVE_VOICE_FORBIDDEN;
  readonly turnMode: string;

  constructor(turnMode: string) {
    super(
      `${ACSE_LIVE_VOICE_FORBIDDEN}: Multi-sample ACSE is strictly restricted to offline_eval, background_audit, or async_high_stakes (refused turnMode="${withoutSecrets(turnMode).slice(0, 64)}").`,
    );
    this.name = "AcseLiveVoiceForbiddenError";
    this.turnMode = turnMode;
  }
}

/** True iff `turnMode` is one of the three explicitly allowed offline/async ACSE modes. */
export function isAcseTurnModeAllowed(turnMode: unknown): turnMode is AcseAllowedTurnMode {
  return typeof turnMode === "string" && ALLOWED_ACSE_TURN_MODES.has(turnMode);
}

/** Hard fail-closed assertion blocking live/interactive voice turns before any sampling occurs. */
export function assertAcseTurnModeAllowed(turnMode: unknown): asserts turnMode is AcseAllowedTurnMode {
  if (!isAcseTurnModeAllowed(turnMode)) {
    throw new AcseLiveVoiceForbiddenError(typeof turnMode === "string" ? turnMode : String(turnMode));
  }
}

export interface AcseSampleInput {
  text: string;
  /** Optional model probability / confidence weight in `(0, 1]` (or derived from sequence logprob). */
  weight?: number;
  /** Optional mean token logprob (`<= 0`), converted via `exp(logprob)` when `weight` is omitted. */
  meanLogprob?: number;
}

export interface AcseSemanticCluster {
  clusterId: string;
  representative: string;
  members: string[];
  count: number;
  /** Unweighted empirical sample frequency `count / M`. */
  frequency: number;
  /** Probability-weighted cluster mass in `[0, 1]`. */
  weightedFrequency: number;
  /** Mean semantic kernel support of this cluster against all `M` samples in `[0, 1]`. */
  kernelSupport: number;
  /** Cluster nonconformity score `s(x, c) in [0, 1]` (lower = more conforming / higher support). */
  nonconformityScore: number;
}

export interface AcseClusteringResult {
  sampleCount: number;
  clusters: AcseSemanticCluster[];
  clusterEntropy: number;
  normalizedSemanticEntropy: number;
  kernelBackend: "embedder" | "lexical_numeric";
}

export interface AcseCalibrationItem {
  id: string;
  samples: readonly (string | AcseSampleInput)[];
  /** Ground-truth semantic answer string for split-conformal nonconformity calibration. */
  groundTruth: string;
}

export interface AcseConformalCalibration {
  schemaVersion: 1;
  alpha: number;
  /** Exact finite-sample split-conformal quantile `q_hat` with `(n + 1)` correction. */
  qHat: number;
  calibrationCount: number;
  finiteSampleRank: number;
  similarityThreshold: number;
  meanCalibrationNonconformity: number;
  calibratedAt: string;
}

export interface AcsePredictionSetResult {
  ok: true;
  turnMode: AcseAllowedTurnMode;
  alpha: number;
  qHat: number;
  clustering: AcseClusteringResult;
  /** Semantic clusters admitted into the distribution-free conformal prediction set `Gamma(x)`. */
  predictionSet: AcseSemanticCluster[];
  setSize: number;
  /** True when `q_hat` admits the open-world "other/abstain" residual mass. */
  abstainIncluded: boolean;
  action: "admit" | "hedge" | "abstain";
  topCluster: AcseSemanticCluster | null;
  marker: string | null;
  samplesDrawn: number;
  reason: string;
}

export interface AcseBlockedResult {
  ok: false;
  blocked: true;
  errorCode: typeof ACSE_LIVE_VOICE_FORBIDDEN;
  turnMode: string;
  samplesDrawn: 0;
  reason: string;
}

export type AcseVerificationOutcome = AcsePredictionSetResult | AcseBlockedResult;

export interface AcseCoverageEvaluationResult {
  alpha: number;
  qHat: number;
  calibrationCount: number;
  testCount: number;
  coveredCount: number;
  miscoveredCount: number;
  empiricalCoverage: number;
  empiricalMiscoverage: number;
  miscoverageAbsError: number;
  withinTolerance: boolean;
  tolerance: number;
  meanPredictionSetSize: number;
  singletonRate: number;
  abstainRate: number;
}

function clamp01(value: number, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function extractNumericTokens(text: string): string[] {
  const matches = text.match(/(?<![A-Za-z0-9_])-?\d+(?:[.,]\d+)?(?![A-Za-z0-9_])/g);
  if (!matches) return [];
  return matches.map((m) => m.replace(/,/g, ""));
}

function normalizeSampleWeight(sample: string | AcseSampleInput): { text: string; weight: number } {
  if (typeof sample === "string") {
    return { text: sample.trim(), weight: 1 };
  }
  const text = sample.text.trim();
  if (typeof sample.weight === "number" && Number.isFinite(sample.weight) && sample.weight > 0) {
    return { text, weight: Math.min(1_000, sample.weight) };
  }
  if (typeof sample.meanLogprob === "number" && Number.isFinite(sample.meanLogprob)) {
    const clampedLp = Math.max(-20, Math.min(0, sample.meanLogprob));
    return { text, weight: Math.max(1e-6, Math.exp(clampedLp)) };
  }
  return { text, weight: 1 };
}

function denseCosine01(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom <= 0) return 0;
  return Math.max(0, Math.min(1, (dot / denom + 1) / 2));
}

const SEMANTIC_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "by",
  "with",
  "that",
  "this",
  "it",
  "as",
]);

function contentWordSet(text: string): Set<string> {
  const norm = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const out = new Set<string>();
  if (!norm) return out;
  for (const w of norm.split(" ")) {
    if (w.length >= 2 && !SEMANTIC_STOPWORDS.has(w)) {
      out.add(w);
    }
  }
  return out;
}

/**
 * Numeric-aware lexical semantic similarity: preserves high similarity for paraphrases
 * (including word-order rephrasings over matching content tokens) while preventing distinct
 * factual numbers (e.g., `"42"` vs `"43"`, `"2024"` vs `"2025"`) from collapsing into the same
 * semantic equivalence cluster.
 */
export function computeAcseSemanticSimilarity(a: string, b: string): number {
  const cleanA = a.trim();
  const cleanB = b.trim();
  if (!cleanA || !cleanB) return 0;
  if (cleanA.toLowerCase() === cleanB.toLowerCase()) return 1;

  const baseLex = computeLexicalSemanticSimilarity(cleanA, cleanB);
  const wordsA = contentWordSet(cleanA);
  const wordsB = contentWordSet(cleanB);
  let contentCos = 0;
  if (wordsA.size > 0 && wordsB.size > 0) {
    let inter = 0;
    for (const w of wordsA) {
      if (wordsB.has(w)) inter += 1;
    }
    contentCos = inter / Math.sqrt(wordsA.size * wordsB.size);
  }
  const combined = Math.max(baseLex, 0.75 * contentCos + 0.25 * baseLex);

  const numsA = extractNumericTokens(cleanA);
  const numsB = extractNumericTokens(cleanB);
  if (numsA.length > 0 && numsB.length > 0) {
    const setB = new Set(numsB);
    const shared = numsA.filter((n) => setB.has(n)).length;
    if (shared === 0) {
      return Number((combined * 0.4).toFixed(6));
    }
  }
  return Number(Math.max(0, Math.min(1, combined)).toFixed(6));
}

function deterministicTieBreakEpsilon(seedKey: string): number {
  const digest = createHash("sha256").update(seedKey, "utf8").digest();
  const u32 = digest.readUInt32BE(0);
  return (u32 / 0xffff_ffff) * 1e-6;
}

/**
 * Computes the normalized nonconformity score `s(x, c) in [0, 1]` for a semantic cluster `c`
 * given its probability-weighted frequency, continuous semantic kernel support, and overall
 * normalized semantic cluster entropy.
 */
export function computeAcseClusterNonconformity(input: {
  weightedFrequency: number;
  kernelSupport: number;
  normalizedSemanticEntropy: number;
  groundTruthSimilarity?: number;
  tieBreakKey?: string;
}): number {
  const wf = clamp01(input.weightedFrequency, 0);
  const ks = clamp01(input.kernelSupport, 0);
  const ent = clamp01(input.normalizedSemanticEntropy, 0);
  const gtSim = input.groundTruthSimilarity !== undefined ? clamp01(input.groundTruthSimilarity, 1) : 1;

  const support = 0.65 * wf + 0.25 * ks + 0.1 * gtSim;
  const raw = 1 - support + 0.08 * ent;
  const jitter = input.tieBreakKey ? deterministicTieBreakEpsilon(input.tieBreakKey) : 0;
  return Number(Math.max(0, Math.min(1, raw + jitter)).toFixed(6));
}

/**
 * Clusters multi-sample generations into semantic equivalence classes and computes
 * cluster-frequency, kernel-support, semantic entropy, and per-cluster nonconformity scores.
 */
export async function clusterSemanticSamples(
  rawSamples: readonly (string | AcseSampleInput)[],
  options: {
    embedder?: Embedder | null;
    similarityThreshold?: number;
    itemId?: string;
  } = {},
): Promise<AcseClusteringResult> {
  const threshold = clamp01(
    options.similarityThreshold ?? DEFAULT_ACSE_SIMILARITY_THRESHOLD,
    DEFAULT_ACSE_SIMILARITY_THRESHOLD,
  );
  const normalized = rawSamples
    .map(normalizeSampleWeight)
    .filter((s) => s.text.length > 0)
    .slice(0, MAX_ACSE_SAMPLES_PER_ITEM);

  const m = normalized.length;
  if (m === 0) {
    return {
      sampleCount: 0,
      clusters: [],
      clusterEntropy: 0,
      normalizedSemanticEntropy: 0,
      kernelBackend: "lexical_numeric",
    };
  }

  let kernelBackend: "embedder" | "lexical_numeric" = "lexical_numeric";
  let vectors: Float32Array[] | null = null;
  if (options.embedder) {
    try {
      const embedded = await options.embedder.embed(
        normalized.map((s) => s.text),
        "passage",
      );
      if (embedded.length === m && embedded.every((v) => v.length > 0)) {
        vectors = embedded;
        kernelBackend = "embedder";
      }
    } catch {
      vectors = null;
    }
  }

  const pairSim: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  for (let i = 0; i < m; i += 1) {
    const rowI = pairSim[i];
    if (rowI) rowI[i] = 1;
    for (let j = i + 1; j < m; j += 1) {
      let sim: number;
      if (normalized[i]?.text.toLowerCase() === normalized[j]?.text.toLowerCase()) {
        sim = 1;
      } else if (vectors) {
        const vi = vectors[i];
        const vj = vectors[j];
        sim = vi && vj ? denseCosine01(vi, vj) : 0;
      } else {
        sim = computeAcseSemanticSimilarity(normalized[i]?.text ?? "", normalized[j]?.text ?? "");
      }
      const rowJ = pairSim[j];
      if (rowI && rowJ) {
        rowI[j] = sim;
        rowJ[i] = sim;
      }
    }
  }

  // Deterministic greedy medoid-affinity clustering
  const groups: number[][] = [];
  for (let i = 0; i < m; i += 1) {
    let bestGroupIdx = -1;
    let bestMeanSim = -1;
    for (let g = 0; g < groups.length; g += 1) {
      const members = groups[g] ?? [];
      let sum = 0;
      for (const idx of members) {
        sum += pairSim[i]?.[idx] ?? 0;
      }
      const meanSim = members.length > 0 ? sum / members.length : 0;
      if (meanSim >= threshold && meanSim > bestMeanSim) {
        bestMeanSim = meanSim;
        bestGroupIdx = g;
      }
    }
    if (bestGroupIdx >= 0) {
      groups[bestGroupIdx]?.push(i);
    } else {
      groups.push([i]);
    }
  }

  const totalWeight = normalized.reduce((acc, s) => acc + s.weight, 0) || m;

  // Compute semantic cluster entropy first
  let clusterEntropy = 0;
  const groupWeights: number[] = groups.map((idxs) =>
    idxs.reduce((acc, idx) => acc + (normalized[idx]?.weight ?? 1), 0) / totalWeight,
  );
  for (const p of groupWeights) {
    if (p > 1e-12) {
      clusterEntropy -= p * Math.log(p);
    }
  }
  const maxEntropy = m > 1 ? Math.log(m) : 1;
  const normalizedSemanticEntropy =
    m > 1 ? Number(Math.max(0, Math.min(1, clusterEntropy / maxEntropy)).toFixed(6)) : 0;

  const clusters: AcseSemanticCluster[] = groups.map((idxs, gIdx) => {
    // Choose medoid with highest weighted internal agreement as representative
    let repIdx = idxs[0] ?? 0;
    let bestScore = -1;
    for (const i of idxs) {
      let agreement = 0;
      for (const j of idxs) {
        agreement += (pairSim[i]?.[j] ?? 0) * (normalized[j]?.weight ?? 1);
      }
      if (agreement > bestScore) {
        bestScore = agreement;
        repIdx = i;
      }
    }
    const representative = normalized[repIdx]?.text ?? "";
    const weightedFrequency = groupWeights[gIdx] ?? idxs.length / m;

    // Continuous kernel support of this cluster representative across all M weighted samples
    let kernelWeightSum = 0;
    for (let j = 0; j < m; j += 1) {
      kernelWeightSum += (pairSim[repIdx]?.[j] ?? 0) * (normalized[j]?.weight ?? 1);
    }
    const kernelSupport = clamp01(kernelWeightSum / totalWeight, 0);
    const nonconformityScore = computeAcseClusterNonconformity({
      weightedFrequency,
      kernelSupport,
      normalizedSemanticEntropy,
      tieBreakKey: options.itemId ? `${options.itemId}:${representative}` : undefined,
    });

    return {
      clusterId: `cluster-${gIdx + 1}`,
      representative,
      members: idxs.map((idx) => normalized[idx]?.text ?? ""),
      count: idxs.length,
      frequency: Number((idxs.length / m).toFixed(6)),
      weightedFrequency: Number(weightedFrequency.toFixed(6)),
      kernelSupport: Number(kernelSupport.toFixed(6)),
      nonconformityScore,
    };
  });

  clusters.sort(
    (a, b) =>
      a.nonconformityScore - b.nonconformityScore ||
      b.weightedFrequency - a.weightedFrequency ||
      a.representative.localeCompare(b.representative),
  );
  // Re-index clusterIds in deterministic sorted order
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    if (c) c.clusterId = `cluster-${i + 1}`;
  }

  return {
    sampleCount: m,
    clusters,
    clusterEntropy: Number(clusterEntropy.toFixed(6)),
    normalizedSemanticEntropy,
    kernelBackend,
  };
}

/**
 * Matches a ground-truth semantic answer against clustered samples and computes the
 * true-label nonconformity score `s(x, y*)` used for split-conformal calibration and coverage testing.
 */
export function scoreGroundTruthNonconformity(
  clustering: AcseClusteringResult,
  groundTruth: string,
  options: { similarityThreshold?: number; itemId?: string } = {},
): {
  matchedCluster: AcseSemanticCluster | null;
  bestSimilarity: number;
  nonconformityScore: number;
} {
  const threshold = clamp01(
    options.similarityThreshold ?? DEFAULT_ACSE_SIMILARITY_THRESHOLD,
    DEFAULT_ACSE_SIMILARITY_THRESHOLD,
  );
  const gt = groundTruth.trim();
  if (!gt || clustering.clusters.length === 0) {
    return { matchedCluster: null, bestSimilarity: 0, nonconformityScore: 1 };
  }

  let matchedCluster: AcseSemanticCluster | null = null;
  let bestSim = -1;

  for (const cluster of clustering.clusters) {
    let clusterBest = computeAcseSemanticSimilarity(gt, cluster.representative);
    for (const member of cluster.members) {
      const mSim = computeAcseSemanticSimilarity(gt, member);
      if (mSim > clusterBest) clusterBest = mSim;
    }
    if (clusterBest > bestSim) {
      bestSim = clusterBest;
      if (clusterBest >= threshold) {
        matchedCluster = cluster;
      }
    }
  }

  if (matchedCluster) {
    // Score matches the cluster's exact conformal nonconformity so membership in Gamma(x)
    // (`cluster.nonconformityScore <= qHat`) is 100% equivalent to `s(x, y*) <= qHat`!
    return {
      matchedCluster,
      bestSimilarity: Number(bestSim.toFixed(6)),
      nonconformityScore: matchedCluster.nonconformityScore,
    };
  }

  // Ground truth did not appear in any sampled cluster => maximal residual nonconformity (`1.0`).
  return {
    matchedCluster: null,
    bestSimilarity: Number(Math.max(0, bestSim).toFixed(6)),
    nonconformityScore: 1,
  };
}

/**
 * Computes the exact finite-sample split-conformal quantile `q_hat` with `(n + 1)` correction:
 * `k = ceil((n + 1) * (1 - alpha))`, clamped to `[1, n]` (returning `1.0` if `k > n`).
 */
export function computeSplitConformalQuantile(
  nonconformityScores: readonly number[],
  alpha = DEFAULT_CONFORMAL_ALPHA,
): { qHat: number; finiteSampleRank: number; n: number } {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`Invalid conformal alpha=${String(alpha)}; expected finite number in (0, 1).`);
  }
  const clean = nonconformityScores
    .filter((s) => typeof s === "number" && Number.isFinite(s))
    .map((s) => Math.max(0, Math.min(1, s)))
    .sort((a, b) => a - b);

  const n = clean.length;
  if (n === 0) {
    return { qHat: 1, finiteSampleRank: 0, n: 0 };
  }
  const rawRank = Math.ceil((n + 1) * (1 - alpha));
  if (rawRank > n) {
    return { qHat: 1, finiteSampleRank: n + 1, n };
  }
  const rank = Math.max(1, rawRank);
  const qHat = clean[rank - 1] ?? 1;
  return {
    qHat: Number(qHat.toFixed(6)),
    finiteSampleRank: rank,
    n,
  };
}

/**
 * Calibrates a split-conformal ACSE threshold `q_hat` over a held-out calibration dataset
 * (STRICTLY restricted to offline/background/async modes!).
 */
export async function calibrateAcseSplitConformal(
  items: readonly AcseCalibrationItem[],
  options: {
    turnMode: AcseTurnMode;
    alpha?: number;
    similarityThreshold?: number;
    embedder?: Embedder | null;
    now?: () => Date;
  },
): Promise<AcseConformalCalibration> {
  assertAcseTurnModeAllowed(options.turnMode);
  const alpha = options.alpha ?? DEFAULT_CONFORMAL_ALPHA;
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`Invalid conformal alpha=${String(alpha)}; expected finite number in (0, 1).`);
  }
  const similarityThreshold = clamp01(
    options.similarityThreshold ?? DEFAULT_ACSE_SIMILARITY_THRESHOLD,
    DEFAULT_ACSE_SIMILARITY_THRESHOLD,
  );

  const scores: number[] = [];
  for (const item of items) {
    const clustering = await clusterSemanticSamples(item.samples, {
      embedder: options.embedder,
      similarityThreshold,
      itemId: item.id,
    });
    const scored = scoreGroundTruthNonconformity(clustering, item.groundTruth, {
      similarityThreshold,
      itemId: item.id,
    });
    scores.push(scored.nonconformityScore);
  }

  const { qHat, finiteSampleRank, n } = computeSplitConformalQuantile(scores, alpha);
  const meanScore = n > 0 ? scores.reduce((a, b) => a + b, 0) / n : 1;

  return {
    schemaVersion: 1,
    alpha,
    qHat,
    calibrationCount: n,
    finiteSampleRank,
    similarityThreshold,
    meanCalibrationNonconformity: Number(meanScore.toFixed(6)),
    calibratedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
}

/**
 * Constructs a distribution-free conformal prediction set over clustered multi-sample outputs.
 * Fails closed immediately with `ACSE_LIVE_VOICE_FORBIDDEN` if called in live/interactive voice.
 */
export async function predictAcseConformalSet(input: {
  turnMode: AcseTurnMode;
  samples: readonly (string | AcseSampleInput)[];
  calibration: AcseConformalCalibration;
  embedder?: Embedder | null;
  itemId?: string;
}): Promise<AcseVerificationOutcome> {
  if (!isAcseTurnModeAllowed(input.turnMode)) {
    return {
      ok: false,
      blocked: true,
      errorCode: ACSE_LIVE_VOICE_FORBIDDEN,
      turnMode: String(input.turnMode),
      samplesDrawn: 0,
      reason: `${ACSE_LIVE_VOICE_FORBIDDEN}: ACSE multi-sample conformal prediction is forbidden in turnMode="${withoutSecrets(String(input.turnMode))}".`,
    };
  }

  const clustering = await clusterSemanticSamples(input.samples, {
    embedder: input.embedder,
    similarityThreshold: input.calibration.similarityThreshold,
    itemId: input.itemId,
  });

  const qHat = clamp01(input.calibration.qHat, 1);
  const predictionSet = clustering.clusters.filter((c) => c.nonconformityScore <= qHat + 1e-12);
  const abstainIncluded = qHat >= 1 - 1e-9 || predictionSet.length === 0;
  const topCluster = predictionSet[0] ?? clustering.clusters[0] ?? null;

  let action: "admit" | "hedge" | "abstain";
  let marker: string | null = null;
  let reason: string;
  if (predictionSet.length === 0 || (abstainIncluded && predictionSet.length === 0)) {
    action = "abstain";
    marker = CONFIDENCE_ABSTAIN_MARKER;
    reason = `ACSE abstained: no semantic cluster met conformal threshold q_hat=${qHat.toFixed(4)} (alpha=${input.calibration.alpha}).`;
  } else if (predictionSet.length === 1 && !abstainIncluded) {
    action = "admit";
    reason = `ACSE admitted singleton semantic cluster (s=${predictionSet[0]?.nonconformityScore.toFixed(4)} <= q_hat=${qHat.toFixed(4)}, alpha=${input.calibration.alpha}).`;
  } else {
    action = "hedge";
    marker = CONFIDENCE_ABSTAIN_MARKER;
    reason = `ACSE prediction set contains ${predictionSet.length} semantic cluster(s)${abstainIncluded ? " + open-world abstain" : ""} at q_hat=${qHat.toFixed(4)} (alpha=${input.calibration.alpha}).`;
  }

  return {
    ok: true,
    turnMode: input.turnMode,
    alpha: input.calibration.alpha,
    qHat,
    clustering,
    predictionSet,
    setSize: predictionSet.length,
    abstainIncluded,
    action,
    topCluster,
    marker,
    samplesDrawn: clustering.sampleCount,
    reason,
  };
}

/**
 * Evaluates empirical coverage / miscoverage of a split-conformal ACSE calibration against a
 * disjoint held-out test set, verifying `|empiricalMiscoverage - alpha| <= tolerance` (`0.02`).
 */
export async function evaluateAcseCalibrationCoverage(input: {
  turnMode: AcseTurnMode;
  calibrationItems: readonly AcseCalibrationItem[];
  testItems: readonly AcseCalibrationItem[];
  alpha?: number;
  tolerance?: number;
  similarityThreshold?: number;
  embedder?: Embedder | null;
  now?: () => Date;
}): Promise<AcseCoverageEvaluationResult> {
  assertAcseTurnModeAllowed(input.turnMode);
  const alpha = input.alpha ?? DEFAULT_CONFORMAL_ALPHA;
  const tolerance = input.tolerance ?? 0.02;
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > 0.5) {
    throw new Error(`Invalid conformal tolerance=${String(tolerance)}; expected finite number in (0, 0.5].`);
  }

  const calibration = await calibrateAcseSplitConformal(input.calibrationItems, {
    turnMode: input.turnMode,
    alpha,
    similarityThreshold: input.similarityThreshold,
    embedder: input.embedder,
    now: input.now,
  });

  let coveredCount = 0;
  let totalSetSize = 0;
  let singletonCount = 0;
  let abstainCount = 0;

  for (const item of input.testItems) {
    const res = await predictAcseConformalSet({
      turnMode: input.turnMode,
      samples: item.samples,
      calibration,
      embedder: input.embedder,
      itemId: item.id,
    });
    if (!res.ok) {
      throw new AcseLiveVoiceForbiddenError(res.turnMode);
    }
    const gtScore = scoreGroundTruthNonconformity(res.clustering, item.groundTruth, {
      similarityThreshold: calibration.similarityThreshold,
      itemId: item.id,
    });
    const coveredByCluster =
      gtScore.matchedCluster !== null &&
      res.predictionSet.some((c) => c.clusterId === gtScore.matchedCluster?.clusterId);
    const coveredByOpenWorldAbstain = gtScore.matchedCluster === null && res.abstainIncluded;
    if (coveredByCluster || coveredByOpenWorldAbstain) {
      coveredCount += 1;
    }
    totalSetSize += res.setSize;
    if (res.action === "admit") singletonCount += 1;
    if (res.action === "abstain") abstainCount += 1;
  }

  const testCount = input.testItems.length;
  const miscoveredCount = testCount - coveredCount;
  const empiricalCoverage = testCount > 0 ? coveredCount / testCount : 0;
  const empiricalMiscoverage = testCount > 0 ? miscoveredCount / testCount : 1;
  const miscoverageAbsError = Math.abs(empiricalMiscoverage - alpha);

  return {
    alpha,
    qHat: calibration.qHat,
    calibrationCount: calibration.calibrationCount,
    testCount,
    coveredCount,
    miscoveredCount,
    empiricalCoverage: Number(empiricalCoverage.toFixed(4)),
    empiricalMiscoverage: Number(empiricalMiscoverage.toFixed(4)),
    miscoverageAbsError: Number(miscoverageAbsError.toFixed(4)),
    withinTolerance: miscoverageAbsError <= tolerance + 1e-9,
    tolerance,
    meanPredictionSetSize: testCount > 0 ? Number((totalSetSize / testCount).toFixed(4)) : 0,
    singletonRate: testCount > 0 ? Number((singletonCount / testCount).toFixed(4)) : 0,
    abstainRate: testCount > 0 ? Number((abstainCount / testCount).toFixed(4)) : 0,
  };
}

/**
 * Stateful offline/background ACSE Calibrator wired into `Brain` background verification
 * and daemon RPC audit handlers.
 */
export class AsyncAcseCalibrator {
  private readonly calibrations = new Map<string, AcseConformalCalibration>();
  private readonly embedder?: Embedder | null;
  private readonly now: () => Date;

  constructor(options: { embedder?: Embedder | null; now?: () => Date } = {}) {
    this.embedder = options.embedder;
    this.now = options.now ?? (() => new Date());
  }

  getCalibration(alpha = DEFAULT_CONFORMAL_ALPHA): AcseConformalCalibration {
    const safeAlpha =
      typeof alpha === "number" && Number.isFinite(alpha) && alpha > 0 && alpha < 1
        ? alpha
        : DEFAULT_CONFORMAL_ALPHA;
    const key = safeAlpha.toFixed(4);
    return (
      this.calibrations.get(key) ?? {
        schemaVersion: 1,
        alpha: safeAlpha,
        qHat: Number(Math.max(0.15, Math.min(0.85, 0.55 - safeAlpha * 0.5)).toFixed(6)),
        calibrationCount: 0,
        finiteSampleRank: 0,
        similarityThreshold: DEFAULT_ACSE_SIMILARITY_THRESHOLD,
        meanCalibrationNonconformity: 0,
        calibratedAt: this.now().toISOString(),
      }
    );
  }

  setCalibration(calibration: AcseConformalCalibration): void {
    if (
      !Number.isFinite(calibration.alpha) ||
      calibration.alpha <= 0 ||
      calibration.alpha >= 1 ||
      !Number.isFinite(calibration.qHat)
    ) {
      throw new Error("Refused invalid ACSE calibration with non-finite alpha or qHat.");
    }
    this.calibrations.set(calibration.alpha.toFixed(4), calibration);
  }

  async calibrate(input: {
    turnMode: AcseTurnMode;
    items: readonly AcseCalibrationItem[];
    alpha?: number;
    similarityThreshold?: number;
  }): Promise<AcseConformalCalibration> {
    const cal = await calibrateAcseSplitConformal(input.items, {
      turnMode: input.turnMode,
      alpha: input.alpha,
      similarityThreshold: input.similarityThreshold,
      embedder: this.embedder,
      now: this.now,
    });
    this.setCalibration(cal);
    return cal;
  }

  /**
   * Draws multi-sample candidates via `sampleCandidate` ONLY in allowed offline/background/async
   * modes. If `turnMode` is `"live_voice"` or `"interactive_voice"`, immediately fails closed
   * with `ACSE_LIVE_VOICE_FORBIDDEN` and calls `sampleCandidate` ZERO times!
   */
  async verify(input: {
    turnMode: AcseTurnMode;
    primaryReply?: string;
    sampleCount?: number;
    sampleCandidate?: (sampleIndex: number) => Promise<string | AcseSampleInput>;
    prebuiltSamples?: readonly (string | AcseSampleInput)[];
    alpha?: number;
    itemId?: string;
  }): Promise<AcseVerificationOutcome> {
    // HARD LATENCY GUARDRAIL FIRST — zero sampling or clustering before mode check!
    if (!isAcseTurnModeAllowed(input.turnMode)) {
      return {
        ok: false,
        blocked: true,
        errorCode: ACSE_LIVE_VOICE_FORBIDDEN,
        turnMode: String(input.turnMode),
        samplesDrawn: 0,
        reason: `${ACSE_LIVE_VOICE_FORBIDDEN}: Multi-sample ACSE blocked on turnMode="${withoutSecrets(String(input.turnMode))}" to protect live voice latency.`,
      };
    }

    const alpha = input.alpha ?? DEFAULT_CONFORMAL_ALPHA;
    const calibration = this.getCalibration(alpha);
    const samples: (string | AcseSampleInput)[] = [];

    if (input.prebuiltSamples && input.prebuiltSamples.length > 0) {
      samples.push(...input.prebuiltSamples.slice(0, MAX_ACSE_SAMPLES_PER_ITEM));
    } else {
      if (input.primaryReply?.trim()) {
        samples.push(input.primaryReply.trim());
      }
      const rawTargetN = input.sampleCount ?? 6;
      const targetN =
        typeof rawTargetN === "number" && Number.isFinite(rawTargetN)
          ? Math.max(2, Math.min(MAX_ACSE_SAMPLES_PER_ITEM, Math.trunc(rawTargetN)))
          : 6;
      if (input.sampleCandidate) {
        while (samples.length < targetN) {
          const next = await input.sampleCandidate(samples.length);
          const text = typeof next === "string" ? next.trim() : next.text.trim();
          if (text) samples.push(next);
          else break;
        }
      }
    }

    return predictAcseConformalSet({
      turnMode: input.turnMode,
      samples,
      calibration,
      embedder: this.embedder,
      itemId: input.itemId,
    });
  }
}
