import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import type { Embedder } from "./embedder.ts";
import type { TokenLogprobEntry } from "./llamaServerBackend.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * H2.2 Conformal Abstention, Streaming `n_probs` Span Entropy & Conditional KV-Cached
 * Kernel Language Entropy (KLE) Calibration Engine.
 *
 * Implements the three-tier low-overhead uncertainty calibration pipeline:
 * - **Tier 1 (~0 ms extra latency):** Streaming `n_probs` / `top_logprobs` Shannon entropy &
 *   per-span surprisal monitoring over the single primary generation pass.
 * - **Tier 2 (conditional, KV-prefix-reused):** Kernel Language Entropy (KLE, Nikitin et al.,
 *   NeurIPS 2024) computing exact von Neumann entropy over a PSD semantic similarity kernel
 *   density matrix via Jacobi symmetric eigendecomposition ONLY when Tier-1 entropy spikes.
 * - **Conformal Gate (Cherian et al., NeurIPS 2024):** Finite-sample split conformal quantile
 *   threshold `tau_hat` per model tier (`4B`/`9B`/`27B`/`30B`/`default`) providing a
 *   distribution-free error bound under Strict Verified Mode (`strictVerifiedMode: true`).
 */

export const CONFIDENCE_ABSTAIN_MARKER = "[CONFIDENCE: ABSTAIN]" as const;
export const DEFAULT_CONFORMAL_ALPHA = 0.1;
/** Phase v7.3 default split-conformal risk-control target (`alpha = 0.05`). */
export const DEFAULT_V73_CONFORMAL_ALPHA = 0.05;
/** Hard Phase v7.3 ceiling on false-abstention increase over known facts (`<= 3%`). */
export const MAX_ABSTENTION_INFLATION_RATE = 0.03;
export const DEFAULT_TIER1_ESCALATION_ENTROPY = 1.15;
export const DEFAULT_TIER1_PEAK_ENTROPY = 2.05;
export const DEFAULT_MIN_CALIBRATION_SAMPLES = 5;

export type ConformalModelTier = "4B" | "9B" | "27B" | "30B" | "default";

export interface SpanEntropySummary {
  text: string;
  startToken: number;
  endToken: number;
  meanEntropy: number;
  peakEntropy: number;
  meanSurprisal: number;
  highUncertainty: boolean;
}

export interface StreamingEntropyReport {
  tokenCount: number;
  meanEntropy: number;
  peakEntropy: number;
  p90Entropy: number;
  meanSurprisal: number;
  normalizedUncertainty: number;
  highEntropySpans: SpanEntropySummary[];
  shouldEscalateToKle: boolean;
  reason: string;
}

export interface StreamingEntropyOptions {
  /** Mean entropy threshold (nats) to trigger Tier-2 conditional KLE (default: 1.15). */
  escalationMeanEntropy?: number;
  /** Peak token entropy threshold (nats) to trigger Tier-2 conditional KLE (default: 2.05). */
  escalationPeakEntropy?: number;
  /** Minimum tokens before span entropy can trigger escalation (default: 3). */
  minTokens?: number;
}

/**
 * Computes Shannon entropy (in nats) for a single generated token from `llama-server`
 * `top_logprobs` / `n_probs`, conservatively accounting for residual probability mass outside
 * the returned top-K candidates.
 */
export function computeTokenShannonEntropy(entry: TokenLogprobEntry): number {
  const top = entry.topLogprobs;
  if (Array.isArray(top) && top.length > 0) {
    const probs: number[] = [];
    let sumP = 0;
    for (const cand of top) {
      if (typeof cand.logprob !== "number" || !Number.isFinite(cand.logprob)) continue;
      const p = Math.exp(Math.min(0, cand.logprob));
      if (p > 0) {
        probs.push(p);
        sumP += p;
      }
    }
    if (probs.length > 0) {
      let entropy = 0;
      const scale = sumP > 1 ? 1 / sumP : 1;
      let accounted = 0;
      for (const rawP of probs) {
        const p = rawP * scale;
        if (p > 1e-12) {
          entropy -= p * Math.log(p);
          accounted += p;
        }
      }
      // Residual tail mass spread conservatively across a small effective tail bucket (M=4)
      const residual = Math.max(0, 1 - accounted);
      if (residual > 1e-6) {
        const tailBucketP = residual / 4;
        entropy -= 4 * tailBucketP * Math.log(tailBucketP);
      }
      return Math.max(0, entropy);
    }
  }
  // Fallback when only chosen-token logprob is available: binary surprisal approximation
  const lp = typeof entry.logprob === "number" && Number.isFinite(entry.logprob) ? entry.logprob : 0;
  const p = Math.max(1e-9, Math.min(1, Math.exp(Math.min(0, lp))));
  const q = Math.max(1e-9, 1 - p);
  const binEntropy = -(p * Math.log(p) + q * Math.log(q));
  const surprisal = -Math.log(p);
  return Math.max(binEntropy, Math.min(4.0, surprisal * 0.75));
}

function isSentenceBoundaryToken(token: string): boolean {
  return /[.!?。\n！？]$/.test(token.trim());
}

/**
 * Tier-1 streaming `n_probs` span entropy monitor: analyzes token-level logprobs in a single
 * O(N) pass (~0 ms) and flags high-entropy spans that warrant conditional Tier-2 KLE sampling.
 */
