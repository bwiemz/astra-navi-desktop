import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { totalmem } from "node:os";
import { basename, dirname, resolve } from "node:path";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  isExecutionEngineProfileId,
  type ExecutionEngineProfileId,
} from "./executionEngineProfile.ts";
import { endLeftHelpers, endsWithTheApp } from "./helperLifeline.ts";
import {
  HostRamKvTierManager,
  resolveVramTierBudget,
  type HostRamKvCompartmentEvictionReceipt,
  type HostRamKvTierStats,
} from "./hostRamKvTiering.ts";
import {
  SpeculativeAcceptanceTracker,
  type SpeculativeAcceptanceSnapshot,
} from "./kvCompression.ts";
import {
  probeLlamaServerBuildNumber,
  type LlamaRpcPrivacyBoundary,
} from "./llamaRpcTunnel.ts";
import {
  buildDynamicBackendEnv,
  verifyGpuPluginBeforeLoad,
} from "./llamaRuntimeProvisioner.ts";
import {
  DEFAULT_STREAM_LIMITS,
  StreamDeadline,
} from "./llamaStreamDeadline.ts";
import {
  findCatalogEntry,
  type LlamaCliKvPrecision,
} from "./models.ts";
import type { AudioTaintContext } from "./omniAudioInput.ts";
import type { ChatSessionLike } from "./openaiBackend.ts";
import {
  assertProviderClassificationAllowed,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./providers/types.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import type { SharedModelStepResult } from "./sharedToolLoop.ts";
import {
  Slot0ThinkingFlushGuard,
  type Slot0FlushGuardSnapshot,
} from "./ttcRouter.ts";
import {
  buildLlamaServerEnv,
  findLlamaServerBinary,
  type VisionDescribeOptions,
  type VisionDescriber,
} from "./visionSidecar.ts";
import { terminateSidecarChild } from "./visionSidecar/sidecarLifecycle.ts";
import {
  allocateLoopbackPort,
  buildManagedLlamaServerArgs as buildManagedLlamaServerArgsImpl,
  hasSafeNonSymlinkControlVectorPath,
  isSafeControlVectorGgufPath as isSafeControlVectorGgufPathImpl,
  normalizeCpuMoeLayers,
  normalizeGpuLayers,
  parseLlamaServerHelpOutput as parseLlamaServerHelpOutputImpl,
  probeLlamaServerCapabilities,
  validateControlVectorLayerRange as validateControlVectorLayerRangeImpl,
  verifyManagedLoraFile,
} from "./llamaServerBackend/capabilitiesAndArgs.ts";
import { ManagedLlamaChatSession } from "./llamaServerBackend/chatSession.ts";
import { chatSlotOf } from "./llamaServerBackend/chatSlot.ts";
import {
  executeManagedLlamaChatStep,
  postChatCompletionRequest,
  resolveWordLogitBiasRequest,
  type ChatStepHost,
  type PostChatCompletionHost,
} from "./llamaServerBackend/chatStep.ts";
import {
  executeManagedComplete,
  executeManagedCompleteMultimodal,
  executeManagedDescribeImage,
  executeStaticBasePrefixSlotAction,
  runManagedStatelessVerifier,
  type CompletionsAndSlotsHost,
} from "./llamaServerBackend/completionsAndSlots.ts";
import {
  baseModelForLora,
  hotSwapLlamaServerLoraAdapter,
  hotUnloadLlamaServerLoraAdapters,
  type LoraHotSwapResult,
  type LoraHotUnloadResult,
} from "./llamaServerBackend/loraHotSwap.ts";
import {
  checkOmniInferenceModelLicense,
  createOmniAudioEnvelope as createOmniAudioEnvelopeImpl,
  isQwen3OmniThinkerModel,
  validateOmniAudioEnvelope as validateOmniAudioEnvelopeImpl,
} from "./llamaServerBackend/omniAudio.ts";
import {
  estimateManagedLlamaResourceFootprint,
  resolveDefaultCacheRamMb,
  resolveLaunchVram,
  resolveQwen3OmniThinkerLaunchPlan as resolveQwen3OmniThinkerLaunchPlanImpl,
} from "./llamaServerBackend/resourceFootprint.ts";
import {
  executeManagedLlamaAotWarmup,
  executeManagedLlamaYieldGpu,
  executeSlot0PrefixPrewarm,
  SharedBootCoordinator,
  waitForManagedLlamaHealth,
  readAheadIfIdle,
  type Slot0PrewarmHost,
} from "./llamaServerBackend/slotPrewarm.ts";
import {
  draftLeftOut,
  resolveAndVerifyPreSpawnDraft,
  resolveParallelSlots,
  unusedDraft,
} from "./llamaServerBackend/speculativeAndBatch.ts";
import {
  evaluateUnifiedEnginePromotionGate as evaluateUnifiedEnginePromotionGateImpl,
  extractExtendedManagedLlamaConfig as extractExtendedManagedLlamaConfigImpl,
  resolveManagedLlamaAutoConfig as resolveManagedLlamaAutoConfigImpl,
  resolveStaticBasePrefixCacheDir,
  validateStaticBasePrefixPrompt,
  wipeStaticBasePrefixCacheDir,
} from "./llamaServerBackend/staticPrefixCache.ts";
import {
  DEFAULT_IDLE_UNLOAD_MS,
  DEFAULT_KILL_TIMEOUT_MS,
  DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_YIELD_COOLDOWN_MS,
  ESTIMATED_UNIFIED_CUDA_SAVED_MB,
  LOOPBACK_LLAMA_HOST,
  MAX_STDERR_TAIL_CHARS,
  STATELESS_SLOT_ID as STATELESS_SLOT_ID_IMPL,
  type LlamaServerCapabilities,
  type ManagedLlamaChatStepInput,
  type ManagedLlamaMultimodalRequest,
  type ManagedLlamaServerBackendOptions,
  type ManagedLlamaServerConfig,
  type ManagedLlamaServerStatus,
  type ManagedLlamaSpawnFn,
  type ManagedLlamaYieldOptions,
  type ManagedLlamaYieldResult,
  type OmniAudioTransportEnvelope,
  type PostChatCompletionOptions,
  type RunningConnection,
  type Slot0PrewarmProvider,
  type Slot0PrewarmResult,
  type Slot0PrewarmSpec,
  type UnusedDraft,
  type WordLogitBias,
} from "./llamaServerBackend/types.ts";
import { redactToken } from "./llamaServerBackend/wireAndThinking.ts";

/**
 * Opt-In Managed Loopback `llama-server` Unified LLM + Vision Backend (`R-7`).
 *
 * Strictly opt-in (`enabled: false` by default) and strictly loopback-only (`127.0.0.1`).
 * Runs a single managed `llama-server` child process authenticated with a per-launch random
 * 256-bit bearer token so 24–32 GB+ workstations can run `35B-A3B` MoE (`--n-cpu-moe`),
 * native Multi-Token Prediction (`--spec-type draft-mtp`), and multimodal `--mmproj` vision
 * inside ONE shared CUDA/Vulkan context (avoiding a duplicated ~300–500 MiB vision CUDA context).
 *
 * Security & correctness invariants:
 * - Binds strictly to `127.0.0.1` (never `0.0.0.0`, never LAN/internet).
 * - Generates a fresh per-spawn 32-byte random hex bearer token; never exposed in status or logs.
 * - Sends `chat_template_kwargs: { enable_thinking: false }` with automatic HTTP 400/422 retry
 *   fallback and strips `<think>...</think>` (including unclosed trailing `<think>` blocks) from
 *   both non-streaming and SSE-streamed responses (§3).
 * - Implements both `ProviderAdapter` (`id: "local-llama"`, `locality: "local-loopback"`) and
 *   `VisionDescriber` (`describeImage`) on the same running process.
 */

export const buildManagedLlamaServerArgs = buildManagedLlamaServerArgsImpl;
export const createOmniAudioEnvelope = createOmniAudioEnvelopeImpl;
export const evaluateUnifiedEnginePromotionGate = evaluateUnifiedEnginePromotionGateImpl;
export const extractExtendedManagedLlamaConfig = extractExtendedManagedLlamaConfigImpl;
export const isSafeControlVectorGgufPath = isSafeControlVectorGgufPathImpl;
export const parseLlamaServerHelpOutput = parseLlamaServerHelpOutputImpl;
export const resolveManagedLlamaAutoConfig = resolveManagedLlamaAutoConfigImpl;
export const resolveQwen3OmniThinkerLaunchPlan = resolveQwen3OmniThinkerLaunchPlanImpl;
export const STATELESS_SLOT_ID = STATELESS_SLOT_ID_IMPL;
export const validateControlVectorLayerRange = validateControlVectorLayerRangeImpl;
export const validateOmniAudioEnvelope = validateOmniAudioEnvelopeImpl;

export { DEFAULT_MAX_TOOL_STEPS } from "./sharedToolLoop.ts";
export {
  clearLlamaServerCapabilityCache,
  probeLlamaServerCapabilities,
} from "./llamaServerBackend/capabilitiesAndArgs.ts";
export {
  hotSwapLlamaServerLoraAdapter,
  hotUnloadLlamaServerLoraAdapters,
  PROJECT_LORA_HOTSWAP_TARGET_MS,
  type LoraHotSwapResult,
  type LoraHotUnloadResult,
} from "./llamaServerBackend/loraHotSwap.ts";
export {
  buildMultimodalUserContent,
  checkOmniInferenceModelLicense,
  isOmniAudioCapableModel,
  isQwen3OmniThinkerModel,
  MAX_OMNI_AUDIO_DURATION_MS,
  MAX_OMNI_AUDIO_WAV_BYTES,
  QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES,
  QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES,
  QWEN3_OMNI_THINKER_MMPROJ_BYTES,
  QWEN3_TTS_06B_GPU_VRAM_BYTES,
  type OmniModelLicenseCheck,
} from "./llamaServerBackend/omniAudio.ts";
export {
  estimateAsymmetricKvMiB,
  estimateManagedLlamaResourceFootprint,
  resolveDefaultCacheRamMb,
  type Qwen3OmniThinkerLaunchPlanInput,
  type Qwen3OmniThinkerLaunchPlanResult,
} from "./llamaServerBackend/resourceFootprint.ts";
export {
  computeSlot0PrewarmFingerprint,
} from "./llamaServerBackend/slotPrewarm.ts";
export {
  hasVramHeadroomForGpuSpeculation,
  PERF_ENGINE_DEFAULTS,
  resolveAutoLosslessSpeculativePlan,
  resolvePrefillBatchAndCacheReuseArgs,
  verifyManagedDraftModelFile,
  type AutoSpeculativePlanInput,
  type AutoSpeculativePlanResult,
  type DraftModelVerificationResult,
  type PrefillBatchAndCacheReuseResolution,
} from "./llamaServerBackend/speculativeAndBatch.ts";
export {
  buildStaticBasePrefixSlotFileName,
  canUseStaticBasePrefixCache,
  isDeltaNetRecurrentModel,
  resolveStaticBasePrefixCacheDir,
  STATIC_BASE_PREFIX_FORBIDDEN_PATTERNS,
  STATIC_BASE_PREFIX_SLOT_FILE_RE,
  UNIFIED_ENGINE_PROMOTION_THRESHOLDS,
  validateStaticBasePrefixPrompt,
  wipeStaticBasePrefixCacheDir,
  type StaticBasePrefixCacheDirOptions,
  type StaticBasePrefixPromptCheck,
  type UnifiedEnginePromotionGateInput,
  type UnifiedEnginePromotionGateResult,
} from "./llamaServerBackend/staticPrefixCache.ts";
export {
  CHAT_SLOT_ID,
  DEFAULT_ACTIVE_TURN_DRAIN_MS,
  DEFAULT_LLAMA_REPEAT_LAST_N,
  DEFAULT_LLAMA_REPEAT_PENALTY,
  DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
  DEFAULT_MID_CHAT_YIELD_GRACE_MS,
  DEFAULT_PARALLEL_SLOTS,
  DEFAULT_REASONING_BUDGET,
  DEFAULT_REASONING_BUDGET_MESSAGE,
  DEFAULT_YIELD_COOLDOWN_MS,
  ESTIMATED_UNIFIED_CUDA_SAVED_MB,
  FIRST_PERSON_WORDS,
  LOOPBACK_LLAMA_HOST,
  WORD_LOGIT_BIAS_CARRIER_BRAND,
  type AsymmetricKvEstimate,
  type ExecFileHelpFn,
  type LlamaServerCapabilities,
  type ManagedLlamaAutoResolution,
  type ManagedLlamaMultimodalRequest,
  type ManagedLlamaResourceFootprint,
  type ManagedLlamaResourceFootprintInput,
  type ManagedLlamaServerArgsInput,
  type ManagedLlamaServerBackendOptions,
  type ManagedLlamaServerConfig,
  type ManagedLlamaServerStatus,
  type ManagedLlamaSessionPromptOptions,
  type ManagedLlamaSpawnFn,
  type ManagedLlamaStepTelemetry,
  type ManagedLlamaYieldOptions,
  type ManagedLlamaYieldResult,
  type OmniAudioSource,
  type OmniAudioTransportEnvelope,
  type OmniAudioValidationResult,
  type OpenAiImageUrlPart,
  type OpenAiInputAudioPart,
  type OpenAiMultimodalContentPart,
  type OpenAiTextPart,
  type ResolvedManagedLoraSpec,
  type Slot0PrewarmProvider,
  type Slot0PrewarmResult,
  type Slot0PrewarmSpec,
  type TokenLogprobEntry,
  type WordLogitBias,
  type WordLogitBiasCarrier,
} from "./llamaServerBackend/types.ts";
export {
  createWordLogitBiasCarrier,
  resolvePromptBiasInput,
  StreamingThinkStripper,
  stripThinkingBlocks,
} from "./llamaServerBackend/wireAndThinking.ts";

export class ManagedLlamaServerBackend implements ProviderAdapter, VisionDescriber {
  readonly id = "local-llama" as const;
  readonly locality = "local-loopback" as const;

  private readonly opts: ManagedLlamaServerBackendOptions;
  /** @internal */ readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: ManagedLlamaSpawnFn;
  private readonly portAllocator: () => Promise<number>;
  private readonly now: () => number;

  private child: ChildProcess | null = null;
  /** Servers told to end that still hold their memory. */
  private readonly ending = new Set<Promise<void>>();
  private conn: RunningConnection | null = null;
  private runningKey: string | null = null;
  private runningGpuLayers = "99";
  private readonly activeTurnScope = new AsyncLocalStorage<{ depth: number }>();
  private reentrantStartDepth = 0;
  private runningMtpEnabled = false;
  private runningCpuMoeLayers: number | null = null;
  private runningParallelSlots = 2;
  private runningKvUnified = false;
  private runningJinjaEnabled = false;
  private runningReasoningBudget: number | null = null;
  private runningSupportsAudioInput = false;
  private runningStaticBasePrefixCacheActive = false;
  private runningStaticBasePrefixFileName: string | null = null;
  private runningAsymmetricKvActive = false;
  private runningLoraPath: string | null = null;
  private runningLoraProjectScopeId: string | null = null;
  private runningLastLoraHotSwapMs: number | null = null;
  private runningLoraIncompatibleReason: string | null = null;
  private runningTurboQuantActive = false;
  private runningExpectedAttentionActive = false;
  private runningEagle3Enabled = false;
  private runningHiddenStateProbeEnabled = false;
  private runningRpcEndpoints: string[] = [];
  private lastStaticSlotCacheDir: string | null = null;
  private lastStaticSlotModelPath: string | null = null;
  private lastCapabilities: LlamaServerCapabilities | null = null;
  private supportsChatTemplateKwargs = true;
  private starting: SharedBootCoordinator<RunningConnection> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private deferredYieldTimer: NodeJS.Timeout | null = null;
  private deferredYieldOptions: ManagedLlamaYieldOptions | null = null;
  private idleUnloadOverrideMs: number | null = null;
  private activeTurns = 0;
  private activeTurnWaiters: (() => void)[] = [];
  private lastChatTurnEndedAtMs = 0;
  private lastYieldAtMs = 0;
  private readonly tokenBiasCache = new Map<string, Record<string, number>>();
  private readonly tokenBiasWordCache = new Map<string, number | null>();
  private readonly tokenBiasInFlight = new Map<string, Promise<Record<string, number>>>();
  private slot0PrewarmProvider: Slot0PrewarmProvider | null = null;
  private slot0PrewarmAbort: AbortController | null = null;
  private lastPrewarmedPrefixFingerprint: string | null = null;
  private readonly hostRamKvTierManager: HostRamKvTierManager;
  /** @internal */ slot0FlushGuard: Slot0ThinkingFlushGuard;
  private specAcceptanceTracker = new SpeculativeAcceptanceTracker({ specType: "none" });
  private runningActiveSpecType = "none";
  private runningActiveDraftModelPath: string | null = null;
  private runningBatchSize: number | null = null;
  private runningUbatchSize: number | null = null;
  private runningCacheReuseTokens: number | null = null;
  private runningRequestedExecutionEngineProfile: ExecutionEngineProfileId =
    DEFAULT_EXECUTION_ENGINE_PROFILE;
  private runningActiveExecutionEngineProfile: ExecutionEngineProfileId =
    DEFAULT_EXECUTION_ENGINE_PROFILE;
  private runningExecutionEngineFallbackOccurred = false;
  private runningExecutionEngineFallbackCode: string | null = null;
  private runningExecutionEngineFallbackReason: string | null = null;
  private runningExecutionEngineLaunchArgOverrides: string[] = [];
  private runningAotWarmupExecuted = false;
  private runningAotWarmupMs: number | null = null;
  private runningAotWarmupError: string | null = null;
  private executionEngineProfileOverride: ExecutionEngineProfileId | null = null;
  private runningBaseKey: string | null = null;
  private specAutoDisabledBaseKey: string | null = null;
  private unusedDraft: UnusedDraft | null = null;
  private lastError: string | null = null;
  private disposeGeneration = 0;

  constructor(options: ManagedLlamaServerBackendOptions) {
    this.opts = options;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, spawnOpts) => endsWithTheApp(spawn(command, [...args], spawnOpts)));
    this.portAllocator = options.allocatePort ?? allocateLoopbackPort;
    this.now = options.now ?? (() => Date.now());
    this.hostRamKvTierManager =
      options.hostRamKvTierManager ?? new HostRamKvTierManager({ now: this.now });
    const initialCfg =
      typeof options.config === "function" ? options.config() : options.config;
    this.slot0FlushGuard = new Slot0ThinkingFlushGuard(initialCfg.thinkingSlotPolicy ?? "auto");
    this.slot0PrewarmProvider = options.slot0PrewarmProvider ?? null;
  }

  /** Returns live slot-0 thinking-flip KV flush guard status. */
  getSlot0FlushGuardSnapshot(): Slot0FlushGuardSnapshot {
    return this.slot0FlushGuard.snapshot();
  }

  /** Returns live speculative-decoding acceptance-rate monitor snapshot. */
  getSpeculativeAcceptanceSnapshot(): SpeculativeAcceptanceSnapshot {
    return this.specAcceptanceTracker.getSnapshot();
  }

  /** Returns the Phase v5.3 `LMCache`/DSA/PLE Host-RAM KV Tier Manager attached to this backend. */
  getHostRamKvTierManager(): HostRamKvTierManager {
    return this.hostRamKvTierManager;
  }

  /** Immediately zeroizes and evicts all VRAM + Host-RAM KV pages for `compartmentId` and bumps its epoch. */
  evictCompartmentKvCache(
    compartmentId: string,
    reason = "backend_compartment_evict",
  ): HostRamKvCompartmentEvictionReceipt {
    return this.hostRamKvTierManager.evictCompartment(compartmentId, reason);
  }

  /** Returns current VRAM/Host-RAM KV tiering telemetry and cap utilization stats. */
  hostRamKvTierStats(): HostRamKvTierStats {
    return this.hostRamKvTierManager.stats();
  }

  /** Resolves the combined `kvCompression.ts` + VRAM-tier Host-RAM KV budget plan for `vramGb`. */
  resolveHostRamKvTierBudget(vramGb: number, contextSize?: number) {
    const cfg = this.currentConfig();
    return resolveVramTierBudget({
      vramGb,
      contextSize: contextSize ?? cfg.contextSize,
      flashAttention: cfg.flashAttention,
    });
  }

  /** Dynamically updates the idle unload timeout in ms (`0` keeps the server warm). */
  setIdleUnloadMs(ms: number): void {
    this.idleUnloadOverrideMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 0;
    if (this.child && this.activeTurns === 0) {
      this.scheduleIdleUnload();
    } else if (this.idleUnloadOverrideMs === 0) {
      this.clearIdleTimer();
    }
  }

  /** Marks an active request in-flight so idle unload & `yieldGpu()` drain cleanly without cutting off a turn. */
  beginActiveTurn(kind: "chat" | "stateless" = "chat"): void {
    this.activeTurns += 1;
    this.clearIdleTimer();
    if (kind === "chat") {
      this.clearDeferredYieldTimer();
      this.cancelPendingSlot0Prewarm();
    }
  }

  /** Runs `fn` inside a tracked active-turn scope so re-entrant `ensureStarted()` never self-deadlocks. */
  async runInActiveTurn<T>(kind: "chat" | "stateless", fn: () => Promise<T>): Promise<T> {
    const prevDepth = this.activeTurnScope.getStore()?.depth ?? 0;
    this.beginActiveTurn(kind);
    try {
      return await this.activeTurnScope.run({ depth: prevDepth + 1 }, fn);
    } finally {
      this.endActiveTurn(kind);
    }
  }

  /** Completes an in-flight turn, wakes any draining `yieldGpu()` / re-entrant waiters, and rearms idle unload. */
  endActiveTurn(kind: "chat" | "stateless" = "chat"): void {
    this.activeTurns = Math.max(0, this.activeTurns - 1);
    if (kind === "chat") {
      this.lastChatTurnEndedAtMs = this.now();
    }
    if (this.activeTurnWaiters.length > 0) {
      const waiters = this.activeTurnWaiters.splice(0, this.activeTurnWaiters.length);
      for (const resolveWaiter of waiters) resolveWaiter();
    }
    if (this.activeTurns === 0) {
      if (this.deferredYieldOptions && this.child && (!this.opts.gpuBusy || this.opts.gpuBusy() === true)) {
        const pendingYield = this.deferredYieldOptions;
        this.deferredYieldOptions = null;
        this.scheduleDeferredYield(1, pendingYield);
      } else if (this.child) {
        this.scheduleIdleUnload();
      }
    }
  }

  activeTurnCount(): number {
    return this.activeTurns;
  }

  isInYieldCooldown(cooldownMs = this.opts.yieldCooldownMs ?? DEFAULT_YIELD_COOLDOWN_MS): boolean {
    const safeCooldown = Math.max(0, Math.trunc(cooldownMs));
    if (safeCooldown === 0 || this.lastYieldAtMs <= 0) return false;
    return this.now() - this.lastYieldAtMs < safeCooldown;
  }

  cancelPendingYield(): void {
    this.clearDeferredYieldTimer();
  }

  /** Dynamically updates the active execution-engine profile (triggers clean relaunch on next turn if changed). */
  setExecutionEngineProfile(profile: ExecutionEngineProfileId | null): void {
    this.executionEngineProfileOverride =
      profile && isExecutionEngineProfileId(profile) ? profile : null;
  }

  private currentConfig(): ManagedLlamaServerConfig {
    const raw = typeof this.opts.config === "function" ? this.opts.config() : this.opts.config;
    return {
      ...DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
      ...raw,
      ...(this.executionEngineProfileOverride
        ? { executionEngineProfile: this.executionEngineProfileOverride }
        : {}),
    };
  }

  /** Returns true when Hands-Off or privacy lock is active across config, hooks, or per-call override. */
  isEffectiveHandsOff(override?: boolean): boolean {
    if (override === true) return true;
    const cfg = this.currentConfig();
    return (
      cfg.handsOff === true ||
      this.opts.isHandsOff?.() === true ||
      this.opts.isPrivacyLocked?.() === true
    );
  }

  status(): ManagedLlamaServerStatus {
    const cfg = this.currentConfig();
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    const modelReady = Boolean(cfg.modelPath.trim() && existsSync(cfg.modelPath.trim()));
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    const mmprojReady = mmprojPath !== null && existsSync(mmprojPath);
    const available = cfg.enabled === true && binaryPath !== null && modelReady;
    const running = this.child !== null && this.conn !== null;
    const unifiedVisionActive = running && this.conn?.unifiedVision === true;
    const modelId = cfg.modelId?.trim() || cfg.modelPath.trim() || "llama-server-local";
    return {
      enabled: cfg.enabled === true,
      running,
      available,
      host: LOOPBACK_LLAMA_HOST,
      port: this.conn?.port ?? null,
      endpoint: this.conn?.baseUrl ?? null,
      binaryPath,
      modelPath: cfg.modelPath.trim(),
      modelId,
      mmprojPath: mmprojReady ? mmprojPath : null,
      unifiedVisionActive,
      estimatedCudaContextSavedMb:
        unifiedVisionActive || (available && mmprojReady) ? ESTIMATED_UNIFIED_CUDA_SAVED_MB : 0,
      gpuLayers: this.runningGpuLayers,
      mtpEnabled: this.runningMtpEnabled,
      cpuMoeLayers: this.runningCpuMoeLayers,
      parallelSlots: this.conn?.parallelSlots ?? this.runningParallelSlots,
      kvUnified: this.conn?.kvUnified ?? this.runningKvUnified,
      jinjaEnabled: this.conn?.jinjaEnabled ?? this.runningJinjaEnabled,
      reasoningBudget: this.conn?.reasoningBudget ?? this.runningReasoningBudget,
      supportsAudioInput: this.conn?.supportsAudioInput ?? this.runningSupportsAudioInput,
      staticBasePrefixCacheActive:
        this.conn?.staticBasePrefixCacheActive ?? this.runningStaticBasePrefixCacheActive,
      staticBasePrefixFileName:
        this.conn?.staticBasePrefixFileName ?? this.runningStaticBasePrefixFileName,
      asymmetricKvActive: this.runningAsymmetricKvActive,
      activeLoraPath: this.runningLoraPath,
      activeLoraProjectScopeId: this.runningLoraProjectScopeId,
      lastLoraHotSwapMs: this.runningLastLoraHotSwapMs,
      loraIncompatibleReason: this.runningLoraIncompatibleReason,
      turboQuantActive: this.runningTurboQuantActive,
      expectedAttentionActive: this.runningExpectedAttentionActive,
      eagle3Enabled: this.runningEagle3Enabled,
      activeSpecType: this.conn?.activeSpecType ?? this.runningActiveSpecType,
      activeDraftModelPath: this.conn?.activeDraftModelPath ?? this.runningActiveDraftModelPath,
      unusedDraft: this.unusedDraft,
      batchSize: this.conn?.batchSize ?? this.runningBatchSize,
      ubatchSize: this.conn?.ubatchSize ?? this.runningUbatchSize,
      cacheReuseTokens: this.conn?.cacheReuseTokens ?? this.runningCacheReuseTokens,
      hiddenStateProbeEnabled: this.runningHiddenStateProbeEnabled,
      rpcEndpoints: [...this.runningRpcEndpoints],
      activeTurns: this.activeTurns,
      requestedExecutionEngineProfile:
        this.conn?.requestedExecutionEngineProfile ??
        (isExecutionEngineProfileId(cfg.executionEngineProfile)
          ? cfg.executionEngineProfile
          : this.runningRequestedExecutionEngineProfile),
      activeExecutionEngineProfile:
        this.conn?.activeExecutionEngineProfile ?? this.runningActiveExecutionEngineProfile,
      executionEngineFallbackOccurred:
        this.conn?.executionEngineFallbackOccurred ?? this.runningExecutionEngineFallbackOccurred,
      executionEngineFallbackCode:
        this.conn?.executionEngineFallbackCode ?? this.runningExecutionEngineFallbackCode,
      executionEngineFallbackReason:
        this.conn?.executionEngineFallbackReason ?? this.runningExecutionEngineFallbackReason,
      executionEngineLaunchArgOverrides: [
        ...(this.conn?.executionEngineLaunchArgOverrides ??
          this.runningExecutionEngineLaunchArgOverrides),
      ],
      aotWarmupExecuted: this.conn?.aotWarmupExecuted ?? this.runningAotWarmupExecuted,
      aotWarmupMs: this.conn?.aotWarmupMs ?? this.runningAotWarmupMs,
      aotWarmupError: this.conn?.aotWarmupError ?? this.runningAotWarmupError,
      lastError: this.lastError,
    };
  }

  /** Returns the verified active LoRA GGUF path currently loaded by `llama-server` (or `null`). */
  getActiveLoraPath(): string | null {
    return this.runningLoraPath;
  }

  /** Returns the live loopback endpoint & base model binding for per-project `.lora` hot-swaps. */
  getHotSwapEndpoint(): {
    readonly baseUrl: string;
    readonly apiKey: string | null;
    readonly modelPath: string | null;
    readonly baseModelSha256: string | null;
  } | null {
    const conn = this.conn;
    if (!conn || !this.child) return null;
    return {
      baseUrl: conn.baseUrl,
      apiKey: conn.apiKey,
      modelPath: conn.modelPath,
      baseModelSha256: null,
    };
  }

  /**
   * Hot-swaps a manifest-pinned per-project `.lora` adapter over `llama-server`'s `/lora-adapters`
   * endpoint (`< 200 ms` target) after verifying base-model SHA-256 and `.lora` file SHA-256.
   */
  async hotSwapProjectLora(req: {
    readonly adapterPath: string;
    readonly adapterSha256: string;
    readonly expectedBaseModelSha256: string;
    readonly projectScopeId: string;
    readonly scale?: number;
    readonly overrideBaseUrl?: string | null;
    readonly overrideApiKey?: string | null;
    readonly overrideBaseModelSha256?: string | null;
  }): Promise<LoraHotSwapResult> {
    const conn = this.conn;
    const baseUrl = req.overrideBaseUrl?.trim() || conn?.baseUrl || "";
    if (!baseUrl) {
      return {
        ok: false,
        code: "TIMEOUT_OR_NETWORK_ERROR",
        projectScopeId: req.projectScopeId,
        adapterPath: null,
        adapterIdOnServer: null,
        scale: 0,
        latencyMs: 0,
        withinTarget200Ms: true,
        message: "Managed llama-server is not running; cannot hot-swap /lora-adapters.",
      };
    }
    const res = await hotSwapLlamaServerLoraAdapter({
      baseUrl,
      apiKey: req.overrideApiKey !== undefined ? req.overrideApiKey : (conn?.apiKey ?? null),
      adapterPath: req.adapterPath,
      adapterSha256: req.adapterSha256,
      expectedBaseModelSha256: req.expectedBaseModelSha256,
      activeModelPath: conn?.modelPath ?? this.currentConfig().modelPath,
      activeBaseModelSha256: req.overrideBaseModelSha256 ?? null,
      projectScopeId: req.projectScopeId,
      ...(req.scale !== undefined ? { scale: req.scale } : {}),
      fetchImpl: this.fetchImpl,
    });
    if (res.ok) {
      this.runningLoraPath = res.adapterPath;
      this.runningLoraProjectScopeId = req.projectScopeId;
      this.runningLastLoraHotSwapMs = res.latencyMs;
      this.runningLoraIncompatibleReason = null;
    } else if (res.code === "BASE_MODEL_SHA_MISMATCH" || res.code === "ADAPTER_INTEGRITY_FAILED") {
      this.runningLoraIncompatibleReason = res.message;
    }
    return res;
  }

  /**
   * Hot-unloads active LoRA adapter(s) from `llama-server` (`POST /lora-adapters` with `scale: 0`)
   * so forgotten/shredded project `.lora` files leave zero active weights in memory.
   */
  async unloadActiveLora(
    targetAdapterPath?: string | null,
    override?: { readonly baseUrl?: string | null; readonly apiKey?: string | null },
  ): Promise<LoraHotUnloadResult> {
    const conn = this.conn;
    const baseUrl = override?.baseUrl?.trim() || conn?.baseUrl || "";
    if (!baseUrl) {
      this.runningLoraPath = null;
      this.runningLoraProjectScopeId = null;
      return {
        ok: true,
        code: "UNLOADED",
        unloadedCount: 0,
        latencyMs: 0,
        message: "llama-server stopped; cleared active LoRA tracking.",
      };
    }
    const res = await hotUnloadLlamaServerLoraAdapters({
      baseUrl,
      apiKey: override?.apiKey !== undefined ? override.apiKey : (conn?.apiKey ?? null),
      targetAdapterPath: targetAdapterPath ?? this.runningLoraPath,
      fetchImpl: this.fetchImpl,
    });
    if (res.ok && (!targetAdapterPath || this.runningLoraPath === targetAdapterPath)) {
      this.runningLoraPath = null;
      this.runningLoraProjectScopeId = null;
    }
    return res;
  }

  /**
   * Returns a loopback-only probe client configuration whose wrapped `fetchImpl` injects the
   * private per-launch bearer token strictly for `${conn.baseUrl}/v1/probe/hidden-state`
   * without ever exposing the raw bearer token outside `ManagedLlamaServerBackend`.
   */
  createLoopbackProbeClientConfig(): { baseUrl: string; fetchImpl: typeof fetch } | null {
    const conn = this.conn;
    if (!conn || !this.child) return null;
    const allowedUrl = `${conn.baseUrl}/v1/probe/hidden-state`;
    const apiKey = conn.apiKey;
    const baseFetch = this.fetchImpl;
    const probeFetch: typeof fetch = (input, init) => {
      const targetUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (targetUrl !== allowedUrl && !targetUrl.startsWith(`${allowedUrl}?`)) {
        return Promise.reject(
          new Error(`Refused probe request outside loopback hidden-state endpoint: ${targetUrl}`),
        );
      }
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${apiKey}`);
      return baseFetch(input, { ...init, headers });
    };
    return { baseUrl: conn.baseUrl, fetchImpl: probeFetch };
  }

  readyWithoutDownload(): boolean {
    const st = this.status();
    return st.available;
  }

  getModelSpec(modelId?: string): ModelSpec {
    const cfg = this.currentConfig();
    const resolvedModelId =
      modelId?.trim() || cfg.modelId?.trim() || cfg.modelPath.trim() || "local-llama-server";
    return {
      provider: "local-llama",
      modelId: resolvedModelId,
      label: `${resolvedModelId} (Managed loopback llama-server)`,
      locality: "local-loopback",
      baseUrl: this.conn?.baseUrl ?? `http://${LOOPBACK_LLAMA_HOST}:${cfg.port || 0}`,
      supportsTools: true,
      supportsVision: Boolean(cfg.mmprojPath?.trim()),
      supportsStructuredOutput: true,
      contextWindow: cfg.contextSize ?? 16_384,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const st = this.status();
    if (!st.enabled) {
      return { ok: false, reason: "Managed loopback llama-server backend is disabled (opt-in only)." };
    }
    if (!st.binaryPath) {
      return { ok: false, reason: "llama-server binary not found on PATH or configured binaryPath." };
    }
    if (!st.modelPath || !existsSync(st.modelPath)) {
      return { ok: false, reason: "Configured GGUF model file does not exist on disk." };
    }
    return { ok: true };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearDeferredYieldTimer(): void {
    if (this.deferredYieldTimer) {
      clearTimeout(this.deferredYieldTimer);
      this.deferredYieldTimer = null;
    }
    this.deferredYieldOptions = null;
  }

  private effectiveIdleUnloadMs(): number {
    if (this.idleUnloadOverrideMs !== null) return this.idleUnloadOverrideMs;
    const cfgIdle = this.currentConfig().idleUnloadMs;
    if (typeof cfgIdle === "number" && Number.isFinite(cfgIdle) && cfgIdle >= 0) {
      return Math.trunc(cfgIdle);
    }
    const optIdle = this.opts.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    return Number.isFinite(optIdle) && optIdle >= 0 ? Math.trunc(optIdle) : 0;
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    const delay = this.effectiveIdleUnloadMs();
    const targetChild = this.child;
    if (delay <= 0 || !targetChild || this.activeTurns > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.child === targetChild && this.activeTurns === 0) {
        void this.stop();
      }
    }, delay);
    this.idleTimer.unref();
  }

  private waitForActiveTurnsDrain(timeoutMs: number): Promise<boolean> {
    if (this.activeTurns === 0) return Promise.resolve(true);
    const boundedMs = Math.max(0, Math.trunc(timeoutMs));
    if (boundedMs === 0) return Promise.resolve(false);
    return new Promise<boolean>((resolveDrain) => {
      let settled = false;
      const onDrained = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveDrain(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.activeTurnWaiters.indexOf(onDrained);
        if (idx >= 0) this.activeTurnWaiters.splice(idx, 1);
        resolveDrain(this.activeTurns === 0);
      }, boundedMs);
      timer.unref?.();
      this.activeTurnWaiters.push(onDrained);
    });
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    const limitMs = Math.max(100, this.opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS);
    const ended = terminateSidecarChild(child, limitMs).finally(() => this.ending.delete(ended));
    this.ending.add(ended);
    return ended;
  }

  /** Starts (or reuses) the managed loopback `llama-server` process with random bearer auth. */
  async ensureStarted(
    signal?: AbortSignal,
    options?: { readonly forActiveTurn?: boolean },
  ): Promise<RunningConnection> {
    if (this.opts.isPrivacyLocked?.() === true) {
      throw new Error(
        "Managed loopback llama-server is paused while Hands-Off or screen lock is active.",
      );
    }
    const cfg = this.currentConfig();
    if (!cfg.enabled) {
      throw new Error("Managed loopback llama-server backend is disabled (opt-in only).");
    }
    const modelPath = cfg.modelPath.trim();
    if (!modelPath || !existsSync(modelPath)) {
      throw new Error("Managed loopback llama-server requires an existing local GGUF modelPath.");
    }
    const licenseCheck = checkOmniInferenceModelLicense(
      `${cfg.modelId ?? ""} ${modelPath}`,
      cfg.modelMeta,
    );
    if (!licenseCheck.allowed) {
      throw new Error(licenseCheck.reason);
    }
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    if (!binaryPath) {
      throw new Error("llama-server executable not found.");
    }
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    if (mmprojPath && !existsSync(mmprojPath)) {
      throw new Error(`Configured mmproj file does not exist: ${mmprojPath}`);
    }

    const { modelFile, activeBaseModelSha256, resolveActiveLora } = await baseModelForLora(cfg, this.opts);

    // Resolve and cryptographically verify any active SDFT LoRA GGUF adapter before computing desiredKey.
    let resolvedLoraPath: string | null = null;
    let resolvedLoraSha256: string | null = null;
    let resolvedLoraScale: number | null = cfg.loraScale ?? null;
    let loraRejectReason: string | null = null;
    let candidateLoraPath = cfg.loraPath?.trim() || null;
    let candidateLoraSha256 = cfg.loraSha256?.trim().toLowerCase() || null;
    let candidateBaseModelSha256 = cfg.loraBaseModelSha256?.trim().toLowerCase() || null;
    let candidateBaseModelId: string | null = null;
    let candidateRequiresBaseBinding = Boolean(candidateBaseModelSha256);
    if (!candidateLoraPath && resolveActiveLora) {
      try {
        const resolved = await resolveActiveLora({
          modelPath,
          ...(cfg.modelId?.trim() ? { modelId: cfg.modelId.trim() } : {}),
          baseModelSha256: activeBaseModelSha256,
        });
        if (resolved?.adapterPath?.trim()) {
          candidateLoraPath = resolved.adapterPath.trim();
          candidateLoraSha256 = resolved.adapterSha256?.trim().toLowerCase() || null;
          candidateBaseModelSha256 = resolved.baseModelSha256?.trim().toLowerCase() || null;
          candidateBaseModelId = resolved.baseModelId?.trim() || null;
          candidateRequiresBaseBinding = Boolean(resolved.epochId || candidateBaseModelSha256);
          if (typeof resolved.scale === "number" && Number.isFinite(resolved.scale)) {
            resolvedLoraScale = resolved.scale;
          }
        }
      } catch {
        // Vault locked or no active epoch: fall back cleanly to base model weights.
        candidateLoraPath = null;
        candidateLoraSha256 = null;
        candidateBaseModelSha256 = null;
      }
    }
    if (candidateLoraPath && (candidateRequiresBaseBinding || candidateBaseModelSha256)) {
      if (!activeBaseModelSha256) {
        loraRejectReason = `Refused SDFT LoRA adapter: could not compute verified base model hash for "${basename(modelPath)}".`;
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else if (!candidateBaseModelSha256 || !/^[0-9a-f]{64}$/.test(candidateBaseModelSha256)) {
        loraRejectReason =
          "Refused SDFT LoRA adapter: missing or invalid verified baseModelSha256 binding.";
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else if (candidateBaseModelSha256 !== activeBaseModelSha256) {
        loraRejectReason = `Refused SDFT LoRA adapter: base model hash mismatch (adapter bound to ${candidateBaseModelSha256.slice(0, 12)}, active base model "${basename(modelPath)}" is ${activeBaseModelSha256.slice(0, 12)}).`;
        this.lastError = loraRejectReason;
        candidateLoraPath = null;
      } else {
        const explicitCfgId = cfg.modelId?.trim() || "";
        const isSpecificCfgId =
          Boolean(explicitCfgId) &&
          explicitCfgId.toLowerCase() !== "auto" &&
          explicitCfgId.toLowerCase() !== "local-llama";
        if (
          candidateBaseModelId &&
          isSpecificCfgId &&
          candidateBaseModelId.toLowerCase() !== explicitCfgId.toLowerCase()
        ) {
          loraRejectReason = `Refused SDFT LoRA adapter: base model ID mismatch (adapter bound to "${candidateBaseModelId}", active base model is "${explicitCfgId}").`;
          this.lastError = loraRejectReason;
          candidateLoraPath = null;
        }
      }
    }
    if (candidateLoraPath) {
      const loraCheck = await verifyManagedLoraFile(candidateLoraPath, candidateLoraSha256);
      if (loraCheck.ok) {
        resolvedLoraPath = loraCheck.resolvedPath;
        resolvedLoraSha256 = loraCheck.actualSha256;
      } else {
        // Fail-closed on missing/tampered adapter: never crash chat, fall back to base weights.
        loraRejectReason = loraCheck.reason;
        this.lastError = loraCheck.reason;
      }
    }

    const rawGpuBusy = this.opts.gpuBusy?.() === true;
    // During the 3–5 s GameWatch yield cooldown, keep GPU yielded (`-ngl 0`) so rapid Alt-Tab
    // bounces never thrash multi-GB GPU weight loads.
    const gpuBusy = rawGpuBusy || (this.opts.gpuBusy !== undefined && this.isInYieldCooldown());
    const desiredGpuLayers = normalizeGpuLayers(cfg.gpuLayers, gpuBusy);
    const desiredCpuMoe = normalizeCpuMoeLayers(cfg.cpuMoeLayers, desiredGpuLayers);
    const hostRamBytes =
      this.opts.hostRamBytes ??
      this.opts.resourceGovernor?.getSnapshot().systemRamBytes ??
      totalmem();
    const baseDesiredKey = JSON.stringify({
      binaryPath,
      modelPath,
      modelFile,
      mmprojPath,
      loraPath: resolvedLoraPath,
      loraSha256: resolvedLoraSha256,
      loraScale: resolvedLoraScale,
      contextSize: cfg.contextSize ?? 16_384,
      gpuLayers: desiredGpuLayers,
      flashAttention: cfg.flashAttention !== false,
      asymmetricKv: cfg.asymmetricKv ?? null,
      preferTurboQuant: cfg.preferTurboQuant === true,
      preferExpectedAttention: cfg.preferExpectedAttention === true,
      kvCachePrecision: cfg.kvCachePrecision ?? "q8_0",
      kvCacheKeyPrecision: cfg.kvCacheKeyPrecision ?? null,
      kvCacheValuePrecision: cfg.kvCacheValuePrecision ?? null,
      enableMtp: cfg.enableMtp ?? false,
      speculativeMode: cfg.speculativeMode ?? null,
      draftModelPath: cfg.draftModelPath ?? null,
      draftModelSha256: cfg.draftModelSha256 ?? null,
      draftGpuLayers: cfg.draftGpuLayers ?? null,
      mtpDraftTokens: cfg.mtpDraftTokens ?? 0,
      specDraftNMin: cfg.specDraftNMin ?? null,
      specDraftPMin: cfg.specDraftPMin ?? null,
      batchSize: cfg.batchSize ?? null,
      ubatchSize: cfg.ubatchSize ?? null,
      cacheReuseTokens: cfg.cacheReuseTokens ?? null,
      modelsDir: cfg.modelsDir ?? null,
      ctxCheckpoints: cfg.ctxCheckpoints ?? null,
      checkpointMinStep: cfg.checkpointMinStep ?? null,
      thinkingSlotPolicy: cfg.thinkingSlotPolicy ?? "auto",
      specMinAcceptanceRate: cfg.specMinAcceptanceRate ?? null,
      enableHiddenStateProbe: cfg.enableHiddenStateProbe === true,
      cpuMoeLayers: desiredCpuMoe,
      moeTensorOverride: cfg.moeTensorOverride ?? null,
      cacheRamMb: cfg.cacheRamMb ?? resolveDefaultCacheRamMb(hostRamBytes),
      parallelSlots: resolveParallelSlots(cfg.parallelSlots),
      enableJinja: cfg.enableJinja !== false,
      reasoningBudget: cfg.reasoningBudget ?? "auto",
      reasoningBudgetMessage: cfg.reasoningBudgetMessage ?? "auto",
      gpuPluginPath: cfg.gpuPlugin?.path ?? null,
      gpuPluginSha: cfg.gpuPlugin?.expectedSha256 ?? null,
      supportsAudioInput: cfg.supportsAudioInput ?? null,
      rpcEndpoints: cfg.rpcTunnels?.map((t) => t.localEndpoint ?? "") ?? cfg.rpcEndpoints ?? null,
      enableStaticBasePrefixCache: cfg.enableStaticBasePrefixCache === true,
      staticBasePrefixPromptSha:
        cfg.enableStaticBasePrefixCache === true && cfg.staticBasePrefixPrompt
          ? createHash("sha256")
              .update(cfg.staticBasePrefixPrompt, "utf8")
              .digest("hex")
              .slice(0, 16)
          : null,
      slotCacheDir: cfg.slotCacheDir ?? this.opts.slotCacheDir ?? null,
      executionEngineProfile: isExecutionEngineProfileId(cfg.executionEngineProfile)
        ? cfg.executionEngineProfile
        : DEFAULT_EXECUTION_ENGINE_PROFILE,
    });
    const specDisabledForConfig =
      this.specAutoDisabledBaseKey === baseDesiredKey ||
      (this.runningBaseKey === baseDesiredKey && this.specAcceptanceTracker.isDisabled());
    const desiredKey = JSON.stringify({
      base: baseDesiredKey,
      specAutoDisabled: specDisabledForConfig,
    });

    const ownActiveDepth = this.activeTurnScope.getStore()?.depth ?? 0;
    if (this.child && this.conn && (this.runningKey === desiredKey || ownActiveDepth > 0)) {
      this.runningLoraIncompatibleReason = loraRejectReason;
      this.scheduleIdleUnload();
      return this.conn;
    }

    if (this.starting) {
      if (ownActiveDepth > 0) {
        this.reentrantStartDepth += ownActiveDepth;
        const waiters = this.activeTurnWaiters.splice(0, this.activeTurnWaiters.length);
        for (const resolveWaiter of waiters) resolveWaiter();
        try {
          return await this.starting.wait(signal);
        } finally {
          this.reentrantStartDepth = Math.max(0, this.reentrantStartDepth - ownActiveDepth);
        }
      }
      return this.starting.wait(signal);
    }

    if (signal?.aborted) throw new Error("Managed llama-server startup cancelled.");
    const gen = this.disposeGeneration;
    if (ownActiveDepth > 0) {
      this.reentrantStartDepth += ownActiveDepth;
    }
    const coordinator = new SharedBootCoordinator<RunningConnection>(async (bootSignal) => {
      try {
        while (
          this.activeTurns > Math.max(ownActiveDepth, this.reentrantStartDepth) &&
          this.disposeGeneration === gen &&
          !bootSignal.aborted
        ) {
          await this.waitForActiveTurnsDrain(60_000);
        }
        if (this.disposeGeneration !== gen || bootSignal.aborted) {
          throw new Error("Managed llama-server startup cancelled.");
        }
        if (this.child) {
          await this.stopInternal();
        }
      } finally {
        if (ownActiveDepth > 0) {
          this.reentrantStartDepth = Math.max(0, this.reentrantStartDepth - ownActiveDepth);
        }
      }
      if (this.disposeGeneration !== gen || bootSignal.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }
      await this.opts.checkModelFile?.(modelPath);
      // One that ends, or that a crash left, still holds the card's memory this one is measured by.
      await Promise.all(this.ending);
      await endLeftHelpers();

      // Evict stale static base-prefix slot cache files immediately when switching models.
      if (this.lastStaticSlotModelPath && this.lastStaticSlotModelPath !== modelPath) {
        await this.wipeStaticBasePrefixCache("model-change").catch(() => undefined);
      }

      const capabilities = this.opts.probeCapabilities
        ? await this.opts.probeCapabilities(binaryPath)
        : await probeLlamaServerCapabilities(binaryPath);
      this.lastCapabilities = capabilities;
      if (this.disposeGeneration !== gen || bootSignal.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Optional `GGML_BACKEND_DL=ON` GPU plugin pre-spawn `openNoFollow` SHA-256 verification.
      let spawnEnv: NodeJS.ProcessEnv;
      if (cfg.gpuPlugin && desiredGpuLayers !== "0") {
        const pluginCheck = await verifyGpuPluginBeforeLoad(cfg.gpuPlugin.path, {
          expectedSha256: cfg.gpuPlugin.expectedSha256,
        });
        if (!pluginCheck.ok) {
          throw new Error(`GPU plugin verification failed before spawn: ${pluginCheck.reason}`);
        }
        spawnEnv = buildDynamicBackendEnv({
          pluginPath: pluginCheck.pluginPath,
          binaryPath,
          baseEnv: buildLlamaServerEnv(binaryPath, "0"),
        });
      } else {
        spawnEnv = buildLlamaServerEnv(binaryPath, desiredGpuLayers === "0" ? "0" : "99");
      }

      // Strictly opt-in Zero-PII Static Base-Prefix Cache dir resolution & validation.
      let staticSlotCacheDir: string | null = null;
      if (cfg.enableStaticBasePrefixCache === true) {
        const promptCheck = validateStaticBasePrefixPrompt(cfg.staticBasePrefixPrompt);
        if (!promptCheck.ok) {
          throw new Error(promptCheck.reason);
        }
        staticSlotCacheDir = await resolveStaticBasePrefixCacheDir({
          slotCacheDir: cfg.slotCacheDir ?? this.opts.slotCacheDir ?? null,
          dataDir: cfg.dataDir ?? this.opts.dataDir ?? null,
        });
        this.lastStaticSlotCacheDir = staticSlotCacheDir;
      }

      const explicitPort =
        typeof cfg.port === "number" &&
        Number.isInteger(cfg.port) &&
        cfg.port >= 1 &&
        cfg.port <= 65535
          ? cfg.port
          : 0;
      const port = explicitPort > 0 ? explicitPort : await this.portAllocator();
      if (this.disposeGeneration !== gen || bootSignal.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Per-launch 256-bit random bearer token — never logged or exposed.
      const apiKey = randomBytes(32).toString("hex");
      const baseUrl = `http://${LOOPBACK_LLAMA_HOST}:${port}`;

      const wantsRpc =
        (Array.isArray(cfg.rpcTunnels) && cfg.rpcTunnels.length > 0) ||
        (Array.isArray(cfg.rpcEndpoints) && cfg.rpcEndpoints.length > 0);
      let resolvedLlamaCppBuild: string | number | null | undefined = cfg.llamaCppBuild;
      if (wantsRpc && (resolvedLlamaCppBuild === undefined || resolvedLlamaCppBuild === null)) {
        resolvedLlamaCppBuild = this.opts.probeBuildNumber
          ? await this.opts.probeBuildNumber(binaryPath)
          : await probeLlamaServerBuildNumber(binaryPath);
      }

      if (this.specAutoDisabledBaseKey !== baseDesiredKey) this.specAutoDisabledBaseKey = null;
      const effectiveSpecMode = specDisabledForConfig ? ("none" as const) : cfg.speculativeMode;
      const { totalVramBytes, freeVramBytes } = resolveLaunchVram(cfg, this.opts.resourceGovernor);
      const modelsDir = cfg.modelsDir?.trim() || dirname(modelPath);
      const catalogMeta =
        (cfg.modelId ? findCatalogEntry(cfg.modelId)?.model : null) ??
        findCatalogEntry(basename(modelPath))?.model ??
        null;
      const draftCheck = await resolveAndVerifyPreSpawnDraft({
        effectiveSpecMode,
        specDisabledForConfig,
        desiredGpuLayers,
        explicitDraftModelPath: cfg.draftModelPath ?? null,
        explicitDraftModelSha256: cfg.draftModelSha256 ?? null,
        targetModelMeta: {
          ...(catalogMeta ?? {}),
          ...(cfg.modelMeta ?? {}),
          fileName: cfg.modelMeta?.fileName ?? catalogMeta?.fileName ?? modelPath,
          label: cfg.modelMeta?.label ?? catalogMeta?.label ?? cfg.modelId ?? "",
        },
        modelsDir,
        totalVramBytes,
        freeVramBytes,
        capabilities,
        parallelSlots: resolveParallelSlots(cfg.parallelSlots),
        ...(cfg.mtpDraftTokens !== undefined ? { draftTokens: cfg.mtpDraftTokens } : {}),
      });
      const draftRejectReason = draftCheck.rejectReason;
      if (draftRejectReason) this.lastError = draftRejectReason;

      if (cfg.controlVectorPath?.trim()) {
        const cvPath = cfg.controlVectorPath.trim();
        if (
          !isSafeControlVectorGgufPath(cvPath) ||
          !hasSafeNonSymlinkControlVectorPath(cvPath, true)
        ) {
          throw new Error(
            "Refused llama-server --control-vector: path must be an existing regular .gguf file with zero symlinks in the target or ancestor directories.",
          );
        }
        const cvStat = await lstat(cvPath).catch(() => null);
        if (!cvStat || cvStat.isSymbolicLink() || !cvStat.isFile()) {
          throw new Error(
            "Refused llama-server --control-vector: target must exist on disk as a regular non-symlink .gguf file.",
          );
        }
        // Extra check on parent dir via async lstat to guard against last-moment swap
        const parentStat = await lstat(dirname(resolve(cvPath))).catch(() => null);
        if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
          throw new Error(
            "Refused llama-server --control-vector: parent directory must be a real non-symlink directory.",
          );
        }
      }

      const built = buildManagedLlamaServerArgs({
        config: {
          ...cfg,
          ...(effectiveSpecMode !== undefined ? { speculativeMode: effectiveSpecMode } : {}),
          ...(specDisabledForConfig
            ? { enableMtp: false, draftModelPath: null }
            : draftRejectReason
              ? { draftModelPath: null }
              : {}),
          modelPath,
          mmprojPath,
          loraPath: resolvedLoraPath,
          loraScale: resolvedLoraScale,
        },
        port,
        apiKey,
        gpuBusy,
        hostRamBytes,
        totalVramBytes,
        freeVramBytes,
        modelsDir,
        verifiedDraftModelPath: draftCheck.verifiedDraftModelPath,
        draftVerificationCompleted: true,
        verifiedDraftSpecType: draftCheck.verifiedDraftSpecType,
        verifiedDraftRecommendedMax: draftCheck.verifiedDraftRecommendedMax,
        verifiedDraftRecommendedPMin: draftCheck.verifiedDraftRecommendedPMin,
        capabilities,
        staticSlotCacheDir,
        llamaCppBuild: resolvedLlamaCppBuild,
        rpcTunnelManager: this.opts.rpcTunnelManager ?? null,
        handsOff: this.isEffectiveHandsOff(),
      });
      // Off because it did not help, it stays off, and so does that reason.
      if (!specDisabledForConfig) this.unusedDraft = draftLeftOut(draftCheck, built.activeDraftModelPath);

      await Promise.all(this.ending);
      // Whoever came after an abort has looked for a server to stop, and found none yet.
      if (this.disposeGeneration !== gen || bootSignal.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }
      let stderrTail = "";
      let spawnError: Error | null = null;
      const child = this.spawnImpl(binaryPath, built.args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        windowsHide: true,
        env: spawnEnv,
      });

      this.child = child;
      this.supportsChatTemplateKwargs = true;
      this.runningGpuLayers = built.gpuLayers;
      this.runningMtpEnabled = built.mtpEnabled;
      this.runningCpuMoeLayers = built.cpuMoeLayers;
      this.runningParallelSlots = built.parallelSlots;
      this.runningKvUnified = built.kvUnified;
      this.runningJinjaEnabled = built.jinjaEnabled;
      this.runningReasoningBudget = built.reasoningBudget;
      this.runningSupportsAudioInput = built.supportsAudioInput;
      this.runningStaticBasePrefixCacheActive = built.staticBasePrefixCacheActive;
      this.runningStaticBasePrefixFileName = built.staticBasePrefixFileName;
      this.runningAsymmetricKvActive = built.asymmetricKvActive;
      this.runningLoraPath = built.activeLoraPath;
      this.runningLoraIncompatibleReason = loraRejectReason;
      this.runningTurboQuantActive = built.turboQuantActive;
      this.runningExpectedAttentionActive = built.expectedAttentionActive;
      this.runningEagle3Enabled = built.eagle3Enabled;
      this.runningActiveSpecType = built.activeSpecType;
      this.runningActiveDraftModelPath = built.activeDraftModelPath;
      this.runningBatchSize = built.batchSize;
      this.runningUbatchSize = built.ubatchSize;
      this.runningCacheReuseTokens = built.cacheReuseTokens;
      this.runningRequestedExecutionEngineProfile = built.requestedExecutionEngineProfile;
      this.runningActiveExecutionEngineProfile = built.activeExecutionEngineProfile;
      this.runningExecutionEngineFallbackOccurred = built.executionEngineFallbackOccurred;
      this.runningExecutionEngineFallbackCode = built.executionEngineFallbackCode;
      this.runningExecutionEngineFallbackReason = built.executionEngineFallbackReason;
      this.runningExecutionEngineLaunchArgOverrides = [...built.executionEngineLaunchArgOverrides];
      this.runningAotWarmupExecuted = false;
      this.runningAotWarmupMs = null;
      this.runningAotWarmupError = null;
      this.specAcceptanceTracker = new SpeculativeAcceptanceTracker({
        specType: built.activeSpecType,
        ...(cfg.specMinAcceptanceRate !== undefined
          ? { minBreakEvenRate: cfg.specMinAcceptanceRate }
          : {}),
      });
      this.slot0FlushGuard = new Slot0ThinkingFlushGuard(cfg.thinkingSlotPolicy ?? "auto");
      this.runningHiddenStateProbeEnabled = built.hiddenStateProbeEnabled;
      this.runningRpcEndpoints = [...built.rpcEndpoints];
      if (built.staticBasePrefixCacheActive) {
        this.lastStaticSlotModelPath = modelPath;
      }

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        const safe = redactToken(chunk, apiKey);
        stderrTail = (stderrTail + safe).slice(-MAX_STDERR_TAIL_CHARS);
      });
      child.on("error", (err: Error) => {
        spawnError = err;
        this.lastError = redactToken(err.message, apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });
      child.once("exit", () => {
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });

      try {
        await this.waitForHealth(
          baseUrl,
          apiKey,
          () => spawnError,
          () => stderrTail,
          () => this.child === child,
          () => this.disposeGeneration !== gen || bootSignal.aborted,
          bootSignal,
        );
        if (this.disposeGeneration !== gen || bootSignal.aborted) {
          await this.terminateChild(child);
          throw new Error("Managed llama-server disposed during startup.");
        }
        const modelId = cfg.modelId?.trim() || modelPath;
        if (
          built.activeExecutionEngineProfile === "lumine2-streaming" &&
          !this.isEffectiveHandsOff()
        ) {
          await this.runAotWarmupRequest(baseUrl, apiKey, modelId, bootSignal);
        }
        const conn: RunningConnection = {
          baseUrl,
          port,
          apiKey,
          modelPath,
          modelId,
          contextSize: cfg.contextSize ?? 16_384,
          unifiedVision: built.unifiedVision,
          supportsAudioInput: built.supportsAudioInput,
          parallelSlots: built.parallelSlots,
          kvUnified: built.kvUnified,
          sharedCells: built.sharedCells,
          cacheRamMb: built.cacheRamMb,
          jinjaEnabled: built.jinjaEnabled,
          reasoningBudget: built.reasoningBudget,
          modelSupportsThinking: built.modelSupportsThinking,
          supportsReasoningBudget: capabilities.supportsReasoningBudget,
          supportsSlotSavePath: capabilities.supportsSlotSavePath,
          supportsCtxCheckpoints: capabilities.supportsCtxCheckpoints,
          ctxCheckpoints: built.ctxCheckpoints,
          activeSpecType: built.activeSpecType,
          activeDraftModelPath: built.activeDraftModelPath,
          batchSize: built.batchSize,
          ubatchSize: built.ubatchSize,
          cacheReuseTokens: built.cacheReuseTokens,
          staticBasePrefixCacheActive: built.staticBasePrefixCacheActive,
          staticBasePrefixFileName: built.staticBasePrefixFileName,
          staticSlotCacheDir: built.staticBasePrefixCacheActive ? staticSlotCacheDir : null,
          requestedExecutionEngineProfile: built.requestedExecutionEngineProfile,
          activeExecutionEngineProfile: built.activeExecutionEngineProfile,
          executionEngineFallbackOccurred: built.executionEngineFallbackOccurred,
          executionEngineFallbackCode: built.executionEngineFallbackCode,
          executionEngineFallbackReason: built.executionEngineFallbackReason,
          executionEngineLaunchArgOverrides: [...built.executionEngineLaunchArgOverrides],
          aotWarmupExecuted: this.runningAotWarmupExecuted,
          aotWarmupMs: this.runningAotWarmupMs,
          aotWarmupError: this.runningAotWarmupError,
        };
        this.conn = conn;
        this.runningBaseKey = baseDesiredKey;
        this.runningKey = desiredKey;
        this.lastError = loraRejectReason ?? draftRejectReason;
        this.registerResourceSlot({
          modelPath,
          mmprojPath,
          modelId: cfg.modelId,
          gpuLayers: built.gpuLayers,
          unifiedVision: built.unifiedVision,
          audioInputActive:
            built.supportsAudioInput || isQwen3OmniThinkerModel(cfg.modelMeta, cfg.modelId, modelPath),
          contextSize: built.sharedCells ?? cfg.contextSize ?? 16_384,
          kvKeyPrecision: built.kvKeyPrecision,
          kvValuePrecision: built.kvValuePrecision,
          parallelSlots: built.parallelSlots,
          kvUnified: built.kvUnified,
          mtpEnabled: built.mtpEnabled,
          draftModelPath: built.activeDraftModelPath,
          draftGpuLayers: cfg.draftGpuLayers ?? 99,
          draftUbatchSize: built.draftUbatchSize,
          draftKvPrecision: built.draftKvPrecision,
          ctxCheckpoints: built.ctxCheckpoints,
          specType: built.activeSpecType,
          cpuMoeLayers: built.cpuMoeLayers,
          moeTensorOverride: built.moeOffloadBlockedByHostRam ? null : (cfg.moeTensorOverride ?? null),
          cacheRamMb: built.cacheRamMb,
        });
        this.scheduleIdleUnload();
        if (options?.forActiveTurn !== true && this.slot0PrewarmProvider !== null) {
          this.scheduleBackgroundSlot0Prewarm(conn);
        }
        return conn;
      } catch (err) {
        this.lastError = redactToken(err instanceof Error ? err.message : String(err), apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
        await this.terminateChild(child);
        throw err;
      }
    });

    this.starting = coordinator;
    // Until it is over, or nobody waits for it any more: when the caller that began it gives up,
    // others may still wait, and one that comes then must not start a second server.
    const over = (): void => {
      if (this.starting === coordinator) this.starting = null;
    };
    coordinator.promise.then(over, over);
    coordinator.controller.signal.addEventListener("abort", over, { once: true });
    return coordinator.wait(signal);
  }

  getLastCapabilities(): LlamaServerCapabilities | null {
    return this.lastCapabilities ? { ...this.lastCapabilities } : null;
  }

  private clearActiveChildState(): void {
    this.clearIdleTimer();
    this.clearDeferredYieldTimer();
    this.cancelPendingSlot0Prewarm();
    this.tokenBiasCache.clear();
    this.tokenBiasWordCache.clear();
    this.tokenBiasInFlight.clear();
    this.lastPrewarmedPrefixFingerprint = null;
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    this.runningLoraPath = null;
    this.runningLoraIncompatibleReason = null;
    this.runningHiddenStateProbeEnabled = false;
    void this.opts.resourceGovernor?.releaseSlot("llm");
  }

  private registerResourceSlot(input: {
    modelPath: string;
    mmprojPath: string | null;
    modelId?: string;
    gpuLayers: string;
    unifiedVision: boolean;
    audioInputActive?: boolean;
    contextSize: number;
    kvKeyPrecision: LlamaCliKvPrecision;
    kvValuePrecision: LlamaCliKvPrecision;
    parallelSlots: number;
    kvUnified?: boolean;
    mtpEnabled: boolean;
    draftModelPath?: string | null;
    draftGpuLayers?: number | "all" | "auto" | "0" | null;
    draftUbatchSize?: number | null;
    draftKvPrecision?: "f16" | "q8_0";
    ctxCheckpoints?: number | null;
    specType?: string | null;
    cpuMoeLayers: number | null;
    moeTensorOverride: string | null;
    cacheRamMb: number;
  }): void {
    if (!this.opts.resourceGovernor) return;
    const footprint = estimateManagedLlamaResourceFootprint(input);
    const isQwen3Omni = isQwen3OmniThinkerModel(null, input.modelId, input.modelPath);
    this.opts.resourceGovernor.registerSlot({
      id: "llm",
      kind: "llm",
      label: isQwen3Omni
        ? "Managed llama-server (Qwen3-Omni-30B-A3B-Thinker)"
        : input.unifiedVision
          ? "Managed llama-server (Unified LLM + Vision)"
          : "Managed llama-server (LLM)",
      vramBytes: footprint.vramBytes,
      ramBytes: footprint.ramBytes,
      priority: 100,
      evictable: false,
    });
  }

  private async waitForHealth(
    baseUrl: string,
    apiKey: string,
    getSpawnError: () => Error | null,
    getStderrTail: () => string,
    isActiveChild: () => boolean,
    isDisposed: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await waitForManagedLlamaHealth({
      fetchImpl: this.fetchImpl,
      baseUrl,
      apiKey,
      startupTimeoutMs: this.opts.startupTimeoutMs,
      getSpawnError,
      getStderrTail,
      isActiveChild,
      isDisposed,
      signal,
    });
  }

  /**
   * Executes a real 1-token AOT kernel & prefix warmup request right after `llama-server`
   * becomes healthy under the `lumine2-streaming` execution engine profile.
   */
  private async runAotWarmupRequest(
    baseUrl: string,
    apiKey: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await executeManagedLlamaAotWarmup({
      fetchImpl: this.fetchImpl,
      baseUrl,
      apiKey,
      modelId,
      signal,
    });
    this.runningAotWarmupExecuted = result.executed;
    this.runningAotWarmupMs = result.elapsedMs;
    this.runningAotWarmupError = result.error;
  }

  /** A streamed chat step's limit (see `llamaStreamDeadline.ts`). */
  private newStreamDeadline(): StreamDeadline {
    const flat = Math.max(1_000, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    return new StreamDeadline(
      {
        firstSignMs: flat,
        quietMs: flat,
        firmEndMs: Math.max(DEFAULT_STREAM_LIMITS.firmEndMs, flat),
        ...this.opts.streamLimits,
      },
      this.now,
    );
  }

  private postChatCompletionHost(): PostChatCompletionHost {
    return {
      fetchImpl: this.fetchImpl,
      requestTimeoutMs: this.opts.requestTimeoutMs,
      getSupportsChatTemplateKwargs: () => this.supportsChatTemplateKwargs,
      setSupportsChatTemplateKwargs: (supported: boolean) => {
        this.supportsChatTemplateKwargs = supported;
      },
      getActiveTurns: () => this.activeTurns,
      scheduleIdleUnload: () => this.scheduleIdleUnload(),
    };
  }

  private chatStepHost(): ChatStepHost {
    return {
      ...this.postChatCompletionHost(),
      slot0FlushGuard: this.slot0FlushGuard,
      specAcceptanceTracker: this.specAcceptanceTracker,
      now: this.now,
      getRunningBaseKey: () => this.runningBaseKey,
      setSpecAutoDisabledBaseKey: (key: string) => {
        if (this.specAutoDisabledBaseKey === key) return;
        this.specAutoDisabledBaseKey = key;
        this.unusedDraft = unusedDraft(this.runningActiveDraftModelPath, "no-help");
      },
      currentConfig: () => this.currentConfig(),
      newStreamDeadline: () => this.newStreamDeadline(),
      resolveWordLogitBias: (conn, words, signal) => this.resolveWordLogitBias(conn, words, signal),
      postChatCompletion: (conn, baseBody, signal, acceptHeader, requestOpts) =>
        this.postChatCompletion(conn, baseBody, signal, acceptHeader, requestOpts),
    };
  }

  private completionsAndSlotsHost(): CompletionsAndSlotsHost {
    return {
      id: this.id,
      locality: this.locality,
      fetchImpl: this.fetchImpl,
      slot0FlushGuard: this.slot0FlushGuard,
      currentConfig: () => this.currentConfig(),
      isEffectiveHandsOff: (override) => this.isEffectiveHandsOff(override),
      ensureStarted: (signal) => this.ensureStarted(signal),
      postChatCompletion: (conn, baseBody, signal, acceptHeader, requestOpts) =>
        this.postChatCompletion(conn, baseBody, signal, acceptHeader, requestOpts),
      beginActiveTurn: (kind) => this.beginActiveTurn(kind),
      endActiveTurn: (kind) => this.endActiveTurn(kind),
      runInActiveTurn: (kind, fn) => this.runInActiveTurn(kind, fn),
    };
  }

  /**
   * Translates a list of `{ text, logit }` word biases (e.g. `FIRST_PERSON_WORDS`) into
   * model-specific single-token IDs once per loaded model via `POST /tokenize` (cached per model).
   */
  async resolveWordLogitBias(
    conn: RunningConnection,
    words: readonly WordLogitBias[],
    signal?: AbortSignal,
  ): Promise<Record<string, number>> {
    return resolveWordLogitBiasRequest(
      {
        fetchImpl: this.fetchImpl,
        requestTimeoutMs: this.opts.requestTimeoutMs,
        tokenBiasCache: this.tokenBiasCache,
        tokenBiasWordCache: this.tokenBiasWordCache,
        tokenBiasInFlight: this.tokenBiasInFlight,
      },
      conn,
      words,
      signal,
    );
  }

  /**
   * Sends a `/v1/chat/completions` request authenticated with the random bearer token,
   * pinning `id_slot` / `cache_prompt` for dual-slot isolation, honoring `enableThinking`
   * (with automatic HTTP 400/422 retry fallback), and attaching `logit_bias` strictly when
   * `enableThinking === false`.
   */
  async postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader = "application/json",
    requestOpts?: PostChatCompletionOptions,
  ): Promise<Response> {
    return postChatCompletionRequest(
      this.postChatCompletionHost(),
      conn,
      baseBody,
      signal,
      acceptHeader,
      requestOpts,
    );
  }

  /** Executes a single streaming or JSON chat step on slot 0 or isolated slot 1. */
  async runChatStep(
    conn: RunningConnection,
    input: ManagedLlamaChatStepInput,
  ): Promise<SharedModelStepResult> {
    return executeManagedLlamaChatStep(this.chatStepHost(), conn, input);
  }

  /** Executes a stateless Tier-2 (`deep_verify`) candidate verifier pass strictly on `STATELESS_SLOT_ID`. */
  async runStatelessVerifier(input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    modelId?: string;
    signal?: AbortSignal;
  }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }> {
    return runManagedStatelessVerifier(this.completionsAndSlotsHost(), input);
  }

  /** `ProviderAdapter.complete()` over the managed loopback `llama-server` (pinned to slot 0). */
  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    return executeManagedComplete(this.completionsAndSlotsHost(), req);
  }

  getContextSize(): number {
    return this.currentConfig().contextSize ?? 16_384;
  }

  isRunning(): boolean {
    return this.conn !== null;
  }

  /** `ProviderAdapter.createSession()` backed by the unified loopback `llama-server`. */
  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    assertProviderClassificationAllowed(
      options.dataClassification ?? "workspace",
      this.locality,
      this.id,
    );
    return new ManagedLlamaChatSession(this, options.modelId, options.systemPrompt);
  }

  /** Executes a RAM-only `libmtmd` multimodal completion combining optional text, `image_url`, and `input_audio`. */
  async completeMultimodal(req: ManagedLlamaMultimodalRequest): Promise<ProviderResponse> {
    return executeManagedCompleteMultimodal(this.completionsAndSlotsHost(), req);
  }

  /** `VisionDescriber.describeImage()` served by the same running `llama-server` process when `mmprojPath` is configured. */
  async describeImage(
    imagePng: Buffer,
    options: VisionDescribeOptions & {
      omniAudio?: OmniAudioTransportEnvelope | null;
      handsOff?: boolean;
      onAudioTaint?: (taint: AudioTaintContext) => void;
    },
  ): Promise<string | null> {
    return executeManagedDescribeImage(this.completionsAndSlotsHost(), imagePng, options);
  }

  /** Saves the static stock base-prefix KV/checkpoint snapshot into `llama-slots`. */
  async saveStaticBasePrefixSlot(
    staticBasePrompt: string,
    options?: { signal?: AbortSignal; hostName?: string },
  ): Promise<{ ok: true; fileName: string } | { ok: false; reason: string }> {
    return executeStaticBasePrefixSlotAction(
      this.completionsAndSlotsHost(),
      "save",
      staticBasePrompt,
      options,
    );
  }

  /** Restores a verified zero-PII static stock base-prefix snapshot into slot 0. */
  async restoreStaticBasePrefixSlot(
    staticBasePrompt: string,
    options?: { signal?: AbortSignal; hostName?: string },
  ): Promise<{ ok: true; fileName: string } | { ok: false; reason: string }> {
    return executeStaticBasePrefixSlotAction(
      this.completionsAndSlotsHost(),
      "restore",
      staticBasePrompt,
      options,
    );
  }

  /** Attaches or clears the provider supplying what his next message goes on from. */
  setSlot0PrewarmProvider(provider: Slot0PrewarmProvider | null): void {
    this.slot0PrewarmProvider = provider;
  }

  /** Returns the SHA-256 prefix fingerprint last prewarmed on slot 0 for the active server instance, or `null`. */
  getLastPrewarmedPrefixFingerprint(): string | null {
    return this.lastPrewarmedPrefixFingerprint;
  }

  private cancelPendingSlot0Prewarm(): void {
    if (this.slot0PrewarmAbort) {
      this.slot0PrewarmAbort.abort();
      this.slot0PrewarmAbort = null;
    }
  }

  private slot0PrewarmHost(): Slot0PrewarmHost {
    return {
      isEffectiveHandsOff: () => this.isEffectiveHandsOff(),
      isGpuBusy: () => this.opts.gpuBusy?.() === true,
      getActiveTurns: () => this.activeTurns,
      getLastPrewarmedPrefixFingerprint: () => this.lastPrewarmedPrefixFingerprint,
      setLastPrewarmedPrefixFingerprint: (fp) => {
        this.lastPrewarmedPrefixFingerprint = fp;
      },
      fetchImpl: this.fetchImpl,
      runChatStep: (conn, step) => this.runChatStep(conn, step),
      resolveWordLogitBias: (conn, words, signal) =>
        this.resolveWordLogitBias(conn, words, signal),
    };
  }

  /** Runs one reading ahead, in place of the one before. His message ends it, and so does `signal`. */
  private async reading<T>(read: (stop: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    this.cancelPendingSlot0Prewarm();
    const ctrl = new AbortController();
    this.slot0PrewarmAbort = ctrl;
    try {
      return await read(signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal);
    } finally {
      if (this.slot0PrewarmAbort === ctrl) this.slot0PrewarmAbort = null;
    }
  }

  private scheduleBackgroundSlot0Prewarm(conn: RunningConnection): void {
    const provider = this.slot0PrewarmProvider;
    if (!provider || this.isEffectiveHandsOff() || this.activeTurns > 0) return;
    void this.reading(async (signal) => {
      await Promise.resolve();
      const free = (): boolean => !signal.aborted && this.conn === conn && this.activeTurns === 0;
      const spec = free() ? await provider() : null;
      if (free()) await executeSlot0PrefixPrewarm(this.slot0PrewarmHost(), conn, spec, { signal });
    }).catch(() => undefined);
  }

  /** See `ChatSessionLike.readAhead`. */
  async readAhead(start: Slot0PrewarmSpec, signal?: AbortSignal): Promise<boolean> {
    const { conn } = this;
    if (!conn || this.activeTurns > 0) return false;
    return this.reading((stop) => readAheadIfIdle(this.slot0PrewarmHost(), conn, start, stop), signal);
  }

  /**
   * For a sign that he is about to write: starts the server if need be and has it read what his
   * message will go on from, so that only the message itself is left to read. In mid-conversation
   * the server has all that already, and nothing is done. Abort-safe and zero-disk-write.
   */
  async prewarmSlot0Prefix(
    spec?: Slot0PrewarmSpec | null,
    options: { signal?: AbortSignal; force?: boolean; warmTokenize?: boolean } = {},
  ): Promise<Slot0PrewarmResult> {
    if (this.isEffectiveHandsOff()) {
      return { warmed: false, skippedReason: "hands-off", elapsedMs: 0 };
    }
    if (this.opts.gpuBusy?.() === true) {
      return { warmed: false, skippedReason: "gpu-busy", elapsedMs: 0 };
    }
    if (this.activeTurns > 0) {
      return { warmed: false, skippedReason: "active-turn", elapsedMs: 0 };
    }
    const cfg = this.currentConfig();
    if (!cfg.enabled) {
      return { warmed: false, skippedReason: "disabled", elapsedMs: 0 };
    }
    if (options.force !== true && this.conn && chatSlotOf(this.conn).holdsConversation()) {
      this.scheduleIdleUnload();
      return { warmed: true, skippedReason: "holds-conversation", elapsedMs: 0 };
    }
    const resolvedSpec = spec !== undefined ? spec : await this.slot0PrewarmProvider?.();
    if (!resolvedSpec || !resolvedSpec.systemPrompt.trim()) {
      return { warmed: false, skippedReason: "empty-prompt", elapsedMs: 0 };
    }
    const conn = await this.ensureStarted(options.signal, { forActiveTurn: true });
    // A server that ran already is about to be used: its idle time begins anew.
    this.scheduleIdleUnload();
    const read = (signal: AbortSignal): Promise<Slot0PrewarmResult> =>
      executeSlot0PrefixPrewarm(this.slot0PrewarmHost(), conn, resolvedSpec, { ...options, signal });
    return this.reading(read, options.signal);
  }

  /**
   * Evicts all `base_system_*.bin` static base-prefix slot cache files on `handsOff`,
   * `screen-lock`, or model change.
   */
  async wipeStaticBasePrefixCache(
    reason: "hands-off" | "screen-lock" | "model-change" | "manual" = "manual",
  ): Promise<number> {
    void reason;
    const cfg = this.currentConfig();
    const targetDir =
      this.conn?.staticSlotCacheDir ??
      this.lastStaticSlotCacheDir ??
      cfg.slotCacheDir ??
      this.opts.slotCacheDir ??
      null;
    if (!targetDir) return 0;
    const dataDir = cfg.dataDir ?? this.opts.dataDir ?? null;
    const removed = await wipeStaticBasePrefixCacheDir(targetDir, { dataDir });
    this.runningStaticBasePrefixCacheActive = false;
    this.runningStaticBasePrefixFileName = null;
    return removed;
  }

  /**
   * Privacy-boundary handler (`hands-off` / `screen-lock` / `revoked`): immediately kills
   * all active `llama-rpc` tunnels (locking/revoking in `< 100 ms`), stops `llama-server`,
   * releases all RAM-only `--cache-ram` prompt-cache pages, clears cached token-bias tables,
   * and wipes any opt-in `userCacheDir/llama-slots` static base-prefix `.bin` files.
   */
  async onPrivacyBoundary(reason: LlamaRpcPrivacyBoundary = "hands-off"): Promise<void> {
    await this.opts.rpcTunnelManager?.onPrivacyBoundary(reason);
    await this.stop();
    await this.wipeStaticBasePrefixCache(reason === "revoked" ? "hands-off" : reason);
  }

  /**
   * Yields GPU VRAM (e.g. when `GameWatch` enters fullscreen gaming):
   * - Always drains active in-flight turns (`activeTurns === 0`) unless `force: true`.
   * - In GameWatch mode (`respectMidChatGrace: true`, `reason: "game-watch"`, or `gpuBusy() === true`),
   *   honors the 3–5 s yield cooldown (`yieldCooldownMs = 4_000`) and 60 s mid-chat grace window
   *   (`midChatYieldGraceMs = 60_000`), deferring teardown cleanly so rapid Alt-Tab or active
   *   conversations never lose VRAM state mid-exchange.
   */
  async yieldGpu(options?: ManagedLlamaYieldOptions): Promise<ManagedLlamaYieldResult> {
    return executeManagedLlamaYieldGpu(
      {
        now: this.now,
        hasChild: () => this.child !== null,
        getActiveTurns: () => this.activeTurns,
        getLastYieldAtMs: () => this.lastYieldAtMs,
        setLastYieldAtMs: (ms) => {
          this.lastYieldAtMs = ms;
        },
        getLastChatTurnEndedAtMs: () => this.lastChatTurnEndedAtMs,
        isGpuBusy: () => this.opts.gpuBusy?.() === true,
        defaultActiveTurnDrainMs: this.opts.activeTurnDrainTimeoutMs,
        defaultYieldCooldownMs: this.opts.yieldCooldownMs,
        defaultMidChatYieldGraceMs: this.opts.midChatYieldGraceMs,
        clearDeferredYieldTimer: () => this.clearDeferredYieldTimer(),
        waitForActiveTurnsDrain: (timeoutMs) => this.waitForActiveTurnsDrain(timeoutMs),
        scheduleDeferredYield: (delayMs, yieldOpts) => this.scheduleDeferredYield(delayMs, yieldOpts),
        stop: () => this.stop(),
      },
      options,
    );
  }

  private scheduleDeferredYield(delayMs: number, options?: ManagedLlamaYieldOptions): void {
    this.clearDeferredYieldTimer();
    const targetChild = this.child;
    if (!targetChild) return;
    if (this.activeTurns > 0) this.deferredYieldOptions = options ?? {};
    this.deferredYieldTimer = setTimeout(() => {
      this.deferredYieldTimer = null;
      this.deferredYieldOptions = null;
      if (this.child !== targetChild) return;
      if (this.opts.gpuBusy && this.opts.gpuBusy() !== true) return;
      void this.yieldGpu(options).catch(() => undefined);
    }, Math.max(1, delayMs));
    this.deferredYieldTimer.unref();
  }

  private async stopInternal(): Promise<void> {
    this.clearIdleTimer();
    this.clearDeferredYieldTimer();
    this.cancelPendingSlot0Prewarm();
    this.tokenBiasCache.clear();
    this.tokenBiasWordCache.clear();
    this.tokenBiasInFlight.clear();
    this.lastPrewarmedPrefixFingerprint = null;
    const child = this.child;
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    this.runningRpcEndpoints = [];
    this.runningAsymmetricKvActive = false;
    this.runningLoraPath = null;
    this.runningLoraProjectScopeId = null;
    if (child) {
      await this.terminateChild(child);
    }
    await this.opts.rpcTunnelManager?.killAll("llama-server-stop", { lock: false });
    this.hostRamKvTierManager.evictAll("llama-server-stop");
    await this.opts.resourceGovernor?.releaseSlot("llm");
  }

  async stop(): Promise<void> {
    this.disposeGeneration += 1;
    this.deferredYieldOptions = null;
    this.starting?.abortAll("Managed llama-server stopped during startup.");
    this.starting = null;
    const waiters = this.activeTurnWaiters.splice(0, this.activeTurnWaiters.length);
    for (const resolveWaiter of waiters) resolveWaiter();
    await this.stopInternal();
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}
