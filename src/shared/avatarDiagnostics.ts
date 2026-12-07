import {
  LayeredSpriteRigManifestSchema,
  type LayeredSpriteRigManifest,
} from "./avatar2d.ts";
import { VISEME_MORPH_CANDIDATES } from "./visemes.ts";
import { parseVrmGlb } from "./vrm.ts";

/**
 * Pure Import-Time Avatar Compatibility Analyzer (`A-8`, §4 MIT Open-Core).
 *
 * Inspects VRM 1.0/0.x, PMX 2.0/2.1, GLB/glTF 2.0, and Open 2D Layered-Sprite (`rig.json`)
 * avatars strictly in memory (zero `node:*`, zero DOM, zero network calls) and returns a
 * creator-actionable checklist covering:
 * - 5 vowel lip-sync morphs (`A`, `I`, `U`, `E`, `O`)
 * - Eye blink & wink morphs
 * - Expressive accents (`blush`, `halo`)
 * - Core mood expressions (`happy`, `sad`, `surprised`, `angry`, `neutral`/`relaxed`)
 * - Humanoid bones (`hips`, `upper`/`spine`, `neck`, `head`, `eyes`, `arms`, `fingers`)
 * - Secondary physics (`springBones`: VRM SpringBone chains, PMX rigidbodies/joints, or hair/cloth bones)
 */

export type AvatarDiagnosticFormat = "vrm" | "pmx" | "glb" | "sprite2d" | "unknown";

export interface DiagnosticCheckItem {
  id: string;
  category: "viseme" | "eye" | "accent" | "expression" | "bone" | "layer" | "physics";
  label: string;
  required: boolean;
  detected: boolean;
  matchedName: string | null;
  expectedAliases: readonly string[];
  suggestion: string;
}

export interface SpringBoneDiagnostics {
  detected: boolean;
  count: number;
  source: "vrm-spring-chains" | "pmx-physics" | "bone-heuristic" | "2d-parallax" | "none";
  detail: string;
}

export interface AvatarCompatibilityReport {
  format: AvatarDiagnosticFormat;
  name: string;
  specDetail: string;
  score: number;
  grade: "ready" | "partial" | "needs-work";
  morphCount: number;
  boneCount: number;
  materialCount: number;
  hasMtoon: boolean;
  morphChecklist: readonly DiagnosticCheckItem[];
  boneChecklist: readonly DiagnosticCheckItem[];
  springBones: SpringBoneDiagnostics;
  missingRequired: readonly string[];
  missingRecommended: readonly string[];
  missingAssetPaths: readonly string[];
  actionableChecklist: readonly string[];
  warnings: readonly string[];
}

export interface AvatarNamedFeatureInput {
  format: Exclude<AvatarDiagnosticFormat, "unknown">;
  name?: string;
  specDetail?: string;
  morphNames?: readonly string[];
  boneNames?: readonly string[];
  springBoneCount?: number;
  springBoneSource?: SpringBoneDiagnostics["source"];
  materialCount?: number;
  hasMtoon?: boolean;
  spriteManifest?: LayeredSpriteRigManifest;
  availableAssets?: ReadonlySet<string>;
}

export interface AvatarBytesInput {
  bytes: Uint8Array;
  filename?: string;
  availableAssets?: ReadonlySet<string>;
}

export type AvatarDiagnosticsInput = AvatarNamedFeatureInput | AvatarBytesInput;

interface AliasCheckSpec {
  id: string;
  category: DiagnosticCheckItem["category"];
  label: string;
  required: boolean;
  aliases: readonly string[];
  suggestion: string;
}