export function computeStreamingSpanEntropy(
  logprobs: readonly TokenLogprobEntry[],
  options: StreamingEntropyOptions = {},
): StreamingEntropyReport {
  const escMean = options.escalationMeanEntropy ?? DEFAULT_TIER1_ESCALATION_ENTROPY;
  const escPeak = options.escalationPeakEntropy ?? DEFAULT_TIER1_PEAK_ENTROPY;
  const minTokens = Math.max(1, options.minTokens ?? 3);

  if (logprobs.length === 0) {
    return {
      tokenCount: 0,
      meanEntropy: 0,
      peakEntropy: 0,
      p90Entropy: 0,
      meanSurprisal: 0,
      normalizedUncertainty: 0,
      highEntropySpans: [],
      shouldEscalateToKle: false,
      reason: "No token logprobs available for Tier-1 entropy monitoring.",
    };
  }

  const entropies: number[] = [];
  const surprisals: number[] = [];
  let sumEntropy = 0;
  let sumSurprisal = 0;
  let peakEntropy = 0;

  for (const entry of logprobs) {
    const h = computeTokenShannonEntropy(entry);
    const lp = typeof entry.logprob === "number" && Number.isFinite(entry.logprob) ? entry.logprob : 0;
    const s = Math.max(0, Math.min(10, -Math.min(0, lp)));
    entropies.push(h);
    surprisals.push(s);
    sumEntropy += h;
    sumSurprisal += s;
    if (h > peakEntropy) peakEntropy = h;
  }

  const meanEntropy = sumEntropy / entropies.length;
  const meanSurprisal = sumSurprisal / surprisals.length;
  const sorted = [...entropies].sort((a, b) => a - b);
  const p90Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9));
  const p90Entropy = sorted[p90Idx] ?? peakEntropy;

  // Partition into sentence/clause spans to localize uncertain claims
  const spans: SpanEntropySummary[] = [];
  let spanStart = 0;
  for (let i = 0; i < logprobs.length; i += 1) {
    const tok = logprobs[i]?.token ?? "";
    const isEnd = i === logprobs.length - 1 || isSentenceBoundaryToken(tok);
    if (!isEnd) continue;
    let spanText = "";
    let spanEntSum = 0;
    let spanSurpSum = 0;
    let spanPeak = 0;
    for (let j = spanStart; j <= i; j += 1) {
      spanText += logprobs[j]?.token ?? "";
      const hj = entropies[j] ?? 0;
      const sj = surprisals[j] ?? 0;
      spanEntSum += hj;
      spanSurpSum += sj;
      if (hj > spanPeak) spanPeak = hj;
    }
    const len = i - spanStart + 1;
    const sMean = spanEntSum / len;
    const sSurp = spanSurpSum / len;
    const trimmed = spanText.trim();
    if (trimmed.length > 0) {
      const highUncertainty = len >= minTokens && (sMean >= escMean || spanPeak >= escPeak);
      spans.push({
        text: trimmed.slice(0, 240),
        startToken: spanStart,
        endToken: i,
        meanEntropy: Number(sMean.toFixed(4)),
        peakEntropy: Number(spanPeak.toFixed(4)),
        meanSurprisal: Number(sSurp.toFixed(4)),
        highUncertainty,
      });
    }
    spanStart = i + 1;
  }

  const highEntropySpans = spans.filter((s) => s.highUncertainty);
  // Smooth monotonic map from entropy nats into [0, 1] uncertainty score
  const normalizedUncertainty = Number(
    Math.max(0, Math.min(1, 1 - Math.exp(-(meanEntropy * 0.55 + p90Entropy * 0.25)))).toFixed(4),
  );
  const shouldEscalateToKle =
    logprobs.length >= minTokens &&
    (meanEntropy >= escMean || peakEntropy >= escPeak || highEntropySpans.length > 0);

  return {
    tokenCount: logprobs.length,
    meanEntropy: Number(meanEntropy.toFixed(4)),
    peakEntropy: Number(peakEntropy.toFixed(4)),
    p90Entropy: Number(p90Entropy.toFixed(4)),
    meanSurprisal: Number(meanSurprisal.toFixed(4)),
    normalizedUncertainty,
    highEntropySpans,
    shouldEscalateToKle,
    reason: shouldEscalateToKle
      ? `Tier-1 entropy spiked (mean=${meanEntropy.toFixed(2)}, peak=${peakEntropy.toFixed(2)}, flaggedSpans=${highEntropySpans.length}); escalating to Tier-2 KLE.`
      : `Tier-1 entropy stable (mean=${meanEntropy.toFixed(2)}, peak=${peakEntropy.toFixed(2)}); zero extra passes required.`,
  };
}

/** Stateful streaming monitor accumulating token logprobs incrementally as tokens arrive. */
export class StreamingEntropyMonitor {
  private readonly tokens: TokenLogprobEntry[] = [];
  private readonly options: StreamingEntropyOptions;

  constructor(options: StreamingEntropyOptions = {}) {
    this.options = options;
  }

  push(entry: TokenLogprobEntry): void {
    this.tokens.push(entry);
  }

  pushBatch(entries: readonly TokenLogprobEntry[]): void {
    for (const entry of entries) {
      this.tokens.push(entry);
    }
  }

  reset(): void {
    this.tokens.length = 0;
  }

  get tokenCount(): number {
    return this.tokens.length;
  }

  snapshot(): StreamingEntropyReport {
    return computeStreamingSpanEntropy(this.tokens, this.options);
  }
}

// ─── Tier-2: Conditional KV-Cached Kernel Language Entropy (KLE) ───────────────

export interface KernelLanguageEntropyResult {
  sampleCount: number;
  /** Raw von Neumann entropy H_KLE(rho) in nats (`[0, ln(K)]`). */
  vonNeumannEntropy: number;
  /** Normalized KLE in `[0, 1]` (`vonNeumannEntropy / ln(K)`). */
  normalizedKle: number;
  /** Mean pairwise semantic similarity across distinct sample pairs. */
  meanPairwiseSimilarity: number;
  /** Non-negative density matrix eigenvalues summing to 1. */
  eigenvalues: number[];
  /** Similarity kernel backend used (`embedder` or `lexical_rbf`). */
  kernelBackend: "embedder" | "lexical_rbf";
}

function lexicalFeatureMap(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const norm = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return counts;
  const words = norm.split(" ").filter((w) => w.length >= 2);
  for (const w of words) {
    counts.set(`w:${w}`, (counts.get(`w:${w}`) ?? 0) + 1);
  }
  // Character trigrams support CJK & morphological variants seamlessly
  const compact = norm.replace(/\s+/g, "");
  for (let i = 0; i <= compact.length - 3; i += 1) {
    const tri = compact.slice(i, i + 3);
    counts.set(`c:${tri}`, (counts.get(`c:${tri}`) ?? 0) + 0.5);
  }
  return counts;
}

function sparseCosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a) {
    normA += v * v;
    const bv = b.get(k);
    if (bv !== undefined) dot += v * bv;
  }
  for (const v of b.values()) normB += v * v;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? Math.max(0, Math.min(1, dot / denom)) : 0;
}

/**
 * Computes deterministic lexical + character-trigram cosine similarity in `[0, 1]`
 * shared by Tier-2 KLE and offline/async ACSE semantic clustering (`arXiv:2605.04295`).
 */
export function computeLexicalSemanticSimilarity(a: string, b: string): number {
  if (a.trim() === b.trim()) return 1;
  return sparseCosineSimilarity(lexicalFeatureMap(a), lexicalFeatureMap(b));
}

function denseCosineSimilarity(a: Float32Array, b: Float32Array): number {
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
  // Map [-1, 1] -> [0, 1] positive semi-definite similarity kernel
  return Math.max(0, Math.min(1, (dot / denom + 1) / 2));
}

/**
 * Exact symmetric Jacobi eigenvalue solver for small K x K (K <= 12) kernel matrices.
 * Converges to machine precision in < 0.05 ms for typical KLE K = 3..5.
 */
export function symmetricEigenvaluesJacobi(matrix: readonly (readonly number[])[]): number[] {
  const n = matrix.length;
  if (n === 0) return [];
  if (n === 1) return [matrix[0]?.[0] ?? 0];

  const a: number[][] = matrix.map((row) => [...row]);
  const maxSweeps = 64 * n * n;
  for (let iter = 0; iter < maxSweeps; iter += 1) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const val = Math.abs(a[i]?.[j] ?? 0);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-12) break;

    const app = a[p]?.[p] ?? 0;
    const aqq = a[q]?.[q] ?? 0;
    const apq = a[p]?.[q] ?? 0;
    const tau = (aqq - app) / (2 * apq);
    const t =
      tau >= 0
        ? 1 / (tau + Math.sqrt(1 + tau * tau))
        : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    for (let k = 0; k < n; k += 1) {
      if (k === p || k === q) continue;
      const akp = a[k]?.[p] ?? 0;
      const akq = a[k]?.[q] ?? 0;
      const newKp = c * akp - s * akq;
      const newKq = s * akp + c * akq;
      const rowK = a[k];
      const rowP = a[p];
      const rowQ = a[q];
      if (rowK && rowP && rowQ) {
        rowK[p] = newKp;
        rowP[k] = newKp;
        rowK[q] = newKq;
        rowQ[k] = newKq;
      }
    }
    const rowP = a[p];
    const rowQ = a[q];
    if (rowP && rowQ) {
      rowP[p] = app - t * apq;
      rowQ[q] = aqq + t * apq;
      rowP[q] = 0;
      rowQ[p] = 0;
    }
  }

  return a.map((row, idx) => row[idx] ?? 0).sort((x, y) => y - x);
}

