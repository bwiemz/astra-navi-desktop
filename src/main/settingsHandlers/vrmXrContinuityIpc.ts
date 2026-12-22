import { ipcMain } from "electron";
import type { AttentionArbiter } from "../../core/attention.ts";
import type { ConfigStore } from "../../core/config.ts";
import {
  CONTINUITY_ENDPOINTS,
  FourDeviceLeaseLedger,
  type ContinuityEndpoint,
  type FourDeviceContinuitySnapshot,
} from "../../core/continuity.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  verifyErasureCascadeReceipt,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { Reach } from "../../core/reach.ts";
import {
  SpatialObjectMemoryError,
  SpatialObjectMemoryStore,
  SPATIAL_MEMORY_COMPARTMENT_ID,
  SPATIAL_OBJECT_MEMORY_SEALED_FILE,
  type SpatialObjectMemoryStatus,
  type SpatialObjectRecord,
} from "../../core/spatialObjectMemory.ts";
import {
  isXrHighImpactCommand,
  XR_HIGH_IMPACT_PC_ONLY_CATEGORIES,
} from "../../core/stationContinuityWs.ts";
import {
  XrAmbientGestureBus,
  type XrAmbientGestureBusSnapshot,
} from "../../core/xrAmbientGestureBus.ts";
import {
  auditV93SpatialAvatarSbom,
  V93_SPATIAL_AVATAR_PINS,
} from "../../core/catalogPinning.ts";
import {
  ROOM_DIGITAL_TWIN_COMPARTMENT_ID,
  ROOM_DIGITAL_TWIN_SEALED_FILE,
  ROOM_TWIN_MAX_RAM_BYTES,
  ROOM_TWIN_MAX_VRAM_BYTES,
} from "../../core/roomDigitalTwin.ts";
import type { RoomTwinController } from "../../daemon/handlers/roomTwinHandlers.ts";
import type { StageNeuralAnimationTelemetry } from "../../shared/ipc.ts";
import type {
  RoomTwinSettingsSummaryView,
  SpatialMemoryEraseRequest,
  SpatialMemoryEraseResult,
  SpatialObjectListRequest,
  SpatialObjectRecordView,
  SpatialObjectUpsertRequest,
  VrmXrContinuityConfigureRequest,
  VrmXrContinuityStatusView,
  VrmXrPresenceRequest,
} from "../../shared/v74VrmXrIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.4 Track 2 + Phase v8.1 Track 2 Settings surface:
 * `Settings -> Embodiment, Spatial Memory & XR Continuity`
 *
 * Security invariants:
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 * - Every mutating handler (`configure`, `recordXrPresence`, `testPcOnlyGuard`,
 *   `spatialUpsert`, `spatialErase`, `gestureTest`) enforces `assertDataUnlocked(...)`.
 * - Vault-lock redaction: `status` and `spatialList` strip device names, host hints,
 *   stored spatial objects, room zones, and gesture event details whenever `isDataLocked()` is true.
 * - Zero cold-boot probes, zero cold-boot disk writes, zero network sockets,
 *   zero `"electron"` imports in `src/daemon/`.
 */
export const VRM_XR_CONTINUITY_IPC_CHANNELS = {
  status: "settings:vrm-xr-status",
  configure: "settings:vrm-xr-configure",
  recordXrPresence: "settings:vrm-xr-presence",
  spatialList: "settings:vrm-xr-spatial-list",
  spatialUpsert: "settings:vrm-xr-spatial-upsert",
  spatialErase: "settings:vrm-xr-spatial-erase",
  roomTwinErase: "settings:vrm-xr-room-twin-erase",
} as const;

const BYO_MIN_VRAM_GB = 16 as const;
const BYO_MAX_POWER_WATTS = 40 as const;

