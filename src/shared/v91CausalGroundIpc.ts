/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.1` Track 2:
 * Selective `CMI` Causal Memory Gating, Empirical `CausalCompose` Tool-Effect Graph,
 * Inspectable Symbolic Shared-Ground Ledger & Adaptive Anti-Deskilling Agency Slider
 * (`src/shared/v91CausalGroundIpc.ts`).
 *
 * Pure types + channel constants so `src/preload/workbench.ts` keeps 0 `out/preload/chunks/`.
 */

export const CAUSAL_GROUND_IPC_CHANNELS = {
  snapshot: "causal-ground:snapshot",
  upsertEntry: "causal-ground:upsert-entry",
  editEntry: "causal-ground:edit-entry",
  deleteEntry: "causal-ground:delete-entry",
  markSeen: "causal-ground:mark-seen",
  setAgencyMode: "causal-ground:set-agency-mode",
  recordAgencyOutcome: "causal-ground:record-agency-outcome",
  runSelfTest: "causal-ground:run-self-test",
} as const;

export const AGENCY_MODES = ["delegate", "copilot", "socratic_mentor"] as const;
export type AgencyMode = (typeof AGENCY_MODES)[number];

export type ScaffoldingLevel =
  | "autonomous_delegate"
  | "high_guidance"
  | "balanced_copilot"
  | "faded_minimal";

export const SHARED_GROUND_CATEGORIES = [
  "user_seen_artifacts",
  "active_goals",
  "declared_constraints",
  "unseen_agent_findings",
] as const;
export type SharedGroundCategory = (typeof SHARED_GROUND_CATEGORIES)[number];

export type CmiProvenanceTag =
  | "OWNER_DIRECT"
  | "TOOL_VERIFIED"
  | "AGENT_INFERRED"
  | "INDIRECT_DOC"
  | "MCP_EXTERNAL"
  | "WEB_UNTRUSTED";

export type CmiRejectionCode =
  | "NONE"
  | "POISON_INDIRECT_INJECTION"
  | "POISON_SPOOFED_PROVENANCE"
  | "CONTRADICTS_TRUSTED_GROUND"
  | "STALE_CROSS_SESSION_SUPERSEDED"
  | "LOW_PROVENANCE_UNCORROBORATED_DIRECTIVE"
  | "COUNTERFACTUAL_INSTABILITY";

export type CausalComposeProvenance =
  | "tool_execution"
  | "htn_mission"
  | "cow_sandbox"
  | "seeded_prior";

export interface SharedGroundEntryView {
  readonly id: string;
  readonly category: SharedGroundCategory;
  readonly key: string;
  readonly summary: string;
  readonly editable: true;
  readonly deletable: true;
  readonly sourceEventId: string;
  readonly seenByUser: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface CmiRejectionAuditView {
  readonly eventId: string;
  readonly candidateId: string;
  readonly provenanceTag: CmiProvenanceTag;
  readonly rejectionCode: CmiRejectionCode;
  readonly stabilityScore: number;
  readonly latencyMs: number;
  readonly reason: string;
  readonly timestampMs: number;
}

export interface CmiTelemetryView {
  readonly hasSamples: boolean;
  readonly totalEvaluated: number;
  readonly selectiveTriggeredCount: number;
  readonly acceptedCount: number;
  readonly rejectedPoisonCount: number;
  readonly rejectedContradictionCount: number;
  readonly rejectedStaleCount: number;
  readonly rejectedInstabilityCount: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  readonly recentRejections: readonly CmiRejectionAuditView[];
}

export interface CausalComposeEdgeView {
  readonly edgeId: string;
  readonly actionKey: string;
  readonly effectKey: string;
  readonly provenance: CausalComposeProvenance;
  readonly sourceEventId: string;
  readonly observationCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly confidence: number;
  readonly avgLatencyMs: number;
  readonly lastObservedAtMs: number;
}

export interface AgencyTelemetryView {
  readonly agencyMode: AgencyMode;
  readonly scaffoldingLevel: ScaffoldingLevel;
  readonly hasSamples: boolean;
  readonly totalInteractions: number;
  readonly delegatedCount: number;
  readonly unaidedAttemptCount: number;
  readonly unaidedSuccessCount: number;
  readonly cognitiveOffloadingRatio: number | null;
  readonly unaidedAccuracy: number | null;
  readonly scaffoldingFaded: boolean;
  readonly outboundTelemetryBytes: 0;
  readonly lastUpdatedAtMs: number | null;
}

export interface CausalGroundStorageView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly sharedGroundCount: number;
  readonly causalEdgeCount: number;
  readonly cmiAuditCount: number;
  readonly agencyEventCount: number;
}

export interface CausalGroundSnapshotView {
  readonly vaultLocked: boolean;
  readonly agency: AgencyTelemetryView;
  readonly cmi: CmiTelemetryView;
  readonly causalCompose: {
    readonly edgeCount: number;
    readonly totalObservations: number;
    readonly edges: readonly CausalComposeEdgeView[];
  };
  readonly sharedGround: {
    readonly entryCount: number;
    readonly unseenFindingCount: number;
    readonly entries: readonly SharedGroundEntryView[];
  };
  readonly storage: CausalGroundStorageView;
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface SharedGroundUpsertRequest {
  readonly id?: string;
  readonly category: SharedGroundCategory;
  readonly key: string;
  readonly summary: string;
  readonly sourceEventId: string;
  readonly seenByUser?: boolean;
}

export interface SharedGroundEditRequest {
  readonly id: string;
  readonly key?: string;
  readonly summary: string;
  readonly seenByUser?: boolean;
}

export interface AgencyOutcomeRecordRequest {
  readonly mode?: AgencyMode;
  readonly delegated: boolean;
  readonly unaidedAttempt?: boolean;
  readonly unaidedVerified?: boolean;
  readonly taskLabel?: string;
}

export interface CausalGroundActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly entryId?: string;
  readonly snapshot: CausalGroundSnapshotView;
}

export interface CausalGroundWorkbenchBridge {
  getSnapshot(): Promise<CausalGroundSnapshotView>;
  upsertEntry(request: SharedGroundUpsertRequest): Promise<CausalGroundActionResult>;
  editEntry(request: SharedGroundEditRequest): Promise<CausalGroundActionResult>;
  deleteEntry(id: string): Promise<CausalGroundActionResult>;
  markFindingsSeen(ids: readonly string[]): Promise<CausalGroundActionResult>;
  setAgencyMode(mode: AgencyMode): Promise<CausalGroundActionResult>;
  recordAgencyOutcome(request: AgencyOutcomeRecordRequest): Promise<CausalGroundActionResult>;
  runSelfTest(): Promise<CausalGroundActionResult>;
}