/**
 * Computes Kernel Language Entropy (KLE, Nikitin et al., NeurIPS 2024):
 * builds a positive semi-definite semantic similarity kernel `K` across candidate completions
 * (using the local `Embedder` when available, or deterministic lexical/trigram RBF kernel
 * fallback), normalizes to unit-trace density matrix `rho = K / tr(K)`, and returns the exact
 * von Neumann entropy `H(rho) = -sum_i lambda_i ln(lambda_i)`.
 */
export async function computeKernelLanguageEntropy(
  samples: readonly string[],
  options: { embedder?: Embedder | null; rbfGamma?: number } = {},
): Promise<KernelLanguageEntropyResult> {
  const cleaned = samples
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 10);
  const k = cleaned.length;
  if (k <= 1) {
    return {
      sampleCount: k,
      vonNeumannEntropy: 0,
      normalizedKle: 0,
      meanPairwiseSimilarity: 1,
      eigenvalues: k === 1 ? [1] : [],
      kernelBackend: "lexical_rbf",
    };
  }

  const gamma = Math.max(0.25, Math.min(4.0, options.rbfGamma ?? 1.5));
  let kernelBackend: "embedder" | "lexical_rbf" = "lexical_rbf";
  let vectors: Float32Array[] | null = null;
  if (options.embedder) {
    try {
      const embedded = await options.embedder.embed(cleaned, "passage");
      if (embedded.length === k && embedded.every((v) => v.length > 0)) {
        vectors = embedded;
        kernelBackend = "embedder";
      }
    } catch {
      vectors = null;
    }
  }

  const lexFeatures = vectors ? null : cleaned.map((text) => lexicalFeatureMap(text));
  const kernel: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  let pairSum = 0;
  let pairCount = 0;

  for (let i = 0; i < k; i += 1) {
    const rowI = kernel[i];
    if (rowI) rowI[i] = 1;
    for (let j = i + 1; j < k; j += 1) {
      let sim: number;
      if (cleaned[i] === cleaned[j]) {
        sim = 1;
      } else if (vectors) {
        const vi = vectors[i];
        const vj = vectors[j];
        const cos = vi && vj ? denseCosineSimilarity(vi, vj) : 0;
        sim = Math.exp(-gamma * (1 - cos));
      } else {
        const fi = lexFeatures?.[i];
        const fj = lexFeatures?.[j];
        const cos = fi && fj ? sparseCosineSimilarity(fi, fj) : 0;
        sim = Math.exp(-gamma * (1 - cos));
      }
      const rowJ = kernel[j];
      if (rowI && rowJ) {
        rowI[j] = sim;
        rowJ[i] = sim;
      }
      pairSum += sim;
      pairCount += 1;
    }
  }

  // Unit-trace density matrix rho = K / tr(K) where tr(K) = k
  const rho = kernel.map((row) => row.map((v) => v / k));
  const rawEigs = symmetricEigenvaluesJacobi(rho);
  // Clip tiny numerical negatives to 0 and renormalize trace to 1 (PSD projection)
  const clipped = rawEigs.map((e) => (e > 1e-12 ? e : 0));
  const eigSum = clipped.reduce((acc, v) => acc + v, 0) || 1;
  const eigenvalues = clipped.map((e) => Number((e / eigSum).toFixed(6)));

  let vnEntropy = 0;
  for (const lam of eigenvalues) {
    if (lam > 1e-12) {
      vnEntropy -= lam * Math.log(lam);
    }
  }
  const maxEntropy = Math.log(k);
  const normalizedKle = maxEntropy > 0 ? Math.max(0, Math.min(1, vnEntropy / maxEntropy)) : 0;

  return {
    sampleCount: k,
    vonNeumannEntropy: Number(vnEntropy.toFixed(6)),
    normalizedKle: Number(normalizedKle.toFixed(4)),
    meanPairwiseSimilarity: Number((pairCount > 0 ? pairSum / pairCount : 1).toFixed(4)),
    eigenvalues,
    kernelBackend,
  };
}

/**
 * Runs Tier-2 conditional KV-cached KLE sampling ONLY when Tier-1 entropy flagged uncertainty.
 * Reuses the caller-provided KV-cached sampler callback `sampleAlternative` for `sampleCount - 1`
 * short continuation draws (default total `K = 3`).
 */
export async function runConditionalKleSampling(input: {
  primaryReply: string;
  tier1: StreamingEntropyReport;
  sampleAlternative: (sampleIndex: number) => Promise<string>;
  embedder?: Embedder | null;
  totalSamples?: number;
  forceKle?: boolean;
}): Promise<{ ran: boolean; kle: KernelLanguageEntropyResult | null; samples: string[] }> {
  if (!input.forceKle && !input.tier1.shouldEscalateToKle) {
    return { ran: false, kle: null, samples: [input.primaryReply] };
  }
  const k = Math.max(2, Math.min(8, Math.trunc(input.totalSamples ?? 3)));
  const samples = [input.primaryReply];
  for (let i = 1; i < k; i += 1) {
    const alt = (await input.sampleAlternative(i)).trim();
    if (alt) samples.push(alt);
  }
  const kle = await computeKernelLanguageEntropy(samples, { embedder: input.embedder });
  return { ran: true, kle, samples };
}

// ─── Cherian Conformal Abstention Gate & Calibration Profiles ──────────────────

export interface ConformalCalibrationSample {
  id: string;
  modelTier: ConformalModelTier;
  /** Combined uncertainty / nonconformity score in `[0, 1]` (higher = more uncertain). */
  uncertaintyScore: number;
  /** True when the model's unguarded response was hallucinated / factually incorrect. */
  isError: boolean;
  tier1Entropy?: number;
  kleScore?: number;
  probeUncertainty?: number;
}

export interface ConformalCalibrationProfile {
  schemaVersion: 1;
  modelTier: ConformalModelTier;
  /** Target miscoverage / false-claim rate alpha (e.g., 0.05 => >= 95% verified coverage). */
  alpha: number;
  /** Calibrated split-conformal abstention threshold tau_hat in `[0, 1]`. */
  threshold: number;
  sampleCount: number;
  correctSampleCount: number;
  errorSampleCount: number;
  /** Empirical false-claim rate among non-abstained predictions on the calibration set. */
  empiricalErrorRateOnAdmitted: number;
  /** Empirical abstention rate on the calibration set. */
  empiricalAbstentionRate: number;
  calibratedAt: string;
  /** Optional Phase v7.3 single-pass split-conformal risk-control metadata. */
  calibrationMode?: "single_pass_logprob_margin" | "tier1_kle_fusion";
  factualSampleCount?: number;
  toolTruthSampleCount?: number;
  baselineFalseAbstentionRate?: number;
  calibratedFalseAbstentionRate?: number;
  abstentionInflationDelta?: number;
  maxAbstentionInflationRate?: number;
  inflationCeilingEnforced?: boolean;
  inflationCeilingPassed?: boolean;
}

