import type { AmbientRelightingTelemetry } from "../core/ambientRelighting.ts";
import type {
  RoomDigitalTwinStatus,
  RoomTwinObjectRecord,
  RoomTwinObservationInput,
  RoomTwinRecallResult,
} from "../core/roomDigitalTwin.ts";
import type { StereoArStatusView } from "../core/stereoArSession.ts";

/**
 * Shared IPC contract for Roadmap v9 Phase `v9.3` Track 1 Workbench
 * *3D Room Twin & Stereo AR* (`src/shared/v93RoomTwinIpc.ts`).
 *
 * Preload imports strictly `import type` from this file (with inline channel strings)
 * so `out/preload/chunks/` stays strictly empty (`0` chunks).
 */

export const ROOM_TWIN_IPC_CHANNELS = {
  snapshot: "room-twin:snapshot",
  configure: "room-twin:configure",
  listObjects: "room-twin:list-objects",
  queryRecall: "room-twin:query-recall",
  erase: "room-twin:erase",
  runDiagnostic: "room-twin:run-diagnostic",
} as const;

export interface RoomTwinSbomGateView {
  readonly ok: boolean;
  readonly checkedEntries: number;
  readonly pinnedCount: number;
  readonly bannedHits: number;
  readonly bannedIdentifiers: readonly string[];
  readonly detail: string;
}

export interface RoomTwinSnapshotView {
  readonly vaultLocked: boolean;
  readonly twin: RoomDigitalTwinStatus;
  readonly objects: readonly RoomTwinObjectRecord[];
  readonly relighting: AmbientRelightingTelemetry;
  readonly stereoAr: StereoArStatusView;
  readonly sbomGate: RoomTwinSbomGateView;
  readonly lastDiagnosticSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface RoomTwinConfigureRequest {
  readonly enabled?: boolean;
  readonly spatialLmOptIn?: boolean;
  readonly ambientRelightingEnabled?: boolean;
  readonly stereoArEnabled?: boolean;
  readonly endpointUrl?: string;
}

export interface RoomTwinListRequest {
  readonly roomZone?: string;
  readonly labelQuery?: string;
  readonly limit?: number;
}

export interface RoomTwinEraseRequest {
  readonly roomZone?: string;
  readonly objectLabel?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly wipeAll?: boolean;
  readonly reason?: string;
}

export interface RoomTwinActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly receiptId?: string | null;
  readonly receiptVerified?: boolean;
  readonly purgedRows?: number;
  readonly residualRows?: number;
  readonly recallResult?: RoomTwinRecallResult;
  readonly snapshot: RoomTwinSnapshotView;
}

export interface RoomTwinWorkbenchBridge {
  getSnapshot(): Promise<RoomTwinSnapshotView>;
  configure(request: RoomTwinConfigureRequest): Promise<RoomTwinActionResult>;
  listObjects(request?: RoomTwinListRequest): Promise<{
    readonly ok: boolean;
    readonly vaultLocked: boolean;
    readonly objects: readonly RoomTwinObjectRecord[];
    readonly snapshot: RoomTwinSnapshotView;
  }>;
  queryRecall(query: string): Promise<RoomTwinActionResult>;
  erase(request: RoomTwinEraseRequest): Promise<RoomTwinActionResult>;
  runDiagnostic(): Promise<RoomTwinActionResult>;
}

export type RoomTwinObservationUpsertRpc = RoomTwinObservationInput;
