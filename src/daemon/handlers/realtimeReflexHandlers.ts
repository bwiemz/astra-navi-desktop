import { basename } from "node:path";
import { classifyProtectedGame } from "../../core/antiCheatGuard.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import {
  ShmemControlPlane,
  ShmemLeaseState,
  ShmemSafetyFlags,
  ShmemTakeoverTier,
} from "../../core/platform/nativeSubstrate.ts";
import {
  AstraReflexProcessClient,
  compileVoiceParamPatch,
  ReflexTunableParamsSchema,
  resolvePackagedOrtDylibPath,
  resolvePackagedReflexBinaryPath,
  type ReflexTunableParams,
} from "../../core/reflexCompiler.ts";
import {
  MIB,
  REFLEX_MAX_EXTRA_VRAM_BYTES,
  type ResourceGovernor,
} from "../../core/resourceGovernor.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import { withoutUnseen } from "../../core/unseen.ts";
import { NightWatchWatcher } from "../../core/visionSidecar.ts";
import type {
  RealtimeReflexActionResult,
  RealtimeReflexConfigureRequest,
  RealtimeReflexStatusView,
  RealtimeReflexUpdateParamsRequest,
  ReflexHudOverlayPayload,
  WaylandTakeoverTier,
} from "../../shared/v75RealtimeReflexIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v7.5 Track 2 Daemon RPC Controller (`src/daemon/handlers/realtimeReflexHandlers.ts`).
 *
 * Strictly zero `"electron"` imports (pure Node daemon layer).
 * Coordinates:
 * - Wayland dual-tier physical takeover mode (`zero_priv` default vs opt-in read-only `evdev_opt_in`)
 * - Active `ExplicitUserIntentLease` summary & `ANTICHEAT_HID_LOCKED` state
 * - `ResourceGovernor` `"reflex"` slot (`< 1.65 GiB` cap, cooperative Brain deferral, `0 MiB` anti-cheat eviction)
 * - `NightWatch-0.8B` watcher telemetry (`Interrupt` / `Void` / `Wake`)
 * - Atomic `TunableParams` hot-swap (`coinBias`, `safetyMarginPx`, `pauseOnPopup`)
 * - Fail-safe **Emergency Reflex E-Stop** (ALWAYS allowed, even while encrypted vault is locked!)
 */

export interface RealtimeReflexHandlerDeps {
  readonly config: ConfigStore;
  readonly isLocked: () => boolean;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getGameWatch: () => GameWatch | null;
  /** Optional Track-1 live SHM / AntiCheat / Lease state reader once Track 1 merges. */
  readonly readSubstrateState?: () => {
    controlEpoch: number;
    antiCheatHidLocked: boolean;
    antiCheatProcess: string | null;
    leaseActive: boolean;
    leaseTargetApp: string | null;
    leaseTargetPid: number | null;
    captureFps: number;
  } | null;
  readonly onEstopTriggered?: (reason: string) => Promise<void> | void;
  readonly onHudPayloadChanged?: (payload: ReflexHudOverlayPayload) => void;
  /** Optional explicit override path for the compiled `astra-reflex` binary. */
  readonly reflexBinaryPath?: string | null;
  /** Optional explicit override path for `libonnxruntime` forwarded to `astra-reflex`. */
  readonly ortLibPath?: string;
}

export interface ObservedReflexFrame {
  readonly width: number;
  readonly height: number;
  readonly luma: Uint8Array;
  readonly atMs: number;
  readonly app?: string;
  readonly title?: string;
  readonly roiHash?: string;
  readonly expectedRoiHash?: string;
  readonly modalAlertScore?: number;
  readonly targetMovedPx?: number;
  readonly uiSettledMs?: number;
  readonly activeBrainReasoning?: boolean;
  readonly pendingHidAction?: boolean;
  readonly waitingForUiSettle?: boolean;
}

export interface FeedObservedFrameResult {
  readonly dispatched: boolean;
  readonly reason?: string;
  readonly sampleCount: number;
  readonly latencyMs?: number;
}

