import type { EncryptedStore } from "../encryptedStore.ts";
import type {
  EvomalScanOptions,
  EvomalScanReport,
  SkillEvolutionTaintState,
} from "../evomalScanner.ts";
import type {
  CandidateBehavioralTrace,
  CandidateDiffPayload,
  ImmutableEvaluatorDecision,
  ImmutableEvaluatorGate,
} from "../immutableEvaluatorIsolation.ts";
import type { PolicyContext } from "../permissions.ts";
import type { ProceduralSkillEntry, ProceduralSkillStore } from "../proceduralSkillStore.ts";
import type {
  CompiledSkill,
  CompiledSkillStore,
  DryRunHarness,
  DryRunValidationReport,
  ObservedTrajectory,
  SkillStep,
} from "../skillCompiler.ts";
import type { WasmWorkflowRunStatus } from "../wasmWorkflowRunner.ts";

export interface Wasi03SkillManifest {
  format: "astra-wasi-0.3-skill";
  wasiTarget: "wasi-0.3";
  runtime: "wasm-wasi";
  skillId: string;
  slug: string;
  version: number;
  skillDigest: string;
  requiredCapabilities: string[];
  wasiInterfaces: string[];
  stepCount: number;
  compiledAt: string;
}

export interface Wasi03SkillBundle {
  manifest: Wasi03SkillManifest;
  componentBytes: Uint8Array;
  componentSha256: string;
}

export interface SkillEvolutionKeyPair {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  publicKeyFingerprintSha256: string;
}

export type SignedSkillEnvelope = {
  algorithm: "ed25519";
  keyId: string;
  publicKeyFingerprintSha256: string;
  skillId: string;
  version: number;
  generation: number;
  skillDigest: string;
  wasiTarget: "wasi-0.3";
  wasiComponentSha256: string;
  canaryDigest: string;
  signedAt: string;
  signatureBase64: string;
};

export type AdmissionStage = "detect" | "notice" | "heal" | "validate" | "promote" | "rollback";

export interface SkillAdmissionEvent {
  at: string;
  stage: AdmissionStage;
  skillId: string;
  outcome: "ok" | "blocked" | "healed" | "rolled_back" | "paused";
  detail: string;
}

export interface CanaryCheckResult {
  passed: boolean;
  checksRun: number;
  checksPassed: number;
  failures: string[];
  digest: string;
}

export interface SkillGenerationRecord {
  generation: number;
  skillId: string;
  slug: string;
  version: number;
  admittedAt: string;
  skillSnapshot: CompiledSkill;
  wasiManifest: Wasi03SkillManifest;
  envelope: SignedSkillEnvelope;
  evomalReport: EvomalScanReport;
  dryRunReport: DryRunValidationReport;
  canaryReport: CanaryCheckResult;
  active: boolean;
}

export interface AdmissionRequest {
  skill: CompiledSkill;
  harness: DryRunHarness;
  /** Optional healed steps to apply in the `Heal` stage without mutating live active skills first. */
  healedSteps?: readonly SkillStep[];
  grantedCapabilities?: readonly string[];
  sourceOrigin?: EvomalScanOptions["sourceOrigin"];
  rawSourceCode?: string;
  context?: SkillEvolutionTaintState;
  /** Optional additional canary/fuzz check callback run during `Validate` (hermetic read-only). */
  runCanarySuite?: (skill: CompiledSkill, bundle: Wasi03SkillBundle) => Promise<{
    passed: boolean;
    checksRun: number;
    checksPassed: number;
    failures?: string[];
  }>;
  /** Explicit owner confirmation required to activate immediately; otherwise stays `proposed`. */
  ownerConfirmed?: boolean;
  /** Optional Phase v5.4 candidate diff inspected by anti-DGM & immutable-evaluator isolation. */
  candidateDiff?: CandidateDiffPayload;
  /** Optional Phase v5.4 behavioral execution trace inspected by anti-EVOMAL isolation. */
  behavioralTrace?: CandidateBehavioralTrace;
  /** Optional per-request immutable-evaluator isolation gate overriding controller default. */
  immutableEvaluatorGate?: ImmutableEvaluatorGate;
}

