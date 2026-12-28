import type { HardwareProfile } from "../hardwareTuner.ts";
import type { BrainModel, DedicatedVisionModel } from "../models.ts";
import type { SentinelPlaneSnapshot } from "../sentinelPlane.ts";
import type {
  ThermalVramPolicyDirective,
  ThermalVramPolicyThresholds,
  ThermalVramSnapshot,
  ThermalVramState,
} from "../thermalVramArbiter.ts";

/**
 * Pure type definitions for `ResourceGovernor` and `OnnxRuntimePool`.
 * Zero runtime imports or exports.
 */

/** Supported explicit GPU VRAM budget tiers. */
export type VramBudgetTierId = "8gb" | "12gb" | "16gb" | "24gb" | "32gb" | "enterprise";

/** Config setting value allowing automatic detection or explicit tier pinning. */
export type VramBudgetProfileSetting = "auto" | VramBudgetTierId;

/** Managed resource slot categories arbitrated by `ResourceGovernor`. */
export type ResourceSlotKind =
  | "llm"
  | "vision"
  | "stage"
  | "embedder"
  | "voice"
  | "onnx"
  | "wasm"
  | "reflex"
  | "room_twin";

/** Stage GPU-yield mode requested when VRAM headroom gets tight. */
export type StageYieldMode = "none" | "0fps-pause" | "2d-fallback";

/** Execution provider used by a pooled ONNX runtime session. */
export type OnnxExecutionProvider = "cpu" | "cuda" | "dml" | "coreml" | "webgpu";

/** Per-tier GPU VRAM + CPU RAM budget profile. */
export interface VramTierBudgetProfile {
  tier: VramBudgetTierId;
  label: string;
  /** True for the 16 GB VRAM primary consumer desktop target. */
  primaryTarget: boolean;
  /** Nominal discrete GPU VRAM capacity in GiB represented by this tier. */
  nominalVramGb: number;
  /** Recommended built-in brain tier for `"auto"` selection on this GPU class. */
  recommendedBrainTier: BrainModel["id"];
  /** Recommended rolling catalog preset ID for this GPU class. */
  recommendedBrainPresetId: string;
  /** Expected VRAM footprint of the recommended LLM (weights + Q8_0 KV) in GiB. */
  llmBudgetGb: number;
  /** Expected OS compositor + Electron + Babylon.js 3D stage VRAM in GiB. */
  osAndStageNominalGb: number;
  /** Expected OS + Stage VRAM after invoking `onStageYield` (2D / 0-FPS fallback) in GiB. */
  osAndStageYieldedGb: number;
  /** Recommended dedicated vision sidecar model for this VRAM tier. */
  visionModelId: DedicatedVisionModel["id"];
  /** Expected VRAM footprint of the recommended vision sidecar in GiB. */
  visionBudgetGb: number;
  /**
   * Minimum free GPU VRAM (GiB) required before launching the vision sidecar on GPU (`-ngl 99`);
   * below this threshold the governor forces CPU offload (`-ngl 0`).
   */
  visionMinFreeGpuVramGb: number;
  /** Whether optional GPU TTS (e.g. Qwen3-TTS) may allocate GPU VRAM on this tier. */
  allowGpuTts: boolean;
  /** Reserved GPU headroom for optional GPU TTS when enabled (0 when TTS is CPU-only). */
  gpuTtsHeadroomGb: number;
  /** Estimated combined steady-state peak VRAM across active GPU slots in GiB. */
  estimatedPeakVramGb: number;
  /** Recommended default context window in tokens for this tier. */
  recommendedContextSize: number;
  /** Whether Q8_0 KV cache quantization should be enabled by default on this tier. */
  recommendedLeanKv: boolean;
  /** Whether a tiny speculative draft model may co-reside in spare VRAM. */
  allowSpeculativeDraft: boolean;
  /** Human-readable summary of how the VRAM budget is partitioned. */
  summary: string;
}

/**
 * Tier policy evaluation for opt-in `Qwen3-Omni-30B-A3B-Thinker` (`P6-1` / `VO-8b`).
 * - `<= 16 GB` VRAM: strictly refused locally (recommend `Gemma 4 E4B` swap-in or BYO pinned-mTLS LAN `vLLM-Omni`).
 * - `24 GB` VRAM: requires `>= 32 GB` host RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS (`~21.5 GiB` peak VRAM, Talker disabled).
 * - `32 GB` VRAM: full GPU (`--n-cpu-moe 0`) + optional `Qwen3-TTS-0.6B` decoupled TTS (`~25.7–26.7 GiB` peak VRAM, Talker strictly disabled on `<= 32 GB`).
 */
