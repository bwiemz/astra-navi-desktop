import type { ShaderMaterial } from "@babylonjs/core/Materials/shaderMaterial";
import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";

/**
 * Pure type definitions for VRM MToon, Cortana Hologram, and MMD Anime shaders.
 */

export type RgbTuple = readonly [number, number, number];

export interface ResolvedMtoonParams {
  hasMtoon: boolean;
  baseColor: [number, number, number];
  alpha: number;
  shadeColor: [number, number, number];
  shadingShift: number;
  shadingShiftTextureScale: number;
  shadingToony: number;
  giEqualization: number;
  matcapColor: [number, number, number];
  parametricRimColor: [number, number, number];
  parametricRimFresnelPower: number;
  parametricRimLift: number;
  rimLightingMix: number;
  emissiveColor: [number, number, number];
  normalScale: number;
  outlineWidthMode: "none" | "worldCoordinates" | "screenCoordinates";
  outlineWidth: number;
  outlineColor: [number, number, number];
  outlineLightingMix: number;
  alphaMode: "OPAQUE" | "MASK" | "BLEND";
  alphaCutoff: number;
  doubleSided: boolean;
  transparentWithZWrite: boolean;
  /** MToon 1.0 render queue offset (`-9..9`, mapped to Babylon `alphaIndex`). */
  renderQueueOffsetNumber: number;
  /** MToon 1.0 UV animation speeds (cycles/sec for scroll X/Y and rad/sec for rotation). */
  uvAnimationScrollX: number;
  uvAnimationScrollY: number;
  uvAnimationRotation: number;
  /** Enables cornea/iris catchlight parallax offset driven by live gaze + view direction (`EM-1B`). */
  eyeHighlightParallax: boolean;
  /** Maximum UV parallax offset magnitude for anime eye catchlights (`[0..0.12]`). */
  eyeHighlightStrength: number;
}

export interface EyeHighlightParallaxResult {
  offsetX: number;
  offsetY: number;
  intensity: number;
}

export interface MtoonLightingUniforms {
  lightDir: RgbTuple;
  lightColor: RgbTuple;
  ambientColor: RgbTuple;
}

export interface CortanaHologramOptions {
  /** Primary RGB hologram tint in `[0..1]` (default Cortana cyan `[0.22, 0.88, 1.0]`). */
  tintColor?: RgbTuple;
  /** Optional `#rrggbb` tint color (overrides `tintColor` when valid). */
  tintHex?: string;
  /** Fresnel exponent controlling rim sharpness (default `2.4`). */
  fresnelPower?: number;
  /** Rim glow intensity multiplier (default `1.35`). */
  rimIntensity?: number;
  /** World-space horizontal scanline spatial frequency (default `52`). */
  scanlineDensity?: number;
  /** Animated scanline scroll speed in rad/sec (default `3.2`). */
  scanlineSpeed?: number;
  /** Base translucent interior opacity `[0.15..0.92]` (default `0.48`). */
  baseOpacity?: number;
  /** Whether to project the dual holographic pedestal rings beneath the avatar (default `true`). */
  showFootRing?: boolean;
  /** Whether to spawn the bounded 48 rising holographic data motes (default `true`). */
  showDataMotes?: boolean;
  /** Duration in seconds for the beam-in materialization sweep (default `0.75`). */
  beamInDurationSec?: number;
}

export interface ResolvedCortanaHologramOptions {
  tintColor: [number, number, number];
  fresnelPower: number;
  rimIntensity: number;
  scanlineDensity: number;
  scanlineSpeed: number;
  baseOpacity: number;
  showFootRing: boolean;
  showDataMotes: boolean;
  beamInDurationSec: number;
}

export interface CortanaFootRingHandle {
  readonly mesh: Mesh;
  readonly secondaryMesh: Mesh;
  readonly material: ShaderMaterial | StandardMaterial;
  readonly usesShaderMaterial: boolean;
  readonly ringCount: 2;
  update(timeSec: number, bounds: { centerX: number; centerY: number; height: number }, options: ResolvedCortanaHologramOptions): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export interface CortanaDataMotesHandle {
  readonly mesh: Mesh;
  readonly material: StandardMaterial;
  readonly moteCount: 48;
  readonly drawCalls: 1;
  readonly triangles: number;
  readonly positionsBuffer: Float32Array;
  update(
    timeSec: number,
    bounds: { centerX: number; centerY: number; height: number },
    options: ResolvedCortanaHologramOptions,
    reducedMotion?: boolean,
  ): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export interface CortanaHologramShaderState {
  enabled: boolean;
  attachedMaterialCount: number;
  footRingActive: boolean;
  dualRingsActive: boolean;
  pedestalRingCount: number;
  dataMotesActive: boolean;
  dataMoteCount: number;
  beamProgress: number;
  glitchIntensity: number;
  reducedMotion: boolean;
  options: ResolvedCortanaHologramOptions;
}

export type MmdAnimeMaterialRole = "face" | "eyes" | "hair" | "outfit" | "lash" | "holo";

export interface MmdAnimeShaderState {
  enabled: boolean;
  suppressedByHologram: boolean;
  attachedMaterialCount: number;
  eyeMaterialCount: number;
  rimLightScale: number;
  rimTint: [number, number, number];
}
