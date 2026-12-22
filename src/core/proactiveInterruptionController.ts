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
  assertNoForbiddenEngagementKeys,
  classifyForegroundAppCategory,
  classifyTriggerCategory,
  computeAntiManipulationReward,
  deriveHardBoundKind,
  FOREGROUND_APP_CATEGORY_VALUES,
  MAX_ACTION_PROPENSITY,
  resolvePostDeliveryResolution,
  TRIGGER_CATEGORY_VALUES,
  type InterruptionAttentionState,
  type InterruptionDecision,
  type InterruptionEventRecord,
  type InterruptionHardBoundKind,
  type InterruptionTelemetryStore,
  type InterruptionUserReaction,
  type PostDeliveryResolution,
} from "./interruptionTelemetry.ts";
import {
  BANDIT_ACTIVE_ATTENTION_STATES,
  clamp01,
  computeAnytimeValidLcbImpl,
  createDefaultExplorationPrng,
  DEFAULT_BANDIT_L2_LAMBDA,
  DEFAULT_CONSECUTIVE_NEGATIVE_ROLLBACK,
  DEFAULT_DR_OPE_ALPHA,
  DEFAULT_REGIME_SHIFT_NEGATIVE_COUNT,
  DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD,
  DEFAULT_REGIME_SHIFT_WINDOW,
  DEFAULT_ROLLING_7D_NEGATIVE_RATE_THRESHOLD,
  DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
  DEFAULT_SAFE_EXPLORATION_EPSILON,
  DEFAULT_TRAIN_FRACTION,
  extractBanditFeatureVectorImpl,
  MIN_ACTIVE_EXPLORATION_EPSILON,
  ROLLING_7D_WINDOW_MS,
  solveRegularizedRidgeImpl,
} from "./proactiveInterruptionController/math.ts";
import {
  decideWithCalibratedModel,
  evaluateDrOpePairedAgainstBaselineImpl,
  evaluateInterruptionPromotionGateImpl,
  fitContextualInterruptionModelImpl,
  predictContextualInterruption,
} from "./proactiveInterruptionController/modelAndGate.ts";
import {
  buildCausalChronologicalTracesImpl,
  decideV4HeuristicBaseline,
  evaluatePolicyOnTraces,
  splitChronologicalTracesImpl,
} from "./proactiveInterruptionController/tracesAndReplay.ts";
import type {
  AnytimeValidConfidenceSequence,
  BanditPolicyIdentifier,
  ContextualPrediction,
  DrOpeEvaluationResult,
  EnrichedLoggedInterruption,
  InterpretableContextualPolicyModel,
  InterruptionContextFeatures,
  InterruptionPromotionGateResult,
  InterruptionTrainingReport,
  LiveReactionEntry,
  PolicyReplayMetrics,
  ProactiveControllerOptions,
  ProactiveSafetyMonitorSnapshot,
  SafetyRollbackEvaluation,
  TrainInterruptionControllerOptions,
} from "./proactiveInterruptionController/types.ts";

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

export type {
  AnytimeValidConfidenceSequence,
  BanditPolicyIdentifier,
  BucketCalibrationStats,
  ContextualBanditWeights,
  ContextualPrediction,
  DrOpeEvaluationResult,
  EnrichedLoggedInterruption,
  InterpretableContextualPolicyModel,
  InterruptionContextFeatures,
  InterruptionPromotionGateResult,
  InterruptionRecencyBucket,
  InterruptionTrainingReport,
  InterruptionUrgencyBucket,
  PolicyReplayMetrics,
  ProactiveControllerOptions,
  ProactiveSafetyMonitorSnapshot,
  SafetyRollbackEvaluation,
  TrainInterruptionControllerOptions,
} from "./proactiveInterruptionController/types.ts";

export {
  bucketRecencyMs,
  bucketUrgencyScore,
  DEFAULT_ANYTIME_LCB_LOWER_BOUND,
  DEFAULT_BANDIT_L2_LAMBDA,
  DEFAULT_CONSECUTIVE_NEGATIVE_ROLLBACK,
  DEFAULT_DR_OPE_ALPHA,
  DEFAULT_MIN_FALSE_INTERRUPTION_DROP,
  DEFAULT_MIN_TOTAL_SAMPLES,
  DEFAULT_MIN_UTILITY_GAIN,
  DEFAULT_MIN_VALIDATION_SAMPLES,
  DEFAULT_REGIME_SHIFT_NEGATIVE_COUNT,
  DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD,
  DEFAULT_REGIME_SHIFT_WINDOW,
  DEFAULT_ROLLING_7D_NEGATIVE_RATE_THRESHOLD,
  DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
  DEFAULT_SAFE_EXPLORATION_EPSILON,
  DEFAULT_TRAIN_FRACTION,
  DEFAULT_V4_HOURLY_BUDGET,
  inferUrgencyScoreFromRecord,
  MIN_ACTIVE_EXPLORATION_EPSILON,
  ROLLING_7D_WINDOW_MS,
} from "./proactiveInterruptionController/math.ts";

export {
  decideV4HeuristicBaseline,
  evaluatePolicyOnTraces,
} from "./proactiveInterruptionController/tracesAndReplay.ts";

export {
  decideWithCalibratedModel,
  predictContextualInterruption,
} from "./proactiveInterruptionController/modelAndGate.ts";

/** Hard upper bound on safe exploration probability (`epsilon <= 0.05`) outside hard bounds. */
export const MAX_SAFE_EXPLORATION_EPSILON = 0.05 as const;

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

/**
 * Extracts the strictly closed, fixed-dimension (`29`-dim) contextual bandit feature vector.
 * - Rejects any forbidden engagement/retention key (`turnCount`, `wordCount`, `sessionLength`, etc.).
 * - Guards all numeric inputs with `Number.isFinite` fail-closed defaults.
 */
export function extractBanditFeatureVector(features: InterruptionContextFeatures): number[] {
  return extractBanditFeatureVectorImpl(features);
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
  return solveRegularizedRidgeImpl(designRows, targets, l2Lambda);
}

/**
 * Computes an exact one-sided anytime-valid lower confidence bound `[lcb, ucb]` valid uniformly
 * across stopping times `t >= 1` at level `alpha` (default `0.05`) using a lower-bounded
 * Waudby-Smith–Ramdas / Markov betting supermartingale mixture.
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
  return computeAnytimeValidLcbImpl(samples, options);
}

/**
 * Sorts logged `InterruptionEventRecord` entries strictly chronologically and computes
 * `timeSinceLastInterruptionMs` & `dismissalStreak` causally (zero lookahead from future events).
 */
export function buildCausalChronologicalTraces(
  events: readonly InterruptionEventRecord[],
): EnrichedLoggedInterruption[] {
  return buildCausalChronologicalTracesImpl(events);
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
  return splitChronologicalTracesImpl(traces, trainFraction);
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
  return evaluateDrOpePairedAgainstBaselineImpl(input);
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
  return fitContextualInterruptionModelImpl(trainTraces, options, BANDIT_FEATURE_NAMES);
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
  return evaluateInterruptionPromotionGateImpl(input);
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
