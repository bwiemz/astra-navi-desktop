import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { clampUnitWeight, type VmcQuaternion } from "../../shared/vmcBridgeIpc.ts";
import { MAX_OSC_PACKET_BYTES, safeDecodeVmcOscPacket } from "./osc.ts";
import type {
  VmcInboundBonePose,
  VmcInboundPoseSnapshot,
  VmcInboundReceiverOptions,
  VmcInboundStats,
} from "./types.ts";

export const VMC_INBOUND_MAX_RATE_HZ = 120 as const;

/**
 * Sliding-window + token-bucket inbound rate limiter strictly capping packet ingestion
 * at `<= 120 Hz` (`EM-8`). Drops excess packets cleanly in O(1) amortized time.
 */
export class OscInboundRateLimiter {
  private readonly maxPerSecond: number;
  private readonly timestamps: number[] = [];
  private head = 0;

  constructor(maxRateHz: number = VMC_INBOUND_MAX_RATE_HZ) {
    this.maxPerSecond = Math.max(
      1,
      Math.min(VMC_INBOUND_MAX_RATE_HZ, Math.trunc(Number.isFinite(maxRateHz) ? maxRateHz : VMC_INBOUND_MAX_RATE_HZ)),
    );
  }

  get limitHz(): number {
    return this.maxPerSecond;
  }

  /** Returns `true` if the packet is admitted within the `<= 120 Hz` 1-second window, else `false`. */
  allow(nowMs: number): boolean {
    if (!Number.isFinite(nowMs)) return false;
    const cutoff = nowMs - 1000;
    while (this.head < this.timestamps.length && (this.timestamps[this.head] ?? -Infinity) <= cutoff) {
      this.head += 1;
    }
    if (this.head > 256 && this.head * 2 >= this.timestamps.length) {
      this.timestamps.splice(0, this.head);
      this.head = 0;
    }
    const activeCount = this.timestamps.length - this.head;
    if (activeCount >= this.maxPerSecond) {
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }

  reset(): void {
    this.timestamps.length = 0;
    this.head = 0;
  }
}

/** Strictly requires exact literal `"127.0.0.1"` for inbound UDP VMC socket binding (`EM-8`). */
export function validateVmcInboundBindHost(rawHost: unknown): { ok: true; host: "127.0.0.1" } | { ok: false; reason: string } {
  if (typeof rawHost !== "string") {
    return { ok: false, reason: "VMC inbound bind host must be a string (127.0.0.1 only)." };
  }
  const trimmed = rawHost.trim();
  if (trimmed !== "127.0.0.1") {
    return {
      ok: false,
      reason: `Refused VMC inbound bind host "${trimmed}": strictly 127.0.0.1 loopback ONLY (0.0.0.0 and non-loopback binds are forbidden).`,
    };
  }
  return { ok: true, host: "127.0.0.1" };
}

function normalizeFiniteQuat(x: number, y: number, z: number, w: number): VmcQuaternion {
  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len < 1e-8) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

/**
 * Hardened `127.0.0.1`-only inbound VMC OSC UDP receiver (`EM-8`):
 * - Binds strictly to `127.0.0.1` (rejects `0.0.0.0` / non-loopback binds & drops non-127.0.0.1 datagrams)
 * - Enforces `<= 4096 B` packet cap, `<= 120 Hz` rate cap, bundle depth `<= 2`, `<= 64` items,
 *   strict `/VMC/Ext/*` allowlist, and finite floats only
 * - Supports instant `< 50 ms` socket close + pose-state wipe on `handsOff` or vault lock.
 */
export class VmcInboundOscReceiver {
  private readonly bindHost: "127.0.0.1";
  private readonly requestedPort: number;
  private readonly rateLimiter: OscInboundRateLimiter;
  private readonly now: () => number;
  private readonly onPoseUpdate?: (snapshot: VmcInboundPoseSnapshot) => void;

  private socket: UdpSocket | null = null;
  private boundPort: number | null = null;
  private closedOrLocked = false;
  private readonly bones = new Map<string, VmcInboundBonePose>();
  private rootPos: VmcInboundBonePose | null = null;
  private readonly pendingBlends = new Map<string, number>();
  private readonly committedBlends = new Map<string, number>();
  private lastTimestampSec: number | null = null;
  private updatedAtMs: number | null = null;