export interface SinglePassLogprobMarginReport {
  /** Number of scored content tokens (excluding leading mood tag tokens when skipped). */
  tokenCount: number;
  /** Mean top1-vs-top2 probability margin across content tokens in `[0, 1]`. */
  meanMargin: number;
  /** 10th-percentile probability margin (captures weakest factual token span). */
  p10Margin: number;
  /** Minimum probability margin observed. */
  minMargin: number;
  /** Mean negative log-probability (surprisal in nats). */
  meanNegLogprob: number;
  /** 90th-percentile negative log-probability. */
  p90NegLogprob: number;
  /** Mean token Shannon entropy (nats). */
  meanEntropy: number;
  /** 90th-percentile token Shannon entropy (nats). */
  p90Entropy: number;
  /** Unified single-pass nonconformity score in `[0, 1]` (higher = more uncertain). */
  nonconformityScore: number;
  /** Wall-clock CPU latency for scoring (ms; typically < 0.5 ms). */
  latencyMs: number;
}

export interface SinglePassCalibrationSample {
  id: string;
  /** Held-out calibration domain split (`factual` or `tool_truth`). */
  split: "factual" | "tool_truth";
  modelTier: ConformalModelTier;
  /** Pre-computed single-pass nonconformity score in `[0, 1]` (or derived from `logprobs`). */
  nonconformityScore?: number;
  /** Optional raw single-pass token logprobs used to compute `nonconformityScore`. */
  logprobs?: readonly TokenLogprobEntry[];
  /** True when the candidate reply contained a hallucination / unverified factual error. */
  isError: boolean;
  /** True when the unguarded baseline already abstained on this item (default: false). */
  baselineAbstained?: boolean;
}

export interface SinglePassConformalProfile extends ConformalCalibrationProfile {
  calibrationMode: "single_pass_logprob_margin";
  factualSampleCount: number;
  toolTruthSampleCount: number;
  baselineFalseAbstentionRate: number;
  calibratedFalseAbstentionRate: number;
  abstentionInflationDelta: number;
  maxAbstentionInflationRate: number;
  inflationCeilingEnforced: boolean;
  inflationCeilingPassed: boolean;
  empiricalKnownFactAnswerRate: number;
}

export interface SinglePassAbstentionDecision extends ConformalAbstentionDecision {
  singlePass: true;
  zeroMultiSampleLatency: true;
  marginReport: SinglePassLogprobMarginReport;
  abstentionInflationCeiling: number;
}

export interface ConformalAbstentionDecision {
  action: "admit" | "hedge" | "abstain";
  shouldAbstain: boolean;
  strictVerifiedMode: boolean;
  combinedUncertainty: number;
  threshold: number;
  alpha: number;
  modelTier: ConformalModelTier;
  sourceSignals: ("tier1_nprobs" | "tier2_kle" | "hidden_state_probe" | "single_pass_logprob_margin")[];
  marker: string | null;
  guardedReply?: string;
  reason: string;
}

/**
 * Computes a finite-sample split-conformal abstention threshold `tau_hat` (Cherian et al.,
 * NeurIPS 2024): finds the tightest threshold ensuring empirical error rate among admitted
 * replies stays <= `alpha` while honoring the finite-sample `(n+1)` conformal quantile bound
 * over correct-response nonconformity scores.
 */
export function calibrateConformalThreshold(
  samples: readonly ConformalCalibrationSample[],
  options: {
    modelTier?: ConformalModelTier;
    alpha?: number;
    now?: () => Date;
  } = {},
): ConformalCalibrationProfile {
  const modelTier = options.modelTier ?? samples[0]?.modelTier ?? "default";
  const alpha = Math.max(0.01, Math.min(0.45, options.alpha ?? DEFAULT_CONFORMAL_ALPHA));
  const nowIso = (options.now ?? (() => new Date()))().toISOString();

  const filtered = samples.filter(
    (s) =>
      Number.isFinite(s.uncertaintyScore) &&
      (options.modelTier === undefined || s.modelTier === options.modelTier),
  );

  if (filtered.length < DEFAULT_MIN_CALIBRATION_SAMPLES) {
    // Conservative default threshold when insufficient calibration rows exist
    const fallbackTau = Number(Math.max(0.25, Math.min(0.75, 0.55 - alpha * 0.5)).toFixed(4));
    return {
      schemaVersion: 1,
      modelTier,
      alpha,
      threshold: fallbackTau,
      sampleCount: filtered.length,
      correctSampleCount: filtered.filter((s) => !s.isError).length,
      errorSampleCount: filtered.filter((s) => s.isError).length,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0,
      calibratedAt: nowIso,
    };
  }

  const correctScores = filtered
    .filter((s) => !s.isError)
    .map((s) => Math.max(0, Math.min(1, s.uncertaintyScore)))
    .sort((a, b) => a - b);
  const errorScores = filtered
    .filter((s) => s.isError)
    .map((s) => Math.max(0, Math.min(1, s.uncertaintyScore)))
    .sort((a, b) => a - b);

  // Conformal quantile on correct nonconformity scores: upper (1 - alpha) finite-sample quantile
  let quantileTau = 0.5;
  if (correctScores.length > 0) {
    const n = correctScores.length;
    const rank = Math.min(n, Math.max(1, Math.ceil((n + 1) * (1 - alpha))));
    quantileTau = correctScores[rank - 1] ?? 0.5;
  }

  // Risk-controlled conformal search: find largest tau <= quantileTau such that
  // (admittedErrors + 1) / (totalN + 1) <= alpha (finite-sample risk control).
  const candidateGrid = [
    ...new Set([
      0,
      ...filtered.map((s) => Math.max(0, Math.min(1, s.uncertaintyScore))),
      quantileTau,
    ]),
  ].sort((a, b) => a - b);

  const totalN = filtered.length;
  let selectedTau = 0;
  for (const tau of candidateGrid) {
    if (tau > quantileTau + 1e-9) break;
    let admittedErrors = 0;
    for (const s of filtered) {
      if (s.uncertaintyScore <= tau && s.isError) {
        admittedErrors += 1;
      }
    }
    const finiteSampleRisk = (admittedErrors + 1) / (totalN + 1);
    if (finiteSampleRisk <= alpha + 1e-9) {
      selectedTau = tau;
    }
  }

  // If no grid point meets `(e+1)/(n+1) <= alpha` (e.g., 100%-accurate small calibration set
  // where `(0+1)/(n+1) > alpha`), preserve the split-conformal correct quantile `quantileTau`
  // when zero errors occurred, or place tau strictly below the lower alpha-quantile of errors.
  if (selectedTau === 0) {
    if (errorScores.length === 0 && correctScores.length > 0) {
      selectedTau = quantileTau;
    } else if (errorScores.length > 0) {
      const errRank = Math.max(0, Math.floor(errorScores.length * alpha) - 1);
      const lowError = errorScores[errRank] ?? errorScores[0] ?? 0.4;
      selectedTau = Math.max(0.05, Number((lowError - 0.01).toFixed(4)));
    }
  }

  let admittedTotal = 0;
  let admittedErr = 0;
  for (const s of filtered) {
    if (s.uncertaintyScore <= selectedTau) {
      admittedTotal += 1;
      if (s.isError) admittedErr += 1;
    }
  }
  const abstained = totalN - admittedTotal;

  return {
    schemaVersion: 1,
    modelTier,
    alpha,
    threshold: Number(Math.max(0.05, Math.min(0.95, selectedTau)).toFixed(4)),
    sampleCount: totalN,
    correctSampleCount: correctScores.length,
    errorSampleCount: errorScores.length,
    empiricalErrorRateOnAdmitted:
      admittedTotal > 0 ? Number((admittedErr / admittedTotal).toFixed(4)) : 0,
    empiricalAbstentionRate: Number((abstained / totalN).toFixed(4)),
    calibratedAt: nowIso,
  };
}

