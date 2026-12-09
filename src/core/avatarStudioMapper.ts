import {
  AVATAR_STUDIO_EXPRESSIONS,
  AVATAR_STUDIO_VISEMES,
  AVATAR_STUDIO_VRAM_TIERS,
  type AvatarStudioAutoMapResult,
  type AvatarStudioBudgetDiagnostics,
  type AvatarStudioBudgetStatus,
  type AvatarStudioExpression,
  type AvatarStudioMappingMatch,
  type AvatarStudioMappingOverrides,
  type AvatarStudioSourceFormat,
  type AvatarStudioViseme,
  type AvatarStudioVramTier,
  type AvatarStudioVramTierResult,
} from "../shared/avatarStudioIpc.ts";
import {
  validateRig2dManifest,
  type Rig2dManifest,
  type Rig2dManifestSource,
} from "../shared/rig2dSchema.ts";
import { inspectEmbeddedImage, parseVrmGlb } from "../shared/vrm.ts";

/**
 * Phase 6 (`EM-9`): Pure deterministic Bone / Morph / ARKit-52 Auto-Mapper & VRAM Tier
 * Budget Diagnostics for Creator-Grade 3D/2D Avatar Studio.
 *
 * Strictly pure TypeScript (ZERO `node:*`, ZERO DOM, ZERO network, ZERO paywall gates —
 * 100% MIT Community FREE per Open-Core §4).
 *
 * Supports:
 * - `.vrm` (VRM 0.x / 1.0 humanoid + expressions + custom ARKit-52 blendshape targets)
 * - `.pmx` (MMD 2.0/2.1 JP & EN bone/morph names + physics rigidbodies)
 * - `.glb` (Mixamo, Blender Rigify, Unity Humanoid, VRM-style `J_Bip_*`, and glTF 2.0 targets)
 * - Open MIT 2D `rig.json` (strictly validated via `src/shared/rig2dSchema.ts`)
 */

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

export type Arkit52Blendshape = (typeof ARKIT_52_BLENDSHAPES)[number];

export const CANONICAL_HUMANOID_BONES = [
  "root",
  "hips",
  "spine",
  "chest",
  "upperChest",
  "neck",
  "head",
  "leftEye",
  "rightEye",
  "jaw",
  "leftShoulder",
  "leftUpperArm",
  "leftLowerArm",
  "leftHand",
  "rightShoulder",
  "rightUpperArm",
  "rightLowerArm",
  "rightHand",
  "leftUpperLeg",
  "leftLowerLeg",
  "leftFoot",
  "leftToes",
  "rightUpperLeg",
  "rightLowerLeg",
  "rightFoot",
  "rightToes",
  "halo",
] as const;

export type CanonicalHumanoidBone = (typeof CANONICAL_HUMANOID_BONES)[number];

interface TierBudgetThreshold {
  vramGb: number;
  vramBudgetMb: number;
  triangles: { pass: number; warn: number };
  bones: { pass: number; warn: number };
  textureMb: { pass: number; warn: number };
  springChains: { pass: number; warn: number };
  estimatedVramMb: { pass: number; warn: number };
}

export const VRAM_TIER_THRESHOLDS: Readonly<Record<AvatarStudioVramTier, TierBudgetThreshold>> = {
  "8gb": {
    vramGb: 8,
    vramBudgetMb: 512,
    triangles: { pass: 35_000, warn: 65_000 },
    bones: { pass: 128, warn: 192 },
    textureMb: { pass: 128, warn: 256 },
    springChains: { pass: 12, warn: 24 },
    estimatedVramMb: { pass: 320, warn: 512 },
  },
  "12gb": {
    vramGb: 12,
    vramBudgetMb: 896,
    triangles: { pass: 65_000, warn: 110_000 },
    bones: { pass: 180, warn: 256 },
    textureMb: { pass: 256, warn: 448 },
    springChains: { pass: 24, warn: 40 },
    estimatedVramMb: { pass: 576, warn: 896 },
  },
  "16gb": {
    vramGb: 16,
    vramBudgetMb: 1408,
    triangles: { pass: 100_000, warn: 160_000 },
    bones: { pass: 240, warn: 340 },
    textureMb: { pass: 448, warn: 768 },
    springChains: { pass: 36, warn: 64 },
    estimatedVramMb: { pass: 960, warn: 1408 },
  },
  "24gb": {
    vramGb: 24,
    vramBudgetMb: 2304,
    triangles: { pass: 180_000, warn: 280_000 },
    bones: { pass: 350, warn: 512 },
    textureMb: { pass: 768, warn: 1280 },
    springChains: { pass: 64, warn: 100 },
    estimatedVramMb: { pass: 1536, warn: 2304 },
  },
  "32gb": {
    vramGb: 32,
    vramBudgetMb: 3584,
    triangles: { pass: 300_000, warn: 500_000 },
    bones: { pass: 512, warn: 768 },
    textureMb: { pass: 1280, warn: 2048 },
    springChains: { pass: 100, warn: 160 },
    estimatedVramMb: { pass: 2560, warn: 3584 },
  },
};

const BONE_ALIAS_TABLE: Readonly<Record<CanonicalHumanoidBone, readonly string[]>> = {
  root: ["root", "全ての親", "mother", "motherbone", "armature", "world", "master"],
  hips: [
    "hips",
    "センター",
    "グルーブ",
    "腰",
    "pelvis",
    "center",
    "groove",
    "waist",
    "hip",
    "bip_pelvis",
    "c_hips",
  ],
  spine: ["spine", "下半身", "lowerbody", "spine01", "spine1", "spine001", "c_spine"],
  chest: ["chest", "上半身", "upperbody", "spine02", "spine2", "spine002", "torso", "c_chest"],
  upperChest: ["upperchest", "上半身2", "upperbody2", "spine03", "spine3", "spine003", "c_upperchest"],
  neck: ["neck", "首", "neck01", "neck1", "spine004", "spine005", "c_neck"],
  head: ["head", "頭", "head01", "head1", "spine006", "c_head"],
  leftEye: ["lefteye", "左目", "eye_l", "eyel", "l_eye", "leye", "両目", "eyes"],
  rightEye: ["righteye", "右目", "eye_r", "eyer", "r_eye", "reye", "両目", "eyes"],
  jaw: ["jaw", "顎", "あご", "chin"],
  leftShoulder: ["leftshoulder", "左肩", "shoulder_l", "shoulderl", "l_shoulder", "clavicle_l", "l_clavicle"],
  leftUpperArm: ["leftupperarm", "leftarm", "左腕", "upperarm_l", "upper_arm_l", "arm_l", "l_upperarm", "l_arm"],
  leftLowerArm: ["leftlowerarm", "leftforearm", "左ひじ", "左肘", "leftelbow", "forearm_l", "lowerarm_l", "l_lowerarm", "l_forearm"],
  leftHand: ["lefthand", "左手首", "leftwrist", "hand_l", "handl", "l_hand", "wrist_l"],
  rightShoulder: ["rightshoulder", "右肩", "shoulder_r", "shoulderr", "r_shoulder", "clavicle_r", "r_clavicle"],
  rightUpperArm: ["rightupperarm", "rightarm", "右腕", "upperarm_r", "upper_arm_r", "arm_r", "r_upperarm", "r_arm"],
  rightLowerArm: ["rightlowerarm", "rightforearm", "右ひじ", "右肘", "rightelbow", "forearm_r", "lowerarm_r", "r_lowerarm", "r_forearm"],
  rightHand: ["righthand", "右手首", "rightwrist", "hand_r", "handr", "r_hand", "wrist_r"],
  leftUpperLeg: ["leftupperleg", "leftupleg", "左足", "leftleg_upper", "thigh_l", "upleg_l", "l_thigh", "l_upperleg"],
  leftLowerLeg: ["leftlowerleg", "leftleg", "左ひざ", "左膝", "leftknee", "shin_l", "calf_l", "knee_l", "l_lowerleg", "l_calf"],
  leftFoot: ["leftfoot", "左足首", "leftankle", "foot_l", "ankle_l", "l_foot"],
  leftToes: ["lefttoes", "lefttoebase", "左つま先", "左足先ex", "lefttoe", "toe_l", "toebase_l", "l_toe"],
  rightUpperLeg: ["rightupperleg", "rightupleg", "右足", "rightleg_upper", "thigh_r", "upleg_r", "r_thigh", "r_upperleg"],
  rightLowerLeg: ["rightlowerleg", "rightleg", "右ひざ", "右膝", "rightknee", "shin_r", "calf_r", "knee_r", "r_lowerleg", "r_calf"],
  rightFoot: ["rightfoot", "右足首", "rightankle", "foot_r", "ankle_r", "r_foot"],
  rightToes: ["righttoes", "righttoebase", "右つま先", "右足先ex", "righttoe", "toe_r", "toebase_r", "r_toe"],
  halo: ["halo", "ヘイロー", "光輪", "aura", "ring"],
};

