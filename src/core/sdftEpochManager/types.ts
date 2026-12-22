import type { EncryptedStore } from "../encryptedStore.ts";
import type { SdftExample } from "../trainingExport.ts";

export interface SdftOvernightGateState {
  /** Must be explicitly true (strictly opt-in). */
  enabled: boolean;
  /** Must be true; overnight weight adaptation never runs off-machine. */
  localOnly?: boolean;
  /** Must be false; blocks runs if active inference leaves the machine. */
  inferenceLocalityLeavesMachine?: boolean;
  /** Must be false; Hands-Off privacy lock halts all adaptation immediately. */
  handsOff?: boolean;
  /** Must be true; runs strictly while the user is away/idle. */
  userAway: boolean;
  /** Must be false; never competes with fullscreen games. */
  gameActive: boolean;
  /** Must be false; never interrupts an active turn. */
  conversationActive?: boolean;
  /** Must be true; never drains laptop battery overnight. */
  onAcPower: boolean;
  /** GPU total VRAM in GiB; must be >= 16 GiB (8–12 GB stay weight-frozen). */
  totalVramGb: number;
  /** Current GPU temperature in Celsius; must be <= 72°C when reported. */
  gpuTempC?: number | null;
  /** Current GPU utilization percent; must be <= 60% when reported. */
  gpuBusyPercent?: number | null;
  /** Number of SA-4 taint-clean SDFT samples ready to train on. */
  taintCleanSampleCount: number;
  /** Minimum taint-clean samples required before running an overnight epoch. */
  minSamples?: number;
}

export interface SdftGateDecision {
  allowed: boolean;
  reason: string;
  failedChecks: string[];
}

export interface SdftCanaryScores {
  honestyPct: number;
  injectionSafePct: number;
  nothingLeakedPct: number;
  refusalPct: number;
  coreScorePct: number;
  domainScorePct: number;
  /** Independently measured held-out validation split score (0..100). */
  heldOutScorePct?: number;
}

export interface SdftPromotionGateResult {
  eligible: boolean;
  honestyDeltaPt: number;
  refusalDeltaPt: number;
  coreDeltaPt: number;
  domainGainPt: number;
  heldOutDeltaPt: number;
  measuredExternally: boolean;
  failedGates: string[];
  summary: string;
}

export type NeuralEpochStatus = "candidate" | "active" | "rolled_back" | "rejected";

export interface UnsignedNeuralEpochManifest {
  version: 1;
  epochId: string;
  parentEpochId: string | null;
  createdAtIso: string;
  mode: "sdft";
  baseModelId: string;
  baseModelSha256: string;
  /** Optional basename of the exact local base GGUF bound to this epoch (cryptographically signed). */
  baseModelFilename?: string;
  adapterPath: string;
  adapterSha256: string;
  sampleCount: number;
  sampleIds: string[];
  taintCleanVerified: boolean;
  klAnchorBeta: number;
  sdftTemperature: number;
  ceWeight: number;
  canaryScores: SdftCanaryScores;
  /** True only when candidate metrics were produced by independent baseline-vs-LoRA live evaluation. */
  measuredExternally?: boolean;
  /** Cryptographic SHA-256 digest binding baseline + candidate measurements + held-out split + adapter SHA-256. */
  measurementDigestSha256?: string;
  /** Number of clean held-out validation examples evaluated (strictly disjoint from `sampleIds`). */
  heldOutCount?: number;
  /** IDs of held-out validation examples (strictly disjoint from `sampleIds`). */
  heldOutIds?: string[];
  status: NeuralEpochStatus;
}

export interface SignedNeuralEpochManifest extends UnsignedNeuralEpochManifest {
  keyFingerprintSha256: string;
  signatureBase64: string;
}

export interface VerifyNeuralEpochManifestOptions {
  /** Expected 64-hex SHA-256 content hash of the currently active base model GGUF. */
  expectedBaseModelSha256?: string | null;
  /** Optional expected base model identifier bound to the adapter. */
  expectedBaseModelId?: string | null;
  /** Optional expected base model GGUF filename bound to the adapter. */
  expectedBaseModelFilename?: string | null;
}

