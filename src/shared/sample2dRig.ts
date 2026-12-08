/**
 * Canonical MIT-licensed 2D layered-sprite rig (`sample-2d-rig`) schema, strict asset
 * allowlist, and pure frame resolver shared across Desktop GPU-Yield, Station PWA, and
 * Mobile Pocket Astra.
 *
 * Intentionally contains ZERO Node-only imports and ZERO external runtime dependencies so
 * both Node (`src/core/station.ts`) and browser/renderer surfaces can share one exact model.
 *
 * Bundled internal SVGs under `assets/models/sample-2d-rig/` are strictly allowlisted here
 * and served with sandboxed CSP headers; this never weakens the third-party `.anpack`
 * raster-only (`.png`/`.webp`) policy.
 */

export const SAMPLE_2D_RIG_SCHEMA_VERSION = 1 as const;
export const SAMPLE_2D_RIG_ID = "sample-2d-rig" as const;
export const SAMPLE_2D_RIG_ASSET_PREFIX = "/assets/sample-2d-rig/" as const;

/**
 * Exact fixed allowlist of read-only files under `assets/models/sample-2d-rig/`.
 * Never allow arbitrary filesystem paths, directory traversal, or non-allowlisted names.
 */
export const SAMPLE_2D_RIG_ASSET_ALLOWLIST = [
  "rig.json",
  "layers/base.svg",
  "layers/blush.svg",
  "layers/body.svg",
  "layers/brows.svg",
  "layers/expr_excited.svg",
  "layers/expr_happy.svg",
  "layers/expr_neutral.svg",
  "layers/expr_sad.svg",
  "layers/expr_smug.svg",
  "layers/expr_surprised.svg",
  "layers/expr_thinking.svg",
  "layers/expr_worried.svg",
  "layers/eyes_blink.svg",
  "layers/eyes_open.svg",
  "layers/mouth_a.svg",
  "layers/mouth_closed.svg",
  "layers/mouth_e.svg",
  "layers/mouth_i.svg",
  "layers/mouth_o.svg",
  "layers/mouth_u.svg",
] as const;

export type Sample2dRigAssetPath = (typeof SAMPLE_2D_RIG_ASSET_ALLOWLIST)[number];

export const SAMPLE_2D_RIG_ASSET_ALLOWLIST_SET: ReadonlySet<string> = new Set<string>(
  SAMPLE_2D_RIG_ASSET_ALLOWLIST,
);

/** Full same-origin Station URLs for every allowlisted `sample-2d-rig` asset (for SW precache). */
export const SAMPLE_2D_RIG_ASSET_URLS: readonly string[] = SAMPLE_2D_RIG_ASSET_ALLOWLIST.map(
  (relPath) => `${SAMPLE_2D_RIG_ASSET_PREFIX}${relPath}`,
);

/**
 * Strictly validates a relative asset path against `SAMPLE_2D_RIG_ASSET_ALLOWLIST`.
 * Rejects any traversal (`..`), percent-encoding (`%`), backslash (`\`), null byte,
 * leading slash, or non-allowlisted filename.
 */
export function isAllowlistedSample2dRigAsset(rawRelPath: string): rawRelPath is Sample2dRigAssetPath {
  if (typeof rawRelPath !== "string" || rawRelPath.length === 0 || rawRelPath.length > 64) {
    return false;
  }
  if (
    rawRelPath.includes("..") ||
    rawRelPath.includes("\\") ||
    rawRelPath.includes("%") ||
    rawRelPath.includes("\0") ||
    rawRelPath.startsWith("/")
  ) {
    return false;
  }
  return SAMPLE_2D_RIG_ASSET_ALLOWLIST_SET.has(rawRelPath);
}

/** Builds the canonical Station URL for an allowlisted relative asset path. */
export function sample2dRigAssetUrl(relPath: Sample2dRigAssetPath): string {
  return `${SAMPLE_2D_RIG_ASSET_PREFIX}${relPath}`;
}

/** Canonical Astra mood names supported natively by `assets/models/sample-2d-rig/rig.json`. */
export type Sample2dRigMood =
  | "neutral"
  | "happy"
  | "thinking"
  | "worried"
  | "excited"
  | "smug"
  | "surprised"
  | "sad";

/** Canonical v1 2D rig contract expressions shared across Desktop Stage FX and Station PWA. */
export type Sample2dRigContractExpression =
  | "neutral"
  | "happy"
  | "warm"
  | "focused"
  | "thinking"
  | "surprised"
  | "sleepy"
  | "alert";