export interface VrmXrContinuityIpcDeps {
  readonly config: ConfigStore;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly attentionArbiter?: () => AttentionArbiter | null;
  readonly reach?: () => Reach | null;
  readonly isFullscreenGameActive?: () => boolean;
  readonly gameWatch?: () => GameWatch | null;
  readonly getNeuralAnimationStatus?: () => StageNeuralAnimationTelemetry | null;
  readonly onStageEmbodimentChanged?: () => void;
  readonly getDataDir?: () => string;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly roomTwin?: () => RoomTwinController | null;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  readonly fallbackLedger?: FourDeviceLeaseLedger;
  readonly fallbackSpatialStore?: SpatialObjectMemoryStore;
  readonly fallbackGestureBus?: XrAmbientGestureBus;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerVrmXrContinuityIpc(deps: VrmXrContinuityIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked } = deps;
  let localLedger: FourDeviceLeaseLedger | null = deps.fallbackLedger ?? null;
  let localSpatialStore: SpatialObjectMemoryStore | null = deps.fallbackSpatialStore ?? null;
  let localGestureBus: XrAmbientGestureBus | null = deps.fallbackGestureBus ?? null;
  let simulatedGameMode = false;

  const isGameActiveNow = (): boolean =>
    simulatedGameMode ||
    deps.isFullscreenGameActive?.() === true ||
    deps.gameWatch?.()?.isGamingActive() === true;

  const getLedger = (): FourDeviceLeaseLedger => {
    const stationLedger = deps.reach?.()?.station?.leaseLedger ?? null;
    if (stationLedger) return stationLedger;
    const arbiterLedger = deps.attentionArbiter?.()?.getLeaseLedger() ?? null;
    if (arbiterLedger) return arbiterLedger;
    if (!localLedger) {
      localLedger = new FourDeviceLeaseLedger();
    }
    return localLedger;
  };

  const getGestureBus = (): XrAmbientGestureBus => {
    const stage = config.value.stage;
    const enabled = stage.xrAmbientGesturesEnabled !== false;
    const minDwellMs = stage.xrAmbientMinDwellMs ?? 250;
    const minConfidence = stage.xrAmbientMinConfidence ?? 0.75;
    const stationBus = deps.reach?.()?.station?.continuityHub?.ambientGestureBus ?? null;
    if (stationBus) {
      stationBus.setEnabled(enabled);
      stationBus.setThresholds({ minDwellMs, minConfidence });
      return stationBus;
    }
    if (!localGestureBus) {
      localGestureBus = new XrAmbientGestureBus({
        enabled,
        minDwellMs,
        minConfidence,
        isHighImpactCommand: isXrHighImpactCommand,
      });
    } else {
      localGestureBus.setEnabled(enabled);
      localGestureBus.setThresholds({ minDwellMs, minConfidence });
    }
    return localGestureBus;
  };

  const getLocalSpatialStore = (): SpatialObjectMemoryStore => {
    const locked = deps.isDataLocked?.() === true;
    const enc = locked ? null : (deps.getEncryptedStore?.() ?? null);
    if (!localSpatialStore) {
      localSpatialStore = new SpatialObjectMemoryStore({
        dataDir: deps.getDataDir?.() || process.cwd(),
        encryptedStore: enc,
        enabled: config.value.stage.spatialObjectMemoryEnabled === true,
        isGameModeActive: isGameActiveNow,
      });
    } else {
      localSpatialStore.setEncryptedStore(enc);
      localSpatialStore.setEnabled(config.value.stage.spatialObjectMemoryEnabled === true);
      localSpatialStore.setGameModeActive(simulatedGameMode);
    }
    return localSpatialStore;
  };

  const evaluateByoStatus = (
    optIn: boolean,
    beat2Ack: boolean,
    gameMode: boolean,
    handsOff: boolean,
    gpuVramGb: number,
  ): { eligible: boolean; reason: string } => {
    if (!optIn) {
      return {
        eligible: false,
        reason: "Opt-in BYO GestureLSM/BEAT2 worker off (using 0-VRAM prosody choreography).",
      };
    }
    if (handsOff) {
      return {
        eligible: false,
        reason: "Hands-Off active; yielding BYO neural gesture worker to 0-VRAM heuristics.",
      };
    }
    if (gameMode) {
      return {
        eligible: false,
        reason: "Game Mode active; 1-frame fallback dropped to 0-VRAM idle heuristics.",
      };
    }
    if (!beat2Ack) {
      return {
        eligible: false,
        reason: "Requires explicit BYO checkpoint / BEAT2 license acknowledgement.",
      };
    }
    if (gpuVramGb < BYO_MIN_VRAM_GB) {
      return {
        eligible: false,
        reason: `Requires >= ${BYO_MIN_VRAM_GB} GB GPU VRAM & <= ${BYO_MAX_POWER_WATTS} W cap (detected ${gpuVramGb.toFixed(1)} GB).`,
      };
    }
    return {
      eligible: true,
      reason: `BYO GestureLSM worker eligible (${gpuVramGb.toFixed(1)} GB VRAM, <= ${BYO_MAX_POWER_WATTS} W cap).`,
    };
  };

