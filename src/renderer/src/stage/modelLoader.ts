import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { LoadAssetContainerAsync } from "@babylonjs/core/Loading/sceneLoader";
import type { Material } from "@babylonjs/core/Materials/material";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import { MmdStandardMaterialBuilder } from "babylon-mmd/esm/Loader/mmdStandardMaterialBuilder";
import { VmdLoader } from "babylon-mmd/esm/Loader/vmdLoader";
import type { IMmdRuntimeBone } from "babylon-mmd/esm/Runtime/IMmdRuntimeBone";
import type { IMmdRuntimeLinkedBone } from "babylon-mmd/esm/Runtime/IMmdRuntimeLinkedBone";
import type { MmdModel } from "babylon-mmd/esm/Runtime/mmdModel";
import { MmdRuntime } from "babylon-mmd/esm/Runtime/mmdRuntime";
import { MmdStandardMaterialProxy } from "babylon-mmd/esm/Runtime/mmdStandardMaterialProxy";
import { MmdWasmInstanceTypeSPR } from "babylon-mmd/esm/Runtime/Optimized/InstanceType/singlePhysicsRelease";
import { GetMmdWasmInstance } from "babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance";
import { MultiPhysicsRuntime } from "babylon-mmd/esm/Runtime/Optimized/Physics/Bind/Impl/multiPhysicsRuntime";
import { MmdBulletPhysics } from "babylon-mmd/esm/Runtime/Optimized/Physics/mmdBulletPhysics";
import { detectMotionClipFormat, inspectVmdHeader } from "../../../shared/avatarMotion.ts";
import { VISEME_MORPH_CANDIDATES, type VowelViseme } from "../../../shared/visemes.ts";
import { fingerBones, fingerCurlRotation, type ArmSide, type FingerPose } from "../avatarReach.ts";
import {
  detectAvatarAssetFormat,
  hasVrmExtension,
  loadGlbFallbackIntoScene,
  loadGltfJsonIntoScene,
  parseDropped2DSpriteManifest,
  type AvatarAssetFormat,
  type LoadedGlbFallbackRig,
} from "../glbFallbackLoader.ts";
import type { LayeredSpriteRigManifest } from "../../../shared/avatar2d.ts";
import type { Canvas2DContextLike } from "../canvas2dStage.ts";
import { loadVrmIntoScene, type LoadedVrmRig } from "../vrmLoader.ts";
import type { VrmaStageBridge } from "../vrmaStageBridge.ts";
import { TALK_MORPHS, VRM_VISEME_CANDIDATES } from "./expressions.ts";
import { shareOneMorphShader } from "./morphShader.ts";
import { sizeTextures } from "./smallTextures.ts";
import type {
  ReachAccess,
  Rig,
  RigBoneKey,
  StageActiveVmd,
  StageBounds,
  StageMeshBoundSource,
} from "./types.ts";

const REACH_KEYS = [
  "leftArm",
  "rightArm",
  "leftElbow",
  "rightElbow",
  "leftHand",
  "rightHand",
  "head",
] as const;

const REACH_CHILD: Partial<Record<RigBoneKey, RigBoneKey>> = {
  leftArm: "leftElbow",
  rightArm: "rightElbow",
  leftElbow: "leftHand",
  rightElbow: "rightHand",
};

const VRM_BONE_MAP: Record<RigBoneKey, readonly string[]> = {
  hips: ["hips"],
  upper: ["chest", "upperChest", "spine"],
  neck: ["neck"],
  head: ["head"],
  eyes: [],
  leftEye: ["leftEye"],
  rightEye: ["rightEye"],
  leftShoulder: ["leftShoulder"],
  rightShoulder: ["rightShoulder"],
  leftArm: ["leftUpperArm"],
  rightArm: ["rightUpperArm"],
  leftElbow: ["leftLowerArm"],
  rightElbow: ["rightLowerArm"],
  leftHand: ["leftHand"],
  rightHand: ["rightHand"],
  leftUpperLeg: ["leftUpperLeg"],
  rightUpperLeg: ["rightUpperLeg"],
  leftLowerLeg: ["leftLowerLeg"],
  rightLowerLeg: ["rightLowerLeg"],
  leftFoot: ["leftFoot"],
  rightFoot: ["rightFoot"],
};

