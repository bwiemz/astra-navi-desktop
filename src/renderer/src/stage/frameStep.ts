import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Quaternion } from "@babylonjs/core/Maths/math.vector";
import type { CharacterStateFrame } from "../../../core/characterState.ts";
import type { Avatar2DDriveState } from "../../../shared/avatar2d.ts";
import {
  IDLE_LOOP_PROFILES,
  type IdleFlourishScheduler,
  type IdleLoopPreset,
} from "../../../shared/avatarMotion.ts";
import {
  evaluateGestureMotion,
  GESTURES,
  type Gesture,
  type GestureMotionSample,
} from "../../../shared/gestures.ts";
import type { Mood } from "../../../shared/ipc.ts";
import type { StageLightingState } from "../../../shared/spatialStage.ts";
import type { ScheduledVisemeTimeline } from "../../../shared/visemes.ts";
import {
  DEFAULT_STAGE_COMPANION_STATE,
  type ProceduralAvatarController,
  type StageCompanionStateEnums,
} from "../avatarAnimator.ts";
import type {
  CortanaHologramController,
  EyeHighlightParallaxResult,
  MmdAnimeShaderController,
} from "../hologramShader.ts";
import type { OculesicsGazeController } from "../oculesicsGaze.ts";
import type {
  MusicReactiveController,
  MusicReactiveFrame,
  TactileSittingController,
  WindPhysicsModulator,
} from "../spatialStage.ts";
import type { StageLayerManager } from "../stageLayers.ts";
import type { VrmaStageBridge } from "../vrmaStageBridge.ts";
import { approach, towardGaze } from "./choreography.ts";
import {
  applyOculesicsAndNeuralFaceMorphs,
  applyVrmBlendshapeLookAt,
  step3DFaceMorphs,
  stepAudioCueSmoothing,
  stepBlinkSignal,
  VISEME_KEYS,
  type StageFaceDriverState,
} from "./expressions.ts";
import type { StageTransientPropsController } from "./lightingAndFx.ts";
import type { StagePhysicsManager } from "./modelLoader.ts";
import type { StageNeuralOculesicsController } from "./neuralAndOculesics.ts";
import {
  applyProceduralBodyPose,
  resolveLayeredGazeTargets,
  stepMotionClipsWithLayeredGaze,
  syncGazeDiagnosticsAndEyeRotation,
  updateEyeHighlightParallaxForRig,
} from "./poseAnimator.ts";
import type { StageTelemetryStore } from "./telemetry.ts";
import type {
  Rig,
  RigBoneKey,
  StageActiveVmd,
  StageBounds,
  StageParalinguisticState,
  StageTransientPropMesh,
} from "./types.ts";
import type { StageWebcamHologramController } from "./webcamAndHologram.ts";
import type { StageWorkPresenceController } from "./workPresenceAndTravel.ts";
import type { StageYield2DController } from "./yield2d.ts";

/** Mutable per-frame animation & choreography runtime state shared between `Stage` and `frameStep`. */
export interface StageRuntimeState {
  clock: number;
  mood: Mood;
  listening: boolean;
  asleep: boolean;
  sleep: number;
  attention: number;
  startle: number;
  talkUntil: number;
  talkLevel: number;
  voiceLevel: number | null;
  mouthOpen: number;
  gesture: { kind: Gesture; startedAt: number } | null;
  saccade: { x: number; y: number };
  saccadeTarget: { x: number; y: number };
  nextSaccadeAt: number;
  gaze: { x: number; y: number };
  eyeGaze: { x: number; y: number };
  spineGaze: { x: number; y: number };
  gazeTarget: { x: number; y: number };
  desktopCursorDir: { dx: number; dy: number; updatedAtMs: number } | null;
  lastDesktopCursorSampleMs: number;
  characterStateFrame: CharacterStateFrame | null;
  toolChoreographyActive: boolean;
  lastToolChoreographyAtMs: number;
  touchSquishDeg: number;
  paralinguistic: StageParalinguisticState;
  paralinguisticTarget: StageParalinguisticState;
  dockFacingDeg: number;
  dockFacingDegTarget: number;
  tilt: number;
  lookUp: number;
  idlePreset: IdleLoopPreset;
  breathingScale: number;
  talkGestureScale: number;
  reducedMotion: boolean;
  whisperPeekActive: boolean;
  whisperPeekSide: "left" | "right";
  companionState: StageCompanionStateEnums;
  activeVmd: StageActiveVmd | null;
  vrmaClipName: string | null;
  onMotionClipEnded: (() => void) | null;
  lastClipLayeredGazeActive: boolean;
  lastMusicFrame: MusicReactiveFrame | null;
  disposed: boolean;
  visible: boolean;
  occluded: boolean;
  focusCompanyMode: boolean;
  missionPropActive: boolean;
  baseBounds: StageBounds;
  twoDRenderCount: number;
}

