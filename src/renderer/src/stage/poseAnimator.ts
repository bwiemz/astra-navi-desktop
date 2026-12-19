import { Quaternion } from "@babylonjs/core/Maths/math.vector";
import type { MmdRuntime } from "babylon-mmd/esm/Runtime/mmdRuntime";
import type { CharacterStateFrame } from "../../../core/characterState.ts";
import { evaluateIdleLoop, type IdleLoopPreset } from "../../../shared/avatarMotion.ts";
import type { GestureMotionSample } from "../../../shared/gestures.ts";
import type { HologramGazeOutput } from "../../../shared/hologramCamera.ts";
import type { Mood } from "../../../shared/ipc.ts";
import {
  computeSeatedAndPeekBones,
  type AvatarFramePose,
  type CompanionStateModulation,
} from "../avatarAnimator.ts";
import { blendArmPose, type ReachFrame } from "../avatarReach.ts";
import type { TravelFrame } from "../avatarTravel.ts";
import {
  computeEyeHighlightParallax,
  type EyeHighlightParallaxResult,
  type MmdAnimeShaderController,
} from "../hologramShader.ts";
import type { StreamingCoSpeechGestureAdapter } from "../neuralFaceGestureAdapters.ts";
import type { OculesicsGazeFrame } from "../oculesicsGaze.ts";
import type { MusicReactiveFrame } from "../spatialStage.ts";
import type { VrmaStageBridge } from "../vrmaStageBridge.ts";
import { approach, DEG, towardGaze } from "./choreography.ts";
import type {
  GazeLayer,
  Rig,
  RigBoneKey,
  StageActiveVmd,
  StageAudioCueSmoothed,
  StageParalinguisticState,
  StageWebcamParallax,
} from "./types.ts";

const NEURAL_GESTURE_BONE_MAP: ReadonlyArray<readonly [string, RigBoneKey]> = [
  ["leftShoulder", "leftShoulder"],
  ["rightShoulder", "rightShoulder"],
  ["leftUpperArm", "leftArm"],
  ["rightUpperArm", "rightArm"],
  ["leftLowerArm", "leftElbow"],
  ["rightLowerArm", "rightElbow"],
  ["leftHand", "leftHand"],
  ["rightHand", "rightHand"],
];

/** Updates cornea catchlight UV parallax on VRM / MMD materials (`EM-1B`). */
export function updateEyeHighlightParallaxForRig(params: {
  rig: Rig;
  t: number;
  eyeGaze: { x: number; y: number };
  gaze: { x: number; y: number };
  eyeHighlightParallax: EyeHighlightParallaxResult;
  mmdAnimeShader: MmdAnimeShaderController;
}): void {
  const { rig, t, eyeGaze, gaze, eyeHighlightParallax, mmdAnimeShader } = params;
  if (!rig.vrmRig && rig.kind !== "mmd") return;
  computeEyeHighlightParallax(
    eyeGaze.x,
    eyeGaze.y,
    gaze.x * 0.45,
    gaze.y * 0.35,
    0.045,
    eyeHighlightParallax,
  );
  if (rig.vrmRig) {
    rig.vrmRig.setMaterialTime(t);
    rig.vrmRig.setEyeHighlightParallax(
      eyeHighlightParallax.offsetX,
      eyeHighlightParallax.offsetY,
      eyeHighlightParallax.intensity,
    );
  } else {
    mmdAnimeShader.setEyeHighlightParallax(
      eyeHighlightParallax.offsetX,
      eyeHighlightParallax.offsetY,
      eyeHighlightParallax.intensity,
    );
  }
}

export interface LayeredGazeResolution {
  hologramGazeActive: boolean;
  saccadeScale: number;
  eyeX: number;
  eyeY: number;
  headX: number;
  headY: number;
}