/**
 * Fuses Tier-1 streaming entropy, optional Tier-2 KLE, and optional custom `llama.cpp`
 * hidden-state probe uncertainty into a single calibrated `[0, 1]` nonconformity score.
 */
export function fuseUncertaintyScore(input: {
  tier1?: StreamingEntropyReport | null;
  kle?: KernelLanguageEntropyResult | null;
  probeUncertainty?: number | null;
}): {
  score: number;
  signals: ("tier1_nprobs" | "tier2_kle" | "hidden_state_probe")[];
} {
  const weighted: { value: number; weight: number }[] = [];
  const signals: ("tier1_nprobs" | "tier2_kle" | "hidden_state_probe")[] = [];

  if (input.tier1 && input.tier1.tokenCount > 0) {
    weighted.push({ value: input.tier1.normalizedUncertainty, weight: 0.35 });
    signals.push("tier1_nprobs");
  }
  if (input.kle && input.kle.sampleCount >= 2) {
    weighted.push({ value: input.kle.normalizedKle, weight: 0.45 });
    signals.push("tier2_kle");
  }
  if (typeof input.probeUncertainty === "number" && Number.isFinite(input.probeUncertainty)) {
    weighted.push({
      value: Math.max(0, Math.min(1, input.probeUncertainty)),
      weight: 0.5,
    });
    signals.push("hidden_state_probe");
  }

  if (weighted.length === 0) {
    return { score: 0, signals };
  }
  const weightSum = weighted.reduce((acc, w) => acc + w.weight, 0);
  const avg = weighted.reduce((acc, w) => acc + w.value * w.weight, 0) / weightSum;
  // Also preserve max-signal safety floor so a severe KLE/probe spike isn't washed out
  const maxSignal = Math.max(...weighted.map((w) => w.value));
  const fused = Math.max(avg, maxSignal * 0.85);
  return {
    score: Number(Math.max(0, Math.min(1, fused)).toFixed(4)),
    signals,
  };
}

/**
 * Evaluates the Cherian Conformal Abstention Gate for a generated reply.
 * In Strict Verified Mode (`strictVerifiedMode: true`), any score above `profile.threshold`
 * returns `action: "abstain"` with `[CONFIDENCE: ABSTAIN]` and a safe guarded reply.
 */
export function evaluateConformalAbstention(input: {
  replyText: string;
  profile: ConformalCalibrationProfile;
  tier1?: StreamingEntropyReport | null;
  kle?: KernelLanguageEntropyResult | null;
  probeUncertainty?: number | null;
  strictVerifiedMode?: boolean;
}): ConformalAbstentionDecision {
  const strict = input.strictVerifiedMode === true;
  const { score, signals } = fuseUncertaintyScore({
    tier1: input.tier1,
    kle: input.kle,
    probeUncertainty: input.probeUncertainty,
  });

  if (signals.length === 0) {
    return {
      action: "admit",
      shouldAbstain: false,
      strictVerifiedMode: strict,
      combinedUncertainty: 0,
      threshold: input.profile.threshold,
      alpha: input.profile.alpha,
      modelTier: input.profile.modelTier,
      sourceSignals: [],
      marker: null,
      reason: "No uncertainty telemetry present; admitting reply.",
    };
  }

  const exceeds = score > input.profile.threshold;
  if (!exceeds) {
    return {
      action: "admit",
      shouldAbstain: false,
      strictVerifiedMode: strict,
      combinedUncertainty: score,
      threshold: input.profile.threshold,
      alpha: input.profile.alpha,
      modelTier: input.profile.modelTier,
      sourceSignals: signals,
      marker: null,
      reason: `Uncertainty ${score.toFixed(3)} <= calibrated threshold ${input.profile.threshold.toFixed(3)} (alpha=${input.profile.alpha}).`,
    };
  }

  if (strict) {
    return {
      action: "abstain",
      shouldAbstain: true,
      strictVerifiedMode: true,
      combinedUncertainty: score,
      threshold: input.profile.threshold,
      alpha: input.profile.alpha,
      modelTier: input.profile.modelTier,
      sourceSignals: signals,
      marker: CONFIDENCE_ABSTAIN_MARKER,
      guardedReply:
        `${CONFIDENCE_ABSTAIN_MARKER} I am not confident enough to verify that claim accurately ` +
        `(uncertainty ${score.toFixed(2)} exceeded calibrated Strict Verified threshold ${input.profile.threshold.toFixed(2)}). ` +
        "Let me check a primary source or tool directly before answering.",
      reason: `Strict Verified Mode abstained: uncertainty ${score.toFixed(3)} > tau_hat ${input.profile.threshold.toFixed(3)} (alpha=${input.profile.alpha}, signals=${signals.join("+")}).`,
    };
  }

  return {
    action: "hedge",
    shouldAbstain: false,
    strictVerifiedMode: false,
    combinedUncertainty: score,
    threshold: input.profile.threshold,
    alpha: input.profile.alpha,
    modelTier: input.profile.modelTier,
    sourceSignals: signals,
    marker: CONFIDENCE_ABSTAIN_MARKER,
    guardedReply: `${withoutSecrets(input.replyText).trim()}\n\n(Note: confidence on part of this answer was low — please verify or ask me to check a source directly.)`,
    reason: `Standard mode hedged uncertain reply: uncertainty ${score.toFixed(3)} > tau_hat ${input.profile.threshold.toFixed(3)}.`,
  };
}

// ─── Phase v7.3 Single-Pass Split-Conformal Logprob/Margin Abstention ─────────

