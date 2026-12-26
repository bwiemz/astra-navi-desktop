import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import type { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh";
import type { Scene } from "@babylonjs/core/scene";
import { modelHeight } from "../../shared/spatialStage.ts";
import type { GltfMaterial } from "../../shared/vrm.ts";
import {
  CORTANA_MOTE_COUNT,
  DEFAULT_CORTANA_HOLOGRAM_OPTIONS,
  clamp,
  finiteOr,
  readSceneLighting,
  registerHologramShaders,
  resolveCortanaHologramOptions,
  resolveMtoonMaterialConfig,
} from "./hologramShader/configAndShaders.ts";
import {
  createCortanaDataMotes,
  createHologramFootRing,
} from "./hologramShader/cortanaFx.ts";
import type {
  CortanaDataMotesHandle,
  CortanaFootRingHandle,
  CortanaHologramOptions,
  CortanaHologramShaderState,
  MtoonLightingUniforms,
  ResolvedCortanaHologramOptions,
  ResolvedMtoonParams,
} from "./hologramShader/types.ts";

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

export type {
  CortanaDataMotesHandle,
  CortanaFootRingHandle,
  CortanaHologramOptions,
  CortanaHologramShaderState,
  EyeHighlightParallaxResult,
  MmdAnimeMaterialRole,
  MmdAnimeShaderState,
  MtoonLightingUniforms,
  ResolvedCortanaHologramOptions,
  ResolvedMtoonParams,
  RgbTuple,
} from "./hologramShader/types.ts";

export {
  CORTANA_FOOT_RING_FRAGMENT_GLSL,
  CORTANA_FOOT_RING_FRAGMENT_WGSL,
  CORTANA_FOOT_RING_VERTEX_GLSL,
  CORTANA_FOOT_RING_VERTEX_WGSL,
  CORTANA_MOTE_COUNT,
  DEFAULT_CORTANA_HOLOGRAM_OPTIONS,
  VRM_MTOON_FRAGMENT_GLSL,
  VRM_MTOON_FRAGMENT_WGSL,
  VRM_MTOON_VERTEX_GLSL,
  VRM_MTOON_VERTEX_WGSL,
  computeEyeHighlightParallax,
  createSinglePassMtoonShaderMaterial,
  isEyeHighlightMaterialName,
  parseHexRgb,
  registerHologramShaders,
  registerHologramWgslShaders,
  resolveCortanaHologramOptions,
  resolveMtoonMaterialConfig,
} from "./hologramShader/configAndShaders.ts";

export {
  createCortanaDataMotes,
  createHologramFootRing,
} from "./hologramShader/cortanaFx.ts";

export {
  MmdAnimeRimPlugin,
  MmdAnimeShaderController,
  classifyMmdAnimeMaterialRole,
} from "./hologramShader/mmdAnime.ts";

// --- Single-Pass VRM MToon Material Plugin (preserves skinning + morphs) ---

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
      height: modelHeight(bounds.height),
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
