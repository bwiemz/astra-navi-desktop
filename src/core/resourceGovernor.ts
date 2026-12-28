import { totalmem } from "node:os";
import type { HardwareProfile } from "./hardwareTuner.ts";
import {
  CO_WORKING_TILED_DETECTOR_WORKLOAD,
  DEFAULT_SENTINEL_WORKLOADS,
  evaluateCoWorkingVisionGateImpl,
} from "./resourceGovernor/coWorkingGate.ts";
import { OnnxRuntimePool } from "./resourceGovernor/onnxPool.ts";
import {
  computeCpuRamCapBytes,
  computeOnnxPoolRamBudgetBytes,
  DEFAULT_IDLE_SWEEP_INTERVAL_MS,
  DEFAULT_ONNX_IDLE_EVICT_MS,
  DEFAULT_WASM_MEMORY_CAP_BYTES,
  evaluateQwen3OmniThinkerTierPolicy,
  GIB,
  MIB,
  REFLEX_DEFAULT_BRAIN_DEFERRAL_MS,
  REFLEX_MAX_BRAIN_DEFERRAL_MS,
  resolveVramBudgetTierId,
  VRAM_TIER_PROFILES,
} from "./resourceGovernor/tierProfiles.ts";
import type {
  CoWorkingVisionGateDecision,
  CoWorkingVisionGateRequest,
  InternalResourceSlot,
  Qwen3OmniThinkerTierPolicy,
  ReflexResourceStatusSnapshot,
  ReflexSlotArbitrationDecision,
  ReflexSlotArbitrationRequest,
  ResourceAllocationDecision,
  ResourceAllocationRequest,
  ResourceGovernorOptions,
  ResourceGovernorProfileRecommendation,
  ResourceGovernorSnapshot,
  ResourceSlotRegistration,
  StageYieldMode,
  StageYieldRequest,
  StageYieldResult,
  VisionSpawnArbitrationDecision,
  VisionSpawnArbitrationRequest,
  VramBudgetProfileSetting,
  VramTierBudgetProfile,
} from "./resourceGovernor/types.ts";
import {
  SentinelPlane,
  Tier1SentinelPlane,
  type SentinelBackendKind,
  type SentinelPlaneSnapshot,
  type SentinelWorkloadSpec,
  type Tier1SentinelStatusSnapshot,
} from "./sentinelPlane.ts";
import {
  ThermalVramPolicyEvaluator,
  type ThermalVramPolicyDirective,
  type ThermalVramSnapshot,
} from "./thermalVramArbiter.ts";

export {
  SentinelPlane,
  Tier1SentinelPlane,
  type SentinelBackendKind,
  type SentinelPlaneSnapshot,
  type SentinelWorkloadSpec,
  type Tier1SentinelStatusSnapshot,
};

export type {
  CoWorkingFollowUpKind,
  CoWorkingVisionGateDecision,
  CoWorkingVisionGateRequest,
  OnnxExecutionProvider,
  OnnxPoolBudgetDecision,
  OnnxPoolOwnerKind,
  OnnxPoolRegistration,
  OnnxPoolSessionEntry,
  OnnxPoolSessionSnapshot,
  OnnxRuntimePoolOptions,
  Qwen3OmniThinkerTierPolicy,
  ReflexResourceStatusSnapshot,
  ReflexSlotArbitrationDecision,
  ReflexSlotArbitrationRequest,
  ResourceAllocationDecision,
  ResourceAllocationRequest,
  ResourceGovernorOptions,
  ResourceGovernorProfileRecommendation,
  ResourceGovernorSnapshot,
  ResourceGovernorTelemetryTruth,
  ResourceSlotKind,
  ResourceSlotRegistration,
  ResourceSlotSnapshot,
  StageYieldMode,
  StageYieldRequest,
  StageYieldResult,
  VisionSpawnArbitrationDecision,
  VisionSpawnArbitrationRequest,
  VramBudgetProfileSetting,
  VramBudgetTierId,
  VramTierBudgetProfile,
} from "./resourceGovernor/types.ts";

export {
  computeCpuRamCapBytes,
  computeOnnxPoolRamBudgetBytes,
  DEFAULT_IDLE_SWEEP_INTERVAL_MS,
  DEFAULT_ONNX_IDLE_EVICT_MS,
  DEFAULT_WASM_MEMORY_CAP_BYTES,
  evaluateQwen3OmniThinkerTierPolicy,
  GIB,
  MIB,
  ONNX_POOL_RAM_BUDGET_16GB_HOST_BYTES,
  ONNX_POOL_RAM_BUDGET_32GB_HOST_BYTES,
  ONNX_POOL_RAM_BUDGET_8GB_HOST_BYTES,
  ONNX_POOL_RAM_BUDGET_LARGE_HOST_BYTES,
  REFLEX_DEFAULT_BRAIN_DEFERRAL_MS,
  REFLEX_MAX_BRAIN_DEFERRAL_MS,
  resolveVramBudgetTierId,
  VRAM_TIER_PROFILES,
} from "./resourceGovernor/tierProfiles.ts";

export { OnnxRuntimePool } from "./resourceGovernor/onnxPool.ts";

/**
 * Unified GPU VRAM + CPU System RAM Resource Governor & Shared ONNX Pool.
 *
 * Arbitrates both GPU VRAM and host CPU RAM (`<= 8 GiB` RSS cap on 16 GB hosts) across:
 * - Main local LLM (`llm`)
 * - Local `llama-server` / Florence-2 vision sidecar (`vision`)
 * - 3D WebGL / Babylon.js desktop avatar stage (`stage`, with `onStageYield` 2D/0-FPS fallback)
 * - Semantic recall embedder (`embedder`)
 * - Voice / STT / TTS / VAD ONNX runtime sessions (`voice` / `onnx`)
 *
 * Primary consumer desktop target is **16 GB VRAM** (`9B Q4_K_M` 6.0 GiB + OS/Stage 2.0 GiB +
 * `2B` Vision 2.3 GiB + optional GPU TTS headroom ~2.3 GiB = ~12.6 GiB), with clean profiles
 * for **8 GB**, **12 GB**, **24 GB**, **32 GB**, and **enterprise (48–192 GB+)**.
 */

/** Phase v7.5 hard ceiling on combined extra GPU VRAM for System-0 + System-1 reflex slots (1.65 GiB). */
export const REFLEX_MAX_EXTRA_VRAM_BYTES = Math.round(1.65 * GIB);
/** Phase v9.3 Track 1 hard ceiling on 3D Room Digital Twin (`Clio` + `SpatialLM-Qwen-0.5B`) GPU VRAM (`< 1.5 GB`). */
export const ROOM_TWIN_MAX_VRAM_BYTES = 1_500_000_000;
/** Phase v9.3 Track 1 hard ceiling on 3D Room Digital Twin host RAM (`< 2.0 GB`). */
export const ROOM_TWIN_MAX_RAM_BYTES = 2_000_000_000;

/**
 * Central VRAM + CPU System RAM arbiter for Astra Navi.
 */
