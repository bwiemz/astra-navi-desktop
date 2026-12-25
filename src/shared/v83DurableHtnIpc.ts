import type { LeafWorkerCapability } from "../core/missionEnvelope.ts";
import type { LookaheadRecommendation, LookaheadRiskLevel } from "../core/webDreamerLookahead.ts";

/**
 * Shared IPC contract for Roadmap v8 Phase `v8.3` Track 1:
 * SQLite-WAL Multi-Hour Durable HTN Missions + Ed25519-Signed Verifiable Mission Envelopes
 * + Anti-Meltdown Watchdogs + Advisory `< 800 ms` `WebDreamer`/`WMA` Lookahead.
 */

export const DURABLE_HTN_IPC_CHANNELS = {
  snapshot: "durable-htn:snapshot",
  createMission: "durable-htn:create-mission",
  stepMission: "durable-htn:step-mission",
  resolveApproval: "durable-htn:resolve-approval",
  reconcileMission: "durable-htn:reconcile-mission",
  runLookaheadPreview: "durable-htn:run-lookahead-preview",
  recordLookaheadOutcome: "durable-htn:record-lookahead-outcome",
  resetLookaheadCalibration: "durable-htn:reset-lookahead-calibration",
  runChaosSelfTest: "durable-htn:run-chaos-self-test",
} as const;

export type DurableMissionState =
  | "READY"
  | "RUNNING"
  | "AWAITING_USER_APPROVAL"
  | "PAUSED_THERMAL_GAME_MODE"
  /** A change is staged in a git project and waits for the person to apply it. */
  | "WAITING_FOR_APPLY"
  | "COMPLETED"
  /** Nothing was left to do, or nothing could be done; `haltReason` says why. */
  | "NOTHING_DONE"
  /** A step can't be done as it is written; `haltReason` says why and what to write instead. */
  | "NEEDS_CLEARER_GOAL"
  | "HALTED_ENVELOPE_BUDGET"
  | "HALTED_LOOP_BREAKER"
  | "ENVELOPE_VIOLATION_SUSPENDED"
  | "ABORTED_USER_REJECTED";

export type DurableDagNodeState =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "skipped"
  | "loop_halted"
  | "replan_replaced"
  | "failed"
  | "rejected";

export interface DurableHtnEnvelopeView {
  readonly missionId: string;
  readonly keyId: string;
  readonly canonicalSha256Prefix: string;
  readonly signatureVerified: boolean;
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxLanCalls: number;
  readonly maxRetriesPerNode: number;
  readonly allowedWriteRoots: readonly string[];
  readonly thermalGameModeAutoPause: boolean;
  readonly irreversibilitySuspendGates: boolean;
}

export interface DurableHtnApprovalPreview {
  readonly kind: "file_edit" | "command" | "mixed" | "other";
  readonly targetPaths: readonly string[];
  /** In plain words, what happens when the step is approved. */
  readonly plainSummary?: string;
  /** True when neither a diff nor a command can show what the step does. */
  readonly noPreview?: boolean;
  /** What to know before deciding, such as a value that was not found. */
  readonly notes?: readonly string[];
  /** Files whose content goes into the changed ones. */
  readonly sourcePaths?: readonly string[];
  /** The exact file states the approval is for; anything else is asked about again. */
  readonly changes?: readonly {
    readonly relativePath: string;
    readonly beforeSha256: string | null;
    readonly afterSha256: string;
  }[];
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly exactCommandLine?: string;
  readonly unifiedDiff?: string;
  readonly diffSummary?: string;
  readonly warning?: string;
}

export interface DurableHtnNodeView {
  readonly nodeId: string;
  readonly seq: number;
  readonly title: string;
  readonly capability: LeafWorkerCapability;
  readonly estimatedDurationMs: number;
  readonly state: DurableDagNodeState;
  readonly retries: number;
  readonly maxRetries: number;
  readonly irreversibleGate: boolean;
  readonly approvalStatus: "none" | "pending" | "approved" | "rejected";
  readonly lastOutputSummary: string | null;
  readonly approvalPreview?: DurableHtnApprovalPreview | null;
}

