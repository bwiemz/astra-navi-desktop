import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import {
  WYOMING_PROTOCOL_VERSION,
  type WyomingAudioFormat,
  type WyomingBridgeOptions,
  type WyomingServiceInfo,
} from "../../plugins/home-assistant-mqtt/wyoming.ts";
import type {
  HouseholdIsolationManager,
  PyannoteDiarizationAdapter,
} from "./household.ts";
import {
  isStrictLoopbackHost,
  ListenerTokenRegistry,
  normalizeClientIp,
  PerClientRateLimiter,
  validateListenerBindHost,
  type ListenerTokenInput,
} from "./listenerSecurity.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  AudioRingBuffer,
  Tier1SentinelPlane,
  type AudioScrubReceipt,
} from "./sentinelPlane.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import { handleWyomingBridgeConnection } from "./wyomingMultiRoom/bridgeConnection.ts";
import { dispatchWyomingRoomTts } from "./wyomingMultiRoom/bridgeProtocol.ts";
import {
  clampFinite,
  computeSatelliteScore,
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_HANDOFF_COOLDOWN_MS,
  DEFAULT_HANDOFF_HYSTERESIS_MARGIN,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_BACKPRESSURE_BYTES,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_IP,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MAX_TRANSCRIPT_BYTES,
  DEFAULT_MAX_TTS_AUDIO_BYTES,
  DEFAULT_RATE_LIMIT_PER_MIN,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RING_CAPACITY_BYTES,
  MAX_HANDOFF_HISTORY,
  MAX_UTTERANCE_AUDIO_BYTES,
  normalizeDoa,
  normalizeSafeId,
  toPublicState,
} from "./wyomingMultiRoom/constantsAndHelpers.ts";
import type {
  BoundSocketEntry,
  InternalSatelliteRecord,
  WyomingAudioChunkDecision,
  WyomingHardwareMuteEvent,
  WyomingMultiRoomRouterOptions,
  WyomingMultiRoomSnapshot,
  WyomingRoomHandoffDecision,
  WyomingRoomTtsReceipt,
  WyomingRoomTtsTarget,
  WyomingRoomTtsTargetFailure,
  WyomingSatelliteRegistration,
  WyomingSatelliteState,
  WyomingSatelliteTelemetryPatch,
  WyomingSpeakerAttributionCallback,
  WyomingWakeDetectedCallback,
  WyomingWakeDispatchCheck,
} from "./wyomingMultiRoom/types.ts";

export type {
  WyomingAudioChunkDecision,
  WyomingAudioRejectReason,
  WyomingHandoffReason,
  WyomingHardwareMuteEvent,
  WyomingMultiRoomRouterOptions,
  WyomingMultiRoomSnapshot,
  WyomingRoomHandoffDecision,
  WyomingRoomTtsReceipt,
  WyomingRoomTtsTarget,
  WyomingRoomTtsTargetFailure,
  WyomingSatelliteRegistration,
  WyomingSatelliteState,
  WyomingSatelliteTelemetryPatch,
  WyomingWakeDispatchCheck,
} from "./wyomingMultiRoom/types.ts";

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

const DEFAULT_MAX_FRAMES_PER_MIN = 120_000;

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
  readonly onWakeDetected?: WyomingWakeDetectedCallback;
  /** Optional household isolation manager for CPU-only CAM++/Fbank room speaker attribution. */
  readonly household?: HouseholdIsolationManager;
  /** Optional opt-in `CC-BY-4.0` pyannote multi-speaker diarizer. */
  readonly diarization?: PyannoteDiarizationAdapter;
  /** Optional structured attribution callback emitted per Wyoming room utterance. */
  readonly onSpeakerAttribution?: WyomingSpeakerAttributionCallback;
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
  dispatchRoomTts(request: {
    text: string;
    targetRoomId?: string;
    targetSatelliteId?: string;
    voice?: string;
    language?: string;
    audioPcm?: Buffer;
    format?: WyomingAudioFormat;
  }): Promise<WyomingRoomTtsReceipt> {
    return dispatchWyomingRoomTts(
      {
        router: this.router,
        satelliteSockets: this.satelliteSockets,
        onSynthesize: this.onSynthesize,
        requestTimeoutMs: this.requestTimeoutMs,
        maxTtsAudioBytes: this.maxTtsAudioBytes,
      },
      request,
    );
  }

  private handleConnection(socket: Socket): void {
    handleWyomingBridgeConnection(
      {
        router: this.router,
        bus: this.bus,
        info: this.info,
        tokenRegistry: this.tokenRegistry,
        maxConnections: this.maxConnections,
        maxConnectionsPerIp: this.maxConnectionsPerIp,
        authTimeoutMs: this.authTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        requestTimeoutMs: this.requestTimeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        maxTtsAudioBytes: this.maxTtsAudioBytes,
        maxTranscriptBytes: this.maxTranscriptBytes,
        maxSocketBackpressureBytes: this.maxSocketBackpressureBytes,
        preAuthLimiter: this.preAuthLimiter,
        controlLimiter: this.controlLimiter,
        frameLimiter: this.frameLimiter,
        onTranscribe: this.onTranscribe,
        asrInstalled: this.asrInstalled,
        onSynthesize: this.onSynthesize,
        onSatelliteEvent: this.onSatelliteEvent,
        onWakeDetected: this.onWakeDetected,
        household: this.household,
        diarization: this.diarization,
        onSpeakerAttribution: this.onSpeakerAttribution,
        inputGate: this.inputGate,
        sockets: this.sockets,
        drainingSockets: this.drainingSockets,
        socketIps: this.socketIps,
        satelliteSockets: this.satelliteSockets,
        isRemoteAddressAllowed: (addr) => this.isRemoteAddressAllowed(addr),
        normalizeHardwareMuteState,
      },
      socket,
    );
  }
}
