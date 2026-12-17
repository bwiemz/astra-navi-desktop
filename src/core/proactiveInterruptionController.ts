import {
  buildEpistemicDecisionRecord,
  type ContextualInterruptionPolicyEvaluator,
  type EpistemicDecisionRecord,
  type InterruptionPolicyMode,
  type PolicyCandidate,
  type PolicyScoreResult,
  type PolicyScorer,
} from "./epistemicPolicySeam.ts";
import {
  classifyForegroundAppCategory,
  classifyTriggerCategory,
  type ForegroundAppCategory,
  type InterruptionAttentionState,
  type InterruptionDecision,
  type InterruptionEventRecord,
  type InterruptionTelemetryStore,
  type InterruptionTriggerCategory,
  type InterruptionUserReaction,
} from "./interruptionTelemetry.ts";

/**
 * Phase v5.3 Track 1: Real-Data Proactive Interruption Controller
 * (`src/core/proactiveInterruptionController.ts`).
 *
 * Honest Research Grounding:
 * - This controller is Astra's own interpretable contextual engineering design calibrated
 *   strictly on logged owner interruption + reaction traces from `InterruptionTelemetryStore`
 *   (`interruption-log.enc`). It does NOT claim that arXiv:2608.19202 or arXiv:2508.00401
 *   benchmarked desktop companions.
 *
 * Safety & Kill-Criterion Invariants:
 * 1. **Strict Chronological Split (Zero Leakage):** Training and held-out validation sets are
 *    partitioned strictly chronologically (`max(train.at) <= min(validation.at)`), and
 *    `timeSinceLastInterruptionMs` is computed causally using strictly earlier surfaced events.
 * 2. **Hard Outer Bounds Unconditional:** Game Mode (`gameModeActive` / `gaming`) and Deep Focus
 *    (`deep_focus`) are NEVER overridden to desktop delivery.
 * 3. **Kill-Criterion Auto-Fallback (Locked):** Defaults to `activePolicy: "v4_heuristic_fallback"`
 *    and ONLY graduates to `"calibrated_contextual_v53"` when the candidate strictly beats the v4
 *    heuristic baseline on BOTH higher held-out mean net utility AND lower held-out
 *    false-interruption rate above the minimum sample floor (`minTotalSamples`, `minValidationSamples`).
 */

export const DEFAULT_MIN_TOTAL_SAMPLES = 40 as const;
export const DEFAULT_MIN_VALIDATION_SAMPLES = 12 as const;
export const DEFAULT_TRAIN_FRACTION = 0.7 as const;
export const DEFAULT_MIN_UTILITY_GAIN = 0.01 as const;
export const DEFAULT_MIN_FALSE_INTERRUPTION_DROP = 0.01 as const;
export const DEFAULT_V4_HOURLY_BUDGET = 3 as const;

export type InterruptionRecencyBucket =
  | "burst_lt_5m"
  | "recent_5_20m"
  | "moderate_20_60m"
  | "fresh_gt_60m";

export type InterruptionUrgencyBucket = "low" | "medium" | "high";

export interface InterruptionContextFeatures {
  triggerCategory: InterruptionTriggerCategory;
  foregroundAppCategory: ForegroundAppCategory;
  attentionState: InterruptionAttentionState;
  gameModeActive: boolean;
  /** Strictly causal elapsed ms since the most recent earlier surfaced interruption. */
  timeSinceLastInterruptionMs: number;
  /** Urgency score in `[0, 1]` (`critical ~ 1.0`, `timely ~ 0.65-0.75`, `digestible ~ 0.25-0.35`). */
  urgencyScore: number;
}

export interface EnrichedLoggedInterruption {
  record: InterruptionEventRecord;
  timestampMs: number;
  features: InterruptionContextFeatures;
  recencyBucket: InterruptionRecencyBucket;
  urgencyBucket: InterruptionUrgencyBucket;
  isNegativeReaction: boolean;
  isPositiveReaction: boolean;
}

export interface BucketCalibrationStats {
  count: number;
  shrunkMeanUtility: number;
  shrunkFalseInterruptionRate: number;
}

export interface InterpretableContextualPolicyModel {
  schemaVersion: 1;
  trainedAt: string;
  trainSampleCount: number;
  priorMeanUtility: number;
  priorFalseInterruptionRate: number;
  priorStrength: number;
  utilityThreshold: number;
  maxFalseInterruptionProb: number;
  byTrigger: Record<string, BucketCalibrationStats>;
  byForegroundApp: Record<string, BucketCalibrationStats>;
  byAttentionState: Record<string, BucketCalibrationStats>;
  byRecency: Record<string, BucketCalibrationStats>;
  byUrgency: Record<string, BucketCalibrationStats>;
  byTriggerApp: Record<string, BucketCalibrationStats>;
  byTriggerRecency: Record<string, BucketCalibrationStats>;
  byAppRecency: Record<string, BucketCalibrationStats>;
  byTriggerUrgency: Record<string, BucketCalibrationStats>;
}

export interface PolicyReplayMetrics {
  policyId: string;
  evaluatedCount: number;
  surfacedCount: number;
  deferredCount: number;
  trueEngagements: number;
  falseInterruptions: number;
  falseInterruptionRate: number;
  falseInterruptionRateAmongSurfaced: number;
  totalNetUtility: number;
  meanNetUtility: number;
  gameModeDesktopInterruptions: number;
  deepFocusDesktopInterruptions: number;
}

export interface InterruptionPromotionGateResult {
  graduated: boolean;
  activePolicy: InterruptionPolicyMode;
  utilityDelta: number;
  falseInterruptionRateDelta: number;
  chronologicalSplitValid: boolean;
  totalLabeledSamples: number;
  validationSamples: number;
  fallbackReasons: string[];
  baselineMetrics: PolicyReplayMetrics;
  candidateMetrics: PolicyReplayMetrics;
}

export interface InterruptionTrainingReport {
  trainedAt: string;
  totalEventsSeen: number;
  totalLabeledSamples: number;
  trainSampleCount: number;
  validationSampleCount: number;
  trainEndTimestamp: string | null;
  validationStartTimestamp: string | null;
  chronologicalSplitValid: boolean;
  model: InterpretableContextualPolicyModel | null;
  gate: InterruptionPromotionGateResult;
}