/** Resolves 3-tier gaze targets (hologram / desktop cursor / explicit state) mixed with priority layers. */
export function resolveLayeredGazeTargets(params: {
  hologramActive: boolean;
  lastHologramGaze: HologramGazeOutput;
  desktopCursorDir: { dx: number; dy: number; updatedAtMs: number } | null;
  nowWallMs: number;
  characterStateFrame: CharacterStateFrame | null;
  toolChoreographyActive: boolean;
  gazeTarget: { x: number; y: number };
  layers: readonly (GazeLayer | null)[];
}): LayeredGazeResolution {
  const hologramGazeActive =
    params.hologramActive && params.lastHologramGaze.gazeTarget !== "idle";
  const desktopCursorFresh =
    params.desktopCursorDir !== null &&
    params.nowWallMs - params.desktopCursorDir.updatedAtMs <= 4500;
  const explicitStateGaze =
    params.characterStateFrame !== null && params.characterStateFrame.state !== "idle";
  const useDesktopCursor =
    !hologramGazeActive &&
    desktopCursorFresh &&
    !params.toolChoreographyActive &&
    !explicitStateGaze;
  const desiredEyeX = hologramGazeActive
    ? params.lastHologramGaze.eyeX
    : useDesktopCursor
      ? (params.desktopCursorDir?.dx ?? 0) * 0.65
      : params.gazeTarget.x;
  const desiredEyeY = hologramGazeActive
    ? params.lastHologramGaze.eyeY
    : useDesktopCursor
      ? (params.desktopCursorDir?.dy ?? 0) * 0.5
      : params.gazeTarget.y;
  const desiredHeadX = hologramGazeActive
    ? params.lastHologramGaze.headYawBias
    : useDesktopCursor
      ? (params.desktopCursorDir?.dx ?? 0) * 0.45
      : params.gazeTarget.x;
  const desiredHeadY = hologramGazeActive
    ? params.lastHologramGaze.headPitchBias
    : useDesktopCursor
      ? (params.desktopCursorDir?.dy ?? 0) * 0.35
      : params.gazeTarget.y;
  return {
    hologramGazeActive,
    saccadeScale: hologramGazeActive ? 0.3 : 1,
    eyeX: towardGaze(desiredEyeX, params.layers, "x"),
    eyeY: towardGaze(desiredEyeY, params.layers, "y"),
    headX: towardGaze(desiredHeadX, params.layers, "x"),
    headY: towardGaze(desiredHeadY, params.layers, "y"),
  };
}

/** Syncs public gaze diagnostics from ProceduralAvatarController + Oculesics springs and returns live eye rotation. */
export function syncGazeDiagnosticsAndEyeRotation(params: {
  procPose: AvatarFramePose;
  oculesicsFrame: OculesicsGazeFrame | null | undefined;
  hologramGazeActive: boolean;
  headX: number;
  headY: number;
  awake: number;
  dt: number;
  saccade: { x: number; y: number };
  saccadeScale: number;
  eyeGaze: { x: number; y: number };
  gaze: { x: number; y: number };
  spineGaze: { x: number; y: number };
}): {
  effectiveHeadYawDeg: number;
  effectiveHeadPitchDeg: number;
  eyeRotation: Quaternion;
} {
  const { procPose, oculesicsFrame, hologramGazeActive, headX, headY, awake, dt } = params;
  const effectiveHeadYawDeg =
    !hologramGazeActive && oculesicsFrame
      ? procPose.headYawDeg + oculesicsFrame.headYawDeg * 0.7
      : procPose.headYawDeg;
  const effectiveHeadPitchDeg =
    !hologramGazeActive && oculesicsFrame
      ? procPose.headPitchDeg + oculesicsFrame.headPitchDeg * 0.7
      : procPose.headPitchDeg;

  params.eyeGaze.x = Math.max(
    -1,
    Math.min(1, (procPose.eyeYawDeg + effectiveHeadYawDeg * 0.65) / 42),
  );
  params.eyeGaze.y = Math.max(
    -1,
    Math.min(1, (procPose.eyePitchDeg + effectiveHeadPitchDeg * 0.65) / 26),
  );
  params.gaze.x = Math.max(
    -1,
    Math.min(
      1,
      (effectiveHeadYawDeg / (42 * 0.72)) * 0.75 +
        approach(params.gaze.x, headX * awake, 7.5, dt) * 0.25,
    ),
  );
  params.gaze.y = Math.max(
    -1,
    Math.min(
      1,
      (effectiveHeadPitchDeg / (26 * 0.7)) * 0.75 +
        approach(params.gaze.y, headY * awake, 7.5, dt) * 0.25,
    ),
  );
  params.spineGaze.x = approach(params.spineGaze.x, params.gaze.x * awake, 3.0, dt);
  params.spineGaze.y = approach(params.spineGaze.y, params.gaze.y * awake, 3.0, dt);

  const liveEyeYawRad =
    (procPose.eyeYawDeg * 0.72 +
      (params.saccade.x * 3.5 + procPose.saccadeYawDeg) * params.saccadeScale) *
    DEG *
    awake;
  const liveEyePitchRad =
    (procPose.eyePitchDeg * 0.72 +
      (params.saccade.y * 2.5 + procPose.saccadePitchDeg) * params.saccadeScale) *
    DEG *
    awake;
  const eyeRotation = Quaternion.RotationYawPitchRoll(liveEyeYawRad, liveEyePitchRad, 0);

  return { effectiveHeadYawDeg, effectiveHeadPitchDeg, eyeRotation };
}