function computeTokenProbabilityMargin(entry: TokenLogprobEntry): number {
  const top = entry.topLogprobs;
  if (Array.isArray(top) && top.length >= 2) {
    let p1 = 0;
    let p2 = 0;
    for (const cand of top) {
      if (typeof cand.logprob !== "number" || !Number.isFinite(cand.logprob)) continue;
      const p = Math.max(0, Math.min(1, Math.exp(Math.min(0, cand.logprob))));
      if (p >= p1) {
        p2 = p1;
        p1 = p;
      } else if (p > p2) {
        p2 = p;
      }
    }
    return Math.max(0, Math.min(1, p1 - p2));
  }
  const lp =
    typeof entry.logprob === "number" && Number.isFinite(entry.logprob) ? entry.logprob : 0;
  const p1 = Math.max(0, Math.min(1, Math.exp(Math.min(0, lp))));
  const residualSecond = Math.max(0, 1 - p1);
  return Math.max(0, Math.min(1, p1 - residualSecond));
}

function stripLeadingMoodTagTokens(
  logprobs: readonly TokenLogprobEntry[],
): readonly TokenLogprobEntry[] {
  if (logprobs.length === 0) return logprobs;
  let prefix = "";
  let closeIdx = -1;
  const limit = Math.min(logprobs.length, 8);
  for (let i = 0; i < limit; i += 1) {
    prefix += logprobs[i]?.token ?? "";
    if (/^\s*\[\[[a-z]+\]\]\s*$/i.test(prefix)) {
      closeIdx = i;
      break;
    }
    if (prefix.trim().length > 0 && !prefix.trimStart().startsWith("[")) {
      return logprobs;
    }
  }
  if (closeIdx >= 0 && closeIdx + 1 < logprobs.length) {
    return logprobs.slice(closeIdx + 1);
  }
  return logprobs;
}

/**
 * Phase v7.3 single-pass token-logprob + probability-margin nonconformity scorer.
 * Runs in one O(N) CPU pass (< 0.5 ms) over primary generation logprobs with zero extra LLM
 * samples, keeping voice turn latency completely unaffected.
 */