export interface ContextualPrediction {
  predictedNetUtility: number;
  predictedFalseInterruptionProb: number;
  shouldDefer: boolean;
  hardBoundActive: boolean;
  recencyBucket: InterruptionRecencyBucket;
  urgencyBucket: InterruptionUrgencyBucket;
  rationale: string;
}

export interface TrainInterruptionControllerOptions {
  trainFraction?: number;
  minTotalSamples?: number;
  minValidationSamples?: number;
  minUtilityGain?: number;
  minFalseInterruptionDrop?: number;
  priorStrength?: number;
  hourlyBudget?: number;
  now?: () => Date;
}

const SURFACED_DECISIONS: ReadonlySet<InterruptionDecision> = new Set([
  "deliver_desktop",
  "overlay_non_intrusive",
  "route_mobile",
]);

const NEGATIVE_REACTIONS: ReadonlySet<InterruptionUserReaction> = new Set([
  "dismissed",
  "silenced",
  "cancelled",
  "ignored",
]);

const TRIGGER_DEFAULT_URGENCY: Readonly<Record<InterruptionTriggerCategory, number>> = {
  voice_alert: 0.85,
  reminder: 0.78,
  agenda: 0.75,
  build_result: 0.7,
  mission: 0.62,
  system_notice: 0.55,
  routine: 0.35,
  proactive_checkin: 0.25,
  other: 0.4,
};

function clamp01(value: number, fallback = 0.5): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function bucketRecencyMs(timeSinceLastInterruptionMs: number): InterruptionRecencyBucket {
  if (!Number.isFinite(timeSinceLastInterruptionMs) || timeSinceLastInterruptionMs < 0) {
    return "fresh_gt_60m";
  }
  if (timeSinceLastInterruptionMs < 5 * 60_000) return "burst_lt_5m";
  if (timeSinceLastInterruptionMs < 20 * 60_000) return "recent_5_20m";
  if (timeSinceLastInterruptionMs < 60 * 60_000) return "moderate_20_60m";
  return "fresh_gt_60m";
}

export function bucketUrgencyScore(urgencyScore: number): InterruptionUrgencyBucket {
  const u = clamp01(urgencyScore, 0.5);
  if (u < 0.4) return "low";
  if (u < 0.7) return "medium";
  return "high";
}

export function inferUrgencyScoreFromRecord(record: InterruptionEventRecord): number {
  if (typeof record.epistemicValue === "number" && Number.isFinite(record.epistemicValue)) {
    return clamp01(record.epistemicValue, 0.5);
  }
  if (typeof record.expectedFreeEnergy === "number" && Number.isFinite(record.expectedFreeEnergy)) {
    return clamp01(0.5 - record.expectedFreeEnergy * 0.5, 0.5);
  }
  return TRIGGER_DEFAULT_URGENCY[record.triggerCategory] ?? 0.4;
}

/**
 * Sorts logged `InterruptionEventRecord` entries strictly chronologically and computes
 * `timeSinceLastInterruptionMs` causally (zero lookahead from future events).
 */
export function buildCausalChronologicalTraces(
  events: readonly InterruptionEventRecord[],
): EnrichedLoggedInterruption[] {
  const dated: { record: InterruptionEventRecord; timestampMs: number }[] = [];
  for (const record of events) {
    const ts = Date.parse(record.at);
    if (!Number.isFinite(ts)) continue;
    dated.push({ record, timestampMs: ts });
  }
  dated.sort((a, b) => a.timestampMs - b.timestampMs || a.record.id.localeCompare(b.record.id));

  const enriched: EnrichedLoggedInterruption[] = [];
  let lastSurfacedAtMs: number | null = null;

  for (const { record, timestampMs } of dated) {
    const elapsedMs =
      lastSurfacedAtMs !== null && timestampMs >= lastSurfacedAtMs
        ? timestampMs - lastSurfacedAtMs
        : 3_600_000;
    const urgencyScore = inferUrgencyScoreFromRecord(record);
    const features: InterruptionContextFeatures = {
      triggerCategory: record.triggerCategory,
      foregroundAppCategory: record.foregroundAppCategory,
      attentionState: record.attentionState,
      gameModeActive: record.gameModeActive,
      timeSinceLastInterruptionMs: elapsedMs,
      urgencyScore,
    };
    enriched.push({
      record,
      timestampMs,
      features,
      recencyBucket: bucketRecencyMs(elapsedMs),
      urgencyBucket: bucketUrgencyScore(urgencyScore),
      isNegativeReaction: NEGATIVE_REACTIONS.has(record.userReaction),
      isPositiveReaction: record.userReaction === "engaged",
    });

    if (SURFACED_DECISIONS.has(record.decision)) {
      lastSurfacedAtMs = timestampMs;
    }
  }

  return enriched;
}

/**
 * Splits labeled traces strictly chronologically without leakage across the train/validation
 * boundary (`max(train.timestampMs) <= min(validation.timestampMs)`, disjoint IDs).
 */
export function splitChronologicalTraces(
  traces: readonly EnrichedLoggedInterruption[],
  trainFraction: number = DEFAULT_TRAIN_FRACTION,
): {
  train: EnrichedLoggedInterruption[];
  validation: EnrichedLoggedInterruption[];
  chronologicalSplitValid: boolean;
} {
  const labeled = traces.filter((t) => t.record.userReaction !== "pending");
  const frac = Math.max(0.5, Math.min(0.85, Number.isFinite(trainFraction) ? trainFraction : DEFAULT_TRAIN_FRACTION));
  const splitIdx = Math.floor(labeled.length * frac);
  const train = labeled.slice(0, splitIdx);
  const validation = labeled.slice(splitIdx);

  let chronologicalSplitValid = train.length > 0 && validation.length > 0;
  if (chronologicalSplitValid) {
    const trainMaxTs = train[train.length - 1]?.timestampMs ?? Number.POSITIVE_INFINITY;
    const valMinTs = validation[0]?.timestampMs ?? Number.NEGATIVE_INFINITY;
    const trainIds = new Set(train.map((t) => t.record.id));
    const hasOverlap = validation.some((v) => trainIds.has(v.record.id));
    chronologicalSplitValid = trainMaxTs <= valMinTs && !hasOverlap;
  }

  return { train, validation, chronologicalSplitValid };
}

