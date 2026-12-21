import { AmbientRelightingEngine } from "../../core/ambientRelighting.ts";
import {
  auditV93SpatialAvatarSbom,
  V93_HARD_LICENSE_BAN_LIST,
  V93_SPATIAL_AVATAR_PINS,
} from "../../core/catalogPinning.ts";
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
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import {
  ROOM_DIGITAL_TWIN_COMPARTMENT_ID,
  RoomDigitalTwin,
  RoomDigitalTwinError,
  type RoomTwinObservationInput,
} from "../../core/roomDigitalTwin.ts";
import type { SpatialObjectMemoryStore } from "../../core/spatialObjectMemory.ts";
import { StereoArSessionController } from "../../core/stereoArSession.ts";
import type {
  RoomTwinActionResult,
  RoomTwinConfigureRequest,
  RoomTwinEraseRequest,
  RoomTwinListRequest,
  RoomTwinSbomGateView,
  RoomTwinSnapshotView,
} from "../../shared/v93RoomTwinIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v9 Phase `v9.3` Track 1 Daemon RPC Controller
 * (`src/daemon/handlers/roomTwinHandlers.ts`).
 *
 * Strictly zero `"electron"` imports! Hosts:
 * - `RoomDigitalTwin` (`room-digital-twin.enc`, `Clio` BSD-2-Clause + opt-in `SpatialLM-Qwen-0.5B`
 *   CC-BY-4.0, `< 1.5 GB` VRAM / `< 2 GB` RAM caps, volatile-RAM zeroization, Game-Mode pause,
 *   loopback-only network isolation, 7-surface cryptographic erasure, `cacheGeneration` lock safety)
 * - `AmbientRelightingEngine` (`USC-ICT/ICT-FaceKit` MIT L2 9-band SH, `< 2 ms` @ `60 FPS`, 0 FLAME)
 * - `StereoArSessionController` (Tethered OpenXR Stereo AR `XREAL Aura` ~70° FoV, `< 3 cm` 6DoF drift)
 * - Live v9.3 SBOM license gate check (`0` FLAME/HOV-SG/MonoGS/RTG-SLAM/InsightFace hits)
 */

export interface RoomTwinHandlersDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getResourceGovernor: () => ResourceGovernor | null;
  readonly getGameWatch: () => GameWatch | null;
  readonly getSpatialObjectMemory?: () => SpatialObjectMemoryStore | null;
  readonly getMemoryStore?: () => MemoryStore | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
  readonly nowMs?: () => number;
}

