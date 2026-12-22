import type {
  WyomingAudioFormat,
  WyomingBridgeOptions,
  WyomingEvent,
  WyomingServiceInfo,
} from "../../../plugins/home-assistant-mqtt/wyoming.ts";
import type {
  HouseholdIsolationManager,
  HouseholdProfile,
  PyannoteDiarizationAdapter,
  RoomSpeakerAttribution,
} from "../household.ts";
import type {
  ListenerTokenRegistry,
  PerClientRateLimiter,
  VerifiedListenerToken,
} from "../listenerSecurity.ts";
import type { AudioRingBuffer, AudioScrubReceipt, Tier1SentinelPlane } from "../sentinelPlane.ts";
import type { Socket } from "node:net";

export type HardwareMuteState = "muted" | "unmuted" | "unknown";

export interface WyomingSatelliteRegistration {
  readonly satelliteId: string;
  readonly roomId: string;
  readonly deviceModel?: string;
  readonly rssiDbm?: number;
  readonly doaDegrees?: number | null;
  readonly hardwareMuteState?: HardwareMuteState;
  readonly speechEnergyDb?: number;
  readonly wakeWordConfidence?: number;
  readonly remoteAddress?: string;
  readonly connected?: boolean;
}

export interface WyomingSatelliteTelemetryPatch {
  readonly roomId?: string;
  readonly deviceModel?: string;
  readonly rssiDbm?: number;
  readonly doaDegrees?: number | null;
  readonly hardwareMuteState?: HardwareMuteState;
  readonly speechEnergyDb?: number;
  readonly wakeWordConfidence?: number;
  readonly connected?: boolean;
}

export interface WyomingSatelliteState {
  readonly satelliteId: string;
  readonly roomId: string;
  readonly deviceModel: string;
  readonly rssiDbm: number;
  readonly doaDegrees: number | null;
  readonly hardwareMuteState: HardwareMuteState;
  readonly unmuteConfirmed: boolean;
  readonly speechEnergyDb: number;
  readonly wakeWordConfidence: number;
  readonly remoteAddress: string | null;
  readonly connected: boolean;
  readonly registeredAtMs: number;
  readonly lastSeenAtMs: number;
  readonly lastMuteChangeAtMs: number;
  readonly bufferedBytes: number;
  readonly droppedMutedChunks: number;
  readonly scrubCount: number;
  readonly lastScrubReceipt: AudioScrubReceipt | null;
  readonly utteranceBlockedReason: string | null;
}

export type WyomingAudioRejectReason =
  | "unknown_satellite"
  | "hardware_mute_active"
  | "hardware_mute_unconfirmed";

export interface WyomingAudioChunkDecision {
  readonly accepted: boolean;
  readonly satelliteId: string;
  readonly roomId?: string;
  readonly reason?: WyomingAudioRejectReason;
  readonly bufferedBytes: number;
  readonly scrubReceipt?: AudioScrubReceipt;
}

export interface WyomingWakeDispatchCheck {
  readonly allowed: boolean;
  readonly satelliteId: string;
  readonly roomId?: string;
  readonly reason?: WyomingAudioRejectReason;
}

export type WyomingHandoffReason =
  | "initial_lock"
  | "same_satellite"
  | "handoff_promoted"
  | "failover_unmuted"
  | "forced_handoff"
  | "unknown_satellite"
  | "target_hardware_muted"
  | "target_disconnected"
  | "cooldown_active"
  | "hysteresis_hold";

export interface WyomingRoomHandoffDecision {
  readonly switched: boolean;
  readonly reason: WyomingHandoffReason;
  readonly previousRoomId: string | null;
  readonly activeRoomId: string | null;
  readonly previousSatelliteId: string | null;
  readonly activeSatelliteId: string | null;
  readonly candidateRoomId?: string;
  readonly candidateSatelliteId?: string;
  readonly scoreDelta?: number;
  readonly requiredMargin?: number;
  readonly cooldownRemainingMs?: number;
  readonly timestampMs: number;
}

