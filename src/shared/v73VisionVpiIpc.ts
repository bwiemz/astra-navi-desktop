import type {
  DeltaVisionSnapshot,
  DeltaVisionState,
} from "../core/deltaVisionEngine.ts";
import type {
  ContrastAnomalyFinding,
  VpiQuarantinedObservation,
} from "../core/vpiQuarantine.ts";

/**
 * Shared IPC contract for the Phase v7.3 Track 1 Workbench *Vision Scope & Taint* panel
 * (`src/shared/v73VisionVpiIpc.ts`).
 */

export const VISION_VPI_IPC_CHANNELS = {
  snapshot: "vision-vpi:snapshot",
  setWatching: "vision-vpi:set-watching",
  pause: "vision-vpi:pause",
  clearTaint: "vision-vpi:clear-taint",
  setGameMode: "vision-vpi:set-game-mode",
  runSelfTest: "vision-vpi:run-self-test",
} as const;

export type VisionVpiStateView = DeltaVisionState;
export type VisionVpiContrastAnomalyView = ContrastAnomalyFinding;
export type VisionVpiQuarantinedLogEntryView = VpiQuarantinedObservation;

export interface VisionVpiSnapshotView extends DeltaVisionSnapshot {
  readonly handsOff: boolean;
  readonly brainVisionTainted: boolean;
  readonly shadowIfcVisionTainted: boolean;
}

export interface VisionVpiActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: VisionVpiSnapshotView;
}

export interface VisionVpiWorkbenchBridge {
  getSnapshot(): Promise<VisionVpiSnapshotView>;
  setWatching(enabled: boolean): Promise<VisionVpiActionResult>;
  pause(reason?: string): Promise<VisionVpiActionResult>;
  clearTaint(): Promise<VisionVpiActionResult>;
  setGameMode(active: boolean, gameName?: string): Promise<VisionVpiActionResult>;
  runSelfTest(): Promise<VisionVpiActionResult>;
}
