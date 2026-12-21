import { ipcMain } from "electron";
import {
  AudioRuntimeTierManager,
  type AudioRuntimeConsentLicense,
  type AudioRuntimeTierId,
} from "../../core/audioRuntimeTiers.ts";
import { LOCAL_BLOCK_DIFFUSION_RETIRED } from "../../core/blockDiffusionSidecar.ts";
import { dataDir as defaultDataDir } from "../../core/paths.ts";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  ExecutionEngineController,
  isExecutionEngineProfileId,
  type ExecutionEngineProfileId,
} from "../../core/executionEngineProfile.ts";
import {
  detectNvidiaGpuCapabilities,
  probeLlamaServerFp4Support,
  resolveEffectiveQuantProfile,
  type CudaPluginSm120aInspection,
  type Fp4PromotionAuditResult,
  type GpuQuantProfile,
  type LlamaServerFp4Support,
  type NvidiaGpuDetectionResult,
} from "../../core/gpuQuantSupport.ts";
import { inspectProvisionedGpuPluginBlackwellCapability } from "../../core/llamaRuntimeProvisioner.ts";
import {
  ALL_NPU_SENTINEL_BACKEND_IDS,
  NPU_SENTINEL_BACKENDS,
} from "../../core/npuSentinelSidecar.ts";
import { Tier1SentinelPlane } from "../../core/sentinelPlane.ts";
import { findLlamaServerBinary } from "../../core/visionSidecar.ts";
import type {
  ComputeAudioActionResult,
  ComputeAudioConsentRequest,
  ComputeAudioSelectTierRequest,
  ComputeQuantPreferenceRequest,
  ComputeSentinelBackendSummaryView,
  ComputeSentinelStatusView,
  ExecutionEngineActionResult,
  ExecutionEngineStatusView,
} from "../../shared/v62ComputeAudioIpc.ts";
import type { SettingsIpcDeps } from "../settingsIpc.ts";

/**
 * Settings IPC handlers for Phase v6.2 Track 1 (*Compute & Sentinel* panel):
 *   - Active 0-VRAM Sentinel backend (`NPU` / `CPU`), `0 MiB VRAM` invariant badge & live Kill Switch
 *   - Blackwell `sm_120a` quant profile status (`Q4_K_M` automatic fail-safe default vs opt-in `MXFP4`/`NVFP4`)
 *   - 3-Tier Audio Runtime selector & explicit BYO License Consent (`CC-BY-4.0` Linux/WSL2-only, `NVIDIA-Open-Model-License`)
 *
 * Security & Cold-Boot Invariants:
 *   - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 *   - ZERO network requests, ZERO subprocess spawns, and ZERO disk writes at registration time
 *     or during `settings:compute-audio-status` (`CLM-60`).
 *   - Hardware GPU / `sm_120a` probing runs ONLY on explicit user click (`settings:compute-audio-probe-hardware`).
 */

export const COMPUTE_AUDIO_IPC_CHANNELS = {
  status: "settings:compute-audio-status",
  probeHardware: "settings:compute-audio-probe-hardware",
  setSentinelKillSwitch: "settings:compute-audio-sentinel-kill-switch",
  setQuantPreference: "settings:compute-audio-set-quant",
  setByoLicenseConsent: "settings:compute-audio-set-consent",
  selectAudioTier: "settings:compute-audio-select-tier",
} as const;

/** Phase v8.2 Track 1: Settings Compute → Execution Engine channels. */
export const EXECUTION_ENGINE_IPC_CHANNELS = {
  status: "settings:execution-engine-status",
  probe: "settings:execution-engine-probe",
  select: "settings:execution-engine-select",
  secondThought: "settings:execution-engine-second-thought",
  clearRwkv: "settings:execution-engine-rwkv-clear",
} as const;

export interface ComputeAudioIpcDeps {
  readonly deps: SettingsIpcDeps;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  /** Optional injected Tier-1 Sentinel instance (defaults to `deps.resourceGovernor()?.tier1Sentinel` or standalone fallback). */
  readonly sentinelPlane?: Tier1SentinelPlane;
  /** Optional injected 3-tier audio manager (for deterministic tests). */
  readonly audioManager?: AudioRuntimeTierManager;
  /** Optional probe overrides for deterministic unit tests (zero subprocesses when mocked). */
  readonly detectGpu?: () => Promise<NvidiaGpuDetectionResult>;
  readonly probeFp4?: (binaryPath: string | null) => Promise<LlamaServerFp4Support>;
  readonly inspectPluginSm120a?: (pluginPath: string) => Promise<CudaPluginSm120aInspection>;
  readonly promotionAudit?: Fp4PromotionAuditResult;
  /** v8.2: fail-closed vault guard for Execution Engine mutations. */
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  /** Optional injected local Execution Engine controller (deterministic tests). */
  readonly executionEngine?: ExecutionEngineController;
}