export class ResourceGovernor {
  readonly onnxPool: OnnxRuntimePool;
  private hardwareProfileSource: HardwareProfile | null | (() => HardwareProfile | null);
  private vramBudgetOverrideSource: VramBudgetProfileSetting | (() => VramBudgetProfileSetting);
  private cpuRamCapMbSource: number | (() => number);
  private wasmMaxMemoryBytesSource?: number | (() => number);
  private readonly freeVramProbe?: () => Promise<number | null>;
  private readonly rssBytes: () => number;
  private onStageYieldCb?: ResourceGovernorOptions["onStageYield"];
  private onStageRestoreCb?: ResourceGovernorOptions["onStageRestore"];
  private onThermalEmergencyPauseCb?: ResourceGovernorOptions["onThermalEmergencyPause"];
  private readonly now: () => number;
  private readonly slots = new Map<string, InternalResourceSlot>();
  private readonly onnxPoolMaxRamOverride?: number;
  /** H3 Seam 4: Explicit 0-VRAM always-on CPU/NPU SentinelPlane. */
  readonly sentinelPlane: SentinelPlane;
  /** Phase v5.1: Full Tier-1 0-VRAM SentinelPlane (BitNet/NPU kill-gate + sub-100ms reflexive abort & audio scrub). */
  readonly tier1Sentinel: Tier1SentinelPlane;
  private readonly thermalPolicy: ThermalVramPolicyEvaluator;
  private lastThermalSnapshot: ThermalVramSnapshot | null = null;
  private stageYieldMode: StageYieldMode = "none";
  private stageYieldSavedVramBytes = 0;
  private stageYieldedForSlotId: string | null = null;
  private antiCheatHidLocked = false;
  private reflexBrainDeferralUntilMs = 0;
  private lastAntiCheatEvictAtMs: number | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly sweepIntervalMs: number;

  constructor(options: ResourceGovernorOptions = {}) {
    this.hardwareProfileSource = options.hardwareProfile ?? null;
    this.vramBudgetOverrideSource = options.vramBudgetProfile ?? "auto";
    this.cpuRamCapMbSource = options.cpuRamCapMb ?? 0;
    this.wasmMaxMemoryBytesSource = options.wasmMaxMemoryBytes;
    this.freeVramProbe = options.freeVramBytes;
    this.rssBytes = options.rssBytes ?? (() => process.memoryUsage().rss);
    this.onStageYieldCb = options.onStageYield;
    this.onStageRestoreCb = options.onStageRestore;
    this.onThermalEmergencyPauseCb = options.onThermalEmergencyPause;
    this.now = options.now ?? (() => Date.now());
    this.sweepIntervalMs = Math.max(100, options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS);
    this.onnxPoolMaxRamOverride = options.onnxPoolMaxRamBytes;
    this.sentinelPlane = new SentinelPlane({
      ramBudgetBytes: this.getOnnxPoolRamBudgetBytes(),
    });
    this.tier1Sentinel = new Tier1SentinelPlane({
      basePlane: this.sentinelPlane,
      ramBudgetBytes: this.getOnnxPoolRamBudgetBytes(),
    });
    this.thermalPolicy = new ThermalVramPolicyEvaluator(options.thermalVramThresholds, this.now());
    this.onnxPool = new OnnxRuntimePool({
      defaultIdleEvictMs: options.onnxIdleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS,
      sweepIntervalMs: this.sweepIntervalMs,
      maxRamBytes: () => this.getOnnxPoolRamBudgetBytes(),
      now: this.now,
    });
    if (options.autoStartIdleScheduler) {
      this.startIdleScheduler();
    }
  }

  /** Updates the hardware profile source dynamically (e.g. after first-launch benchmark completes). */
  setHardwareProfile(profile: HardwareProfile | null | (() => HardwareProfile | null)): void {
    this.hardwareProfileSource = profile;
  }

  /** Updates the configured VRAM budget override (`config.hardware.vramBudgetProfile`). */
  setVramBudgetProfile(setting: VramBudgetProfileSetting | (() => VramBudgetProfileSetting)): void {
    this.vramBudgetOverrideSource = setting;
  }

  /** Attaches or updates stage yield/restore callbacks (e.g. when Electron window connects). */
  setStageYieldCallbacks(callbacks: {
    onStageYield?: ResourceGovernorOptions["onStageYield"];
    onStageRestore?: ResourceGovernorOptions["onStageRestore"];
  }): void {
    this.onStageYieldCb = callbacks.onStageYield;
    this.onStageRestoreCb = callbacks.onStageRestore;
  }

  /** What this PC was last measured to have, or null before it has been measured. */
  currentHardware(): HardwareProfile | null {
    return typeof this.hardwareProfileSource === "function"
      ? this.hardwareProfileSource()
      : this.hardwareProfileSource;
  }

  private currentOverride(): VramBudgetProfileSetting {
    return typeof this.vramBudgetOverrideSource === "function"
      ? this.vramBudgetOverrideSource()
      : this.vramBudgetOverrideSource;
  }

  private currentCpuRamCapMb(): number {
    return typeof this.cpuRamCapMbSource === "function"
      ? this.cpuRamCapMbSource()
      : this.cpuRamCapMbSource;
  }

  /** Returns the resolved `VramTierBudgetProfile` for the current hardware + config override. */
  getTierProfile(override?: VramBudgetProfileSetting): VramTierBudgetProfile {
    const hw = this.currentHardware();
    const effOverride = override ?? this.currentOverride();
    const tier = resolveVramBudgetTierId(hw?.totalVramBytes ?? null, effOverride);
    return VRAM_TIER_PROFILES[tier];
  }

  /** Returns the enforced CPU system RAM RSS cap in bytes (`<= 8 GiB` on 16 GB hosts). */
  getCpuRamCapBytes(): number {
    const hw = this.currentHardware();
    const sysRam = hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    return computeCpuRamCapBytes(sysRam, this.currentCpuRamCapMb());
  }

  /**
   * Returns the hard total CPU RAM cap for `onnxPool` (`768 MiB` on `<= 8 GB` hosts,
   * `1,024 MiB` on `<= 16 GB` hosts, `2,048 MiB` on `<= 32 GB`, `4,096 MiB` above).
   */
  getOnnxPoolRamBudgetBytes(): number {
    const hw = this.currentHardware();
    const sysRam = hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    return computeOnnxPoolRamBudgetBytes(sysRam, this.onnxPoolMaxRamOverride);
  }

  /** Updates the optional R-2 per-invocation WebAssembly RAM budget override in bytes. */
  setWasmMaxMemoryBytes(limitBytes?: number | (() => number)): void {
    this.wasmMaxMemoryBytesSource = limitBytes;
  }

  /**
   * Returns the effective R-2 WebAssembly linear memory budget ceiling in bytes for a single
   * plugin invocation, clamped to explicit `wasmMaxMemoryBytes` (when configured), the host's
   * CPU RAM cap (`getCpuRamCapBytes()`), and current headroom plus reclaimable idle RAM.
   */
  getWasmMemoryBudgetBytes(): number {
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const rawExplicit =
      typeof this.wasmMaxMemoryBytesSource === "function"
        ? this.wasmMaxMemoryBytesSource()
        : this.wasmMaxMemoryBytesSource;
    const configuredCap =
      typeof rawExplicit === "number" && Number.isFinite(rawExplicit) && rawExplicit > 0
        ? Math.min(Math.trunc(rawExplicit), cpuRamCapBytes)
        : Math.min(
            DEFAULT_WASM_MEMORY_CAP_BYTES,
            Math.max(32 * MIB, Math.floor(cpuRamCapBytes * 0.1)),
          );
    const baselineRam = Math.max(this.rssBytes(), this.allocatedRamBytes());
    let reclaimableRam = 0;
    for (const s of this.onnxPool.list()) {
      if (s.activeUsers === 0 && s.estimatedRamBytes > 0) reclaimableRam += s.estimatedRamBytes;
    }
    for (const s of this.slots.values()) {
      if (s.evictable && s.priority < 30 && s.ramBytes > 0) reclaimableRam += s.ramBytes;
    }
    const availableRam = Math.max(0, cpuRamCapBytes - baselineRam + reclaimableRam);
    return Math.min(configuredCap, availableRam);
  }