const ARKIT_52_ALIAS_TABLE: Readonly<Record<Arkit52Blendshape, readonly string[]>> = {
  eyeBlinkLeft: ["eyeblinkleft", "eyeblink_l", "blinkleft", "blink_l", "wink", "ウィンク", "ウィンク２", "ウィンク左", "左ウィンク", "blink", "まばたき"],
  eyeLookDownLeft: ["eyelookdownleft", "eyelookdown_l", "lookdown", "下目"],
  eyeLookInLeft: ["eyelookinleft", "eyelookin_l", "lookright"],
  eyeLookOutLeft: ["eyelookoutleft", "eyelookout_l", "lookleft"],
  eyeLookUpLeft: ["eyelookupleft", "eyelookup_l", "lookup", "上目"],
  eyeSquintLeft: ["eyesquintleft", "eyesquint_l", "ジト目", "じと目", "笑い目", "eye_squint_l"],
  eyeWideLeft: ["eyewideleft", "eyewide_l", "びっくり", "見開き", "驚き目", "surprised"],
  eyeBlinkRight: ["eyeblinkright", "eyeblink_r", "blinkright", "blink_r", "winkright", "ウィンク右", "右ウィンク", "ウィンク２右", "blink", "まばたき"],
  eyeLookDownRight: ["eyelookdownright", "eyelookdown_r", "lookdown", "下目"],
  eyeLookInRight: ["eyelookinright", "eyelookin_r", "lookleft"],
  eyeLookOutRight: ["eyelookoutright", "eyelookout_r", "lookright"],
  eyeLookUpRight: ["eyelookupright", "eyelookup_r", "lookup", "上目"],
  eyeSquintRight: ["eyesquintright", "eyesquint_r", "ジト目", "じと目", "笑い目", "eye_squint_r"],
  eyeWideRight: ["eyewideright", "eyewide_r", "びっくり", "見開き", "驚き目", "surprised"],
  jawForward: ["jawforward", "jaw_forward", "あご前"],
  jawLeft: ["jawleft", "jaw_l", "あご左"],
  jawRight: ["jawright", "jaw_r", "あご右"],
  jawOpen: ["jawopen", "jaw_open", "mouthopen", "aa", "あ", "あ２", "vrc_v_aa", "viseme_aa", "a"],
  mouthClose: ["mouthclose", "mouth_close", "口閉じ", "closed", "sil"],
  mouthFunnel: ["mouthfunnel", "mouth_funnel", "oh", "お", "vrc_v_oh", "viseme_oh", "o"],
  mouthPucker: ["mouthpucker", "mouth_pucker", "ou", "う", "vrc_v_ou", "viseme_ou", "u", "ちゅ"],
  mouthLeft: ["mouthleft", "mouth_l", "口左"],
  mouthRight: ["mouthright", "mouth_r", "口右"],
  mouthSmileLeft: ["mouthsmileleft", "mouthsmile_l", "smile_l", "口角上げ", "にこり", "笑い", "微笑み", "happy", "joy", "smile"],
  mouthSmileRight: ["mouthsmileright", "mouthsmile_r", "smile_r", "口角上げ", "にこり", "笑い", "微笑み", "happy", "joy", "smile"],
  mouthFrownLeft: ["mouthfrownleft", "mouthfrown_l", "frown_l", "口角下げ", "への字", "悲しみ", "sad", "sorrow"],
  mouthFrownRight: ["mouthfrownright", "mouthfrown_r", "frown_r", "口角下げ", "への字", "悲しみ", "sad", "sorrow"],
  mouthDimpleLeft: ["mouthdimpleleft", "mouthdimple_l", "にやり"],
  mouthDimpleRight: ["mouthdimpleright", "mouthdimple_r", "にやり"],
  mouthStretchLeft: ["mouthstretchleft", "mouthstretch_l", "ih", "い", "ee", "え", "口横広げ", "viseme_ih"],
  mouthStretchRight: ["mouthstretchright", "mouthstretch_r", "ih", "い", "ee", "え", "口横広げ", "viseme_ih"],
  mouthRollLower: ["mouthrolllower", "mouth_roll_lower", "下唇巻き"],
  mouthRollUpper: ["mouthrollupper", "mouth_roll_upper", "上唇巻き"],
  mouthShrugLower: ["mouthshruglower", "mouth_shrug_lower", "下唇上げ"],
  mouthShrugUpper: ["mouthshrugupper", "mouth_shrug_upper", "上唇上げ"],
  mouthPressLeft: ["mouthpressleft", "mouthpress_l", "口むすび"],
  mouthPressRight: ["mouthpressright", "mouthpress_r", "口むすび"],
  mouthLowerDownLeft: ["mouthlowerdownleft", "mouthlowerdown_l", "ee", "え", "下唇下げ"],
  mouthLowerDownRight: ["mouthlowerdownright", "mouthlowerdown_r", "ee", "え", "下唇下げ"],
  mouthUpperUpLeft: ["mouthupperupleft", "mouthupperup_l", "上唇上げ左"],
  mouthUpperUpRight: ["mouthupperupright", "mouthupperup_r", "上唇上げ右"],
  browDownLeft: ["browdownleft", "browdown_l", "怒り", "真面目", "下", "眉下", "angry"],
  browDownRight: ["browdownright", "browdown_r", "怒り", "真面目", "下", "眉下", "angry"],
  browInnerUp: ["browinnerup", "brow_inner_up", "困る", "困り眉", "悲しみ", "worried", "sad"],
  browOuterUpLeft: ["browouterupleft", "browouterup_l", "上", "眉上", "驚き眉", "surprised"],
  browOuterUpRight: ["browouterupright", "browouterup_r", "上", "眉上", "驚き眉", "surprised"],
  cheekPuff: ["cheekpuff", "cheek_puff", "ぷくっ", "頬膨らみ"],
  cheekSquintLeft: ["cheeksquintleft", "cheeksquint_l", "照れ", "赤面", "blush"],
  cheekSquintRight: ["cheeksquintright", "cheeksquint_r", "照れ", "赤面", "blush"],
  noseSneerLeft: ["nosesneerleft", "nosesneer_l", "鼻しわ"],
  noseSneerRight: ["nosesneerright", "nosesneer_r", "鼻しわ"],
  tongueOut: ["tongueout", "tongue_out", "ぺろっ", "べー", "舌出し", "tongue"],
};

const VISEME_ALIAS_TABLE: Readonly<Record<AvatarStudioViseme, readonly string[]>> = {
  aa: ["aa", "あ", "あ２", "a", "viseme_aa", "vrc_v_aa", "mouth_a", "jawopen", "mouthopen"],
  ih: ["ih", "い", "i", "viseme_ih", "vrc_v_ih", "mouth_i", "mouthstretchleft"],
  ou: ["ou", "う", "u", "viseme_ou", "vrc_v_ou", "mouth_u", "mouthpucker"],
  ee: ["ee", "え", "e", "viseme_ee", "vrc_v_ee", "mouth_e", "mouthlowerdownleft"],
  oh: ["oh", "お", "o", "viseme_oh", "vrc_v_oh", "mouth_o", "mouthfunnel"],
};

