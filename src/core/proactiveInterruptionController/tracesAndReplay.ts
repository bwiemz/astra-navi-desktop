import {
  ANTI_MANIPULATION_REWARD_MAP,
  computeAntiManipulationReward,
  isHardBlockedInterruptionContext,
  resolvePostDeliveryResolution,
  sanitizeActionPropensity,
  type InterruptionDecision,
  type InterruptionEventRecord,
} from "../interruptionTelemetry.ts";
import {
  bucketRecencyMs,
  bucketUrgencyScore,
  clamp01,
  DEFAULT_TRAIN_FRACTION,
  DEFAULT_V4_HOURLY_BUDGET,
  inferUrgencyScoreFromRecord,
  NEGATIVE_REACTIONS,
  SURFACED_DECISIONS,
} from "./math.ts";
import type {
  EnrichedLoggedInterruption,
  InterruptionContextFeatures,
  PolicyReplayMetrics,
} from "./types.ts";

export function buildCausalChronologicalTracesImpl(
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

export function splitChronologicalTracesImpl(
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

export function counterfactualDeferUtility(isNegative: boolean, urgencyScore: number): number {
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
