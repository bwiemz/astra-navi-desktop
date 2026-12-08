import { z } from "zod";
import type { LayeredSpriteRigManifest, SpriteLayerSpec } from "./avatar2d.ts";

/**
 * Canonical Versioned MIT 2D Rig Schema (`EM-7B`) shared across Desktop GPU-Yield,
 * PWA, and Mobile clients.
 *
 * Security invariants (mirroring `src/core/workshopPack.ts:101`):
 * - Third-party `.anpack` 2D rigs (`source: "third-party-anpack"`, the strict fail-closed default)
 *   MUST reference `.png` or `.webp` raster sprites ONLY. `.svg`, `javascript:`, `data:`,
 *   `file:`, external `http(s):` URLs, path traversal (`..`, `%2e`), absolute/UNC/drive paths,
 *   and prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are strictly rejected.
 * - Bundled internal MIT `sample-2d-rig` (`rigId === "sample-2d-rig"`) may reference bundled
 *   inlined `.svg` layers ONLY when explicitly validated with `{ source: "bundled-internal" }`.
 */

export const RIG_2D_SCHEMA_VERSION = 1 as const;
export const BUNDLED_SAMPLE_2D_RIG_ID = "sample-2d-rig" as const;

export const RIG_2D_EXPRESSIONS = [
  "neutral",
  "happy",
  "warm",
  "focused",
  "thinking",
  "surprised",
  "sleepy",
  "alert",
] as const;
export type Rig2dExpression = (typeof RIG_2D_EXPRESSIONS)[number];

export const RIG_2D_MOUTH_VISEMES = ["closed", "aa", "ih", "ou", "ee", "oh"] as const;
export type Rig2dMouthViseme = (typeof RIG_2D_MOUTH_VISEMES)[number];

export const RIG_2D_LAYER_ROLES = [
  "base",
  "body",
  "eyes",
  "mouth",
  "brows",
  "hair",
  "accessory",
  "overlay",
] as const;
export type Rig2dLayerRole = (typeof RIG_2D_LAYER_ROLES)[number];

export const RIG_2D_THIRD_PARTY_ALLOWED_EXTENSIONS = [".png", ".webp"] as const;
export type Rig2dManifestSource = "third-party-anpack" | "bundled-internal";

export interface Rig2dCanvas {
  width: number;
  height: number;
}

export interface Rig2dLayer {
  id: string;
  asset: string;
  zIndex: number;
  anchorX: number;
  anchorY: number;
  opacity: number;
  role: Rig2dLayerRole;
}

export interface Rig2dBlinkFrames {
  open: string;
  half?: string;
  closed: string;
}

export interface Rig2dIdleBob {
  amplitudePx: number;
  periodSec: number;
  swayDeg?: number;
}

export interface Rig2dManifest {
  schemaVersion: 1;
  rigId: string;
  name: string;
  license?: string;
  canvas: Rig2dCanvas;
  layers: Rig2dLayer[];
  expressions: Partial<Record<Rig2dExpression, string>>;
  mouthVisemes: Record<Rig2dMouthViseme, string>;
  blinkFrames: Rig2dBlinkFrames;
  idleBob: Rig2dIdleBob;
}

export interface ValidateRig2dManifestOptions {
  /**
   * Origin of the manifest (default: `"third-party-anpack"` fail-closed).
   * Only `"bundled-internal"` with `rigId === "sample-2d-rig"` permits internal `.svg` paths.
   */
  source?: Rig2dManifestSource;
}

export type Rig2dManifestValidationResult =
  | { ok: true; value: Rig2dManifest; source: Rig2dManifestSource }
  | { ok: false; errors: string[]; source: Rig2dManifestSource };