const EXPRESSION_ALIAS_TABLE: Readonly<Record<AvatarStudioExpression, readonly string[]>> = {
  neutral: ["neutral", "default", "relaxed", "真顔", "通常", "calm", "expr_neutral"],
  happy: ["happy", "joy", "smile", "fun", "にこり", "笑い", "微笑み", "口角上げ", "mouthsmileleft", "expr_happy"],
  warm: ["warm", "relaxed", "excited", "blush", "照れ", "なごみ", "赤面", "ほっぺ", "cheeksquintleft", "expr_excited"],
  focused: ["focused", "smug", "serious", "真面目", "キリッ", "ジト目", "browdownleft", "angry", "expr_smug"],
  thinking: ["thinking", "think", "puzzled", "困る", "考え", "browinnerup", "expr_thinking"],
  surprised: ["surprised", "surprise", "shock", "びっくり", "びっくり1", "驚き", "eyewideleft", "browouterupleft", "expr_surprised"],
  sleepy: ["sleepy", "drowsy", "sad", "sorrow", "眠い", "うとうと", "悲しみ", "eyesquintleft", "expr_sad"],
  alert: ["alert", "worried", "angry", "caution", "怒り", "警戒", "困る", "ヘイロー", "halo", "expr_worried"],
};

const SPRING_BONE_KEYWORDS = [
  "hair",
  "bang",
  "ponytail",
  "twin",
  "skirt",
  "ribbon",
  "cape",
  "cloak",
  "tie",
  "tail",
  "ear",
  "spring",
  "jiggle",
  "sleeve",
  "髪",
  "スカート",
  "リボン",
  "揺れ",
  "マント",
  "袖",
];

function stripRigPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^mixamorig\d*[:_.\- ]?/i, "")
    .replace(/^valvebiped\.bip01[._\- ]?/i, "")
    .replace(/^bip00?1[._\- ]?/i, "")
    .replace(/^j_bip_[clr]_/i, (m) => {
      const side = m.charAt(6).toLowerCase();
      return side === "l" ? "left_" : side === "r" ? "right_" : "";
    })
    .replace(/^(?:def|org|mch|fk|ik|ctrl)[-_ .]/i, "")
    .replace(/^(?:armature|skeleton|rig|key|blendshape\d*)[|.:/]/i, "");
}

function normalizeToken(raw: string): string {
  const stripped = stripRigPrefix(raw)
    .replace(/\.l$/i, "_l")
    .replace(/\.r$/i, "_r")
    .replace(/-l$/i, "_l")
    .replace(/-r$/i, "_r")
    .replace(/\s+/g, "_")
    .toLowerCase();
  return stripped.replace(/[^a-z0-9_\u3040-\u30ff\u4e00-\u9faf]+/g, "");
}

function compactToken(raw: string): string {
  return normalizeToken(raw).replace(/_/g, "");
}

interface IndexedCandidate {
  raw: string;
  norm: string;
  compact: string;
}

function indexCandidates(names: readonly string[]): IndexedCandidate[] {
  const seen = new Set<string>();
  const out: IndexedCandidate[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push({
      raw: trimmed,
      norm: normalizeToken(trimmed),
      compact: compactToken(trimmed),
    });
  }
  return out;
}

function findBestCandidate(
  canonicalKey: string,
  aliases: readonly string[],
  candidates: readonly IndexedCandidate[],
): AvatarStudioMappingMatch | null {
  const canonicalNorm = normalizeToken(canonicalKey);
  const canonicalCompact = compactToken(canonicalKey);

  // 1. Exact case-insensitive / prefix-stripped match on canonical key
  for (const cand of candidates) {
    if (cand.norm === canonicalNorm || cand.compact === canonicalCompact) {
      return { sourceName: cand.raw, confidence: "exact" };
    }
  }

  // 2. Exact match against prioritized alias list
  for (let i = 0; i < aliases.length; i += 1) {
    const alias = aliases[i] ?? "";
    const aliasNorm = normalizeToken(alias);
    const aliasCompact = compactToken(alias);
    if (!aliasCompact) continue;
    for (const cand of candidates) {
      if (cand.norm === aliasNorm || cand.compact === aliasCompact) {
        return {
          sourceName: cand.raw,
          confidence: i === 0 ? "exact" : "alias",
        };
      }
    }
  }

  // 3. Substring heuristic for longer aliases (>= 4 chars or Japanese >= 2 chars)
  for (const alias of aliases) {
    const aliasCompact = compactToken(alias);
    const isCjk = /[\u3040-\u30ff\u4e00-\u9faf]/.test(aliasCompact);
    if ((isCjk && aliasCompact.length < 2) || (!isCjk && aliasCompact.length < 4)) continue;
    for (const cand of candidates) {
      if (cand.compact.includes(aliasCompact)) {
        return { sourceName: cand.raw, confidence: "heuristic" };
      }
    }
  }

  return null;
}

function classifyMetric(value: number, limits: { pass: number; warn: number }): AvatarStudioBudgetStatus {
  if (value <= limits.pass) return "pass";
  if (value <= limits.warn) return "warn";
  return "over-budget";
}

function worstStatus(...statuses: AvatarStudioBudgetStatus[]): AvatarStudioBudgetStatus {
  if (statuses.includes("over-budget")) return "over-budget";
  if (statuses.includes("warn")) return "warn";
  return "pass";
}

export interface AvatarBudgetMetricsInput {
  triangles: number;
  bones: number;
  textureMemoryMb: number;
  springChains: number;
  morphCount?: number;
  materialCount?: number;
}

/**
 * Computes deterministic VRAM & Triangle Tier Diagnostics (`8gb`/`12gb`/`16gb`/`24gb`/`32gb`)
 * with pass/warn/over-budget status for triangles, bones, texture memory, and spring chains.
 */
export function computeAvatarBudgetDiagnostics(
  input: AvatarBudgetMetricsInput,
): AvatarStudioBudgetDiagnostics {
  const triangles = Math.max(0, Math.round(Number.isFinite(input.triangles) ? input.triangles : 0));
  const bones = Math.max(0, Math.round(Number.isFinite(input.bones) ? input.bones : 0));
  const textureMemoryMb = Math.max(
    0,
    Math.round((Number.isFinite(input.textureMemoryMb) ? input.textureMemoryMb : 0) * 100) / 100,
  );
  const springChains = Math.max(
    0,
    Math.round(Number.isFinite(input.springChains) ? input.springChains : 0),
  );
  const morphCount = Math.max(0, Math.round(input.morphCount ?? 0));
  const materialCount = Math.max(0, Math.round(input.materialCount ?? 0));

  // Realistic GPU buffer estimation:
  // - Geometry + morph delta buffers (~0.24 KB/tri base + morph overhead)
  // - Skinning matrices & spring state (~0.05 MB/bone + ~0.2 MB/spring chain)
  // - Base runtime/render-target overhead (48 MB for 3D, 8 MB for ultra-light 2D)
  const geometryMb = (triangles * (240 + Math.min(morphCount, 128) * 12)) / (1024 * 1024);
  const skeletonMb = bones * 0.05 + springChains * 0.2;
  const runtimeOverheadMb = triangles <= 128 && springChains === 0 ? 8 : 48;
  const estimatedVramMb = Math.round((runtimeOverheadMb + geometryMb + skeletonMb + textureMemoryMb) * 10) / 10;

  const tiers = {} as Record<AvatarStudioVramTier, AvatarStudioVramTierResult>;
  let recommendedMinTier: AvatarStudioVramTier | "over-32gb" = "over-32gb";

  for (const tier of AVATAR_STUDIO_VRAM_TIERS) {
    const limits = VRAM_TIER_THRESHOLDS[tier];
    const triangleStatus = classifyMetric(triangles, limits.triangles);
    const boneStatus = classifyMetric(bones, limits.bones);
    const textureStatus = classifyMetric(textureMemoryMb, limits.textureMb);
    const springChainStatus = classifyMetric(springChains, limits.springChains);
    const vramStatus = classifyMetric(estimatedVramMb, limits.estimatedVramMb);
    const status = worstStatus(triangleStatus, boneStatus, textureStatus, springChainStatus, vramStatus);

    const notes: string[] = [];
    if (triangleStatus !== "pass") {
      notes.push(`Triangles (${triangles.toLocaleString()}) ${triangleStatus} for ${tier.toUpperCase()} (target <= ${limits.triangles.pass.toLocaleString()}).`);
    }
    if (boneStatus !== "pass") {
      notes.push(`Bones (${bones}) ${boneStatus} for ${tier.toUpperCase()} (target <= ${limits.bones.pass}).`);
    }
    if (textureStatus !== "pass") {
      notes.push(`Texture memory (${textureMemoryMb.toFixed(1)} MB) ${textureStatus} for ${tier.toUpperCase()} (target <= ${limits.textureMb.pass} MB).`);
    }
    if (springChainStatus !== "pass") {
      notes.push(`Spring chains (${springChains}) ${springChainStatus} for ${tier.toUpperCase()} (target <= ${limits.springChains.pass}).`);
    }
    if (notes.length === 0) {
      notes.push(`Within ${tier.toUpperCase()} avatar VRAM & geometry budget.`);
    }

    tiers[tier] = {
      tier,
      vramGb: limits.vramGb,
      status,
      triangleStatus,
      boneStatus,
      textureStatus,
      springChainStatus,
      estimatedVramMb,
      vramBudgetMb: limits.vramBudgetMb,
      notes,
    };

    if (recommendedMinTier === "over-32gb" && status === "pass") {
      recommendedMinTier = tier;
    }
  }

  if (recommendedMinTier === "over-32gb") {
    for (const tier of AVATAR_STUDIO_VRAM_TIERS) {
      if (tiers[tier].status !== "over-budget") {
        recommendedMinTier = tier;
        break;
      }
    }
  }

  return {
    triangles,
    bones,
    textureMemoryMb,
    springChains,
    morphCount,
    materialCount,
    estimatedVramMb,
    recommendedMinTier,
    tiers,
  };
}

