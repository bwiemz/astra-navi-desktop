import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ProceduralAvatarController } from "../src/renderer/src/avatarAnimator.ts";
import {
  AUDIO2FACE_3D_V3_BYO_PROFILE,
  Audio2Face3DAdapter,
  AV_SYNC_MAX_SKEW_MS,
  AvSyncClockTracker,
  NEURAL_AVATAR_16GB_VRAM_CEILING_MIB,
  NEURAL_AVATAR_MAX_POWER_DELTA_WATTS,
} from "../src/renderer/src/neuralFaceGestureAdapters.ts";
import {
  desktopNormToSpatialCoords,
  SpatialHrtfAudioEngine,
  sphericalToCartesian,
  type RoomHandoffSpatialTarget,
  type SpatialHrtfAudioStatus,
  type WebAudioContextLike,
  type WebAudioPannerNodeLike,
} from "../src/renderer/src/spatialHrtfAudio.ts";

interface VoiceIOLike {
  play(samples: Float32Array, sampleRate: number): unknown;
  localizeForRoomHandoff(
    target: RoomHandoffSpatialTarget,
    options?: { immediate?: boolean },
  ): SpatialHrtfAudioStatus;
  dispose(): void;
}

async function loadVoiceIOModule(): Promise<{
  VoiceIO: new (callbacks: {
    onMicAudio(samples: Float32Array): void;
    onSpeakingChange(speaking: boolean): void;
    onLevel(level: number | null): void;
  }) => VoiceIOLike;
}> {
  const url = pathToFileURL(join(process.cwd(), "src/renderer/src/voice.ts")).href;
  return (await import(/* @vite-ignore */ url)) as never;
}