const GLB_BONE_MAP: Record<RigBoneKey, readonly string[]> = {
  hips: ["hips"],
  upper: ["chest", "spine"],
  neck: ["neck"],
  head: ["head"],
  eyes: [],
  leftEye: ["leftEye"],
  rightEye: ["rightEye"],
  leftShoulder: ["leftShoulder"],
  rightShoulder: ["rightShoulder"],
  leftArm: ["leftUpperArm"],
  rightArm: ["rightUpperArm"],
  leftElbow: ["leftLowerArm"],
  rightElbow: ["rightLowerArm"],
  leftHand: ["leftHand"],
  rightHand: ["rightHand"],
  leftUpperLeg: ["leftUpperLeg"],
  rightUpperLeg: ["rightUpperLeg"],
  leftLowerLeg: ["leftLowerLeg"],
  rightLowerLeg: ["rightLowerLeg"],
  leftFoot: ["leftFoot"],
  rightFoot: ["rightFoot"],
};

/** MMD: babylon-mmd bone world matrices are model space, and PMX rest rotations are identity. */
export function mmdReachAccess(
  model: MmdModel,
  linked: Record<RigBoneKey, IMmdRuntimeLinkedBone | null>,
): ReachAccess {
  const bones = new Map<RigBoneKey, IMmdRuntimeBone>();
  for (const key of REACH_KEYS) {
    const found = model.runtimeBones.find(
      (b) => linked[key] !== null && b.linkedBone === linked[key],
    );
    if (found) bones.set(key, found);
  }
  const rest = new Map<RigBoneKey, Vector3>();
  for (const [key, bone] of bones) {
    const at = Vector3.Zero();
    for (let b: IMmdRuntimeBone | null = bone; b; b = b.parentBone) {
      at.addInPlace(b.linkedBone.getRestMatrix().getTranslation());
    }
    rest.set(key, at);
  }
  const byName = new Map(model.runtimeBones.map((b) => [b.name, b.linkedBone] as const));
  const hand = (side: ArmSide): { bone: IMmdRuntimeLinkedBone; kind: keyof FingerPose }[] =>
    fingerBones("mmd", side).flatMap(({ name, kind }) => {
      const bone = byName.get(name);
      return bone ? [{ bone, kind }] : [];
    });
  const hands = { left: hand("left"), right: hand("right") };
  const scratch = new Matrix();
  return {
    getBoneWorld: (key) => {
      const bone = bones.get(key);
      if (!bone) return null;
      const rotation = Quaternion.Identity();
      bone.parentBone?.getWorldMatrixToRef(scratch).decompose(undefined, rotation);
      return { position: bone.getWorldTranslationToRef(new Vector3()), rotation };
    },
    getBoneRestDir: (key) => {
      const from = rest.get(key);
      const child = REACH_CHILD[key];
      const to = child ? rest.get(child) : undefined;
      return from && to ? to.subtract(from) : null;
    },
    getBoneRestPosition: (key) => rest.get(key)?.clone() ?? null,
    getModelToWorld: () => model.mesh.computeWorldMatrix(true),
    setFingerPose: (side, pose) => {
      for (const { bone, kind } of hands[side]) {
        bone.rotationQuaternion = fingerCurlRotation(side, pose[kind], kind);
      }
    },
  };
}

/** VRM: root-local space (the root mirrors Z, so nothing is composed in the scene's space). */
export function vrmReachAccess(
  vrmRig: LoadedVrmRig,
  boneMap: Record<RigBoneKey, readonly string[]>,
): ReachAccess {
  const node = (key: RigBoneKey): TransformNode | null => {
    const name = boneMap[key].find((b) => vrmRig.humanNodes.has(b));
    return name ? (vrmRig.humanNodes.get(name) ?? null) : null;
  };
  const parentOf = (tn: TransformNode): TransformNode | null =>
    tn.parent instanceof TransformNode && tn.parent !== vrmRig.root ? tn.parent : null;
  const frameOf = (tn: TransformNode): { position: Vector3; rotation: Quaternion } => {
    const local = (n: TransformNode): Matrix =>
      Matrix.Compose(n.scaling, n.rotationQuaternion ?? Quaternion.Identity(), n.position);
    let m = local(tn);
    for (let p = parentOf(tn); p; p = parentOf(p)) m = m.multiply(local(p));
    const position = new Vector3();
    const rotation = new Quaternion();
    m.decompose(undefined, rotation, position);
    return { position, rotation };
  };
  // Taken at mount, while every bone is still at rest.
  const rest = new Map<TransformNode, { position: Vector3; rotation: Quaternion }>();
  for (const key of REACH_KEYS) {
    const tn = node(key);
    const parent = tn ? parentOf(tn) : null;
    if (tn) rest.set(tn, frameOf(tn));
    if (parent) rest.set(parent, frameOf(parent));
  }
  const restOf = (
    key: RigBoneKey | undefined,
  ): { position: Vector3; rotation: Quaternion } | null => {
    const tn = key ? node(key) : null;
    return tn ? (rest.get(tn) ?? null) : null;
  };
  return {
    getBoneWorld: (key) => {
      const tn = node(key);
      const own = restOf(key);
      if (!tn || !own) return null;
      // The parent's frame with its rest rotation taken out (identity at rest).
      const parent = parentOf(tn);
      const parentRest = parent ? rest.get(parent) : undefined;
      const rotation =
        parent && parentRest
          ? frameOf(parent).rotation.multiply(Quaternion.Inverse(parentRest.rotation))
          : Quaternion.Identity();
      return { position: frameOf(tn).position, rotation, restRotation: own.rotation.clone() };
    },
    getBoneRestDir: (key) => {
      const from = restOf(key);
      const to = restOf(REACH_CHILD[key]);
      return from && to ? to.position.subtract(from.position) : null;
    },
    getBoneRestPosition: (key) => restOf(key)?.position.clone() ?? null,
    getModelToWorld: () => vrmRig.root.computeWorldMatrix(true),
    setFingerPose: (side, pose) => {
      for (const { name, kind } of fingerBones("vrm", side)) {
        if (vrmRig.humanNodes.has(name)) {
          vrmRig.setBoneLocalRotation(name, fingerCurlRotation(side, pose[kind], kind));
        }
      }
    },
  };
}

