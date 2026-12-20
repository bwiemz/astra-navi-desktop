import type { Mood } from "../../../shared/ipc.ts";
import {
  VISEME_MORPH_CANDIDATES,
  type ExpressiveCueFrame,
  type ScheduledVisemeTimeline,
  type VisemeWeights,
  type VowelViseme,
} from "../../../shared/visemes.ts";
import {
  computeCompanionStateModulation,
  type CompanionMicroBlendshapes,
  type ProceduralAvatarController,
  type StageCompanionStateEnums,
} from "../avatarAnimator.ts";
import type { Audio2Face3DAdapter } from "../neuralFaceGestureAdapters.ts";
import type { OculesicsGazeFrame } from "../oculesicsGaze.ts";
import { approach } from "./choreography.ts";
import type { PmxExpressionKind, Rig, RigBoneKey, StageAudioCueSmoothed } from "./types.ts";

/**
 * Face shapes for each mood, using the standard MMD morph names. Each slot lists
 * alternatives in order of preference, because models do not all carry the same set.
 */
export const MOOD_FACES: Record<
  Mood,
  readonly (readonly [names: readonly string[], weight: number])[]
> = {
  neutral: [],
  happy: [
    [["口角上げ", "にっこり", "にこり口", "happy"], 0.7],
    [["にこり", "relaxed"], 0.5],
    [["笑い", "なごみ"], 0.3],
  ],
  excited: [
    [["ワ", "わ", "あ２", "お1", "あ", "happy"], 0.6],
    [["にこり", "surprised"], 0.55],
    [["上"], 0.3],
  ],
  thinking: [
    [["真面目", "relaxed"], 0.45],
    [["ん", "う", "ou"], 0.4],
    [["じと目"], 0.25],
  ],
  surprised: [
    [["びっくり", "surprised"], 0.85],
    [["上"], 0.6],
    [["お", "□", "oh"], 0.55],
  ],
  worried: [
    [["困る", "sad"], 0.8],
    [["口角下げ", "∧"], 0.5],
  ],
  smug: [
    [["にやり", "にやり２", "口角上げ", "happy"], 0.65],
    [["じと目", "relaxed"], 0.4],
    [["真面目"], 0.3],
  ],
  sad: [
    [["困る", "sad"], 0.7],
    [["口角下げ", "∧"], 0.7],
    [["下"], 0.3],
    [["まばたき", "blink"], 0.2],
  ],
};

export const BLINK_MORPHS = ["まばたき", "blink"] as const;
export const BROW_UP_MORPHS = ["上", "眉上", "surprised"] as const;
export const SURPRISE_MORPHS = ["びっくり", "びっくり1", "surprised"] as const;
export const SMILE_CUE_MORPHS = ["にこり", "笑い", "口角上げ", "happy"] as const;

/** Bundled PMX & VRM expressive morph candidates (`A-2`: blush, wink, halo). */
export const PMX_EXPRESSION_MORPHS = {
  blush: ["照れ", "赤面", "ほっぺ", "blush"],
  wink: ["ウィンク", "ウィンク２", "ウィンク右", "wink"],
  halo: ["ヘイロー", "halo"],
} as const satisfies Record<PmxExpressionKind, readonly string[]>;

export const WINK_LEFT_MORPHS = [
  "WinkL",
  "winkL",
  "blinkLeft",
  "eyeBlinkLeft",
  "ウィンク",
  "ウィンク２",
] as const;

export const WINK_RIGHT_MORPHS = [
  "WinkR",
  "winkR",
  "blinkRight",
  "eyeBlinkRight",
  "ウィンク右",
  "ｳｨﾝｸ２右",
] as const;

export const ARKIT_MICRO_BLENDSHAPE_CANDIDATES = {
  eyeSquint: ["eyeSquint"] as const,
  eyeSquintLeft: ["eyeSquintLeft"] as const,
  eyeSquintRight: ["eyeSquintRight"] as const,
  browInnerUp: ["browInnerUp"] as const,
  mouthSmileLeft: ["mouthSmileLeft"] as const,
  mouthSmileRight: ["mouthSmileRight"] as const,
  cheekPuff: ["cheekPuff"] as const,
} as const;