const MORPH_CHECKS: readonly AliasCheckSpec[] = [
  {
    id: "viseme-A",
    category: "viseme",
    label: "Vowel A (Lip-Sync)",
    required: true,
    aliases: ["aa", ...VISEME_MORPH_CANDIDATES.A, "viseme_aa", "mouth_a", "jawOpen", "mouthOpen"],
    suggestion: 'Add an "A" vowel morph/preset named "aa", "あ", or "A" for primary speech lip-sync.',
  },
  {
    id: "viseme-I",
    category: "viseme",
    label: "Vowel I (Lip-Sync)",
    required: true,
    aliases: ["ih", ...VISEME_MORPH_CANDIDATES.I, "viseme_I", "viseme_ih", "mouth_i"],
    suggestion: 'Add an "I" vowel morph/preset named "ih", "い", or "I" for full 5-vowel lip-sync.',
  },
  {
    id: "viseme-U",
    category: "viseme",
    label: "Vowel U (Lip-Sync)",
    required: true,
    aliases: ["ou", ...VISEME_MORPH_CANDIDATES.U, "viseme_U", "viseme_ou", "mouth_u"],
    suggestion: 'Add a "U" vowel morph/preset named "ou", "う", or "U" for rounded vowel shapes.',
  },
  {
    id: "viseme-E",
    category: "viseme",
    label: "Vowel E (Lip-Sync)",
    required: true,
    aliases: ["ee", ...VISEME_MORPH_CANDIDATES.E, "viseme_E", "viseme_ee", "mouth_e"],
    suggestion: 'Add an "E" vowel morph/preset named "ee", "え", or "E" for crisp phoneme articulation.',
  },
  {
    id: "viseme-O",
    category: "viseme",
    label: "Vowel O (Lip-Sync)",
    required: true,
    aliases: ["oh", ...VISEME_MORPH_CANDIDATES.O, "viseme_O", "viseme_oh", "mouth_o"],
    suggestion: 'Add an "O" vowel morph/preset named "oh", "お", or "O" for full 5-vowel lip-sync.',
  },
  {
    id: "eye-blink",
    category: "eye",
    label: "Eye Blink",
    required: true,
    aliases: ["blink", "まばたき", "eyeBlinkLeft", "eyeBlinkRight", "eyes_closed", "Blink"],
    suggestion: 'Add a blink morph/preset named "blink" or "まばたき" for natural automatic blinking.',
  },
  {
    id: "eye-wink",
    category: "eye",
    label: "Eye Wink",
    required: false,
    aliases: ["blinkLeft", "blinkRight", "wink", "ウィンク", "ウィンク２", "ウィンク右", "ウィンク左"],
    suggestion: 'Optional: add "blinkLeft"/"wink" or "ウィンク" for playful cheek-poke reactions.',
  },
  {
    id: "accent-blush",
    category: "accent",
    label: "Cheek Blush",
    required: false,
    aliases: ["blush", "照れ", "赤面", "ほっぺ", "cheekBlush"],
    suggestion: 'Optional: add a "blush" / "照れ" morph or sprite overlay for head-pat warmth reactions.',
  },
  {
    id: "accent-halo",
    category: "accent",
    label: "Halo / Emissive Accent",
    required: false,
    aliases: ["halo", "ヘイロー", "aura"],
    suggestion: 'Optional: add a "halo" / "ヘイロー" morph to toggle an emissive navigator accent.',
  },
  {
    id: "expr-happy",
    category: "expression",
    label: "Expression: Happy",
    required: true,
    aliases: ["happy", "joy", "にこり", "笑い", "口角上げ", "smile", "fun", "relaxed"],
    suggestion: 'Add a "happy" (VRM) or "にこり"/"笑い" (PMX) morph so upbeat replies show warmth.',
  },
  {
    id: "expr-sad",
    category: "expression",
    label: "Expression: Sad / Worried",
    required: false,
    aliases: ["sad", "sorrow", "困る", "悲しみ", "worried", "口角下げ"],
    suggestion: 'Recommended: add "sad" / "困る" for empathetic and error-alert expressions.',
  },
  {
    id: "expr-surprised",
    category: "expression",
    label: "Expression: Surprised",
    required: false,
    aliases: ["surprised", "びっくり", "びっくり1", "上", "眉上"],
    suggestion: 'Recommended: add "surprised" / "びっくり" for excited or alert moments.',
  },
  {
    id: "expr-angry",
    category: "expression",
    label: "Expression: Focused / Angry",
    required: false,
    aliases: ["angry", "怒り", "真面目", "下"],
    suggestion: 'Optional: add "angry" / "真面目" for focused or stern brows.',
  },
];

const BONE_CHECKS_3D: readonly AliasCheckSpec[] = [
  {
    id: "bone-hips",
    category: "bone",
    label: "Hips / Root",
    required: true,
    aliases: ["hips", "センター", "腰", "pelvis", "root", "mixamorig:Hips"],
    suggestion: 'Map the "hips" humanoid bone (or "センター"/"腰" in PMX) for idle breathing & framing.',
  },
  {
    id: "bone-upper",
    category: "bone",
    label: "Spine / Upper Body",
    required: true,
    aliases: ["spine", "chest", "upperChest", "上半身", "上半身2", "mixamorig:Spine"],
    suggestion: 'Map "spine"/"chest" (or "上半身" in PMX) for posture energy and sway.',
  },
  {
    id: "bone-neck",
    category: "bone",
    label: "Neck",
    required: false,
    aliases: ["neck", "首", "mixamorig:Neck"],
    suggestion: 'Recommended: map the "neck" ("首") bone for smoother head-turn distribution.',
  },
  {
    id: "bone-head",
    category: "bone",
    label: "Head",
    required: true,
    aliases: ["head", "頭", "mixamorig:Head"],
    suggestion: 'Map the "head" ("頭") bone for webcam/cursor gaze tracking, nods, and head-pats.',
  },
  {
    id: "bone-eyes",
    category: "bone",
    label: "Eyes (Left / Right)",
    required: true,
    aliases: ["leftEye", "rightEye", "両目", "左目", "右目", "eye_l", "eye_r", "eye.l", "eye.r"],
    suggestion: 'Map "leftEye" & "rightEye" (or "両目"/"左目"/"右目") for natural eye-contact & saccades.',
  },
  {
    id: "bone-arms",
    category: "bone",
    label: "Arms (Upper / Lower)",
    required: false,
    aliases: [
      "leftUpperArm",
      "rightUpperArm",
      "leftLowerArm",
      "rightLowerArm",
      "左腕",
      "右腕",
      "左ひじ",
      "右ひじ",
    ],
    suggestion: 'Recommended: map upper/lower arm bones ("左腕"/"右腕" or VRM arms) for wave/shrug gestures.',
  },
  {
    id: "bone-fingers",
    category: "bone",
    label: "Hand Fingers",
    required: false,
    aliases: [
      "leftIndexProximal",
      "rightIndexProximal",
      "leftThumbProximal",
      "rightThumbProximal",
      "左人指１",
      "右人指１",
      "左親指１",
      "右親指１",
      "index",
      "thumb",
    ],
    suggestion: 'Optional: include finger bones for fine hand poses in VRMA/VMD animations.',
  },
];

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
  "髪",
  "スカート",
  "リボン",
  "揺れ",
  "マント",
];

