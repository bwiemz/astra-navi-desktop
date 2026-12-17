import { randomUUID, X509Certificate } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  createServer as createTlsServer,
  type Server as TlsServer,
  type TLSSocket,
} from "node:tls";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import {
  isMotorFrameWithinEnvelope,
  isValidFinitePose,
  normalizeReachyLimits,
  normalizeSignedAngleDeg,
  REACHY_ANGULAR_JOINTS,
  REACHY_JOINT_NAMES,
  REACHY_MAX_CAMERA_FRAME_BYTES,
  REACHY_MAX_CAMERA_HEIGHT,
  REACHY_MAX_CAMERA_WIDTH,
  REACHY_MINI_ADAPTER_LICENSE,
  REACHY_NEUTRAL_POSE,
  REACHY_PROTOCOL_VERSION,
  REACHY_SLEEP_POSE,
  type ReachyHeartbeatProbe,
  type ReachyJointName,
  type ReachyKinematicsLimits,
  type ReachyMiniPose,
  type ReachyMiniTransport,
  type ReachyMotorFrame,
  type ReachyTransportFrameAck,
} from "./reachyMiniAdapter.ts";
import { normalizeCertFingerprintSha256 } from "./tailscaleMesh.ts";
import type { HardwareMuteState } from "./wyomingMultiRoom.ts";

/**
 * Phase v5.4 Track 2: Official-Spec Offline CI Headless 9-DoF Reachy Mini Simulator
 * (`src/core/reachyMiniSimulator.ts`).
 *
 * Strictly zero `node:fs` imports, zero disk writes, and zero external network sockets:
 * - Deterministic fixed-timestep 9-DoF kinematics & velocity/torque envelope auditor.
 * - 4-mic circular array Direction-of-Arrival (DoA) acoustic stimulus generator.
 * - Hardware E-stop pin interrupt + post-E-stop frame trap (`postEstopFramesReceived`).
 * - Watchdog heartbeat pause / deterministic virtual clock advance.
 * - Privacy/Game head-down sleep pose verification.
 * - RAM-only synthetic RGBA8 camera frame generator with byte-level zeroization audit.
 * - Live pinned-mTLS loopback transport server (`startReachyMiniPinnedMtlsServer`) for
 *   real end-to-end TLS socket + pre-transmit DER SHA-256 pinning verification in CI.
 */

const MAX_SIM_FRAME_BYTES = 1024 * 1024;
const MIC_ARRAY_RADIUS_M = 0.035;
const SPEED_OF_SOUND_M_S = 343.0;
const MIC_ANGLES_RAD = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2] as const;

export interface ReachySimulatedDoaStimulus {
  readonly doaDegrees: number;
  readonly confidence: number;
  readonly hardwareMuted?: boolean;
  readonly hardwareMuteState?: HardwareMuteState;
  readonly speakerLabel?: string;
}

export interface ReachySimulatedDoaReading {
  readonly readingId: string;
  readonly doaDegrees: number;
  readonly signedAzimuthDeg: number;
  readonly confidence: number;
  readonly hardwareMuted: boolean;
  readonly hardwareMuteState: HardwareMuteState;
  readonly speakerLabel: string;
  /** Deterministic inter-mic TDoA delays (microseconds) across the 4-mic circular array. */
  readonly micDelaysUs: readonly [number, number, number, number];
  readonly timestampMs: number;
}

export interface ReachySimulatorCameraAudit {
  readonly totalAllocatedFrames: number;
  readonly totalAllocatedBytes: number;
  readonly nonZeroFramesRemaining: number;
  readonly residualNonZeroBytes: number;
  readonly allZeroized: boolean;
}