export interface WyomingHardwareMuteEvent {
  readonly satelliteId: string;
  readonly roomId: string;
  readonly previousState: HardwareMuteState;
  readonly hardwareMuteState: HardwareMuteState;
  readonly unmuteConfirmed: boolean;
  readonly scrubbed: boolean;
  readonly scrubReceipt?: AudioScrubReceipt;
  readonly failoverRoomId: string | null;
  readonly timestampMs: number;
}

export interface WyomingRoomTtsTarget {
  readonly ok: true;
  readonly satelliteId: string;
  readonly roomId: string;
  readonly deviceModel: string;
}

export interface WyomingRoomTtsTargetFailure {
  readonly ok: false;
  readonly reason: string;
}

export interface WyomingRoomTtsReceipt {
  readonly delivered: boolean;
  readonly targetRoomId: string | null;
  readonly targetSatelliteId: string | null;
  readonly bytesSent: number;
  readonly chunksSent: number;
  readonly otherRoomsIsolated: boolean;
  readonly reason?: string;
}

export interface WyomingMultiRoomSnapshot {
  readonly activeRoomId: string | null;
  readonly activeSatelliteId: string | null;
  readonly lastHandoffAtMs: number | null;
  readonly handoffCooldownMs: number;
  readonly handoffHysteresisMargin: number;
  readonly satelliteCount: number;
  readonly totalMutedChunksDropped: number;
  readonly totalAudioScrubs: number;
  readonly satellites: readonly WyomingSatelliteState[];
  readonly recentHandoffs: readonly WyomingRoomHandoffDecision[];
}

export interface WyomingMultiRoomRouterOptions {
  readonly sentinelPlane?: Tier1SentinelPlane;
  readonly handoffCooldownMs?: number;
  readonly handoffHysteresisMargin?: number;
  readonly ringCapacityBytes?: number;
  readonly nowMs?: () => number;
  readonly onRoomHandoff?: (decision: WyomingRoomHandoffDecision) => void;
  readonly onHardwareMuteTransition?: (event: WyomingHardwareMuteEvent) => void;
}

export interface InternalSatelliteRecord {
  satelliteId: string;
  roomId: string;
  deviceModel: string;
  rssiDbm: number;
  doaDegrees: number | null;
  hardwareMuteState: HardwareMuteState;
  unmuteConfirmed: boolean;
  speechEnergyDb: number;
  wakeWordConfidence: number;
  remoteAddress: string | null;
  connected: boolean;
  registeredAtMs: number;
  lastSeenAtMs: number;
  lastMuteChangeAtMs: number;
  droppedMutedChunks: number;
  scrubCount: number;
  lastScrubReceipt: AudioScrubReceipt | null;
  utteranceBlockedReason: string | null;
  ring: AudioRingBuffer;
  externalScrubbers: Set<() => { bytesZeroized: number; residualNonZeroBytes: number }>;
}

export interface BoundSocketEntry {
  readonly socket: Socket;
  readonly writeEvent: (ev: WyomingEvent) => boolean;
  readonly writeEventAsync: (ev: WyomingEvent) => Promise<boolean>;
  readonly scrubPendingChunks: () => { bytesZeroized: number; residualNonZeroBytes: number };
}

