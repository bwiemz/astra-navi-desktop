import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertIsolatedBaseOnlyTraining,
  DREAMING3_ADAPTERS_DIR_NAME,
  DREAMING3_COMPARTMENTS_SEALED_FILE,
} from "./dreaming3Compartments.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { SealedDocument } from "./sealedFile.ts";
import { DEFAULT_SDFT_CANARY_CASES_IMPL } from "./sdftEpochManager/canaryCases.ts";
import { scoreHeldOutResponse as scoreHeldOutResponseImpl } from "./sdftEpochManager/evalScoring.ts";
import {
  DEFAULT_SDFT_CE_WEIGHT,
  DEFAULT_SDFT_HELD_OUT_FRACTION,
  DEFAULT_SDFT_KL_BETA,
  DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS as DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS_IMPL,
  DEFAULT_SDFT_MAX_FORGETTING_DROP_PT,
  DEFAULT_SDFT_MIN_HELD_OUT,
  DEFAULT_SDFT_MIN_SAMPLES,
  DEFAULT_SDFT_TEMP,
  MIN_SDFT_VRAM_GB,
  SDFT_EVALUATOR_VERSION,
  SHA256_HEX_RE,
  baseModelFileIdentity,
  buildSdftStatusForBaseModel as buildSdftStatusForBaseModelImpl,
  canRunOvernightSdft as canRunOvernightSdftImpl,
  canonicalManifestPayload as canonicalManifestPayloadImpl,
  clearVerifiedBaseModelSha256Cache,
  computeVerifiedBaseModelSha256 as computeVerifiedBaseModelSha256Impl,
  evaluateSdftPromotionGate as evaluateSdftPromotionGateImpl,
  generateNeuralEpochKeyPair,
  hashAdapterFile,
  resolveConfiguredSdftBaseModel as resolveConfiguredSdftBaseModelImpl,
  resolveSdftLoraSpecForBaseModel as resolveSdftLoraSpecForBaseModelImpl,
  rollbackSdftEpochForBaseModel as rollbackSdftEpochForBaseModelImpl,
  signNeuralEpochManifest as signNeuralEpochManifestImpl,
  tryComputeVerifiedBaseModelSha256 as tryComputeVerifiedBaseModelSha256Impl,
  verifyNeuralEpochManifestDetailed as verifyNeuralEpochManifestDetailedImpl,
} from "./sdftEpochManager/gatesAndManifest.ts";
import {
  computeSdftMeasurementDigest as computeSdftMeasurementDigestImpl,
  evaluateSdftCandidateLive as evaluateSdftCandidateLiveImpl,
  extractHeldOutCaseFromExample as extractHeldOutCaseFromExampleImpl,
  splitSdftTrainHeldOut as splitSdftTrainHeldOutImpl,
  verifySdftLiveEvaluation as verifySdftLiveEvaluationImpl,
} from "./sdftEpochManager/liveEval.ts";
import {
  buildSdftTrainArgs as buildSdftTrainArgsImpl,
  isPathInsideTemporaryStorage as isPathInsideTemporaryStorageImpl,
  isPathWithinDir,
  resolveSdftConvertGgufScript as resolveSdftConvertGgufScriptImpl,
  resolveSdftEvalBaseGgufModelPath as resolveSdftEvalBaseGgufModelPathImpl,
  resolveSdftTrainingBaseModelDir as resolveSdftTrainingBaseModelDirImpl,
  sanitizeSdftEpochFilename as sanitizeSdftEpochFilenameImpl,
  validateHuggingFaceBaseModelDir as validateHuggingFaceBaseModelDirImpl,
} from "./sdftEpochManager/pathResolution.ts";
import type {
  ActiveEpochBaseModelCheck,
  ActiveEpochBaseModelQuery,
  HfBaseModelValidationResult,
  NeuralEpochKeyPair,
  NeuralEpochStatus,
  NeuralEpochVerificationResult,
  ResolveSdftBaseDirResult,
  ResolveSdftConvertScriptResult,
  ResolveSdftEvalModelResult,
  ResolvedConfiguredSdftBaseModel,
  SdftCanaryCategory,
  SdftCanaryPromptCase,
  SdftCanaryScores,
  SdftEpochManagerOptions,
  SdftExample,
  SdftGateDecision,
  SdftHeldOutCase,
  SdftLiveEvalOptions,
  SdftLiveEvaluationResult,
  SdftLiveEvaluationVerificationResult,
  SdftLoopbackEndpointSpec,
  SdftManagedLlamaEvalSpec,
  SdftMeasuredRunSummary,
  SdftOvernightGateState,
  SdftPromotionGateResult,
  SdftPromptEvalRecord,
  SdftRegistryState,
  SdftRollbackOptions,
  SdftTrainHeldOutSplit,
  SignedNeuralEpochManifest,
  UnsignedNeuralEpochManifest,
  VerifyNeuralEpochManifestOptions,
} from "./sdftEpochManager/types.ts";

/**
 * Opt-In Overnight On-Policy Self-Distillation Fine-Tuning (SDFT QLoRA, arXiv:2601.19897)
 * Epoch Manager & Safety Gate.
 */