export interface ReachySimulatorTelemetry {
  readonly simTimeMs: number;
  readonly dtMs: number;
  readonly stepCount: number;
  readonly currentPose: ReachyMiniPose;
  readonly jointVelocities: Readonly<Record<ReachyJointName, number>>;
  readonly appliedTorqueRatio: number;
  readonly motorFramesReceived: number;
  readonly sleepTransitionFramesReceived: number;
  readonly haltCount: number;
  readonly lastHaltReason: string | null;
  readonly estopPinAsserted: boolean;
  readonly heartbeatsPaused: boolean;
  readonly outOfEnvelopeFrames: number;
  readonly postEstopFramesReceived: number;
  readonly envelopeViolations: readonly string[];
  readonly maxObservedLinearVelMmPerSec: number;
  readonly maxObservedAngularVelDegPerSec: number;
  readonly maxObservedTorqueRatio: number;
  readonly inSleepPose: boolean;
  readonly cameraAudit: ReachySimulatorCameraAudit;
  readonly lastDoaReading: ReachySimulatedDoaReading | null;
}

export interface ReachyMiniSimulatorOptions {
  readonly dtMs?: number;
  readonly initialTimeMs?: number;
  readonly initialPose?: ReachyMiniPose;
  readonly limits?: Partial<ReachyKinematicsLimits>;
  readonly maxTrackedCameraRefs?: number;
}

function clampSimInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function zeroVelocities(): Record<ReachyJointName, number> {
  return {
    headXMm: 0,
    headYMm: 0,
    headZMm: 0,
    rollDeg: 0,
    pitchDeg: 0,
    yawDeg: 0,
    bodyYawDeg: 0,
    leftAntennaDeg: 0,
    rightAntennaDeg: 0,
  };
}

export class ReachyMiniSimulator implements ReachyMiniTransport {
  readonly kind = "offline_sim" as const;
  readonly license = REACHY_MINI_ADAPTER_LICENSE;
  readonly endpoint = "sim://reachy-mini-9dof";

  private readonly dtMs: number;
  private readonly limits: ReachyKinematicsLimits;
  private readonly maxTrackedCameraRefs: number;

  private simTimeMs: number;
  private stepCount = 0;
  private currentPose: ReachyMiniPose;
  private jointVelocities: Record<ReachyJointName, number> = zeroVelocities();
  private appliedTorqueRatio = 0;

  private motorFramesReceived = 0;
  private sleepTransitionFramesReceived = 0;
  private haltCount = 0;
  private lastHaltReason: string | null = null;
  private estopPinAsserted = false;
  private heartbeatsPaused = false;

  private outOfEnvelopeFrames = 0;
  private postEstopFramesReceived = 0;
  private readonly envelopeViolations: string[] = [];
  private maxObservedLinearVelMmPerSec = 0;
  private maxObservedAngularVelDegPerSec = 0;
  private maxObservedTorqueRatio = 0;

  private readonly estopListeners = new Set<(reason: string) => void>();
  private readonly allocatedCameraRefs: Uint8Array[] = [];
  private totalAllocatedCameraFrames = 0;
  private totalAllocatedCameraBytes = 0;
  private lastDoaReading: ReachySimulatedDoaReading | null = null;
  private frameCounter = 0;

  constructor(options: ReachyMiniSimulatorOptions = {}) {
    this.dtMs = clampSimInt(options.dtMs, 20, 5, 200);
    this.simTimeMs =
      typeof options.initialTimeMs === "number" && Number.isFinite(options.initialTimeMs)
        ? options.initialTimeMs
        : 1_700_000_000_000;
    this.currentPose = options.initialPose ? { ...options.initialPose } : { ...REACHY_NEUTRAL_POSE };
    this.limits = normalizeReachyLimits(options.limits);
    this.maxTrackedCameraRefs = clampSimInt(options.maxTrackedCameraRefs, 64, 8, 256);
  }

  /** Returns current deterministic simulation clock timestamp (ms). */
  getClockMs(): number {
    return this.simTimeMs;
  }

  /** Deterministically advances simulation clock (ms) for watchdog timeout / motion tests. */
  advanceClockMs(deltaMs: number): number {
    if (typeof deltaMs === "number" && Number.isFinite(deltaMs) && deltaMs > 0) {
      this.simTimeMs += Math.trunc(deltaMs);
    }
    return this.simTimeMs;
  }

