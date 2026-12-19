import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import type { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import type { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { Effect } from "@babylonjs/core/Materials/effect";
import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { ShaderMaterial } from "@babylonjs/core/Materials/shaderMaterial";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { CreateDisc } from "@babylonjs/core/Meshes/Builders/discBuilder";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { Scene } from "@babylonjs/core/scene";
import type { GltfMaterial } from "../../shared/vrm.ts";

/**
 * Single-Pass VRM MToon (`VRMC_materials_mtoon`) & Optional Cortana Hologram Shader Suite.
 *
 * - `VrmMtoonMaterialPlugin` injects true single-pass MToon shading (toon shade ramp,
 *   shade/shift/matcap/rim textures, parametric Fresnel rim, GI equalization, and live
 *   scene light sync) directly into Babylon `StandardMaterial` so GPU skinning, 256 facial
 *   morph targets, normal maps, and alpha modes all stay 100% intact.
 * - `createSinglePassMtoonShaderMaterial` provides a standalone Babylon `ShaderMaterial`
 *   builder with graceful fallback for headless/mock renderers.
 * - `CortanaHologramPlugin` & `CortanaHologramController` layer translucent cyan/configurable
 *   Fresnel rim glow, animated horizontal scanlines, and a floating holographic foot-ring
 *   projection onto BOTH PMX (`MmdStandardMaterial`) and VRM/GLB (`StandardMaterial`) rigs.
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

const EYE_HIGHLIGHT_MAT_RE = /(?:eye|iris|cornea|pupil|hitomi|目|瞳)/i;
const EYE_EXCLUDE_MAT_RE = /(?:lash|brow|lid|white|sclera|shadow|まつ|眉|白目)/i;

/** Detects eye/iris/cornea materials eligible for automatic MToon eye-highlight parallax (`EM-1B`). */
export function isEyeHighlightMaterialName(name: string | undefined): boolean {
  if (!name) return false;
  return EYE_HIGHLIGHT_MAT_RE.test(name) && !EYE_EXCLUDE_MAT_RE.test(name);
}

/**
 * Pure zero-allocation-friendly computation of cornea catchlight UV parallax offset from
 * normalized gaze `(gazeX, gazeY)` and camera/head view angle `(viewYawRad, viewPitchRad)`.
 */
export function computeEyeHighlightParallax(
  gazeX: number,
  gazeY: number,
  viewYawRad = 0,
  viewPitchRad = 0,
  strength = 0.045,
  out?: EyeHighlightParallaxResult,
): EyeHighlightParallaxResult {
  const s = clamp(finiteOr(strength, 0.045), 0, 0.12);
  const gx = clamp(finiteOr(gazeX, 0), -1, 1);
  const gy = clamp(finiteOr(gazeY, 0), -1, 1);
  const vy = clamp(finiteOr(viewYawRad, 0), -1.2, 1.2);
  const vp = clamp(finiteOr(viewPitchRad, 0), -1.0, 1.0);
  const ox = clamp((gx * 0.65 - vy * 0.45) * s, -0.12, 0.12);
  const oy = clamp((gy * 0.65 + vp * 0.45) * s, -0.12, 0.12);
  const mag = Math.min(1, Math.hypot(gx, gy) * 0.45 + Math.hypot(vy, vp) * 0.35);
  const intensity = clamp(0.65 + mag * 0.35, 0.4, 1.0);
  if (out) {
    out.offsetX = ox;
    out.offsetY = oy;
    out.intensity = intensity;
    return out;
  }
  return { offsetX: ox, offsetY: oy, intensity };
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

/** Fixed bounded rising holographic mote count (`EM-1B`: 48 motes, 1 draw call, zero particle bloat). */
export const CORTANA_MOTE_COUNT = 48 as const;

export const DEFAULT_CORTANA_HOLOGRAM_OPTIONS: Readonly<ResolvedCortanaHologramOptions> = {
  tintColor: [0.22, 0.88, 1.0],
  fresnelPower: 2.4,
  rimIntensity: 1.35,
  scanlineDensity: 52,
  scanlineSpeed: 3.2,
  baseOpacity: 0.48,
  showFootRing: true,
  showDataMotes: true,
  beamInDurationSec: 0.75,
};

function finiteOr(val: unknown, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function clamp01(val: unknown, fallback: number): number {
  return clamp(finiteOr(val, fallback), 0, 1);
}

function sanitizeRgb(rgb: RgbTuple | undefined, fallback: RgbTuple): [number, number, number] {
  if (!rgb || rgb.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [
    clamp01(rgb[0], fallback[0]),
    clamp01(rgb[1], fallback[1]),
    clamp01(rgb[2], fallback[2]),
  ];
}

/** Parses `#rgb` or `#rrggbb` into normalized `[r, g, b]` in `[0..1]`, or returns null if invalid. */
export function parseHexRgb(hex: string): [number, number, number] | null {
  const trimmed = hex.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (short && short[1]) {
    const [r, g, b] = short[1].split("").map((ch) => parseInt(ch + ch, 16) / 255);
    return [r ?? 0.22, g ?? 0.88, b ?? 1];
  }
  const full = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (full && full[1]) {
    const r = parseInt(full[1].slice(0, 2), 16) / 255;
    const g = parseInt(full[1].slice(2, 4), 16) / 255;
    const b = parseInt(full[1].slice(4, 6), 16) / 255;
    return [r, g, b];
  }
  return null;
}

/** Normalizes optional Cortana Hologram Shader settings safely. */
export function resolveCortanaHologramOptions(
  options: CortanaHologramOptions = {},
): ResolvedCortanaHologramOptions {
  const fromHex = typeof options.tintHex === "string" ? parseHexRgb(options.tintHex) : null;
  const tintColor = fromHex ?? sanitizeRgb(options.tintColor, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.tintColor);
  return {
    tintColor,
    fresnelPower: clamp(
      finiteOr(options.fresnelPower, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.fresnelPower),
      0.5,
      8,
    ),
    rimIntensity: clamp(
      finiteOr(options.rimIntensity, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.rimIntensity),
      0.2,
      3,
    ),
    scanlineDensity: clamp(
      finiteOr(options.scanlineDensity, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.scanlineDensity),
      8,
      180,
    ),
    scanlineSpeed: clamp(
      finiteOr(options.scanlineSpeed, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.scanlineSpeed),
      0,
      20,
    ),
    baseOpacity: clamp(
      finiteOr(options.baseOpacity, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.baseOpacity),
      0.15,
      0.92,
    ),
    showFootRing: options.showFootRing ?? DEFAULT_CORTANA_HOLOGRAM_OPTIONS.showFootRing,
    showDataMotes: options.showDataMotes ?? DEFAULT_CORTANA_HOLOGRAM_OPTIONS.showDataMotes,
    beamInDurationSec: clamp(
      finiteOr(options.beamInDurationSec, DEFAULT_CORTANA_HOLOGRAM_OPTIONS.beamInDurationSec),
      0.1,
      4.0,
    ),
  };
}

/** Resolves all `VRMC_materials_mtoon` and glTF PBR fields into clamped single-pass MToon uniforms. */
export function resolveMtoonMaterialConfig(gm?: GltfMaterial): ResolvedMtoonParams {
  const factor = gm?.pbrMetallicRoughness?.baseColorFactor;
  const baseColor: [number, number, number] = factor
    ? [clamp01(factor[0], 1), clamp01(factor[1], 1), clamp01(factor[2], 1)]
    : [1, 1, 1];
  const alpha = factor ? clamp01(factor[3], 1) : 1;
  const mtoon = gm?.extensions?.VRMC_materials_mtoon;
  const hasMtoon = mtoon !== undefined;

  const shadeColor = sanitizeRgb(
    mtoon?.shadeColorFactor,
    hasMtoon ? [0.78, 0.76, 0.84] : [0.72, 0.72, 0.78],
  );
  const matcapColor = sanitizeRgb(mtoon?.matcapFactor, [1, 1, 1]);
  const parametricRimColor = sanitizeRgb(
    mtoon?.parametricRimColorFactor,
    hasMtoon ? [0.06, 0.08, 0.12] : [0.04, 0.05, 0.08],
  );
  const emissiveColor = sanitizeRgb(gm?.emissiveFactor, [0, 0, 0]);
  const outlineColor = sanitizeRgb(mtoon?.outlineColorFactor, [0.11, 0.12, 0.23]);
  const outlineWidthMode = mtoon?.outlineWidthMode ?? "none";
  const rawOutline = finiteOr(mtoon?.outlineWidthFactor, 0);
  const outlineWidth =
    outlineWidthMode === "none"
      ? 0
      : outlineWidthMode === "screenCoordinates"
        ? clamp(rawOutline * 0.5, 0, 0.06)
        : clamp(rawOutline, 0, 0.08);

  return {
    hasMtoon,
    baseColor,
    alpha,
    shadeColor,
    shadingShift: clamp(finiteOr(mtoon?.shadingShiftFactor, 0), -1, 1),
    shadingShiftTextureScale: clamp(finiteOr(mtoon?.shadingShiftTexture?.scale, 1), -4, 4),
    shadingToony: clamp(finiteOr(mtoon?.shadingToonyFactor, 0.9), 0, 1),
    giEqualization: clamp(finiteOr(mtoon?.giEqualizationFactor, 0.9), 0, 1),
    matcapColor,
    parametricRimColor,
    parametricRimFresnelPower: clamp(finiteOr(mtoon?.parametricRimFresnelPowerFactor, 5), 0.01, 100),
    parametricRimLift: clamp(finiteOr(mtoon?.parametricRimLiftFactor, 0), -1, 1),
    rimLightingMix: clamp(finiteOr(mtoon?.rimLightingMixFactor, 1), 0, 1),
    emissiveColor,
    normalScale: clamp(finiteOr(gm?.normalTexture?.scale, 1), 0, 4),
    outlineWidthMode,
    outlineWidth,
    outlineColor,
    outlineLightingMix: clamp(finiteOr(mtoon?.outlineLightingMixFactor, 1), 0, 1),
    alphaMode: gm?.alphaMode ?? "OPAQUE",
    alphaCutoff: clamp(finiteOr(gm?.alphaCutoff, 0.5), 0, 1),
    doubleSided: gm?.doubleSided === true,
    transparentWithZWrite: mtoon?.transparentWithZWrite === true,
    renderQueueOffsetNumber: Math.trunc(clamp(finiteOr(mtoon?.renderQueueOffsetNumber, 0), -9, 9)),
    uvAnimationScrollX: clamp(finiteOr(mtoon?.uvAnimationScrollXSpeedFactor, 0), -10, 10),
    uvAnimationScrollY: clamp(finiteOr(mtoon?.uvAnimationScrollYSpeedFactor, 0), -10, 10),
    uvAnimationRotation: clamp(finiteOr(mtoon?.uvAnimationRotationSpeedFactor, 0), -12, 12),
    eyeHighlightParallax: isEyeHighlightMaterialName(gm?.name),
    eyeHighlightStrength: isEyeHighlightMaterialName(gm?.name) ? 0.045 : 0,
  };
}

// --- Standalone GLSL Shaders (registered on Effect.ShadersStore) -----------

export const VRM_MTOON_VERTEX_GLSL = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
attribute vec2 uv;
uniform mat4 world;
uniform mat4 view;
uniform mat4 worldViewProjection;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
void main(void) {
  vec4 wp = world * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(world) * normal);
  vUv = uv;
  gl_Position = worldViewProjection * vec4(position, 1.0);
}
`;

export const VRM_MTOON_FRAGMENT_GLSL = `
precision highp float;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
uniform mat4 view;
uniform vec3 cameraPosition;
uniform vec3 uBaseColor;
uniform float uAlpha;
uniform float uAlphaCutoff;
uniform vec3 uShadeColor;
uniform vec4 uShadingParams;
uniform vec3 uRimColor;
uniform vec3 uRimParams;
uniform vec3 uMatcapColor;
uniform vec3 uEmissiveColor;
uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uAmbientColor;
uniform float uHasBaseTex;
uniform float uHasShadeTex;
uniform float uHasEmissiveTex;
uniform float uHasMatcapTex;
uniform float uHasRimTex;
uniform sampler2D uBaseTex;
uniform sampler2D uShadeTex;
uniform sampler2D uEmissiveTex;
uniform sampler2D uMatcapTex;
uniform sampler2D uRimTex;
void main(void) {
  vec4 baseSample = uHasBaseTex > 0.5 ? texture2D(uBaseTex, vUv) : vec4(1.0);
  float alpha = baseSample.a * uAlpha;
  if (uAlphaCutoff > 0.001 && alpha < uAlphaCutoff) discard;
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(-uLightDir);
  float NdotL = dot(N, L);
  float feather = max(0.001, 1.0 - clamp(uShadingParams.y, 0.0, 1.0));
  float shading = clamp((NdotL - (uShadingParams.x - feather)) / (2.0 * feather), 0.0, 1.0);
  vec3 litCol = baseSample.rgb * uBaseColor;
  vec3 shadeSample = uHasShadeTex > 0.5 ? texture2D(uShadeTex, vUv).rgb : litCol;
  vec3 shadeCol = shadeSample * uShadeColor;
  vec3 lightCol = max(uLightColor, vec3(0.08));
  vec3 gi = mix(uAmbientColor, vec3(dot(uAmbientColor, vec3(0.3333))), uShadingParams.z);
  vec3 col = mix(shadeCol, litCol, shading) * (lightCol + gi * 0.55);
  if (uHasMatcapTex > 0.5) {
    vec3 viewN = normalize((view * vec4(N, 0.0)).xyz);
    vec2 mcUv = clamp(viewN.xy * 0.5 + 0.5, 0.001, 0.999);
    col += texture2D(uMatcapTex, mcUv).rgb * uMatcapColor;
  }
  float rimDot = clamp(1.0 - abs(dot(V, N)) + uRimParams.y, 0.0, 1.0);
  vec3 rim = uRimColor * pow(rimDot, max(0.01, uRimParams.x)) * uRimParams.z;
  if (uHasRimTex > 0.5) rim *= texture2D(uRimTex, vUv).rgb;
  col += rim * mix(vec3(1.0), lightCol + gi, uShadingParams.w);
  vec3 em = uEmissiveColor;
  if (uHasEmissiveTex > 0.5) em += texture2D(uEmissiveTex, vUv).rgb;
  col += em;
  gl_FragColor = vec4(clamp(col, 0.0, 1.5), alpha);
}
`;

export const CORTANA_FOOT_RING_VERTEX_GLSL = `
precision highp float;
attribute vec3 position;
attribute vec2 uv;
uniform mat4 worldViewProjection;
varying vec2 vUv;
void main(void) {
  vUv = uv;
  gl_Position = worldViewProjection * vec4(position, 1.0);
}
`;

export const CORTANA_FOOT_RING_FRAGMENT_GLSL = `
precision highp float;
varying vec2 vUv;
uniform float uTime;
uniform vec3 uTintColor;
uniform float uIntensity;
void main(void) {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  float angle = atan(p.y, p.x);
  float outerRing = exp(-pow((r - 0.84) / 0.045, 2.0));
  float midRing = exp(-pow((r - 0.62) / 0.025, 2.0)) * (0.65 + 0.35 * sin(angle * 12.0 + uTime * 1.8));
  float innerCore = smoothstep(0.55, 0.0, r) * 0.32;
  float sweep = 0.72 + 0.28 * sin(angle * 4.0 - uTime * 2.4);
  float pulse = 0.88 + 0.12 * sin(uTime * 3.1);
  float radialFade = smoothstep(1.0, 0.72, r);
  float energy = (outerRing * 1.15 * sweep + midRing * 0.78 + innerCore) * pulse * radialFade * uIntensity;
  vec3 col = uTintColor * (1.1 + outerRing * 0.55);
  gl_FragColor = vec4(col, clamp(energy, 0.0, 0.92));
}
`;

// --- Opt-In WebGPU WGSL Shaders (`EM-1B` Babylon v9 `WebGPUShaderProcessorWGSL` path) ---

export const VRM_MTOON_VERTEX_WGSL = `
attribute position: vec3f;
attribute normal: vec3f;
attribute uv: vec2f;
uniform world: mat4x4f;
uniform view: mat4x4f;
uniform worldViewProjection: mat4x4f;
varying vWorldPos: vec3f;
varying vWorldNormal: vec3f;
varying vUv: vec2f;

@vertex
fn main(input : VertexInputs) -> FragmentInputs {
  let wp = uniforms.world * vec4f(vertexInputs.position, 1.0);
  vertexOutputs.vWorldPos = wp.xyz;
  vertexOutputs.vWorldNormal = normalize((uniforms.world * vec4f(vertexInputs.normal, 0.0)).xyz);
  vertexOutputs.vUv = vertexInputs.uv;
  vertexOutputs.position = uniforms.worldViewProjection * vec4f(vertexInputs.position, 1.0);
}
`;

export const VRM_MTOON_FRAGMENT_WGSL = `
varying vWorldPos: vec3f;
varying vWorldNormal: vec3f;
varying vUv: vec2f;
uniform view: mat4x4f;
uniform cameraPosition: vec3f;
uniform uBaseColor: vec3f;
uniform uAlpha: f32;
uniform uAlphaCutoff: f32;
uniform uShadeColor: vec3f;
uniform uShadingParams: vec4f;
uniform uRimColor: vec3f;
uniform uRimParams: vec3f;
uniform uMatcapColor: vec3f;
uniform uEmissiveColor: vec3f;
uniform uLightDir: vec3f;
uniform uLightColor: vec3f;
uniform uAmbientColor: vec3f;
uniform uHasBaseTex: f32;
uniform uHasShadeTex: f32;
uniform uHasEmissiveTex: f32;
uniform uHasMatcapTex: f32;
uniform uHasRimTex: f32;
var uBaseTexSampler: sampler;
var uBaseTex: texture_2d<f32>;
var uShadeTexSampler: sampler;
var uShadeTex: texture_2d<f32>;
var uEmissiveTexSampler: sampler;
var uEmissiveTex: texture_2d<f32>;
var uMatcapTexSampler: sampler;
var uMatcapTex: texture_2d<f32>;
var uRimTexSampler: sampler;
var uRimTex: texture_2d<f32>;

@fragment
fn main(input : FragmentInputs) -> FragmentOutputs {
  let uv = fragmentInputs.vUv;
  let N = normalize(fragmentInputs.vWorldNormal);
  // Sample textures in uniform control flow BEFORE any non-uniform alpha-test discard
  // so WebGPU/Tint derivative uniformity analysis passes cleanly without diagnostics disabled.
  var baseSample = vec4f(1.0, 1.0, 1.0, 1.0);
  if (uniforms.uHasBaseTex > 0.5) {
    baseSample = textureSample(uBaseTex, uBaseTexSampler, uv);
  }
  var shadeTexRgb = vec3f(1.0, 1.0, 1.0);
  if (uniforms.uHasShadeTex > 0.5) {
    shadeTexRgb = textureSample(uShadeTex, uShadeTexSampler, uv).rgb;
  }
  var matcapRgb = vec3f(0.0, 0.0, 0.0);
  if (uniforms.uHasMatcapTex > 0.5) {
    let viewN = normalize((uniforms.view * vec4f(N, 0.0)).xyz);
    let mcUv = clamp(viewN.xy * 0.5 + vec2f(0.5, 0.5), vec2f(0.001, 0.001), vec2f(0.999, 0.999));
    matcapRgb = textureSample(uMatcapTex, uMatcapTexSampler, mcUv).rgb * uniforms.uMatcapColor;
  }
  var rimMaskRgb = vec3f(1.0, 1.0, 1.0);
  if (uniforms.uHasRimTex > 0.5) {
    rimMaskRgb = textureSample(uRimTex, uRimTexSampler, uv).rgb;
  }
  var emissiveTexRgb = vec3f(0.0, 0.0, 0.0);
  if (uniforms.uHasEmissiveTex > 0.5) {
    emissiveTexRgb = textureSample(uEmissiveTex, uEmissiveTexSampler, uv).rgb;
  }

  let alpha = baseSample.a * uniforms.uAlpha;
  if (uniforms.uAlphaCutoff > 0.001 && alpha < uniforms.uAlphaCutoff) {
    discard;
  }

  let V = normalize(uniforms.cameraPosition - fragmentInputs.vWorldPos);
  let L = normalize(-uniforms.uLightDir);
  let ndotl = dot(N, L);
  let feather = max(0.001, 1.0 - clamp(uniforms.uShadingParams.y, 0.0, 1.0));
  let shading = clamp((ndotl - (uniforms.uShadingParams.x - feather)) / (2.0 * feather), 0.0, 1.0);
  let litCol = baseSample.rgb * uniforms.uBaseColor;
  let shadeSample = select(litCol, shadeTexRgb, uniforms.uHasShadeTex > 0.5);
  let shadeCol = shadeSample * uniforms.uShadeColor;
  let lightCol = max(uniforms.uLightColor, vec3f(0.08, 0.08, 0.08));
  let giLuma = dot(uniforms.uAmbientColor, vec3f(0.3333, 0.3333, 0.3333));
  let gi = mix(uniforms.uAmbientColor, vec3f(giLuma, giLuma, giLuma), uniforms.uShadingParams.z);
  var col = mix(shadeCol, litCol, shading) * (lightCol + gi * 0.55);
  col = col + matcapRgb;
  let rimDot = clamp(1.0 - abs(dot(V, N)) + uniforms.uRimParams.y, 0.0, 1.0);
  let rim = uniforms.uRimColor * pow(rimDot, max(0.01, uniforms.uRimParams.x)) * uniforms.uRimParams.z * rimMaskRgb;
  col = col + rim * mix(vec3f(1.0, 1.0, 1.0), lightCol + gi, uniforms.uShadingParams.w);
  col = col + uniforms.uEmissiveColor + emissiveTexRgb;
  fragmentOutputs.color = vec4f(clamp(col, vec3f(0.0, 0.0, 0.0), vec3f(1.5, 1.5, 1.5)), alpha);
}
`;

export const CORTANA_FOOT_RING_VERTEX_WGSL = `
attribute position: vec3f;
attribute uv: vec2f;
uniform worldViewProjection: mat4x4f;
varying vUv: vec2f;

@vertex
fn main(input : VertexInputs) -> FragmentInputs {
  vertexOutputs.vUv = vertexInputs.uv;
  vertexOutputs.position = uniforms.worldViewProjection * vec4f(vertexInputs.position, 1.0);
}
`;

export const CORTANA_FOOT_RING_FRAGMENT_WGSL = `
varying vUv: vec2f;
uniform uTime: f32;
uniform uTintColor: vec3f;
uniform uIntensity: f32;

@fragment
fn main(input : FragmentInputs) -> FragmentOutputs {
  let p = fragmentInputs.vUv * 2.0 - vec2f(1.0, 1.0);
  let r = length(p);
  if (r > 1.0) { discard; }
  let angle = atan2(p.y, p.x);
  let t = uniforms.uTime;
  let outerD = (r - 0.84) / 0.045;
  let outerRing = exp(-(outerD * outerD));
  let midD = (r - 0.62) / 0.025;
  let midRing = exp(-(midD * midD)) * (0.65 + 0.35 * sin(angle * 12.0 + t * 1.8));
  let innerCore = (1.0 - smoothstep(0.0, 0.55, r)) * 0.32;
  let sweep = 0.72 + 0.28 * sin(angle * 4.0 - t * 2.4);
  let pulse = 0.88 + 0.12 * sin(t * 3.1);
  let radialFade = 1.0 - smoothstep(0.72, 1.0, r);
  let energy = (outerRing * 1.15 * sweep + midRing * 0.78 + innerCore) * pulse * radialFade * uniforms.uIntensity;
  let col = uniforms.uTintColor * (1.1 + outerRing * 0.55);
  fragmentOutputs.color = vec4f(col, clamp(energy, 0.0, 0.92));
}
`;

let shadersRegistered = false;
let wgslShadersRegistered = false;

/** Registers standalone MToon and Cortana Foot-Ring GLSL programs on `Effect.ShadersStore`. */
export function registerHologramShaders(): void {
  if (shadersRegistered) return;
  shadersRegistered = true;
  Effect.ShadersStore["vrmMtoonVertexShader"] = VRM_MTOON_VERTEX_GLSL;
  Effect.ShadersStore["vrmMtoonFragmentShader"] = VRM_MTOON_FRAGMENT_GLSL;
  Effect.ShadersStore["cortanaFootRingVertexShader"] = CORTANA_FOOT_RING_VERTEX_GLSL;
  Effect.ShadersStore["cortanaFootRingFragmentShader"] = CORTANA_FOOT_RING_FRAGMENT_GLSL;
}

/** Registers opt-in WebGPU WGSL shaders on Babylon `ShaderStore.ShadersStoreWGSL` (`EM-1B`). */
export function registerHologramWgslShaders(): boolean {
  if (wgslShadersRegistered) return true;
  wgslShadersRegistered = true;
  ShaderStore.ShadersStoreWGSL["vrmMtoonVertexShader"] = VRM_MTOON_VERTEX_WGSL;
  ShaderStore.ShadersStoreWGSL["vrmMtoonFragmentShader"] = VRM_MTOON_FRAGMENT_WGSL;
  ShaderStore.ShadersStoreWGSL["cortanaFootRingVertexShader"] = CORTANA_FOOT_RING_VERTEX_WGSL;
  ShaderStore.ShadersStoreWGSL["cortanaFootRingFragmentShader"] = CORTANA_FOOT_RING_FRAGMENT_WGSL;
  return true;
}

// --- Single-Pass VRM MToon Material Plugin (preserves skinning + morphs) ---

function readSceneLighting(scene: Scene): MtoonLightingUniforms {
  let lightDir: RgbTuple = [0.4, -1, 1];
  let lightColor: RgbTuple = [0.85, 0.85, 0.85];
  let ambientColor: RgbTuple = [0.35, 0.35, 0.35];

  for (const light of scene.lights) {
    if (!light.isEnabled()) continue;
    const cls = light.getClassName?.() ?? "";
    if (cls === "DirectionalLight") {
      const dl = light as DirectionalLight;
      const d = dl.direction;
      if (d && Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.z)) {
        lightDir = [d.x, d.y, d.z];
      }
      const c = dl.diffuse;
      const intensity = finiteOr(dl.intensity, 0.85);
      if (c) {
        lightColor = [c.r * intensity, c.g * intensity, c.b * intensity];
      }
    } else if (cls === "HemisphericLight") {
      const hl = light as HemisphericLight;
      const c = hl.diffuse;
      const intensity = finiteOr(hl.intensity, 0.35);
      if (c) {
        ambientColor = [c.r * intensity, c.g * intensity, c.b * intensity];
      }
    }
  }
  return { lightDir, lightColor, ambientColor };
}

export class VrmMtoonMaterialPlugin extends MaterialPluginBase {
  readonly config: ResolvedMtoonParams;
  shadeMultiplyTexture: Texture | null = null;
  shadingShiftTexture: Texture | null = null;
  matcapTexture: Texture | null = null;
  rimMultiplyTexture: Texture | null = null;
  uvAnimationMaskTexture: Texture | null = null;
  rimLightScale = 1.0;
  private lightingOverride: MtoonLightingUniforms | null = null;
  private enabledFlag = true;
  private timeSec = 0;
  private eyeParallaxEnabled: boolean;
  private eyeParallaxOffsetX = 0;
  private eyeParallaxOffsetY = 0;
  private eyeParallaxStrength: number;
  private eyeParallaxIntensity = 0.72;

  constructor(material: StandardMaterial, config: ResolvedMtoonParams) {
    super(
      material,
      "VrmMtoonPlugin",
      200,
      {
        VRM_MTOON: true,
        MTOON_SHADE_TEX: false,
        MTOON_SHIFT_TEX: false,
        MTOON_MATCAP_TEX: false,
        MTOON_RIM_TEX: false,
        MTOON_UV_ANIM: false,
        MTOON_UV_ANIM_MASK: false,
        MTOON_EYE_PARALLAX: false,
      },
      true,
      true,
    );
    this.config = config;
    this.eyeParallaxEnabled = config.eyeHighlightParallax;
    this.eyeParallaxStrength = config.eyeHighlightStrength;
    this.doNotSerialize = true;
  }

  get isEnabled(): boolean {
    return this.enabledFlag;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabledFlag === enabled) return;
    this.enabledFlag = enabled;
    this._enable(enabled);
    this.markAllDefinesAsDirty();
  }

  setTime(timeSec: number): void {
    this.timeSec = Number.isFinite(timeSec) ? timeSec : 0;
  }

  setEyeHighlightParallax(
    enabled: boolean,
    offsetX = 0,
    offsetY = 0,
    strength = this.eyeParallaxStrength || 0.045,
    intensity = 0.75,
  ): void {
    const changed = this.eyeParallaxEnabled !== enabled;
    this.eyeParallaxEnabled = enabled;
    this.eyeParallaxOffsetX = clamp(finiteOr(offsetX, 0), -0.12, 0.12);
    this.eyeParallaxOffsetY = clamp(finiteOr(offsetY, 0), -0.12, 0.12);
    this.eyeParallaxStrength = clamp(finiteOr(strength, 0.045), 0, 0.12);
    this.eyeParallaxIntensity = clamp(finiteOr(intensity, 0.75), 0, 1);
    if (changed) {
      this.markAllDefinesAsDirty();
    }
  }

  getEyeHighlightParallaxState(): {
    enabled: boolean;
    offsetX: number;
    offsetY: number;
    strength: number;
    intensity: number;
  } {
    return {
      enabled: this.eyeParallaxEnabled,
      offsetX: this.eyeParallaxOffsetX,
      offsetY: this.eyeParallaxOffsetY,
      strength: this.eyeParallaxStrength,
      intensity: this.eyeParallaxIntensity,
    };
  }

  setLightingOverride(lighting: MtoonLightingUniforms | null): void {
    this.lightingOverride = lighting;
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override getClassName(): string {
    return "VrmMtoonMaterialPlugin";
  }

  override prepareDefines(defines: MaterialDefines, scene: Scene): void {
    const d = defines as unknown as Record<string, boolean>;
    const texOn = scene.texturesEnabled;
    const hasUvAnim =
      Math.abs(this.config.uvAnimationScrollX) > 1e-5 ||
      Math.abs(this.config.uvAnimationScrollY) > 1e-5 ||
      Math.abs(this.config.uvAnimationRotation) > 1e-5;
    d["VRM_MTOON"] = this.enabledFlag;
    d["MTOON_SHADE_TEX"] = this.enabledFlag && texOn && this.shadeMultiplyTexture !== null;
    d["MTOON_SHIFT_TEX"] = this.enabledFlag && texOn && this.shadingShiftTexture !== null;
    d["MTOON_MATCAP_TEX"] = this.enabledFlag && texOn && this.matcapTexture !== null;
    d["MTOON_RIM_TEX"] = this.enabledFlag && texOn && this.rimMultiplyTexture !== null;
    d["MTOON_UV_ANIM"] = this.enabledFlag && hasUvAnim;
    d["MTOON_UV_ANIM_MASK"] =
      this.enabledFlag && hasUvAnim && texOn && this.uvAnimationMaskTexture !== null;
    d["MTOON_EYE_PARALLAX"] =
      this.enabledFlag && this.eyeParallaxEnabled && this.eyeParallaxStrength > 0.0005;
  }

  override getSamplers(samplers: string[]): void {
    samplers.push(
      "mtoonShadeSampler",
      "mtoonShiftSampler",
      "mtoonMatcapSampler",
      "mtoonRimSampler",
      "mtoonUvAnimMaskSampler",
    );
  }

  override getActiveTextures(activeTextures: BaseTexture[]): void {
    if (this.shadeMultiplyTexture) activeTextures.push(this.shadeMultiplyTexture);
    if (this.shadingShiftTexture) activeTextures.push(this.shadingShiftTexture);
    if (this.matcapTexture) activeTextures.push(this.matcapTexture);
    if (this.rimMultiplyTexture) activeTextures.push(this.rimMultiplyTexture);
    if (this.uvAnimationMaskTexture) activeTextures.push(this.uvAnimationMaskTexture);
  }

  override hasTexture(texture: BaseTexture): boolean {
    return (
      texture === this.shadeMultiplyTexture ||
      texture === this.shadingShiftTexture ||
      texture === this.matcapTexture ||
      texture === this.rimMultiplyTexture ||
      texture === this.uvAnimationMaskTexture
    );
  }

  override getUniforms(shaderLanguage: ShaderLanguage = this._material.shaderLanguage): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment?: string;
  } {
    const ubo = [
      { name: "uMtoonShadeColor", size: 4, type: "vec4" },
      { name: "uMtoonShadingParams", size: 4, type: "vec4" },
      { name: "uMtoonRimColor", size: 4, type: "vec4" },
      { name: "uMtoonRimParams", size: 4, type: "vec4" },
      { name: "uMtoonMatcapColor", size: 4, type: "vec4" },
      { name: "uMtoonLightDir", size: 4, type: "vec4" },
      { name: "uMtoonLightColor", size: 4, type: "vec4" },
      { name: "uMtoonAmbientColor", size: 4, type: "vec4" },
      { name: "uMtoonUvAnim", size: 4, type: "vec4" },
      { name: "uMtoonEyeParallax", size: 4, type: "vec4" },
    ];
    if (shaderLanguage === ShaderLanguage.WGSL) {
      // MaterialPluginManager synthesizes WGSL UBO declarations (`uniform <name>: vec4f;`) from `ubo`.
      return { ubo };
    }
    if (shaderLanguage !== ShaderLanguage.GLSL) {
      return { ubo };
    }
    return {
      ubo,
      fragment: `
        #ifdef VRM_MTOON
          uniform vec4 uMtoonShadeColor;
          uniform vec4 uMtoonShadingParams;
          uniform vec4 uMtoonRimColor;
          uniform vec4 uMtoonRimParams;
          uniform vec4 uMtoonMatcapColor;
          uniform vec4 uMtoonLightDir;
          uniform vec4 uMtoonLightColor;
          uniform vec4 uMtoonAmbientColor;
          uniform vec4 uMtoonUvAnim;
          uniform vec4 uMtoonEyeParallax;
        #endif
      `,
    };
  }

  override bindForSubMesh(
    uniformBuffer: UniformBuffer,
    scene: Scene,
    _engine: AbstractEngine,
    subMesh: SubMesh,
  ): void {
    if (!this.enabledFlag) return;
    const cfg = this.config;
    const light = this.lightingOverride ?? readSceneLighting(scene);

    uniformBuffer.updateFloat4(
      "uMtoonShadeColor",
      cfg.shadeColor[0],
      cfg.shadeColor[1],
      cfg.shadeColor[2],
      1,
    );
    uniformBuffer.updateFloat4(
      "uMtoonShadingParams",
      cfg.shadingShift,
      cfg.shadingToony,
      cfg.giEqualization,
      cfg.rimLightingMix,
    );
    uniformBuffer.updateFloat4(
      "uMtoonRimColor",
      cfg.parametricRimColor[0],
      cfg.parametricRimColor[1],
      cfg.parametricRimColor[2],
      1,
    );
    uniformBuffer.updateFloat4(
      "uMtoonRimParams",
      cfg.parametricRimFresnelPower,
      cfg.parametricRimLift,
      this.rimLightScale,
      cfg.shadingShiftTextureScale,
    );
    uniformBuffer.updateFloat4(
      "uMtoonMatcapColor",
      cfg.matcapColor[0],
      cfg.matcapColor[1],
      cfg.matcapColor[2],
      1,
    );
    uniformBuffer.updateFloat4(
      "uMtoonLightDir",
      light.lightDir[0],
      light.lightDir[1],
      light.lightDir[2],
      0,
    );
    uniformBuffer.updateFloat4(
      "uMtoonLightColor",
      light.lightColor[0],
      light.lightColor[1],
      light.lightColor[2],
      1,
    );
    uniformBuffer.updateFloat4(
      "uMtoonAmbientColor",
      light.ambientColor[0],
      light.ambientColor[1],
      light.ambientColor[2],
      1,
    );
    uniformBuffer.updateFloat4(
      "uMtoonUvAnim",
      cfg.uvAnimationScrollX * this.timeSec,
      cfg.uvAnimationScrollY * this.timeSec,
      cfg.uvAnimationRotation * this.timeSec,
      this.timeSec,
    );
    uniformBuffer.updateFloat4(
      "uMtoonEyeParallax",
      this.eyeParallaxOffsetX,
      this.eyeParallaxOffsetY,
      this.eyeParallaxEnabled ? this.eyeParallaxStrength : 0,
      this.eyeParallaxIntensity,
    );

    if (this.matcapTexture && subMesh.effect !== null) {
      this._material.bindView(subMesh.effect);
    }
    if (scene.texturesEnabled) {
      if (this.shadeMultiplyTexture) {
        uniformBuffer.setTexture("mtoonShadeSampler", this.shadeMultiplyTexture);
      }
      if (this.shadingShiftTexture) {
        uniformBuffer.setTexture("mtoonShiftSampler", this.shadingShiftTexture);
      }
      if (this.matcapTexture) {
        uniformBuffer.setTexture("mtoonMatcapSampler", this.matcapTexture);
      }
      if (this.rimMultiplyTexture) {
        uniformBuffer.setTexture("mtoonRimSampler", this.rimMultiplyTexture);
      }
      if (this.uvAnimationMaskTexture) {
        uniformBuffer.setTexture("mtoonUvAnimMaskSampler", this.uvAnimationMaskTexture);
      }
    }
  }

  override getCustomCode(
    shaderType: string,
    shaderLanguage: ShaderLanguage = this._material.shaderLanguage,
  ): { [pointName: string]: string } | null {
    if (shaderLanguage === ShaderLanguage.WGSL) {
      if (shaderType === "vertex") {
        return {
          CUSTOM_VERTEX_DEFINITIONS: `
            #ifdef VRM_MTOON
              varying vMtoonUV: vec2f;
            #endif
          `,
          CUSTOM_VERTEX_MAIN_END: `
            #ifdef VRM_MTOON
              vertexOutputs.vMtoonUV = uvUpdated;
            #endif
          `,
        };
      }
      if (shaderType === "fragment") {
        return {
          CUSTOM_FRAGMENT_DEFINITIONS: `
            #ifdef VRM_MTOON
              varying vMtoonUV: vec2f;
              #ifdef MTOON_SHADE_TEX
                var mtoonShadeSamplerSampler: sampler;
                var mtoonShadeSampler: texture_2d<f32>;
              #endif
              #ifdef MTOON_SHIFT_TEX
                var mtoonShiftSamplerSampler: sampler;
                var mtoonShiftSampler: texture_2d<f32>;
              #endif
              #ifdef MTOON_MATCAP_TEX
                var mtoonMatcapSamplerSampler: sampler;
                var mtoonMatcapSampler: texture_2d<f32>;
              #endif
              #ifdef MTOON_RIM_TEX
                var mtoonRimSamplerSampler: sampler;
                var mtoonRimSampler: texture_2d<f32>;
              #endif
              #ifdef MTOON_UV_ANIM_MASK
                var mtoonUvAnimMaskSamplerSampler: sampler;
                var mtoonUvAnimMaskSampler: texture_2d<f32>;
              #endif
            #endif
          `,
          CUSTOM_FRAGMENT_BEFORE_FOG: `
            #ifdef VRM_MTOON
              var mtoonUV: vec2f = fragmentInputs.vMtoonUV;
              #ifdef MTOON_UV_ANIM
                var mtoonUvMask: f32 = 1.0;
                #ifdef MTOON_UV_ANIM_MASK
                  mtoonUvMask = textureSample(mtoonUvAnimMaskSampler, mtoonUvAnimMaskSamplerSampler, fragmentInputs.vMtoonUV).b;
                #endif
                let mtoonAng: f32 = uniforms.uMtoonUvAnim.z * mtoonUvMask;
                let mtoonCos: f32 = cos(mtoonAng);
                let mtoonSin: f32 = sin(mtoonAng);
                let mtoonCentered: vec2f = mtoonUV - vec2f(0.5);
                mtoonUV = vec2f(
                  mtoonCentered.x * mtoonCos - mtoonCentered.y * mtoonSin,
                  mtoonCentered.x * mtoonSin + mtoonCentered.y * mtoonCos
                ) + vec2f(0.5) + uniforms.uMtoonUvAnim.xy * mtoonUvMask;
              #endif

              let mtoonN: vec3f = normalize(normalW);
              let mtoonV: vec3f = normalize(viewDirectionW);
              let mtoonL: vec3f = normalize(-uniforms.uMtoonLightDir.xyz);
              let mtoonNdotL: f32 = dot(mtoonN, mtoonL);
              var mtoonShift: f32 = uniforms.uMtoonShadingParams.x;
              #ifdef MTOON_SHIFT_TEX
                mtoonShift = mtoonShift + textureSample(mtoonShiftSampler, mtoonShiftSamplerSampler, mtoonUV).r * uniforms.uMtoonRimParams.w;
              #endif
              let mtoonToony: f32 = clamp(uniforms.uMtoonShadingParams.y, 0.0, 1.0);
              let mtoonFeather: f32 = max(0.001, 1.0 - mtoonToony);
              let mtoonStep: f32 = clamp((mtoonNdotL - (mtoonShift - mtoonFeather)) / (2.0 * mtoonFeather), 0.0, 1.0);

              let mtoonLit: vec3f = baseColor.rgb * diffuseColor;
              var mtoonShade: vec3f = mtoonLit * uniforms.uMtoonShadeColor.rgb;
              #ifdef MTOON_SHADE_TEX
                mtoonShade = textureSample(mtoonShadeSampler, mtoonShadeSamplerSampler, mtoonUV).rgb * uniforms.uMtoonShadeColor.rgb;
              #endif

              let mtoonLightCol: vec3f = max(uniforms.uMtoonLightColor.rgb, vec3f(0.08));
              let mtoonGiLuma: f32 = dot(uniforms.uMtoonAmbientColor.rgb, vec3f(0.3333));
              let mtoonGi: vec3f = mix(uniforms.uMtoonAmbientColor.rgb, vec3f(mtoonGiLuma), uniforms.uMtoonShadingParams.z);
              var mtoonCol: vec3f = mix(mtoonShade, mtoonLit, mtoonStep) * (mtoonLightCol + mtoonGi * 0.55);

              #ifdef MTOON_MATCAP_TEX
                let mtoonViewUp: vec3f = normalize(vec3f(scene.view[0][1], scene.view[1][1], scene.view[2][1]));
                let mtoonViewRight: vec3f = normalize(cross(mtoonViewUp, mtoonV));
                let mtoonOrthoUp: vec3f = cross(mtoonV, mtoonViewRight);
                let mtoonMatcapUV: vec2f = clamp(
                  vec2f(dot(mtoonViewRight, mtoonN), dot(mtoonOrthoUp, mtoonN)) * 0.5 + vec2f(0.5),
                  vec2f(0.001),
                  vec2f(0.999)
                );
                mtoonCol = mtoonCol + textureSample(mtoonMatcapSampler, mtoonMatcapSamplerSampler, mtoonMatcapUV).rgb * uniforms.uMtoonMatcapColor.rgb;
              #endif

              let mtoonRimDot: f32 = clamp(1.0 - abs(dot(mtoonV, mtoonN)) + uniforms.uMtoonRimParams.y, 0.0, 1.0);
              var mtoonRimCol: vec3f = uniforms.uMtoonRimColor.rgb * pow(mtoonRimDot, max(0.01, uniforms.uMtoonRimParams.x)) * uniforms.uMtoonRimParams.z;
              #ifdef MTOON_RIM_TEX
                mtoonRimCol = mtoonRimCol * textureSample(mtoonRimSampler, mtoonRimSamplerSampler, mtoonUV).rgb;
              #endif
              let mtoonRimLightMix: vec3f = mix(vec3f(1.0), mtoonLightCol + mtoonGi, uniforms.uMtoonShadingParams.w);
              mtoonCol = mtoonCol + mtoonRimCol * mtoonRimLightMix;

              #ifdef MTOON_EYE_PARALLAX
                let mtoonEyeUv: vec2f = mtoonUV + uniforms.uMtoonEyeParallax.xy;
                let mtoonPrimaryDist: f32 = length(mtoonEyeUv - vec2f(0.36, 0.34)) / 0.085;
                let mtoonGlintPrimary: f32 = exp(-(mtoonPrimaryDist * mtoonPrimaryDist));
                let mtoonSubDist: f32 = length(mtoonEyeUv - vec2f(0.64, 0.62)) / 0.055;
                let mtoonGlintSub: f32 = exp(-(mtoonSubDist * mtoonSubDist)) * 0.55;
                let mtoonEyeFresnel: f32 = 0.65 + 0.35 * clamp(dot(mtoonV, mtoonN), 0.0, 1.0);
                mtoonCol = mtoonCol + vec3f(0.95, 0.98, 1.0) * (mtoonGlintPrimary + mtoonGlintSub) * uniforms.uMtoonEyeParallax.w * mtoonEyeFresnel * 0.42;
              #endif

              mtoonCol = mtoonCol + emissiveColor;
              color = vec4f(clamp(mtoonCol, vec3f(0.0), vec3f(1.5)), color.a);
            #endif
          `,
        };
      }
      return null;
    }
    if (shaderLanguage !== ShaderLanguage.GLSL) {
      return null;
    }
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
          #ifdef VRM_MTOON
            varying vec2 vMtoonUV;
          #endif
        `,
        CUSTOM_VERTEX_MAIN_END: `
          #ifdef VRM_MTOON
            vMtoonUV = uvUpdated;
          #endif
        `,
      };
    }
    if (shaderType === "fragment") {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: `
          #ifdef VRM_MTOON
            varying vec2 vMtoonUV;
            #ifdef MTOON_SHADE_TEX
              uniform sampler2D mtoonShadeSampler;
            #endif
            #ifdef MTOON_SHIFT_TEX
              uniform sampler2D mtoonShiftSampler;
            #endif
            #ifdef MTOON_MATCAP_TEX
              uniform sampler2D mtoonMatcapSampler;
            #endif
            #ifdef MTOON_RIM_TEX
              uniform sampler2D mtoonRimSampler;
            #endif
            #ifdef MTOON_UV_ANIM_MASK
              uniform sampler2D mtoonUvAnimMaskSampler;
            #endif
          #endif
        `,
        CUSTOM_FRAGMENT_BEFORE_FOG: `
          #ifdef VRM_MTOON
            vec2 mtoonUV = vMtoonUV;
            #ifdef MTOON_UV_ANIM
              float mtoonUvMask = 1.0;
              #ifdef MTOON_UV_ANIM_MASK
                mtoonUvMask = texture2D(mtoonUvAnimMaskSampler, vMtoonUV).b;
              #endif
              float mtoonAng = uMtoonUvAnim.z * mtoonUvMask;
              float mtoonCos = cos(mtoonAng);
              float mtoonSin = sin(mtoonAng);
              vec2 mtoonCentered = mtoonUV - vec2(0.5);
              mtoonUV = vec2(
                mtoonCentered.x * mtoonCos - mtoonCentered.y * mtoonSin,
                mtoonCentered.x * mtoonSin + mtoonCentered.y * mtoonCos
              ) + vec2(0.5) + uMtoonUvAnim.xy * mtoonUvMask;
            #endif

            vec3 mtoonN = normalize(normalW);
            vec3 mtoonV = normalize(viewDirectionW);
            vec3 mtoonL = normalize(-uMtoonLightDir.xyz);
            float mtoonNdotL = dot(mtoonN, mtoonL);
            float mtoonShift = uMtoonShadingParams.x;
            #ifdef MTOON_SHIFT_TEX
              mtoonShift += texture2D(mtoonShiftSampler, mtoonUV).r * uMtoonRimParams.w;
            #endif
            float mtoonToony = clamp(uMtoonShadingParams.y, 0.0, 1.0);
            float mtoonFeather = max(0.001, 1.0 - mtoonToony);
            float mtoonStep = clamp((mtoonNdotL - (mtoonShift - mtoonFeather)) / (2.0 * mtoonFeather), 0.0, 1.0);

            vec3 mtoonLit = baseColor.rgb * diffuseColor;
            vec3 mtoonShade = mtoonLit * uMtoonShadeColor.rgb;
            #ifdef MTOON_SHADE_TEX
              mtoonShade = texture2D(mtoonShadeSampler, mtoonUV).rgb * uMtoonShadeColor.rgb;
            #endif

            vec3 mtoonLightCol = max(uMtoonLightColor.rgb, vec3(0.08));
            vec3 mtoonGi = mix(uMtoonAmbientColor.rgb, vec3(dot(uMtoonAmbientColor.rgb, vec3(0.3333))), uMtoonShadingParams.z);
            vec3 mtoonCol = mix(mtoonShade, mtoonLit, mtoonStep) * (mtoonLightCol + mtoonGi * 0.55);

            #ifdef MTOON_MATCAP_TEX
              // VRM 1.0 MToon upright view-aligned tangent frame matcap projection
              vec3 mtoonViewUp = normalize(vec3(view[0][1], view[1][1], view[2][1]));
              vec3 mtoonViewRight = normalize(cross(mtoonViewUp, mtoonV));
              vec3 mtoonOrthoUp = cross(mtoonV, mtoonViewRight);
              vec2 mtoonMatcapUV = clamp(vec2(dot(mtoonViewRight, mtoonN), dot(mtoonOrthoUp, mtoonN)) * 0.5 + 0.5, 0.001, 0.999);
              mtoonCol += texture2D(mtoonMatcapSampler, mtoonMatcapUV).rgb * uMtoonMatcapColor.rgb;
            #endif

            float mtoonRimDot = clamp(1.0 - abs(dot(mtoonV, mtoonN)) + uMtoonRimParams.y, 0.0, 1.0);
            vec3 mtoonRimCol = uMtoonRimColor.rgb * pow(mtoonRimDot, max(0.01, uMtoonRimParams.x)) * uMtoonRimParams.z;
            #ifdef MTOON_RIM_TEX
              mtoonRimCol *= texture2D(mtoonRimSampler, mtoonUV).rgb;
            #endif
            vec3 mtoonRimLightMix = mix(vec3(1.0), mtoonLightCol + mtoonGi, uMtoonShadingParams.w);
            mtoonCol += mtoonRimCol * mtoonRimLightMix;

            #ifdef MTOON_EYE_PARALLAX
              // Anime cornea catchlight parallax shifted by live gaze + view angle
              vec2 mtoonEyeUv = mtoonUV + uMtoonEyeParallax.xy;
              float mtoonGlintPrimary = exp(-pow(length(mtoonEyeUv - vec2(0.36, 0.34)) / 0.085, 2.0));
              float mtoonGlintSub = exp(-pow(length(mtoonEyeUv - vec2(0.64, 0.62)) / 0.055, 2.0)) * 0.55;
              float mtoonEyeFresnel = 0.65 + 0.35 * clamp(dot(mtoonV, mtoonN), 0.0, 1.0);
              mtoonCol += vec3(0.95, 0.98, 1.0) * (mtoonGlintPrimary + mtoonGlintSub) * uMtoonEyeParallax.w * mtoonEyeFresnel * 0.42;
            #endif

            mtoonCol += emissiveColor;
            color.rgb = clamp(mtoonCol, 0.0, 1.5);
          #endif
        `,
      };
    }
    return null;
  }
}

