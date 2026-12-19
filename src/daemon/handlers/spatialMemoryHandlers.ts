import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  verifyErasureCascadeReceipt,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  SpatialObjectMemoryError,
  SpatialObjectMemoryStore,
  SPATIAL_MEMORY_COMPARTMENT_ID,
  SPATIAL_OBJECT_MEMORY_SEALED_FILE,
  type SpatialObjectRecord,
  type SpatialObjectMemoryStatus,
} from "../../core/spatialObjectMemory.ts";
import {
  isXrHighImpactCommand,
  type StationContinuityHub,
} from "../../core/stationContinuityWs.ts";
import {
  AMBIENT_CARD_ACTIONS,
  AMBIENT_GESTURE_MODALITIES,
  AMBIENT_GESTURE_SLA_MS,
  XrAmbientGestureBus,
  type AmbientGestureModality,
  type XrAmbientGestureBusSnapshot,
} from "../../core/xrAmbientGestureBus.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v8.1 Track 2 Daemon RPC Controller
 * (`src/daemon/handlers/spatialMemoryHandlers.ts`).
 *
 * Pure Node daemon layer — strictly ZERO `"electron"` imports!
 * Hosts:
 * - Lazy local-only encrypted 3D Semantic Object-Memory SQLite store
 *   (`spatial-object-memory.enc`, Default OFF, Zero-Raw-Video-Retention, Game-Mode Hard Pause).
 * - OpenXR Gaze/Pinch Ambient Micro-Gesture Bus (`< 300 ms` silent HUD dismiss/snooze/safe-confirm,
 *   fail-closed `pcOnly` refusal, monotonic sequence replay defense).
 * - Atomic 7-surface erasure cascade integration (`executeCryptographicErasure`) on forget/wipe.
 * - Strict vault-lock snapshot redaction and fail-closed `VAULT_LOCKED` mutation guards.
 */

export interface SpatialMemoryHandlersDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getGameWatch: () => GameWatch | null;
  readonly getStationContinuityHub?: () => StationContinuityHub | null;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly nowMs?: () => number;
}

