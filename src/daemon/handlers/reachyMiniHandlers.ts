import { AgentSpecMonitor } from "../../core/agentSpecMonitor.ts";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  persistPrivacyChoicesPatch,
  readPersistedPrivacyChoices,
} from "../../core/privacyLifecycle.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { HomeClusterMtlsCredentials } from "../../core/homeClusterFabric.ts";
import {
  REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
  REACHY_HARD_MAX_JOINT_VEL_DEG_S,
  REACHY_HARD_MAX_LINEAR_VEL_MM_S,
  REACHY_MAX_TORQUE_RATIO,
  REACHY_MINI_ADAPTER_LICENSE,
  REACHY_NEUTRAL_POSE,
  REACHY_PROTOCOL_VERSION,
  ReachyMiniCompanionAdapter,
  normalizeReachyLimits,
  type PartialReachyMiniPose,
  type ReachyActuationProvenance,
  type ReachyCompanionCue,
  type ReachyPrivacyFlags,
  type ReachyStatusSnapshot,
  type ReachyTransportConfig,
} from "../../core/reachyMiniAdapter.ts";
import {
  ReachyMiniSimulator,
  type ReachySimulatorTelemetry,
} from "../../core/reachyMiniSimulator.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import { ShadowIfcTracker } from "../../core/shadowIfc.ts";
import {
  normalizeHardwareMuteState,
  type WyomingMultiRoomRouter,
} from "../../core/wyomingMultiRoom.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v5.4 Track 2 Daemon RPC Controller (`src/daemon/handlers/reachyMiniHandlers.ts`).
 *
 * Keeps `src/daemon/runtime.ts` slim and cycle-free while exposing live runtime control for
 * Reachy Mini 9-DoF local physical companion actuation, 4-mic DoA tracking, hardware E-stop,
 * watchdog heartbeats, privacy/game sleep pose transitions, and RAM-only camera capture.
 *
 * Strictly dormant on cold boot: instantiates zero transports, zero USB probes, zero network
 * sockets, and zero background timers until `reachy.connect` is explicitly invoked.
 */

export interface ReachyMiniHandlerDeps {
  readonly config: ConfigStore;
  readonly getBrain: () => Brain | null;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getGameWatch: () => GameWatch | null;
  readonly getWyomingRouter: () => WyomingMultiRoomRouter | null;
  readonly isScreenLocked: () => boolean;
}

export interface ReachyMiniController {
  getAdapter(): ReachyMiniCompanionAdapter;
  getSimulator(): ReachyMiniSimulator | null;
  isActive(): boolean;
  syncRuntimeHooks(): void;
  hydratePrivacyChoices(): void;
  onPrivacyStateChange(patch: Partial<ReachyPrivacyFlags>): Promise<void>;
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseProvenance(raw: unknown): ReachyActuationProvenance | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { source: "untrusted_external" };
  }
  return raw as ReachyActuationProvenance;
}