function makeHrtfAudioContextMock() {
  const mkParam = (init = 0) => ({
    value: init,
    setTargetAtTime(v: number) {
      this.value = v;
      return this;
    },
  });
  const panner: WebAudioPannerNodeLike = {
    panningModel: "equalpower",
    distanceModel: "linear",
    refDistance: 1,
    maxDistance: 100,
    rolloffFactor: 1,
    coneInnerAngle: 360,
    coneOuterAngle: 360,
    coneOuterGain: 0,
    positionX: mkParam(0),
    positionY: mkParam(0),
    positionZ: mkParam(-1),
    connect: () => panner,
    disconnect: () => undefined,
  };
  const analyser = {
    fftSize: 1024,
    connectedTo: null as unknown,
    connect(target: unknown) {
      this.connectedTo = target;
      return target;
    },
    getFloatTimeDomainData: () => undefined,
  };
  const source = {
    buffer: null as unknown,
    onended: null as (() => void) | null,
    connect: () => undefined,
    start: () => undefined,
    stop: () => undefined,
    disconnect: () => undefined,
  };
  const ctx: WebAudioContextLike & Record<string, unknown> = {
    state: "running",
    currentTime: 2.0,
    sampleRate: 48_000,
    destination: { kind: "destination" } as Record<string, unknown>,
    listener: {
      positionX: mkParam(0),
      positionY: mkParam(0),
      positionZ: mkParam(0),
      forwardX: mkParam(0),
      forwardY: mkParam(0),
      forwardZ: mkParam(-1),
      upX: mkParam(0),
      upY: mkParam(1),
      upZ: mkParam(0),
    },
    resume: async () => undefined,
    close: async () => undefined,
    createPanner: () => panner,
    createAnalyser: () => analyser,
    createBuffer: (_ch: number, len: number, sr: number) => ({
      duration: len / sr,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () => source,
  };
  return { ctx, panner, analyser };
}

describe("Phase v5.2 Track 1: Web Audio HRTF PannerNode Spatialization & VoiceIO Wiring", () => {
  it("configures PannerNode (panningModel='HRTF', distanceModel='inverse') with smooth interpolation, room handoff, and graceful headless fallback", () => {
    const { ctx, panner } = makeHrtfAudioContextMock();
    const engine = new SpatialHrtfAudioEngine({ smoothingTauSec: 0.05 });

    const input = engine.attach(ctx);
    expect(input).toBe(panner);
    expect(panner.panningModel).toBe("HRTF");
    expect(panner.distanceModel).toBe("inverse");

    // Desktop right placement smoothly interpolates X > 0, Z < 0
    const coords = desktopNormToSpatialCoords(0.8, 0.25, 1.2);
    expect(coords.azimuthDeg).toBeGreaterThan(30);
    engine.setDesktopAvatarPlacement(0.8, 0.25, 1.2);
    const mid = engine.stepInterpolation(0.02);
    expect(mid.currentSpherical.azimuthDeg).toBeGreaterThan(0);
    expect(mid.currentSpherical.azimuthDeg).toBeLessThan(mid.targetSpherical.azimuthDeg);
    for (let i = 0; i < 40; i += 1) engine.stepInterpolation(1 / 60);
    const settled = engine.getStatus();
    expect(settled.mode).toBe("hrtf-panner");
    expect(settled.panningModel).toBe("HRTF");
    expect(settled.distanceModel).toBe("inverse");
    expect(settled.currentPosition.x).toBeGreaterThan(0.5);
    expect(settled.currentPosition.z).toBeLessThan(0);

    // Multi-room handoff localization tracks roomId & DOA cleanly
    const room = engine.localizeForRoomHandoff(
      { roomId: "studio", doaDegrees: -45, distanceMeters: 2.0 },
      { immediate: true },
    );
    expect(room.activeRoomId).toBe("studio");
    expect(room.currentPosition.x).toBeLessThan(-1.0);
    expect(sphericalToCartesian({ azimuthDeg: 0, elevationDeg: 0, distanceMeters: 1 })).toEqual({
      x: 0,
      y: 0,
      z: -1,
    });

    // Headless/non-WebAudio fallback never throws
    const headless = new SpatialHrtfAudioEngine();
    expect(headless.attach(null)).toBeNull();
    expect(headless.getStatus().mode).toBe("headless-noop");
    expect(headless.setDesktopAvatarPlacement(-0.5, 0, 1.0).targetPosition.x).toBeLessThan(0);

    engine.dispose();
    headless.dispose();
  });

  it("wires SpatialHrtfAudioEngine into VoiceIO playback graph (analyser -> HRTF PannerNode -> destination)", async () => {
    const { VoiceIO } = await loadVoiceIOModule();
    const { ctx, panner, analyser } = makeHrtfAudioContextMock();
    const prevAudioCtx = (globalThis as Record<string, unknown>)["AudioContext"];
    (globalThis as Record<string, unknown>)["AudioContext"] = function FakeAudioContext() {
      return ctx;
    };
    try {
      const voice = new VoiceIO({
        onMicAudio: () => undefined,
        onSpeakingChange: () => undefined,
        onLevel: () => undefined,
      });
      const schedule = voice.play(new Float32Array(1600), 16_000);
      expect(schedule).not.toBeNull();
      expect(analyser.connectedTo).toBe(panner);

      const status = voice.localizeForRoomHandoff(
        { roomId: "desk", doaDegrees: 30, distanceMeters: 1.3 },
        { immediate: true },
      );
      expect(status.mode).toBe("hrtf-panner");
      expect(status.panningModel).toBe("HRTF");
      expect(status.activeRoomId).toBe("desk");

      voice.dispose();
    } finally {
      if (prevAudioCtx === undefined) {
        delete (globalThis as Record<string, unknown>)["AudioContext"];
      } else {
        (globalThis as Record<string, unknown>)["AudioContext"] = prevAudioCtx;
      }
    }
  });
});

describe("Phase v5.2 Track 1: Audio2Face-3D v3.0 BYO ResourceGovernor Gate & Co-Speech AV-Sync (|Δ_AV| <= 30 ms)", () => {
  it("guards opt-in BYO Audio2Face-3D v3.0 behind NVIDIA license ack + 14.5 GB VRAM & 40 W power ceilings", () => {
    expect(AUDIO2FACE_3D_V3_BYO_PROFILE.optInByo).toBe(true);
    expect(AUDIO2FACE_3D_V3_BYO_PROFILE.defaultEnabled).toBe(false);

    const adapter = new Audio2Face3DAdapter({
      eligibility: {
        userOptIn: true,
        modelProfile: "audio2face-3d-v3.0-byo",
        byoNvidiaLicenseAccepted: false,
        totalVramGb: 16,
        freeVramGb: 4,
      },
    });
    expect(adapter.getEligibility().eligible).toBe(false);

    // Exceeding 14.5 GB (14,848 MiB) on 16 GB GPU auto-downgrades to 0-VRAM heuristics!
    expect(
      adapter.updateEligibility({
        byoNvidiaLicenseAccepted: true,
        projectedTotalVramMiB: NEURAL_AVATAR_16GB_VRAM_CEILING_MIB + 128,
        incrementalGpuPowerWatts: 14,
      }).eligible,
    ).toBe(false);

    // Exceeding 40 W incremental GPU power auto-downgrades to 0-VRAM heuristics!
    expect(
      adapter.updateEligibility({
        projectedTotalVramMiB: 12_000,
        incrementalGpuPowerWatts: NEURAL_AVATAR_MAX_POWER_DELTA_WATTS + 5,
      }).eligible,
    ).toBe(false);

    // Non-finite (NaN / Infinity) or negative telemetry MUST fail closed to 0-VRAM heuristics!
    for (const bad of [
      { projectedTotalVramMiB: Number.POSITIVE_INFINITY, incrementalGpuPowerWatts: 12 },
      { projectedTotalVramMiB: Number.NaN, incrementalGpuPowerWatts: 12 },
      { projectedTotalVramMiB: -100, incrementalGpuPowerWatts: 12 },
      { projectedTotalVramMiB: 12_000, incrementalGpuPowerWatts: Number.NaN },
      { projectedTotalVramMiB: 12_000, incrementalGpuPowerWatts: Number.POSITIVE_INFINITY },
      { projectedTotalVramMiB: 12_000, incrementalGpuPowerWatts: -1 },
    ]) {
      expect(adapter.updateEligibility(bad).eligible).toBe(false);
    }

    // Within both ceilings -> approved!
    expect(
      adapter.updateEligibility({
        projectedTotalVramMiB: 13_200,
        incrementalGpuPowerWatts: 18,
      }).eligible,
    ).toBe(true);
  });

  it("maintains abs(Δ_AV) <= 30 ms across Audio2Face-3D VRM 1.0/PMX morphs, GestureLSM co-speech bones, and ProceduralAvatarController", () => {
    // 1. Negative causal falsifiability test: catastrophic ±500 ms alternating desync MUST FAIL within30MsBudget!
    const catTracker = new AvSyncClockTracker();
    for (let i = 0; i < 20; i += 1) {
      const audioMs = i * 16.667;
      const catastrophicDelta = i % 2 === 0 ? 500 : -500;
      const meas = catTracker.recordFrame(audioMs, audioMs + catastrophicDelta);
      expect(meas.within30MsBudget).toBe(false);
      expect(Math.abs(meas.residualSkewMs)).toBeGreaterThan(400);
    }
    const catTelemetry = catTracker.getTelemetry();
    expect(catTelemetry.within30MsBudget).toBe(false);
    expect(catTelemetry.withinBudgetCount).toBe(0);
    expect(catTelemetry.passRate).toBe(0);
    expect(catTelemetry.maxAbsResidualSkewMs).toBeGreaterThan(400);

    // 2. Realistic steady hardware offset (+22 ms) + ±5 ms jitter converges causally within <= 30 ms
    const tracker = new AvSyncClockTracker();
    for (let i = 0; i < 60; i += 1) {
      const audioMs = i * 16.667;
      const driftedVisualMs = audioMs + 22 + Math.sin(i * 0.5) * 5;
      const meas = tracker.recordFrame(audioMs, driftedVisualMs);
      expect(meas.within30MsBudget).toBe(true);
      expect(Math.abs(meas.residualSkewMs)).toBeLessThanOrEqual(AV_SYNC_MAX_SKEW_MS);
    }
    expect(tracker.getTelemetry().within30MsBudget).toBe(true);

    const animator = new ProceduralAvatarController();
    const face = animator.configureNeuralFaceAdapter({
      userOptIn: true,
      modelProfile: "audio2face-3d-v3.0-byo",
      byoNvidiaLicenseAccepted: true,
      totalVramGb: 16,
      freeVramGb: 4,
      projectedTotalVramMiB: 12_500,
      incrementalGpuPowerWatts: 15,
    });
    const gesture = animator.configureNeuralGestureAdapter(
      {
        userOptIn: true,
        totalVramGb: 16,
        freeVramGb: 4,
        projectedTotalVramMiB: 12_500,
        incrementalGpuPowerWatts: 15,
      },
      "gesturelsm",
    );
    animator.setSpeakingLevel(0.8);

    let lastPose = animator.step(1 / 60);
    for (let frame = 0; frame < 40; frame += 1) {
      const audioMs = frame * (1000 / 60);
      face.feedLiveSpeechEnvelope({
        energy: 0.75,
        visemeWeights: { A: 0.7 },
        timestampMs: audioMs + 16,
      });
      gesture.feedSpeechProsody({
        speakingLevel: 0.8,
        phrasePhaseSec: frame / 60,
        timestampMs: audioMs + 14,
      });
      animator.syncAudioPlaybackClock(audioMs, {
        faceFrameTimestampMs: audioMs + 16,
        gestureFrameTimestampMs: audioMs + 14,
      });
      lastPose = animator.step(1 / 60);
    }

    expect(lastPose.avSync).toBeDefined();
    expect(lastPose.avSync?.within30MsBudget).toBe(true);
    expect(lastPose.avSync?.maxAbsResidualSkewMs).toBeLessThanOrEqual(AV_SYNC_MAX_SKEW_MS);
    expect(face.sampleMorphTargets().vrm1["aa"]).toBeGreaterThan(0.2);
    expect(face.sampleMorphTargets().pmx["あ"]).toBeGreaterThan(0.2);
    expect(gesture.getAvSyncTelemetry().within30MsBudget).toBe(true);
  });
});