const VALID_QUANT_PREFERENCES = new Set<GpuQuantProfile>(["Q4_K_M", "MXFP4", "NVFP4"]);
const VALID_CONSENT_LICENSES = new Set<AudioRuntimeConsentLicense>([
  "CC-BY-4.0",
  "NVIDIA-Open-Model-License",
]);

function buildSupportedBackendsSummary(): readonly ComputeSentinelBackendSummaryView[] {
  return ALL_NPU_SENTINEL_BACKEND_IDS.map((id) => {
    const spec = NPU_SENTINEL_BACKENDS[id];
    return {
      id: spec.id,
      label: spec.displayName,
      license: spec.spdxLicense,
      installerOverheadMb: 0 as const,
      platforms: [...spec.supportedPlatforms],
      vramBytes: spec.vramBytes,
      transport: spec.transport,
    };
  });
}

export function registerComputeAudioIpc(ctx: ComputeAudioIpcDeps): void {
  const { deps, assertSettingsWindow } = ctx;
  const fallbackSentinel = ctx.sentinelPlane ?? new Tier1SentinelPlane();
  const audioManager = ctx.audioManager ?? new AudioRuntimeTierManager();
  const supportedBackends = buildSupportedBackendsSummary();
  registerExecutionEngineIpc(ctx);

  const persistedCompute = deps.config.value.computeAudio;
  if (persistedCompute) {
    audioManager.hydrateFromPersisted({
      audioTier: persistedCompute.audioTier,
      byoEndpoints: persistedCompute.byoEndpoints,
      consents: persistedCompute.consents,
    });
  }
  let preferredQuant: GpuQuantProfile =
    persistedCompute && VALID_QUANT_PREFERENCES.has(persistedCompute.preferredQuant)
      ? persistedCompute.preferredQuant
      : "Q4_K_M";
  let experimentalFp4OptIn = persistedCompute?.experimentalFp4OptIn === true;

  const persistComputeAudio = async (): Promise<void> => {
    if (typeof deps.config.update !== "function") return;
    const audioSnap = audioManager.snapshot();
    await deps.config.update({
      computeAudio: {
        preferredQuant,
        experimentalFp4OptIn,
        audioTier: audioSnap.activeTier,
        byoEndpoints: { ...audioSnap.byoEndpoints },
        consents: { ...audioSnap.consents },
      },
    });
  };
  let probedGpu: NvidiaGpuDetectionResult | null = null;
  let probedFp4: LlamaServerFp4Support | null = null;
  let probedPlugin: CudaPluginSm120aInspection | null = null;
  let hardwareProbed = false;

  const activeSentinel = (): Tier1SentinelPlane => {
    return ctx.sentinelPlane ?? deps.resourceGovernor?.()?.tier1Sentinel ?? fallbackSentinel;
  };

  const buildStatus = (): ComputeSentinelStatusView => {
    const sentinelSnap = activeSentinel().snapshot();
    const effectiveHardwareClass = sentinelSnap.activeHardwareClass;
    const killSwitchEngaged =
      sentinelSnap.manualKillSwitchEngaged || sentinelSnap.killSwitchTripped;

    const quantResolution = resolveEffectiveQuantProfile({
      preferredQuant,
      optInFp4: experimentalFp4OptIn,
      gpu: probedGpu?.primaryGpu ?? null,
      runtimeSupport: probedFp4,
      ...(ctx.promotionAudit ? { promotionAudit: ctx.promotionAudit } : {}),
    });

    const sm120aBinaryVerified =
      probedFp4?.sm120aBinaryVerified === true ||
      probedPlugin?.hasSm120aCubin === true;
    const sm120aSliceCount = Math.max(
      probedFp4?.sm120aSliceCount ?? 0,
      probedPlugin?.sm120aSliceCount ?? 0,
    );

    const quantReason =
      !hardwareProbed && preferredQuant === "Q4_K_M"
        ? "Q4_K_M is the automatic fail-safe default (click Probe GPU & sm_120a to inspect local Blackwell capability)."
        : quantResolution.fallbackReason ??
          (quantResolution.gateReasons.length > 0
            ? quantResolution.gateReasons.join(" ")
            : `Effective quant profile: ${quantResolution.effectiveQuant}.`);

    return {
      sentinel: {
        activeHardwareClass: effectiveHardwareClass,
        activeBackend: sentinelSnap.activeSidecarBackend ?? sentinelSnap.activeBackend,
        activeSidecarBackend: sentinelSnap.activeSidecarBackend,
        vramBytesAllocated: 0,
        vramBadgeText: "0 MiB VRAM",
        killSwitchEngaged,
        manualKillSwitchEngaged: sentinelSnap.manualKillSwitchEngaged,
        killSwitchTripped: sentinelSnap.killSwitchTripped,
        killSwitchReason: sentinelSnap.killSwitchReason,
        supportedBackends,
      },
      quant: {
        preferredQuant,
        experimentalFp4OptIn,
        effectiveQuant: quantResolution.effectiveQuant,
        fallbackOccurred: quantResolution.fallbackOccurred,
        blackwellSm120Detected: quantResolution.blackwellSm120Detected,
        sm120aBinaryVerified,
        sm120aSliceCount,
        quantizeNvfp4CliSupported: probedFp4?.quantizeNvfp4CliSupported === true,
        quantizeTensorTypeFp4Supported: probedFp4?.quantizeTensorTypeFp4Supported === true,
        runtimeGgufExecutionVerified: probedFp4?.runtimeGgufExecutionVerified === true,
        capabilityStatus: probedFp4?.capabilityStatus ?? "unprobed",
        gpuName: probedGpu?.primaryGpu?.name ?? null,
        probed: hardwareProbed,
        reason: quantReason,
      },
      audio: {
        snapshot: audioManager.snapshot(),
        localBlockDiffusionRetired: LOCAL_BLOCK_DIFFUSION_RETIRED,
      },
    };
  };

  // 1. Read-only, zero-network, zero-subprocess initial status (`CLM-60` clean).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.status,
    (event): ComputeSentinelStatusView => {
      assertSettingsWindow(event);
      return buildStatus();
    },
  );

  // 2. Explicit user-triggered local GPU & Blackwell `sm_120a` binary inspection (zero network).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.probeHardware,
    async (event): Promise<ComputeAudioActionResult> => {
      assertSettingsWindow(event);
      try {
        const binaryPath = findLlamaServerBinary(
          deps.config.value.inference.managedLlamaServer?.binaryPath,
        );
        const [gpu, fp4] = await Promise.all([
          (ctx.detectGpu ?? detectNvidiaGpuCapabilities)(),
          (ctx.probeFp4 ?? probeLlamaServerFp4Support)(binaryPath),
        ]);
        const plugin = fp4.cudaBackendPath
          ? await (ctx.inspectPluginSm120a ?? inspectProvisionedGpuPluginBlackwellCapability)(
              fp4.cudaBackendPath,
            )
          : null;
        probedGpu = gpu;
        probedFp4 = fp4;
        probedPlugin = plugin;
        hardwareProbed = true;
        return { ok: true, status: buildStatus() };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          status: buildStatus(),
        };
      }
    },
  );

  // 3. Live Tier-1 Sentinel Kill Switch toggle (strictly 0-VRAM sidecar halt/resume).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.setSentinelKillSwitch,
    (event, rawReq: unknown): ComputeAudioActionResult => {
      assertSettingsWindow(event);
      const req =
        rawReq && typeof rawReq === "object"
          ? (rawReq as { engaged?: unknown; reason?: unknown })
          : { engaged: Boolean(rawReq), reason: undefined };
      const engaged = req.engaged === true;
      const reason =
        typeof req.reason === "string" && req.reason.trim().length > 0
          ? req.reason.trim()
          : undefined;
      activeSentinel().setManualKillSwitch(engaged, reason);
      return { ok: true, status: buildStatus() };
    },
  );

  // 4. Blackwell quant preference update (always falls back cleanly to `Q4_K_M` unless verified).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.setQuantPreference,
    async (event, rawReq: unknown): Promise<ComputeAudioActionResult> => {
      assertSettingsWindow(event);
      if (!rawReq || typeof rawReq !== "object") {
        return {
          ok: false,
          error: "Invalid quantization preference request.",
          status: buildStatus(),
        };
      }
      const req = rawReq as Partial<ComputeQuantPreferenceRequest>;
      if (!req.preferredQuant || !VALID_QUANT_PREFERENCES.has(req.preferredQuant)) {
        return {
          ok: false,
          error: `Unsupported quant profile "${String(req.preferredQuant)}". Allowed: Q4_K_M, MXFP4, NVFP4.`,
          status: buildStatus(),
        };
      }
      preferredQuant = req.preferredQuant;
      experimentalFp4OptIn = req.experimentalFp4OptIn === true;
      await persistComputeAudio();
      return { ok: true, status: buildStatus() };
    },
  );

  // 5. Explicit BYO license consent confirmation (`CC-BY-4.0` or `NVIDIA-Open-Model-License`).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.setByoLicenseConsent,
    async (event, rawReq: unknown): Promise<ComputeAudioActionResult> => {
      assertSettingsWindow(event);
      if (!rawReq || typeof rawReq !== "object") {
        return {
          ok: false,
          error: "Invalid BYO license consent request.",
          status: buildStatus(),
        };
      }
      const req = rawReq as Partial<ComputeAudioConsentRequest>;
      if (!req.license || !VALID_CONSENT_LICENSES.has(req.license)) {
        return {
          ok: false,
          error: `Unsupported BYO consent license "${String(req.license)}".`,
          status: buildStatus(),
        };
      }
      audioManager.recordLicenseConsent(req.license, req.accepted === true);
      await persistComputeAudio();
      return { ok: true, status: buildStatus() };
    },
  );

  // 6. 3-Tier Audio Runtime selector (enforces Linux/WSL2 OS boundary + BYO license consents + LAN URL validation).
  ipcMain.handle(
    COMPUTE_AUDIO_IPC_CHANNELS.selectAudioTier,
    async (event, rawReq: unknown): Promise<ComputeAudioActionResult> => {
      assertSettingsWindow(event);
      if (!rawReq || typeof rawReq !== "object") {
        return {
          ok: false,
          error: "Invalid audio runtime tier request.",
          status: buildStatus(),
        };
      }
      const req = rawReq as Partial<ComputeAudioSelectTierRequest>;
      const tierId = String(req.tierId ?? "") as AudioRuntimeTierId;
      const endpointUrl =
        typeof req.endpointUrl === "string" && req.endpointUrl.trim().length > 0
          ? req.endpointUrl.trim()
          : undefined;
      const res = audioManager.selectTier({
        tierId,
        ...(endpointUrl ? { endpointUrl } : {}),
      });
      if (res.ok) {
        await persistComputeAudio();
      }
      return {
        ok: res.ok,
        ...(res.ok ? {} : { error: res.reason }),
        status: buildStatus(),
      };
    },
  );
}