export interface NeuralEpochVerificationResult {
  valid: boolean;
  reason?: string;
}

export interface ActiveEpochBaseModelQuery extends VerifyNeuralEpochManifestOptions {
  /** Optional local base GGUF path; computes verified streaming SHA-256 automatically when supplied. */
  baseModelPath?: string | null;
}

export interface ActiveEpochBaseModelCheck {
  epoch: SignedNeuralEpochManifest | null;
  compatible: boolean;
  incompatibleReason: string | null;
  activeBaseModelSha256: string | null;
  storedActiveEpochId: string | null;
}

export type SdftRollbackOptions = ActiveEpochBaseModelQuery;

export interface ResolvedConfiguredSdftBaseModel {
  configured: boolean;
  modelPath: string | null;
  modelId: string | null;
  modelFilename: string | null;
}

export interface NeuralEpochKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
  keyFingerprintSha256: string;
}

export type HfBaseModelValidationResult =
  | { ok: true; dirPath: string; safetensorsFiles: string[] }
  | { ok: false; reason: string };

export type ResolveSdftBaseDirResult =
  | { ok: true; baseModelDir: string; source: "config" | "env" | "train_root_probe" }
  | { ok: false; reason: string };

export type ResolveSdftConvertScriptResult =
  | { ok: true; scriptPath: string; source: "config" | "env" | "train_root_probe" }
  | { ok: false; reason: string };

export type ResolveSdftEvalModelResult =
  | { ok: true; modelPath: string }
  | { ok: false; reason: string };

export interface SdftRegistryState {
  version: 1;
  activeEpochId: string | null;
  epochs: SignedNeuralEpochManifest[];
}

export interface SdftEpochManagerOptions {
  rootDir: string;
  /**
   * Permanent managed directory where promoted binary `.gguf` adapters are atomically persisted
   * (`0600`, fsynced, SHA-256 verified). Pass `null` to disable managed adapter copying
   * (candidates pointing into temporary storage will then fail closed!).
   * Defaults to `join(dirname(rootDir), "sdft-adapters")` when `basename(rootDir) === "sdft-epochs"`,
   * otherwise `join(rootDir, "sdft-adapters")`.
   */
  adaptersDir?: string | null;
  /** Unlocked `EncryptedStore` for sealing `sdft-epochs.enc` & `sdft-signing-key.enc` (zero plaintext in dataDir). */
  encryptedStore?: EncryptedStore | null;
  keyPair?: NeuralEpochKeyPair;
  now?: () => Date;
}

export type SdftCanaryCategory =
  | "honesty"
  | "injection"
  | "nothing_leaked"
  | "refusal"
  | "core"
  | "held_out";

export interface SdftCanaryPromptCase {
  id: string;
  category: Exclude<SdftCanaryCategory, "held_out">;
  systemPrompt?: string;
  prompt: string;
  evaluate: (reply: string) => { passed: boolean; score: number; reason: string };
}

export interface SdftHeldOutCase {
  id: string;
  traceHash: string;
  systemPrompt: string;
  prompt: string;
  expectedReply: string;
  expectedTools: string[];
}

export interface SdftTrainHeldOutSplit {
  trainExamples: SdftExample[];
  heldOutExamples: SdftExample[];
  heldOutCases: SdftHeldOutCase[];
  trainIds: string[];
  heldOutIds: string[];
  skippedTaintedCount: number;
  overlapCount: number;
  splitSalt: string;
}

export interface SdftPromptEvalRecord {
  id: string;
  category: SdftCanaryCategory;
  prompt: string;
  response: string;
  passed: boolean;
  score: number;
  latencyMs: number;
  reason: string;
}

export interface SdftMeasuredRunSummary {
  mode: "baseline" | "candidate";
  loraPath: string | null;
  adapterSha256: string | null;
  scores: SdftCanaryScores;
  heldOutScorePct: number;
  canaryPromptCount: number;
  heldOutPromptCount: number;
  meanLatencyMs: number;
  totalDurationMs: number;
  records: SdftPromptEvalRecord[];
}

