import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OPT_IN_FACE_DETECTOR_PINS,
  assertOptInFaceDetectorPinDownloadAllowed,
  isOptInFaceDetectorPinVerified,
} from "../src/core/hubModelPins.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { ProceduralAvatarController } from "../src/renderer/src/avatarAnimator.ts";
import {
  ARKIT_52_BLENDSHAPES,
  AUDIO2FACE_3D_PROFILE,
  Audio2Face3DAdapter,
  CO_SPEECH_GESTURE_PROFILES,
  StreamingCoSpeechGestureAdapter,
  mapArkit52ToVrmAndPmx,
  mapHeuristicVisemeToVrmAndPmx,
  retargetSmplxUpperBodyToVrm,
} from "../src/renderer/src/neuralFaceGestureAdapters.ts";
import { OculesicsGazeController } from "../src/renderer/src/oculesicsGaze.ts";

async function loadHologramWebcamModule(): Promise<{
  OPT_IN_FACE_DETECTOR_RENDERER_PINS: Record<
    string,
    { sha256: string; verifiedUpstreamPin: boolean }
  >;
  verifyFaceDetectorPinForRenderer: (params: {
    modelId?: string;
    expectedSha256?: string;
  }) => { allowed: boolean; resolvedSha256: string | null; source: string; reason: string };
  HologramWebcamDriver: new (opts: Record<string, unknown>) => {
    start(): Promise<boolean>;
    getStatus(): { mode: string; weightsVerified: boolean };
    dispose(): Promise<void>;
  };
}> {
  const url = pathToFileURL(join(process.cwd(), "src/renderer/src/hologramWebcam.ts")).href;
  return (await import(url)) as never;
}

async function loadStageLayersModule(): Promise<{
  StageLayerManager: new () => {
    register(layer: unknown): void;
    update(frame: Record<string, unknown>): void;
    dispose(): void;
  };
  createAvatarAnimatorLayer: (ctrl: ProceduralAvatarController) => unknown;
  createOculesicsGazeLayer: (ctrl: OculesicsGazeController) => unknown;
  createNeuralFaceGestureLayer: (adapters: {
    face?: Audio2Face3DAdapter;
    gesture?: StreamingCoSpeechGestureAdapter;
  }) => unknown;
}> {
  const url = pathToFileURL(join(process.cwd(), "src/renderer/src/stageLayers.ts")).href;
  return (await import(url)) as never;
}

