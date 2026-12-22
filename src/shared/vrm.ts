/**
 * Pure TypeScript VRM 1.0 (and VRM 0.x fallback) glTF 2.0 binary parser &
 * deterministic Verlet spring-bone physics solver.
 *
 * Hardened against malformed containers, integer/allocation bombs, oversized
 * textures, unsafe image MIMEs, non-finite transforms, and invalid indices.
 * Shared across Electron main (`core/modelBundle.ts`) and Chromium renderer
 * (`renderer/src/vrmLoader.ts`) with zero `node:*` or third-party loader
 * dependencies.
 */

import {
  extractImageBytes,
  inspectEmbeddedImage,
  readAccessorFloat32,
  readAccessorIndices,
} from "./vrm/accessorsAndImages.ts";
import {
  asNonNegInt,
  asNumber,
  asRecord,
  asString,
  asVec3,
  clampFinite,
  extractGlbChunks,
  MAX_ACCESSOR_COUNT,
  MAX_ACCESSORS,
  MAX_BUFFER_VIEWS,
  MAX_GLB_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_JSON_CHUNK_BYTES,
  MAX_MATERIALS,
  MAX_MESHES,
  MAX_NODES,
  MAX_PRIMITIVES,
  MAX_SKINS,
  MAX_TEXTURE_DIM,
  parseVrm0Meta,
  parseVrm1Meta,
  sanitizeAccessors,
  sanitizeBufferViews,
  sanitizeImages,
  sanitizeMaterials,
  sanitizeMeshes,
  sanitizeNodes,
  sanitizeSkins,
  sanitizeTextures,
  vec3ObjToTuple,
  VRM0_BONE_MAP,
  VRM0_EXPRESSION_MAP,
  VRM_VISEME_PRESETS,
} from "./vrm/gltfSanitizers.ts";
import {
  computeParentSpaceSpringRotation,
  invertUnitQuat,
  multiplyQuats,
  normalizeQuat,
  quatFromUnitVectors,
  rotateVec3ByQuat,
  VerletSpringSolver,
} from "./vrm/springPhysics.ts";
import { ZeroGcVerletSolver } from "./vrm/zeroGcVerlet.ts";
import type {
  GltfAccessor,
  GltfBufferView,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfMeshPrimitive,
  GltfNode,
  GltfSkin,
  GltfTexture,
  GltfTextureInfo,
  ParsedVrmDocument,
  QuatTuple,
  SpringRuntimeChainState,
  SpringRuntimeJointState,
  Vec3Tuple,
  VerletSpringStepHooks,
  VrmExpressionDef,
  VrmMeta,
  VrmMorphBind,
  VrmMtoonExtension,
  VrmSpringChain,
  VrmSpringCollider,
  VrmSpringJoint,
  VrmSummary,
  VrmVisemePreset,
  ZeroGcVerletConfig,
  ZeroGcVerletConstraintInit,
  ZeroGcVerletParticleInit,
  ZeroGcVerletSphereCollider,
} from "./vrm/types.ts";

export {
  computeParentSpaceSpringRotation,
  extractImageBytes,
  inspectEmbeddedImage,
  invertUnitQuat,
  MAX_ACCESSOR_COUNT,
  MAX_ACCESSORS,
  MAX_BUFFER_VIEWS,
  MAX_GLB_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_JSON_CHUNK_BYTES,
  MAX_MATERIALS,
  MAX_MESHES,
  MAX_NODES,
  MAX_PRIMITIVES,
  MAX_SKINS,
  MAX_TEXTURE_DIM,
  multiplyQuats,
  normalizeQuat,
  quatFromUnitVectors,
  readAccessorFloat32,
  readAccessorIndices,
  rotateVec3ByQuat,
  VerletSpringSolver,
  VRM_VISEME_PRESETS,
  ZeroGcVerletSolver,
  type GltfAccessor,
  type GltfBufferView,
  type GltfImage,
  type GltfMaterial,
  type GltfMesh,
  type GltfMeshPrimitive,
  type GltfNode,
  type GltfSkin,
  type GltfTexture,
  type GltfTextureInfo,
  type ParsedVrmDocument,
  type QuatTuple,
  type SpringRuntimeChainState,
  type SpringRuntimeJointState,
  type Vec3Tuple,
  type VerletSpringStepHooks,
  type VrmExpressionDef,
  type VrmMeta,
  type VrmMorphBind,
  type VrmMtoonExtension,
  type VrmSpringChain,
  type VrmSpringCollider,
  type VrmSpringJoint,
  type VrmSummary,
  type VrmVisemePreset,
  type ZeroGcVerletConfig,
  type ZeroGcVerletConstraintInit,
  type ZeroGcVerletParticleInit,
  type ZeroGcVerletSphereCollider,
};