export interface SpatialMemoryController {
  getStore(): SpatialObjectMemoryStore;
  getStoreIfUnlocked(): SpatialObjectMemoryStore | null;
  getAmbientGestureBus(): XrAmbientGestureBus;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function createSpatialMemoryHandlers(
  deps: SpatialMemoryHandlersDeps,
): SpatialMemoryController {
  const nowMs = deps.nowMs ?? Date.now;
  let store: SpatialObjectMemoryStore | null = null;
  let fallbackGestureBus: XrAmbientGestureBus | null = null;
  let simulatedGameMode = false;
  let localTestSeq = 0;

  const isGameActive = (): boolean =>
    simulatedGameMode || deps.getGameWatch()?.isGamingActive() === true;

  const ensureStore = (): SpatialObjectMemoryStore => {
    const enc = deps.isLocked() ? null : deps.getEncryptedStore();
    if (!store) {
      store = new SpatialObjectMemoryStore({
        dataDir: deps.dataPath,
        encryptedStore: enc,
        enabled: deps.config.value.stage.spatialObjectMemoryEnabled === true,
        isGameModeActive: isGameActive,
        nowMs,
      });
    } else {
      store.setEncryptedStore(enc);
      store.setEnabled(deps.config.value.stage.spatialObjectMemoryEnabled === true);
      store.setGameModeActive(simulatedGameMode);
    }
    return store;
  };

  const getAmbientGestureBus = (): XrAmbientGestureBus => {
    const enabled = deps.config.value.stage.xrAmbientGesturesEnabled !== false;
    const stationBus = deps.getStationContinuityHub?.()?.ambientGestureBus ?? null;
    if (stationBus) {
      stationBus.setEnabled(enabled);
      return stationBus;
    }
    if (!fallbackGestureBus) {
      fallbackGestureBus = new XrAmbientGestureBus({
        enabled,
        now: nowMs,
        isHighImpactCommand: isXrHighImpactCommand,
      });
    } else {
      fallbackGestureBus.setEnabled(enabled);
    }
    return fallbackGestureBus;
  };

  const getStoreIfUnlocked = (): SpatialObjectMemoryStore | null => {
    if (deps.isLocked()) return null;
    return ensureStore();
  };

  const getStatusPayload = async (): Promise<{
    readonly vaultLocked: boolean;
    readonly spatialMemory: SpatialObjectMemoryStatus;
    readonly xrAmbientGestures: XrAmbientGestureBusSnapshot;
  }> => {
    const vaultLocked = deps.isLocked();
    const bus = getAmbientGestureBus();
    const gestureSnap = bus.snapshot({ redactSensitive: vaultLocked });
    if (vaultLocked) {
      const enabled = deps.config.value.stage.spatialObjectMemoryEnabled === true;
      return {
        vaultLocked: true,
        spatialMemory: {
          enabled,
          defaultOff: true,
          zeroRawVideoRetention: true,
          gameModePaused: isGameActive(),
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
        },
        xrAmbientGestures: gestureSnap,
      };
    }
    const spatialSnap = await ensureStore().status({ redactSensitive: false });
    return {
      vaultLocked: false,
      spatialMemory: spatialSnap,
      xrAmbientGestures: gestureSnap,
    };
  };

  const releaseLockedCaches = (): void => {
    store?.close();
    store = null;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "spatialMemory.status": async () => getStatusPayload(),

    "spatialMemory.configure": async (rawParams) => {
      if (deps.isLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before configuring Spatial Memory & XR Gestures.",
          ...(await getStatusPayload()),
        };
      }
      const params = asRecord(rawParams);
      if (typeof params["simulateGameMode"] === "boolean") {
        simulatedGameMode = params["simulateGameMode"];
      }
      const stagePatch: Partial<typeof deps.config.value.stage> = {};
      if (typeof params["spatialObjectMemoryEnabled"] === "boolean") {
        stagePatch.spatialObjectMemoryEnabled = params["spatialObjectMemoryEnabled"];
      }
      if (typeof params["xrAmbientGesturesEnabled"] === "boolean") {
        stagePatch.xrAmbientGesturesEnabled = params["xrAmbientGesturesEnabled"];
      }
      if (Object.keys(stagePatch).length > 0) {
        await deps.config.update({
          stage: {
            ...deps.config.value.stage,
            ...stagePatch,
          },
        });
      }
      const st = ensureStore();
      if (
        typeof params["spatialRetentionDays"] === "number" &&
        Number.isFinite(params["spatialRetentionDays"])
      ) {
        const days = Math.max(1, Math.min(365, Math.trunc(params["spatialRetentionDays"])));
        st.setRetentionMs(days * 24 * 60 * 60 * 1_000);
      }
      return {
        ok: true,
        ...(await getStatusPayload()),
      };
    },

    "spatialMemory.list": async (rawParams) => {
      const vaultLocked = deps.isLocked();
      if (vaultLocked) {
        return {
          ok: true,
          objects: [] as SpatialObjectRecord[],
          ...(await getStatusPayload()),
        };
      }
      const params = asRecord(rawParams);
      const roomZone =
        typeof params["roomZone"] === "string" && params["roomZone"].trim()
          ? params["roomZone"].trim()
          : undefined;
      const labelQuery =
        typeof params["labelQuery"] === "string" && params["labelQuery"].trim()
          ? params["labelQuery"].trim()
          : undefined;
      const limit =
        typeof params["limit"] === "number" && Number.isFinite(params["limit"])
          ? Math.trunc(params["limit"])
          : 200;
      const objects = await ensureStore().listObjects({
        ...(roomZone ? { roomZone } : {}),
        ...(labelQuery ? { labelQuery } : {}),
        limit,
      });
      return {
        ok: true,
        objects,
        ...(await getStatusPayload()),
      };
    },

    "spatialMemory.upsert": async (rawParams) => {
      if (deps.isLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before storing spatial objects.",
          ...(await getStatusPayload()),
        };
      }
      const params = asRecord(rawParams);
      try {
        const record = await ensureStore().upsertObject({
          ...params,
          ...(params["confidence"] === undefined ? { confidence: 0.92 } : {}),
        });
        return {
          ok: true,
          record,
          ...(await getStatusPayload()),
        };
      } catch (err) {
        const code = err instanceof SpatialObjectMemoryError ? err.code : "SPATIAL_UPSERT_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
          ...(await getStatusPayload()),
        };
      }
    },

    "spatialMemory.erase": async (rawParams) => {
      if (deps.isLocked()) {
        return {
          ok: false,
          purgedRows: 0,
          vacuumed: false,
          resealed: false,
          residualRows: 0,
          receiptId: null,
          receiptVerified: false,
          error: "Vault is locked; unlock before erasing spatial object memory.",
          ...(await getStatusPayload()),
        };
      }
      const params = asRecord(rawParams);
      const roomZone =
        typeof params["roomZone"] === "string" && params["roomZone"].trim()
          ? params["roomZone"].trim()
          : undefined;
      const objectLabel =
        typeof params["objectLabel"] === "string" && params["objectLabel"].trim()
          ? params["objectLabel"].trim()
          : undefined;
      const sinceMs =
        typeof params["sinceMs"] === "number" && Number.isFinite(params["sinceMs"])
          ? params["sinceMs"]
          : undefined;
      const untilMs =
        typeof params["untilMs"] === "number" && Number.isFinite(params["untilMs"])
          ? params["untilMs"]
          : undefined;
      const wipeAll = params["wipeAll"] === true;
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim()
          ? params["reason"].trim().slice(0, 220)
          : wipeAll
            ? "Owner requested full 7-surface wipe of 3D spatial object memory"
            : "Owner requested 7-surface spatial object erasure";

      const st = ensureStore();
      const cascadeRes = await executeCryptographicErasure({
        ...(wipeAll ? { compartmentId: SPATIAL_MEMORY_COMPARTMENT_ID, wipeSpatialMemory: true } : {}),
        ...(roomZone ? { spatialRoomZones: [roomZone] } : {}),
        ...(objectLabel ? { spatialObjectLabels: [objectLabel], matchTokens: [objectLabel] } : {}),
        ...(sinceMs !== undefined ? { spatialSinceMs: sinceMs } : {}),
        ...(untilMs !== undefined ? { spatialUntilMs: untilMs } : {}),
        reason,
        requestedBy: "owner",
        surfaces: {
          spatialObjectMemory: st,
          memoryStore: deps.getMemoryStore?.() ?? null,
          memoryOs: deps.getMemoryOs?.() ?? null,
          receiptStore: deps.getErasureReceiptStore?.() ?? null,
          dataDir: deps.dataPath,
        },
      });
      const surf = cascadeRes.receipt.surfaces.spatialObjectMemory;
      return {
        ok: true,
        purgedRows: surf?.purgedRows ?? 0,
        vacuumed: surf?.vacuumed ?? false,
        resealed: surf?.resealed ?? false,
        residualRows: surf?.residualRows ?? 0,
        receiptId: cascadeRes.receipt.receiptId,
        receiptVerified: verifyErasureCascadeReceipt(cascadeRes.receipt),
        ...(await getStatusPayload()),
      };
    },

    "xrAmbientGestures.status": async () => {
      const payload = await getStatusPayload();
      return {
        vaultLocked: payload.vaultLocked,
        xrAmbientGestures: payload.xrAmbientGestures,
        supportedModalities: AMBIENT_GESTURE_MODALITIES,
        allowedCardActions: AMBIENT_CARD_ACTIONS,
        slaMs: AMBIENT_GESTURE_SLA_MS,
      };
    },

    "xrAmbientGestures.test": async (rawParams) => {
      if (deps.isLocked()) {
        return {
          ok: false,
          accepted: false,
          blocked: true,
          code: "VAULT_LOCKED",
          resolvedAction: "rejected" as const,
          latencyMs: 0,
          within300MsSla: true,
          reason: "Vault is locked; unlock before testing XR ambient gestures.",
          ...(await getStatusPayload()),
        };
      }
      const params = asRecord(rawParams);
      const bus = getAmbientGestureBus();
      const rawMod = typeof params["modality"] === "string" ? params["modality"].trim() : "hand_pinch";
      const modality: AmbientGestureModality = (
        AMBIENT_GESTURE_MODALITIES as readonly string[]
      ).includes(rawMod)
        ? (rawMod as AmbientGestureModality)
        : "hand_pinch";
      const cardId =
        typeof params["cardId"] === "string" && params["cardId"].trim()
          ? params["cardId"].trim().slice(0, 128)
          : `hud_test_${nowMs()}`;
      const requestedAction =
        typeof params["requestedAction"] === "string" && params["requestedAction"].trim()
          ? params["requestedAction"].trim()
          : "confirm_safe";
      const dwellMs =
        typeof params["dwellMs"] === "number" && Number.isFinite(params["dwellMs"])
          ? params["dwellMs"]
          : 280;
      const confidence =
        typeof params["confidence"] === "number" && Number.isFinite(params["confidence"])
          ? params["confidence"]
          : 0.94;
      const command =
        typeof params["command"] === "string" && params["command"].trim()
          ? params["command"].trim().slice(0, 160)
          : "calendar_snooze_5m";
      const title =
        typeof params["title"] === "string" && params["title"].trim()
          ? params["title"].trim().slice(0, 120)
          : "HUD test card";
      const pcOnly = params["pcOnly"] === true;

      localTestSeq += 1;
      const evalRes = bus.processGesture({
        deviceId: "settings_xr_probe",
        isOwner: true,
        event: {
          modality,
          cardId,
          requestedAction,
          dwellMs,
          confidence,
          sequence: localTestSeq,
          clientTimestampMs: nowMs(),
          gazeTargetCardId: cardId,
        },
        targetCard: {
          cardId,
          kind: "queued_action",
          title,
          command,
          pcOnly,
        },
      });

      return {
        ok: true,
        accepted: evalRes.ok,
        blocked: !evalRes.ok,
        code: evalRes.code,
        resolvedAction: evalRes.ok ? evalRes.resolvedAction : ("rejected" as const),
        latencyMs: evalRes.latencyMs,
        within300MsSla: evalRes.latencyMs < AMBIENT_GESTURE_SLA_MS,
        reason: evalRes.reason,
        ...(await getStatusPayload()),
      };
    },
  });

  return {
    getStore: ensureStore,
    getStoreIfUnlocked,
    getAmbientGestureBus,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
