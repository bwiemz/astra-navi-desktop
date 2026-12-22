import {
  ANTI_MANIPULATION_REWARD_MAP,
  assertNoForbiddenEngagementKeys,
  deriveHardBoundKind,
  isHardBlockedInterruptionContext,
  MAX_ACTION_PROPENSITY,
  MIN_ACTION_PROPENSITY,
  type InterruptionDecision,
} from "../interruptionTelemetry.ts";
import {
  bucketRecencyMs,
  bucketUrgencyScore,
  clamp01,
  computeAnytimeValidLcbImpl,
  DEFAULT_ANYTIME_LCB_LOWER_BOUND,
  DEFAULT_BANDIT_L2_LAMBDA,
  DEFAULT_DR_OPE_ALPHA,
  DEFAULT_MIN_FALSE_INTERRUPTION_DROP,
  DEFAULT_MIN_TOTAL_SAMPLES,
  DEFAULT_MIN_UTILITY_GAIN,
  DEFAULT_MIN_VALIDATION_SAMPLES,
  DEFAULT_V4_HOURLY_BUDGET,
  dotProductFinite,
  extractBanditFeatureVectorImpl,
  solveRegularizedRidgeImpl,
  SURFACED_DECISIONS,
} from "./math.ts";
import { counterfactualDeferUtility, evaluatePolicyOnTraces } from "./tracesAndReplay.ts";
import type {
  BucketCalibrationStats,
  ContextualPrediction,
  DrOpeEvaluationResult,
  EnrichedLoggedInterruption,
  InterpretableContextualPolicyModel,
  InterruptionContextFeatures,
  InterruptionPromotionGateResult,
  PolicyReplayMetrics,
} from "./types.ts";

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
  const phi = extractBanditFeatureVectorImpl(features);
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

export function evaluateDrOpePairedAgainstBaselineImpl(input: {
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

  const utilityDeltaCs = computeAnytimeValidLcbImpl(pairedUtilDiffs, {
    alpha,
    lowerBound: lowerBoundU,
    upperCap: null,
    activeMask: disagreeMask,
  });
  const falseInterruptionDropCs = computeAnytimeValidLcbImpl(pairedFiDrops, {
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

export function fitContextualInterruptionModelImpl(
  trainTraces: readonly EnrichedLoggedInterruption[],
  options: {
    priorStrength?: number;
    l2Lambda?: number;
    hourlyBudget?: number;
    now?: () => Date;
  },
  featureNames: readonly string[],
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

    designRows.push(extractBanditFeatureVectorImpl(item.features));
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

  const fallbackUtilityWeights = new Array<number>(featureNames.length).fill(0);
  fallbackUtilityWeights[0] = priorMeanUtility;
  const fallbackFiWeights = new Array<number>(featureNames.length).fill(0);
  fallbackFiWeights[0] = priorFalseInterruptionRate;

  const fittedUtilityWeights =
    solveRegularizedRidgeImpl(designRows, rewardTargets, l2Lambda) ?? fallbackUtilityWeights;
  const fittedFiWeights =
    solveRegularizedRidgeImpl(designRows, fiTargets, l2Lambda) ?? fallbackFiWeights;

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
      featureNames,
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

export function evaluateInterruptionPromotionGateImpl(input: {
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
