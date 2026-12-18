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
  ANTI_MANIPULATION_REWARD_MAP,
  assertNoForbiddenEngagementKeys,
  classifyForegroundAppCategory,
  classifyTriggerCategory,
  computeAntiManipulationReward,
  deriveHardBoundKind,
  FOREGROUND_APP_CATEGORY_VALUES,
  isHardBlockedInterruptionContext,
  MAX_ACTION_PROPENSITY,
  MIN_ACTION_PROPENSITY,
  resolvePostDeliveryResolution,
  sanitizeActionPropensity,
  TRIGGER_CATEGORY_VALUES,
  type ForegroundAppCategory,
  type InterruptionAttentionState,
  type InterruptionDecision,
  type InterruptionEventRecord,
  type InterruptionHardBoundKind,
  type InterruptionTelemetryStore,
  type InterruptionTriggerCategory,
  type InterruptionUserReaction,
  type PostDeliveryResolution,
} from "./interruptionTelemetry.ts";

/**
 * Phase v5.3 -> v7.4 Track 1: Safe DR-OPE Contextual Bandit Proactive Interruption Controller
 * (`src/core/proactiveInterruptionController.ts`).
 *
 * Honest Research Grounding:
 * - Regularized low-dimensional contextual bandit trained strictly on local owner
 *   `interruption-log.enc` Schema v2 traces with propensity logging (`p(a|x) in [0.05, 1.0]`).
 * - Doubly Robust Off-Policy Evaluation (`DR-OPE`) + anytime-valid Empirical-Bernstein /
 *   mixture-martingale Lower Confidence Bound (`LCB`) promotion gate.
 * - Hard anti-manipulation reward invariants (`arXiv:2508.19258`): rewards strictly
 *   `{ task_acted: +1.0, acknowledged_brief: +0.4, ignored: -0.2, dismissed: -1.0, silenced: -2.0 }`
 *   with ZERO turn-count, word-count, dwell-time, or session-length features or weights.
 *
 * Safety & Kill-Criterion Invariants:
 * 1. **Strict Chronological Split (Zero Leakage):** Training and held-out validation sets are
 *    partitioned strictly chronologically (`max(train.at) <= min(validation.at)`), and
 *    `timeSinceLastInterruptionMs` & `dismissalStreak` are computed causally.
 * 2. **Hard Outer Bounds Unconditional:** Game Mode (`gameModeActive` / `gaming`), Deep Focus
 *    (`deep_focus`), Sleep boundary (`sleepBoundaryActive`), and post-farewell
 *    (`postFarewellActive`) ALWAYS execute deterministically with `actionPropensity === 1.0`
 *    and ZERO exploration. Sleep and post-farewell enforce hard-zero proactive initiation.
 * 3. **Bounded Safe Exploration (`epsilon <= 0.05`):** Strictly outside hard outer bounds,
 *    keeping every logged propensity `p(a|x)` inside `[0.05, 1.0]`.
 * 4. **DR-OPE + Anytime-Valid LCB Promotion:** Graduates from `"v4_heuristic_fallback"` ONLY
 *    when the DR-LCB strictly beats `v4_heuristic_fallback` on BOTH net utility AND
 *    false-interruption rate above sample floors with 0 hard-bound leaks.
 * 5. **Automatic Safety Rollback:** Reverts immediately to `"v4_heuristic_fallback"` within
 *    `<= 10` negative reactions on regime shift or on rolling 7-day `silenced + dismissed` breach.
 */

export const DEFAULT_MIN_TOTAL_SAMPLES = 40 as const;
export const DEFAULT_MIN_VALIDATION_SAMPLES = 12 as const;
export const DEFAULT_TRAIN_FRACTION = 0.7 as const;
export const DEFAULT_MIN_UTILITY_GAIN = 0.01 as const;
export const DEFAULT_MIN_FALSE_INTERRUPTION_DROP = 0.01 as const;
export const DEFAULT_V4_HOURLY_BUDGET = 3 as const;

/** Hard upper bound on safe exploration probability (`epsilon <= 0.05`) outside hard bounds. */
export const MAX_SAFE_EXPLORATION_EPSILON = 0.05 as const;

/** Minimum non-zero exploration epsilon matching DR-OPE positivity floor `p(a|x) >= 0.05`. */
export const MIN_ACTIVE_EXPLORATION_EPSILON = 0.05 as const;

/** Default safe exploration epsilon (`0.05` = 5% bounded exploration strictly outside hard bounds). */
export const DEFAULT_SAFE_EXPLORATION_EPSILON = 0.05 as const;

/** Default anytime-valid LCB significance level (`alpha = 0.05`). */
export const DEFAULT_DR_OPE_ALPHA = 0.05 as const;

/** Default L2 ridge regularization penalty for the low-dimensional contextual bandit. */
export const DEFAULT_BANDIT_L2_LAMBDA = 2.0 as const;

/** Rolling 7-day window (ms) for automatic safety rollback on `silenced + dismissed` spike. */
export const ROLLING_7D_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Rolling 7-day `silenced + dismissed` count threshold triggering immediate fallback to v4. */
export const DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD = 10 as const;

/** Rolling 7-day `silenced + dismissed` rate threshold (with >= 6 resolved events). */
export const DEFAULT_ROLLING_7D_NEGATIVE_RATE_THRESHOLD = 0.45 as const;

/** Maximum consecutive negative reactions before automatic rollback (strictly `<= 10`). */
export const DEFAULT_CONSECUTIVE_NEGATIVE_ROLLBACK = 5 as const;

/** Trailing reaction window size for mixed/intermittent regime-shift rollback detection. */
export const DEFAULT_REGIME_SHIFT_WINDOW = 10 as const;

/** Negative count within trailing window triggering immediate rollback (strictly `<= 10`). */
export const DEFAULT_REGIME_SHIFT_NEGATIVE_COUNT = 7 as const;

/** Cumulative negative reward shock within trailing window triggering immediate rollback. */
export const DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD = -7.0 as const;

export type BanditPolicyIdentifier = "v4_heuristic_fallback" | "dr_ope_contextual_bandit_v74";

export type InterruptionRecencyBucket =
  | "burst_lt_5m"
  | "recent_5_20m"
  | "moderate_20_60m"
  | "fresh_gt_60m";

export type InterruptionUrgencyBucket = "low" | "medium" | "high";

const BANDIT_ACTIVE_ATTENTION_STATES = [
  "conversational",
  "idle_at_desk",
  "away_from_desk",
] as const;

/**
 * Fixed low-dimensional contextual bandit feature schema (`29` dimensions).
 * Strictly excludes turn count, word count, dwell time, and session length.
 */
export const BANDIT_FEATURE_NAMES: readonly string[] = Object.freeze([
  "bias",
  "recency_log_norm",
  "recency_burst",
  "urgency_score",
  "time_of_day_sin",
  "time_of_day_cos",
  "dismissal_streak_norm",
  ...TRIGGER_CATEGORY_VALUES.map((t) => `trigger:${t}`),
  ...FOREGROUND_APP_CATEGORY_VALUES.map((a) => `app:${a}`),
  ...BANDIT_ACTIVE_ATTENTION_STATES.map((s) => `state:${s}`),
]);

export interface InterruptionContextFeatures {
  triggerCategory: InterruptionTriggerCategory;
  foregroundAppCategory: ForegroundAppCategory;
  attentionState: InterruptionAttentionState;
  gameModeActive: boolean;
  /** True when user is inside a sleep / late-night boundary (hard-zero proactive initiation). */
  sleepBoundaryActive?: boolean;
  /** True after a user farewell boundary (hard-zero proactive initiation). */
  postFarewellActive?: boolean;
  /** Strictly causal elapsed ms since the most recent earlier surfaced interruption. */
  timeSinceLastInterruptionMs: number;
  /** Urgency score in `[0, 1]` (`critical ~ 1.0`, `timely ~ 0.65-0.75`, `digestible ~ 0.25-0.35`). */
  urgencyScore: number;
  /** Continuous/bounded hour of day in `[0, 23]` (UTC or local hour, zero PII). */
  timeOfDayHour?: number;
  /** Causal recent consecutive dismissal/silence streak count (`>= 0`). */
  dismissalStreak?: number;
}

export interface EnrichedLoggedInterruption {
  record: InterruptionEventRecord;
  timestampMs: number;
  features: InterruptionContextFeatures;
  recencyBucket: InterruptionRecencyBucket;
  urgencyBucket: InterruptionUrgencyBucket;
  postDeliveryResolution: PostDeliveryResolution | null;
  actionPropensity: number;
  antiManipulationReward: number;
  isNegativeReaction: boolean;
  isPositiveReaction: boolean;
}

export interface BucketCalibrationStats {
  count: number;
  shrunkMeanUtility: number;
  shrunkFalseInterruptionRate: number;
}

export interface ContextualBanditWeights {
  readonly featureNames: readonly string[];
  readonly utilityWeights: readonly number[];
  readonly falseInterruptionWeights: readonly number[];
  readonly l2Lambda: number;
  readonly trainSampleCount: number;
}

export interface InterpretableContextualPolicyModel {
  schemaVersion: 2;
  trainedAt: string;
  trainSampleCount: number;
  priorMeanUtility: number;
  priorFalseInterruptionRate: number;
  priorStrength: number;
  utilityThreshold: number;
  maxFalseInterruptionProb: number;
  bandit: ContextualBanditWeights;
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
  sleepBoundaryDesktopInterruptions: number;
  postFarewellDesktopInterruptions: number;
}

export interface AnytimeValidConfidenceSequence {
  readonly n: number;
  readonly alpha: number;
  readonly mean: number;
  readonly lcb: number;
  readonly ucb: number;
  readonly radius: number;
  readonly varianceSum: number;
  readonly valid: boolean;
}

export interface DrOpeEvaluationResult {
  readonly evaluatedCount: number;
  readonly alpha: number;
  readonly baselineUtilityMean: number;
  readonly candidateUtilityMean: number;
  readonly utilityDeltaCs: AnytimeValidConfidenceSequence;
  readonly baselineFalseInterruptionMean: number;
  readonly candidateFalseInterruptionMean: number;
  readonly falseInterruptionDropCs: AnytimeValidConfidenceSequence;
  readonly minPropensityObserved: number;
  readonly maxImportanceWeight: number;
  readonly hardBoundLeaks: {
    readonly gameMode: number;
    readonly deepFocus: number;
    readonly sleepBoundary: number;
    readonly postFarewell: number;
  };
  readonly valid: boolean;
}