  /**
   * 1:1 profile recommendation API for Settings → Mind, CLI, and daemon wiring.
   * Purely local & deterministic — zero network calls.
   */
  recommendProfile(override?: VramBudgetProfileSetting): ResourceGovernorProfileRecommendation {
    const hw = this.currentHardware();
    const effOverride = override ?? this.currentOverride();
    const tier = resolveVramBudgetTierId(hw?.totalVramBytes ?? null, effOverride);
    const profile = VRAM_TIER_PROFILES[tier];
    const totalVramBytes = hw?.totalVramBytes ?? 0;
    const freeVramBytes = hw?.freeVramBytes ?? 0;
    const systemRamBytes =
      hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    const cpuRamCapBytes = computeCpuRamCapBytes(systemRamBytes, this.currentCpuRamCapMb());

    const warnings: string[] = [];
    const stageYieldRecommended =
      tier === "8gb" ||
      hw?.activeGameOrRender === true ||
      (totalVramBytes > 0 && freeVramBytes > 0 && freeVramBytes < 2.2 * GIB);

    if (totalVramBytes <= 0 && !hw?.unifiedMemory) {
      warnings.push(
        "No discrete GPU VRAM detected; running on CPU offload with 4B Q4_K_M and CPU voice.",
      );
    } else if (tier === "8gb") {
      warnings.push(
        "8 GB GPU tier: using 4B Q4_K_M + CPU-only TTS to avoid 9B OOM; 0.8B Vision runs on GPU only when >= 1.8 GiB VRAM is free.",
      );
    } else if (tier === "12gb") {
      warnings.push(
        "12 GB GPU tier: using 9B Q4_K_M + 2B Vision with CPU-only TTS to keep safe GPU headroom.",
      );
    }
    if (systemRamBytes <= 16 * GIB) {
      warnings.push(
        `Host RAM <= 16 GiB: enforcing <= ${(cpuRamCapBytes / GIB).toFixed(1)} GiB Astra RSS cap with 5-minute idle ONNX eviction.`,
      );
    }
    if (effOverride !== "auto" && totalVramBytes > 0) {
      const detectedTier = resolveVramBudgetTierId(totalVramBytes, "auto");
      if (VRAM_TIER_PROFILES[effOverride].nominalVramGb > VRAM_TIER_PROFILES[detectedTier].nominalVramGb) {
        warnings.push(
          `Manual VRAM profile "${effOverride}" exceeds detected tier "${detectedTier}"; expect partial CPU offload or stage yielding.`,
        );
      }
    }

    return {
      tier,
      source: effOverride !== "auto" ? "override" : "detected",
      profile,
      totalVramBytes,
      freeVramBytes,
      systemRamBytes,
      cpuRamCapBytes,
      recommendedBrainTier: profile.recommendedBrainTier,
      recommendedBrainPresetId: profile.recommendedBrainPresetId,
      recommendedVisionModelId: profile.visionModelId,
      allowGpuTts: profile.allowGpuTts,
      visionMinFreeGpuVramBytes: Math.round(profile.visionMinFreeGpuVramGb * GIB),
      stageYieldRecommended,
      warnings,
    };
  }

  /** Registers or updates a tracked memory slot (LLM, Stage, Vision, Embedder, Voice). */
  registerSlot(slot: ResourceSlotRegistration): void {
    this.slots.set(slot.id, {
      id: slot.id,
      kind: slot.kind,
      label: slot.label,
      vramBytes: Math.max(0, Math.round(slot.vramBytes)),
      ramBytes: Math.max(0, Math.round(slot.ramBytes)),
      priority: slot.priority ?? 50,
      evictable: slot.evictable ?? slot.kind !== "llm",
      idleEvictMs: Math.max(0, slot.idleEvictMs ?? 0),
      lastUsedAt: this.now(),
      onEvict: slot.onEvict,
    });
  }

  touchSlot(id: string): void {
    const slot = this.slots.get(id);
    if (slot) slot.lastUsedAt = this.now();
    this.onnxPool.touch(id);
  }

  /** Releases a tracked slot and restores the 3D stage if it had yielded solely for this slot. */
  async releaseSlot(id: string): Promise<void> {
    this.slots.delete(id);
    if (this.stageYieldedForSlotId === id) {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle(`Released temporary GPU slot "${id}".`);
    }
  }

  allocatedVramBytes(): number {
    let sum = this.onnxPool.totalVramBytes();
    for (const s of this.slots.values()) sum += s.vramBytes;
    return sum;
  }

  allocatedRamBytes(): number {
    let sum = this.onnxPool.totalRamBytes();
    for (const s of this.slots.values()) sum += s.ramBytes;
    return sum;
  }

  /** Requests the 3D stage to yield GPU memory (0-FPS pause or 2D fallback). */
  async yieldStage(request: StageYieldRequest): Promise<StageYieldResult> {
    if (!this.onStageYieldCb) {
      return { yielded: false, mode: this.stageYieldMode, freedVramBytes: 0 };
    }
    const raw = await this.onStageYieldCb(request);
    const result: StageYieldResult = raw
      ? raw
      : {
          yielded: true,
          mode: request.mode,
          freedVramBytes: request.targetVramSavedBytes,
        };
    if (result.yielded) {
      this.stageYieldMode = result.mode;
      this.stageYieldSavedVramBytes = Math.max(
        this.stageYieldSavedVramBytes,
        result.freedVramBytes ?? request.targetVramSavedBytes,
      );
      const stageSlot = this.slots.get("stage");
      if (stageSlot) {
        stageSlot.vramBytes = Math.max(0, stageSlot.vramBytes - this.stageYieldSavedVramBytes);
      }
    }
    return result;
  }

  /** Restores the 3D stage if it is currently yielded and no longer constrained. */
  async restoreStageIfIdle(reason = "GPU headroom restored."): Promise<boolean> {
    if (this.stageYieldMode === "none") return false;
    this.stageYieldMode = "none";
    const saved = this.stageYieldSavedVramBytes;
    this.stageYieldSavedVramBytes = 0;
    const stageSlot = this.slots.get("stage");
    if (stageSlot && saved > 0) {
      stageSlot.vramBytes += saved;
    }
    await this.onStageRestoreCb?.({ reason });
    return true;
  }

