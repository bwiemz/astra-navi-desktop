import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { performance } from "node:perf_hooks";
import {
  encodeWyomingEvent,
  WYOMING_PROTOCOL_VERSION,
  WyomingFrameParser,
  type WyomingAudioFormat,
  type WyomingBridgeOptions,
  type WyomingEvent,
  type WyomingServiceInfo,
} from "../../plugins/home-assistant-mqtt/wyoming.ts";
import type {
  HouseholdIsolationManager,
  HouseholdProfile,
  PyannoteDiarizationAdapter,
  RoomSpeakerAttribution,
} from "./household.ts";
import {
  extractBearerToken,
  isStrictLoopbackHost,
  ListenerTokenRegistry,
  normalizeClientIp,
  PerClientRateLimiter,
  scrubSecretsRecursive,
  validateListenerBindHost,
  type ListenerTokenInput,
  type VerifiedListenerToken,
} from "./listenerSecurity.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  AudioRingBuffer,
  Tier1SentinelPlane,
  type AudioScrubReceipt,
} from "./sentinelPlane.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Phase v5.2 Multi-Room Home Assistant Voice PE Manager & Electrical Hardware Mute Bridge.
 *
 * Extends Astra's M3 authenticated `WyomingBridgeServer` protocol cleanly without mutating
 * the Ed25519-signed `plugins/home-assistant-mqtt/` bundle:
 * 1. Multi-room Voice PE satellite registry (`satelliteId`, `roomId`, `deviceModel`, `rssiDbm`,
 *    `doaDegrees`, `hardwareMuteState: "muted" | "unmuted" | "unknown"`).
 * 2. Active-room handoff with anti-ping-pong hysteresis margin + cooldown timer (plus instant
 *    failover if the active satellite becomes electrically muted or disconnects).
 * 3. Fail-closed electrical hardware mute telemetry: when `hardwareMuteState === "muted"` (or
 *    transitions mid-utterance), incoming PCM chunks are immediately dropped (`accepted: false`,
 *    `reason: "hardware_mute_active"`), all buffered socket + ring PCM bytes are zeroized in
 *    place via `Tier1SentinelPlane.scrubAudioRingBuffer()` (`0` residual non-zero bytes), and
 *    wake/ASR dispatch is strictly refused until explicit electrical `"unmuted"` is confirmed.
 * 4. Room-targeted TTS reply routing delivering synthesized PCM strictly to the active/target
 *    room's connected TCP satellite socket without broadcasting to other rooms.
 */

export const HARDWARE_MUTE_STATES = ["muted", "unmuted", "unknown"] as const;
export type HardwareMuteState = (typeof HARDWARE_MUTE_STATES)[number];

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_UTTERANCE_AUDIO_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_CONNECTIONS = 24;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 8;
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_FRAMES_PER_MIN = 4_800;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TTS_AUDIO_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 32 * 1024;
const DEFAULT_MAX_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_PENDING_FRAMES = 64;
const AUTHENTICATED_PAUSE_HIGH_WATER = 64;
const AUTHENTICATED_RESUME_LOW_WATER = 32;
const AUTHENTICATED_HARD_QUEUE_CAP = 4_096;
const DEFAULT_HANDOFF_COOLDOWN_MS = 4_000;
const DEFAULT_HANDOFF_HYSTERESIS_MARGIN = 6;
const DEFAULT_RING_CAPACITY_BYTES = 64_000;
const MAX_HANDOFF_HISTORY = 100;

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

function normalizeSafeId(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new Error(`Invalid Wyoming ${label}: expected non-empty string.`);
  }
  const clean = raw.trim();
  if (!SAFE_ID_RE.test(clean)) {
    throw new Error(`Invalid Wyoming ${label} "${withoutSecrets(raw).slice(0, 48)}".`);
  }
  return clean;
}

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function normalizeDoa(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const wrapped = ((value % 360) + 360) % 360;
  return Number(wrapped.toFixed(2));
}

export function normalizeHardwareMuteState(raw: unknown): HardwareMuteState | null {
  if (typeof raw === "boolean") {
    return raw ? "muted" : "unmuted";
  }
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "muted" || clean === "true" || clean === "on" || clean === "1") {
      return "muted";
    }
    if (clean === "unmuted" || clean === "false" || clean === "off" || clean === "0") {
      return "unmuted";
    }
    if (clean === "unknown") {
      return "unknown";
    }
  }
  return null;
}

interface InternalSatelliteRecord {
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

function computeSatelliteScore(rec: InternalSatelliteRecord): number {
  return rec.rssiDbm + rec.speechEnergyDb * 0.5 + rec.wakeWordConfidence * 15;
}

function toPublicState(rec: InternalSatelliteRecord): WyomingSatelliteState {
  return {
    satelliteId: rec.satelliteId,
    roomId: rec.roomId,
    deviceModel: rec.deviceModel,
    rssiDbm: rec.rssiDbm,
    doaDegrees: rec.doaDegrees,
    hardwareMuteState: rec.hardwareMuteState,
    unmuteConfirmed: rec.unmuteConfirmed,
    speechEnergyDb: rec.speechEnergyDb,
    wakeWordConfidence: rec.wakeWordConfidence,
    remoteAddress: rec.remoteAddress,
    connected: rec.connected,
    registeredAtMs: rec.registeredAtMs,
    lastSeenAtMs: rec.lastSeenAtMs,
    lastMuteChangeAtMs: rec.lastMuteChangeAtMs,
    bufferedBytes: rec.ring.bytesFilled,
    droppedMutedChunks: rec.droppedMutedChunks,
    scrubCount: rec.scrubCount,
    lastScrubReceipt: rec.lastScrubReceipt,
    utteranceBlockedReason: rec.utteranceBlockedReason,
  };
}

/**
 * Multi-room Home Assistant Voice PE router enforcing anti-ping-pong room handoff
 * and fail-closed electrical hardware mute audio scrubbing via `Tier1SentinelPlane`.
 */
export class WyomingMultiRoomRouter {
  readonly sentinelPlane: Tier1SentinelPlane;
  readonly handoffCooldownMs: number;
  readonly handoffHysteresisMargin: number;
  private readonly ringCapacityBytes: number;
  private readonly nowMs: () => number;
  private readonly onRoomHandoff?: (decision: WyomingRoomHandoffDecision) => void;
  private readonly onHardwareMuteTransition?: (event: WyomingHardwareMuteEvent) => void;

  private readonly satellites = new Map<string, InternalSatelliteRecord>();
  private activeSatelliteId: string | null = null;
  private lastHandoffAtMs: number | null = null;
  private readonly handoffHistory: WyomingRoomHandoffDecision[] = [];
  private totalMutedChunksDropped = 0;
  private totalAudioScrubs = 0;