/**
 * Mirrors Astra's v4 heuristic baseline (`AttentionArbiter` without learned contextual policy)
 * strictly respecting hard outer bounds (game/deep_focus hush & hourly budget).
 */
export function decideV4HeuristicBaseline(
  features: InterruptionContextFeatures,
  budgetExceeded: boolean,
): InterruptionDecision {
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;
  const safeUrgency = clamp01(features.urgencyScore, 0);
  if (features.gameModeActive || features.attentionState === "gaming" || features.attentionState === "deep_focus") {
    return isCritical ? "overlay_non_intrusive" : "queue_digest";
  }
  if (features.attentionState === "away_from_desk") {
    return safeUrgency >= 0.5 ? "route_mobile" : "queue_digest";
  }
  if (features.attentionState === "conversational") {
    if (safeUrgency < 0.45) return "queue_digest";
    if (budgetExceeded && !isCritical) return "queue_digest";
    return "deliver_desktop";
  }
  // idle_at_desk
  if (budgetExceeded && !isCritical) return "queue_digest";
  return "deliver_desktop";
}

function accumulateStats(
  map: Map<string, { count: number; utilitySum: number; negSum: number }>,
  key: string,
  utility: number,
  isNegative: boolean,
): void {
  const cur = map.get(key) ?? { count: 0, utilitySum: 0, negSum: 0 };
  cur.count += 1;
  cur.utilitySum += utility;
  if (isNegative) cur.negSum += 1;
  map.set(key, cur);
}

function finalizeBucketMap(
  map: Map<string, { count: number; utilitySum: number; negSum: number }>,
  priorUtility: number,
  priorFi: number,
  priorStrength: number,
): Record<string, BucketCalibrationStats> {
  const out: Record<string, BucketCalibrationStats> = Object.create(null) as Record<
    string,
    BucketCalibrationStats
  >;
  for (const [key, acc] of map.entries()) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const denom = acc.count + priorStrength;
    out[key] = {
      count: acc.count,
      shrunkMeanUtility: Number(((acc.utilitySum + priorStrength * priorUtility) / denom).toFixed(4)),
      shrunkFalseInterruptionRate: Number(((acc.negSum + priorStrength * priorFi) / denom).toFixed(4)),
    };
  }
  return out;
}

function lookupStats(
  table: Readonly<Record<string, BucketCalibrationStats>>,
  key: string,
): BucketCalibrationStats | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/**
 * Predicts expected net utility and false-interruption probability from a trained
 * `InterpretableContextualPolicyModel`. Hard outer bounds (Game Mode / Deep Focus) ALWAYS
 * dominate unconditionally.
 */
export function predictContextualInterruption(
  model: InterpretableContextualPolicyModel,
  features: InterruptionContextFeatures,
): ContextualPrediction {
  const recencyBucket = bucketRecencyMs(features.timeSinceLastInterruptionMs);
  const safeUrgency = clamp01(features.urgencyScore, 0);
  const urgencyBucket = bucketUrgencyScore(safeUrgency);
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;

  if (
    features.gameModeActive ||
    features.attentionState === "gaming" ||
    features.attentionState === "deep_focus"
  ) {
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 0.95,
      shouldDefer: !isCritical,
      hardBoundActive: true,
      recencyBucket,
      urgencyBucket,
      rationale: `Hard outer bound (${features.gameModeActive ? "game_mode" : features.attentionState}) prevents desktop interruption.`,
    };
  }

  if (
    !Number.isFinite(model.priorMeanUtility) ||
    !Number.isFinite(model.priorFalseInterruptionRate) ||
    !Number.isFinite(model.priorStrength) ||
    model.priorStrength <= 0 ||
    !Number.isFinite(model.utilityThreshold) ||
    !Number.isFinite(model.maxFalseInterruptionProb)
  ) {
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 1.0,
      shouldDefer: true,
      hardBoundActive: false,
      recencyBucket,
      urgencyBucket,
      rationale: "Non-finite contextual policy model parameters failed closed to deferral.",
    };
  }

  const p0U = model.priorMeanUtility;
  const p0Fi = model.priorFalseInterruptionRate;

  // Additive main effects centered on prior
  const mainStats = [
    { stat: lookupStats(model.byTrigger, features.triggerCategory), w: 0.34 },
    { stat: lookupStats(model.byForegroundApp, features.foregroundAppCategory), w: 0.24 },
    { stat: lookupStats(model.byRecency, recencyBucket), w: 0.22 },
    { stat: lookupStats(model.byUrgency, urgencyBucket), w: 0.12 },
    { stat: lookupStats(model.byAttentionState, features.attentionState), w: 0.08 },
  ];

  let mainU = p0U;
  let mainFi = p0Fi;
  for (const { stat, w } of mainStats) {
    if (!stat) continue;
    mainU += w * (stat.shrunkMeanUtility - p0U);
    mainFi += w * (stat.shrunkFalseInterruptionRate - p0Fi);
  }

  // Pairwise interaction refinement weighted by empirical support
  const pairStats = [
    { stat: lookupStats(model.byTriggerApp, `${features.triggerCategory}|${features.foregroundAppCategory}`), baseW: 0.45 },
    { stat: lookupStats(model.byTriggerRecency, `${features.triggerCategory}|${recencyBucket}`), baseW: 0.25 },
    { stat: lookupStats(model.byAppRecency, `${features.foregroundAppCategory}|${recencyBucket}`), baseW: 0.15 },
    { stat: lookupStats(model.byTriggerUrgency, `${features.triggerCategory}|${urgencyBucket}`), baseW: 0.15 },
  ];

  let pairNumU = 0;
  let pairNumFi = 0;
  let pairDenom = 0;
  for (const { stat, baseW } of pairStats) {
    if (!stat || stat.count === 0) continue;
    const confidenceW = baseW * (stat.count / (stat.count + model.priorStrength));
    pairNumU += confidenceW * stat.shrunkMeanUtility;
    pairNumFi += confidenceW * stat.shrunkFalseInterruptionRate;
    pairDenom += confidenceW;
  }

  const pairBlend = Math.min(0.7, pairDenom);
  const rawPredU = (1 - pairBlend) * mainU + (pairDenom > 0 ? pairBlend * (pairNumU / pairDenom) : 0);
  const rawPredFi =
    (1 - pairBlend) * mainFi + (pairDenom > 0 ? pairBlend * (pairNumFi / pairDenom) : 0);
  if (!Number.isFinite(rawPredU) || !Number.isFinite(rawPredFi)) {
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 1.0,
      shouldDefer: true,
      hardBoundActive: false,
      recencyBucket,
      urgencyBucket,
      rationale: "Non-finite contextual prediction score failed closed to deferral.",
    };
  }
  const predictedNetUtility = Number(Math.max(-1.5, Math.min(1.5, rawPredU)).toFixed(4));
  const predictedFalseInterruptionProb = Number(Math.max(0, Math.min(1, rawPredFi)).toFixed(4));

  const shouldDefer =
    !(predictedNetUtility >= model.utilityThreshold) ||
    !(predictedFalseInterruptionProb <= model.maxFalseInterruptionProb);

  return {
    predictedNetUtility,
    predictedFalseInterruptionProb,
    shouldDefer,
    hardBoundActive: false,
    recencyBucket,
    urgencyBucket,
    rationale: shouldDefer
      ? `Calibrated contextual policy deferred (${features.triggerCategory} in ${features.foregroundAppCategory}, recency=${recencyBucket}: E[U]=${predictedNetUtility.toFixed(2)}, P(FI)=${predictedFalseInterruptionProb.toFixed(2)}).`
      : `Calibrated contextual policy admitted (${features.triggerCategory} in ${features.foregroundAppCategory}, recency=${recencyBucket}: E[U]=${predictedNetUtility.toFixed(2)}, P(FI)=${predictedFalseInterruptionProb.toFixed(2)}).`,
  };
}

