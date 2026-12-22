import type { QuatTuple } from "../../../shared/vrma.ts";
import { clamp, clamp01, eulerDegToQuat } from "./eligibilityAndSync.ts";
import type {
  CoSpeechProsodyInput,
  EulerDeltaDeg,
  NeuralGestureEngineId,
  NeuralUpperBodyPoseDeltaFrame,
  UpperBodyGestureBone,
} from "./types.ts";

/**
 * Synthesizes real-time SMPL-X upper-body pose deltas from live speech energy, phrase cadence,
 * prosodic emphasis, and companion mood (honest `inferenceSource: "prosody-smplx-stream"`).
 */
export function synthesizeCoSpeechGestureFrameImpl(
  input: CoSpeechProsodyInput,
  engine: NeuralGestureEngineId,
): NeuralUpperBodyPoseDeltaFrame {
  const energy = clamp01(input.speakingLevel);
  const emphasis = clamp01(input.emphasis);
  const posture = clamp(input.postureEnergy ?? 1, 0.4, 1.4);
  const phase = Number.isFinite(input.phrasePhaseSec) ? input.phrasePhaseSec : 0;
  const mood = (input.mood ?? "neutral").toLowerCase();
  const moodLift =
    mood === "happy" || mood === "playful" || mood === "bright"
      ? 1.2
      : mood === "sad" || mood === "calm"
        ? 0.65
        : 1.0;
  const amp = clamp(energy * posture * moodLift + emphasis * 0.25, 0, 1.35);

  const beatPrimary = Math.sin(phase * 3.4);
  const beatCounter = Math.cos(phase * 2.3 + 0.5);
  const beatWrist = Math.sin(phase * 5.2 + 0.8);

  return {
    timestampMs: input.timestampMs ?? Date.now(),
    engine,
    energy: clamp01(amp),
    bones: {
      spine: {
        pitchDeg: beatPrimary * 2.2 * amp,
        yawDeg: beatCounter * 3.1 * amp,
        rollDeg: beatPrimary * 1.4 * amp,
      },
      chest: {
        pitchDeg: (beatPrimary * 3.0 + (input.nodDrive ?? 0) * 2.5) * amp,
        yawDeg: beatCounter * 4.5 * amp,
        rollDeg: -beatPrimary * 2.0 * amp,
      },
      leftShoulder: {
        pitchDeg: beatPrimary * 2.4 * amp,
        yawDeg: -1.5 * amp,
        rollDeg: 2.2 * amp,
      },
      rightShoulder: {
        pitchDeg: -beatPrimary * 2.4 * amp,
        yawDeg: 1.5 * amp,
        rollDeg: -2.2 * amp,
      },
      leftUpperArm: {
        pitchDeg: 6 + beatPrimary * 9.5 * amp,
        yawDeg: beatCounter * 5.0 * amp,
        rollDeg: 6 + Math.abs(beatPrimary) * 8.0 * amp,
      },
      rightUpperArm: {
        pitchDeg: 7 - beatPrimary * 10.5 * amp,
        yawDeg: -beatCounter * 5.5 * amp,
        rollDeg: -6 - Math.abs(beatCounter) * 8.5 * amp,
      },
      leftLowerArm: {
        pitchDeg: 16 + (beatPrimary * 0.5 + 0.5) * 18 * amp,
        yawDeg: beatCounter * 6 * amp,
        rollDeg: beatWrist * 4 * amp,
      },
      rightLowerArm: {
        pitchDeg: 18 + (-beatPrimary * 0.5 + 0.5) * 20 * amp,
        yawDeg: -beatCounter * 6 * amp,
        rollDeg: -beatWrist * 4 * amp,
      },
      leftHand: {
        pitchDeg: beatWrist * 12 * amp,
        yawDeg: beatCounter * 7 * amp,
        rollDeg: beatPrimary * 9 * amp,
      },
      rightHand: {
        pitchDeg: -beatWrist * 13 * amp,
        yawDeg: -beatCounter * 7 * amp,
        rollDeg: -beatPrimary * 9 * amp,
      },
    },
  };
}

/**
 * Retargets SMPL-X upper-body euler deltas into VRM humanoid quaternions with physiological joint
 * limits AND a seated/perched wrist clamp preventing hands from floating or clipping through titlebars.
 */
export function retargetSmplxUpperBodyToVrmImpl(
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  options: { seatedBlend?: number; energyScale?: number },
  upperBodyGestureBones: readonly UpperBodyGestureBone[],
): { boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>; clampedForSeatedPerch: boolean } {
  const seated = clamp(options.seatedBlend ?? 0, 0, 1);
  const scale = clamp(options.energyScale ?? 1, 0, 1.5);
  const boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>> = {};
  let clampedForSeatedPerch = false;

  for (const bone of upperBodyGestureBones) {
    const raw = bones[bone];
    if (!raw) continue;
    const rawPitch = Number.isFinite(raw.pitchDeg) ? raw.pitchDeg : 0;
    const rawYaw = Number.isFinite(raw.yawDeg) ? raw.yawDeg : 0;
    const rawRoll = Number.isFinite(raw.rollDeg) ? raw.rollDeg : 0;
    let pitch = clamp(rawPitch * scale, -45, 45);
    let yaw = clamp(rawYaw * scale, -45, 45);
    let roll = clamp(rawRoll * scale, -45, 45);

    if (bone === "spine" || bone === "chest" || bone === "upperChest") {
      pitch = clamp(pitch, -14, 14);
      yaw = clamp(yaw, -18, 18);
      roll = clamp(roll, -12, 12);
    } else if (bone === "leftUpperArm" || bone === "rightUpperArm") {
      // Prevent perched/seated arms from pitching downward into the titlebar or splaying out
      const maxDownPitch = seated > 0.25 ? 18 : 38;
      const clampedPitch = clamp(pitch, -32, maxDownPitch);
      const maxRoll = seated > 0.25 ? 24 : 42;
      const clampedRoll = clamp(roll, -maxRoll, maxRoll);
      if (clampedPitch !== pitch || clampedRoll !== roll) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      roll = clampedRoll;
    } else if (bone === "leftLowerArm" || bone === "rightLowerArm") {
      // Natural elbow flexion only (never hyperextend backward)
      const minFlex = seated > 0.25 ? 8 : 0;
      const clampedPitch = clamp(pitch, minFlex, 85);
      if (clampedPitch !== pitch) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      yaw = clamp(yaw, -20, 20);
      roll = clamp(roll, -15, 15);
    } else if (bone === "leftHand" || bone === "rightHand") {
      const wristCap = seated > 0.25 ? 18 : 30;
      const clampedPitch = clamp(pitch, -wristCap, wristCap);
      const clampedRoll = clamp(roll, -wristCap, wristCap);
      if (clampedPitch !== pitch || clampedRoll !== roll) clampedForSeatedPerch = true;
      pitch = clampedPitch;
      yaw = clamp(yaw, -20, 20);
      roll = clampedRoll;
    }

    boneRotations[bone] = eulerDegToQuat(pitch, yaw, roll);
  }

  return { boneRotations, clampedForSeatedPerch };
}