export interface VrmMtoonMaterialHandle {
  readonly material: StandardMaterial;
  readonly plugin: VrmMtoonMaterialPlugin | null;
  readonly config: ResolvedMtoonParams;
  readonly baseAmbient: Color3;
  readonly baseEmissive: Color3;
  setRimLightScale(scale: number): void;
  setSpecularScale(scale: number): void;
  setTime(timeSec: number): void;
  setEyeHighlightParallax(offsetX: number, offsetY: number, intensity?: number): void;
  updateLighting(lighting: MtoonLightingUniforms | null): void;
  dispose(): void;
}

/**
 * Builds a single-pass VRM MToon material (`StandardMaterial` + `VrmMtoonMaterialPlugin`)
 * binding baseColor, shadeMultiply, shadingShift, normal/bump, emissive, matcap, and
 * rimMultiply textures cleanly while falling back gracefully in headless/mock tests.
 */
export function createVrmMtoonMaterial(
  scene: Scene,
  name: string,
  gm: GltfMaterial | undefined,
  resolveTexture: (texIndex: number | undefined) => Texture | null,
): VrmMtoonMaterialHandle {
  registerHologramShaders();
  const config = resolveMtoonMaterialConfig(gm);
  const mat = new StandardMaterial(name, scene);

  mat.diffuseColor = new Color3(config.baseColor[0], config.baseColor[1], config.baseColor[2]);
  mat.ambientColor = new Color3(
    config.shadeColor[0] * 0.45,
    config.shadeColor[1] * 0.45,
    config.shadeColor[2] * 0.45,
  );
  mat.emissiveColor = new Color3(
    config.emissiveColor[0],
    config.emissiveColor[1],
    config.emissiveColor[2],
  );
  mat.specularColor = new Color3(0.12, 0.12, 0.12);
  mat.specularPower = 24;
  mat.alphaCutOff = config.alphaCutoff;
  if (config.doubleSided) mat.backFaceCulling = false;
  if (config.alphaMode === "BLEND" && config.alpha < 0.995) {
    mat.alpha = config.alpha;
  }
  if (config.transparentWithZWrite) {
    mat.needDepthPrePass = true;
  }
  if (config.renderQueueOffsetNumber !== 0) {
    mat.zOffset = -config.renderQueueOffsetNumber * 0.05;
  }

  const baseTex = resolveTexture(gm?.pbrMetallicRoughness?.baseColorTexture?.index);
  if (baseTex) {
    mat.diffuseTexture = baseTex;
    if (config.alphaMode === "MASK" || config.alphaMode === "BLEND") {
      baseTex.hasAlpha = true;
      mat.useAlphaFromDiffuseTexture = true;
    }
  }
  const normalTex = resolveTexture(gm?.normalTexture?.index);
  if (normalTex) {
    normalTex.level = config.normalScale;
    mat.bumpTexture = normalTex;
  }
  const emissiveTex = resolveTexture(gm?.emissiveTexture?.index);
  if (emissiveTex) {
    mat.emissiveTexture = emissiveTex;
  }

  let plugin: VrmMtoonMaterialPlugin | null = null;
  try {
    plugin = new VrmMtoonMaterialPlugin(mat, config);
    const mtoon = gm?.extensions?.VRMC_materials_mtoon;
    plugin.shadeMultiplyTexture = resolveTexture(mtoon?.shadeMultiplyTexture?.index);
    plugin.shadingShiftTexture = resolveTexture(mtoon?.shadingShiftTexture?.index);
    plugin.matcapTexture = resolveTexture(mtoon?.matcapTexture?.index);
    plugin.rimMultiplyTexture = resolveTexture(mtoon?.rimMultiplyTexture?.index);
    plugin.uvAnimationMaskTexture = resolveTexture(mtoon?.uvAnimationMaskTexture?.index);
  } catch {
    // Graceful fallback to configured StandardMaterial in minimal mock environments.
    plugin = null;
  }

  const baseAmbient = mat.ambientColor.clone();
  const baseEmissive = mat.emissiveColor.clone();

  return {
    material: mat,
    plugin,
    config,
    baseAmbient,
    baseEmissive,
    setRimLightScale(scale: number): void {
      const clampedScale = clamp(finiteOr(scale, 1), 0.4, 1.8);
      if (plugin) plugin.rimLightScale = clampedScale;
      const lift = Math.max(0, clampedScale - 1) * 0.16;
      mat.ambientColor = new Color3(
        Math.min(1, baseAmbient.r * clampedScale),
        Math.min(1, baseAmbient.g * clampedScale),
        Math.min(1, baseAmbient.b * clampedScale),
      );
      mat.emissiveColor = new Color3(
        Math.min(1, baseEmissive.r + lift),
        Math.min(1, baseEmissive.g + lift),
        Math.min(1, baseEmissive.b + lift),
      );
    },
    setSpecularScale(scale: number): void {
      const s = Math.max(0.05, finiteOr(scale, 1));
      mat.specularPower = Math.max(1, 24 * s);
    },
    setTime(timeSec: number): void {
      plugin?.setTime(timeSec);
    },
    setEyeHighlightParallax(offsetX: number, offsetY: number, intensity = 0.75): void {
      if (!plugin || !config.eyeHighlightParallax) return;
      plugin.setEyeHighlightParallax(
        true,
        offsetX,
        offsetY,
        config.eyeHighlightStrength,
        intensity,
      );
    },
    updateLighting(lighting: MtoonLightingUniforms | null): void {
      plugin?.setLightingOverride(lighting);
    },
    dispose(): void {
      mat.dispose();
    },
  };
}