function matchAlias(
  available: readonly string[],
  aliases: readonly string[],
): string | null {
  if (available.length === 0) return null;
  const exactMap = new Map<string, string>();
  const lowerMap = new Map<string, string>();
  for (const name of available) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    if (!exactMap.has(trimmed)) exactMap.set(trimmed, trimmed);
    const lower = trimmed.toLowerCase();
    if (!lowerMap.has(lower)) lowerMap.set(lower, trimmed);
  }
  for (const alias of aliases) {
    const hitExact = exactMap.get(alias);
    if (hitExact) return hitExact;
    const hitLower = lowerMap.get(alias.toLowerCase());
    if (hitLower) return hitLower;
  }
  // Substring match for longer semantic names (>= 4 chars) such as finger or expression suffixes.
  for (const alias of aliases) {
    const al = alias.toLowerCase();
    if (al.length < 4) continue;
    for (const [lower, original] of lowerMap.entries()) {
      if (lower.includes(al)) return original;
    }
  }
  return null;
}

function countHeuristicSpringBones(boneNames: readonly string[]): number {
  let count = 0;
  for (const raw of boneNames) {
    const lower = raw.toLowerCase();
    if (SPRING_BONE_KEYWORDS.some((kw) => lower.includes(kw))) {
      count += 1;
    }
  }
  return count;
}

function finalizeReport(input: {
  format: AvatarDiagnosticFormat;
  name: string;
  specDetail: string;
  morphCount: number;
  boneCount: number;
  materialCount: number;
  hasMtoon: boolean;
  morphChecklist: DiagnosticCheckItem[];
  boneChecklist: DiagnosticCheckItem[];
  springBones: SpringBoneDiagnostics;
  missingAssetPaths?: string[];
  warnings?: string[];
}): AvatarCompatibilityReport {
  const allChecks = [...input.morphChecklist, ...input.boneChecklist];
  let totalWeight = 0;
  let earnedWeight = 0;
  const missingRequired: string[] = [];
  const missingRecommended: string[] = [];
  const actionableChecklist: string[] = [];

  for (const item of allChecks) {
    const weight = item.required ? 4 : 1.5;
    totalWeight += weight;
    if (item.detected) {
      earnedWeight += weight;
    } else {
      if (item.required) missingRequired.push(item.label);
      else missingRecommended.push(item.label);
      actionableChecklist.push(item.suggestion);
    }
  }

  // Spring bones contribute bonus physics weight for 3D rigs.
  const springWeight = input.format === "sprite2d" ? 2 : 3;
  totalWeight += springWeight;
  if (input.springBones.detected) {
    earnedWeight += springWeight;
  } else {
    missingRecommended.push("Spring Bones / Secondary Motion");
    actionableChecklist.push(
      input.format === "sprite2d"
        ? "Add distinct base/body/eyes/brows layers so 2D webcam depth parallax animates smoothly."
        : "Add VRM SpringBone chains or PMX rigidbody/joint physics so hair and outfit respond to movement.",
    );
  }

  const missingAssetPaths = input.missingAssetPaths ?? [];
  for (const missingPath of missingAssetPaths) {
    actionableChecklist.push(`Missing referenced sprite asset: "${missingPath}".`);
  }

  const penalty = Math.min(40, missingAssetPaths.length * 10);
  const score =
    totalWeight > 0
      ? Math.max(0, Math.min(100, Math.round((earnedWeight / totalWeight) * 100) - penalty))
      : 0;
  const grade: AvatarCompatibilityReport["grade"] =
    missingRequired.length === 0 && missingAssetPaths.length === 0 && score >= 75
      ? "ready"
      : score >= 45
        ? "partial"
        : "needs-work";

  return {
    format: input.format,
    name: input.name,
    specDetail: input.specDetail,
    score,
    grade,
    morphCount: input.morphCount,
    boneCount: input.boneCount,
    materialCount: input.materialCount,
    hasMtoon: input.hasMtoon,
    morphChecklist: input.morphChecklist,
    boneChecklist: input.boneChecklist,
    springBones: input.springBones,
    missingRequired,
    missingRecommended,
    missingAssetPaths,
    actionableChecklist,
    warnings: input.warnings ?? [],
  };
}