export interface DurableHtnMissionView {
  readonly missionId: string;
  readonly title: string;
  readonly goal: string;
  readonly state: DurableMissionState;
  readonly elapsedVirtualMs: number;
  readonly tokensUsed: number;
  readonly lanCallsUsed: number;
  readonly replanCount: number;
  readonly haltReason: string | null;
  readonly violationDetail: string | null;
  readonly envelope: DurableHtnEnvelopeView;
  readonly nodes: readonly DurableHtnNodeView[];
  readonly pendingApprovalNodeId: string | null;
  readonly pendingApprovalPreview?: DurableHtnApprovalPreview | null;
  readonly idempotencyKeyCount: number;
  readonly sideEffectLedgerCount: number;
  readonly loopBreakerTriggerCount: number;
  readonly updatedAtMs: number;
}

export interface DurableHtnLookaheadPreviewView {
  readonly predictionId: string;
  readonly toolName: string;
  readonly target: string;
  readonly ran: boolean;
  readonly bypassed: boolean;
  readonly bypassReason: string | null;
  readonly riskLevel: LookaheadRiskLevel;
  readonly hazardProbability: number;
  readonly recommendation: LookaheadRecommendation;
  readonly pruningApplied: boolean;
  readonly predictedStateDelta: string;
  readonly predictedConsequences: readonly string[];
  readonly elapsedMs: number;
}

export interface DurableHtnBrierStatusView {
  readonly rollingBrierScore: number | null;
  readonly sampleCount: number;
  readonly windowSize: number;
  readonly threshold: number;
  readonly pruningAutoDisabled: boolean;
  readonly disableReason: string | null;
  readonly calibrationConfidence: number;
}

export interface DurableHtnStorageView {
  readonly sealedFile: "durable-htn-missions.enc";
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly missionCount: number;
  readonly totalSideEffectsLogged: number;
  readonly totalIdempotencyKeys: number;
}

export interface DurableHtnSnapshotView {
  readonly vaultLocked: boolean;
  readonly handsOff: boolean;
  readonly storage: DurableHtnStorageView;
  readonly missions: readonly DurableHtnMissionView[];
  readonly lookaheadCalibration: DurableHtnBrierStatusView;
  readonly lastLookaheadPreview: DurableHtnLookaheadPreviewView | null;
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface DurableHtnCreateMissionRequest {
  readonly title?: string;
  readonly goal?: string;
  readonly maxDurationMs?: number;
  readonly maxTokens?: number;
  readonly maxLanCalls?: number;
  readonly maxRetriesPerNode?: number;
  readonly approvedByUser?: boolean;
  readonly includeIrreversibleSubmitGate?: boolean;
}

export interface DurableHtnResolveApprovalRequest {
  readonly missionId: string;
  readonly nodeId: string;
  readonly decision: "approve" | "reject";
}

export interface DurableHtnLookaheadPreviewRequest {
  readonly toolName?: string;
  readonly actionType?: string;
  readonly irreversible?: boolean;
  readonly egressClass?: string;
  readonly userIntent?: string;
  readonly target?: string;
  readonly expectedTarget?: string;
  readonly a11yLabel?: string;
  readonly pageOrigin?: string;
}

export interface DurableHtnRecordOutcomeRequest {
  readonly predictionId?: string;
  readonly predictedHazardProbability: number;
  readonly actualAdverseOutcome: boolean;
}

export interface DurableHtnActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly missionId?: string;
  readonly snapshot: DurableHtnSnapshotView;
}

export interface DurableHtnWorkbenchBridge {
  getSnapshot(): Promise<DurableHtnSnapshotView>;
  createMission(request?: DurableHtnCreateMissionRequest): Promise<DurableHtnActionResult>;
  stepMission(missionId: string): Promise<DurableHtnActionResult>;
  resolveApproval(request: DurableHtnResolveApprovalRequest): Promise<DurableHtnActionResult>;
  reconcileMission(missionId: string): Promise<DurableHtnActionResult>;
  runLookaheadPreview(request?: DurableHtnLookaheadPreviewRequest): Promise<DurableHtnActionResult>;
  recordLookaheadOutcome(request: DurableHtnRecordOutcomeRequest): Promise<DurableHtnActionResult>;
  resetLookaheadCalibration(): Promise<DurableHtnActionResult>;
  runChaosSelfTest(): Promise<DurableHtnActionResult>;
}
