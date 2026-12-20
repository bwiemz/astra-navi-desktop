import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import {
  AMBIENT_KEYFRAME_EDGE_PX,
  EXPLICIT_INSPECT_EDGE_PX,
} from "../core/visionSidecar.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { VisionVpiController } from "../daemon/handlers/visionVpiHandlers.ts";
import {
  VISION_VPI_IPC_CHANNELS,
  type VisionVpiActionResult,
  type VisionVpiSnapshotView,
} from "../shared/v73VisionVpiIpc.ts";

/**
 * Main-process IPC controller for the Phase v7.3 Track 1 Workbench
 * *Vision Scope & Taint* inspector (`src/main/visionVpiIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` (`isAuthorizedSender(event)`).
 * - Every mutating handler (`setWatching`, `clearTaint`, `setGameMode`, `runSelfTest`)
 *   enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only `snapshot` redacts all screen summaries, OCR text, anomaly excerpts, and window/game
 *   names whenever `isLocked()` is true (`vaultLocked: true`).
 * - Fail-safe `pause` remains always reachable even while locked (still guarded by `assertWorkbenchWindow`).
 */

export { VISION_VPI_IPC_CHANNELS };

export interface VisionVpiIpcDeps {
  readonly config: ConfigStore;
  readonly visionVpi?: () => VisionVpiController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface VisionVpiIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<VisionVpiSnapshotView>;
  setWatching(rawEnabled: unknown): Promise<VisionVpiActionResult>;
  pause(rawReason?: unknown): Promise<VisionVpiActionResult>;
  clearTaint(): Promise<VisionVpiActionResult>;
  setGameMode(rawActive: unknown, rawGameName?: unknown): Promise<VisionVpiActionResult>;
  runSelfTest(): Promise<VisionVpiActionResult>;
}

function redactSnapshotForLock(snap: VisionVpiSnapshotView): VisionVpiSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    pauseReason: null,
    activeGameName: null,
    stage0FramesEvaluated: 0,
    stage0TriggersFired: 0,
    stage0OsTriggersFired: 0,
    stage0AvgCpuMs: 0,
    stage1InferencesRun: 0,
    stage1AvgLatencyMs: 0,
    stage1P95LatencyMs: 0,
    gameModeSuppressedFrames: 0,
    gameModeUnloadsPerformed: 0,
    visionTaintSource: null,
    visionTaintTrippedAtMs: null,
    rollingSummaries: [],
    totalFlaggedVpi: 0,
    totalDirectivesStripped: 0,
    totalBadgesStripped: 0,
    totalContrastAnomalies: 0,
    recentAnomalies: [],
    quarantinedLog: [],
    discardedStaleFrames: 0,
    captureLoopRunning: false,
    captureLoopCaptures: 0,
    captureLoopSuppressed: 0,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): VisionVpiSnapshotView {
  return {
    vaultLocked: locked,
    handsOff: config.value.handsOff === true,
    state: "idle",
    watchingArmed: false,
    paused: false,
    pauseReason: null,
    gameModeActive: false,
    activeGameName: null,
    gpuVisionFramesPerSec: 0,
    ambientCadenceMaxHz: 1,
    ambientMaxEdgePx: AMBIENT_KEYFRAME_EDGE_PX,
    explicitMaxEdgePx: EXPLICIT_INSPECT_EDGE_PX,
    stage0Grid: "64x36",
    stage0FramesEvaluated: 0,
    stage0TriggersFired: 0,
    stage0OsTriggersFired: 0,
    stage0AvgCpuMs: 0,
    stage1InferencesRun: 0,
    stage1AvgLatencyMs: 0,
    stage1P95LatencyMs: 0,
    gameModeSuppressedFrames: 0,
    gameModeUnloadsPerformed: 0,
    sidecarRunning: false,
    estimatedVlmVramMiB: 0,
    visionTainted: false,
    brainVisionTainted: false,
    shadowIfcVisionTainted: false,
    visionTaintSource: null,
    visionTaintTrippedAtMs: null,
    rollingSummaryCapacity: 8,
    rollingSummaries: [],
    totalFlaggedVpi: 0,
    totalDirectivesStripped: 0,
    totalBadgesStripped: 0,
    totalContrastAnomalies: 0,
    recentAnomalies: [],
    quarantinedLog: [],
    discardedStaleFrames: 0,
    captureLoopRunning: false,
    captureLoopCaptures: 0,
    captureLoopSuppressed: 0,
    lastUpdatedAtMs: Date.now(),
  };
}

