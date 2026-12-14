import type { VisemeFrame } from "../../shared/visemes.ts";
import type { QuatTuple } from "../../shared/vrma.ts";

/**
 * `H2.3b`: Opt-In Neural Facial Lip-Sync (`Audio2Face-3D Regression v2.3.1`) &
 * Streaming Upper-Body Co-Speech Gesture Adapters (`DiffSHEG` / `GestureLSM`),
 * with 0-VRAM Heuristic Visemes & Procedural Poses strictly preserved as default!
 *
 * Resource & safety invariants:
 * - Default mode is ALWAYS `"heuristic-zero-vram"` (`optInOnly: true`, `defaultEnabled: false`).
 * - Opt-in GPU neural adapters require `userOptIn: true`, `>= 16 GB` VRAM tier (or verified
 *   pinned-LAN offload), `>= 2.0 GB` free VRAM headroom, `gameModeActive !== true`, and
 *   `handsOff !== true` — falling back seamlessly to 0-VRAM heuristics in 1 frame on yield/error.
 * - `Audio2Face3DAdapter` maps all 52 ARKit blendshapes + 10-channel continuous emotion vector
 *   cleanly to BOTH **VRM 1.0** standard expressions AND **PMX (MMD)** morph targets.
 * - `StreamingCoSpeechGestureAdapter` retargets streaming SMPL-X upper-body pose deltas
 *   (`spine`, `chest`, `shoulders`, `upperArms`, `lowerArms`, `hands`) to VRM humanoid
 *   quaternions with smooth interpolation and a seated/perched wrist clamp preventing hand float/clip.
 *
 * Pure TypeScript — zero top-level ML/ONNX/Babylon/`node:*` imports.
 */

// --- 1. Canonical ARKit 52 Blendshape & Emotion Vector Contract -----------

export const ARKIT_52_BLENDSHAPES = [
  "eyeBlinkLeft",
  "eyeLookDownLeft",
  "eyeLookInLeft",
  "eyeLookOutLeft",
  "eyeLookUpLeft",
  "eyeSquintLeft",
  "eyeWideLeft",
  "eyeBlinkRight",
  "eyeLookDownRight",
  "eyeLookInRight",
  "eyeLookOutRight",
  "eyeLookUpRight",
  "eyeSquintRight",
  "eyeWideRight",
  "jawForward",
  "jawLeft",
  "jawRight",
  "jawOpen",
  "mouthClose",
  "mouthFunnel",
  "mouthPucker",
  "mouthLeft",
  "mouthRight",
  "mouthSmileLeft",
  "mouthSmileRight",
  "mouthFrownLeft",
  "mouthFrownRight",
  "mouthDimpleLeft",
  "mouthDimpleRight",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthRollLower",
  "mouthRollUpper",
  "mouthShrugLower",
  "mouthShrugUpper",
  "mouthPressLeft",
  "mouthPressRight",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "browDownLeft",
  "browDownRight",
  "browInnerUp",
  "browOuterUpLeft",
  "browOuterUpRight",
  "cheekPuff",
  "cheekSquintLeft",
  "cheekSquintRight",
  "noseSneerLeft",
  "noseSneerRight",
  "tongueOut",
] as const;

export type Arkit52BlendshapeName = (typeof ARKIT_52_BLENDSHAPES)[number];
export type Arkit52Weights = Partial<Record<Arkit52BlendshapeName, number>>;

export interface Audio2FaceEmotionVector {
  amazement?: number;
  anger?: number;
  cheekiness?: number;
  disgust?: number;
  fear?: number;
  grief?: number;
  joy?: number;
  outofbreath?: number;
  pain?: number;
  sadness?: number;
}

export interface Audio2Face3DFrame {
  timestampMs: number;
  arkit52: Arkit52Weights;
  emotion?: Audio2FaceEmotionVector;
  inferenceMs?: number;
}

export interface MappedFacialMorphTargets {
  source: "audio2face-3d-v2.3.1" | "heuristic-zero-vram";
  /** Standard VRM 1.0 preset expression weights (`aa`, `ih`, `ou`, `ee`, `oh`, `happy`, `blinkLeft`, ...). */
  vrm1: Record<string, number>;
  /** Standard MMD PMX morph target weights (`あ`, `い`, `う`, `え`, `お`, `まばたき`, `笑い`, ...). */
  pmx: Record<string, number>;
  /** Clamped ARKit-52 pass-through weights for avatars shipping full ARKit blendshapes. */
  arkit52: Record<string, number>;
}