export function createStageRuntimeState(): StageRuntimeState {
  return {
    clock: 0,
    mood: "neutral",
    listening: false,
    asleep: false,
    sleep: 0,
    attention: 0,
    startle: 0,
    talkUntil: 0,
    talkLevel: 0,
    voiceLevel: null,
    mouthOpen: 0,
    gesture: null,
    saccade: { x: 0, y: 0 },
    saccadeTarget: { x: 0, y: 0 },
    nextSaccadeAt: 1.4,
    gaze: { x: 0, y: 0 },
    eyeGaze: { x: 0, y: 0 },
    spineGaze: { x: 0, y: 0 },
    gazeTarget: { x: 0, y: 0 },
    desktopCursorDir: null,
    lastDesktopCursorSampleMs: -Infinity,
    characterStateFrame: null,
    toolChoreographyActive: false,
    lastToolChoreographyAtMs: -Infinity,
    touchSquishDeg: 0,
    paralinguistic: { leanForward: 0, headTiltDeg: 0, energyScale: 1 },
    paralinguisticTarget: { leanForward: 0, headTiltDeg: 0, energyScale: 1 },
    dockFacingDeg: 0,
    dockFacingDegTarget: 0,
    tilt: 0,
    lookUp: 0,
    idlePreset: "calm-breathe",
    breathingScale: 1,
    talkGestureScale: 1,
    reducedMotion: false,
    whisperPeekActive: false,
    whisperPeekSide: "right",
    companionState: { ...DEFAULT_STAGE_COMPANION_STATE },
    activeVmd: null,
    vrmaClipName: null,
    onMotionClipEnded: null,
    lastClipLayeredGazeActive: false,
    lastMusicFrame: null,
    disposed: false,
    visible: true,
    occluded: false,
    focusCompanyMode: false,
    missionPropActive: false,
    baseBounds: { centerX: 0, centerY: 10, height: 20 },
    twoDRenderCount: 0,
  };
}

/** Frame-step bridge between `Stage` and the 2D/3D per-frame animators. */
export interface StageFrameHost {
  readonly rt: StageRuntimeState;
  readonly engine: AbstractEngine;
  readonly physics: StagePhysicsManager;
  readonly procedural: ProceduralAvatarController;
  readonly oculesics: OculesicsGazeController;
  readonly neural: StageNeuralOculesicsController;
  readonly webcamHologram: StageWebcamHologramController;
  readonly transientProps: StageTransientPropsController;
  readonly workPresence: StageWorkPresenceController;
  readonly yield2d: StageYield2DController;
  readonly telemetry: StageTelemetryStore;
  readonly faceState: StageFaceDriverState;
  readonly cortanaHologram: CortanaHologramController;
  readonly mmdAnimeShader: MmdAnimeShaderController;
  readonly eyeHighlightParallax: EyeHighlightParallaxResult;
  readonly visemeTimeline: ScheduledVisemeTimeline;
  readonly idleFlourishes: IdleFlourishScheduler;
  readonly sitting: TactileSittingController;
  readonly wind: WindPhysicsModulator;
  readonly music: MusicReactiveController;
  readonly layers: StageLayerManager;
  readonly vrmaBridge: VrmaStageBridge;

  getRig: () => Rig | null;
  isThinking: () => boolean;
  isGpuYieldedTo2D: () => boolean;
  nowAudioSec: () => number;
  build2DDriveState: (fallbackMouthOpen?: number) => Avatar2DDriveState;
  syncPhysicsPauseState: () => void;
  shouldPausePhysics: () => boolean;
  play: (kind: Gesture) => void;
  stopMotionClip: () => void;
  applyLightingState: (state: StageLightingState) => void;
  syncTransientPropDatapad: (datapad: StageTransientPropMesh | null) => void;
}

