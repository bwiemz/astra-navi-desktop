import { randomBytes } from "node:crypto";
import type { AttentionArbiter } from "../../core/attention.ts";
import { AI_CHAPERONE_MAX_MIRROR_GAIN } from "../../core/evidenceStancePolicy.ts";
import {
  ANTI_MANIPULATION_REWARD_MAP,
  INTERRUPTION_LOG_SCHEMA_VERSION,
  type InterruptionTelemetryStore,
  type InterruptionUserReaction,
  type PostDeliveryResolution,
} from "../../core/interruptionTelemetry.ts";
import {
  DEFAULT_DR_OPE_ALPHA,
  DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
  MAX_SAFE_EXPLORATION_EPSILON,
  type ProactiveInterruptionController,
  sanitizeExplorationEpsilon,
} from "../../core/proactiveInterruptionController.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type {
  ProactivityV7ActionResult,
  ProactivityV7RewardRowView,
  ProactivityV7SnapshotView,
} from "../../shared/v74ProactivityIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v7.4 Track 1 Daemon RPC Controller (`src/daemon/handlers/proactivityV7Handlers.ts`).
 *
 * Strictly zero `"electron"` imports (pure Node daemon layer).
 * Bridges `ProactiveInterruptionController` (DR-OPE contextual bandit + anytime-valid LCB +
 * `epsilon <= 0.05` safe exploration + automatic regime-shift rollback), encrypted
 * `InterruptionTelemetryStore` (`interruption-log.enc` Schema v2), and `AttentionArbiter`
 * hard-block counters into Settings *Proactivity & Adaptation*.
 *
 * Vault-Lock Invariant:
 * - When `isLocked()` is true, `getSnapshot()` returns strictly redacted state (`vaultLocked: true`,
 *   zeroed counts/bounds/reasons, no telemetry reads).
 * - Every mutating RPC (`trainAndEvaluate`, `resetPolicy`, `setExplorationEpsilon`) refuses
 *   fail-closed with `VAULT_LOCKED` while locked.
 */

export const ANTI_MANIPULATION_REWARD_ROWS: readonly ProactivityV7RewardRowView[] = Object.freeze([
  {
    resolution: "task_acted",
    label: "Task acted on",
    weight: ANTI_MANIPULATION_REWARD_MAP.task_acted,
    meaning: "Owner acted directly on the surfaced update",
  },
  {
    resolution: "acknowledged_brief",
    label: "Brief acknowledgement",
    weight: ANTI_MANIPULATION_REWARD_MAP.acknowledged_brief,
    meaning: "Owner briefly acknowledged a helpful notice",
  },
  {
    resolution: "ignored",
    label: "Ignored",
    weight: ANTI_MANIPULATION_REWARD_MAP.ignored,
    meaning: "No interaction within reaction window",
  },
  {
    resolution: "dismissed",
    label: "Dismissed",
    weight: ANTI_MANIPULATION_REWARD_MAP.dismissed,
    meaning: "Owner dismissed the interruption",
  },
  {
    resolution: "silenced",
    label: "Silenced / quieted",
    weight: ANTI_MANIPULATION_REWARD_MAP.silenced,
    meaning: "Owner silenced or quieted the category",
  },
]);

export const FORBIDDEN_ENGAGEMENT_DISPLAY_KEYS: readonly string[] = Object.freeze([
  "turnCount",
  "wordCount",
  "sessionLength",
  "dwellTime",
  "retentionScore",
  "streakDays",
]);

export interface ProactivityV7HandlerDeps {
  readonly isLocked: () => boolean;
  readonly getInterruptionController: () => ProactiveInterruptionController;
  readonly getInterruptionTelemetry: () => InterruptionTelemetryStore | null;
  readonly getAttentionArbiter: () => AttentionArbiter | null;
}

