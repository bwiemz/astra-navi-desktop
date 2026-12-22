import type { InterruptionPolicyMode } from "../epistemicPolicySeam.ts";
import type {
  ForegroundAppCategory,
  InterruptionAttentionState,
  InterruptionEventRecord,
  InterruptionHardBoundKind,
  InterruptionTriggerCategory,
  PostDeliveryResolution,
} from "../interruptionTelemetry.ts";

/**
 * Pure type definitions for `ProactiveInterruptionController` and DR-OPE contextual bandit.
 * Zero runtime imports or exports.
 */

export type BanditPolicyIdentifier = "v4_heuristic_fallback" | "dr_ope_contextual_bandit_v74";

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

export interface LiveReactionEntry {
  readonly atMs: number;
  readonly resolution: PostDeliveryResolution;
  readonly reward: number;
  readonly isNegative: boolean;
  readonly isSevereNegative: boolean;
}