function countHeuristicSpringBones(boneNames: readonly string[]): number {
  let count = 0;
  for (const name of boneNames) {
    const lower = name.toLowerCase();
    if (SPRING_BONE_KEYWORDS.some((kw) => lower.includes(kw))) {
      count += 1;
    }
  }
  return count;
}

export interface AvatarStudioDescriptorInput {
  format: AvatarStudioSourceFormat;
  name?: string;
  specDetail?: string;
  boneNames?: readonly string[];
  /** Optional explicit VRM humanoid map (`canonicalBone -> sourceNodeName`). */
  explicitHumanoidBones?: Readonly<Record<string, string>>;
  morphNames?: readonly string[];
  materialNames?: readonly string[];
  meshNames?: readonly string[];
  triangleCount?: number;
  textureMemoryMb?: number;
  springChainCount?: number;
  rig2dManifest?: unknown;
  rig2dSource?: Rig2dManifestSource;
  overrides?: AvatarStudioMappingOverrides;
}

/**
 * Applies creator manual bone/morph/ARKit-52/viseme/expression overrides deterministically
 * and recomputes coverage statistics.
 */
export function applyAvatarStudioMappingOverrides(
  base: AvatarStudioAutoMapResult,
  overrides?: AvatarStudioMappingOverrides,
): AvatarStudioAutoMapResult {
  if (!overrides) return base;

  const bones: Record<string, AvatarStudioMappingMatch> = { ...base.bones };
  if (overrides.bones) {
    for (const [key, val] of Object.entries(overrides.bones)) {
      if (val === null || val === "") {
        Reflect.deleteProperty(bones, key);
      } else {
        bones[key] = { sourceName: val.trim(), confidence: "manual" };
      }
    }
  }

  const arkit52: Record<string, AvatarStudioMappingMatch> = { ...base.arkit52 };
  if (overrides.arkit52) {
    for (const [key, val] of Object.entries(overrides.arkit52)) {
      if (!(ARKIT_52_BLENDSHAPES as readonly string[]).includes(key)) continue;
      if (val === null || val === "") {
        Reflect.deleteProperty(arkit52, key);
      } else {
        arkit52[key] = { sourceName: val.trim(), confidence: "manual" };
      }
    }
  }

  const visemes: Partial<Record<AvatarStudioViseme, AvatarStudioMappingMatch>> = { ...base.visemes };
  if (overrides.visemes) {
    for (const key of AVATAR_STUDIO_VISEMES) {
      if (!(key in overrides.visemes)) continue;
      const val = overrides.visemes[key];
      if (!val) {
        Reflect.deleteProperty(visemes, key);
      } else {
        visemes[key] = { sourceName: val.trim(), confidence: "manual" };
      }
    }
  }

  const expressions: Partial<Record<AvatarStudioExpression, AvatarStudioMappingMatch>> = {
    ...base.expressions,
  };
  if (overrides.expressions) {
    for (const key of AVATAR_STUDIO_EXPRESSIONS) {
      if (!(key in overrides.expressions)) continue;
      const val = overrides.expressions[key];
      if (!val) {
        Reflect.deleteProperty(expressions, key);
      } else {
        expressions[key] = { sourceName: val.trim(), confidence: "manual" };
      }
    }
  }

  const mappedBoneSources = new Set(Object.values(bones).map((m) => m.sourceName));
  const mappedMorphSources = new Set([
    ...Object.values(arkit52).map((m) => m.sourceName),
    ...Object.values(visemes)
      .filter((m): m is AvatarStudioMappingMatch => Boolean(m))
      .map((m) => m.sourceName),
    ...Object.values(expressions)
      .filter((m): m is AvatarStudioMappingMatch => Boolean(m))
      .map((m) => m.sourceName),
  ]);

  const arkitCoverageCount = Object.keys(arkit52).length;
  const arkitCoveragePct = Math.round((arkitCoverageCount / ARKIT_52_BLENDSHAPES.length) * 100);
  const visemeCoverageCount = AVATAR_STUDIO_VISEMES.filter((v) => Boolean(visemes[v])).length;
  const expressionCoverageCount = AVATAR_STUDIO_EXPRESSIONS.filter((e) => Boolean(expressions[e])).length;

  return {
    ...base,
    bones,
    arkit52,
    visemes,
    expressions,
    unmappedSourceBones: base.sourceBones.filter((b) => !mappedBoneSources.has(b)),
    unmappedSourceMorphs: base.sourceMorphs.filter((m) => !mappedMorphSources.has(m)),
    arkitCoverageCount,
    arkitCoveragePct,
    visemeCoverageCount,
    expressionCoverageCount,
  };
}