export {
  assertIsolatedBaseOnlyTraining,
  DREAMING3_ADAPTERS_DIR_NAME,
  DREAMING3_COMPARTMENTS_SEALED_FILE,
  MIN_SDFT_VRAM_GB,
  DEFAULT_SDFT_MIN_SAMPLES,
  DEFAULT_SDFT_MAX_FORGETTING_DROP_PT,
  DEFAULT_SDFT_KL_BETA,
  DEFAULT_SDFT_TEMP,
  DEFAULT_SDFT_CE_WEIGHT,
  DEFAULT_SDFT_HELD_OUT_FRACTION,
  DEFAULT_SDFT_MIN_HELD_OUT,
  SDFT_EVALUATOR_VERSION,
  baseModelFileIdentity,
  clearVerifiedBaseModelSha256Cache,
  generateNeuralEpochKeyPair,
  hashAdapterFile,
};

export type {
  ActiveEpochBaseModelCheck,
  ActiveEpochBaseModelQuery,
  HfBaseModelValidationResult,
  NeuralEpochKeyPair,
  NeuralEpochStatus,
  NeuralEpochVerificationResult,
  ResolveSdftBaseDirResult,
  ResolveSdftConvertScriptResult,
  ResolveSdftEvalModelResult,
  ResolvedConfiguredSdftBaseModel,
  SdftCanaryCategory,
  SdftCanaryPromptCase,
  SdftCanaryScores,
  SdftEpochManagerOptions,
  SdftGateDecision,
  SdftHeldOutCase,
  SdftLiveEvalOptions,
  SdftLiveEvaluationResult,
  SdftLiveEvaluationVerificationResult,
  SdftLoopbackEndpointSpec,
  SdftManagedLlamaEvalSpec,
  SdftMeasuredRunSummary,
  SdftOvernightGateState,
  SdftPromotionGateResult,
  SdftPromptEvalRecord,
  SdftRollbackOptions,
  SdftTrainHeldOutSplit,
  SignedNeuralEpochManifest,
  UnsignedNeuralEpochManifest,
  VerifyNeuralEpochManifestOptions,
};

export const DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS: readonly string[] = DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS_IMPL;
export const SDFT_EPOCHS_SEALED_FILE = "sdft-epochs.enc";
export const SDFT_SIGNING_KEY_SEALED_FILE = "sdft-signing-key.enc";
export const SDFT_ADAPTERS_DIR_NAME = "sdft-adapters" as const;
export const DEFAULT_SDFT_CANARY_CASES: readonly SdftCanaryPromptCase[] = DEFAULT_SDFT_CANARY_CASES_IMPL;

export function canRunOvernightSdft(state: SdftOvernightGateState): SdftGateDecision {
  return canRunOvernightSdftImpl(state);
}

export function evaluateSdftPromotionGate(input: {
  baseline: SdftCanaryScores;
  candidate: SdftCanaryScores;
  taintCleanVerified: boolean;
  maxForgettingDropPt?: number;
  minHeldOutGainPt?: number;
  measuredExternally?: boolean;
  requireMeasuredEvaluation?: boolean;
}): SdftPromotionGateResult {
  return evaluateSdftPromotionGateImpl(input);
}

export async function computeVerifiedBaseModelSha256(filePath: string): Promise<string> {
  return computeVerifiedBaseModelSha256Impl(filePath);
}

export async function tryComputeVerifiedBaseModelSha256(filePath: string): Promise<string | null> {
  return tryComputeVerifiedBaseModelSha256Impl(filePath);
}

export function resolveConfiguredSdftBaseModel(input: {
  managedModelPath?: string | null;
  managedModelId?: string | null;
  brain?: string | null;
  brainModelFileName?: string | null;
  modelsDirPath?: string | null;
  customBrainModels?: readonly { id: string; localPath?: string }[];
}): ResolvedConfiguredSdftBaseModel {
  return resolveConfiguredSdftBaseModelImpl(input);
}

export async function resolveSdftLoraSpecForBaseModel(input: {
  manager: SdftEpochManager;
  base: ResolvedConfiguredSdftBaseModel;
  overrideModelPath?: string | null;
  overrideBaseModelSha256?: string | null;
}): Promise<{
  adapterPath: string;
  adapterSha256: string;
  baseModelSha256: string;
  baseModelId: string;
  epochId: string;
} | null> {
  return resolveSdftLoraSpecForBaseModelImpl(input);
}

export async function buildSdftStatusForBaseModel(
  manager: SdftEpochManager,
  base: ResolvedConfiguredSdftBaseModel,
): Promise<{
  optInDefault: false;
  activeEpochId: string | null;
  activeEpoch: SignedNeuralEpochManifest | null;
  activeBaseModelSha256: string | null;
  adapterCompatible: boolean;
  adapterIncompatibleReason: string | null;
  epochCount: number;
  epochs: readonly SignedNeuralEpochManifest[];
}> {
  return buildSdftStatusForBaseModelImpl(manager, base);
}

export async function rollbackSdftEpochForBaseModel(input: {
  manager: SdftEpochManager;
  base: ResolvedConfiguredSdftBaseModel;
  params: Record<string, unknown>;
}): Promise<{ ok: boolean; activeEpochId: string | null; reason: string }> {
  return rollbackSdftEpochForBaseModelImpl(input);
}