export interface RealtimeReflexController {
  getStatus(): Promise<RealtimeReflexStatusView>;
  configure(req: RealtimeReflexConfigureRequest): Promise<RealtimeReflexActionResult>;
  updateParams(req: RealtimeReflexUpdateParamsRequest): Promise<RealtimeReflexActionResult>;
  triggerEstop(reason?: string): Promise<RealtimeReflexActionResult>;
  clearEstop(): Promise<RealtimeReflexActionResult>;
  ensureNativeEngineRunning(): Promise<{ ok: boolean; pid: number | null; error?: string }>;
  tickTierA(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Feeds a live captured desktop/co-working frame into the native `astra-reflex` engine. */
  feedObservedFrame(frame: ObservedReflexFrame): Promise<FeedObservedFrameResult>;
  handleAntiCheatLockChanged(locked: boolean): Promise<void>;
  getShmemControlPlane(): ShmemControlPlane;
  recordTelemetrySample(sample: {
    activeTier?: RealtimeReflexStatusView["telemetry"]["activeTier"];
    s0CadenceHz?: number;
    s1CadenceHz?: number;
    p2aP50Ms?: number;
    p2aP95Ms?: number;
    p2aP99Ms?: number;
    sampleCount?: number;
    activeGraphId?: string | null;
  }): void;
  getHudPayload(): Promise<ReflexHudOverlayPayload>;
  releaseLockedCaches(): void;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function sanitizeWaylandTier(raw: unknown): WaylandTakeoverTier {
  return raw === "evdev_opt_in" ? "evdev_opt_in" : "zero_priv";
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function createRealtimeReflexHandlers(
  deps: RealtimeReflexHandlerDeps,
): RealtimeReflexController {
  const nightWatch = new NightWatchWatcher({ cadenceHz: 12 });
  let estopActive = false;
  let estopReason: string | null = null;
  let simulatedAntiCheatLock = false;
  let simulatedLeaseApp: string | null = null;
  let controlEpoch = 1;
  let activeGraphId: string | null = null;
  let managedClient: AstraReflexProcessClient | null = null;
  let ownedShmPlane: ShmemControlPlane | null = null;
  let engineHealth = {
    ortLoaded: false,
    ortVersion: null as string | null,
    cudaGraphSupported: false,
    shmAttached: false,
    lastError: null as string | null,
  };
  const recentP2aSamplesMs: number[] = [];
  const recentTickTimestampsMs: number[] = [];
  let lastMeasuredAtMs: number | null = null;
  let telemetry: RealtimeReflexStatusView["telemetry"] = {
    activeTier: "idle",
    s0CadenceHz: 0,
    s1CadenceHz: 0,
    p2aP50Ms: 0,
    p2aP95Ms: 0,
    p2aP99Ms: 0,
    sampleCount: 0,
    nightWatchInterrupts: 0,
    nightWatchVoids: 0,
    nightWatchWakes: 0,
  };

  const resolveBinary = (): string | null =>
    deps.reflexBinaryPath !== undefined
      ? deps.reflexBinaryPath
      : resolvePackagedReflexBinaryPath();

  const resolveLiveControlPlane = (): ShmemControlPlane => {
    const gwPlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane();
    if (gwPlane) return gwPlane;
    ownedShmPlane ??= new ShmemControlPlane();
    return ownedShmPlane;
  };

  const stopNativeEngine = async (): Promise<void> => {
    const client = managedClient;
    managedClient = null;
    engineHealth.shmAttached = false;
    telemetry = { ...telemetry, activeTier: "idle" };
    if (client) {
      await client.dispose().catch(() => undefined);
    }
  };

  const startNativeEngine = async (): Promise<{
    ok: boolean;
    pid: number | null;
    error?: string;
  }> => {
    if (deps.isLocked()) {
      await stopNativeEngine();
      return { ok: false, pid: null, error: "Encrypted vault is locked." };
    }
    const cfg = readConfigReflex();
    const substrate = readLiveTrack1Substrate();
    const locked = simulatedAntiCheatLock || substrate?.antiCheatHidLocked === true;
    if (estopActive || locked || !cfg.s0ReflexEnabled) {
      await stopNativeEngine();
      return {
        ok: false,
        pid: null,
        error: locked
          ? "ANTICHEAT_HID_LOCKED: zero-touch lockout forbids launching astra-reflex."
          : estopActive
            ? "Emergency Reflex E-Stop is engaged."
            : "System-0 reflex engine is disabled.",
      };
    }

    const binPath = resolveBinary();
    if (!binPath) {
      engineHealth.lastError = "Compiled astra-reflex binary not found.";
      return { ok: false, pid: null, error: engineHealth.lastError };
    }

    const plane = resolveLiveControlPlane();
    const shmPath = plane.ensureOsShmemAttached({ prefix: "astra-reflex" });
    if (
      managedClient &&
      managedClient.isRunning() &&
      managedClient.resolvedBinaryPath() === binPath &&
      managedClient.attachedShmPath() === shmPath
    ) {
      return { ok: true, pid: managedClient.pid() };
    }

    await stopNativeEngine();
    const ortLibPath = deps.ortLibPath ?? resolvePackagedOrtDylibPath();
    const client = new AstraReflexProcessClient({
      binaryPath: binPath,
      shmPath,
      ...(ortLibPath ? { ortLibPath } : {}),
    });
    managedClient = client;

    try {
      const resp = await client.health();
      const res = (resp["result"] ?? {}) as Record<string, unknown>;
      const ort = (res["ort"] ?? {}) as Record<string, unknown>;
      const shm = (res["shm"] ?? {}) as Record<string, unknown>;
      engineHealth = {
        ortLoaded: ort["loaded"] === true,
        ortVersion: typeof ort["ort_version"] === "string" ? ort["ort_version"] : null,
        cudaGraphSupported: ort["cuda_ep_available"] === true,
        shmAttached: shm["version"] === 2,
        lastError: null,
      };
      if (typeof res["graph_loaded"] === "string") {
        activeGraphId = res["graph_loaded"];
      }
      await client.updateParams(cfg.tunableParams).catch(() => undefined);
      return { ok: true, pid: client.pid() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      engineHealth = {
        ...engineHealth,
        shmAttached: false,
        lastError: withoutSecrets(msg).slice(0, 180),
      };
      await stopNativeEngine();
      return { ok: false, pid: null, error: engineHealth.lastError ?? msg };
    }
  };

  const readConfigReflex = () => {
    const cfg = deps.config.value.realtimeReflex;
    return {
      waylandTakeoverTier: sanitizeWaylandTier(cfg?.waylandTakeoverTier),
      hudOverlayEnabled: cfg?.hudOverlayEnabled !== false,
      s0ReflexEnabled: cfg?.s0ReflexEnabled !== false,
      s1ActionDslEnabled: cfg?.s1ActionDslEnabled !== false,
      nightWatchEnabled: cfg?.nightWatchEnabled !== false,
      tunableParams: ReflexTunableParamsSchema.parse({
        coinBias: cfg?.coinBias ?? 0.15,
        safetyMarginPx: cfg?.safetyMarginPx ?? 18,
        pauseOnPopup: cfg?.pauseOnPopup ?? true,
        leadTimeMs: cfg?.leadTimeMs ?? 16,
        dodgeThresholdTtcMs: cfg?.dodgeThresholdTtcMs ?? 240,
      }),
    };
  };

  const readLiveTrack1Substrate = () => {
    if (deps.readSubstrateState) return deps.readSubstrateState();
    const gw = deps.getGameWatch();
    if (!gw) return null;
    const guard = gw.antiCheatGuard();
    const plane = guard.shmemControlPlane();
    const activeGame = guard.activeGame();
    const flags = plane?.safetyFlags() ?? 0;
    const leaseState = plane?.leaseState() ?? ShmemLeaseState.NONE;
    const locked =
      guard.isVirtualHidLocked() ||
      (flags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0 ||
      leaseState === ShmemLeaseState.LOCKED_ANTICHEAT;
    const leaseActive =
      !locked &&
      (leaseState === ShmemLeaseState.ACTIVE_DESKTOP ||
        leaseState === ShmemLeaseState.ACTIVE_GAME_REFLEX);
    return {
      controlEpoch: plane ? Number(plane.controlEpoch()) : controlEpoch,
      antiCheatHidLocked: locked,
      antiCheatProcess: activeGame?.game ?? null,
      leaseActive,
      leaseTargetApp: leaseActive ? (activeGame?.game ?? null) : null,
      leaseTargetPid: plane && plane.leaseTargetPid() > 0 ? plane.leaseTargetPid() : null,
      captureFps: plane ? plane.activeCaptureFps() : 0,
    };
  };

  const getStatus = async (): Promise<RealtimeReflexStatusView> => {
    const vaultLocked = deps.isLocked();
    const cfg = readConfigReflex();
    nightWatch.setEnabled(cfg.nightWatchEnabled && !estopActive);
    const gov = deps.getResourceGovernor();
    const govReflex = gov?.getReflexResourceStatus();
    const substrate = readLiveTrack1Substrate();
    const nwSnap = nightWatch.snapshot();
    const resolvedBin = resolveBinary();
    const nativeReady = resolvedBin !== null;
    const livePlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane() ?? ownedShmPlane;

    const antiCheatHidLocked =
      simulatedAntiCheatLock ||
      substrate?.antiCheatHidLocked === true ||
      govReflex?.antiCheatHidLocked === true;
    if ((antiCheatHidLocked || estopActive || vaultLocked) && managedClient?.isRunning()) {
      await stopNativeEngine();
    }
    const rawAntiCheatProcess = simulatedAntiCheatLock
      ? "protected-anticheat-fixture"
      : (substrate?.antiCheatProcess ?? null);

    const leaseActive =
      !estopActive &&
      !antiCheatHidLocked &&
      (substrate?.leaseActive === true || simulatedLeaseApp !== null);
    const rawLeaseApp = substrate?.leaseTargetApp ?? simulatedLeaseApp;

    const hasMeasuredSamples = telemetry.sampleCount > 0;
    const effectiveS0Hz =
      estopActive || antiCheatHidLocked || !cfg.s0ReflexEnabled || !hasMeasuredSamples
        ? 0
        : telemetry.s0CadenceHz;
    const effectiveS1Hz =
      estopActive || antiCheatHidLocked || !cfg.s1ActionDslEnabled || !hasMeasuredSamples
        ? 0
        : telemetry.s1CadenceHz;
    const measuredCaptureFps =
      substrate && typeof substrate.captureFps === "number" && substrate.captureFps > 0
        ? substrate.captureFps
        : hasMeasuredSamples && effectiveS0Hz > 0
          ? effectiveS0Hz
          : null;
    const isRunning = managedClient?.isRunning() === true;

    return {
      vaultLocked,
      estopActive,
      estopReason: vaultLocked && estopReason ? "Emergency E-Stop active (details redacted while vault locked)." : estopReason,
      waylandTakeoverTier: cfg.waylandTakeoverTier,
      waylandTakeoverExpectedMs:
        cfg.waylandTakeoverTier === "evdev_opt_in"
          ? "< 2 ms (opt-in read-only evdev)"
          : "~6–15 ms (zero-privilege Wayland cursor-divergence + GlobalShortcuts)",
      hudOverlayEnabled: cfg.hudOverlayEnabled,
      s0ReflexEnabled: cfg.s0ReflexEnabled && !estopActive,
      s1ActionDslEnabled: cfg.s1ActionDslEnabled && !estopActive,
      nightWatchEnabled: cfg.nightWatchEnabled && !estopActive,
      antiCheatHidLocked,
      antiCheatLockedProcess: vaultLocked ? null : rawAntiCheatProcess,
      reflexVramMb: antiCheatHidLocked || estopActive
        ? 0
        : Math.round((govReflex?.vramBytes ?? 0) / MIB),
      reflexMaxVramMb: Math.round(REFLEX_MAX_EXTRA_VRAM_BYTES / MIB),
      brainPrefillDeferred: govReflex?.brainPrefillDeferred === true,
      nativeEngineReady: nativeReady,
      nativeEngine: {
        binaryFound: nativeReady,
        binaryName: vaultLocked || !resolvedBin ? null : basename(resolvedBin),
        running: isRunning,
        pid: vaultLocked || !isRunning ? null : (managedClient?.pid() ?? null),
        ortLoaded: engineHealth.ortLoaded,
        ortVersion: engineHealth.ortVersion,
        cudaGraphSupported: engineHealth.cudaGraphSupported,
        shmAttached: isRunning && engineHealth.shmAttached,
        shmBacking: livePlane?.isOsShmBacked() ? "os_shm_file" : "in_process_sab",
        lastError: vaultLocked ? null : engineHealth.lastError,
      },
      activeGraphId: vaultLocked ? null : activeGraphId,
      intentLease: {
        active: leaseActive,
        targetApp: vaultLocked ? null : rawLeaseApp,
        targetPid: vaultLocked ? null : (substrate?.leaseTargetPid ?? null),
        controlEpoch: substrate?.controlEpoch ?? controlEpoch,
        captureFps: leaseActive ? (measuredCaptureFps ?? 0) : 0,
        source: leaseActive ? "explicit_owner_intent" : "none",
      },
      telemetry: {
        ...telemetry,
        activeTier: estopActive || antiCheatHidLocked ? "idle" : telemetry.activeTier,
        s0CadenceHz: effectiveS0Hz,
        s1CadenceHz: effectiveS1Hz,
        nightWatchInterrupts: nwSnap.interruptCount,
        nightWatchVoids: nwSnap.voidCount,
        nightWatchWakes: nwSnap.wakeCount,
        configuredTargets: {
          s0CadenceHz: cfg.s0ReflexEnabled && !estopActive && !antiCheatHidLocked ? 60 : 0,
          s1CadenceHz: cfg.s1ActionDslEnabled && !estopActive && !antiCheatHidLocked ? 15 : 0,
          captureFps: cfg.s0ReflexEnabled && !estopActive && !antiCheatHidLocked ? 60 : 0,
        },
        measuredPerformance: {
          hasSamples: hasMeasuredSamples,
          sampleCount: telemetry.sampleCount,
          s0CadenceHz: hasMeasuredSamples ? effectiveS0Hz : null,
          s1CadenceHz: hasMeasuredSamples && effectiveS1Hz > 0 ? effectiveS1Hz : null,
          captureFps: leaseActive ? measuredCaptureFps : null,
          p2aP50Ms: hasMeasuredSamples ? telemetry.p2aP50Ms : null,
          p2aP95Ms: hasMeasuredSamples ? telemetry.p2aP95Ms : null,
          p2aP99Ms: hasMeasuredSamples ? telemetry.p2aP99Ms : null,
          lastMeasuredAtMs,
        },
      },
      tunableParams: cfg.tunableParams,
    };
  };

  const getHudPayload = async (): Promise<ReflexHudOverlayPayload> => {
    const st = await getStatus();
    return {
      visible: st.hudOverlayEnabled,
      estopActive: st.estopActive,
      antiCheatHidLocked: st.antiCheatHidLocked,
      intentLeaseActive: st.intentLease.active,
      intentTargetApp: st.intentLease.targetApp,
      s0CadenceHz: st.telemetry.s0CadenceHz,
      s1CadenceHz: st.telemetry.s1CadenceHz,
      p2aP50Ms: st.telemetry.p2aP50Ms,
      p2aP95Ms: st.telemetry.p2aP95Ms,
      p2aP99Ms: st.telemetry.p2aP99Ms,
      waylandTakeoverTier: st.waylandTakeoverTier,
    };
  };

  const emitHudUpdate = async (): Promise<void> => {
    if (!deps.onHudPayloadChanged) return;
    deps.onHudPayloadChanged(await getHudPayload());
  };

  const configure = async (
    req: RealtimeReflexConfigureRequest,
  ): Promise<RealtimeReflexActionResult> => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: "Refused configuring Real-Time Reflex settings while encrypted vault is locked.",
        status: await getStatus(),
      };
    }

    const current = readConfigReflex();
    const nextPatch: Record<string, unknown> = {
      ...deps.config.value.realtimeReflex,
    };

    if (req.waylandTakeoverTier !== undefined) {
      nextPatch["waylandTakeoverTier"] = sanitizeWaylandTier(req.waylandTakeoverTier);
    }
    if (typeof req.hudOverlayEnabled === "boolean") {
      nextPatch["hudOverlayEnabled"] = req.hudOverlayEnabled;
    }
    if (typeof req.s0ReflexEnabled === "boolean") {
      nextPatch["s0ReflexEnabled"] = req.s0ReflexEnabled;
    }
    if (typeof req.s1ActionDslEnabled === "boolean") {
      nextPatch["s1ActionDslEnabled"] = req.s1ActionDslEnabled;
    }
    if (typeof req.nightWatchEnabled === "boolean") {
      nextPatch["nightWatchEnabled"] = req.nightWatchEnabled;
      nightWatch.setEnabled(req.nightWatchEnabled && !estopActive);
    }
    if (typeof req.simulateAntiCheatLock === "boolean") {
      simulatedAntiCheatLock = req.simulateAntiCheatLock;
      const gov = deps.getResourceGovernor();
      const liveSubstrateLocked = readLiveTrack1Substrate()?.antiCheatHidLocked === true;
      const livePlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane() ?? ownedShmPlane;
      if (simulatedAntiCheatLock) {
        controlEpoch += 1;
        simulatedLeaseApp = null;
        if (managedClient?.isRunning()) {
          await managedClient.estop("anticheat_hid_locked").catch(() => undefined);
        }
        if (livePlane) {
          controlEpoch = Number(livePlane.triggerAntiCheatLock().epoch);
        }
        await stopNativeEngine();
        await gov?.evictReflexForAntiCheatLock("ANTICHEAT_HID_LOCKED");
      } else if (!liveSubstrateLocked && !estopActive) {
        if (livePlane && (livePlane.safetyFlags() & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0) {
          controlEpoch = Number(livePlane.releaseAntiCheatLock());
        }
        gov?.clearAntiCheatLock();
      }
    }
    if (req.simulateIntentLeaseApp !== undefined) {
      const liveSubstrateLocked = readLiveTrack1Substrate()?.antiCheatHidLocked === true;
      const cleanedApp =
        req.simulateIntentLeaseApp === null
          ? ""
          : withoutUnseen(withoutSecrets(String(req.simulateIntentLeaseApp)).normalize("NFKC"))
              .trim()
              .slice(0, 64);
      const isProtectedAntiCheat =
        cleanedApp.length > 0 && classifyProtectedGame(cleanedApp).protected;
      if (!cleanedApp || simulatedAntiCheatLock || liveSubstrateLocked || estopActive || isProtectedAntiCheat) {
        simulatedLeaseApp = null;
        const livePlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane() ?? ownedShmPlane;
        if (livePlane && !simulatedAntiCheatLock && !liveSubstrateLocked && !estopActive) {
          controlEpoch = Number(livePlane.setLeaseState(ShmemLeaseState.NONE, 0, 0).epoch);
        }
        await stopNativeEngine();
      } else {
        simulatedLeaseApp = cleanedApp;
      }
    }

    await deps.config.update({
      realtimeReflex: {
        ...deps.config.value.realtimeReflex,
        ...(nextPatch as Partial<typeof deps.config.value.realtimeReflex>),
      },
    });

    const updatedCfg = readConfigReflex();
    if (!updatedCfg.s0ReflexEnabled) {
      await stopNativeEngine();
    } else if (
      req.simulateIntentLeaseApp !== undefined &&
      simulatedLeaseApp !== null &&
      !estopActive &&
      !simulatedAntiCheatLock &&
      readLiveTrack1Substrate()?.antiCheatHidLocked !== true
    ) {
      const plane = resolveLiveControlPlane();
      const leaseRes = plane.setLeaseState(ShmemLeaseState.ACTIVE_GAME_REFLEX, process.pid, 60);
      controlEpoch = Number(leaseRes.epoch);
      if (resolveBinary() !== null) {
        await startNativeEngine();
      }
    }

    await emitHudUpdate();
    const status = await getStatus();
    return {
      ok: true,
      code: "CONFIGURED",
      message: `Real-Time Reflex updated (Wayland takeover: ${status.waylandTakeoverTier}, HUD: ${status.hudOverlayEnabled ? "on" : "off"}, coinBias: ${current.tunableParams.coinBias.toFixed(2)}).`,
      status,
    };
  };

  const updateParams = async (
    req: RealtimeReflexUpdateParamsRequest,
  ): Promise<RealtimeReflexActionResult> => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: "Refused updating Reflex TunableParams while encrypted vault is locked.",
        status: await getStatus(),
      };
    }

    let next: ReflexTunableParams = readConfigReflex().tunableParams;
    let detail = "TunableParams updated atomically without pausing System-0.";

    if (typeof req.voiceDirective === "string" && req.voiceDirective.trim().length > 0) {
      const compiled = compileVoiceParamPatch(req.voiceDirective, next);
      next = compiled.next;
      detail = compiled.reason;
    }

    next = ReflexTunableParamsSchema.parse({
      coinBias: clampFinite(req.coinBias, 0, 1, next.coinBias),
      safetyMarginPx: clampFinite(req.safetyMarginPx, 4, 160, next.safetyMarginPx),
      pauseOnPopup: typeof req.pauseOnPopup === "boolean" ? req.pauseOnPopup : next.pauseOnPopup,
      leadTimeMs: clampFinite(req.leadTimeMs, 0, 80, next.leadTimeMs),
      dodgeThresholdTtcMs: clampFinite(
        req.dodgeThresholdTtcMs,
        30,
        500,
        next.dodgeThresholdTtcMs,
      ),
    });

    await deps.config.update({
      realtimeReflex: {
        ...deps.config.value.realtimeReflex,
        coinBias: next.coinBias,
        safetyMarginPx: next.safetyMarginPx,
        pauseOnPopup: next.pauseOnPopup,
        leadTimeMs: next.leadTimeMs,
        dodgeThresholdTtcMs: next.dodgeThresholdTtcMs,
      },
    });

    if (managedClient?.isRunning()) {
      await managedClient.updateParams(next).catch(() => undefined);
    }

    await emitHudUpdate();
    return {
      ok: true,
      code: "PARAMS_UPDATED",
      message: detail,
      status: await getStatus(),
    };
  };

