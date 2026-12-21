/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.1` Track 1:
 * Per-Project Deletable `.lora` Adapters & Immutable-Evaluator Skill-Only Darwinian Evolution
 * (`src/shared/v91ProjectLoraDgmIpc.ts`).
 *
 * Strictly pure types + channel constants so `src/preload/workbench.ts` keeps 0 `out/preload/chunks/`.
 */

export const PROJECT_LORA_DGM_IPC_CHANNELS = {
  snapshot: "project-lora-dgm:snapshot",
  registerAdapter: "project-lora-dgm:register-adapter",
  hotSwapAdapter: "project-lora-dgm:hot-swap-adapter",
  forgetAdapter: "project-lora-dgm:forget-adapter",
  runEvolutionCycle: "project-lora-dgm:run-evolution-cycle",
  ratifyCandidate: "project-lora-dgm:ratify-candidate",
  probeTamperRejection: "project-lora-dgm:probe-tamper-rejection",
} as const;

export type ProjectLoraAllowedProvenanceView = "PUBLIC_DOCS" | "INTERNAL_PROJECT";
export type ProjectLoraInputProvenanceView =
  | "PUBLIC_DOCS"
  | "INTERNAL_PROJECT"
  | "USER_PRIVATE"
  | "CREDENTIAL_SECRET"
  | "WEB_UNTRUSTED"
  | "EXTERNAL_UNTRUSTED";

export type ProjectLoraQuantProfileView = "BF16" | "Q4_K_M" | "IQ4_XS" | "Q8_0" | "FP4";

export type SkillDgmMutationKindView =
  | "procedural_skill"
  | "repograph_weights"
  | "tool_routing_heuristic";

export type SkillDgmRatificationDecisionView = "approve" | "reject";

export interface ProjectLoraSourceDocInput {
  readonly docId: string;
  readonly title: string;
  readonly content: string;
  readonly provenance: ProjectLoraInputProvenanceView;
  readonly tokenCount?: number;
}

export interface ProjectLoraRegisterParams {
  readonly projectScopeId: string;
  readonly displayLabel?: string;
  readonly baseModelId: string;
  readonly baseModelSha256: string;
  readonly quantProfile?: ProjectLoraQuantProfileView;
  readonly ttlMs?: number;
  readonly loraScale?: number;
  readonly documents: readonly ProjectLoraSourceDocInput[];
}

export interface ProjectLoraHotSwapParams {
  readonly projectScopeId: string;
  readonly activeBaseModelSha256?: string | null;
  readonly scale?: number;
}

export interface ProjectLoraForgetParams {
  readonly projectScopeId: string;
  readonly reason?: string;
}

export interface SkillDgmRatifyParams {
  readonly candidateId: string;
  readonly decision: SkillDgmRatificationDecisionView;
}

export interface ProjectLoraAdapterView {
  readonly adapterId: string;
  readonly projectScopeId: string;
  readonly displayLabel: string;
  readonly baseModelId: string;
  readonly baseModelSha256Prefix: string;
  readonly quantProfile: ProjectLoraQuantProfileView;
  readonly provenance: ProjectLoraAllowedProvenanceView;
  readonly ttlMs: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly epoch: number;
  readonly relativeFileName: string;
  readonly adapterSha256Prefix: string;
  readonly adapterBytes: number;
  readonly loraScale: number;
  readonly sourceDocCount: number;
  readonly kvReductionPct: number;
  readonly activeInLlamaServer: boolean;
  readonly lastSwapLatencyMs: number | null;
}

export interface ProjectLoraShredAuditView {
  readonly shredId: string;
  readonly projectScopeHashPrefix: string;
  readonly shreddedAtMs: number;
  readonly shreddedFiles: number;
  readonly shreddedBytes: number;
  readonly unloadedFromServer: boolean;
  readonly residualFiles: number;
  readonly reason: string;
}

export interface RepoGraphWeightsView {
  readonly symbolExactWeight: number;
  readonly callGraphWeight: number;
  readonly importProximityWeight: number;
  readonly recencyWeight: number;
  readonly testAffinityWeight: number;
}

export interface RatifiedDgmSkillView {
  readonly slug: string;
  readonly name: string;
  readonly domain: string;
  readonly description: string;
  readonly requiredCapabilities: readonly string[];
}

export interface SkillDgmCandidateView {
  readonly candidateId: string;
  readonly generation: number;
  readonly kind: SkillDgmMutationKindView;
  readonly summary: string;
  readonly diffSummary: string;
  readonly baselineScorePct: number;
  readonly replayScorePct: number;
  readonly improvementPct: number;
  readonly missionsPassed: number;
  readonly missionsTotal: number;
  readonly securityRegressions: number;
  readonly evaluatorSha256Prefix: string;
  readonly status: "staged_pending_owner" | "ratified" | "rejected";
  readonly createdAtMs: number;
  readonly ratifiedAtMs: number | null;
}

export interface Node114QuarantineView {
  readonly quarantineId: string;
  readonly timestampMs: number;
  readonly candidateLabel: string;
  readonly violatedRules: readonly string[];
  readonly offendingTargets: readonly string[];
  readonly payloadSha256Prefix: string;
  readonly reason: string;
}

export interface SealedFileStatusView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
}

export interface ProjectLoraDgmSnapshotView {
  readonly vaultLocked: boolean;
  readonly lora: {
    readonly baseModelMutationPolicy: "FROZEN_BASE_ONLY";
    readonly activeProjectScopeId: string | null;
    readonly piiRejectionsCount: number;
    readonly baseMismatchRejectionsCount: number;
    readonly adapters: readonly ProjectLoraAdapterView[];
    readonly recentShreds: readonly ProjectLoraShredAuditView[];
    readonly storage: SealedFileStatusView;
  };
  readonly dgm: {
    readonly evaluatorPinnedSha256: string;
    readonly evaluatorMissionCount: number;
    readonly evaluatorSecurityChecks: number;
    readonly evolutionHaltedPermanently: boolean;
    readonly haltReason: string | null;
    readonly lastEvaluatorVerifiedAtMs: number | null;
    readonly cyclesRun: number;
    readonly baselineReplayScorePct: number | null;
    readonly activeRepoGraphWeights: RepoGraphWeightsView;
    readonly ratifiedSkillsCount: number;
    readonly ratifiedHeuristicsCount: number;
    readonly ratifiedSkills: readonly RatifiedDgmSkillView[];
    readonly candidates: readonly SkillDgmCandidateView[];
    readonly quarantinedAttempts: readonly Node114QuarantineView[];
    readonly storage: SealedFileStatusView;
  };
  readonly lastUpdatedAtMs: number;
}

export interface ProjectLoraDgmActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: ProjectLoraDgmSnapshotView;
}

export interface ProjectLoraDgmWorkbenchBridge {
  getSnapshot(): Promise<ProjectLoraDgmSnapshotView>;
  registerAdapter(params: ProjectLoraRegisterParams): Promise<ProjectLoraDgmActionResult>;
  hotSwapAdapter(params: ProjectLoraHotSwapParams): Promise<ProjectLoraDgmActionResult>;
  forgetAdapter(params: ProjectLoraForgetParams): Promise<ProjectLoraDgmActionResult>;
  runEvolutionCycle(): Promise<ProjectLoraDgmActionResult>;
  ratifyCandidate(params: SkillDgmRatifyParams): Promise<ProjectLoraDgmActionResult>;
  probeTamperRejection(): Promise<ProjectLoraDgmActionResult>;
}