function map2dRigManifest(
  rawManifest: unknown,
  source: Rig2dManifestSource,
  overrides?: AvatarStudioMappingOverrides,
): AvatarStudioAutoMapResult {
  const checked = validateRig2dManifest(rawManifest, { source });
  if (!checked.ok) {
    return {
      ok: false,
      format: "rig2d",
      mode: "2d",
      name: "Invalid 2D Rig",
      specDetail: `rig2d validation failed (${source})`,
      bones: {},
      arkit52: {},
      visemes: {},
      expressions: {},
      outfitTargets: [],
      sourceBones: [],
      sourceMorphs: [],
      unmappedSourceBones: [],
      unmappedSourceMorphs: [],
      arkitCoverageCount: 0,
      arkitCoveragePct: 0,
      visemeCoverageCount: 0,
      expressionCoverageCount: 0,
      budget: computeAvatarBudgetDiagnostics({
        triangles: 0,
        bones: 0,
        textureMemoryMb: 0,
        springChains: 0,
      }),
      warnings: [],
      errors: [...checked.errors],
    };
  }

  const rig: Rig2dManifest = checked.value;
  const bones: Record<string, AvatarStudioMappingMatch> = {};
  for (const layer of rig.layers) {
    if (layer.role === "base" && !bones["root"]) {
      bones["root"] = { sourceName: layer.id, confidence: "exact" };
    } else if (layer.role === "body" && !bones["hips"]) {
      bones["hips"] = { sourceName: layer.id, confidence: "exact" };
    } else if (layer.role === "eyes") {
      bones["leftEye"] = { sourceName: layer.id, confidence: "exact" };
      bones["rightEye"] = { sourceName: layer.id, confidence: "exact" };
    } else if (layer.role === "mouth") {
      bones["jaw"] = { sourceName: layer.id, confidence: "exact" };
    } else if (layer.role === "brows" || layer.role === "hair") {
      if (!bones["head"]) bones["head"] = { sourceName: layer.id, confidence: "alias" };
    }
  }
  if (!bones["head"] && rig.layers[0]) {
    bones["head"] = { sourceName: rig.layers[0].id, confidence: "heuristic" };
  }

  const visemes: Partial<Record<AvatarStudioViseme, AvatarStudioMappingMatch>> = {
    aa: { sourceName: rig.mouthVisemes.aa, confidence: "exact" },
    ih: { sourceName: rig.mouthVisemes.ih, confidence: "exact" },
    ou: { sourceName: rig.mouthVisemes.ou, confidence: "exact" },
    ee: { sourceName: rig.mouthVisemes.ee, confidence: "exact" },
    oh: { sourceName: rig.mouthVisemes.oh, confidence: "exact" },
  };

  const expressions: Partial<Record<AvatarStudioExpression, AvatarStudioMappingMatch>> = {};
  for (const expr of AVATAR_STUDIO_EXPRESSIONS) {
    const asset = rig.expressions[expr];
    if (asset) {
      expressions[expr] = { sourceName: asset, confidence: "exact" };
    }
  }

  // Map canonical 2D rig slots onto corresponding ARKit-52 channels so Studio preview & VMC stay unified.
  const arkit52: Record<string, AvatarStudioMappingMatch> = {
    eyeBlinkLeft: { sourceName: rig.blinkFrames.closed, confidence: "exact" },
    eyeBlinkRight: { sourceName: rig.blinkFrames.closed, confidence: "exact" },
    jawOpen: { sourceName: rig.mouthVisemes.aa, confidence: "alias" },
    mouthClose: { sourceName: rig.mouthVisemes.closed, confidence: "exact" },
    mouthStretchLeft: { sourceName: rig.mouthVisemes.ih, confidence: "alias" },
    mouthStretchRight: { sourceName: rig.mouthVisemes.ih, confidence: "alias" },
    mouthPucker: { sourceName: rig.mouthVisemes.ou, confidence: "alias" },
    mouthFunnel: { sourceName: rig.mouthVisemes.oh, confidence: "alias" },
    mouthLowerDownLeft: { sourceName: rig.mouthVisemes.ee, confidence: "alias" },
    mouthLowerDownRight: { sourceName: rig.mouthVisemes.ee, confidence: "alias" },
  };
  if (rig.expressions.happy) {
    arkit52["mouthSmileLeft"] = { sourceName: rig.expressions.happy, confidence: "alias" };
    arkit52["mouthSmileRight"] = { sourceName: rig.expressions.happy, confidence: "alias" };
  }
  if (rig.expressions.surprised) {
    arkit52["eyeWideLeft"] = { sourceName: rig.expressions.surprised, confidence: "alias" };
    arkit52["eyeWideRight"] = { sourceName: rig.expressions.surprised, confidence: "alias" };
    arkit52["browOuterUpLeft"] = { sourceName: rig.expressions.surprised, confidence: "alias" };
    arkit52["browOuterUpRight"] = { sourceName: rig.expressions.surprised, confidence: "alias" };
  }
  if (rig.expressions.thinking || rig.expressions.alert) {
    const asset = rig.expressions.thinking ?? rig.expressions.alert;
    if (asset) arkit52["browInnerUp"] = { sourceName: asset, confidence: "alias" };
  }
  if (rig.expressions.focused) {
    arkit52["browDownLeft"] = { sourceName: rig.expressions.focused, confidence: "alias" };
    arkit52["browDownRight"] = { sourceName: rig.expressions.focused, confidence: "alias" };
  }
  if (rig.expressions.sleepy) {
    arkit52["eyeSquintLeft"] = { sourceName: rig.expressions.sleepy, confidence: "alias" };
    arkit52["eyeSquintRight"] = { sourceName: rig.expressions.sleepy, confidence: "alias" };
  }

  const uniqueAssets = new Set<string>([
    ...rig.layers.map((l) => l.asset),
    ...Object.values(rig.mouthVisemes),
    ...Object.values(rig.expressions).filter((v): v is string => typeof v === "string"),
    rig.blinkFrames.open,
    rig.blinkFrames.closed,
    ...(rig.blinkFrames.half ? [rig.blinkFrames.half] : []),
  ]);

  // Each RGBA sprite texture occupies canvas.width * canvas.height * 4 bytes in GPU texture memory.
  const textureMemoryMb =
    (rig.canvas.width * rig.canvas.height * 4 * uniqueAssets.size) / (1024 * 1024);

  const sourceBones = rig.layers.map((l) => l.id);
  const sourceMorphs = [...uniqueAssets];
  const outfitTargets = rig.layers.map((l) => l.id);

  const budget = computeAvatarBudgetDiagnostics({
    triangles: rig.layers.length * 2,
    bones: rig.layers.length,
    textureMemoryMb,
    springChains: 0,
    morphCount: sourceMorphs.length,
    materialCount: rig.layers.length,
  });

  const baseResult: AvatarStudioAutoMapResult = {
    ok: true,
    format: "rig2d",
    mode: "2d",
    name: rig.name,
    specDetail: `MIT 2D Rig v${rig.schemaVersion} (${rig.canvas.width}x${rig.canvas.height}, ${rig.layers.length} layers, ${uniqueAssets.size} sprite assets)`,
    bones,
    arkit52,
    visemes,
    expressions,
    outfitTargets,
    sourceBones,
    sourceMorphs,
    unmappedSourceBones: [],
    unmappedSourceMorphs: [],
    arkitCoverageCount: Object.keys(arkit52).length,
    arkitCoveragePct: Math.round((Object.keys(arkit52).length / ARKIT_52_BLENDSHAPES.length) * 100),
    visemeCoverageCount: AVATAR_STUDIO_VISEMES.filter((v) => Boolean(visemes[v])).length,
    expressionCoverageCount: AVATAR_STUDIO_EXPRESSIONS.filter((e) => Boolean(expressions[e])).length,
    budget,
    rig2dManifest: rig,
    warnings: [],
    errors: [],
  };

  return applyAvatarStudioMappingOverrides(baseResult, overrides);
}

/**
 * Pure deterministic auto-mapper from structured avatar metadata (`vrm`, `pmx`, `glb`, `rig2d`).
 */