export interface RoomTwinController {
  getTwin(): RoomDigitalTwin;
  getRelightingEngine(): AmbientRelightingEngine;
  getStereoArSession(): StereoArSessionController;
  hydrateIfPersisted(): Promise<void>;
  onGameTransition(active: boolean): void;
  getSnapshot(): Promise<RoomTwinSnapshotView>;
  configure(request: RoomTwinConfigureRequest): Promise<RoomTwinActionResult>;
  queryRecall(query: string): Promise<RoomTwinActionResult>;
  erase(request: RoomTwinEraseRequest): Promise<RoomTwinActionResult>;
  runDiagnostic(): Promise<RoomTwinActionResult>;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function createRoomTwinHandlers(deps: RoomTwinHandlersDeps): RoomTwinController {
  const nowMs = deps.nowMs ?? Date.now;
  let gameTransitionActive = false;
  let lastDiagnosticSummary: string | null = null;

  const isGameActive = (): boolean =>
    gameTransitionActive || deps.getGameWatch()?.isGamingActive() === true;

  const twin = new RoomDigitalTwin({
    dataDir: deps.dataPath,
    encryptedStore: deps.isLocked() ? null : deps.getEncryptedStore(),
    resourceGovernor: deps.getResourceGovernor(),
    enabled: deps.config.value.stage.roomDigitalTwinEnabled === true,
    spatialLmOptIn: deps.config.value.stage.spatialLmOptIn === true,
    endpointUrl: deps.config.value.stage.roomTwinEndpoint ?? "",
    isGameModeActive: isGameActive,
    nowMs,
  });

  const relighting = new AmbientRelightingEngine({
    enabled: deps.config.value.stage.ambientRelightingEnabled !== false,
  });

  const stereoAr = new StereoArSessionController({
    enabled: deps.config.value.stage.stereoArEnabled === true,
    nowMs,
  });

  const syncFromConfig = (): RoomDigitalTwin => {
    const locked = deps.isLocked();
    twin.setEncryptedStore(locked ? null : deps.getEncryptedStore());
    twin.setEnabled(deps.config.value.stage.roomDigitalTwinEnabled === true);
    twin.setSpatialLmOptIn(deps.config.value.stage.spatialLmOptIn === true);
    if (!locked && deps.config.value.stage.roomTwinEndpoint) {
      try {
        twin.setEndpointUrl(deps.config.value.stage.roomTwinEndpoint);
      } catch {
        // Ignore invalid persisted endpoint until explicitly reconfigured
      }
    }
    twin.setGameModeActive(isGameActive());
    relighting.setEnabled(deps.config.value.stage.ambientRelightingEnabled !== false);
    stereoAr.setEnabled(deps.config.value.stage.stereoArEnabled === true);
    return twin;
  };

  const buildSbomGate = (): RoomTwinSbomGateView => {
    const audit = auditV93SpatialAvatarSbom(V93_SPATIAL_AVATAR_PINS);
    return {
      ok: audit.ok,
      checkedEntries: audit.checkedEntries,
      pinnedCount: audit.pinnedCount,
      bannedHits: audit.violations.length,
      bannedIdentifiers: V93_HARD_LICENSE_BAN_LIST.identifiers,
      detail: audit.ok
        ? `${audit.pinnedCount}/${audit.checkedEntries} v9.3 spatial/avatar SBOM pins verified (0 FLAME / HOV-SG / MonoGS / RTG-SLAM / InsightFace hits)`
        : audit.violations.map((v) => v.detail).join("; "),
    };
  };

  const getSnapshot = async (): Promise<RoomTwinSnapshotView> => {
    const locked = deps.isLocked();
    const activeTwin = syncFromConfig();
    const twinStatus = await activeTwin.status({ redactSensitive: locked });
    const objects = locked || twinStatus.tamperLatched
      ? []
      : await activeTwin.listObjects({ limit: 50 }).catch(() => []);
    if (!locked && objects.length > 0) {
      stereoAr.projectSpatialObjectPins(objects);
    }
    const rawRelighting = relighting.getTelemetry();
    return {
      vaultLocked: locked,
      twin: twinStatus,
      objects,
      relighting: locked
        ? {
            ...rawRelighting,
            hasSamples: false,
            framesComputed: 0,
            lastFrameMs: null,
            p50FrameMs: null,
            p95FrameMs: null,
            maxFrameMs: null,
            withinBudgetRate: null,
            volatileProbeBytesZeroized: 0,
            lastDominantDir: null,
            lastAmbientColor: null,
          }
        : rawRelighting,
      stereoAr: stereoAr.status({ redactSensitive: locked }),
      sbomGate: buildSbomGate(),
      lastDiagnosticSummary: locked ? null : lastDiagnosticSummary,
      lastUpdatedAtMs: nowMs(),
    };
  };

  const lockedResult = async (): Promise<RoomTwinActionResult> => ({
    ok: false,
    code: "VAULT_LOCKED",
    message: "Encrypted vault is locked; unlock before mutating 3D Room Digital Twin state.",
    snapshot: await getSnapshot(),
  });

  const errorResult = async (err: unknown): Promise<RoomTwinActionResult> => ({
    ok: false,
    code: err instanceof RoomDigitalTwinError ? err.code : "ROOM_TWIN_ERROR",
    message: err instanceof Error ? err.message : String(err),
    snapshot: await getSnapshot(),
  });

  const configure = async (req: RoomTwinConfigureRequest): Promise<RoomTwinActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const activeTwin = syncFromConfig();
      await activeTwin.hydrateIfPersisted();
      if (activeTwin.isTamperLatched) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_STORE_TAMPERED",
          "Refused Room Twin configuration change while room-digital-twin.enc tamper latch is active; erase or restore valid sealed file first.",
        );
      }
      const stagePatch: Partial<typeof deps.config.value.stage> = {};
      if (typeof req.enabled === "boolean") {
        stagePatch.roomDigitalTwinEnabled = req.enabled;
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
      if (typeof req.endpointUrl === "string") {
        const checked = activeTwin.setEndpointUrl(req.endpointUrl);
        stagePatch.roomTwinEndpoint = checked;
      }
      if (Object.keys(stagePatch).length > 0) {
        await deps.config.update({
          stage: {
            ...deps.config.value.stage,
            ...stagePatch,
          },
        });
      }
      syncFromConfig();
      return {
        ok: true,
        code: "ROOM_TWIN_CONFIGURED",
        message: `Saved Room Digital Twin & Stereo AR settings (twin=${deps.config.value.stage.roomDigitalTwinEnabled ? "ON" : "OFF"}, SpatialLM=${deps.config.value.stage.spatialLmOptIn ? "opt-in" : "off"}, relighting=${deps.config.value.stage.ambientRelightingEnabled !== false ? "ON" : "OFF"}, stereoAR=${deps.config.value.stage.stereoArEnabled ? "ON" : "OFF"}).`,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const queryRecall = async (query: string): Promise<RoomTwinActionResult> => {
    if (deps.isLocked()) return lockedResult();
    const clean = query.trim().slice(0, 240);
    if (!clean) {
      return {
        ok: false,
        code: "EMPTY_QUERY",
        message: "Enter a spatial recall question (e.g. 'where did I leave my soldering iron?').",
        snapshot: await getSnapshot(),
      };
    }
    try {
      const activeTwin = syncFromConfig();
      const recallResult = await activeTwin.querySpatialRecall(clean, { limit: 5 });
      const top = recallResult.matches[0];
      return {
        ok: true,
        code: top ? "SPATIAL_RECALL_HIT" : "SPATIAL_RECALL_MISS",
        message: top
          ? `Found ${recallResult.matches.length} match(es): ${top.summaryLine}`
          : `No matching 3D object found for "${clean}" across ${recallResult.totalIndexedObjects} indexed object(s).`,
        recallResult,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  const erase = async (req: RoomTwinEraseRequest): Promise<RoomTwinActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      const activeTwin = syncFromConfig();
      const wipeAll = req.wipeAll === true || (!req.roomZone && !req.objectLabel && req.sinceMs === undefined && req.untilMs === undefined);
      const reason =
        req.reason?.trim().slice(0, 220) ||
        (wipeAll
          ? "Owner requested full 7-surface cryptographic erasure of 3D Room Digital Twin"
          : "Owner requested targeted 7-surface erasure of 3D Room Digital Twin");
      const cascade = await executeCryptographicErasure({
        ...(wipeAll ? { compartmentId: ROOM_DIGITAL_TWIN_COMPARTMENT_ID, wipeRoomDigitalTwin: true } : {}),
        ...(req.roomZone ? { spatialRoomZones: [req.roomZone.trim()] } : {}),
        ...(req.objectLabel ? { spatialObjectLabels: [req.objectLabel.trim()], matchTokens: [req.objectLabel.trim()] } : {}),
        ...(req.sinceMs !== undefined ? { spatialSinceMs: req.sinceMs } : {}),
        ...(req.untilMs !== undefined ? { spatialUntilMs: req.untilMs } : {}),
        reason,
        requestedBy: "owner",
        surfaces: {
          roomDigitalTwin: activeTwin,
          spatialObjectMemory: deps.getSpatialObjectMemory?.() ?? null,
          memoryStore: deps.getMemoryStore?.() ?? null,
          memoryOs: deps.getMemoryOs?.() ?? null,
          receiptStore: deps.getErasureReceiptStore?.() ?? null,
          dataDir: deps.dataPath,
        },
      });
      const surf = cascade.receipt.surfaces.roomDigitalTwin;
      const verified = verifyErasureCascadeReceipt(cascade.receipt);
      return {
        ok: verified && (surf?.residualRows ?? 0) === 0,
        code: "ROOM_TWIN_ERASED",
        message: `7-Surface Erasure complete: purged ${surf?.purgedRows ?? 0} row(s), residual=${surf?.residualRows ?? 0}, vacuumed=${surf?.vacuumed === true}, receipt=${cascade.receipt.receiptId} (verified=${verified}).`,
        receiptId: cascade.receipt.receiptId,
        receiptVerified: verified,
        purgedRows: surf?.purgedRows ?? 0,
        residualRows: surf?.residualRows ?? 0,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  /**
   * Live non-mutating production diagnostic (`0` cold-boot writes to `room-digital-twin.enc`):
   * - Measures live FLAME-free `ICT-FaceKit` MIT L2 SH ambient relighting frame timing (`< 2 ms` @ `60 FPS`)
   * - Audits v9.3 SBOM ban list (`0` FLAME / HOV-SG / MonoGS / RTG-SLAM / InsightFace hits)
   * - Reports honest XREAL Aura hardware attach status (`no_xreal_aura_attached` when absent)
   */
  const runDiagnostic = async (): Promise<RoomTwinActionResult> => {
    if (deps.isLocked()) return lockedResult();
    try {
      syncFromConfig();
      const sbom = buildSbomGate();
      const frame = relighting.stepFromRoomEnvironment();
      const ar = stereoAr.status({ redactSensitive: false });
      const ok = sbom.ok && frame.within2MsBudget && frame.metadata.flameFree;
      lastDiagnosticSummary =
        `${ok ? "PASS" : "WARN"}: MIT L2 SH relighting ${frame.computeMs.toFixed(3)} ms (<2.0 ms @ 60 FPS, 0 FLAME hashes), ` +
        `SBOM ${sbom.pinnedCount}/${sbom.checkedEntries} clean (${sbom.bannedHits} banned hits), ` +
        `Stereo AR ${ar.deviceStatus} (XREAL Aura 70° FoV, ${ar.transportTlsGroup} pinned TLS).`;
      return {
        ok,
        code: ok ? "DIAGNOSTIC_PASSED" : "DIAGNOSTIC_WARNING",
        message: lastDiagnosticSummary,
        snapshot: await getSnapshot(),
      };
    } catch (err) {
      return errorResult(err);
    }
  };

  return {
    getTwin: () => syncFromConfig(),
    getRelightingEngine: () => relighting,
    getStereoArSession: () => stereoAr,
    hydrateIfPersisted: async () => {
      if (deps.isLocked()) return;
      await syncFromConfig().hydrateIfPersisted();
    },
    onGameTransition: (active: boolean) => {
      gameTransitionActive = Boolean(active);
      twin.setGameModeActive(isGameActive());
    },
    getSnapshot,
    configure,
    queryRecall,
    erase,
    runDiagnostic,
    releaseLockedCaches: () => {
      lastDiagnosticSummary = null;
      twin.releaseLockedCaches();
      twin.setEncryptedStore(null);
      relighting.reset();
      stereoAr.releaseLockedCaches();
    },
    buildRpcHandlers: () => ({
      "roomTwin.snapshot": () => getSnapshot(),
      "roomTwin.configure": (raw) => configure(asRecord(raw) as RoomTwinConfigureRequest),
      "roomTwin.listObjects": async (raw) => {
        const locked = deps.isLocked();
        if (locked) {
          return { ok: true, vaultLocked: true, objects: [], snapshot: await getSnapshot() };
        }
        const req = asRecord(raw) as RoomTwinListRequest;
        const objects = await syncFromConfig().listObjects({
          ...(typeof req.roomZone === "string" && req.roomZone.trim() ? { roomZone: req.roomZone.trim() } : {}),
          ...(typeof req.labelQuery === "string" && req.labelQuery.trim() ? { labelQuery: req.labelQuery.trim() } : {}),
          ...(typeof req.limit === "number" && Number.isFinite(req.limit) ? { limit: req.limit } : {}),
        });
        return { ok: true, vaultLocked: false, objects, snapshot: await getSnapshot() };
      },
      "roomTwin.upsertObservation": async (raw) => {
        if (deps.isLocked()) return lockedResult();
        try {
          const rec = await syncFromConfig().upsertObservation(
            asRecord(raw) as unknown as RoomTwinObservationInput,
          );
          return {
            ok: true,
            code: "OBSERVATION_FUSED",
            message: `Fused "${rec.objectLabel}" in zone "${rec.roomZone}" (${rec.engineSource}).`,
            snapshot: await getSnapshot(),
          };
        } catch (err) {
          return errorResult(err);
        }
      },
      "roomTwin.queryRecall": (raw) => {
        const p = asRecord(raw);
        return queryRecall(typeof p["query"] === "string" ? p["query"] : "");
      },
      "roomTwin.erase": (raw) => erase(asRecord(raw) as RoomTwinEraseRequest),
      "roomTwin.runDiagnostic": () => runDiagnostic(),
    }),
  };
}