function strictNumberOrNaN(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

export function createReachyMiniHandlers(deps: ReachyMiniHandlerDeps): ReachyMiniController {
  let adapter: ReachyMiniCompanionAdapter | null = null;
  let simulator: ReachyMiniSimulator | null = null;
  let fallbackShadowIfc: ShadowIfcTracker | null = null;
  let fallbackAgentSpec: AgentSpecMonitor | null = null;

  const isGameModeActive = (): boolean => {
    const gameActive = (deps.getGameWatch()?.current()?.game ?? null) !== null;
    const sentinelGame = deps.getResourceGovernor()?.tier1Sentinel.snapshot().gameModeActive === true;
    return gameActive || sentinelGame;
  };

  let persistedPrivacyShutter =
    readPersistedPrivacyChoices(deps.config).reachyPrivacyShutter === true;

  const getAdapter = (): ReachyMiniCompanionAdapter => {
    if (!adapter) {
      adapter = new ReachyMiniCompanionAdapter({
        getSentinelPlane: () => deps.getResourceGovernor()?.tier1Sentinel ?? null,
        getShadowIfc: () => deps.getBrain()?.getShadowIfcTracker() ?? null,
        getAgentSpecMonitor: () => deps.getBrain()?.getAgentSpecMonitor() ?? null,
        getWyomingRouter: () => deps.getWyomingRouter(),
        shadowIfc: (fallbackShadowIfc ??= new ShadowIfcTracker({ mode: "enforced" })),
        agentSpecMonitor: (fallbackAgentSpec ??= new AgentSpecMonitor()),
        isHandsOff: () => deps.config.value.handsOff === true,
        isGameModeActive,
        isScreenLocked: () => deps.isScreenLocked(),
      });
      if (persistedPrivacyShutter) {
        void adapter.syncPrivacyState({ privacyShutter: true }).catch(() => undefined);
      }
    }
    adapter.syncRuntimeHooks();
    return adapter;
  };

  const getDormantStatus = (): ReachyStatusSnapshot => {
    const privacyFlags: ReachyPrivacyFlags = {
      gameModeActive: isGameModeActive(),
      handsOff: deps.config.value.handsOff === true,
      privacyShutter: persistedPrivacyShutter,
      screenLocked: deps.isScreenLocked(),
    };
    const anyPrivacy =
      privacyFlags.gameModeActive ||
      privacyFlags.handsOff ||
      privacyFlags.privacyShutter ||
      privacyFlags.screenLocked;
    return {
      license: REACHY_MINI_ADAPTER_LICENSE,
      protocolVersion: REACHY_PROTOCOL_VERSION,
      configured: false,
      connected: false,
      transport: null,
      endpoint: null,
      actuationDisabled: false,
      estopLatched: false,
      estopPinAsserted: false,
      heartbeatFaultLatched: false,
      lastHeartbeatMs: null,
      maxHeartbeatGapMs: REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
      sleepPoseActive: false,
      sleepLocked: anyPrivacy,
      privacyFlags,
      cameraEnabled: false,
      activeRamCameraFrames: 0,
      totalCameraFramesCaptured: 0,
      totalCameraBytesZeroized: 0,
      limits: normalizeReachyLimits(),
      currentPose: { ...REACHY_NEUTRAL_POSE },
      motorFramesSent: 0,
      taintedBlocksCount: 0,
      estopCount: 0,
      lastEstopMs: null,
      watchdogFaultCount: 0,
    };
  };

  const isActive = (): boolean => adapter !== null && adapter.getStatus().connected;

  const syncRuntimeHooks = (): void => {
    adapter?.syncRuntimeHooks();
  };

  const hydratePrivacyChoices = (): void => {
    persistedPrivacyShutter =
      readPersistedPrivacyChoices(deps.config).reachyPrivacyShutter === true;
    if (adapter && persistedPrivacyShutter) {
      void adapter.syncPrivacyState({ privacyShutter: true }).catch(() => undefined);
    }
  };

  const onPrivacyStateChange = async (patch: Partial<ReachyPrivacyFlags>): Promise<void> => {
    if (typeof patch.privacyShutter === "boolean") {
      persistedPrivacyShutter = patch.privacyShutter;
      await persistPrivacyChoicesPatch(deps.config, {
        reachyPrivacyShutter: patch.privacyShutter,
      }).catch(() => undefined);
    }
    if (!adapter) return;
    await adapter.syncPrivacyState({
      ...patch,
      privacyShutter: persistedPrivacyShutter,
    });
  };

  const dispose = async (): Promise<void> => {
    if (adapter) {
      await adapter.disconnect();
      adapter = null;
    }
    if (simulator) {
      simulator.dispose();
      simulator = null;
    }
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "reachy.status": () => (adapter ? adapter.getStatus() : getDormantStatus()),

    "reachy.connect": async (params) => {
      const transportKind = typeof params["transport"] === "string" ? params["transport"] : "";
      const ctrl = getAdapter();
      const preStatus = ctrl.getStatus();
      // Never replace simulator or reconnect while a hardware E-stop or watchdog latch is active!
      if (preStatus.estopLatched || preStatus.estopPinAsserted) {
        return {
          ok: false,
          code: "REACHY_ESTOP_LATCHED",
          reason:
            "reachy.connect refused while hardware E-stop latch is active: reset safety latch explicitly first.",
          status: preStatus,
        };
      }
      if (preStatus.heartbeatFaultLatched) {
        return {
          ok: false,
          code: "REACHY_WATCHDOG_TIMEOUT",
          reason:
            "reachy.connect refused while watchdog fault latch is active: restore heartbeat and reset safety latch explicitly first.",
          status: preStatus,
        };
      }

      let config: ReachyTransportConfig;
      let candidateSim: ReachyMiniSimulator | null = null;

      if (transportKind === "offline_sim") {
        candidateSim = new ReachyMiniSimulator({
          ...(typeof params["dtMs"] === "number" ? { dtMs: params["dtMs"] } : {}),
          limits: {
            maxTorqueRatio: REACHY_MAX_TORQUE_RATIO,
            maxJointVelDegPerSec: REACHY_HARD_MAX_JOINT_VEL_DEG_S,
            maxLinearVelMmPerSec: REACHY_HARD_MAX_LINEAR_VEL_MM_S,
          },
        });
        config = {
          transport: "offline_sim",
          simulator: candidateSim,
        };
      } else if (transportKind === "usb_serial") {
        config = {
          transport: "usb_serial",
          devicePath: typeof params["devicePath"] === "string" ? params["devicePath"] : "",
          ...(typeof params["baudRate"] === "number" ? { baudRate: params["baudRate"] } : {}),
        };
      } else if (transportKind === "pinned_mtls_lan") {
        const creds = asRecord(params["credentials"]);
        const mtlsCreds: HomeClusterMtlsCredentials = {
          clientCertPem: typeof creds["clientCertPem"] === "string" ? creds["clientCertPem"] : "",
          clientKeyPem: typeof creds["clientKeyPem"] === "string" ? creds["clientKeyPem"] : "",
          ...(typeof creds["caCertPem"] === "string" ? { caCertPem: creds["caCertPem"] } : {}),
        };
        config = {
          transport: "pinned_mtls_lan",
          host: typeof params["host"] === "string" ? params["host"] : "",
          port: typeof params["port"] === "number" ? params["port"] : 0,
          expectedServerCertSha256:
            typeof params["expectedServerCertSha256"] === "string"
              ? params["expectedServerCertSha256"]
              : "",
          credentials: mtlsCreds,
          ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
        };
      } else {
        return {
          ok: false,
          code: "REACHY_INVALID_TRANSPORT",
          reason: `Unsupported transport "${transportKind}". Expected "usb_serial", "offline_sim", or "pinned_mtls_lan".`,
        };
      }

      const res = await ctrl.connect(config);
      if (candidateSim) {
        if (res.ok) {
          simulator?.dispose();
          simulator = candidateSim;
        } else {
          candidateSim.dispose();
        }
      }
      return { ...res, status: ctrl.getStatus() };
    },

    "reachy.disconnect": async () => {
      if (adapter) {
        await adapter.disconnect();
      }
      if (simulator) {
        simulator.dispose();
        simulator = null;
      }
      return { ok: true, status: adapter ? adapter.getStatus() : getDormantStatus() };
    },

    "reachy.setPose": async (params) => {
      const ctrl = getAdapter();
      const rawPose = params["pose"];
      const prov = parseProvenance(params["provenance"]);
      return ctrl.setPose({
        pose: (rawPose && typeof rawPose === "object" && !Array.isArray(rawPose)
          ? rawPose
          : (rawPose as unknown)) as PartialReachyMiniPose,
        ...(typeof params["dtSec"] === "number" ? { dtSec: params["dtSec"] } : {}),
        ...(typeof params["torqueRatio"] === "number" ? { torqueRatio: params["torqueRatio"] } : {}),
        ...(typeof params["reason"] === "string" ? { reason: params["reason"] } : {}),
        ...(prov ? { provenance: prov } : {}),
      });
    },

    "reachy.setGaze": async (params) => {
      const ctrl = getAdapter();
      const prov = parseProvenance(params["provenance"]);
      return ctrl.setGazeTarget({
        azimuthDeg: strictNumberOrNaN(params["azimuthDeg"]),
        elevationDeg: strictNumberOrNaN(params["elevationDeg"]),
        ...(typeof params["distanceMm"] === "number" ? { distanceMm: params["distanceMm"] } : {}),
        ...(typeof params["dtSec"] === "number" ? { dtSec: params["dtSec"] } : {}),
        ...(typeof params["torqueRatio"] === "number" ? { torqueRatio: params["torqueRatio"] } : {}),
        ...(prov ? { provenance: prov } : {}),
      });
    },

    "reachy.doaTurn": async (params) => {
      const ctrl = getAdapter();
      const rawMute = params["hardwareMuteState"];
      const muteState = rawMute !== undefined ? normalizeHardwareMuteState(rawMute) ?? "unknown" : undefined;
      const prov = parseProvenance(params["provenance"]);
      return ctrl.handleDoaTurnToSpeaker({
        doaDegrees: strictNumberOrNaN(params["doaDegrees"]),
        confidence: strictNumberOrNaN(params["confidence"]),
        ...(typeof params["satelliteId"] === "string" ? { satelliteId: params["satelliteId"] } : {}),
        ...(params["hardwareMuted"] === true ? { hardwareMuted: true } : {}),
        ...(muteState ? { hardwareMuteState: muteState } : {}),
        ...(typeof params["dtSec"] === "number" ? { dtSec: params["dtSec"] } : {}),
        ...(typeof params["torqueRatio"] === "number" ? { torqueRatio: params["torqueRatio"] } : {}),
        ...(prov ? { provenance: prov } : {}),
      });
    },

    "reachy.expressCue": async (params) => {
      const ctrl = getAdapter();
      return ctrl.expressCue({
        cue: (typeof params["cue"] === "string" ? params["cue"] : "") as ReachyCompanionCue,
        ...(typeof params["intensity"] === "number" ? { intensity: params["intensity"] } : {}),
        ...(typeof params["requestedMirrorGain"] === "number"
          ? { requestedMirrorGain: params["requestedMirrorGain"] }
          : {}),
        ...(typeof params["associatedReplyText"] === "string"
          ? { associatedReplyText: params["associatedReplyText"] }
          : {}),
        ...(typeof params["dtSec"] === "number" ? { dtSec: params["dtSec"] } : {}),
        ...(typeof params["torqueRatio"] === "number" ? { torqueRatio: params["torqueRatio"] } : {}),
        ...(parseProvenance(params["provenance"])
          ? { provenance: parseProvenance(params["provenance"]) }
          : {}),
      });
    },

    "reachy.estop": (params) => {
      const ctrl = getAdapter();
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim().length > 0
          ? params["reason"].trim()
          : "rpc_hardware_estop";
      return ctrl.triggerHardwareEstop(reason);
    },

    "reachy.heartbeat": async (params) => {
      const ctrl = getAdapter();
      const action = typeof params["action"] === "string" ? params["action"] : "record";
      if (action === "poll") return ctrl.pollHeartbeat();
      if (action === "check") return ctrl.checkWatchdog();
      // Never trust caller-supplied timestamps over RPC (prevents future-timestamp watchdog bypass).
      return ctrl.recordHeartbeat({
        ...(params["estopPinAsserted"] === true ? { estopPinAsserted: true } : {}),
      });
    },

    "reachy.resetSafetyLatch": (params) => {
      const ctrl = getAdapter();
      return ctrl.resetSafetyLatch({
        physicalResetConfirmed: params["physicalResetConfirmed"] === true,
        captainResetConfirmed: params["captainResetConfirmed"] === true,
        ...(params["releaseEstopPin"] === true ? { releaseEstopPin: true } : {}),
        ...(params["restoreHeartbeatNow"] === true ? { restoreHeartbeatNow: true } : {}),
      });
    },

    "reachy.syncPrivacy": async (params) => {
      const ctrl = getAdapter();
      const patch: Partial<ReachyPrivacyFlags> = {
        ...(typeof params["gameModeActive"] === "boolean"
          ? { gameModeActive: params["gameModeActive"] }
          : {}),
        ...(typeof params["handsOff"] === "boolean" ? { handsOff: params["handsOff"] } : {}),
        ...(typeof params["privacyShutter"] === "boolean"
          ? { privacyShutter: params["privacyShutter"] }
          : {}),
        ...(typeof params["screenLocked"] === "boolean"
          ? { screenLocked: params["screenLocked"] }
          : {}),
      };
      if (typeof patch.privacyShutter === "boolean") {
        persistedPrivacyShutter = patch.privacyShutter;
        await persistPrivacyChoicesPatch(deps.config, {
          reachyPrivacyShutter: patch.privacyShutter,
        }).catch(() => undefined);
      }
      return ctrl.syncPrivacyState({
        ...patch,
        privacyShutter: persistedPrivacyShutter,
      });
    },

    "reachy.wake": async (params) => {
      const ctrl = getAdapter();
      return ctrl.wakeFromSleep({
        ...(typeof params["dtSec"] === "number" ? { dtSec: params["dtSec"] } : {}),
        ...(parseProvenance(params["provenance"])
          ? { provenance: parseProvenance(params["provenance"]) }
          : {}),
      });
    },

    "reachy.captureCameraFrame": async (params) => {
      const ctrl = getAdapter();
      const width = typeof params["width"] === "number" ? params["width"] : 160;
      const height = typeof params["height"] === "number" ? params["height"] : 120;
      const captured = await ctrl.captureCameraFrame({
        width,
        height,
        consumer: (frame) => {
          let nonZeroPixels = 0;
          for (let i = 0; i < frame.bytes.length; i += 1) {
            if (frame.bytes[i] !== 0) nonZeroPixels += 1;
          }
          return {
            frameId: frame.frameId,
            width: frame.width,
            height: frame.height,
            byteLength: frame.bytes.byteLength,
            nonZeroBytesObserved: nonZeroPixels,
          };
        },
      });
      return captured;
    },

    "reachy.simulatorTelemetry": (): ReachySimulatorTelemetry | null =>
      simulator ? simulator.getTelemetry() : null,

    "reachy.setLimits": (params) => {
      const ctrl = getAdapter();
      const updated = ctrl.setLimits({
        ...(typeof params["maxLinearVelMmPerSec"] === "number"
          ? { maxLinearVelMmPerSec: params["maxLinearVelMmPerSec"] }
          : {}),
        ...(typeof params["maxJointVelDegPerSec"] === "number"
          ? { maxJointVelDegPerSec: params["maxJointVelDegPerSec"] }
          : {}),
        ...(typeof params["maxTorqueRatio"] === "number"
          ? { maxTorqueRatio: params["maxTorqueRatio"] }
          : {}),
      });
      return { ok: true, limits: updated, status: ctrl.getStatus() };
    },
  });

  return {
    getAdapter,
    getSimulator: () => simulator,
    isActive,
    syncRuntimeHooks,
    hydratePrivacyChoices,
    onPrivacyStateChange,
    dispose,
    buildRpcHandlers,
  };
}