  /**
   * Arbitrates a general VRAM + CPU RAM slot allocation (e.g. LLM load, GPU TTS, ONNX helper).
   * Enforces:
   * - GPU TTS CPU-only on 8 GB and 12 GB tiers.
   * - Stage yield + lower-priority slot eviction under VRAM pressure.
   * - CPU RAM `<= 8 GiB` RSS cap on 16 GB hosts via ONNX pool + evictable slot reclamation.
   */
  async requestAllocation(req: ResourceAllocationRequest): Promise<ResourceAllocationDecision> {
    const profile = this.getTierProfile();
    const hw = this.currentHardware();
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const evictedSlots: string[] = [];
    let stageYielded = false;
    let stageYieldMode: StageYieldMode = this.stageYieldMode;

    // 1. Policy check: GPU TTS is strictly CPU-only on 8 GB and 12 GB tiers.
    if (req.kind === "voice" && req.vramBytes > 0 && !profile.allowGpuTts) {
      return {
        granted: false,
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        projectedVramBytes: this.allocatedVramBytes(),
        projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
        cpuRamCapBytes,
        reason: `GPU TTS disabled on ${profile.tier} tier (TTS is CPU-only to preserve LLM + Vision VRAM headroom).`,
      };
    }

    // 2. Check CPU System RAM cap (reclaiming idle ONNX sessions / evictable RAM slots first).
    if (req.ramBytes > 0) {
      const existing = this.slots.get(req.id);
      const deltaRam = Math.max(0, req.ramBytes - (existing?.ramBytes ?? 0));
      let baselineRam = Math.max(this.rssBytes(), this.allocatedRamBytes());
      let overflow = baselineRam + deltaRam - cpuRamCapBytes;
      if (overflow > 0) {
        const onnxFreed = await this.onnxPool.evictForRamPressure(overflow, [req.id]);
        evictedSlots.push(...onnxFreed.evictedIds);
        baselineRam = Math.max(0, baselineRam - onnxFreed.freedBytes);
        overflow = baselineRam + deltaRam - cpuRamCapBytes;
      }
      if (overflow > 0) {
        const slotFreed = await this.evictSlotsForPressure("ram", overflow, req.priority ?? 50, [
          req.id,
        ]);
        evictedSlots.push(...slotFreed.evictedIds);
        baselineRam = Math.max(0, baselineRam - slotFreed.freedBytes);
        overflow = baselineRam + deltaRam - cpuRamCapBytes;
      }
      if (overflow > 0 && req.kind !== "llm") {
        return {
          granted: false,
          device: "denied",
          tier: profile.tier,
          stageYielded,
          stageYieldMode,
          evictedSlots,
          projectedVramBytes: this.allocatedVramBytes(),
          projectedRamBytes: baselineRam + deltaRam,
          cpuRamCapBytes,
          reason: `CPU RAM cap (${(cpuRamCapBytes / GIB).toFixed(1)} GiB) would be exceeded by "${req.label}" (projected ${((baselineRam + deltaRam) / GIB).toFixed(2)} GiB).`,
        };
      }
    }

    // 3. Check GPU VRAM budget if requesting GPU memory.
    if (req.vramBytes > 0) {
      const existing = this.slots.get(req.id);
      const deltaVram = Math.max(0, req.vramBytes - (existing?.vramBytes ?? 0));
      const totalVramBytes =
        hw?.totalVramBytes && hw.totalVramBytes > 0
          ? hw.totalVramBytes
          : Math.round(profile.nominalVramGb * GIB);
      let freeVram =
        req.freeVramBytes !== undefined
          ? req.freeVramBytes
          : this.freeVramProbe
            ? await this.freeVramProbe().catch(() => null)
            : null;
      const estimatedFreeFromSlots = Math.max(0, totalVramBytes - this.allocatedVramBytes());
      let availableVram = freeVram !== null ? freeVram : estimatedFreeFromSlots;

      if (availableVram < deltaVram) {
        const shortfall = deltaVram - availableVram;
        const onnxVramFreed = await this.onnxPool.evictForVramPressure(shortfall, [req.id]);
        evictedSlots.push(...onnxVramFreed.evictedIds);
        availableVram += onnxVramFreed.freedBytes;
      }
      if (availableVram < deltaVram) {
        const shortfall = deltaVram - availableVram;
        const slotVramFreed = await this.evictSlotsForPressure(
          "vram",
          shortfall,
          req.priority ?? 50,
          [req.id],
        );
        evictedSlots.push(...slotVramFreed.evictedIds);
        availableVram += slotVramFreed.freedBytes;
      }
      if (availableVram < deltaVram && req.allowStageYield !== false && this.onStageYieldCb) {
        const targetSaved = Math.round(
          Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
        );
        const yieldRes = await this.yieldStage({
          reason: `Reclaiming GPU VRAM for ${req.label} on ${profile.tier} tier.`,
          mode: profile.tier === "8gb" ? "2d-fallback" : "0fps-pause",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          stageYielded = true;
          stageYieldMode = yieldRes.mode;
          if (req.kind === "vision") this.stageYieldedForSlotId = req.id;
          // Re-probe live free VRAM if available, otherwise credit reported freed bytes.
          if (this.freeVramProbe) {
            const refreshed = await this.freeVramProbe().catch(() => null);
            if (refreshed !== null) freeVram = refreshed;
          }
          availableVram =
            freeVram !== null
              ? Math.max(freeVram, availableVram + (yieldRes.freedVramBytes ?? targetSaved))
              : availableVram + (yieldRes.freedVramBytes ?? targetSaved);
        }
      }

      if (availableVram < deltaVram) {
        return {
          granted: false,
          device: "cpu",
          tier: profile.tier,
          stageYielded,
          stageYieldMode,
          evictedSlots,
          projectedVramBytes: this.allocatedVramBytes(),
          projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
          cpuRamCapBytes,
          reason: `Insufficient GPU VRAM for "${req.label}" (need ${(deltaVram / GIB).toFixed(2)} GiB, available ${(availableVram / GIB).toFixed(2)} GiB on ${profile.tier} tier); use CPU fallback.`,
        };
      }
    }

    this.registerSlot({
      id: req.id,
      kind: req.kind,
      label: req.label,
      vramBytes: req.vramBytes,
      ramBytes: req.ramBytes,
      priority: req.priority,
      evictable: req.evictable,
      idleEvictMs: req.idleEvictMs,
      onEvict: req.onEvict,
    });

    return {
      granted: true,
      device: req.vramBytes > 0 ? "gpu" : "cpu",
      tier: profile.tier,
      stageYielded,
      stageYieldMode,
      evictedSlots,
      projectedVramBytes: this.allocatedVramBytes(),
      projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
      cpuRamCapBytes,
      reason: `Allocated ${req.vramBytes > 0 ? "GPU" : "CPU"} slot "${req.id}" on ${profile.tier} tier.`,
    };
  }

  /**
   * Mid-turn vision sidecar arbitration hook called by `LlamaVisionSidecar` before spawning
   * `llama-server`.
   *
   * Rules:
   * - If `gpuBusy` (active fullscreen game), always return `-ngl 0` (CPU).
   * - On **8 GB tier**: `0.8B` Vision runs on GPU (`-ngl 99`) **only if** `freeVram >= 1.8 GiB`
   *   (attempting `onStageYield` first when free VRAM is close); otherwise forces `-ngl 0`.
   * - On **12 GB / 16 GB (primary) / 24 GB / 32 GB+**: `2B` Vision runs on GPU when
   *   `freeVram >= max(tierFloor, estimatedVramBytes)` (yielding stage if needed), else `-ngl 0`.
   */
  async arbitrateVisionSpawn(
    req: VisionSpawnArbitrationRequest,
  ): Promise<VisionSpawnArbitrationDecision> {
    const profile = this.getTierProfile();
    const tierFloorBytes =
      req.source === "dedicated"
        ? Math.round(profile.visionMinFreeGpuVramGb * GIB)
        : Math.max(Math.round(profile.visionMinFreeGpuVramGb * GIB), req.estimatedVramBytes);
    const minRequiredGpuVramBytes = Math.max(tierFloorBytes, Math.round(req.estimatedVramBytes));
    const evictedSlots: string[] = [];
    let stageYielded = false;
    let stageYieldMode: StageYieldMode = this.stageYieldMode;

    if (req.gpuBusy) {
      return {
        gpuLayers: "0",
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: req.freeVramBytes,
        reason: "Active game/3D workload holds GPU; forcing vision sidecar to CPU (-ngl 0).",
      };
    }

    let freeVram = req.freeVramBytes;
    if (freeVram === null && this.freeVramProbe) {
      freeVram = await this.freeVramProbe().catch(() => null);
    }

    // If main local model is NOT loaded, we still honor unknown VRAM conservatively when
    // hardware has no discrete GPU, and otherwise allow GPU when no contention exists.
    if (!req.localModelLoaded && freeVram === null) {
      const hw = this.currentHardware();
      const hasGpu = hw === null || hw.totalVramBytes > 0 || hw.unifiedMemory === true;
      return {
        gpuLayers: hasGpu ? "99" : "0",
        device: hasGpu ? "gpu" : "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: null,
        reason: hasGpu
          ? `Main brain not loaded in VRAM; granting GPU (-ngl 99) for vision sidecar on ${profile.tier} tier.`
          : "No GPU detected; running vision sidecar on CPU (-ngl 0).",
      };
    }

    if (freeVram === null) {
      return {
        gpuLayers: "0",
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: null,
        reason: "Free VRAM unknown while main brain is loaded; failing safe to CPU (-ngl 0).",
      };
    }

    // Reclaim idle GPU ONNX / lower-priority GPU slots (e.g. idle GPU TTS) if needed.
    if (freeVram < minRequiredGpuVramBytes) {
      const shortfall = minRequiredGpuVramBytes - freeVram;
      const onnxFreed = await this.onnxPool.evictForVramPressure(shortfall, ["vision"]);
      evictedSlots.push(...onnxFreed.evictedIds);
      freeVram += onnxFreed.freedBytes;
    }
    if (freeVram < minRequiredGpuVramBytes) {
      const shortfall = minRequiredGpuVramBytes - freeVram;
      // Never evict the active LLM (priority 100) for a mid-turn vision call (priority 60).
      const slotFreed = await this.evictSlotsForPressure("vram", shortfall, 60, ["vision", "llm"]);
      evictedSlots.push(...slotFreed.evictedIds);
      freeVram += slotFreed.freedBytes;
    }

    // Try yielding the 3D WebGL stage (2D / 0-FPS fallback) if doing so could close the gap.
    if (freeVram < minRequiredGpuVramBytes && this.onStageYieldCb) {
      const targetSaved = Math.round(
        Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
      );
      if (freeVram + targetSaved >= minRequiredGpuVramBytes) {
        const yieldRes = await this.yieldStage({
          reason: `Mid-turn vision sidecar needs ${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB VRAM on ${profile.tier} tier.`,
          mode: profile.tier === "8gb" ? "2d-fallback" : "0fps-pause",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          stageYielded = true;
          stageYieldMode = yieldRes.mode;
          this.stageYieldedForSlotId = "vision";
          if (this.freeVramProbe) {
            const refreshed = await this.freeVramProbe().catch(() => null);
            if (refreshed !== null) {
              freeVram = Math.max(refreshed, freeVram + (yieldRes.freedVramBytes ?? 0));
            } else {
              freeVram += yieldRes.freedVramBytes ?? targetSaved;
            }
          } else {
            freeVram += yieldRes.freedVramBytes ?? targetSaved;
          }
        }
      }
    }

    if (freeVram >= minRequiredGpuVramBytes) {
      this.registerSlot({
        id: "vision",
        kind: "vision",
        label: "Vision Sidecar",
        vramBytes: req.estimatedVramBytes,
        ramBytes: Math.round((req.estimatedRamBytes ?? 256 * MIB)),
        priority: 60,
        evictable: true,
        idleEvictMs: 2 * 60_000,
      });
      return {
        gpuLayers: "99",
        device: "gpu",
        tier: profile.tier,
        stageYielded,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: freeVram,
        reason: `Granted GPU (-ngl 99) on ${profile.tier} tier (${(freeVram / GIB).toFixed(2)} GiB free >= ${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB required${stageYielded ? ", stage yielded" : ""}).`,
      };
    }

    // If stage yielded earlier but free VRAM still wasn't enough, restore stage immediately.
    if (stageYielded) {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle("Vision sidecar fell back to CPU; restoring stage.");
      stageYieldMode = this.stageYieldMode;
    }

    // Also reclaim idle CPU ONNX sessions if CPU offload would push over host RAM cap.
    const cpuEst = req.estimatedRamBytes ?? req.estimatedVramBytes;
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const projectedRam = Math.max(this.rssBytes(), this.allocatedRamBytes()) + cpuEst;
    if (projectedRam > cpuRamCapBytes) {
      const freed = await this.onnxPool.evictForRamPressure(projectedRam - cpuRamCapBytes, ["vision"]);
      evictedSlots.push(...freed.evictedIds);
    }

    this.registerSlot({
      id: "vision",
      kind: "vision",
      label: "Vision Sidecar (CPU)",
      vramBytes: 0,
      ramBytes: cpuEst,
      priority: 60,
      evictable: true,
      idleEvictMs: 2 * 60_000,
    });

    return {
      gpuLayers: "0",
      device: "cpu",
      tier: profile.tier,
      stageYielded: false,
      stageYieldMode,
      evictedSlots,
      minRequiredGpuVramBytes,
      effectiveFreeVramBytes: freeVram,
      reason: `Free VRAM (${(freeVram / GIB).toFixed(2)} GiB) is below ${profile.tier} tier floor (${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB); forcing CPU offload (-ngl 0).`,
    };
  }

  /**
   * Evaluates opt-in `Qwen3-Omni-30B-A3B-Thinker` tier policy against this governor's detected
   * (or overridden) GPU VRAM and host RAM budgets (`<= 16 GB` refused, `24 GB` requires `>= 32 GB`
   * RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS, `32 GB` full GPU + decoupled TTS, Talker disabled).
   */
  evaluateQwen3OmniThinkerPolicy(options?: {
    totalVramBytes?: number;
    systemRamBytes?: number;
    override?: VramBudgetProfileSetting;
    wantGpuTts?: boolean;
  }): Qwen3OmniThinkerTierPolicy {
    const hw = this.currentHardware();
    const totalVramBytes = options?.totalVramBytes ?? hw?.totalVramBytes ?? 0;
    const systemRamBytes =
      options?.systemRamBytes ??
      (hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem());
    return evaluateQwen3OmniThinkerTierPolicy({
      totalVramBytes,
      systemRamBytes,
      vramOverride: options?.override ?? this.currentOverride(),
      wantGpuTts: options?.wantGpuTts,
    });
  }

  /**
   * Phase v7.5 `"reflex"` slot arbiter:
   * - Hard extra VRAM cap: strictly `< 1.65 GiB` (`REFLEX_MAX_EXTRA_VRAM_BYTES`).
   * - Cooperative Brain prefill deferral during active high-frequency bursts.
   * - Instant fail-closed `0 MiB` eviction on `ANTICHEAT_HID_LOCKED`.
   */
  async arbitrateReflexSlot(
    req: ReflexSlotArbitrationRequest,
  ): Promise<ReflexSlotArbitrationDecision> {
    const profile = this.getTierProfile();
    const slotId = req.id?.trim() || "reflex";
    const label = req.label?.trim() || "Real-Time Reflex (S0/S1)";

    if (req.antiCheatHidLocked === true || this.antiCheatHidLocked) {
      const evicted = await this.evictReflexForAntiCheatLock("ANTICHEAT_HID_LOCKED");
      return {
        granted: false,
        device: "denied",
        tier: profile.tier,
        allocatedVramBytes: 0,
        maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        brainPrefillDeferred: false,
        antiCheatHidLocked: true,
        evictedSlots: evicted.evictedIds,
        reason:
          "ANTICHEAT_HID_LOCKED active: reflex and vision GPU slots evicted to 0 MiB VRAM.",
      };
    }

    const safeReqVram = Number.isFinite(req.requestedVramBytes)
      ? Math.max(0, Math.round(req.requestedVramBytes))
      : 0;
    const safeRam = Number.isFinite(req.estimatedRamBytes ?? 0)
      ? Math.max(0, Math.round(req.estimatedRamBytes ?? 256 * MIB))
      : 256 * MIB;

    if (safeReqVram > REFLEX_MAX_EXTRA_VRAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        tier: profile.tier,
        allocatedVramBytes: 0,
        maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        brainPrefillDeferred: false,
        antiCheatHidLocked: false,
        evictedSlots: [],
        reason: `Requested reflex VRAM (${(safeReqVram / GIB).toFixed(2)} GiB) exceeds hard 1.65 GiB ceiling.`,
      };
    }

    const evictedSlots: string[] = [];
    let device: "gpu" | "cpu" = safeReqVram > 0 ? "gpu" : "cpu";
    let grantedVram = safeReqVram;

    if (safeReqVram > 0) {
      let freeVram = req.freeVramBytes ?? null;
      if (freeVram === null && this.freeVramProbe) {
        freeVram = await this.freeVramProbe().catch(() => null);
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        const shortfall = safeReqVram - freeVram;
        const onnxFreed = await this.onnxPool.evictForVramPressure(shortfall, [slotId]);
        evictedSlots.push(...onnxFreed.evictedIds);
        freeVram += onnxFreed.freedBytes;
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        const shortfall = safeReqVram - freeVram;
        const slotFreed = await this.evictSlotsForPressure("vram", shortfall, 75, [slotId, "llm"]);
        evictedSlots.push(...slotFreed.evictedIds);
        freeVram += slotFreed.freedBytes;
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        device = "cpu";
        grantedVram = 0;
      }
    }

    const nowMs = this.now();
    if (req.activeBurst === true) {
      const deferMs = Math.max(
        50,
        Math.min(
          REFLEX_MAX_BRAIN_DEFERRAL_MS,
          Math.round(req.deferBrainPrefillMs ?? REFLEX_DEFAULT_BRAIN_DEFERRAL_MS),
        ),
      );
      this.reflexBrainDeferralUntilMs = Math.max(this.reflexBrainDeferralUntilMs, nowMs + deferMs);
    }

    this.registerSlot({
      id: slotId,
      kind: "reflex",
      label,
      vramBytes: grantedVram,
      ramBytes: safeRam,
      priority: 75,
      evictable: true,
      idleEvictMs: 60_000,
      onEvict: req.onEvict,
    });

    const brainPrefillDeferred = this.shouldDeferBrainPrefillForReflex(nowMs);
    return {
      granted: true,
      device,
      tier: profile.tier,
      allocatedVramBytes: grantedVram,
      maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
      brainPrefillDeferred,
      antiCheatHidLocked: false,
      evictedSlots,
      reason:
        device === "gpu"
          ? `Granted reflex GPU slot "${slotId}" (${(grantedVram / MIB).toFixed(0)} MiB <= 1.65 GiB cap${brainPrefillDeferred ? ", cooperative Brain prefill deferral active" : ""}).`
          : `Granted reflex CPU Tier-A slot "${slotId}" (0 MiB VRAM fallback).`,
    };
  }

  /**
   * Returns true while an active S0/S1 burst holds a bounded cooperative Brain prefill deferral window.
   */
  shouldDeferBrainPrefillForReflex(nowMs = this.now()): boolean {
    if (this.antiCheatHidLocked) return false;
    return nowMs < this.reflexBrainDeferralUntilMs;
  }

  /**
   * Immediately evicts every `"reflex"` and `"vision"` GPU slot + GPU ONNX sessions to `0 MiB`
   * WITHOUT latching `antiCheatHidLocked` (used by ordinary Emergency Reflex E-Stop and vault lock).
   */
  async evictReflexSlots(reason = "EMERGENCY_REFLEX_ESTOP"): Promise<{
    evictedIds: string[];
    freedVramBytes: number;
    remainingReflexVramBytes: number;
  }> {
    const evictLabel: "idle" | "anticheat-lock" =
      reason === "ANTICHEAT_HID_LOCKED" ? "anticheat-lock" : "idle";
    this.reflexBrainDeferralUntilMs = 0;

    const evictedIds: string[] = [];
    let freedVramBytes = 0;

    const onnxFreed = await this.onnxPool.evictForVramPressure(Number.MAX_SAFE_INTEGER);
    evictedIds.push(...onnxFreed.evictedIds);
    freedVramBytes += onnxFreed.freedBytes;

    const toEvict = [...this.slots.values()].filter(
      (s) => s.kind === "reflex" || s.kind === "vision" || s.kind === "room_twin",
    );
    for (const slot of toEvict) {
      this.slots.delete(slot.id);
      freedVramBytes += slot.vramBytes;
      evictedIds.push(slot.id);
      try {
        await slot.onEvict?.(evictLabel);
      } catch {
        // Best-effort instant eviction.
      }
    }

    let remainingReflexVramBytes = 0;
    for (const s of this.slots.values()) {
      if (s.kind === "reflex" || s.kind === "vision" || s.kind === "room_twin") {
        remainingReflexVramBytes += s.vramBytes;
      }
    }

    return { evictedIds, freedVramBytes, remainingReflexVramBytes };
  }

  /**
   * Phase v9.3 Track 1 `"room_twin"` slot arbiter (`Clio` + `SpatialLM-Qwen-0.5B`):
   * - Hard caps: strictly `< 1.5 GB` VRAM (`ROOM_TWIN_MAX_VRAM_BYTES`) and `< 2.0 GB` RAM (`ROOM_TWIN_MAX_RAM_BYTES`).
   * - Auto-evicts to `0` VRAM / `0` RAM immediately during Game Mode or anti-cheat lock.
   */
  arbitrateRoomTwinSlot(req: {
    readonly id?: string;
    readonly label?: string;
    readonly requestedVramBytes: number;
    readonly requestedRamBytes: number;
    readonly gameModeActive?: boolean;
    readonly onEvict?: (reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock") => Promise<void> | void;
  }): {
    readonly granted: boolean;
    readonly device: "gpu" | "cpu" | "denied";
    readonly allocatedVramBytes: number;
    readonly allocatedRamBytes: number;
    readonly maxVramBytes: number;
    readonly maxRamBytes: number;
    readonly reason: string;
  } {
    const slotId = req.id?.trim() || "room_twin";
    const label = req.label?.trim() || "3D Room Digital Twin (Clio + SpatialLM-0.5B)";
    if (req.gameModeActive === true || this.antiCheatHidLocked) {
      this.slots.delete(slotId);
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: "Game Mode or anti-cheat lock active: 3D Room Digital Twin slot evicted to 0 B VRAM / 0 B RAM.",
      };
    }
    if (
      !Number.isFinite(req.requestedVramBytes) ||
      !Number.isFinite(req.requestedRamBytes) ||
      req.requestedVramBytes < 0 ||
      req.requestedRamBytes < 0
    ) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: "Refused non-finite or negative Room Twin VRAM/RAM budget request fail-closed.",
      };
    }
    const vram = Math.round(req.requestedVramBytes);
    const ram = Math.round(req.requestedRamBytes);
    if (vram >= ROOM_TWIN_MAX_VRAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: `Requested Room Twin VRAM (${(vram / 1e9).toFixed(2)} GB) violates strict < 1.5 GB cap.`,
      };
    }
    if (ram >= ROOM_TWIN_MAX_RAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: `Requested Room Twin RAM (${(ram / 1e9).toFixed(2)} GB) violates strict < 2.0 GB cap.`,
      };
    }
    this.registerSlot({
      id: slotId,
      kind: "room_twin",
      label,
      vramBytes: vram,
      ramBytes: ram,
      priority: 55,
      evictable: true,
      idleEvictMs: 120_000,
      onEvict: req.onEvict,
    });
    return {
      granted: true,
      device: vram > 0 ? "gpu" : "cpu",
      allocatedVramBytes: vram,
      allocatedRamBytes: ram,
      maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
      maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
      reason: `Granted Room Twin slot (${(vram / MIB).toFixed(0)} MiB VRAM < 1.5 GB, ${(ram / MIB).toFixed(0)} MiB RAM < 2.0 GB).`,
    };
  }

  /** Immediately releases all `"room_twin"` slots (e.g. on Game Mode auto-pause, vault lock, or erasure). */
  evictRoomTwinSlots(): { readonly evictedIds: string[]; readonly freedVramBytes: number; readonly freedRamBytes: number } {
    const evictedIds: string[] = [];
    let freedVramBytes = 0;
    let freedRamBytes = 0;
    for (const slot of [...this.slots.values()]) {
      if (slot.kind !== "room_twin") continue;
      this.slots.delete(slot.id);
      evictedIds.push(slot.id);
      freedVramBytes += slot.vramBytes;
      freedRamBytes += slot.ramBytes;
    }
    return { evictedIds, freedVramBytes, freedRamBytes };
  }

  /**
   * Immediately evicts every `"reflex"` and `"vision"` GPU slot + GPU ONNX sessions on
   * `ANTICHEAT_HID_LOCKED` and latches `antiCheatHidLocked = true` so protected anti-cheat
   * titles observe strictly `0 MiB` reflex/vision VRAM and refuse re-allocation.
   */
  async evictReflexForAntiCheatLock(reason = "ANTICHEAT_HID_LOCKED"): Promise<{
    evictedIds: string[];
    freedVramBytes: number;
    remainingReflexVramBytes: number;
  }> {
    void reason;
    this.antiCheatHidLocked = true;
    this.lastAntiCheatEvictAtMs = this.now();
    return this.evictReflexSlots("ANTICHEAT_HID_LOCKED");
  }

  /** Releases the `ANTICHEAT_HID_LOCKED` latch once protected anti-cheat processes exit. */
  clearAntiCheatLock(): void {
    this.antiCheatHidLocked = false;
  }

  /** Returns live telemetry for the Phase v7.5 `"reflex"` slot and anti-cheat eviction latch. */
  getReflexResourceStatus(nowMs = this.now()): ReflexResourceStatusSnapshot {
    let slotActive = false;
    let vramBytes = 0;
    for (const s of this.slots.values()) {
      if (s.kind === "reflex") {
        slotActive = true;
        vramBytes += s.vramBytes;
      }
    }
    return {
      slotActive,
      vramBytes,
      maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
      brainPrefillDeferred: this.shouldDeferBrainPrefillForReflex(nowMs),
      antiCheatHidLocked: this.antiCheatHidLocked,
      lastAntiCheatEvictAtMs: this.lastAntiCheatEvictAtMs,
    };
  }

  /** Returns the latest hysteresis-debounced thermal & VRAM policy state/directive (`0` idle timers). */
  getThermalVramState(): ThermalVramPolicyDirective {
    return this.thermalPolicy.getDirective();
  }

  /** Returns the most recently applied GPU thermal/VRAM telemetry snapshot, if any. */
  getThermalVramSnapshot(): ThermalVramSnapshot | null {
    return this.lastThermalSnapshot
      ? {
          ...this.lastThermalSnapshot,
          gpus: this.lastThermalSnapshot.gpus.map((g) => ({ ...g })),
          primary: this.lastThermalSnapshot.primary ? { ...this.lastThermalSnapshot.primary } : null,
        }
      : null;
  }

  /**
   * Applies a live or synthetic `ThermalVramSnapshot` through the hysteresis-debounced policy
   * evaluator and executes governor-level mitigations:
   * - `throttle`: yields auxiliary GPU ONNX sessions and lower-priority evictable vision/auxiliary slots.
   * - `yield_stage`: drops the 3D Stage to 2D portrait (`mode: "2d-fallback"`).
   * - `emergency_pause`: notifies `onThermalEmergencyPause` to pause dreaming/missions & yield GPU.
   * - Recovery below `yield_stage`: restores the 3D stage if it had yielded due to thermal/VRAM pressure.
   */
  async applyThermalVramSnapshot(
    snapshot: ThermalVramSnapshot,
  ): Promise<ThermalVramPolicyDirective> {
    this.lastThermalSnapshot = snapshot;
    const directive = this.thermalPolicy.evaluate(snapshot);

    if (directive.yieldAuxiliaryOnnxAndVision) {
      await this.onnxPool.evictForVramPressure(Number.MAX_SAFE_INTEGER);
      // Evict evictable auxiliary/vision slots (priority <= 60) while keeping primary LLM protected.
      await this.evictSlotsForPressure("vram", Number.MAX_SAFE_INTEGER, 61, ["llm", "stage"]);
    }

    if (directive.yieldStageTo2d) {
      if (this.stageYieldMode !== "2d-fallback" && this.onStageYieldCb) {
        const profile = this.getTierProfile();
        const targetSaved = Math.round(
          Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
        );
        const yieldRes = await this.yieldStage({
          reason: directive.reason,
          mode: "2d-fallback",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          this.stageYieldedForSlotId = "thermal-vram";
        }
      }
    } else if (this.stageYieldedForSlotId === "thermal-vram") {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle("GPU thermal/VRAM pressure recovered below yield_stage threshold.");
    }

    if (directive.pauseDreamingAndMissions && directive.changed) {
      await this.onThermalEmergencyPauseCb?.(directive, snapshot);
    }

    return directive;
  }

  /** Starts periodic idle eviction for both ONNX pool and evictable governor slots. */
  startIdleScheduler(sweepIntervalMs = this.sweepIntervalMs): void {
    this.stopIdleScheduler();
    const interval = Math.max(50, sweepIntervalMs);
    this.sweepTimer = setInterval(() => {
      void this.evictIdle();
    }, interval);
    this.sweepTimer.unref();
  }

  stopIdleScheduler(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.onnxPool.stopIdleScheduler();
  }

  /** Runs an immediate idle eviction pass over ONNX pool sessions and idle governor slots. */
  async evictIdle(nowMs = this.now()): Promise<string[]> {
    const evicted = await this.onnxPool.evictIdle(nowMs);
    const idleSlots = [...this.slots.values()].filter(
      (s) =>
        s.evictable &&
        s.idleEvictMs > 0 &&
        s.onEvict !== undefined &&
        nowMs - s.lastUsedAt >= s.idleEvictMs,
    );
    for (const slot of idleSlots) {
      this.slots.delete(slot.id);
      try {
        await slot.onEvict?.("idle");
      } catch {
        // Best-effort eviction.
      }
      evicted.push(slot.id);
    }
    return evicted;
  }

  /** Returns a serializable live telemetry snapshot for Settings / Status / Doctor diagnostics. */
  getSnapshot(): ResourceGovernorSnapshot {
    const hw = this.currentHardware();
    const profile = this.getTierProfile();
    const systemRamBytes =
      hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    const totalVramBytes = hw?.totalVramBytes ?? 0;
    const allocatedVramBytes = this.allocatedVramBytes();
    const freeVramBytes =
      hw && hw.totalVramBytes > 0 && typeof hw.freeVramBytes === "number" && Number.isFinite(hw.freeVramBytes)
        ? Math.max(0, Math.min(totalVramBytes, Math.round(hw.freeVramBytes)))
        : undefined;
    const usedVramBytes =
      hw && hw.totalVramBytes > 0
        ? typeof hw.usedVramBytes === "number" && Number.isFinite(hw.usedVramBytes)
          ? Math.max(0, Math.min(totalVramBytes, Math.round(hw.usedVramBytes)))
          : freeVramBytes !== undefined
            ? Math.max(0, totalVramBytes - freeVramBytes)
            : undefined
        : undefined;
    return {
      tier: profile.tier,
      profile,
      totalVramBytes,
      ...(usedVramBytes !== undefined ? { usedVramBytes } : {}),
      ...(freeVramBytes !== undefined ? { freeVramBytes } : {}),
      allocatedVramBytes,
      systemRamBytes,
      cpuRamCapBytes: this.getCpuRamCapBytes(),
      currentRssBytes: this.rssBytes(),
      allocatedRamBytes: this.allocatedRamBytes(),
      stageYieldMode: this.stageYieldMode,
      slots: [...this.slots.values()].map((s) => ({
        id: s.id,
        kind: s.kind,
        label: s.label,
        vramBytes: s.vramBytes,
        ramBytes: s.ramBytes,
        priority: s.priority,
        evictable: s.evictable,
        idleEvictMs: s.idleEvictMs,
        lastUsedAt: s.lastUsedAt,
      })),
      onnxSessions: this.onnxPool.list(),
      onnxPoolRamBytes: this.onnxPool.totalRamBytes(),
      onnxPoolMaxRamBytes: this.onnxPool.getMaxRamBytes(),
      sentinelPlane: this.sentinelPlane.snapshot(),
      thermalVramState: this.thermalPolicy.getState(),
      reflex: this.getReflexResourceStatus(),
      telemetryTruth: {
        configuredTargets: {
          vramTier: profile.tier,
          nominalVramBytes: Math.round(profile.nominalVramGb * GIB),
          estimatedPeakVramBytes: Math.round(profile.estimatedPeakVramGb * GIB),
          cpuRamCapBytes: this.getCpuRamCapBytes(),
          onnxPoolMaxRamBytes: this.onnxPool.getMaxRamBytes(),
          reflexMaxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        },
        measuredPerformance: {
          totalVramBytes: hw && hw.totalVramBytes > 0 ? hw.totalVramBytes : null,
          vramMeasuredFromGpu: Boolean(hw && hw.totalVramBytes > 0),
          processRssBytes: this.rssBytes(),
          liveGpuTempC: this.lastThermalSnapshot?.primary?.temperatureC ?? null,
          liveGpuVramUsedBytes:
            this.lastThermalSnapshot?.primary !== undefined &&
            this.lastThermalSnapshot?.primary !== null
              ? Math.round(this.lastThermalSnapshot.primary.vramUsedMiB * MIB)
              : null,
          liveThermalSampledAtMs: this.lastThermalSnapshot?.sampledAtMs ?? null,
          trackedSlotVramEstimateBytes: this.allocatedVramBytes(),
          trackedSlotRamEstimateBytes: this.allocatedRamBytes(),
          trackedSlotBytesAreEstimates: true,
        },
      },
    };
  }

  /** Returns live telemetry for the explicit 0-VRAM `SentinelPlane`. */
  getSentinelPlaneSnapshot(): SentinelPlaneSnapshot {
    return this.sentinelPlane.snapshot();
  }

  /** Returns live telemetry for the Phase v5.1 Tier-1 0-VRAM `SentinelPlane`. */
  getTier1SentinelSnapshot(): Tier1SentinelStatusSnapshot {
    return this.tier1Sentinel.snapshot();
  }

  /**
   * Lazily admits the 0-VRAM tiled visual change detector onto `SentinelPlane` when an
   * explicit foreground co-working session starts (never called on default cold boot).
   */
  admitCoWorkingTiledDetectorSentinel(): SentinelPlaneSnapshot {
    this.sentinelPlane.registerWorkload(CO_WORKING_TILED_DETECTOR_WORKLOAD);
    return this.sentinelPlane.snapshot();
  }

  /**
   * Gates foreground co-working follow-up reads (`accessibility_read`, `cropped_ocr`, `full_vlm`)
   * triggered by the tiled visual change detector.
   *
   * Hard invariants:
   * - Never permits vision/OCR/capture during Hands-Off, vault lock, private windows, or
   *   protected Game Mode (`0` game-surface captures/inference).
   * - Never permits continuous idle desktop inference (requires explicit `sessionActive: true`
   *   and `idleDesktop !== true`).
   * - Forbids automatic full-screen VLM escalation from tiled visual change signals; prefers
   *   0-VRAM OS accessibility reads first, then CPU-RAM-capped cropped OCR.
   */
  evaluateCoWorkingVisionGate(req: CoWorkingVisionGateRequest): CoWorkingVisionGateDecision {
    return evaluateCoWorkingVisionGateImpl(req, {
      thermal: this.thermalPolicy.getDirective(),
      onnxSessions: this.onnxPool.list(),
      slots: this.slots.values(),
      getCpuRamCapBytes: () => this.getCpuRamCapBytes(),
      getBaselineRamBytes: () => Math.max(this.rssBytes(), this.allocatedRamBytes()),
    });
  }

  /**
   * Idempotently admits Astra's always-on 0-VRAM CPU verification & perception sentinels
   * (`care-cpu-span-verifier`, `vigil-efsm`, `conformal-entropy-sentinel`) on the `SentinelPlane`
   * with strict `requestedVramBytes: 0` enforcement.
   */
  admitDefaultSentinels(): SentinelPlaneSnapshot {
    for (const item of DEFAULT_SENTINEL_WORKLOADS) {
      this.sentinelPlane.registerWorkload({ ...item, requestedVramBytes: 0 });
    }
    return this.sentinelPlane.snapshot();
  }

  /** Stops schedulers and disposes pooled ONNX sessions cleanly. */
  async dispose(): Promise<void> {
    this.stopIdleScheduler();
    await this.onnxPool.dispose();
    this.slots.clear();
    this.stageYieldMode = "none";
    this.stageYieldSavedVramBytes = 0;
    this.stageYieldedForSlotId = null;
    this.antiCheatHidLocked = false;
    this.reflexBrainDeferralUntilMs = 0;
    this.lastAntiCheatEvictAtMs = null;
    this.lastThermalSnapshot = null;
    this.thermalPolicy.reset(this.now());
  }

  private async evictSlotsForPressure(
    resource: "vram" | "ram",
    bytesToFree: number,
    requesterPriority: number,
    excludeIds: readonly string[],
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.slots.values()]
      .filter((s) => {
        if (!s.evictable || exclude.has(s.id)) return false;
        if (s.priority >= requesterPriority) return false;
        return resource === "vram" ? s.vramBytes > 0 : s.ramBytes > 0;
      })
      .sort((a, b) => a.priority - b.priority || a.lastUsedAt - b.lastUsedAt);

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const slot of candidates) {
      if (freedBytes >= bytesToFree) break;
      this.slots.delete(slot.id);
      try {
        await slot.onEvict?.(resource === "vram" ? "vram-pressure" : "ram-pressure");
      } catch {
        // Best-effort eviction.
      }
      evictedIds.push(slot.id);
      freedBytes += resource === "vram" ? slot.vramBytes : slot.ramBytes;
    }
    return { evictedIds, freedBytes };
  }
}