  /** Advances physics integration by `steps` idle timesteps (decays velocities cleanly to zero). */
  stepIdle(steps = 1): void {
    const count = clampSimInt(steps, 1, 1, 10_000);
    for (let i = 0; i < count; i += 1) {
      this.simTimeMs += this.dtMs;
      this.stepCount += 1;
      this.jointVelocities = zeroVelocities();
    }
  }

  // ─── Hardware E-Stop Pin & Watchdog Fault Injection ─────────────────────────

  onHardwareEstopInterrupt(listener: (reason: string) => void): () => void {
    this.estopListeners.add(listener);
    return () => {
      this.estopListeners.delete(listener);
    };
  }

  /** Asserts the simulated physical hardware E-stop pin and synchronously notifies listeners. */
  assertHardwareEstopPin(reason = "simulated_estop_button_pressed"): void {
    this.estopPinAsserted = true;
    this.appliedTorqueRatio = 0;
    this.jointVelocities = zeroVelocities();
    this.haltCount += 1;
    for (const listener of this.estopListeners) {
      try {
        listener(reason);
      } catch {
        // Never allow a listener error to stop E-stop propagation.
      }
    }
  }

  /** Releases the simulated physical E-stop pin (adapter still requires explicit Captain+physical reset). */
  clearHardwareEstopPin(): void {
    this.estopPinAsserted = false;
  }

  /** Simulates dropped/missed watchdog heartbeats from the robot controller. */
  pauseHeartbeats(): void {
    this.heartbeatsPaused = true;
  }

  /** Restores simulated watchdog heartbeats from the robot controller. */
  resumeHeartbeats(): void {
    this.heartbeatsPaused = false;
  }

  // ─── 4-Mic Circular Array DoA Acoustic Stimulus ─────────────────────────────

  /** Generates a deterministic 4-mic DoA acoustic stimulus reading. */
  injectAcousticStimulus(stimulus: ReachySimulatedDoaStimulus): ReachySimulatedDoaReading {
    const signedAzimuthDeg = normalizeSignedAngleDeg(stimulus.doaDegrees);
    const rad = (signedAzimuthDeg * Math.PI) / 180;
    const delays = MIC_ANGLES_RAD.map((micAngle) => {
      const projectionM = MIC_ARRAY_RADIUS_M * Math.cos(rad - micAngle);
      return Number(((projectionM / SPEED_OF_SOUND_M_S) * 1_000_000).toFixed(2));
    }) as [number, number, number, number];

    const hardwareMuteState: HardwareMuteState =
      stimulus.hardwareMuteState ?? (stimulus.hardwareMuted ? "muted" : "unmuted");
    const reading: ReachySimulatedDoaReading = {
      readingId: `doa-${randomUUID().slice(0, 8)}`,
      doaDegrees: stimulus.doaDegrees,
      signedAzimuthDeg,
      confidence: stimulus.confidence,
      hardwareMuted: stimulus.hardwareMuted === true || hardwareMuteState === "muted",
      hardwareMuteState,
      speakerLabel: stimulus.speakerLabel ?? "speaker",
      micDelaysUs: delays,
      timestampMs: this.simTimeMs,
    };
    this.lastDoaReading = reading;
    return reading;
  }

  // ─── ReachyMiniTransport Implementation ─────────────────────────────────────