/** Analyzes an Open 2D Layered-Sprite `rig.json` manifest (100% MIT open-core). */
export function analyzeSprite2DRig(
  manifest: LayeredSpriteRigManifest,
  availableAssets?: ReadonlySet<string>,
): AvatarCompatibilityReport {
  const layerIds = manifest.layers.map((l) => l.id);
  const layerRoles = new Set(manifest.layers.map((l) => l.role));
  const layerAssets = manifest.layers.map((l) => l.asset);
  const moodKeys = Object.keys(manifest.moodOverlays).filter(
    (k) => Boolean(manifest.moodOverlays[k as keyof typeof manifest.moodOverlays]),
  );

  const missingAssetPaths: string[] = [];
  if (availableAssets) {
    const referenced = new Set<string>(layerAssets);
    for (const v of Object.values(manifest.visemeAssets)) if (v) referenced.add(v);
    if (manifest.blinkEyeAsset) referenced.add(manifest.blinkEyeAsset);
    for (const m of Object.values(manifest.moodOverlays)) if (m) referenced.add(m);
    for (const rel of referenced) {
      const normalized = rel.replace(/\\/g, "/");
      if (!availableAssets.has(normalized) && !availableAssets.has(normalized.toLowerCase())) {
        missingAssetPaths.push(rel);
      }
    }
  }

  const morphChecklist: DiagnosticCheckItem[] = [
    ...(["A", "I", "U", "E", "O"] as const).map((vowel): DiagnosticCheckItem => {
      const asset = manifest.visemeAssets[vowel] ?? null;
      return {
        id: `viseme-${vowel}`,
        category: "viseme",
        label: `Vowel ${vowel} (Lip-Sync)`,
        required: true,
        detected: Boolean(asset),
        matchedName: asset,
        expectedAliases: [`visemeAssets.${vowel}`],
        suggestion: `Set "visemeAssets.${vowel}" in rig.json for 5-vowel 2D lip-sync.`,
      };
    }),
    {
      id: "eye-blink",
      category: "eye",
      label: "Eye Blink Sprite",
      required: true,
      detected: Boolean(manifest.blinkEyeAsset),
      matchedName: manifest.blinkEyeAsset ?? null,
      expectedAliases: ["blinkEyeAsset"],
      suggestion: 'Set "blinkEyeAsset" in rig.json so the 2D rig blinks naturally.',
    },
    {
      id: "accent-blush",
      category: "accent",
      label: "Cheek Blush Layer / Overlay",
      required: false,
      detected:
        layerIds.some((id) => /blush|cheek|tere/i.test(id)) ||
        layerAssets.some((a) => /blush|cheek/i.test(a)),
      matchedName:
        layerIds.find((id) => /blush|cheek|tere/i.test(id)) ??
        layerAssets.find((a) => /blush|cheek/i.test(a)) ??
        null,
      expectedAliases: ["layers[id=blush]"],
      suggestion: 'Optional: include a "blush" overlay layer for warm head-pat reactions.',
    },
    {
      id: "accent-halo",
      category: "accent",
      label: "Halo / Base Accent",
      required: false,
      detected:
        layerIds.some((id) => /halo|base|aura/i.test(id)) || layerRoles.has("base"),
      matchedName: layerIds.find((id) => /halo|base|aura/i.test(id)) ?? null,
      expectedAliases: ['layers[role="base"]'],
      suggestion: 'Optional: include a "base" / halo backdrop layer for depth parallax.',
    },
    {
      id: "expr-happy",
      category: "expression",
      label: "Expression Overlay: Happy",
      required: true,
      detected: Boolean(manifest.moodOverlays.happy),
      matchedName: manifest.moodOverlays.happy ?? null,
      expectedAliases: ["moodOverlays.happy"],
      suggestion: 'Add "moodOverlays.happy" in rig.json for positive mood cues.',
    },
    {
      id: "expr-thinking",
      category: "expression",
      label: "Expression Overlay: Thinking",
      required: false,
      detected: Boolean(manifest.moodOverlays.thinking),
      matchedName: manifest.moodOverlays.thinking ?? null,
      expectedAliases: ["moodOverlays.thinking"],
      suggestion: 'Recommended: add "moodOverlays.thinking" for reasoning indicator cues.',
    },
    {
      id: "expr-worried",
      category: "expression",
      label: "Expression Overlay: Worried / Sad",
      required: false,
      detected: Boolean(manifest.moodOverlays.worried || manifest.moodOverlays.sad),
      matchedName: manifest.moodOverlays.worried ?? manifest.moodOverlays.sad ?? null,
      expectedAliases: ["moodOverlays.worried", "moodOverlays.sad"],
      suggestion: 'Recommended: add "moodOverlays.worried" or "moodOverlays.sad" for alert states.',
    },
    {
      id: "expr-excited",
      category: "expression",
      label: "Expression Overlay: Excited / Surprised",
      required: false,
      detected: Boolean(manifest.moodOverlays.excited || manifest.moodOverlays.surprised),
      matchedName: manifest.moodOverlays.excited ?? manifest.moodOverlays.surprised ?? null,
      expectedAliases: ["moodOverlays.excited", "moodOverlays.surprised"],
      suggestion: 'Optional: add "moodOverlays.excited" or "moodOverlays.surprised".',
    },
  ];

  const boneChecklist: DiagnosticCheckItem[] = [
    {
      id: "layer-body",
      category: "layer",
      label: "Body / Base Layer",
      required: true,
      detected: layerRoles.has("body") || layerRoles.has("base"),
      matchedName:
        manifest.layers.find((l) => l.role === "body" || l.role === "base")?.id ?? null,
      expectedAliases: ['role="body"', 'role="base"'],
      suggestion: 'Include a "body" or "base" layer in rig.json.',
    },
    {
      id: "layer-eyes",
      category: "layer",
      label: "Eyes Layer (Gaze + Blink)",
      required: true,
      detected: layerRoles.has("eyes"),
      matchedName: manifest.layers.find((l) => l.role === "eyes")?.id ?? null,
      expectedAliases: ['role="eyes"'],
      suggestion: 'Include an "eyes" role layer so gaze tracking and blinking animate.',
    },
    {
      id: "layer-mouth",
      category: "layer",
      label: "Mouth Layer (Visemes)",
      required: true,
      detected: layerRoles.has("mouth"),
      matchedName: manifest.layers.find((l) => l.role === "mouth")?.id ?? null,
      expectedAliases: ['role="mouth"'],
      suggestion: 'Include a "mouth" role layer to swap A/I/U/E/O viseme sprites.',
    },
    {
      id: "layer-brows",
      category: "layer",
      label: "Eyebrows Layer",
      required: false,
      detected: layerRoles.has("brows"),
      matchedName: manifest.layers.find((l) => l.role === "brows")?.id ?? null,
      expectedAliases: ['role="brows"'],
      suggestion: 'Recommended: add a "brows" role layer for eyebrow raise during speech emphasis.',
    },
    {
      id: "layer-mood-overlay",
      category: "layer",
      label: "Mood Overlay Slot",
      required: false,
      detected: manifest.layers.some((l) => l.id === "mood-overlay" && l.role === "overlay"),
      matchedName:
        manifest.layers.find((l) => l.id === "mood-overlay" && l.role === "overlay")?.id ?? null,
      expectedAliases: ['id="mood-overlay", role="overlay"'],
      suggestion:
        'Add a layer with id "mood-overlay" and role "overlay" so moodOverlays swap dynamically.',
    },
  ];

  const distinctRoles = layerRoles.size;
  const springBones: SpringBoneDiagnostics = {
    detected: distinctRoles >= 3,
    count: manifest.layers.length,
    source: distinctRoles >= 3 ? "2d-parallax" : "none",
    detail:
      distinctRoles >= 3
        ? `${manifest.layers.length} depth-ordered 2D layers (${distinctRoles} roles) ready for layered parallax.`
        : "Separate base/body, eyes, and mouth layers to enable multi-plane 2D parallax.",
  };

  return finalizeReport({
    format: "sprite2d",
    name: manifest.name,
    specDetail: `Open 2D Layered-Sprite Rig v${manifest.version} (${manifest.width}x${manifest.height}, ${manifest.layers.length} layers)`,
    morphCount:
      Object.values(manifest.visemeAssets).filter(Boolean).length +
      (manifest.blinkEyeAsset ? 1 : 0) +
      moodKeys.length,
    boneCount: manifest.layers.length,
    materialCount: manifest.layers.length,
    hasMtoon: false,
    morphChecklist,
    boneChecklist,
    springBones,
    missingAssetPaths,
  });
}

