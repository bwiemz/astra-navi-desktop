import type { FourDeviceLeaseLedger } from "../continuity.ts";
import {
  buildEpistemicDecisionRecord,
  type ContextualInterruptionPolicyEvaluator,
  type EpistemicDecisionRecord,
  type PolicyScorer,
} from "../epistemicPolicySeam.ts";
import { normalizeCategoryKey } from "./constants.ts";
import { deriveAttentionState } from "./signals.ts";
import type {
  AttentionHardBoundKind,
  AttentionItem,
  AttentionRouteDecision,
  AttentionSignals,
  AttentionState,
  CategoryRecord,
  ChannelOption,
} from "./types.ts";

/** Derives the closed-enum delivery channel options mask from signals & continuity presence. */
export function computeAvailableChannelMask(
  signals: AttentionSignals,
  leaseLedger: FourDeviceLeaseLedger,
  nowMs: number,
): readonly ChannelOption[] {
  const channels: ChannelOption[] = ["desktop", "overlay"];
  if (signals.phoneOnLan) channels.push("phone");
  const snap = leaseLedger.snapshot(nowMs);
  for (const ep of snap.endpoints) {
    if (ep.fresh && ep.active) {
      if (ep.endpoint === "phone" && !channels.includes("phone")) channels.push("phone");
      else if (ep.endpoint === "watch" && !channels.includes("watch")) channels.push("watch");
      else if (ep.endpoint === "room_voice_pe" && !channels.includes("room_voice_pe")) {
        channels.push("room_voice_pe");
      }
    }
  }
  return channels;
}

export interface AttentionRouteContext {
  readonly now: () => Date;
  readonly leaseLedger: FourDeviceLeaseLedger;
  readonly categoryState: ReadonlyMap<string, CategoryRecord>;
  readonly recentInterruptions: readonly number[];
  readonly policyScorer: PolicyScorer;
  readonly customPolicyScorerProvided: boolean;
  readonly interruptionController: ContextualInterruptionPolicyEvaluator | null;
  readonly sleepBoundaryActive: boolean;
  readonly postFarewellActive: boolean;
  setLastState(state: AttentionState): void;
  noteReturnBaseline(state: AttentionState, fromObservation: boolean): void;
  cancelPendingAutoFlush(): void;
  noteLineage(item: AttentionItem): boolean;
  pushDigest(item: AttentionItem, stale?: boolean): void;
  getDigestLength(): number;
  recordEpistemic(record: EpistemicDecisionRecord): void;
  recordHardBlock(kind: "game_mode" | "deep_focus" | "sleep_boundary" | "post_farewell"): void;
  isCategoryQuieted(category: string, nowMs: number): boolean;
  isCategoryInBackoff(category: string, nowMs: number): boolean;
  budgetExceeded(nowMs: number): boolean;
  recordInterruption(nowMs: number): void;
}

function maybeDeferWithController(
  ctx: AttentionRouteContext,
  item: AttentionItem,
  signals: AttentionSignals,
  state: AttentionState,
  category: string,
  nowMs: number,
  channelOptionsMask: readonly ChannelOption[],
): {
  deferredDecision: AttentionRouteDecision | null;
  actionPropensity: number;
  explorationDecision: boolean;
} {
  if (
    item.urgency === "critical" ||
    ctx.interruptionController?.policyMode !== "calibrated_contextual_v53"
  ) {
    return { deferredDecision: null, actionPropensity: 1.0, explorationDecision: false };
  }
  const lastInterruptedAt = ctx.recentInterruptions[ctx.recentInterruptions.length - 1];
  const timeSinceLastInterruptionMs =
    lastInterruptedAt !== undefined && nowMs >= lastInterruptedAt
      ? nowMs - lastInterruptedAt
      : 3_600_000;
  const urgencyScore =
    typeof item.epistemicValue === "number" && Number.isFinite(item.epistemicValue)
      ? item.epistemicValue
      : item.urgency === "timely"
        ? 0.7
        : 0.3;
  const catState = ctx.categoryState.get(category);
  const ctxEval = ctx.interruptionController.evaluateForAttentionArbiter({
    triggerCategory: category,
    foregroundAppCategory: signals.activeApp ?? "system_idle",
    attentionState: state,
    gameModeActive: signals.gameActive,
    sleepBoundaryActive: ctx.sleepBoundaryActive || signals.sleepBoundaryActive === true,
    postFarewellActive: ctx.postFarewellActive || signals.postFarewellActive === true,
    timeSinceLastInterruptionMs,
    urgencyScore,
    timeOfDayHour: new Date(nowMs).getUTCHours(),
    dismissalStreak: catState?.dismissalCount ?? 0,
  });
  const actionPropensity =
    typeof ctxEval.actionPropensity === "number" &&
    Number.isFinite(ctxEval.actionPropensity) &&
    ctxEval.actionPropensity >= 0.05 &&
    ctxEval.actionPropensity <= 1.0
      ? ctxEval.actionPropensity
      : 1.0;
  const explorationDecision = !ctxEval.hardBoundActive && ctxEval.explorationDecision === true;
  if (!ctxEval.shouldDefer) {
    return { deferredDecision: null, actionPropensity, explorationDecision };
  }
  ctx.pushDigest(item);
  const ctxRec = buildEpistemicDecisionRecord({
    domain: "attention_arbiter",
    chosenAction: "queue_digest",
    uncertaintyEstimate: ctxEval.predictedFalseInterruptionProb,
    pragmaticRisk: ctxEval.predictedFalseInterruptionProb,
    epistemicValue: urgencyScore,
    expectedFreeEnergy: Number((-ctxEval.predictedNetUtility).toFixed(4)),
    hardBoundActive: ctxEval.hardBoundActive,
    rationale: ctxEval.rationale,
    now: ctx.now,
  });
  ctx.recordEpistemic(ctxRec);
  return {
    deferredDecision: {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: "efe_deferred",
      item,
      epistemicDecision: ctxRec,
      actionPropensity,
      explorationDecision,
      hardBoundKind: ctxEval.hardBoundKind ?? "none",
      channelOptionsMask,
    },
    actionPropensity,
    explorationDecision,
  };
}