export function autoMapAvatarDescriptor(
  input: AvatarStudioDescriptorInput,
): AvatarStudioAutoMapResult {
  if (input.format === "rig2d") {
    return map2dRigManifest(
      input.rig2dManifest,
      input.rig2dSource ?? "third-party-anpack",
      input.overrides,
    );
  }

  const boneNames = [...new Set((input.boneNames ?? []).map((b) => b.trim()).filter(Boolean))];
  const morphNames = [...new Set((input.morphNames ?? []).map((m) => m.trim()).filter(Boolean))];
  const outfitTargets = [
    ...new Set(
      [...(input.meshNames ?? []), ...(input.materialNames ?? [])]
        .map((n) => n.trim())
        .filter(Boolean),
    ),
  ];

  const indexedBones = indexCandidates(boneNames);
  const indexedMorphs = indexCandidates(morphNames);

  const bones: Record<string, AvatarStudioMappingMatch> = {};
  if (input.explicitHumanoidBones) {
    for (const [canonical, sourceNode] of Object.entries(input.explicitHumanoidBones)) {
      if (sourceNode.trim()) {
        bones[canonical] = { sourceName: sourceNode.trim(), confidence: "exact" };
      }
    }
  }
  for (const canonical of CANONICAL_HUMANOID_BONES) {
    if (bones[canonical]) continue;
    const matched = findBestCandidate(canonical, BONE_ALIAS_TABLE[canonical], indexedBones);
    if (matched) bones[canonical] = matched;
  }

  const arkit52: Record<string, AvatarStudioMappingMatch> = {};
  for (const shape of ARKIT_52_BLENDSHAPES) {
    const matched = findBestCandidate(shape, ARKIT_52_ALIAS_TABLE[shape], indexedMorphs);
    if (matched) arkit52[shape] = matched;
  }

  const visemes: Partial<Record<AvatarStudioViseme, AvatarStudioMappingMatch>> = {};
  for (const vis of AVATAR_STUDIO_VISEMES) {
    const matched = findBestCandidate(vis, VISEME_ALIAS_TABLE[vis], indexedMorphs);
    if (matched) visemes[vis] = matched;
  }

  const expressions: Partial<Record<AvatarStudioExpression, AvatarStudioMappingMatch>> = {};
  for (const expr of AVATAR_STUDIO_EXPRESSIONS) {
    const matched = findBestCandidate(expr, EXPRESSION_ALIAS_TABLE[expr], indexedMorphs);
    if (matched) expressions[expr] = matched;
  }

  const springChains =
    input.springChainCount !== undefined
      ? Math.max(0, Math.round(input.springChainCount))
      : countHeuristicSpringBones(boneNames);

  const budget = computeAvatarBudgetDiagnostics({
    triangles: input.triangleCount ?? 0,
    bones: boneNames.length || Object.keys(bones).length,
    textureMemoryMb: input.textureMemoryMb ?? 0,
    springChains,
    morphCount: morphNames.length,
    materialCount: input.materialNames?.length ?? 0,
  });

  const warnings: string[] = [];
  if (!bones["head"]) warnings.push('Missing "head" bone mapping — gaze tracking & nods disabled until mapped.');
  if (!bones["hips"]) warnings.push('Missing "hips" bone mapping — breathing & posture sway reduced.');
  if (AVATAR_STUDIO_VISEMES.filter((v) => Boolean(visemes[v])).length < 5) {
    warnings.push("Incomplete 5-vowel viseme coverage (aa/ih/ou/ee/oh); map remaining vowels for crisp lip-sync.");
  }
  if (!arkit52["eyeBlinkLeft"] || !arkit52["eyeBlinkRight"]) {
    warnings.push("Missing eyeBlinkLeft/eyeBlinkRight ARKit-52 mapping; automatic blinking may not animate.");
  }

  const baseResult: AvatarStudioAutoMapResult = {
    ok: true,
    format: input.format,
    mode: "3d",
    name: input.name?.trim() || `${input.format.toUpperCase()} Avatar`,
    specDetail:
      input.specDetail ||
      `${input.format.toUpperCase()} (${boneNames.length} bones, ${morphNames.length} morphs, ${budget.triangles.toLocaleString()} tris)`,
    bones,
    arkit52,
    visemes,
    expressions,
    outfitTargets,
    sourceBones: boneNames,
    sourceMorphs: morphNames,
    unmappedSourceBones: [],
    unmappedSourceMorphs: [],
    arkitCoverageCount: 0,
    arkitCoveragePct: 0,
    visemeCoverageCount: 0,
    expressionCoverageCount: 0,
    budget,
    warnings,
    errors: [],
  };

  return applyAvatarStudioMappingOverrides(baseResult, input.overrides ?? {});
}

// ---------- Binary Container Extraction (.vrm, .glb, .pmx, rig.json) ----------

function extractGlbJsonAndBin(
  bytes: Uint8Array,
): { json: Record<string, unknown>; bin: Uint8Array } | null {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return null;
  const declaredLen = view.getUint32(8, true);
  if (declaredLen < 20 || declaredLen > bytes.byteLength) return null;
  let offset = 12;
  let json: Record<string, unknown> | null = null;
  let bin: Uint8Array = new Uint8Array(0);
  while (offset + 8 <= declaredLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (chunkLen > declaredLen - offset) return null;
    const slice = bytes.subarray(offset, offset + chunkLen);
    if (chunkType === 0x4e4f534a && json === null) {
      try {
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(slice)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    } else if (chunkType === 0x004e4942 && bin.byteLength === 0) {
      bin = slice;
    }
    offset += chunkLen;
  }
  return json ? { json, bin } : null;
}

function estimateGlbGeometryAndTextures(
  json: Record<string, unknown>,
  bin: Uint8Array,
): {
  triangles: number;
  textureMemoryMb: number;
  meshNames: string[];
  materialNames: string[];
  morphNames: string[];
} {
  const accessors = Array.isArray(json["accessors"]) ? json["accessors"] : [];
  const meshes = Array.isArray(json["meshes"]) ? json["meshes"] : [];
  const materials = Array.isArray(json["materials"]) ? json["materials"] : [];
  const images = Array.isArray(json["images"]) ? json["images"] : [];
  const bufferViews = Array.isArray(json["bufferViews"]) ? json["bufferViews"] : [];

  let triangles = 0;
  const meshNames: string[] = [];
  const morphSet = new Set<string>();

  for (let i = 0; i < meshes.length; i += 1) {
    const m = meshes[i];
    if (!m || typeof m !== "object") continue;
    const mRec = m as Record<string, unknown>;
    const meshName =
      typeof mRec["name"] === "string" && mRec["name"].trim()
        ? mRec["name"].trim()
        : `Mesh_${i}`;
    meshNames.push(meshName);

    const extras = mRec["extras"] as Record<string, unknown> | undefined;
    if (Array.isArray(extras?.["targetNames"])) {
      for (const n of extras["targetNames"]) {
        if (typeof n === "string" && n.trim()) morphSet.add(n.trim());
      }
    }

    const prims = Array.isArray(mRec["primitives"]) ? mRec["primitives"] : [];
    for (const p of prims) {
      if (!p || typeof p !== "object") continue;
      const pRec = p as Record<string, unknown>;
      const pExtras = pRec["extras"] as Record<string, unknown> | undefined;
      if (Array.isArray(pExtras?.["targetNames"])) {
        for (const n of pExtras["targetNames"]) {
          if (typeof n === "string" && n.trim()) morphSet.add(n.trim());
        }
      }
      const mode = typeof pRec["mode"] === "number" ? pRec["mode"] : 4;
      const idxAccIdx = typeof pRec["indices"] === "number" ? pRec["indices"] : null;
      const attrs = pRec["attributes"] as Record<string, unknown> | undefined;
      const posAccIdx = typeof attrs?.["POSITION"] === "number" ? attrs["POSITION"] : null;
      let vertOrIdxCount = 0;
      if (idxAccIdx !== null && accessors[idxAccIdx] && typeof accessors[idxAccIdx] === "object") {
        const c = (accessors[idxAccIdx] as Record<string, unknown>)["count"];
        if (typeof c === "number" && Number.isFinite(c)) vertOrIdxCount = c;
      } else if (posAccIdx !== null && accessors[posAccIdx] && typeof accessors[posAccIdx] === "object") {
        const c = (accessors[posAccIdx] as Record<string, unknown>)["count"];
        if (typeof c === "number" && Number.isFinite(c)) vertOrIdxCount = c;
      }
      if (mode === 4) {
        triangles += Math.floor(vertOrIdxCount / 3);
      } else if (mode === 5 || mode === 6) {
        triangles += Math.max(0, vertOrIdxCount - 2);
      }
    }
  }

  const materialNames: string[] = [];
  for (let i = 0; i < materials.length; i += 1) {
    const mat = materials[i];
    if (!mat || typeof mat !== "object") continue;
    const matName = (mat as Record<string, unknown>)["name"];
    materialNames.push(
      typeof matName === "string" && matName.trim() ? matName.trim() : `Material_${i}`,
    );
  }

  let textureBytes = 0;
  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    const imgRec = img as Record<string, unknown>;
    const bvIdx = typeof imgRec["bufferView"] === "number" ? imgRec["bufferView"] : null;
    if (bvIdx !== null && bufferViews[bvIdx] && typeof bufferViews[bvIdx] === "object") {
      const bv = bufferViews[bvIdx] as Record<string, unknown>;
      const start = typeof bv["byteOffset"] === "number" ? bv["byteOffset"] : 0;
      const len = typeof bv["byteLength"] === "number" ? bv["byteLength"] : 0;
      if (start >= 0 && len > 0 && start + len <= bin.byteLength) {
        const slice = bin.subarray(start, start + len);
        const mime = typeof imgRec["mimeType"] === "string" ? imgRec["mimeType"] : "image/png";
        const inspected = inspectEmbeddedImage(slice, mime);
        if (inspected.ok && inspected.width > 0 && inspected.height > 0) {
          // RGBA8 + 33% mipmap chain
          textureBytes += inspected.width * inspected.height * 4 * 1.333;
        } else {
          // Fallback conservative estimate: compressed bytes * 6
          textureBytes += len * 6;
        }
      }
    }
  }

  return {
    triangles,
    textureMemoryMb: textureBytes / (1024 * 1024),
    meshNames,
    materialNames,
    morphNames: [...morphSet],
  };
}