/**
 * Standalone Babylon `ShaderMaterial` builder for single-pass MToon rendering on static/non-skinned
 * meshes, with graceful fallback to `StandardMaterial` in headless/mock engines.
 */
export function createSinglePassMtoonShaderMaterial(
  scene: Scene,
  name: string,
  config: ResolvedMtoonParams,
  textures: {
    base?: Texture | null;
    shade?: Texture | null;
    emissive?: Texture | null;
    matcap?: Texture | null;
    rim?: Texture | null;
  } = {},
): ShaderMaterial | StandardMaterial {
  registerHologramShaders();
  const isWebGpu = scene.getEngine()?.isWebGPU === true;
  if (isWebGpu) {
    registerHologramWgslShaders();
  }
  try {
    const shaderMat = new ShaderMaterial(
      name,
      scene,
      { vertex: "vrmMtoon", fragment: "vrmMtoon" },
      {
        attributes: ["position", "normal", "uv"],
        uniforms: [
          "world",
          "view",
          "worldViewProjection",
          "cameraPosition",
          "uBaseColor",
          "uAlpha",
          "uAlphaCutoff",
          "uShadeColor",
          "uShadingParams",
          "uRimColor",
          "uRimParams",
          "uMatcapColor",
          "uEmissiveColor",
          "uLightDir",
          "uLightColor",
          "uAmbientColor",
          "uHasBaseTex",
          "uHasShadeTex",
          "uHasEmissiveTex",
          "uHasMatcapTex",
          "uHasRimTex",
        ],
        samplers: ["uBaseTex", "uShadeTex", "uEmissiveTex", "uMatcapTex", "uRimTex"],
        needAlphaBlending: config.alphaMode === "BLEND",
        needAlphaTesting: config.alphaMode === "MASK",
        ...(isWebGpu ? { shaderLanguage: ShaderLanguage.WGSL } : {}),
      },
    );
    shaderMat.backFaceCulling = !config.doubleSided;
    shaderMat.setColor3("uBaseColor", new Color3(...config.baseColor));
    shaderMat.setFloat("uAlpha", config.alpha);
    shaderMat.setFloat("uAlphaCutoff", config.alphaMode === "MASK" ? config.alphaCutoff : 0);
    shaderMat.setColor3("uShadeColor", new Color3(...config.shadeColor));
    shaderMat.setVector4("uShadingParams", {
      x: config.shadingShift,
      y: config.shadingToony,
      z: config.giEqualization,
      w: config.rimLightingMix,
    });
    shaderMat.setColor3("uRimColor", new Color3(...config.parametricRimColor));
    shaderMat.setVector3(
      "uRimParams",
      new Vector3(config.parametricRimFresnelPower, config.parametricRimLift, 1),
    );
    shaderMat.setColor3("uMatcapColor", new Color3(...config.matcapColor));
    shaderMat.setColor3("uEmissiveColor", new Color3(...config.emissiveColor));
    const light = readSceneLighting(scene);
    shaderMat.setVector3("uLightDir", new Vector3(...light.lightDir));
    shaderMat.setColor3("uLightColor", new Color3(...light.lightColor));
    shaderMat.setColor3("uAmbientColor", new Color3(...light.ambientColor));
    shaderMat.setFloat("uHasBaseTex", textures.base ? 1 : 0);
    shaderMat.setFloat("uHasShadeTex", textures.shade ? 1 : 0);
    shaderMat.setFloat("uHasEmissiveTex", textures.emissive ? 1 : 0);
    shaderMat.setFloat("uHasMatcapTex", textures.matcap ? 1 : 0);
    shaderMat.setFloat("uHasRimTex", textures.rim ? 1 : 0);
    if (textures.base) shaderMat.setTexture("uBaseTex", textures.base);
    if (textures.shade) shaderMat.setTexture("uShadeTex", textures.shade);
    if (textures.emissive) shaderMat.setTexture("uEmissiveTex", textures.emissive);
    if (textures.matcap) shaderMat.setTexture("uMatcapTex", textures.matcap);
    if (textures.rim) shaderMat.setTexture("uRimTex", textures.rim);
    return shaderMat;
  } catch {
    const fallback = new StandardMaterial(name, scene);
    fallback.diffuseColor = new Color3(...config.baseColor);
    fallback.ambientColor = new Color3(
      config.shadeColor[0] * 0.45,
      config.shadeColor[1] * 0.45,
      config.shadeColor[2] * 0.45,
    );
    fallback.backFaceCulling = !config.doubleSided;
    if (textures.base) fallback.diffuseTexture = textures.base;
    return fallback;
  }
}