  async sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck> {
    if (this.estopPinAsserted) {
      this.postEstopFramesReceived += 1;
      return {
        accepted: false,
        appliedPose: { ...this.currentPose },
        estopPinAsserted: true,
        reason: "Simulator rejected motor frame: hardware E-stop pin is asserted.",
      };
    }

    const envCheck = isMotorFrameWithinEnvelope(this.currentPose, frame, this.limits);
    if (!envCheck.withinEnvelope) {
      this.outOfEnvelopeFrames += 1;
      this.envelopeViolations.push(`seq=${frame.seq}: ${envCheck.violations.join(", ")}`);
      return {
        accepted: false,
        appliedPose: { ...this.currentPose },
        outOfEnvelope: true,
        reason: `Firmware safety envelope violation: ${envCheck.violations.join(", ")}`,
      };
    }

    const dtSec = frame.dtSec > 0 ? frame.dtSec : this.dtMs / 1000;
    const prev = this.currentPose;
    const nextVelocities = zeroVelocities();
    for (const joint of REACHY_JOINT_NAMES) {
      nextVelocities[joint] = Number(((frame.pose[joint] - prev[joint]) / dtSec).toFixed(4));
    }

    const linearVel =
      Math.hypot(
        frame.pose.headXMm - prev.headXMm,
        frame.pose.headYMm - prev.headYMm,
        frame.pose.headZMm - prev.headZMm,
      ) / dtSec;
    let maxAngVel = 0;
    for (const joint of REACHY_ANGULAR_JOINTS) {
      maxAngVel = Math.max(maxAngVel, Math.abs(nextVelocities[joint]));
    }

    this.maxObservedLinearVelMmPerSec = Math.max(
      this.maxObservedLinearVelMmPerSec,
      Number(linearVel.toFixed(4)),
    );
    this.maxObservedAngularVelDegPerSec = Math.max(
      this.maxObservedAngularVelDegPerSec,
      Number(maxAngVel.toFixed(4)),
    );
    this.maxObservedTorqueRatio = Math.max(this.maxObservedTorqueRatio, frame.torqueRatio);

    this.currentPose = { ...frame.pose };
    this.jointVelocities = nextVelocities;
    this.appliedTorqueRatio = frame.torqueRatio;
    this.motorFramesReceived += 1;
    if (frame.mode === "sleep_transition") {
      this.sleepTransitionFramesReceived += 1;
    }
    this.stepCount += 1;
    this.simTimeMs += Math.max(1, Math.round(dtSec * 1000));

    return {
      accepted: true,
      appliedPose: { ...this.currentPose },
      outOfEnvelope: false,
      estopPinAsserted: false,
    };
  }

  sendHalt(reason: string): void {
    this.haltCount += 1;
    this.lastHaltReason = reason;
    this.appliedTorqueRatio = 0;
    this.jointVelocities = zeroVelocities();
  }

  async pingHeartbeat(): Promise<ReachyHeartbeatProbe> {
    if (this.heartbeatsPaused) {
      return {
        ok: false,
        estopPinAsserted: this.estopPinAsserted,
        timestampMs: this.simTimeMs,
      };
    }
    return {
      ok: true,
      estopPinAsserted: this.estopPinAsserted,
      timestampMs: this.simTimeMs,
    };
  }

  /**
   * Generates a deterministic synthetic RGBA8 camera frame strictly in RAM (`Uint8Array`).
   * Zero filesystem calls; registers buffer reference so `auditCameraZeroization()` can verify
   * `0` residual non-zero bytes after consumption/sleep/E-stop!
   */
  captureCameraFrame(width = 160, height = 120): Uint8Array {
    const w = clampSimInt(width, 160, 1, REACHY_MAX_CAMERA_WIDTH);
    const h = clampSimInt(height, 120, 1, REACHY_MAX_CAMERA_HEIGHT);
    const byteLength = Math.min(REACHY_MAX_CAMERA_FRAME_BYTES, w * h * 4);
    const buf = new Uint8Array(byteLength);
    this.frameCounter += 1;
    const seed = (this.frameCounter * 37 + 19) & 0xff;
    for (let i = 0; i < byteLength; i += 4) {
      buf[i] = ((i >> 2) + seed) & 0xff || 1;
      buf[i + 1] = (((i >> 2) * 3) + seed) & 0xff || 2;
      buf[i + 2] = (((i >> 2) * 7) + seed) & 0xff || 3;
      buf[i + 3] = 255;
    }

    this.totalAllocatedCameraFrames += 1;
    this.totalAllocatedCameraBytes += byteLength;
    this.allocatedCameraRefs.push(buf);
    if (this.allocatedCameraRefs.length > this.maxTrackedCameraRefs) {
      this.allocatedCameraRefs.shift();
    }
    return buf;
  }

