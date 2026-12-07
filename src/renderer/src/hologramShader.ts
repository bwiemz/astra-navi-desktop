import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import type { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import type { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { Effect } from "@babylonjs/core/Materials/effect";
import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { ShaderMaterial } from "@babylonjs/core/Materials/shaderMaterial";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { CreateDisc } from "@babylonjs/core/Meshes/Builders/discBuilder";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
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
  /** Whether to project the floating holographic foot-ring beneath the avatar (default `true`). */
  showFootRing?: boolean;
}

export interface ResolvedCortanaHologramOptions {
  tintColor: [number, number, number];
  fresnelPower: number;
  rimIntensity: number;
  scanlineDensity: number;
  scanlineSpeed: number;
  baseOpacity: number;
  showFootRing: boolean;
}

export const DEFAULT_CORTANA_HOLOGRAM_OPTIONS: Readonly<ResolvedCortanaHologramOptions> = {
  tintColor: [0.22, 0.88, 1.0],
  fresnelPower: 2.4,
  rimIntensity: 1.35,
  scanlineDensity: 52,
  scanlineSpeed: 3.2,
  baseOpacity: 0.48,
  showFootRing: true,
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

let shadersRegistered = false;

/** Registers standalone MToon and Cortana Foot-Ring GLSL programs on `Effect.ShadersStore`. */
export function registerHologramShaders(): void {
  if (shadersRegistered) return;
  shadersRegistered = true;
  Effect.ShadersStore["vrmMtoonVertexShader"] = VRM_MTOON_VERTEX_GLSL;
  Effect.ShadersStore["vrmMtoonFragmentShader"] = VRM_MTOON_FRAGMENT_GLSL;
  Effect.ShadersStore["cortanaFootRingVertexShader"] = CORTANA_FOOT_RING_VERTEX_GLSL;
  Effect.ShadersStore["cortanaFootRingFragmentShader"] = CORTANA_FOOT_RING_FRAGMENT_GLSL;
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
  rimLightScale = 1.0;
  private lightingOverride: MtoonLightingUniforms | null = null;
  private enabledFlag = true;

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
      },
      true,
      true,
    );
    this.config = config;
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

  setLightingOverride(lighting: MtoonLightingUniforms | null): void {
    this.lightingOverride = lighting;
  }

  override isCompatible(): boolean {
    return true;
  }

  override getClassName(): string {
    return "VrmMtoonMaterialPlugin";
  }

  override prepareDefines(defines: MaterialDefines, scene: Scene): void {
    const d = defines as unknown as Record<string, boolean>;
    const texOn = scene.texturesEnabled;
    d["VRM_MTOON"] = this.enabledFlag;
    d["MTOON_SHADE_TEX"] = this.enabledFlag && texOn && this.shadeMultiplyTexture !== null;
    d["MTOON_SHIFT_TEX"] = this.enabledFlag && texOn && this.shadingShiftTexture !== null;
    d["MTOON_MATCAP_TEX"] = this.enabledFlag && texOn && this.matcapTexture !== null;
    d["MTOON_RIM_TEX"] = this.enabledFlag && texOn && this.rimMultiplyTexture !== null;
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("mtoonShadeSampler", "mtoonShiftSampler", "mtoonMatcapSampler", "mtoonRimSampler");
  }

  override getActiveTextures(activeTextures: BaseTexture[]): void {
    if (this.shadeMultiplyTexture) activeTextures.push(this.shadeMultiplyTexture);
    if (this.shadingShiftTexture) activeTextures.push(this.shadingShiftTexture);
    if (this.matcapTexture) activeTextures.push(this.matcapTexture);
    if (this.rimMultiplyTexture) activeTextures.push(this.rimMultiplyTexture);
  }

  override hasTexture(texture: BaseTexture): boolean {
    return (
      texture === this.shadeMultiplyTexture ||
      texture === this.shadingShiftTexture ||
      texture === this.matcapTexture ||
      texture === this.rimMultiplyTexture
    );
  }

  override getUniforms(): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment: string;
  } {
    return {
      ubo: [
        { name: "uMtoonShadeColor", size: 4, type: "vec4" },
        { name: "uMtoonShadingParams", size: 4, type: "vec4" },
        { name: "uMtoonRimColor", size: 4, type: "vec4" },
        { name: "uMtoonRimParams", size: 4, type: "vec4" },
        { name: "uMtoonMatcapColor", size: 4, type: "vec4" },
        { name: "uMtoonLightDir", size: 4, type: "vec4" },
        { name: "uMtoonLightColor", size: 4, type: "vec4" },
        { name: "uMtoonAmbientColor", size: 4, type: "vec4" },
      ],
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
    }
  }

  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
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
          #endif
        `,
        CUSTOM_FRAGMENT_BEFORE_FOG: `
          #ifdef VRM_MTOON
            vec3 mtoonN = normalize(normalW);
            vec3 mtoonV = normalize(viewDirectionW);
            vec3 mtoonL = normalize(-uMtoonLightDir.xyz);
            float mtoonNdotL = dot(mtoonN, mtoonL);
            float mtoonShift = uMtoonShadingParams.x;
            #ifdef MTOON_SHIFT_TEX
              mtoonShift += texture2D(mtoonShiftSampler, vMtoonUV).r * uMtoonRimParams.w;
            #endif
            float mtoonToony = clamp(uMtoonShadingParams.y, 0.0, 1.0);
            float mtoonFeather = max(0.001, 1.0 - mtoonToony);
            float mtoonStep = clamp((mtoonNdotL - (mtoonShift - mtoonFeather)) / (2.0 * mtoonFeather), 0.0, 1.0);

            vec3 mtoonLit = baseColor.rgb * diffuseColor;
            vec3 mtoonShade = mtoonLit * uMtoonShadeColor.rgb;
            #ifdef MTOON_SHADE_TEX
              mtoonShade = texture2D(mtoonShadeSampler, vMtoonUV).rgb * uMtoonShadeColor.rgb;
            #endif

            vec3 mtoonLightCol = max(uMtoonLightColor.rgb, vec3(0.08));
            vec3 mtoonGi = mix(uMtoonAmbientColor.rgb, vec3(dot(uMtoonAmbientColor.rgb, vec3(0.3333))), uMtoonShadingParams.z);
            vec3 mtoonCol = mix(mtoonShade, mtoonLit, mtoonStep) * (mtoonLightCol + mtoonGi * 0.55);

            #ifdef MTOON_MATCAP_TEX
              vec3 mtoonViewN = normalize((view * vec4(mtoonN, 0.0)).xyz);
              vec2 mtoonMatcapUV = clamp(mtoonViewN.xy * 0.5 + 0.5, 0.001, 0.999);
              mtoonCol += texture2D(mtoonMatcapSampler, mtoonMatcapUV).rgb * uMtoonMatcapColor.rgb;
            #endif

            float mtoonRimDot = clamp(1.0 - abs(dot(mtoonV, mtoonN)) + uMtoonRimParams.y, 0.0, 1.0);
            vec3 mtoonRimCol = uMtoonRimColor.rgb * pow(mtoonRimDot, max(0.01, uMtoonRimParams.x)) * uMtoonRimParams.z;
            #ifdef MTOON_RIM_TEX
              mtoonRimCol *= texture2D(mtoonRimSampler, vMtoonUV).rgb;
            #endif
            vec3 mtoonRimLightMix = mix(vec3(1.0), mtoonLightCol + mtoonGi, uMtoonShadingParams.w);
            mtoonCol += mtoonRimCol * mtoonRimLightMix;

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
  private savedState: SavedMaterialVisualState | null = null;

  constructor(material: Material, options: ResolvedCortanaHologramOptions) {
    super(
      material,
      "CortanaHologramPlugin",
      250,
      { CORTANA_HOLOGRAM: false },
      true,
      false,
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

  override isCompatible(): boolean {
    return true;
  }

  override getClassName(): string {
    return "CortanaHologramPlugin";
  }

  override prepareDefines(defines: MaterialDefines): void {
    const d = defines as unknown as Record<string, boolean>;
    d["CORTANA_HOLOGRAM"] = this.enabledFlag;
  }

  override getUniforms(): {
    ubo: Array<{ name: string; size: number; type: string }>;
    fragment: string;
  } {
    return {
      ubo: [
        { name: "uHoloTint", size: 4, type: "vec4" },
        { name: "uHoloParams", size: 4, type: "vec4" },
        { name: "uHoloTime", size: 4, type: "vec4" },
      ],
      fragment: `
        #ifdef CORTANA_HOLOGRAM
          uniform vec4 uHoloTint;
          uniform vec4 uHoloParams;
          uniform vec4 uHoloTime;
        #endif
      `,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (!this.enabledFlag) return;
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
  }

  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    return {
      CUSTOM_FRAGMENT_BEFORE_FOG: `
        #ifdef CORTANA_HOLOGRAM
          vec3 holoN = normalize(normalW);
          vec3 holoV = normalize(viewDirectionW);
          float holoFresnel = pow(clamp(1.0 - abs(dot(holoV, holoN)), 0.0, 1.0), uHoloParams.x);
          float holoScan = 0.5 + 0.5 * sin(vPositionW.y * uHoloParams.y - uHoloTime.x * uHoloParams.z);
          float holoBand = mix(0.84, 1.12, smoothstep(0.35, 0.85, holoScan));
          float holoPulse = 0.94 + 0.06 * sin(uHoloTime.x * 2.4 + vPositionW.y * 1.5);
          float holoLuma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
          vec3 holoBase = mix(color.rgb, vec3(holoLuma) * uHoloTint.rgb * 1.35, 0.62);
          vec3 holoRim = uHoloTint.rgb * (holoFresnel * uHoloParams.w * 1.55);
          color.rgb = (holoBase * holoBand + holoRim) * holoPulse;
          float holoAlpha = clamp(mix(uHoloTint.a, 0.96, holoFresnel * 0.85), 0.15, 0.98);
          color.a = color.a * holoAlpha;
        #endif
      `,
    };
  }
}

export interface CortanaFootRingHandle {
  readonly mesh: Mesh;
  readonly material: ShaderMaterial | StandardMaterial;
  readonly usesShaderMaterial: boolean;
  update(timeSec: number, bounds: { centerX: number; centerY: number; height: number }, options: ResolvedCortanaHologramOptions): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** Builds the floating holographic foot-ring projection mesh beneath the avatar. */
export function createHologramFootRing(
  scene: Scene,
  name: string,
  bounds: { centerX: number; centerY: number; height: number },
  options: ResolvedCortanaHologramOptions,
): CortanaFootRingHandle {
  registerHologramShaders();
  const radius = Math.max(0.45, Math.min(20, finiteOr(bounds.height, 20) * 0.25));
  const mesh = CreateDisc(name, { radius, tessellation: 48 }, scene);
  mesh.rotation.x = Math.PI / 2;
  mesh.isPickable = false;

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

  const update = (
    timeSec: number,
    nextBounds: { centerX: number; centerY: number; height: number },
    nextOpts: ResolvedCortanaHologramOptions,
  ): void => {
    const h = Math.max(1, finiteOr(nextBounds.height, 20));
    const bottom = finiteOr(nextBounds.centerY, h * 0.5) - h * 0.5;
    const floatOffset = Math.sin(timeSec * 2.2) * h * 0.005;
    mesh.position.x = finiteOr(nextBounds.centerX, 0);
    mesh.position.y = bottom + h * 0.014 + floatOffset;
    mesh.position.z = 0;
    const targetScale = (h * 0.25) / radius;
    mesh.scaling.set(targetScale, targetScale, targetScale);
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
    material: mat,
    usesShaderMaterial,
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
  options: ResolvedCortanaHologramOptions;
}

/**
 * Coordinates the optional Cortana Hologram Shader across ANY active PMX (`MmdStandardMaterial`),
 * VRM (`StandardMaterial` + `VrmMtoonMaterialPlugin`), or GLB rig plus the floating foot-ring.
 */
export class CortanaHologramController {
  private readonly scene: Scene;
  private enabled = false;
  private options: ResolvedCortanaHologramOptions = { ...DEFAULT_CORTANA_HOLOGRAM_OPTIONS };
  private timeSec = 0;
  private bounds: { centerX: number; centerY: number; height: number } = {
    centerX: 0,
    centerY: 10,
    height: 20,
  };
  private readonly plugins = new WeakMap<Material, CortanaHologramPlugin>();
  private readonly trackedMaterials = new Set<Material>();
  private footRing: CortanaFootRingHandle | null = null;

  constructor(scene: Scene, initialOptions: CortanaHologramOptions = {}) {
    this.scene = scene;
    this.options = resolveCortanaHologramOptions(initialOptions);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getOptions(): ResolvedCortanaHologramOptions {
    return { ...this.options, tintColor: [...this.options.tintColor] };
  }

  getState(): CortanaHologramShaderState {
    this.pruneDisposedMaterials();
    return {
      enabled: this.enabled,
      attachedMaterialCount: this.trackedMaterials.size,
      footRingActive: this.enabled && this.options.showFootRing && this.footRing !== null,
      options: this.getOptions(),
    };
  }

  /** Attaches the Cortana Hologram plugin cleanly to any rig's materials (PMX, VRM, or GLB). */
  attachToMaterials(materials: readonly Material[]): void {
    this.pruneDisposedMaterials();
    for (const mat of materials) {
      if (!mat || mat.name.startsWith("room-") || mat.name.includes("cortana-foot-ring")) continue;
      let plugin = this.plugins.get(mat);
      if (!plugin) {
        try {
          plugin = new CortanaHologramPlugin(mat, this.options);
          this.plugins.set(mat, plugin);
        } catch {
          continue;
        }
      }
      this.trackedMaterials.add(mat);
      plugin.setEnabled(this.enabled, this.options);
      plugin.setTime(this.timeSec);
    }
    this.syncFootRing();
  }

  /** Clears references to previously attached rig materials when switching/removing models. */
  detachRigMaterials(): void {
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setEnabled(false);
    }
    this.trackedMaterials.clear();
    this.syncFootRing();
  }

  /** Updates avatar world bounds for accurate foot-ring scale & placement. */
  syncBounds(bounds: { centerX: number; centerY: number; height: number }): void {
    this.bounds = {
      centerX: finiteOr(bounds.centerX, 0),
      centerY: finiteOr(bounds.centerY, 10),
      height: Math.max(1, finiteOr(bounds.height, 20)),
    };
    this.footRing?.update(this.timeSec, this.bounds, this.options);
  }

  /** Enables or disables the Cortana Hologram Shader across all active rig materials + foot-ring. */
  setEnabled(enabled: boolean, options?: CortanaHologramOptions): CortanaHologramShaderState {
    if (options) {
      this.options = resolveCortanaHologramOptions({ ...this.options, ...options });
    }
    this.enabled = enabled;
    this.pruneDisposedMaterials();
    // Auto-discover any scene rig materials if not yet tracked (covers PMX/VRM/GLB uniformly).
    if (enabled && this.trackedMaterials.size === 0) {
      this.attachToMaterials(this.scene.materials);
    }
    for (const mat of this.trackedMaterials) {
      const plugin = this.plugins.get(mat);
      if (!plugin) continue;
      plugin.setOptions(this.options);
      plugin.setEnabled(enabled, this.options);
      plugin.setTime(this.timeSec);
    }
    this.syncFootRing();
    return this.getState();
  }

  /** Advances scanline and foot-ring animation by `dtSec` seconds. */
  step(dtSec: number): void {
    if (!this.enabled) return;
    const dt = clamp(finiteOr(dtSec, 0.016), 0, 0.25);
    this.timeSec += dt;
    this.pruneDisposedMaterials();
    for (const mat of this.trackedMaterials) {
      this.plugins.get(mat)?.setTime(this.timeSec);
    }
    if (this.footRing && this.options.showFootRing) {
      this.footRing.update(this.timeSec, this.bounds, this.options);
    }
  }

  private syncFootRing(): void {
    const shouldShow = this.enabled && this.options.showFootRing && this.trackedMaterials.size > 0;
    if (shouldShow) {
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
  }
}