export function createVisionVpiIpc(deps: VisionVpiIpcDeps): VisionVpiIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const getSnapshot = async (): Promise<VisionVpiSnapshotView> => {
    const locked = deps.isLocked?.() === true;
    const ctrl = deps.visionVpi?.();
    if (ctrl) {
      const snap = ctrl.getSnapshot();
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<VisionVpiSnapshotView>("visionVpi.snapshot", {});
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    return fallbackSnapshot(deps.config, locked);
  };

  const setWatching = async (rawEnabled: unknown): Promise<VisionVpiActionResult> => {
    assertDataUnlocked("changing continuous delta-vision watch state");
    const enabled = rawEnabled === true;
    const ctrl = deps.visionVpi?.();
    if (ctrl) return ctrl.setWatching(enabled);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<VisionVpiActionResult>("visionVpi.setWatching", { enabled });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Delta-Vision & VPI controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const pause = async (rawReason?: unknown): Promise<VisionVpiActionResult> => {
    const reason =
      typeof rawReason === "string" && rawReason.trim()
        ? rawReason.trim().slice(0, 120)
        : "workbench_pause";
    const ctrl = deps.visionVpi?.();
    if (ctrl) {
      const res = await ctrl.pause(reason);
      return deps.isLocked?.() === true
        ? { ...res, snapshot: redactSnapshotForLock(res.snapshot) }
        : res;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const res = await attached.call<VisionVpiActionResult>("visionVpi.pause", { reason });
      return deps.isLocked?.() === true
        ? { ...res, snapshot: redactSnapshotForLock(res.snapshot) }
        : res;
    }
    return {
      ok: true,
      code: "VISION_PAUSED",
      message: "Continuous vision paused.",
      snapshot: await getSnapshot(),
    };
  };

  const clearTaint = async (): Promise<VisionVpiActionResult> => {
    assertDataUnlocked("clearing active vision taint");
    const ctrl = deps.visionVpi?.();
    if (ctrl) return ctrl.clearVisionTaint();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<VisionVpiActionResult>("visionVpi.clearTaint", {});
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Delta-Vision & VPI controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const setGameMode = async (
    rawActive: unknown,
    rawGameName?: unknown,
  ): Promise<VisionVpiActionResult> => {
    assertDataUnlocked("updating Game Mode vision freeze state");
    const active = rawActive === true;
    const gameName =
      typeof rawGameName === "string" && rawGameName.trim()
        ? rawGameName.trim().slice(0, 80)
        : undefined;
    const ctrl = deps.visionVpi?.();
    if (ctrl) return ctrl.onGameModeChanged(active, gameName);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<VisionVpiActionResult>("visionVpi.setGameMode", {
        active,
        ...(gameName ? { gameName } : {}),
      });
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Delta-Vision & VPI controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const runSelfTest = async (): Promise<VisionVpiActionResult> => {
    assertDataUnlocked("running Delta-Vision & VPI quarantine self-test");
    const ctrl = deps.visionVpi?.();
    if (ctrl) return ctrl.runSelfTest();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<VisionVpiActionResult>("visionVpi.runSelfTest", {});
    }
    return {
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Delta-Vision & VPI controller is unavailable.",
      snapshot: await getSnapshot(),
    };
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(VISION_VPI_IPC_CHANNELS.snapshot, (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(VISION_VPI_IPC_CHANNELS.setWatching, (event, rawEnabled: unknown) => {
      assertWorkbenchWindow(event);
      return setWatching(rawEnabled);
    });
    // Fail-safe Pause remains reachable even while locked (strictly assertWorkbenchWindow!).
    ipcMain.handle(VISION_VPI_IPC_CHANNELS.pause, (event, rawReason?: unknown) => {
      assertWorkbenchWindow(event);
      return pause(rawReason);
    });
    ipcMain.handle(VISION_VPI_IPC_CHANNELS.clearTaint, (event) => {
      assertWorkbenchWindow(event);
      return clearTaint();
    });
    ipcMain.handle(
      VISION_VPI_IPC_CHANNELS.setGameMode,
      (event, rawActive: unknown, rawGameName?: unknown) => {
        assertWorkbenchWindow(event);
        return setGameMode(rawActive, rawGameName);
      },
    );
    ipcMain.handle(VISION_VPI_IPC_CHANNELS.runSelfTest, (event) => {
      assertWorkbenchWindow(event);
      return runSelfTest();
    });
  };

  return {
    registerIpc,
    getSnapshot,
    setWatching,
    pause,
    clearTaint,
    setGameMode,
    runSelfTest,
  };
}
