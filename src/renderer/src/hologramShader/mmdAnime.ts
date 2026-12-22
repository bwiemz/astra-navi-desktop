import type { Material } from "@babylonjs/core/Materials/material";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import {
  clamp,
  finiteOr,
  isEyeHighlightMaterialName,
  sanitizeRgb,
} from "./configAndShaders.ts";
import type {
  MmdAnimeMaterialRole,
  MmdAnimeShaderState,
  MtoonLightingUniforms,
  RgbTuple,
} from "./types.ts";

// --- Studio Dorm-Chibi MMD/PMX Anime Enhancement Shader (`MmdAnimeRimPlugin`) ---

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