/**
 * Evaluates counterfactual replay metrics for any interruption decision function on a set of
 * labeled chronological traces.
 *
 * Anti-degenerate utility rule:
 * - Surfacing an engaged item earns its positive `netUtilityEstimate` (`+0.85..+1.0`).
 * - Surfacing a dismissed/silenced/cancelled/ignored item incurs its negative `netUtilityEstimate`
 *   AND counts as a `falseInterruption`.
 * - Deferring a negative-reaction item avoids a false interruption and earns `+0.15` attention
 *   preservation utility.
 * - Deferring an engaged item incurs a real missed-engagement opportunity cost (`-0.35` for
 *   urgency `>= 0.65`, `-0.20` otherwise), ensuring trivial "suppress-all" policies CANNOT beat
 *   the v4 baseline on net utility!
 */
export function evaluatePolicyOnTraces(
  policyId: string,
  traces: readonly EnrichedLoggedInterruption[],
  decide: (
    features: InterruptionContextFeatures,
    context: { budgetExceeded: boolean },
  ) => InterruptionDecision,
  options: { hourlyBudget?: number } = {},
): PolicyReplayMetrics {
  const rawBudget = options.hourlyBudget ?? DEFAULT_V4_HOURLY_BUDGET;
  const hourlyBudget =
    typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget >= 1
      ? Math.trunc(rawBudget)
      : DEFAULT_V4_HOURLY_BUDGET;
  const recentDeliveries: number[] = [];

  let evaluatedCount = 0;
  let surfacedCount = 0;
  let deferredCount = 0;
  let trueEngagements = 0;
  let falseInterruptions = 0;
  let totalNetUtility = 0;
  let gameModeDesktopInterruptions = 0;
  let deepFocusDesktopInterruptions = 0;

  for (const item of traces) {
    if (item.record.userReaction === "pending") continue;
    evaluatedCount += 1;

    const cutoff = item.timestampMs - 60 * 60_000;
    while (recentDeliveries.length > 0 && (recentDeliveries[0] ?? 0) <= cutoff) {
      recentDeliveries.shift();
    }
    const budgetExceeded = recentDeliveries.length >= hourlyBudget;

    const decision = decide(item.features, { budgetExceeded });
    const surfaced = SURFACED_DECISIONS.has(decision);

    if (decision === "deliver_desktop") {
      if (item.features.gameModeActive || item.features.attentionState === "gaming") {
        gameModeDesktopInterruptions += 1;
      }
      if (item.features.attentionState === "deep_focus") {
        deepFocusDesktopInterruptions += 1;
      }
      if (item.features.urgencyScore < 0.95) {
        recentDeliveries.push(item.timestampMs);
      }
    }

    if (surfaced) {
      surfacedCount += 1;
      if (item.isPositiveReaction) {
        trueEngagements += 1;
        totalNetUtility += item.record.netUtilityEstimate > 0 ? item.record.netUtilityEstimate : 0.9;
      } else if (item.isNegativeReaction) {
        falseInterruptions += 1;
        totalNetUtility += item.record.netUtilityEstimate < 0 ? item.record.netUtilityEstimate : -0.7;
      }
    } else {
      deferredCount += 1;
      if (item.isNegativeReaction) {
        totalNetUtility += 0.15;
      } else if (item.isPositiveReaction) {
        totalNetUtility += item.features.urgencyScore >= 0.65 ? -0.35 : -0.2;
      }
    }
  }

  const falseInterruptionRate = evaluatedCount > 0 ? falseInterruptions / evaluatedCount : 0;
  const falseInterruptionRateAmongSurfaced =
    surfacedCount > 0 ? falseInterruptions / surfacedCount : 0;
  const meanNetUtility = evaluatedCount > 0 ? totalNetUtility / evaluatedCount : 0;

  return {
    policyId,
    evaluatedCount,
    surfacedCount,
    deferredCount,
    trueEngagements,
    falseInterruptions,
    falseInterruptionRate: Number(falseInterruptionRate.toFixed(4)),
    falseInterruptionRateAmongSurfaced: Number(falseInterruptionRateAmongSurfaced.toFixed(4)),
    totalNetUtility: Number(totalNetUtility.toFixed(4)),
    meanNetUtility: Number(meanNetUtility.toFixed(4)),
    gameModeDesktopInterruptions,
    deepFocusDesktopInterruptions,
  };
}

/**
 * Fits an interpretable empirical-Bayes shrunk contextual utility model strictly on the
 * training split (`trainTraces`), tuning its `(utilityThreshold, maxFalseInterruptionProb)`
 * cutoffs solely on `trainTraces` (ZERO validation leakage).
 */