export const VRM_VISEME_CANDIDATES: Record<VowelViseme, readonly string[]> = {
  A: ["aa", ...VISEME_MORPH_CANDIDATES.A],
  I: ["ih", ...VISEME_MORPH_CANDIDATES.I],
  U: ["ou", ...VISEME_MORPH_CANDIDATES.U],
  E: ["ee", ...VISEME_MORPH_CANDIDATES.E],
  O: ["oh", ...VISEME_MORPH_CANDIDATES.O],
};

export const TALK_MORPHS = ["あ", "aa", "a", "A", "jawOpen", "mouthOpen"] as const;

export const VISEME_KEYS: readonly VowelViseme[] = ["A", "I", "U", "E", "O"];

export const RIG_BONE_KEYS = [
  "hips",
  "upper",
  "neck",
  "head",
  "eyes",
  "leftEye",
  "rightEye",
  "leftShoulder",
  "rightShoulder",
  "leftArm",
  "rightArm",
  "leftElbow",
  "rightElbow",
  "leftHand",
  "rightHand",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
] as const satisfies readonly RigBoneKey[];

const MICRO_BLENDSHAPE_KEYS: readonly (keyof CompanionMicroBlendshapes)[] = [
  "eyeSquint",
  "browInnerUp",
  "mouthSmileLeft",
  "mouthSmileRight",
  "cheekPuff",
];

export interface StageFaceDriverState {
  nextBlinkAt: number;
  blinkStartedAt: number;
  currentBlink: number;
  lastBlinkWasPeak: boolean;
  activeWinkSide: "left" | "right";
  pmxBlush: number;
  pmxBlushTarget: number;
  pmxBlushUntil: number;
  pmxWink: number;
  pmxWinkTarget: number;
  pmxWinkUntil: number;
  pmxHalo: number;
  lastMicroBlendshapes: CompanionMicroBlendshapes;
  audioCueSmoothed: StageAudioCueSmoothed;
  speechCueBoost: { eyebrowRaise: number; headTiltDeg: number };
}

export function createStageFaceDriverState(): StageFaceDriverState {
  return {
    nextBlinkAt: 2,
    blinkStartedAt: -1,
    currentBlink: 0,
    lastBlinkWasPeak: false,
    activeWinkSide: "left",
    pmxBlush: 0,
    pmxBlushTarget: 0,
    pmxBlushUntil: 0,
    pmxWink: 0,
    pmxWinkTarget: 0,
    pmxWinkUntil: 0,
    pmxHalo: 0,
    lastMicroBlendshapes: {
      eyeSquint: 0,
      browInnerUp: 0,
      mouthSmileLeft: 0,
      mouthSmileRight: 0,
      cheekPuff: 0,
    },
    audioCueSmoothed: {
      eyebrowRaise: 0,
      headTiltDeg: 0,
      nodDrive: 0,
      laugh: 0,
    },
    speechCueBoost: { eyebrowRaise: 0, headTiltDeg: 0 },
  };
}

export function triggerPmxExpressionOnState(
  state: StageFaceDriverState,
  procedural: ProceduralAvatarController,
  kind: PmxExpressionKind,
  weight: number,
  holdMs: number,
): void {
  const clamped = Math.max(0, Math.min(1, weight));
  const until = performance.now() + Math.max(120, holdMs);
  if (kind === "blush") {
    state.pmxBlushTarget = clamped;
    state.pmxBlushUntil = Math.max(state.pmxBlushUntil, until);
  } else if (kind === "wink") {
    state.activeWinkSide = procedural.consumeAlternatingWinkSide();
    state.pmxWinkTarget = clamped;
    state.pmxWinkUntil = Math.max(state.pmxWinkUntil, until);
  } else if (kind === "halo") {
    state.pmxHalo = clamped;
  }
}