/** Any accepted mood or expression alias passed into `resolveSample2dRigFrame()`. */
export type Sample2dRigMoodExpression =
  | Sample2dRigMood
  | Sample2dRigContractExpression
  | "calm";

/** Legacy uppercase vowel viseme keys from `avatar2d.ts` / `rig.json`. */
export type Sample2dRigLegacyViseme = "closed" | "A" | "I" | "U" | "E" | "O";

/** Canonical v1 lowercase viseme keys (`mouthVisemes`). */
export type Sample2dRigContractViseme = "closed" | "aa" | "ih" | "ou" | "ee" | "oh";

/** Any accepted viseme key passed into `resolveSample2dRigFrame()`. */
export type Sample2dRigViseme = Sample2dRigLegacyViseme | Sample2dRigContractViseme;

export type Sample2dRigLayerRole = "base" | "body" | "overlay" | "eyes" | "brows" | "mouth";

export type Sample2dRigLayerId =
  | "halo-base"
  | "body"
  | "blush"
  | "eyes"
  | "brows"
  | "mouth"
  | "mood-overlay";

export interface Sample2dRigLayerSpec {
  readonly id: Sample2dRigLayerId;
  readonly asset: Sample2dRigAssetPath;
  readonly zIndex: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly opacity: number;
  readonly role: Sample2dRigLayerRole;
}

export interface Sample2dRigBlinkFrames {
  readonly open: Sample2dRigAssetPath;
  readonly half?: Sample2dRigAssetPath;
  readonly closed: Sample2dRigAssetPath;
}

export interface Sample2dRigIdleBob {
  readonly amplitudePx: number;
  readonly periodSec: number;
  readonly swayDeg?: number;
}

/**
 * Canonical v1 MIT 2D rig manifest conforming strictly to `src/shared/rig2dSchema.ts`
 * (`validateRig2dManifest(manifest, { source: "bundled-internal" })`) across Desktop GPU-Yield,
 * Station PWA (`GET /assets/sample-2d-rig/rig.json`), and Mobile Pocket Astra.
 */
export interface Sample2dRigManifest {
  readonly schemaVersion: typeof SAMPLE_2D_RIG_SCHEMA_VERSION;
  readonly rigId: string;
  readonly name: string;
  readonly license?: string;
  readonly canvas: {
    readonly width: number;
    readonly height: number;
  };
  readonly layers: readonly Sample2dRigLayerSpec[];
  readonly expressions: Readonly<Record<Sample2dRigContractExpression, Sample2dRigAssetPath>>;
  readonly mouthVisemes: Readonly<Record<Sample2dRigContractViseme, Sample2dRigAssetPath>>;
  readonly blinkFrames: Sample2dRigBlinkFrames;
  readonly idleBob: Sample2dRigIdleBob;
}

export const SAMPLE_2D_RIG_MOOD_OVERLAYS: Readonly<Record<Sample2dRigMood, Sample2dRigAssetPath>> = {
  neutral: "layers/expr_neutral.svg",
  happy: "layers/expr_happy.svg",
  thinking: "layers/expr_thinking.svg",
  worried: "layers/expr_worried.svg",
  excited: "layers/expr_excited.svg",
  smug: "layers/expr_smug.svg",
  surprised: "layers/expr_surprised.svg",
  sad: "layers/expr_sad.svg",
};

/** Canonical expression-to-asset paths aligned 1-to-1 with `src/shared/rig2dSchema.ts`. */
export const SAMPLE_2D_RIG_EXPRESSIONS: Readonly<
  Record<Sample2dRigContractExpression, Sample2dRigAssetPath>
> = {
  neutral: "layers/expr_neutral.svg",
  happy: "layers/expr_happy.svg",
  warm: "layers/expr_excited.svg",
  focused: "layers/expr_smug.svg",
  thinking: "layers/expr_thinking.svg",
  surprised: "layers/expr_surprised.svg",
  sleepy: "layers/expr_sad.svg",
  alert: "layers/expr_worried.svg",
};

/** Per-expression blush layer opacity used internally by the 2D compositor (not emitted into `rig.json`). */
export const SAMPLE_2D_RIG_EXPRESSION_BLUSH_OPACITY: Readonly<
  Record<Sample2dRigContractExpression, number>
> = {
  neutral: 0.65,
  happy: 0.85,
  warm: 0.9,
  focused: 0.45,
  thinking: 0.45,
  surprised: 0.75,
  sleepy: 0.4,
  alert: 0.5,
};

export const SAMPLE_2D_RIG_MOUTH_VISEMES: Readonly<
  Record<Sample2dRigContractViseme, Sample2dRigAssetPath>