/** Lazily manages Bullet WASM physics & `MmdRuntime` for MMD `.pmx`/`.pmd` avatars (`EM-7`). */
export class StagePhysicsManager {
  private readonly scene: Scene;
  mmdRuntime: MmdRuntime | null = null;
  private mmdRuntimeHasPhysics = false;
  physicsRuntime: MultiPhysicsRuntime | null = null;
  private bulletPhysics: MmdBulletPhysics | null = null;
  hasPhysics = false;
  bulletWasmInitialized = false;
  private bulletWasmInitPromise: Promise<boolean> | null = null;
  private physicsRegistered = false;

  constructor(scene: Scene) {
    this.scene = scene;
  }

  /** Lazily initializes Bullet WASM physics only when an MMD `.pmx`/`.pmd` with physics loads. */
  async ensureBulletPhysicsForMmd(
    isDisposed: () => boolean,
    shouldPausePhysics: () => boolean,
  ): Promise<boolean> {
    if (isDisposed()) return false;
    if (this.bulletWasmInitialized) return this.hasPhysics;
    if (this.bulletWasmInitPromise) return this.bulletWasmInitPromise;

    const pending = (async (): Promise<boolean> => {
      try {
        const wasm = await GetMmdWasmInstance(new MmdWasmInstanceTypeSPR());
        if (isDisposed()) return false;
        const physicsRuntime = new MultiPhysicsRuntime(wasm);
        physicsRuntime.setGravity(new Vector3(0, -98, 0));
        if (!shouldPausePhysics()) {
          physicsRuntime.register(this.scene);
          this.physicsRegistered = true;
        } else {
          this.physicsRegistered = false;
        }
        this.physicsRuntime = physicsRuntime;
        this.bulletPhysics = new MmdBulletPhysics(physicsRuntime);
        this.hasPhysics = true;
        this.bulletWasmInitialized = true;
        return true;
      } catch (error) {
        this.physicsRuntime = null;
        this.bulletPhysics = null;
        this.hasPhysics = false;
        this.bulletWasmInitialized = false;
        this.physicsRegistered = false;
        console.warn("Physics engine did not load; hair and cloth will not move.", error);
        return false;
      } finally {
        this.bulletWasmInitPromise = null;
      }
    })();

    this.bulletWasmInitPromise = pending;
    return pending;
  }

  /** Lazily instantiates `MmdRuntime` only when loading an MMD `.pmx`/`.pmd` model. */
  async ensureMmdRuntime(
    needsPhysics: boolean,
    isDisposed: () => boolean,
    shouldPausePhysics: () => boolean,
  ): Promise<MmdRuntime> {
    if (needsPhysics && !this.bulletWasmInitialized) {
      await this.ensureBulletPhysicsForMmd(isDisposed, shouldPausePhysics);
    }
    const wantPhysics = needsPhysics && this.bulletPhysics !== null;
    if (this.mmdRuntime && (!wantPhysics || this.mmdRuntimeHasPhysics)) {
      return this.mmdRuntime;
    }
    if (this.mmdRuntime) {
      try {
        this.mmdRuntime.dispose(this.scene);
      } catch {
        // Ignore already-disposed runtime cleanly.
      }
      this.mmdRuntime = null;
      this.mmdRuntimeHasPhysics = false;
    }
    const runtime = new MmdRuntime(this.scene, wantPhysics ? this.bulletPhysics : null);
    runtime.register(this.scene);
    this.mmdRuntime = runtime;
    this.mmdRuntimeHasPhysics = wantPhysics;
    return runtime;
  }