/**
 * Steps VMD / VRMA clips WITHOUT early return so live eye gaze, blink-coupled saccades,
 * and additive head/neck look-at always layer cleanly ON TOP of clips.
 */
export function stepMotionClipsWithLayeredGaze(params: {
  rig: Rig;
  dt: number;
  awake: number;
  procPose: AvatarFramePose;
  eyeRotation: Quaternion;
  applied: ReadonlyMap<string, number>;
  activeVmd: StageActiveVmd | null;
  mmdRuntime: MmdRuntime | null;
  vrmaClipName: string | null;
  vrmaBridge: VrmaStageBridge;
  stopMotionClip: () => void;
  clearVrmaClipName: () => void;
  onMotionClipEnded: (() => void) | null;
}): boolean {
  const { rig, dt, awake, procPose, eyeRotation, applied } = params;
  let clipDrivingBody = false;

  if (params.activeVmd && rig.kind === "mmd" && rig.mmdModel) {
    let vmdActive = true;
    params.activeVmd.frameTime30 += dt * 30;
    if (params.activeVmd.frameTime30 >= params.activeVmd.maxFrameTime30) {
      if (params.activeVmd.loop) {
        params.activeVmd.frameTime30 %= params.activeVmd.maxFrameTime30;
      } else {
        vmdActive = false;
        params.stopMotionClip();
        params.onMotionClipEnded?.();
      }
    }
    if (vmdActive) {
      void params.mmdRuntime?.seekAnimation(params.activeVmd.frameTime30, true);
      clipDrivingBody = true;
      // Layer live eye gaze + subtle additive head/neck look-at on top of VMD animation.
      const additiveNeck = Quaternion.RotationYawPitchRoll(
        procPose.headYawDeg * 0.18 * DEG * awake,
        procPose.headPitchDeg * 0.14 * DEG * awake,
        0,
      );
      const additiveHead = Quaternion.RotationYawPitchRoll(
        procPose.headYawDeg * 0.36 * DEG * awake,
        procPose.headPitchDeg * 0.32 * DEG * awake,
        0,
      );
      if (rig.multiplyBoneRotation) {
        rig.multiplyBoneRotation("neck", additiveNeck);
        rig.multiplyBoneRotation("head", additiveHead);
      } else {
        rig.setBoneRotation("neck", additiveNeck);
        rig.setBoneRotation("head", additiveHead);
      }
      rig.setBoneRotation("eyes", eyeRotation);
      rig.setBoneRotation("leftEye", eyeRotation.clone());
      rig.setBoneRotation("rightEye", eyeRotation.clone());
    }
  }

  if (!clipDrivingBody && params.vrmaClipName !== null && rig.kind === "vrm" && rig.vrmRig) {
    const vrmaPose = params.vrmaBridge.step(dt);
    const additiveNeck = Quaternion.RotationYawPitchRoll(
      procPose.headYawDeg * 0.2 * DEG * awake,
      procPose.headPitchDeg * 0.16 * DEG * awake,
      0,
    );
    const additiveHead = Quaternion.RotationYawPitchRoll(
      procPose.headYawDeg * 0.42 * DEG * awake,
      procPose.headPitchDeg * 0.36 * DEG * awake,
      0,
    );
    let clipWroteHead = false;
    let clipWroteNeck = false;
    let clipWroteLeftEye = false;
    let clipWroteRightEye = false;

    for (const [boneName, q] of Object.entries(vrmaPose.boneRotations)) {
      let rot = new Quaternion(q[0], q[1], q[2], q[3]);
      if (boneName === "head") {
        rot = rot.multiply(additiveHead);
        clipWroteHead = true;
      } else if (boneName === "neck") {
        rot = rot.multiply(additiveNeck);
        clipWroteNeck = true;
      } else if (boneName === "leftEye") {
        rot = rot.multiply(eyeRotation);
        clipWroteLeftEye = true;
      } else if (boneName === "rightEye") {
        rot = rot.multiply(eyeRotation);
        clipWroteRightEye = true;
      }
      rig.vrmRig.setBoneLocalRotation(boneName, rot);
    }
    if (!clipWroteNeck) rig.setBoneRotation("neck", additiveNeck);
    if (!clipWroteHead) rig.setBoneRotation("head", additiveHead);
    if (!clipWroteLeftEye) rig.setBoneRotation("leftEye", eyeRotation.clone());
    if (!clipWroteRightEye) rig.setBoneRotation("rightEye", eyeRotation.clone());

    for (const [exprName, w] of Object.entries(vrmaPose.expressions)) {
      rig.vrmRig.setExpression(exprName, Math.max(applied.get(exprName) ?? 0, w));
    }
    if (!vrmaPose.clipActive && vrmaPose.clipBlendWeight <= 0.001) {
      params.clearVrmaClipName();
      rig.vrmRig.resetAllHumanoidBones();
      params.onMotionClipEnded?.();
    } else {
      clipDrivingBody = true;
    }
  }

  return clipDrivingBody;
}