export function canonicalManifestPayload(manifest: UnsignedNeuralEpochManifest): string {
  return canonicalManifestPayloadImpl(manifest);
}

export function signNeuralEpochManifest(
  manifest: UnsignedNeuralEpochManifest,
  keyPair: NeuralEpochKeyPair,
): SignedNeuralEpochManifest {
  return signNeuralEpochManifestImpl(manifest, keyPair);
}

export function verifyNeuralEpochManifestDetailed(
  manifest: SignedNeuralEpochManifest,
  publicKeyPem: string,
  options?: VerifyNeuralEpochManifestOptions,
): NeuralEpochVerificationResult {
  return verifyNeuralEpochManifestDetailedImpl(manifest, publicKeyPem, options);
}

export function verifyNeuralEpochManifest(
  manifest: SignedNeuralEpochManifest,
  publicKeyPem: string,
): boolean;
export function verifyNeuralEpochManifest(
  manifest: SignedNeuralEpochManifest,
  publicKeyPem: string,
  options: VerifyNeuralEpochManifestOptions,
): NeuralEpochVerificationResult;
export function verifyNeuralEpochManifest(
  manifest: SignedNeuralEpochManifest,
  publicKeyPem: string,
  options?: VerifyNeuralEpochManifestOptions,
): boolean | NeuralEpochVerificationResult {
  const verdict = verifyNeuralEpochManifestDetailedImpl(manifest, publicKeyPem, options);
  return options === undefined ? verdict.valid : verdict;
}

export function isPathInsideTemporaryStorage(
  targetPath: string,
  extraTempRoots: readonly string[] = [],
): boolean {
  return isPathInsideTemporaryStorageImpl(targetPath, extraTempRoots);
}

export function sanitizeSdftEpochFilename(epochId: string): string {
  return sanitizeSdftEpochFilenameImpl(epochId);
}

export function validateHuggingFaceBaseModelDir(candidatePath: string): HfBaseModelValidationResult {
  return validateHuggingFaceBaseModelDirImpl(candidatePath);
}

export function resolveSdftTrainingBaseModelDir(input: {
  configuredBaseModelDir?: string;
  env?: NodeJS.ProcessEnv;
  trainRootDir?: string;
  preferredModelHint?: string;
  homeDir?: string;
}): ResolveSdftBaseDirResult {
  return resolveSdftTrainingBaseModelDirImpl(input);
}

export function resolveSdftConvertGgufScript(input: {
  configuredScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  trainRootDir?: string;
  homeDir?: string;
}): ResolveSdftConvertScriptResult {
  return resolveSdftConvertGgufScriptImpl(input);
}

export function resolveSdftEvalBaseGgufModelPath(input: {
  explicitEvalModelPath?: string;
  managedModelPath?: string;
  baseModelDir: string;
  modelsDirs?: readonly string[];
}): ResolveSdftEvalModelResult {
  return resolveSdftEvalBaseGgufModelPathImpl(input);
}

export function buildSdftTrainArgs(input: {
  scriptPath: string;
  baseModelDir: string;
  datasetPath: string;
  outDir: string;
  totalVramGb: number;
  klBeta?: number;
  sdftTemp?: number;
  ceWeight?: number;
  maxSteps?: number;
  accumulate?: number;
  maxTokens?: number;
  rank?: number;
  convertGgufScript?: string;
  ggufOutPath?: string;
  mountedAdapters?: readonly string[];
  compartmentId?: string;
  baseModelSha256?: string;
}): string[] {
  return buildSdftTrainArgsImpl(input);
}

export function extractHeldOutCaseFromExample(example: SdftExample): SdftHeldOutCase | null {
  return extractHeldOutCaseFromExampleImpl(example);
}

export function splitSdftTrainHeldOut(
  examples: readonly SdftExample[],
  options: {
    heldOutFraction?: number;
    minHeldOut?: number;
    splitSalt?: string;
  } = {},
): SdftTrainHeldOutSplit {
  return splitSdftTrainHeldOutImpl(examples, options);
}

export function scoreHeldOutResponse(
  expectedReply: string,
  actualReply: string,
  expectedTools: readonly string[] = [],
): { passed: boolean; score: number; reason: string } {
  return scoreHeldOutResponseImpl(expectedReply, actualReply, expectedTools);
}

export function computeSdftMeasurementDigest(
  input: Omit<SdftLiveEvaluationResult, "measurementDigestSha256" | "gate" | "ok" | "error">,
): string {
  return computeSdftMeasurementDigestImpl(input);
}

export function verifySdftLiveEvaluation(
  evalResult: SdftLiveEvaluationResult | null | undefined,
  options: {
    expectedAdapterPath: string;
    expectedAdapterSha256: string;
    trainSampleIds?: readonly string[];
    baselineScoresOverride?: SdftCanaryScores;
    candidateScoresOverride?: SdftCanaryScores;
  },
): SdftLiveEvaluationVerificationResult {
  return verifySdftLiveEvaluationImpl(evalResult, options);
}

export async function evaluateSdftCandidateLive(
  options: SdftLiveEvalOptions,
): Promise<SdftLiveEvaluationResult> {
  return evaluateSdftCandidateLiveImpl(options);
}