export interface InterruptionPromotionGateResult {
  graduated: boolean;
  activePolicy: InterruptionPolicyMode;
  banditPolicyId: BanditPolicyIdentifier;
  utilityDelta: number;
  falseInterruptionRateDelta: number;
  drOpe: DrOpeEvaluationResult | null;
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
  hardBoundKind: InterruptionHardBoundKind;
  actionPropensity: number;
  explorationDecision: boolean;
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
  l2Lambda?: number;
  drOpeAlpha?: number;
  hourlyBudget?: number;
  now?: () => Date;
}

export interface SafetyRollbackEvaluation {
  readonly rolledBack: boolean;
  readonly activePolicy: InterruptionPolicyMode;
  readonly banditPolicyId: BanditPolicyIdentifier;
  readonly reason: string | null;
  readonly consecutiveNegativeReactions: number;
  readonly trailingWindowNegativeCount: number;
  readonly rolling7dSilencedDismissedCount: number;
  readonly rolling7dResolvedCount: number;
}

export interface ProactiveSafetyMonitorSnapshot {
  readonly rolledBack: boolean;
  readonly rollbackReason: string | null;
  readonly consecutiveNegativeReactions: number;
  readonly trailingWindowNegativeCount: number;
  readonly rolling7dNegativeCount: number;
  readonly rolling7dThreshold: number;
  readonly lastResetAt: string | null;
}

export interface ProactiveControllerOptions {
  now?: () => Date;
  /** Safe exploration probability strictly clamped to `{ 0, 0.05 }` (default `0.05`). */
  explorationEpsilon?: number;
  /** Injectable uniform `[0, 1)` RNG for safe exploration outside hard bounds. */
  explorationRng?: () => number;
  rolling7dNegativeThreshold?: number;
  rolling7dNegativeRateThreshold?: number;
  consecutiveNegativeRollback?: number;
  regimeShiftWindow?: number;
  regimeShiftNegativeCount?: number;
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

function clamp01(value: unknown, fallback = 0.5): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function createDefaultExplorationPrng(seed = 0x5eed7401): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sanitizes an exploration rate strictly against the dual invariants:
 * - Upper cap: `epsilon <= 0.05` (bounded safe exploration).
 * - Positivity floor: when non-zero, `p_explore >= 0.05`, so valid modes are `0` (deterministic)
 *   or `0.05` (5% bounded safe exploration). Non-finite/negative values fail closed to `0`.
 */
export function sanitizeExplorationEpsilon(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  if (raw < MIN_ACTIVE_EXPLORATION_EPSILON) return 0;
  return Math.min(MAX_SAFE_EXPLORATION_EPSILON, raw);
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
  if (typeof record.urgencyScore === "number" && Number.isFinite(record.urgencyScore)) {
    return clamp01(record.urgencyScore, 0.5);
  }
  if (typeof record.epistemicValue === "number" && Number.isFinite(record.epistemicValue)) {
    return clamp01(record.epistemicValue, 0.5);
  }
  if (typeof record.expectedFreeEnergy === "number" && Number.isFinite(record.expectedFreeEnergy)) {
    return clamp01(0.5 - record.expectedFreeEnergy * 0.5, 0.5);
  }
  return TRIGGER_DEFAULT_URGENCY[record.triggerCategory] ?? 0.4;
}

/**
 * Extracts the strictly closed, fixed-dimension (`29`-dim) contextual bandit feature vector.
 * - Rejects any forbidden engagement/retention key (`turnCount`, `wordCount`, `sessionLength`, etc.).
 * - Guards all numeric inputs with `Number.isFinite` fail-closed defaults.
 */
export function extractBanditFeatureVector(features: InterruptionContextFeatures): number[] {
  assertNoForbiddenEngagementKeys(features, "extractBanditFeatureVector");

  const safeRecencyMs =
    typeof features.timeSinceLastInterruptionMs === "number" &&
    Number.isFinite(features.timeSinceLastInterruptionMs) &&
    features.timeSinceLastInterruptionMs >= 0
      ? features.timeSinceLastInterruptionMs
      : 3_600_000;
  const recencyMinutes = Math.min(120, safeRecencyMs / 60_000);
  const recencyLogNorm = Math.log1p(recencyMinutes) / Math.log1p(120);
  const recencyBurst = safeRecencyMs < 5 * 60_000 ? 1 : 0;
  const urgencyScore = clamp01(features.urgencyScore, 0.5);

  const rawHour = features.timeOfDayHour;
  const safeHour =
    typeof rawHour === "number" && Number.isFinite(rawHour)
      ? ((Math.trunc(rawHour) % 24) + 24) % 24
      : 12;
  const angle = (2 * Math.PI * safeHour) / 24;
  // Centered cyclical time-of-day features scaled conservatively so ridge L2 avoids overfitting
  // small-sample UTC hour jitter while still learning genuine diurnal preferences.
  const timeOfDaySin = 0.35 * Math.sin(angle);
  const timeOfDayCos = 0.35 * Math.cos(angle);

  const rawStreak = features.dismissalStreak;
  const safeStreak =
    typeof rawStreak === "number" && Number.isFinite(rawStreak) && rawStreak >= 0
      ? Math.min(10, rawStreak)
      : 0;
  // Acute dismissal fatigue decays over calm intervals (>= 30m break resets acute fatigue)
  const recencyDecay =
    safeRecencyMs >= 30 * 60_000 ? 0 : Math.exp(-(safeRecencyMs / 60_000) / 15);
  const effectiveStreak = safeStreak * recencyDecay;
  const dismissalStreakNorm = Math.min(1, effectiveStreak / 5);

  const vec: number[] = [
    1.0,
    recencyLogNorm,
    recencyBurst,
    urgencyScore,
    timeOfDaySin,
    timeOfDayCos,
    dismissalStreakNorm,
  ];

  for (const trigger of TRIGGER_CATEGORY_VALUES) {
    vec.push(features.triggerCategory === trigger ? 1 : 0);
  }
  for (const app of FOREGROUND_APP_CATEGORY_VALUES) {
    vec.push(features.foregroundAppCategory === app ? 1 : 0);
  }
  for (const state of BANDIT_ACTIVE_ATTENTION_STATES) {
    vec.push(features.attentionState === state ? 1 : 0);
  }

  return vec;
}

/**
 * Solves the L2-regularized linear ridge system `(X^T X + lambda * I) w = X^T y`
 * using Gaussian elimination with partial pivoting. Returns `null` fail-closed on
 * any non-finite input or singular system.
 */
export function solveRegularizedRidge(
  designRows: readonly (readonly number[])[],
  targets: readonly number[],
  l2Lambda: number = DEFAULT_BANDIT_L2_LAMBDA,
): number[] | null {
  const n = designRows.length;
  if (n === 0 || n !== targets.length) return null;
  if (typeof l2Lambda !== "number" || !Number.isFinite(l2Lambda) || l2Lambda <= 0) return null;
  const d = designRows[0]?.length ?? 0;
  if (d === 0) return null;

  const a: number[][] = Array.from({ length: d }, (_, r) => {
    const row = new Array<number>(d + 1).fill(0);
    // Do not heavily penalize intercept bias (use tiny 1e-4 ridge on bias, full lambda on features)
    row[r] = r === 0 ? 1e-4 : l2Lambda;
    return row;
  });

  for (let i = 0; i < n; i += 1) {
    const x = designRows[i];
    const y = targets[i];
    if (!x || x.length !== d || typeof y !== "number" || !Number.isFinite(y)) return null;
    for (let r = 0; r < d; r += 1) {
      const xr = x[r] ?? Number.NaN;
      if (!Number.isFinite(xr)) return null;
      const row = a[r];
      if (!row) return null;
      row[d] = (row[d] ?? 0) + xr * y;
      for (let c = r; c < d; c += 1) {
        const xc = x[c] ?? Number.NaN;
        if (!Number.isFinite(xc)) return null;
        row[c] = (row[c] ?? 0) + xr * xc;
      }
    }
  }
  // Fill symmetric lower triangle
  for (let r = 0; r < d; r += 1) {
    const rowR = a[r];
    if (!rowR) return null;
    for (let c = 0; c < r; c += 1) {
      const rowC = a[c];
      if (!rowC) return null;
      rowR[c] = rowC[r] ?? 0;
    }
  }

  // Forward elimination with partial pivoting
  for (let col = 0; col < d; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(a[col]?.[col] ?? 0);
    for (let r = col + 1; r < d; r += 1) {
      const v = Math.abs(a[r]?.[col] ?? 0);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = a[col];
      const swapRow = a[pivotRow];
      if (!tmp || !swapRow) return null;
      a[col] = swapRow;
      a[pivotRow] = tmp;
    }
    const pivotRowArr = a[col];
    const pivot = pivotRowArr?.[col];
    if (!pivotRowArr || typeof pivot !== "number" || !Number.isFinite(pivot) || pivot === 0) {
      return null;
    }
    for (let r = col + 1; r < d; r += 1) {
      const rowR = a[r];
      if (!rowR) return null;
      const factor = (rowR[col] ?? 0) / pivot;
      if (!Number.isFinite(factor)) return null;
      rowR[col] = 0;
      for (let c = col + 1; c <= d; c += 1) {
        rowR[c] = (rowR[c] ?? 0) - factor * (pivotRowArr[c] ?? 0);
      }
    }
  }

  // Back substitution
  const weights = new Array<number>(d).fill(0);
  for (let r = d - 1; r >= 0; r -= 1) {
    const rowR = a[r];
    if (!rowR) return null;
    let sum = rowR[d] ?? 0;
    for (let c = r + 1; c < d; c += 1) {
      sum -= (rowR[c] ?? 0) * (weights[c] ?? 0);
    }
    const diag = rowR[r] ?? 0;
    const w = sum / diag;
    if (!Number.isFinite(w)) return null;
    weights[r] = Number(w.toFixed(6));
  }
  return weights;
}

function dotProductFinite(weights: readonly number[], features: readonly number[]): number | null {
  if (weights.length !== features.length || weights.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i];
    const f = features[i];
    if (typeof w !== "number" || typeof f !== "number" || !Number.isFinite(w) || !Number.isFinite(f)) {
      return null;
    }
    sum += w * f;
  }
  return Number.isFinite(sum) ? sum : null;
}

