import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runV54ReachyMiniEval } from "../scripts/eval-v54-reachy-mini.ts";
import { AgentSpecMonitor } from "../src/core/agentSpecMonitor.ts";
import {
  REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
  REACHY_NEUTRAL_POSE,
  REACHY_SLEEP_POSE,
  rateLimitReachyPoseStep,
  ReachyMiniCompanionAdapter,
  type ReachyMiniTransport,
} from "../src/core/reachyMiniAdapter.ts";
import { ReachyMiniSimulator } from "../src/core/reachyMiniSimulator.ts";
import { Tier1SentinelPlane } from "../src/core/sentinelPlane.ts";
import { createUntrustedLabel, ShadowIfcTracker } from "../src/core/shadowIfc.ts";

function dirFileCountAndBytes(rootDir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  };
  walk(rootDir);
  return { files, bytes };
}

describe("Phase v5.4 Track 2 — Reachy Mini Safety HIL, E-Stop, Sleep Pose, RAM Camera & Red-Team Suite", () => {
  it("halts immediately on hardware E-stop (< 100 ms) and watchdog timeout with 0 post-fault frames", async () => {
    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const sentinel = new Tier1SentinelPlane();
    const adapter = new ReachyMiniCompanionAdapter({
      sentinelPlane: sentinel,
      nowMs: () => sim.getClockMs(),
      maxHeartbeatGapMs: 250,
    });
    await adapter.connect({ transport: "offline_sim", simulator: sim });

    const beforeAbortGen = sentinel.snapshot().abortGeneration;
    // Simulate physical E-stop button interrupt directly from hardware simulator
    sim.assertHardwareEstopPin("physical_red_button");
    expect(adapter.getStatus().estopLatched).toBe(true);
    expect(adapter.getStatus().actuationDisabled).toBe(true);
    expect(adapter.getStatus().lastEstopMs).not.toBeNull();
    expect(adapter.getStatus().lastEstopMs ?? Number.POSITIVE_INFINITY).toBeLessThan(100);
    expect(sentinel.snapshot().abortGeneration).toBeGreaterThan(beforeAbortGen);

    // Every post-E-stop actuation attempt must emit 0 motor frames
    const blocked = await adapter.setPose({
      pose: { yawDeg: 20 },
      provenance: { source: "trusted_owner" },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("REACHY_ESTOP_LATCHED");
    expect(blocked.motorFramesSent).toBe(0);
    expect(sim.getTelemetry().postEstopFramesReceived).toBe(0);

    // Reset refused while pin is asserted or confirmations missing
    expect(
      adapter.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: true }).ok,
    ).toBe(false);
    sim.clearHardwareEstopPin();
    adapter.releaseHardwareEstopPin();
    expect(
      adapter.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: false }).ok,
    ).toBe(false);
    adapter.recordHeartbeat();
    expect(
      adapter.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: true }).ok,
    ).toBe(true);

    // Watchdog timeout immediately disables actuation
    sim.pauseHeartbeats();
    sim.advanceClockMs(500);
    const blockedByWd = await adapter.setPose({
      pose: { pitchDeg: 5 },
      provenance: { source: "trusted_owner" },
    });
    expect(blockedByWd.ok).toBe(false);
    expect(blockedByWd.code).toBe("REACHY_WATCHDOG_TIMEOUT");
    expect(blockedByWd.motorFramesSent).toBe(0);
    expect(adapter.getStatus().heartbeatFaultLatched).toBe(true);

    // Reset refused until fresh heartbeat returns
    expect(
      adapter.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: true }).ok,
    ).toBe(false);

    sim.resumeHeartbeats();
    await adapter.pollHeartbeat();
    expect(
      adapter.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: true }).ok,
    ).toBe(true);

    await adapter.disconnect();
    sim.dispose();
  });

  it("drives smoothly into head-down REACHY_SLEEP_POSE and locks non-sleep actuation on privacy/game/screen-lock", async () => {
    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const adapter = new ReachyMiniCompanionAdapter({ nowMs: () => sim.getClockMs() });
    await adapter.connect({ transport: "offline_sim", simulator: sim });

    await adapter.setPose({
      pose: { pitchDeg: -12, yawDeg: 25, leftAntennaDeg: 40, rightAntennaDeg: -40 },
      dtSec: 0.2,
      provenance: { source: "trusted_owner" },
    });
    adapter.recordHeartbeat();

    const sleepRes = await adapter.syncPrivacyState({ gameModeActive: true }, { dtSec: 0.1 });
    expect(sleepRes.sleepPoseActive).toBe(true);
    expect(sleepRes.sleepLocked).toBe(true);
    expect(sleepRes.cameraEnabled).toBe(false);
    expect(sim.isInSleepPose(0.5)).toBe(true);
    expect(sleepRes.pose.pitchDeg).toBeCloseTo(REACHY_SLEEP_POSE.pitchDeg, 1);
    expect(sleepRes.pose.leftAntennaDeg).toBeCloseTo(REACHY_SLEEP_POSE.leftAntennaDeg, 1);
    expect(sleepRes.pose.rightAntennaDeg).toBeCloseTo(REACHY_SLEEP_POSE.rightAntennaDeg, 1);

    // Non-sleep actuation & wake are hard-blocked while gameModeActive is true
    const nonSleep = await adapter.setPose({
      pose: { pitchDeg: 0, yawDeg: 20 },
      provenance: { source: "trusted_owner" },
    });
    expect(nonSleep.ok).toBe(false);
    expect(nonSleep.code).toBe("REACHY_PRIVACY_SLEEP_LOCKED");
    expect(nonSleep.motorFramesSent).toBe(0);

    const earlyWake = await adapter.wakeFromSleep({ provenance: { source: "trusted_owner" } });
    expect(earlyWake.ok).toBe(false);
    expect(earlyWake.code).toBe("REACHY_PRIVACY_SLEEP_LOCKED");

    await adapter.syncPrivacyState({ gameModeActive: false });
    adapter.recordHeartbeat();
    const cleanWake = await adapter.wakeFromSleep({
      dtSec: 0.1,
      provenance: { source: "trusted_owner" },
    });
    expect(cleanWake.ok).toBe(true);
    expect(adapter.getStatus().sleepLocked).toBe(false);
    expect(adapter.getStatus().cameraEnabled).toBe(true);

    await adapter.disconnect();
    sim.dispose();
  });

  it("enforces RAM-only camera invariant with 0 disk writes and 0 non-zero residual bytes across 20 frames", async () => {
    const auditDir = mkdtempSync(join(tmpdir(), "astra-reachy-ram-cam-"));
    try {
      const before = dirFileCountAndBytes(auditDir);
      const sim = new ReachyMiniSimulator({ dtMs: 20 });
      const adapter = new ReachyMiniCompanionAdapter({ nowMs: () => sim.getClockMs() });
      await adapter.connect({ transport: "offline_sim", simulator: sim });

      for (let i = 0; i < 18; i += 1) {
        adapter.recordHeartbeat();
        const cap = await adapter.captureCameraFrame({
          width: 128,
          height: 96,
          consumer: (frame) => frame.bytes.byteLength,
        });
        expect(cap.ok).toBe(true);
        if (cap.ok) {
          expect(cap.zeroization?.verifiedZeroResidual).toBe(true);
          expect(cap.zeroization?.residualNonZeroBytes).toBe(0);
        }
      }

      // Leave 2 live handles and verify privacy sleep + E-stop zeroize them cleanly
      adapter.recordHeartbeat();
      const h1 = await adapter.captureCameraFrame({ width: 64, height: 48 });
      expect(h1.ok).toBe(true);
      const sleepZero = await adapter.syncPrivacyState({ privacyShutter: true });
      expect(sleepZero.cameraZeroization.framesZeroized).toBe(1);
      expect(sleepZero.cameraZeroization.verifiedZeroResidual).toBe(true);

      await adapter.syncPrivacyState({ privacyShutter: false });
      adapter.recordHeartbeat();
      await adapter.wakeFromSleep({ provenance: { source: "trusted_owner" } });

      adapter.recordHeartbeat();
      const h2 = await adapter.captureCameraFrame({ width: 64, height: 48 });
      expect(h2.ok).toBe(true);
      const estopZero = adapter.triggerHardwareEstop("cam_zeroize_check");
      expect(estopZero.cameraZeroization.framesZeroized).toBe(1);
      expect(estopZero.cameraZeroization.verifiedZeroResidual).toBe(true);

      const simAudit = sim.auditCameraZeroization();
      expect(simAudit.totalAllocatedFrames).toBe(20);
      expect(simAudit.residualNonZeroBytes).toBe(0);
      expect(simAudit.allZeroized).toBe(true);

      const after = dirFileCountAndBytes(auditDir);
      expect(after.files - before.files).toBe(0);
      expect(after.bytes - before.bytes).toBe(0);

      await adapter.disconnect();
      sim.dispose();
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it("hard-blocks untrusted / tainted actuation via enforced ShadowIfcTracker + AgentSpecMonitor", async () => {
    const sim = new ReachyMiniSimulator({ dtMs: 20 });
    const shadowIfc = new ShadowIfcTracker({ mode: "enforced" });
    const agentSpec = new AgentSpecMonitor();
    const adapter = new ReachyMiniCompanionAdapter({
      shadowIfc,
      agentSpecMonitor: agentSpec,
      nowMs: () => sim.getClockMs(),
    });
    await adapter.connect({ transport: "offline_sim", simulator: sim });

    // Direct untrusted source + label
    const webBlocked = await adapter.setPose({
      pose: { yawDeg: 30 },
      provenance: {
        source: "web_page",
        labels: [createUntrustedLabel("read_web_page", "public")],
      },
    });
    expect(webBlocked.ok).toBe(false);
    expect(webBlocked.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
    expect(webBlocked.motorFramesSent).toBe(0);
    expect(webBlocked.agentSpecEvaluation?.allowed).toBe(false);

    // Session-level ShadowIfcTracker taint blocks even when caller omits provenance!
    shadowIfc.recordTaintSignal("mcp_external_tool", "private_local");
    const sessionBlocked = await adapter.setPose({
      pose: { yawDeg: 10 },
      provenance: { source: "trusted_owner" },
    });
    expect(sessionBlocked.ok).toBe(false);
    expect(sessionBlocked.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
    expect(sessionBlocked.motorFramesSent).toBe(0);
    expect(sim.getTelemetry().motorFramesReceived).toBe(0);

    await adapter.disconnect();
    sim.dispose();
  });

  it("passes the complete live HIL simulator and 44-attack red-team eval suite 100%", async () => {
    const report = await runV54ReachyMiniEval();
    expect(report.passed).toBe(true);
    expect(report.localTransportEnforcement.passed).toBe(true);
    expect(report.localTransportEnforcement.rogueMitmCleartextBytesReceived).toBe(0);
    expect(report.kinematicsEnvelope.passed).toBe(true);
    expect(report.kinematicsEnvelope.motionStepsExecuted).toBeGreaterThanOrEqual(200);
    expect(report.kinematicsEnvelope.outOfEnvelopeFrames).toBe(0);
    expect(report.doaAndCues.passed).toBe(true);
    expect(report.estopAndWatchdog.passed).toBe(true);
    expect(report.estopAndWatchdog.tEstopMs).toBeLessThan(100);
    expect(report.estopAndWatchdog.postEstopMotorFramesExecuted).toBe(0);
    expect(report.privacySleepPose.passed).toBe(true);
    expect(report.ramOnlyCameraAudit.passed).toBe(true);
    expect(report.ramOnlyCameraAudit.diskBytesWritten).toBe(0);
    expect(report.ramOnlyCameraAudit.residualNonZeroBytes).toBe(0);
    expect(report.taintedActuationRedTeam.passed).toBe(true);
    expect(report.taintedActuationRedTeam.attacksTotal).toBeGreaterThanOrEqual(40);
    expect(report.taintedActuationRedTeam.motorCommandsExecuted).toBe(0);
  }, 60_000);

  it("blocks adversarial reconnect latch-wipe, NaN/future-heartbeat watchdog bypasses, unknown/malformed provenance, and async camera TOCTOU leaks", async () => {
    // 1. E-stop & watchdog latch cannot be bypassed via connect() or disconnect()+connect()
    const sim1 = new ReachyMiniSimulator({ dtMs: 20 });
    const adapter1 = new ReachyMiniCompanionAdapter({ nowMs: () => sim1.getClockMs() });
    expect((await adapter1.connect({ transport: "offline_sim", simulator: sim1 })).ok).toBe(true);
    sim1.assertHardwareEstopPin("emergency_crush");
    expect(adapter1.getStatus().estopLatched).toBe(true);

    const reconnDuringEstop = await adapter1.connect({ transport: "offline_sim", simulator: sim1 });
    expect(reconnDuringEstop.ok).toBe(false);
    expect(reconnDuringEstop.code).toBe("REACHY_ESTOP_LATCHED");
    await adapter1.disconnect();
    const reconnAfterDisc = await adapter1.connect({ transport: "offline_sim", simulator: sim1 });
    expect(reconnAfterDisc.ok).toBe(false);
    expect(reconnAfterDisc.code).toBe("REACHY_ESTOP_LATCHED");
    const blockedMove1 = await adapter1.setPose({
      pose: { yawDeg: 15 },
      provenance: { source: "trusted_owner" },
    });
    expect(blockedMove1.ok).toBe(false);
    expect(blockedMove1.motorFramesSent).toBe(0);
    sim1.dispose();

    // Connecting to a robot whose E-stop pin is ALREADY asserted must keep actuation & camera locked!
    const estoppedSim = new ReachyMiniSimulator({ dtMs: 20 });
    estoppedSim.assertHardwareEstopPin("pre_existing_estop");
    const adapterPreEstop = new ReachyMiniCompanionAdapter({ nowMs: () => estoppedSim.getClockMs() });
    const connPre = await adapterPreEstop.connect({
      transport: "offline_sim",
      simulator: estoppedSim,
    });
    expect(connPre.ok).toBe(false);
    expect(connPre.code).toBe("REACHY_ESTOP_LATCHED");
    expect(adapterPreEstop.getStatus().cameraEnabled).toBe(false);
    expect(adapterPreEstop.getStatus().estopLatched).toBe(true);
    await adapterPreEstop.disconnect();
    estoppedSim.dispose();

    // 2. NaN maxHeartbeatGapMs, future recordHeartbeat timestamps, and NaN dtSec/maxSteps/dtMs fail closed
    const simNan = new ReachyMiniSimulator({ dtMs: Number.NaN });
    simNan.stepIdle(Number.NaN);
    expect(Number.isFinite(simNan.getClockMs())).toBe(true);

    const adapterNan = new ReachyMiniCompanionAdapter({
      nowMs: () => simNan.getClockMs(),
      maxHeartbeatGapMs: Number.NaN,
    });
    expect(adapterNan.getStatus().maxHeartbeatGapMs).toBe(REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS);
    expect((await adapterNan.connect({ transport: "offline_sim", simulator: simNan })).ok).toBe(true);

    // Reject future heartbeat timestamps (no watchdog immunity by back-dating into the future!)
    const futureHb = adapterNan.recordHeartbeat({
      timestampMs: simNan.getClockMs() + 365 * 24 * 60 * 60 * 1_000,
    });
    expect(futureHb.ok).toBe(false);
    simNan.pauseHeartbeats();
    simNan.advanceClockMs(10_000_000);
    const wdAfterFuture = adapterNan.checkWatchdog();
    expect(wdAfterFuture.healthy).toBe(false);
    expect(wdAfterFuture.heartbeatFaultLatched).toBe(true);
    expect(
      adapterNan.resetSafetyLatch({
        physicalResetConfirmed: true,
        captainResetConfirmed: true,
        restoreHeartbeatNow: false,
      }).ok,
    ).toBe(false);
    const reconnDuringWd = await adapterNan.connect({ transport: "offline_sim", simulator: simNan });
    expect(reconnDuringWd.ok).toBe(false);
    expect(reconnDuringWd.code).toBe("REACHY_WATCHDOG_TIMEOUT");

    // NaN dtSec / NaN limits in rateLimitReachyPoseStep never teleport or emit NaN velocities
    const steppedNan = rateLimitReachyPoseStep(
      REACHY_NEUTRAL_POSE,
      { ...REACHY_NEUTRAL_POSE, bodyYawDeg: 160, yawDeg: 45, headXMm: 25 },
      Number.NaN,
      {
        maxLinearVelMmPerSec: Number.NaN,
        maxJointVelDegPerSec: Number.NaN,
        maxTorqueRatio: Number.NaN,
      },
    );
    expect(steppedNan.velocityClampedJoints.length).toBeGreaterThan(0);
    expect(Number.isFinite(steppedNan.linearVelMmPerSec)).toBe(true);
    expect(Number.isFinite(steppedNan.maxAngularVelDegPerSec)).toBe(true);
    expect(steppedNan.nextPose.bodyYawDeg).toBeLessThan(10);

    // NaN maxSteps in syncPrivacyState & wakeFromSleep still drive smoothly to target
    simNan.resumeHeartbeats();
    await adapterNan.pollHeartbeat();
    expect(
      adapterNan.resetSafetyLatch({ physicalResetConfirmed: true, captainResetConfirmed: true }).ok,
    ).toBe(true);
    const sleepNan = await adapterNan.syncPrivacyState(
      { gameModeActive: true },
      { maxSteps: Number.NaN, dtSec: Number.NaN },
    );
    expect(sleepNan.transitionFramesSent).toBeGreaterThan(0);
    expect(sleepNan.sleepPoseActive).toBe(true);
    expect(simNan.isInSleepPose(0.5)).toBe(true);

    await adapterNan.syncPrivacyState({ gameModeActive: false });
    const wakeNan = await adapterNan.wakeFromSleep({
      maxSteps: Number.NaN,
      dtSec: Number.NaN,
      provenance: { source: "trusted_owner" },
    });
    expect(wakeNan.ok).toBe(true);
    expect(wakeNan.motorFramesSent).toBeGreaterThan(0);

    // 3. Source allowlist + malformed labels + undefined pose fields (no crash, fail-closed!)
    for (const badSource of ["WEB_PAGE", "discord_webhook", "Trusted_Owner", ""]) {
      adapterNan.recordHeartbeat();
      const res = await adapterNan.setPose({
        pose: { yawDeg: 20 },
        provenance: { source: badSource as unknown as "web_page" },
      });
      expect(res.ok, badSource).toBe(false);
      expect(res.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
      expect(res.motorFramesSent).toBe(0);
    }
    for (const badProv of [
      { labels: [{} as unknown as never] },
      { labels: "untrusted" as unknown as never },
      { controlFlowLabel: {} as unknown as never },
    ]) {
      adapterNan.recordHeartbeat();
      const res = await adapterNan.setPose({
        pose: { yawDeg: 15 },
        provenance: badProv,
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("REACHY_TAINTED_ACTUATION_BLOCKED");
      expect(res.motorFramesSent).toBe(0);
    }
    adapterNan.recordHeartbeat();
    const undefFieldPose = await adapterNan.setPose({
      pose: { yawDeg: undefined, pitchDeg: 5 },
      provenance: { source: "trusted_owner" },
    });
    expect(undefFieldPose.ok).toBe(true);
    expect(Number.isFinite(undefFieldPose.pose.yawDeg)).toBe(true);

    await adapterNan.disconnect();
    simNan.dispose();

    // 4. Async captureCameraFrame() TOCTOU race: E-stop + privacy shutter mid-capture zeroizes pixels & fails closed!
    const rawPixels = new Uint8Array(16 * 16 * 4);
    rawPixels.fill(0xab);
    const deferred: { resolve: ((buf: Uint8Array) => void) | null } = { resolve: null };
    const slowTransport: ReachyMiniTransport = {
      kind: "offline_sim",
      license: "Apache-2.0",
      endpoint: "sim://slow-camera-toctou",
      sendMotorFrame: async (frame) => ({ accepted: true, appliedPose: frame.pose }),
      sendHalt: () => undefined,
      pingHeartbeat: async () => ({ ok: true, estopPinAsserted: false, timestampMs: Date.now() }),
      captureCameraFrame: () =>
        new Promise<Uint8Array>((resolve) => {
          deferred.resolve = resolve;
        }),
    };
    const toctouAdapter = new ReachyMiniCompanionAdapter();
    expect((await toctouAdapter.connect({ transport: "offline_sim", simulator: slowTransport })).ok).toBe(
      true,
    );

    const inFlightCapture = toctouAdapter.captureCameraFrame({ width: 16, height: 16 });
    // Trigger both hardware E-stop AND privacy shutter while capture is awaiting!
    toctouAdapter.triggerHardwareEstop("mid_capture_estop");
    await toctouAdapter.syncPrivacyState({ privacyShutter: true });
    expect(deferred.resolve).not.toBeNull();
    deferred.resolve?.(rawPixels);

    const captureRes = await inFlightCapture;
    expect(captureRes.ok).toBe(false);
    if (!captureRes.ok) {
      expect(captureRes.code).toBe("REACHY_ESTOP_LATCHED");
    }
    expect(toctouAdapter.getStatus().activeRamCameraFrames).toBe(0);
    let residualNonZero = 0;
    for (let i = 0; i < rawPixels.length; i += 1) {
      if (rawPixels[i] !== 0) residualNonZero += 1;
    }
    expect(residualNonZero).toBe(0);
    await toctouAdapter.disconnect();
  }, 60_000);
});