  syncPhysicsPauseState(pause: boolean): void {
    if (!this.physicsRuntime) return;
    if (pause && this.physicsRegistered) {
      try {
        this.physicsRuntime.unregister();
      } catch {
        // Ignore already-unregistered runtime cleanly.
      }
      this.physicsRegistered = false;
    } else if (!pause && !this.physicsRegistered) {
      try {
        this.physicsRuntime.register(this.scene);
        this.physicsRegistered = true;
      } catch {
        // Ignore disposed runtime cleanly.
      }
    }
  }

  dispose(): void {
    if (this.mmdRuntime) {
      try {
        this.mmdRuntime.dispose(this.scene);
      } catch {
        // Ignore already-disposed runtime cleanly.
      }
      this.mmdRuntime = null;
      this.mmdRuntimeHasPhysics = false;
    }
    if (this.physicsRuntime) {
      try {
        if (this.physicsRegistered) this.physicsRuntime.unregister();
      } catch {
        // Ignore already-unregistered physics runtime cleanly.
      }
      this.physicsRuntime = null;
      this.bulletPhysics = null;
      this.physicsRegistered = false;
    }
  }
}

export function buildVrmRig(vrmRig: LoadedVrmRig): Rig {
  const morphNames = vrmRig.expressionNames;
  const vrmViseme = (key: VowelViseme): string | null =>
    VRM_VISEME_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;

  return {
    kind: "vrm",
    vrmRig,
    morphNames,
    talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
    visemeMorphs: {
      A: vrmViseme("A"),
      I: vrmViseme("I"),
      U: vrmViseme("U"),
      E: vrmViseme("E"),
      O: vrmViseme("O"),
    },
    visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
    setMorphWeight: (name, weight) => vrmRig.setExpression(name, weight),
    setBoneRotation: (boneKey, rotation) => {
      const targetBone = VRM_BONE_MAP[boneKey].find((b) => vrmRig.humanNodes.has(b));
      if (targetBone) vrmRig.setBoneLocalRotation(targetBone, rotation);
    },
    stepPhysics: (dt, windForce) => vrmRig.stepSpringBones(dt, windForce),
    face: new Map(),
    dispose: () => vrmRig.dispose(),
    ...vrmReachAccess(vrmRig, VRM_BONE_MAP),
  };
}

export function buildGlbFallbackRig(glbRig: LoadedGlbFallbackRig): Rig {
  const morphNames = glbRig.morphNames;
  const glbViseme = (key: VowelViseme): string | null =>
    VRM_VISEME_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;

  return {
    kind: "glb",
    glbRig,
    morphNames,
    talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
    visemeMorphs: {
      A: glbViseme("A"),
      I: glbViseme("I"),
      U: glbViseme("U"),
      E: glbViseme("E"),
      O: glbViseme("O"),
    },
    visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
    setMorphWeight: (name, weight) => glbRig.setMorphWeight(name, weight),
    setBoneRotation: (boneKey, rotation) => {
      const targetBone = GLB_BONE_MAP[boneKey].find((b) => glbRig.humanNodes.has(b));
      if (targetBone) {
        glbRig.setBoneLocalRotation(targetBone, rotation);
      } else if (!glbRig.hasHumanoidRig && boneKey === "upper") {
        glbRig.setRootSwayRotation(rotation);
      }
    },
    stepPhysics: () => undefined,
    face: new Map(),
    dispose: () => glbRig.dispose(),
  };
}