export interface Qwen3OmniThinkerTierPolicy {
  allowed: boolean;
  tier: VramBudgetTierId;
  mode: "refused" | "moe-cpu-spill" | "full-gpu" | "full-gpu-enterprise";
  code: "ALLOWED" | "INSUFFICIENT_VRAM" | "INSUFFICIENT_HOST_RAM";
  recommendedNCpuMoe: number;
  minNCpuMoe: number;
  maxNCpuMoe: number;
  minRequiredHostRamGb: number;
  talkerAllowed: false;
  ttsPolicy: "refused" | "cpu-only-0-vram" | "optional-qwen3-tts-0.6b-decoupled";
  estimatedPeakVramGb: number;
  recommendedAlternatives: readonly ("gemma-4-e4b-omni" | "vllm-omni")[];
  reason: string;
}

/** Logical owner subsystem categories tracked in `ResourceGovernor.onnxPool`. */
export type OnnxPoolOwnerKind =
  | "embedder"
  | "sight"
  | "ocr"
  | "transcriber"
  | "liveSubtitles"
  | "voice"
  | "listener"
  | "other";

export interface OnnxPoolSessionEntry {
  /** Stable slot identifier (e.g. `"embedder"`, `"sight:florence2"`, `"ocr:ppocrv4"`, `"transcriber:whisper"`, `"liveSubtitles:vad"`, `"voice:kokoro"`, `"listener:moonshine"`). */
  id: string;
  /** Human-readable label for diagnostics and Settings telemetry. */
  label: string;
  /** Execution provider hosting this session. */
  executionProvider: OnnxExecutionProvider;
  /** Estimated host CPU RAM footprint in bytes. */
  estimatedRamBytes: number;
  /** Estimated GPU VRAM footprint in bytes (0 for CPU-only sessions). */
  estimatedVramBytes?: number;
  /** Custom idle eviction timeout in ms (defaults to pool default, 300_000 ms). */
  idleEvictMs?: number;
  /** Lower priority sessions are evicted first when tie-breaking LRU pressure eviction (default 10). */
  priority?: number;
  /** Optional owner subsystem tag for diagnostics and cross-module registration parity. */
  owner?: OnnxPoolOwnerKind;
  /**
   * True while the session must stay although no inference is running: a microphone that is on, a
   * sentence between two of its clauses. Asked before every eviction; it then counts as used.
   */
  inUse?: () => boolean;
  /** Disposes the underlying ONNX Runtime session / transformers.js pipeline. */
  dispose: () => Promise<void> | void;
}

/**
 * Canonical registration contract exported for every ONNX-backed subsystem (`embedder`, `sight`,
 * `ocr`, `transcriber`, `liveSubtitles`, and voice modules `OnnxVoice` & `Listener`):
 *
 * 1. Call `await governor.onnxPool.prepareAllocation(reg)` BEFORE allocating a new ONNX session
 *    so LRU / idle pressure eviction reclaims RAM first and peak RSS never spikes over cap.
 * 2. Call `governor.onnxPool.register(reg)` once the session is instantiated (or use
 *    `await governor.onnxPool.registerWithBudget(reg)` when registering an existing session).
 * 3. Guard inference with `acquire(id)` / `release(id)` (or `withLease(id, fn)`).
 * 4. Call `governor.onnxPool.unregister(id)` inside `rest()` / `dispose()`.
 */
export interface OnnxPoolRegistration extends OnnxPoolSessionEntry {
  owner: OnnxPoolOwnerKind;
}

export interface OnnxPoolBudgetDecision {
  granted: boolean;
  evictedIds: string[];
  freedBytes: number;
  projectedRamBytes: number;
  maxRamBytes: number;
  reason: string;
}

export interface OnnxPoolSessionSnapshot {
  id: string;
  label: string;
  owner?: OnnxPoolOwnerKind;
  executionProvider: OnnxExecutionProvider;
  estimatedRamBytes: number;
  estimatedVramBytes: number;
  idleEvictMs: number;
  priority: number;
  activeUsers: number;
  registeredAt: number;
  lastUsedAt: number;
}