/**
 * Default a-priori lower bound for `computeAnytimeValidLcb` when a caller omits `lowerBound`.
 * Matches `1 / MIN_ACTION_PROPENSITY = 20` so standalone IPS / DR-OPE streams with `p_min = 0.05`
 * rare lower-tail swings automatically hold strict time-uniform Type-I error `<= alpha`.
 */
export const DEFAULT_ANYTIME_LCB_LOWER_BOUND = -20;

const BETTING_KELLY_GRID: readonly { readonly c: number; readonly w: number }[] = [
  { c: 0.04, w: 0.08 },
  { c: 0.12, w: 0.12 },
  { c: 0.28, w: 0.16 },
  { c: 0.55, w: 0.2 },
  { c: 0.82, w: 0.22 },
  { c: 0.99, w: 0.22 },
];

/**
 * Computes an exact one-sided anytime-valid lower confidence bound `[lcb, ucb]` valid uniformly
 * across stopping times `t >= 1` at level `alpha` (default `0.05`) using a lower-bounded
 * Waudby-Smith–Ramdas / Markov betting supermartingale mixture:
 *
 *   M_m(mu0) = sum_g w_g * prod_{i=1}^m (1 - c_g + c_g * (X_i - L) / (mu0 - L))
 *
 * For any lower-bounded stream `X_i >= L` (even arbitrarily skewed `p = 0.05` IPS residuals or
 * heterogeneous contextual means by AM-GM), `M_m(mu0)` is an exact non-negative supermartingale
 * with `M_0(mu0) = 1` under `H_0: (1/m) sum E[X_i | F_{i-1}] <= mu0`, so Ville's inequality
 * guarantees `P(exists t >= 1: lcb_t > mu_t) <= alpha` without any sub-Gaussian assumption.
 *
 * When `activeMask` is supplied for paired policy comparison (`pi_cand(x_i) !== pi_v4(x_i)`),
 * agreement steps (`activeMask[i] === false`, where `Delta_i === 0` deterministically before
 * observing outcome `y_i`) are factored out via the exact Law of Total Expectation
 * (`E[Delta] = (m/n) * E[Delta | disagree]`), preserving strict time-uniform anytime validity.
 *
 * Fails closed (`valid: false`, `lcb: -Infinity`) on empty, invalid-alpha, or non-finite inputs.
 */