export function runStageLayerUpdates(host: StageFrameHost, dtSec: number): void {
  if (host.layers.list().length === 0) return;
  const { rt } = host;
  const rig = host.getRig();
  host.layers.update({
    dtSec,
    elapsedSec: rt.clock,
    mood: rt.mood,
    thinking: host.isThinking(),
    listening: rt.listening,
    asleep: rt.asleep,
    voiceLevel: rt.voiceLevel,
    mouthOpen: rt.mouthOpen,
    hasModel: rig !== null,
    setBoneRotation: (bone, quat) => {
      host.getRig()?.setBoneRotation(
        bone as RigBoneKey,
        new Quaternion(quat[0], quat[1], quat[2], quat[3]),
      );
    },
    setMorphWeight: (name, weight) => {
      host.getRig()?.setMorphWeight(name, weight);
    },
    applyLighting: (state) => host.applyLightingState(state),
  });
}

/** Advances procedural facial animation and renders to `<canvas id="stage-2d">` with zero WebGL draw calls. */
export function runStage2DFrame(host: StageFrameHost, dt: number): void {
  const { rt } = host;
  const rig = host.getRig();
  const safeDt = Math.max(0.001, Math.min(0.1, dt));
  rt.clock += safeDt;
  const t = rt.clock;
  host.webcamHologram.stepWebcamParallax(safeDt);
  // A 2D picture does not fly, but under reduced motion it fades like a 3D one.
  host.workPresence.stepTravel(null, safeDt);

  rt.sleep = approach(rt.sleep, rt.asleep ? 1 : 0, rt.asleep ? 1.2 : 5, safeDt);
  rt.attention = approach(rt.attention, rt.listening && !rt.asleep ? 1 : 0, 5, safeDt);
  rt.startle = approach(rt.startle, 0, 2.5, safeDt);

  const blink = stepBlinkSignal(host.faceState, host.procedural, t);
  const effectiveBlink = host.faceState.pmxWink > 0.15 ? 0 : blink;
  host.faceState.currentBlink = Math.max(effectiveBlink, rt.sleep);

  rt.talkLevel = approach(rt.talkLevel, t < rt.talkUntil ? 1 : 0, 14, safeDt);
  const visemeSample = host.visemeTimeline.sampleAt(host.nowAudioSec());
  stepAudioCueSmoothing(host.faceState, visemeSample.cue, safeDt);

  if (rig) {
    for (const key of VISEME_KEYS) {
      rig.visemeWeights[key] = approach(
        rig.visemeWeights[key],
        visemeSample.weights[key],
        28,
        safeDt,
      );
    }
  }

  const wanted =
    rt.voiceLevel !== null
      ? rt.voiceLevel * 0.75
      : rt.talkLevel * (0.2 + 0.4 * Math.abs(Math.sin(t * 13.5) * Math.sin(t * 5.1 + 1)));
  rt.mouthOpen = approach(rt.mouthOpen, wanted, 30, safeDt);

  const nowWallMs = performance.now();
  const awake = 1 - rt.sleep;
  const musicFrame = host.music.enabled && !rt.asleep ? host.music.step(safeDt, nowWallMs) : null;
  rt.lastMusicFrame = musicFrame;

  const desktopCursorFresh =
    rt.desktopCursorDir !== null && nowWallMs - rt.desktopCursorDir.updatedAtMs <= 4500;
  const explicitStateGaze =
    rt.characterStateFrame !== null && rt.characterStateFrame.state !== "idle";
  const useDesktopCursor = desktopCursorFresh && !rt.toolChoreographyActive && !explicitStateGaze;
  const desiredEyeX = useDesktopCursor ? (rt.desktopCursorDir?.dx ?? 0) * 0.65 : rt.gazeTarget.x;
  const desiredEyeY = useDesktopCursor ? (rt.desktopCursorDir?.dy ?? 0) * 0.5 : rt.gazeTarget.y;
  const layers = host.workPresence.gazeLayers(host.webcamHologram.trackedFaceDir());
  const eyeX = towardGaze(desiredEyeX, layers, "x");
  const eyeY = towardGaze(desiredEyeY, layers, "y");

  rt.eyeGaze.x = approach(rt.eyeGaze.x, eyeX * awake, 26, safeDt);
  rt.eyeGaze.y = approach(rt.eyeGaze.y, eyeY * awake, 26, safeDt);
  rt.gaze.x = approach(rt.gaze.x, eyeX * awake, 7.5, safeDt);
  rt.gaze.y = approach(rt.gaze.y, eyeY * awake, 7.5, safeDt);
  if (host.neural.oculesicsEnabled) {
    host.oculesics.setConversationState(host.neural.resolveOculesicsConversationState(nowWallMs));
    host.neural.lastOculesicsFrame = host.oculesics.step(safeDt);
  }
  rt.touchSquishDeg = approach(rt.touchSquishDeg, 0, 8.5, safeDt);
  rt.paralinguistic.leanForward = approach(
    rt.paralinguistic.leanForward,
    rt.paralinguisticTarget.leanForward,
    4,
    safeDt,
  );
  rt.paralinguistic.headTiltDeg = approach(
    rt.paralinguistic.headTiltDeg,
    rt.paralinguisticTarget.headTiltDeg,
    4,
    safeDt,
  );
  rt.paralinguistic.energyScale = approach(
    rt.paralinguistic.energyScale,
    rt.paralinguisticTarget.energyScale,
    4,
    safeDt,
  );

  if (host.isGpuYieldedTo2D() && rig?.kind !== "sprite2d") {
    host.yield2d.renderYieldedFrame(host.build2DDriveState(rt.mouthOpen), rt.clock);
  } else {
    runStageLayerUpdates(host, safeDt);
  }
  rt.twoDRenderCount += 1;
  host.syncPhysicsPauseState();
}