> = {
  closed: "layers/mouth_closed.svg",
  aa: "layers/mouth_a.svg",
  ih: "layers/mouth_i.svg",
  ou: "layers/mouth_u.svg",
  ee: "layers/mouth_e.svg",
  oh: "layers/mouth_o.svg",
};

export const SAMPLE_2D_RIG_VISEME_ASSETS: Readonly<
  Record<Sample2dRigLegacyViseme, Sample2dRigAssetPath>
> = {
  closed: "layers/mouth_closed.svg",
  A: "layers/mouth_a.svg",
  I: "layers/mouth_i.svg",
  U: "layers/mouth_u.svg",
  E: "layers/mouth_e.svg",
  O: "layers/mouth_o.svg",
};

export const SAMPLE_2D_RIG_DEFAULT_LAYERS: readonly Sample2dRigLayerSpec[] = [
  {
    id: "halo-base",
    asset: "layers/base.svg",
    zIndex: 0,
    anchorX: 0.5,
    anchorY: 0.5,
    opacity: 1,
    role: "base",
  },
  {
    id: "body",
    asset: "layers/body.svg",
    zIndex: 10,
    anchorX: 0.5,
    anchorY: 0.54,
    opacity: 1,
    role: "body",
  },
  {
    id: "blush",
    asset: "layers/blush.svg",
    zIndex: 20,
    anchorX: 0.5,
    anchorY: 0.5,
    opacity: 0.65,
    role: "overlay",
  },
  {
    id: "eyes",
    asset: "layers/eyes_open.svg",
    zIndex: 30,
    anchorX: 0.5,
    anchorY: 0.45,
    opacity: 1,
    role: "eyes",
  },
  {
    id: "brows",
    asset: "layers/brows.svg",
    zIndex: 40,
    anchorX: 0.5,
    anchorY: 0.38,
    opacity: 1,
    role: "brows",
  },
  {
    id: "mouth",
    asset: "layers/mouth_closed.svg",
    zIndex: 50,
    anchorX: 0.5,
    anchorY: 0.56,
    opacity: 1,
    role: "mouth",
  },
  {
    id: "mood-overlay",
    asset: "layers/expr_neutral.svg",
    zIndex: 60,
    anchorX: 0.5,
    anchorY: 0.42,
    opacity: 0.95,
    role: "overlay",
  },
];

/** Canonical default manifest for the bundled MIT `sample-2d-rig`. */
export const SAMPLE_2D_RIG_MANIFEST: Sample2dRigManifest = {
  schemaVersion: SAMPLE_2D_RIG_SCHEMA_VERSION,
  rigId: SAMPLE_2D_RIG_ID,
  name: "Nova Sprite (MIT Sample 2D Rig)",
  license: "MIT",
  canvas: { width: 512, height: 512 },
  layers: SAMPLE_2D_RIG_DEFAULT_LAYERS,
  expressions: SAMPLE_2D_RIG_EXPRESSIONS,
  mouthVisemes: SAMPLE_2D_RIG_MOUTH_VISEMES,
  blinkFrames: {
    open: "layers/eyes_open.svg",
    closed: "layers/eyes_blink.svg",
  },
  idleBob: {
    amplitudePx: 3.5,
    periodSec: 3.6,
    swayDeg: 1.8,
  },
};

const VALID_LAYER_IDS = new Set<Sample2dRigLayerId>([
  "halo-base",
  "body",
  "blush",
  "eyes",
  "brows",
  "mouth",
  "mood-overlay",
]);

const VALID_LAYER_ROLES = new Set<Sample2dRigLayerRole>([
  "base",
  "body",
  "overlay",
  "eyes",
  "brows",
  "mouth",
]);

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/**
 * Normalizes a raw `assets/models/sample-2d-rig/rig.json` object into the full unified
 * `Sample2dRigManifest` (strictly filtering layer assets through `isAllowlistedSample2dRigAsset`).
 */