/** Analyzes named morphs and bones from any 3D avatar format (`vrm`, `pmx`, `glb`). */
export function analyzeAvatarFromNames(input: AvatarNamedFeatureInput): AvatarCompatibilityReport {
  if (input.format === "sprite2d" && input.spriteManifest) {
    return analyzeSprite2DRig(input.spriteManifest, input.availableAssets);
  }
  const morphNames = input.morphNames ?? [];
  const boneNames = input.boneNames ?? [];

  const morphChecklist: DiagnosticCheckItem[] = MORPH_CHECKS.map((spec) => {
    const matched = matchAlias(morphNames, spec.aliases);
    return {
      id: spec.id,
      category: spec.category,
      label: spec.label,
      required: spec.required,
      detected: matched !== null,
      matchedName: matched,
      expectedAliases: spec.aliases,
      suggestion: spec.suggestion,
    };
  });

  const boneChecklist: DiagnosticCheckItem[] = BONE_CHECKS_3D.map((spec) => {
    const matched = matchAlias(boneNames, spec.aliases);
    return {
      id: spec.id,
      category: spec.category,
      label: spec.label,
      required: spec.required,
      detected: matched !== null,
      matchedName: matched,
      expectedAliases: spec.aliases,
      suggestion: spec.suggestion,
    };
  });

  const explicitSprings = input.springBoneCount ?? 0;
  const heuristicSprings = countHeuristicSpringBones(boneNames);
  const springCount = explicitSprings > 0 ? explicitSprings : heuristicSprings;
  const springSource: SpringBoneDiagnostics["source"] =
    explicitSprings > 0
      ? (input.springBoneSource ?? (input.format === "vrm" ? "vrm-spring-chains" : "pmx-physics"))
      : heuristicSprings > 0
        ? "bone-heuristic"
        : "none";

  const springBones: SpringBoneDiagnostics = {
    detected: springCount > 0,
    count: springCount,
    source: springSource,
    detail:
      springCount > 0
        ? springSource === "vrm-spring-chains"
          ? `${springCount} VRM SpringBone chain(s) detected for real-time Verlet hair/cloth physics.`
          : springSource === "pmx-physics"
            ? `${springCount} PMX physics rigidbody/joint element(s) detected.`
            : `${springCount} secondary hair/cloth bone(s) detected by name heuristic.`
        : "No VRM SpringBone chains or PMX physics rigidbodies detected.",
  };

  return finalizeReport({
    format: input.format,
    name: input.name?.trim() || `${input.format.toUpperCase()} Avatar`,
    specDetail: input.specDetail ?? input.format.toUpperCase(),
    morphCount: morphNames.length,
    boneCount: boneNames.length,
    materialCount: input.materialCount ?? 0,
    hasMtoon: input.hasMtoon === true,
    morphChecklist,
    boneChecklist,
    springBones,
  });
}

