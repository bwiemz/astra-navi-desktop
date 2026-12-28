import { Bone } from "@babylonjs/core/Bones/bone";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";
import type { Scene } from "@babylonjs/core/scene";
import {
  extractImageBytes,
  inspectEmbeddedImage,
  parseVrmGlb,
  readAccessorFloat32,
  readAccessorIndices,
  VerletSpringSolver,
  type ParsedVrmDocument,
  type VrmMeta,
} from "../../shared/vrm.ts";
import {
  createVrmMtoonMaterial,
  type MtoonLightingUniforms,
  type VrmMtoonMaterialHandle,
} from "./hologramShader.ts";
import { shareOneMorphShader } from "./stage/morphShader.ts";

export interface LoadedVrmRig {
  readonly doc: ParsedVrmDocument;
  readonly meta: VrmMeta;
  readonly root: TransformNode;
  readonly meshes: Mesh[];
  /** Built single-pass MToon/Standard materials bound to this rig's meshes. */
  readonly materials: readonly StandardMaterial[];
  /** Detailed MToon material handles for lighting sync and preset inspection. */
  readonly mtoonMaterials: readonly VrmMtoonMaterialHandle[];
  /** Minimal count of ancestor + spring nodes whose world matrices are updated per physics tick. */
  readonly springDirtyNodeCount: number;
  /** Humanoid bone name (e.g. `head`, `hips`, `leftUpperArm`) -> Babylon `TransformNode`. */
  readonly humanNodes: ReadonlyMap<string, TransformNode>;
  /** All canonical VRM expression preset names available on this model. */
  readonly expressionNames: ReadonlySet<string>;
  /** Sets a VRM expression or viseme weight (`aa`, `ih`, `ou`, `ee`, `oh`, `blink`, `happy`, ...). */
  setExpression(name: string, weight: number): void;
  /** Poses a canonical VRM humanoid bone relative to its rest local orientation. */
  setBoneLocalRotation(boneName: string, rotation: Quaternion): void;
  /** Resets every humanoid bone (including legs, hands, fingers, and hips position) back to its rest pose. */
  resetAllHumanoidBones(): void;
  /** Advances spring-bone physics chains (`VRMC_springBone`) by `dt` seconds with optional external wind force. */
  stepSpringBones(dt: number, externalForce?: readonly [number, number, number]): void;
  /** Syncs directional/ambient stage lighting uniforms into all single-pass MToon materials. */
  updateLighting(lighting: MtoonLightingUniforms | null): void;
  /** Advances MToon 1.0 UV animation time across all materials. */
  setMaterialTime(timeSec: number): void;
  /** Updates eye-highlight catchlight UV parallax on eye/iris/cornea MToon materials (`EM-1B`). */
  setEyeHighlightParallax(offsetX: number, offsetY: number, intensity?: number): void;
  /** Applies custom outline / specular / rim toon overrides cleanly. */
  applyShaderPreset(preset: {
    specularScale?: number;
    rimLight?: number;
    outlineThickness?: number;
  }): void;
  dispose(): void;
}

const MAX_MORPH_TARGETS_PER_PRIM = 256;

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function wouldCreateNodeCycle(parentOf: ReadonlyMap<number, number>, parentIdx: number, childIdx: number): boolean {
  if (parentIdx === childIdx) return true;
  let cursor: number | undefined = parentIdx;
  const seen = new Set<number>([childIdx]);
  while (cursor !== undefined) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parentOf.get(cursor);
  }
  return false;
}

/**
 * Computes shortest-arc rotation quaternion from unit vector `from` to unit vector `to`,
 * handling the antiparallel (180°) case cleanly without NaNs.
 */
function quaternionFromUnitVectorsSafe(from: Vector3, to: Vector3, out: Quaternion): Quaternion {
  const f = from.lengthSquared() > 1e-10 ? from.normalizeToNew() : new Vector3(0, -1, 0);
  const t = to.lengthSquared() > 1e-10 ? to.normalizeToNew() : new Vector3(0, -1, 0);
  const dot = Vector3.Dot(f, t);
  if (dot >= 1 - 1e-6) {
    out.set(0, 0, 0, 1);
    return out;
  }
  if (dot <= -1 + 1e-6) {
    const ortho = Math.abs(f.x) < 0.85 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
    const axis = Vector3.Cross(f, ortho).normalize();
    out.set(axis.x, axis.y, axis.z, 0);
    return out;
  }
  Quaternion.FromUnitVectorsToRef(f, t, out);
  return out;
}