  private packetsAccepted = 0;
  private packetsDroppedOversize = 0;
  private packetsDroppedRateLimit = 0;
  private packetsDroppedMalformed = 0;
  private packetsDroppedNonLoopback = 0;
  private lastTeardownMs: number | null = null;

  constructor(options: VmcInboundReceiverOptions = {}) {
    const hostCheck = validateVmcInboundBindHost(options.bindHost ?? "127.0.0.1");
    if (!hostCheck.ok) {
      throw new Error(hostCheck.reason);
    }
    const rawPort = options.port ?? 0;
    if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
      throw new Error(`Invalid VMC inbound UDP port "${String(rawPort)}".`);
    }
    this.bindHost = hostCheck.host;
    this.requestedPort = rawPort;
    this.rateLimiter = new OscInboundRateLimiter(options.maxRateHz ?? VMC_INBOUND_MAX_RATE_HZ);
    this.now = options.now ?? (() => Date.now());
    this.onPoseUpdate = options.onPoseUpdate;
  }

  get isListening(): boolean {
    return this.socket !== null && this.boundPort !== null;
  }

  get port(): number | null {
    return this.boundPort;
  }

  getStats(): VmcInboundStats {
    return {
      listening: this.isListening,
      bindHost: this.bindHost,
      port: this.boundPort,
      packetsAccepted: this.packetsAccepted,
      packetsDroppedOversize: this.packetsDroppedOversize,
      packetsDroppedRateLimit: this.packetsDroppedRateLimit,
      packetsDroppedMalformed: this.packetsDroppedMalformed,
      packetsDroppedNonLoopback: this.packetsDroppedNonLoopback,
      lastTeardownMs: this.lastTeardownMs,
    };
  }

  getPoseSnapshot(): VmcInboundPoseSnapshot {
    const bonesObj: Record<string, VmcInboundBonePose> = {};
    for (const [k, v] of this.bones.entries()) {
      bonesObj[k] = { pos: { ...v.pos }, rot: { ...v.rot } };
    }
    const blendsObj: Record<string, number> = {};
    for (const [k, v] of this.committedBlends.entries()) {
      blendsObj[k] = v;
    }
    return {
      bones: bonesObj,
      rootPos: this.rootPos ? { pos: { ...this.rootPos.pos }, rot: { ...this.rootPos.rot } } : null,
      blendshapes: blendsObj,
      lastTimestampSec: this.lastTimestampSec,
      updatedAtMs: this.updatedAtMs,
    };
  }

  clearPoseState(): void {
    this.bones.clear();
    this.rootPos = null;
    this.pendingBlends.clear();
    this.committedBlends.clear();
    this.lastTimestampSec = null;
    this.updatedAtMs = null;
    this.rateLimiter.reset();
  }

  async start(): Promise<number> {
    if (this.socket && this.boundPort !== null) {
      return this.boundPort;
    }
    this.closedOrLocked = false;
    const sock = createSocket("udp4");
    sock.on("message", (msg, rinfo) => {
      this.ingestDatagram(msg, rinfo.address);
    });
    sock.on("error", () => {
      // Isolated socket errors never crash the daemon/main process.
    });

    await new Promise<void>((resolveBind, rejectBind) => {
      const onErr = (err: Error): void => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        rejectBind(err);
      };
      sock.once("error", onErr);
      sock.bind(this.requestedPort, "127.0.0.1", () => {
        sock.off("error", onErr);
        resolveBind();
      });
    });