  constructor(options: WyomingMultiRoomRouterOptions = {}) {
    this.sentinelPlane = options.sentinelPlane ?? new Tier1SentinelPlane();
    this.handoffCooldownMs = Math.trunc(
      clampFinite(options.handoffCooldownMs, DEFAULT_HANDOFF_COOLDOWN_MS, 0, 3_600_000),
    );
    this.handoffHysteresisMargin = clampFinite(
      options.handoffHysteresisMargin,
      DEFAULT_HANDOFF_HYSTERESIS_MARGIN,
      0,
      200,
    );
    this.ringCapacityBytes = Math.trunc(
      clampFinite(
        options.ringCapacityBytes,
        DEFAULT_RING_CAPACITY_BYTES,
        4_096,
        MAX_UTTERANCE_AUDIO_BYTES,
      ),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onRoomHandoff = options.onRoomHandoff;
    this.onHardwareMuteTransition = options.onHardwareMuteTransition;
  }

  private ringAttachmentId(satelliteId: string): string {
    return `wyoming-sat:${satelliteId}`;
  }

  private recordHandoff(decision: WyomingRoomHandoffDecision): WyomingRoomHandoffDecision {
    this.handoffHistory.push(decision);
    if (this.handoffHistory.length > MAX_HANDOFF_HISTORY) {
      this.handoffHistory.shift();
    }
    if (decision.switched) {
      this.onRoomHandoff?.(decision);
    }
    return decision;
  }

  /** Registers or updates a Voice PE satellite and binds its zeroizable PCM ring to `SentinelPlane`. */
  registerSatellite(input: WyomingSatelliteRegistration): WyomingSatelliteState {
    const satelliteId = normalizeSafeId(input?.satelliteId, "satelliteId");
    const roomId = normalizeSafeId(input?.roomId, "roomId");
    const now = this.nowMs();
    const existing = this.satellites.get(satelliteId);
    // Preserve existing hardwareMuteState on re-registration when omitted (NEVER silently unmute!).
    const muteState: HardwareMuteState =
      input.hardwareMuteState === undefined
        ? (existing?.hardwareMuteState ?? "unmuted")
        : (normalizeHardwareMuteState(input.hardwareMuteState) ?? "unknown");
    const unmuteConfirmed =
      input.hardwareMuteState === undefined && existing
        ? existing.unmuteConfirmed
        : muteState === "unmuted";

    const ring = existing?.ring ?? new AudioRingBuffer(this.ringCapacityBytes);
    this.sentinelPlane.attachAudioBuffer(this.ringAttachmentId(satelliteId), ring);

    const rec: InternalSatelliteRecord = {
      satelliteId,
      roomId,
      deviceModel: (input.deviceModel?.trim() || existing?.deviceModel || "Home Assistant Voice PE").slice(0, 80),
      rssiDbm: clampFinite(input.rssiDbm, existing?.rssiDbm ?? -60, -120, 0),
      doaDegrees:
        input.doaDegrees !== undefined
          ? normalizeDoa(input.doaDegrees)
          : (existing?.doaDegrees ?? null),
      hardwareMuteState: muteState,
      unmuteConfirmed,
      speechEnergyDb: clampFinite(input.speechEnergyDb, existing?.speechEnergyDb ?? 0, -100, 100),
      wakeWordConfidence: clampFinite(input.wakeWordConfidence, existing?.wakeWordConfidence ?? 0, 0, 1),
      remoteAddress: input.remoteAddress ?? existing?.remoteAddress ?? null,
      connected: input.connected ?? true,
      registeredAtMs: existing?.registeredAtMs ?? now,
      lastSeenAtMs: now,
      lastMuteChangeAtMs: existing?.hardwareMuteState !== muteState ? now : (existing?.lastMuteChangeAtMs ?? now),
      droppedMutedChunks: existing?.droppedMutedChunks ?? 0,
      scrubCount: existing?.scrubCount ?? 0,
      lastScrubReceipt: existing?.lastScrubReceipt ?? null,
      utteranceBlockedReason:
        muteState === "muted"
          ? "hardware_mute_active"
          : muteState === "unknown"
            ? "hardware_mute_unconfirmed"
            : null,
      ring,
      externalScrubbers: existing?.externalScrubbers ?? new Set(),
    };

    this.satellites.set(satelliteId, rec);

    if (muteState !== "unmuted") {
      this.scrubSatelliteBuffers(rec, `register_${muteState}`);
    } else if (this.activeSatelliteId === null && rec.connected) {
      this.activeSatelliteId = satelliteId;
      this.lastHandoffAtMs = now;
      this.recordHandoff({
        switched: true,
        reason: "initial_lock",
        previousRoomId: null,
        activeRoomId: rec.roomId,
        previousSatelliteId: null,
        activeSatelliteId: rec.satelliteId,
        candidateRoomId: rec.roomId,
        candidateSatelliteId: rec.satelliteId,
        timestampMs: now,
      });
    }

    return toPublicState(rec);
  }

  /** Attaches a per-socket raw PCM chunk scrubber invoked synchronously on hardware mute. */
  attachExternalScrubber(
    satelliteId: string,
    scrubber: () => { bytesZeroized: number; residualNonZeroBytes: number },
  ): () => void {
    const rec = this.satellites.get(satelliteId);
    if (!rec) return () => undefined;
    rec.externalScrubbers.add(scrubber);
    return () => {
      rec.externalScrubbers.delete(scrubber);
    };
  }

  /** Unregisters a satellite, zeroizing and detaching its PCM ring buffer immediately. */
  unregisterSatellite(satelliteId: string): boolean {
    const rec = this.satellites.get(satelliteId);
    if (!rec) return false;
    this.scrubSatelliteBuffers(rec, "unregister_satellite");
    this.sentinelPlane.detachAudioBuffer(this.ringAttachmentId(satelliteId));
    this.satellites.delete(satelliteId);
    if (this.activeSatelliteId === satelliteId) {
      this.failoverActiveRoom(satelliteId, rec.roomId);
    }
    return true;
  }

  /** Marks a satellite disconnected (scrubbing buffered audio and failing over active room if needed). */
  markDisconnected(satelliteId: string): void {
    const rec = this.satellites.get(satelliteId);
    if (!rec) return;
    rec.connected = false;
    rec.lastSeenAtMs = this.nowMs();
    this.scrubSatelliteBuffers(rec, "satellite_disconnected");
    if (this.activeSatelliteId === satelliteId) {
      this.failoverActiveRoom(satelliteId, rec.roomId);
    }
  }

  private failoverActiveRoom(previousSatelliteId: string, previousRoomId: string): string | null {
    const now = this.nowMs();
    let best: InternalSatelliteRecord | null = null;
    let bestScore = -Infinity;
    for (const candidate of this.satellites.values()) {
      if (candidate.satelliteId === previousSatelliteId) continue;
      if (!candidate.connected) continue;
      if (candidate.hardwareMuteState !== "unmuted" || !candidate.unmuteConfirmed) continue;
      const score = computeSatelliteScore(candidate);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best) {
      this.activeSatelliteId = best.satelliteId;
      this.lastHandoffAtMs = now;
      this.recordHandoff({
        switched: true,
        reason: "failover_unmuted",
        previousRoomId,
        activeRoomId: best.roomId,
        previousSatelliteId,
        activeSatelliteId: best.satelliteId,
        candidateRoomId: best.roomId,
        candidateSatelliteId: best.satelliteId,
        timestampMs: now,
      });
      return best.roomId;
    }
    this.activeSatelliteId = null;
    return null;
  }

  private scrubSatelliteBuffers(rec: InternalSatelliteRecord, reason: string): AudioScrubReceipt {
    let extraZeroized = 0;
    let extraResidual = 0;
    for (const scrubFn of rec.externalScrubbers) {
      try {
        const res = scrubFn();
        extraZeroized += res.bytesZeroized;
        extraResidual += res.residualNonZeroBytes;
      } catch {
        // Continue scrubbing remaining buffers fail-closed.
      }
    }
    const baseReceipt = this.sentinelPlane.scrubAudioRingBuffer(
      `wyoming:${rec.satelliteId}:${reason}`,
    );
    const mergedReceipt: AudioScrubReceipt = {
      ...baseReceipt,
      totalBytesZeroized: baseReceipt.totalBytesZeroized + extraZeroized,
      residualNonZeroBytes: baseReceipt.residualNonZeroBytes + extraResidual,
      verifiedZeroResidual: baseReceipt.residualNonZeroBytes + extraResidual === 0,
    };
    rec.scrubCount += 1;
    rec.lastScrubReceipt = mergedReceipt;
    this.totalAudioScrubs += 1;
    return mergedReceipt;
  }

  /**
   * Handles electrical hardware mute switch telemetry from a Voice PE satellite.
   * Fail-closed: `"muted"` or `"unknown"` immediately scrubs all buffered PCM via
   * `Tier1SentinelPlane.scrubAudioRingBuffer()` and locks out wake/ASR until explicit `"unmuted"`.
   */
  reportHardwareMute(
    satelliteId: string,
    state: HardwareMuteState,
    source = "hardware_switch",
  ): WyomingHardwareMuteEvent {
    const rec = this.satellites.get(satelliteId);
    if (!rec) {
      throw new Error(`Unknown Wyoming satellite "${withoutSecrets(String(satelliteId)).slice(0, 48)}".`);
    }
    const safeState: HardwareMuteState = normalizeHardwareMuteState(state) ?? "unknown";
    const now = this.nowMs();
    const previousState = rec.hardwareMuteState;
    rec.hardwareMuteState = safeState;
    rec.lastSeenAtMs = now;
    if (previousState !== safeState) {
      rec.lastMuteChangeAtMs = now;
    }

    let scrubReceipt: AudioScrubReceipt | undefined;
    let scrubbed = false;
    let failoverRoomId: string | null = null;

    if (safeState === "muted") {
      rec.unmuteConfirmed = false;
      rec.utteranceBlockedReason = "hardware_mute_active";
      scrubReceipt = this.scrubSatelliteBuffers(rec, `hardware_mute_active:${source}`);
      scrubbed = true;
      if (this.activeSatelliteId === satelliteId) {
        failoverRoomId = this.failoverActiveRoom(satelliteId, rec.roomId);
      }
    } else if (safeState === "unknown") {
      rec.unmuteConfirmed = false;
      rec.utteranceBlockedReason = "hardware_mute_unconfirmed";
      scrubReceipt = this.scrubSatelliteBuffers(rec, `hardware_mute_unknown:${source}`);
      scrubbed = true;
      if (this.activeSatelliteId === satelliteId) {
        failoverRoomId = this.failoverActiveRoom(satelliteId, rec.roomId);
      }
    } else {
      rec.unmuteConfirmed = true;
      rec.utteranceBlockedReason = null;
    }

    const event: WyomingHardwareMuteEvent = {
      satelliteId: rec.satelliteId,
      roomId: rec.roomId,
      previousState,
      hardwareMuteState: safeState,
      unmuteConfirmed: rec.unmuteConfirmed,
      scrubbed,
      ...(scrubReceipt ? { scrubReceipt } : {}),
      failoverRoomId,
      timestampMs: now,
    };
    this.onHardwareMuteTransition?.(event);
    return event;
  }

  /** Updates acoustic/signal telemetry and optionally evaluates room handoff. */
  updateTelemetry(
    satelliteId: string,
    patch: WyomingSatelliteTelemetryPatch,
    options: { evaluateHandoff?: boolean } = {},
  ): {
    state: WyomingSatelliteState;
    muteEvent?: WyomingHardwareMuteEvent;
    handoff?: WyomingRoomHandoffDecision;
  } {
    const rec = this.satellites.get(satelliteId);
    if (!rec) {
      throw new Error(`Unknown Wyoming satellite "${withoutSecrets(satelliteId).slice(0, 48)}".`);
    }
    rec.lastSeenAtMs = this.nowMs();
    if (patch.roomId !== undefined) rec.roomId = normalizeSafeId(patch.roomId, "roomId");
    if (patch.deviceModel !== undefined && patch.deviceModel.trim()) {
      rec.deviceModel = patch.deviceModel.trim().slice(0, 80);
    }
    if (patch.rssiDbm !== undefined) rec.rssiDbm = clampFinite(patch.rssiDbm, rec.rssiDbm, -120, 0);
    if (patch.doaDegrees !== undefined) rec.doaDegrees = normalizeDoa(patch.doaDegrees);
    if (patch.speechEnergyDb !== undefined) {
      rec.speechEnergyDb = clampFinite(patch.speechEnergyDb, rec.speechEnergyDb, -100, 100);
    }
    if (patch.wakeWordConfidence !== undefined) {
      rec.wakeWordConfidence = clampFinite(patch.wakeWordConfidence, rec.wakeWordConfidence, 0, 1);
    }
    if (patch.connected !== undefined) rec.connected = patch.connected;

    let muteEvent: WyomingHardwareMuteEvent | undefined;
    if (patch.hardwareMuteState !== undefined) {
      muteEvent = this.reportHardwareMute(satelliteId, patch.hardwareMuteState, "telemetry");
    }

    let handoff: WyomingRoomHandoffDecision | undefined;
    if (options.evaluateHandoff === true) {
      handoff = this.requestRoomHandoff(satelliteId);
    }

    return {
      state: toPublicState(rec),
      ...(muteEvent ? { muteEvent } : {}),
      ...(handoff ? { handoff } : {}),
    };
  }

  /**
   * Evaluates and gates an incoming PCM audio chunk from a satellite.
   * If `hardwareMuteState === "muted"` (or unconfirmed), IMMEDIATELY drops the chunk,
   * scrubs any buffered audio via `SentinelPlane`, and returns `{ accepted: false, reason }`.
   */
  ingestAudioChunk(
    satelliteId: string,
    pcmChunk: Buffer | Uint8Array,
  ): WyomingAudioChunkDecision {
    const rec = this.satellites.get(satelliteId);
    if (!rec) {
      return {
        accepted: false,
        satelliteId,
        reason: "unknown_satellite",
        bufferedBytes: 0,
      };
    }
    rec.lastSeenAtMs = this.nowMs();

    if (rec.hardwareMuteState === "muted") {
      rec.droppedMutedChunks += 1;
      this.totalMutedChunksDropped += 1;
      const scrubReceipt =
        rec.ring.bytesFilled > 0 || rec.ring.countNonZeroBytes() > 0
          ? this.scrubSatelliteBuffers(rec, "chunk_while_muted")
          : undefined;
      return {
        accepted: false,
        satelliteId: rec.satelliteId,
        roomId: rec.roomId,
        reason: "hardware_mute_active",
        bufferedBytes: 0,
        ...(scrubReceipt ? { scrubReceipt } : {}),
      };
    }

    if (rec.hardwareMuteState !== "unmuted" || !rec.unmuteConfirmed) {
      rec.droppedMutedChunks += 1;
      this.totalMutedChunksDropped += 1;
      const scrubReceipt =
        rec.ring.bytesFilled > 0 || rec.ring.countNonZeroBytes() > 0
          ? this.scrubSatelliteBuffers(rec, "chunk_while_unconfirmed")
          : undefined;
      return {
        accepted: false,
        satelliteId: rec.satelliteId,
        roomId: rec.roomId,
        reason: "hardware_mute_unconfirmed",
        bufferedBytes: 0,
        ...(scrubReceipt ? { scrubReceipt } : {}),
      };
    }

    if (pcmChunk.byteLength > 0) {
      rec.ring.write(pcmChunk);
      this.sentinelPlane.ingestAudioFrame(pcmChunk);
    }
    return {
      accepted: true,
      satelliteId: rec.satelliteId,
      roomId: rec.roomId,
      bufferedBytes: rec.ring.bytesFilled,
    };
  }

  /** Checks whether wake-word or ASR dispatch is permitted for a satellite (strictly fail-closed on mute). */
  canDispatchWakeOrAsr(satelliteId: string): WyomingWakeDispatchCheck {
    const rec = this.satellites.get(satelliteId);
    if (!rec) {
      return { allowed: false, satelliteId, reason: "unknown_satellite" };
    }
    if (rec.hardwareMuteState === "muted") {
      return {
        allowed: false,
        satelliteId: rec.satelliteId,
        roomId: rec.roomId,
        reason: "hardware_mute_active",
      };
    }
    if (rec.hardwareMuteState !== "unmuted" || !rec.unmuteConfirmed) {
      return {
        allowed: false,
        satelliteId: rec.satelliteId,
        roomId: rec.roomId,
        reason: "hardware_mute_unconfirmed",
      };
    }
    return {
      allowed: true,
      satelliteId: rec.satelliteId,
      roomId: rec.roomId,
    };
  }

  /**
   * Evaluates an active-room handoff request with anti-ping-pong hysteresis margin and cooldown.
   */
  requestRoomHandoff(
    satelliteId: string,
    signal: {
      rssiDbm?: number;
      speechEnergyDb?: number;
      doaDegrees?: number | null;
      wakeWordConfidence?: number;
      force?: boolean;
    } = {},
  ): WyomingRoomHandoffDecision {
    const now = this.nowMs();
    const candidate = this.satellites.get(satelliteId);
    const active = this.activeSatelliteId ? (this.satellites.get(this.activeSatelliteId) ?? null) : null;

    if (!candidate) {
      return this.recordHandoff({
        switched: false,
        reason: "unknown_satellite",
        previousRoomId: active?.roomId ?? null,
        activeRoomId: active?.roomId ?? null,
        previousSatelliteId: active?.satelliteId ?? null,
        activeSatelliteId: active?.satelliteId ?? null,
        candidateSatelliteId: satelliteId,
        timestampMs: now,
      });
    }

    if (signal.rssiDbm !== undefined) {
      candidate.rssiDbm = clampFinite(signal.rssiDbm, candidate.rssiDbm, -120, 0);
    }
    if (signal.speechEnergyDb !== undefined) {
      candidate.speechEnergyDb = clampFinite(signal.speechEnergyDb, candidate.speechEnergyDb, -100, 100);
    }
    if (signal.doaDegrees !== undefined) {
      candidate.doaDegrees = normalizeDoa(signal.doaDegrees);
    }
    if (signal.wakeWordConfidence !== undefined) {
      candidate.wakeWordConfidence = clampFinite(
        signal.wakeWordConfidence,
        candidate.wakeWordConfidence,
        0,
        1,
      );
    }
    candidate.lastSeenAtMs = now;

    if (candidate.hardwareMuteState !== "unmuted" || !candidate.unmuteConfirmed) {
      return this.recordHandoff({
        switched: false,
        reason: "target_hardware_muted",
        previousRoomId: active?.roomId ?? null,
        activeRoomId: active?.roomId ?? null,
        previousSatelliteId: active?.satelliteId ?? null,
        activeSatelliteId: active?.satelliteId ?? null,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        timestampMs: now,
      });
    }

    if (!candidate.connected) {
      return this.recordHandoff({
        switched: false,
        reason: "target_disconnected",
        previousRoomId: active?.roomId ?? null,
        activeRoomId: active?.roomId ?? null,
        previousSatelliteId: active?.satelliteId ?? null,
        activeSatelliteId: active?.satelliteId ?? null,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        timestampMs: now,
      });
    }

    if (!active) {
      this.activeSatelliteId = candidate.satelliteId;
      this.lastHandoffAtMs = now;
      return this.recordHandoff({
        switched: true,
        reason: "initial_lock",
        previousRoomId: null,
        activeRoomId: candidate.roomId,
        previousSatelliteId: null,
        activeSatelliteId: candidate.satelliteId,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        timestampMs: now,
      });
    }

    if (active.satelliteId === candidate.satelliteId) {
      return {
        switched: false,
        reason: "same_satellite",
        previousRoomId: active.roomId,
        activeRoomId: active.roomId,
        previousSatelliteId: active.satelliteId,
        activeSatelliteId: active.satelliteId,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        scoreDelta: 0,
        timestampMs: now,
      };
    }

    // Immediate failover if current active satellite is muted or disconnected.
    if (!active.connected || active.hardwareMuteState !== "unmuted" || !active.unmuteConfirmed) {
      this.activeSatelliteId = candidate.satelliteId;
      this.lastHandoffAtMs = now;
      return this.recordHandoff({
        switched: true,
        reason: "failover_unmuted",
        previousRoomId: active.roomId,
        activeRoomId: candidate.roomId,
        previousSatelliteId: active.satelliteId,
        activeSatelliteId: candidate.satelliteId,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        timestampMs: now,
      });
    }

    const scoreDelta = Number(
      (computeSatelliteScore(candidate) - computeSatelliteScore(active)).toFixed(2),
    );

    if (signal.force === true) {
      this.activeSatelliteId = candidate.satelliteId;
      this.lastHandoffAtMs = now;
      return this.recordHandoff({
        switched: true,
        reason: "forced_handoff",
        previousRoomId: active.roomId,
        activeRoomId: candidate.roomId,
        previousSatelliteId: active.satelliteId,
        activeSatelliteId: candidate.satelliteId,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        scoreDelta,
        timestampMs: now,
      });
    }

    // Anti-ping-pong cooldown guard
    if (this.lastHandoffAtMs !== null) {
      const elapsed = now - this.lastHandoffAtMs;
      if (elapsed < this.handoffCooldownMs) {
        return this.recordHandoff({
          switched: false,
          reason: "cooldown_active",
          previousRoomId: active.roomId,
          activeRoomId: active.roomId,
          previousSatelliteId: active.satelliteId,
          activeSatelliteId: active.satelliteId,
          candidateRoomId: candidate.roomId,
          candidateSatelliteId: candidate.satelliteId,
          scoreDelta,
          requiredMargin: this.handoffHysteresisMargin,
          cooldownRemainingMs: this.handoffCooldownMs - elapsed,
          timestampMs: now,
        });
      }
    }

    // Anti-ping-pong hysteresis margin guard
    if (scoreDelta < this.handoffHysteresisMargin) {
      return this.recordHandoff({
        switched: false,
        reason: "hysteresis_hold",
        previousRoomId: active.roomId,
        activeRoomId: active.roomId,
        previousSatelliteId: active.satelliteId,
        activeSatelliteId: active.satelliteId,
        candidateRoomId: candidate.roomId,
        candidateSatelliteId: candidate.satelliteId,
        scoreDelta,
        requiredMargin: this.handoffHysteresisMargin,
        timestampMs: now,
      });
    }

    this.activeSatelliteId = candidate.satelliteId;
    this.lastHandoffAtMs = now;
    return this.recordHandoff({
      switched: true,
      reason: "handoff_promoted",
      previousRoomId: active.roomId,
      activeRoomId: candidate.roomId,
      previousSatelliteId: active.satelliteId,
      activeSatelliteId: candidate.satelliteId,
      candidateRoomId: candidate.roomId,
      candidateSatelliteId: candidate.satelliteId,
      scoreDelta,
      requiredMargin: this.handoffHysteresisMargin,
      timestampMs: now,
    });
  }

  /** Resolves the exact target satellite for a room-targeted TTS reply. */
  resolveTtsTarget(
    options: { targetRoomId?: string; targetSatelliteId?: string } = {},
  ): WyomingRoomTtsTarget | WyomingRoomTtsTargetFailure {
    if (options.targetSatelliteId) {
      const rec = this.satellites.get(options.targetSatelliteId);
      if (!rec) {
        return { ok: false, reason: `Unknown target satellite "${options.targetSatelliteId}".` };
      }
      if (!rec.connected) {
        return { ok: false, reason: `Target satellite "${rec.satelliteId}" is disconnected.` };
      }
      return {
        ok: true,
        satelliteId: rec.satelliteId,
        roomId: rec.roomId,
        deviceModel: rec.deviceModel,
      };
    }

    if (options.targetRoomId) {
      const targetRoom = options.targetRoomId.trim();
      let best: InternalSatelliteRecord | null = null;
      let bestScore = -Infinity;
      for (const rec of this.satellites.values()) {
        if (!rec.connected || rec.roomId !== targetRoom) continue;
        const score = computeSatelliteScore(rec);
        if (score > bestScore) {
          bestScore = score;
          best = rec;
        }
      }
      if (!best) {
        return { ok: false, reason: `No connected satellite available in room "${targetRoom}".` };
      }
      return {
        ok: true,
        satelliteId: best.satelliteId,
        roomId: best.roomId,
        deviceModel: best.deviceModel,
      };
    }

    const active = this.activeSatelliteId ? this.satellites.get(this.activeSatelliteId) : null;
    if (active && active.connected) {
      return {
        ok: true,
        satelliteId: active.satelliteId,
        roomId: active.roomId,
        deviceModel: active.deviceModel,
      };
    }
    return { ok: false, reason: "No active connected Wyoming room satellite available." };
  }

  getSatellite(satelliteId: string): WyomingSatelliteState | null {
    const rec = this.satellites.get(satelliteId);
    return rec ? toPublicState(rec) : null;
  }

  listSatellites(): WyomingSatelliteState[] {
    return [...this.satellites.values()].map(toPublicState);
  }

  getActiveRoom(): { roomId: string | null; satelliteId: string | null } {
    const active = this.activeSatelliteId ? this.satellites.get(this.activeSatelliteId) : null;
    return {
      roomId: active?.roomId ?? null,
      satelliteId: active?.satelliteId ?? null,
    };
  }

  snapshot(): WyomingMultiRoomSnapshot {
    const active = this.getActiveRoom();
    return {
      activeRoomId: active.roomId,
      activeSatelliteId: active.satelliteId,
      lastHandoffAtMs: this.lastHandoffAtMs,
      handoffCooldownMs: this.handoffCooldownMs,
      handoffHysteresisMargin: this.handoffHysteresisMargin,
      satelliteCount: this.satellites.size,
      totalMutedChunksDropped: this.totalMutedChunksDropped,
      totalAudioScrubs: this.totalAudioScrubs,
      satellites: this.listSatellites(),
      recentHandoffs: [...this.handoffHistory],
    };
  }
}

// ─── Multi-Room TCP Wyoming Bridge Server ─────────────────────────────────────

export interface WyomingMultiRoomBridgeOptions extends WyomingBridgeOptions {
  /** Shared multi-room router instance (created automatically when omitted). */
  readonly router?: WyomingMultiRoomRouter;
  /** Optional Tier-1 SentinelPlane for sub-100ms in-place PCM scrubbing on electrical mute. */
  readonly sentinelPlane?: Tier1SentinelPlane;
  readonly handoffCooldownMs?: number;
  readonly handoffHysteresisMargin?: number;
  readonly nowMs?: () => number;
  /** Optional wake-word callback invoked ONLY when satellite is electrically unmuted. */
  readonly onWakeDetected?: (event: {
    satelliteId: string;
    roomId: string;
    wakeWord: string;
    handoff: WyomingRoomHandoffDecision;
  }) => void;
  /** Optional household isolation manager for CPU-only CAM++/Fbank room speaker attribution. */
  readonly household?: HouseholdIsolationManager;
  /** Optional opt-in `CC-BY-4.0` pyannote multi-speaker diarizer. */
  readonly diarization?: PyannoteDiarizationAdapter;
  /** Optional structured attribution callback emitted per Wyoming room utterance. */
  readonly onSpeakerAttribution?: (event: {
    readonly satelliteId: string | null;
    readonly roomId: string;
    readonly attribution: RoomSpeakerAttribution;
    readonly profile: HouseholdProfile | null;
    readonly transcript: string;
    readonly wakeToTranscriptMs?: number;
  }) => void;
}

/** Converts interleaved signed PCM16LE bytes into mono `Float32Array` in `[-1, 1]`. */
function pcm16LeToMonoFloat32(pcm: Buffer, channels = 1): Float32Array {
  const ch = Math.max(1, Math.trunc(channels));
  const frameStride = ch * 2;
  const frameCount = Math.floor(pcm.length / frameStride);
  const out = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const base = i * frameStride;
    for (let c = 0; c < ch; c += 1) {
      sum += pcm.readInt16LE(base + c * 2) / 32_768;
    }
    out[i] = sum / ch;
  }
  return out;
}

interface BoundSocketEntry {
  readonly socket: Socket;
  readonly writeEvent: (ev: WyomingEvent) => boolean;
  readonly writeEventAsync: (ev: WyomingEvent) => Promise<boolean>;
  readonly scrubPendingChunks: () => { bytesZeroized: number; residualNonZeroBytes: number };
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Multi-room authenticated Wyoming TCP server bridging multiple Home Assistant Voice PE
 * satellites with room handoff hysteresis, fail-closed electrical hardware mute audio
 * scrubbing, and room-isolated TTS delivery.
 */
export class WyomingMultiRoomBridgeServer {
  readonly router: WyomingMultiRoomRouter;
  private readonly host: string;
  private readonly lanOptIn: boolean;
  private readonly requestedPort: number;
  private readonly bus?: WyomingBridgeOptions["bus"];
  private readonly info: WyomingServiceInfo;
  private readonly tokenRegistry: ListenerTokenRegistry;
  private readonly maxConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly authTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxTtsAudioBytes: number;
  private readonly maxTranscriptBytes: number;
  private readonly maxSocketBackpressureBytes: number;
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly controlLimiter: PerClientRateLimiter;
  private readonly frameLimiter: PerClientRateLimiter;
  private readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  private readonly asrInstalled?: WyomingBridgeOptions["asrInstalled"];
  private readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
  private readonly onSatelliteEvent?: WyomingBridgeOptions["onSatelliteEvent"];
  private readonly onWakeDetected?: WyomingMultiRoomBridgeOptions["onWakeDetected"];
  private readonly household?: HouseholdIsolationManager;
  private readonly diarization?: PyannoteDiarizationAdapter;
  private readonly onSpeakerAttribution?: WyomingMultiRoomBridgeOptions["onSpeakerAttribution"];
  private readonly inputGate?: WyomingBridgeOptions["inputGate"];

  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly drainingSockets = new Set<Socket>();
  private readonly socketIps = new Map<Socket, string>();
  private readonly satelliteSockets = new Map<string, BoundSocketEntry>();

