export type VrmVisemePreset = "aa" | "ih" | "ou" | "ee" | "oh";

export interface VrmMeta {
  specVersion: "1.0" | "0.x";
  name: string;
  version: string;
  authors: string[];
  licenseUrl: string;
  commercialUsage: string;
  comment: string;
}

export interface VrmMorphBind {
  node: number;
  mesh?: number;
  index: number;
  weight: number;
}

export interface VrmExpressionDef {
  name: string;
  preset: string;
  isBinary: boolean;
  binds: VrmMorphBind[];
}

export interface VrmSpringJoint {
  node: number;
  hitRadius: number;
  stiffness: number;
  gravityPower: number;
  gravityDir: readonly [number, number, number];
  dragForce: number;
}

export interface VrmSpringCollider {
  node: number;
  shape: "sphere" | "capsule";
  offset: readonly [number, number, number];
  radius: number;
  tail?: readonly [number, number, number];
}

export interface VrmSpringChain {
  name: string;
  joints: VrmSpringJoint[];
  colliders: VrmSpringCollider[];
  center?: number;
}

export interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: "SCALAR" | "VEC2" | "VEC3" | "VEC4" | "MAT4";
}

export interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

export interface GltfMeshPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Record<string, number>[];
}

export interface GltfMesh {
  name?: string;
  primitives: GltfMeshPrimitive[];
}

export interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: readonly [number, number, number];
  rotation?: readonly [number, number, number, number];
  scale?: readonly [number, number, number];
  matrix?: readonly number[];
}

export interface GltfTextureInfo {
  index: number;
  texCoord?: number;
}

export interface VrmMtoonExtension {
  specVersion?: string;
  transparentWithZWrite?: boolean;
  renderQueueOffsetNumber?: number;
  shadeColorFactor?: readonly [number, number, number];
  shadeMultiplyTexture?: GltfTextureInfo;
  shadingShiftFactor?: number;
  shadingShiftTexture?: GltfTextureInfo & { scale?: number };
  shadingToonyFactor?: number;
  giEqualizationFactor?: number;
  matcapFactor?: readonly [number, number, number];
  matcapTexture?: GltfTextureInfo;
  parametricRimColorFactor?: readonly [number, number, number];
  parametricRimFresnelPowerFactor?: number;
  parametricRimLiftFactor?: number;
  rimMultiplyTexture?: GltfTextureInfo;
  rimLightingMixFactor?: number;
  outlineWidthMode?: "none" | "worldCoordinates" | "screenCoordinates";
  outlineWidthFactor?: number;
  outlineWidthMultiplyTexture?: GltfTextureInfo;
  outlineColorFactor?: readonly [number, number, number];
  outlineLightingMixFactor?: number;
  uvAnimationMaskTexture?: GltfTextureInfo;
  uvAnimationScrollXSpeedFactor?: number;
  uvAnimationScrollYSpeedFactor?: number;
  uvAnimationRotationSpeedFactor?: number;
}

export interface GltfMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: readonly [number, number, number, number];
    baseColorTexture?: GltfTextureInfo;
    metallicFactor?: number;
    roughnessFactor?: number;
  };
  normalTexture?: GltfTextureInfo & { scale?: number };
  emissiveFactor?: readonly [number, number, number];
  emissiveTexture?: GltfTextureInfo;
  alphaMode?: "OPAQUE" | "MASK" | "BLEND";
  alphaCutoff?: number;
  doubleSided?: boolean;
  extensions?: {
    VRMC_materials_mtoon?: VrmMtoonExtension;
  };
}

export interface GltfImage {
  name?: string;
  mimeType?: string;
  bufferView?: number;
  uri?: string;
}

export interface GltfTexture {
  source?: number;
  sampler?: number;
}

export interface GltfSkin {
  name?: string;
  inverseBindMatrices?: number;
  skeleton?: number;
  joints: number[];
}

export interface ParsedVrmDocument {
  meta: VrmMeta;
  /** Canonical VRM 1.0 bone name (e.g. `head`, `hips`, `leftUpperArm`) -> glTF node index. */
  humanoidBones: Record<string, number>;
  /** Preset expression/viseme name (e.g. `aa`, `happy`, `blink`) -> binds & binary flag. */
  expressions: Record<string, VrmExpressionDef>;
  springs: VrmSpringChain[];
  nodes: GltfNode[];
  meshes: GltfMesh[];
  materials: GltfMaterial[];
  textures: GltfTexture[];
  images: GltfImage[];
  skins: GltfSkin[];
  accessors: GltfAccessor[];
  bufferViews: GltfBufferView[];
  scenes: { nodes?: number[] }[];
  defaultScene: number;
  binChunk: Uint8Array;
}

export interface VrmSummary {
  specVersion: "1.0" | "0.x";
  name: string;
  version: string;
  authors: string[];
  license: string;
  comment: string;
}

export type Vec3Tuple = readonly [number, number, number];
export type QuatTuple = readonly [number, number, number, number];

export interface SpringRuntimeJointState {
  node: number;
  currentTail: [number, number, number];
  prevTail: [number, number, number];
  /** Initial world-space rest axis (used when no parent rotation/matrix hook is supplied). */
  boneAxis: [number, number, number];
  /** Rest bone direction in parent-local space, rotated each frame by parent world transform. */
  localBoneAxis: [number, number, number];
  boneLength: number;
  joint: VrmSpringJoint;
}

export interface SpringRuntimeChainState {
  name: string;
  joints: SpringRuntimeJointState[];
  colliders: VrmSpringCollider[];
}

export interface VerletSpringStepHooks {
  /** Returns the joint parent's current world rotation quaternion `[x, y, z, w]`. */
  readParentWorldRotation?: (node: number) => QuatTuple;
  /**
   * Optional exact parent-space-to-world direction transform (supports negative-determinant
   * Z-mirror ancestors without sign errors). Takes precedence over `readParentWorldRotation`.
   */
  readRestAxisWorld?: (node: number, localBoneAxis: Vec3Tuple) => Vec3Tuple;
  /** Transforms a collider node's local offset/tail point into world space. */
  transformColliderPoint?: (node: number, localPoint: Vec3Tuple) => Vec3Tuple;
}

export interface ZeroGcVerletParticleInit {
  x: number;
  y: number;
  z: number;
  /** Pinned root particles (`invMass === 0`) track their animated anchor directly. */
  pinned?: boolean;
  /** Per-particle damping in `[0, 0.99]` (default `0.08`). */
  drag?: number;
  /** Return-to-rest stiffness in `[0, 12]` (default `1.2`). */
  stiffness?: number;
  /** Collision radius (default `0.02`). */
  radius?: number;
}

export interface ZeroGcVerletConstraintInit {
  a: number;
  b: number;
  restLength?: number;
  /** Compliance/stiffness factor in `[0.05, 1]` (1 = rigid hair strand, <1 = soft cloth/bend). */
  stiffness?: number;
}

export interface ZeroGcVerletSphereCollider {
  x: number;
  y: number;
  z: number;
  radius: number;
}

export interface ZeroGcVerletConfig {
  /** Gravity vector in world units/s^2 (default `[0, -9.81, 0]`). */
  gravity?: Vec3Tuple;
  /** Constraint relaxation iterations per substep (default `3`, bounded `1..8`). */
  constraintIterations?: number;
  /** Fixed max substep seconds for 120 Hz / 60 Hz deterministic stability (default `1/120`). */
  maxSubstepSec?: number;
  /** Maximum substeps executed per `step()` call to prevent spiral of death (default `4`). */
  maxSubsteps?: number;
}
