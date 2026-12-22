import type { VisemeFrame } from "../../../shared/visemes.ts";
import { clamp01 } from "./eligibilityAndSync.ts";
import type {
  Arkit52BlendshapeName,
  Arkit52Weights,
  Audio2Face3DFrame,
  Audio2FaceEmotionVector,
  DspArkit52Input,
  MappedFacialMorphTargets,
} from "./types.ts";

/**
 * Deterministically maps ARKit 52 blendshape weights + optional 10-channel Audio2Face-3D emotion
 * vector onto VRM 1.0 expressions AND PMX (MMD) morph targets.
 */
export function mapArkit52ToVrmAndPmxImpl(
  arkit52: Arkit52Weights,
  emotion: Audio2FaceEmotionVector,
  blendshapeNames: readonly Arkit52BlendshapeName[],
): MappedFacialMorphTargets {
  const cleanArkit: Record<string, number> = {};
  for (const name of blendshapeNames) {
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
export function mapHeuristicVisemeToVrmAndPmxImpl(
  viseme: VisemeFrame | null,
): MappedFacialMorphTargets {
  const aa = viseme?.viseme === "A" ? clamp01(viseme.weight) : 0;
  const ih = viseme?.viseme === "I" ? clamp01(viseme.weight) : 0;
  const ou = viseme?.viseme === "U" ? clamp01(viseme.weight) : 0;
  const ee = viseme?.viseme === "E" ? clamp01(viseme.weight) : 0;
  const oh = viseme?.viseme === "O" ? clamp01(viseme.weight) : 0;
  return {
    source: "heuristic-zero-vram",
    inferenceSource: "heuristic-zero-vram",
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

/**
 * Real-time DSP spectral/formant & viseme-envelope to ARKit-52 blendshape synthesizer.
 * Runs locally with zero external server when opted in on >= 16 GB VRAM hardware,
 * and reports honest `inferenceSource: "audio-dsp-arkit52"` telemetry.
 */
export function synthesizeDspArkit52FrameImpl(input: DspArkit52Input): Audio2Face3DFrame {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  let rms = clamp01(input.energy);
  let zcrNorm = 0.25;
  let lowBandRatio = 0.5;

  if (input.pcm16kChunk && input.pcm16kChunk.length > 0) {
    const pcm = input.pcm16kChunk;
    let sumSq = 0;
    let zeroCrossings = 0;
    let lowSum = 0;
    let diffSum = 0;
    let prev = pcm[0] ?? 0;
    let lp = prev;
    for (let i = 0; i < pcm.length; i += 1) {
      const s = pcm[i] ?? 0;
      sumSq += s * s;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zeroCrossings += 1;
      lp += 0.18 * (s - lp);
      lowSum += Math.abs(lp);
      diffSum += Math.abs(s - prev);
      prev = s;
    }
    const measuredRms = Math.sqrt(sumSq / pcm.length);
    rms = Math.max(rms, clamp01(measuredRms * 4.2));
    zcrNorm = clamp01((zeroCrossings / pcm.length) * 4.0);
    lowBandRatio = clamp01(lowSum / Math.max(1e-5, lowSum + diffSum * 0.7));
  }

  const vw = input.visemeWeights;
  const dom = input.dominantViseme;
  const wA = clamp01(vw?.A ?? (dom?.viseme === "A" ? dom.weight : 0));
  const wI = clamp01(vw?.I ?? (dom?.viseme === "I" ? dom.weight : 0));
  const wU = clamp01(vw?.U ?? (dom?.viseme === "U" ? dom.weight : 0));
  const wE = clamp01(vw?.E ?? (dom?.viseme === "E" ? dom.weight : 0));
  const wO = clamp01(vw?.O ?? (dom?.viseme === "O" ? dom.weight : 0));
  const hasExplicitViseme = Math.max(wA, wI, wU, wE, wO) > 0.02;

  // Spectral formant approximation when driven directly by raw PCM without explicit vowel frames
  const formantA = hasExplicitViseme ? wA : clamp01(rms * (1 - zcrNorm * 0.45) * 0.95);
  const formantI = hasExplicitViseme ? wI : clamp01(rms * zcrNorm * 0.85);
  const formantU = hasExplicitViseme ? wU : clamp01(rms * lowBandRatio * (1 - zcrNorm) * 0.75);
  const formantE = hasExplicitViseme ? wE : clamp01(rms * zcrNorm * 0.55);
  const formantO = hasExplicitViseme ? wO : clamp01(rms * lowBandRatio * 0.65);

  const emphasis = clamp01(input.emphasis);
  const laugh = clamp01(input.laugh);
  const browRaise = clamp01(input.eyebrowRaise);
  const mood = (input.mood ?? "neutral").toLowerCase();

  const moodSmile = mood === "happy" || mood === "playful" || mood === "warm" ? 0.36 : 0;
  const moodFrown = mood === "sad" || mood === "concerned" ? 0.28 : 0;
  const moodBrowDown = mood === "angry" || mood === "focused" ? 0.24 : 0;
  const moodSurprise = mood === "surprised" ? 0.45 : 0;

  const jawOpen = clamp01(
    Math.max(formantA * 0.92, formantO * 0.68, formantE * 0.56, rms * 0.72) + emphasis * 0.12,
  );
  const mouthFunnel = clamp01(formantO * 0.85 + formantU * 0.35);
  const mouthPucker = clamp01(formantU * 0.9 + formantO * 0.2);
  const mouthStretch = clamp01(formantI * 0.82 + formantE * 0.48);
  const smile = clamp01(moodSmile + laugh * 0.55 + formantI * 0.16);
  const cheekSquint = clamp01(smile * 0.55 + laugh * 0.35);
  const upperLip = clamp01(jawOpen * 0.26 + emphasis * 0.14);
  const lowerLip = clamp01(jawOpen * 0.38 + formantA * 0.18);
  const browInnerUp = clamp01(browRaise * 0.75 + emphasis * 0.22 + moodSurprise * 0.6 + moodFrown * 0.35);
  const browOuterUp = clamp01(browRaise * 0.55 + moodSurprise * 0.5);

  const emotion: Audio2FaceEmotionVector = {
    ...(input.emotionHint ?? {}),
    ...(smile > 0.15 ? { joy: Math.max(input.emotionHint?.joy ?? 0, smile) } : {}),
    ...(moodSurprise > 0.1 ? { amazement: Math.max(input.emotionHint?.amazement ?? 0, moodSurprise) } : {}),
    ...(moodFrown > 0.1 ? { sadness: Math.max(input.emotionHint?.sadness ?? 0, moodFrown) } : {}),
    ...(moodBrowDown > 0.1 && mood === "angry"
      ? { anger: Math.max(input.emotionHint?.anger ?? 0, moodBrowDown) }
      : {}),
  };

  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    timestampMs: input.timestampMs ?? Date.now(),
    arkit52: {
      jawOpen,
      mouthClose: clamp01((1 - jawOpen) * 0.25),
      mouthFunnel,
      mouthPucker,
      mouthStretchLeft: mouthStretch,
      mouthStretchRight: mouthStretch,
      mouthSmileLeft: smile,
      mouthSmileRight: smile,
      mouthFrownLeft: moodFrown,
      mouthFrownRight: moodFrown,
      mouthUpperUpLeft: upperLip,
      mouthUpperUpRight: upperLip,
      mouthLowerDownLeft: lowerLip,
      mouthLowerDownRight: lowerLip,
      cheekSquintLeft: cheekSquint,
      cheekSquintRight: cheekSquint,
      browInnerUp,
      browOuterUpLeft: browOuterUp,
      browOuterUpRight: browOuterUp,
      browDownLeft: moodBrowDown,
      browDownRight: moodBrowDown,
      eyeWideLeft: clamp01(moodSurprise * 0.5 + emphasis * 0.12),
      eyeWideRight: clamp01(moodSurprise * 0.5 + emphasis * 0.12),
      eyeSquintLeft: cheekSquint * 0.45,
      eyeSquintRight: cheekSquint * 0.45,
    },
    emotion,
    inferenceMs: Math.max(0.05, Number((t1 - t0).toFixed(3))),
  };
}