export async function loadMmdRigFromUrl(params: {
  url: string;
  cleanUrl: string;
  scene: Scene;
  physics: StagePhysicsManager;
  isSuperseded: () => boolean;
  isDisposed: () => boolean;
  shouldPausePhysics: () => boolean;
  isLowPower: () => boolean;
}): Promise<{
  rig: Rig;
  mmdMeshes: Mesh[];
  mmdMaterials: Material[];
  pictures: readonly BaseTexture[];
  boneCount: number;
  morphNames: ReadonlySet<string>;
} | null> {
  const { url, cleanUrl, scene, physics, isSuperseded, isDisposed, shouldPausePhysics } = params;
  const container = await LoadAssetContainerAsync(url, scene, {
    pluginExtension: cleanUrl.endsWith(".pmd") ? ".pmd" : ".pmx",
    // Passed explicitly: without a builder the loader produces meshes with no materials.
    pluginOptions: {
      mmdmodel: {
        materialBuilder: new MmdStandardMaterialBuilder(),
        boundingBoxMargin: MMD_CULLING_MARGIN,
      },
    },
  });
  if (isSuperseded()) {
    container.dispose();
    return null;
  }
  const mesh = container.meshes[0] as Mesh | undefined;
  const mmdMeta = mesh?.metadata as { rigidBodies?: readonly unknown[] } | undefined;
  const modelNeedsPhysics = Array.isArray(mmdMeta?.rigidBodies)
    ? mmdMeta.rigidBodies.length > 0
    : true;
  const [mmdRuntime] = await Promise.all([
    physics.ensureMmdRuntime(modelNeedsPhysics, isDisposed, shouldPausePhysics),
    sizeTextures(container.textures, params.isLowPower),
  ]);
  if (isSuperseded()) {
    container.dispose();
    return null;
  }
  container.addAllToScene();

  let model: MmdModel;
  try {
    if (!mesh) throw new Error("The model file contains no mesh.");
    const buildPhysics = modelNeedsPhysics && physics.hasPhysics;
    try {
      model = mmdRuntime.createMmdModel(mesh, {
        materialProxyConstructor: MmdStandardMaterialProxy,
        buildPhysics,
      });
    } catch (error) {
      console.warn(
        "Hair and cloth physics could not be set up for this model; showing it without.",
        error,
      );
      model = mmdRuntime.createMmdModel(mesh, {
        materialProxyConstructor: MmdStandardMaterialProxy,
        buildPhysics: false,
      });
    }
  } catch (error) {
    container.dispose();
    throw error;
  }

  const { maxVertexUniformVectors } = scene.getEngine().getCaps();
  for (const part of [mesh, ...mesh.getChildMeshes()]) {
    shareOneMorphShader(part.morphTargetManager, maxVertexUniformVectors);
  }

  const bone = (...names: string[]): IMmdRuntimeLinkedBone | null => {
    for (const name of names) {
      const found = model.runtimeBones.find((candidate) => candidate.name === name);
      if (found) return found.linkedBone;
    }
    return null;
  };
  const mmdBones: Record<RigBoneKey, IMmdRuntimeLinkedBone | null> = {
    hips: bone("腰", "センター"),
    upper: bone("上半身"),
    neck: bone("首"),
    head: bone("頭"),
    eyes: bone("両目"),
    leftEye: bone("左目"),
    rightEye: bone("右目"),
    leftShoulder: bone("左肩"),
    rightShoulder: bone("右肩"),
    leftArm: bone("左腕"),
    rightArm: bone("右腕"),
    leftElbow: bone("左ひじ"),
    rightElbow: bone("右ひじ"),
    leftHand: bone("左手首", "左手"),
    rightHand: bone("右手首", "右手"),
    leftUpperLeg: bone("左足"),
    rightUpperLeg: bone("右足"),
    leftLowerLeg: bone("左ひざ"),
    rightLowerLeg: bone("右ひざ"),
    leftFoot: bone("左足首"),
    rightFoot: bone("右足首"),
  };
  const morphNames = new Set(model.morph.morphs.map((morph) => morph.name));
  const visemeMorph = (key: VowelViseme): string | null =>
    VISEME_MORPH_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;
  const rig: Rig = {
    kind: "mmd",
    mmdModel: model,
    morphNames,
    talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
    visemeMorphs: {
      A: visemeMorph("A"),
      I: visemeMorph("I"),
      U: visemeMorph("U"),
      E: visemeMorph("E"),
      O: visemeMorph("O"),
    },
    visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
    setMorphWeight: (name, weight) => model.morph.setMorphWeight(name, weight),
    setBoneRotation: (boneKey, rotation) => {
      const b = mmdBones[boneKey];
      if (b) b.rotationQuaternion = rotation;
    },
    multiplyBoneRotation: (boneKey, delta) => {
      const b = mmdBones[boneKey];
      if (!b) return;
      b.rotationQuaternion = b.rotationQuaternion ? b.rotationQuaternion.multiply(delta) : delta;
    },
    stepPhysics: (_dt, windForce) => {
      if (!physics.physicsRuntime) return;
      const [wx, wy, wz] = windForce ?? [0, 0, 0];
      try {
        physics.physicsRuntime.setGravity(
          new Vector3(
            Math.max(-35, Math.min(35, wx * 11)),
            Math.max(-112, Math.min(-82, -98 + wy * 8)),
            Math.max(-35, Math.min(35, wz * 11)),
          ),
        );
      } catch {
        // Ignore disposed physics runtime cleanly.
      }
    },
    face: new Map(),
    dispose: () => container.dispose(),
    ...mmdReachAccess(model, mmdBones),
  };

  const mmdMeshes = [mesh, ...mesh.getChildMeshes()] as Mesh[];
  const mmdMaterials: Material[] = [];
  for (const part of mmdMeshes) {
    const mat = part.material;
    if (!mat) continue;
    if (
      "subMaterials" in mat &&
      Array.isArray((mat as { subMaterials?: unknown[] }).subMaterials)
    ) {
      for (const sub of (mat as { subMaterials: (Material | null)[] }).subMaterials) {
        if (sub) mmdMaterials.push(sub);
      }
    } else {
      mmdMaterials.push(mat);
    }
  }

  return {
    rig,
    mmdMeshes,
    mmdMaterials,
    pictures: container.textures,
    boneCount: model.runtimeBones.length,
    morphNames,
  };
}