export interface OnnxRuntimePoolOptions {
  /** Default idle timeout before calling `dispose()` on an unused session (default 300_000 ms). */
  defaultIdleEvictMs?: number;
  /** Sweep interval when the background timer is started (default 30s). */
  sweepIntervalMs?: number;
  /**
   * Hard total CPU RAM budget in bytes (static number or live getter).
   * Defaults to `computeOnnxPoolRamBudgetBytes(totalmem())`: `768 MiB` on `<= 8 GB` hosts,
   * `1,024 MiB` on `<= 16 GB` hosts, `2,048 MiB` on `<= 32 GB`, `4,096 MiB` above.
   */
  maxRamBytes?: number | (() => number);
  /** Injectable clock for deterministic testing (default `Date.now`). */
  now?: () => number;
  /** Optional listener notified whenever a session is evicted or disposed. */
  onEvict?: (event: { id: string; reason: "idle" | "ram-pressure" | "vram-pressure" | "dispose" }) => void;
}

export interface StageYieldRequest {
  reason: string;
  mode: Exclude<StageYieldMode, "none">;
  targetVramSavedBytes: number;
}

export interface StageYieldResult {
  yielded: boolean;
  mode: StageYieldMode;
  freedVramBytes?: number;
}

export interface ResourceSlotRegistration {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  /** Higher priority slots are protected over lower priority ones during eviction (default 50). */
  priority?: number;
  /** Whether the governor may invoke `onEvict` when memory pressure rises. */
  evictable?: boolean;
  /** Optional custom idle eviction timeout in ms (0 = never idle-evicted by governor). */
  idleEvictMs?: number;
  /** Optional callback to unload/dispose this slot under pressure, idle timeout, or anti-cheat lock. */
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ResourceSlotSnapshot {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority: number;
  evictable: boolean;
  idleEvictMs: number;
  lastUsedAt: number;
}

export interface ResourceAllocationRequest {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority?: number;
  evictable?: boolean;
  idleEvictMs?: number;
  /** Allow invoking `onStageYield` when GPU VRAM is tight. */
  allowStageYield?: boolean;
  /** Optional live free VRAM override (bytes) from driver/engine telemetry. */
  freeVramBytes?: number | null;
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ReflexSlotArbitrationRequest {
  /** Stable reflex slot id (defaults to `"reflex"`). */
  id?: string;
  /** Human-readable label (e.g. `"System-0 RF-DETR + System-1 Qwen3.5-0.8B DSL"`). */
  label?: string;
  /** Requested extra GPU VRAM bytes (capped strictly below `1.65 GiB`). */
  requestedVramBytes: number;
  /** Estimated host CPU RAM bytes. */
  estimatedRamBytes?: number;
  /** Live free GPU VRAM bytes if already probed, or null to probe via governor. */
  freeVramBytes?: number | null;
  /** True when `ANTICHEAT_HID_LOCKED` is set in SHM — forces immediate 0 MiB eviction & refusal. */
  antiCheatHidLocked?: boolean;
  /** True during active high-frequency S0/S1 burst so heavy Brain prefills cooperatively defer. */
  activeBurst?: boolean;
  /** Duration of cooperative Brain prefill deferral in ms (clamped to `<= 5,000 ms`). */
  deferBrainPrefillMs?: number;
  /** Optional disposal callback invoked immediately on anti-cheat lock or VRAM pressure. */
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ReflexSlotArbitrationDecision {
  readonly granted: boolean;
  readonly device: "gpu" | "cpu" | "denied";
  readonly tier: VramBudgetTierId;
  readonly allocatedVramBytes: number;
  readonly maxExtraVramBytes: number;
  readonly brainPrefillDeferred: boolean;
  readonly antiCheatHidLocked: boolean;
  readonly evictedSlots: readonly string[];
  readonly reason: string;
}

export interface ReflexResourceStatusSnapshot {
  readonly slotActive: boolean;
  readonly vramBytes: number;
  readonly maxExtraVramBytes: number;
  readonly brainPrefillDeferred: boolean;
  readonly antiCheatHidLocked: boolean;
  readonly lastAntiCheatEvictAtMs: number | null;
}

export interface ResourceAllocationDecision {
  granted: boolean;
  device: "gpu" | "cpu" | "denied";
  tier: VramBudgetTierId;
  stageYielded: boolean;
  stageYieldMode: StageYieldMode;
  evictedSlots: string[];
  projectedVramBytes: number;
  projectedRamBytes: number;
  cpuRamCapBytes: number;
  reason: string;
}

export interface VisionSpawnArbitrationRequest {
  modelPath: string;
  mmprojPath: string;
  source: "dedicated" | "brain";
  /** Estimated VRAM bytes for weights + mmproj + context headroom. */
  estimatedVramBytes: number;
  /** Estimated host RAM bytes if forced onto CPU (`-ngl 0`). */
  estimatedRamBytes?: number;
  /** Live free GPU VRAM bytes reported by engine/driver, or null if unknown. */
  freeVramBytes: number | null;
  localModelLoaded: boolean;
  gpuBusy: boolean;
}

export interface VisionSpawnArbitrationDecision {
  gpuLayers: "0" | "99";
  device: "gpu" | "cpu";
  tier: VramBudgetTierId;
  stageYielded: boolean;
  stageYieldMode: StageYieldMode;
  evictedSlots: string[];
  minRequiredGpuVramBytes: number;
  effectiveFreeVramBytes: number | null;
  reason: string;
}

export type CoWorkingFollowUpKind = "accessibility_read" | "cropped_ocr" | "full_vlm";

export interface CoWorkingVisionGateRequest {
  /** Follow-up escalation requested after a tiled visual change signal. */
  requestedKind: CoWorkingFollowUpKind;
  /** True only while an explicit foreground co-working session is active. */
  sessionActive: boolean;
  /** True when a protected / fullscreen game is active (hard-suspends surface capture & vision). */
  gameActive: boolean;
  /** True when Hands-Off or vault lock is active. */
  handsOffOrLocked?: boolean;
  /** True when the target window is private / excluded by ExclusionPolicy. */
  privateWindow?: boolean;
  /** True when the desktop is idle (forbids continuous idle inference). */
  idleDesktop?: boolean;
  /** Estimated host RAM bytes needed for cropped OCR when not already resident in `onnxPool`. */
  estimatedRamBytes?: number;
  /**
   * True only when the user explicitly asked for a heavier VLM look.
   * Automatic tiled-change escalations must NEVER invoke full-screen VLM inference.
   */
  explicitUserVlmRequest?: boolean;
}

export interface CoWorkingVisionGateDecision {
  allowed: boolean;
  effectiveKind: CoWorkingFollowUpKind | "none";
  device: "cpu" | "denied";
  requiresVramBytes: 0;
  thermalState: ThermalVramState;
  reason: string;
}

export interface ResourceGovernorProfileRecommendation {
  tier: VramBudgetTierId;
  source: "override" | "detected";
  profile: VramTierBudgetProfile;
  totalVramBytes: number;
  freeVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  recommendedBrainTier: BrainModel["id"];
  recommendedBrainPresetId: string;
  recommendedVisionModelId: DedicatedVisionModel["id"];
  allowGpuTts: boolean;
  visionMinFreeGpuVramBytes: number;
  stageYieldRecommended: boolean;
  warnings: string[];
}

export interface ResourceGovernorTelemetryTruth {
  /** Static profile budgets & configured caps (never live sensor readings). */
  readonly configuredTargets: {
    readonly vramTier: VramBudgetTierId;
    readonly nominalVramBytes: number;
    readonly estimatedPeakVramBytes: number;
    readonly cpuRamCapBytes: number;
    readonly onnxPoolMaxRamBytes: number;
    readonly reflexMaxExtraVramBytes: number;
  };
  /** Live measured process / hardware readings (`null` whenever no live GPU probe has run). */
  readonly measuredPerformance: {
    readonly totalVramBytes: number | null;
    readonly vramMeasuredFromGpu: boolean;
    readonly processRssBytes: number;
    readonly liveGpuTempC: number | null;
    readonly liveGpuVramUsedBytes: number | null;
    readonly liveThermalSampledAtMs: number | null;
    readonly trackedSlotVramEstimateBytes: number;
    readonly trackedSlotRamEstimateBytes: number;
    readonly trackedSlotBytesAreEstimates: true;
  };
}

export interface ResourceGovernorSnapshot {
  tier: VramBudgetTierId;
  profile: VramTierBudgetProfile;
  totalVramBytes: number;
  usedVramBytes?: number;
  freeVramBytes?: number;
  allocatedVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  currentRssBytes: number;
  allocatedRamBytes: number;
  stageYieldMode: StageYieldMode;
  slots: ResourceSlotSnapshot[];
  onnxSessions: OnnxPoolSessionSnapshot[];
  /** Current total estimated CPU RAM of pooled ONNX sessions in bytes. */
  onnxPoolRamBytes?: number;
  /** Hard CPU RAM ceiling for pooled ONNX sessions in bytes (`768 MiB` <=8 GB, `1024 MiB` <=16 GB, scaled above). */
  onnxPoolMaxRamBytes?: number;
  /** H3 Seam 4: Live telemetry snapshot of the explicit 0-VRAM `SentinelPlane`. */
  sentinelPlane?: SentinelPlaneSnapshot;
  /** Latest hysteresis-debounced thermal/VRAM policy state (`nominal` until snapshots are applied). */
  thermalVramState?: ThermalVramState;
  /** Phase v7.5 live status for the `< 1.65 GiB` `"reflex"` slot, Brain deferral, and anti-cheat lock. */
  reflex?: ReflexResourceStatusSnapshot;
  /** Explicit separation between static configured targets/budgets and live measured resource readings. */
  telemetryTruth: ResourceGovernorTelemetryTruth;
}

export interface ResourceGovernorOptions {
  /** Current hardware profile (static object or live getter). */
  hardwareProfile?: HardwareProfile | null | (() => HardwareProfile | null);
  /** Explicit VRAM budget override from `config.hardware.vramBudgetProfile`. */
  vramBudgetProfile?: VramBudgetProfileSetting | (() => VramBudgetProfileSetting);
  /** Optional explicit CPU RAM cap in MiB from `config.hardware.cpuRamCapMb` (0 = auto). */
  cpuRamCapMb?: number | (() => number);
  /** Optional explicit R-2 per-invocation WebAssembly RAM budget ceiling in bytes. */
  wasmMaxMemoryBytes?: number | (() => number);
  /** Optional live probe for free GPU VRAM bytes (e.g. `engine.freeVramBytes()`). */
  freeVramBytes?: () => Promise<number | null>;
  /** Injectable process RSS sampler (default `() => process.memoryUsage().rss`). */
  rssBytes?: () => number;
  /**
   * Callback invoked when GPU VRAM pressure requires the 3D WebGL stage to yield to 2D / 0-FPS
   * fallback (reclaiming ~0.5–1.0 GiB on 8–12 GB GPUs).
   */
  onStageYield?: (
    request: StageYieldRequest,
  ) => Promise<StageYieldResult | undefined> | StageYieldResult | undefined;
  /** Callback invoked when temporary GPU pressure clears and the 3D stage may resume. */
  onStageRestore?: (info: { reason: string }) => Promise<void> | void;
  /** Default idle eviction window for pooled ONNX sessions (default 5 minutes = 300_000 ms). */
  onnxIdleEvictMs?: number;
  /** Optional explicit hard total RAM cap in bytes for `onnxPool` (defaults to host-RAM-scaled tier). */
  onnxPoolMaxRamBytes?: number;
  /** Sweep interval for the idle eviction scheduler (default 30s). */
  idleSweepIntervalMs?: number;
  /** Start the `unref()`'d idle eviction scheduler automatically (default false). */
  autoStartIdleScheduler?: boolean;
  /** Optional custom thresholds for the lazy thermal/VRAM hysteresis policy adapter. */
  thermalVramThresholds?: Partial<ThermalVramPolicyThresholds>;
  /** Optional callback invoked when thermal/VRAM policy enters `emergency_pause`. */
  onThermalEmergencyPause?: (
    directive: ThermalVramPolicyDirective,
    snapshot: ThermalVramSnapshot,
  ) => Promise<void> | void;
  /** Injectable clock for deterministic unit tests (default `Date.now`). */
  now?: () => number;
}

export interface InternalResourceSlot {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority: number;
  evictable: boolean;
  idleEvictMs: number;
  lastUsedAt: number;
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}