export function normalizeSample2dRigManifest(raw?: unknown): Sample2dRigManifest {
  if (!raw || typeof raw !== "object") return SAMPLE_2D_RIG_MANIFEST;
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj["name"] === "string" && obj["name"].trim().length > 0
      ? obj["name"].trim().slice(0, 80)
      : SAMPLE_2D_RIG_MANIFEST.name;
  const canvasObj =
    obj["canvas"] && typeof obj["canvas"] === "object"
      ? (obj["canvas"] as Record<string, unknown>)
      : null;
  const width = Math.round(
    clampFinite(
      canvasObj?.["width"] ?? obj["width"],
      64,
      4096,
      SAMPLE_2D_RIG_MANIFEST.canvas.width,
    ),
  );
  const height = Math.round(
    clampFinite(
      canvasObj?.["height"] ?? obj["height"],
      64,
      4096,
      SAMPLE_2D_RIG_MANIFEST.canvas.height,
    ),
  );

  const rawLayers = Array.isArray(obj["layers"]) ? obj["layers"] : null;
  const parsedLayers: Sample2dRigLayerSpec[] = [];
  if (rawLayers) {
    for (const item of rawLayers) {
      if (!item || typeof item !== "object") continue;
      const layer = item as Record<string, unknown>;
      const id = layer["id"];
      const asset = layer["asset"];
      const role = layer["role"];
      if (
        typeof id !== "string" ||
        !VALID_LAYER_IDS.has(id as Sample2dRigLayerId) ||
        typeof asset !== "string" ||
        !isAllowlistedSample2dRigAsset(asset) ||
        typeof role !== "string" ||
        !VALID_LAYER_ROLES.has(role as Sample2dRigLayerRole)
      ) {
        continue;
      }
      parsedLayers.push({
        id: id as Sample2dRigLayerId,
        asset,
        zIndex: Math.round(clampFinite(layer["zIndex"], -100, 100, 0)),
        anchorX: clampFinite(layer["anchorX"], 0, 1, 0.5),
        anchorY: clampFinite(layer["anchorY"], 0, 1, 0.5),
        opacity: clampFinite(layer["opacity"], 0, 1, 1),
        role: role as Sample2dRigLayerRole,
      });
    }
  }

  const layers =
    parsedLayers.length > 0
      ? [...parsedLayers].sort((a, b) => a.zIndex - b.zIndex)
      : SAMPLE_2D_RIG_DEFAULT_LAYERS;

  return {
    schemaVersion: SAMPLE_2D_RIG_SCHEMA_VERSION,
    rigId: SAMPLE_2D_RIG_ID,
    name,
    license: SAMPLE_2D_RIG_MANIFEST.license,
    canvas: { width, height },
    layers,
    expressions: SAMPLE_2D_RIG_EXPRESSIONS,
    mouthVisemes: SAMPLE_2D_RIG_MOUTH_VISEMES,
    blinkFrames: SAMPLE_2D_RIG_MANIFEST.blinkFrames,
    idleBob: SAMPLE_2D_RIG_MANIFEST.idleBob,
  };
}

/** Resolves any mood/expression string (legacy mood or v1 contract expression) to a canonical mood. */
export function normalizeSample2dRigMood(raw?: string | null): Sample2dRigMood {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (key) {
    case "happy":
      return "happy";
    case "excited":
    case "warm":
      return "excited";
    case "smug":
    case "focused":
      return "smug";
    case "thinking":
      return "thinking";
    case "worried":
    case "alert":
      return "worried";
    case "surprised":
      return "surprised";
    case "sad":
    case "sleepy":
      return "sad";
    case "neutral":
    case "calm":
    default:
      return "neutral";
  }
}

/** Resolves any mood/expression string into the v1 contract expression vocabulary. */
export function normalizeSample2dRigExpression(raw?: string | null): Sample2dRigContractExpression {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (key) {
    case "happy":
      return "happy";
    case "warm":
    case "excited":
      return "warm";
    case "focused":
    case "smug":
      return "focused";
    case "thinking":
      return "thinking";
    case "surprised":
      return "surprised";
    case "sleepy":
    case "sad":
      return "sleepy";
    case "alert":
    case "worried":
      return "alert";
    case "neutral":
    case "calm":
    default:
      return "neutral";
  }
}

/** Normalizes any legacy (`A|I|U|E|O|closed`) or v1 (`aa|ih|ou|ee|oh|closed`) viseme key. */
export function normalizeSample2dRigViseme(raw?: string | null): {
  readonly legacy: Sample2dRigLegacyViseme;
  readonly contract: Sample2dRigContractViseme;
} {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (key) {
    case "a":
    case "aa":
      return { legacy: "A", contract: "aa" };
    case "i":
    case "ih":
      return { legacy: "I", contract: "ih" };
    case "u":
    case "ou":
      return { legacy: "U", contract: "ou" };
    case "e":
    case "ee":
      return { legacy: "E", contract: "ee" };
    case "o":
    case "oh":
      return { legacy: "O", contract: "oh" };
    case "closed":
    default:
      return { legacy: "closed", contract: "closed" };
  }
}