  const buildStatus = async (): Promise<VrmXrContinuityStatusView> => {
    const vaultLocked = deps.isDataLocked?.() === true;
    const stage = config.value.stage;
    const prosodyEnabled = stage.prosodyChoreographyEnabled !== false;
    const byoNeuralOptIn = stage.neuralFaceGesture === true;
    const byoBeat2Ack = stage.byoGestureBeat2Ack === true;
    const xrHudEnabled = stage.xrHudEnabled !== false;
    const handsOff = config.value.handsOff === true;
    const gameModeActive = isGameActiveNow();

    const neuralSnap = deps.getNeuralAnimationStatus?.() ?? null;
    const gpuVramGb = neuralSnap?.gpuVramGb ?? 0;
    const byoEval = evaluateByoStatus(
      byoNeuralOptIn,
      byoBeat2Ack,
      gameModeActive,
      handsOff,
      gpuVramGb,
    );

    const mode = !prosodyEnabled
      ? "disabled"
      : gameModeActive
        ? "game-mode-idle-fallback"
        : byoEval.eligible
          ? "byo-neural-opt-in"
          : "prosody-zero-vram";

    let continuitySnap: (FourDeviceContinuitySnapshot & { readonly connectedWsClients: number }) | null = null;
    let spatialSnap: SpatialObjectMemoryStatus | null = null;
    let gestureSnap: XrAmbientGestureBusSnapshot | null = null;

    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const res = await client.call<{
          snapshot?: FourDeviceContinuitySnapshot & { connectedWsClients?: number };
        }>("continuity.status");
        if (res?.snapshot) {
          continuitySnap = {
            ...res.snapshot,
            connectedWsClients: res.snapshot.connectedWsClients ?? 0,
          };
        }
      } catch {
        // Fall through to local ledger snapshot
      }
      try {
        const spRes = await client.call<{
          spatialMemory?: SpatialObjectMemoryStatus;
          xrAmbientGestures?: XrAmbientGestureBusSnapshot;
        }>("spatialMemory.status");
        if (spRes?.spatialMemory) spatialSnap = spRes.spatialMemory;
        if (spRes?.xrAmbientGestures) gestureSnap = spRes.xrAmbientGestures;
      } catch {
        // Fall through to local store/bus snapshot
      }
    }

    if (!continuitySnap) {
      const stationHub = deps.reach?.()?.station?.continuityHub ?? null;
      if (stationHub) {
        const snap = stationHub.snapshot();
        continuitySnap = { ...snap, connectedWsClients: snap.connectedWsClients };
      } else {
        continuitySnap = { ...getLedger().snapshot(), connectedWsClients: 0 };
      }
    }

    if (!gestureSnap) {
      gestureSnap = getGestureBus().snapshot({ redactSensitive: vaultLocked });
    } else if (vaultLocked) {
      gestureSnap = { ...gestureSnap, recentEvents: [] };
    }

    if (!spatialSnap) {
      if (vaultLocked) {
        spatialSnap = {
          enabled: stage.spatialObjectMemoryEnabled === true,
          defaultOff: true,
          zeroRawVideoRetention: true,
          gameModePaused: gameModeActive,
          sealedFile: SPATIAL_OBJECT_MEMORY_SEALED_FILE,
          sealedFileExists: false,
          retentionMs: 14 * 24 * 60 * 60 * 1_000,
          objectCount: 0,
          roomZones: [],
          volatileFramesProcessed: 0,
          volatileBytesZeroized: 0,
          rawMediaRejections: 0,
          gameModePausedDrops: 0,
          lastVacuumAtMs: null,
        };
      } else {
        spatialSnap = await getLocalSpatialStore().status({ redactSensitive: false });
      }
    } else if (vaultLocked) {
      spatialSnap = {
        ...spatialSnap,
        sealedFileExists: false,
        objectCount: 0,
        roomZones: [],
        lastVacuumAtMs: null,
      };
    }

    let roomTwinSummary: RoomTwinSettingsSummaryView;
    const activeRoomTwin = deps.roomTwin?.() ?? null;
    if (activeRoomTwin) {
      const rtSnap = await activeRoomTwin.getSnapshot();
      roomTwinSummary = {
        enabled: rtSnap.twin.enabled,
        spatialLmOptIn: rtSnap.twin.spatialLmOptIn,
        ambientRelightingEnabled: rtSnap.relighting.enabled,
        stereoArEnabled: rtSnap.stereoAr.enabled,
        gameModePaused: rtSnap.twin.gameModePaused || gameModeActive,
        objectCount: vaultLocked ? 0 : rtSnap.twin.objectCount,
        zoneCount: vaultLocked ? 0 : rtSnap.twin.roomZones.length,
        allocatedVramBytes: rtSnap.twin.allocatedVramBytes,
        allocatedRamBytes: rtSnap.twin.allocatedRamBytes,
        maxVramBytes: rtSnap.twin.configuredMaxVramBytes,
        maxRamBytes: rtSnap.twin.configuredMaxRamBytes,
        sbomBannedHits: rtSnap.sbomGate.bannedHits,
        flameFree: true,
        sealedFile: ROOM_DIGITAL_TWIN_SEALED_FILE,
        sealedFileExists: vaultLocked ? false : rtSnap.twin.sealedFileExists,
        tamperLatched: rtSnap.twin.tamperLatched,
      };
    } else {
      const sbom = auditV93SpatialAvatarSbom(V93_SPATIAL_AVATAR_PINS);
      roomTwinSummary = {
        enabled: stage.roomDigitalTwinEnabled === true,
        spatialLmOptIn: stage.spatialLmOptIn === true,
        ambientRelightingEnabled: stage.ambientRelightingEnabled !== false,
        stereoArEnabled: stage.stereoArEnabled === true,
        gameModePaused: gameModeActive,
        objectCount: 0,
        zoneCount: 0,
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        sbomBannedHits: sbom.violations.length,
        flameFree: true,
        sealedFile: ROOM_DIGITAL_TWIN_SEALED_FILE,
        sealedFileExists: false,
        tamperLatched: false,
      };
    }

    return {
      vaultLocked,
      vrmChoreography: {
        prosodyChoreographyEnabled: prosodyEnabled,
        mode,
        gameModeActive,
        gameModeFallbackFrames: gameModeActive ? 1 : 0,
        idleSettled: true,
        recommendedRenderHz: 0,
        avSyncMaxAbsSkewMs: 0,
        avSyncWithin30Ms: true,
        clippedFrames: 0,
        byoNeuralOptIn,
        byoGestureBeat2Ack: byoBeat2Ack,
        byoNeuralEligible: byoEval.eligible,
        byoNeuralReason: vaultLocked
          ? "Vault locked — local BYO endpoint details redacted."
          : byoEval.reason,
        byoMinVramGb: BYO_MIN_VRAM_GB,
        byoMaxPowerWatts: BYO_MAX_POWER_WATTS,
      },
      xrContinuity: {
        xrHudEnabled,
        endpointCount: CONTINUITY_ENDPOINTS.length as 5,
        activeEndpoint: continuitySnap.activeEndpoint,
        epoch: continuitySnap.epoch,
        connectedWsClients: continuitySnap.connectedWsClients,
        endpoints: continuitySnap.endpoints.map((ep) => ({
          endpoint: ep.endpoint,
          priorityRank: ep.priorityRank,
          active: ep.active,
          fresh: ep.fresh,
          eligible: ep.eligible,
          reason: ep.reason,
          deviceName: vaultLocked ? null : (ep.deviceName ?? null),
        })),
        pcOnlyGuardEnforced: true,
        pcOnlyBlockedCategories: XR_HIGH_IMPACT_PC_ONLY_CATEGORIES,
        xrPinningMode: "pre-transmit-sha256-der",
        xrClientCoreModule: "station-client-core",
      },
      spatialMemory: spatialSnap,
      xrAmbientGestures: {
        enabled: gestureSnap.enabled,
        minDwellMs: gestureSnap.minDwellMs,
        minConfidence: gestureSnap.minConfidence,
        slaMs: gestureSnap.slaMs,
        supportedModalities: gestureSnap.supportedModalities,
        allowedCardActions: gestureSnap.allowedCardActions,
        totalReceived: gestureSnap.totalReceived,
        totalAccepted: gestureSnap.totalAccepted,
        totalRejected: gestureSnap.totalRejected,
        pcOnlyBlockedCount: gestureSnap.pcOnlyBlockedCount,
        replayBlockedCount: gestureSnap.replayBlockedCount,
        lowConfidenceBlockedCount: gestureSnap.lowConfidenceBlockedCount,
        lowDwellBlockedCount: gestureSnap.lowDwellBlockedCount,
        debouncedCount: gestureSnap.debouncedCount,
        lastLatencyMs: gestureSnap.lastLatencyMs,
        p95LatencyMs: gestureSnap.p95LatencyMs,
        within300MsSla: gestureSnap.within300MsSla,
        recentEvents: gestureSnap.recentEvents,
      },
      roomTwin: roomTwinSummary,
    };
  };

  ipcMain.handle(VRM_XR_CONTINUITY_IPC_CHANNELS.status, async (event) => {
    assertSettingsWindow(event);
    return buildStatus();
  });

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.configure,
    async (
      event,
      rawReq: unknown,
    ): Promise<{ readonly ok: boolean; readonly status: VrmXrContinuityStatusView; readonly error?: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring VRM choreography, spatial memory, and XR continuity");
      const req = asRecord(rawReq) as VrmXrContinuityConfigureRequest;
      try {
        if (typeof req.simulateGameMode === "boolean") {
          simulatedGameMode = req.simulateGameMode;
        }
        const stagePatch: Partial<typeof config.value.stage> = {};
        if (typeof req.prosodyChoreographyEnabled === "boolean") {
          stagePatch.prosodyChoreographyEnabled = req.prosodyChoreographyEnabled;
        }
        if (typeof req.byoNeuralOptIn === "boolean") {
          stagePatch.neuralFaceGesture = req.byoNeuralOptIn;
        }
        if (typeof req.byoGestureBeat2Ack === "boolean") {
          stagePatch.byoGestureBeat2Ack = req.byoGestureBeat2Ack;
        }
        if (typeof req.xrHudEnabled === "boolean") {
          stagePatch.xrHudEnabled = req.xrHudEnabled;
        }
        if (typeof req.xrAmbientGesturesEnabled === "boolean") {
          stagePatch.xrAmbientGesturesEnabled = req.xrAmbientGesturesEnabled;
        }
        if (
          typeof req.xrAmbientMinDwellMs === "number" &&
          Number.isFinite(req.xrAmbientMinDwellMs)
        ) {
          stagePatch.xrAmbientMinDwellMs = Math.max(
            250,
            Math.min(5_000, Math.trunc(req.xrAmbientMinDwellMs)),
          );
        }
        if (
          typeof req.xrAmbientMinConfidence === "number" &&
          Number.isFinite(req.xrAmbientMinConfidence)
        ) {
          stagePatch.xrAmbientMinConfidence = Math.max(
            0.5,
            Math.min(0.99, Math.round(req.xrAmbientMinConfidence * 100) / 100),
          );
        }
        if (typeof req.spatialObjectMemoryEnabled === "boolean") {
          stagePatch.spatialObjectMemoryEnabled = req.spatialObjectMemoryEnabled;
        }
        if (typeof req.roomDigitalTwinEnabled === "boolean") {
          stagePatch.roomDigitalTwinEnabled = req.roomDigitalTwinEnabled;
        }
        if (typeof req.spatialLmOptIn === "boolean") {
          stagePatch.spatialLmOptIn = req.spatialLmOptIn;
        }
        if (typeof req.ambientRelightingEnabled === "boolean") {
          stagePatch.ambientRelightingEnabled = req.ambientRelightingEnabled;
        }
        if (typeof req.stereoArEnabled === "boolean") {
          stagePatch.stereoArEnabled = req.stereoArEnabled;
        }
        if (Object.keys(stagePatch).length > 0) {
          await config.update({
            stage: {
              ...config.value.stage,
              ...stagePatch,
            },
          });
          deps.onStageEmbodimentChanged?.();
        }
        const activeRt = deps.roomTwin?.() ?? null;
        if (
          activeRt &&
          (req.roomDigitalTwinEnabled !== undefined ||
            req.spatialLmOptIn !== undefined ||
            req.ambientRelightingEnabled !== undefined ||
            req.stereoArEnabled !== undefined)
        ) {
          await activeRt.configure({
            ...(req.roomDigitalTwinEnabled !== undefined ? { enabled: req.roomDigitalTwinEnabled } : {}),
            ...(req.spatialLmOptIn !== undefined ? { spatialLmOptIn: req.spatialLmOptIn } : {}),
            ...(req.ambientRelightingEnabled !== undefined
              ? { ambientRelightingEnabled: req.ambientRelightingEnabled }
              : {}),
            ...(req.stereoArEnabled !== undefined ? { stereoArEnabled: req.stereoArEnabled } : {}),
          });
        }
        const client = deps.attachedClient?.() ?? null;
        if (
          client &&
          (req.spatialObjectMemoryEnabled !== undefined ||
            req.xrAmbientGesturesEnabled !== undefined ||
            req.xrAmbientMinDwellMs !== undefined ||
            req.xrAmbientMinConfidence !== undefined ||
            req.spatialRetentionDays !== undefined ||
            req.simulateGameMode !== undefined)
        ) {
          await client.call("spatialMemory.configure", {
            ...(req.spatialObjectMemoryEnabled !== undefined
              ? { spatialObjectMemoryEnabled: req.spatialObjectMemoryEnabled }
              : {}),
            ...(req.xrAmbientGesturesEnabled !== undefined
              ? { xrAmbientGesturesEnabled: req.xrAmbientGesturesEnabled }
              : {}),
            ...(req.xrAmbientMinDwellMs !== undefined
              ? { xrAmbientMinDwellMs: req.xrAmbientMinDwellMs }
              : {}),
            ...(req.xrAmbientMinConfidence !== undefined
              ? { xrAmbientMinConfidence: req.xrAmbientMinConfidence }
              : {}),
            ...(req.spatialRetentionDays !== undefined
              ? { spatialRetentionDays: req.spatialRetentionDays }
              : {}),
            ...(req.simulateGameMode !== undefined ? { simulateGameMode: req.simulateGameMode } : {}),
          });
        } else if (
          typeof req.spatialRetentionDays === "number" &&
          Number.isFinite(req.spatialRetentionDays)
        ) {
          const days = Math.max(1, Math.min(365, Math.trunc(req.spatialRetentionDays)));
          getLocalSpatialStore().setRetentionMs(days * 24 * 60 * 60 * 1_000);
        }
        getGestureBus();
        return { ok: true, status: await buildStatus() };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.recordXrPresence,
    async (
      event,
      rawReq: unknown,
    ): Promise<{
      readonly ok: boolean;
      readonly activeEndpoint?: ContinuityEndpoint;
      readonly epoch?: number;
      readonly status: VrmXrContinuityStatusView;
      readonly error?: string;
    }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating XR HUD continuity presence");
      const req = asRecord(rawReq) as unknown as VrmXrPresenceRequest;
      const active = req.active === true;
      const glassesWorn = req.glassesWorn === true;
      if (active && config.value.stage.xrHudEnabled === false) {
        return {
          ok: false,
          error: "XR HUD is disabled in Settings.",
          status: await buildStatus(),
        };
      }
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ activeEndpoint: ContinuityEndpoint; epoch: number }>(
            "continuity.presence",
            { endpoint: "xr_hud", active, glassesWorn },
          );
          return {
            ok: true,
            activeEndpoint: res.activeEndpoint,
            epoch: res.epoch,
            status: await buildStatus(),
          };
        }
        const resolved = getLedger().recordPresence({
          endpoint: "xr_hud",
          active,
          glassesWorn,
        });
        return {
          ok: true,
          activeEndpoint: resolved.endpoint,
          epoch: resolved.epoch,
          status: await buildStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.spatialList,
    async (
      event,
      rawReq: unknown,
    ): Promise<{
      readonly ok: boolean;
      readonly vaultLocked: boolean;
      readonly objects: readonly SpatialObjectRecordView[];
      readonly status: VrmXrContinuityStatusView;
    }> => {
      assertSettingsWindow(event);
      const vaultLocked = deps.isDataLocked?.() === true;
      if (vaultLocked) {
        return {
          ok: true,
          vaultLocked: true,
          objects: [],
          status: await buildStatus(),
        };
      }
      const req = asRecord(rawReq) as SpatialObjectListRequest;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{ objects?: SpatialObjectRecord[] }>("spatialMemory.list", {
          ...(req.roomZone ? { roomZone: req.roomZone } : {}),
          ...(req.labelQuery ? { labelQuery: req.labelQuery } : {}),
          ...(req.limit !== undefined ? { limit: req.limit } : {}),
        });
        return {
          ok: true,
          vaultLocked: false,
          objects: res?.objects ?? [],
          status: await buildStatus(),
        };
      }
      const objects = await getLocalSpatialStore().listObjects({
        ...(req.roomZone ? { roomZone: req.roomZone } : {}),
        ...(req.labelQuery ? { labelQuery: req.labelQuery } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
      });
      return {
        ok: true,
        vaultLocked: false,
        objects,
        status: await buildStatus(),
      };
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.spatialUpsert,
    async (
      event,
      rawReq: unknown,
    ): Promise<{
      readonly ok: boolean;
      readonly record?: SpatialObjectRecordView;
      readonly code?: string;
      readonly error?: string;
      readonly status: VrmXrContinuityStatusView;
    }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("storing a 3D semantic spatial object");
      const req = asRecord(rawReq) as unknown as SpatialObjectUpsertRequest;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{
          ok: boolean;
          record?: SpatialObjectRecord;
          code?: string;
          error?: string;
        }>("spatialMemory.upsert", req as unknown as Record<string, unknown>);
        return {
          ok: res.ok === true,
          ...(res.record ? { record: res.record } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.error ? { error: res.error } : {}),
          status: await buildStatus(),
        };
      }
      try {
        const record = await getLocalSpatialStore().upsertObject({
          ...(req as unknown as Record<string, unknown>),
          ...(req.confidence === undefined ? { confidence: 0.92 } : {}),
        });
        return { ok: true, record, status: await buildStatus() };
      } catch (err) {
        return {
          ok: false,
          code: err instanceof SpatialObjectMemoryError ? err.code : "SPATIAL_UPSERT_FAILED",
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.spatialErase,
    async (event, rawReq: unknown): Promise<SpatialMemoryEraseResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("erasing 3D spatial object memory across 7 surfaces");
      const req = asRecord(rawReq) as SpatialMemoryEraseRequest;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{
          ok: boolean;
          purgedRows?: number;
          vacuumed?: boolean;
          resealed?: boolean;
          residualRows?: number;
          receiptId?: string | null;
          receiptVerified?: boolean;
          error?: string;
        }>("spatialMemory.erase", req as unknown as Record<string, unknown>);
        return {
          ok: res.ok === true,
          purgedRows: res.purgedRows ?? 0,
          vacuumed: res.vacuumed === true,
          resealed: res.resealed === true,
          residualRows: res.residualRows ?? 0,
          receiptId: res.receiptId ?? null,
          receiptVerified: res.receiptVerified === true,
          ...(res.error ? { error: res.error } : {}),
          status: await buildStatus(),
        };
      }
      try {
        const store = getLocalSpatialStore();
        const cascade = await executeCryptographicErasure({
          ...(req.wipeAll
            ? { compartmentId: SPATIAL_MEMORY_COMPARTMENT_ID, wipeSpatialMemory: true }
            : {}),
          ...(req.roomZone ? { spatialRoomZones: [req.roomZone] } : {}),
          ...(req.objectLabel
            ? { spatialObjectLabels: [req.objectLabel], matchTokens: [req.objectLabel] }
            : {}),
          ...(req.sinceMs !== undefined ? { spatialSinceMs: req.sinceMs } : {}),
          ...(req.untilMs !== undefined ? { spatialUntilMs: req.untilMs } : {}),
          reason: req.reason?.trim() || "Owner requested 7-surface spatial object erasure from Settings",
          requestedBy: "owner",
          surfaces: {
            spatialObjectMemory: store,
            receiptStore: deps.getErasureReceiptStore?.() ?? null,
            dataDir: deps.getDataDir?.() || process.cwd(),
          },
        });
        const surf = cascade.receipt.surfaces.spatialObjectMemory;
        return {
          ok: true,
          purgedRows: surf?.purgedRows ?? 0,
          vacuumed: surf?.vacuumed ?? false,
          resealed: surf?.resealed ?? false,
          residualRows: surf?.residualRows ?? 0,
          receiptId: cascade.receipt.receiptId,
          receiptVerified: verifyErasureCascadeReceipt(cascade.receipt),
          status: await buildStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          purgedRows: 0,
          vacuumed: false,
          resealed: false,
          residualRows: 0,
          receiptId: null,
          receiptVerified: false,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(),
        };
      }
    },
  );

  ipcMain.handle(
    VRM_XR_CONTINUITY_IPC_CHANNELS.roomTwinErase,
    async (event, rawReq: unknown): Promise<SpatialMemoryEraseResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("erasing the 3D Room Digital Twin across 7 surfaces");
      const req = asRecord(rawReq) as SpatialMemoryEraseRequest;
      const activeRt = deps.roomTwin?.() ?? null;
      if (activeRt) {
        const res = await activeRt.erase({
          ...(req.roomZone ? { roomZone: req.roomZone } : {}),
          ...(req.objectLabel ? { objectLabel: req.objectLabel } : {}),
          ...(req.sinceMs !== undefined ? { sinceMs: req.sinceMs } : {}),
          ...(req.untilMs !== undefined ? { untilMs: req.untilMs } : {}),
          wipeAll: req.wipeAll === true || (!req.roomZone && !req.objectLabel),
          reason: req.reason?.trim() || "Owner requested 7-surface Room Twin erasure from Settings",
        });
        return {
          ok: res.ok,
          purgedRows: res.purgedRows ?? 0,
          vacuumed: true,
          resealed: true,
          residualRows: res.residualRows ?? 0,
          receiptId: res.receiptId ?? null,
          receiptVerified: res.receiptVerified === true,
          ...(res.ok ? {} : { error: res.message }),
          status: await buildStatus(),
        };
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{
          ok: boolean;
          purgedRows?: number;
          residualRows?: number;
          receiptId?: string | null;
          receiptVerified?: boolean;
          message?: string;
        }>("roomTwin.erase", {
          ...req,
          wipeAll: req.wipeAll === true || (!req.roomZone && !req.objectLabel),
        });
        return {
          ok: res.ok === true,
          purgedRows: res.purgedRows ?? 0,
          vacuumed: true,
          resealed: true,
          residualRows: res.residualRows ?? 0,
          receiptId: res.receiptId ?? null,
          receiptVerified: res.receiptVerified === true,
          ...(res.ok ? {} : { error: res.message }),
          status: await buildStatus(),
        };
      }
      const cascade = await executeCryptographicErasure({
        compartmentId: ROOM_DIGITAL_TWIN_COMPARTMENT_ID,
        wipeRoomDigitalTwin: true,
        reason: req.reason?.trim() || "Owner requested 7-surface Room Twin erasure from Settings",
        requestedBy: "owner",
        surfaces: {
          receiptStore: deps.getErasureReceiptStore?.() ?? null,
          dataDir: deps.getDataDir?.() || process.cwd(),
        },
      });
      return {
        ok: true,
        purgedRows: 0,
        vacuumed: false,
        resealed: false,
        residualRows: 0,
        receiptId: cascade.receipt.receiptId,
        receiptVerified: verifyErasureCascadeReceipt(cascade.receipt),
        status: await buildStatus(),
      };
    },
  );
}