const RIG_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LAYER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FORBIDDEN_PROTOCOL_RE = /(?:javascript|vbscript|data|file|http|https|blob|ftp):/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const INVALID_PATH_CHAR_RE = /[<>|"?*#]/;
const RASTER_ONLY_REL_PATH_RE = /^[a-zA-Z0-9._/-]+\.(?:png|webp)$/i;
const INTERNAL_BUNDLED_REL_PATH_RE = /^[a-zA-Z0-9._/-]+\.(?:png|webp|svg)$/i;
const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a single 2D rig sprite path strictly against URL schemes, path traversal,
 * absolute/drive paths, and the `workshopPack.ts:101` `.svg` ban for third-party `.anpack` rigs.
 */
export function validateRig2dAssetPath(
  rawPath: unknown,
  options: { allowInternalBundledSvg?: boolean } = {},
): { ok: true; normalized: string } | { ok: false; reason: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, reason: "Asset path must be a string." };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    return { ok: false, reason: "Asset path must be between 1 and 200 characters." };
  }
  if (hasControlChars(trimmed) || INVALID_PATH_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: `Asset path "${trimmed}" contains forbidden characters.` };
  }
  if (FORBIDDEN_PROTOCOL_RE.test(trimmed) || URL_SCHEME_RE.test(trimmed)) {
    return {
      ok: false,
      reason: `Asset path "${trimmed}" must not use a URL or script scheme (http:, https:, javascript:, data:, file:).`,
    };
  }
  const normalized = trimmed.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    WINDOWS_DRIVE_RE.test(normalized)
  ) {
    return { ok: false, reason: `Asset path "${trimmed}" must be a relative path inside the rig.` };
  }
  if (/%2e/i.test(normalized) || /%2f/i.test(normalized) || /%5c/i.test(normalized)) {
    return { ok: false, reason: `Asset path "${trimmed}" contains percent-encoded path traversal.` };
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        reason: `Asset path "${trimmed}" contains disallowed path traversal or empty segment.`,
      };
    }
  }

  const lower = normalized.toLowerCase();
  if (lower.endsWith(".svg")) {
    if (options.allowInternalBundledSvg !== true) {
      return {
        ok: false,
        reason: `Asset path "${trimmed}" rejected: .svg is banned in third-party .anpack 2D rigs (workshopPack.ts:101); use .png or .webp raster sprites only.`,
      };
    }
    if (!INTERNAL_BUNDLED_REL_PATH_RE.test(normalized)) {
      return { ok: false, reason: `Bundled asset path "${trimmed}" has invalid characters.` };
    }
    return { ok: true, normalized };
  }

  if (!RASTER_ONLY_REL_PATH_RE.test(normalized)) {
    return {
      ok: false,
      reason: `Asset path "${trimmed}" rejected: only safe relative .png or .webp raster sprites are allowed.`,
    };
  }
  return { ok: true, normalized };
}

function findForbiddenPrototypeKeys(value: unknown, path = "$", out: string[] = [], depth = 0): string[] {
  if (depth > 16 || value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findForbiddenPrototypeKeys(value[i], `${path}[${i}]`, out, depth + 1);
    }
    return out;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      out.push(`${path}.${key}: forbidden prototype-pollution key "${key}".`);
    } else {
      findForbiddenPrototypeKeys(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        out,
        depth + 1,
      );
    }
  }
  return out;
}

function buildAssetPathSchema(allowInternalBundledSvg: boolean) {
  return z.string().superRefine((val, ctx) => {
    const check = validateRig2dAssetPath(val, { allowInternalBundledSvg });
    if (!check.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.reason,
      });
    }
  }).transform((val) => val.trim().replace(/\\/g, "/"));
}

function buildRig2dManifestZodSchema(allowInternalBundledSvg: boolean) {
  const assetSchema = buildAssetPathSchema(allowInternalBundledSvg);

  const layerSchema = z.object({
    id: z.string().regex(LAYER_ID_RE, "Layer id must be 1..64 safe alphanumeric/dash/underscore chars."),
    asset: assetSchema,
    zIndex: z.number().int().min(-100).max(100),
    anchorX: z.number().min(0).max(1).default(0.5),
    anchorY: z.number().min(0).max(1).default(0.5),
    opacity: z.number().min(0).max(1).default(1),
    role: z.enum(RIG_2D_LAYER_ROLES).default("overlay"),
  }).strict();

  const expressionsShape = Object.fromEntries(
    RIG_2D_EXPRESSIONS.map((expr) => [expr, assetSchema.optional()]),
  ) as Record<Rig2dExpression, z.ZodOptional<typeof assetSchema>>;

  const mouthVisemesShape = Object.fromEntries(
    RIG_2D_MOUTH_VISEMES.map((vis) => [vis, assetSchema]),
  ) as Record<Rig2dMouthViseme, typeof assetSchema>;

  return z.object({
    schemaVersion: z.literal(RIG_2D_SCHEMA_VERSION),
    rigId: z.string().regex(RIG_ID_RE, "rigId must match /^[a-z0-9][a-z0-9_-]{0,63}$/."),
    name: z.string().min(1).max(80),
    license: z.string().min(1).max(64).optional(),
    canvas: z
      .object({
        width: z.number().int().min(64).max(4096),
        height: z.number().int().min(64).max(4096),
      })
      .strict(),
    layers: z.array(layerSchema).min(1).max(64),
    expressions: z.object(expressionsShape).strict(),
    mouthVisemes: z.object(mouthVisemesShape).strict(),
    blinkFrames: z
      .object({
        open: assetSchema,
        half: assetSchema.optional(),
        closed: assetSchema,
      })
      .strict(),
    idleBob: z
      .object({
        amplitudePx: z.number().min(0).max(32),
        periodSec: z.number().min(0.5).max(12),
        swayDeg: z.number().min(0).max(12).optional(),
      })
      .strict(),
  }).strict();
}