// --- Optional Cortana Hologram Shader Plugin (PMX + VRM + GLB) -------------

interface SavedMaterialVisualState {
  alpha: number;
  backFaceCulling: boolean;
  needDepthPrePass: boolean;
}

export class CortanaHologramPlugin extends MaterialPluginBase {
  private enabledFlag = false;
  private options: ResolvedCortanaHologramOptions;
  private timeSec = 0;
  private beamProgress = 1;
  private glitchIntensity = 0;
  private beamMinY = 0;
  private beamHeight = 20;
  private savedState: SavedMaterialVisualState | null = null;

  constructor(material: Material, options: ResolvedCortanaHologramOptions) {
    super(
      material,
      "CortanaHologramPlugin",
      250,
      { CORTANA_HOLOGRAM: false },
      true,
      true,
    );
    this.options = { ...options, tintColor: [...options.tintColor] };
    this.doNotSerialize = true;
  }

  get isEnabled(): boolean {
    return this.enabledFlag;
  }

  setEnabled(enabled: boolean, options?: ResolvedCortanaHologramOptions): void {
    if (options) {
      this.options = { ...options, tintColor: [...options.tintColor] };
    }
    if (this.enabledFlag === enabled) return;
    this.enabledFlag = enabled;
    const mat = this._material;
    if (enabled) {
      if (!this.savedState) {
        this.savedState = {
          alpha: mat.alpha,
          backFaceCulling: mat.backFaceCulling,
          needDepthPrePass: mat.needDepthPrePass,
        };
      }
      mat.alpha = Math.min(mat.alpha, Math.max(0.72, this.options.baseOpacity));
      mat.needDepthPrePass = true;
    } else if (this.savedState) {
      mat.alpha = this.savedState.alpha;
      mat.backFaceCulling = this.savedState.backFaceCulling;
      mat.needDepthPrePass = this.savedState.needDepthPrePass;
      this.savedState = null;
    }
    this._enable(enabled);
    this.markAllDefinesAsDirty();
  }