export function evaluateAttentionRoute(
  ctx: AttentionRouteContext,
  item: AttentionItem,
  signals: AttentionSignals,
): AttentionRouteDecision {
  const state = deriveAttentionState(signals);
  ctx.setLastState(state);
  ctx.noteReturnBaseline(state, false);
  if (state !== "idle_at_desk") {
    ctx.cancelPendingAutoFlush();
  }
  const nowMs = ctx.now().getTime();
  const category = normalizeCategoryKey(item.category ?? item.kind);
  const channelOptionsMask = computeAvailableChannelMask(signals, ctx.leaseLedger, nowMs);

  // Every routed result is known, whether it is queued, told at once, or quieted. One older
  // than what is known is never told, in any state or urgency: it would reopen a settled build.
  if (ctx.noteLineage(item)) {
    ctx.pushDigest(item, true);
    return {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: "stale_result",
      item,
      actionPropensity: 1.0,
      explorationDecision: false,
      hardBoundKind: "none",
      channelOptionsMask,
    };
  }

  // Phase v7.4 Hard Anti-Manipulation Outer Bounds: Post-Farewell & Sleep boundaries enforce
  // hard-zero proactive initiation unconditionally (deterministic defer, actionPropensity === 1.0).
  const postFarewell = ctx.postFarewellActive || signals.postFarewellActive === true;
  const sleepBoundary = ctx.sleepBoundaryActive || signals.sleepBoundaryActive === true;
  if (postFarewell || sleepBoundary) {
    const hardBoundKind: AttentionHardBoundKind = postFarewell
      ? "post_farewell"
      : "sleep_boundary";
    ctx.recordHardBlock(hardBoundKind);
    ctx.pushDigest(item);
    const hardBoundRec = buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: "queue_digest",
      uncertaintyEstimate: 0,
      pragmaticRisk: 1.0,
      epistemicValue: item.epistemicValue ?? 0.2,
      expectedFreeEnergy: 1.0,
      hardBoundActive: true,
      hardBoundReason: `Hard anti-manipulation outer bound (${hardBoundKind}) enforces zero proactive initiation (p=1.0).`,
      rationale: `Hard ${hardBoundKind} boundary blocked proactive initiation before bandit scoring.`,
      now: ctx.now,
    });
    ctx.recordEpistemic(hardBoundRec);
    return {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: hardBoundKind,
      item,
      epistemicDecision: hardBoundRec,
      actionPropensity: 1.0,
      explorationDecision: false,
      hardBoundKind,
      channelOptionsMask,
    };
  }

  if (item.urgency !== "critical") {
    if (ctx.isCategoryQuieted(category, nowMs)) {
      return {
        state,
        action: "suppress_quieted",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: ctx.getDigestLength(),
        suppressedReason: "quieted_category",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
    if (ctx.isCategoryInBackoff(category, nowMs)) {
      ctx.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: ctx.getDigestLength(),
        suppressedReason: "category_backoff",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
  }

  if (state === "gaming" || state === "deep_focus") {
    const hardBoundKind: AttentionHardBoundKind = state === "gaming" ? "game_mode" : "deep_focus";
    ctx.recordHardBlock(hardBoundKind);
    if (item.urgency === "critical") {
      return {
        state,
        action: "overlay_non_intrusive",
        wakeGpu: false,
        notifyMobile: signals.phoneOnLan,
        queuedDigestSize: ctx.getDigestLength(),
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind,
        channelOptionsMask,
      };
    }
    ctx.pushDigest(item);
    const hardBoundRec = buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: "queue_digest",
      uncertaintyEstimate: 0.5,
      pragmaticRisk: 0.95,
      epistemicValue: item.epistemicValue ?? 0.3,
      expectedFreeEnergy: 0.95,
      hardBoundActive: true,
      hardBoundReason: `Hard outer bound (${state}) prohibited unsolicited desktop interruption.`,
      rationale: `Hard ${state} hush enforced before EFE scoring.`,
      now: ctx.now,
    });
    ctx.recordEpistemic(hardBoundRec);
    return {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: "attention_state",
      item,
      epistemicDecision: hardBoundRec,
      actionPropensity: 1.0,
      explorationDecision: false,
      hardBoundKind,
      channelOptionsMask,
    };
  }

  if (state === "away_from_desk") {
    if (item.urgency === "critical" || item.urgency === "timely") {
      return {
        state,
        action: "route_mobile",
        wakeGpu: false,
        notifyMobile: true,
        queuedDigestSize: ctx.getDigestLength(),
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
    ctx.pushDigest(item);
    return {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: "attention_state",
      item,
      actionPropensity: 1.0,
      explorationDecision: false,
      hardBoundKind: "none",
      channelOptionsMask,
    };
  }

  if (state === "conversational") {
    if (item.urgency === "digestible") {
      ctx.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: ctx.getDigestLength(),
        suppressedReason: "attention_state",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
    if (item.urgency !== "critical" && ctx.budgetExceeded(nowMs)) {
      ctx.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: ctx.getDigestLength(),
        suppressedReason: "hourly_budget",
        item,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
    const convEval = maybeDeferWithController(
      ctx,
      item,
      signals,
      state,
      category,
      nowMs,
      channelOptionsMask,
    );
    if (convEval.deferredDecision) return convEval.deferredDecision;
    if (item.urgency !== "critical") {
      ctx.recordInterruption(nowMs);
    }
    return {
      state,
      action: "deliver_desktop",
      wakeGpu: true,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      item,
      actionPropensity: convEval.actionPropensity,
      explorationDecision: convEval.explorationDecision,
      hardBoundKind: "none",
      channelOptionsMask,
    };
  }

  // idle_at_desk
  if (item.urgency !== "critical" && ctx.budgetExceeded(nowMs)) {
    ctx.pushDigest(item);
    return {
      state,
      action: "queue_digest",
      wakeGpu: false,
      notifyMobile: false,
      queuedDigestSize: ctx.getDigestLength(),
      suppressedReason: "hourly_budget",
      item,
      actionPropensity: 1.0,
      explorationDecision: false,
      hardBoundKind: "none",
      channelOptionsMask,
    };
  }
  // Strictly INSIDE permitted Focus/Game/Budget outer bounds: evaluate EFE PolicyScorer.
  // Can ONLY defer low-value/high-cost items to digest; never bypasses any hard block above.
  const hasExplicitEfeInputs =
    ctx.customPolicyScorerProvided ||
    item.epistemicValue !== undefined ||
    item.interruptionCost !== undefined;
  let epistemicDecision: EpistemicDecisionRecord | undefined;
  if (item.urgency !== "critical" && hasExplicitEfeInputs) {
    const efe = ctx.policyScorer.scorePolicies([
      {
        id: "deliver_desktop",
        action: "deliver_desktop",
        pragmaticRisk: item.interruptionCost ?? 0.25,
        epistemicValue: item.epistemicValue ?? (item.urgency === "timely" ? 0.65 : 0.45),
      },
      {
        id: "queue_digest",
        action: "queue_digest",
        pragmaticRisk: item.urgency === "timely" ? 0.35 : 0.15,
        epistemicValue: 0.2,
      },
    ]);
    const chosen = efe.chosen;
    epistemicDecision = buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: chosen?.action ?? "deliver_desktop",
      uncertaintyEstimate: 1 - (item.epistemicValue ?? 0.5),
      pragmaticRisk: chosen?.pragmaticRisk ?? 0.25,
      epistemicValue: chosen?.epistemicValue ?? 0.5,
      expectedFreeEnergy: chosen?.expectedFreeEnergy ?? 0,
      hardBoundActive: false,
      rationale: efe.reason,
      now: ctx.now,
    });
    ctx.recordEpistemic(epistemicDecision);
    if (chosen?.action === "queue_digest") {
      ctx.pushDigest(item);
      return {
        state,
        action: "queue_digest",
        wakeGpu: false,
        notifyMobile: false,
        queuedDigestSize: ctx.getDigestLength(),
        suppressedReason: "efe_deferred",
        item,
        epistemicDecision,
        actionPropensity: 1.0,
        explorationDecision: false,
        hardBoundKind: "none",
        channelOptionsMask,
      };
    }
  }
  const idleEval = maybeDeferWithController(
    ctx,
    item,
    signals,
    state,
    category,
    nowMs,
    channelOptionsMask,
  );
  if (idleEval.deferredDecision) return idleEval.deferredDecision;
  if (item.urgency !== "critical") {
    ctx.recordInterruption(nowMs);
  }
  return {
    state,
    action: "deliver_desktop",
    wakeGpu: true,
    notifyMobile: false,
    queuedDigestSize: ctx.getDigestLength(),
    item,
    actionPropensity: idleEval.actionPropensity,
    explorationDecision: idleEval.explorationDecision,
    hardBoundKind: "none",
    channelOptionsMask,
    ...(epistemicDecision ? { epistemicDecision } : {}),
  };
}