export interface ResolveSample2dRigFrameInput {
  readonly mood?: Sample2dRigMoodExpression | string | null;
  readonly speaking?: boolean;
  readonly viseme?: Sample2dRigViseme | string | null;
  readonly blink?: boolean | number;
  readonly manifest?: Sample2dRigManifest;
}

export interface ResolvedSample2dRigLayer {
  readonly id: Sample2dRigLayerId;
  readonly role: Sample2dRigLayerRole;
  readonly asset: Sample2dRigAssetPath;
  readonly url: string;
  readonly zIndex: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly opacity: number;
}

export interface ResolvedSample2dRigFrame {
  readonly rigId: string;
  readonly schemaVersion: typeof SAMPLE_2D_RIG_SCHEMA_VERSION;
  readonly mood: Sample2dRigMood;
  readonly expression: Sample2dRigContractExpression;
  readonly speaking: boolean;
  readonly viseme: Sample2dRigLegacyViseme;
  readonly mouthViseme: Sample2dRigContractViseme;
  readonly blink: boolean;
  readonly layers: readonly ResolvedSample2dRigLayer[];
}

/**
 * Pure frame resolver for the shared MIT `sample-2d-rig`.
 * Returns the exact z-ordered list of allowlisted layers (`halo-base` -> `body` -> `blush` ->
 * `eyes` [`eyes_open` / `eyes_blink`] -> `brows` -> `mouth` [`mouth_<viseme>`] ->
 * `mood-overlay` [`expr_<mood>`]) so Desktop GPU-Yield, Station PWA, and Mobile Pocket Astra
 * render the exact same canonical frame model.
 */
export function resolveSample2dRigFrame(
  input: ResolveSample2dRigFrameInput = {},
): ResolvedSample2dRigFrame {
  const manifest = input.manifest ?? SAMPLE_2D_RIG_MANIFEST;
  const mood = normalizeSample2dRigMood(input.mood);
  const expression = normalizeSample2dRigExpression(input.mood);
  const blink = typeof input.blink === "number" ? input.blink >= 0.55 : Boolean(input.blink);

  let visemePair: { readonly legacy: Sample2dRigLegacyViseme; readonly contract: Sample2dRigContractViseme };
  if (input.speaking === false) {
    visemePair = { legacy: "closed", contract: "closed" };
  } else if (input.viseme !== undefined && input.viseme !== null && String(input.viseme).trim() !== "") {
    visemePair = normalizeSample2dRigViseme(input.viseme);
  } else if (input.speaking === true) {
    visemePair = { legacy: "A", contract: "aa" };
  } else {
    visemePair = { legacy: "closed", contract: "closed" };
  }

  const speaking = input.speaking !== undefined ? Boolean(input.speaking) : visemePair.legacy !== "closed";
  const exprAsset = manifest.expressions[expression] ?? SAMPLE_2D_RIG_EXPRESSIONS[expression];
  const blushOpacity = SAMPLE_2D_RIG_EXPRESSION_BLUSH_OPACITY[expression] ?? 0.65;
  const moodOverlayAsset = exprAsset ?? SAMPLE_2D_RIG_MOOD_OVERLAYS[mood];
  const mouthAsset =
    manifest.mouthVisemes[visemePair.contract] ?? SAMPLE_2D_RIG_VISEME_ASSETS[visemePair.legacy];
  const eyesAsset = blink ? manifest.blinkFrames.closed : manifest.blinkFrames.open;

  const sorted = [...manifest.layers].sort((a, b) => a.zIndex - b.zIndex);
  const layers: ResolvedSample2dRigLayer[] = sorted.map((layer) => {
    let asset: Sample2dRigAssetPath = layer.asset;
    let opacity = layer.opacity;
    if (layer.role === "eyes") {
      asset = eyesAsset;
    } else if (layer.role === "mouth") {
      asset = mouthAsset;
    } else if (layer.id === "mood-overlay") {
      asset = moodOverlayAsset;
    } else if (layer.id === "blush") {
      opacity = blushOpacity;
    }
    return {
      id: layer.id,
      role: layer.role,
      asset,
      url: sample2dRigAssetUrl(asset),
      zIndex: layer.zIndex,
      anchorX: layer.anchorX,
      anchorY: layer.anchorY,
      opacity,
    };
  });

  return {
    rigId: manifest.rigId,
    schemaVersion: manifest.schemaVersion,
    mood,
    expression,
    speaking,
    viseme: visemePair.legacy,
    mouthViseme: visemePair.contract,
    blink,
    layers,
  };
}