  constructor(options: WyomingMultiRoomBridgeOptions = {}) {
    const rawHost = (options.host ?? "127.0.0.1").trim();
    this.lanOptIn = options.lanOptIn ?? false;
    const bindCheck = validateListenerBindHost("wyoming", rawHost, { lanOptIn: this.lanOptIn });
    if (!bindCheck.ok) {
      throw new Error(`Refused non-LAN Wyoming bind host "${rawHost}": ${bindCheck.reason}`);
    }
    this.host = bindCheck.host;
    this.requestedPort = options.port ?? 10_700;

    const tokenEntries: ListenerTokenInput[] = [];
    for (const entry of options.tokens ?? []) {
      tokenEntries.push(typeof entry === "string" ? { token: entry } : entry);
    }
    if (options.authToken?.trim()) {
      tokenEntries.push({
        id: "wyoming_primary",
        label: "Wyoming Auth Token",
        token: options.authToken.trim(),
      });
    }
    if (options.psk?.trim()) {
      tokenEntries.push({
        id: "wyoming_psk",
        label: "Wyoming PSK",
        token: options.psk.trim(),
      });
    }
    if (tokenEntries.length === 0) {
      throw new Error(
        "WyomingMultiRoomBridgeServer requires an explicit non-empty authToken, psk, or tokens list.",
      );
    }
    this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, {
      defaultScopes: ["wyoming:satellite"],
    });