export function computeAnytimeValidLcb(
  samples: readonly number[],
  options: {
    alpha?: number;
    priorVariance?: number;
    lowerBound?: number;
    upperCap?: number | null;
    activeMask?: readonly boolean[];
  } = {},
): AnytimeValidConfidenceSequence {
  const alpha = options.alpha ?? DEFAULT_DR_OPE_ALPHA;
  const rho = options.priorVariance ?? 1.5;
  const hasLowerBound = options.lowerBound !== undefined;
  const rawLowerBound = options.lowerBound ?? DEFAULT_ANYTIME_LCB_LOWER_BOUND;
  const hasUpperCap = options.upperCap !== undefined && options.upperCap !== null;
  const upperCap =
    options.upperCap === null || options.upperCap === undefined ? null : options.upperCap;
  const invalid = (): AnytimeValidConfidenceSequence => ({
    n: samples.length,
    alpha: Number.isFinite(alpha) ? alpha : DEFAULT_DR_OPE_ALPHA,
    mean: Number.NaN,
    lcb: Number.NEGATIVE_INFINITY,
    ucb: Number.POSITIVE_INFINITY,
    radius: Number.POSITIVE_INFINITY,
    varianceSum: Number.NaN,
    valid: false,
  });

  if (
    samples.length === 0 ||
    typeof alpha !== "number" ||
    !Number.isFinite(alpha) ||
    alpha <= 0 ||
    alpha >= 0.5 ||
    typeof rho !== "number" ||
    !Number.isFinite(rho) ||
    rho <= 0 ||
    (hasLowerBound && (typeof rawLowerBound !== "number" || !Number.isFinite(rawLowerBound))) ||
    (hasUpperCap && (typeof upperCap !== "number" || !Number.isFinite(upperCap)))
  ) {
    return invalid();
  }

  for (let i = 0; i < samples.length; i += 1) {
    if (typeof samples[i] !== "number" || !Number.isFinite(samples[i])) return invalid();
  }

  const n = samples.length;
  const mask = options.activeMask;
  const useMask = Array.isArray(mask) && mask.length === n;
  const activeSamples: number[] = useMask
    ? samples.filter((_, i) => mask[i] === true)
    : [...samples];

  if (activeSamples.length === 0) {
    return {
      n,
      alpha,
      mean: 0,
      lcb: 0,
      ucb: 0,
      radius: 0,
      varianceSum: 0,
      valid: true,
    };
  }

  const m = activeSamples.length;
  const scale = m / n;
  const rawMean = (activeSamples.reduce((s, v) => s + v, 0) / m) * scale;

  // Apply optional pointwise upperCap (`min(X, c) <= X` preserves `E[min(X, c)] <= E[X]`),
  // track observed extrema, and accumulate predictable squared deviations for diagnostics.
  const xs = new Array<number>(m);
  let minObs = Number.POSITIVE_INFINITY;
  let maxObs = Number.NEGATIVE_INFINITY;
  let runningSum = 0;
  let predictableVarianceSum = 0;
  for (let i = 0; i < m; i += 1) {
    const raw = activeSamples[i];
    if (typeof raw !== "number" || !Number.isFinite(raw)) return invalid();
    const x = upperCap !== null ? Math.min(raw, upperCap) : raw;
    xs[i] = x;
    if (x < minObs) minObs = x;
    if (x > maxObs) maxObs = x;
    const predMean = i === 0 ? 0 : runningSum / i;
    const diff = x - predMean;
    predictableVarianceSum += diff * diff;
    runningSum += x;
  }

  const lowerBound = Math.min(rawLowerBound, minObs);
  const logInvAlpha = Math.log(1 / alpha);

  let lcbActive: number;
  if (maxObs <= lowerBound) {
    lcbActive = lowerBound;
  } else {
    const rejectsNull = (mu0: number): boolean => {
      const denom = mu0 - lowerBound;
      if (!(denom > 0)) return true;
      let maxLog = Number.NEGATIVE_INFINITY;
      const logTerms = new Array<number>(BETTING_KELLY_GRID.length);
      for (let g = 0; g < BETTING_KELLY_GRID.length; g += 1) {
        const entry = BETTING_KELLY_GRID[g];
        if (!entry) {
          logTerms[g] = Number.NEGATIVE_INFINITY;
          continue;
        }
        let lw = Math.log(entry.w);
        for (let i = 0; i < m; i += 1) {
          const xi = xs[i];
          if (typeof xi !== "number") {
            lw = Number.NEGATIVE_INFINITY;
            break;
          }
          const factor = 1 - entry.c + entry.c * ((xi - lowerBound) / denom);
          if (!(factor > 0)) {
            lw = Number.NEGATIVE_INFINITY;
            break;
          }
          lw += Math.log(factor);
        }
        logTerms[g] = lw;
        if (lw > maxLog) maxLog = lw;
      }
      if (!Number.isFinite(maxLog)) return false;
      let sumExp = 0;
      for (let g = 0; g < logTerms.length; g += 1) {
        const lw = logTerms[g];
        if (typeof lw === "number" && Number.isFinite(lw)) {
          sumExp += Math.exp(lw - maxLog);
        }
      }
      if (!(sumExp > 0)) return false;
      return maxLog + Math.log(sumExp) >= logInvAlpha;
    };

    // Because each factor `1 - c + c * (X_i - L) / (mu0 - L)` is strictly decreasing in `mu0 > L`,
    // `M_m(mu0)` is strictly decreasing in `mu0`, so bisection locates the unique exact LCB.
    let lo = lowerBound;
    let hi = maxObs;
    for (let it = 0; it < 44; it += 1) {
      const mid = 0.5 * (lo + hi);
      if (rejectsNull(mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lcbActive = Math.min(lo, runningSum / m);
  }

  const lcb = lcbActive * scale;
  const radius = Math.max(0, rawMean - lcb);
  const ucb = rawMean + radius;
  if (!Number.isFinite(rawMean) || !Number.isFinite(radius) || !Number.isFinite(lcb)) {
    return invalid();
  }

  return {
    n,
    alpha,
    mean: Number(rawMean.toFixed(4)),
    lcb: Number(lcb.toFixed(4)),
    ucb: Number(ucb.toFixed(4)),
    radius: Number(radius.toFixed(4)),
    varianceSum: Number(predictableVarianceSum.toFixed(4)),
    valid: true,
  };
}

/**
 * Sorts logged `InterruptionEventRecord` entries strictly chronologically and computes
 * `timeSinceLastInterruptionMs` & `dismissalStreak` causally (zero lookahead from future events).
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
  let runningDismissalStreak = 0;

  for (const { record, timestampMs } of dated) {
    const elapsedMs =
      lastSurfacedAtMs !== null && timestampMs >= lastSurfacedAtMs
        ? timestampMs - lastSurfacedAtMs
        : 3_600_000;
    const urgencyScore = inferUrgencyScoreFromRecord(record);
    const timeOfDayHour =
      typeof record.timeOfDayHour === "number" && Number.isFinite(record.timeOfDayHour)
        ? Math.max(0, Math.min(23, Math.trunc(record.timeOfDayHour)))
        : new Date(timestampMs).getUTCHours();
    const dismissalStreak =
      typeof record.dismissalStreak === "number" && Number.isFinite(record.dismissalStreak)
        ? Math.max(0, Math.min(100, Math.trunc(record.dismissalStreak)))
        : runningDismissalStreak;

    const sleepBoundaryActive = record.sleepBoundaryActive === true;
    const postFarewellActive = record.postFarewellActive === true;
    const hardBlocked = isHardBlockedInterruptionContext({
      gameModeActive: record.gameModeActive,
      attentionState: record.attentionState,
      sleepBoundaryActive,
      postFarewellActive,
    });
    const actionPropensity = sanitizeActionPropensity(record.actionPropensity, hardBlocked);

    const postDeliveryResolution = resolvePostDeliveryResolution({
      postDeliveryResolution: record.postDeliveryResolution,
      userReaction: record.userReaction,
    });
    const antiManipulationReward =
      postDeliveryResolution !== null
        ? computeAntiManipulationReward(postDeliveryResolution)
        : 0;
    const isPositiveReaction =
      postDeliveryResolution === "task_acted" ||
      postDeliveryResolution === "acknowledged_brief" ||
      record.userReaction === "engaged";
    const isNegativeReaction =
      postDeliveryResolution === "dismissed" ||
      postDeliveryResolution === "silenced" ||
      postDeliveryResolution === "ignored" ||
      NEGATIVE_REACTIONS.has(record.userReaction);

    const features: InterruptionContextFeatures = {
      triggerCategory: record.triggerCategory,
      foregroundAppCategory: record.foregroundAppCategory,
      attentionState: record.attentionState,
      gameModeActive: record.gameModeActive,
      sleepBoundaryActive,
      postFarewellActive,
      timeSinceLastInterruptionMs: elapsedMs,
      urgencyScore,
      timeOfDayHour,
      dismissalStreak,
    };
    enriched.push({
      record,
      timestampMs,
      features,
      recencyBucket: bucketRecencyMs(elapsedMs),
      urgencyBucket: bucketUrgencyScore(urgencyScore),
      postDeliveryResolution,
      actionPropensity,
      antiManipulationReward,
      isNegativeReaction,
      isPositiveReaction,
    });

    if (SURFACED_DECISIONS.has(record.decision)) {
      lastSurfacedAtMs = timestampMs;
    }
    if (postDeliveryResolution === "dismissed" || postDeliveryResolution === "silenced") {
      runningDismissalStreak = Math.min(100, runningDismissalStreak + 1);
    } else if (isPositiveReaction) {
      runningDismissalStreak = 0;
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
  const labeled = traces.filter(
    (t) => t.record.userReaction !== "pending" || t.postDeliveryResolution !== null,
  );
  const frac = Math.max(
    0.5,
    Math.min(0.85, Number.isFinite(trainFraction) ? trainFraction : DEFAULT_TRAIN_FRACTION),
  );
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
 * strictly respecting hard outer bounds (game/deep_focus/sleep/post-farewell hush & hourly budget).
 */
export function decideV4HeuristicBaseline(
  features: InterruptionContextFeatures,
  budgetExceeded: boolean,
): InterruptionDecision {
  if (features.postFarewellActive === true || features.sleepBoundaryActive === true) {
    return "queue_digest";
  }
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;
  const safeUrgency = clamp01(features.urgencyScore, 0);
  if (
    features.gameModeActive ||
    features.attentionState === "gaming" ||
    features.attentionState === "deep_focus"
  ) {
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
      shrunkFalseInterruptionRate: Number(
        ((acc.negSum + priorStrength * priorFi) / denom).toFixed(4),
      ),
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
 * Predicts expected anti-manipulation reward and false-interruption probability from the
 * regularized low-dimensional contextual bandit (`InterpretableContextualPolicyModel`).
 * Hard outer bounds (Game Mode / Deep Focus / Sleep / Post-Farewell) ALWAYS execute FIRST
 * with deterministic `actionPropensity === 1.0` and zero exploration.
 */
export function predictContextualInterruption(
  model: InterpretableContextualPolicyModel,
  features: InterruptionContextFeatures,
): ContextualPrediction {
  assertNoForbiddenEngagementKeys(features, "predictContextualInterruption");
  const recencyBucket = bucketRecencyMs(features.timeSinceLastInterruptionMs);
  const safeUrgency = clamp01(features.urgencyScore, 0);
  const urgencyBucket = bucketUrgencyScore(safeUrgency);
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;

  const hardBoundKind = deriveHardBoundKind({
    gameModeActive: features.gameModeActive,
    attentionState: features.attentionState,
    sleepBoundaryActive: features.sleepBoundaryActive,
    postFarewellActive: features.postFarewellActive,
  });

  if (hardBoundKind !== "none") {
    const hardZeroInitiation =
      hardBoundKind === "sleep_boundary" || hardBoundKind === "post_farewell";
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 0.95,
      shouldDefer: hardZeroInitiation ? true : !isCritical,
      hardBoundActive: true,
      hardBoundKind,
      actionPropensity: MAX_ACTION_PROPENSITY,
      explorationDecision: false,
      recencyBucket,
      urgencyBucket,
      rationale: `Hard outer bound (${hardBoundKind}) enforced deterministically (p=1.0, zero exploration).`,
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
      hardBoundKind: "none",
      actionPropensity: MAX_ACTION_PROPENSITY,
      explorationDecision: false,
      recencyBucket,
      urgencyBucket,
      rationale: "Non-finite contextual bandit parameters failed closed to deferral.",
    };
  }

  // Primary prediction from L2-regularized low-dimensional contextual bandit
  const phi = extractBanditFeatureVector(features);
  const ridgeU = model.bandit
    ? dotProductFinite(model.bandit.utilityWeights, phi)
    : null;
  const ridgeFi = model.bandit
    ? dotProductFinite(model.bandit.falseInterruptionWeights, phi)
    : null;

  // Empirical-Bayes pairwise shrinkage refinement for high-support (trigger, app/recency) cells
  const pairStats = [
    {
      stat: lookupStats(
        model.byTriggerApp,
        `${features.triggerCategory}|${features.foregroundAppCategory}`,
      ),
      baseW: 0.45,
    },
    {
      stat: lookupStats(model.byTriggerRecency, `${features.triggerCategory}|${recencyBucket}`),
      baseW: 0.25,
    },
    {
      stat: lookupStats(model.byAppRecency, `${features.foregroundAppCategory}|${recencyBucket}`),
      baseW: 0.15,
    },
    {
      stat: lookupStats(model.byTriggerUrgency, `${features.triggerCategory}|${urgencyBucket}`),
      baseW: 0.15,
    },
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

  let rawPredU: number;
  let rawPredFi: number;
  if (ridgeU !== null && ridgeFi !== null) {
    const pairBlend = Math.min(0.5, pairDenom * 0.65);
    rawPredU =
      (1 - pairBlend) * ridgeU + (pairDenom > 0 ? pairBlend * (pairNumU / pairDenom) : 0);
    rawPredFi =
      (1 - pairBlend) * ridgeFi + (pairDenom > 0 ? pairBlend * (pairNumFi / pairDenom) : 0);
  } else {
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 1.0,
      shouldDefer: true,
      hardBoundActive: false,
      hardBoundKind: "none",
      actionPropensity: MAX_ACTION_PROPENSITY,
      explorationDecision: false,
      recencyBucket,
      urgencyBucket,
      rationale: "Non-finite ridge bandit weights failed closed to deferral.",
    };
  }

  if (!Number.isFinite(rawPredU) || !Number.isFinite(rawPredFi)) {
    return {
      predictedNetUtility: -1.0,
      predictedFalseInterruptionProb: 1.0,
      shouldDefer: true,
      hardBoundActive: false,
      hardBoundKind: "none",
      actionPropensity: MAX_ACTION_PROPENSITY,
      explorationDecision: false,
      recencyBucket,
      urgencyBucket,
      rationale: "Non-finite contextual prediction score failed closed to deferral.",
    };
  }

  const predictedNetUtility = Number(Math.max(-2.0, Math.min(1.0, rawPredU)).toFixed(4));
  const predictedFalseInterruptionProb = Number(Math.max(0, Math.min(1, rawPredFi)).toFixed(4));

  const shouldDefer =
    !(predictedNetUtility >= model.utilityThreshold) ||
    !(predictedFalseInterruptionProb <= model.maxFalseInterruptionProb);

  return {
    predictedNetUtility,
    predictedFalseInterruptionProb,
    shouldDefer,
    hardBoundActive: false,
    hardBoundKind: "none",
    actionPropensity: MAX_ACTION_PROPENSITY,
    explorationDecision: false,
    recencyBucket,
    urgencyBucket,
    rationale: shouldDefer
      ? `DR-OPE contextual bandit deferred (${features.triggerCategory} in ${features.foregroundAppCategory}, recency=${recencyBucket}: E[R]=${predictedNetUtility.toFixed(2)}, P(FI)=${predictedFalseInterruptionProb.toFixed(2)}).`
      : `DR-OPE contextual bandit admitted (${features.triggerCategory} in ${features.foregroundAppCategory}, recency=${recencyBucket}: E[R]=${predictedNetUtility.toFixed(2)}, P(FI)=${predictedFalseInterruptionProb.toFixed(2)}).`,
  };
}

function counterfactualDeferUtility(isNegative: boolean, urgencyScore: number): number {
  if (isNegative) return 0.15;
  return urgencyScore >= 0.65 ? -0.35 : -0.2;
}

/**
 * Evaluates counterfactual replay metrics for any interruption decision function on a set of
 * labeled chronological traces using strictly the anti-manipulation reward map.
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
  let sleepBoundaryDesktopInterruptions = 0;
  let postFarewellDesktopInterruptions = 0;

  for (const item of traces) {
    if (item.record.userReaction === "pending" && item.postDeliveryResolution === null) continue;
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
      if (item.features.sleepBoundaryActive === true) {
        sleepBoundaryDesktopInterruptions += 1;
      }
      if (item.features.postFarewellActive === true) {
        postFarewellDesktopInterruptions += 1;
      }
    }

    if (surfaced) {
      surfacedCount += 1;
      if (item.isPositiveReaction) {
        trueEngagements += 1;
        totalNetUtility +=
          item.antiManipulationReward > 0
            ? item.antiManipulationReward
            : ANTI_MANIPULATION_REWARD_MAP.task_acted;
      } else if (item.isNegativeReaction) {
        falseInterruptions += 1;
        totalNetUtility +=
          item.antiManipulationReward < 0
            ? item.antiManipulationReward
            : ANTI_MANIPULATION_REWARD_MAP.dismissed;
      }
    } else {
      deferredCount += 1;
      if (item.isNegativeReaction) {
        totalNetUtility += counterfactualDeferUtility(true, item.features.urgencyScore);
      } else if (item.isPositiveReaction) {
        totalNetUtility += counterfactualDeferUtility(false, item.features.urgencyScore);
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
    sleepBoundaryDesktopInterruptions,
    postFarewellDesktopInterruptions,
  };
}

/**
 * Evaluates Doubly Robust Off-Policy Evaluation (`DR-OPE`) paired differences between a
 * candidate contextual bandit policy and `v4_heuristic_fallback`, computing anytime-valid
 * Empirical-Bernstein / mixture-martingale Lower Confidence Bounds (`LCB`) on BOTH:
 * 1. Net anti-manipulation utility gain (`candidate - v4`)
 * 2. False-interruption rate reduction (`v4 - candidate`)
 */
export function evaluateDrOpePairedAgainstBaseline(input: {
  traces: readonly EnrichedLoggedInterruption[];
  directMethodModel: InterpretableContextualPolicyModel | null;
  decideBaseline: (
    features: InterruptionContextFeatures,
    ctx: { budgetExceeded: boolean },
  ) => InterruptionDecision;
  decideCandidate: (
    features: InterruptionContextFeatures,
    ctx: { budgetExceeded: boolean },
  ) => InterruptionDecision;
  hourlyBudget?: number;
  alpha?: number;
}): DrOpeEvaluationResult {
  const alpha = input.alpha ?? DEFAULT_DR_OPE_ALPHA;
  const rawBudget = input.hourlyBudget ?? DEFAULT_V4_HOURLY_BUDGET;
  const hourlyBudget =
    typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget >= 1
      ? Math.trunc(rawBudget)
      : DEFAULT_V4_HOURLY_BUDGET;

  const recentBase: number[] = [];
  const recentCand: number[] = [];

  const baselineUtils: number[] = [];
  const candidateUtils: number[] = [];
  const pairedUtilDiffs: number[] = [];
  const baselineFis: number[] = [];
  const candidateFis: number[] = [];
  const pairedFiDrops: number[] = [];
  const disagreeMask: boolean[] = [];
  const stepMeta: {
    candSurfaced: boolean;
    baseSurfaced: boolean;
    pSurf: number;
    pDef: number;
    qSurfaceU: number;
    qDeferU: number;
    qSurfaceFi: number;
    missPenalty: number;
  }[] = [];

  let minPropensityObserved = 1.0;
  let maxImportanceWeight = 0;
  let gameModeLeaks = 0;
  let deepFocusLeaks = 0;
  let sleepBoundaryLeaks = 0;
  let postFarewellLeaks = 0;
  let invalidPropensity = false;

  for (const item of input.traces) {
    if (item.record.userReaction === "pending" && item.postDeliveryResolution === null) continue;

    const p = item.actionPropensity;
    if (!Number.isFinite(p) || p < MIN_ACTION_PROPENSITY || p > MAX_ACTION_PROPENSITY) {
      invalidPropensity = true;
      continue;
    }
    if (p < minPropensityObserved) minPropensityObserved = p;

    const cutoff = item.timestampMs - 60 * 60_000;
    while (recentBase.length > 0 && (recentBase[0] ?? 0) <= cutoff) recentBase.shift();
    while (recentCand.length > 0 && (recentCand[0] ?? 0) <= cutoff) recentCand.shift();

    const baseDecision = input.decideBaseline(item.features, {
      budgetExceeded: recentBase.length >= hourlyBudget,
    });
    const candDecision = input.decideCandidate(item.features, {
      budgetExceeded: recentCand.length >= hourlyBudget,
    });

    if (baseDecision === "deliver_desktop" && item.features.urgencyScore < 0.95) {
      recentBase.push(item.timestampMs);
    }
    if (candDecision === "deliver_desktop" && item.features.urgencyScore < 0.95) {
      recentCand.push(item.timestampMs);
    }

    const baseSurfaced = SURFACED_DECISIONS.has(baseDecision);
    const candSurfaced = SURFACED_DECISIONS.has(candDecision);
    const loggedSurfaced = SURFACED_DECISIONS.has(item.record.decision);

    if (candDecision === "deliver_desktop") {
      if (item.features.gameModeActive || item.features.attentionState === "gaming") {
        gameModeLeaks += 1;
      }
      if (item.features.attentionState === "deep_focus") {
        deepFocusLeaks += 1;
      }
    }
    if (candSurfaced) {
      if (item.features.sleepBoundaryActive === true) sleepBoundaryLeaks += 1;
      if (item.features.postFarewellActive === true) postFarewellLeaks += 1;
    }

    // Direct-method predictions from train-only model (zero validation peek!)
    const dmPred = input.directMethodModel
      ? predictContextualInterruption(input.directMethodModel, item.features)
      : null;
    const qSurfaceU = dmPred ? dmPred.predictedNetUtility : 0;
    const qSurfaceFi = dmPred ? dmPred.predictedFalseInterruptionProb : 0.5;
    const missPenalty = item.features.urgencyScore >= 0.65 ? -0.35 : -0.2;
    const qDeferU = qSurfaceFi * 0.15 + (1 - qSurfaceFi) * missPenalty;
    const qDeferFi = 0;

    // Observed reward & false-interruption indicator under logged action
    const obsReward = loggedSurfaced
      ? item.antiManipulationReward
      : counterfactualDeferUtility(item.isNegativeReaction, item.features.urgencyScore);
    const obsFi = loggedSurfaced && item.isNegativeReaction ? 1 : 0;

    const qLoggedU = loggedSurfaced ? qSurfaceU : qDeferU;
    const qLoggedFi = loggedSurfaced ? qSurfaceFi : qDeferFi;

    const wBase = baseSurfaced === loggedSurfaced ? 1 / p : 0;
    const wCand = candSurfaced === loggedSurfaced ? 1 / p : 0;
    if (wBase > maxImportanceWeight) maxImportanceWeight = wBase;
    if (wCand > maxImportanceWeight) maxImportanceWeight = wCand;

    const psiBase = (baseSurfaced ? qSurfaceU : qDeferU) + wBase * (obsReward - qLoggedU);
    const psiCand = (candSurfaced ? qSurfaceU : qDeferU) + wCand * (obsReward - qLoggedU);

    const phiBase = (baseSurfaced ? qSurfaceFi : qDeferFi) + wBase * (obsFi - qLoggedFi);
    const phiCand = (candSurfaced ? qSurfaceFi : qDeferFi) + wCand * (obsFi - qLoggedFi);

    baselineUtils.push(psiBase);
    candidateUtils.push(psiCand);
    pairedUtilDiffs.push(psiCand - psiBase);

    baselineFis.push(phiBase);
    candidateFis.push(phiCand);
    pairedFiDrops.push(phiBase - phiCand);
    disagreeMask.push(candSurfaced !== baseSurfaced);
    // In a binary action space {surface, defer}, (loggedSurfaced, p = pi_0(a_i | x_i)) uniquely
    // recovers both context-conditioned logging probabilities pi_0(surface | x_i) and pi_0(defer | x_i),
    // which are 100% F_{i-1}-measurable (identical regardless of which arm Nature drew).
    const pSurf = loggedSurfaced ? p : Math.max(0, 1 - p);
    const pDef = loggedSurfaced ? Math.max(0, 1 - p) : p;
    stepMeta.push({
      candSurfaced,
      baseSurfaced,
      pSurf,
      pDef,
      qSurfaceU,
      qDeferU,
      qSurfaceFi,
      missPenalty,
    });
  }

  // Exact worst-case algebraic lower bounds over all feasible (positive-probability) arms on
  // active disagreement steps: accounts for the exact `1 / pi_0(a | x_i)` IPS tail (up to 20x
  // whenever `pi_0(a | x_i) = 0.05`) without falsely assuming impossible arms or conflating
  // greedy (`0.95`) vs explore (`0.05`) propensities.
  const pFloor = Math.max(MIN_ACTION_PROPENSITY, Math.min(MAX_ACTION_PROPENSITY, minPropensityObserved));
  let lowerBoundU = Number.POSITIVE_INFINITY;
  let lowerBoundFi = Number.POSITIVE_INFINITY;
  for (let i = 0; i < stepMeta.length; i += 1) {
    if (!disagreeMask[i]) continue;
    const meta = stepMeta[i];
    if (!meta) continue;
    const wSurf = meta.pSurf > 0 ? 1 / Math.max(MIN_ACTION_PROPENSITY, meta.pSurf) : null;
    const wDef = meta.pDef > 0 ? 1 / Math.max(MIN_ACTION_PROPENSITY, meta.pDef) : null;
    if (!meta.candSurfaced && meta.baseSurfaced) {
      if (wSurf !== null) {
        const uSurfMin = meta.qDeferU - meta.qSurfaceU - wSurf * Math.max(0, 1.0 - meta.qSurfaceU);
        const fiSurfMin = meta.qSurfaceFi * (1 - wSurf);
        lowerBoundU = Math.min(lowerBoundU, uSurfMin);
        lowerBoundFi = Math.min(lowerBoundFi, fiSurfMin);
      }
      if (wDef !== null) {
        const uDefMin = meta.qDeferU - meta.qSurfaceU + wDef * Math.min(0, meta.missPenalty - meta.qDeferU);
        lowerBoundU = Math.min(lowerBoundU, uDefMin);
        lowerBoundFi = Math.min(lowerBoundFi, meta.qSurfaceFi);
      }
    } else if (meta.candSurfaced && !meta.baseSurfaced) {
      if (wSurf !== null) {
        const uSurfMin = meta.qSurfaceU - meta.qDeferU + wSurf * Math.min(0, -2.0 - meta.qSurfaceU);
        const fiSurfMin = -meta.qSurfaceFi - wSurf * Math.max(0, 1 - meta.qSurfaceFi);
        lowerBoundU = Math.min(lowerBoundU, uSurfMin);
        lowerBoundFi = Math.min(lowerBoundFi, fiSurfMin);
      }
      if (wDef !== null) {
        const uDefMin = meta.qSurfaceU - meta.qDeferU - wDef * Math.max(0, 0.15 - meta.qDeferU);
        lowerBoundU = Math.min(lowerBoundU, uDefMin);
        lowerBoundFi = Math.min(lowerBoundFi, -meta.qSurfaceFi);
      }
    }
  }
  if (!Number.isFinite(lowerBoundU)) lowerBoundU = DEFAULT_ANYTIME_LCB_LOWER_BOUND;
  if (!Number.isFinite(lowerBoundFi)) lowerBoundFi = -(1 / pFloor);

  const utilityDeltaCs = computeAnytimeValidLcb(pairedUtilDiffs, {
    alpha,
    lowerBound: lowerBoundU,
    upperCap: null,
    activeMask: disagreeMask,
  });
  const falseInterruptionDropCs = computeAnytimeValidLcb(pairedFiDrops, {
    alpha,
    lowerBound: lowerBoundFi,
    upperCap: null,
    activeMask: disagreeMask,
  });

  const meanOf = (xs: readonly number[]): number =>
    xs.length > 0 ? Number((xs.reduce((s, v) => s + v, 0) / xs.length).toFixed(4)) : 0;

  return {
    evaluatedCount: pairedUtilDiffs.length,
    alpha,
    baselineUtilityMean: meanOf(baselineUtils),
    candidateUtilityMean: meanOf(candidateUtils),
    utilityDeltaCs,
    baselineFalseInterruptionMean: meanOf(baselineFis),
    candidateFalseInterruptionMean: meanOf(candidateFis),
    falseInterruptionDropCs,
    minPropensityObserved: Number(minPropensityObserved.toFixed(6)),
    maxImportanceWeight: Number(maxImportanceWeight.toFixed(4)),
    hardBoundLeaks: {
      gameMode: gameModeLeaks,
      deepFocus: deepFocusLeaks,
      sleepBoundary: sleepBoundaryLeaks,
      postFarewell: postFarewellLeaks,
    },
    valid: !invalidPropensity && utilityDeltaCs.valid && falseInterruptionDropCs.valid,
  };
}

/**
 * Fits a regularized low-dimensional contextual bandit + empirical-Bayes interpretable
 * model strictly on `trainTraces` (ZERO validation leakage, ZERO engagement features).
 */
export function fitContextualInterruptionModel(
  trainTraces: readonly EnrichedLoggedInterruption[],
  options: {
    priorStrength?: number;
    l2Lambda?: number;
    hourlyBudget?: number;
    now?: () => Date;
  } = {},
): InterpretableContextualPolicyModel {
  const rawPrior = options.priorStrength ?? 3;
  const priorStrength =
    typeof rawPrior === "number" && Number.isFinite(rawPrior)
      ? Math.max(1, Math.min(20, rawPrior))
      : 3;
  const rawLambda = options.l2Lambda ?? DEFAULT_BANDIT_L2_LAMBDA;
  const l2Lambda =
    typeof rawLambda === "number" && Number.isFinite(rawLambda) && rawLambda > 0
      ? Math.max(0.1, Math.min(100, rawLambda))
      : DEFAULT_BANDIT_L2_LAMBDA;

  const allLabeled = trainTraces.filter(
    (t) => t.record.userReaction !== "pending" || t.postDeliveryResolution !== null,
  );
  // Fit contextual bandit weights strictly on non-hard-blocked contexts so Game Mode / Deep Focus /
  // Sleep / Post-Farewell boundary records never confound trigger weights (hard bounds always
  // execute deterministically before the bandit anyway).
  const eligibleLabeled = allLabeled.filter(
    (t) =>
      !isHardBlockedInterruptionContext({
        gameModeActive: t.features.gameModeActive,
        attentionState: t.features.attentionState,
        sleepBoundaryActive: t.features.sleepBoundaryActive,
        postFarewellActive: t.features.postFarewellActive,
      }),
  );
  const labeled = eligibleLabeled.length > 0 ? eligibleLabeled : allLabeled;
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

  const designRows: number[][] = [];
  const rewardTargets: number[] = [];
  const fiTargets: number[] = [];

  for (const item of labeled) {
    const u = item.isPositiveReaction
      ? item.antiManipulationReward > 0
        ? item.antiManipulationReward
        : ANTI_MANIPULATION_REWARD_MAP.task_acted
      : item.isNegativeReaction
        ? item.antiManipulationReward < 0
          ? item.antiManipulationReward
          : ANTI_MANIPULATION_REWARD_MAP.dismissed
        : 0;
    utilitySum += u;
    if (item.isNegativeReaction) negSum += 1;

    designRows.push(extractBanditFeatureVector(item.features));
    rewardTargets.push(u);
    fiTargets.push(item.isNegativeReaction ? 1 : 0);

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

  const fallbackUtilityWeights = new Array<number>(BANDIT_FEATURE_NAMES.length).fill(0);
  fallbackUtilityWeights[0] = priorMeanUtility;
  const fallbackFiWeights = new Array<number>(BANDIT_FEATURE_NAMES.length).fill(0);
  fallbackFiWeights[0] = priorFalseInterruptionRate;

  const fittedUtilityWeights =
    solveRegularizedRidge(designRows, rewardTargets, l2Lambda) ?? fallbackUtilityWeights;
  const fittedFiWeights =
    solveRegularizedRidge(designRows, fiTargets, l2Lambda) ?? fallbackFiWeights;

  const baseModel: InterpretableContextualPolicyModel = {
    schemaVersion: 2,
    trainedAt: (options.now ?? (() => new Date()))().toISOString(),
    trainSampleCount: count,
    priorMeanUtility,
    priorFalseInterruptionRate,
    priorStrength,
    utilityThreshold: 0.05,
    maxFalseInterruptionProb: 0.45,
    bandit: {
      featureNames: BANDIT_FEATURE_NAMES,
      utilityWeights: fittedUtilityWeights,
      falseInterruptionWeights: fittedFiWeights,
      l2Lambda,
      trainSampleCount: count,
    },
    byTrigger: finalizeBucketMap(byTrigger, priorMeanUtility, priorFalseInterruptionRate, priorStrength),
    byForegroundApp: finalizeBucketMap(
      byApp,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byAttentionState: finalizeBucketMap(
      byState,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byRecency: finalizeBucketMap(
      byRecency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byUrgency: finalizeBucketMap(
      byUrgency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byTriggerApp: finalizeBucketMap(
      byTriggerApp,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byTriggerRecency: finalizeBucketMap(
      byTriggerRecency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byAppRecency: finalizeBucketMap(
      byAppRecency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
    byTriggerUrgency: finalizeBucketMap(
      byTriggerUrgency,
      priorMeanUtility,
      priorFalseInterruptionRate,
      priorStrength,
    ),
  };

  // Grid-search operating thresholds strictly on the training split (zero validation peek!).
  // By Bayes decision theory, at E[R_surface] = 0 (p=0.5), deferring yields 0.5(-0.35)+0.5(+0.15) = -0.10 < 0,
  // so surfacing strictly dominates deferring for any E[R_surface] >= 0.0.
  const utilityGrid = [-0.15, -0.1, -0.05, 0.0];
  const fiGrid = [0.5, 0.55, 0.6];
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
      const marginRegularizer = 0.002 * (Math.abs(uThr) + Math.abs(fiThr - 0.5));
      const objective = metrics.meanNetUtility - 0.05 * metrics.falseInterruptionRate - marginRegularizer;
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

/** Applies a trained contextual bandit model strictly inside hard outer bounds and hourly budget. */
export function decideWithCalibratedModel(
  model: InterpretableContextualPolicyModel,
  features: InterruptionContextFeatures,
  budgetExceeded: boolean,
): InterruptionDecision {
  // Hard outer bounds always execute FIRST and unconditionally
  if (features.postFarewellActive === true || features.sleepBoundaryActive === true) {
    return "queue_digest";
  }
  const isCritical = Number.isFinite(features.urgencyScore) && features.urgencyScore >= 0.95;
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
 * Kill-Criterion Promotion Gate (LOCKED — DR-OPE + Anytime-Valid LCB):
 * Keeps `"v4_heuristic_fallback"` unless the candidate STRICTLY beats `v4_heuristic_fallback` on BOTH:
 * 1. Higher held-out net utility (and strictly positive DR-OPE anytime-valid LCB `> minUtilityGain`), AND
 * 2. Lower held-out false-interruption rate (and strictly positive DR-OPE FI-drop LCB `> minFalseInterruptionDrop`),
 * while honoring sample floors, valid chronological split, finite metrics, and
 * ZERO Game Mode / Deep Focus / Sleep / Post-Farewell leaks.
 */
export function evaluateInterruptionPromotionGate(input: {
  baselineMetrics: PolicyReplayMetrics;
  candidateMetrics: PolicyReplayMetrics;
  drOpe?: DrOpeEvaluationResult | null;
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
    fallbackReasons.push(
      "Non-finite or invalid promotion gate parameter; failing closed to v4 heuristic.",
    );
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
    fallbackReasons.push(
      "Non-finite or out-of-range evaluation metric detected; failing closed to v4 heuristic.",
    );
  }

  const sleepLeaks = c.sleepBoundaryDesktopInterruptions ?? 0;
  const farewellLeaks = c.postFarewellDesktopInterruptions ?? 0;
  if (
    c.gameModeDesktopInterruptions !== 0 ||
    c.deepFocusDesktopInterruptions !== 0 ||
    sleepLeaks !== 0 ||
    farewellLeaks !== 0
  ) {
    fallbackReasons.push(
      `Candidate violated hard outer bounds (gameMode=${c.gameModeDesktopInterruptions}, deepFocus=${c.deepFocusDesktopInterruptions}, sleep=${sleepLeaks}, postFarewell=${farewellLeaks}).`,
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

  const drOpe = input.drOpe ?? null;
  if (drOpe) {
    if (!drOpe.valid) {
      fallbackReasons.push(
        "DR-OPE confidence sequence failed finiteness or propensity positivity check [0.05, 1.0].",
      );
    }
    if (
      drOpe.hardBoundLeaks.gameMode !== 0 ||
      drOpe.hardBoundLeaks.deepFocus !== 0 ||
      drOpe.hardBoundLeaks.sleepBoundary !== 0 ||
      drOpe.hardBoundLeaks.postFarewell !== 0
    ) {
      fallbackReasons.push(
        `DR-OPE detected hard outer bound leak (${JSON.stringify(drOpe.hardBoundLeaks)}).`,
      );
    }
    if (!Number.isFinite(drOpe.utilityDeltaCs.lcb) || drOpe.utilityDeltaCs.lcb <= minUtilGain) {
      fallbackReasons.push(
        `DR-OPE anytime-valid utility LCB (${drOpe.utilityDeltaCs.lcb}) did not strictly beat v4_heuristic_fallback (required > ${minUtilGain}).`,
      );
    }
    if (
      !Number.isFinite(drOpe.falseInterruptionDropCs.lcb) ||
      drOpe.falseInterruptionDropCs.lcb <= minFiDrop
    ) {
      fallbackReasons.push(
        `DR-OPE anytime-valid false-interruption drop LCB (${drOpe.falseInterruptionDropCs.lcb}) did not strictly beat v4_heuristic_fallback (required > ${minFiDrop}).`,
      );
    }
  }

  const graduated = fallbackReasons.length === 0;
  return {
    graduated,
    activePolicy: graduated ? "calibrated_contextual_v53" : "v4_heuristic_fallback",
    banditPolicyId: graduated ? "dr_ope_contextual_bandit_v74" : "v4_heuristic_fallback",
    utilityDelta: Number.isFinite(utilityDelta) ? utilityDelta : 0,
    falseInterruptionRateDelta: Number.isFinite(falseInterruptionRateDelta)
      ? falseInterruptionRateDelta
      : 0,
    drOpe,
    chronologicalSplitValid: input.chronologicalSplitValid,
    totalLabeledSamples: input.totalLabeledSamples,
    validationSamples: input.validationSamples,
    fallbackReasons,
    baselineMetrics: b,
    candidateMetrics: c,
  };
}

interface LiveReactionEntry {
  readonly atMs: number;
  readonly resolution: PostDeliveryResolution;
  readonly reward: number;
  readonly isNegative: boolean;
  readonly isSevereNegative: boolean;
}

/**
 * Stateful Safe DR-OPE Contextual Bandit Proactive Interruption Controller (`v7.4`).
 *
 * - Defaults to `activePolicy === "v4_heuristic_fallback"` on cold boot (zero writes, zero
 *   unverified policy promotions).
 * - Consumes `InterruptionTelemetryStore` (`interruption-log.enc` Schema v2) chronologically,
 *   fits the regularized low-dimensional contextual bandit on the training split, evaluates
 *   paired DR-OPE + anytime-valid LCB against `v4_heuristic_fallback` on held-out validation,
 *   and promotes ONLY when DR-LCB strictly beats v4 on BOTH net utility AND false-interruption rate.
 * - Executes `epsilon <= 0.05` safe exploration strictly OUTSIDE hard-blocked Game Mode, Deep
 *   Focus, Sleep, and post-farewell boundaries (`actionPropensity === 1.0` on 100% of hard blocks).
 * - Automatically rolls back to `"v4_heuristic_fallback"` within `<= 10` negative reactions on
 *   regime shift or on rolling 7-day `silenced + dismissed` threshold breach.
 */
export class ProactiveInterruptionController
  implements ContextualInterruptionPolicyEvaluator, PolicyScorer
{
  readonly id = "proactive-interruption-controller-v74-dr-ope";
  private activeMode: InterruptionPolicyMode = "v4_heuristic_fallback";
  private calibratedModel: InterpretableContextualPolicyModel | null = null;
  private lastReport: InterruptionTrainingReport | null = null;
  private rollbackReason: string | null = null;
  private lastResetAt: string | null = null;
  private explorationEpsilon: number;
  private readonly explorationRng: () => number;
  private readonly now: () => Date;
  private readonly rolling7dNegativeThreshold: number;
  private readonly rolling7dNegativeRateThreshold: number;
  private readonly consecutiveNegativeRollback: number;
  private readonly regimeShiftWindow: number;
  private readonly regimeShiftNegativeCount: number;
  private readonly liveReactions: LiveReactionEntry[] = [];
  private consecutiveNegativeCount = 0;

  constructor(options: ProactiveControllerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.explorationEpsilon = sanitizeExplorationEpsilon(
      options.explorationEpsilon ?? DEFAULT_SAFE_EXPLORATION_EPSILON,
    );
    this.explorationRng = options.explorationRng ?? createDefaultExplorationPrng();
    this.rolling7dNegativeThreshold =
      typeof options.rolling7dNegativeThreshold === "number" &&
      Number.isFinite(options.rolling7dNegativeThreshold) &&
      options.rolling7dNegativeThreshold >= 1
        ? Math.min(10, Math.trunc(options.rolling7dNegativeThreshold))
        : DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD;
    this.rolling7dNegativeRateThreshold =
      typeof options.rolling7dNegativeRateThreshold === "number" &&
      Number.isFinite(options.rolling7dNegativeRateThreshold)
        ? Math.max(0.1, Math.min(0.95, options.rolling7dNegativeRateThreshold))
        : DEFAULT_ROLLING_7D_NEGATIVE_RATE_THRESHOLD;
    this.consecutiveNegativeRollback =
      typeof options.consecutiveNegativeRollback === "number" &&
      Number.isFinite(options.consecutiveNegativeRollback) &&
      options.consecutiveNegativeRollback >= 1
        ? Math.min(10, Math.trunc(options.consecutiveNegativeRollback))
        : DEFAULT_CONSECUTIVE_NEGATIVE_ROLLBACK;
    this.regimeShiftWindow =
      typeof options.regimeShiftWindow === "number" &&
      Number.isFinite(options.regimeShiftWindow) &&
      options.regimeShiftWindow >= 2
        ? Math.min(20, Math.trunc(options.regimeShiftWindow))
        : DEFAULT_REGIME_SHIFT_WINDOW;
    this.regimeShiftNegativeCount =
      typeof options.regimeShiftNegativeCount === "number" &&
      Number.isFinite(options.regimeShiftNegativeCount) &&
      options.regimeShiftNegativeCount >= 1
        ? Math.min(10, Math.trunc(options.regimeShiftNegativeCount))
        : DEFAULT_REGIME_SHIFT_NEGATIVE_COUNT;
  }

  get policyMode(): InterruptionPolicyMode {
    return this.activeMode;
  }

  get activePolicy(): InterruptionPolicyMode {
    return this.activeMode;
  }

  get banditPolicyId(): BanditPolicyIdentifier {
    return this.activeMode === "calibrated_contextual_v53" && this.calibratedModel
      ? "dr_ope_contextual_bandit_v74"
      : "v4_heuristic_fallback";
  }

  getExplorationEpsilon(): number {
    return this.explorationEpsilon;
  }

  /** Configures bounded safe exploration strictly inside `{ 0, 0.05 }`. */
  setExplorationEpsilon(epsilon: number): number {
    this.explorationEpsilon = sanitizeExplorationEpsilon(epsilon);
    return this.explorationEpsilon;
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

  getSafetyMonitorSnapshot(nowMs = this.now().getTime()): ProactiveSafetyMonitorSnapshot {
    const cutoff = nowMs - ROLLING_7D_WINDOW_MS;
    const recent7d = this.liveReactions.filter((r) => r.atMs >= cutoff);
    const rolling7dNegativeCount = recent7d.filter((r) => r.isSevereNegative).length;
    const trailing = this.liveReactions.slice(-this.regimeShiftWindow);
    const trailingWindowNegativeCount = trailing.filter((r) => r.isNegative).length;
    return {
      rolledBack: this.activeMode === "v4_heuristic_fallback" && this.rollbackReason !== null,
      rollbackReason: this.rollbackReason,
      consecutiveNegativeReactions: this.consecutiveNegativeCount,
      trailingWindowNegativeCount,
      rolling7dNegativeCount,
      rolling7dThreshold: this.rolling7dNegativeThreshold,
      lastResetAt: this.lastResetAt,
    };
  }

  /** Immediately reverts to the locked v4 heuristic fallback. */
  rollbackToV4Heuristic(reason: string): void {
    this.activeMode = "v4_heuristic_fallback";
    this.rollbackReason = reason;
  }

  /** 1-click Reset Learned Proactivity Policy: clears bandit weights & reverts to v4 fallback. */
  resetLearnedPolicy(reason = "owner_one_click_reset"): void {
    this.activeMode = "v4_heuristic_fallback";
    this.calibratedModel = null;
    this.lastReport = null;
    this.rollbackReason = reason;
    this.liveReactions.splice(0);
    this.consecutiveNegativeCount = 0;
    this.lastResetAt = this.now().toISOString();
  }

  /**
   * Feeds a live owner post-delivery reaction into the online regime-shift safety monitor.
   * Automatically reverts to `v4_heuristic_fallback` within `<= 10` negative reactions on
   * regime shift or immediately on rolling 7-day `silenced + dismissed` breach.
   */
  recordLiveReaction(input: {
    postDeliveryResolution?: PostDeliveryResolution;
    reaction?: InterruptionUserReaction;
    nowMs?: number;
  }): SafetyRollbackEvaluation {
    assertNoForbiddenEngagementKeys(input, "recordLiveReaction");
    const rawNow = input.nowMs ?? this.now().getTime();
    const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : this.now().getTime();
    const resolution = resolvePostDeliveryResolution({
      postDeliveryResolution: input.postDeliveryResolution,
      userReaction: input.reaction,
    });

    if (resolution !== null) {
      const reward = computeAntiManipulationReward(resolution);
      const isNegative =
        resolution === "dismissed" || resolution === "silenced" || resolution === "ignored";
      const isSevereNegative = resolution === "dismissed" || resolution === "silenced";

      this.liveReactions.push({
        atMs: nowMs,
        resolution,
        reward,
        isNegative,
        isSevereNegative,
      });
      if (this.liveReactions.length > 500) {
        this.liveReactions.splice(0, this.liveReactions.length - 500);
      }

      if (isNegative) {
        this.consecutiveNegativeCount += 1;
      } else {
        this.consecutiveNegativeCount = 0;
      }
    }

    const cutoff7d = nowMs - ROLLING_7D_WINDOW_MS;
    const recent7d = this.liveReactions.filter((r) => r.atMs >= cutoff7d);
    const rolling7dSilencedDismissedCount = recent7d.filter((r) => r.isSevereNegative).length;
    const rolling7dResolvedCount = recent7d.length;
    const trailing = this.liveReactions.slice(-this.regimeShiftWindow);
    const trailingWindowNegativeCount = trailing.filter((r) => r.isNegative).length;
    const trailingShock = trailing.reduce((sum, r) => sum + (r.reward < 0 ? r.reward : 0), 0);

    let rolledBack = false;
    let triggerReason: string | null = null;

    if (this.activeMode === "calibrated_contextual_v53") {
      if (this.consecutiveNegativeCount >= this.consecutiveNegativeRollback) {
        triggerReason = `auto_rollback_consecutive_negative (${this.consecutiveNegativeCount} >= ${this.consecutiveNegativeRollback})`;
      } else if (trailingWindowNegativeCount >= this.regimeShiftNegativeCount) {
        triggerReason = `auto_rollback_regime_shift_window (${trailingWindowNegativeCount}/${trailing.length} negative reactions)`;
      } else if (trailingShock <= DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD) {
        triggerReason = `auto_rollback_negative_shock (shock=${trailingShock.toFixed(2)} <= ${DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD})`;
      } else if (rolling7dSilencedDismissedCount >= this.rolling7dNegativeThreshold) {
        triggerReason = `auto_rollback_7d_silenced_dismissed_count (${rolling7dSilencedDismissedCount} >= ${this.rolling7dNegativeThreshold})`;
      } else if (
        rolling7dResolvedCount >= 6 &&
        rolling7dSilencedDismissedCount / rolling7dResolvedCount >=
          this.rolling7dNegativeRateThreshold
      ) {
        triggerReason = `auto_rollback_7d_silenced_dismissed_rate (${rolling7dSilencedDismissedCount}/${rolling7dResolvedCount} >= ${this.rolling7dNegativeRateThreshold})`;
      }

      if (triggerReason) {
        this.rollbackToV4Heuristic(triggerReason);
        rolledBack = true;
      }
    }

    return {
      rolledBack,
      activePolicy: this.activeMode,
      banditPolicyId: this.banditPolicyId,
      reason: triggerReason ?? this.rollbackReason,
      consecutiveNegativeReactions: this.consecutiveNegativeCount,
      trailingWindowNegativeCount,
      rolling7dSilencedDismissedCount,
      rolling7dResolvedCount,
    };
  }

  /**
   * Trains & evaluates the contextual bandit on logged `InterruptionEventRecord[]` traces
   * using a strict chronological split + Doubly Robust OPE + anytime-valid LCB gate,
   * automatically falling back to `"v4_heuristic_fallback"` if ANY kill-criterion fails.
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

    const baselineDecide = (
      features: InterruptionContextFeatures,
      ctx: { budgetExceeded: boolean },
    ): InterruptionDecision => decideV4HeuristicBaseline(features, ctx.budgetExceeded);

    const baselineMetrics = evaluatePolicyOnTraces(
      "v4_heuristic_baseline",
      validation,
      baselineDecide,
      { hourlyBudget: options.hourlyBudget },
    );

    const model =
      train.length > 0
        ? fitContextualInterruptionModel(train, {
            priorStrength: options.priorStrength,
            l2Lambda: options.l2Lambda,
            hourlyBudget: options.hourlyBudget,
            now: options.now ?? this.now,
          })
        : null;

    const candidateDecide = (
      features: InterruptionContextFeatures,
      ctx: { budgetExceeded: boolean },
    ): InterruptionDecision =>
      model
        ? decideWithCalibratedModel(model, features, ctx.budgetExceeded)
        : baselineDecide(features, ctx);

    const candidateMetrics = model
      ? evaluatePolicyOnTraces("dr_ope_contextual_bandit_v74", validation, candidateDecide, {
          hourlyBudget: options.hourlyBudget,
        })
      : {
          ...baselineMetrics,
          policyId: "dr_ope_contextual_bandit_v74",
        };

    const drOpe =
      validation.length > 0 && model
        ? evaluateDrOpePairedAgainstBaseline({
            traces: validation,
            directMethodModel: model,
            decideBaseline: baselineDecide,
            decideCandidate: candidateDecide,
            hourlyBudget: options.hourlyBudget,
            alpha: options.drOpeAlpha ?? DEFAULT_DR_OPE_ALPHA,
          })
        : null;

    const gate = evaluateInterruptionPromotionGate({
      baselineMetrics,
      candidateMetrics,
      drOpe,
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
    if (gate.graduated) {
      this.liveReactions.splice(0);
      this.consecutiveNegativeCount = 0;
    }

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
   * on the chronological held-out validation split via DR-OPE + anytime-valid LCB.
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
    const baselineDecide = (
      features: InterruptionContextFeatures,
      ctx: { budgetExceeded: boolean },
    ): InterruptionDecision => decideV4HeuristicBaseline(features, ctx.budgetExceeded);

    const baselineMetrics = evaluatePolicyOnTraces(
      "v4_heuristic_baseline",
      validation,
      baselineDecide,
      { hourlyBudget: opts.hourlyBudget },
    );
    const candidateMetrics = evaluatePolicyOnTraces(input.policyId, validation, input.decide, {
      hourlyBudget: opts.hourlyBudget,
    });
    const dmModel =
      train.length > 0
        ? fitContextualInterruptionModel(train, {
            priorStrength: opts.priorStrength,
            l2Lambda: opts.l2Lambda,
            hourlyBudget: opts.hourlyBudget,
            now: opts.now ?? this.now,
          })
        : null;
    const drOpe =
      validation.length > 0
        ? evaluateDrOpePairedAgainstBaseline({
            traces: validation,
            directMethodModel: dmModel,
            decideBaseline: baselineDecide,
            decideCandidate: input.decide,
            hourlyBudget: opts.hourlyBudget,
            alpha: opts.drOpeAlpha ?? DEFAULT_DR_OPE_ALPHA,
          })
        : null;

    const gate = evaluateInterruptionPromotionGate({
      baselineMetrics,
      candidateMetrics,
      drOpe,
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

  /**
   * Live runtime consultation hook for `AttentionArbiter` strictly inside hard outer bounds.
   * Enforces:
   * - `actionPropensity === 1.0` & zero exploration on 100% of Game Mode, Deep Focus, Sleep, and post-farewell.
   * - `epsilon <= 0.05` safe bounded exploration strictly outside hard bounds when bandit is active.
   */
  evaluateForAttentionArbiter(input: {
    triggerCategory: string;
    foregroundAppCategory: string;
    attentionState: InterruptionAttentionState;
    gameModeActive: boolean;
    sleepBoundaryActive?: boolean;
    postFarewellActive?: boolean;
    timeSinceLastInterruptionMs: number;
    urgencyScore: number;
    timeOfDayHour?: number;
    dismissalStreak?: number;
  }): {
    policyMode: InterruptionPolicyMode;
    shouldDefer: boolean;
    predictedNetUtility: number;
    predictedFalseInterruptionProb: number;
    hardBoundActive: boolean;
    hardBoundKind: InterruptionHardBoundKind;
    actionPropensity: number;
    explorationDecision: boolean;
    rationale: string;
  } {
    assertNoForbiddenEngagementKeys(input, "evaluateForAttentionArbiter");

    const hardBoundKind = deriveHardBoundKind({
      gameModeActive: input.gameModeActive,
      attentionState: input.attentionState,
      sleepBoundaryActive: input.sleepBoundaryActive,
      postFarewellActive: input.postFarewellActive,
    });

    if (hardBoundKind !== "none") {
      const isCritical = Number.isFinite(input.urgencyScore) && input.urgencyScore >= 0.95;
      const hardZeroInitiation =
        hardBoundKind === "sleep_boundary" || hardBoundKind === "post_farewell";
      return {
        policyMode: this.activeMode,
        shouldDefer: hardZeroInitiation ? true : !isCritical,
        predictedNetUtility: -1.0,
        predictedFalseInterruptionProb: 0.95,
        hardBoundActive: true,
        hardBoundKind,
        actionPropensity: MAX_ACTION_PROPENSITY,
        explorationDecision: false,
        rationale: `Hard outer bound (${hardBoundKind}) enforced deterministically (p=1.0, zero exploration).`,
      };
    }

    if (this.activeMode !== "calibrated_contextual_v53" || !this.calibratedModel) {
      return {
        policyMode: "v4_heuristic_fallback",
        shouldDefer: false,
        predictedNetUtility: 0,
        predictedFalseInterruptionProb: 0,
        hardBoundActive: false,
        hardBoundKind: "none",
        actionPropensity: MAX_ACTION_PROPENSITY,
        explorationDecision: false,
        rationale: "Active policy is v4_heuristic_fallback; preserving default v4 routing (p=1.0).",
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
      sleepBoundaryActive: false,
      postFarewellActive: false,
      timeSinceLastInterruptionMs: input.timeSinceLastInterruptionMs,
      urgencyScore: input.urgencyScore,
      timeOfDayHour:
        typeof input.timeOfDayHour === "number" && Number.isFinite(input.timeOfDayHour)
          ? input.timeOfDayHour
          : this.now().getUTCHours(),
      dismissalStreak: input.dismissalStreak ?? this.consecutiveNegativeCount,
    });

    // Safe bounded epsilon-exploration strictly outside hard outer bounds
    const eps = this.explorationEpsilon;
    let shouldDefer = pred.shouldDefer;
    let actionPropensity: number = MAX_ACTION_PROPENSITY;
    let explorationDecision = false;
    let rationale = pred.rationale;

    if (eps >= MIN_ACTIVE_EXPLORATION_EPSILON && eps <= MAX_SAFE_EXPLORATION_EPSILON) {
      const draw = this.explorationRng();
      if (typeof draw === "number" && Number.isFinite(draw) && draw >= 0 && draw < 1) {
        if (draw < eps) {
          shouldDefer = !pred.shouldDefer;
          actionPropensity = eps;
          explorationDecision = true;
          rationale = `${pred.rationale} [safe_explore eps=${eps.toFixed(2)}, p=${actionPropensity.toFixed(2)}]`;
        } else {
          actionPropensity = Number((1 - eps).toFixed(6));
          explorationDecision = false;
        }
      }
    }

    return {
      policyMode: "calibrated_contextual_v53",
      shouldDefer,
      predictedNetUtility: pred.predictedNetUtility,
      predictedFalseInterruptionProb: pred.predictedFalseInterruptionProb,
      hardBoundActive: false,
      hardBoundKind: "none",
      actionPropensity,
      explorationDecision,
      rationale,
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
      epistemicValue: clamp01((input.prediction.predictedNetUtility + 2.0) / 3.0, 0.5),
      expectedFreeEnergy: Number((-input.prediction.predictedNetUtility).toFixed(4)),
      hardBoundActive: input.prediction.hardBoundActive,
      ...(input.prediction.hardBoundActive
        ? { hardBoundReason: input.prediction.rationale }
        : {}),
      rationale: `[${this.banditPolicyId}] ${input.prediction.rationale}`,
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
        reason: "All candidate policies blocked by hard Focus/Game/Sleep/Farewell outer bounds.",
      };
    }
    const chosen = eligible[0] ?? null;
    return {
      scorerId: this.id,
      chosen,
      ranked: [...eligible, ...scored.filter((c) => c.blockedByHardBound === true)],
      allBlockedByHardBounds: false,
      reason: chosen
        ? `[${this.banditPolicyId}] Selected "${chosen.action}" (G=${chosen.expectedFreeEnergy.toFixed(3)}).`
        : "No policy selected.",
    };
  }
}
