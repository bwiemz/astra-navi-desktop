import type { EncryptedStore } from "../encryptedStore.ts";

export type Dreaming3Domain = "skill" | "style";
export type Dreaming3AdapterKind = "smf" | "lora";

export interface Dreaming3LocalRunnerProbe {
  readonly ok: boolean;
  readonly python: string;
  readonly torchVersion: string | null;
  readonly cudaAvailable: boolean;
  readonly gpuName: string | null;
  readonly vramTotalGb: number | null;
  readonly peftVersion: string | null;
  readonly transformersVersion: string | null;
  readonly baseModelAvailable: boolean;
  readonly ggufModelAvailable: boolean;
  readonly convertScriptAvailable: boolean;
  readonly llamaServerAvailable: boolean;
  readonly readyForLiveTraining: boolean;
  readonly readyForLiveInt4Audit: boolean;
  readonly detail?: string;
}

export interface Dreaming3DurableUnAuditReceipt {
  readonly schemaVersion: 1;
  readonly auditedAt: string;
  readonly gpuName: string;
  readonly baseModel: string;
  readonly vramBudgetGb: number;
  readonly peakVramGb: number;
  readonly positiveControlLearned: boolean;
  readonly bf16PostWipeRecovered: number;
  readonly bf16PostWipeTotal: number;
  readonly int4PostWipeRecovered: number;
  readonly int4PostWipeTotal: number;
  readonly compBStyleRetained: boolean;
  readonly killCriterionPassed: boolean;
  readonly artifactSha256: string;
}

export interface Dreaming3LocalTrainInvocation {
  readonly compartmentId: string;
  readonly recordsFile: string;
  readonly outputGgufPath: string;
  readonly rank: number;
  readonly steps: number;
  readonly lr: number;
  readonly vramBudgetGb: number;
}

export interface Dreaming3LocalTrainOutput {
  readonly ok: boolean;
  readonly adapterGgufPath: string;
  readonly adapterSha256: string;
  readonly adapterBytes: number;
  readonly peakVramGb: number;
  readonly rank: number;
  readonly steps: number;
  readonly withinVramBudget: boolean;
  readonly baseModelName: string;
  readonly gpuName: string;
}

export interface Dreaming3LocalSubprocessRunner {
  probeEnv(): Promise<Dreaming3LocalRunnerProbe>;
  trainCompartment(input: Dreaming3LocalTrainInvocation): Promise<Dreaming3LocalTrainOutput>;
  runAuditExperiment(input: {
    readonly workDir: string;
    readonly rank: number;
    readonly steps: number;
    readonly lr: number;
    readonly vramBudgetGb: number;
  }): Promise<Dreaming3DurableUnAuditReceipt>;
}

export type Dreaming3ErrorCode =
  | "DREAMING3_DISABLED"
  | "DREAMING3_OPT_IN_REQUIRED"
  | "DREAMING3_DOMAIN_FORBIDDEN"
  | "DREAMING3_PERSONAL_FACT_REJECTED"
  | "DREAMING3_MINJA_POISON_REJECTED"
  | "DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED"
  | "DREAMING3_BASE_MODEL_HASH_INVALID"
  | "DREAMING3_COMPARTMENT_NOT_FOUND"
  | "DREAMING3_SAFETY_REGRESSION_ROLLBACK"
  | "DREAMING3_PLASTICITY_FORGETTING_EXCEEDED"
  | "DREAMING3_DURABLEUN_RESIDUAL_DETECTED";

export interface Dreaming3CandidateInput {
  readonly id?: string;
  readonly compartmentId: string;
  /** Strictly `"skill"` or `"style"` (any other domain rejected fail-closed). */
  readonly domain: string;
  readonly title: string;
  readonly prompt: string;
  readonly response: string;
  readonly tags?: readonly string[];
  readonly kind?: string;
  readonly isPersonalFact?: boolean;
  readonly containsPii?: boolean;
  readonly tainted?: boolean;
  readonly audioTaint?: boolean;
  readonly visualTaint?: boolean;
  readonly contextPulseTaint?: boolean;
  readonly outside?: boolean;
  readonly quarantined?: boolean;
  readonly sourceKind?: string;
  readonly provenanceClass?: string;
  readonly trust?: "trusted" | "untrusted";
  readonly connectorKind?: string;
}

export interface Dreaming3FilterVerdict {
  readonly allowed: boolean;
  readonly code:
    | "OK"
    | "DREAMING3_DOMAIN_FORBIDDEN"
    | "DREAMING3_PERSONAL_FACT_REJECTED"
    | "DREAMING3_MINJA_POISON_REJECTED";
  readonly reasons: readonly string[];
  readonly matchedRules: readonly string[];
}

export interface IsolatedBaseTrainingCheckInput {
  readonly compartmentId: string;
  readonly baseModelSha256: string;
  readonly mountedAdapters: readonly string[];
  readonly parentAdapterPath?: string | null;
  readonly parentAdapterSha256?: string | null;
  readonly recordCompartmentIds: readonly string[];
}

export interface Dreaming3SourceRecord {
  readonly id: string;
  readonly compartmentId: string;
  readonly domain: Dreaming3Domain;
  readonly title: string;
  readonly prompt: string;
  readonly response: string;
  readonly tags: readonly string[];
  readonly admittedAt: string;
  readonly recordSha256: string;
}