function extractGlbJsonRecord(bytes: Uint8Array): Record<string, unknown> | null {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return null;
  const declaredLen = view.getUint32(8, true);
  if (declaredLen < 20 || declaredLen > bytes.byteLength) return null;
  let offset = 12;
  while (offset + 8 <= declaredLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (chunkLen > declaredLen - offset) return null;
    if (chunkType === 0x4e4f534a) {
      try {
        const text = new TextDecoder("utf-8").decode(bytes.subarray(offset, offset + chunkLen));
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
      return null;
    }
    offset += chunkLen;
  }
  return null;
}

function collectGlbTargetNames(json: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const meshes = Array.isArray(json["meshes"]) ? json["meshes"] : [];
  for (const mesh of meshes) {
    if (!mesh || typeof mesh !== "object") continue;
    const mRec = mesh as Record<string, unknown>;
    const extras = mRec["extras"] as Record<string, unknown> | undefined;
    if (Array.isArray(extras?.["targetNames"])) {
      for (const n of extras["targetNames"]) {
        if (typeof n === "string" && n.trim()) names.add(n.trim());
      }
    }
    const prims = Array.isArray(mRec["primitives"]) ? mRec["primitives"] : [];
    for (const p of prims) {
      if (!p || typeof p !== "object") continue;
      const pExtras = (p as Record<string, unknown>)["extras"] as
        | Record<string, unknown>
        | undefined;
      if (Array.isArray(pExtras?.["targetNames"])) {
        for (const n of pExtras["targetNames"]) {
          if (typeof n === "string" && n.trim()) names.add(n.trim());
        }
      }
    }
  }
  return [...names];
}

/** Inspects a VRM 1.0 / 0.x binary `.vrm` file in RAM. */
export function analyzeVrmBytes(bytes: Uint8Array, filename?: string): AvatarCompatibilityReport {
  const parsed = parseVrmGlb(bytes);
  const rawJson = extractGlbJsonRecord(bytes);
  const targetNames = rawJson ? collectGlbTargetNames(rawJson) : [];
  const morphNames = [
    ...new Set([...Object.keys(parsed.expressions), ...targetNames]),
  ];
  const boneNames = [
    ...new Set([
      ...Object.keys(parsed.humanoidBones),
      ...parsed.nodes
        .map((n) => n.name)
        .filter((n): n is string => typeof n === "string" && n.trim().length > 0),
    ]),
  ];
  const hasMtoon = parsed.materials.some((m) => Boolean(m.extensions?.VRMC_materials_mtoon));

  return analyzeAvatarFromNames({
    format: "vrm",
    name: parsed.meta.name || filename || "VRM Avatar",
    specDetail: `VRM ${parsed.meta.specVersion} (${parsed.nodes.length} nodes, ${parsed.springs.length} spring chains)`,
    morphNames,
    boneNames,
    springBoneCount: parsed.springs.length,
    springBoneSource: "vrm-spring-chains",
    materialCount: parsed.materials.length,
    hasMtoon,
  });
}

/** Inspects a standard glTF 2.0 binary `.glb` file in RAM. */
export function analyzeGlbBytes(bytes: Uint8Array, filename?: string): AvatarCompatibilityReport {
  const json = extractGlbJsonRecord(bytes);
  if (!json) {
    return finalizeReport({
      format: "glb",
      name: filename ?? "Invalid GLB",
      specDetail: "Unreadable GLB container",
      morphCount: 0,
      boneCount: 0,
      materialCount: 0,
      hasMtoon: false,
      morphChecklist: MORPH_CHECKS.map((s) => ({
        id: s.id,
        category: s.category,
        label: s.label,
        required: s.required,
        detected: false,
        matchedName: null,
        expectedAliases: s.aliases,
        suggestion: s.suggestion,
      })),
      boneChecklist: BONE_CHECKS_3D.map((s) => ({
        id: s.id,
        category: s.category,
        label: s.label,
        required: s.required,
        detected: false,
        matchedName: null,
        expectedAliases: s.aliases,
        suggestion: s.suggestion,
      })),
      springBones: {
        detected: false,
        count: 0,
        source: "none",
        detail: "GLB header could not be parsed.",
      },
      warnings: ["Invalid or truncated GLB binary header."],
    });
  }

  const ext = json["extensions"] as Record<string, unknown> | undefined;
  if (ext?.["VRMC_vrm"] || ext?.["VRM"]) {
    return analyzeVrmBytes(bytes, filename);
  }

  const nodes = Array.isArray(json["nodes"]) ? json["nodes"] : [];
  const boneNames = nodes
    .map((n) => (n && typeof n === "object" ? (n as Record<string, unknown>)["name"] : null))
    .filter((n): n is string => typeof n === "string" && n.trim().length > 0);
  const morphNames = collectGlbTargetNames(json);
  const materials = Array.isArray(json["materials"]) ? json["materials"] : [];
  const scenes = Array.isArray(json["scenes"]) ? json["scenes"] : [];
  const firstScene = scenes[0] as Record<string, unknown> | undefined;
  const name =
    (typeof firstScene?.["name"] === "string" && firstScene["name"].trim()) ||
    filename ||
    "glTF 2.0 Avatar";

  return analyzeAvatarFromNames({
    format: "glb",
    name,
    specDetail: `glTF 2.0 Binary (.glb, ${nodes.length} nodes, ${morphNames.length} morph targets)`,
    morphNames,
    boneNames,
    materialCount: materials.length,
    hasMtoon: false,
  });
}

/**
 * Inspects a binary PMX 2.0/2.1 file strictly in memory: parses header, skips geometry/textures/materials,
 * and reads real bone names, morph names, and rigidbody/joint physics counts without touching disk.
 */
export function analyzePmxBytes(bytes: Uint8Array, filename?: string): AvatarCompatibilityReport {
  const warnings: string[] = [];
  if (bytes.byteLength < 16) {
    warnings.push("PMX file is truncated.");
    return analyzeAvatarFromNames({
      format: "pmx",
      name: filename ?? "PMX Avatar",
      specDetail: "Truncated PMX",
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
    warnings.push("Missing PMX magic header.");
    return analyzeAvatarFromNames({
      format: "pmx",
      name: filename ?? "Unknown PMX",
      specDetail: "Invalid PMX header",
    });
  }

  const version = view.getFloat32(4, true);
  let offset = 8;
  const globalsCount = view.getUint8(offset);
  offset += 1;
  if (globalsCount < 8 || offset + globalsCount > bytes.byteLength) {
    warnings.push("PMX globals table truncated.");
    return analyzeAvatarFromNames({
      format: "pmx",
      name: filename ?? "PMX Avatar",
      specDetail: `PMX ${version.toFixed(1)}`,
    });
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
  readText(); // local comment
  readText(); // universal comment
  const modelName = (localName || universalName).trim() || filename || "PMX Avatar";

  const boneNames: string[] = [];
  const morphNames: string[] = [];
  let materialCount = 0;
  let rigidBodyCount = 0;

  try {
    // 1. Skip vertices
    const vertexCount = readInt32();
    if (vertexCount === null || vertexCount < 0) throw new Error("eof");
    for (let i = 0; i < vertexCount; i += 1) {
      // pos(12) + normal(12) + uv(8) + addVec4(16 * addVec4Count)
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
      if (!skip(4)) throw new Error("eof"); // edge scale
    }

    // 2. Skip surfaces
    const surfaceCount = readInt32();
    if (surfaceCount === null || surfaceCount < 0) throw new Error("eof");
    if (!skip(surfaceCount * vertexIdxSize)) throw new Error("eof");

    // 3. Skip textures
    const textureCount = readInt32();
    if (textureCount === null || textureCount < 0) throw new Error("eof");
    for (let i = 0; i < textureCount; i += 1) {
      if (readText() === null) throw new Error("eof");
    }

    // 4. Skip materials
    const matCount = readInt32();
    if (matCount === null || matCount < 0) throw new Error("eof");
    materialCount = matCount;
    for (let i = 0; i < matCount; i += 1) {
      if (readText() === null || readText() === null) throw new Error("eof");
      // diffuse(16)+specular(12)+specExp(4)+ambient(12)+drawFlags(1)+edgeColor(16)+edgeSize(4) = 65
      // + texIdx + sphereIdx + sphereMode(1)
      if (!skip(65 + textureIdxSize * 2 + 1)) throw new Error("eof");
      const toonFlag = readUint8();
      if (toonFlag === null) throw new Error("eof");
      if (!skip(toonFlag === 0 ? textureIdxSize : 1)) throw new Error("eof");
      if (readText() === null) throw new Error("eof"); // memo
      if (!skip(4)) throw new Error("eof"); // surface index count
    }

    // 5. Read bones!
    const boneCount = readInt32();
    if (boneCount === null || boneCount < 0) throw new Error("eof");
    for (let i = 0; i < boneCount; i += 1) {
      const bLocal = readText();
      const bUniv = readText();
      if (bLocal === null || bUniv === null) throw new Error("eof");
      if (bLocal.trim()) boneNames.push(bLocal.trim());
      if (bUniv.trim() && bUniv.trim() !== bLocal.trim()) boneNames.push(bUniv.trim());
      // pos(12) + parentIdx(boneIdxSize) + layer(4)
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
      if ((flags & 0x0400) !== 0) {
        if (!skip(12)) throw new Error("eof");
      }
      if ((flags & 0x0800) !== 0) {
        if (!skip(24)) throw new Error("eof");
      }
      if ((flags & 0x2000) !== 0) {
        if (!skip(4)) throw new Error("eof");
      }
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

    // 6. Read morphs!
    const morphCount = readInt32();
    if (morphCount === null || morphCount < 0) throw new Error("eof");
    for (let i = 0; i < morphCount; i += 1) {
      const mLocal = readText();
      const mUniv = readText();
      if (mLocal === null || mUniv === null) throw new Error("eof");
      if (mLocal.trim()) morphNames.push(mLocal.trim());
      if (mUniv.trim() && mUniv.trim() !== mLocal.trim()) morphNames.push(mUniv.trim());
      if (!skip(1)) throw new Error("eof"); // panel
      const morphType = readUint8();
      const elemCount = readInt32();
      if (morphType === null || elemCount === null || elemCount < 0) throw new Error("eof");
      let elemBytes = 0;
      if (morphType === 0) elemBytes = morphIdxSize + 4; // group
      else if (morphType === 1) elemBytes = vertexIdxSize + 12; // vertex
      else if (morphType === 2) elemBytes = boneIdxSize + 28; // bone
      else if (morphType >= 3 && morphType <= 7) elemBytes = vertexIdxSize + 16; // UV
      else if (morphType === 8) elemBytes = materialIdxSize + 113; // material
      else if (morphType === 9) elemBytes = morphIdxSize + 4; // flip (PMX 2.1)
      else if (morphType === 10) elemBytes = rigidIdxSize + 25; // impulse (PMX 2.1)
      else throw new Error("unknown-morph");
      if (!skip(elemCount * elemBytes)) throw new Error("eof");
    }

    // 7. Skip display frames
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
      // 8. Rigidbodies count (dynamic physics / hair / skirt springs)
      const rbCount = readInt32();
      if (rbCount !== null && rbCount > 0) {
        rigidBodyCount = rbCount;
      }
    }
  } catch {
    if (boneNames.length === 0 && morphNames.length === 0) {
      warnings.push("PMX body was partially readable; only header metadata was parsed.");
    }
  }

  const report = analyzeAvatarFromNames({
    format: "pmx",
    name: modelName,
    specDetail: `PMX ${version.toFixed(1)} (${boneNames.length} bone names, ${morphNames.length} morph names, ${rigidBodyCount} physics bodies)`,
    morphNames,
    boneNames,
    springBoneCount: rigidBodyCount,
    springBoneSource: "pmx-physics",
    materialCount,
    hasMtoon: false,
  });

  return warnings.length > 0 ? { ...report, warnings: [...report.warnings, ...warnings] } : report;
}

/**
 * Unified import-time compatibility analyzer (`A-8`).
 * Accepts either raw bytes (`VRM`, `GLB`, `PMX`, or `rig.json`) or pre-extracted morph/bone names.
 */
export function analyzeAvatarCompatibility(input: AvatarDiagnosticsInput): AvatarCompatibilityReport {
  if (!("bytes" in input)) {
    return analyzeAvatarFromNames(input);
  }

  const { bytes, filename, availableAssets } = input;
  const lowerName = (filename ?? "").toLowerCase();

  // Check GLB / VRM binary magic "glTF"
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x67 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x46
  ) {
    return analyzeGlbBytes(bytes, filename);
  }

  // Check PMX binary magic "PMX "
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4d &&
    bytes[2] === 0x58 &&
    bytes[3] === 0x20
  ) {
    return analyzePmxBytes(bytes, filename);
  }

  // Check Open 2D Layered-Sprite `rig.json`
  const headText = new TextDecoder("utf-8").decode(bytes.subarray(0, 64)).trimStart();
  if (headText.startsWith("{") || lowerName.endsWith(".json")) {
    try {
      const text = new TextDecoder("utf-8").decode(bytes);
      const parsed = JSON.parse(text) as unknown;
      const validated = LayeredSpriteRigManifestSchema.safeParse(parsed);
      if (validated.success) {
        return analyzeSprite2DRig(validated.data, availableAssets);
      }
      return finalizeReport({
        format: "sprite2d",
        name: filename ?? "Invalid rig.json",
        specDetail: "Invalid 2D rig.json manifest",
        morphCount: 0,
        boneCount: 0,
        materialCount: 0,
        hasMtoon: false,
        morphChecklist: [],
        boneChecklist: [],
        springBones: {
          detected: false,
          count: 0,
          source: "none",
          detail: "Could not validate rig.json schema.",
        },
        warnings: [
          `rig.json validation error: ${validated.error.issues[0]?.message ?? "schema mismatch"}`,
        ],
      });
    } catch {
      // Fall through to unknown
    }
  }

  return finalizeReport({
    format: "unknown",
    name: filename ?? "Unknown Avatar",
    specDetail: "Unrecognized avatar format (expected .vrm, .pmx, .glb, or 2D rig.json)",
    morphCount: 0,
    boneCount: 0,
    materialCount: 0,
    hasMtoon: false,
    morphChecklist: [],
    boneChecklist: [],
    springBones: {
      detected: false,
      count: 0,
      source: "none",
      detail: "Unsupported file format.",
    },
    warnings: ["Unsupported avatar file header. Supported formats: .vrm, .pmx, .glb, and 2D rig.json."],
  });
}
