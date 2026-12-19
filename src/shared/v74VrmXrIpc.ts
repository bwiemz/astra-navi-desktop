/**
 * Type-only IPC contract for Phase v7.4 Track 2 + Phase v8.1 Track 2 Settings surface:
 *   `Settings -> Embodiment, Spatial Memory & XR Continuity`
 *   - 0-VRAM Prosody-Coupled Co-Speech VRM Choreography (`prosodyChoreographyEnabled`,
 *     1-frame Game-Mode fallback status, `|Δ_AV| <= 30 ms` & `0 Hz` idle telemetry,
 *     opt-in BYO GestureLSM/BEAT2 gate)
 *   - 5-Endpoint Android XR Glimmer HUD Continuity (`desktop | phone | watch | room_voice_pe | xr_hud`)
 *     + fail-closed `pcOnly` high-impact exclusion guard (`shell | file_write | credential | payment`)
 *   - Phase v8.1 Track 2 OpenXR Gaze/Pinch Ambient Micro-Gesture Bus (`< 300 ms` silent HUD
 *     dismiss/snooze/confirm_safe, `>= 250 ms` dwell, `>= 0.75` confidence, reserved wrist sEMG
 *     modality tags, fail-closed `pcOnly` block counters)
 *   - Phase v8.1 Track 2 Local-Only Encrypted 3D Semantic Object-Memory SQLite Store
 *     (`spatial-object-memory.enc`, Default OFF, Zero-Raw-Video-Retention, Game-Mode Hard Pause,
 *     and 7-surface cryptographic erasure integration)
 *
 * Strictly type-only (zero runtime exports -> 0 `out/preload/chunks/`).
 */
import type { ContinuityEndpoint } from "../core/continuity.ts";
import type { ProvenanceClass } from "../core/memory.ts";
import type {
  AmbientCardAction,
  AmbientGestureModality,
  AmbientGestureModalityFamily,
} from "../core/xrAmbientGestureBus.ts";

export interface VrmChoreographySettingsView {
  readonly prosodyChoreographyEnabled: boolean;
  readonly mode:
    | "prosody-zero-vram"
    | "byo-neural-opt-in"
    | "game-mode-idle-fallback"
    | "disabled";
  readonly gameModeActive: boolean;
  readonly gameModeFallbackFrames: number;
  readonly idleSettled: boolean;
  readonly recommendedRenderHz: 0 | 60;
  readonly avSyncMaxAbsSkewMs: number;
  readonly avSyncWithin30Ms: boolean;
  readonly clippedFrames: number;
  readonly byoNeuralOptIn: boolean;
  readonly byoGestureBeat2Ack: boolean;
  readonly byoNeuralEligible: boolean;
  readonly byoNeuralReason: string;
  readonly byoMinVramGb: 16;
  readonly byoMaxPowerWatts: 40;
}

export interface XrContinuityEndpointSummary {
  readonly endpoint: ContinuityEndpoint;
  readonly priorityRank: number;
  readonly active: boolean;
  readonly fresh: boolean;
  readonly eligible: boolean;
  readonly reason: string;
  /** Redacted to `null` whenever vault is locked. */
  readonly deviceName: string | null;
}

export interface XrContinuitySettingsView {
  readonly xrHudEnabled: boolean;
  readonly endpointCount: 5;
  readonly activeEndpoint: ContinuityEndpoint;
  readonly epoch: number;
  readonly connectedWsClients: number;
  readonly endpoints: readonly XrContinuityEndpointSummary[];
  readonly pcOnlyGuardEnforced: true;
  readonly pcOnlyBlockedCategories: readonly ["shell", "file_write", "credential", "payment"];
  readonly xrPinningMode: "pre-transmit-sha256-der";
  readonly xrClientCoreModule: "station-client-core";
}

