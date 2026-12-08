import type { Rig2dManifest, Rig2dManifestSource } from "./rig2dSchema.ts";

/**
 * Pure renderer/preload/main-safe IPC contracts and schema types for Phase 6 (`EM-9`):
 * Creator-Grade 3D/2D Avatar Studio & 1-Click Data-Only MIT `.anpack` Workbench.
 *
 * Open-Core Invariant (§4): 100% MIT Community FREE — zero supporter/paywall gates.
 * Preload Invariant: ZERO `node:*`, `electron`, `Buffer`, or DOM globals so `src/preload/*`
 * imports types only and emits ZERO `out/preload/chunks/`.
 */

export const AVATAR_STUDIO_IPC_CHANNELS = {
  inspectSource: "settings:avatar-studio-inspect",
  exportAnpack: "settings:avatar-studio-export",
  validateAnpack: "settings:avatar-studio-validate",
  setStageContextYield: "settings:avatar-studio-stage-yield",
  getStageContextYieldStatus: "settings:avatar-studio-stage-yield-status",
} as const;

export type AvatarStudioIpcChannel =
  (typeof AVATAR_STUDIO_IPC_CHANNELS)[keyof typeof AVATAR_STUDIO_IPC_CHANNELS];

export type AvatarStudioSourceFormat = "vrm" | "pmx" | "glb" | "rig2d";
export type AvatarStudioMode = "3d" | "2d";

export const AVATAR_STUDIO_VRAM_TIERS = ["8gb", "12gb", "16gb", "24gb", "32gb"] as const;
export type AvatarStudioVramTier = (typeof AVATAR_STUDIO_VRAM_TIERS)[number];

export type AvatarStudioBudgetStatus = "pass" | "warn" | "over-budget";

export const AVATAR_STUDIO_VISEMES = ["aa", "ih", "ou", "ee", "oh"] as const;
export type AvatarStudioViseme = (typeof AVATAR_STUDIO_VISEMES)[number];

export const AVATAR_STUDIO_EXPRESSIONS = [
  "neutral",
  "happy",
  "warm",
  "focused",
  "thinking",
  "surprised",
  "sleepy",
  "alert",
] as const;
export type AvatarStudioExpression = (typeof AVATAR_STUDIO_EXPRESSIONS)[number];

export const AVATAR_STUDIO_EMOTES = [
  "wave",
  "nod",
  "cheer",
  "think",
  "shrug",
  "bow",
  "point",
] as const;
export type AvatarStudioEmote = (typeof AVATAR_STUDIO_EMOTES)[number];

export interface AvatarStudioCortanaPreset {
  enabled: boolean;
  tintHex: string;
  fresnelPower: number;
  rimIntensity: number;
  scanlineDensity: number;
  scanlineSpeed: number;
  baseOpacity: number;
  showFootRing: boolean;
  showDataMotes: boolean;
}

export const DEFAULT_AVATAR_STUDIO_CORTANA_PRESET: Readonly<AvatarStudioCortanaPreset> = {
  enabled: false,
  tintHex: "#38e0ff",
  fresnelPower: 2.4,
  rimIntensity: 1.35,
  scanlineDensity: 52,
  scanlineSpeed: 3.2,
  baseOpacity: 0.48,
  showFootRing: true,
  showDataMotes: true,
};

export interface AvatarStudioVramTierResult {
  tier: AvatarStudioVramTier;
  vramGb: number;
  status: AvatarStudioBudgetStatus;
  triangleStatus: AvatarStudioBudgetStatus;
  boneStatus: AvatarStudioBudgetStatus;
  textureStatus: AvatarStudioBudgetStatus;
  springChainStatus: AvatarStudioBudgetStatus;
  estimatedVramMb: number;
  vramBudgetMb: number;
  notes: string[];
}

export interface AvatarStudioBudgetDiagnostics {
  triangles: number;
  bones: number;
  textureMemoryMb: number;
  springChains: number;
  morphCount: number;
  materialCount: number;
  estimatedVramMb: number;
  recommendedMinTier: AvatarStudioVramTier | "over-32gb";
  tiers: Record<AvatarStudioVramTier, AvatarStudioVramTierResult>;
}

export interface AvatarStudioMappingMatch {
  sourceName: string;
  confidence: "exact" | "alias" | "heuristic" | "manual";
}

export interface AvatarStudioMappingOverrides {
  bones?: Record<string, string | null>;
  arkit52?: Record<string, string | null>;
  visemes?: Partial<Record<AvatarStudioViseme, string | null>>;
  expressions?: Partial<Record<AvatarStudioExpression, string | null>>;
}