export interface ProactivityV7Controller {
  getSnapshot(): Promise<ProactivityV7SnapshotView>;
  trainAndEvaluate(): Promise<ProactivityV7ActionResult>;
  resetPolicy(reason?: string): Promise<ProactivityV7ActionResult>;
  setExplorationEpsilon(epsilon: number): Promise<ProactivityV7ActionResult>;
  recordLiveReaction(reaction: {
    postDeliveryResolution?: PostDeliveryResolution;
    reaction?: InterruptionUserReaction;
    nowMs?: number;
  }): void;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

/** Creates a cryptographically uniform `[0, 1)` RNG for production safe exploration. */
export function createCryptoExplorationRng(): () => number {
  return () => randomBytes(4).readUInt32BE(0) / 4294967296;
}

/** Builds a strictly vault-locked redacted snapshot exposing only public static safety constants. */
export function buildRedactedProactivityV7Snapshot(): ProactivityV7SnapshotView {
  return {
    vaultLocked: true,
    schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
    activePolicy: "v4_heuristic_fallback",
    banditPolicyId: "v4_heuristic_fallback",
    activePolicyLabel: "Vault Locked (Redacted)",
    explorationEpsilon: 0,
    maxExplorationEpsilon: MAX_SAFE_EXPLORATION_EPSILON,
    mirrorGainCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
    totalTelemetryEvents: 0,
    labeledSamples: 0,
    drOpe: {
      evaluated: false,
      graduated: false,
      alpha: DEFAULT_DR_OPE_ALPHA,
      utilityLcb: null,
      utilityMeanDelta: null,
      utilityUcb: null,
      falseInterruptionDropLcb: null,
      falseInterruptionMeanDrop: null,
      candidateFalseInterruptionRate: null,
      baselineFalseInterruptionRate: null,
      candidateMeanUtility: null,
      baselineMeanUtility: null,
      minPropensityObserved: null,
      fallbackReasons: [],
    },
    antiManipulationRewards: ANTI_MANIPULATION_REWARD_ROWS,
    forbiddenEngagementKeys: FORBIDDEN_ENGAGEMENT_DISPLAY_KEYS,
    hardBlockCounters: {
      gameMode: 0,
      deepFocus: 0,
      sleepBoundary: 0,
      postFarewell: 0,
      totalHardBlocked: 0,
      deterministicPropensityRate: 1.0,
    },
    rollbackStatus: {
      rolledBack: false,
      rollbackReason: null,
      consecutiveNegativeReactions: 0,
      trailingWindowNegativeCount: 0,
      rolling7dNegativeCount: 0,
      rolling7dThreshold: DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
      lastResetAt: null,
    },
    lastTrainedAt: null,
  };
}

export function createProactivityV7Handlers(
  deps: ProactivityV7HandlerDeps,
): ProactivityV7Controller {
  const getSnapshot = async (): Promise<ProactivityV7SnapshotView> => {
    if (deps.isLocked()) {
      return buildRedactedProactivityV7Snapshot();
    }
    const ctrl = deps.getInterruptionController();
    const arbiter = deps.getAttentionArbiter();
    const telemetry = deps.getInterruptionTelemetry();

    let totalTelemetryEvents = 0;
    let labeledSamples = 0;
    let telemetryGameBlocks = 0;
    let telemetryFocusBlocks = 0;
    let telemetrySleepBlocks = 0;
    let telemetryFarewellBlocks = 0;
    let propensityViolations = 0;

    if (telemetry) {
      try {
        const summary = await telemetry.getSummary();
        totalTelemetryEvents = summary.totalEvents;
        labeledSamples = Math.max(0, summary.totalEvents - summary.byReaction.pending);
        telemetryGameBlocks = summary.gameModeEvents;
        telemetryFocusBlocks = summary.deepFocusEvents;
        telemetrySleepBlocks = summary.sleepBoundaryEvents;
        telemetryFarewellBlocks = summary.postFarewellEvents;
        propensityViolations = summary.hardBoundPropensityViolations;
      } catch {
        // Keep zeroed counters fail-closed if encrypted log is temporarily unreadable.
      }
    }

    const arbiterBlocks = arbiter?.getHardBlockCounters();
    const gameMode = Math.max(telemetryGameBlocks, arbiterBlocks?.gameMode ?? 0);
    const deepFocus = Math.max(telemetryFocusBlocks, arbiterBlocks?.deepFocus ?? 0);
    const sleepBoundary = Math.max(telemetrySleepBlocks, arbiterBlocks?.sleepBoundary ?? 0);
    const postFarewell = Math.max(telemetryFarewellBlocks, arbiterBlocks?.postFarewell ?? 0);
    const totalHardBlocked = gameMode + deepFocus + sleepBoundary + postFarewell;
    const deterministicPropensityRate =
      totalHardBlocked > 0
        ? Number(
            Math.max(0, (totalHardBlocked - propensityViolations) / totalHardBlocked).toFixed(4),
          )
        : 1.0;

    const report = ctrl.getLastReport();
    const gate = report?.gate ?? null;
    const dr = gate?.drOpe ?? null;
    const safety = ctrl.getSafetyMonitorSnapshot();
    const banditId = ctrl.banditPolicyId;
    const activePolicyLabel =
      banditId === "dr_ope_contextual_bandit_v74"
        ? "DR-OPE Contextual Bandit (v7.4)"
        : "v4_heuristic_fallback (Locked Safety Baseline)";

    return {
      vaultLocked: false,
      schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
      activePolicy: ctrl.activePolicy,
      banditPolicyId: banditId,
      activePolicyLabel,
      explorationEpsilon: ctrl.getExplorationEpsilon(),
      maxExplorationEpsilon: MAX_SAFE_EXPLORATION_EPSILON,
      mirrorGainCeiling: AI_CHAPERONE_MAX_MIRROR_GAIN,
      totalTelemetryEvents,
      labeledSamples: Math.max(labeledSamples, report?.totalLabeledSamples ?? 0),
      drOpe: {
        evaluated: Boolean(report && dr),
        graduated: gate?.graduated === true,
        alpha: dr?.alpha ?? DEFAULT_DR_OPE_ALPHA,
        utilityLcb: dr && dr.utilityDeltaCs.valid ? dr.utilityDeltaCs.lcb : null,
        utilityMeanDelta: dr && dr.utilityDeltaCs.valid ? dr.utilityDeltaCs.mean : null,
        utilityUcb: dr && dr.utilityDeltaCs.valid ? dr.utilityDeltaCs.ucb : null,
        falseInterruptionDropLcb:
          dr && dr.falseInterruptionDropCs.valid ? dr.falseInterruptionDropCs.lcb : null,
        falseInterruptionMeanDrop:
          dr && dr.falseInterruptionDropCs.valid ? dr.falseInterruptionDropCs.mean : null,
        candidateFalseInterruptionRate: gate ? gate.candidateMetrics.falseInterruptionRate : null,
        baselineFalseInterruptionRate: gate ? gate.baselineMetrics.falseInterruptionRate : null,
        candidateMeanUtility: gate ? gate.candidateMetrics.meanNetUtility : null,
        baselineMeanUtility: gate ? gate.baselineMetrics.meanNetUtility : null,
        minPropensityObserved: dr ? dr.minPropensityObserved : null,
        fallbackReasons: gate ? [...gate.fallbackReasons] : [],
      },
      antiManipulationRewards: ANTI_MANIPULATION_REWARD_ROWS,
      forbiddenEngagementKeys: FORBIDDEN_ENGAGEMENT_DISPLAY_KEYS,
      hardBlockCounters: {
        gameMode,
        deepFocus,
        sleepBoundary,
        postFarewell,
        totalHardBlocked,
        deterministicPropensityRate,
      },
      rollbackStatus: {
        rolledBack: safety.rolledBack,
        rollbackReason: safety.rollbackReason,
        consecutiveNegativeReactions: safety.consecutiveNegativeReactions,
        trailingWindowNegativeCount: safety.trailingWindowNegativeCount,
        rolling7dNegativeCount: safety.rolling7dNegativeCount,
        rolling7dThreshold: safety.rolling7dThreshold,
        lastResetAt: safety.lastResetAt,
      },
      lastTrainedAt: report?.trainedAt ?? null,
    };
  };

  const lockedRefusal = (actionLabel: string): ProactivityV7ActionResult => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: `Refused ${actionLabel}: encrypted vault is locked.`,
    snapshot: buildRedactedProactivityV7Snapshot(),
  });

  const trainAndEvaluate = async (): Promise<ProactivityV7ActionResult> => {
    if (deps.isLocked()) return lockedRefusal("evaluating DR-OPE contextual bandit");
    const telemetry = deps.getInterruptionTelemetry();
    const ctrl = deps.getInterruptionController();
    if (!telemetry) {
      return {
        ok: false,
        code: "TELEMETRY_UNAVAILABLE",
        message: "Encrypted interruption-log.enc store is not active.",
        snapshot: await getSnapshot(),
      };
    }
    const report = await ctrl.trainAndEvaluateFromStore(telemetry);
    const snapshot = await getSnapshot();
    return {
      ok: true,
      code: report.gate.graduated ? "BANDIT_GRADUATED" : "HEURISTIC_FALLBACK_RETAINED",
      message: report.gate.graduated
        ? `DR-OPE contextual bandit graduated (utility LCB=${report.gate.drOpe?.utilityDeltaCs.lcb}, FI-drop LCB=${report.gate.drOpe?.falseInterruptionDropCs.lcb}).`
        : `Retained v4_heuristic_fallback: ${report.gate.fallbackReasons[0] ?? "DR-LCB promotion gate not met."}`,
      snapshot,
    };
  };

  const resetPolicy = async (reason = "owner_one_click_reset"): Promise<ProactivityV7ActionResult> => {
    if (deps.isLocked()) return lockedRefusal("resetting learned proactivity policy");
    const safeReason = withoutSecrets(reason).trim().slice(0, 120) || "owner_one_click_reset";
    const ctrl = deps.getInterruptionController();
    ctrl.resetLearnedPolicy(safeReason);
    const snapshot = await getSnapshot();
    return {
      ok: true,
      code: "POLICY_RESET",
      message: "Reset learned proactivity policy to v4_heuristic_fallback.",
      snapshot,
    };
  };

  const setExplorationEpsilon = async (epsilon: number): Promise<ProactivityV7ActionResult> => {
    if (deps.isLocked()) return lockedRefusal("changing proactivity exploration rate");
    const ctrl = deps.getInterruptionController();
    const applied = ctrl.setExplorationEpsilon(sanitizeExplorationEpsilon(epsilon));
    const snapshot = await getSnapshot();
    return {
      ok: true,
      code: "EXPLORATION_UPDATED",
      message:
        applied > 0
          ? `Bounded safe exploration set to ε=${applied.toFixed(2)} (strictly outside Game/Focus/Sleep/Farewell bounds).`
          : "Safe exploration set to ε=0.00 (fully deterministic p=1.0).",
      snapshot,
    };
  };

  const recordLiveReaction = (reaction: {
    postDeliveryResolution?: PostDeliveryResolution;
    reaction?: InterruptionUserReaction;
    nowMs?: number;
  }): void => {
    if (deps.isLocked()) return;
    deps.getInterruptionController().recordLiveReaction(reaction);
  };

  const releaseLockedCaches = (): void => {
    // Keep policy state fail-safe without leaking cached telemetry across lock cycles.
    deps.getInterruptionTelemetry()?.clearCache();
    const arbiter = deps.getAttentionArbiter();
    arbiter?.cancelPendingAutoFlush();
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "proactivityV7.snapshot": async () => getSnapshot(),
    "proactivityV7.trainAndEvaluate": async () => trainAndEvaluate(),
    "proactivityV7.resetPolicy": async (params) => {
      const reason = typeof params["reason"] === "string" ? params["reason"] : "owner_one_click_reset";
      return resetPolicy(reason);
    },
    "proactivityV7.setExplorationEpsilon": async (params) => {
      const eps = typeof params["epsilon"] === "number" ? params["epsilon"] : 0;
      return setExplorationEpsilon(eps);
    },
  });

  return {
    getSnapshot,
    trainAndEvaluate,
    resetPolicy,
    setExplorationEpsilon,
    recordLiveReaction,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
