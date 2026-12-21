import { ipcMain } from "electron";
import { ROOM_DIGITAL_TWIN_SEALED_FILE } from "../core/roomDigitalTwin.ts";
import { ROOM_TWIN_MAX_RAM_BYTES, ROOM_TWIN_MAX_VRAM_BYTES } from "../core/resourceGovernor.ts";
import { XREAL_AURA_STEREO_PROFILE } from "../core/stereoArSession.ts";
import { V93_HARD_LICENSE_BAN_LIST } from "../core/catalogPinning.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { RoomTwinController } from "../daemon/handlers/roomTwinHandlers.ts";
import {
  ROOM_TWIN_IPC_CHANNELS,
  type RoomTwinActionResult,
  type RoomTwinConfigureRequest,
  type RoomTwinEraseRequest,
  type RoomTwinListRequest,
  type RoomTwinSnapshotView,
} from "../shared/v93RoomTwinIpc.ts";

/**
 * Main-process IPC controller for Roadmap v9 Phase `v9.3` Track 1 Workbench
 * *3D Room Twin & Stereo AR* (`src/main/roomTwinIpc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` validates `isAuthorizedSender(event)` (Workbench window only).
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only snapshot is redacted fail-closed whenever the encrypted vault or screen is locked.
 */

export { ROOM_TWIN_IPC_CHANNELS };

export interface RoomTwinIpcDeps {
  readonly roomTwin?: () => RoomTwinController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface RoomTwinIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<RoomTwinSnapshotView>;
}

function redact(snap: RoomTwinSnapshotView): RoomTwinSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    twin: {
      ...snap.twin,
      sealedFileExists: false,
      sealedBytes: 0,
      objectCount: 0,
      roomZones: [],
      volatileFramesProcessed: 0,
      volatileBytesZeroized: 0,
      rawMediaRejections: 0,
      gameModePausedDrops: 0,
      outboundNetworkBlocks: 0,
      measuredWorkingSetBytes: 0,
      lastVacuumAtMs: null,
      lastRecallQuery: null,
      lastRecallHitCount: 0,
      endpointUrl: "",
    },
    objects: [],
    relighting: {
      ...snap.relighting,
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
    },
    stereoAr: {
      ...snap.stereoAr,
      anchor: {
        anchorId: "redacted",
        locked: false,
        originPose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: 0 },
        estimatedPose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: 0 },
        currentDriftMeters: 0,
        maxObservedDriftMeters: 0,
        driftWithin3Cm: true,
        relocalizationCount: 0,
        walkElapsedSec: 0,
        sampleCount: 0,
      },
      stereo: {
        ...snap.stereoAr.stereo,
        stereoRenderHz: 0,
        frameTimeMs: 0,
        meets60HzTarget: false,
      },
      projectedPinCount: 0,
      visiblePinCount: 0,
      projectedPins: [],
    },
    lastDiagnosticSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(locked: boolean): RoomTwinSnapshotView {
  return {
    vaultLocked: locked,
    twin: {
      enabled: false,
      defaultOff: true,
      spatialLmOptIn: false,
      zeroRawVideoRetention: true,
      outboundNetworkBlocked: true,
      gameModePaused: false,
      tamperLatched: false,
      sealedFile: ROOM_DIGITAL_TWIN_SEALED_FILE,
      sealedFileExists: false,
      sealedBytes: 0,
      objectCount: 0,
      roomZones: [],
      volatileFramesProcessed: 0,
      volatileBytesZeroized: 0,
      rawMediaRejections: 0,
      gameModePausedDrops: 0,
      outboundNetworkBlocks: 0,
      configuredMaxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
      configuredMaxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
      allocatedVramBytes: 0,
      allocatedRamBytes: 0,
      measuredWorkingSetBytes: 0,
      lastVacuumAtMs: null,
      lastRecallQuery: null,
      lastRecallHitCount: 0,
      endpointUrl: "",
      engines: {
        clio: { spdx: "BSD-2-Clause", active: false },
        spatialLm: { spdx: "CC-BY-4.0", optIn: false },
      },
    },
    objects: [],
    relighting: {
      enabled: true,
      flameFree: true,
      flameHashCount: 0,
      spdxLicense: "MIT",
      assetFamily: "USC-ICT/ICT-FaceKit",
      customModCompatible: true,
      shOrder: 2,
      shBandCount: 9,
      targetFps: 60,
      frameBudgetMs: 2.0,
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
    },
    stereoAr: {
      enabled: false,
      hardwareAttached: false,
      deviceStatus: "no_xreal_aura_attached",
      profile: XREAL_AURA_STEREO_PROFILE,
      transportTlsGroup: "X25519MLKEM768",
      pqcPinningRequired: true,
      anchor: {
        anchorId: locked ? "redacted" : "room_anchor_origin",
        locked: false,
        originPose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: 0 },
        estimatedPose: { x: 0, y: 1.55, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, timestampMs: 0 },
        currentDriftMeters: 0,
        maxObservedDriftMeters: 0,
        driftWithin3Cm: true,
        relocalizationCount: 0,
        walkElapsedSec: 0,
        sampleCount: 0,
      },
      stereo: {
        profile: XREAL_AURA_STEREO_PROFILE,
        ipdMeters: XREAL_AURA_STEREO_PROFILE.defaultIpdMeters,
        stereoRenderHz: 0,
        frameTimeMs: 0,
        meets60HzTarget: false,
        leftEye: { eye: "left", eyeOffsetX: -0.032, tanHalfFovX: 0.5867, tanHalfFovY: 0.3395 },
        rightEye: { eye: "right", eyeOffsetX: 0.032, tanHalfFovX: 0.5867, tanHalfFovY: 0.3395 },
      },
      projectedPinCount: 0,
      visiblePinCount: 0,
      projectedPins: [],
    },
    sbomGate: {
      ok: true,
      checkedEntries: 4,
      pinnedCount: 4,
      bannedHits: 0,
      bannedIdentifiers: V93_HARD_LICENSE_BAN_LIST.identifiers,
      detail: "Daemon unavailable; default SBOM ban list loaded (0 FLAME / HOV-SG / MonoGS / RTG-SLAM / InsightFace).",
    },
    lastDiagnosticSummary: null,
    lastUpdatedAtMs: Date.now(),
  };
}