export interface WyomingMultiRoomRouterLike {
  registerSatellite(input: WyomingSatelliteRegistration): WyomingSatelliteState;
  attachExternalScrubber(
    satelliteId: string,
    scrubber: () => { bytesZeroized: number; residualNonZeroBytes: number },
  ): () => void;
  markDisconnected(satelliteId: string): void;
  updateTelemetry(
    satelliteId: string,
    patch: WyomingSatelliteTelemetryPatch,
    options?: { evaluateHandoff?: boolean },
  ): {
    state: WyomingSatelliteState;
    muteEvent?: WyomingHardwareMuteEvent;
    handoff?: WyomingRoomHandoffDecision;
  };
  ingestAudioChunk(satelliteId: string, pcmChunk: Buffer | Uint8Array): WyomingAudioChunkDecision;
  canDispatchWakeOrAsr(satelliteId: string): WyomingWakeDispatchCheck;
  requestRoomHandoff(
    satelliteId: string,
    signal?: {
      rssiDbm?: number;
      speechEnergyDb?: number;
      doaDegrees?: number | null;
      wakeWordConfidence?: number;
      force?: boolean;
    },
  ): WyomingRoomHandoffDecision;
  resolveTtsTarget(options?: {
    targetRoomId?: string;
    targetSatelliteId?: string;
  }): WyomingRoomTtsTarget | WyomingRoomTtsTargetFailure;
  getSatellite(satelliteId: string): WyomingSatelliteState | null;
  getActiveRoom(): { roomId: string | null; satelliteId: string | null };
  snapshot(): WyomingMultiRoomSnapshot;
}

export type WyomingWakeDetectedCallback = (event: {
  satelliteId: string;
  roomId: string;
  wakeWord: string;
  handoff: WyomingRoomHandoffDecision;
}) => void;

export type WyomingSpeakerAttributionCallback = (event: {
  readonly satelliteId: string | null;
  readonly roomId: string;
  readonly attribution: RoomSpeakerAttribution;
  readonly profile: HouseholdProfile | null;
  readonly transcript: string;
  readonly wakeToTranscriptMs?: number;
}) => void;

export interface WyomingBridgeConnectionDeps {
  readonly router: WyomingMultiRoomRouterLike;
  readonly bus?: WyomingBridgeOptions["bus"];
  readonly info: WyomingServiceInfo;
  readonly tokenRegistry: ListenerTokenRegistry;
  readonly maxConnections: number;
  readonly maxConnectionsPerIp: number;
  readonly authTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxTtsAudioBytes: number;
  readonly maxTranscriptBytes: number;
  readonly maxSocketBackpressureBytes: number;
  readonly preAuthLimiter: PerClientRateLimiter;
  readonly controlLimiter: PerClientRateLimiter;
  readonly frameLimiter: PerClientRateLimiter;
  readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  readonly asrInstalled?: WyomingBridgeOptions["asrInstalled"];
  readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
  readonly onSatelliteEvent?: WyomingBridgeOptions["onSatelliteEvent"];
  readonly onWakeDetected?: WyomingWakeDetectedCallback;
  readonly household?: HouseholdIsolationManager;
  readonly diarization?: PyannoteDiarizationAdapter;
  readonly onSpeakerAttribution?: WyomingSpeakerAttributionCallback;
  readonly inputGate?: WyomingBridgeOptions["inputGate"];
  readonly sockets: Set<Socket>;
  readonly drainingSockets: Set<Socket>;
  readonly socketIps: Map<Socket, string>;
  readonly satelliteSockets: Map<string, BoundSocketEntry>;
  readonly isRemoteAddressAllowed: (rawAddress: string | undefined) => boolean;
  readonly normalizeHardwareMuteState: (raw: unknown) => HardwareMuteState | null;
}

export interface WyomingBridgeEventState {
  audioChunks: Buffer[];
  audioBytes: number;
  audioFormat: WyomingAudioFormat;
  pendingLanguage: string | undefined;
  boundSatelliteId: string | null;
  utteranceAbortedByMute: boolean;
  authenticated: boolean;
  verifiedToken: VerifiedListenerToken | null;
  closed: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
}

export interface WyomingBridgeEventContext {
  readonly deps: WyomingBridgeConnectionDeps;
  readonly socket: Socket;
  readonly remoteIp: string;
  readonly state: WyomingBridgeEventState;
  readonly scrubPendingChunks: () => { bytesZeroized: number; residualNonZeroBytes: number };
  readonly writeEvent: (ev: WyomingEvent) => boolean;
  readonly writeEventAsync: (ev: WyomingEvent) => Promise<boolean>;
  readonly closeSocketWithFrame: (ev: WyomingEvent) => void;
  readonly bindSatelliteFromData: (data: Record<string, unknown>) => WyomingSatelliteState | null;
}