/**
 * Pure `@babylonjs/core` loader for `.vrm` (VRM 1.0 & VRM 0.x) binary GLB avatars.
 * Builds skinned/morphed meshes, VRM humanoid bone nodes, expression bindings,
 * single-pass MToon materials with validated embedded textures, and parent-space
 * `VRMC_springBone` physics with dirty-subtree matrix updates.
 */
export async function loadVrmIntoScene(
  scene: Scene,
  bytes: Uint8Array,
  name = "vrm-avatar",
): Promise<LoadedVrmRig> {
  const doc = parseVrmGlb(bytes);
  const root = new TransformNode(`${name}:root`, scene);
  // VRM 1.0 avatars face +Z; rotate 180 deg around Y so they face Astra's camera at -Z, and mirror Z for RH->LH glTF coords.
  root.scaling = new Vector3(1, 1, -1);
  root.rotationQuaternion = Quaternion.RotationYawPitchRoll(Math.PI, 0, 0);

  const objectUrls: string[] = [];
  const textures: Texture[] = [];
  const imageTextureCache = new Map<number, Texture | null>();
  const mtoonMaterials: VrmMtoonMaterialHandle[] = [];
  const materials: StandardMaterial[] = [];
  const skeletons: Skeleton[] = [];
  const morphManagers: MorphTargetManager[] = [];
  const meshes: Mesh[] = [];
  const meshMaterialIndices: (number | undefined)[] = [];
  const nodeTransforms: TransformNode[] = [];

  const dispose = (): void => {
    for (const mesh of meshes) mesh.dispose();
    for (const manager of morphManagers) manager.dispose();
    for (const skel of skeletons) skel.dispose();
    for (const handle of mtoonMaterials) handle.dispose();
    for (const tex of textures) tex.dispose();
    for (const tn of nodeTransforms) tn.dispose();
    root.dispose();
    for (const url of objectUrls) {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    }
  };

  try {
    // --- Single-Pass VRM MToon materials & validated embedded textures -----
    const getTextureForImage = (imageIndex: number): Texture | null => {
      if (imageTextureCache.has(imageIndex)) {
        return imageTextureCache.get(imageIndex) ?? null;
      }
      const img = extractImageBytes(doc, imageIndex);
      if (!img || !inspectEmbeddedImage(img.bytes, img.mimeType).ok) {
        imageTextureCache.set(imageIndex, null);
        return null;
      }
      if (typeof URL === "undefined" || typeof Blob === "undefined") {
        imageTextureCache.set(imageIndex, null);
        return null;
      }
      try {
        const copy = new Uint8Array(img.bytes.byteLength);
        copy.set(img.bytes);
        const blob = new Blob([copy], { type: img.mimeType });
        const objUrl = URL.createObjectURL(blob);
        objectUrls.push(objUrl);
        const tex = new Texture(objUrl, scene, false, false);
        textures.push(tex);
        imageTextureCache.set(imageIndex, tex);
        return tex;
      } catch {
        imageTextureCache.set(imageIndex, null);
        return null;
      }
    };

    const resolveGltfTexture = (texIndex: number | undefined): Texture | null => {
      if (typeof texIndex !== "number") return null;
      const srcIdx = doc.textures[texIndex]?.source;
      if (typeof srcIdx !== "number") return null;
      return getTextureForImage(srcIdx);
    };

    for (let i = 0; i < doc.materials.length; i += 1) {
      const gm = doc.materials[i];
      const handle = createVrmMtoonMaterial(
        scene,
        `${name}:mtoon:${gm?.name ?? i}`,
        gm,
        resolveGltfTexture,
      );
      mtoonMaterials.push(handle);
      materials.push(handle.material);
    }

    // --- Scene node hierarchy (cycle-safe) --------------------------------
    for (let idx = 0; idx < doc.nodes.length; idx += 1) {
      const node = doc.nodes[idx];
      const tn = new TransformNode(node?.name ?? `node-${idx}`, scene);
      if (node?.translation) {
        tn.position = new Vector3(
          finiteOr(node.translation[0], 0),
          finiteOr(node.translation[1], 0),
          finiteOr(node.translation[2], 0),
        );
      }
      if (node?.rotation) {
        const q = new Quaternion(
          finiteOr(node.rotation[0], 0),
          finiteOr(node.rotation[1], 0),
          finiteOr(node.rotation[2], 0),
          finiteOr(node.rotation[3], 1),
        );
        tn.rotationQuaternion = q.lengthSquared() > 1e-8 ? q.normalize() : Quaternion.Identity();
      } else {
        tn.rotationQuaternion = Quaternion.Identity();
      }
      if (node?.scale) {
        const sx = finiteOr(node.scale[0], 1);
        const sy = finiteOr(node.scale[1], 1);
        const sz = finiteOr(node.scale[2], 1);
        tn.scaling = new Vector3(
          Math.abs(sx) < 1e-5 ? 1 : sx,
          Math.abs(sy) < 1e-5 ? 1 : sy,
          Math.abs(sz) < 1e-5 ? 1 : sz,
        );
      }
      nodeTransforms.push(tn);
    }

    const parentOf = new Map<number, number>();
    for (let p = 0; p < doc.nodes.length; p += 1) {
      const children = doc.nodes[p]?.children ?? [];
      for (const childIdx of children) {
        if (!Number.isInteger(childIdx) || childIdx < 0 || childIdx >= nodeTransforms.length) continue;
        if (parentOf.has(childIdx) || wouldCreateNodeCycle(parentOf, p, childIdx)) continue;
        const child = nodeTransforms[childIdx];
        const parent = nodeTransforms[p];
        if (child && parent) {
          child.parent = parent;
          parentOf.set(childIdx, p);
        }
      }
    }
    const sceneRoots = doc.scenes[doc.defaultScene]?.nodes ?? [];
    for (let i = 0; i < nodeTransforms.length; i += 1) {
      if (!parentOf.has(i) || sceneRoots.includes(i)) {
        const tn = nodeTransforms[i];
        if (tn && !tn.parent) tn.parent = root;
      }
    }

    // Record rest local quaternions so additive/procedural bone offsets always compose from bind pose.
    const restLocalRotations = new Map<number, Quaternion>();
    for (let i = 0; i < nodeTransforms.length; i += 1) {
      const q = nodeTransforms[i]?.rotationQuaternion;
      restLocalRotations.set(i, q ? q.clone() : Quaternion.Identity());
    }

    // --- Meshes & Morph Targets (mapped per glTF node index -> MorphTarget[][]) ---
    const nodeMorphTargets = new Map<number, MorphTarget[][]>();
    const meshToNodeSkeleton = new Map<number, Skeleton>();

    for (let sIdx = 0; sIdx < doc.skins.length; sIdx += 1) {
      const skin = doc.skins[sIdx];
      if (!skin) continue;
      const skel = new Skeleton(`${name}:skel:${skin.name ?? sIdx}`, `skel-${sIdx}`, scene);
      let ibmData: Float32Array | null = null;
      if (typeof skin.inverseBindMatrices === "number") {
        try {
          ibmData = readAccessorFloat32(doc, skin.inverseBindMatrices);
        } catch {
          ibmData = null;
        }
      }
      const jointSet = new Set(skin.joints.filter((j) => Number.isInteger(j) && j >= 0 && j < doc.nodes.length));
      const jointBones = new Map<number, Bone>();
      const jointParentMap = new Map<number, number>();
      for (const jNode of jointSet) {
        const children = doc.nodes[jNode]?.children ?? [];
        for (const c of children) {
          if (jointSet.has(c) && !jointParentMap.has(c) && c !== jNode) {
            jointParentMap.set(c, jNode);
          }
        }
      }
      for (let jIdx = 0; jIdx < skin.joints.length; jIdx += 1) {
        const jNode = skin.joints[jIdx];
        if (jNode === undefined || !jointSet.has(jNode)) continue;
        const parentNode = jointParentMap.get(jNode);
        const parentBone = parentNode !== undefined ? jointBones.get(parentNode) ?? null : null;
        const tn = nodeTransforms[jNode];
        const localMat = Matrix.Compose(
          tn?.scaling ?? Vector3.One(),
          tn?.rotationQuaternion ?? Quaternion.Identity(),
          tn?.position ?? Vector3.Zero(),
        );
        let bindMat = localMat;
        if (ibmData && (jIdx + 1) * 16 <= ibmData.length) {
          const inv = Matrix.FromArray(ibmData, jIdx * 16);
          const det = inv.determinant();
          if (Number.isFinite(det) && Math.abs(det) >= 1e-10) {
            bindMat = inv.invert();
          }
        }
        const bone = new Bone(doc.nodes[jNode]?.name ?? `joint-${jNode}`, skel, parentBone, localMat, bindMat);
        if (tn) bone.linkTransformNode(tn);
        jointBones.set(jNode, bone);
      }
      skeletons.push(skel);
      meshToNodeSkeleton.set(sIdx, skel);
    }

    for (let nodeIdx = 0; nodeIdx < doc.nodes.length; nodeIdx += 1) {
      const gNode = doc.nodes[nodeIdx];
      const gMeshIdx = gNode?.mesh;
      if (!gNode || typeof gMeshIdx !== "number") continue;
      const gMesh = doc.meshes[gMeshIdx];
      const parentTn = nodeTransforms[nodeIdx];
      if (!gMesh || !parentTn) continue;

      const collectedTargets: MorphTarget[][] = [];

      for (let pIdx = 0; pIdx < gMesh.primitives.length; pIdx += 1) {
        const prim = gMesh.primitives[pIdx];
        if (!prim) continue;
        const posIdx = prim.attributes["POSITION"];
        if (typeof posIdx !== "number") continue;

        let positions: Float32Array;
        try {
          positions = readAccessorFloat32(doc, posIdx);
        } catch {
          continue;
        }
        if (positions.length < 9 || positions.length % 3 !== 0) continue;
        const vertexCount = positions.length / 3;

        let indices: Uint32Array;
        try {
          indices =
            typeof prim.indices === "number"
              ? readAccessorIndices(doc, prim.indices)
              : Uint32Array.from({ length: vertexCount }, (_, k) => k);
        } catch {
          continue;
        }
        let invalidIndex = false;
        for (let k = 0; k < indices.length; k += 1) {
          if ((indices[k] ?? 0) >= vertexCount) {
            invalidIndex = true;
            break;
          }
        }
        if (invalidIndex || indices.length === 0) continue;

        try {
          const vertexData = new VertexData();
          vertexData.positions = positions;
          vertexData.indices = indices;

          const normIdx = prim.attributes["NORMAL"];
          let loadedNormals = false;
          if (typeof normIdx === "number") {
            try {
              const norms = readAccessorFloat32(doc, normIdx);
              if (norms.length === positions.length) {
                vertexData.normals = norms;
                loadedNormals = true;
              }
            } catch {
              loadedNormals = false;
            }
          }
          if (!loadedNormals) {
            const computedNormals: number[] = [];
            VertexData.ComputeNormals(positions, Array.from(indices), computedNormals);
            vertexData.normals = computedNormals;
          }

          const uvIdx = prim.attributes["TEXCOORD_0"];
          if (typeof uvIdx === "number") {
            try {
              const uvs = readAccessorFloat32(doc, uvIdx);
              if (uvs.length === vertexCount * 2) {
                vertexData.uvs = uvs;
              }
            } catch {
              // Skip broken UVs gracefully.
            }
          }

          const jointsIdx = prim.attributes["JOINTS_0"];
          const weightsIdx = prim.attributes["WEIGHTS_0"];
          if (typeof jointsIdx === "number" && typeof weightsIdx === "number") {
            try {
              const joints = readAccessorFloat32(doc, jointsIdx);
              const weights = readAccessorFloat32(doc, weightsIdx);
              if (joints.length === vertexCount * 4 && weights.length === vertexCount * 4) {
                vertexData.matricesIndices = Array.from(joints);
                vertexData.matricesWeights = Array.from(weights);
              }
            } catch {
              // Skip broken skinning attributes gracefully.
            }
          }

          const mesh = new Mesh(`${gMesh.name ?? "vrm-mesh"}-${nodeIdx}-${pIdx}`, scene);
          vertexData.applyToMesh(mesh, false);
          mesh.parent = parentTn;
          if (typeof prim.material === "number" && materials[prim.material]) {
            mesh.material = materials[prim.material] ?? null;
            const mtoonHandle = mtoonMaterials[prim.material];
            if (mtoonHandle && mtoonHandle.config.renderQueueOffsetNumber !== 0) {
              mesh.alphaIndex = mtoonHandle.config.renderQueueOffsetNumber;
            }
            if (mtoonHandle && mtoonHandle.config.outlineWidth > 0) {
              mesh.renderOutline = true;
              mesh.outlineWidth = mtoonHandle.config.outlineWidth;
              mesh.outlineColor = new Color3(...mtoonHandle.config.outlineColor);
            }
          }
          if (typeof gNode.skin === "number") {
            const skel = meshToNodeSkeleton.get(gNode.skin);
            if (skel) mesh.skeleton = skel;
          }

          if (prim.targets && prim.targets.length > 0) {
            const targetList = prim.targets.slice(0, MAX_MORPH_TARGETS_PER_PRIM);
            const manager = new MorphTargetManager(scene);
            // All shapes are stored once at the end, instead of all so far again with each one.
            manager.areUpdatesFrozen = true;
            mesh.morphTargetManager = manager;
            morphManagers.push(manager);
            for (let tIdx = 0; tIdx < targetList.length; tIdx += 1) {
              const targetMap = targetList[tIdx];
              const deltaPosIdx = targetMap?.["POSITION"];
              const target = new MorphTarget(`morph-${nodeIdx}-${pIdx}-${tIdx}`, 0, scene, manager);
              if (typeof deltaPosIdx === "number") {
                try {
                  const deltas = readAccessorFloat32(doc, deltaPosIdx);
                  const absPos = new Float32Array(positions.length);
                  for (let k = 0; k < Math.min(positions.length, deltas.length); k += 1) {
                    const sum = (positions[k] ?? 0) + (deltas[k] ?? 0);
                    absPos[k] = Number.isFinite(sum) ? sum : (positions[k] ?? 0);
                  }
                  for (let k = deltas.length; k < positions.length; k += 1) {
                    absPos[k] = positions[k] ?? 0;
                  }
                  target.setPositions(absPos);
                } catch {
                  // Ignore broken morph delta buffer cleanly.
                }
              }
              manager.addTarget(target);
              const bucket = collectedTargets[tIdx] ?? [];
              bucket.push(target);
              collectedTargets[tIdx] = bucket;
            }
            shareOneMorphShader(manager, scene.getEngine().getCaps().maxVertexUniformVectors);
            manager.areUpdatesFrozen = false;
          }

          meshes.push(mesh);
          meshMaterialIndices.push(prim.material);
        } catch {
          // Skip malformed primitive gracefully rather than crashing the renderer.
        }
      }

      if (collectedTargets.length > 0) {
        nodeMorphTargets.set(nodeIdx, collectedTargets);
      }
    }

    // --- Humanoid bone map & expression presets -----------------------------
    const humanNodes = new Map<string, TransformNode>();
    const humanNodeIndex = new Map<string, number>();
    const restLocalPositions = new Map<number, Vector3>();
    for (const [boneName, nodeIdx] of Object.entries(doc.humanoidBones)) {
      const tn = nodeTransforms[nodeIdx];
      if (tn) {
        humanNodes.set(boneName, tn);
        humanNodeIndex.set(boneName, nodeIdx);
        restLocalPositions.set(nodeIdx, tn.position.clone());
      }
    }

    const expressionNames = new Set<string>(Object.keys(doc.expressions));

    const setExpression = (exprName: string, weight: number): void => {
      const def = doc.expressions[exprName];
      if (!def || !Number.isFinite(weight)) return;
      const clamped = def.isBinary ? (weight >= 0.5 ? 1 : 0) : Math.max(0, Math.min(1, weight));
      for (const bind of def.binds) {
        if (!Number.isInteger(bind.index) || bind.index < 0) continue;
        const targets = nodeMorphTargets.get(bind.node)?.[bind.index];
        if (!targets) continue;
        const bindWeight = Number.isFinite(bind.weight) ? bind.weight : 1;
        for (const target of targets) {
          target.influence = Math.max(0, Math.min(1, clamped * bindWeight));
        }
      }
    };

    const setBoneLocalRotation = (boneName: string, deltaRotation: Quaternion): void => {
      const nodeIdx = humanNodeIndex.get(boneName);
      const tn = humanNodes.get(boneName);
      if (nodeIdx === undefined || !tn) return;
      const rest = restLocalRotations.get(nodeIdx) ?? Quaternion.Identity();
      tn.rotationQuaternion = rest.multiply(deltaRotation);
    };

    const resetAllHumanoidBones = (): void => {
      for (const [boneName, tn] of humanNodes) {
        const nodeIdx = humanNodeIndex.get(boneName);
        if (nodeIdx === undefined) continue;
        const restRot = restLocalRotations.get(nodeIdx) ?? Quaternion.Identity();
        tn.rotationQuaternion = restRot.clone();
        const restPos = restLocalPositions.get(nodeIdx);
        if (restPos) tn.position.copyFrom(restPos);
      }
    };

    // --- Verlet Spring-Bone physics setup (parent-space + dirty-subtree) ----
    root.computeWorldMatrix(true);
    for (const tn of nodeTransforms) tn.computeWorldMatrix(true);

    const readNodePos = (nodeIdx: number): readonly [number, number, number] => {
      const tn = nodeTransforms[nodeIdx];
      if (!tn) return [0, 0, 0];
      const p = tn.getAbsolutePosition();
      return [finiteOr(p.x, 0), finiteOr(p.y, 0), finiteOr(p.z, 0)];
    };

    const getParentWorldMatrix = (nodeIdx: number): Matrix => {
      const parentIdx = parentOf.get(nodeIdx);
      const parentTn = parentIdx !== undefined ? nodeTransforms[parentIdx] : undefined;
      return parentTn ? parentTn.getWorldMatrix() : root.getWorldMatrix();
    };

    // Precompute minimal topologically-ordered ancestor set for dirty-subtree matrix updates
    // (eliminating per-frame full-tree `computeWorldMatrix(true)` over unrelated bones).
    const nodeDepth = (idx: number): number => {
      let d = 0;
      let cur = parentOf.get(idx);
      const seen = new Set<number>([idx]);
      while (cur !== undefined && !seen.has(cur) && d < MAX_NODES_DEPTH_CAP) {
        seen.add(cur);
        d += 1;
        cur = parentOf.get(cur);
      }
      return d;
    };
    const MAX_NODES_DEPTH_CAP = 128;
    const springAncestorSet = new Set<number>();
    const springJointNodeSet = new Set<number>();
    const springTipNodeSet = new Set<number>();
    const addAncestors = (idx: number, includeSelf: boolean): void => {
      let cur: number | undefined = includeSelf ? idx : parentOf.get(idx);
      let guard = 0;
      while (cur !== undefined && guard < MAX_NODES_DEPTH_CAP) {
        if (springAncestorSet.has(cur)) break;
        springAncestorSet.add(cur);
        cur = parentOf.get(cur);
        guard += 1;
      }
    };
    for (const chain of doc.springs) {
      for (let i = 0; i < chain.joints.length; i += 1) {
        const j = chain.joints[i];
        if (!j) continue;
        if (i === 0) {
          addAncestors(j.node, true);
          springJointNodeSet.add(j.node);
        } else if (i < chain.joints.length - 1) {
          addAncestors(j.node, false);
          springJointNodeSet.add(j.node);
        } else {
          springTipNodeSet.add(j.node);
        }
      }
      for (const col of chain.colliders) {
        addAncestors(col.node, true);
      }
    }
    const dirtyAncestorOrder = [...springAncestorSet].sort((a, b) => nodeDepth(a) - nodeDepth(b));
    const dirtyTipOrder = [...springTipNodeSet]
      .filter((idx) => !springAncestorSet.has(idx) && !springJointNodeSet.has(idx))
      .sort((a, b) => nodeDepth(a) - nodeDepth(b));
    const springDirtyNodeCount =
      doc.springs.length === 0
        ? 0
        : new Set([...dirtyAncestorOrder, ...springJointNodeSet, ...dirtyTipOrder]).size;

    // Precompute each spring joint's rest bone direction in its parent's local coordinate space
    // (using parent world matrix inverse so Z-mirror negative determinant is accounted for exactly).
    const restDirInParentByNode = new Map<number, Vector3>();
    const invMatrixScratch = new Matrix();
    const vecScratch = new Vector3();
    const deltaQuatScratch = new Quaternion();

    const solver = new VerletSpringSolver(
      doc.springs,
      readNodePos,
      undefined,
      (nodeIdx, worldAxis) => {
        const parentMat = getParentWorldMatrix(nodeIdx);
        const det = parentMat.determinant();
        if (!Number.isFinite(det) || Math.abs(det) < 1e-10) {
          const fallback = new Vector3(worldAxis[0], worldAxis[1], worldAxis[2]).normalize();
          restDirInParentByNode.set(nodeIdx, fallback);
          return [fallback.x, fallback.y, fallback.z];
        }
        parentMat.invertToRef(invMatrixScratch);
        const localDir = Vector3.TransformNormal(
          new Vector3(worldAxis[0], worldAxis[1], worldAxis[2]),
          invMatrixScratch,
        );
        if (localDir.lengthSquared() < 1e-10) {
          localDir.set(0, -1, 0);
        } else {
          localDir.normalize();
        }
        restDirInParentByNode.set(nodeIdx, localDir);
        return [localDir.x, localDir.y, localDir.z];
      },
    );

    const stepSpringBones = (
      dt: number,
      externalForce: readonly [number, number, number] = [0, 0, 0],
    ): void => {
      if (solver.chains.length === 0) return;
      // Dirty-subtree update ONLY: root + spring ancestors & colliders in top-down order.
      root.computeWorldMatrix(true);
      for (const idx of dirtyAncestorOrder) {
        nodeTransforms[idx]?.computeWorldMatrix(true);
      }

      solver.step(
        dt,
        readNodePos,
        (nodeIdx, headPos, tailPos) => {
          const tn = nodeTransforms[nodeIdx];
          if (!tn) return;
          const dx = tailPos[0] - headPos[0];
          const dy = tailPos[1] - headPos[1];
          const dz = tailPos[2] - headPos[2];
          vecScratch.set(dx, dy, dz);
          if (
            !Number.isFinite(vecScratch.x) ||
            !Number.isFinite(vecScratch.y) ||
            !Number.isFinite(vecScratch.z) ||
            vecScratch.lengthSquared() < 1e-10
          ) {
            return;
          }

          const parentMat = getParentWorldMatrix(nodeIdx);
          const det = parentMat.determinant();
          if (!Number.isFinite(det) || Math.abs(det) < 1e-10) return;
          parentMat.invertToRef(invMatrixScratch);

          // Transform world-space tail direction into parent's local frame (exact under Z-mirror).
          const targetDirInParent = Vector3.TransformNormal(vecScratch, invMatrixScratch);
          if (targetDirInParent.lengthSquared() < 1e-10) return;
          targetDirInParent.normalize();

          const restDirInParent = restDirInParentByNode.get(nodeIdx) ?? new Vector3(0, -1, 0);
          quaternionFromUnitVectorsSafe(restDirInParent, targetDirInParent, deltaQuatScratch);
          const rest = restLocalRotations.get(nodeIdx) ?? Quaternion.Identity();
          tn.rotationQuaternion = deltaQuatScratch.multiply(rest);
          // Immediately refresh this joint's world matrix so downstream child joints in the chain inherit it.
          tn.computeWorldMatrix(true);
        },
        externalForce,
        {
          readRestAxisWorld: (nodeIdx, localAxis) => {
            const parentMat = getParentWorldMatrix(nodeIdx);
            vecScratch.set(localAxis[0], localAxis[1], localAxis[2]);
            const worldDir = Vector3.TransformNormal(vecScratch, parentMat);
            if (worldDir.lengthSquared() < 1e-10) return [0, -1, 0];
            worldDir.normalize();
            return [worldDir.x, worldDir.y, worldDir.z];
          },
          transformColliderPoint: (colNodeIdx, localOffset) => {
            const colTn = nodeTransforms[colNodeIdx];
            if (!colTn) return [localOffset[0], localOffset[1], localOffset[2]];
            vecScratch.set(localOffset[0], localOffset[1], localOffset[2]);
            const worldPt = Vector3.TransformCoordinates(vecScratch, colTn.getWorldMatrix());
            return [finiteOr(worldPt.x, 0), finiteOr(worldPt.y, 0), finiteOr(worldPt.z, 0)];
          },
        },
      );

      for (const tipIdx of dirtyTipOrder) {
        nodeTransforms[tipIdx]?.computeWorldMatrix(true);
      }
    };

    const updateLighting = (lighting: MtoonLightingUniforms | null): void => {
      for (const handle of mtoonMaterials) {
        handle.updateLighting(lighting);
      }
    };

    const setMaterialTime = (timeSec: number): void => {
      for (const handle of mtoonMaterials) {
        handle.setTime(timeSec);
      }
    };

    const setEyeHighlightParallax = (offsetX: number, offsetY: number, intensity = 0.75): void => {
      for (const handle of mtoonMaterials) {
        handle.setEyeHighlightParallax(offsetX, offsetY, intensity);
      }
    };

    const applyShaderPreset = (preset: {
      specularScale?: number;
      rimLight?: number;
      outlineThickness?: number;
    }): void => {
      if (typeof preset.specularScale === "number" && Number.isFinite(preset.specularScale)) {
        for (const handle of mtoonMaterials) {
          handle.setSpecularScale(preset.specularScale);
        }
      }
      if (typeof preset.rimLight === "number" && Number.isFinite(preset.rimLight)) {
        for (const handle of mtoonMaterials) {
          handle.setRimLightScale(preset.rimLight);
        }
      }
      if (typeof preset.outlineThickness === "number" && Number.isFinite(preset.outlineThickness)) {
        const thickness = Math.max(0, Math.min(2.5, preset.outlineThickness));
        for (let i = 0; i < meshes.length; i += 1) {
          const mesh = meshes[i];
          if (!mesh) continue;
          const matIdx = meshMaterialIndices[i];
          const mtoonHandle = typeof matIdx === "number" ? mtoonMaterials[matIdx] : undefined;
          const baseWidth =
            mtoonHandle && mtoonHandle.config.outlineWidth > 0
              ? mtoonHandle.config.outlineWidth
              : 0.008;
          const baseColor = mtoonHandle?.config.outlineColor ?? [0.11, 0.12, 0.23];
          mesh.renderOutline = thickness > 0.05;
          mesh.outlineWidth = baseWidth * thickness;
          mesh.outlineColor = new Color3(baseColor[0], baseColor[1], baseColor[2]);
        }
      }
    };

    return {
      doc,
      meta: doc.meta,
      root,
      meshes,
      materials,
      mtoonMaterials,
      springDirtyNodeCount,
      humanNodes,
      expressionNames,
      setExpression,
      setBoneLocalRotation,
      resetAllHumanoidBones,
      stepSpringBones,
      updateLighting,
      setMaterialTime,
      setEyeHighlightParallax,
      applyShaderPreset,
      dispose,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

/** Collects vertex positions from any loaded VRM or MMD root mesh list for camera framing. */
export function collectMeshPositions(meshes: readonly AbstractMesh[]): Float32Array[] {
  const out: Float32Array[] = [];
  for (const part of meshes) {
    const pos = part.getVerticesData(VertexBuffer.PositionKind);
    if (!pos) continue;
    out.push(pos instanceof Float32Array ? pos : Float32Array.from(pos));
  }
  return out;
}