/** Runs one 3D Babylon pre-animation frame: face morphs, gaze, clips, procedural body, props, physics. */
export function runStageAnimateFrame(host: StageFrameHost): void {
  const { rt } = host;
  const dt = Math.min(0.1, host.engine.getDeltaTime() / 1000);
  rt.clock += dt;
  host.webcamHologram.stepWebcamParallax(dt);
  const rig = host.getRig();
  if (!rig) {
    runStageLayerUpdates(host, dt);
    return;
  }
  const t = rt.clock;
  const thinking = host.isThinking();
  const mood: Mood = thinking && rt.mood === "neutral" ? "thinking" : rt.mood;

  rt.sleep = approach(rt.sleep, rt.asleep ? 1 : 0, rt.asleep ? 1.2 : 5, dt);
  rt.attention = approach(rt.attention, rt.listening && !rt.asleep ? 1 : 0, 5, dt);
  rt.startle = approach(rt.startle, 0, 2.5, dt);

  let motion: GestureMotionSample = {
    nod: 0,
    shake: 0,
    perk: 0,
    wave: 0,
    waveSwing: 0,
    think: 0,
    point: 0,
    shrug: 0,
    salute: 0,
    cheer: 0,
    bow: 0,
  };
  if (rt.gesture) {
    const phase = (t - rt.gesture.startedAt) / GESTURES[rt.gesture.kind];
    if (phase >= 1) rt.gesture = null;
    else motion = evaluateGestureMotion(rt.gesture.kind, phase);
  }

  rt.talkLevel = approach(rt.talkLevel, t < rt.talkUntil ? 1 : 0, 14, dt);
  const nowWallMs = performance.now();

  const faceResult = step3DFaceMorphs({
    rig,
    state: host.faceState,
    procedural: host.procedural,
    visemeTimeline: host.visemeTimeline,
    audioNowSec: host.nowAudioSec(),
    t,
    dt,
    nowWallMs,
    mood,
    sleep: rt.sleep,
    attention: rt.attention,
    startle: rt.startle,
    talkLevel: rt.talkLevel,
    voiceLevel: rt.voiceLevel,
    mouthOpen: rt.mouthOpen,
    companionState: rt.companionState,
  });
  rt.mouthOpen = faceResult.mouthOpen;

  const musicFrame =
    host.music.enabled && !rt.asleep ? host.music.step(dt, performance.now()) : null;
  rt.lastMusicFrame = musicFrame;
  const windSample = host.wind.step(dt, {
    audioEnergy: musicFrame?.active ? musicFrame.overallEnergy : 0,
  });

  host.cortanaHologram.step(dt);
  updateEyeHighlightParallaxForRig({
    rig,
    t,
    eyeGaze: rt.eyeGaze,
    gaze: rt.gaze,
    eyeHighlightParallax: host.eyeHighlightParallax,
    mmdAnimeShader: host.mmdAnimeShader,
  });
  host.syncPhysicsPauseState();
  const physicsPaused = host.shouldPausePhysics();

  const awake = 1 - rt.sleep;
  host.workPresence.stepWorkPresence(rig, dt);
  host.workPresence.stepTravel(rig, dt);
  const idleProfile = IDLE_LOOP_PROFILES[rt.idlePreset] ?? IDLE_LOOP_PROFILES["calm-breathe"];
  if (t >= rt.nextSaccadeAt) {
    const saccadeSpan = Math.max(
      0.5,
      idleProfile.saccadeIntervalMaxSec - idleProfile.saccadeIntervalMinSec,
    );
    rt.nextSaccadeAt = t + idleProfile.saccadeIntervalMinSec + Math.random() * saccadeSpan;
    rt.saccadeTarget = {
      x: (Math.random() - 0.5) * 0.32,
      y: (Math.random() - 0.5) * 0.18,
    };
  }
  const ambientGesture = host.idleFlourishes.poll(
    t,
    rt.idlePreset,
    awake > 0.9 && !thinking && !rt.listening && !rt.gesture && rt.talkLevel < 0.05,
  );
  if (ambientGesture) host.play(ambientGesture);
  rt.saccade.x = approach(rt.saccade.x, rt.saccadeTarget.x * awake, 14, dt);
  rt.saccade.y = approach(rt.saccade.y, rt.saccadeTarget.y * awake, 14, dt);

  const hologramActive = host.webcamHologram.isHologramActive();
  const layers = host.workPresence.gazeLayers(host.webcamHologram.trackedFaceDir());
  const gazeResolved = resolveLayeredGazeTargets({
    hologramActive,
    lastHologramGaze: host.webcamHologram.lastHologramGaze,
    desktopCursorDir: rt.desktopCursorDir,
    nowWallMs,
    characterStateFrame: rt.characterStateFrame,
    toolChoreographyActive: rt.toolChoreographyActive,
    gazeTarget: rt.gazeTarget,
    layers,
  });

  const perch = host.telemetry.perchTelemetry;
  const perchSeated =
    perch.enabled &&
    (perch.state === "perched" || perch.state === "dodging") &&
    perch.anchor === "titlebar-top";
  const isSeated =
    (perchSeated || host.sitting.currentPlacement()?.seated === true) && !rt.asleep;
  const isEdgePeek = rt.whisperPeekActive && !rt.asleep;

  host.procedural.setCompanionStateEnums(rt.companionState);
  host.procedural.setReducedMotion(rt.reducedMotion);
  host.procedural.setSeated(isSeated);
  host.procedural.setEdgePeek(isEdgePeek, rt.whisperPeekSide);
  host.procedural.setCursorTarget(gazeResolved.eyeX * awake, gazeResolved.eyeY * awake);
  host.procedural.setMusicReactiveFrame(musicFrame);
  host.procedural.setSpeakingLevel(rt.voiceLevel ?? rt.mouthOpen);
  if (faceResult.activeCue) host.procedural.setExpressiveCue(faceResult.activeCue);
  host.oculesics.setGazeHeld(layers.some((layer) => layer !== null && layer.w > 0));
  if (host.neural.oculesicsEnabled) {
    host.procedural.setOculesicsState(host.neural.resolveOculesicsConversationState(nowWallMs));
  }

  host.neural.feedLiveNeuralAdaptersForFrame({
    rig,
    visemesDriving: faceResult.visemesDriving,
    mouth: rt.mouthOpen,
    activeCue: faceResult.activeCue,
    nowWallMs,
  });

  const procPose = host.procedural.step(dt);
  const oculesicsFrame = procPose.oculesics;
  host.neural.lastOculesicsFrame = oculesicsFrame ?? null;

  applyOculesicsAndNeuralFaceMorphs(
    rig,
    host.faceState,
    faceResult.applied,
    faceResult.blinkMorph,
    faceResult.browUp,
    rt.sleep,
    oculesicsFrame,
    host.neural.neuralFaceAdapter,
  );

  const { effectiveHeadYawDeg, effectiveHeadPitchDeg, eyeRotation } =
    syncGazeDiagnosticsAndEyeRotation({
      procPose,
      oculesicsFrame,
      hologramGazeActive: gazeResolved.hologramGazeActive,
      headX: gazeResolved.headX,
      headY: gazeResolved.headY,
      awake,
      dt,
      saccade: rt.saccade,
      saccadeScale: gazeResolved.saccadeScale,
      eyeGaze: rt.eyeGaze,
      gaze: rt.gaze,
      spineGaze: rt.spineGaze,
    });
  rt.touchSquishDeg = approach(rt.touchSquishDeg, 0, 8.5, dt);

  const clipDrivingBody = stepMotionClipsWithLayeredGaze({
    rig,
    dt,
    awake,
    procPose,
    eyeRotation,
    applied: faceResult.applied,
    activeVmd: rt.activeVmd,
    mmdRuntime: host.physics.mmdRuntime,
    vrmaClipName: rt.vrmaClipName,
    vrmaBridge: host.vrmaBridge,
    stopMotionClip: host.stopMotionClip,
    clearVrmaClipName: () => {
      rt.vrmaClipName = null;
    },
    onMotionClipEnded: rt.onMotionClipEnded,
  });

  applyVrmBlendshapeLookAt(rig, rt.eyeGaze.x, rt.eyeGaze.y, awake);

  rt.lastClipLayeredGazeActive = clipDrivingBody;
  if (!clipDrivingBody) {
    const updated = applyProceduralBodyPose({
      rig,
      t,
      dt,
      awake,
      sleep: rt.sleep,
      mood,
      attention: rt.attention,
      startle: rt.startle,
      touchSquishDeg: rt.touchSquishDeg,
      idlePreset: rt.idlePreset,
      breathingScale: rt.breathingScale,
      talkGestureScale: rt.talkGestureScale,
      reducedMotion: rt.reducedMotion,
      whisperPeekSide: rt.whisperPeekSide,
      hologramActive,
      webcamParallax: host.webcamHologram.webcamParallax,
      companionMod: faceResult.companionMod,
      musicFrame,
      motion,
      procPose,
      oculesicsFrame,
      effectiveHeadYawDeg,
      effectiveHeadPitchDeg,
      eyeRotation,
      gaze: rt.gaze,
      spineGaze: rt.spineGaze,
      reachFrame: host.workPresence.reachFrame,
      travelFrame: host.workPresence.travelFrame,
      audioCueSmoothed: host.faceState.audioCueSmoothed,
      speechCueBoost: host.faceState.speechCueBoost,
      paralinguistic: rt.paralinguistic,
      paralinguisticTarget: rt.paralinguisticTarget,
      dockFacingDeg: rt.dockFacingDeg,
      dockFacingDegTarget: rt.dockFacingDegTarget,
      tilt: rt.tilt,
      lookUp: rt.lookUp,
      neuralGestureAdapter: host.neural.neuralGestureAdapter,
    });
    rt.dockFacingDeg = updated.dockFacingDeg;
    rt.tilt = updated.tilt;
    rt.lookUp = updated.lookUp;
  }

  host.transientProps.step({
    t,
    musicFrame,
    disposed: rt.disposed,
    asleep: rt.asleep,
    gpuYieldedTo2D: host.isGpuYieldedTo2D(),
    visible: rt.visible,
    reducedMotion: rt.reducedMotion,
    focusCompanyMode: rt.focusCompanyMode,
    toolChoreographyActive: rt.toolChoreographyActive,
    missionPropActive: rt.missionPropActive,
    reaching: host.workPresence.isReaching(),
    heldPad: host.workPresence.travelFrame.pad,
    workShiftWorld: host.workPresence.workShift.world,
    baseBounds: rt.baseBounds,
    padSpot: host.workPresence.padSpot,
  });
  host.syncTransientPropDatapad(host.transientProps.datapad);

  runStageLayerUpdates(host, dt);
  if (!physicsPaused) {
    rig.stepPhysics(dt, windSample.vector);
  }
}