export interface NeuralAdapterEligibilityOptions {
  userOptIn: boolean;
  totalVramGb?: number;
  freeVramGb?: number | null;
  lanPinnedVerified?: boolean;
  gameModeActive?: boolean;
  handsOff?: boolean;
  reducedMotion?: boolean;
}

export interface NeuralAdapterEligibility {
  eligible: boolean;
  mode: "neural-opt-in" | "heuristic-zero-vram";
  reason: string;
}

export const AUDIO2FACE_3D_PROFILE = Object.freeze({
  id: "audio2face-3d-regression-v2.3.1" as const,
  name: "NVIDIA Audio2Face-3D Regression v2.3.1",
  license: "MIT / Apache-2.0 Open-Source",
  paramsMillions: 39.8,
  targetLatencyMs: 0.3,
  minVramGb: 16,
  minFreeVramGb: 2.0,
  defaultEnabled: false,
  optInOnly: true,
});

export const CO_SPEECH_GESTURE_PROFILES = Object.freeze({
  diffsheg: Object.freeze({
    id: "diffsheg-cvpr24" as const,
    name: "DiffSHEG Streaming Co-Speech Gestures",
    targetFps: 30,
    sentenceLatencyMs: 150,
    minVramGb: 16,
    minFreeVramGb: 2.5,
    defaultEnabled: false,
    optInOnly: true,
  }),
  gesturelsm: Object.freeze({
    id: "gesturelsm-iccv25" as const,
    name: "GestureLSM 8-Step Flow-Matching Gestures",
    targetFps: 30,
    sentenceLatencyMs: 120,
    minVramGb: 16,
    minFreeVramGb: 2.0,
    defaultEnabled: false,
    optInOnly: true,
  }),
});

export type NeuralGestureEngineId = keyof typeof CO_SPEECH_GESTURE_PROFILES;