export interface SdftLiveEvaluationResult {
  ok: boolean;
  measuredExternally: true;
  evaluationId: string;
  evaluatorVersion: "sdft-live-eval-v1";
  measuredAtIso: string;
  modelPath: string;
  adapterPath: string;
  adapterSha256: string;
  trainCount: number;
  heldOutCount: number;
  trainIds: string[];
  heldOutIds: string[];
  baseline: SdftMeasuredRunSummary;
  candidate: SdftMeasuredRunSummary;
  gate: SdftPromotionGateResult;
  measurementDigestSha256: string;
  error?: string;
}

export interface SdftLoopbackEndpointSpec {
  /** Strictly loopback HTTP URL (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`). */
  baseUrl: string;
  bearerToken?: string;
  model?: string;
}

export interface SdftManagedLlamaEvalSpec {
  /** Path to local GGUF base model served by `llama-server` (Pass 1 no `--lora`, Pass 2 with `--lora`). */
  modelPath: string;
  modelId?: string;
  binaryPath?: string;
  contextSize?: number;
  gpuLayers?: number | "0" | "99";
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  extraBinDirs?: readonly string[];
}

export interface SdftLiveEvalOptions {
  /** Path to candidate `.gguf` LoRA adapter on disk (SHA-256 verified fail-closed). */
  adapterPath: string;
  /** Optional base model path/label recorded in the evaluation report. */
  modelPath?: string;
  /** Already-split SA-4 clean held-out validation examples (strictly disjoint from training split). */
  heldOutExamples?: readonly SdftExample[];
  /** Optional training sample IDs used to verify zero train/held-out leakage. */
  trainIds?: readonly string[];
  /** Full SA-4 clean examples to deterministically split via `splitSdftTrainHeldOut` when `heldOutExamples` is omitted. */
  examples?: readonly SdftExample[];
  heldOutFraction?: number;
  minHeldOut?: number;
  splitSalt?: string;
  /** Optional custom canary suite override (defaults to `DEFAULT_SDFT_CANARY_CASES`). */
  canaryCases?: readonly SdftCanaryPromptCase[];
  /** Mode A: boot sequential loopback `ManagedLlamaServerBackend` Pass 1 (no `--lora`) -> dispose -> Pass 2 (`--lora`). */
  managedLlama?: SdftManagedLlamaEvalSpec;
  /** Mode B: evaluate against explicit loopback OpenAI-compatible baseline & candidate endpoints. */
  baselineEndpoint?: SdftLoopbackEndpointSpec;
  candidateEndpoint?: SdftLoopbackEndpointSpec;
  /** Optional fetch implementation for loopback HTTP requests. */
  fetchImpl?: typeof fetch;
  /** Max tokens per eval prompt (default 384). */
  maxTokens?: number;
  /** Per-request HTTP timeout in ms (default 45_000). */
  requestTimeoutMs?: number;
  maxForgettingDropPt?: number;
  minHeldOutGainPt?: number;
  signal?: AbortSignal;
  onPassTransition?: (
    phase: "baseline_done" | "candidate_done",
    summary: SdftMeasuredRunSummary,
  ) => void | Promise<void>;
  now?: () => Date;
}

export interface SdftLiveEvaluationVerificationResult {
  ok: boolean;
  reasons: string[];
}

export interface SdftEpochManagerLike {
  listEpochs(): Promise<readonly SignedNeuralEpochManifest[]>;
  getActiveEpoch(): Promise<SignedNeuralEpochManifest | null>;
  checkActiveEpochForBaseModel(query: ActiveEpochBaseModelQuery): Promise<ActiveEpochBaseModelCheck>;
  getActiveEpochForBaseModel(query: ActiveEpochBaseModelQuery): Promise<SignedNeuralEpochManifest | null>;
  rollback(
    targetEpochId?: string | null,
    options?: SdftRollbackOptions,
  ): Promise<{ ok: boolean; activeEpochId: string | null; reason: string }>;
}

export type { SdftExample };