/** Fast metadata check for model import dialogs and bundle indexing. */
export function readVrmSummary(bytes: Uint8Array): VrmSummary | null {
  try {
    const parsed = parseVrmGlb(bytes);
    return {
      specVersion: parsed.meta.specVersion,
      name: parsed.meta.name,
      version: parsed.meta.version,
      authors: parsed.meta.authors,
      license: parsed.meta.licenseUrl,
      comment: parsed.meta.comment,
    };
  } catch {
    return null;
  }
}

/** Parses a `.vrm` binary GLB file into structured VRM 1.0 metadata, humanoid bones, expressions, and spring chains. */
export function parseVrmGlb(bytes: Uint8Array): ParsedVrmDocument {
  const { json, bin } = extractGlbChunks(bytes);
  const nodes = sanitizeNodes(json["nodes"]);
  const meshes = sanitizeMeshes(json["meshes"]);
  const materials = sanitizeMaterials(json["materials"]);
  const textures = sanitizeTextures(json["textures"]);
  const images = sanitizeImages(json["images"]);
  const skins = sanitizeSkins(json["skins"]);
  const accessors = sanitizeAccessors(json["accessors"]);
  const bufferViews = sanitizeBufferViews(json["bufferViews"]);
  const rawScenes = Array.isArray(json["scenes"]) ? json["scenes"] : [];
  const scenes = rawScenes.slice(0, 32).map((s) => {
    const rec = asRecord(s);
    const sNodes = Array.isArray(rec?.["nodes"])
      ? rec["nodes"].filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0)
      : undefined;
    return sNodes ? { nodes: sNodes } : {};
  });
  const rawDefaultScene = asNonNegInt(json["scene"]) ?? 0;
  const defaultScene = rawDefaultScene < scenes.length ? rawDefaultScene : 0;

  const extensions = asRecord(json["extensions"]) ?? {};
  const vrmcVrm = asRecord(extensions["VRMC_vrm"]);
  const vrmcSpring = asRecord(extensions["VRMC_springBone"]);
  const vrm0 = asRecord(extensions["VRM"]);

  const humanoidBones: Record<string, number> = {};
  const expressions: Record<string, VrmExpressionDef> = {};
  const springs: VrmSpringChain[] = [];
  let meta: VrmMeta;

  if (vrmcVrm) {
    meta = parseVrm1Meta(vrmcVrm, nodes);
    const humanoid = asRecord(vrmcVrm["humanoid"]);
    const humanBones = asRecord(humanoid?.["humanBones"]);
    if (humanBones) {
      for (const [boneName, entry] of Object.entries(humanBones)) {
        const rec = asRecord(entry);
        const nodeIdx = asNonNegInt(rec?.["node"]);
        if (nodeIdx !== undefined && nodeIdx < nodes.length) {
          humanoidBones[boneName] = nodeIdx;
        }
      }
    }

    const exprBlock = asRecord(vrmcVrm["expressions"]);
    const parseExprGroup = (group: Record<string, unknown> | null) => {
      if (!group) return;
      for (const [presetName, rawDef] of Object.entries(group)) {
        const def = asRecord(rawDef);
        if (!def) continue;
        const rawBinds = Array.isArray(def["morphTargetBinds"]) ? def["morphTargetBinds"] : [];
        const binds: VrmMorphBind[] = [];
        for (const item of rawBinds) {
          const b = asRecord(item);
          const nodeIdx = asNonNegInt(b?.["node"]);
          const morphIdx = asNonNegInt(b?.["index"]);
          if (nodeIdx === undefined || morphIdx === undefined || nodeIdx >= nodes.length) continue;
          binds.push({
            node: nodeIdx,
            index: morphIdx,
            weight: asNumber(b?.["weight"], 1),
          });
        }
        expressions[presetName] = {
          name: presetName,
          preset: presetName,
          isBinary: def["isBinary"] === true,
          binds,
        };
      }
    };
    parseExprGroup(asRecord(exprBlock?.["preset"]));
    parseExprGroup(asRecord(exprBlock?.["custom"]));

    if (vrmcSpring) {
      const rawColliders = Array.isArray(vrmcSpring["colliders"]) ? vrmcSpring["colliders"] : [];
      const parsedColliders: VrmSpringCollider[] = [];
      for (const item of rawColliders) {
        const c = asRecord(item);
        const nodeIdx = asNonNegInt(c?.["node"]);
        const shapeRec = asRecord(c?.["shape"]);
        const sphere = asRecord(shapeRec?.["sphere"]);
        const capsule = asRecord(shapeRec?.["capsule"]);
        if (nodeIdx === undefined || nodeIdx >= nodes.length) continue;
        if (capsule) {
          parsedColliders.push({
            node: nodeIdx,
            shape: "capsule",
            offset: asVec3(capsule["offset"], [0, 0, 0]),
            radius: Math.max(0.001, asNumber(capsule["radius"], 0.05)),
            tail: asVec3(capsule["tail"], [0, 0.1, 0]),
          });
        } else if (sphere) {
          parsedColliders.push({
            node: nodeIdx,
            shape: "sphere",
            offset: asVec3(sphere["offset"], [0, 0, 0]),
            radius: Math.max(0.001, asNumber(sphere["radius"], 0.05)),
          });
        }
      }

      const rawGroups = Array.isArray(vrmcSpring["colliderGroups"])
        ? vrmcSpring["colliderGroups"]
        : [];
      const groups: VrmSpringCollider[][] = rawGroups.map((g) => {
        const rec = asRecord(g);
        const indices = Array.isArray(rec?.["colliders"]) ? rec["colliders"] : [];
        const out: VrmSpringCollider[] = [];
        for (const idx of indices) {
          if (typeof idx === "number" && Number.isInteger(idx) && parsedColliders[idx]) {
            out.push(parsedColliders[idx]);
          }
        }
        return out;
      });

      const rawSprings = Array.isArray(vrmcSpring["springs"]) ? vrmcSpring["springs"] : [];
      for (let sIdx = 0; sIdx < rawSprings.length; sIdx += 1) {
        const s = asRecord(rawSprings[sIdx]);
        if (!s) continue;
        const rawJoints = Array.isArray(s["joints"]) ? s["joints"] : [];
        const joints: VrmSpringJoint[] = [];
        for (const item of rawJoints) {
          const j = asRecord(item);
          const jNode = asNonNegInt(j?.["node"]);
          if (!j || jNode === undefined || jNode >= nodes.length) continue;
          joints.push({
            node: jNode,
            hitRadius: Math.max(0, asNumber(j["hitRadius"], 0.02)),
            stiffness: Math.max(0, asNumber(j["stiffness"], 1)),
            gravityPower: Math.max(0, asNumber(j["gravityPower"], 0)),
            gravityDir: asVec3(j["gravityDir"], [0, -1, 0]),
            dragForce: Math.min(1, Math.max(0, asNumber(j["dragForce"], 0.5))),
          });
        }
        const chainColliders: VrmSpringCollider[] = [];
        const cgIndices = Array.isArray(s["colliderGroups"]) ? s["colliderGroups"] : [];
        for (const cgIdx of cgIndices) {
          if (typeof cgIdx === "number" && Number.isInteger(cgIdx) && groups[cgIdx]) {
            chainColliders.push(...groups[cgIdx]);
          }
        }
        if (joints.length >= 2) {
          const centerNode = asNonNegInt(s["center"]);
          springs.push({
            name: asString(s["name"], `spring-${sIdx}`),
            joints,
            colliders: chainColliders,
            ...(centerNode !== undefined && centerNode < nodes.length ? { center: centerNode } : {}),
          });
        }
      }
    }
  } else if (vrm0) {
    meta = parseVrm0Meta(vrm0);
    const humanoid = asRecord(vrm0["humanoid"]);
    const humanBones = Array.isArray(humanoid?.["humanBones"]) ? humanoid["humanBones"] : [];
    for (const item of humanBones) {
      const b = asRecord(item);
      const nodeIdx = asNonNegInt(b?.["node"]);
      if (!b || typeof b["bone"] !== "string" || nodeIdx === undefined || nodeIdx >= nodes.length) {
        continue;
      }
      const canonicalBone = VRM0_BONE_MAP[b["bone"]] ?? b["bone"];
      humanoidBones[canonicalBone] = nodeIdx;
    }

    const blendMaster = asRecord(vrm0["blendShapeMaster"]);
    const blendGroups = Array.isArray(blendMaster?.["blendShapeGroups"])
      ? blendMaster["blendShapeGroups"]
      : [];
    for (const item of blendGroups) {
      const g = asRecord(item);
      if (!g) continue;
      const rawPreset = asString(g["presetName"], asString(g["name"], "")).toLowerCase();
      const mapped = VRM0_EXPRESSION_MAP[rawPreset] ?? asString(g["name"], rawPreset);
      if (!mapped) continue;
      const rawBinds = Array.isArray(g["binds"]) ? g["binds"] : [];
      const binds: VrmMorphBind[] = [];
      for (const bItem of rawBinds) {
        const b = asRecord(bItem);
        const meshIdx = asNonNegInt(b?.["mesh"]);
        const morphIdx = asNonNegInt(b?.["index"]);
        if (meshIdx === undefined || morphIdx === undefined) continue;
        const nodeIdx = nodes.findIndex((n) => n.mesh === meshIdx);
        if (nodeIdx >= 0) {
          binds.push({
            node: nodeIdx,
            mesh: meshIdx,
            index: morphIdx,
            weight: asNumber(b?.["weight"], 100) / 100,
          });
        }
      }
      expressions[mapped] = {
        name: mapped,
        preset: mapped,
        isBinary: g["isBinary"] === true,
        binds,
      };
    }

    const secAnim = asRecord(vrm0["secondaryAnimation"]);
    const rawColliderGroups = Array.isArray(secAnim?.["colliderGroups"])
      ? secAnim["colliderGroups"]
      : [];
    const colliderGroups: VrmSpringCollider[][] = rawColliderGroups.map((cg) => {
      const rec = asRecord(cg);
      const nodeIdx = asNonNegInt(rec?.["node"]);
      const cols = Array.isArray(rec?.["colliders"]) ? rec["colliders"] : [];
      if (nodeIdx === undefined || nodeIdx >= nodes.length) return [];
      return cols
        .map((c) => asRecord(c))
        .filter((c): c is Record<string, unknown> => c !== null)
        .map((c) => ({
          node: nodeIdx,
          shape: "sphere" as const,
          offset: vec3ObjToTuple(c["offset"], [0, 0, 0]),
          radius: Math.max(0.001, asNumber(c["radius"], 0.05)),
        }));
    });

    const boneGroups = Array.isArray(secAnim?.["boneGroups"]) ? secAnim["boneGroups"] : [];
    for (let gIdx = 0; gIdx < boneGroups.length; gIdx += 1) {
      const bg = asRecord(boneGroups[gIdx]);
      if (!bg) continue;
      const boneIndices = Array.isArray(bg["bones"]) ? bg["bones"] : [];
      const stiffness = Math.max(0, asNumber(bg["stiffiness"] ?? bg["stiffness"], 1));
      const gravityPower = Math.max(0, asNumber(bg["gravityPower"], 0));
      const gravityDir = vec3ObjToTuple(bg["gravityDir"], [0, -1, 0]);
      const dragForce = Math.min(1, Math.max(0, asNumber(bg["dragForce"], 0.4)));
      const hitRadius = Math.max(0, asNumber(bg["hitRadius"], 0.02));
      const colGroupRefs = Array.isArray(bg["colliderGroups"]) ? bg["colliderGroups"] : [];
      const chainColliders: VrmSpringCollider[] = [];
      for (const cgIdx of colGroupRefs) {
        if (typeof cgIdx === "number" && Number.isInteger(cgIdx) && colliderGroups[cgIdx]) {
          chainColliders.push(...colliderGroups[cgIdx]);
        }
      }
      for (const rootNode of boneIndices) {
        if (typeof rootNode !== "number" || !Number.isInteger(rootNode) || rootNode < 0 || rootNode >= nodes.length) {
          continue;
        }
        const chainNodes: number[] = [];
        let cursor: number | undefined = rootNode;
        const visited = new Set<number>();
        while (
          cursor !== undefined &&
          cursor >= 0 &&
          cursor < nodes.length &&
          !visited.has(cursor) &&
          chainNodes.length < 32
        ) {
          visited.add(cursor);
          chainNodes.push(cursor);
          cursor = nodes[cursor]?.children?.[0];
        }
        if (chainNodes.length >= 2) {
          const centerNode = asNonNegInt(bg["center"]);
          springs.push({
            name: asString(bg["comment"], `vrm0-spring-${gIdx}-${rootNode}`),
            joints: chainNodes.map((node) => ({
              node,
              hitRadius,
              stiffness,
              gravityPower,
              gravityDir,
              dragForce,
            })),
            colliders: chainColliders,
            ...(centerNode !== undefined && centerNode < nodes.length ? { center: centerNode } : {}),
          });
        }
      }
    }

    // Map VRM 0.x `materialProperties` (VRM/MToon) onto canonical `VRMC_materials_mtoon`.
    const vrm0Mats = Array.isArray(vrm0["materialProperties"]) ? vrm0["materialProperties"] : [];
    for (let mIdx = 0; mIdx < Math.min(vrm0Mats.length, materials.length); mIdx += 1) {
      const mp = asRecord(vrm0Mats[mIdx]);
      const mat = materials[mIdx];
      if (!mp || !mat || mat.extensions?.VRMC_materials_mtoon) continue;
      const shader = asString(mp["shader"], "");
      if (shader && !/mtoon/i.test(shader)) continue;
      const vecProps = asRecord(mp["vectorProperties"]) ?? {};
      const fltProps = asRecord(mp["floatProperties"]) ?? {};
      const texProps = asRecord(mp["textureProperties"]) ?? {};
      const mtoon: VrmMtoonExtension = { specVersion: "0.x" };
      if (Array.isArray(vecProps["_ShadeColor"])) {
        mtoon.shadeColorFactor = asVec3(vecProps["_ShadeColor"], [0.8, 0.8, 0.8]);
      }
      const shadeTexIdx = asNonNegInt(texProps["_ShadeTexture"]);
      if (shadeTexIdx !== undefined) mtoon.shadeMultiplyTexture = { index: shadeTexIdx };
      const toony = clampFinite(fltProps["_ShadeToony"], 0, 1);
      if (toony !== undefined) mtoon.shadingToonyFactor = toony;
      const shift = clampFinite(fltProps["_ShadeShift"], -1, 1);
      if (shift !== undefined) mtoon.shadingShiftFactor = shift;
      const gi = clampFinite(fltProps["_IndirectLightIntensity"], 0, 1);
      if (gi !== undefined) mtoon.giEqualizationFactor = 1 - gi;
      const matcapIdx = asNonNegInt(texProps["_SphereAdd"]);
      if (matcapIdx !== undefined) {
        mtoon.matcapTexture = { index: matcapIdx };
        mtoon.matcapFactor = [1, 1, 1];
      }
      if (Array.isArray(vecProps["_RimColor"])) {
        mtoon.parametricRimColorFactor = asVec3(vecProps["_RimColor"], [0, 0, 0]);
      }
      const rimPow = clampFinite(fltProps["_RimFresnelPower"], 0.01, 100);
      if (rimPow !== undefined) mtoon.parametricRimFresnelPowerFactor = rimPow;
      const rimLift = clampFinite(fltProps["_RimLift"], -1, 1);
      if (rimLift !== undefined) mtoon.parametricRimLiftFactor = rimLift;
      const rimMix = clampFinite(fltProps["_RimLightingMix"], 0, 1);
      if (rimMix !== undefined) mtoon.rimLightingMixFactor = rimMix;
      const rimTexIdx = asNonNegInt(texProps["_RimTexture"]);
      if (rimTexIdx !== undefined) mtoon.rimMultiplyTexture = { index: rimTexIdx };
      const outlineModeNum = fltProps["_OutlineWidthMode"];
      if (outlineModeNum === 1) mtoon.outlineWidthMode = "worldCoordinates";
      else if (outlineModeNum === 2) mtoon.outlineWidthMode = "screenCoordinates";
      else if (outlineModeNum === 0) mtoon.outlineWidthMode = "none";
      const outlineWidth = clampFinite(fltProps["_OutlineWidth"], 0, 10);
      if (outlineWidth !== undefined) {
        // VRM 0.x outline width is in centimeters (0..1 -> 0..0.01m).
        mtoon.outlineWidthFactor = Math.min(1, outlineWidth * 0.01);
      }
      if (Array.isArray(vecProps["_OutlineColor"])) {
        mtoon.outlineColorFactor = asVec3(vecProps["_OutlineColor"], [0, 0, 0]);
      }
      const emIdx = asNonNegInt(texProps["_EmissionMap"]);
      if (emIdx !== undefined && !mat.emissiveTexture) mat.emissiveTexture = { index: emIdx };
      if (Array.isArray(vecProps["_EmissionColor"]) && !mat.emissiveFactor) {
        mat.emissiveFactor = asVec3(vecProps["_EmissionColor"], [0, 0, 0]);
      }
      const bumpIdx = asNonNegInt(texProps["_BumpMap"]);
      if (bumpIdx !== undefined && !mat.normalTexture) mat.normalTexture = { index: bumpIdx };
      mat.extensions = { ...mat.extensions, VRMC_materials_mtoon: mtoon };
    }
  } else {
    throw new Error("GLB file does not contain VRMC_vrm (1.0) or VRM (0.x) extension metadata.");
  }

  return {
    meta,
    humanoidBones,
    expressions,
    springs,
    nodes,
    meshes,
    materials,
    textures,
    images,
    skins,
    accessors,
    bufferViews,
    scenes,
    defaultScene,
    binChunk: bin,
  };
}