const THIRD_PARTY_RIG_SCHEMA = buildRig2dManifestZodSchema(false);
const BUNDLED_INTERNAL_RIG_SCHEMA = buildRig2dManifestZodSchema(true);

/**
 * Strictly validates a canonical MIT 2D rig manifest (`schemaVersion: 1`).
 *
 * Defaults to `source: "third-party-anpack"`, strictly banning `.svg`, URL schemes,
 * traversal, and prototype-pollution keys. Only the internal bundled `sample-2d-rig`
 * validated with `{ source: "bundled-internal" }` may reference internal `.svg` sprites.
 */
export function validateRig2dManifest(
  input: unknown,
  options: ValidateRig2dManifestOptions = {},
): Rig2dManifestValidationResult {
  const source: Rig2dManifestSource = options.source ?? "third-party-anpack";
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      source,
      errors: ["Rig manifest must be a plain JSON object."],
    };
  }

  const protoViolations = findForbiddenPrototypeKeys(input);
  if (protoViolations.length > 0) {
    return { ok: false, source, errors: protoViolations };
  }

  const rawRigId = (input as Record<string, unknown>)["rigId"];
  const allowInternalSvg =
    source === "bundled-internal" && rawRigId === BUNDLED_SAMPLE_2D_RIG_ID;

  const schema = allowInternalSvg ? BUNDLED_INTERNAL_RIG_SCHEMA : THIRD_PARTY_RIG_SCHEMA;
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      source,
      errors: parsed.error.issues.map((issue) => {
        const pathStr = issue.path.length > 0 ? issue.path.join(".") : "$";
        return `${pathStr}: ${issue.message}`;
      }),
    };
  }

  // Ensure layer IDs are unique.
  const seenIds = new Set<string>();
  for (const layer of parsed.data.layers) {
    if (seenIds.has(layer.id)) {
      return {
        ok: false,
        source,
        errors: [`layers: duplicate layer id "${layer.id}".`],
      };
    }
    seenIds.add(layer.id);
  }

  return {
    ok: true,
    source,
    value: parsed.data as Rig2dManifest,
  };
}

/**
 * Converts a canonical `Rig2dManifest` (`schemaVersion: 1`) into Desktop `Canvas2DAvatarRenderer`'s
 * `LayeredSpriteRigManifest` so Desktop GPU-Yield, PWA, and Mobile execute from one shared contract.
 */
export function toLayeredSpriteRigManifest(rig: Rig2dManifest): LayeredSpriteRigManifest {
  const mapRole = (role: Rig2dLayerRole): SpriteLayerSpec["role"] => {
    if (
      role === "base" ||
      role === "body" ||
      role === "eyes" ||
      role === "mouth" ||
      role === "brows" ||
      role === "overlay"
    ) {
      return role;
    }
    return "overlay";
  };

  return {
    version: 1,
    name: rig.name,
    width: rig.canvas.width,
    height: rig.canvas.height,
    layers: rig.layers.map((layer) => ({
      id: layer.id,
      asset: layer.asset,
      zIndex: layer.zIndex,
      anchorX: layer.anchorX,
      anchorY: layer.anchorY,
      opacity: layer.opacity,
      role: mapRole(layer.role),
    })),
    visemeAssets: {
      closed: rig.mouthVisemes.closed,
      A: rig.mouthVisemes.aa,
      I: rig.mouthVisemes.ih,
      U: rig.mouthVisemes.ou,
      E: rig.mouthVisemes.ee,
      O: rig.mouthVisemes.oh,
    },
    blinkEyeAsset: rig.blinkFrames.closed,
    moodOverlays: {
      ...(rig.expressions.neutral ? { neutral: rig.expressions.neutral } : {}),
      ...(rig.expressions.happy ? { happy: rig.expressions.happy } : {}),
      ...(rig.expressions.thinking ? { thinking: rig.expressions.thinking } : {}),
      ...(rig.expressions.alert ? { worried: rig.expressions.alert } : {}),
      ...(rig.expressions.warm ? { excited: rig.expressions.warm } : {}),
      ...(rig.expressions.focused ? { smug: rig.expressions.focused } : {}),
      ...(rig.expressions.surprised ? { surprised: rig.expressions.surprised } : {}),
      ...(rig.expressions.sleepy ? { sad: rig.expressions.sleepy } : {}),
    },
  };
}