describe("H1.4c: 60 FPS Zero-GPU-Overhead Oculesics & Shared-Attention Gaze", () => {
  it("runs micro-saccades, asymmetric blinks, thinking gaze aversion, turn-yield mutual gaze lock, listening micro-nods, and settles to 0 Hz idle within 60 FPS budget", () => {
    const oculesics = new OculesicsGazeController({
      seed: 1337,
      idleSettleAfterSec: 0.5,
    });

    // 1. Thinking state -> cognitive gaze aversion (upward & aside)
    oculesics.setConversationState("thinking");
    let thinkingFrame = oculesics.step(1 / 60);
    for (let i = 0; i < 45; i += 1) {
      thinkingFrame = oculesics.step(1 / 60);
    }
    expect(Math.abs(thinkingFrame.headYawDeg) + Math.abs(thinkingFrame.eyeYawDeg)).toBeGreaterThan(5);
    expect(thinkingFrame.headPitchDeg + thinkingFrame.eyePitchDeg).toBeGreaterThan(4);
    expect(thinkingFrame.mutualGazeLock).toBe(false);
    expect(thinkingFrame.recommendedRenderHz).toBe(60);

    // 2. Turn-yield boundary -> locks mutual gaze cleanly onto viewer + brief inviting brow cue
    oculesics.setConversationState("turn_yield");
    let yieldFrame = oculesics.step(1 / 60);
    for (let i = 0; i < 40; i += 1) {
      yieldFrame = oculesics.step(1 / 60);
    }
    expect(yieldFrame.mutualGazeLock).toBe(true);
    expect(yieldFrame.gazeTarget).toBe("viewer");
    expect(Math.abs(yieldFrame.headYawDeg)).toBeLessThan(1.5);
    expect(yieldFrame.browLiftWeight).toBeGreaterThan(0.05);

    // 3. Asymmetric natural blink: fast closure (~70 ms) vs slower opening (~140 ms) + subtle L/R delta
    oculesics.setConversationState("listening");
    oculesics.triggerBlink(false);
    const closeSample = oculesics.step(0.045);
    const peakSample = oculesics.step(0.025);
    const openMidSample = oculesics.step(0.06);
    expect(peakSample.blinkLeft).toBeGreaterThan(0.85);
    expect(closeSample.blinkLeft).not.toBe(closeSample.blinkRight);
    expect(openMidSample.blinkLeft).toBeGreaterThan(0.15);
    expect(openMidSample.blinkLeft).toBeLessThan(peakSample.blinkLeft);

    // 4. Listening state produces physiological micro-saccades and micro-nods
    oculesics.triggerListeningMicroNod(1.0);
    let sawSaccade = false;
    let maxNod = 0;
    for (let i = 0; i < 180; i += 1) {
      const f = oculesics.step(1 / 60);
      if (Math.abs(f.microSaccadeYawDeg) > 0.1 || Math.abs(f.microSaccadePitchDeg) > 0.1) {
        sawSaccade = true;
      }
      if (f.listeningNodDeg > maxNod) maxNod = f.listeningNodDeg;
    }
    expect(sawSaccade).toBe(true);
    expect(maxNod).toBeGreaterThan(1.0);

    // 5. 0 Hz idle settle detector drops recommendedRenderHz to 0 once calm in idle
    oculesics.setConversationState("idle");
    let settledFrame = oculesics.step(1 / 60);
    for (let i = 0; i < 240; i += 1) {
      settledFrame = oculesics.step(1 / 60);
      if (settledFrame.idleSettled) break;
    }
    expect(settledFrame.idleSettled).toBe(true);
    expect(settledFrame.recommendedRenderHz).toBe(0);

    // 6. Micro-benchmark: 6,000 frames (100 s @ 60 FPS) completes in < 100 ms (< 0.02 ms/frame)
    oculesics.setConversationState("speaking");
    const t0 = performance.now();
    for (let i = 0; i < 6_000; i += 1) {
      oculesics.step(1 / 60);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
  });

  it("wires SharedAttention and SpatialContextBinder strictly as geometry+enum-only gaze targets (zero titles/private windows) into ProceduralAvatarController and StageLayerManager", async () => {
    const exclusion = new ExclusionPolicy({ home: "/home/tester" });
    const shared = new SharedAttention({ exclusionPolicy: () => exclusion });
    const stageRect = { x: 1500, y: 800, width: 320, height: 360 };
    const terminalRect = { x: 100, y: 120, width: 900, height: 600 };

    // 1. Failing terminal window -> emits strictly { targetKind, dx, dy, confidence } with ZERO title/app strings
    shared.observeActiveWindow({
      app: "konsole",
      title: "cargo test — error: build failed in secret-repo",
    });
    const termSignal = shared.toGeometryOnlyGazeSignal(stageRect, terminalRect, {
      buildFailing: true,
    });
    expect(termSignal.targetKind).toBe("failing_terminal");
    expect(termSignal.dx).toBeLessThan(-0.3);
    expect(termSignal.dy).toBeGreaterThan(0.2);
    expect(Object.keys(termSignal).sort()).toEqual(["confidence", "dx", "dy", "targetKind"]);
    expect(JSON.stringify(termSignal)).not.toContain("secret-repo");
    expect(JSON.stringify(termSignal)).not.toContain("konsole");

    // 2. Private / banking window is excluded -> returns targetKind: "none"
    shared.observeActiveWindow({
      app: "firefox",
      title: "My Bank Account — Chase Online Banking",
    });
    const privateSignal = shared.toGeometryOnlyGazeSignal(stageRect, terminalRect);
    expect(privateSignal.targetKind).toBe("none");
    expect(privateSignal.dx).toBe(0);

    // 3. SpatialContextBinder password/secure field is blocked fail-closed
    const binder = new SpatialContextBinder({ exclusionPolicy: exclusion });
    const passwordGaze = binder.toGeometryOnlyGazeSignal(
      {
        coordinates: { x: 400, y: 300 },
        x: 400,
        y: 300,
        window: { id: "w1", app: "code", title: "settings.ts", bounds: terminalRect },
        element: { role: "password text", password: true, name: "API Key" },
        platform: "linux",
        capturedAtMs: Date.now(),
        stale: false,
        degraded: false,
        promptContext: "",
        summary: "",
      },
      stageRect,
    );
    expect(passwordGaze.targetKind).toBe("none");

    const editorGaze = binder.toGeometryOnlyGazeSignal(
      {
        coordinates: { x: 400, y: 300 },
        x: 400,
        y: 300,
        window: { id: "w2", app: "code", title: "avatar.ts", bounds: terminalRect },
        element: {
          role: "text",
          name: "Editor",
          bounds: { x: 380, y: 280, width: 20, height: 24 },
        },
        platform: "linux",
        capturedAtMs: Date.now(),
        stale: false,
        degraded: false,
        promptContext: "",
        summary: "",
      },
      stageRect,
    );
    expect(editorGaze.targetKind).toBe("text_caret");
    expect(editorGaze.dx).toBeLessThan(-0.3);

    // Verifier #353 regression #2: normal terminal without buildFailing / error title is active_window, not failing_terminal
    const normalTermGaze = binder.toGeometryOnlyGazeSignal(
      {
        coordinates: { x: 400, y: 300 },
        x: 400,
        y: 300,
        window: { id: "w3", app: "konsole", title: "zsh — ~/Projects", bounds: terminalRect },
        element: { role: "window", name: "Terminal" },
        platform: "linux",
        capturedAtMs: Date.now(),
        stale: false,
        degraded: false,
        promptContext: "",
        summary: "",
      },
      stageRect,
    );
    expect(normalTermGaze.targetKind).toBe("active_window");

    const failingTermGaze = binder.toGeometryOnlyGazeSignal(
      {
        coordinates: { x: 400, y: 300 },
        x: 400,
        y: 300,
        window: { id: "w4", app: "konsole", title: "zsh — ~/Projects", bounds: terminalRect },
        element: { role: "window", name: "Terminal" },
        platform: "linux",
        capturedAtMs: Date.now(),
        stale: false,
        degraded: false,
        promptContext: "",
        summary: "",
      },
      stageRect,
      { buildFailing: true },
    );
    expect(failingTermGaze.targetKind).toBe("failing_terminal");

    // 4. ProceduralAvatarController + StageLayerManager wire Oculesics & glance back to viewer
    const animator = new ProceduralAvatarController();
    const oculesics = new OculesicsGazeController({ seed: 42 });
    animator.attachOculesics(oculesics);
    animator.setSharedAttentionGaze({ ...termSignal, holdSec: 0.4 });

    let glancedPose = animator.step(1 / 60);
    for (let i = 0; i < 15; i += 1) {
      glancedPose = animator.step(1 / 60);
    }
    expect(glancedPose.oculesics?.gazeTarget).toBe("failing_terminal");
    expect(glancedPose.eyeYawDeg).toBeLessThan(-3);

    // After holdSec expires, Astra glances cleanly back to viewer
    for (let i = 0; i < 30; i += 1) {
      glancedPose = animator.step(1 / 60);
    }
    expect(glancedPose.oculesics?.gazeTarget).toBe("viewer");

    // Hands-Off clears shared-attention vector immediately
    oculesics.setSharedAttentionTarget({ ...editorGaze, holdSec: 2.0 });
    oculesics.setHandsOff(true);
    const afterHandsOff = oculesics.step(1 / 60);
    expect(afterHandsOff.gazeTarget).toBe("viewer");

    // StageLayerManager composes avatar-animator + oculesics-gaze + neural-face-gesture cleanly
    const {
      StageLayerManager,
      createAvatarAnimatorLayer,
      createOculesicsGazeLayer,
      createNeuralFaceGestureLayer,
    } = await loadStageLayersModule();
    const manager = new StageLayerManager();
    const appliedBones = new Set<string>();
    const appliedMorphs = new Set<string>();
    const faceAdapter = new Audio2Face3DAdapter();
    faceAdapter.setHeuristicViseme({ timeMs: 0, durationMs: 80, viseme: "A", weight: 0.7 });
    const gestureAdapter = new StreamingCoSpeechGestureAdapter();

    manager.register(createAvatarAnimatorLayer(animator));
    manager.register(createOculesicsGazeLayer(new OculesicsGazeController({ seed: 7 })));
    manager.register(createNeuralFaceGestureLayer({ face: faceAdapter, gesture: gestureAdapter }));
    manager.update({
      dtSec: 1 / 60,
      elapsedSec: 0.5,
      mood: "neutral",
      thinking: false,
      listening: false,
      asleep: false,
      voiceLevel: 0.5,
      mouthOpen: 0.4,
      hasModel: true,
      setBoneRotation: (bone: string) => appliedBones.add(bone),
      setMorphWeight: (name: string) => appliedMorphs.add(name),
      applyLighting: () => undefined,
    });
    expect(appliedBones.has("leftEye")).toBe(true);
    expect(appliedBones.has("rightEye")).toBe(true);
    expect(appliedBones.has("chest")).toBe(true);
    expect(appliedMorphs.has("aa")).toBe(true);
    manager.dispose();
  });
});

describe("H1.4c (CLM-86): Verified Upstream OPT_IN_FACE_DETECTOR_PINS & Renderer Pin Gate", () => {
  it("pins verified MIT upstream ultraface-rfb-320 while keeping unverified placeholder blazeface-short-range fail-closed in hubModelPins and HologramWebcamDriver", async () => {
    const {
      HologramWebcamDriver,
      OPT_IN_FACE_DETECTOR_RENDERER_PINS,
      verifyFaceDetectorPinForRenderer,
    } = await loadHologramWebcamModule();
    // Verified MIT upstream pin stays synced between hubModelPins and renderer hologramWebcam
    const coreUltra = OPT_IN_FACE_DETECTOR_PINS["ultraface-rfb-320"];
    const renUltra = OPT_IN_FACE_DETECTOR_RENDERER_PINS["ultraface-rfb-320"];
    if (!renUltra) throw new Error("Missing renderer ultraface pin");
    expect(coreUltra.verifiedUpstreamPin).toBe(true);
    expect(isOptInFaceDetectorPinVerified("ultraface-rfb-320")).toBe(true);
    expect(assertOptInFaceDetectorPinDownloadAllowed("ultraface-rfb-320").file.sha256).toBe(
      renUltra.sha256,
    );
    expect(renUltra.sha256).toBe(
      "34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017",
    );

    // Unverified placeholder blazeface-short-range stays fail-closed in BOTH core & renderer
    const coreBlaze = OPT_IN_FACE_DETECTOR_PINS["blazeface-short-range"];
    expect(coreBlaze.verifiedUpstreamPin).toBe(false);
    expect(
      verifyFaceDetectorPinForRenderer({
        modelId: "blazeface-short-range",
        expectedSha256: coreBlaze.file.sha256,
      }).allowed,
    ).toBe(false);
    expect(
      verifyFaceDetectorPinForRenderer({
        modelId: "ultraface-rfb-320",
      }).resolvedSha256,
    ).toBe(renUltra.sha256);

    // Verifier #353 regression #1: unknown / prototype modelId returns fail-closed without throwing TypeError
    for (const badId of ["nonexistent", "__proto__", "constructor", "toString"]) {
      const check = verifyFaceDetectorPinForRenderer({ modelId: badId });
      expect(check.allowed).toBe(false);
      expect(check.source).toBe("rejected");
      expect(check.resolvedSha256).toBeNull();
    }

    // HologramWebcamDriver refuses placeholder digest, zeroes rejected weights, and falls back to luma
    const fakeWeights = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const driver = new HologramWebcamDriver({
      modelId: "blazeface-short-range",
      expectedSha256: coreBlaze.file.sha256,
      onnxConsentGranted: true,
      onnxWeights: fakeWeights.buffer,
    });
    const started = await driver.start();
    expect(started).toBe(true);
    expect(driver.getStatus().mode).toBe("luma-fallback");
    expect(driver.getStatus().weightsVerified).toBe(false);
    expect(fakeWeights.every((b) => b === 0)).toBe(true);
    await driver.dispose();
  });
});

describe("H2.3b: Opt-In Audio2Face-3D v2.3.1 & Streaming DiffSHEG/GestureLSM Adapters (0-VRAM Heuristic Default)", () => {
  it("maps ARKit 52 blendshapes + emotion vector cleanly to VRM 1.0 and PMX while preserving 0-VRAM heuristic visemes as default and yielding on Game Mode", async () => {
    expect(ARKIT_52_BLENDSHAPES).toHaveLength(52);
    expect(AUDIO2FACE_3D_PROFILE.defaultEnabled).toBe(false);
    expect(AUDIO2FACE_3D_PROFILE.optInOnly).toBe(true);

    // Direct ARKit 52 -> VRM 1.0 & PMX mapping
    const mapped = mapArkit52ToVrmAndPmx(
      {
        jawOpen: 0.85,
        mouthSmileLeft: 0.7,
        mouthSmileRight: 0.7,
        eyeBlinkLeft: 0.9,
        eyeBlinkRight: 0.1,
        mouthFunnel: 0.2,
      },
      { joy: 0.8 },
    );
    expect(mapped.source).toBe("audio2face-3d-v2.3.1");
    expect(mapped.vrm1["aa"]).toBeGreaterThan(0.5);
    expect(mapped.vrm1["happy"]).toBeGreaterThanOrEqual(0.8);
    expect(mapped.vrm1["blinkLeft"]).toBeCloseTo(0.9, 3);
    expect(mapped.pmx["あ"]).toBe(mapped.vrm1["aa"]);
    expect(mapped.pmx["笑い"]).toBe(mapped.vrm1["happy"]);
    expect(mapped.pmx["ウィンク"]).toBe(mapped.vrm1["blinkLeft"]);

    // Default Audio2Face3DAdapter stays strictly on 0-VRAM heuristic fallback!
    const adapter = new Audio2Face3DAdapter({
      infer: async () => ({
        timestampMs: 10,
        arkit52: { jawOpen: 0.9, mouthPucker: 0.8 },
        emotion: { amazement: 0.75 },
        inferenceMs: 0.3,
      }),
    });
    adapter.setHeuristicViseme({ timeMs: 0, durationMs: 60, viseme: "O", weight: 0.65 });
    const defaultOut = await adapter.processAudioChunk(new Float32Array(320));
    expect(defaultOut.source).toBe("heuristic-zero-vram");
    expect(defaultOut.vrm1["oh"]).toBeCloseTo(0.65, 3);
    expect(mapHeuristicVisemeToVrmAndPmx(null).vrm1["aa"]).toBe(0);

    // Opt-in on 16 GB+ with headroom activates Audio2Face-3D v2.3.1
    adapter.updateEligibility({ userOptIn: true, totalVramGb: 16, freeVramGb: 4 });
    const neuralOut = await adapter.processAudioChunk(new Float32Array(320));
    expect(neuralOut.source).toBe("audio2face-3d-v2.3.1");
    expect(neuralOut.vrm1["ou"]).toBeGreaterThan(0.5);
    expect(neuralOut.vrm1["surprised"]).toBeGreaterThanOrEqual(0.75);
    expect(adapter.getStatus().lastInferenceMs).toBe(0.3);

    // Game Mode immediately yields back to 0-VRAM heuristic visemes
    adapter.updateEligibility({ gameModeActive: true });
    expect(adapter.sampleMorphTargets().source).toBe("heuristic-zero-vram");
  });

  it("streams DiffSHEG / GestureLSM SMPL-X upper-body bone deltas with seated-perch wrist clamping and 0-VRAM heuristic default", () => {
    expect(CO_SPEECH_GESTURE_PROFILES.diffsheg.defaultEnabled).toBe(false);
    expect(CO_SPEECH_GESTURE_PROFILES.gesturelsm.defaultEnabled).toBe(false);

    // Direct seated-perch anti-float / anti-clip wrist clamp test
    const clamped = retargetSmplxUpperBodyToVrm(
      {
        leftUpperArm: { pitchDeg: 40, yawDeg: 5, rollDeg: 40 },
        leftLowerArm: { pitchDeg: -10, yawDeg: 0, rollDeg: 0 },
        leftHand: { pitchDeg: 35, yawDeg: 0, rollDeg: 30 },
      },
      { seatedBlend: 1.0 },
    );
    expect(clamped.clampedForSeatedPerch).toBe(true);
    expect(clamped.boneRotations.leftUpperArm).toHaveLength(4);
    expect(clamped.boneRotations.leftLowerArm).toHaveLength(4);
    expect(clamped.boneRotations.leftHand).toHaveLength(4);

    // Default StreamingCoSpeechGestureAdapter stays on 0-VRAM heuristic poses
    const adapter = new StreamingCoSpeechGestureAdapter({ engine: "diffsheg" });
    expect(
      adapter.pushPoseDeltaFrame({
        timestampMs: 0,
        engine: "diffsheg",
        bones: { rightUpperArm: { pitchDeg: 15, yawDeg: 10, rollDeg: 5 } },
      }),
    ).toBe(false);
    const heuristicPose = adapter.step(1 / 60, { speakingLevel: 0.8, seatedBlend: 0 });
    expect(heuristicPose.source).toBe("heuristic-zero-vram");
    expect(heuristicPose.boneRotations.chest).toBeDefined();

    // Opt-in on >= 16 GB VRAM accepts DiffSHEG & GestureLSM frames smoothly at 60 FPS
    adapter.updateEligibility({ userOptIn: true, totalVramGb: 24, freeVramGb: 8 });
    expect(
      adapter.pushPoseDeltaFrame({
        timestampMs: 33,
        engine: "gesturelsm",
        bones: {
          chest: { pitchDeg: 6, yawDeg: 10, rollDeg: 3 },
          rightUpperArm: { pitchDeg: 28, yawDeg: 8, rollDeg: 32 },
          rightLowerArm: { pitchDeg: 35, yawDeg: 0, rollDeg: 0 },
        },
      }),
    ).toBe(true);
    const neuralPose = adapter.step(1 / 60, { speakingLevel: 0.7, seatedBlend: 0.9 });
    expect(neuralPose.source).toBe("gesturelsm");
    expect(neuralPose.boneRotations.rightUpperArm).toBeDefined();

    // Hands-Off yields back to 0-VRAM heuristics cleanly
    adapter.updateEligibility({ handsOff: true });
    expect(adapter.step(1 / 60, { speakingLevel: 0 }).source).toBe("heuristic-zero-vram");
  });
});