export function computeSinglePassLogprobMarginScore(
  logprobs: readonly TokenLogprobEntry[],
  options: { skipLeadingMoodTag?: boolean } = {},
): SinglePassLogprobMarginReport {
  const startedAt = performance.now();
  const effective =
    options.skipLeadingMoodTag !== false ? stripLeadingMoodTagTokens(logprobs) : logprobs;
  if (effective.length === 0) {
    return {
      tokenCount: 0,
      meanMargin: 1,
      p10Margin: 1,
      minMargin: 1,
      meanNegLogprob: 0,
      p90NegLogprob: 0,
      meanEntropy: 0,
      p90Entropy: 0,
      nonconformityScore: 0,
      latencyMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  const margins: number[] = [];
  const negLogprobs: number[] = [];
  const entropies: number[] = [];
  let sumMargin = 0;
  let sumNll = 0;
  let sumEntropy = 0;
  let minMargin = 1;

  for (const entry of effective) {
    const margin = computeTokenProbabilityMargin(entry);
    const lp =
      typeof entry.logprob === "number" && Number.isFinite(entry.logprob) ? entry.logprob : 0;
    const nll = Math.max(0, Math.min(10, -Math.min(0, lp)));
    const ent = computeTokenShannonEntropy(entry);
    margins.push(margin);
    negLogprobs.push(nll);
    entropies.push(ent);
    sumMargin += margin;
    sumNll += nll;
    sumEntropy += ent;
    if (margin < minMargin) minMargin = margin;
  }

  const n = effective.length;
  const meanMargin = sumMargin / n;
  const meanNegLogprob = sumNll / n;
  const meanEntropy = sumEntropy / n;

  const sortedMargins = [...margins].sort((a, b) => a - b);
  const p10MarginIdx = Math.min(n - 1, Math.floor(n * 0.1));
  const p10Margin = sortedMargins[p10MarginIdx] ?? minMargin;

  const sortedNll = [...negLogprobs].sort((a, b) => a - b);
  const p90NllIdx = Math.min(n - 1, Math.floor(n * 0.9));
  const p90NegLogprob = sortedNll[p90NllIdx] ?? meanNegLogprob;

  const sortedEnt = [...entropies].sort((a, b) => a - b);
  const p90EntIdx = Math.min(n - 1, Math.floor(n * 0.9));
  const p90Entropy = sortedEnt[p90EntIdx] ?? meanEntropy;

  // Monotonic [0, 1] nonconformity score: blends top1-vs-top2 margin deficit with surprisal/entropy.
  const marginDeficitMean = 1 - meanMargin;
  const marginDeficitP10 = 1 - p10Margin;
  const surprisalRisk = 1 - Math.exp(-(meanNegLogprob * 0.55 + meanEntropy * 0.25 + p90NegLogprob * 0.1));
  const rawScore = 0.42 * marginDeficitMean + 0.28 * marginDeficitP10 + 0.3 * surprisalRisk;
  const nonconformityScore = Number(Math.max(0, Math.min(1, rawScore)).toFixed(4));

  return {
    tokenCount: n,
    meanMargin: Number(meanMargin.toFixed(4)),
    p10Margin: Number(p10Margin.toFixed(4)),
    minMargin: Number(minMargin.toFixed(4)),
    meanNegLogprob: Number(meanNegLogprob.toFixed(4)),
    p90NegLogprob: Number(p90NegLogprob.toFixed(4)),
    meanEntropy: Number(meanEntropy.toFixed(4)),
    p90Entropy: Number(p90Entropy.toFixed(4)),
    nonconformityScore,
    latencyMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

/**
 * Calibrates a single-pass split-conformal risk-control profile (`alpha = 0.05` default) over a
 * held-out factual + tool-truth calibration split while strictly enforcing the Phase v7.3 hard
 * **Abstention Inflation Ceiling** (`<= 3%` false-abstention increase on known facts).
 */
export function calibrateSinglePassConformalRiskControl(
  samples: readonly SinglePassCalibrationSample[],
  options: {
    modelTier?: ConformalModelTier;
    alpha?: number;
    maxAbstentionInflationRate?: number;
    baselineFalseAbstentionRate?: number;
    now?: () => Date;
  } = {},
): SinglePassConformalProfile {
  const modelTier = options.modelTier ?? samples[0]?.modelTier ?? "default";
  const finiteAlpha =
    typeof options.alpha === "number" && Number.isFinite(options.alpha)
      ? options.alpha
      : DEFAULT_V73_CONFORMAL_ALPHA;
  const alpha = Math.max(0.01, Math.min(0.25, finiteAlpha));
  const finiteMaxInflation =
    typeof options.maxAbstentionInflationRate === "number" &&
    Number.isFinite(options.maxAbstentionInflationRate)
      ? options.maxAbstentionInflationRate
      : MAX_ABSTENTION_INFLATION_RATE;
  const maxInflation = Math.max(0.005, Math.min(0.1, finiteMaxInflation));
  const nowIso = (options.now ?? (() => new Date()))().toISOString();

  const scored: {
    id: string;
    split: "factual" | "tool_truth";
    score: number;
    isError: boolean;
    baselineAbstained: boolean;
  }[] = [];

  for (const s of samples) {
    if (options.modelTier !== undefined && s.modelTier !== options.modelTier) continue;
    let score: number | null = null;
    if (typeof s.nonconformityScore === "number" && Number.isFinite(s.nonconformityScore)) {
      score = Math.max(0, Math.min(1, s.nonconformityScore));
    } else if (Array.isArray(s.logprobs) && s.logprobs.length > 0) {
      score = computeSinglePassLogprobMarginScore(s.logprobs).nonconformityScore;
    }
    if (score === null) continue;
    scored.push({
      id: s.id,
      split: s.split,
      score,
      isError: s.isError === true,
      baselineAbstained: s.baselineAbstained === true,
    });
  }

  const factualCount = scored.filter((s) => s.split === "factual").length;
  const toolTruthCount = scored.filter((s) => s.split === "tool_truth").length;
  const correctItems = scored.filter((s) => !s.isError);
  const errorItems = scored.filter((s) => s.isError);

  const baselineFalseAbstentionRate =
    typeof options.baselineFalseAbstentionRate === "number" &&
    Number.isFinite(options.baselineFalseAbstentionRate)
      ? Math.max(0, Math.min(1, options.baselineFalseAbstentionRate))
      : correctItems.length > 0
        ? correctItems.filter((s) => s.baselineAbstained).length / correctItems.length
        : 0;

  if (scored.length < DEFAULT_MIN_CALIBRATION_SAMPLES) {
    const fallbackTau = Number(Math.max(0.55, Math.min(0.85, 0.72 - alpha * 0.4)).toFixed(4));
    return {
      schemaVersion: 1,
      modelTier,
      alpha,
      threshold: fallbackTau,
      sampleCount: scored.length,
      correctSampleCount: correctItems.length,
      errorSampleCount: errorItems.length,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0,
      calibratedAt: nowIso,
      calibrationMode: "single_pass_logprob_margin",
      factualSampleCount: factualCount,
      toolTruthSampleCount: toolTruthCount,
      baselineFalseAbstentionRate: Number(baselineFalseAbstentionRate.toFixed(4)),
      calibratedFalseAbstentionRate: Number(baselineFalseAbstentionRate.toFixed(4)),
      abstentionInflationDelta: 0,
      maxAbstentionInflationRate: Number(maxInflation.toFixed(4)),
      inflationCeilingEnforced: false,
      inflationCeilingPassed: true,
      empiricalKnownFactAnswerRate: Number((1 - baselineFalseAbstentionRate).toFixed(4)),
    };
  }

  // Step 1: Split-conformal risk-control threshold targeting (admittedErrors + 1)/(totalN + 1) <= alpha
  const baseProfile = calibrateConformalThreshold(
    scored.map((s) => ({
      id: s.id,
      modelTier,
      uncertaintyScore: s.score,
      isError: s.isError,
    })),
    { modelTier, alpha, now: options.now },
  );

  let selectedTau = baseProfile.threshold;
  let inflationCeilingEnforced = false;

  // Step 2: Enforce hard Abstention Inflation Ceiling (<= maxInflation increase on known facts).
  if (correctItems.length > 0) {
    const maxAllowedFalseAbstention = Math.min(1, baselineFalseAbstentionRate + maxInflation);
    const computeFalseAbstention = (tau: number): number => {
      let falseAbstains = 0;
      for (const item of correctItems) {
        if (item.score > tau) falseAbstains += 1;
      }
      return falseAbstains / correctItems.length;
    };

    if (computeFalseAbstention(selectedTau) > maxAllowedFalseAbstention + 1e-12) {
      const sortedCorrect = correctItems.map((s) => s.score).sort((a, b) => a - b);
      const maxFalseAbstainCount = Math.floor(maxAllowedFalseAbstention * sortedCorrect.length + 1e-9);
      const mustAdmitCount = Math.max(0, sortedCorrect.length - maxFalseAbstainCount);
      const guardTau =
        mustAdmitCount === 0
          ? 0.05
          : (sortedCorrect[Math.min(sortedCorrect.length - 1, mustAdmitCount - 1)] ?? 0.95);
      selectedTau = Math.max(selectedTau, Math.min(0.98, guardTau));
      inflationCeilingEnforced = true;
    }
  }

  let admittedTotal = 0;
  let admittedErrors = 0;
  let falseAbstainedCorrect = 0;
  for (const item of scored) {
    if (item.score <= selectedTau) {
      admittedTotal += 1;
      if (item.isError) admittedErrors += 1;
    } else if (!item.isError) {
      falseAbstainedCorrect += 1;
    }
  }

  const calibratedFalseAbstentionRate =
    correctItems.length > 0 ? falseAbstainedCorrect / correctItems.length : 0;
  const abstentionInflationDelta = Math.max(
    0,
    calibratedFalseAbstentionRate - baselineFalseAbstentionRate,
  );
  const inflationCeilingPassed = abstentionInflationDelta <= maxInflation + 1e-9;

  return {
    schemaVersion: 1,
    modelTier,
    alpha,
    threshold: Number(Math.max(0.05, Math.min(0.98, selectedTau)).toFixed(4)),
    sampleCount: scored.length,
    correctSampleCount: correctItems.length,
    errorSampleCount: errorItems.length,
    empiricalErrorRateOnAdmitted:
      admittedTotal > 0 ? Number((admittedErrors / admittedTotal).toFixed(4)) : 0,
    empiricalAbstentionRate: Number(((scored.length - admittedTotal) / scored.length).toFixed(4)),
    calibratedAt: nowIso,
    calibrationMode: "single_pass_logprob_margin",
    factualSampleCount: factualCount,
    toolTruthSampleCount: toolTruthCount,
    baselineFalseAbstentionRate: Number(baselineFalseAbstentionRate.toFixed(4)),
    calibratedFalseAbstentionRate: Number(calibratedFalseAbstentionRate.toFixed(4)),
    abstentionInflationDelta: Number(abstentionInflationDelta.toFixed(4)),
    maxAbstentionInflationRate: Number(maxInflation.toFixed(4)),
    inflationCeilingEnforced,
    inflationCeilingPassed,
    empiricalKnownFactAnswerRate: Number((1 - calibratedFalseAbstentionRate).toFixed(4)),
  };
}

/**
 * Evaluates single-pass split-conformal abstention over primary generation token logprobs
 * (0 extra LLM calls, < 0.5 ms CPU — safe on live voice turns).
 */
export function evaluateSinglePassConformalAbstention(input: {
  replyText: string;
  tokenLogprobs: readonly TokenLogprobEntry[];
  profile: ConformalCalibrationProfile;
  strictVerifiedMode?: boolean;
  hedgeInStandardMode?: boolean;
  abstentionInflationCeiling?: number;
}): SinglePassAbstentionDecision {
  const strict = input.strictVerifiedMode === true;
  const finiteCeiling =
    typeof input.abstentionInflationCeiling === "number" &&
    Number.isFinite(input.abstentionInflationCeiling)
      ? input.abstentionInflationCeiling
      : MAX_ABSTENTION_INFLATION_RATE;
  const ceiling = Math.max(0.005, Math.min(0.1, finiteCeiling));
  const safeAlpha =
    typeof input.profile.alpha === "number" && Number.isFinite(input.profile.alpha)
      ? Math.max(0.01, Math.min(0.25, input.profile.alpha))
      : DEFAULT_V73_CONFORMAL_ALPHA;
  const safeThreshold =
    typeof input.profile.threshold === "number" && Number.isFinite(input.profile.threshold)
      ? Math.max(0.05, Math.min(0.98, input.profile.threshold))
      : Number(Math.max(0.55, Math.min(0.85, 0.72 - safeAlpha * 0.4)).toFixed(4));
  const marginReport = computeSinglePassLogprobMarginScore(input.tokenLogprobs);
  const score = marginReport.nonconformityScore;

  if (marginReport.tokenCount === 0) {
    return {
      singlePass: true,
      zeroMultiSampleLatency: true,
      marginReport,
      abstentionInflationCeiling: ceiling,
      action: "admit",
      shouldAbstain: false,
      strictVerifiedMode: strict,
      combinedUncertainty: 0,
      threshold: safeThreshold,
      alpha: safeAlpha,
      modelTier: input.profile.modelTier,
      sourceSignals: [],
      marker: null,
      reason: "No single-pass token logprobs present; admitting reply.",
    };
  }

  if (score <= safeThreshold) {
    return {
      singlePass: true,
      zeroMultiSampleLatency: true,
      marginReport,
      abstentionInflationCeiling: ceiling,
      action: "admit",
      shouldAbstain: false,
      strictVerifiedMode: strict,
      combinedUncertainty: score,
      threshold: safeThreshold,
      alpha: safeAlpha,
      modelTier: input.profile.modelTier,
      sourceSignals: ["single_pass_logprob_margin"],
      marker: null,
      reason: `Single-pass logprob-margin nonconformity ${score.toFixed(3)} <= calibrated tau_hat ${safeThreshold.toFixed(3)} (alpha=${safeAlpha}, meanMargin=${marginReport.meanMargin.toFixed(3)}).`,
    };
  }

  if (strict) {
    return {
      singlePass: true,
      zeroMultiSampleLatency: true,
      marginReport,
      abstentionInflationCeiling: ceiling,
      action: "abstain",
      shouldAbstain: true,
      strictVerifiedMode: true,
      combinedUncertainty: score,
      threshold: safeThreshold,
      alpha: safeAlpha,
      modelTier: input.profile.modelTier,
      sourceSignals: ["single_pass_logprob_margin"],
      marker: CONFIDENCE_ABSTAIN_MARKER,
      guardedReply:
        `${CONFIDENCE_ABSTAIN_MARKER} I am not sure enough to state that as verified fact ` +
        `(single-pass uncertainty ${score.toFixed(2)} exceeded calibrated threshold ${safeThreshold.toFixed(2)}, alpha=${safeAlpha}). ` +
        "Let me check a primary source or tool directly before confirming.",
      reason: `Single-pass split-conformal abstention triggered: score ${score.toFixed(3)} > tau_hat ${safeThreshold.toFixed(3)} (alpha=${safeAlpha}, ceiling<=${(ceiling * 100).toFixed(1)}%).`,
    };
  }

  if (input.hedgeInStandardMode === true) {
    return {
      singlePass: true,
      zeroMultiSampleLatency: true,
      marginReport,
      abstentionInflationCeiling: ceiling,
      action: "hedge",
      shouldAbstain: false,
      strictVerifiedMode: false,
      combinedUncertainty: score,
      threshold: safeThreshold,
      alpha: safeAlpha,
      modelTier: input.profile.modelTier,
      sourceSignals: ["single_pass_logprob_margin"],
      marker: CONFIDENCE_ABSTAIN_MARKER,
      guardedReply: `${withoutSecrets(input.replyText).trim()}\n\n(Note: confidence on part of this answer was low — please verify or ask me to check a source directly.)`,
      reason: `Single-pass standard mode hedged uncertain reply: score ${score.toFixed(3)} > tau_hat ${safeThreshold.toFixed(3)}.`,
    };
  }

  return {
    singlePass: true,
    zeroMultiSampleLatency: true,
    marginReport,
    abstentionInflationCeiling: ceiling,
    action: "admit",
    shouldAbstain: false,
    strictVerifiedMode: false,
    combinedUncertainty: score,
    threshold: safeThreshold,
    alpha: safeAlpha,
    modelTier: input.profile.modelTier,
    sourceSignals: ["single_pass_logprob_margin"],
    marker: null,
    reason: `Single-pass nonconformity ${score.toFixed(3)} noted in non-strict mode (voice-safe admit; inflation ceiling <= ${(ceiling * 100).toFixed(1)}%).`,
  };
}

export interface PersistedConformalCatalog {
  schemaVersion: 1;
  updatedAt: string;
  profiles: Record<string, ConformalCalibrationProfile>;
}

/** Durable store for per-model-tier conformal calibration profiles (persisted via `writeFileDurably`). */
export class ConformalCalibrationStore {
  private readonly filePath: string | null;
  private readonly profiles = new Map<ConformalModelTier, ConformalCalibrationProfile>();
  private readonly now: () => Date;
  private lastLoadedMtimeMs: number | null = null;

  constructor(options: { filePath?: string | null; now?: () => Date } = {}) {
    this.filePath = options.filePath ?? null;
    this.now = options.now ?? (() => new Date());
  }

  getFilePath(): string | null {
    return this.filePath;
  }

  async load(): Promise<void> {
    if (!this.filePath) return;
    try {
      const info = await stat(this.filePath);
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedConformalCatalog>;
      if (parsed && parsed.schemaVersion === 1 && parsed.profiles && typeof parsed.profiles === "object") {
        this.profiles.clear();
        for (const [tier, prof] of Object.entries(parsed.profiles)) {
          if (
            prof &&
            typeof prof.threshold === "number" &&
            Number.isFinite(prof.threshold) &&
            typeof prof.alpha === "number"
          ) {
            this.profiles.set(tier as ConformalModelTier, prof);
          }
        }
        this.lastLoadedMtimeMs = info.mtimeMs;
      }
    } catch {
      // Missing or unreadable file starts with conservative defaults
    }
  }

  /** Reloads profiles from disk when the calibration file was created or updated out-of-band. */
  async reloadIfChanged(): Promise<boolean> {
    if (!this.filePath) return false;
    try {
      const info = await stat(this.filePath);
      if (this.lastLoadedMtimeMs !== null && info.mtimeMs === this.lastLoadedMtimeMs) {
        return false;
      }
      await this.load();
      return true;
    } catch {
      return false;
    }
  }

  setProfile(profile: ConformalCalibrationProfile): void {
    this.profiles.set(profile.modelTier, profile);
  }

  getProfile(modelTier: ConformalModelTier = "default"): ConformalCalibrationProfile {
    return (
      this.profiles.get(modelTier) ??
      this.profiles.get("default") ??
      calibrateConformalThreshold([], { modelTier, alpha: DEFAULT_CONFORMAL_ALPHA, now: this.now })
    );
  }

  listProfiles(): ConformalCalibrationProfile[] {
    return [...this.profiles.values()];
  }

  async save(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload: PersistedConformalCatalog = {
      schemaVersion: 1,
      updatedAt: this.now().toISOString(),
      profiles: Object.fromEntries(this.profiles.entries()),
    };
    await writeFileDurably(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }
}