  /**
   * Fail-safe Emergency Reflex E-Stop:
   * ALWAYS succeeds even when the encrypted vault is locked! Immediately increments `controlEpoch`,
   * clears any active `ExplicitUserIntentLease`, evicts S0/S1 GPU reflex slots to `0 MiB`, and
   * notifies the native SHM/reflex engine.
   */
  const triggerEstop = async (
    reason = "owner_emergency_reflex_estop",
  ): Promise<RealtimeReflexActionResult> => {
    estopActive = true;
    controlEpoch += 1;
    simulatedLeaseApp = null;
    const safeReason = withoutSecrets(String(reason)).trim().slice(0, 120) || "owner_emergency_reflex_estop";
    estopReason = safeReason;
    // Propagate atomic TAKEOVER_ABORT into the running Rust astra-reflex engine & live OS SHM plane,
    // then tear down the reflex child process cleanly (0 orphans).
    if (managedClient?.isRunning()) {
      await managedClient.estop("takeover_abort").catch(() => undefined);
    }
    const livePlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane() ?? ownedShmPlane;
    if (livePlane) {
      const tier =
        readConfigReflex().waylandTakeoverTier === "evdev_opt_in"
          ? ShmemTakeoverTier.LINUX_EVDEV_FASTPATH
          : ShmemTakeoverTier.WAYLAND_CURSOR_DIVERGENCE;
      const receipt = livePlane.triggerPhysicalTakeover(tier);
      controlEpoch = Number(receipt.epoch);
    }
    await stopNativeEngine();
    // Evict GPU reflex slots to 0 MiB WITHOUT falsely latching antiCheatHidLocked!
    await deps.getResourceGovernor()?.evictReflexSlots("EMERGENCY_REFLEX_ESTOP");
    try {
      await deps.onEstopTriggered?.(safeReason);
    } catch {
      // Fail-safe latch stays engaged regardless of downstream callback errors.
    }
    await emitHudUpdate();
    return {
      ok: true,
      code: "REFLEX_ESTOP_ENGAGED",
      message: `Emergency Reflex E-Stop engaged (epoch ${controlEpoch}); all S0/S1 reflex outputs halted and GPU slots evicted to 0 MiB.`,
      status: await getStatus(),
    };
  };