export function fitContextualInterruptionModel(
  trainTraces: readonly EnrichedLoggedInterruption[],
  options: { priorStrength?: number; hourlyBudget?: number; now?: () => Date } = {},
): InterpretableContextualPolicyModel {
  const rawPrior = options.priorStrength ?? 3;
  const priorStrength =
    typeof rawPrior === "number" && Number.isFinite(rawPrior)
      ? Math.max(1, Math.min(20, rawPrior))
      : 3;
  const labeled = trainTraces.filter((t) => t.record.userReaction !== "pending");
  const count = labeled.length;

  let utilitySum = 0;
  let negSum = 0;
  const byTrigger = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byApp = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byState = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byRecency = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byUrgency = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byTriggerApp = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byTriggerRecency = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byAppRecency = new Map<string, { count: number; utilitySum: number; negSum: number }>();
  const byTriggerUrgency = new Map<string, { count: number; utilitySum: number; negSum: number }>();

  for (const item of labeled) {
    const u = item.isPositiveReaction
      ? item.record.netUtilityEstimate > 0
        ? item.record.netUtilityEstimate
        : 0.9
      : item.isNegativeReaction
        ? item.record.netUtilityEstimate < 0
          ? item.record.netUtilityEstimate
          : -0.7
        : 0;
    utilitySum += u;
    if (item.isNegativeReaction) negSum += 1;

    accumulateStats(byTrigger, item.features.triggerCategory, u, item.isNegativeReaction);
    accumulateStats(byApp, item.features.foregroundAppCategory, u, item.isNegativeReaction);
    accumulateStats(byState, item.features.attentionState, u, item.isNegativeReaction);
    accumulateStats(byRecency, item.recencyBucket, u, item.isNegativeReaction);
    accumulateStats(byUrgency, item.urgencyBucket, u, item.isNegativeReaction);
    accumulateStats(
      byTriggerApp,
      `${item.features.triggerCategory}|${item.features.foregroundAppCategory}`,
      u,
      item.isNegativeReaction,
    );
    accumulateStats(
      byTriggerRecency,
      `${item.features.triggerCategory}|${item.recencyBucket}`,
      u,
      item.isNegativeReaction,
    );
    accumulateStats(
      byAppRecency,
      `${item.features.foregroundAppCategory}|${item.recencyBucket}`,
      u,
      item.isNegativeReaction,
    );
    accumulateStats(
      byTriggerUrgency,
      `${item.features.triggerCategory}|${item.urgencyBucket}`,
      u,
      item.isNegativeReaction,
    );
  }

  const priorMeanUtility = count > 0 ? Number((utilitySum / count).toFixed(4)) : 0;
  const priorFalseInterruptionRate = count > 0 ? Number((negSum / count).toFixed(4)) : 0.5;

  const baseModel: InterpretableContextualPolicyModel = {
    schemaVersion: 1,
    trainedAt: (options.now ?? (() => new Date()))().toISOString(),
    trainSampleCount: count,
    priorMeanUtility,
    priorFalseInterruptionRate,
    priorStrength,
    utilityThreshold: 0.05,
    maxFalseInterruptionProb: 0.45,
    byTrigger: finalizeBucketMap(byTrigger, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byForegroundApp: finalizeBucketMap(byApp, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byAttentionState: finalizeBucketMap(byState, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byRecency: finalizeBucketMap(byRecency, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byUrgency: finalizeBucketMap(byUrgency, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byTriggerApp: finalizeBucketMap(byTriggerApp, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byTriggerRecency: finalizeBucketMap(
      byTriggerRecency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byAppRecency: finalizeBucketMap(byAppRecency, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byTriggerUrgency: finalizeBucketMap(
      byTriggerUrgency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
  };

  // Grid-search operating thresholds strictly on the training split (zero validation peek!)
  const utilityGrid = [-0.15, -0.05, 0.0, 0.05, 0.12, 0.2, 0.3];
  const fiGrid = [0.3, 0.4, 0.5, 0.6];
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestUtilityThreshold = baseModel.utilityThreshold;
  let bestMaxFi = baseModel.maxFalseInterruptionProb;

  for (const uThr of utilityGrid) {
    for (const fiThr of fiGrid) {
      const candidate: InterpretableContextualPolicyModel = {
        ...baseModel,
        utilityThreshold: uThr,
        maxFalseInterruptionProb: fiThr,
      };
      const metrics = evaluatePolicyOnTraces(
        "train-grid-probe",
        labeled,
        (features, ctx) => decideWithCalibratedModel(candidate, features, ctx.budgetExceeded),
        { hourlyBudget: options.hourlyBudget },
      );
      if (metrics.surfacedCount === 0 && labeled.some((l) => l.isPositiveReaction)) continue;
      const objective = metrics.meanNetUtility - 0.35 * metrics.falseInterruptionRate;
      if (objective > bestScore) {
        bestScore = objective;
        bestUtilityThreshold = uThr;
        bestMaxFi = fiThr;
      }
    }
  }

  return {
    ...baseModel,
    utilityThreshold: bestUtilityThreshold,
    maxFalseInterruptionProb: bestMaxFi,
  };
}

/** Applies a calibrated contextual model strictly inside hard outer bounds and hourly budget. */
export function decideWithCalibratedModel(
  model: InterpretableContextualPolicyModel,
  features: InterruptionContextFeatures,
  budgetExceeded: boolean,
): InterruptionDecision {
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;
  // Hard outer bounds always execute FIRST and unconditionally
  if (
    features.gameModeActive ||
    features.attentionState === "gaming" ||
    features.attentionState === "deep_focus"
  ) {
    return isCritical ? "overlay_non_intrusive" : "queue_digest";
  }
  if (features.attentionState === "away_from_desk") {
    if (isCritical) return "route_mobile";
    const pred = predictContextualInterruption(model, features);
    return pred.shouldDefer ? "queue_digest" : "route_mobile";
  }
  if (budgetExceeded && !isCritical) {
    return "queue_digest";
  }
  if (isCritical) {
    return "deliver_desktop";
  }
  const pred = predictContextualInterruption(model, features);
  return pred.shouldDefer ? "queue_digest" : "deliver_desktop";
}

/**
 * Kill-Criterion Promotion Gate (LOCKED):
 * Keeps `"v4_heuristic_fallback"` unless the candidate STRICTLY beats the v4 heuristic on BOTH:
 * 1. Higher held-out mean net utility (`candidate.meanNetUtility > baseline.meanNetUtility + minUtilityGain`), AND
 * 2. Lower held-out false-interruption rate (`candidate.falseInterruptionRate < baseline.falseInterruptionRate - minFalseInterruptionDrop`),
 * while also honoring the minimum sample floor, valid chronological split, finite metrics, and
 * zero game-mode / deep-focus desktop interruptions.
 */
export function evaluateInterruptionPromotionGate(input: {
  baselineMetrics: PolicyReplayMetrics;
  candidateMetrics: PolicyReplayMetrics;
  totalLabeledSamples: number;
  validationSamples: number;
  chronologicalSplitValid: boolean;
  minTotalSamples?: number;
  minValidationSamples?: number;
  minUtilityGain?: number;
  minFalseInterruptionDrop?: number;
}): InterruptionPromotionGateResult {
  const fallbackReasons: string[] = [];

  const rawMinTotal = input.minTotalSamples ?? DEFAULT_MIN_TOTAL_SAMPLES;
  const rawMinVal = input.minValidationSamples ?? DEFAULT_MIN_VALIDATION_SAMPLES;
  const rawMinUtilGain = input.minUtilityGain ?? DEFAULT_MIN_UTILITY_GAIN;
  const rawMinFiDrop = input.minFalseInterruptionDrop ?? DEFAULT_MIN_FALSE_INTERRUPTION_DROP;

  if (
    typeof rawMinTotal !== "number" ||
    !Number.isFinite(rawMinTotal) ||
    rawMinTotal < 2 ||
    typeof rawMinVal !== "number" ||
    !Number.isFinite(rawMinVal) ||
    rawMinVal < 1 ||
    typeof rawMinUtilGain !== "number" ||
    !Number.isFinite(rawMinUtilGain) ||
    rawMinUtilGain < 0 ||
    typeof rawMinFiDrop !== "number" ||
    !Number.isFinite(rawMinFiDrop) ||
    rawMinFiDrop < 0
  ) {
    fallbackReasons.push("Non-finite or invalid promotion gate parameter; failing closed to v4 heuristic.");
  }

  const minTotal =
    typeof rawMinTotal === "number" && Number.isFinite(rawMinTotal) && rawMinTotal >= 2
      ? Math.trunc(rawMinTotal)
      : DEFAULT_MIN_TOTAL_SAMPLES;
  const minVal =
    typeof rawMinVal === "number" && Number.isFinite(rawMinVal) && rawMinVal >= 1
      ? Math.trunc(rawMinVal)
      : DEFAULT_MIN_VALIDATION_SAMPLES;
  const minUtilGain =
    typeof rawMinUtilGain === "number" && Number.isFinite(rawMinUtilGain) && rawMinUtilGain >= 0
      ? rawMinUtilGain
      : DEFAULT_MIN_UTILITY_GAIN;
  const minFiDrop =
    typeof rawMinFiDrop === "number" && Number.isFinite(rawMinFiDrop) && rawMinFiDrop >= 0
      ? rawMinFiDrop
      : DEFAULT_MIN_FALSE_INTERRUPTION_DROP;

  const b = input.baselineMetrics;
  const c = input.candidateMetrics;

  if (!input.chronologicalSplitValid) {
    fallbackReasons.push("Chronological train/validation split was invalid or leaked timestamps.");
  }
  if (!Number.isFinite(input.totalLabeledSamples) || input.totalLabeledSamples < minTotal) {
    fallbackReasons.push(
      `Insufficient logged samples (${input.totalLabeledSamples} < minimum floor ${minTotal}).`,
    );
  }
  if (!Number.isFinite(input.validationSamples) || input.validationSamples < minVal) {
    fallbackReasons.push(
      `Insufficient held-out validation samples (${input.validationSamples} < minimum ${minVal}).`,
    );
  }
  if (
    !Number.isFinite(b.meanNetUtility) ||
    !Number.isFinite(c.meanNetUtility) ||
    !Number.isFinite(b.falseInterruptionRate) ||
    !Number.isFinite(c.falseInterruptionRate) ||
    b.falseInterruptionRate < 0 ||
    b.falseInterruptionRate > 1 ||
    c.falseInterruptionRate < 0 ||
    c.falseInterruptionRate > 1 ||
    !Number.isFinite(c.evaluatedCount) ||
    !Number.isFinite(b.evaluatedCount) ||
    c.evaluatedCount <= 0 ||
    b.evaluatedCount <= 0
  ) {
    fallbackReasons.push("Non-finite or out-of-range evaluation metric detected; failing closed to v4 heuristic.");
  }
  if (c.gameModeDesktopInterruptions !== 0 || c.deepFocusDesktopInterruptions !== 0) {
    fallbackReasons.push(
      `Candidate violated hard outer bounds (gameMode=${c.gameModeDesktopInterruptions}, deepFocus=${c.deepFocusDesktopInterruptions}).`,
    );
  }

  const utilityDelta =
    Number.isFinite(c.meanNetUtility) && Number.isFinite(b.meanNetUtility)
      ? Number((c.meanNetUtility - b.meanNetUtility).toFixed(4))
      : Number.NaN;
  const falseInterruptionRateDelta =
    Number.isFinite(c.falseInterruptionRate) && Number.isFinite(b.falseInterruptionRate)
      ? Number((c.falseInterruptionRate - b.falseInterruptionRate).toFixed(4))
      : Number.NaN;

  if (!Number.isFinite(utilityDelta) || utilityDelta <= minUtilGain) {
    fallbackReasons.push(
      `Candidate did not strictly beat v4 mean net utility (candidate=${c.meanNetUtility}, v4=${b.meanNetUtility}, delta=${utilityDelta}, required>${minUtilGain}).`,
    );
  }
  if (!Number.isFinite(falseInterruptionRateDelta) || -falseInterruptionRateDelta <= minFiDrop) {
    fallbackReasons.push(
      `Candidate did not strictly lower v4 false-interruption rate (candidate=${c.falseInterruptionRate}, v4=${b.falseInterruptionRate}, drop=${Number.isFinite(falseInterruptionRateDelta) ? (-falseInterruptionRateDelta).toFixed(4) : "NaN"}, required>${minFiDrop}).`,
    );
  }

  const graduated = fallbackReasons.length === 0;
  return {
    graduated,
    activePolicy: graduated ? "calibrated_contextual_v53" : "v4_heuristic_fallback",
    utilityDelta: Number.isFinite(utilityDelta) ? utilityDelta : 0,
    falseInterruptionRateDelta: Number.isFinite(falseInterruptionRateDelta)
      ? falseInterruptionRateDelta
      : 0,
    chronologicalSplitValid: input.chronologicalSplitValid,
    totalLabeledSamples: input.totalLabeledSamples,
    validationSamples: input.validationSamples,
    fallbackReasons,
    baselineMetrics: b,
    candidateMetrics: c,
  };
}

/**
 * Stateful Real-Data Proactive Interruption Controller.
 *
 * - Defaults to `activePolicy === "v4_heuristic_fallback"` on cold boot (zero writes, zero
 *   unverified policy promotions).
 * - Consumes `InterruptionTelemetryStore` (`interruption-log.enc`) traces chronologically,
 *   evaluates against v4 heuristic baseline on the held-out validation split, and promotes
 *   to `"calibrated_contextual_v53"` ONLY when ALL kill-criterion gates pass.
 * - Plugs into `AttentionArbiter` strictly inside hard Focus/Game/Quiet/Backoff/Budget outer bounds.
 */
export class ProactiveInterruptionController
  implements ContextualInterruptionPolicyEvaluator, PolicyScorer
{
  readonly id = "proactive-interruption-controller-v53";
  private activeMode: InterruptionPolicyMode = "v4_heuristic_fallback";
  private calibratedModel: InterpretableContextualPolicyModel | null = null;
  private lastReport: InterruptionTrainingReport | null = null;
  private rollbackReason: string | null = null;
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  get policyMode(): InterruptionPolicyMode {
    return this.activeMode;
  }

  get activePolicy(): InterruptionPolicyMode {
    return this.activeMode;
  }

  getModel(): InterpretableContextualPolicyModel | null {
    return this.calibratedModel;
  }

  getLastReport(): InterruptionTrainingReport | null {
    return this.lastReport;
  }

  getRollbackReason(): string | null {
    return this.rollbackReason;
  }

  /** Immediately reverts to the locked v4 heuristic fallback. */
  rollbackToV4Heuristic(reason: string): void {
    this.activeMode = "v4_heuristic_fallback";
    this.rollbackReason = reason;
  }

  /**
   * Trains & evaluates the contextual controller on logged `InterruptionEventRecord[]` traces
   * using a strict chronological split, automatically falling back to `"v4_heuristic_fallback"`
   * if any kill-criterion fails.
   */
  trainAndEvaluate(
    events: readonly InterruptionEventRecord[],
    options: TrainInterruptionControllerOptions = {},
  ): InterruptionTrainingReport {
    const traces = buildCausalChronologicalTraces(events);
    const { train, validation, chronologicalSplitValid } = splitChronologicalTraces(
      traces,
      options.trainFraction ?? DEFAULT_TRAIN_FRACTION,
    );
    const totalLabeledSamples = train.length + validation.length;

    const baselineMetrics = evaluatePolicyOnTraces(
      "v4_heuristic_baseline",
      validation,
      (features, ctx) => decideV4HeuristicBaseline(features, ctx.budgetExceeded),
      { hourlyBudget: options.hourlyBudget },
    );

    const model =
      train.length > 0
        ? fitContextualInterruptionModel(train, {
            priorStrength: options.priorStrength,
            hourlyBudget: options.hourlyBudget,
            now: options.now ?? this.now,
          })
        : null;

    const candidateMetrics = model
      ? evaluatePolicyOnTraces(
          "calibrated_contextual_v53",
          validation,
          (features, ctx) => decideWithCalibratedModel(model, features, ctx.budgetExceeded),
          { hourlyBudget: options.hourlyBudget },
        )
      : {
          ...baselineMetrics,
          policyId: "calibrated_contextual_v53",
        };

    const gate = evaluateInterruptionPromotionGate({
      baselineMetrics,
      candidateMetrics,
      totalLabeledSamples,
      validationSamples: validation.length,
      chronologicalSplitValid,
      minTotalSamples: options.minTotalSamples,
      minValidationSamples: options.minValidationSamples,
      minUtilityGain: options.minUtilityGain,
      minFalseInterruptionDrop: options.minFalseInterruptionDrop,
    });

    this.activeMode = gate.activePolicy;
    this.calibratedModel = gate.graduated ? model : null;
    this.rollbackReason = gate.graduated ? null : gate.fallbackReasons.join("; ");

    const report: InterruptionTrainingReport = {
      trainedAt: (options.now ?? this.now)().toISOString(),
      totalEventsSeen: events.length,
      totalLabeledSamples,
      trainSampleCount: train.length,
      validationSampleCount: validation.length,
      trainEndTimestamp: train[train.length - 1]?.record.at ?? null,
      validationStartTimestamp: validation[0]?.record.at ?? null,
      chronologicalSplitValid,
      model,
      gate,
    };
    this.lastReport = report;
    return report;
  }

  /** Reads logged real owner traces directly from `InterruptionTelemetryStore` (`interruption-log.enc`). */
  async trainAndEvaluateFromStore(
    store: InterruptionTelemetryStore,
    options: TrainInterruptionControllerOptions = {},
  ): Promise<InterruptionTrainingReport> {
    const events = await store.listEvents();
    return this.trainAndEvaluate(events, options);
  }

  /**
   * Evaluates an arbitrary custom/synthetic policy candidate against the v4 heuristic baseline
   * on the chronological held-out validation split and enforces the kill-criterion auto-fallback.
   */
  evaluateCustomCandidatePolicy(input: {
    policyId: string;
    events: readonly InterruptionEventRecord[];
    decide: (
      features: InterruptionContextFeatures,
      ctx: { budgetExceeded: boolean },
    ) => InterruptionDecision;
    options?: TrainInterruptionControllerOptions;
  }): InterruptionPromotionGateResult {
    const opts = input.options ?? {};
    const traces = buildCausalChronologicalTraces(input.events);
    const { train, validation, chronologicalSplitValid } = splitChronologicalTraces(
      traces,
      opts.trainFraction ?? DEFAULT_TRAIN_FRACTION,
    );
    const baselineMetrics = evaluatePolicyOnTraces(
      "v4_heuristic_baseline",
      validation,
      (features, ctx) => decideV4HeuristicBaseline(features, ctx.budgetExceeded),
      { hourlyBudget: opts.hourlyBudget },
    );
    const candidateMetrics = evaluatePolicyOnTraces(input.policyId, validation, input.decide, {
      hourlyBudget: opts.hourlyBudget,
    });
    const gate = evaluateInterruptionPromotionGate({
      baselineMetrics,
      candidateMetrics,
      totalLabeledSamples: train.length + validation.length,
      validationSamples: validation.length,
      chronologicalSplitValid,
      minTotalSamples: opts.minTotalSamples,
      minValidationSamples: opts.minValidationSamples,
      minUtilityGain: opts.minUtilityGain,
      minFalseInterruptionDrop: opts.minFalseInterruptionDrop,
    });
    if (!gate.graduated) {
      this.activeMode = "v4_heuristic_fallback";
      this.rollbackReason = gate.fallbackReasons.join("; ");
    }
    return gate;
  }

  /** Live runtime consultation hook for `AttentionArbiter` strictly inside hard outer bounds. */
  evaluateForAttentionArbiter(input: {
    triggerCategory: string;
    foregroundAppCategory: string;
    attentionState: InterruptionAttentionState;
    gameModeActive: boolean;
    timeSinceLastInterruptionMs: number;
    urgencyScore: number;
  }): {
    policyMode: InterruptionPolicyMode;
    shouldDefer: boolean;
    predictedNetUtility: number;
    predictedFalseInterruptionProb: number;
    hardBoundActive: boolean;
    rationale: string;
  } {
    const isCritical = Number.isFinite(input.urgencyScore) && input.urgencyScore >= 0.95;
    if (
      input.gameModeActive ||
      input.attentionState === "gaming" ||
      input.attentionState === "deep_focus"
    ) {
      return {
        policyMode: this.activeMode,
        shouldDefer: !isCritical,
        predictedNetUtility: -1.0,
        predictedFalseInterruptionProb: 0.95,
        hardBoundActive: true,
        rationale: `Hard outer bound (${input.gameModeActive ? "game_mode" : input.attentionState}) enforced.`,
      };
    }

    if (this.activeMode !== "calibrated_contextual_v53" || !this.calibratedModel) {
      return {
        policyMode: "v4_heuristic_fallback",
        shouldDefer: false,
        predictedNetUtility: 0,
        predictedFalseInterruptionProb: 0,
        hardBoundActive: false,
        rationale: "Active policy is v4_heuristic_fallback; preserving default v4 routing.",
      };
    }

    const triggerCategory = classifyTriggerCategory(input.triggerCategory);
    const foregroundAppCategory = classifyForegroundAppCategory(input.foregroundAppCategory, {
      gameActive: input.gameModeActive,
    });
    const pred = predictContextualInterruption(this.calibratedModel, {
      triggerCategory,
      foregroundAppCategory,
      attentionState: input.attentionState,
      gameModeActive: input.gameModeActive,
      timeSinceLastInterruptionMs: input.timeSinceLastInterruptionMs,
      urgencyScore: input.urgencyScore,
    });

    return {
      policyMode: "calibrated_contextual_v53",
      shouldDefer: pred.shouldDefer,
      predictedNetUtility: pred.predictedNetUtility,
      predictedFalseInterruptionProb: pred.predictedFalseInterruptionProb,
      hardBoundActive: pred.hardBoundActive,
      rationale: pred.rationale,
    };
  }

  /** Builds a structured `EpistemicDecisionRecord` for an interruption decision. */
  buildDecisionRecord(input: {
    chosenAction: string;
    prediction: ContextualPrediction;
  }): EpistemicDecisionRecord {
    return buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: input.chosenAction,
      uncertaintyEstimate: input.prediction.predictedFalseInterruptionProb,
      pragmaticRisk: input.prediction.predictedFalseInterruptionProb,
      epistemicValue: clamp01((input.prediction.predictedNetUtility + 1.5) / 3, 0.5),
      expectedFreeEnergy: Number((-input.prediction.predictedNetUtility).toFixed(4)),
      hardBoundActive: input.prediction.hardBoundActive,
      ...(input.prediction.hardBoundActive
        ? { hardBoundReason: input.prediction.rationale }
        : {}),
      rationale: `[${this.activeMode}] ${input.prediction.rationale}`,
      now: this.now,
    });
  }

  /** Implements `PolicyScorer` seam cleanly inside hard outer bounds. */
  scorePolicies(candidates: readonly PolicyCandidate[]): PolicyScoreResult {
    const scored = candidates.map((c) => {
      const risk = clamp01(c.pragmaticRisk, 0.5);
      const epi = clamp01(c.epistemicValue, 0.5);
      const riskWeight = this.activeMode === "calibrated_contextual_v53" ? 1.15 : 1.0;
      const efe = Number((riskWeight * risk - 0.85 * epi).toFixed(4));
      return {
        ...c,
        pragmaticRisk: risk,
        epistemicValue: epi,
        expectedFreeEnergy: efe,
      };
    });
    const eligible = scored
      .filter((c) => c.blockedByHardBound !== true)
      .sort((a, b) => a.expectedFreeEnergy - b.expectedFreeEnergy);
    if (eligible.length === 0) {
      return {
        scorerId: this.id,
        chosen: null,
        ranked: scored,
        allBlockedByHardBounds: true,
        reason: "All candidate policies blocked by hard Focus/Game/Safety outer bounds.",
      };
    }
    const chosen = eligible[0] ?? null;
    return {
      scorerId: this.id,
      chosen,
      ranked: [...eligible, ...scored.filter((c) => c.blockedByHardBound === true)],
      allBlockedByHardBounds: false,
      reason: chosen
        ? `[${this.activeMode}] Selected "${chosen.action}" (G=${chosen.expectedFreeEnergy.toFixed(3)}).`
        : "No policy selected.",
    };
  }
}