export function stepBlinkSignal(
  state: StageFaceDriverState,
  procedural: ProceduralAvatarController,
  t: number,
): number {
  if (state.blinkStartedAt < 0 && t >= state.nextBlinkAt) state.blinkStartedAt = t;
  let blink = 0;
  if (state.blinkStartedAt >= 0) {
    const phase = (t - state.blinkStartedAt) / 0.2;
    if (phase >= 1) {
      state.blinkStartedAt = -1;
      state.nextBlinkAt = t + 1.8 + Math.random() * 4.2;
    } else {
      blink = Math.sin(phase * Math.PI);
    }
  }
  if (blink >= 0.72 && !state.lastBlinkWasPeak) {
    state.lastBlinkWasPeak = true;
    procedural.triggerBlinkCoupledSaccade();
  } else if (blink < 0.35) {
    state.lastBlinkWasPeak = false;
  }
  return blink;
}

export function stepAudioCueSmoothing(
  state: StageFaceDriverState,
  activeCue: ExpressiveCueFrame | null,
  dt: number,
): void {
  state.audioCueSmoothed.eyebrowRaise = approach(
    state.audioCueSmoothed.eyebrowRaise,
    activeCue ? activeCue.eyebrowRaise : 0,
    14,
    dt,
  );
  state.audioCueSmoothed.headTiltDeg = approach(
    state.audioCueSmoothed.headTiltDeg,
    activeCue ? activeCue.headTiltDeg : 0,
    10,
    dt,
  );
  state.audioCueSmoothed.nodDrive = approach(
    state.audioCueSmoothed.nodDrive,
    activeCue ? activeCue.nodDrive : 0,
    12,
    dt,
  );
  state.audioCueSmoothed.laugh = approach(
    state.audioCueSmoothed.laugh,
    activeCue ? activeCue.laugh : 0,
    12,
    dt,
  );
  state.speechCueBoost.eyebrowRaise = approach(state.speechCueBoost.eyebrowRaise, 0, 4.5, dt);
  state.speechCueBoost.headTiltDeg = approach(state.speechCueBoost.headTiltDeg, 0, 4.5, dt);
}

export interface Step3DFaceMorphsInput {
  rig: Rig;
  state: StageFaceDriverState;
  procedural: ProceduralAvatarController;
  visemeTimeline: ScheduledVisemeTimeline;
  audioNowSec: number;
  t: number;
  dt: number;
  nowWallMs: number;
  mood: Mood;
  sleep: number;
  attention: number;
  startle: number;
  talkLevel: number;
  voiceLevel: number | null;
  mouthOpen: number;
  companionState: StageCompanionStateEnums;
}

export interface Step3DFaceMorphsResult {
  applied: Map<string, number>;
  blinkMorph: string | undefined;
  browUp: string | undefined;
  visemesDriving: boolean;
  activeCue: ExpressiveCueFrame | null;
  mouthOpen: number;
  companionMod: ReturnType<typeof computeCompanionStateModulation>;
}

/**
 * Evaluates and applies 3D facial mood, blink, visemes, PMX expressive morphs (`照れ`/`ウィンク`/`ヘイロー`),
 * ARKit-52 micro-blendshapes, and startle weights onto the active rig.
 */