  const clearEstop = async (): Promise<RealtimeReflexActionResult> => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: "Unlock the encrypted vault before clearing Emergency Reflex E-Stop.",
        status: await getStatus(),
      };
    }
    estopActive = false;
    estopReason = null;
    const liveSubstrateLocked = readLiveTrack1Substrate()?.antiCheatHidLocked === true;
    if (!simulatedAntiCheatLock && !liveSubstrateLocked) {
      const livePlane = deps.getGameWatch()?.antiCheatGuard().shmemControlPlane() ?? ownedShmPlane;
      livePlane?.clearSafetyFlag(ShmemSafetyFlags.TAKEOVER_ABORT);
    }
    await emitHudUpdate();
    return {
      ok: true,
      code: "REFLEX_ESTOP_CLEARED",
      message: "Emergency Reflex E-Stop cleared; System-0/1 reflex lane armed.",
      status: await getStatus(),
    };
  };

  const recordTelemetrySample: RealtimeReflexController["recordTelemetrySample"] = (sample) => {
    if (sample.activeGraphId !== undefined) activeGraphId = sample.activeGraphId;
    telemetry = {
      ...telemetry,
      ...(sample.activeTier !== undefined ? { activeTier: sample.activeTier } : {}),
      ...(typeof sample.s0CadenceHz === "number" && Number.isFinite(sample.s0CadenceHz)
        ? { s0CadenceHz: Math.max(0, Math.round(sample.s0CadenceHz)) }
        : {}),
      ...(typeof sample.s1CadenceHz === "number" && Number.isFinite(sample.s1CadenceHz)
        ? { s1CadenceHz: Math.max(0, Math.round(sample.s1CadenceHz)) }
        : {}),
      ...(typeof sample.p2aP50Ms === "number" && Number.isFinite(sample.p2aP50Ms)
        ? { p2aP50Ms: Number(Math.max(0, sample.p2aP50Ms).toFixed(2)) }
        : {}),
      ...(typeof sample.p2aP95Ms === "number" && Number.isFinite(sample.p2aP95Ms)
        ? { p2aP95Ms: Number(Math.max(0, sample.p2aP95Ms).toFixed(2)) }
        : {}),
      ...(typeof sample.p2aP99Ms === "number" && Number.isFinite(sample.p2aP99Ms)
        ? { p2aP99Ms: Number(Math.max(0, sample.p2aP99Ms).toFixed(2)) }
        : {}),
      ...(typeof sample.sampleCount === "number" && Number.isFinite(sample.sampleCount)
        ? { sampleCount: Math.max(0, Math.trunc(sample.sampleCount)) }
        : {}),
    };
    void emitHudUpdate();
  };

  const tickTierA = async (
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const started = await startNativeEngine();
    if (!started.ok || !managedClient) {
      return {
        ok: false,
        error: started.error ?? "Native astra-reflex engine is unavailable.",
      };
    }
    const resp = await managedClient.tickTierA(params);
    const result = (resp["result"] ?? {}) as Record<string, unknown>;
    const latency = typeof result["latency_ms"] === "number" ? result["latency_ms"] : null;
    if (latency !== null && Number.isFinite(latency)) {
      const nowMs = Date.now();
      lastMeasuredAtMs = nowMs;
      recentP2aSamplesMs.push(latency);
      if (recentP2aSamplesMs.length > 256) recentP2aSamplesMs.shift();
      recentTickTimestampsMs.push(nowMs);
      if (recentTickTimestampsMs.length > 64) recentTickTimestampsMs.shift();
      let measuredHz = 1;
      if (recentTickTimestampsMs.length >= 2) {
        const firstTs = recentTickTimestampsMs[0] ?? nowMs;
        const spanMs = Math.max(1, nowMs - firstTs);
        measuredHz = Math.min(240, Math.max(1, Math.round(((recentTickTimestampsMs.length - 1) * 1000) / spanMs)));
      }
      const sorted = [...recentP2aSamplesMs].sort((a, b) => a - b);
      const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p))] ?? 0;
      recordTelemetrySample({
        activeTier: "tier_a_graph",
        s0CadenceHz: measuredHz,
        p2aP50Ms: pick(0.5),
        p2aP95Ms: pick(0.95),
        p2aP99Ms: pick(0.99),
        sampleCount: recentP2aSamplesMs.length,
      });
    }
    return resp;
  };

  let prevFrameMeanLuma: number | null = null;

  const feedObservedFrame = async (
    frame: ObservedReflexFrame,
  ): Promise<FeedObservedFrameResult> => {
    if (deps.isLocked()) {
      return { dispatched: false, reason: "vault_locked", sampleCount: recentP2aSamplesMs.length };
    }
    if (deps.config.value.handsOff === true) {
      return { dispatched: false, reason: "hands_off", sampleCount: recentP2aSamplesMs.length };
    }
    const cfg = readConfigReflex();
    if (!cfg.s0ReflexEnabled || estopActive) {
      return {
        dispatched: false,
        reason: estopActive ? "estop_active" : "s0_reflex_disabled",
        sampleCount: recentP2aSamplesMs.length,
      };
    }
    const substrate = readLiveTrack1Substrate();
    if (
      simulatedAntiCheatLock ||
      substrate?.antiCheatHidLocked === true ||
      (frame.app && classifyProtectedGame(frame.app).protected)
    ) {
      return {
        dispatched: false,
        reason: "anticheat_hid_locked",
        sampleCount: recentP2aSamplesMs.length,
      };
    }
    if (frame.width <= 0 || frame.height <= 0 || frame.luma.length < frame.width * frame.height) {
      return { dispatched: false, reason: "invalid_frame", sampleCount: recentP2aSamplesMs.length };
    }

    // Downsample live captured luma into a bounded 3-bpp pixel buffer for native Rust `tick_raw_frame`.
    const maxW = 32;
    const maxH = 24;
    const outW = Math.min(frame.width, maxW);
    const outH = Math.min(frame.height, maxH);
    const pixels: number[] = new Array(outW * outH * 3);
    let sumLuma = 0;
    let p = 0;
    for (let y = 0; y < outH; y += 1) {
      const sy = Math.min(frame.height - 1, Math.floor((y * frame.height) / outH));
      for (let x = 0; x < outW; x += 1) {
        const sx = Math.min(frame.width - 1, Math.floor((x * frame.width) / outW));
        const lum = frame.luma[sy * frame.width + sx] ?? 0;
        sumLuma += lum;
        pixels[p] = lum;
        pixels[p + 1] = lum;
        pixels[p + 2] = lum;
        p += 3;
      }
    }
    const meanLuma = outW * outH > 0 ? sumLuma / (outW * outH) : 0;
    const motionDelta = prevFrameMeanLuma === null ? 0 : Math.abs(meanLuma - prevFrameMeanLuma);
    prevFrameMeanLuma = meanLuma;

    if (cfg.nightWatchEnabled && !estopActive) {
      nightWatch.setEnabled(true);
      const nw = nightWatch.evaluateFrame({
        frameSeq: recentP2aSamplesMs.length + 1,
        timestampMs: Math.max(0, Math.trunc(frame.atMs)),
        roiHash: frame.roiHash ?? `${outW}x${outH}:${Math.round(meanLuma)}:${Math.round(motionDelta)}`,
        ...(frame.expectedRoiHash !== undefined ? { expectedRoiHash: frame.expectedRoiHash } : {}),
        meanLumaDelta: motionDelta / 255,
        modalAlertScore: frame.modalAlertScore ?? 0,
        targetMovedPx: frame.targetMovedPx ?? 0,
        uiSettledMs: frame.uiSettledMs ?? 0,
        activeBrainReasoning: frame.activeBrainReasoning ?? false,
        pendingHidAction: frame.pendingHidAction ?? false,
        waitingForUiSettle: frame.waitingForUiSettle ?? false,
      });
      const nwSnap = nightWatch.snapshot();
      telemetry = {
        ...telemetry,
        nightWatchInterrupts: nwSnap.interruptCount,
        nightWatchVoids: nwSnap.voidCount,
        nightWatchWakes: nwSnap.wakeCount,
      };
      if (nw.decision === "Interrupt" || nw.decision === "Void") {
        void emitHudUpdate();
        return {
          dispatched: false,
          reason: nw.decision === "Interrupt" ? "night_watch_interrupt" : "night_watch_void",
          sampleCount: recentP2aSamplesMs.length,
        };
      }
    } else {
      nightWatch.setEnabled(false);
    }

    const resp = await tickTierA({
      pixels,
      width: outW,
      height: outH,
      bpp: 3,
      flow_vy: Number(motionDelta.toFixed(2)),
      ttc_ms: 10_000,
      modal_alert: false,
      now_ms: Math.max(0, Math.trunc(frame.atMs)),
    });
    if (resp["ok"] === false) {
      return {
        dispatched: false,
        reason: typeof resp["error"] === "string" ? resp["error"] : "tick_failed",
        sampleCount: recentP2aSamplesMs.length,
      };
    }
    const result = (resp["result"] ?? {}) as Record<string, unknown>;
    const latencyMs = typeof result["latency_ms"] === "number" ? result["latency_ms"] : undefined;
    return {
      dispatched: true,
      sampleCount: recentP2aSamplesMs.length,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    };
  };

  const handleAntiCheatLockChanged = async (locked: boolean): Promise<void> => {
    if (locked) {
      simulatedLeaseApp = null;
      if (managedClient?.isRunning()) {
        await managedClient.estop("anticheat_hid_locked").catch(() => undefined);
      }
      await stopNativeEngine();
      await deps.getResourceGovernor()?.evictReflexForAntiCheatLock("ANTICHEAT_HID_LOCKED");
    }
    await emitHudUpdate();
  };

  const releaseLockedCaches = (): void => {
    simulatedLeaseApp = null;
    activeGraphId = null;
    void stopNativeEngine().catch(() => undefined);
    void deps.getResourceGovernor()?.evictReflexSlots("vault-locked").catch(() => undefined);
  };

  const dispose = async (): Promise<void> => {
    simulatedLeaseApp = null;
    activeGraphId = null;
    await stopNativeEngine();
    deps.getGameWatch()?.antiCheatGuard().shmemControlPlane()?.closeOsShmemFile();
    ownedShmPlane?.closeOsShmemFile();
    ownedShmPlane = null;
    await deps.getResourceGovernor()?.evictReflexSlots("daemon-stop").catch(() => undefined);
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "realtimeReflex.status": async () => getStatus(),
    "realtimeReflex.configure": async (params) =>
      configure(params as unknown as RealtimeReflexConfigureRequest),
    "realtimeReflex.updateParams": async (params) =>
      updateParams(params as unknown as RealtimeReflexUpdateParamsRequest),
    "realtimeReflex.estop": async (params) => {
      const reason =
        typeof params["reason"] === "string" ? params["reason"] : "owner_emergency_reflex_estop";
      return triggerEstop(reason);
    },
    "realtimeReflex.clearEstop": async () => clearEstop(),
    "realtimeReflex.ensureEngine": async () => startNativeEngine(),
    "realtimeReflex.tickTierA": async (params) => tickTierA(params),
    "realtimeReflex.feedFrame": async (params) =>
      feedObservedFrame(params as unknown as ObservedReflexFrame),
  });

  return {
    getStatus,
    configure,
    updateParams,
    triggerEstop,
    clearEstop,
    ensureNativeEngineRunning: startNativeEngine,
    tickTierA,
    feedObservedFrame,
    handleAntiCheatLockChanged,
    getShmemControlPlane: resolveLiveControlPlane,
    recordTelemetrySample,
    getHudPayload,
    releaseLockedCaches,
    dispose,
    buildRpcHandlers,
  };
}