/**
 * Units the MMD loader adds to every side of a mesh's box, so hair and skirts that physics swings
 * outside the file's pose are not culled. The box is that much larger than the character.
 */
export const MMD_CULLING_MARGIN = 10;

/**
 * Computes world-space framing bounds from mesh bounding boxes with vertex-buffer fallback.
 * `margin` is what the loader added to the boxes and is taken off again.
 */
export function computeMeshBounds(
  parts: readonly StageMeshBoundSource[],
  margin = 0,
): StageBounds {
  let bottom = Infinity;
  let top = -Infinity;
  let left = Infinity;
  let right = -Infinity;
  for (const part of parts) {
    try {
      part.computeWorldMatrix?.(true);
      const info = part.getBoundingInfo?.();
      if (info) {
        const min = info.boundingBox.minimumWorld;
        const max = info.boundingBox.maximumWorld;
        if (
          Number.isFinite(min.x) &&
          Number.isFinite(min.y) &&
          Number.isFinite(max.x) &&
          Number.isFinite(max.y) &&
          max.y - min.y > 1e-4
        ) {
          bottom = Math.min(bottom, min.y + margin);
          top = Math.max(top, max.y - margin);
          left = Math.min(left, min.x + margin);
          right = Math.max(right, max.x - margin);
          continue;
        }
      }
    } catch {
      // Fall through to raw vertex buffer inspection below.
    }
    const positions = part.getVerticesData(VertexBuffer.PositionKind) as ArrayLike<number> | null;
    if (!positions) continue;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i] ?? 0;
      const y = positions[i + 1] ?? 0;
      if (y < bottom) bottom = y;
      if (y > top) top = y;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  if (!Number.isFinite(bottom) || !Number.isFinite(top)) {
    bottom = 0;
    top = 20;
    left = -5;
    right = 5;
  }
  return {
    height: Math.max(1, top - bottom),
    centerX: (left + right) / 2,
    centerY: bottom + Math.max(1, top - bottom) / 2,
    width: Math.max(0, right - left),
  };
}