  setOptions(options: ResolvedCortanaHologramOptions): void {
    this.options = { ...options, tintColor: [...options.tintColor] };
    if (this.enabledFlag) {
      this._material.alpha = Math.min(
        this.savedState?.alpha ?? 1,
        Math.max(0.72, this.options.baseOpacity),
      );
    }
  }

  setTime(timeSec: number): void {
    this.timeSec = Number.isFinite(timeSec) ? timeSec : 0;
  }

  setFxState(beamProgress: number, glitchIntensity: number, beamMinY: number, beamHeight: number): void {
    this.beamProgress = clamp(finiteOr(beamProgress, 1), 0, 1);
    this.glitchIntensity = clamp(finiteOr(glitchIntensity, 0), 0, 1);
    this.beamMinY = finiteOr(beamMinY, 0);
    this.beamHeight = Math.max(0.5, finiteOr(beamHeight, 20));
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override getClassName(): string {
    return "CortanaHologramPlugin";
  }

  override prepareDefines(defines: MaterialDefines): void {
    const d = defines as unknown as Record<string, boolean>;
    d["CORTANA_HOLOGRAM"] = this.enabledFlag;
  }

  override getUniforms(shaderLanguage: ShaderLanguage = this._material.shaderLanguage): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment?: string;
  } {
    const ubo = [
      { name: "uHoloTint", size: 4, type: "vec4" },
      { name: "uHoloParams", size: 4, type: "vec4" },
      { name: "uHoloTime", size: 4, type: "vec4" },
      { name: "uHoloFx", size: 4, type: "vec4" },
    ];
    if (shaderLanguage === ShaderLanguage.WGSL) {
      // MaterialPluginManager synthesizes WGSL UBO declarations (`uniform <name>: vec4f;`) from `ubo`.
      return { ubo };
    }
    if (shaderLanguage !== ShaderLanguage.GLSL) {
      return { ubo };
    }
    return {
      ubo,
      fragment: `
        uniform vec4 uHoloTint;
        uniform vec4 uHoloParams;
        uniform vec4 uHoloTime;
        uniform vec4 uHoloFx;
      `,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (!this.enabledFlag) {
      // Keep UBO slots populated even when disabled so Babylon's WebGL2 UBO stays full-sized.
      uniformBuffer.updateFloat4("uHoloTint", 0, 0, 0, 1);
      uniformBuffer.updateFloat4("uHoloParams", 2.0, 1.0, 0.0, 0.0);
      uniformBuffer.updateFloat4("uHoloTime", 0, 0, 0, 0);
      uniformBuffer.updateFloat4("uHoloFx", 1, 0, 0, 1);
      return;
    }
    const opt = this.options;
    uniformBuffer.updateFloat4(
      "uHoloTint",
      opt.tintColor[0],
      opt.tintColor[1],
      opt.tintColor[2],
      opt.baseOpacity,
    );
    uniformBuffer.updateFloat4(
      "uHoloParams",
      opt.fresnelPower,
      opt.scanlineDensity,
      opt.scanlineSpeed,
      opt.rimIntensity,
    );
    uniformBuffer.updateFloat4("uHoloTime", this.timeSec, 0, 0, 0);
    uniformBuffer.updateFloat4(
      "uHoloFx",
      this.beamProgress,
      this.glitchIntensity,
      this.beamMinY,
      this.beamHeight,
    );
  }

  override getCustomCode(
    shaderType: string,
    shaderLanguage: ShaderLanguage = this._material.shaderLanguage,
  ): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    if (shaderLanguage === ShaderLanguage.WGSL) {
      return {
        CUSTOM_FRAGMENT_BEFORE_FOG: `
          #ifdef CORTANA_HOLOGRAM
            let holoNormY: f32 = clamp((fragmentInputs.vPositionW.y - uniforms.uHoloFx.z) / max(0.5, uniforms.uHoloFx.w), 0.0, 1.0);
            if (uniforms.uHoloFx.x < 0.999) {
              if (holoNormY > uniforms.uHoloFx.x + 0.06) {
                discard;
              }
            }
            let holoN: vec3f = normalize(normalW);
            let holoV: vec3f = normalize(viewDirectionW);
            let holoFresnel: f32 = pow(clamp(1.0 - abs(dot(holoV, holoN)), 0.0, 1.0), uniforms.uHoloParams.x);
            let holoScan: f32 = 0.5 + 0.5 * sin(fragmentInputs.vPositionW.y * uniforms.uHoloParams.y - uniforms.uHoloTime.x * uniforms.uHoloParams.z);
            let holoBand: f32 = mix(0.84, 1.12, smoothstep(0.35, 0.85, holoScan));
            let holoPulse: f32 = 0.94 + 0.06 * sin(uniforms.uHoloTime.x * 2.4 + fragmentInputs.vPositionW.y * 1.5);
            let holoLuma: f32 = dot(color.rgb, vec3f(0.299, 0.587, 0.114));
            let holoBase: vec3f = mix(color.rgb, vec3f(holoLuma) * uniforms.uHoloTint.rgb * 1.35, 0.62);
            let holoRim: vec3f = uniforms.uHoloTint.rgb * (holoFresnel * uniforms.uHoloParams.w * 1.55);
            var holoColor: vec3f = (holoBase * holoBand + holoRim) * holoPulse;

            if (uniforms.uHoloFx.x < 0.999) {
              let beamDelta: f32 = (holoNormY - uniforms.uHoloFx.x) / 0.045;
              let beamEdge: f32 = exp(-(beamDelta * beamDelta));
              holoColor = holoColor + uniforms.uHoloTint.rgb * (beamEdge * 1.85);
            }

            if (uniforms.uHoloFx.y > 0.001) {
              let glitchBand: f32 = step(0.72, fract(sin(floor(fragmentInputs.vPositionW.y * 18.0) * 12.9898 + floor(uniforms.uHoloTime.x * 24.0) * 78.233) * 43758.5453));
              let glitchBoost: f32 = glitchBand * uniforms.uHoloFx.y;
              holoColor = (holoColor + vec3f(glitchBoost * 0.24, 0.0, glitchBoost * 0.36)) * (1.0 - glitchBoost * 0.22);
            }

            var holoAlpha: f32 = clamp(mix(uniforms.uHoloTint.a, 0.96, holoFresnel * 0.85), 0.15, 0.98);
            if (uniforms.uHoloFx.x < 0.999) {
              holoAlpha = holoAlpha * (1.0 - smoothstep(uniforms.uHoloFx.x - 0.02, uniforms.uHoloFx.x + 0.06, holoNormY));
            }
            color = vec4f(clamp(holoColor, vec3f(0.0), vec3f(2.0)), color.a * holoAlpha);
          #endif
        `,
      };
    }
    if (shaderLanguage !== ShaderLanguage.GLSL) {
      return null;
    }
    return {
      CUSTOM_FRAGMENT_BEFORE_FOG: `
        #ifdef CORTANA_HOLOGRAM
          float holoNormY = clamp((vPositionW.y - uHoloFx.z) / max(0.5, uHoloFx.w), 0.0, 1.0);
          if (uHoloFx.x < 0.999) {
            if (holoNormY > uHoloFx.x + 0.06) discard;
          }
          vec3 holoN = normalize(normalW);
          vec3 holoV = normalize(viewDirectionW);
          float holoFresnel = pow(clamp(1.0 - abs(dot(holoV, holoN)), 0.0, 1.0), uHoloParams.x);
          float holoScan = 0.5 + 0.5 * sin(vPositionW.y * uHoloParams.y - uHoloTime.x * uHoloParams.z);
          float holoBand = mix(0.84, 1.12, smoothstep(0.35, 0.85, holoScan));
          float holoPulse = 0.94 + 0.06 * sin(uHoloTime.x * 2.4 + vPositionW.y * 1.5);
          float holoLuma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
          vec3 holoBase = mix(color.rgb, vec3(holoLuma) * uHoloTint.rgb * 1.35, 0.62);
          vec3 holoRim = uHoloTint.rgb * (holoFresnel * uHoloParams.w * 1.55);
          vec3 holoColor = (holoBase * holoBand + holoRim) * holoPulse;

          // Beam-in materialization leading edge glow sweep
          if (uHoloFx.x < 0.999) {
            float beamEdge = exp(-pow((holoNormY - uHoloFx.x) / 0.045, 2.0));
            holoColor += uHoloTint.rgb * (beamEdge * 1.85);
          }

          // Bounded brief glitch pulse (horizontal micro-band shift & cyan/magenta chroma flicker)
          if (uHoloFx.y > 0.001) {
            float glitchBand = step(0.72, fract(sin(floor(vPositionW.y * 18.0) * 12.9898 + floor(uHoloTime.x * 24.0) * 78.233) * 43758.5453));
            float glitchBoost = glitchBand * uHoloFx.y;
            holoColor.r += glitchBoost * 0.24;
            holoColor.b += glitchBoost * 0.36;
            holoColor *= (1.0 - glitchBoost * 0.22);
          }

          color.rgb = clamp(holoColor, 0.0, 2.0);
          float holoAlpha = clamp(mix(uHoloTint.a, 0.96, holoFresnel * 0.85), 0.15, 0.98);
          if (uHoloFx.x < 0.999) {
            holoAlpha *= smoothstep(uHoloFx.x + 0.06, uHoloFx.x - 0.02, holoNormY);
          }
          color.a = color.a * holoAlpha;
        #endif
      `,
    };
  }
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

/**
 * Builds the dual counter-rotating holographic pedestal rings beneath the avatar (`EM-1B`).
 * Bounded lightweight disc geometry, zero heavy post-processing.
 */
export function createHologramFootRing(
  scene: Scene,
  name: string,
  bounds: { centerX: number; centerY: number; height: number },
  options: ResolvedCortanaHologramOptions,
): CortanaFootRingHandle {
  registerHologramShaders();
  const isWebGpu = scene.getEngine()?.isWebGPU === true;
  if (isWebGpu) {
    registerHologramWgslShaders();
  }
  const radius = Math.max(0.45, Math.min(20, finiteOr(bounds.height, 20) * 0.25));
  const mesh = CreateDisc(name, { radius, tessellation: 48 }, scene);
  mesh.rotation.x = Math.PI / 2;
  mesh.isPickable = false;

  const secondaryMesh = CreateDisc(`${name}:inner`, { radius: radius * 0.72, tessellation: 40 }, scene);
  secondaryMesh.rotation.x = Math.PI / 2;
  secondaryMesh.isPickable = false;

  let mat: ShaderMaterial | StandardMaterial;
  let usesShaderMaterial = false;
  try {
    const shaderMat = new ShaderMaterial(
      `${name}:shader`,
      scene,
      { vertex: "cortanaFootRing", fragment: "cortanaFootRing" },
      {
        attributes: ["position", "uv"],
        uniforms: ["worldViewProjection", "uTime", "uTintColor", "uIntensity"],
        needAlphaBlending: true,
        ...(isWebGpu ? { shaderLanguage: ShaderLanguage.WGSL } : {}),
      },
    );
    shaderMat.backFaceCulling = false;
    shaderMat.setFloat("uTime", 0);
    shaderMat.setColor3("uTintColor", new Color3(...options.tintColor));
    shaderMat.setFloat("uIntensity", options.rimIntensity);
    mat = shaderMat;
    usesShaderMaterial = true;
  } catch {
    const fallback = new StandardMaterial(`${name}:fallback`, scene);
    fallback.emissiveColor = new Color3(...options.tintColor);
    fallback.diffuseColor = new Color3(...options.tintColor);
    fallback.alpha = 0.42;
    fallback.backFaceCulling = false;
    mat = fallback;
    usesShaderMaterial = false;
  }
  mesh.material = mat;
  secondaryMesh.material = mat;

  const update = (
    timeSec: number,
    nextBounds: { centerX: number; centerY: number; height: number },
    nextOpts: ResolvedCortanaHologramOptions,
  ): void => {
    const h = Math.max(1, finiteOr(nextBounds.height, 20));
    const bottom = finiteOr(nextBounds.centerY, h * 0.5) - h * 0.5;
    const floatOffset = Math.sin(timeSec * 2.2) * h * 0.005;
    const cx = finiteOr(nextBounds.centerX, 0);
    mesh.position.x = cx;
    mesh.position.y = bottom + h * 0.014 + floatOffset;
    mesh.position.z = 0;
    mesh.rotation.y = timeSec * 0.45;
    const targetScale = (h * 0.25) / radius;
    mesh.scaling.set(targetScale, targetScale, targetScale);

    // Secondary elevated counter-rotating holographic pedestal ring
    secondaryMesh.position.x = cx;
    secondaryMesh.position.y = bottom + h * 0.036 - floatOffset * 0.7;
    secondaryMesh.position.z = 0;
    secondaryMesh.rotation.y = -timeSec * 0.85;
    secondaryMesh.scaling.set(targetScale, targetScale, targetScale);

    if (usesShaderMaterial) {
      const sm = mat as ShaderMaterial;
      sm.setFloat("uTime", timeSec);
      sm.setColor3("uTintColor", new Color3(...nextOpts.tintColor));
      sm.setFloat("uIntensity", nextOpts.rimIntensity);
    } else {
      const fb = mat as StandardMaterial;
      fb.emissiveColor = new Color3(...nextOpts.tintColor);
    }
  };

  update(0, bounds, options);

  return {
    mesh,
    secondaryMesh,
    material: mat,
    usesShaderMaterial,
    ringCount: 2,
    update,
    setVisible(visible: boolean): void {
      mesh.isVisible = visible;
      mesh.setEnabled(visible);
      secondaryMesh.isVisible = visible;
      secondaryMesh.setEnabled(visible);
    },
    dispose(): void {
      mesh.dispose();
      secondaryMesh.dispose();
      mat.dispose();
    },
  };
}

export interface CortanaDataMotesHandle {
  readonly mesh: Mesh;
  readonly material: StandardMaterial;
  readonly moteCount: typeof CORTANA_MOTE_COUNT;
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

/**
 * Bounded single-draw-call rising holographic data motes (`EM-1B`: strictly 48 motes,
 * 96 triangles total, pre-allocated `Float32Array` updated in-place with zero per-frame GC).
 */
export function createCortanaDataMotes(
  scene: Scene,
  name: string,
  bounds: { centerX: number; centerY: number; height: number },
  options: ResolvedCortanaHologramOptions,
): CortanaDataMotesHandle {
  const count = CORTANA_MOTE_COUNT;
  const positions = new Float32Array(count * 4 * 3);
  const normals = new Float32Array(count * 4 * 3);
  const uvs = new Float32Array(count * 4 * 2);
  const indices = new Uint16Array(count * 6);

  // Deterministic per-mote orbital/rise parameters (zero Math.random nondeterminism).
  const phaseAngle = new Float32Array(count);
  const radiusFrac = new Float32Array(count);
  const risePhase = new Float32Array(count);
  const riseSpeed = new Float32Array(count);
  const swirlSpeed = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    phaseAngle[i] = (i * 2.3999632297) % (Math.PI * 2); // golden angle spiral
    radiusFrac[i] = 0.55 + ((i * 37) % 45) / 100;
    risePhase[i] = (i / count) % 1;
    riseSpeed[i] = 0.14 + ((i * 19) % 17) * 0.008;
    swirlSpeed[i] = (i % 2 === 0 ? 1 : -1) * (0.35 + ((i * 11) % 13) * 0.03);

    const vBase = i * 4;
    for (let v = 0; v < 4; v += 1) {
      const nIdx = (vBase + v) * 3;
      normals[nIdx] = 0;
      normals[nIdx + 1] = 0;
      normals[nIdx + 2] = -1;
    }
    const uvBase = i * 8;
    uvs[uvBase] = 0;
    uvs[uvBase + 1] = 0;
    uvs[uvBase + 2] = 1;
    uvs[uvBase + 3] = 0;
    uvs[uvBase + 4] = 1;
    uvs[uvBase + 5] = 1;
    uvs[uvBase + 6] = 0;
    uvs[uvBase + 7] = 1;

    const iBase = i * 6;
    indices[iBase] = vBase;
    indices[iBase + 1] = vBase + 1;
    indices[iBase + 2] = vBase + 2;
    indices[iBase + 3] = vBase;
    indices[iBase + 4] = vBase + 2;
    indices[iBase + 5] = vBase + 3;
  }