function clamp01(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

const DEG_TO_RAD = Math.PI / 180;

function eulerDegToQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const x = (pitchDeg * DEG_TO_RAD) * 0.5;
  const y = (yawDeg * DEG_TO_RAD) * 0.5;
  const z = (rollDeg * DEG_TO_RAD) * 0.5;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

/** Evaluates opt-in eligibility for Audio2Face-3D or DiffSHEG/GestureLSM (0-VRAM heuristic default!). */
export function evaluateNeuralAvatarAdapterEligibility(
  options: NeuralAdapterEligibilityOptions,
  requirements: { minVramGb: number; minFreeVramGb: number; label: string },
): NeuralAdapterEligibility {
  if (options.userOptIn !== true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} is strictly opt-in (off by default); using 0-VRAM heuristics.`,
    };
  }
  if (options.handsOff === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Hands-Off active; yielding neural avatar adapter to 0-VRAM heuristics.",
    };
  }
  if (options.gameModeActive === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Game Mode active; yielding GPU VRAM to game and using 0-VRAM heuristics.",
    };
  }
  if (options.reducedMotion === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Reduced-motion preference active; keeping calm heuristic motion.",
    };
  }
  if (options.lanPinnedVerified === true) {
    return {
      eligible: true,
      mode: "neural-opt-in",
      reason: `Approved ${requirements.label} over verified pinned-mTLS LAN.`,
    };
  }
  const totalVramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;
  if (totalVramGb < requirements.minVramGb) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} requires >= ${requirements.minVramGb} GB VRAM (detected ${totalVramGb.toFixed(1)} GB); using 0-VRAM heuristics.`,
    };
  }
  if (
    typeof options.freeVramGb === "number" &&
    Number.isFinite(options.freeVramGb) &&
    options.freeVramGb < requirements.minFreeVramGb
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Free VRAM (${options.freeVramGb.toFixed(2)} GB) is below ${requirements.minFreeVramGb.toFixed(1)} GB headroom; using 0-VRAM heuristics.`,
    };
  }
  return {
    eligible: true,
    mode: "neural-opt-in",
    reason: `Approved local ${requirements.label} (${totalVramGb.toFixed(1)} GB VRAM).`,
  };
}

// --- 2. Audio2Face-3D Regression v2.3.1 -> VRM 1.0 / PMX Morph Mapper -----

/**
 * Deterministically maps ARKit 52 blendshape weights + optional 10-channel Audio2Face-3D emotion
 * vector onto VRM 1.0 expressions AND PMX (MMD) morph targets.
 */
export function mapArkit52ToVrmAndPmx(
  arkit52: Arkit52Weights,
  emotion: Audio2FaceEmotionVector = {},
): MappedFacialMorphTargets {
  const cleanArkit: Record<string, number> = {};
  for (const name of ARKIT_52_BLENDSHAPES) {
    const val = clamp01(arkit52[name]);
    if (val > 0) cleanArkit[name] = Number(val.toFixed(4));
  }

  const jawOpen = clamp01(arkit52.jawOpen);
  const mouthClose = clamp01(arkit52.mouthClose);
  const mouthFunnel = clamp01(arkit52.mouthFunnel);
  const mouthPucker = clamp01(arkit52.mouthPucker);
  const mouthStretch = 0.5 * (clamp01(arkit52.mouthStretchLeft) + clamp01(arkit52.mouthStretchRight));
  const mouthSmile = 0.5 * (clamp01(arkit52.mouthSmileLeft) + clamp01(arkit52.mouthSmileRight));
  const mouthFrown = 0.5 * (clamp01(arkit52.mouthFrownLeft) + clamp01(arkit52.mouthFrownRight));
  const browDown = 0.5 * (clamp01(arkit52.browDownLeft) + clamp01(arkit52.browDownRight));
  const browInnerUp = clamp01(arkit52.browInnerUp);
  const eyeWide = 0.5 * (clamp01(arkit52.eyeWideLeft) + clamp01(arkit52.eyeWideRight));
  const eyeSquint = 0.5 * (clamp01(arkit52.eyeSquintLeft) + clamp01(arkit52.eyeSquintRight));
  const blinkLeft = clamp01(arkit52.eyeBlinkLeft);
  const blinkRight = clamp01(arkit52.eyeBlinkRight);
  const lookUp = 0.5 * (clamp01(arkit52.eyeLookUpLeft) + clamp01(arkit52.eyeLookUpRight));
  const lookDown = 0.5 * (clamp01(arkit52.eyeLookDownLeft) + clamp01(arkit52.eyeLookDownRight));
  const lookLeft = 0.5 * (clamp01(arkit52.eyeLookOutLeft) + clamp01(arkit52.eyeLookInRight));
  const lookRight = 0.5 * (clamp01(arkit52.eyeLookInLeft) + clamp01(arkit52.eyeLookOutRight));

  const effectiveOpen = clamp01(jawOpen * (1 - mouthClose * 0.75));
  const aa = clamp01(effectiveOpen * (1 - mouthPucker * 0.6) * (1 - mouthFunnel * 0.35));
  const ih = clamp01(mouthStretch * 0.75 + mouthSmile * 0.35 - mouthPucker * 0.5);
  const ou = clamp01(mouthPucker * 0.85 + mouthFunnel * 0.25);
  const ee = clamp01(mouthStretch * 0.55 + effectiveOpen * 0.45 * (1 - mouthFunnel));
  const oh = clamp01(mouthFunnel * 0.75 + effectiveOpen * 0.45);

  const happy = clamp01(Math.max(mouthSmile * 0.8 + eyeSquint * 0.2, clamp01(emotion.joy)));
  const angry = clamp01(Math.max(browDown * 0.75 + mouthFrown * 0.25, clamp01(emotion.anger)));
  const sad = clamp01(
    Math.max(
      browInnerUp * 0.55 + mouthFrown * 0.5,
      clamp01(emotion.sadness),
      clamp01(emotion.grief) * 0.9,
    ),
  );
  const surprised = clamp01(
    Math.max(eyeWide * 0.65 + browInnerUp * 0.35, clamp01(emotion.amazement)),
  );
  const relaxed = clamp01(clamp01(emotion.cheekiness) * 0.4 + mouthSmile * 0.25 * (1 - angry));

  const round = (x: number): number => Number(clamp01(x).toFixed(4));

  const vrm1: Record<string, number> = {
    aa: round(aa),
    ih: round(ih),
    ou: round(ou),
    ee: round(ee),
    oh: round(oh),
    blinkLeft: round(blinkLeft),
    blinkRight: round(blinkRight),
    happy: round(happy),
    angry: round(angry),
    sad: round(sad),
    relaxed: round(relaxed),
    surprised: round(surprised),
    lookUp: round(lookUp),
    lookDown: round(lookDown),
    lookLeft: round(lookLeft),
    lookRight: round(lookRight),
  };

  const pmx: Record<string, number> = {
    あ: vrm1["aa"] ?? 0,
    い: vrm1["ih"] ?? 0,
    う: vrm1["ou"] ?? 0,
    え: vrm1["ee"] ?? 0,
    お: vrm1["oh"] ?? 0,
    まばたき: round(Math.min(blinkLeft, blinkRight)),
    ウィンク: round(blinkLeft),
    ウィンク右: round(blinkRight),
    笑い: vrm1["happy"] ?? 0,
    怒り: vrm1["angry"] ?? 0,
    困る: vrm1["sad"] ?? 0,
    びっくり: vrm1["surprised"] ?? 0,
  };

  return {
    source: "audio2face-3d-v2.3.1",
    vrm1,
    pmx,
    arkit52: cleanArkit,
  };
}

/** 0-VRAM heuristic fallback mapper converting a standard `VisemeFrame` into VRM 1.0 + PMX weights. */
export function mapHeuristicVisemeToVrmAndPmx(viseme: VisemeFrame | null): MappedFacialMorphTargets {
  const aa = viseme?.viseme === "A" ? clamp01(viseme.weight) : 0;
  const ih = viseme?.viseme === "I" ? clamp01(viseme.weight) : 0;
  const ou = viseme?.viseme === "U" ? clamp01(viseme.weight) : 0;
  const ee = viseme?.viseme === "E" ? clamp01(viseme.weight) : 0;
  const oh = viseme?.viseme === "O" ? clamp01(viseme.weight) : 0;
  return {
    source: "heuristic-zero-vram",
    vrm1: { aa, ih, ou, ee, oh },
    pmx: { あ: aa, い: ih, う: ou, え: ee, お: oh },
    arkit52: {
      jawOpen: Number(Math.max(aa, oh * 0.7, ee * 0.5).toFixed(4)),
      mouthFunnel: Number(oh.toFixed(4)),
      mouthPucker: Number(ou.toFixed(4)),
      mouthStretchLeft: Number(ih.toFixed(4)),
      mouthStretchRight: Number(ih.toFixed(4)),
    },
  };
}

export type Audio2Face3DInferenceProvider = (
  pcm16kChunk: Float32Array,
  emotionHint?: Audio2FaceEmotionVector,
) => Promise<Audio2Face3DFrame> | Audio2Face3DFrame;

/**
 * Opt-in `Audio2Face-3D Regression v2.3.1` adapter with 0-VRAM heuristic visemes as default.
 */
export class Audio2Face3DAdapter {
  private eligibilityOptions: NeuralAdapterEligibilityOptions;
  private readonly infer?: Audio2Face3DInferenceProvider;
  private latestFrame: Audio2Face3DFrame | null = null;
  private latestHeuristicViseme: VisemeFrame | null = null;
  private lastInferenceMs: number | null = null;
  private consecutiveFailures = 0;

  constructor(
    options: {
      eligibility?: NeuralAdapterEligibilityOptions;
      infer?: Audio2Face3DInferenceProvider;
    } = {},
  ) {
    this.eligibilityOptions = {
      userOptIn: false,
      ...(options.eligibility ?? {}),
    };
    this.infer = options.infer;
  }

  updateEligibility(patch: Partial<NeuralAdapterEligibilityOptions>): NeuralAdapterEligibility {
    this.eligibilityOptions = { ...this.eligibilityOptions, ...patch };
    const elig = this.getEligibility();
    if (!elig.eligible) {
      this.latestFrame = null;
    }
    return elig;
  }

  getEligibility(): NeuralAdapterEligibility {
    return evaluateNeuralAvatarAdapterEligibility(this.eligibilityOptions, {
      minVramGb: AUDIO2FACE_3D_PROFILE.minVramGb,
      minFreeVramGb: AUDIO2FACE_3D_PROFILE.minFreeVramGb,
      label: AUDIO2FACE_3D_PROFILE.name,
    });
  }

  /** Feeds a 0-VRAM heuristic viseme fallback frame. */
  setHeuristicViseme(viseme: VisemeFrame | null): void {
    this.latestHeuristicViseme = viseme;
  }

  /** Feeds a pre-decoded Audio2Face-3D frame (or drops it cleanly when neural mode is ineligible). */
  pushNeuralFrame(frame: Audio2Face3DFrame): boolean {
    if (!this.getEligibility().eligible) {
      this.latestFrame = null;
      return false;
    }
    this.latestFrame = frame;
    if (typeof frame.inferenceMs === "number" && Number.isFinite(frame.inferenceMs)) {
      this.lastInferenceMs = frame.inferenceMs;
    }
    return true;
  }

  /** Runs the pluggable Audio2Face-3D provider on a 16 kHz audio chunk, falling back cleanly on error/ineligibility. */
  async processAudioChunk(
    pcm16kChunk: Float32Array,
    emotionHint?: Audio2FaceEmotionVector,
  ): Promise<MappedFacialMorphTargets> {
    if (!this.getEligibility().eligible || !this.infer) {
      this.latestFrame = null;
      return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
    }
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      const frame = await this.infer(pcm16kChunk, emotionHint);
      this.consecutiveFailures = 0;
      this.lastInferenceMs =
        frame.inferenceMs ??
        Math.max(0, (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0);
      this.latestFrame = frame;
      return mapArkit52ToVrmAndPmx(frame.arkit52, frame.emotion ?? emotionHint);
    } catch {
      this.consecutiveFailures += 1;
      this.latestFrame = null;
      return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
    }
  }

  /** Samples current VRM 1.0 + PMX morph weights synchronously at 60 FPS. */
  sampleMorphTargets(): MappedFacialMorphTargets {
    if (this.latestFrame && this.getEligibility().eligible) {
      return mapArkit52ToVrmAndPmx(this.latestFrame.arkit52, this.latestFrame.emotion);
    }
    return mapHeuristicVisemeToVrmAndPmx(this.latestHeuristicViseme);
  }

  getStatus(): {
    profileId: typeof AUDIO2FACE_3D_PROFILE.id;
    eligibility: NeuralAdapterEligibility;
    lastInferenceMs: number | null;
    consecutiveFailures: number;
  } {
    return {
      profileId: AUDIO2FACE_3D_PROFILE.id,
      eligibility: this.getEligibility(),
      lastInferenceMs: this.lastInferenceMs,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  reset(): void {
    this.latestFrame = null;
    this.latestHeuristicViseme = null;
  }
}

// --- 3. DiffSHEG / GestureLSM Streaming Upper-Body Co-Speech Gestures -----

export const UPPER_BODY_GESTURE_BONES = [
  "spine",
  "chest",
  "upperChest",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
  "leftHand",
  "rightHand",
] as const;

export type UpperBodyGestureBone = (typeof UPPER_BODY_GESTURE_BONES)[number];

export interface EulerDeltaDeg {
  pitchDeg: number;
  yawDeg: number;
  rollDeg: number;
}

export interface NeuralUpperBodyPoseDeltaFrame {
  timestampMs: number;
  engine: NeuralGestureEngineId;
  /** Per-bone upper-body pose deltas in degrees (SMPL-X retargeted). */
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>;
  /** Optional overall expressiveness weight in `[0, 1]`. */
  energy?: number;
}

export interface RetargetedUpperBodyPose {
  source: "diffsheg" | "gesturelsm" | "heuristic-zero-vram";
  boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>;
  clampedForSeatedPerch: boolean;
}

/**
 * Retargets SMPL-X upper-body euler deltas into VRM humanoid quaternions with physiological joint
 * limits AND a seated/perched wrist clamp preventing hands from floating or clipping through titlebars.
 */
export function retargetSmplxUpperBodyToVrm(
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  options: { seatedBlend?: number; energyScale?: number } = {},
): { boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>; clampedForSeatedPerch: boolean } {
  const seated = clamp(options.seatedBlend ?? 0, 0, 1);
  const scale = clamp(options.energyScale ?? 1, 0, 1.5);
  const boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>> = {};
  let clampedForSeatedPerch = false;

  for (const bone of UPPER_BODY_GESTURE_BONES) {
    const raw = bones[bone];
    if (!raw) continue;
    let pitch = clamp(raw.pitchDeg * scale, -45, 45);
    let yaw = clamp(raw.yawDeg * scale, -45, 45);
    let roll = clamp(raw.rollDeg * scale, -45, 45);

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

/**
 * Opt-in streaming `DiffSHEG` / `GestureLSM` upper-body co-speech gesture adapter.
 * Defaults strictly to 0-VRAM procedural heuristic gestures (`source: "heuristic-zero-vram"`).
 */
export class StreamingCoSpeechGestureAdapter {
  private engine: NeuralGestureEngineId;
  private eligibilityOptions: NeuralAdapterEligibilityOptions;
  private targetBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  private smoothedBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  private hasNeuralFrame = false;
  private elapsedSec = 0;

  constructor(
    options: {
      engine?: NeuralGestureEngineId;
      eligibility?: NeuralAdapterEligibilityOptions;
    } = {},
  ) {
    this.engine = options.engine ?? "gesturelsm";
    this.eligibilityOptions = {
      userOptIn: false,
      ...(options.eligibility ?? {}),
    };
  }

  setEngine(engine: NeuralGestureEngineId): void {
    this.engine = engine;
  }

  updateEligibility(patch: Partial<NeuralAdapterEligibilityOptions>): NeuralAdapterEligibility {
    this.eligibilityOptions = { ...this.eligibilityOptions, ...patch };
    const elig = this.getEligibility();
    if (!elig.eligible) {
      this.targetBones = {};
      this.hasNeuralFrame = false;
    }
    return elig;
  }

  getEligibility(): NeuralAdapterEligibility {
    const profile = CO_SPEECH_GESTURE_PROFILES[this.engine];
    return evaluateNeuralAvatarAdapterEligibility(this.eligibilityOptions, {
      minVramGb: profile.minVramGb,
      minFreeVramGb: profile.minFreeVramGb,
      label: profile.name,
    });
  }

  /** Pushes one streamed DiffSHEG / GestureLSM upper-body pose-delta frame (30 Hz -> 60 FPS smoothed). */
  pushPoseDeltaFrame(frame: NeuralUpperBodyPoseDeltaFrame): boolean {
    if (!this.getEligibility().eligible) {
      this.hasNeuralFrame = false;
      this.targetBones = {};
      return false;
    }
    this.engine = frame.engine;
    this.targetBones = { ...frame.bones };
    this.hasNeuralFrame = true;
    return true;
  }

  /** Clears neural gesture stream cleanly back to 0-VRAM heuristic rest. */
  clearStream(): void {
    this.targetBones = {};
    this.hasNeuralFrame = false;
  }

  /** Steps upper-body pose smoothing at 60 FPS, retargeting to VRM humanoid quaternions. */
  step(
    rawDtSec: number,
    options: { speakingLevel?: number; seatedBlend?: number } = {},
  ): RetargetedUpperBodyPose {
    const dt = clamp(rawDtSec, 0, 0.1);
    this.elapsedSec += dt;
    const alpha = 1 - Math.exp(-14 * dt);
    const eligible = this.getEligibility().eligible;

    if (eligible && this.hasNeuralFrame) {
      for (const bone of UPPER_BODY_GESTURE_BONES) {
        const goal = this.targetBones[bone] ?? { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
        const cur = this.smoothedBones[bone] ?? { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
        this.smoothedBones[bone] = {
          pitchDeg: cur.pitchDeg + (goal.pitchDeg - cur.pitchDeg) * alpha,
          yawDeg: cur.yawDeg + (goal.yawDeg - cur.yawDeg) * alpha,
          rollDeg: cur.rollDeg + (goal.rollDeg - cur.rollDeg) * alpha,
        };
      }
      const retargeted = retargetSmplxUpperBodyToVrm(this.smoothedBones, {
        seatedBlend: options.seatedBlend,
      });
      return {
        source: this.engine,
        boneRotations: retargeted.boneRotations,
        clampedForSeatedPerch: retargeted.clampedForSeatedPerch,
      };
    }

    // 0-VRAM default heuristic co-speech micro-gestures driven by vocal amplitude
    const voice = clamp01(options.speakingLevel);
    const heuristicBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> =
      voice > 0.05 && !this.eligibilityOptions.reducedMotion
        ? {
            chest: {
              pitchDeg: Math.sin(this.elapsedSec * 3.1) * 2.4 * voice,
              yawDeg: Math.cos(this.elapsedSec * 2.2) * 3.0 * voice,
              rollDeg: Math.sin(this.elapsedSec * 1.7) * 1.6 * voice,
            },
            leftLowerArm: {
              pitchDeg: 14 + Math.sin(this.elapsedSec * 4.2) * 8 * voice,
              yawDeg: 0,
              rollDeg: 0,
            },
            rightLowerArm: {
              pitchDeg: 14 + Math.cos(this.elapsedSec * 4.2) * 8 * voice,
              yawDeg: 0,
              rollDeg: 0,
            },
          }
        : {};
    const retargeted = retargetSmplxUpperBodyToVrm(heuristicBones, {
      seatedBlend: options.seatedBlend,
    });
    return {
      source: "heuristic-zero-vram",
      boneRotations: retargeted.boneRotations,
      clampedForSeatedPerch: retargeted.clampedForSeatedPerch,
    };
  }
}
