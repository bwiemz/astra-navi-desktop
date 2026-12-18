/**
 * Shared IPC contracts for Phase v7.4 Track 1 Settings *Proactivity & Adaptation*
 * (`src/shared/v74ProactivityIpc.ts`).
 *
 * Strictly pure TypeScript types + channel constants (zero `"electron"` or Node runtime imports).
 */

export const PROACTIVITY_V7_IPC_CHANNELS = {
  snapshot: "settings:proactivity-v7-snapshot",
  trainAndEvaluate: "settings:proactivity-v7-train",
  resetPolicy: "settings:proactivity-v7-reset",
  setExplorationEpsilon: "settings:proactivity-v7-set-epsilon",
} as const;

export type ProactivityV7ActivePolicy = "v4_heuristic_fallback" | "calibrated_contextual_v53";
export type ProactivityV7BanditPolicyId = "v4_heuristic_fallback" | "dr_ope_contextual_bandit_v74";

export type ProactivityV7ResolutionKey =
  | "task_acted"
  | "acknowledged_brief"
  | "ignored"
  | "dismissed"
  | "silenced";

export interface ProactivityV7RewardRowView {
  readonly resolution: ProactivityV7ResolutionKey;
  readonly label: string;
  readonly weight: number;
  readonly meaning: string;
}

export interface ProactivityV7DrOpeView {
  readonly evaluated: boolean;
  readonly graduated: boolean;
  readonly alpha: number;
  readonly utilityLcb: number | null;
  readonly utilityMeanDelta: number | null;
  readonly utilityUcb: number | null;
  readonly falseInterruptionDropLcb: number | null;
  readonly falseInterruptionMeanDrop: number | null;
  readonly candidateFalseInterruptionRate: number | null;
  readonly baselineFalseInterruptionRate: number | null;
  readonly candidateMeanUtility: number | null;
  readonly baselineMeanUtility: number | null;
  readonly minPropensityObserved: number | null;
  readonly fallbackReasons: readonly string[];
}

export interface ProactivityV7HardBlocksView {
  readonly gameMode: number;
  readonly deepFocus: number;
  readonly sleepBoundary: number;
  readonly postFarewell: number;
  readonly totalHardBlocked: number;
  readonly deterministicPropensityRate: number;
}

export interface ProactivityV7RollbackStatusView {
  readonly rolledBack: boolean;
  readonly rollbackReason: string | null;
  readonly consecutiveNegativeReactions: number;
  readonly trailingWindowNegativeCount: number;
  readonly rolling7dNegativeCount: number;
  readonly rolling7dThreshold: number;
  readonly lastResetAt: string | null;
}

export interface ProactivityV7SnapshotView {
  readonly vaultLocked: boolean;
  readonly schemaVersion: 2;
  readonly activePolicy: ProactivityV7ActivePolicy;
  readonly banditPolicyId: ProactivityV7BanditPolicyId;
  readonly activePolicyLabel: string;
  readonly explorationEpsilon: number;
  readonly maxExplorationEpsilon: number;
  readonly mirrorGainCeiling: number;
  readonly totalTelemetryEvents: number;
  readonly labeledSamples: number;
  readonly drOpe: ProactivityV7DrOpeView;
  readonly antiManipulationRewards: readonly ProactivityV7RewardRowView[];
  readonly forbiddenEngagementKeys: readonly string[];
  readonly hardBlockCounters: ProactivityV7HardBlocksView;
  readonly rollbackStatus: ProactivityV7RollbackStatusView;
  readonly lastTrainedAt: string | null;
}

export interface ProactivityV7ActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: ProactivityV7SnapshotView;
}

export interface ProactivityV7Bridge {
  snapshot(): Promise<ProactivityV7SnapshotView>;
  trainAndEvaluate(): Promise<ProactivityV7ActionResult>;
  resetPolicy(reason?: string): Promise<ProactivityV7ActionResult>;
  setExplorationEpsilon(epsilon: number): Promise<ProactivityV7ActionResult>;
}