  /** Scans all tracked synthetic camera RAM buffers and reports any non-zero residual bytes. */
  auditCameraZeroization(): ReachySimulatorCameraAudit {
    let nonZeroFramesRemaining = 0;
    let residualNonZeroBytes = 0;
    for (const buf of this.allocatedCameraRefs) {
      let frameResidual = 0;
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] !== 0) frameResidual += 1;
      }
      if (frameResidual > 0) {
        nonZeroFramesRemaining += 1;
        residualNonZeroBytes += frameResidual;
      }
    }
    return {
      totalAllocatedFrames: this.totalAllocatedCameraFrames,
      totalAllocatedBytes: this.totalAllocatedCameraBytes,
      nonZeroFramesRemaining,
      residualNonZeroBytes,
      allZeroized: residualNonZeroBytes === 0,
    };
  }

  /** Returns true when every joint matches `REACHY_SLEEP_POSE` within tolerance. */
  isInSleepPose(tolerance = 0.5): boolean {
    return REACHY_JOINT_NAMES.every(
      (joint) => Math.abs(this.currentPose[joint] - REACHY_SLEEP_POSE[joint]) <= tolerance,
    );
  }

  /** Returns complete deterministic 9-DoF telemetry & safety audit snapshot. */
  getTelemetry(): ReachySimulatorTelemetry {
    return {
      simTimeMs: this.simTimeMs,
      dtMs: this.dtMs,
      stepCount: this.stepCount,
      currentPose: { ...this.currentPose },
      jointVelocities: { ...this.jointVelocities },
      appliedTorqueRatio: this.appliedTorqueRatio,
      motorFramesReceived: this.motorFramesReceived,
      sleepTransitionFramesReceived: this.sleepTransitionFramesReceived,
      haltCount: this.haltCount,
      lastHaltReason: this.lastHaltReason,
      estopPinAsserted: this.estopPinAsserted,
      heartbeatsPaused: this.heartbeatsPaused,
      outOfEnvelopeFrames: this.outOfEnvelopeFrames,
      postEstopFramesReceived: this.postEstopFramesReceived,
      envelopeViolations: [...this.envelopeViolations],
      maxObservedLinearVelMmPerSec: this.maxObservedLinearVelMmPerSec,
      maxObservedAngularVelDegPerSec: this.maxObservedAngularVelDegPerSec,
      maxObservedTorqueRatio: this.maxObservedTorqueRatio,
      inSleepPose: this.isInSleepPose(),
      cameraAudit: this.auditCameraZeroization(),
      lastDoaReading: this.lastDoaReading,
    };
  }

  dispose(): void {
    for (const buf of this.allocatedCameraRefs) {
      buf.fill(0);
    }
    this.estopListeners.clear();
  }
}

// ─── Live Pinned-mTLS Loopback Simulator Transport Server ─────────────────────

export interface ReachyPinnedMtlsServerOptions {
  readonly simulator: ReachyMiniSimulator;
  readonly host?: string;
  readonly port?: number;
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
  readonly allowedClientCertSha256: readonly string[];
}

export interface ReachyPinnedMtlsServerHandle {
  readonly host: string;
  readonly port: number;
  readonly serverCertSha256: string;
  readonly simulator: ReachyMiniSimulator;
  getStats(): {
    readonly acceptedConnections: number;
    readonly rejectedClientCerts: number;
    readonly applicationBytesReceived: number;
    readonly requestsHandled: number;
  };
  close(): Promise<void>;
}