  const mesh = new Mesh(name, scene);
  const data = new VertexData();
  data.positions = positions;
  data.normals = normals;
  data.uvs = uvs;
  data.indices = indices;
  data.applyToMesh(mesh, true);
  mesh.isPickable = false;

  const mat = new StandardMaterial(`${name}:mat`, scene);
  mat.emissiveColor = new Color3(...options.tintColor);
  mat.diffuseColor = Color3.Black();
  mat.specularColor = Color3.Black();
  mat.disableLighting = true;
  mat.backFaceCulling = false;
  mat.alpha = 0.72;
  mesh.material = mat;

  const update = (
    timeSec: number,
    nextBounds: { centerX: number; centerY: number; height: number },
    nextOpts: ResolvedCortanaHologramOptions,
    reducedMotion = false,
  ): void => {
    const h = Math.max(1, finiteOr(nextBounds.height, 20));
    const bottom = finiteOr(nextBounds.centerY, h * 0.5) - h * 0.5;
    const cx = finiteOr(nextBounds.centerX, 0);
    const maxRadius = h * 0.27;
    const halfW = Math.max(0.015, h * 0.0045);
    const halfH = Math.max(0.03, h * 0.011);
    const effTime = reducedMotion ? 0 : finiteOr(timeSec, 0);

    for (let i = 0; i < count; i += 1) {
      const yFrac = ((risePhase[i] ?? 0) + effTime * (riseSpeed[i] ?? 0.14)) % 1;
      const angle = (phaseAngle[i] ?? 0) + effTime * (swirlSpeed[i] ?? 0.35);
      const r = maxRadius * (radiusFrac[i] ?? 0.7) * (0.9 + 0.1 * Math.sin(yFrac * Math.PI));
      const mx = cx + Math.cos(angle) * r;
      const my = bottom + h * 0.04 + yFrac * h * 0.92;
      const mz = Math.sin(angle) * r;
      // Smooth fade scale at bottom spawn and top dissolve
      const edgeFade = Math.sin(yFrac * Math.PI);
      const qw = halfW * (0.45 + 0.55 * edgeFade);
      const qh = halfH * (0.45 + 0.55 * edgeFade);

      const pBase = i * 12;
      positions[pBase] = mx - qw;
      positions[pBase + 1] = my - qh;
      positions[pBase + 2] = mz;

      positions[pBase + 3] = mx + qw;
      positions[pBase + 4] = my - qh;
      positions[pBase + 5] = mz;

      positions[pBase + 6] = mx + qw;
      positions[pBase + 7] = my + qh;
      positions[pBase + 8] = mz;

      positions[pBase + 9] = mx - qw;
      positions[pBase + 10] = my + qh;
      positions[pBase + 11] = mz;
    }

    mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
    mat.emissiveColor.set(nextOpts.tintColor[0], nextOpts.tintColor[1], nextOpts.tintColor[2]);
  };

  update(0, bounds, options, false);

  return {
    mesh,
    material: mat,
    moteCount: CORTANA_MOTE_COUNT,
    drawCalls: 1,
    triangles: count * 2,
    positionsBuffer: positions,
    update,
    setVisible(visible: boolean): void {
      mesh.isVisible = visible;
      mesh.setEnabled(visible);
    },
    dispose(): void {
      mesh.dispose();
      mat.dispose();
    },
  };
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

/**
 * Coordinates the optional Cortana Hologram Shader across ANY active PMX (`MmdStandardMaterial`),
 * VRM (`StandardMaterial` + `VrmMtoonMaterialPlugin`), or GLB rig plus the dual holographic
 * pedestal rings, 48 rising data motes, beam-in materialization sweep, and brief glitch pulse.
 */
export class CortanaHologramController {
  private readonly scene: Scene;
  private enabled = false;
  private options: ResolvedCortanaHologramOptions = { ...DEFAULT_CORTANA_HOLOGRAM_OPTIONS };
  private timeSec = 0;
  private beamProgress = 1;
  private beamDurationSec = DEFAULT_CORTANA_HOLOGRAM_OPTIONS.beamInDurationSec;
  private glitchIntensity = 0;
  private glitchRemainingSec = 0;
  private glitchDurationSec = 0.24;
  private reducedMotion = false;
  private bounds: { centerX: number; centerY: number; height: number } = {
    centerX: 0,
    centerY: 10,
    height: 20,
  };
  private readonly plugins = new WeakMap<Material, CortanaHologramPlugin>();
  private readonly trackedMaterials = new Set<Material>();
  private footRing: CortanaFootRingHandle | null = null;
  private dataMotes: CortanaDataMotesHandle | null = null;