function autoMapPmxBinary(
  bytes: Uint8Array,
  filename?: string,
  overrides?: AvatarStudioMappingOverrides,
): AvatarStudioAutoMapResult {
  if (bytes.byteLength < 16) {
    return autoMapAvatarDescriptor({
      format: "pmx",
      name: filename ?? "PMX Avatar",
      specDetail: "Truncated PMX",
      overrides,
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
  );
  if (magic !== "PMX ") {
    return {
      ...autoMapAvatarDescriptor({
        format: "pmx",
        name: filename ?? "Invalid PMX",
        specDetail: "Invalid PMX magic header",
        overrides,
      }),
      ok: false,
      errors: ["Invalid PMX magic header (expected 'PMX ')."],
    };
  }

  const version = view.getFloat32(4, true);
  let offset = 8;
  const globalsCount = view.getUint8(offset);
  offset += 1;
  if (globalsCount < 8 || offset + globalsCount > bytes.byteLength) {
    return {
      ...autoMapAvatarDescriptor({
        format: "pmx",
        name: filename ?? "PMX Avatar",
        specDetail: `PMX ${version.toFixed(1)}`,
        overrides,
      }),
      ok: false,
      errors: ["PMX globals header is truncated."],
    };
  }

  const encodingFlag = view.getUint8(offset);
  const addVec4Count = view.getUint8(offset + 1);
  const vertexIdxSize = view.getUint8(offset + 2);
  const textureIdxSize = view.getUint8(offset + 3);
  const materialIdxSize = view.getUint8(offset + 4);
  const boneIdxSize = view.getUint8(offset + 5);
  const morphIdxSize = view.getUint8(offset + 6);
  const rigidIdxSize = view.getUint8(offset + 7);
  offset += globalsCount;

  const decoder = new TextDecoder(encodingFlag === 0 ? "utf-16le" : "utf-8");
  const ensure = (n: number): boolean => n >= 0 && offset + n <= bytes.byteLength;
  const readInt32 = (): number | null => {
    if (!ensure(4)) return null;
    const v = view.getInt32(offset, true);
    offset += 4;
    return v;
  };
  const readUint8 = (): number | null => {
    if (!ensure(1)) return null;
    const v = view.getUint8(offset);
    offset += 1;
    return v;
  };
  const readUint16 = (): number | null => {
    if (!ensure(2)) return null;
    const v = view.getUint16(offset, true);
    offset += 2;
    return v;
  };
  const readText = (): string | null => {
    const len = readInt32();
    if (len === null || len < 0 || !ensure(len)) return null;
    const str = decoder.decode(bytes.subarray(offset, offset + len));
    offset += len;
    return str;
  };
  const skip = (n: number): boolean => {
    if (!ensure(n)) return false;
    offset += n;
    return true;
  };

  const localName = readText() ?? "";
  const universalName = readText() ?? "";
  readText();
  readText();
  const modelName = (localName || universalName).trim() || filename || "PMX Avatar";

  let triangleCount = 0;
  let textureCount = 0;
  const materialNames: string[] = [];
  const boneNames: string[] = [];
  const morphNames: string[] = [];
  let rigidBodyCount = 0;

  try {
    const vertexCount = readInt32();
    if (vertexCount === null || vertexCount < 0) throw new Error("eof");
    for (let i = 0; i < vertexCount; i += 1) {
      if (!skip(32 + 16 * addVec4Count)) throw new Error("eof");
      const weightType = readUint8();
      if (weightType === null) throw new Error("eof");
      if (weightType === 0) {
        if (!skip(boneIdxSize)) throw new Error("eof");
      } else if (weightType === 1) {
        if (!skip(boneIdxSize * 2 + 4)) throw new Error("eof");
      } else if (weightType === 2 || weightType === 4) {
        if (!skip(boneIdxSize * 4 + 16)) throw new Error("eof");
      } else if (weightType === 3) {
        if (!skip(boneIdxSize * 2 + 4 + 36)) throw new Error("eof");
      } else {
        throw new Error("unknown-weight");
      }
      if (!skip(4)) throw new Error("eof");
    }

    const surfaceCount = readInt32();
    if (surfaceCount === null || surfaceCount < 0) throw new Error("eof");
    triangleCount = Math.floor(surfaceCount / 3);
    if (!skip(surfaceCount * vertexIdxSize)) throw new Error("eof");

    const texCount = readInt32();
    if (texCount === null || texCount < 0) throw new Error("eof");
    textureCount = texCount;
    for (let i = 0; i < texCount; i += 1) {
      if (readText() === null) throw new Error("eof");
    }

    const matCount = readInt32();
    if (matCount === null || matCount < 0) throw new Error("eof");
    for (let i = 0; i < matCount; i += 1) {
      const mLocal = readText();
      const mUniv = readText();
      if (mLocal === null || mUniv === null) throw new Error("eof");
      const label = (mLocal || mUniv || `Material_${i}`).trim();
      materialNames.push(label);
      if (!skip(65 + textureIdxSize * 2 + 1)) throw new Error("eof");
      const toonFlag = readUint8();
      if (toonFlag === null) throw new Error("eof");
      if (!skip(toonFlag === 0 ? textureIdxSize : 1)) throw new Error("eof");
      if (readText() === null) throw new Error("eof");
      if (!skip(4)) throw new Error("eof");
    }

    const boneCount = readInt32();
    if (boneCount === null || boneCount < 0) throw new Error("eof");
    for (let i = 0; i < boneCount; i += 1) {
      const bLocal = readText();
      const bUniv = readText();
      if (bLocal === null || bUniv === null) throw new Error("eof");
      if (bLocal.trim()) boneNames.push(bLocal.trim());
      if (bUniv.trim() && bUniv.trim() !== bLocal.trim()) boneNames.push(bUniv.trim());
      if (!skip(12 + boneIdxSize + 4)) throw new Error("eof");
      const flags = readUint16();
      if (flags === null) throw new Error("eof");
      if ((flags & 0x0001) !== 0) {
        if (!skip(boneIdxSize)) throw new Error("eof");
      } else {
        if (!skip(12)) throw new Error("eof");
      }
      if ((flags & 0x0100) !== 0 || (flags & 0x0200) !== 0) {
        if (!skip(boneIdxSize + 4)) throw new Error("eof");
      }
      if ((flags & 0x0400) !== 0 && !skip(12)) throw new Error("eof");
      if ((flags & 0x0800) !== 0 && !skip(24)) throw new Error("eof");
      if ((flags & 0x2000) !== 0 && !skip(4)) throw new Error("eof");
      if ((flags & 0x0020) !== 0) {
        if (!skip(boneIdxSize + 8)) throw new Error("eof");
        const ikLinks = readInt32();
        if (ikLinks === null || ikLinks < 0) throw new Error("eof");
        for (let k = 0; k < ikLinks; k += 1) {
          if (!skip(boneIdxSize)) throw new Error("eof");
          const hasLimit = readUint8();
          if (hasLimit === null) throw new Error("eof");
          if (hasLimit === 1 && !skip(24)) throw new Error("eof");
        }
      }
    }

    const morphCount = readInt32();
    if (morphCount === null || morphCount < 0) throw new Error("eof");
    for (let i = 0; i < morphCount; i += 1) {
      const mLocal = readText();
      const mUniv = readText();
      if (mLocal === null || mUniv === null) throw new Error("eof");
      if (mLocal.trim()) morphNames.push(mLocal.trim());
      if (mUniv.trim() && mUniv.trim() !== mLocal.trim()) morphNames.push(mUniv.trim());
      if (!skip(1)) throw new Error("eof");
      const morphType = readUint8();
      const elemCount = readInt32();
      if (morphType === null || elemCount === null || elemCount < 0) throw new Error("eof");
      let elemBytes = 0;
      if (morphType === 0) elemBytes = morphIdxSize + 4;
      else if (morphType === 1) elemBytes = vertexIdxSize + 12;
      else if (morphType === 2) elemBytes = boneIdxSize + 28;
      else if (morphType >= 3 && morphType <= 7) elemBytes = vertexIdxSize + 16;
      else if (morphType === 8) elemBytes = materialIdxSize + 113;
      else if (morphType === 9) elemBytes = morphIdxSize + 4;
      else if (morphType === 10) elemBytes = rigidIdxSize + 25;
      else throw new Error("unknown-morph");
      if (!skip(elemCount * elemBytes)) throw new Error("eof");
    }

    const frameCount = readInt32();
    if (frameCount !== null && frameCount >= 0) {
      for (let i = 0; i < frameCount; i += 1) {
        if (readText() === null || readText() === null) throw new Error("eof");
        if (!skip(1)) throw new Error("eof");
        const count = readInt32();
        if (count === null || count < 0) throw new Error("eof");
        for (let j = 0; j < count; j += 1) {
          const target = readUint8();
          if (target === null) throw new Error("eof");
          if (!skip(target === 0 ? boneIdxSize : morphIdxSize)) throw new Error("eof");
        }
      }
      const rbCount = readInt32();
      if (rbCount !== null && rbCount > 0) rigidBodyCount = rbCount;
    }
  } catch {
    // Keep partial extracted header/bone/morph metadata gracefully.
  }

  // External MMD textures average ~5.33 MB per 1024x1024 RGBA8+mips texture.
  const estimatedTextureMemoryMb = textureCount * 5.33;

  return autoMapAvatarDescriptor({
    format: "pmx",
    name: modelName,
    specDetail: `PMX ${version.toFixed(1)} (${boneNames.length} bones, ${morphNames.length} morphs, ${triangleCount.toLocaleString()} tris, ${rigidBodyCount} physics bodies)`,
    boneNames,
    morphNames,
    materialNames,
    triangleCount,
    textureMemoryMb: estimatedTextureMemoryMb,
    springChainCount: rigidBodyCount,
    overrides,
  });
}

/**
 * Pure binary/JSON auto-mapper accepting raw `.vrm`, `.pmx`, `.glb`, or 2D `rig.json` bytes.
 */
export function autoMapAvatarFromBytes(
  bytes: Uint8Array,
  options: {
    filename?: string;
    rig2dSource?: Rig2dManifestSource;
    overrides?: AvatarStudioMappingOverrides;
  } = {},
): AvatarStudioAutoMapResult {
  const filename = options.filename ?? "";
  const lower = filename.toLowerCase();

  // 1. GLB / VRM binary magic "glTF"
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x67 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x46
  ) {
    const container = extractGlbJsonAndBin(bytes);
    if (!container) {
      return {
        ...autoMapAvatarDescriptor({
          format: lower.endsWith(".vrm") ? "vrm" : "glb",
          name: filename || "Invalid GLB",
          specDetail: "Malformed GLB/VRM binary container",
        }),
        ok: false,
        errors: ["Invalid or truncated GLB/VRM binary container."],
      };
    }

    const { json, bin } = container;
    const geo = estimateGlbGeometryAndTextures(json, bin);
    const ext = json["extensions"] as Record<string, unknown> | undefined;
    const isVrm = Boolean(ext?.["VRMC_vrm"] || ext?.["VRM"]);

    if (isVrm) {
      const parsed = parseVrmGlb(bytes);
      const explicitHumanoidBones: Record<string, string> = {};
      for (const [boneKey, nodeIdx] of Object.entries(parsed.humanoidBones)) {
        const nodeName = parsed.nodes[nodeIdx]?.name?.trim() || boneKey;
        explicitHumanoidBones[boneKey] = nodeName;
      }
      const boneNames = [
        ...new Set([
          ...Object.values(explicitHumanoidBones),
          ...parsed.nodes
            .map((n) => n.name)
            .filter((n): n is string => typeof n === "string" && n.trim().length > 0),
        ]),
      ];
      const morphNames = [...new Set([...Object.keys(parsed.expressions), ...geo.morphNames])];
      return autoMapAvatarDescriptor({
        format: "vrm",
        name: parsed.meta.name || filename || "VRM Avatar",
        specDetail: `VRM ${parsed.meta.specVersion} (${boneNames.length} bones, ${morphNames.length} morphs, ${geo.triangles.toLocaleString()} tris, ${parsed.springs.length} spring chains)`,
        boneNames,
        explicitHumanoidBones,
        morphNames,
        meshNames: geo.meshNames,
        materialNames: geo.materialNames,
        triangleCount: geo.triangles,
        textureMemoryMb: geo.textureMemoryMb,
        springChainCount: parsed.springs.length,
        overrides: options.overrides,
      });
    }

    const nodes = Array.isArray(json["nodes"]) ? json["nodes"] : [];
    const boneNames = nodes
      .map((n) => (n && typeof n === "object" ? (n as Record<string, unknown>)["name"] : null))
      .filter((n): n is string => typeof n === "string" && n.trim().length > 0);
    const scenes = Array.isArray(json["scenes"]) ? json["scenes"] : [];
    const firstScene = scenes[0] as Record<string, unknown> | undefined;
    const name =
      (typeof firstScene?.["name"] === "string" && firstScene["name"].trim()) ||
      filename ||
      "GLB Avatar";

    return autoMapAvatarDescriptor({
      format: "glb",
      name,
      specDetail: `glTF 2.0 Binary (.glb, ${boneNames.length} nodes, ${geo.morphNames.length} morphs, ${geo.triangles.toLocaleString()} tris)`,
      boneNames,
      morphNames: geo.morphNames,
      meshNames: geo.meshNames,
      materialNames: geo.materialNames,
      triangleCount: geo.triangles,
      textureMemoryMb: geo.textureMemoryMb,
      overrides: options.overrides,
    });
  }

  // 2. PMX binary magic "PMX "
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4d &&
    bytes[2] === 0x58 &&
    bytes[3] === 0x20
  ) {
    return autoMapPmxBinary(bytes, filename, options.overrides);
  }

  // 3. Open MIT 2D `rig.json`
  const headText = new TextDecoder("utf-8").decode(bytes.subarray(0, 64)).trimStart();
  if (headText.startsWith("{") || lower.endsWith(".json")) {
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as unknown;
      return map2dRigManifest(
        parsed,
        options.rig2dSource ?? "third-party-anpack",
        options.overrides,
      );
    } catch (err) {
      return {
        ...map2dRigManifest(null, options.rig2dSource ?? "third-party-anpack"),
        errors: [`Invalid JSON in rig.json: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }

  return {
    ok: false,
    format: "glb",
    mode: "3d",
    name: filename || "Unsupported Avatar",
    specDetail: "Unsupported avatar header",
    bones: {},
    arkit52: {},
    visemes: {},
    expressions: {},
    outfitTargets: [],
    sourceBones: [],
    sourceMorphs: [],
    unmappedSourceBones: [],
    unmappedSourceMorphs: [],
    arkitCoverageCount: 0,
    arkitCoveragePct: 0,
    visemeCoverageCount: 0,
    expressionCoverageCount: 0,
    budget: computeAvatarBudgetDiagnostics({
      triangles: 0,
      bones: 0,
      textureMemoryMb: 0,
      springChains: 0,
    }),
    warnings: [],
    errors: ["Unsupported avatar format. Expected .vrm, .pmx, .glb, or 2D rig.json."],
  };
}