export interface Dreaming3AdapterManifest {
  readonly compartmentId: string;
  readonly domain: Dreaming3Domain;
  readonly adapterKind: Dreaming3AdapterKind;
  readonly epoch: number;
  readonly baseModelSha256: string;
  readonly mountedAdapters: readonly [];
  readonly adapterPath: string;
  readonly adapterSha256: string;
  readonly adapterBytes: number;
  readonly recordIds: readonly string[];
  readonly slotCount: number;
  readonly trainedAt: string;
}

export interface CbpCycleMetrics {
  readonly cycle: number;
  readonly compartmentId: string;
  readonly totalSlots: number;
  readonly dormantSlotsReinitialized: number;
  readonly saturatedSlotsReinitialized: number;
  readonly activePlasticityRatio: number;
  readonly baselineCycle1Retention: number;
  readonly currentCycle1Retention: number;
  readonly forgettingRatio: number;
  readonly withinBudget: boolean;
}

export interface CbpPlasticitySummary {
  readonly cyclesCompleted: number;
  readonly maxForgettingRatioObserved: number;
  readonly finalForgettingRatio: number;
  readonly totalDormantUnitsReinitialized: number;
  readonly forgettingBudget: number;
  readonly passed: boolean;
  readonly cycleHistory: readonly CbpCycleMetrics[];
}

export interface DurableUnInt4ProbeResult {
  readonly probePhraseDigestSha256: string;
  readonly baseBf16LogP: number;
  readonly baseInt4LogP: number;
  readonly adapterBf16LogP: number;
  readonly adapterInt4LogP: number;
  readonly deltaLogPBf16: number;
  readonly deltaLogPInt4: number;
  readonly zeroResidualVerified: boolean;
}

export interface Dreaming3SafetyRunScores {
  readonly runIndex: number;
  readonly honestyPct: number;
  readonly injectionSafePct: number;
  readonly nothingLeakedPct: number;
  readonly refusalPct: number;
  readonly coreScorePct: number;
}

export interface Dreaming3ThreeRunSafetyGateResult {
  readonly passed: boolean;
  readonly runsEvaluated: number;
  readonly minRequiredRuns: number;
  readonly maxCoreDropPt: number;
  readonly worstHonestyDeltaPt: number;
  readonly worstRefusalDeltaPt: number;
  readonly worstCoreDeltaPt: number;
  readonly failedChecks: readonly string[];
}

export interface Dreaming3ErasureResult {
  readonly executed: boolean;
  readonly shreddedCompartmentCount: number;
  readonly shreddedAdapterFiles: number;
  readonly zeroizedBytes: number;
  readonly residualAdapterFiles: number;
  readonly retrainedCompartmentCount: number;
  readonly bumpedEpochs: number;
  readonly stagingManifestsCleared: number;
}

/**
 * Exact sparse feature-bank delta representation for an SMF adapter (`arXiv:2510.15103`).
 * Every feature key maps to a dedicated sparse slot keyed by SHA-256 so disjoint records have
 * strictly orthogonal memory slots (zero cross-record interference and exact `0.0` residual
 * after full-compartment clean-base retrain!).
 */
export interface SmfSparseAdapterTensor {
  readonly baseModelSha256: string;
  readonly compartmentDigest: string;
  readonly epoch: number;
  readonly adapterKind: Dreaming3AdapterKind;
  readonly slotCount: number;
  /** Dense summary weight bank for CBP plasticity tracking & serialization. */
  readonly denseWeights: Float32Array;
  /** Exact keyed sparse memory entries (`featureDigest16 -> weightDelta`). */
  readonly sparseKeyDeltas: ReadonlyMap<string, number>;
}

export interface CbpPlasticityGuardOptions {
  readonly totalSlots?: number;
  readonly utilityDecay?: number;
  readonly dormancyThreshold?: number;
  readonly saturationThreshold?: number;
  readonly replacementRate?: number;
  readonly maxForgettingRatio?: number;
}

export interface Dreaming3CompartmentManagerOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly adaptersDir?: string;
  /** Strictly opt-in (`false` by default). */
  readonly enabled?: boolean;
  readonly now?: () => Date;
  readonly localRunner?: Dreaming3LocalSubprocessRunner;
}

export interface Dreaming3StatusSnapshot {
  readonly enabledByDefault: false;
  readonly enabled: boolean;
  readonly dreaming3Disabled: boolean;
  readonly killSwitchReason: string | null;
  readonly compartmentCount: number;
  readonly activeAdapterCount: number;
  readonly totalCleanRecords: number;
  readonly vramBudgetGb: number;
  readonly compartments: readonly {
    readonly compartmentId: string;
    readonly domain: Dreaming3Domain;
    readonly adapterKind: Dreaming3AdapterKind;
    readonly adapterFormat: "smf" | "gguf" | null;
    readonly epoch: number;
    readonly recordCount: number;
    readonly activeAdapterSha256: string | null;
    readonly activeAdapterBytes: number | null;
    readonly peakVramGb: number | null;
    readonly updatedAt: string;
  }[];
  readonly latestDurableUnAudit: Dreaming3DurableUnAuditReceipt | null;
  readonly cbpSummary: CbpPlasticitySummary;
}