    this.router =
      options.router ??
      new WyomingMultiRoomRouter({
        ...(options.sentinelPlane ? { sentinelPlane: options.sentinelPlane } : {}),
        ...(options.handoffCooldownMs !== undefined
          ? { handoffCooldownMs: options.handoffCooldownMs }
          : {}),
        ...(options.handoffHysteresisMargin !== undefined
          ? { handoffHysteresisMargin: options.handoffHysteresisMargin }
          : {}),
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      });

    this.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS));
    this.maxConnectionsPerIp = Math.max(
      1,
      Math.trunc(options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP),
    );
    this.authTimeoutMs = Math.max(50, Math.trunc(options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS));
    this.idleTimeoutMs = Math.max(50, Math.trunc(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    this.requestTimeoutMs = Math.max(
      50,
      Math.trunc(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    );
    this.maxResponseBytes = Math.max(
      1024,
      Math.trunc(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
    );
    this.maxTtsAudioBytes = Math.max(
      1024,
      Math.trunc(options.maxTtsAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES),
    );
    this.maxTranscriptBytes = Math.max(
      256,
      Math.trunc(options.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES),
    );
    this.maxSocketBackpressureBytes = Math.max(
      1024,
      Math.trunc(options.maxSocketBackpressureBytes ?? DEFAULT_MAX_BACKPRESSURE_BYTES),
    );

    const rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    const maxFramesPerMinute = Math.max(
      rateLimitPerMinute,
      Math.trunc(options.maxFramesPerMinute ?? DEFAULT_MAX_FRAMES_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(rateLimitPerMinute, 30),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.controlLimiter = new PerClientRateLimiter({
      limit: rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.frameLimiter = new PerClientRateLimiter({
      limit: maxFramesPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });

    this.bus = options.bus;
    this.info = {
      name: options.info?.name ?? "Astra Navi Multi-Room Wyoming Bridge",
      description:
        options.info?.description ??
        "Local-first multi-room Wyoming ASR/TTS/Voice PE satellite bridge with electrical hardware mute enforcement.",
      version: options.info?.version ?? WYOMING_PROTOCOL_VERSION,
      languages: options.info?.languages ?? ["en", "ja", "zh"],
      voices: options.info?.voices ?? [
        { name: "astra", languages: ["en", "ja", "zh"], description: "Astra Navi voice" },
      ],
      wakeWords: options.info?.wakeWords ?? ["astra"],
      asrModel: options.info?.asrModel ?? {
        name: "astra-multilingual-asr",
        description: "Speech recognition supplied by the host of this bridge",
      },
    };
    this.onTranscribe = options.onTranscribe;
    this.asrInstalled = options.asrInstalled;
    this.onSynthesize = options.onSynthesize;
    this.onSatelliteEvent = options.onSatelliteEvent;
    this.onWakeDetected = options.onWakeDetected;
    this.household = options.household;
    this.diarization = options.diarization;
    this.onSpeakerAttribution = options.onSpeakerAttribution;
    this.inputGate = options.inputGate;
  }

  isRemoteAddressAllowed(rawAddress: string | undefined): boolean {
    const remoteIp = normalizeClientIp(rawAddress);
    if (!remoteIp || remoteIp === "unknown") return false;
    if (!this.lanOptIn) return isStrictLoopbackHost(remoteIp);
    return isStrictLoopbackHost(remoteIp) || isPrivateLanHost(remoteIp);
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo | null;
      return { host: this.host, port: addr?.port ?? this.requestedPort };
    }
    const server = createServer((socket) => this.handleConnection(socket));
    server.maxConnections = this.maxConnections;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo;
    return { host: this.host, port: addr.port };
  }

  address(): { host: string; port: number } | null {
    if (!this.server) return null;
    const addr = this.server.address() as AddressInfo | null;
    return addr ? { host: this.host, port: addr.port } : null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const satId of [...this.satelliteSockets.keys()]) {
      this.router.markDisconnected(satId);
    }
    this.satelliteSockets.clear();
    for (const socket of this.sockets) socket.destroy();
    for (const socket of this.drainingSockets) socket.destroy();
    this.sockets.clear();
    this.drainingSockets.clear();
    this.socketIps.clear();
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /**
   * Routes a TTS reply strictly to the targeted (or currently active) room's TCP satellite socket.
   * Never broadcasts audio to other connected rooms.
   */
  async dispatchRoomTts(request: {
    text: string;
    targetRoomId?: string;
    targetSatelliteId?: string;
    voice?: string;
    language?: string;
    audioPcm?: Buffer;
    format?: WyomingAudioFormat;
  }): Promise<WyomingRoomTtsReceipt> {
    const text = request.text.trim();
    if (!text && !request.audioPcm) {
      return {
        delivered: false,
        targetRoomId: null,
        targetSatelliteId: null,
        bytesSent: 0,
        chunksSent: 0,
        otherRoomsIsolated: true,
        reason: "TTS dispatch requires non-empty text or PCM audio.",
      };
    }

    const target = this.router.resolveTtsTarget({
      ...(request.targetRoomId ? { targetRoomId: request.targetRoomId } : {}),
      ...(request.targetSatelliteId ? { targetSatelliteId: request.targetSatelliteId } : {}),
    });
    if (!target.ok) {
      return {
        delivered: false,
        targetRoomId: null,
        targetSatelliteId: null,
        bytesSent: 0,
        chunksSent: 0,
        otherRoomsIsolated: true,
        reason: target.reason,
      };
    }

    const bound = this.satelliteSockets.get(target.satelliteId);
    if (!bound || bound.socket.destroyed || !bound.socket.writable) {
      return {
        delivered: false,
        targetRoomId: target.roomId,
        targetSatelliteId: target.satelliteId,
        bytesSent: 0,
        chunksSent: 0,
        otherRoomsIsolated: true,
        reason: `No writable TCP connection for satellite "${target.satelliteId}".`,
      };
    }

    let audioPcm: Buffer;
    let format: WyomingAudioFormat;
    if (request.audioPcm) {
      audioPcm = request.audioPcm;
      format = request.format ?? { rate: 24_000, width: 2, channels: 1 };
    } else if (this.onSynthesize) {
      const synth = await withDeadline(
        this.onSynthesize(text, {
          ...(request.voice ? { voice: request.voice } : {}),
          ...(request.language ? { language: request.language } : {}),
          remoteAddress: normalizeClientIp(bound.socket.remoteAddress),
        }),
        this.requestTimeoutMs,
        "Wyoming room TTS synthesis timed out.",
      );
      audioPcm = synth.audioPcm;
      format = synth.format;
    } else {
      audioPcm = Buffer.from(text, "utf8");
      format = request.format ?? { rate: 24_000, width: 2, channels: 1 };
    }

    if (audioPcm.length > this.maxTtsAudioBytes) {
      return {
        delivered: false,
        targetRoomId: target.roomId,
        targetSatelliteId: target.satelliteId,
        bytesSent: 0,
        chunksSent: 0,
        otherRoomsIsolated: true,
        reason: "Synthesized room TTS audio exceeded maximum allowed bytes.",
      };
    }

    const started = await bound.writeEventAsync({
      type: "audio-start",
      data: {
        rate: format.rate,
        width: format.width,
        channels: format.channels,
        roomId: target.roomId,
        satelliteId: target.satelliteId,
        text,
      },
    });
    if (!started) {
      return {
        delivered: false,
        targetRoomId: target.roomId,
        targetSatelliteId: target.satelliteId,
        bytesSent: 0,
        chunksSent: 0,
        otherRoomsIsolated: true,
        reason: "Failed to write audio-start frame to target satellite.",
      };
    }

    let chunksSent = 0;
    const chunkSize = 16_384;
    for (let off = 0; off < audioPcm.length; off += chunkSize) {
      const slice = audioPcm.subarray(off, Math.min(audioPcm.length, off + chunkSize));
      const ok = await bound.writeEventAsync({
        type: "audio-chunk",
        data: {
          rate: format.rate,
          width: format.width,
          channels: format.channels,
          roomId: target.roomId,
          satelliteId: target.satelliteId,
        },
        payload: slice,
      });
      if (!ok) {
        return {
          delivered: false,
          targetRoomId: target.roomId,
          targetSatelliteId: target.satelliteId,
          bytesSent: off,
          chunksSent,
          otherRoomsIsolated: true,
          reason: "Socket backpressure or write failure while streaming room TTS.",
        };
      }
      chunksSent += 1;
    }

    await bound.writeEventAsync({
      type: "audio-stop",
      data: { roomId: target.roomId, satelliteId: target.satelliteId },
    });

    return {
      delivered: true,
      targetRoomId: target.roomId,
      targetSatelliteId: target.satelliteId,
      bytesSent: audioPcm.length,
      chunksSent,
      otherRoomsIsolated: true,
    };
  }

  private transcriberUsable(): boolean {
    try {
      return this.asrInstalled?.() ?? true;
    } catch {
      return false;
    }
  }

  private buildInfoEvent(): WyomingEvent {
    const attribution = {
      name: "Astra Navi",
      url: "https://github.com/bwiemz/astra-navi-desktop",
    };
    const canTranscribe = this.onTranscribe !== undefined && this.transcriberUsable();
    const snap = this.router.snapshot();
    return {
      type: "info",
      data: {
        asr: [
          {
            name: "astra-asr",
            description: this.info.description,
            installed: canTranscribe,
            version: this.info.version,
            attribution,
            models: [
              {
                name: this.info.asrModel?.name ?? "astra-multilingual-asr",
                description: this.info.asrModel?.description ?? "",
                installed: canTranscribe,
                version: this.info.version,
                attribution,
                languages: [...this.info.languages],
              },
            ],
          },
        ],
        tts: [
          {
            name: "astra-tts",
            description: this.info.description,
            installed: true,
            version: this.info.version,
            attribution,
            voices: (this.info.voices ?? []).map((v) => ({
              name: v.name,
              description: v.description ?? v.name,
              installed: true,
              version: this.info.version,
              attribution,
              languages: [...v.languages],
            })),
          },
        ],
        satellite: {
          name: this.info.name,
          description: this.info.description,
          installed: true,
          version: this.info.version,
          attribution,
          area: snap.activeRoomId ?? "lan-home",
          active_wake_words: [...(this.info.wakeWords ?? [])],
          multi_room: true,
          hardware_mute_fail_closed: true,
          active_room_id: snap.activeRoomId,
          active_satellite_id: snap.activeSatelliteId,
          connected_satellites: snap.satelliteCount,
        },
      },
    };
  }

  private handleConnection(socket: Socket): void {
    const remoteIp = normalizeClientIp(socket.remoteAddress);
    if (!this.isRemoteAddressAllowed(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    if (this.sockets.size >= this.maxConnections) {
      socket.destroy();
      return;
    }
    let ipConnCount = 0;
    for (const ip of this.socketIps.values()) {
      if (ip === remoteIp) ipConnCount += 1;
    }
    if (ipConnCount >= this.maxConnectionsPerIp) {
      socket.destroy();
      return;
    }

    const connRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
    if (!connRate.allowed) {
      this.drainingSockets.add(socket);
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const finishDrain = (): void => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        this.drainingSockets.delete(socket);
      };
      socket.once("close", finishDrain);
      socket.on("error", () => {
        finishDrain();
        if (!socket.destroyed) socket.destroy();
      });
      if (!socket.destroyed && socket.writable) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          if (!socket.destroyed) socket.destroy();
        }, 250);
        drainTimer.unref?.();
        try {
          socket.end(
            encodeWyomingEvent({
              type: "error",
              data: { code: "rate_limited", text: "Wyoming connection rate limit exceeded." },
            }),
          );
        } catch {
          finishDrain();
          socket.destroy();
        }
      } else {
        finishDrain();
        socket.destroy();
      }
      return;
    }

    this.sockets.add(socket);
    this.socketIps.set(socket, remoteIp);

    const parser = new WyomingFrameParser();
    let audioChunks: Buffer[] = [];
    let audioBytes = 0;
    let audioFormat: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 };
    let pendingLanguage: string | undefined;
    let boundSatelliteId: string | null = null;
    let detachScrubber: (() => void) | null = null;
    let utteranceAbortedByMute = false;
    let authenticated = false;
    let verifiedToken: VerifiedListenerToken | null = null;
    let closed = false;
    const queuedEvents: WyomingEvent[] = [];
    let drainingQueue = false;
    let pausedForBackpressure = false;
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let forceDestroyTimer: ReturnType<typeof setTimeout> | null = null;

    const scrubPendingChunks = (): { bytesZeroized: number; residualNonZeroBytes: number } => {
      let bytesZeroized = 0;
      let residualNonZeroBytes = 0;
      for (const buf of audioChunks) {
        buf.fill(0);
        bytesZeroized += buf.byteLength;
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] !== 0) residualNonZeroBytes += 1;
        }
      }
      audioChunks = [];
      audioBytes = 0;
      return { bytesZeroized, residualNonZeroBytes };
    };

    const writeEvent = (ev: WyomingEvent): boolean => {
      if (socket.destroyed || !socket.writable) return false;
      if (socket.writableLength > this.maxSocketBackpressureBytes) {
        closed = true;
        socket.destroy();
        return false;
      }
      const encoded = encodeWyomingEvent(ev);
      if (encoded.length > this.maxResponseBytes) {
        if (ev.type !== "error") {
          const errBuf = encodeWyomingEvent({
            type: "error",
            data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
          });
          if (errBuf.length <= this.maxResponseBytes) socket.write(errBuf);
        }
        return false;
      }
      socket.write(encoded);
      return true;
    };

    const waitForDrain = (): Promise<boolean> =>
      new Promise<boolean>((resolveDrain) => {
        if (closed || socket.destroyed || !socket.writable) {
          resolveDrain(false);
          return;
        }
        let settled = false;
        const finish = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.off("drain", onDrain);
          socket.off("close", onFail);
          socket.off("error", onFail);
          resolveDrain(ok);
        };
        const onDrain = (): void => finish(!closed && !socket.destroyed && socket.writable);
        const onFail = (): void => finish(false);
        const timer = setTimeout(() => finish(false), this.requestTimeoutMs);
        timer.unref?.();
        socket.once("drain", onDrain);
        socket.once("close", onFail);
        socket.once("error", onFail);
      });

