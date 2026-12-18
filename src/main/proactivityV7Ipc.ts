import { ipcMain } from "electron";
import { AI_CHAPERONE_MAX_MIRROR_GAIN } from "../core/evidenceStancePolicy.ts";
import { INTERRUPTION_LOG_SCHEMA_VERSION } from "../core/interruptionTelemetry.ts";
import {
  DEFAULT_DR_OPE_ALPHA,
  DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
  MAX_SAFE_EXPLORATION_EPSILON,
  ProactiveInterruptionController,
  sanitizeExplorationEpsilon,
} from "../core/proactiveInterruptionController.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import {
  ANTI_MANIPULATION_REWARD_ROWS,
  buildRedactedProactivityV7Snapshot,
  FORBIDDEN_ENGAGEMENT_DISPLAY_KEYS,
  type ProactivityV7Controller,
} from "../daemon/handlers/proactivityV7Handlers.ts";
import {
  PROACTIVITY_V7_IPC_CHANNELS,
  type ProactivityV7ActionResult,
  type ProactivityV7SnapshotView,
} from "../shared/v74ProactivityIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.4 Track 1 Settings *Proactivity & Adaptation*
 * (`src/main/proactivityV7Ipc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` strictly enforces `assertSettingsWindow(event)`.
 * - Every mutating handler (`trainAndEvaluate`, `resetPolicy`, `setExplorationEpsilon`)
 *   strictly enforces `assertDataUnlocked(actionLabel)` fail-closed.
 * - Read-only `snapshot` redacts all telemetry counts, DR-OPE bounds, and rollback reasons
 *   whenever `isLocked()` is true (`vaultLocked: true`).
 */

export { PROACTIVITY_V7_IPC_CHANNELS };

export interface ProactivityV7IpcDeps {
  readonly fromSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isLocked?: () => boolean;
  readonly getProactivityV7Controller?: () => ProactivityV7Controller | null;
  readonly getAttachedClient?: () => AttachedDaemonClient | null;
}

function buildStandaloneSnapshot(
  ctrl: ProactiveInterruptionController,
  locked: boolean,
): ProactivityV7SnapshotView {
  if (locked) return buildRedactedProactivityV7Snapshot();
  const safety = ctrl.getSafetyMonitorSnapshot();
  const banditId = ctrl.banditPolicyId;
  return {
    vaultLocked: false,
    schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
    activePolicy: ctrl.activePolicy,
    banditPolicyId: banditId,
    activePolicyLabel:
      banditId === "dr_ope_contextual_bandit_v74"
        ? "DR-OPE Contextual Bandit (v7.4)"
        : "v4_heuristic_fallback (Locked Safety Baseline)",
    explorationEpsilon: ctrl.getExplorationEpsilon(),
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
      rolledBack: safety.rolledBack,
      rollbackReason: safety.rollbackReason,
      consecutiveNegativeReactions: safety.consecutiveNegativeReactions,
      trailingWindowNegativeCount: safety.trailingWindowNegativeCount,
      rolling7dNegativeCount: safety.rolling7dNegativeCount,
      rolling7dThreshold: DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD,
      lastResetAt: safety.lastResetAt,
    },
    lastTrainedAt: null,
  };
}

export function registerProactivityV7Ipc(deps: ProactivityV7IpcDeps): void {
  const standaloneController = new ProactiveInterruptionController();

  const assertSettingsWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromSettingsWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const getSnapshot = async (): Promise<ProactivityV7SnapshotView> => {
    const locked = deps.isLocked?.() === true;
    if (locked) return buildRedactedProactivityV7Snapshot();

    const ctrl = deps.getProactivityV7Controller?.() ?? null;
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return snap.vaultLocked ? buildRedactedProactivityV7Snapshot() : snap;
    }

    const attached = deps.getAttachedClient?.() ?? null;
    if (attached) {
      const snap = await attached.call<ProactivityV7SnapshotView>("proactivityV7.snapshot", {});
      return deps.isLocked?.() === true || snap.vaultLocked
        ? buildRedactedProactivityV7Snapshot()
        : snap;
    }

    return buildStandaloneSnapshot(standaloneController, false);
  };

  const trainAndEvaluate = async (): Promise<ProactivityV7ActionResult> => {
    deps.assertDataUnlocked("evaluating DR-OPE contextual bandit policy");
    const ctrl = deps.getProactivityV7Controller?.() ?? null;
    if (ctrl) return ctrl.trainAndEvaluate();
    const attached = deps.getAttachedClient?.() ?? null;
    if (attached) {
      return attached.call<ProactivityV7ActionResult>("proactivityV7.trainAndEvaluate", {});
    }
    return {
      ok: true,
      code: "HEURISTIC_FALLBACK_RETAINED",
      message: "Retained v4_heuristic_fallback: daemon telemetry store is starting.",
      snapshot: buildStandaloneSnapshot(standaloneController, false),
    };
  };

  const resetPolicy = async (rawReason?: unknown): Promise<ProactivityV7ActionResult> => {
    deps.assertDataUnlocked("resetting learned proactivity policy");
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? rawReason.trim().slice(0, 120)
        : "owner_one_click_reset";
    const ctrl = deps.getProactivityV7Controller?.() ?? null;
    if (ctrl) return ctrl.resetPolicy(reason);
    const attached = deps.getAttachedClient?.() ?? null;
    if (attached) {
      return attached.call<ProactivityV7ActionResult>("proactivityV7.resetPolicy", { reason });
    }
    standaloneController.resetLearnedPolicy(reason);
    return {
      ok: true,
      code: "POLICY_RESET",
      message: "Reset learned proactivity policy to v4_heuristic_fallback.",
      snapshot: buildStandaloneSnapshot(standaloneController, false),
    };
  };

  const setExplorationEpsilon = async (rawEpsilon: unknown): Promise<ProactivityV7ActionResult> => {
    deps.assertDataUnlocked("changing proactivity exploration rate");
    const epsilon = sanitizeExplorationEpsilon(rawEpsilon);
    const ctrl = deps.getProactivityV7Controller?.() ?? null;
    if (ctrl) return ctrl.setExplorationEpsilon(epsilon);
    const attached = deps.getAttachedClient?.() ?? null;
    if (attached) {
      return attached.call<ProactivityV7ActionResult>("proactivityV7.setExplorationEpsilon", {
        epsilon,
      });
    }
    const applied = standaloneController.setExplorationEpsilon(epsilon);
    return {
      ok: true,
      code: "EXPLORATION_UPDATED",
      message:
        applied > 0
          ? `Bounded safe exploration set to ε=${applied.toFixed(2)}.`
          : "Safe exploration set to ε=0.00 (deterministic p=1.0).",
      snapshot: buildStandaloneSnapshot(standaloneController, false),
    };
  };

  ipcMain.handle(PROACTIVITY_V7_IPC_CHANNELS.snapshot, (event) => {
    assertSettingsWindow(event);
    return getSnapshot();
  });

  ipcMain.handle(PROACTIVITY_V7_IPC_CHANNELS.trainAndEvaluate, (event) => {
    assertSettingsWindow(event);
    return trainAndEvaluate();
  });

  ipcMain.handle(PROACTIVITY_V7_IPC_CHANNELS.resetPolicy, (event, rawReason?: unknown) => {
    assertSettingsWindow(event);
    return resetPolicy(rawReason);
  });

  ipcMain.handle(PROACTIVITY_V7_IPC_CHANNELS.setExplorationEpsilon, (event, rawEpsilon: unknown) => {
    assertSettingsWindow(event);
    return setExplorationEpsilon(rawEpsilon);
  });
}