export interface SpatialBoundingBox3DView {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface SpatialObjectRecordView {
  readonly id: string;
  readonly objectLabel: string;
  readonly bbox: SpatialBoundingBox3DView;
  readonly roomZone: string;
  readonly lastSeenTs: number;
  readonly confidence: number;
  readonly provenanceClass: ProvenanceClass;
}

export interface SpatialRoomZoneSummaryView {
  readonly roomZone: string;
  readonly count: number;
  readonly latestSeenTs: number;
}

export interface SpatialMemorySettingsView {
  readonly enabled: boolean;
  readonly defaultOff: true;
  readonly zeroRawVideoRetention: true;
  readonly gameModePaused: boolean;
  readonly sealedFile: "spatial-object-memory.enc";
  readonly sealedFileExists: boolean;
  readonly retentionMs: number;
  readonly objectCount: number;
  readonly roomZones: readonly SpatialRoomZoneSummaryView[];
  readonly volatileFramesProcessed: number;
  readonly volatileBytesZeroized: number;
  readonly rawMediaRejections: number;
  readonly gameModePausedDrops: number;
  readonly lastVacuumAtMs: number | null;
}

export interface XrAmbientGestureEventView {
  readonly atMs: number;
  readonly modality: AmbientGestureModality;
  readonly modalityFamily: AmbientGestureModalityFamily;
  readonly resolvedAction: AmbientCardAction | "focus" | "rejected";
  readonly ok: boolean;
  readonly code: string;
  readonly cardId: string;
  readonly sequence: number;
  readonly latencyMs: number;
  readonly within300MsSla: boolean;
}

export interface XrAmbientGesturesView {
  readonly enabled: boolean;
  readonly minDwellMs: 250;
  readonly minConfidence: 0.75;
  readonly slaMs: 300;
  readonly supportedModalities: readonly AmbientGestureModality[];
  readonly allowedCardActions: readonly AmbientCardAction[];
  readonly totalReceived: number;
  readonly totalAccepted: number;
  readonly totalRejected: number;
  readonly pcOnlyBlockedCount: number;
  readonly replayBlockedCount: number;
  readonly lowConfidenceBlockedCount: number;
  readonly lowDwellBlockedCount: number;
  readonly debouncedCount: number;
  readonly lastLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly within300MsSla: boolean;
  readonly recentEvents: readonly XrAmbientGestureEventView[];
}

export interface VrmXrContinuityStatusView {
  readonly vaultLocked: boolean;
  readonly vrmChoreography: VrmChoreographySettingsView;
  readonly xrContinuity: XrContinuitySettingsView;
  readonly spatialMemory: SpatialMemorySettingsView;
  readonly xrAmbientGestures: XrAmbientGesturesView;
}

export interface VrmXrContinuityConfigureRequest {
  readonly prosodyChoreographyEnabled?: boolean;
  readonly byoNeuralOptIn?: boolean;
  readonly byoGestureBeat2Ack?: boolean;
  readonly xrHudEnabled?: boolean;
  readonly xrAmbientGesturesEnabled?: boolean;
  readonly spatialObjectMemoryEnabled?: boolean;
  readonly spatialRetentionDays?: number;
  readonly simulateGameMode?: boolean;
}

export interface VrmXrPresenceRequest {
  readonly active: boolean;
  readonly glassesWorn: boolean;
}

export interface VrmXrPcOnlyTestResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly code: string;
  readonly reason: string;
  readonly command: string;
  readonly status: VrmXrContinuityStatusView;
}

export interface SpatialObjectListRequest {
  readonly roomZone?: string;
  readonly labelQuery?: string;
  readonly limit?: number;
}

export interface SpatialObjectUpsertRequest {
  readonly id?: string;
  readonly objectLabel: string;
  readonly bbox: SpatialBoundingBox3DView;
  readonly roomZone: string;
  readonly confidence?: number;
  readonly lastSeenTs?: number;
  readonly provenanceClass?: ProvenanceClass;
}

export interface SpatialMemoryEraseRequest {
  readonly roomZone?: string;
  readonly objectLabel?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly wipeAll?: boolean;
  readonly reason?: string;
}

export interface SpatialMemoryEraseResult {
  readonly ok: boolean;
  readonly purgedRows: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
  readonly receiptId: string | null;
  readonly receiptVerified: boolean;
  readonly status: VrmXrContinuityStatusView;
  readonly error?: string;
}

export interface XrAmbientGestureTestRequest {
  readonly modality?: AmbientGestureModality;
  readonly cardId?: string;
  readonly requestedAction?: string;
  readonly dwellMs?: number;
  readonly confidence?: number;
  readonly command?: string;
  readonly title?: string;
  readonly pcOnly?: boolean;
}

export interface XrAmbientGestureTestResult {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly blocked: boolean;
  readonly code: string;
  readonly resolvedAction: AmbientCardAction | "focus" | "rejected";
  readonly latencyMs: number;
  readonly within300MsSla: boolean;
  readonly reason: string;
  readonly status: VrmXrContinuityStatusView;
}

export interface VrmXrContinuityBridge {
  status(): Promise<VrmXrContinuityStatusView>;
  configure(req: VrmXrContinuityConfigureRequest): Promise<{
    readonly ok: boolean;
    readonly status: VrmXrContinuityStatusView;
    readonly error?: string;
  }>;
  recordXrPresence(req: VrmXrPresenceRequest): Promise<{
    readonly ok: boolean;
    readonly activeEndpoint?: ContinuityEndpoint;
    readonly epoch?: number;
    readonly status: VrmXrContinuityStatusView;
    readonly error?: string;
  }>;
  testPcOnlyGuard(req?: { readonly command?: string }): Promise<VrmXrPcOnlyTestResult>;
  listSpatialObjects(req?: SpatialObjectListRequest): Promise<{
    readonly ok: boolean;
    readonly vaultLocked: boolean;
    readonly objects: readonly SpatialObjectRecordView[];
    readonly status: VrmXrContinuityStatusView;
  }>;
  upsertSpatialObject(req: SpatialObjectUpsertRequest): Promise<{
    readonly ok: boolean;
    readonly record?: SpatialObjectRecordView;
    readonly code?: string;
    readonly error?: string;
    readonly status: VrmXrContinuityStatusView;
  }>;
  eraseSpatialMemory(req: SpatialMemoryEraseRequest): Promise<SpatialMemoryEraseResult>;
  testAmbientGesture(req?: XrAmbientGestureTestRequest): Promise<XrAmbientGestureTestResult>;
}