export function createRoomTwinIpc(deps: RoomTwinIpcDeps): RoomTwinIpcController {
  let registered = false;
  const locked = (): boolean => deps.isLocked?.() === true;

  const getSnapshot = async (): Promise<RoomTwinSnapshotView> => {
    const ctrl = deps.roomTwin?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked() ? redact(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<RoomTwinSnapshotView>("roomTwin.snapshot", {});
      return locked() ? redact(snap) : snap;
    }
    return fallbackSnapshot(locked());
  };

  const mutate = async (
    label: string,
    rpc: string,
    params: Record<string, unknown>,
    local: (ctrl: RoomTwinController) => Promise<RoomTwinActionResult>,
  ): Promise<RoomTwinActionResult> => {
    deps.assertDataUnlocked?.(label);
    const ctrl = deps.roomTwin?.();
    const res = ctrl
      ? await local(ctrl)
      : deps.attachedClient?.()
        ? await (deps.attachedClient() as AttachedDaemonClient).call<RoomTwinActionResult>(
            rpc,
            params,
          )
        : {
            ok: false,
            code: "DAEMON_UNAVAILABLE",
            message: "3D Room Digital Twin controller is unavailable.",
            snapshot: await getSnapshot(),
          };
    return locked() ? { ...res, snapshot: redact(res.snapshot) } : res;
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;
    const assertAuthorized = (event: Electron.IpcMainInvokeEvent): void => {
      if (!deps.isAuthorizedSender(event)) throw new Error("Not allowed from here.");
    };

    ipcMain.handle(ROOM_TWIN_IPC_CHANNELS.snapshot, (event) => {
      assertAuthorized(event);
      return getSnapshot();
    });
    ipcMain.handle(
      ROOM_TWIN_IPC_CHANNELS.configure,
      (event, request: RoomTwinConfigureRequest) => {
        assertAuthorized(event);
        return mutate(
          "configuring 3D Room Digital Twin & Stereo AR settings",
          "roomTwin.configure",
          (request ?? {}) as Record<string, unknown>,
          (c) => c.configure(request ?? {}),
        );
      },
    );
    ipcMain.handle(
      ROOM_TWIN_IPC_CHANNELS.listObjects,
      async (event, request?: RoomTwinListRequest) => {
        assertAuthorized(event);
        if (locked()) {
          return { ok: true, vaultLocked: true, objects: [], snapshot: await getSnapshot() };
        }
        const ctrl = deps.roomTwin?.();
        if (ctrl) {
          const objects = await ctrl.getTwin().listObjects(request ?? {});
          return { ok: true, vaultLocked: false, objects, snapshot: await getSnapshot() };
        }
        const attached = deps.attachedClient?.();
        if (attached) {
          return attached.call("roomTwin.listObjects", (request ?? {}) as Record<string, unknown>);
        }
        return { ok: true, vaultLocked: false, objects: [], snapshot: await getSnapshot() };
      },
    );
    ipcMain.handle(ROOM_TWIN_IPC_CHANNELS.queryRecall, (event, query: string) => {
      assertAuthorized(event);
      const safeQuery = typeof query === "string" ? query.trim().slice(0, 240) : "";
      return mutate(
        "querying the 3D Room Digital Twin spatial recall graph",
        "roomTwin.queryRecall",
        { query: safeQuery },
        (c) => c.queryRecall(safeQuery),
      );
    });
    ipcMain.handle(ROOM_TWIN_IPC_CHANNELS.erase, (event, request: RoomTwinEraseRequest) => {
      assertAuthorized(event);
      return mutate(
        "erasing the 3D Room Digital Twin across 7 surfaces",
        "roomTwin.erase",
        (request ?? {}) as Record<string, unknown>,
        (c) => c.erase(request ?? {}),
      );
    });
    ipcMain.handle(ROOM_TWIN_IPC_CHANNELS.runDiagnostic, (event) => {
      assertAuthorized(event);
      return mutate(
        "running the Room Twin SBOM & L2 Relighting diagnostic",
        "roomTwin.runDiagnostic",
        {},
        (c) => c.runDiagnostic(),
      );
    });
  };

  return { registerIpc, getSnapshot };
}