  constructor(scene: Scene, initialOptions: CortanaHologramOptions = {}) {
    this.scene = scene;
    this.options = resolveCortanaHologramOptions(initialOptions);
    this.beamDurationSec = this.options.beamInDurationSec;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getOptions(): ResolvedCortanaHologramOptions {
    return { ...this.options, tintColor: [...this.options.tintColor] };
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced === true;
    if (this.reducedMotion) {
      this.beamProgress = 1;
      this.glitchIntensity = 0;
      this.glitchRemainingSec = 0;
    }
    this.pushFxUniforms();
  }

  /** Starts a bottom-to-top holographic materialization beam-in sweep (`0 -> 1`). */
  triggerBeamIn(durationSec = this.options.beamInDurationSec): void {
    if (this.reducedMotion) {
      this.beamProgress = 1;
      this.pushFxUniforms();
      return;
    }
    this.beamDurationSec = clamp(finiteOr(durationSec, this.options.beamInDurationSec), 0.1, 4.0);
    this.beamProgress = 0;
    this.pushFxUniforms();
  }

  /** Fires a bounded brief holographic glitch pulse (suppressed under `prefers-reduced-motion`). */
  triggerGlitchPulse(intensity = 0.85, durationSec = 0.24): void {
    if (this.reducedMotion) {
      this.glitchIntensity = 0;
      this.glitchRemainingSec = 0;
      this.pushFxUniforms();
      return;
    }
    this.glitchIntensity = clamp(finiteOr(intensity, 0.85), 0.05, 1.0);
    this.glitchDurationSec = clamp(finiteOr(durationSec, 0.24), 0.04, 1.2);
    this.glitchRemainingSec = this.glitchDurationSec;
    this.pushFxUniforms();
  }

  getState(): CortanaHologramShaderState {
    this.pruneDisposedMaterials();
    const ringsActive = this.enabled && this.options.showFootRing && this.footRing !== null;
    const motesActive = this.enabled && this.options.showDataMotes && this.dataMotes !== null;
    return {
      enabled: this.enabled,
      attachedMaterialCount: this.trackedMaterials.size,
      footRingActive: ringsActive,
      dualRingsActive: ringsActive,
      pedestalRingCount: ringsActive ? 2 : 0,
      dataMotesActive: motesActive,
      dataMoteCount: motesActive ? CORTANA_MOTE_COUNT : 0,
      beamProgress: Number(this.beamProgress.toFixed(4)),
      glitchIntensity: Number(this.glitchIntensity.toFixed(4)),
      reducedMotion: this.reducedMotion,
      options: this.getOptions(),
    };
  }

  /** Attaches the Cortana Hologram plugin cleanly to any rig's materials (PMX, VRM, or GLB). */
  attachToMaterials(materials: readonly Material[]): void {
    this.pruneDisposedMaterials();
    for (const mat of materials) {
      if (
        !mat ||
        mat.getClassName() === "ShaderMaterial" ||
        mat.name.startsWith("room-") ||
        mat.name.includes("cortana-foot-ring") ||
        mat.name.includes("cortana-data-motes")
      ) {
        continue;
      }
      let plugin = this.plugins.get(mat);
      if (!plugin) {
        try {
          plugin = new CortanaHologramPlugin(mat, this.options);
          this.plugins.set(mat, plugin);
          // Rebuild material defines & UBO layout when attached after initial render.
          plugin.markAllDefinesAsDirty();
        } catch {
          continue;
        }
      }
      this.trackedMaterials.add(mat);
      plugin.setEnabled(this.enabled, this.options);
      plugin.setTime(this.timeSec);
    }
    this.pushFxUniforms();
    this.syncPedestalAndMotes();
  }

  /** Clears references to previously attached rig materials when switching/removing models. */
  detachRigMaterials(): void {
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setEnabled(false);
    }
    this.trackedMaterials.clear();
    this.syncPedestalAndMotes();
  }

  /** Updates avatar world bounds for accurate dual-ring & 48-mote column placement. */
  syncBounds(bounds: { centerX: number; centerY: number; height: number }): void {
    this.bounds = {
      centerX: finiteOr(bounds.centerX, 0),
      centerY: finiteOr(bounds.centerY, 10),
      height: Math.max(1, finiteOr(bounds.height, 20)),
    };
    this.pushFxUniforms();
    this.footRing?.update(this.timeSec, this.bounds, this.options);
    this.dataMotes?.update(this.timeSec, this.bounds, this.options, this.reducedMotion);
  }

  /** Enables or disables the Cortana Hologram Shader across all active rig materials + pedestal FX. */
  setEnabled(enabled: boolean, options?: CortanaHologramOptions): CortanaHologramShaderState {
    const wasEnabled = this.enabled;
    if (options) {
      this.options = resolveCortanaHologramOptions({ ...this.options, ...options });
      this.beamDurationSec = this.options.beamInDurationSec;
    }
    this.enabled = enabled;
    this.pruneDisposedMaterials();
    // Auto-discover any scene rig materials if not yet tracked (covers PMX/VRM/GLB uniformly).
    if (enabled && this.trackedMaterials.size === 0) {
      this.attachToMaterials(this.scene.materials);
    }
    if (enabled && !wasEnabled) {
      this.beamProgress = this.reducedMotion ? 1 : 0;
      this.glitchIntensity = 0;
      this.glitchRemainingSec = 0;
    }
    for (const mat of this.trackedMaterials) {
      const plugin = this.plugins.get(mat);
      if (!plugin) continue;
      plugin.setOptions(this.options);
      plugin.setEnabled(enabled, this.options);
      plugin.setTime(this.timeSec);
    }
    this.pushFxUniforms();
    this.syncPedestalAndMotes();
    return this.getState();
  }

  /** Advances scanline, beam-in sweep, glitch pulse, dual rings, and 48 motes by `dtSec`. */
  step(dtSec: number): void {
    if (!this.enabled) return;
    const dt = clamp(finiteOr(dtSec, 0.016), 0, 0.25);
    this.timeSec += dt;

    if (this.beamProgress < 1) {
      this.beamProgress = this.reducedMotion
        ? 1
        : Math.min(1, this.beamProgress + dt / Math.max(0.1, this.beamDurationSec));
    }
    if (this.glitchRemainingSec > 0) {
      this.glitchRemainingSec = Math.max(0, this.glitchRemainingSec - dt);
      const frac = this.glitchDurationSec > 0 ? this.glitchRemainingSec / this.glitchDurationSec : 0;
      this.glitchIntensity = frac > 0 ? this.glitchIntensity * (0.4 + 0.6 * frac) : 0;
      if (this.glitchRemainingSec <= 0) {
        this.glitchIntensity = 0;
      }
    }

    this.pruneDisposedMaterials();
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setTime(this.timeSec);
    }
    this.pushFxUniforms();
    if (this.footRing && this.options.showFootRing) {
      this.footRing.update(this.timeSec, this.bounds, this.options);
    }
    if (this.dataMotes && this.options.showDataMotes) {
      this.dataMotes.update(this.timeSec, this.bounds, this.options, this.reducedMotion);
    }
  }

  private pushFxUniforms(): void {
    const minY = this.bounds.centerY - this.bounds.height * 0.5;
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setFxState(
        this.beamProgress,
        this.glitchIntensity,
        minY,
        this.bounds.height,
      );
    }
  }

  private syncPedestalAndMotes(): void {
    const hasRig = this.enabled && this.trackedMaterials.size > 0;
    const shouldShowRing = hasRig && this.options.showFootRing;
    if (shouldShowRing) {
      if (!this.footRing) {
        this.footRing = createHologramFootRing(
          this.scene,
          "cortana-foot-ring",
          this.bounds,
          this.options,
        );
      }
      this.footRing.setVisible(true);
      this.footRing.update(this.timeSec, this.bounds, this.options);
    } else if (this.footRing) {
      this.footRing.setVisible(false);
    }

    const shouldShowMotes = hasRig && this.options.showDataMotes;
    if (shouldShowMotes) {
      if (!this.dataMotes) {
        this.dataMotes = createCortanaDataMotes(
          this.scene,
          "cortana-data-motes",
          this.bounds,
          this.options,
        );
      }
      this.dataMotes.setVisible(true);
      this.dataMotes.update(this.timeSec, this.bounds, this.options, this.reducedMotion);
    } else if (this.dataMotes) {
      this.dataMotes.setVisible(false);
    }
  }

  private pruneDisposedMaterials(): void {
    for (const mat of [...this.trackedMaterials]) {
      if (!this.scene.materials.includes(mat)) {
        this.trackedMaterials.delete(mat);
      }
    }
  }

  dispose(): void {
    this.setEnabled(false);
    this.trackedMaterials.clear();
    this.footRing?.dispose();
    this.footRing = null;
    this.dataMotes?.dispose();
    this.dataMotes = null;
  }
}

// --- Studio Dorm-Chibi MMD/PMX Anime Enhancement Shader (`MmdAnimeRimPlugin`) ---

export type MmdAnimeMaterialRole = "face" | "eyes" | "hair" | "outfit" | "lash" | "holo";

const MMD_FACE_MAT_RE = /(?:face|skin|head|body|肌|顔)/i;
const MMD_HAIR_MAT_RE = /(?:hair|kami|髪)/i;
const MMD_HOLO_MAT_RE = /(?:holo|halo|ヘイロー)/i;
const MMD_LASH_MAT_RE = /(?:lash|brow|まつ|眉)/i;

/** Classifies a PMX/MMD material name into its stylized anime shading role. */
export function classifyMmdAnimeMaterialRole(name: string | undefined): MmdAnimeMaterialRole {
  if (!name) return "outfit";
  if (MMD_HOLO_MAT_RE.test(name)) return "holo";
  if (isEyeHighlightMaterialName(name)) return "eyes";
  if (MMD_LASH_MAT_RE.test(name)) return "lash";
  if (MMD_HAIR_MAT_RE.test(name)) return "hair";
  if (MMD_FACE_MAT_RE.test(name)) return "face";
  return "outfit";
}

export interface MmdAnimeShaderState {
  enabled: boolean;
  suppressedByHologram: boolean;
  attachedMaterialCount: number;
  eyeMaterialCount: number;
  rimLightScale: number;
  rimTint: [number, number, number];
}

/**
 * Lightweight single-pass Babylon `MaterialPluginBase` (priority `190`, before
 * `CortanaHologramPlugin` at `250`) that elevates PMX `MmdStandardMaterial` rigs to
 * crisp Dorm-chibi studio shading:
 * - Directional grazing Fresnel rim light harmonized with live stage lighting moods
 * - Soft luminous face-shadow lift on skin/face materials (prevents muddy chin/cheek shadows)
 * - Silky view-reactive crown luster on hair materials
 * - Live gaze-driven cornea catchlight parallax on eye materials (bringing VRM `EM-1B` parity to PMX)
 * - Automatically bypassed whenever `CortanaHologramPlugin` is enabled
 */
export class MmdAnimeRimPlugin extends MaterialPluginBase {
  readonly role: MmdAnimeMaterialRole;
  private enabledFlag = true;
  private rimLightScale = 1.0;
  private rimTint: [number, number, number];
  private lightDir: [number, number, number] = [0.4, -1.0, 1.0];
  private eyeOffsetX = 0;
  private eyeOffsetY = 0;
  private eyeIntensity = 0.72;

  constructor(material: Material, role: MmdAnimeMaterialRole = classifyMmdAnimeMaterialRole(material.name)) {
    super(
      material,
      "MmdAnimeRimPlugin",
      190,
      {
        MMD_ANIME_RIM: role !== "holo" && role !== "lash",
        MMD_ANIME_EYE_PARALLAX: role === "eyes",
      },
      true,
      true,
    );
    this.role = role;
    this.enabledFlag = role !== "holo" && role !== "lash";
    this.rimTint =
      role === "face"
        ? [1.0, 0.92, 0.90]
        : role === "hair"
          ? [0.76, 0.93, 1.0]
          : [0.78, 0.90, 1.0];
    this.doNotSerialize = true;
  }

  get isEnabled(): boolean {
    return this.enabledFlag;
  }

  setEnabled(enabled: boolean): void {
    const next = enabled && this.role !== "holo" && this.role !== "lash";
    if (this.enabledFlag === next) return;
    this.enabledFlag = next;
    this._enable(next);
    this.markAllDefinesAsDirty();
  }

  setRimLightScale(scale: number): void {
    this.rimLightScale = clamp(finiteOr(scale, 1.0), 0.35, 1.85);
  }

  setLightingTint(rimTint: RgbTuple, lightDir?: RgbTuple): void {
    this.rimTint = sanitizeRgb(rimTint, this.rimTint);
    if (lightDir && lightDir.length >= 3) {
      this.lightDir = [
        finiteOr(lightDir[0], 0.4),
        finiteOr(lightDir[1], -1.0),
        finiteOr(lightDir[2], 1.0),
      ];
    }
  }