/** Plays a `.vrma` (for VRM rigs) or `.vmd` (for MMD rigs) motion clip from raw bytes. */
export async function playMotionClipBytes(params: {
  rig: Rig | null;
  scene: Scene;
  mmdRuntime: MmdRuntime | null;
  vrmaBridge: VrmaStageBridge;
  bytes: Uint8Array;
  options: { name?: string; format?: "vrma" | "vmd"; loop?: boolean; fadeSec?: number };
  stopCurrent: () => void;
  setVrmaClipName: (name: string) => void;
  setActiveVmd: (vmd: StageActiveVmd) => void;
  stir: () => void;
}): Promise<{ ok: true; kind: "vrma" | "vmd"; name: string } | { ok: false; reason: string }> {
  const { rig, scene, mmdRuntime, vrmaBridge, bytes, options } = params;
  if (!rig) {
    return { ok: false, reason: "No 3D avatar is loaded yet." };
  }
  const name = options.name?.trim() || "motion";
  const format = options.format ?? detectMotionClipFormat(bytes, name);
  if (format === "unknown") {
    return { ok: false, reason: "Unrecognized animation file. Expected a .vrma or .vmd clip." };
  }

  if (format === "vrma") {
    if (rig.kind !== "vrm" || !rig.vrmRig) {
      return {
        ok: false,
        reason:
          "VRMA animation files require a VRM avatar (.vrm). For MMD (.pmx/.pmd) avatars, load a .vmd file.",
      };
    }
    params.stopCurrent();
    try {
      const clip = vrmaBridge.loadVrmaBytes(bytes, {
        loop: options.loop ?? false,
        fadeSec: options.fadeSec ?? 0.25,
      });
      const resolvedName = clip.name || name;
      params.setVrmaClipName(resolvedName);
      params.stir();
      return { ok: true, kind: "vrma", name: resolvedName };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // VMD playback via babylon-mmd
  if (rig.kind !== "mmd" || !rig.mmdModel) {
    return {
      ok: false,
      reason:
        "VMD animation files require an MMD avatar (.pmx/.pmd). For VRM avatars, load a .vrma file.",
    };
  }
  try {
    inspectVmdHeader(bytes);
    params.stopCurrent();
    const loader = new VmdLoader(scene);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const animation = await loader.loadFromBufferAsync(name, buffer);
    const handle = rig.mmdModel.createRuntimeAnimation(animation);
    // Not to set how many face shapes may move: it would count the clip's alone, and stay so
    // after it, when her own (a word, a blink on top of a smile) would then not all show.
    rig.mmdModel.setRuntimeAnimation(handle, false);
    params.setActiveVmd({
      name,
      handle,
      loop: options.loop ?? false,
      frameTime30: 0,
      maxFrameTime30: Math.max(1, animation.endFrame),
    });
    void mmdRuntime?.seekAnimation(0, true);
    params.stir();
    return { ok: true, kind: "vmd", name };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Attaches a drag-and-drop listener for `.glb`/`.gltf`/`.vrm`/2D `rig.json` directly on a DOM target. */
export function attachAvatarDropTargetOnElement(
  target: HTMLElement,
  loadBytes: (
    bytes: Uint8Array,
    filename: string,
  ) => Promise<{ ok: true; format: AvatarAssetFormat } | { ok: false; reason: string }>,
  onResult?: (
    res:
      | { ok: true; format: AvatarAssetFormat; filename: string }
      | { ok: false; reason: string; filename: string },
  ) => void,
): () => void {
  const onDragOver = (event: DragEvent): void => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
  };
  const onDrop = (event: DragEvent): void => {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const candidate = [...files].find((f) => {
      const fmt = detectAvatarAssetFormat(f.name);
      return fmt === "vrm" || fmt === "glb" || fmt === "gltf" || fmt === "sprite2d";
    });
    if (!candidate) return;
    event.preventDefault();
    void candidate.arrayBuffer().then(async (buf) => {
      const res = await loadBytes(new Uint8Array(buf), candidate.name);
      onResult?.({ ...res, filename: candidate.name });
    });
  };
  target.addEventListener("dragover", onDragOver);
  target.addEventListener("drop", onDrop);
  return () => {
    target.removeEventListener("dragover", onDragOver);
    target.removeEventListener("drop", onDrop);
  };
}

export interface StageAvatarLoadCallbacks {
  readonly scene: Scene;
  readonly physics: StagePhysicsManager;
  clearModel: () => void;
  getLoadToken: () => number;
  isDisposed: () => boolean;
  shouldPausePhysics: () => boolean;
  /** The low-power mode is on: her pictures are smaller. */
  isLowPower: () => boolean;
  mountVrmRig: (vrmRig: LoadedVrmRig) => void;
  mountGlbFallbackRig: (glbRig: LoadedGlbFallbackRig) => void;
  mountMmdResult: (loaded: {
    rig: Rig;
    mmdMeshes: Mesh[];
    mmdMaterials: Material[];
    pictures: readonly BaseTexture[];
    boneCount: number;
    morphNames: ReadonlySet<string>;
  }) => void;
  load2DSpriteRig: (
    manifest: LayeredSpriteRigManifest,
    options?: {
      ctx?: Canvas2DContextLike | null;
      baseUrl?: string;
      loadAsset?: (assetPath: string) => Promise<unknown>;
    },
  ) => Promise<boolean>;
  loadModelUrl: (url: string) => Promise<boolean>;
}

/** Loads an avatar directly from dropped/selected bytes (.vrm, .glb, .gltf, .pmx/.pmd, or 2D rig.json). */
export async function loadAvatarBytesIntoStage(
  host: StageAvatarLoadCallbacks,
  bytes: Uint8Array,
  filename: string,
  options: {
    sprite2dCtx?: Canvas2DContextLike | null;
    loadSprite2dAsset?: (assetPath: string) => Promise<unknown>;
  } = {},
): Promise<{ ok: true; format: AvatarAssetFormat } | { ok: false; reason: string }> {
  const format = detectAvatarAssetFormat(filename, bytes);
  if (format === "unknown") {
    return {
      ok: false,
      reason:
        "Unsupported avatar format. Expected .vrm, .glb, .gltf, .pmx, .pmd, or 2D rig.json.",
    };
  }

  if (format === "sprite2d") {
    try {
      const manifest = parseDropped2DSpriteManifest(bytes);
      await host.load2DSpriteRig(manifest, {
        ctx: options.sprite2dCtx,
        loadAsset: options.loadSprite2dAsset,
      });
      return { ok: true, format: "sprite2d" };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  if (format === "vrm") {
    host.clearModel();
    const token = host.getLoadToken();
    try {
      const vrmRig = await loadVrmIntoScene(host.scene, bytes, filename);
      if (token !== host.getLoadToken()) {
        vrmRig.dispose();
        return { ok: false, reason: "Avatar load was superseded by a newer request." };
      }
      host.mountVrmRig(vrmRig);
      return { ok: true, format: "vrm" };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  if (format === "glb" || format === "gltf") {
    host.clearModel();
    const token = host.getLoadToken();
    try {
      const glbRig =
        format === "glb"
          ? await loadGlbFallbackIntoScene(host.scene, bytes, filename)
          : await loadGltfJsonIntoScene(host.scene, bytes, filename);
      if (token !== host.getLoadToken()) {
        glbRig.dispose();
        return { ok: false, reason: "Avatar load was superseded by a newer request." };
      }
      host.mountGlbFallbackRig(glbRig);
      return { ok: true, format };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  if (typeof URL !== "undefined" && typeof Blob !== "undefined") {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const objUrl = URL.createObjectURL(new Blob([copy]));
    try {
      const loaded = await host.loadModelUrl(`${objUrl}#${encodeURIComponent(filename)}`);
      return loaded
        ? { ok: true, format }
        : { ok: false, reason: "MMD model load was superseded." };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }
  return { ok: false, reason: "PMX/PMD byte loading requires browser Blob/URL support." };
}

/** Loads an MMD, VRM, glTF/GLB, or 2D layered-sprite avatar by URL. */
export async function loadModelUrlIntoStage(
  host: StageAvatarLoadCallbacks,
  url: string,
): Promise<boolean> {
  host.clearModel();
  const token = host.getLoadToken();
  const cleanUrl = url.split("?")[0]?.split("#")[0]?.toLowerCase() ?? "";

  if (cleanUrl.endsWith(".json")) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Could not load 2D sprite rig (${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (token !== host.getLoadToken()) return false;
    const manifest = parseDropped2DSpriteManifest(bytes);
    const baseUrl = url.slice(0, Math.max(0, url.lastIndexOf("/") + 1));
    return host.load2DSpriteRig(manifest, { baseUrl });
  }

  if (cleanUrl.endsWith(".vrm") || cleanUrl.endsWith(".glb") || cleanUrl.endsWith(".gltf")) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Could not load 3D model (${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (token !== host.getLoadToken()) return false;

    if (cleanUrl.endsWith(".gltf")) {
      const glbRig = await loadGltfJsonIntoScene(host.scene, bytes, "avatar");
      if (token !== host.getLoadToken()) {
        glbRig.dispose();
        return false;
      }
      host.mountGlbFallbackRig(glbRig);
      return true;
    }

    if (cleanUrl.endsWith(".vrm") || hasVrmExtension(bytes)) {
      const vrmRig = await loadVrmIntoScene(host.scene, bytes, "avatar");
      if (token !== host.getLoadToken()) {
        vrmRig.dispose();
        return false;
      }
      host.mountVrmRig(vrmRig);
      return true;
    }

    const glbRig = await loadGlbFallbackIntoScene(host.scene, bytes, "avatar");
    if (token !== host.getLoadToken()) {
      glbRig.dispose();
      return false;
    }
    host.mountGlbFallbackRig(glbRig);
    return true;
  }

  const loaded = await loadMmdRigFromUrl({
    url,
    cleanUrl,
    scene: host.scene,
    physics: host.physics,
    isSuperseded: () => token !== host.getLoadToken(),
    isDisposed: host.isDisposed,
    shouldPausePhysics: host.shouldPausePhysics,
    isLowPower: host.isLowPower,
  });
  if (!loaded) return false;
  host.mountMmdResult(loaded);
  return true;
}

/** Stops any active VRMA or VMD motion clip cleanly. */
export function stopActiveMotionClipOnRig(params: {
  rig: Rig | null;
  vrmaClipName: string | null;
  vrmaBridge: VrmaStageBridge;
  activeVmd: StageActiveVmd | null;
}): void {
  if (params.vrmaClipName !== null) {
    params.vrmaBridge.clearClip(0.01);
    params.rig?.vrmRig?.resetAllHumanoidBones();
  }
  if (params.activeVmd !== null) {
    const mmdModel = params.rig?.mmdModel;
    if (mmdModel) {
      try {
        mmdModel.setRuntimeAnimation(null);
        mmdModel.destroyRuntimeAnimation(params.activeVmd.handle);
      } catch {
        // Model may already be disposing.
      }
    }
  }
}
