import { extractBearerToken } from "../listenerSecurity.ts";
import { withoutSecrets } from "../secrets.ts";
import type { InternalSatelliteRecord, WyomingSatelliteState } from "./types.ts";

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const MAX_UTTERANCE_AUDIO_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CONNECTIONS = 24;
export const DEFAULT_MAX_CONNECTIONS_PER_IP = 8;
export const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_TTS_AUDIO_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TRANSCRIPT_BYTES = 32 * 1024;
export const DEFAULT_MAX_BACKPRESSURE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_PENDING_FRAMES = 64;
export const AUTHENTICATED_PAUSE_HIGH_WATER = 64;
export const AUTHENTICATED_RESUME_LOW_WATER = 32;
export const AUTHENTICATED_HARD_QUEUE_CAP = 4_096;
export const DEFAULT_HANDOFF_COOLDOWN_MS = 4_000;
export const DEFAULT_HANDOFF_HYSTERESIS_MARGIN = 6;
export const DEFAULT_RING_CAPACITY_BYTES = 64_000;
export const MAX_HANDOFF_HISTORY = 100;

export function normalizeSafeId(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new Error(`Invalid Wyoming ${label}: expected non-empty string.`);
  }
  const clean = raw.trim();
  if (!SAFE_ID_RE.test(clean)) {
    throw new Error(`Invalid Wyoming ${label} "${withoutSecrets(raw).slice(0, 48)}".`);
  }
  return clean;
}

export function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function normalizeDoa(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const wrapped = ((value % 360) + 360) % 360;
  return Number(wrapped.toFixed(2));
}

export function computeSatelliteScore(rec: InternalSatelliteRecord): number {
  return rec.rssiDbm + rec.speechEnergyDb * 0.5 + rec.wakeWordConfidence * 15;
}

export function toPublicState(rec: InternalSatelliteRecord): WyomingSatelliteState {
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

/** Converts interleaved signed PCM16LE bytes into mono `Float32Array` in `[-1, 1]`. */
export function pcm16LeToMonoFloat32(pcm: Buffer, channels = 1): Float32Array {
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

export function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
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

export function extractAuthCandidate(data?: Record<string, unknown>): string | null {
  if (!data) return null;
  for (const field of ["token", "authToken", "psk", "bearerToken"]) {
    const val = data[field];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  const authz = data["authorization"];
  if (typeof authz === "string") return extractBearerToken(authz);
  return null;
}