    this.socket = sock;
    this.boundPort = sock.address().port;
    return this.boundPort;
  }

  /**
   * Processes one raw UDP datagram (also directly callable for deterministic fuzz/rate testing).
   * Enforces loopback source, `<= 4096 B`, `<= 120 Hz`, and `safeDecodeVmcOscPacket()`.
   */
  ingestDatagram(
    msg: Buffer,
    remoteAddress = "127.0.0.1",
    nowMs = this.now(),
  ): { accepted: boolean; reason?: string } {
    if (this.closedOrLocked) {
      return { accepted: false, reason: "RECEIVER_STOPPED" };
    }
    if (remoteAddress !== "127.0.0.1") {
      this.packetsDroppedNonLoopback += 1;
      return { accepted: false, reason: "NON_LOOPBACK_SOURCE" };
    }
    if (!Buffer.isBuffer(msg) || msg.byteLength > MAX_OSC_PACKET_BYTES) {
      this.packetsDroppedOversize += 1;
      return { accepted: false, reason: "PACKET_TOO_LARGE" };
    }
    if (!this.rateLimiter.allow(nowMs)) {
      this.packetsDroppedRateLimit += 1;
      return { accepted: false, reason: "RATE_LIMITED" };
    }

    const decoded = safeDecodeVmcOscPacket(msg);
    if (!decoded.ok) {
      this.packetsDroppedMalformed += 1;
      return { accepted: false, reason: decoded.code };
    }

    for (const m of decoded.messages) {
      if (m.address === "/VMC/Ext/Bone/Pos") {
        const boneName = (m.args[0] as { type: "s"; value: string }).value;
        const px = (m.args[1] as { type: "f"; value: number }).value;
        const py = (m.args[2] as { type: "f"; value: number }).value;
        const pz = (m.args[3] as { type: "f"; value: number }).value;
        const qx = (m.args[4] as { type: "f"; value: number }).value;
        const qy = (m.args[5] as { type: "f"; value: number }).value;
        const qz = (m.args[6] as { type: "f"; value: number }).value;
        const qw = (m.args[7] as { type: "f"; value: number }).value;
        if (this.bones.size < 128 || this.bones.has(boneName)) {
          this.bones.set(boneName, {
            pos: { x: px, y: py, z: pz },
            rot: normalizeFiniteQuat(qx, qy, qz, qw),
          });
        }
      } else if (m.address === "/VMC/Ext/Root/Pos") {
        const px = (m.args[1] as { type: "f"; value: number }).value;
        const py = (m.args[2] as { type: "f"; value: number }).value;
        const pz = (m.args[3] as { type: "f"; value: number }).value;
        const qx = (m.args[4] as { type: "f"; value: number }).value;
        const qy = (m.args[5] as { type: "f"; value: number }).value;
        const qz = (m.args[6] as { type: "f"; value: number }).value;
        const qw = (m.args[7] as { type: "f"; value: number }).value;
        this.rootPos = {
          pos: { x: px, y: py, z: pz },
          rot: normalizeFiniteQuat(qx, qy, qz, qw),
        };
      } else if (m.address === "/VMC/Ext/Blend/Val") {
        const blendName = (m.args[0] as { type: "s"; value: string }).value;
        const weight = clampUnitWeight((m.args[1] as { type: "f"; value: number }).value);
        if (this.pendingBlends.size < 128 || this.pendingBlends.has(blendName)) {
          this.pendingBlends.set(blendName, weight);
        }
      } else if (m.address === "/VMC/Ext/Blend/Apply") {
        for (const [k, v] of this.pendingBlends.entries()) {
          if (this.committedBlends.size < 128 || this.committedBlends.has(k)) {
            this.committedBlends.set(k, v);
          }
        }
        this.pendingBlends.clear();
      } else if (m.address === "/VMC/Ext/T") {
        this.lastTimestampSec = Math.max(0, (m.args[0] as { type: "f"; value: number }).value);
      }
    }

    this.packetsAccepted += 1;
    this.updatedAtMs = nowMs;
    if (this.onPoseUpdate) {
      try {
        this.onPoseUpdate(this.getPoseSnapshot());
      } catch {
        // Isolate consumer errors.
      }
    }
    return { accepted: true };
  }

  /** Instant `< 50 ms` socket close + full pose-state wipe. */
  async stopAndClear(): Promise<number> {
    const startMs = performance.now();
    this.closedOrLocked = true;
    this.clearPoseState();
    const sock = this.socket;
    this.socket = null;
    this.boundPort = null;
    if (sock) {
      sock.removeAllListeners();
      await new Promise<void>((resolveClose) => {
        try {
          sock.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    }
    const elapsed = Number(Math.max(0, performance.now() - startMs).toFixed(3));
    this.lastTeardownMs = elapsed;
    return elapsed;
  }
}