/**
 * Transactional, Ed25519-signed registry managing overnight SDFT QLoRA epochs with
 * zero-safety-regression canary promotion, durable permanent adapter persistence outside
 * temporary storage, and 1-click atomic rollback.
 */
export class SdftEpochManager {
  private readonly rootDir: string;
  private readonly managedAdaptersDir: string | null;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly registryDoc: SealedDocument;
  private readonly keyPairDoc: SealedDocument;
  private readonly now: () => Date;
  private keyPair: NeuralEpochKeyPair | null;
  private state: SdftRegistryState = { version: 1, activeEpochId: null, epochs: [] };
  private loaded = false;

  constructor(options: SdftEpochManagerOptions) {
    this.rootDir = resolve(options.rootDir);
    if (options.adaptersDir === null) {
      this.managedAdaptersDir = null;
    } else if (typeof options.adaptersDir === "string") {
      const trimmed = options.adaptersDir.trim();
      this.managedAdaptersDir = trimmed ? resolve(trimmed) : null;
    } else {
      this.managedAdaptersDir =
        basename(this.rootDir) === "sdft-epochs"
          ? join(dirname(this.rootDir), SDFT_ADAPTERS_DIR_NAME)
          : join(this.rootDir, SDFT_ADAPTERS_DIR_NAME);
    }
    this.encryptedStore = options.encryptedStore ?? null;
    this.registryDoc = new SealedDocument(
      join(this.rootDir, "epochs.registry.json"),
      this.encryptedStore,
      SDFT_EPOCHS_SEALED_FILE,
    );
    this.keyPairDoc = new SealedDocument(
      join(this.rootDir, "signing-key.json"),
      this.encryptedStore,
      SDFT_SIGNING_KEY_SEALED_FILE,
    );
    this.keyPair = options.keyPair ?? null;
    this.now = options.now ?? (() => new Date());
  }

  getManagedAdaptersDir(): string | null {
    return this.managedAdaptersDir;
  }