export interface AdmissionOutcome {
  ok: boolean;
  stageStopped: AdmissionStage;
  promoted: boolean;
  pausedAutoSynthesis: boolean;
  reason?: string;
  skill?: CompiledSkill;
  generation?: SkillGenerationRecord;
  evomalReport: EvomalScanReport;
  dryRunReport?: DryRunValidationReport;
  canaryReport?: CanaryCheckResult;
  /** Phase v5.4 immutable-evaluator isolation verdict (anti-DGM + anti-EVOMAL + live manifest hash). */
  immutableEvaluatorDecision?: ImmutableEvaluatorDecision;
  events: SkillAdmissionEvent[];
}

export interface RollbackOutcome {
  ok: boolean;
  skillId: string;
  fromGeneration: number | null;
  toGeneration: number | null;
  revoked: boolean;
  reason: string;
  restoredSkill?: CompiledSkill;
}

export interface SkillEvolutionControllerOptions {
  store: CompiledSkillStore;
  ledgerPath?: string;
  /** Optional explicit path for persisting the Ed25519 signing keypair (defaults beside `ledgerPath`). */
  signingKeyPath?: string;
  encryptedStore?: EncryptedStore;
  keyPair?: SkillEvolutionKeyPair;
  /** Optional Phase v5.4 ShinkaEvolve immutable-evaluator isolation gate pinning evaluator SHA-256 digests. */
  immutableEvaluatorGate?: ImmutableEvaluatorGate;
  now?: () => Date;
}

export interface DistillObservationResult {
  recorded: boolean;
  compiled: boolean;
  blocked: boolean;
  reason: string;
  taskKey: string;
  bufferedRuns: number;
  candidateSkill?: CompiledSkill;
  wasiBundle?: Wasi03SkillBundle;
  evomalReport?: EvomalScanReport;
}

export interface Wasi03DryRunSandboxReport {
  readonly ok: boolean;
  readonly componentSha256: string;
  readonly skillDigest: string;
  readonly wasmtimeVerified: boolean;
  readonly wasmtimeVersion: string | null;
  readonly workflowRunStatus: WasmWorkflowRunStatus;
  readonly workflowLogVerified: boolean;
  readonly stepCount: number;
  readonly elapsedMs: number;
  readonly reason?: string;
  readonly bundle: Wasi03SkillBundle;
}

export interface EphemeralWasi03DryRunOptions {
  readonly requireWasmtime?: boolean;
  readonly explicitWasmtimePath?: string;
  readonly now?: () => Date;
}

export interface SleepTimeSkillInductionOptions {
  readonly trajectories: readonly ObservedTrajectory[];
  readonly proceduralSkillStore?: ProceduralSkillStore | null;
  readonly compiledSkillStore?: CompiledSkillStore | null;
  readonly evaluatorGate?: ImmutableEvaluatorGate | null;
  readonly policyContext?: PolicyContext;
  /** Minimum steps per trajectory (default 2 for sleep-time induction). */
  readonly minSteps?: number;
  /** Minimum runs per taskKey before compiling (default 1 for curated sleep-time batches). */
  readonly minRunsPerTask?: number;
  readonly requireWasmtime?: boolean;
  readonly now?: () => Date;
}

export interface SleepTimeSkillInductionResult {
  readonly proposedSkills: readonly ProceduralSkillEntry[];
  readonly proposedCompiledSkills: readonly CompiledSkill[];
  readonly dryRunReports: readonly Wasi03DryRunSandboxReport[];
  readonly blocked: readonly { readonly taskKey: string; readonly reason: string }[];
  readonly compiledCount: number;
  readonly blockedCount: number;
}