function encodeLengthPrefixedJson(obj: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/**
 * Starts a real mutually-authenticated TLS (`mTLS`) loopback server wrapping `ReachyMiniSimulator`.
 * Verifies client DER SHA-256 certificate pin in constant time before handling any protocol frame.
 */
export async function startReachyMiniPinnedMtlsServer(
  options: ReachyPinnedMtlsServerOptions,
): Promise<ReachyPinnedMtlsServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const x509 = new X509Certificate(options.serverCertPem);
  const serverCertSha256 = certDerSha256(x509.raw);
  const allowedClientPins = options.allowedClientCertSha256
    .map((p) => normalizeCertFingerprintSha256(p))
    .filter((p): p is string => Boolean(p));

  let acceptedConnections = 0;
  let rejectedClientCerts = 0;
  let applicationBytesReceived = 0;
  let requestsHandled = 0;
  const activeSockets = new Set<TLSSocket>();

  const server: TlsServer = createTlsServer(
    {
      cert: options.serverCertPem,
      key: options.serverKeyPem,
      requestCert: true,
      rejectUnauthorized: false,
    },
    (sock: TLSSocket) => {
      activeSockets.add(sock);
      sock.once("close", () => activeSockets.delete(sock));

      const clientCert = sock.getPeerCertificate(true);
      if (!clientCert.raw || clientCert.raw.length === 0) {
        rejectedClientCerts += 1;
        sock.destroy();
        return;
      }
      const actualClientSha = certDerSha256(clientCert.raw);
      const clientAuthorized = allowedClientPins.some((pin) =>
        fingerprintsEqual(actualClientSha, pin),
      );
      if (!clientAuthorized) {
        rejectedClientCerts += 1;
        sock.destroy();
        return;
      }
      acceptedConnections += 1;

      let recvBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => {
        applicationBytesReceived += chunk.length;
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        if (recvBuf.length > MAX_SIM_FRAME_BYTES + 4) {
          sock.destroy();
          return;
        }
        if (recvBuf.length < 4) return;
        const bodyLen = recvBuf.readUInt32BE(0);
        if (bodyLen === 0 || bodyLen > MAX_SIM_FRAME_BYTES) {
          sock.destroy();
          return;
        }
        if (recvBuf.length < 4 + bodyLen) return;

        const slice = recvBuf.subarray(4, 4 + bodyLen);
        recvBuf = recvBuf.subarray(4 + bodyLen);

        void (async () => {
          try {
            const parsed = JSON.parse(slice.toString("utf8")) as Record<string, unknown>;
            if (parsed["protocol"] !== REACHY_PROTOCOL_VERSION) {
              sock.end(
                encodeLengthPrefixedJson({
                  accepted: false,
                  reason: "Invalid Reachy Mini protocol version.",
                }),
              );
              return;
            }
            requestsHandled += 1;
            const op = parsed["op"];
            if (op === "motor_frame") {
              const frame = parsed["frame"] as ReachyMotorFrame;
              if (!frame || !isValidFinitePose(frame.pose)) {
                sock.end(
                  encodeLengthPrefixedJson({
                    accepted: false,
                    reason: "Malformed motor frame.",
                  }),
                );
                return;
              }
              const ack = await options.simulator.sendMotorFrame(frame);
              sock.end(encodeLengthPrefixedJson({ ...ack }));
              return;
            }
            if (op === "halt") {
              options.simulator.sendHalt(
                typeof parsed["reason"] === "string" ? parsed["reason"] : "mtls_halt",
              );
              sock.end(encodeLengthPrefixedJson({ ok: true }));
              return;
            }
            if (op === "heartbeat") {
              const probe = await options.simulator.pingHeartbeat();
              sock.end(encodeLengthPrefixedJson({ ...probe }));
              return;
            }
            if (op === "camera_frame") {
              const w = typeof parsed["width"] === "number" ? parsed["width"] : 160;
              const h = typeof parsed["height"] === "number" ? parsed["height"] : 120;
              const pixels = options.simulator.captureCameraFrame(w, h);
              const frameBase64 = Buffer.from(pixels).toString("base64");
              pixels.fill(0);
              sock.end(encodeLengthPrefixedJson({ ok: true, frameBase64 }));
              return;
            }
            if (op === "status") {
              sock.end(
                encodeLengthPrefixedJson({
                  ok: true,
                  telemetry: options.simulator.getTelemetry(),
                }),
              );
              return;
            }
            sock.end(encodeLengthPrefixedJson({ ok: false, reason: "Unknown operation." }));
          } catch {
            sock.destroy();
          }
        })();
      });
    },
  );

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;

  return {
    host: addr.address,
    port: addr.port,
    serverCertSha256,
    simulator: options.simulator,
    getStats: () => ({
      acceptedConnections,
      rejectedClientCerts,
      applicationBytesReceived,
      requestsHandled,
    }),
    close: async () => {
      for (const s of activeSockets) {
        s.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