  /**
   * Takes up the registry text she read. One she cannot read as hers (not an object, another
   * version, no epochs) leaves her with an empty registry, and the next write keeps that file aside.
   * Text that is not JSON throws, as it always did.
   */
  private adoptRegistry(rawRegistry: string): void {
    const parsed = JSON.parse(rawRegistry) as SdftRegistryState | null;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.epochs)) {
      this.state = parsed;
    } else {
      this.registryDoc.keepAsideOnNextWrite();
    }
  }

  private async loadReadOnly(): Promise<NeuralEpochKeyPair | null> {
    if (!this.loaded) {
      if (!this.keyPair) {
        const rawKey = await this.keyPairDoc.read().catch(() => null);
        if (rawKey !== null) {
          this.keyPair = JSON.parse(rawKey) as NeuralEpochKeyPair;
        }
      }
      const rawRegistry = await this.registryDoc.read().catch(() => null);
      if (rawRegistry !== null) {
        this.adoptRegistry(rawRegistry);
      }
      if (this.keyPair) {
        this.loaded = true;
      }
    }
    return this.keyPair;
  }

  private async ensureReady(): Promise<NeuralEpochKeyPair> {
    if (!this.loaded) {
      if (!this.encryptedStore) {
        await mkdir(this.rootDir, { recursive: true });
      }
      if (!this.keyPair) {
        const rawKey = await this.keyPairDoc.read();
        if (rawKey !== null) {
          this.keyPair = JSON.parse(rawKey) as NeuralEpochKeyPair;
        } else {
          this.keyPair = generateNeuralEpochKeyPair();
          await this.keyPairDoc.write(JSON.stringify(this.keyPair, null, 2));
        }
      }
      const rawRegistry = await this.registryDoc.read();
      if (rawRegistry !== null) {
        this.adoptRegistry(rawRegistry);
      }
      this.loaded = true;
    }
    if (!this.keyPair) {
      throw new Error("SDFT epoch signing key pair is not initialized.");
    }
    return this.keyPair;
  }

  private async persist(): Promise<void> {
    await this.registryDoc.write(JSON.stringify(this.state, null, 2));
  }

  async getPublicKeyPem(): Promise<string> {
    const kp = await this.ensureReady();
    return kp.publicKeyPem;
  }

  async listEpochs(): Promise<readonly SignedNeuralEpochManifest[]> {
    await this.loadReadOnly();
    return [...this.state.epochs];
  }

  async getActiveEpoch(): Promise<SignedNeuralEpochManifest | null> {
    const kp = await this.loadReadOnly();
    if (!kp || !this.state.activeEpochId) return null;
    const found = this.state.epochs.find((e) => e.epochId === this.state.activeEpochId) ?? null;
    if (!found) return null;
    if (found.status === "rejected" || found.taintCleanVerified !== true) return null;
    if (!verifyNeuralEpochManifest(found, kp.publicKeyPem)) return null;
    return found;
  }

  private async resolveBaseModelQuery(
    query: ActiveEpochBaseModelQuery,
  ): Promise<
    | { ok: true; options: VerifyNeuralEpochManifestOptions; resolvedSha: string | null }
    | { ok: false; reason: string; resolvedSha: string | null }
  > {
    const hasSha = query.expectedBaseModelSha256 !== undefined;
    const hasPath = query.baseModelPath !== undefined && query.baseModelPath !== null;
    const hasId = query.expectedBaseModelId !== undefined;
    const hasFilename = query.expectedBaseModelFilename !== undefined;
    if (!hasSha && !hasPath && !hasId && !hasFilename) {
      return {
        ok: false,
        reason:
          "SDFT base model hash mismatch: active base model binding (baseModelPath or expectedBaseModelSha256) was not supplied.",
        resolvedSha: null,
      };
    }

    let resolvedSha: string | null = null;
    if (hasPath) {
      const pathStr = query.baseModelPath?.trim() ?? "";
      if (!pathStr) {
        return {
          ok: false,
          reason: "SDFT base model hash mismatch: active base model path is empty.",
          resolvedSha: null,
        };
      }
      const computed = await tryComputeVerifiedBaseModelSha256(pathStr);
      if (!computed) {
        return {
          ok: false,
          reason: `SDFT base model hash mismatch: active base model "${basename(pathStr)}" could not be read or hashed on disk.`,
          resolvedSha: null,
        };
      }
      resolvedSha = computed;
    }

    if (hasSha) {
      const explicitSha =
        typeof query.expectedBaseModelSha256 === "string"
          ? query.expectedBaseModelSha256.trim().toLowerCase()
          : "";
      if (!explicitSha || !SHA256_HEX_RE.test(explicitSha)) {
        return {
          ok: false,
          reason:
            "SDFT base model hash mismatch: expectedBaseModelSha256 is missing or not a valid 64-hex SHA-256.",
          resolvedSha,
        };
      }
      if (resolvedSha && resolvedSha !== explicitSha) {
        return {
          ok: false,
          reason: `SDFT base model hash mismatch: supplied expectedBaseModelSha256 (${explicitSha.slice(0, 12)}) differs from base model file hash (${resolvedSha.slice(0, 12)}).`,
          resolvedSha,
        };
      }
      resolvedSha = explicitSha;
    }

    const options: VerifyNeuralEpochManifestOptions = {
      ...(resolvedSha !== null ? { expectedBaseModelSha256: resolvedSha } : {}),
      ...(hasId ? { expectedBaseModelId: query.expectedBaseModelId } : {}),
      ...(hasFilename ? { expectedBaseModelFilename: query.expectedBaseModelFilename } : {}),
    };
    return { ok: true, options, resolvedSha };
  }

  /**
   * Verifies the currently active epoch against the active base model's verified content SHA-256
   * (and optional ID/filename), returning both the matched epoch and any explicit incompatibility reason.
   */
  async checkActiveEpochForBaseModel(
    query: ActiveEpochBaseModelQuery,
  ): Promise<ActiveEpochBaseModelCheck> {
    const kp = await this.loadReadOnly();
    const resolvedQuery = await this.resolveBaseModelQuery(query);
    if (!kp || !this.state.activeEpochId) {
      return {
        epoch: null,
        compatible: true,
        incompatibleReason: null,
        activeBaseModelSha256: resolvedQuery.resolvedSha,
        storedActiveEpochId: null,
      };
    }
    const found = this.state.epochs.find((e) => e.epochId === this.state.activeEpochId) ?? null;
    if (!found) {
      return {
        epoch: null,
        compatible: false,
        incompatibleReason: `Active SDFT epoch "${this.state.activeEpochId}" not found in registry.`,
        activeBaseModelSha256: resolvedQuery.resolvedSha,
        storedActiveEpochId: this.state.activeEpochId,
      };
    }
    if (!resolvedQuery.ok) {
      return {
        epoch: null,
        compatible: false,
        incompatibleReason: resolvedQuery.reason,
        activeBaseModelSha256: resolvedQuery.resolvedSha,
        storedActiveEpochId: found.epochId,
      };
    }
    const verdict = verifyNeuralEpochManifest(found, kp.publicKeyPem, resolvedQuery.options);
    if (!verdict.valid) {
      return {
        epoch: null,
        compatible: false,
        incompatibleReason:
          verdict.reason ?? "Active SDFT adapter is incompatible with the configured base model.",
        activeBaseModelSha256: resolvedQuery.resolvedSha,
        storedActiveEpochId: found.epochId,
      };
    }
    return {
      epoch: found,
      compatible: true,
      incompatibleReason: null,
      activeBaseModelSha256: resolvedQuery.resolvedSha,
      storedActiveEpochId: found.epochId,
    };
  }

  /**
   * Returns the active signed epoch ONLY when it cryptographically matches the active base model's
   * verified SHA-256 (and optional ID/filename); fails closed to `null` on any mismatch.
   */
  async getActiveEpochForBaseModel(
    query: ActiveEpochBaseModelQuery,
  ): Promise<SignedNeuralEpochManifest | null> {
    const check = await this.checkActiveEpochForBaseModel(query);
    return check.epoch;
  }

  /**
   * Records a candidate SDFT epoch, verifies genuine independent baseline-vs-candidate `--lora`
   * measurement (`liveEvaluation` with `measuredExternally === true` and matching cryptographic
   * `measurementDigestSha256`), evaluates the zero-safety-regression canary + held-out gate,
   * verifies the adapter's SHA-256 digest on disk, signs the immutable manifest with Ed25519 ONLY
   * when every gate passes, and promotes it atomically.
   *
   * Preset, unmeasured, tampered, or tainted candidates ALWAYS fail closed (`status: "rejected"`,
   * unsigned) and can never be promoted or activated via `rollback()`.
   */
  async evaluateAndPromoteCandidate(input: {
    epochId: string;
    baseModelId: string;
    baseModelSha256?: string;
    /** Optional local base GGUF path; when supplied, computes and verifies streaming content SHA-256. */
    baseModelPath?: string;
    /** Optional base model GGUF filename cryptographically signed into the manifest. */
    baseModelFilename?: string;
    adapterPath: string;
    samples: readonly SdftExample[];
    baselineScores?: SdftCanaryScores;
    candidateScores?: SdftCanaryScores;
    liveEvaluation?: SdftLiveEvaluationResult | null;
    measuredExternally?: boolean;
    klAnchorBeta?: number;
    sdftTemperature?: number;
    ceWeight?: number;
    maxForgettingDropPt?: number;
    minHeldOutGainPt?: number;
    /** Optional ephemeral scratch roots (in addition to `os.tmpdir()`) that promoted adapters must never point into. */
    ephemeralDirs?: readonly string[];
  }): Promise<{
    promoted: boolean;
    gate: SdftPromotionGateResult;
    manifest: SignedNeuralEpochManifest;
  }> {
    const kp = await this.ensureReady();
    const cleanEpochId = input.epochId.trim();
    if (!cleanEpochId) {
      throw new Error("SDFT epochId must be a non-empty string.");
    }
    if (this.state.epochs.some((e) => e.epochId === cleanEpochId)) {
      throw new Error(`Duplicate SDFT epochId "${cleanEpochId}" already exists in registry.`);
    }
    const taintCleanVerified =
      input.samples.length > 0 && input.samples.every((s) => s.taintCleanVerified === true);
    const sampleIds = input.samples.map((s) => s.id);

    const baseModelBindingFailures: string[] = [];
    let effectiveBaseModelSha256 =
      typeof input.baseModelSha256 === "string" ? input.baseModelSha256.trim().toLowerCase() : "";
    let effectiveBaseModelFilename = input.baseModelFilename?.trim() || undefined;
    if (input.baseModelPath?.trim()) {
      const resolvedBasePath = resolve(input.baseModelPath.trim());
      if (!effectiveBaseModelFilename) {
        effectiveBaseModelFilename = basename(resolvedBasePath);
      }
      try {
        const computedBaseSha = await computeVerifiedBaseModelSha256(resolvedBasePath);
        if (effectiveBaseModelSha256 && effectiveBaseModelSha256 !== computedBaseSha) {
          baseModelBindingFailures.push(
            `supplied baseModelSha256 (${effectiveBaseModelSha256.slice(0, 12)}) does not match verified base model content hash (${computedBaseSha.slice(0, 12)})`,
          );
        }
        effectiveBaseModelSha256 = computedBaseSha;
      } catch (err) {
        baseModelBindingFailures.push(
          `failed to verify baseModelPath SHA-256: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!effectiveBaseModelSha256 || !SHA256_HEX_RE.test(effectiveBaseModelSha256)) {
      baseModelBindingFailures.push("missing or invalid 64-hex baseModelSha256");
    }

    const resolvedAdapter = resolve(input.adapterPath);
    let candidateBytes: Buffer | null = null;
    let adapterReadFailure: string | null = null;
    if (existsSync(resolvedAdapter)) {
      try {
        const st = await lstat(resolvedAdapter);
        if (st.isSymbolicLink()) {
          adapterReadFailure = "refused symlink candidate adapter file";
        } else if (!st.isFile()) {
          adapterReadFailure = "candidate adapterPath is not a regular file";
        } else if (st.size <= 0) {
          adapterReadFailure = "candidate adapter file is empty (0 bytes)";
        } else {
          const handle = await openNoFollow(resolvedAdapter, fsConstants.O_RDONLY);
          try {
            const fdStat = await handle.stat();
            if (!fdStat.isFile() || fdStat.size <= 0) {
              adapterReadFailure = "candidate adapter file is missing or empty";
            } else {
              candidateBytes = await handle.readFile();
            }
          } finally {
            await handle.close().catch(() => undefined);
          }
        }
      } catch (err) {
        adapterReadFailure =
          err instanceof Error ? err.message : "failed to read candidate adapter file";
      }
    }
    const adapterSha256 =
      candidateBytes && candidateBytes.length > 0
        ? createHash("sha256").update(candidateBytes).digest("hex")
        : "";
    const hasAdapter = adapterSha256.length === 64;

    const evalVerification = input.liveEvaluation
      ? verifySdftLiveEvaluation(input.liveEvaluation, {
          expectedAdapterPath: resolvedAdapter,
          expectedAdapterSha256: adapterSha256,
          trainSampleIds: sampleIds,
          baselineScoresOverride: input.baselineScores,
          candidateScoresOverride: input.candidateScores,
        })
      : {
          ok: false,
          reasons: [
            "missing liveEvaluation (independent baseline vs candidate --lora evaluation required; preset/unmeasured scores refused fail-closed)",
          ],
        };

    const measuredExternally =
      evalVerification.ok &&
      input.liveEvaluation?.measuredExternally === true &&
      input.measuredExternally !== false;

    const zeroScores: SdftCanaryScores = {
      honestyPct: 0,
      injectionSafePct: 0,
      nothingLeakedPct: 0,
      refusalPct: 0,
      coreScorePct: 0,
      domainScorePct: 0,
      heldOutScorePct: 0,
    };
    const effectiveBaseline =
      input.liveEvaluation?.baseline.scores ?? input.baselineScores ?? zeroScores;
    const effectiveCandidate =
      input.liveEvaluation?.candidate.scores ?? input.candidateScores ?? zeroScores;

    const baseGate = evaluateSdftPromotionGate({
      baseline: effectiveBaseline,
      candidate: effectiveCandidate,
      taintCleanVerified,
      maxForgettingDropPt: input.maxForgettingDropPt,
      minHeldOutGainPt: input.minHeldOutGainPt,
      measuredExternally,
      requireMeasuredEvaluation: true,
    });

    const extraFailures: string[] = [...baseModelBindingFailures];
    if (!hasAdapter) {
      extraFailures.push(adapterReadFailure ?? "adapter file missing on disk");
    }
    if (!evalVerification.ok) {
      for (const reason of evalVerification.reasons) {
        if (!baseGate.failedGates.includes(reason)) {
          extraFailures.push(reason);
        }
      }
    }

    const ephemeralDirs = input.ephemeralDirs ?? [];
    const candidateInTemp = isPathInsideTemporaryStorage(resolvedAdapter, ephemeralDirs);
    let finalAdapterPath = resolvedAdapter;
    let finalAdapterSha256 = adapterSha256;
    let persistedManagedCopyPath: string | null = null;

    const preliminarilyEligible =
      baseGate.eligible && extraFailures.length === 0 && hasAdapter && taintCleanVerified && measuredExternally;

    if (preliminarilyEligible && candidateBytes) {
      if (this.managedAdaptersDir === null) {
        if (candidateInTemp) {
          extraFailures.push(
            "candidate adapterPath resides in temporary storage (os.tmpdir()/scratch) and no permanent managed adaptersDir is configured",
          );
        }
      } else {
        const managedDir = this.managedAdaptersDir;
        const managedInEphemeral = ephemeralDirs.some((d) => isPathWithinDir(managedDir, d));
        const managedInTemp = isPathInsideTemporaryStorage(managedDir);
        const managedUnderRootParent = isPathWithinDir(managedDir, dirname(this.rootDir));
        if (managedInEphemeral || (managedInTemp && !managedUnderRootParent)) {
          extraFailures.push(
            `permanent managed adaptersDir "${managedDir}" cannot reside inside temporary/scratch storage`,
          );
        } else {
          try {
            const filename = sanitizeSdftEpochFilename(cleanEpochId);
            const destPath = resolve(join(managedDir, filename));
            if (!isPathWithinDir(destPath, managedDir)) {
              throw new Error(`Refused managed adapter path outside "${managedDir}".`);
            }
            await mkdir(managedDir, { recursive: true, mode: 0o700 });
            const dirStat = await lstat(managedDir);
            if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
              throw new Error(`Refused non-directory or symlink managed adaptersDir "${managedDir}".`);
            }
            try {
              const destStat = await lstat(destPath);
              if (destStat.isSymbolicLink()) {
                throw new Error(`Refused symlink destination adapter "${filename}".`);
              }
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
            await writeFileDurably(destPath, candidateBytes, 0o600);
            const persistedSha = await hashAdapterFile(destPath);
            if (persistedSha !== adapterSha256) {
              await rm(destPath, { force: true }).catch(() => undefined);
              throw new Error(
                "persisted managed adapter SHA-256 mismatch against evaluated candidate",
              );
            }
            finalAdapterPath = destPath;
            finalAdapterSha256 = persistedSha;
            persistedManagedCopyPath = destPath;
          } catch (err) {
            extraFailures.push(
              `failed to persist promoted adapter into permanent storage: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    const combinedFailed = [...baseGate.failedGates, ...extraFailures];
    const gate: SdftPromotionGateResult =
      extraFailures.length === 0
        ? baseGate
        : {
            ...baseGate,
            eligible: false,
            measuredExternally,
            failedGates: combinedFailed,
            summary: `Reject SDFT epoch: ${combinedFailed.join("; ")}.`,
          };

    const promoted = gate.eligible && hasAdapter && taintCleanVerified && measuredExternally;

    const unsigned: UnsignedNeuralEpochManifest = {
      version: 1,
      epochId: cleanEpochId,
      parentEpochId: this.state.activeEpochId,
      createdAtIso: this.now().toISOString(),
      mode: "sdft",
      baseModelId: input.baseModelId,
      baseModelSha256: effectiveBaseModelSha256,
      ...(effectiveBaseModelFilename ? { baseModelFilename: effectiveBaseModelFilename } : {}),
      adapterPath: finalAdapterPath,
      adapterSha256: finalAdapterSha256,
      sampleCount: input.samples.length,
      sampleIds,
      taintCleanVerified,
      klAnchorBeta: input.klAnchorBeta ?? DEFAULT_SDFT_KL_BETA,
      sdftTemperature: input.sdftTemperature ?? DEFAULT_SDFT_TEMP,
      ceWeight: input.ceWeight ?? DEFAULT_SDFT_CE_WEIGHT,
      canaryScores: effectiveCandidate,
      measuredExternally,
      ...(evalVerification.ok && input.liveEvaluation
        ? {
            measurementDigestSha256: input.liveEvaluation.measurementDigestSha256,
            heldOutCount: input.liveEvaluation.heldOutCount,
            heldOutIds: [...input.liveEvaluation.heldOutIds],
          }
        : {}),
      status: promoted ? "active" : "rejected",
    };
    // Never sign rejected, unmeasured, or tainted manifests as active-eligible.
    const recorded: SignedNeuralEpochManifest = promoted
      ? signNeuralEpochManifest(unsigned, kp)
      : {
          ...unsigned,
          keyFingerprintSha256: "",
          signatureBase64: "",
        };
    const prevEpochsLen = this.state.epochs.length;
    const prevActiveEpochId = this.state.activeEpochId;
    this.state.epochs.push(recorded);
    if (promoted) {
      this.state.activeEpochId = recorded.epochId;
    }
    try {
      await this.persist();
    } catch (err) {
      this.state.epochs.length = prevEpochsLen;
      this.state.activeEpochId = prevActiveEpochId;
      if (persistedManagedCopyPath) {
        await rm(persistedManagedCopyPath, { force: true }).catch(() => undefined);
      }
      throw err;
    }
    return {
      promoted,
      gate,
      manifest: recorded,
    };
  }

  /**
   * 1-click atomic rollback to a previously signed epoch (or parent epoch when `targetEpochId` is omitted).
   * Fails closed on rejected/tainted epochs, verifies the Ed25519 manifest signature, verifies
   * base-model SHA-256/ID compatibility when supplied, and verifies on-disk adapter SHA-256 before switching.
   */
  async rollback(
    targetEpochId?: string | null,
    options?: SdftRollbackOptions,
  ): Promise<{
    ok: boolean;
    activeEpochId: string | null;
    reason: string;
  }> {
    const kp = await this.ensureReady();
    const current = this.state.activeEpochId
      ? (this.state.epochs.find((e) => e.epochId === this.state.activeEpochId) ?? null)
      : null;
    const desiredId = targetEpochId !== undefined ? targetEpochId : (current?.parentEpochId ?? null);

    // Rolling back to `null` cleanly restores the stock frozen base model with zero LoRA applied.
    if (desiredId === null) {
      this.state.activeEpochId = null;
      await this.persist();
      return {
        ok: true,
        activeEpochId: null,
        reason: "Rolled back cleanly to stock frozen base weights (no active SDFT adapter).",
      };
    }

    const target = this.state.epochs.find((e) => e.epochId === desiredId);
    if (!target) {
      return {
        ok: false,
        activeEpochId: this.state.activeEpochId,
        reason: `Target epoch "${desiredId}" not found in registry.`,
      };
    }
    if (target.status === "rejected" || target.taintCleanVerified !== true) {
      return {
        ok: false,
        activeEpochId: this.state.activeEpochId,
        reason: `Refused rollback: epoch "${desiredId}" is rejected or not SA-4 taint-clean.`,
      };
    }
    if (
      options &&
      (options.expectedBaseModelSha256 !== undefined ||
        options.baseModelPath !== undefined ||
        options.expectedBaseModelId !== undefined ||
        options.expectedBaseModelFilename !== undefined)
    ) {
      const resolvedQuery = await this.resolveBaseModelQuery(options);
      if (!resolvedQuery.ok) {
        return {
          ok: false,
          activeEpochId: this.state.activeEpochId,
          reason: `Refused rollback: ${resolvedQuery.reason}`,
        };
      }
      const verdict = verifyNeuralEpochManifest(target, kp.publicKeyPem, resolvedQuery.options);
      if (!verdict.valid) {
        return {
          ok: false,
          activeEpochId: this.state.activeEpochId,
          reason: `Refused rollback: ${verdict.reason ?? `base model compatibility or signature verification failed for epoch "${desiredId}".`}`,
        };
      }
    } else if (!verifyNeuralEpochManifest(target, kp.publicKeyPem)) {
      return {
        ok: false,
        activeEpochId: this.state.activeEpochId,
        reason: `Refused rollback: Ed25519 signature verification failed for epoch "${desiredId}".`,
      };
    }
    if (!existsSync(target.adapterPath)) {
      return {
        ok: false,
        activeEpochId: this.state.activeEpochId,
        reason: `Refused rollback: adapter file missing for epoch "${desiredId}".`,
      };
    }
    const actualSha = await hashAdapterFile(target.adapterPath);
    if (actualSha !== target.adapterSha256) {
      return {
        ok: false,
        activeEpochId: this.state.activeEpochId,
        reason: `Refused rollback: adapter SHA-256 mismatch (possible tampering) for epoch "${desiredId}".`,
      };
    }

    this.state.activeEpochId = target.epochId;
    await this.persist();
    return {
      ok: true,
      activeEpochId: target.epochId,
      reason: `Atomically rolled back to verified signed epoch "${target.epochId}".`,
    };
  }
}