  setEyeHighlightParallax(offsetX: number, offsetY: number, intensity = 0.75): void {
    this.eyeOffsetX = clamp(finiteOr(offsetX, 0), -0.12, 0.12);
    this.eyeOffsetY = clamp(finiteOr(offsetY, 0), -0.12, 0.12);
    this.eyeIntensity = clamp(finiteOr(intensity, 0.75), 0, 1);
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override getClassName(): string {
    return "MmdAnimeRimPlugin";
  }

  override prepareDefines(defines: MaterialDefines): void {
    const d = defines as unknown as Record<string, boolean>;
    const active = this.enabledFlag && this.role !== "holo" && this.role !== "lash";
    d["MMD_ANIME_RIM"] = active;
    d["MMD_ANIME_EYE_PARALLAX"] = active && this.role === "eyes";
  }

  override getUniforms(shaderLanguage: ShaderLanguage = this._material.shaderLanguage): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment?: string;
  } {
    const ubo = [
      { name: "uAnimeRimColor", size: 4, type: "vec4" },
      { name: "uAnimeParams", size: 4, type: "vec4" },
      { name: "uAnimeLightDir", size: 4, type: "vec4" },
      { name: "uAnimeEyeParallax", size: 4, type: "vec4" },
    ];
    if (shaderLanguage === ShaderLanguage.WGSL) {
      // MaterialPluginManager emits WGSL UBO declarations (`uniform <name>: vec4f;`) directly from `ubo`.
      return { ubo };
    }
    return {
      ubo,
      fragment: `
        uniform vec4 uAnimeRimColor;
        uniform vec4 uAnimeParams;
        uniform vec4 uAnimeLightDir;
        uniform vec4 uAnimeEyeParallax;
      `,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    const active = this.enabledFlag && this.role !== "holo" && this.role !== "lash";
    const rimStrength = !active
      ? 0.0
      : this.role === "face"
        ? 0.14 * this.rimLightScale
        : this.role === "hair"
          ? 0.24 * this.rimLightScale
          : this.role === "eyes"
            ? 0.06 * this.rimLightScale
            : 0.19 * this.rimLightScale;
    const rimPower = this.role === "hair" ? 2.6 : this.role === "face" ? 3.4 : 3.0;
    const faceLift = !active ? 0.0 : this.role === "face" ? 0.045 : this.role === "eyes" ? 0.05 : 0.0;
    const hairSheen = !active ? 0.0 : this.role === "hair" ? 0.08 * this.rimLightScale : 0.0;

    uniformBuffer.updateFloat4(
      "uAnimeRimColor",
      this.rimTint[0],
      this.rimTint[1],
      this.rimTint[2],
      rimStrength,
    );
    uniformBuffer.updateFloat4("uAnimeParams", rimPower, faceLift, hairSheen, active ? 1.0 : 0.0);
    uniformBuffer.updateFloat4(
      "uAnimeLightDir",
      this.lightDir[0],
      this.lightDir[1],
      this.lightDir[2],
      0.0,
    );
    uniformBuffer.updateFloat4(
      "uAnimeEyeParallax",
      this.eyeOffsetX,
      this.eyeOffsetY,
      active && this.role === "eyes" ? 0.045 : 0.0,
      this.eyeIntensity,
    );
  }

  override getCustomCode(
    shaderType: string,
    shaderLanguage: ShaderLanguage = this._material.shaderLanguage,
  ): { [pointName: string]: string } | null {
    if (shaderLanguage === ShaderLanguage.WGSL) {
      if (shaderType === "vertex") {
        return {
          CUSTOM_VERTEX_DEFINITIONS: `
            #ifdef MMD_ANIME_RIM
              varying vAnimeUv: vec2f;
            #endif
          `,
          CUSTOM_VERTEX_MAIN_END: `
            #ifdef MMD_ANIME_RIM
              #ifdef UV1
                vertexOutputs.vAnimeUv = uvUpdated;
              #else
                vertexOutputs.vAnimeUv = vec2f(0.5, 0.5);
              #endif
            #endif
          `,
        };
      }
      if (shaderType === "fragment") {
        return {
          CUSTOM_FRAGMENT_DEFINITIONS: `
            #ifdef MMD_ANIME_RIM
              varying vAnimeUv: vec2f;
            #endif
          `,
          CUSTOM_FRAGMENT_BEFORE_FOG: `
            #ifdef MMD_ANIME_RIM
              let anN: vec3f = normalize(normalW);
              let anV: vec3f = normalize(viewDirectionW);
              let anL: vec3f = normalize(-uniforms.uAnimeLightDir.xyz);

              // Soft upward-hemisphere porcelain face lift (keeps Dorm cheeks luminous under any light)
              if (uniforms.uAnimeParams.y > 0.001) {
                let upLift: f32 = clamp(anN.y * 0.5 + 0.65, 0.0, 1.0);
                let liftedRgb: vec3f = min(vec3f(1.0), color.rgb * 1.09 + vec3f(0.035, 0.025, 0.024));
                color = vec4f(mix(color.rgb, liftedRgb, uniforms.uAnimeParams.y * upLift), color.a);
              }

              // Directional anime Fresnel rim glow (biased toward top/key hemisphere)
              let anFresnel: f32 = pow(max(1e-5, clamp(1.0 - abs(dot(anV, anN)), 0.0, 1.0)), max(0.5, uniforms.uAnimeParams.x));
              let anKeyBias: f32 = 0.55 + 0.45 * clamp(dot(anN, anL) * 0.5 + 0.5, 0.0, 1.0);
              let anRimMask: f32 = smoothstep(0.18, 0.85, anFresnel) * anKeyBias;
              color = vec4f(color.rgb + uniforms.uAnimeRimColor.rgb * (anRimMask * uniforms.uAnimeRimColor.a), color.a);

              // Silky crown hair luster accent
              if (uniforms.uAnimeParams.z > 0.001) {
                let anH: vec3f = normalize(anL + anV);
                let anSilk: f32 = pow(max(1e-5, clamp(dot(anN, anH), 0.0, 1.0)), 22.0) * smoothstep(-0.1, 0.7, anN.y);
                color = vec4f(color.rgb + vec3f(0.88, 0.96, 1.0) * (anSilk * uniforms.uAnimeParams.z), color.a);
              }

              #ifdef MMD_ANIME_EYE_PARALLAX
                // Live gaze-driven cornea catchlight shimmer strictly inside the iris atlas half (u < 0.49)
                if (fragmentInputs.vAnimeUv.x < 0.49) {
                  let irisUv: vec2f = fragmentInputs.vAnimeUv + vec2f(uniforms.uAnimeEyeParallax.x * 0.45, uniforms.uAnimeEyeParallax.y * 0.85);
                  let d1: f32 = length((irisUv - vec2f(0.175, 0.34)) * vec2f(2.0, 1.0)) / 0.095;
                  let d2: f32 = length((irisUv - vec2f(0.325, 0.64)) * vec2f(2.0, 1.0)) / 0.060;
                  let glint1: f32 = exp(-(d1 * d1));
                  let glint2: f32 = exp(-(d2 * d2)) * 0.60;
                  color = vec4f(color.rgb + vec3f(0.92, 0.98, 1.0) * (glint1 + glint2) * uniforms.uAnimeEyeParallax.w * 0.28, color.a);
                }
              #endif

              color = vec4f(clamp(color.rgb, vec3f(0.0), vec3f(1.35)), color.a);
            #endif
          `,
        };
      }
      return null;
    }
    if (shaderLanguage !== ShaderLanguage.GLSL) {
      return null;
    }
    if (shaderType === "vertex") {
      return {
        CUSTOM_VERTEX_DEFINITIONS: `
          #ifdef MMD_ANIME_RIM
            varying vec2 vAnimeUv;
          #endif
        `,
        CUSTOM_VERTEX_MAIN_END: `
          #ifdef MMD_ANIME_RIM
            #ifdef UV1
              vAnimeUv = uv;
            #else
              vAnimeUv = vec2(0.5, 0.5);
            #endif
          #endif
        `,
      };
    }
    if (shaderType === "fragment") {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: `
          #ifdef MMD_ANIME_RIM
            varying vec2 vAnimeUv;
          #endif
        `,
        CUSTOM_FRAGMENT_BEFORE_FOG: `
          #ifdef MMD_ANIME_RIM
            vec3 anN = normalize(normalW);
            vec3 anV = normalize(viewDirectionW);
            vec3 anL = normalize(-uAnimeLightDir.xyz);

            // Soft upward-hemisphere porcelain face lift (keeps Dorm cheeks luminous under any light)
            if (uAnimeParams.y > 0.001) {
              float upLift = clamp(anN.y * 0.5 + 0.65, 0.0, 1.0);
              color.rgb = mix(color.rgb, min(vec3(1.0), color.rgb * 1.09 + vec3(0.035, 0.025, 0.024)), uAnimeParams.y * upLift);
            }

            // Directional anime Fresnel rim glow (biased toward top/key hemisphere)
            float anFresnel = pow(clamp(1.0 - abs(dot(anV, anN)), 0.0, 1.0), max(0.5, uAnimeParams.x));
            float anKeyBias = 0.55 + 0.45 * clamp(dot(anN, anL) * 0.5 + 0.5, 0.0, 1.0);
            float anRimMask = smoothstep(0.18, 0.85, anFresnel) * anKeyBias;
            color.rgb += uAnimeRimColor.rgb * (anRimMask * uAnimeRimColor.a);

            // Silky crown hair luster accent
            if (uAnimeParams.z > 0.001) {
              vec3 anH = normalize(anL + anV);
              float anSilk = pow(clamp(dot(anN, anH), 0.0, 1.0), 22.0) * smoothstep(-0.1, 0.7, anN.y);
              color.rgb += vec3(0.88, 0.96, 1.0) * (anSilk * uAnimeParams.z);
            }

            #ifdef MMD_ANIME_EYE_PARALLAX
              // Live gaze-driven cornea catchlight shimmer strictly inside the iris atlas half (u < 0.49)
              if (vAnimeUv.x < 0.49) {
                vec2 irisUv = vAnimeUv + vec2(uAnimeEyeParallax.x * 0.45, uAnimeEyeParallax.y * 0.85);
                float glint1 = exp(-pow(length((irisUv - vec2(0.175, 0.34)) * vec2(2.0, 1.0)) / 0.095, 2.0));
                float glint2 = exp(-pow(length((irisUv - vec2(0.325, 0.64)) * vec2(2.0, 1.0)) / 0.060, 2.0)) * 0.60;
                color.rgb += vec3(0.92, 0.98, 1.0) * (glint1 + glint2) * uAnimeEyeParallax.w * 0.28;
              }
            #endif

            color.rgb = clamp(color.rgb, 0.0, 1.35);
          #endif
        `,
      };
    }
    return null;
  }
}

/**
 * Manages `MmdAnimeRimPlugin` instances across active PMX/MMD materials, keeping rim light,
 * lighting-mood harmonization, eye catchlight parallax, and Cortana Hologram coexistence in sync.
 */
export class MmdAnimeShaderController {
  private readonly plugins = new WeakMap<Material, MmdAnimeRimPlugin>();
  private readonly trackedMaterials = new Set<Material>();
  private enabled = true;
  private suppressedByHologram = false;
  private rimLightScale = 1.0;
  private rimTint: [number, number, number] = [0.80, 0.92, 1.0];
  private lightDir: [number, number, number] = [0.4, -1.0, 1.0];

  attachToMaterials(materials: readonly Material[]): void {
    for (const mat of materials) {
      if (!mat) continue;
      const role = classifyMmdAnimeMaterialRole(mat.name);
      // Attach even for `holo`/`lash` so every PMX material shares the same WebGL2 Material UBO
      // byte layout (prevents GL_INVALID_OPERATION when Cortana Hologram shares an Effect).
      // MmdAnimeRimPlugin itself bypasses shading for `holo`/`lash` in prepareDefines/bindForSubMesh.
      let plugin = this.plugins.get(mat);
      if (!plugin) {
        try {
          plugin = new MmdAnimeRimPlugin(mat, role);
          this.plugins.set(mat, plugin);
        } catch {
          continue;
        }
      }
      this.trackedMaterials.add(mat);
      plugin.setRimLightScale(this.rimLightScale);
      plugin.setLightingTint(this.resolveRoleTint(role), this.lightDir);
      plugin.setEnabled(this.enabled && !this.suppressedByHologram);
    }
  }

  detachRigMaterials(): void {
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setEnabled(false);
    }
    this.trackedMaterials.clear();
  }

  setRimLightScale(scale: number): void {
    this.rimLightScale = clamp(finiteOr(scale, 1.0), 0.35, 1.85);
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setRimLightScale(this.rimLightScale);
    }
  }

  updateLighting(lighting: MtoonLightingUniforms | null): void {
    if (!lighting) {
      this.rimTint = [0.80, 0.92, 1.0];
      this.lightDir = [0.4, -1.0, 1.0];
    } else {
      const lc = lighting.lightColor;
      const maxC = Math.max(0.25, lc[0], lc[1], lc[2]);
      this.rimTint = [
        clamp(0.55 + (lc[0] / maxC) * 0.45, 0.4, 1.0),
        clamp(0.60 + (lc[1] / maxC) * 0.40, 0.4, 1.0),
        clamp(0.65 + (lc[2] / maxC) * 0.35, 0.45, 1.0),
      ];
      this.lightDir = [lighting.lightDir[0], lighting.lightDir[1], lighting.lightDir[2]];
    }
    for (const mat of this.trackedMaterials) {
      const plugin = this.plugins.get(mat);
      if (!plugin) continue;
      plugin.setLightingTint(this.resolveRoleTint(plugin.role), this.lightDir);
    }
  }

  setEyeHighlightParallax(offsetX: number, offsetY: number, intensity = 0.75): void {
    for (const mat of this.trackedMaterials) {
      const plugin = this.plugins.get(mat);
      if (plugin?.role === "eyes") {
        plugin.setEyeHighlightParallax(offsetX, offsetY, intensity);
      }
    }
  }

  setSuppressedByHologram(suppressed: boolean): void {
    this.suppressedByHologram = suppressed === true;
    const active = this.enabled && !this.suppressedByHologram;
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setEnabled(active);
    }
  }

  getState(): MmdAnimeShaderState {
    let eyeMaterialCount = 0;
    for (const mat of this.trackedMaterials) {
      if (this.plugins.get(mat)?.role === "eyes") eyeMaterialCount += 1;
    }
    return {
      enabled: this.enabled && !this.suppressedByHologram,
      suppressedByHologram: this.suppressedByHologram,
      attachedMaterialCount: this.trackedMaterials.size,
      eyeMaterialCount,
      rimLightScale: this.rimLightScale,
      rimTint: [...this.rimTint],
    };
  }

  dispose(): void {
    this.detachRigMaterials();
  }

  private resolveRoleTint(role: MmdAnimeMaterialRole): [number, number, number] {
    if (role === "face") {
      return [
        clamp(this.rimTint[0] * 1.04, 0.5, 1.0),
        clamp(this.rimTint[1] * 0.96, 0.5, 1.0),
        clamp(this.rimTint[2] * 0.94, 0.5, 1.0),
      ];
    }
    return [...this.rimTint];
  }
}