export interface AvatarStudioAutoMapResult {
  ok: boolean;
  format: AvatarStudioSourceFormat;
  mode: AvatarStudioMode;
  name: string;
  specDetail: string;
  /** Canonical humanoid bone -> source bone match. */
  bones: Record<string, AvatarStudioMappingMatch>;
  /** Standard ARKit-52 blendshape -> source morph match. */
  arkit52: Record<string, AvatarStudioMappingMatch>;
  /** Standard Astra 5-vowel visemes (`aa`/`ih`/`ou`/`ee`/`oh`) -> source morph/asset match. */
  visemes: Partial<Record<AvatarStudioViseme, AvatarStudioMappingMatch>>;
  /** Standard Astra 8 expressions -> source morph/asset match. */
  expressions: Partial<Record<AvatarStudioExpression, AvatarStudioMappingMatch>>;
  /** Discovered toggleable outfit meshes / materials / 2D layers. */
  outfitTargets: string[];
  /** All source bone names discovered on the rig. */
  sourceBones: string[];
  /** All source morph/blendshape names discovered on the rig. */
  sourceMorphs: string[];
  unmappedSourceBones: string[];
  unmappedSourceMorphs: string[];
  arkitCoverageCount: number;
  arkitCoveragePct: number;
  visemeCoverageCount: number;
  expressionCoverageCount: number;
  budget: AvatarStudioBudgetDiagnostics;
  rig2dManifest?: Rig2dManifest;
  warnings: string[];
  errors: string[];
}

export interface AvatarStudioInspectRequest {
  /** Local filesystem path to a `.vrm`, `.pmx`, `.glb`, or 2D `rig.json` file. */
  filePath?: string;
  /** Optional inline format + names/metrics descriptor when inspecting in-memory data. */
  descriptor?: {
    format: AvatarStudioSourceFormat;
    name?: string;
    boneNames?: string[];
    morphNames?: string[];
    materialNames?: string[];
    meshNames?: string[];
    triangleCount?: number;
    textureMemoryMb?: number;
    springChainCount?: number;
    rig2dManifest?: unknown;
    rig2dSource?: Rig2dManifestSource;
  };
  overrides?: AvatarStudioMappingOverrides;
}

export interface AvatarStudioExportRequest {
  /** Target output directory for the exported data-only `.anpack` (MUST be outside sealed `dataDir`). */
  outDir: string;
  mode: AvatarStudioMode;
  id: string;
  name: string;
  version?: string;
  author: string;
  license?: string;
  description?: string;
  /** For 3D exports: local path to `.vrm`, `.pmx`, or `.glb` model file. */
  sourceModelPath?: string;
  /** For 3D exports: optional explicit model format when exporting stub/in-memory model bytes. */
  modelFormat?: "vrm" | "pmx" | "glb";
  /** For 2D exports: canonical `Rig2dManifest` (or bundled sample rig to rasterize to `.png`). */
  rig2dManifest?: Rig2dManifest;
  /** For 2D exports: optional map of relative sprite paths -> base64 PNG/WebP data (or RGBA descriptor). */
  rasterSpritesBase64?: Record<string, string>;
  /** For 2D exports: optional flag to rasterize bundled internal `sample-2d-rig` SVGs to `.png` ONLY. */
  useBundledSample2dRig?: boolean;
  /** Active Studio mapping overrides & presets persisted in `avatar-studio.json`. */
  mapping?: {
    bones?: Record<string, string>;
    arkit52?: Record<string, string>;
    visemes?: Partial<Record<AvatarStudioViseme, string>>;
    expressions?: Partial<Record<AvatarStudioExpression, string>>;
  };
  outfitToggles?: Record<string, boolean>;
  cortanaHologram?: AvatarStudioCortanaPreset;
  defaultExpression?: AvatarStudioExpression;
  emotePresets?: AvatarStudioEmote[];
}

export interface AvatarStudioExportResultView {
  ok: boolean;
  outDir: string;
  packId: string | null;
  mode: AvatarStudioMode | null;
  entryFile: string | null;
  filesWritten: string[];
  rasterizedSprites: string[];
  violations: string[];
  message: string;
}

export interface AvatarStudioStageYieldRequest {
  active: boolean;
  sessionId: string;
  reason?: string;
}

export interface AvatarStudioStageYieldState {
  active: boolean;
  mainStageYielded: boolean;
  activeSessions: string[];
  reason: string | null;
}

export interface AvatarStudioBridge {
  inspectSource(req: AvatarStudioInspectRequest): Promise<AvatarStudioAutoMapResult>;
  exportAnpack(req: AvatarStudioExportRequest): Promise<AvatarStudioExportResultView>;
  validateAnpack(packDir: string): Promise<AvatarStudioExportResultView>;
  setStageContextYield(req: AvatarStudioStageYieldRequest): Promise<AvatarStudioStageYieldState>;
  getStageContextYieldStatus(): Promise<AvatarStudioStageYieldState>;
}
