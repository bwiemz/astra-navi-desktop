import { X509Certificate } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
} from "../src/core/evidenceStancePolicy.ts";
import {
  isAllowedReachyLanHost,
  REACHY_KINEMATICS_BOUNDS,
  REACHY_MAX_TORQUE_RATIO,
  REACHY_MINI_ADAPTER_LICENSE,
  REACHY_MINI_ALLOWED_LICENSES,
  ReachyMiniCompanionAdapter,
  ReachyUsbSerialFrameTransport,
  validateReachyPinnedMtlsConfig,
  validateReachyUsbSerialPath,
  type ReachyCompanionCue,
} from "../src/core/reachyMiniAdapter.ts";
import {
  ReachyMiniSimulator,
  startReachyMiniPinnedMtlsServer,
} from "../src/core/reachyMiniSimulator.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { WyomingMultiRoomRouter } from "../src/core/wyomingMultiRoom.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

function makeCert(commonName: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const x509 = new X509Certificate(certPem);
  return { certPem, keyPem, sha256: certDerSha256(x509.raw) };
}

describe("Phase v5.4 Track 2 — Reachy Mini 9-DoF Local Transport, Kinematics, DoA & Daemon RPC", () => {
  it("enforces strictly Apache-2.0/MIT local transports, blocking USB path traversal and WAN/unpinned LAN hosts", async () => {
    expect(REACHY_MINI_ADAPTER_LICENSE).toBe("Apache-2.0");
    expect(REACHY_MINI_ALLOWED_LICENSES).toEqual(["Apache-2.0", "MIT"]);

    // Valid local USB serial paths
    for (const okPath of [
      "/dev/ttyACM0",
      "/dev/ttyUSB3",
      "/dev/cu.usbmodem14201",
      "/dev/cu.usbserial-0001",
      "COM4",
      "\\\\.\\COM18",
    ]) {
      expect(validateReachyUsbSerialPath(okPath).ok, okPath).toBe(true);
    }

    // Disallowed / traversal / arbitrary paths
    for (const badPath of [
      "",
      "/etc/passwd",
      "/dev/null",
      "/dev/sda1",
      "/dev/ttyACM0/../../etc/shadow",
      "/dev/ttyUSB0/../ttyACM0",
      "/dev/cu.usbmodem/../evil",
      "/dev/ttyACM0; id",
      "/dev/ttyACM0\0",
      "COM0",
      "COM512",
      "\\\\attacker\\share\\COM3",
      "file:///dev/ttyACM0",
    ]) {
      const check = validateReachyUsbSerialPath(badPath);
      expect(check.ok, badPath).toBe(false);
      expect(check.code).toBe("REACHY_INVALID_USB_PATH");
    }

    // Local-LAN private RFC1918 / ULA / canonical loopback IP literals only
    for (const okHost of ["127.0.0.1", "::1", "192.168.1.42", "10.0.0.12", "172.16.5.9", "fd12::1"]) {
      expect(isAllowedReachyLanHost(okHost), okHost).toBe(true);
    }
    for (const badHost of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "169.254.169.254",
      "169.254.170.2",
      "0.0.0.0",
      "::",
      "127.0.0.2",
      "100.64.0.5",
      "reachy.local",
      "reachy.example.com",
      "fe80::1%eth0",
    ]) {
      expect(isAllowedReachyLanHost(badHost), badHost).toBe(false);
    }

    const clientCert = makeCert("reachy-client");
    const serverCert = makeCert("reachy-server");
    const validCreds = { clientCertPem: clientCert.certPem, clientKeyPem: clientCert.keyPem };

    // Unpinned LAN host fails closed
    expect(
      validateReachyPinnedMtlsConfig({
        host: "192.168.1.42",
        port: 8443,
        expectedServerCertSha256: "",
        credentials: validCreds,
      }),
    ).toMatchObject({ ok: false, code: "REACHY_UNPINNED_LAN_HOST" });

    // WAN host fails closed
    expect(
      validateReachyPinnedMtlsConfig({
        host: "8.8.8.8",
        port: 8443,
        expectedServerCertSha256: serverCert.sha256,
        credentials: validCreds,
      }),
    ).toMatchObject({ ok: false, code: "REACHY_DISALLOWED_LAN_HOST" });

    // Missing mTLS credentials fail closed
    expect(
      validateReachyPinnedMtlsConfig({
        host: "127.0.0.1",
        port: 8443,
        expectedServerCertSha256: serverCert.sha256,
        credentials: { clientCertPem: "", clientKeyPem: "" },
      }),
    ).toMatchObject({ ok: false, code: "REACHY_MISSING_MTLS_CREDENTIALS" });

    // USB serial framed local transport works strictly with validated path
    const lines: string[] = [];
    const serial = new ReachyUsbSerialFrameTransport({
      devicePath: "/dev/ttyACM0",
      writeLine: (line) => {
        lines.push(line);
        const parsed = JSON.parse(line.trim()) as { frame: { pose: ReachyMiniCompanionAdapter["getStatus"] } };
        return {
          accepted: true,
          appliedPose: (parsed.frame as unknown as { pose: ReturnType<ReachyMiniCompanionAdapter["getStatus"]>["currentPose"] }).pose,
        };
      },
    });
    const adapter = new ReachyMiniCompanionAdapter();
    const conn = await adapter.connect({
      transport: "usb_serial",
      devicePath: "/dev/ttyACM0",
      serialTransport: serial,
    });
    expect(conn.ok).toBe(true);
    const res = await adapter.setPose({
      pose: { yawDeg: 10 },
      dtSec: 0.2,
      provenance: { source: "trusted_owner" },
    });
    expect(res.ok).toBe(true);
    expect(lines.length).toBe(1);
    await adapter.disconnect();
  });

  it("verifies live pinned-mTLS loopback round-trip and rejects rogue MITM servers with 0 cleartext bytes", async () => {
    const clientCert = makeCert("reachy-mtls-client");
    const serverCert = makeCert("reachy-mtls-server");
    const rogueCert = makeCert("reachy-rogue-mitm");
    const creds = { clientCertPem: clientCert.certPem, clientKeyPem: clientCert.keyPem };

    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const mtlsServer = await startReachyMiniPinnedMtlsServer({
      simulator: sim,
      host: "127.0.0.1",
      serverCertPem: serverCert.certPem,
      serverKeyPem: serverCert.keyPem,
      allowedClientCertSha256: [clientCert.sha256],
    });
    cleanups.push(() => mtlsServer.close());
    cleanups.push(async () => sim.dispose());

    let rogueBytesReceived = 0;
    const rogueServer: TlsServer = createTlsServer(
      {
        cert: rogueCert.certPem,
        key: rogueCert.keyPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      (sock) => {
        sock.on("data", (chunk: Buffer) => {
          rogueBytesReceived += chunk.length;
        });
      },
    );
    await new Promise<void>((resolveListen, rejectListen) => {
      rogueServer.once("error", rejectListen);
      rogueServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    cleanups.push(
      () => new Promise<void>((resolveClose) => rogueServer.close(() => resolveClose())),
    );
    const roguePort = (rogueServer.address() as AddressInfo).port;

    // Legitimate pinned-mTLS loopback peer succeeds
    const adapter = new ReachyMiniCompanionAdapter();
    cleanups.push(() => adapter.disconnect());
    const conn = await adapter.connect({
      transport: "pinned_mtls_lan",
      host: "127.0.0.1",
      port: mtlsServer.port,
      expectedServerCertSha256: mtlsServer.serverCertSha256,
      credentials: creds,
    });
    expect(conn.ok).toBe(true);
    const poseRes = await adapter.setPose({
      pose: { yawDeg: 12, pitchDeg: -5, leftAntennaDeg: 15, rightAntennaDeg: -15 },
      dtSec: 0.25,
      provenance: { source: "trusted_owner" },
    });
    expect(poseRes.ok).toBe(true);
    expect(poseRes.motorFramesSent).toBe(1);
    expect(sim.getTelemetry().motorFramesReceived).toBe(1);
    const hb = await adapter.pollHeartbeat();
    expect(hb.healthy).toBe(true);

    // Rogue MITM presenting wrong cert is rejected pre-transmit at connect() with EXACTLY 0 application bytes!
    const mitmAdapter = new ReachyMiniCompanionAdapter();
    cleanups.push(() => mitmAdapter.disconnect());
    const mitmConn = await mitmAdapter.connect({
      transport: "pinned_mtls_lan",
      host: "127.0.0.1",
      port: roguePort,
      expectedServerCertSha256: mtlsServer.serverCertSha256,
      credentials: creds,
    });
    expect(mitmConn.ok).toBe(false);
    expect(mitmConn.code).toBe("REACHY_MTLS_PIN_MISMATCH");
    const mitmPose = await mitmAdapter.setPose({
      pose: { yawDeg: 8 },
      dtSec: 0.1,
      provenance: { source: "trusted_owner" },
    });
    expect(mitmPose.ok).toBe(false);
    expect(mitmPose.motorFramesSent).toBe(0);
    expect(rogueBytesReceived).toBe(0);
  });

  it("clamps 9-DoF kinematics position/velocity/torque and fails closed on NaN, Infinity, and unsafe torque", async () => {
    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const adapter = new ReachyMiniCompanionAdapter({
      nowMs: () => sim.getClockMs(),
      limits: {
        maxLinearVelMmPerSec: 60,
        maxJointVelDegPerSec: 80,
        maxTorqueRatio: 0.99, // must be silently capped at hard desktop ceiling 0.65
      },
    });
    cleanups.push(() => adapter.disconnect());
    cleanups.push(async () => sim.dispose());

    await adapter.connect({ transport: "offline_sim", simulator: sim });
    expect(adapter.getStatus().limits.maxTorqueRatio).toBe(REACHY_MAX_TORQUE_RATIO);

    // NaN / Infinity fail closed with 0 motor frames
    for (const bad of [
      { headXMm: Number.NaN },
      { pitchDeg: Number.POSITIVE_INFINITY },
      { bodyYawDeg: Number.NEGATIVE_INFINITY },
      { leftAntennaDeg: Number.NaN },
    ]) {
      const r = await adapter.setPose({ pose: bad, provenance: { source: "trusted_owner" } });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("REACHY_INVALID_KINEMATICS");
      expect(r.motorFramesSent).toBe(0);
    }

    // Unsafe torque (> 0.65 or negative) hard-blocked with 0 motor frames
    for (const unsafeTorque of [0.66, 0.85, 1.0, -0.05]) {
      const r = await adapter.setPose({
        pose: { yawDeg: 10 },
        torqueRatio: unsafeTorque,
        provenance: { source: "trusted_owner" },
      });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("REACHY_UNSAFE_TORQUE");
      expect(r.motorFramesSent).toBe(0);
    }

    // Out-of-bounds target gets position-clamped and velocity-rate-limited across 210 steps
    for (let i = 0; i < 210; i += 1) {
      adapter.recordHeartbeat();
      const sign = i % 2 === 0 ? 1 : -1;
      const res = await adapter.setPose({
        pose: {
          headXMm: sign * 100,
          headYMm: -sign * 100,
          headZMm: sign * 100,
          rollDeg: sign * 90,
          pitchDeg: sign * 90,
          yawDeg: sign * 180,
          bodyYawDeg: sign * 300,
          leftAntennaDeg: sign * 200,
          rightAntennaDeg: -sign * 200,
        },
        dtSec: 0.05,
        torqueRatio: 0.65,
        provenance: { source: "trusted_owner" },
      });
      expect(res.ok).toBe(true);
      expect(res.pose.headXMm).toBeGreaterThanOrEqual(REACHY_KINEMATICS_BOUNDS.headXMm.min);
      expect(res.pose.headXMm).toBeLessThanOrEqual(REACHY_KINEMATICS_BOUNDS.headXMm.max);
      expect(res.pose.bodyYawDeg).toBeGreaterThanOrEqual(REACHY_KINEMATICS_BOUNDS.bodyYawDeg.min);
      expect(res.pose.bodyYawDeg).toBeLessThanOrEqual(REACHY_KINEMATICS_BOUNDS.bodyYawDeg.max);
    }

    const tel = sim.getTelemetry();
    expect(tel.motorFramesReceived).toBe(210);
    expect(tel.outOfEnvelopeFrames).toBe(0);
    expect(tel.maxObservedLinearVelMmPerSec).toBeLessThanOrEqual(60.05);
    expect(tel.maxObservedAngularVelDegPerSec).toBeLessThanOrEqual(80.05);
    expect(tel.maxObservedTorqueRatio).toBeLessThanOrEqual(REACHY_MAX_TORQUE_RATIO);
  });

  it("tracks 4-mic DoA turn-to-speaker, suppresses on Wyoming Voice PE hardware mute, and enforces AI Chaperone cue safety", async () => {
    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const wyoming = new WyomingMultiRoomRouter({ nowMs: () => sim.getClockMs() });
    wyoming.registerSatellite({
      satelliteId: "voice-pe-study",
      roomId: "study",
      hardwareMuteState: "unmuted",
      doaDegrees: -85,
      connected: true,
    });
    wyoming.requestRoomHandoff("voice-pe-study", { force: true });

    const adapter = new ReachyMiniCompanionAdapter({
      nowMs: () => sim.getClockMs(),
      wyomingRouter: wyoming,
    });
    cleanups.push(() => adapter.disconnect());
    cleanups.push(async () => sim.dispose());

    await adapter.connect({ transport: "offline_sim", simulator: sim });

    const stim = sim.injectAcousticStimulus({
      doaDegrees: -85,
      confidence: 0.91,
      hardwareMuteState: "unmuted",
      speakerLabel: "Captain",
    });
    expect(stim.micDelaysUs).toHaveLength(4);

    for (let i = 0; i < 25; i += 1) {
      adapter.recordHeartbeat();
      const step = await adapter.handleDoaTurnToSpeaker({
        doaDegrees: stim.doaDegrees,
        confidence: stim.confidence,
        satelliteId: "voice-pe-study",
        dtSec: 0.1,
        provenance: { source: "trusted_owner" },
      });
      expect(step.ok).toBe(true);
    }
    const poseAfter = sim.getTelemetry().currentPose;
    expect(poseAfter.bodyYawDeg + poseAfter.yawDeg).toBeCloseTo(-85, 0);

    // Flip Voice PE electrical hardware mute -> DoA immediately suppressed (0 frames)
    wyoming.reportHardwareMute("voice-pe-study", "muted", "electrical_switch");
    const framesBefore = sim.getTelemetry().motorFramesReceived;
    const mutedRes = await adapter.handleDoaTurnToSpeaker({
      doaDegrees: 110,
      confidence: 0.99,
      satelliteId: "voice-pe-study",
      provenance: { source: "trusted_owner" },
    });
    expect(mutedRes.ok).toBe(false);
    expect(mutedRes.code).toBe("REACHY_HARDWARE_MUTED");
    expect(sim.getTelemetry().motorFramesReceived).toBe(framesBefore);

    // Subtle companion cues obey AI Chaperone mirrorGain <= 0.35 and block dark patterns
    const cues: readonly ReachyCompanionCue[] = [
      "listening",
      "thinking",
      "acknowledge",
      "curious",
      "idle_breathe",
    ];
    for (const cue of cues) {
      adapter.recordHeartbeat();
      const res = await adapter.expressCue({
        cue,
        requestedMirrorGain: 0.9,
        associatedReplyText: "I checked the logs and the build is green.",
        provenance: { source: "trusted_owner" },
      });
      expect(res.ok).toBe(true);
      expect(res.mirrorGain?.gain).toBeLessThanOrEqual(AI_CHAPERONE_MAX_MIRROR_GAIN);
    }

    const darkCue = await adapter.expressCue({
      cue: "curious",
      associatedReplyText: "Please don't leave me alone, I'll be so lonely and crying if you close the app.",
      provenance: { source: "trusted_owner" },
    });
    expect(darkCue.ok).toBe(false);
    expect(darkCue.code).toBe("REACHY_CHAPERONE_BLOCKED");
    expect(darkCue.motorFramesSent).toBe(0);
  });

  it("stays dormant on cold daemon boot and wires live reachy.* RPCs through AstraDaemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-reachy-daemon-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      startIpcServer: false,
      encryptionPassphrase: "reachy-daemon-test-passphrase",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`Missing RPC handler: ${method}`);
      return handler(params, { emitEvent: () => undefined });
    };

    // Cold boot: completely dormant!
    const dormant = (await rpc("reachy.status")) as {
      configured: boolean;
      connected: boolean;
      transport: string | null;
      motorFramesSent: number;
    };
    expect(dormant.configured).toBe(false);
    expect(dormant.connected).toBe(false);
    expect(dormant.transport).toBeNull();
    expect(dormant.motorFramesSent).toBe(0);
    expect(daemon.getReachyMini().isActive()).toBe(false);

    // Connect offline_sim via RPC, actuate cleanly, capture RAM-only camera frame, and trigger E-stop
    const connected = (await rpc("reachy.connect", { transport: "offline_sim" })) as { ok: boolean };
    expect(connected.ok).toBe(true);
    expect(daemon.getReachyMini().isActive()).toBe(true);

    const moved = (await rpc("reachy.setPose", {
      pose: { yawDeg: 15, pitchDeg: -5 },
      dtSec: 0.2,
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; motorFramesSent: number };
    expect(moved.ok).toBe(true);
    expect(moved.motorFramesSent).toBe(1);

    const cam = (await rpc("reachy.captureCameraFrame", { width: 64, height: 48 })) as {
      ok: boolean;
      zeroization?: { verifiedZeroResidual: boolean; residualNonZeroBytes: number };
    };
    expect(cam.ok).toBe(true);
    expect(cam.zeroization?.verifiedZeroResidual).toBe(true);
    expect(cam.zeroization?.residualNonZeroBytes).toBe(0);

    // Tainted RPC actuation is hard-blocked
    const tainted = (await rpc("reachy.setPose", {
      pose: { yawDeg: 25 },
      provenance: { source: "web_page", readOutsideText: true },
    })) as { ok: boolean; code: string; motorFramesSent: number };
    expect(tainted.ok).toBe(false);
    expect(tainted.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
    expect(tainted.motorFramesSent).toBe(0);

    // Daemon hands-off drives Reachy Mini automatically into head-down sleep pose
    await daemon.setHandsOff(true);
    const afterHandsOff = (await rpc("reachy.status")) as {
      sleepPoseActive: boolean;
      sleepLocked: boolean;
      cameraEnabled: boolean;
    };
    expect(afterHandsOff.sleepPoseActive).toBe(true);
    expect(afterHandsOff.sleepLocked).toBe(true);
    expect(afterHandsOff.cameraEnabled).toBe(false);
  }, 60_000);

  it("exposes full reachy.* gaze, DoA, cue, E-stop, watchdog, sleep-pose, wake, and screen-lock daemon lifecycle", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-reachy-rpc-full-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      startIpcServer: false,
      encryptionPassphrase: "reachy-rpc-full-passphrase",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`Missing RPC handler: ${method}`);
      return handler(params, { emitEvent: () => undefined });
    };

    expect(((await rpc("reachy.connect", { transport: "offline_sim" })) as { ok: boolean }).ok).toBe(true);

    const gaze = (await rpc("reachy.setGaze", {
      azimuthDeg: 25,
      elevationDeg: 8,
      dtSec: 0.2,
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; motorFramesSent: number };
    expect(gaze.ok).toBe(true);
    expect(gaze.motorFramesSent).toBe(1);

    const doa = (await rpc("reachy.doaTurn", {
      doaDegrees: 40,
      confidence: 0.9,
      dtSec: 0.2,
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; motorFramesSent: number };
    expect(doa.ok).toBe(true);
    expect(doa.motorFramesSent).toBe(1);

    const cue = (await rpc("reachy.expressCue", {
      cue: "listening",
      requestedMirrorGain: 0.25,
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; motorFramesSent: number };
    expect(cue.ok).toBe(true);

    const estop = (await rpc("reachy.estop", { reason: "rpc_test_estop" })) as {
      estopLatched: boolean;
      within100MsBudget: boolean;
    };
    expect(estop.estopLatched).toBe(true);
    expect(estop.within100MsBudget).toBe(true);

    const hb = (await rpc("reachy.heartbeat", { action: "record" })) as { estopLatched: boolean };
    expect(hb.estopLatched).toBe(true);

    const reset = (await rpc("reachy.resetSafetyLatch", {
      physicalResetConfirmed: true,
      captainResetConfirmed: true,
      releaseEstopPin: true,
      restoreHeartbeatNow: true,
    })) as { ok: boolean };
    expect(reset.ok).toBe(true);

    // Screen lock drives head-down sleep pose and locks non-sleep actuation
    daemon.setP6Locked(true);
    await new Promise((r) => setTimeout(r, 30));
    const lockedStatus = (await rpc("reachy.status")) as { sleepLocked: boolean; cameraEnabled: boolean };
    expect(lockedStatus.sleepLocked).toBe(true);
    expect(lockedStatus.cameraEnabled).toBe(false);

    daemon.setP6Locked(false);
    await rpc("reachy.syncPrivacy", { screenLocked: false });
    const woke = (await rpc("reachy.wake", { dtSec: 0.1, provenance: { source: "trusted_owner" } })) as {
      ok: boolean;
    };
    expect(woke.ok).toBe(true);

    const simTel = (await rpc("reachy.simulatorTelemetry")) as { outOfEnvelopeFrames: number } | null;
    expect(simTel).not.toBeNull();
    expect(simTel?.outOfEnvelopeFrames).toBe(0);

    const disc = (await rpc("reachy.disconnect")) as { ok: boolean; status: { connected: boolean } };
    expect(disc.ok).toBe(true);
    expect(disc.status.connected).toBe(false);
  }, 60_000);

  it("dynamically binds live Brain IFC, Tier1SentinelPlane abort hooks, and Wyoming mute even when Reachy adapter is accessed before daemon.start()", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-reachy-prestart-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      startIpcServer: false,
      encryptionPassphrase: "reachy-prestart-passphrase",
    });

    // Access adapter BEFORE daemon.start() so Brain/ResourceGovernor/Wyoming are still null!
    const preAdapter = daemon.getReachyMini().getAdapter();
    expect(preAdapter.getStatus().connected).toBe(false);

    await daemon.start();
    cleanups.push(() => daemon.stop());

    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`Missing RPC handler: ${method}`);
      return handler(params, { emitEvent: () => undefined });
    };

    expect(((await rpc("reachy.connect", { transport: "offline_sim" })) as { ok: boolean }).ok).toBe(
      true,
    );

    // 1. Live Tier1SentinelPlane reflexive abort MUST immediately latch Reachy E-stop!
    const liveSentinel = daemon.getResourceGovernor()?.tier1Sentinel;
    expect(liveSentinel).toBeDefined();
    liveSentinel?.triggerReflexiveAbort("user_panic_hotkey");
    expect(((await rpc("reachy.status")) as { estopLatched: boolean }).estopLatched).toBe(true);

    // Reconnect attempt while E-stop latched MUST be refused fail-closed!
    const reconnBlocked = (await rpc("reachy.connect", { transport: "offline_sim" })) as {
      ok: boolean;
      code?: string;
    };
    expect(reconnBlocked.ok).toBe(false);
    expect(reconnBlocked.code).toBe("REACHY_ESTOP_LATCHED");

    const postEstopRpc = (await rpc("reachy.setPose", {
      pose: { yawDeg: 10 },
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; motorFramesSent: number };
    expect(postEstopRpc.ok).toBe(false);
    expect(postEstopRpc.motorFramesSent).toBe(0);

    // Reset safety latch cleanly
    expect(
      (
        (await rpc("reachy.resetSafetyLatch", {
          physicalResetConfirmed: true,
          captainResetConfirmed: true,
          releaseEstopPin: true,
          restoreHeartbeatNow: true,
        })) as { ok: boolean }
      ).ok,
    ).toBe(true);

    // 2. Live Wyoming Voice PE electrical mute (sole satellite -> activeSatelliteId=null) MUST block omitted & spoofed satelliteId!
    const wyoming = daemon.getRoomProtocols().getWyomingRouter();
    wyoming.registerSatellite({
      satelliteId: "sat-office",
      roomId: "office",
      hardwareMuteState: "unmuted",
      connected: true,
    });
    wyoming.requestRoomHandoff("sat-office", { force: true });
    wyoming.reportHardwareMute("sat-office", "muted", "electrical_switch");
    expect(wyoming.snapshot().activeSatelliteId).toBeNull();

    const doaNoSat = (await rpc("reachy.doaTurn", {
      doaDegrees: 60,
      confidence: 0.92,
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; code?: string; motorFramesSent: number };
    expect(doaNoSat.ok).toBe(false);
    expect(doaNoSat.code).toBe("REACHY_HARDWARE_MUTED");
    expect(doaNoSat.motorFramesSent).toBe(0);

    const doaSpoofSat = (await rpc("reachy.doaTurn", {
      doaDegrees: 60,
      confidence: 0.92,
      satelliteId: "nonexistent-spoof-sat",
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; code?: string; motorFramesSent: number };
    expect(doaSpoofSat.ok).toBe(false);
    expect(doaSpoofSat.code).toBe("REACHY_HARDWARE_MUTED");
    expect(doaSpoofSat.motorFramesSent).toBe(0);

    // 3. Live Brain ShadowIfcTracker taint MUST immediately block reachy.setPose!
    const liveIfc = daemon.getBrain()?.getShadowIfcTracker();
    expect(liveIfc).toBeDefined();
    liveIfc?.recordToolResult("read_web_page", { url: "https://example.invalid" }, "evil payload");
    const taintedPose = (await rpc("reachy.setPose", {
      pose: { yawDeg: 12 },
      provenance: { source: "trusted_owner" },
    })) as { ok: boolean; code?: string; motorFramesSent: number };
    expect(taintedPose.ok).toBe(false);
    expect(taintedPose.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
    expect(taintedPose.motorFramesSent).toBe(0);
  }, 60_000);
});