export interface ProceduralBodyPoseInput {
  rig: Rig;
  t: number;
  dt: number;
  awake: number;
  sleep: number;
  mood: Mood;
  attention: number;
  startle: number;
  touchSquishDeg: number;
  idlePreset: IdleLoopPreset;
  breathingScale: number;
  talkGestureScale: number;
  reducedMotion: boolean;
  whisperPeekSide: "left" | "right";
  hologramActive: boolean;
  webcamParallax: StageWebcamParallax;
  companionMod: CompanionStateModulation;
  musicFrame: MusicReactiveFrame | null;
  motion: GestureMotionSample;
  procPose: AvatarFramePose;
  oculesicsFrame: OculesicsGazeFrame | null | undefined;
  effectiveHeadYawDeg: number;
  effectiveHeadPitchDeg: number;
  eyeRotation: Quaternion;
  gaze: { x: number; y: number };
  spineGaze: { x: number; y: number };
  reachFrame: ReachFrame | null;
  travelFrame: Readonly<TravelFrame>;
  audioCueSmoothed: StageAudioCueSmoothed;
  speechCueBoost: { eyebrowRaise: number; headTiltDeg: number };
  paralinguistic: StageParalinguisticState;
  paralinguisticTarget: StageParalinguisticState;
  dockFacingDeg: number;
  dockFacingDegTarget: number;
  tilt: number;
  lookUp: number;
  neuralGestureAdapter: StreamingCoSpeechGestureAdapter | null;
}

export interface ProceduralBodyPoseStateDelta {
  dockFacingDeg: number;
  tilt: number;
  lookUp: number;
}