type AttachedCall = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Strips host paths and snapshot metadata from any status shown while the vault is locked. */
function redactExecutionEngineStatus(view: ExecutionEngineStatusView, locked: boolean): ExecutionEngineStatusView {
  if (!locked) return view;
  return {
    ...view,
    vaultLocked: true,
    capabilities: { ...view.capabilities, binaryPath: null },
    rwkv: { ...view.rwkv, snapshots: { ...view.rwkv.snapshots, snapshots: [], snapshotCount: 0, vaultLocked: true } },
  };
}

/**
 * Settings IPC for Phase v8.2 Track 1 *Compute → Execution Engine*. Every handler enforces
 * `assertSettingsWindow`; every mutation (probe / select / Second Thought / clear snapshots)
 * enforces `assertDataUnlocked` first. Routes to the attached daemon (`executionEngine.*` RPC)
 * when present, otherwise to an in-process `ExecutionEngineController`. Status is zero-spawn,
 * zero-network, zero-write; the capability probe runs only on explicit click.
 */
export function registerExecutionEngineIpc(ctx: ComputeAudioIpcDeps): void {
  const { deps, assertSettingsWindow } = ctx;
  const isLocked = (): boolean => ctx.isDataLocked?.() === true;
  const assertUnlocked = (label: string): void => {
    if (ctx.assertDataUnlocked) ctx.assertDataUnlocked(label);
    else if (isLocked()) throw new Error(`Vault is locked; unlock before ${label}.`);
  };
  let local: ExecutionEngineController | null = ctx.executionEngine ?? null;
  const controller = (): ExecutionEngineController => {
    local ??= new ExecutionEngineController({
      dataDir: deps.dataDir?.() || defaultDataDir(),
      getEncryptedStore: () => deps.encryptedStore?.() ?? null,
      isLocked,
      isGameModeActive: () => deps.gameWatch?.()?.isGamingActive() === true || deps.isFullscreenGameActive?.() === true,
      resolveBinaryPath: () => findLlamaServerBinary(deps.config.value.inference.managedLlamaServer?.binaryPath),
      getRwkvModelPath: () => deps.config.value.inference.rwkvModelPath?.trim() || null,
      getRequestedProfile: (): ExecutionEngineProfileId => {
        const v = deps.config.value.inference.executionEngineProfile;
        return isExecutionEngineProfileId(v) ? v : DEFAULT_EXECUTION_ENGINE_PROFILE;
      },
      persistRequestedProfile: async (profile) => {
        await deps.config.update({ inference: { ...deps.config.value.inference, executionEngineProfile: profile } });
      },
    });
    return local;
  };
  const attached = (): AttachedCall | null => {
    const client = deps.attachedClient?.() ?? null;
    return client ? (method, params) => client.call(method, params) : null;
  };
  const viaDaemon = async (
    method: string,
    params: Record<string, unknown> | undefined,
    call: AttachedCall,
  ): Promise<ExecutionEngineActionResult> => {
    const res = await call<ExecutionEngineActionResult>(method, params);
    return { ...res, status: redactExecutionEngineStatus(res.status, isLocked()) };
  };
  const statusNow = async (): Promise<ExecutionEngineStatusView> => {
    const call = attached();
    const view = call
      ? await call<ExecutionEngineStatusView>("executionEngine.status")
      : await controller().status();
    return redactExecutionEngineStatus(view, isLocked());
  };
  const fail = async (error: unknown): Promise<ExecutionEngineActionResult> => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    status: await statusNow(),
  });

  ipcMain.handle(EXECUTION_ENGINE_IPC_CHANNELS.status, async (event): Promise<ExecutionEngineStatusView> => {
    assertSettingsWindow(event);
    return statusNow();
  });

  ipcMain.handle(EXECUTION_ENGINE_IPC_CHANNELS.probe, async (event): Promise<ExecutionEngineActionResult> => {
    assertSettingsWindow(event);
    assertUnlocked("probing llama-server execution-engine capabilities");
    try {
      const call = attached();
      if (call) return await viaDaemon("executionEngine.probe", undefined, call);
      await controller().probe();
      return { ok: true, status: await statusNow() };
    } catch (error) {
      return fail(error);
    }
  });

  ipcMain.handle(
    EXECUTION_ENGINE_IPC_CHANNELS.select,
    async (event, rawReq: unknown): Promise<ExecutionEngineActionResult> => {
      assertSettingsWindow(event);
      assertUnlocked("changing the execution engine profile");
      const profile =
        rawReq && typeof rawReq === "object" ? (rawReq as { profile?: unknown }).profile : rawReq;
      if (!isExecutionEngineProfileId(profile)) {
        return { ok: false, code: "INVALID_PROFILE", error: `Unknown execution engine profile "${String(profile)}".`, status: await statusNow() };
      }
      try {
        const call = attached();
        if (call) return await viaDaemon("executionEngine.select", { profile }, call);
        const res = await controller().select(profile);
        return { ok: true, fallbackOccurred: res.fallbackOccurred, status: await statusNow() };
      } catch (error) {
        return fail(error);
      }
    },
  );

  ipcMain.handle(
    EXECUTION_ENGINE_IPC_CHANNELS.secondThought,
    async (event, rawReq: unknown): Promise<ExecutionEngineActionResult> => {
      assertSettingsWindow(event);
      assertUnlocked("changing Second Thought speculation");
      const req = rawReq && typeof rawReq === "object" ? (rawReq as { enabled?: unknown; selfTest?: unknown }) : {};
      const params = {
        ...(typeof req.enabled === "boolean" ? { enabled: req.enabled } : {}),
        ...(req.selfTest === true ? { selfTest: true } : {}),
      };
      try {
        const call = attached();
        if (call) return await viaDaemon("executionEngine.secondThought", params, call);
        const c = controller();
        if (typeof params.enabled === "boolean") c.setSecondThoughtEnabled(params.enabled);
        const selfTest = params.selfTest ? await c.runSecondThoughtSelfTest() : null;
        return { ok: true, selfTest, status: await statusNow() };
      } catch (error) {
        return fail(error);
      }
    },
  );

  ipcMain.handle(EXECUTION_ENGINE_IPC_CHANNELS.clearRwkv, async (event): Promise<ExecutionEngineActionResult> => {
    assertSettingsWindow(event);
    assertUnlocked("clearing encrypted RWKV-7 state snapshots");
    try {
      const call = attached();
      if (call) return await viaDaemon("executionEngine.rwkvClearSnapshots", undefined, call);
      const res = await controller().getSnapshotStore().clear();
      return { ok: true, removed: res.removed, status: await statusNow() };
    } catch (error) {
      return fail(error);
    }
  });
}