    const writeEventAsync = async (ev: WyomingEvent): Promise<boolean> => {
      if (closed || socket.destroyed || !socket.writable) return false;
      const encoded = encodeWyomingEvent(ev);
      if (encoded.length > this.maxResponseBytes) {
        if (ev.type !== "error") {
          const errBuf = encodeWyomingEvent({
            type: "error",
            data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
          });
          if (errBuf.length <= this.maxResponseBytes) socket.write(errBuf);
        }
        return false;
      }
      if (socket.writableLength >= this.maxSocketBackpressureBytes) {
        if (!(await waitForDrain())) return false;
      }
      if (closed || socket.destroyed || !socket.writable) return false;
      const ok = socket.write(encoded);
      if (!ok && socket.writableLength >= Math.floor(this.maxSocketBackpressureBytes / 2)) {
        if (!(await waitForDrain())) return false;
      }
      return true;
    };

    const cleanup = (): void => {
      closed = true;
      scrubPendingChunks();
      detachScrubber?.();
      detachScrubber = null;
      if (boundSatelliteId) {
        const entry = this.satelliteSockets.get(boundSatelliteId);
        if (entry?.socket === socket) {
          this.satelliteSockets.delete(boundSatelliteId);
          this.router.markDisconnected(boundSatelliteId);
        }
        boundSatelliteId = null;
      }
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (forceDestroyTimer) {
        clearTimeout(forceDestroyTimer);
        forceDestroyTimer = null;
      }
      this.sockets.delete(socket);
      this.socketIps.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    const closeSocketWithFrame = (ev: WyomingEvent): void => {
      if (closed) return;
      closed = true;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (!socket.destroyed && socket.writable) {
        if (!forceDestroyTimer) {
          forceDestroyTimer = setTimeout(() => {
            forceDestroyTimer = null;
            if (!socket.destroyed) socket.destroy();
          }, 250);
          forceDestroyTimer.unref?.();
        }
        try {
          socket.end(encodeWyomingEvent(ev));
        } catch {
          if (forceDestroyTimer) {
            clearTimeout(forceDestroyTimer);
            forceDestroyTimer = null;
          }
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
    };

    authTimer = setTimeout(() => {
      if (!authenticated && !closed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "auth_timeout", text: "Wyoming authentication timed out." },
        });
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    socket.setTimeout(this.idleTimeoutMs);
    socket.on("timeout", () => {
      closed = true;
      socket.destroy();
    });

    const extractAuthCandidate = (data?: Record<string, unknown>): string | null => {
      if (!data) return null;
      for (const field of ["token", "authToken", "psk", "bearerToken"]) {
        const val = data[field];
        if (typeof val === "string" && val.trim().length > 0) return val.trim();
      }
      const authz = data["authorization"];
      if (typeof authz === "string") return extractBearerToken(authz);
      return null;
    };

    const bindSatelliteFromData = (data: Record<string, unknown>): WyomingSatelliteState | null => {
      const satIdRaw =
        typeof data["satelliteId"] === "string"
          ? data["satelliteId"]
          : typeof data["satellite_id"] === "string"
            ? data["satellite_id"]
            : boundSatelliteId;
      const roomIdRaw =
        typeof data["roomId"] === "string"
          ? data["roomId"]
          : typeof data["room_id"] === "string"
            ? data["room_id"]
            : typeof data["area"] === "string"
              ? data["area"]
              : undefined;
      if (!satIdRaw || !roomIdRaw) return null;
      const muteRaw =
        data["hardwareMuteState"] ?? data["hardware_mute_state"] ?? data["hardwareMute"] ?? data["muted"];
      // When omitted on re-registration, pass undefined so `registerSatellite` preserves existing mute state;
      // fail closed to "unknown" if a supplied non-undefined mute field cannot be parsed.
      const parsedMute: HardwareMuteState | undefined =
        muteRaw === undefined ? undefined : (normalizeHardwareMuteState(muteRaw) ?? "unknown");
      const existingOwner = this.satelliteSockets.get(satIdRaw.trim());
      if (existingOwner && existingOwner.socket !== socket && !existingOwner.socket.destroyed) {
        return null;
      }
      const state = this.router.registerSatellite({
        satelliteId: satIdRaw,
        roomId: roomIdRaw,
        deviceModel:
          typeof data["deviceModel"] === "string"
            ? data["deviceModel"]
            : typeof data["device_model"] === "string"
              ? data["device_model"]
              : "Home Assistant Voice PE",
        rssiDbm: typeof data["rssiDbm"] === "number" ? data["rssiDbm"] : typeof data["rssi_dbm"] === "number" ? data["rssi_dbm"] : -60,
        doaDegrees:
          typeof data["doaDegrees"] === "number"
            ? data["doaDegrees"]
            : typeof data["doa_degrees"] === "number"
              ? data["doa_degrees"]
              : null,
        ...(parsedMute !== undefined ? { hardwareMuteState: parsedMute } : {}),
        speechEnergyDb:
          typeof data["speechEnergyDb"] === "number" ? data["speechEnergyDb"] : undefined,
        wakeWordConfidence:
          typeof data["wakeWordConfidence"] === "number" ? data["wakeWordConfidence"] : undefined,
        remoteAddress: remoteIp,
        connected: true,
      });
      detachScrubber?.();
      boundSatelliteId = state.satelliteId;
      detachScrubber = this.router.attachExternalScrubber(state.satelliteId, scrubPendingChunks);
      this.satelliteSockets.set(state.satelliteId, {
        socket,
        writeEvent,
        writeEventAsync,
        scrubPendingChunks,
      });
      return state;
    };

    const processEvent = async (ev: WyomingEvent): Promise<void> => {
      if (closed) return;

      if (!authenticated) {
        const preAuthRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
        if (!preAuthRate.allowed) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Wyoming authentication rate limit exceeded." },
          });
          return;
        }
        if (ev.type !== "auth" && ev.type !== "authenticate") {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Wyoming authentication required." },
          });
          return;
        }
        const candidate = extractAuthCandidate(ev.data);
        const verified = this.tokenRegistry.verify(candidate);
        if (!verified) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Invalid Wyoming authentication credentials." },
          });
          return;
        }
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        authenticated = true;
        verifiedToken = verified;
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verified.id },
        });
        return;
      }

      if (ev.type === "auth" || ev.type === "authenticate") {
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verifiedToken?.id ?? "unknown" },
        });
        return;
      }

      const clientKey = `ip:${remoteIp}|tok:${verifiedToken?.id ?? "unknown"}`;
      const limiter = ev.type === "audio-chunk" ? this.frameLimiter : this.controlLimiter;
      const rate = limiter.consume(clientKey);
      if (!rate.allowed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "rate_limited", text: "Wyoming rate limit exceeded." },
        });
        return;
      }

      if (ev.type !== "describe" && ev.type !== "ping" && ev.type !== "hardware-mute" && ev.type !== "satellite-mute") {
        const blockedReason = this.inputGate?.() ?? null;
        if (blockedReason !== null) {
          scrubPendingChunks();
          writeEvent({
            type: "error",
            data: { code: "blocked", text: withoutSecrets(blockedReason) },
          });
          return;
        }
      }

      this.onSatelliteEvent?.(ev, remoteIp);
      if (this.bus) {
        this.bus.emit({
          source: "mqtt",
          topic: `wyoming/${ev.type}`,
          payload: {
            type: ev.type,
            remoteIp,
            ...(boundSatelliteId ? { satelliteId: boundSatelliteId } : {}),
            data: scrubSecretsRecursive(ev.data ?? {}, withoutSecrets),
            payloadBytes: ev.payload?.length ?? 0,
          },
        });
      }

      switch (ev.type) {
        case "describe": {
          writeEvent(this.buildInfoEvent());
          return;
        }
        case "ping": {
          writeEvent({
            type: "pong",
            data: ev.data?.["text"] ? { text: String(ev.data["text"]) } : {},
          });
          return;
        }
        case "satellite-register":
        case "satellite-info": {
          const registered = bindSatelliteFromData(ev.data ?? {});
          if (!registered) {
            writeEvent({
              type: "error",
              data: {
                code: "invalid_satellite",
                text: "satellite-register requires valid satelliteId and roomId.",
              },
            });
            return;
          }
          const active = this.router.getActiveRoom();
          writeEvent({
            type: "satellite-registered",
            data: {
              satelliteId: registered.satelliteId,
              roomId: registered.roomId,
              deviceModel: registered.deviceModel,
              hardwareMuteState: registered.hardwareMuteState,
              activeRoomId: active.roomId,
              activeSatelliteId: active.satelliteId,
            },
          });
          return;
        }
        case "hardware-mute":
        case "satellite-mute":
        case "satellite-telemetry": {
          const data = ev.data ?? {};
          const requestedSatId =
            typeof data["satelliteId"] === "string"
              ? data["satelliteId"]
              : typeof data["satellite_id"] === "string"
                ? data["satellite_id"]
                : null;
          if (boundSatelliteId && requestedSatId && requestedSatId !== boundSatelliteId) {
            writeEvent({
              type: "error",
              data: {
                code: "satellite_mismatch",
                text: "Refused cross-satellite telemetry/mute spoofing from another socket.",
              },
            });
            return;
          }
          const satId = requestedSatId ?? boundSatelliteId;
          if (!satId) {
            writeEvent({
              type: "error",
              data: { code: "unknown_satellite", text: "Register satellite before reporting telemetry." },
            });
            return;
          }
          const owner = this.satelliteSockets.get(satId);
          if (owner && owner.socket !== socket && !owner.socket.destroyed) {
            writeEvent({
              type: "error",
              data: {
                code: "satellite_mismatch",
                text: "Refused telemetry/mute update for a satellite owned by another active socket.",
              },
            });
            return;
          }
          const muteRaw =
            data["hardwareMuteState"] ?? data["hardware_mute_state"] ?? data["hardwareMute"] ?? data["muted"];
          const isExplicitMuteFrame = ev.type === "hardware-mute" || ev.type === "satellite-mute";
          // Fail closed to "unknown" (scrubbing audio & locking capture) whenever a hardware-mute /
          // satellite-mute frame omits or sends an unparseable mute value!
          const parsedMute =
            muteRaw === undefined
              ? isExplicitMuteFrame
                ? "unknown"
                : null
              : (normalizeHardwareMuteState(muteRaw) ?? "unknown");
          const t0 = performance.now();
          const updated = this.router.updateTelemetry(
            satId,
            {
              ...(typeof data["rssiDbm"] === "number"
                ? { rssiDbm: data["rssiDbm"] }
                : typeof data["rssi_dbm"] === "number"
                  ? { rssiDbm: data["rssi_dbm"] }
                  : {}),
              ...(typeof data["doaDegrees"] === "number"
                ? { doaDegrees: data["doaDegrees"] }
                : typeof data["doa_degrees"] === "number"
                  ? { doaDegrees: data["doa_degrees"] }
                  : {}),
              ...(typeof data["speechEnergyDb"] === "number"
                ? { speechEnergyDb: data["speechEnergyDb"] }
                : {}),
              ...(typeof data["wakeWordConfidence"] === "number"
                ? { wakeWordConfidence: data["wakeWordConfidence"] }
                : {}),
              ...(parsedMute ? { hardwareMuteState: parsedMute } : {}),
            },
            { evaluateHandoff: ev.type === "satellite-telemetry" && data["requestHandoff"] === true },
          );
          if (parsedMute === "muted" || parsedMute === "unknown") {
            utteranceAbortedByMute = true;
          } else if (parsedMute === "unmuted") {
            utteranceAbortedByMute = false;
          }
          writeEvent({
            type: "hardware-mute-ack",
            data: {
              satelliteId: updated.state.satelliteId,
              roomId: updated.state.roomId,
              hardwareMuteState: updated.state.hardwareMuteState,
              unmuteConfirmed: updated.state.unmuteConfirmed,
              scrubbed: updated.muteEvent?.scrubbed === true,
              residualNonZeroBytes: updated.muteEvent?.scrubReceipt?.residualNonZeroBytes ?? 0,
              totalBytesZeroized: updated.muteEvent?.scrubReceipt?.totalBytesZeroized ?? 0,
              latencyMs: Number((performance.now() - t0).toFixed(4)),
              activeRoomId: this.router.getActiveRoom().roomId,
              ...(updated.handoff ? { handoff: updated.handoff } : {}),
            },
          });
          return;
        }
        case "detect":
        case "wake": {
          const data = ev.data ?? {};
          const requestedSatId =
            typeof data["satelliteId"] === "string"
              ? data["satelliteId"]
              : typeof data["satellite_id"] === "string"
                ? data["satellite_id"]
                : null;
          if (boundSatelliteId && requestedSatId && requestedSatId !== boundSatelliteId) {
            writeEvent({
              type: "error",
              data: {
                code: "satellite_mismatch",
                text: "Refused cross-satellite wake event from another socket.",
              },
            });
            return;
          }
          const satId = requestedSatId ?? boundSatelliteId;
          if (!satId) {
            writeEvent({
              type: "error",
              data: { code: "unknown_satellite", text: "Satellite must register before wake detection." },
            });
            return;
          }
          const wakeOwner = this.satelliteSockets.get(satId);
          if (wakeOwner && wakeOwner.socket !== socket && !wakeOwner.socket.destroyed) {
            writeEvent({
              type: "error",
              data: {
                code: "satellite_mismatch",
                text: "Refused wake event for a satellite owned by another active socket.",
              },
            });
            return;
          }
          const gate = this.router.canDispatchWakeOrAsr(satId);
          if (!gate.allowed) {
            writeEvent({
              type: "error",
              data: {
                code: gate.reason ?? "hardware_mute_active",
                accepted: false,
                reason: gate.reason ?? "hardware_mute_active",
                satelliteId: satId,
                roomId: gate.roomId ?? null,
                text: "Wake/ASR refused: electrical hardware mute is active or unconfirmed.",
              },
            });
            return;
          }
          const handoff = this.router.requestRoomHandoff(satId, {
            ...(typeof data["rssiDbm"] === "number" ? { rssiDbm: data["rssiDbm"] } : {}),
            ...(typeof data["speechEnergyDb"] === "number"
              ? { speechEnergyDb: data["speechEnergyDb"] }
              : {}),
            ...(typeof data["doaDegrees"] === "number" ? { doaDegrees: data["doaDegrees"] } : {}),
            ...(typeof data["wakeWordConfidence"] === "number"
              ? { wakeWordConfidence: data["wakeWordConfidence"] }
              : {}),
            ...(data["force"] === true ? { force: true } : {}),
          });
          const wakeWord = typeof data["name"] === "string" ? data["name"] : "astra";
          this.onWakeDetected?.({
            satelliteId: satId,
            roomId: gate.roomId ?? "",
            wakeWord,
            handoff,
          });
          writeEvent({
            type: "detection",
            data: {
              accepted: true,
              name: wakeWord,
              satelliteId: satId,
              roomId: gate.roomId,
              activeRoomId: handoff.activeRoomId,
              activeSatelliteId: handoff.activeSatelliteId,
              handoffSwitched: handoff.switched,
              handoffReason: handoff.reason,
            },
          });
          return;
        }
        case "transcribe": {
          scrubPendingChunks();
          utteranceAbortedByMute = false;
          if (boundSatelliteId) {
            const gate = this.router.canDispatchWakeOrAsr(boundSatelliteId);
            if (!gate.allowed) {
              utteranceAbortedByMute = true;
              writeEvent({
                type: "error",
                data: {
                  code: gate.reason ?? "hardware_mute_active",
                  accepted: false,
                  reason: gate.reason ?? "hardware_mute_active",
                  satelliteId: boundSatelliteId,
                  roomId: gate.roomId ?? null,
                  text: "Transcribe refused: electrical hardware mute is active.",
                },
              });
              return;
            }
          }
          pendingLanguage =
            typeof ev.data?.["language"] === "string" ? ev.data["language"] : undefined;
          return;
        }
        case "audio-start": {
          scrubPendingChunks();
          utteranceAbortedByMute = false;
          if (boundSatelliteId) {
            const gate = this.router.canDispatchWakeOrAsr(boundSatelliteId);
            if (!gate.allowed) {
              utteranceAbortedByMute = true;
              writeEvent({
                type: "error",
                data: {
                  code: gate.reason ?? "hardware_mute_active",
                  accepted: false,
                  reason: gate.reason ?? "hardware_mute_active",
                  satelliteId: boundSatelliteId,
                  roomId: gate.roomId ?? null,
                  text: "Audio capture refused: electrical hardware mute is active.",
                },
              });
              return;
            }
          }
          audioFormat = {
            rate: Number(ev.data?.["rate"] ?? 16_000) || 16_000,
            width: Number(ev.data?.["width"] ?? 2) || 2,
            channels: Number(ev.data?.["channels"] ?? 1) || 1,
          };
          return;
        }
        case "audio-chunk": {
          if (boundSatelliteId) {
            const decision = this.router.ingestAudioChunk(
              boundSatelliteId,
              ev.payload ?? Buffer.alloc(0),
            );
            if (!decision.accepted) {
              utteranceAbortedByMute = true;
              scrubPendingChunks();
              writeEvent({
                type: "error",
                data: {
                  code: decision.reason ?? "hardware_mute_active",
                  accepted: false,
                  reason: decision.reason ?? "hardware_mute_active",
                  satelliteId: boundSatelliteId,
                  roomId: decision.roomId ?? null,
                  residualNonZeroBytes: decision.scrubReceipt?.residualNonZeroBytes ?? 0,
                  text: "Dropped audio chunk: electrical hardware mute is active.",
                },
              });
              return;
            }
          }
          if (ev.payload && ev.payload.length > 0) {
            if (audioBytes + ev.payload.length > MAX_UTTERANCE_AUDIO_BYTES) {
              scrubPendingChunks();
              writeEvent({
                type: "error",
                data: {
                  code: "audio_too_large",
                  text: "Satellite utterance audio exceeded maximum buffer size.",
                },
              });
              return;
            }
            audioChunks.push(Buffer.from(ev.payload));
            audioBytes += ev.payload.length;
          }
          return;
        }
        case "audio-stop": {
          if (boundSatelliteId) {
            const gate = this.router.canDispatchWakeOrAsr(boundSatelliteId);
            if (utteranceAbortedByMute || !gate.allowed) {
              const scrubRes = scrubPendingChunks();
              utteranceAbortedByMute = false;
              writeEvent({
                type: "error",
                data: {
                  code: gate.reason ?? "hardware_mute_active",
                  accepted: false,
                  reason: gate.reason ?? "hardware_mute_active",
                  satelliteId: boundSatelliteId,
                  roomId: gate.roomId ?? null,
                  residualNonZeroBytes: scrubRes.residualNonZeroBytes,
                  text: "ASR dispatch refused: utterance interrupted or blocked by electrical hardware mute.",
                },
              });
              return;
            }
          }
          const combined = Buffer.concat(audioChunks);
          scrubPendingChunks();
          if (!this.onTranscribe) {
            combined.fill(0);
            writeEvent({
              type: "error",
              data: {
                code: "not_available",
                text: "This bridge has no speech recognition, so the audio was not transcribed.",
              },
            });
            return;
          }
          const boundState = boundSatelliteId ? this.router.getSatellite(boundSatelliteId) : null;
          const activeRoomId = boundState?.roomId ?? this.router.getActiveRoom().roomId ?? "wyoming-room";
          const turnStartMs = performance.now();
          let speakerAttribution: RoomSpeakerAttribution | undefined;
          let attributedProfile: HouseholdProfile | null = null;
          let result: { text: string; language?: string };
          try {
            if (this.household && audioFormat.width === 2 && combined.length >= 512) {
              const floatPcm = pcm16LeToMonoFloat32(combined, audioFormat.channels);
              try {
                const attrRes = await this.household.attributeRoomAudio(
                  activeRoomId,
                  floatPcm,
                  audioFormat.rate,
                  this.diarization ? { diarization: this.diarization } : {},
                );
                speakerAttribution = attrRes.attribution;
                attributedProfile = attrRes.profile;
              } finally {
                floatPcm.fill(0);
              }
            }
            result = await withDeadline(
              this.onTranscribe(combined, audioFormat, {
                language: pendingLanguage,
                remoteAddress: remoteIp,
              }),
              this.requestTimeoutMs,
              "Wyoming transcribe request timed out.",
            );
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          } finally {
            combined.fill(0);
          }
          if (Buffer.byteLength(result.text, "utf8") > this.maxTranscriptBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Transcript exceeded maximum response size.",
              },
            });
            return;
          }
          const wakeToTranscriptMs = Number((performance.now() - turnStartMs).toFixed(3));
          if (speakerAttribution) {
            this.onSpeakerAttribution?.({
              satelliteId: boundSatelliteId,
              roomId: activeRoomId,
              attribution: speakerAttribution,
              profile: attributedProfile,
              transcript: result.text,
              wakeToTranscriptMs,
            });
          }
          writeEvent({
            type: "transcript",
            data: {
              text: result.text,
              ...(result.language ? { language: result.language } : {}),
              ...(boundSatelliteId ? { satelliteId: boundSatelliteId } : {}),
              roomId: activeRoomId,
              ...(speakerAttribution
                ? {
                    speakerAttribution: {
                      roomId: speakerAttribution.roomId,
                      probableSpeaker: speakerAttribution.probableSpeaker,
                      probableDisplayName: speakerAttribution.probableDisplayName,
                      confidence: speakerAttribution.confidence,
                      authTier: speakerAttribution.authTier,
                      ambiguous: speakerAttribution.ambiguous,
                      guestFallback: speakerAttribution.guestFallback,
                      spokenIdentity: speakerAttribution.spokenIdentity,
                      ...(speakerAttribution.overlappingSpeakers
                        ? { overlappingSpeakers: [...speakerAttribution.overlappingSpeakers] }
                        : {}),
                    },
                  }
                : {}),
            },
          });
          return;
        }
        case "synthesize": {
          const text = typeof ev.data?.["text"] === "string" ? ev.data["text"].trim() : "";
          const voiceData = ev.data?.["voice"] as { name?: string; language?: string } | undefined;
          if (!text) {
            writeEvent({
              type: "error",
              data: { code: "empty_text", text: "synthesize requires non-empty text." },
            });
            return;
          }
          let synth: { audioPcm: Buffer; format: WyomingAudioFormat };
          try {
            synth = this.onSynthesize
              ? await withDeadline(
                  this.onSynthesize(text, {
                    voice: typeof voiceData?.name === "string" ? voiceData.name : undefined,
                    language: typeof voiceData?.language === "string" ? voiceData.language : undefined,
                    remoteAddress: remoteIp,
                  }),
                  this.requestTimeoutMs,
                  "Wyoming synthesize request timed out.",
                )
              : {
                  audioPcm: Buffer.alloc(0),
                  format: { rate: 24_000, width: 2, channels: 1 },
                };
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          }
          if (synth.audioPcm.length > this.maxTtsAudioBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Synthesized audio exceeded maximum response size.",
              },
            });
            return;
          }
          if (
            !(await writeEventAsync({
              type: "audio-start",
              data: {
                rate: synth.format.rate,
                width: synth.format.width,
                channels: synth.format.channels,
              },
            }))
          ) {
            return;
          }
          const chunkSize = 16_384;
          for (let off = 0; off < synth.audioPcm.length; off += chunkSize) {
            const slice = synth.audioPcm.subarray(
              off,
              Math.min(synth.audioPcm.length, off + chunkSize),
            );
            if (
              !(await writeEventAsync({
                type: "audio-chunk",
                data: {
                  rate: synth.format.rate,
                  width: synth.format.width,
                  channels: synth.format.channels,
                },
                payload: slice,
              }))
            ) {
              return;
            }
          }
          await writeEventAsync({ type: "audio-stop" });
          return;
        }
        default:
          return;
      }
    };

    const drainQueue = async (): Promise<void> => {
      if (drainingQueue) return;
      drainingQueue = true;
      try {
        while (!closed && queuedEvents.length > 0) {
          const ev = queuedEvents.shift();
          if (
            pausedForBackpressure &&
            queuedEvents.length <= AUTHENTICATED_RESUME_LOW_WATER &&
            !closed &&
            !socket.destroyed
          ) {
            pausedForBackpressure = false;
            socket.resume();
          }
          if (!ev) continue;
          try {
            await processEvent(ev);
          } catch (err: unknown) {
            writeEvent({
              type: "error",
              data: {
                code: "handler_error",
                text: withoutSecrets(err instanceof Error ? err.message : String(err)),
              },
            });
          }
        }
      } finally {
        drainingQueue = false;
        if (
          pausedForBackpressure &&
          queuedEvents.length <= AUTHENTICATED_RESUME_LOW_WATER &&
          !closed &&
          !socket.destroyed
        ) {
          pausedForBackpressure = false;
          socket.resume();
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      let events: WyomingEvent[];
      try {
        events = parser.push(chunk);
      } catch (err) {
        closeSocketWithFrame({
          type: "error",
          data: {
            code: "protocol_error",
            text: withoutSecrets(err instanceof Error ? err.message : "Invalid Wyoming frame."),
          },
        });
        return;
      }
      for (const ev of events) {
        if (closed) break;
        const hardLimit = authenticated
          ? AUTHENTICATED_HARD_QUEUE_CAP
          : DEFAULT_MAX_PENDING_FRAMES;
        if (queuedEvents.length >= hardLimit) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Too many queued Wyoming frames." },
          });
          return;
        }
        queuedEvents.push(ev);
        if (
          authenticated &&
          queuedEvents.length >= AUTHENTICATED_PAUSE_HIGH_WATER &&
          !pausedForBackpressure
        ) {
          pausedForBackpressure = true;
          socket.pause();
        }
      }
      void drainQueue();
    });
  }
}