/**
 * Lifts a legacy `LayeredSpriteRigManifest` (such as the bundled internal `sample-2d-rig`)
 * into a validated canonical `Rig2dManifest` (`schemaVersion: 1`).
 */
export function fromLayeredSpriteRigManifest(
  legacy: LayeredSpriteRigManifest,
  options: {
    rigId: string;
    license?: string;
    idleBob?: Rig2dIdleBob;
    source?: Rig2dManifestSource;
  },
): Rig2dManifest {
  const eyeLayer = legacy.layers.find((l) => l.role === "eyes");
  const mouthLayer = legacy.layers.find((l) => l.role === "mouth");
  const firstLayerAsset = legacy.layers[0]?.asset ?? "layers/base.png";
  const fallbackMouth = legacy.visemeAssets.closed ?? mouthLayer?.asset ?? firstLayerAsset;
  const fallbackEyeOpen = eyeLayer?.asset ?? firstLayerAsset;
  const fallbackEyeClosed = legacy.blinkEyeAsset ?? fallbackEyeOpen;
  const exprNeutral = legacy.moodOverlays.neutral;

  const candidate: Rig2dManifest = {
    schemaVersion: 1,
    rigId: options.rigId,
    name: legacy.name,
    ...(options.license ? { license: options.license } : {}),
    canvas: {
      width: legacy.width,
      height: legacy.height,
    },
    layers: legacy.layers.map((l) => ({
      id: l.id,
      asset: l.asset,
      zIndex: l.zIndex,
      anchorX: l.anchorX,
      anchorY: l.anchorY,
      opacity: l.opacity,
      role: l.role,
    })),
    expressions: {
      ...(exprNeutral ? { neutral: exprNeutral } : {}),
      ...(legacy.moodOverlays.happy ? { happy: legacy.moodOverlays.happy } : {}),
      ...(legacy.moodOverlays.excited ?? legacy.moodOverlays.happy
        ? { warm: legacy.moodOverlays.excited ?? legacy.moodOverlays.happy }
        : {}),
      ...(legacy.moodOverlays.smug ?? legacy.moodOverlays.thinking
        ? { focused: legacy.moodOverlays.smug ?? legacy.moodOverlays.thinking }
        : {}),
      ...(legacy.moodOverlays.thinking ? { thinking: legacy.moodOverlays.thinking } : {}),
      ...(legacy.moodOverlays.surprised ? { surprised: legacy.moodOverlays.surprised } : {}),
      ...(legacy.moodOverlays.sad ?? exprNeutral
        ? { sleepy: legacy.moodOverlays.sad ?? exprNeutral }
        : {}),
      ...(legacy.moodOverlays.worried ?? legacy.moodOverlays.surprised
        ? { alert: legacy.moodOverlays.worried ?? legacy.moodOverlays.surprised }
        : {}),
    },
    mouthVisemes: {
      closed: legacy.visemeAssets.closed ?? fallbackMouth,
      aa: legacy.visemeAssets.A ?? fallbackMouth,
      ih: legacy.visemeAssets.I ?? fallbackMouth,
      ou: legacy.visemeAssets.U ?? fallbackMouth,
      ee: legacy.visemeAssets.E ?? fallbackMouth,
      oh: legacy.visemeAssets.O ?? fallbackMouth,
    },
    blinkFrames: {
      open: fallbackEyeOpen,
      closed: fallbackEyeClosed,
    },
    idleBob: options.idleBob ?? {
      amplitudePx: 3.5,
      periodSec: 3.6,
      swayDeg: 1.8,
    },
  };

  const validated = validateRig2dManifest(candidate, {
    source: options.source ?? "third-party-anpack",
  });
  if (!validated.ok) {
    throw new Error(`Invalid 2D rig manifest "${options.rigId}": ${validated.errors.join("; ")}`);
  }
  return validated.value;
}