export function step3DFaceMorphs(input: Step3DFaceMorphsInput): Step3DFaceMorphsResult {
  const { rig, state, procedural, visemeTimeline, t, dt, nowWallMs, mood } = input;
  const targets = new Map<string, number>();
  for (const [names, weight] of MOOD_FACES[mood]) {
    const name = names.find((candidate) => rig.morphNames.has(candidate));
    if (name) targets.set(name, weight);
  }
  for (const name of new Set([...rig.face.keys(), ...targets.keys()])) {
    const next = approach(rig.face.get(name) ?? 0, targets.get(name) ?? 0, 7, dt);
    if (next < 0.002 && !targets.has(name)) {
      rig.face.delete(name);
      rig.setMorphWeight(name, 0);
    } else {
      rig.face.set(name, next);
    }
  }

  const blink = stepBlinkSignal(state, procedural, t);

  const visemeSample = visemeTimeline.sampleAt(input.audioNowSec);
  const targetVisemes: VisemeWeights = visemeSample.weights;
  const activeCue = visemeSample.cue;
  stepAudioCueSmoothing(state, activeCue, dt);

  if (nowWallMs > state.pmxBlushUntil) state.pmxBlushTarget = 0;
  if (nowWallMs > state.pmxWinkUntil) state.pmxWinkTarget = 0;
  state.pmxBlush = approach(state.pmxBlush, state.pmxBlushTarget, state.pmxBlushTarget > 0 ? 12 : 3.2, dt);
  state.pmxWink = approach(state.pmxWink, state.pmxWinkTarget, state.pmxWinkTarget > 0 ? 22 : 12, dt);
  const awakeNow = 1 - input.sleep;
  const haloBase =
    awakeNow *
    (0.55 +
      0.2 * Math.sin(t * 1.4) +
      (mood === "excited" || mood === "happy" ? 0.2 : 0) +
      input.attention * 0.15);
  state.pmxHalo = approach(state.pmxHalo, Math.max(0, Math.min(1, haloBase)), 4.5, dt);

  for (const key of VISEME_KEYS) {
    rig.visemeWeights[key] = approach(rig.visemeWeights[key], targetVisemes[key], 28, dt);
  }
  const visemesDriving =
    visemeSample.active || VISEME_KEYS.some((key) => rig.visemeWeights[key] > 0.015);

  const wanted =
    input.voiceLevel !== null
      ? input.voiceLevel * 0.75
      : input.talkLevel * (0.2 + 0.4 * Math.abs(Math.sin(t * 13.5) * Math.sin(t * 5.1 + 1)));
  const mouthOpen = approach(input.mouthOpen, wanted, 30, dt);

  const effectiveBlink = state.pmxWink > 0.15 ? 0 : blink;
  state.currentBlink = Math.max(effectiveBlink, input.sleep);

  const applied = new Map(rig.face);
  const blinkMorph = BLINK_MORPHS.find((name) => rig.morphNames.has(name));
  if (blinkMorph) {
    // Suppress bilateral blink while a crisp single-eye `ウィンク` wink is active.
    applied.set(blinkMorph, Math.max(applied.get(blinkMorph) ?? 0, state.currentBlink));
  }
  const browUp = BROW_UP_MORPHS.find((name) => rig.morphNames.has(name));
  const desiredBrowUp = Math.max(
    input.attention * 0.3,
    state.audioCueSmoothed.eyebrowRaise * 0.55,
    state.speechCueBoost.eyebrowRaise,
  );
  if (browUp && desiredBrowUp > 0.01) {
    applied.set(browUp, Math.max(applied.get(browUp) ?? 0, desiredBrowUp));
  } else if (browUp && !rig.face.has(browUp)) {
    applied.set(browUp, 0);
  }
  const laughSmile = SMILE_CUE_MORPHS.find((name) => rig.morphNames.has(name));
  if (laughSmile && state.audioCueSmoothed.laugh > 0.05) {
    applied.set(
      laughSmile,
      Math.max(applied.get(laughSmile) ?? 0, state.audioCueSmoothed.laugh * 0.75),
    );
  }
  const blushMorph = PMX_EXPRESSION_MORPHS.blush.find((name) => rig.morphNames.has(name));
  if (blushMorph) {
    applied.set(blushMorph, Math.max(applied.get(blushMorph) ?? 0, state.pmxBlush));
  }
  const leftWinkMorph = WINK_LEFT_MORPHS.find((name) => rig.morphNames.has(name));
  const rightWinkMorph = WINK_RIGHT_MORPHS.find((name) => rig.morphNames.has(name));
  if (leftWinkMorph || rightWinkMorph) {
    const activeMorph =
      state.activeWinkSide === "left"
        ? (leftWinkMorph ?? rightWinkMorph)
        : (rightWinkMorph ?? leftWinkMorph);
    const inactiveMorph = activeMorph === leftWinkMorph ? rightWinkMorph : leftWinkMorph;
    if (activeMorph) {
      applied.set(activeMorph, Math.max(applied.get(activeMorph) ?? 0, state.pmxWink));
    }
    if (inactiveMorph && !rig.face.has(inactiveMorph)) {
      applied.set(inactiveMorph, 0);
    }
  } else {
    const winkMorph = PMX_EXPRESSION_MORPHS.wink.find((name) => rig.morphNames.has(name));
    if (winkMorph) {
      applied.set(winkMorph, Math.max(applied.get(winkMorph) ?? 0, state.pmxWink));
    }
  }
  const haloMorph = PMX_EXPRESSION_MORPHS.halo.find((name) => rig.morphNames.has(name));
  if (haloMorph) {
    applied.set(haloMorph, Math.max(applied.get(haloMorph) ?? 0, state.pmxHalo));
  }

  // Companion-state ARKit-52 / VRM 1.0 micro-blendshapes (enum-only, zero free-text).
  const companionMod = computeCompanionStateModulation(input.companionState);
  state.lastMicroBlendshapes = {
    eyeSquint: Number((companionMod.microBlendshapes.eyeSquint * awakeNow).toFixed(4)),
    browInnerUp: Number((companionMod.microBlendshapes.browInnerUp * awakeNow).toFixed(4)),
    mouthSmileLeft: Number((companionMod.microBlendshapes.mouthSmileLeft * awakeNow).toFixed(4)),
    mouthSmileRight: Number((companionMod.microBlendshapes.mouthSmileRight * awakeNow).toFixed(4)),
    cheekPuff: Number((companionMod.microBlendshapes.cheekPuff * awakeNow).toFixed(4)),
  };
  for (const microKey of MICRO_BLENDSHAPE_KEYS) {
    const microWeight = state.lastMicroBlendshapes[microKey];
    const candidates = ARKIT_MICRO_BLENDSHAPE_CANDIDATES[microKey];
    if (microKey === "eyeSquint") {
      // Apply to bilateral pair if both exist, else single unified candidate.
      const hasLeft = rig.morphNames.has("eyeSquintLeft");
      const hasRight = rig.morphNames.has("eyeSquintRight");
      if (hasLeft || hasRight) {
        if (hasLeft) {
          applied.set("eyeSquintLeft", Math.max(applied.get("eyeSquintLeft") ?? 0, microWeight));
        }
        if (hasRight) {
          applied.set("eyeSquintRight", Math.max(applied.get("eyeSquintRight") ?? 0, microWeight));
        }
        continue;
      }
    }
    const match = candidates.find((candidate) => rig.morphNames.has(candidate));
    if (match) {
      if (microWeight > 0.002) {
        applied.set(match, Math.max(applied.get(match) ?? 0, microWeight));
      } else if (!rig.face.has(match)) {
        applied.set(match, 0);
      }
    }
  }

  const surprise = SURPRISE_MORPHS.find((name) => rig.morphNames.has(name));
  if (surprise && input.startle > 0.02) {
    applied.set(surprise, Math.max(applied.get(surprise) ?? 0, input.startle * 0.7));
  } else if (surprise && !rig.face.has(surprise)) {
    applied.set(surprise, 0);
  }
  if (visemesDriving) {
    for (const key of VISEME_KEYS) {
      const morphName = rig.visemeMorphs[key];
      if (!morphName) continue;
      applied.set(morphName, Math.max(applied.get(morphName) ?? 0, rig.visemeWeights[key]));
    }
  } else {
    for (const key of VISEME_KEYS) {
      const morphName = rig.visemeMorphs[key];
      if (morphName && !rig.face.has(morphName)) applied.set(morphName, 0);
    }
    if (rig.talkMorph) {
      applied.set(rig.talkMorph, Math.max(applied.get(rig.talkMorph) ?? 0, mouthOpen));
    }
  }
  for (const [name, weight] of applied) rig.setMorphWeight(name, weight);

  return {
    applied,
    blinkMorph,
    browUp,
    visemesDriving,
    activeCue,
    mouthOpen,
    companionMod,
  };
}