/** Evaluates and writes full procedural body skeleton rotations + optional neural gesture overlay. */
export function applyProceduralBodyPose(
  input: ProceduralBodyPoseInput,
): ProceduralBodyPoseStateDelta {
  const {
    rig,
    t,
    dt,
    awake,
    sleep,
    mood,
    attention,
    startle,
    touchSquishDeg,
    companionMod,
    musicFrame,
    motion,
    procPose,
    oculesicsFrame,
    effectiveHeadYawDeg,
    effectiveHeadPitchDeg,
    eyeRotation,
    gaze,
    spineGaze,
    reachFrame,
    travelFrame,
    audioCueSmoothed,
    speechCueBoost,
    paralinguistic,
    paralinguisticTarget,
  } = input;

  const dockFacingDeg = approach(input.dockFacingDeg, input.dockFacingDegTarget * awake, 3, dt);
  const tilt = approach(input.tilt, mood === "thinking" ? 1 : 0, 3, dt);
  const lookUp = approach(input.lookUp, mood === "thinking" ? 1 : mood === "sad" ? -1 : 0, 3, dt);

  paralinguistic.leanForward = approach(
    paralinguistic.leanForward,
    paralinguisticTarget.leanForward,
    4,
    dt,
  );
  paralinguistic.headTiltDeg = approach(
    paralinguistic.headTiltDeg,
    paralinguisticTarget.headTiltDeg,
    4,
    dt,
  );
  paralinguistic.energyScale = approach(
    paralinguistic.energyScale,
    paralinguisticTarget.energyScale,
    4,
    dt,
  );

  const effectiveEnergy = paralinguistic.energyScale * companionMod.postureEnergyScale;
  const effectiveBreathing = input.breathingScale * companionMod.breathAmplitudeScale;
  const { breath, sway, weightShift, drift } = evaluateIdleLoop(
    input.idlePreset,
    t * companionMod.breathCadenceScale,
    awake,
    sleep,
    effectiveBreathing,
    input.talkGestureScale,
    effectiveEnergy,
  );
  const musicYaw = musicFrame?.active ? musicFrame.swayYawDeg * awake : 0;
  const musicRoll = musicFrame?.active ? musicFrame.swayRollDeg * awake : 0;
  const musicNod = musicFrame?.active ? musicFrame.headNodDeg * awake : 0;
  const listenNod = attention * Math.sin(t * 3.1) * 1.6;
  const seatedPeek = computeSeatedAndPeekBones({
    seatedBlend: procPose.seatedBlend,
    edgePeekBlend: procPose.edgePeekBlend,
    edgePeekSide: input.whisperPeekSide,
    elapsedSec: t,
    awake,
    energy: effectiveEnergy,
    reducedMotion: input.reducedMotion,
  });
  const trip = travelFrame.pose;
  const workArms = travelFrame.arms;
  const lean =
    -attention * 3 -
    paralinguistic.leanForward * 4 * awake +
    procPose.spinePitchDeg * 0.45 * awake +
    motion.perk * 2 -
    motion.bow * 22 -
    sleep * 4 +
    seatedPeek.upperPitchDeg -
    trip.upperPitchDeg;

  rig.setBoneRotation("eyes", eyeRotation);
  rig.setBoneRotation("leftEye", eyeRotation.clone());
  rig.setBoneRotation("rightEye", eyeRotation.clone());

  rig.setBoneRotation(
    "hips",
    Quaternion.RotationYawPitchRoll(
      (weightShift * 0.9 + musicYaw * 0.35 - trip.bodyYawDeg - travelFrame.turnDeg) * DEG,
      (seatedPeek.hipsPitchDeg - trip.hipsPitchDeg) * DEG,
      (weightShift * 0.7 + musicRoll * 0.35 - trip.hipsRollDeg) * DEG,
    ),
  );
  const parallaxYaw = input.hologramActive ? 0 : input.webcamParallax.yawDeg * awake;
  rig.setBoneRotation(
    "upper",
    Quaternion.RotationYawPitchRoll(
      (sway * 1.2 +
        spineGaze.x * 4.2 +
        (dockFacingDeg + parallaxYaw * 0.75) * 0.45 +
        musicYaw * 0.55 +
        seatedPeek.upperYawDeg) *
        DEG -
        motion.point * 7 * DEG,
      (breath * 0.75 + lean + spineGaze.y * 1.8) * DEG,
      (drift * 0.8 - weightShift * 0.5 + musicRoll * 0.5 + seatedPeek.upperRollDeg) * DEG,
    ),
  );
  rig.setBoneRotation(
    "neck",
    Quaternion.RotationYawPitchRoll(
      (gaze.x * 6 + dockFacingDeg * 0.25 + parallaxYaw * 0.25) * DEG,
      (gaze.y * 3 - motion.bow * 6 + touchSquishDeg * 0.35 + musicNod * 0.35) * DEG,
      touchSquishDeg * 0.25 * DEG,
    ),
  );
  rig.setBoneRotation(
    "head",
    Quaternion.RotationYawPitchRoll(
      (effectiveHeadYawDeg * 0.42 +
        parallaxYaw * 0.4 +
        sway * 1.5 +
        motion.shake * 12 +
        motion.think * 6 +
        seatedPeek.headYawDeg) *
        DEG,
      (effectiveHeadPitchDeg * 0.52 +
        lookUp * 6 * awake -
        breath * 0.5 -
        (motion.nod * 9 +
          listenNod +
          (oculesicsFrame?.listeningNodDeg ?? 0) +
          motion.bow * 14 +
          musicNod * 0.65 +
          audioCueSmoothed.nodDrive * 4.5) -
        sleep * 20 +
        startle * 6 +
        touchSquishDeg * 0.65 -
        workArms.headPitchDeg) *
        DEG,
      (tilt * 9 * awake +
        procPose.headTiltDeg * 0.5 * awake +
        companionMod.warmTiltDeg * awake +
        (paralinguistic.headTiltDeg +
          audioCueSmoothed.headTiltDeg * 0.45 +
          speechCueBoost.headTiltDeg) *
          awake +
        drift * 1.5 +
        attention * 5 +
        motion.think * 11 +
        motion.shrug * 7 +
        sleep * 6 +
        touchSquishDeg * 0.4 +
        musicRoll * 0.3 +
        seatedPeek.headRollDeg) *
        DEG,
    ),
  );

  const shoulderBreath = breath * 1.1 * DEG + motion.shrug * 14 * DEG;
  rig.setBoneRotation("leftShoulder", Quaternion.RotationYawPitchRoll(0, 0, shoulderBreath));
  rig.setBoneRotation("rightShoulder", Quaternion.RotationYawPitchRoll(0, 0, -shoulderBreath));

  const armDrop = 36 * DEG + breath * 0.6 * DEG - motion.perk * 7 * DEG - motion.shrug * 12 * DEG;
  const elbowForward = 14 * DEG + breath * 0.8 * DEG;
  const elbowIn = 8 * DEG;
  const rightBusy = Math.max(
    motion.wave,
    motion.think,
    motion.point,
    motion.salute,
    motion.cheer,
    motion.shrug,
  );
  const leftBusy = Math.max(motion.cheer, motion.shrug);
  const rightEase = 1 - rightBusy;
  const leftEase = 1 - leftBusy;
  const setArm = (bone: RigBoneKey, pose: Quaternion): void =>
    rig.setBoneRotation(bone, blendArmPose(reachFrame, bone, pose));

  // Her datapad or typing (avatarTravel.ts), with her arms swept back while she flies.
  const { leftArm: wl, leftElbow: wle, rightArm: wr, rightElbow: wre } = workArms;
  setArm(
    "leftArm",
    Quaternion.RotationYawPitchRoll(
      motion.cheer * 14 * DEG + (wl.yawDeg - trip.armsBackDeg) * DEG,
      wl.pitchDeg * DEG,
      -armDrop + motion.cheer * 78 * DEG - motion.shrug * 10 * DEG + wl.rollDeg * DEG,
    ),
  );
  setArm(
    "leftElbow",
    Quaternion.RotationYawPitchRoll(
      elbowForward * leftEase + wle.yawDeg * DEG,
      wle.pitchDeg * DEG,
      -elbowIn * leftEase +
        motion.cheer * (58 - motion.waveSwing * 22) * DEG -
        motion.shrug * 35 * DEG +
        wle.rollDeg * DEG,
    ),
  );

  setArm(
    "rightArm",
    Quaternion.RotationYawPitchRoll(
      (motion.wave * -15 +
        motion.point * -32 +
        motion.think * -24 +
        motion.salute * -28 +
        motion.cheer * -14) *
        DEG +
        (wr.yawDeg + trip.armsBackDeg) * DEG,
      motion.point * -38 * DEG + wr.pitchDeg * DEG,
      armDrop -
        (motion.wave * 86 +
          motion.cheer * 78 +
          motion.salute * 68 +
          motion.think * 42 +
          motion.point * 44) *
          DEG +
        wr.rollDeg * DEG,
    ),
  );
  setArm(
    "rightElbow",
    Quaternion.RotationYawPitchRoll(
      -elbowForward * rightEase + wre.yawDeg * DEG,
      wre.pitchDeg * DEG,
      wre.rollDeg * DEG +
        elbowIn * rightEase +
        (motion.wave * (-70 + motion.waveSwing * 28) +
          motion.cheer * (-58 + motion.waveSwing * 22) +
          motion.salute * -105 +
          motion.think * -92 +
          motion.point * 6 +
          motion.shrug * 35) *
          DEG,
    ),
  );

  // Drive extended lower-body & hand bones for seated titlebar-top perch and whisper edge-peek.
  // While she flies her feet trail: thighs back, knees bent (identity at rest, so unchanged).
  // A negative pitch takes a thigh back and bends a knee, measured on her MMD model and a VRM.
  const thighTrail = Quaternion.RotationYawPitchRoll(0, -trip.legTrailDeg * 0.5 * DEG, 0);
  const kneeTrail = Quaternion.RotationYawPitchRoll(0, -trip.legTrailDeg * DEG, 0);
  rig.setBoneRotation(
    "leftUpperLeg",
    new Quaternion(
      seatedPeek.leftUpperLeg[0],
      seatedPeek.leftUpperLeg[1],
      seatedPeek.leftUpperLeg[2],
      seatedPeek.leftUpperLeg[3],
    ).multiply(thighTrail),
  );
  rig.setBoneRotation(
    "rightUpperLeg",
    new Quaternion(
      seatedPeek.rightUpperLeg[0],
      seatedPeek.rightUpperLeg[1],
      seatedPeek.rightUpperLeg[2],
      seatedPeek.rightUpperLeg[3],
    ).multiply(thighTrail),
  );
  rig.setBoneRotation(
    "leftLowerLeg",
    new Quaternion(
      seatedPeek.leftLowerLeg[0],
      seatedPeek.leftLowerLeg[1],
      seatedPeek.leftLowerLeg[2],
      seatedPeek.leftLowerLeg[3],
    ).multiply(kneeTrail),
  );
  rig.setBoneRotation(
    "rightLowerLeg",
    new Quaternion(
      seatedPeek.rightLowerLeg[0],
      seatedPeek.rightLowerLeg[1],
      seatedPeek.rightLowerLeg[2],
      seatedPeek.rightLowerLeg[3],
    ).multiply(kneeTrail),
  );
  rig.setBoneRotation(
    "leftFoot",
    new Quaternion(
      seatedPeek.leftFoot[0],
      seatedPeek.leftFoot[1],
      seatedPeek.leftFoot[2],
      seatedPeek.leftFoot[3],
    ),
  );
  rig.setBoneRotation(
    "rightFoot",
    new Quaternion(
      seatedPeek.rightFoot[0],
      seatedPeek.rightFoot[1],
      seatedPeek.rightFoot[2],
      seatedPeek.rightFoot[3],
    ),
  );
  rig.setBoneRotation(
    "leftHand",
    new Quaternion(
      seatedPeek.leftHand[0],
      seatedPeek.leftHand[1],
      seatedPeek.leftHand[2],
      seatedPeek.leftHand[3],
    ),
  );
  rig.setBoneRotation(
    "rightHand",
    new Quaternion(
      seatedPeek.rightHand[0],
      seatedPeek.rightHand[1],
      seatedPeek.rightHand[2],
      seatedPeek.rightHand[3],
    ),
  );

  // Layer opt-in DiffSHEG/GestureLSM upper-body co-speech bone rotations when eligible.
  if (input.neuralGestureAdapter && input.neuralGestureAdapter.getEligibility().eligible) {
    for (const [vrmBone, rigKey] of NEURAL_GESTURE_BONE_MAP) {
      const q = procPose.boneRotations[vrmBone];
      if (!q) continue;
      const delta = new Quaternion(q[0], q[1], q[2], q[3]);
      if (rig.multiplyBoneRotation) {
        rig.multiplyBoneRotation(rigKey, delta);
      } else {
        rig.setBoneRotation(rigKey, delta);
      }
    }
  }

  return { dockFacingDeg, tilt, lookUp };
}