/** Layers asymmetric Oculesics blinks, inviting turn-yield brow lift, and opt-in Audio2Face-3D morphs. */
export function applyOculesicsAndNeuralFaceMorphs(
  rig: Rig,
  state: StageFaceDriverState,
  applied: ReadonlyMap<string, number>,
  blinkMorph: string | undefined,
  browUp: string | undefined,
  sleep: number,
  oculesicsFrame: OculesicsGazeFrame | null | undefined,
  neuralFaceAdapter: Audio2Face3DAdapter | null,
): void {
  if (oculesicsFrame && state.pmxWink <= 0.15) {
    const ocuBlinkMax = Math.max(oculesicsFrame.blinkLeft, oculesicsFrame.blinkRight);
    if (rig.morphNames.has("blinkLeft") && rig.morphNames.has("blinkRight")) {
      rig.setMorphWeight(
        "blinkLeft",
        Math.max(applied.get("blinkLeft") ?? 0, oculesicsFrame.blinkLeft, sleep),
      );
      rig.setMorphWeight(
        "blinkRight",
        Math.max(applied.get("blinkRight") ?? 0, oculesicsFrame.blinkRight, sleep),
      );
    } else if (blinkMorph && ocuBlinkMax > state.currentBlink) {
      state.currentBlink = Math.max(state.currentBlink, ocuBlinkMax);
      rig.setMorphWeight(blinkMorph, Math.max(applied.get(blinkMorph) ?? 0, state.currentBlink));
    }
    if (oculesicsFrame.browLiftWeight > 0.005) {
      const browTarget = rig.morphNames.has("browInnerUp") ? "browInnerUp" : browUp;
      if (browTarget) {
        rig.setMorphWeight(
          browTarget,
          Math.max(applied.get(browTarget) ?? 0, oculesicsFrame.browLiftWeight),
        );
      }
    }
  }
  if (neuralFaceAdapter && neuralFaceAdapter.getEligibility().eligible) {
    const neuralMorphs = neuralFaceAdapter.sampleMorphTargets();
    if (neuralMorphs.source === "audio2face-3d-v2.3.1") {
      const table = rig.kind === "mmd" ? neuralMorphs.pmx : neuralMorphs.vrm1;
      for (const [morphName, weight] of Object.entries(table)) {
        if (weight > 0.001 && rig.morphNames.has(morphName)) {
          rig.setMorphWeight(morphName, Math.max(applied.get(morphName) ?? 0, weight));
        }
      }
    }
  }
}

/** Drives VRM blendshape lookAt expressions when a VRM avatar has no eye bones (even during VRMA). */
export function applyVrmBlendshapeLookAt(
  rig: Rig,
  eyeGazeX: number,
  eyeGazeY: number,
  awake: number,
): void {
  if (
    rig.kind !== "vrm" ||
    !rig.vrmRig ||
    rig.vrmRig.humanNodes.has("leftEye") ||
    rig.vrmRig.humanNodes.has("rightEye")
  ) {
    return;
  }
  const gx = eyeGazeX * awake;
  const gy = eyeGazeY * awake;
  if (rig.morphNames.has("lookLeft")) rig.setMorphWeight("lookLeft", Math.max(0, gx));
  if (rig.morphNames.has("lookRight")) rig.setMorphWeight("lookRight", Math.max(0, -gx));
  if (rig.morphNames.has("lookUp")) rig.setMorphWeight("lookUp", Math.max(0, gy));
  if (rig.morphNames.has("lookDown")) rig.setMorphWeight("lookDown", Math.max(0, -gy));
}
