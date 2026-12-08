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

const GLTF_MAGIC = 0x46546c67; // "glTF" little-endian
const GLTF_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

export const MAX_GLB_BYTES = 128 * 1024 * 1024;
export const MAX_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
export const MAX_NODES = 4096;
export const MAX_MESHES = 512;
export const MAX_PRIMITIVES = 2048;
export const MAX_IMAGES = 128;
export const MAX_MATERIALS = 512;
export const MAX_SKINS = 64;
export const MAX_ACCESSORS = 4096;
export const MAX_BUFFER_VIEWS = 4096;
export const MAX_ACCESSOR_COUNT = 2_000_000;
export const MAX_TEXTURE_DIM = 4096;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export const VRM_VISEME_PRESETS = ["aa", "ih", "ou", "ee", "oh"] as const;
export type VrmVisemePreset = (typeof VRM_VISEME_PRESETS)[number];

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

const VRM0_EXPRESSION_MAP: Record<string, string> = {
  a: "aa",
  i: "ih",
  u: "ou",
  e: "ee",
  o: "oh",
  blink: "blink",
  blink_l: "blinkLeft",
  blink_r: "blinkRight",
  joy: "happy",
  angry: "angry",
  sorrow: "sad",
  fun: "relaxed",
  surprised: "surprised",
  neutral: "neutral",
  lookup: "lookUp",
  lookdown: "lookDown",
  lookleft: "lookLeft",
  lookright: "lookRight",
};

const VRM0_BONE_MAP: Record<string, string> = {
  hips: "hips",
  spine: "spine",
  chest: "chest",
  upperChest: "upperChest",
  neck: "neck",
  head: "head",
  leftEye: "leftEye",
  rightEye: "rightEye",
  jaw: "jaw",
  leftShoulder: "leftShoulder",
  leftUpperArm: "leftUpperArm",
  leftLowerArm: "leftLowerArm",
  leftHand: "leftHand",
  rightShoulder: "rightShoulder",
  rightUpperArm: "rightUpperArm",
  rightLowerArm: "rightLowerArm",
  rightHand: "rightHand",
  leftUpperLeg: "leftUpperLeg",
  leftLowerLeg: "leftLowerLeg",
  leftFoot: "leftFoot",
  rightUpperLeg: "rightUpperLeg",
  rightLowerLeg: "rightLowerLeg",
  rightFoot: "rightFoot",
};

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

function asNumber(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function asNonNegInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : undefined;
}

function asVec3(val: unknown, fallback: readonly [number, number, number]): [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [
    asNumber(val[0], fallback[0]),
    asNumber(val[1], fallback[1]),
    asNumber(val[2], fallback[2]),
  ];
}

function asVec4(
  val: unknown,
  fallback: readonly [number, number, number, number],
): [number, number, number, number] {
  if (!Array.isArray(val) || val.length < 4) {
    return [fallback[0], fallback[1], fallback[2], fallback[3]];
  }
  return [
    asNumber(val[0], fallback[0]),
    asNumber(val[1], fallback[1]),
    asNumber(val[2], fallback[2]),
    asNumber(val[3], fallback[3]),
  ];
}

function vec3ObjToTuple(
  val: unknown,
  fallback: readonly [number, number, number],
): [number, number, number] {
  if (Array.isArray(val)) return asVec3(val, fallback);
  const rec = asRecord(val);
  if (!rec) return [fallback[0], fallback[1], fallback[2]];
  return [
    asNumber(rec["x"], fallback[0]),
    asNumber(rec["y"], fallback[1]),
    asNumber(rec["z"], fallback[2]),
  ];
}

function extractGlbChunks(bytes: Uint8Array): { json: Record<string, unknown>; bin: Uint8Array } {
  if (bytes.byteLength > MAX_GLB_BYTES) {
    throw new RangeError(`VRM/GLB file exceeds maximum allowed size (${MAX_GLB_BYTES} bytes).`);
  }
  if (bytes.byteLength < 20) {
    throw new RangeError("VRM/GLB file is truncated (smaller than 20-byte header).");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLTF_MAGIC) {
    throw new Error("Invalid VRM/GLB file: missing glTF binary header magic.");
  }
  const version = view.getUint32(4, true);
  if (version !== GLTF_VERSION) {
    throw new Error(`Unsupported glTF binary version ${version}; expected 2.`);
  }
  const declaredLength = view.getUint32(8, true);
  if (declaredLength < 20 || declaredLength > bytes.byteLength) {
    throw new RangeError("Invalid VRM/GLB container: declared length is out of bounds.");
  }

  let offset = 12;
  let jsonRecord: Record<string, unknown> | null = null;
  let binChunk: Uint8Array = new Uint8Array(0);
  const decoder = new TextDecoder("utf-8");

  while (offset + 8 <= declaredLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (chunkLength > declaredLength - offset) {
      throw new RangeError("Corrupted VRM/GLB chunk: length exceeds container bounds.");
    }
    const slice = bytes.subarray(offset, offset + chunkLength);
    if (chunkType === CHUNK_JSON && jsonRecord === null) {
      if (chunkLength > MAX_JSON_CHUNK_BYTES) {
        throw new RangeError(`glTF JSON chunk exceeds maximum allowed size (${MAX_JSON_CHUNK_BYTES} bytes).`);
      }
      const parsed = JSON.parse(decoder.decode(slice)) as unknown;
      jsonRecord = asRecord(parsed);
      if (!jsonRecord) throw new Error("glTF JSON chunk must be an object.");
    } else if (chunkType === CHUNK_BIN && binChunk.byteLength === 0) {
      binChunk = slice;
    }
    offset += chunkLength;
  }

  if (!jsonRecord) {
    throw new Error("Invalid VRM/GLB file: missing JSON chunk.");
  }
  return { json: jsonRecord, bin: binChunk };
}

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

function parseVrm1Meta(vrmc: Record<string, unknown>, nodes: GltfNode[]): VrmMeta {
  const metaRec = asRecord(vrmc["meta"]) ?? {};
  const authors = Array.isArray(metaRec["authors"])
    ? metaRec["authors"].filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];
  const name = asString(metaRec["name"]).trim() || "VRM 1.0 Avatar";
  const version = asString(metaRec["version"], "1.0").trim();
  const licenseUrl = asString(metaRec["licenseUrl"], "https://vrm.dev/licenses/1.0/").trim();
  const commercialUsage = asString(metaRec["commercialUsage"], "personalNonProfit");
  const commentParts = [
    authors.length > 0 ? `Authors: ${authors.join(", ")}` : "",
    version ? `Version: ${version}` : "",
    `VRM Spec: 1.0 (${nodes.length} nodes)`,
    licenseUrl ? `License: ${licenseUrl}` : "",
  ].filter(Boolean);
  return {
    specVersion: "1.0",
    name,
    version,
    authors,
    licenseUrl,
    commercialUsage,
    comment: commentParts.join("\n"),
  };
}

function parseVrm0Meta(vrm0: Record<string, unknown>): VrmMeta {
  const metaRec = asRecord(vrm0["meta"]) ?? {};
  const author = asString(metaRec["author"]).trim();
  const authors = author ? [author] : [];
  const name = asString(metaRec["title"]).trim() || "VRM 0.x Avatar";
  const version = asString(metaRec["version"], "0.x").trim();
  const licenseUrl = asString(metaRec["otherLicenseUrl"] ?? metaRec["licenseName"], "VRM 0.x").trim();
  const commercialUsage = asString(metaRec["commercialUssageName"], "Disallow");
  const commentParts = [
    author ? `Author: ${author}` : "",
    version ? `Version: ${version}` : "",
    `License: ${licenseUrl}`,
  ].filter(Boolean);
  return {
    specVersion: "0.x",
    name,
    version,
    authors,
    licenseUrl,
    commercialUsage,
    comment: commentParts.join("\n"),
  };
}

function sanitizeNodes(raw: unknown): GltfNode[] {
  if (!Array.isArray(raw)) return [];
  const out: GltfNode[] = [];
  for (const item of raw.slice(0, MAX_NODES)) {
    const rec = asRecord(item);
    if (!rec) {
      out.push({});
      continue;
    }
    const children = Array.isArray(rec["children"])
      ? rec["children"].filter((c): c is number => typeof c === "number" && Number.isInteger(c) && c >= 0)
      : undefined;
    const mesh = asNonNegInt(rec["mesh"]);
    const skin = asNonNegInt(rec["skin"]);
    const translation = Array.isArray(rec["translation"]) ? asVec3(rec["translation"], [0, 0, 0]) : undefined;
    const rotation = Array.isArray(rec["rotation"]) ? asVec4(rec["rotation"], [0, 0, 0, 1]) : undefined;
    const scale = Array.isArray(rec["scale"]) ? asVec3(rec["scale"], [1, 1, 1]) : undefined;
    out.push({
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(mesh !== undefined ? { mesh } : {}),
      ...(skin !== undefined ? { skin } : {}),
      ...(children ? { children } : {}),
      ...(translation ? { translation } : {}),
      ...(rotation ? { rotation } : {}),
      ...(scale ? { scale } : {}),
    });
  }
  return out;
}

function sanitizeAttrMap(raw: unknown): Record<string, number> {
  const rec = asRecord(raw);
  if (!rec) return {};
  const attrs: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec)) {
    const idx = asNonNegInt(v);
    if (idx !== undefined) attrs[k] = idx;
  }
  return attrs;
}

function sanitizeMeshes(raw: unknown): GltfMesh[] {
  if (!Array.isArray(raw)) return [];
  const out: GltfMesh[] = [];
  let totalPrims = 0;
  for (const item of raw.slice(0, MAX_MESHES)) {
    const rec = asRecord(item);
    if (!rec) {
      out.push({ primitives: [] });
      continue;
    }
    const rawPrims = Array.isArray(rec["primitives"]) ? rec["primitives"] : [];
    const primitives: GltfMeshPrimitive[] = [];
    for (const pItem of rawPrims) {
      if (totalPrims >= MAX_PRIMITIVES) break;
      const pRec = asRecord(pItem);
      if (!pRec) continue;
      totalPrims += 1;
      const indices = asNonNegInt(pRec["indices"]);
      const material = asNonNegInt(pRec["material"]);
      const mode = asNonNegInt(pRec["mode"]);
      const rawTargets = Array.isArray(pRec["targets"]) ? pRec["targets"] : undefined;
      const targets = rawTargets
        ? rawTargets.slice(0, 256).map((t) => sanitizeAttrMap(t))
        : undefined;
      primitives.push({
        attributes: sanitizeAttrMap(pRec["attributes"]),
        ...(indices !== undefined ? { indices } : {}),
        ...(material !== undefined ? { material } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(targets ? { targets } : {}),
      });
    }
    out.push({
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      primitives,
    });
  }
  return out;
}

function sanitizeAccessors(raw: unknown): GltfAccessor[] {
  if (!Array.isArray(raw)) return [];
  const out: GltfAccessor[] = [];
  for (const item of raw.slice(0, MAX_ACCESSORS)) {
    const rec = asRecord(item);
    if (!rec) {
      out.push({ componentType: 0, count: 0, type: "SCALAR" });
      continue;
    }
    const bufferView = asNonNegInt(rec["bufferView"]);
    const byteOffset = asNonNegInt(rec["byteOffset"]);
    const componentType = asNonNegInt(rec["componentType"]) ?? 0;
    const count = asNonNegInt(rec["count"]) ?? 0;
    const rawType = asString(rec["type"], "SCALAR");
    const type: GltfAccessor["type"] = Object.hasOwn(TYPE_COMPONENTS, rawType)
      ? (rawType as GltfAccessor["type"])
      : "SCALAR";
    out.push({
      ...(bufferView !== undefined ? { bufferView } : {}),
      ...(byteOffset !== undefined ? { byteOffset } : {}),
      componentType,
      count,
      type,
    });
  }
  return out;
}

function sanitizeBufferViews(raw: unknown): GltfBufferView[] {
  if (!Array.isArray(raw)) return [];
  const out: GltfBufferView[] = [];
  for (const item of raw.slice(0, MAX_BUFFER_VIEWS)) {
    const rec = asRecord(item);
    if (!rec) {
      out.push({ buffer: 0, byteLength: 0 });
      continue;
    }
    const buffer = asNonNegInt(rec["buffer"]) ?? 0;
    const byteOffset = asNonNegInt(rec["byteOffset"]);
    const byteLength = asNonNegInt(rec["byteLength"]) ?? 0;
    const byteStride = asNonNegInt(rec["byteStride"]);
    out.push({
      buffer,
      ...(byteOffset !== undefined ? { byteOffset } : {}),
      byteLength,
      ...(byteStride !== undefined ? { byteStride } : {}),
    });
  }
  return out;
}

function sanitizeImages(raw: unknown): GltfImage[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_IMAGES).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const bufferView = asNonNegInt(rec["bufferView"]);
    return {
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(typeof rec["mimeType"] === "string" ? { mimeType: rec["mimeType"] } : {}),
      ...(bufferView !== undefined ? { bufferView } : {}),
      ...(typeof rec["uri"] === "string" ? { uri: rec["uri"] } : {}),
    };
  });
}

function sanitizeTextures(raw: unknown): GltfTexture[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_MATERIALS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const source = asNonNegInt(rec["source"]);
    const sampler = asNonNegInt(rec["sampler"]);
    return {
      ...(source !== undefined ? { source } : {}),
      ...(sampler !== undefined ? { sampler } : {}),
    };
  });
}

function sanitizeTextureInfo(raw: unknown): GltfTextureInfo | undefined {
  const rec = asRecord(raw);
  const index = asNonNegInt(rec?.["index"]);
  if (index === undefined) return undefined;
  const texCoord = asNonNegInt(rec?.["texCoord"]);
  return texCoord !== undefined ? { index, texCoord } : { index };
}

function clampFinite(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, val));
}

function sanitizeMtoonExtension(mtoon: Record<string, unknown>): VrmMtoonExtension {
  const out: VrmMtoonExtension = {};
  if (typeof mtoon["specVersion"] === "string") out.specVersion = mtoon["specVersion"].slice(0, 16);
  if (typeof mtoon["transparentWithZWrite"] === "boolean") {
    out.transparentWithZWrite = mtoon["transparentWithZWrite"];
  }
  const rqOffset = clampFinite(mtoon["renderQueueOffsetNumber"], -9, 9);
  if (rqOffset !== undefined) out.renderQueueOffsetNumber = Math.trunc(rqOffset);

  if (Array.isArray(mtoon["shadeColorFactor"])) {
    out.shadeColorFactor = asVec3(mtoon["shadeColorFactor"], [1, 1, 1]);
  }
  const shadeTex = sanitizeTextureInfo(mtoon["shadeMultiplyTexture"]);
  if (shadeTex) out.shadeMultiplyTexture = shadeTex;

  const shiftFactor = clampFinite(mtoon["shadingShiftFactor"], -1, 1);
  if (shiftFactor !== undefined) out.shadingShiftFactor = shiftFactor;

  const shiftTexRec = asRecord(mtoon["shadingShiftTexture"]);
  const shiftTex = sanitizeTextureInfo(shiftTexRec);
  if (shiftTex) {
    const scale = clampFinite(shiftTexRec?.["scale"], -4, 4);
    out.shadingShiftTexture = scale !== undefined ? { ...shiftTex, scale } : shiftTex;
  }

  const toonyFactor = clampFinite(mtoon["shadingToonyFactor"], 0, 1);
  if (toonyFactor !== undefined) out.shadingToonyFactor = toonyFactor;

  const giEq = clampFinite(mtoon["giEqualizationFactor"], 0, 1);
  if (giEq !== undefined) out.giEqualizationFactor = giEq;

  if (Array.isArray(mtoon["matcapFactor"])) {
    out.matcapFactor = asVec3(mtoon["matcapFactor"], [1, 1, 1]);
  }
  const matcapTex = sanitizeTextureInfo(mtoon["matcapTexture"]);
  if (matcapTex) out.matcapTexture = matcapTex;

  if (Array.isArray(mtoon["parametricRimColorFactor"])) {
    out.parametricRimColorFactor = asVec3(mtoon["parametricRimColorFactor"], [0, 0, 0]);
  }
  const rimPower = clampFinite(mtoon["parametricRimFresnelPowerFactor"], 0.01, 100);
  if (rimPower !== undefined) out.parametricRimFresnelPowerFactor = rimPower;

  const rimLift = clampFinite(mtoon["parametricRimLiftFactor"], -1, 1);
  if (rimLift !== undefined) out.parametricRimLiftFactor = rimLift;

  const rimTex = sanitizeTextureInfo(mtoon["rimMultiplyTexture"]);
  if (rimTex) out.rimMultiplyTexture = rimTex;

  const rimMix = clampFinite(mtoon["rimLightingMixFactor"], 0, 1);
  if (rimMix !== undefined) out.rimLightingMixFactor = rimMix;

  const outlineModeRaw = mtoon["outlineWidthMode"];
  if (
    outlineModeRaw === "none" ||
    outlineModeRaw === "worldCoordinates" ||
    outlineModeRaw === "screenCoordinates"
  ) {
    out.outlineWidthMode = outlineModeRaw;
  }
  const outlineWidth = clampFinite(mtoon["outlineWidthFactor"], 0, 1);
  if (outlineWidth !== undefined) out.outlineWidthFactor = outlineWidth;

  const outlineTex = sanitizeTextureInfo(mtoon["outlineWidthMultiplyTexture"]);
  if (outlineTex) out.outlineWidthMultiplyTexture = outlineTex;

  if (Array.isArray(mtoon["outlineColorFactor"])) {
    out.outlineColorFactor = asVec3(mtoon["outlineColorFactor"], [0, 0, 0]);
  }
  const outlineMix = clampFinite(mtoon["outlineLightingMixFactor"], 0, 1);
  if (outlineMix !== undefined) out.outlineLightingMixFactor = outlineMix;

  const uvMaskTex = sanitizeTextureInfo(mtoon["uvAnimationMaskTexture"]);
  if (uvMaskTex) out.uvAnimationMaskTexture = uvMaskTex;

  const scrollX = clampFinite(mtoon["uvAnimationScrollXSpeedFactor"], -10, 10);
  if (scrollX !== undefined) out.uvAnimationScrollXSpeedFactor = scrollX;
  const scrollY = clampFinite(mtoon["uvAnimationScrollYSpeedFactor"], -10, 10);
  if (scrollY !== undefined) out.uvAnimationScrollYSpeedFactor = scrollY;
  const rotSpeed = clampFinite(mtoon["uvAnimationRotationSpeedFactor"], -10, 10);
  if (rotSpeed !== undefined) out.uvAnimationRotationSpeedFactor = rotSpeed;

  return out;
}

function sanitizeMaterials(raw: unknown): GltfMaterial[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_MATERIALS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const pbr = asRecord(rec["pbrMetallicRoughness"]);
    const baseColorTex = sanitizeTextureInfo(pbr?.["baseColorTexture"]);
    const metallicFactor = clampFinite(pbr?.["metallicFactor"], 0, 1);
    const roughnessFactor = clampFinite(pbr?.["roughnessFactor"], 0, 1);
    const normalRec = asRecord(rec["normalTexture"]);
    const normalInfo = sanitizeTextureInfo(normalRec);
    const normalScale = clampFinite(normalRec?.["scale"], 0, 4);
    const emissiveTex = sanitizeTextureInfo(rec["emissiveTexture"]);
    const emissiveFactor = Array.isArray(rec["emissiveFactor"])
      ? asVec3(rec["emissiveFactor"], [0, 0, 0])
      : undefined;
    const ext = asRecord(rec["extensions"]);
    const mtoon = asRecord(ext?.["VRMC_materials_mtoon"]);
    const alphaRaw = rec["alphaMode"];
    const alphaMode =
      alphaRaw === "OPAQUE" || alphaRaw === "MASK" || alphaRaw === "BLEND" ? alphaRaw : undefined;
    const alphaCutoff = clampFinite(rec["alphaCutoff"], 0, 1);
    return {
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(pbr
        ? {
            pbrMetallicRoughness: {
              ...(Array.isArray(pbr["baseColorFactor"])
                ? { baseColorFactor: asVec4(pbr["baseColorFactor"], [1, 1, 1, 1]) }
                : {}),
              ...(baseColorTex ? { baseColorTexture: baseColorTex } : {}),
              ...(metallicFactor !== undefined ? { metallicFactor } : {}),
              ...(roughnessFactor !== undefined ? { roughnessFactor } : {}),
            },
          }
        : {}),
      ...(normalInfo
        ? {
            normalTexture:
              normalScale !== undefined ? { ...normalInfo, scale: normalScale } : normalInfo,
          }
        : {}),
      ...(emissiveFactor ? { emissiveFactor } : {}),
      ...(emissiveTex ? { emissiveTexture: emissiveTex } : {}),
      ...(alphaMode ? { alphaMode } : {}),
      ...(alphaCutoff !== undefined ? { alphaCutoff } : {}),
      ...(rec["doubleSided"] === true ? { doubleSided: true } : {}),
      ...(mtoon
        ? {
            extensions: {
              VRMC_materials_mtoon: sanitizeMtoonExtension(mtoon),
            },
          }
        : {}),
    };
  });
}

function sanitizeSkins(raw: unknown): GltfSkin[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_SKINS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return { joints: [] };
    const ibm = asNonNegInt(rec["inverseBindMatrices"]);
    const skel = asNonNegInt(rec["skeleton"]);
    const joints = Array.isArray(rec["joints"])
      ? rec["joints"].filter((j): j is number => typeof j === "number" && Number.isInteger(j) && j >= 0)
      : [];
    return {
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(ibm !== undefined ? { inverseBindMatrices: ibm } : {}),
      ...(skel !== undefined ? { skeleton: skel } : {}),
      joints,
    };
  });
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

const TYPE_COMPONENTS: Record<GltfAccessor["type"], number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
};

function floatCompBytes(componentType: number): number | null {
  switch (componentType) {
    case 5126:
      return 4; // FLOAT
    case 5123:
    case 5122:
      return 2; // UNSIGNED_SHORT / SHORT
    case 5121:
    case 5120:
      return 1; // UNSIGNED_BYTE / BYTE
    default:
      return null;
  }
}

function indexCompBytes(componentType: number): number | null {
  switch (componentType) {
    case 5125:
      return 4; // UNSIGNED_INT
    case 5123:
      return 2; // UNSIGNED_SHORT
    case 5121:
      return 1; // UNSIGNED_BYTE
    default:
      return null;
  }
}

function validateAccessorSpan(
  doc: ParsedVrmDocument,
  accessorIndex: number,
  compBytes: number,
  numComps: number,
): { accessor: GltfAccessor; baseOffset: number; stride: number } {
  if (!Number.isInteger(accessorIndex) || accessorIndex < 0 || accessorIndex >= doc.accessors.length) {
    throw new RangeError(`glTF accessor index ${accessorIndex} out of bounds.`);
  }
  const accessor = doc.accessors[accessorIndex];
  if (!accessor || accessor.bufferView === undefined) {
    throw new RangeError(`Missing glTF accessor ${accessorIndex} or bufferView.`);
  }
  if (!Number.isInteger(accessor.bufferView) || accessor.bufferView < 0 || accessor.bufferView >= doc.bufferViews.length) {
    throw new RangeError(`glTF bufferView index ${accessor.bufferView} out of bounds.`);
  }
  const bv = doc.bufferViews[accessor.bufferView];
  if (!bv) throw new RangeError(`Missing glTF bufferView ${accessor.bufferView}.`);

  const count = accessor.count;
  if (!Number.isInteger(count) || count < 0 || count > MAX_ACCESSOR_COUNT) {
    throw new RangeError(`glTF accessor ${accessorIndex} count (${count}) exceeds safety cap.`);
  }

  const bvOffset = bv.byteOffset ?? 0;
  const bvLen = bv.byteLength;
  const accOffset = accessor.byteOffset ?? 0;
  if (
    !Number.isInteger(bvOffset) ||
    bvOffset < 0 ||
    !Number.isInteger(bvLen) ||
    bvLen < 0 ||
    !Number.isInteger(accOffset) ||
    accOffset < 0 ||
    bvOffset + bvLen > doc.binChunk.byteLength
  ) {
    throw new RangeError(`glTF bufferView ${accessor.bufferView} exceeds BIN chunk bounds.`);
  }

  const minStride = numComps * compBytes;
  const stride = bv.byteStride ?? minStride;
  if (!Number.isInteger(stride) || stride < minStride) {
    throw new RangeError(`glTF bufferView ${accessor.bufferView} has invalid stride (${stride}).`);
  }

  const baseOffset = bvOffset + accOffset;
  if (count > 0) {
    const requiredEnd = baseOffset + (count - 1) * stride + minStride;
    if (requiredEnd > bvOffset + bvLen || requiredEnd > doc.binChunk.byteLength) {
      throw new RangeError(`glTF accessor ${accessorIndex} exceeds bufferView/BIN chunk bounds.`);
    }
  }
  return { accessor, baseOffset, stride };
}

/** Decodes a glTF binary accessor as a tightly packed, finite `Float32Array`. */
export function readAccessorFloat32(doc: ParsedVrmDocument, accessorIndex: number): Float32Array {
  const rawAcc = doc.accessors[accessorIndex];
  if (!rawAcc) throw new RangeError(`Missing glTF accessor ${accessorIndex}.`);
  if (!Object.hasOwn(TYPE_COMPONENTS, rawAcc.type)) {
    throw new RangeError(`Unsupported glTF accessor type "${String(rawAcc.type)}".`);
  }
  const compBytes = floatCompBytes(rawAcc.componentType);
  if (compBytes === null) {
    throw new RangeError(`Unsupported glTF float componentType ${rawAcc.componentType}.`);
  }
  const numComps = TYPE_COMPONENTS[rawAcc.type];
  const { accessor, baseOffset, stride } = validateAccessorSpan(
    doc,
    accessorIndex,
    compBytes,
    numComps,
  );
  const out = new Float32Array(accessor.count * numComps);
  const view = new DataView(doc.binChunk.buffer, doc.binChunk.byteOffset, doc.binChunk.byteLength);

  for (let i = 0; i < accessor.count; i += 1) {
    const rowStart = baseOffset + i * stride;
    for (let c = 0; c < numComps; c += 1) {
      const bytePos = rowStart + c * compBytes;
      let val: number;
      if (accessor.componentType === 5126) {
        val = view.getFloat32(bytePos, true);
      } else if (accessor.componentType === 5123) {
        val = view.getUint16(bytePos, true);
      } else if (accessor.componentType === 5121) {
        val = view.getUint8(bytePos);
      } else if (accessor.componentType === 5122) {
        val = view.getInt16(bytePos, true);
      } else {
        val = view.getInt8(bytePos);
      }
      out[i * numComps + c] = Number.isFinite(val) ? val : 0;
    }
  }
  return out;
}

/** Decodes scalar index accessor (`UNSIGNED_BYTE` / `UNSIGNED_SHORT` / `UNSIGNED_INT`) into `Uint32Array`. */
export function readAccessorIndices(doc: ParsedVrmDocument, accessorIndex: number): Uint32Array {
  const rawAcc = doc.accessors[accessorIndex];
  if (!rawAcc) throw new RangeError(`Missing glTF index accessor ${accessorIndex}.`);
  const compBytes = indexCompBytes(rawAcc.componentType);
  if (compBytes === null) {
    throw new RangeError(`Unsupported glTF index componentType ${rawAcc.componentType}.`);
  }
  const { accessor, baseOffset, stride } = validateAccessorSpan(doc, accessorIndex, compBytes, 1);
  const out = new Uint32Array(accessor.count);
  const view = new DataView(doc.binChunk.buffer, doc.binChunk.byteOffset, doc.binChunk.byteLength);

  for (let i = 0; i < accessor.count; i += 1) {
    const pos = baseOffset + i * stride;
    out[i] =
      accessor.componentType === 5125
        ? view.getUint32(pos, true)
        : accessor.componentType === 5123
          ? view.getUint16(pos, true)
          : view.getUint8(pos);
  }
  return out;
}

function isPngSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isJpegSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function isWebpSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function parseJpegDims(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isJpegSignature(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 2;
  while (pos + 4 <= bytes.byteLength) {
    if (bytes[pos] !== 0xff) return null;
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.byteLength) return null;
    const marker = bytes[pos] ?? 0;
    pos += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (pos + 2 > bytes.byteLength) return null;
    const segLen = view.getUint16(pos, false);
    if (segLen < 2 || pos + segLen > bytes.byteLength) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (pos + 7 > bytes.byteLength) return null;
      const height = view.getUint16(pos + 3, false);
      const width = view.getUint16(pos + 5, false);
      return { width, height };
    }
    pos += segLen;
  }
  return null;
}

function parseWebpDims(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isWebpSignature(bytes) || bytes.byteLength < 30) return null;
  const chunkTag = String.fromCharCode(
    bytes[12] ?? 0,
    bytes[13] ?? 0,
    bytes[14] ?? 0,
    bytes[15] ?? 0,
  );
  if (chunkTag === "VP8X") {
    const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    return { width, height };
  }
  if (chunkTag === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 0x3fff;
    const height = ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 0x3fff;
    return { width, height };
  }
  if (chunkTag === "VP8L" && bytes[20] === 0x2f) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = view.getUint32(21, true);
    const width = (word & 0x3fff) + 1;
    const height = ((word >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

/**
 * Validates embedded image MIME allowlist (`image/png`, `image/jpeg`, `image/webp`),
 * byte cap, magic bytes, and decoded header dimensions (`<= 4096x4096`).
 */
export function inspectEmbeddedImage(
  bytes: Uint8Array,
  rawMimeType: string,
): { ok: true; mimeType: string; width: number; height: number } | { ok: false; reason: string } {
  const mimeType = rawMimeType.trim().toLowerCase();
  if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp") {
    return { ok: false, reason: `Disallowed embedded image MIME type "${rawMimeType}".` };
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `Image byte size (${bytes.byteLength}) out of allowed bounds.` };
  }
  let width: number;
  let height: number;
  if (mimeType === "image/png") {
    if (!isPngSignature(bytes) || bytes.byteLength < 24) {
      return { ok: false, reason: "Truncated or invalid PNG header." };
    }
    if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
      return { ok: false, reason: "PNG missing IHDR header chunk." };
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    width = view.getUint32(16, false);
    height = view.getUint32(20, false);
  } else if (mimeType === "image/jpeg") {
    const dims = parseJpegDims(bytes);
    if (!dims) return { ok: false, reason: "Corrupted or unsupported JPEG header." };
    width = dims.width;
    height = dims.height;
  } else {
    const dims = parseWebpDims(bytes);
    if (!dims) return { ok: false, reason: "Corrupted or unsupported WebP header." };
    width = dims.width;
    height = dims.height;
  }

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_TEXTURE_DIM ||
    height > MAX_TEXTURE_DIM
  ) {
    return {
      ok: false,
      reason: `Embedded texture dimensions ${width}x${height} exceed ${MAX_TEXTURE_DIM}px cap.`,
    };
  }
  return { ok: true, mimeType, width, height };
}

export function extractImageBytes(
  doc: ParsedVrmDocument,
  imageIndex: number,
): { bytes: Uint8Array; mimeType: string } | null {
  if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= doc.images.length) {
    return null;
  }
  const img = doc.images[imageIndex];
  if (!img || img.bufferView === undefined) return null;
  if (!Number.isInteger(img.bufferView) || img.bufferView < 0 || img.bufferView >= doc.bufferViews.length) {
    return null;
  }
  const mimeType = (img.mimeType || "image/png").trim().toLowerCase();
  if (mimeType !== "image/png" && mimeType !== "image/jpeg" && mimeType !== "image/webp") {
    return null;
  }
  const bv = doc.bufferViews[img.bufferView];
  if (!bv) return null;
  const start = bv.byteOffset ?? 0;
  const len = bv.byteLength;
  if (
    !Number.isInteger(start) ||
    start < 0 ||
    !Number.isInteger(len) ||
    len <= 0 ||
    len > MAX_IMAGE_BYTES ||
    start + len > doc.binChunk.byteLength
  ) {
    return null;
  }
  const slice = doc.binChunk.subarray(start, start + len);
  if (mimeType === "image/png") {
    if (!isPngSignature(slice)) return null;
    if (slice.byteLength >= 24 && !inspectEmbeddedImage(slice, mimeType).ok) return null;
  } else if (mimeType === "image/jpeg") {
    if (!isJpegSignature(slice)) return null;
    if (slice.byteLength >= 11 && !inspectEmbeddedImage(slice, mimeType).ok) return null;
  } else {
    if (!isWebpSignature(slice)) return null;
    if (slice.byteLength >= 30 && !inspectEmbeddedImage(slice, mimeType).ok) return null;
  }
  return { bytes: slice, mimeType };
}

// --- Deterministic Verlet Spring-Bone Solver ------------------------------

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

function sub3(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function len3(a: Vec3Tuple): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function norm3(a: Vec3Tuple): [number, number, number] {
  const l = len3(a);
  if (l < 1e-8) return [0, -1, 0];
  return [a[0] / l, a[1] / l, a[2] / l];
}

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/** Normalizes a quaternion `[x, y, z, w]` safely, returning identity if degenerate. */
export function normalizeQuat(q: QuatTuple): [number, number, number, number] {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len < 1e-8) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** Returns the conjugate (inverse) of a unit quaternion `[x, y, z, w]`. */
export function invertUnitQuat(q: QuatTuple): [number, number, number, number] {
  const u = normalizeQuat(q);
  return [-u[0], -u[1], -u[2], u[3]];
}

/** Hamilton product `a * b` of two quaternions `[x, y, z, w]` (applies `b` then `a`). */
export function multiplyQuats(a: QuatTuple, b: QuatTuple): [number, number, number, number] {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Rotates 3D vector `v` by unit quaternion `q = [x, y, z, w]` (`v' = q * v * q^-1`). */
export function rotateVec3ByQuat(v: Vec3Tuple, q: QuatTuple): [number, number, number] {
  const u = normalizeQuat(q);
  const qx = u[0];
  const qy = u[1];
  const qz = u[2];
  const qw = u[3];
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * Shortest-arc unit quaternion `[x, y, z, w]` rotating unit direction `from` onto `to`.
 * Handles antiparallel (180°) vectors cleanly via an orthogonal fallback axis.
 */
export function quatFromUnitVectors(
  from: Vec3Tuple,
  to: Vec3Tuple,
): [number, number, number, number] {
  const f = norm3(from);
  const t = norm3(to);
  const d = dot3(f, t);
  if (d >= 1 - 1e-6) return [0, 0, 0, 1];
  if (d <= -1 + 1e-6) {
    const orthoBase: Vec3Tuple = Math.abs(f[0]) < 0.85 ? [1, 0, 0] : [0, 1, 0];
    const axis = norm3(cross3(f, orthoBase));
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = cross3(f, t);
  return normalizeQuat([c[0], c[1], c[2], 1 + d]);
}

/**
 * Computes the exact parent-space local rotation quaternion for a spring bone joint
 * given its rest direction in parent space, desired world-space tail direction, parent
 * world rotation (and optional Z-mirror sign), and the joint's bind/rest local rotation.
 */
export function computeParentSpaceSpringRotation(input: {
  restDirInParent: Vec3Tuple;
  targetDirInParent: Vec3Tuple;
  restLocalRotation: QuatTuple;
}): [number, number, number, number] {
  const deltaParent = quatFromUnitVectors(input.restDirInParent, input.targetDirInParent);
  return normalizeQuat(multiplyQuats(deltaParent, input.restLocalRotation));
}

/**
 * Simulates VRM `VRMC_springBone` secondary motion (hair, ribbons, skirts, accessories)
 * using parent-space rest-axis Verlet integration and sphere/capsule collision projection
 * with pre-allocated scratch buffers (zero per-frame heap allocations inside `step()`).
 */
export class VerletSpringSolver {
  readonly chains: SpringRuntimeChainState[] = [];
  private readonly scratchHead: [number, number, number] = [0, 0, 0];
  private readonly scratchTail: [number, number, number] = [0, 0, 0];
  private readonly scratchAxis: [number, number, number] = [0, -1, 0];
  private readonly scratchColOrigin: [number, number, number] = [0, 0, 0];
  private readonly scratchColTail: [number, number, number] = [0, 0, 0];

  constructor(
    springDefs: readonly VrmSpringChain[],
    initialWorldPos: (node: number) => Vec3Tuple,
    initialParentWorldRotation?: (node: number) => QuatTuple,
    initialLocalBoneAxis?: (node: number, worldAxis: Vec3Tuple) => Vec3Tuple,
  ) {
    for (const def of springDefs) {
      const runtimeJoints: SpringRuntimeJointState[] = [];
      for (let i = 0; i < def.joints.length - 1; i += 1) {
        const j = def.joints[i];
        const next = def.joints[i + 1];
        if (!j || !next) continue;
        const headPos = initialWorldPos(j.node);
        const tailPos = initialWorldPos(next.node);
        const delta = sub3(tailPos, headPos);
        const boneLength = Math.max(0.01, len3(delta));
        const boneAxis = norm3(delta);
        const localBoneAxis = initialLocalBoneAxis
          ? norm3(initialLocalBoneAxis(j.node, boneAxis))
          : initialParentWorldRotation
            ? norm3(rotateVec3ByQuat(boneAxis, invertUnitQuat(initialParentWorldRotation(j.node))))
            : ([boneAxis[0], boneAxis[1], boneAxis[2]] as [number, number, number]);
        runtimeJoints.push({
          node: j.node,
          currentTail: [tailPos[0], tailPos[1], tailPos[2]],
          prevTail: [tailPos[0], tailPos[1], tailPos[2]],
          boneAxis,
          localBoneAxis,
          boneLength,
          joint: j,
        });
      }
      if (runtimeJoints.length > 0) {
        this.chains.push({
          name: def.name,
          joints: runtimeJoints,
          colliders: [...def.colliders],
        });
      }
    }
  }

  /**
   * Advances spring chains by `dt` seconds with zero intermediate array allocations.
   * Transforms each joint's rest axis by its parent's current world rotation/transform when supplied
   * via `hooks`, and calls `applyJointAim(node, headPos, nextTailPos)` to orient each bone.
   */
  step(
    dt: number,
    readWorldPos: (node: number) => Vec3Tuple,
    applyJointAim?: (node: number, headPos: Vec3Tuple, tailPos: Vec3Tuple) => void,
    externalForce: Vec3Tuple = [0, 0, 0],
    hooks?: VerletSpringStepHooks,
  ): void {
    const clampedDt = Math.max(0.001, Math.min(0.05, Number.isFinite(dt) ? dt : 0.016));
    const extX = Number.isFinite(externalForce[0]) ? externalForce[0] : 0;
    const extY = Number.isFinite(externalForce[1]) ? externalForce[1] : 0;
    const extZ = Number.isFinite(externalForce[2]) ? externalForce[2] : 0;
    const headScratch = this.scratchHead;
    const tailScratch = this.scratchTail;
    const axisScratch = this.scratchAxis;
    const colOriginScratch = this.scratchColOrigin;
    const colTailScratch = this.scratchColTail;

    for (let cIdx = 0; cIdx < this.chains.length; cIdx += 1) {
      const chain = this.chains[cIdx];
      if (!chain) continue;
      const joints = chain.joints;
      const colliders = chain.colliders;

      for (let idx = 0; idx < joints.length; idx += 1) {
        const state = joints[idx];
        if (!state) continue;

        let hx: number;
        let hy: number;
        let hz: number;
        if (idx === 0) {
          const wp = readWorldPos(state.node);
          hx = wp[0];
          hy = wp[1];
          hz = wp[2];
        } else {
          const prevJoint = joints[idx - 1];
          if (prevJoint) {
            hx = prevJoint.currentTail[0];
            hy = prevJoint.currentTail[1];
            hz = prevJoint.currentTail[2];
          } else {
            const wp = readWorldPos(state.node);
            hx = wp[0];
            hy = wp[1];
            hz = wp[2];
          }
        }

        // Compute normalized world rest axis into scalar registers (zero heap allocations).
        let ax: number;
        let ay: number;
        let az: number;
        if (hooks?.readRestAxisWorld) {
          const rawAxis = hooks.readRestAxisWorld(state.node, state.localBoneAxis);
          ax = rawAxis[0];
          ay = rawAxis[1];
          az = rawAxis[2];
        } else if (hooks?.readParentWorldRotation) {
          const q = hooks.readParentWorldRotation(state.node);
          const qLen = Math.hypot(q[0], q[1], q[2], q[3]);
          const qx = qLen > 1e-8 ? q[0] / qLen : 0;
          const qy = qLen > 1e-8 ? q[1] / qLen : 0;
          const qz = qLen > 1e-8 ? q[2] / qLen : 0;
          const qw = qLen > 1e-8 ? q[3] / qLen : 1;
          const vx = state.localBoneAxis[0];
          const vy = state.localBoneAxis[1];
          const vz = state.localBoneAxis[2];
          const tx = 2 * (qy * vz - qz * vy);
          const ty = 2 * (qz * vx - qx * vz);
          const tz = 2 * (qx * vy - qy * vx);
          ax = vx + qw * tx + (qy * tz - qz * ty);
          ay = vy + qw * ty + (qz * tx - qx * tz);
          az = vz + qw * tz + (qx * ty - qy * tx);
        } else {
          ax = state.boneAxis[0];
          ay = state.boneAxis[1];
          az = state.boneAxis[2];
        }
        const aLen = Math.hypot(ax, ay, az);
        if (aLen < 1e-8) {
          axisScratch[0] = 0;
          axisScratch[1] = -1;
          axisScratch[2] = 0;
        } else {
          axisScratch[0] = ax / aLen;
          axisScratch[1] = ay / aLen;
          axisScratch[2] = az / aLen;
        }

        const curX = state.currentTail[0];
        const curY = state.currentTail[1];
        const curZ = state.currentTail[2];
        const prevX = state.prevTail[0];
        const prevY = state.prevTail[1];
        const prevZ = state.prevTail[2];
        const keepInertia = 1 - state.joint.dragForce;
        const boneLen = state.boneLength;
        const stiffDt = state.joint.stiffness * clampedDt;
        const gravDt = state.joint.gravityPower * clampedDt;

        const restX = hx + axisScratch[0] * boneLen;
        const restY = hy + axisScratch[1] * boneLen;
        const restZ = hz + axisScratch[2] * boneLen;

        let nx =
          curX +
          (curX - prevX) * keepInertia +
          (restX - curX) * stiffDt +
          state.joint.gravityDir[0] * gravDt +
          extX * clampedDt;
        let ny =
          curY +
          (curY - prevY) * keepInertia +
          (restY - curY) * stiffDt +
          state.joint.gravityDir[1] * gravDt +
          extY * clampedDt;
        let nz =
          curZ +
          (curZ - prevZ) * keepInertia +
          (restZ - curZ) * stiffDt +
          state.joint.gravityDir[2] * gravDt +
          extZ * clampedDt;

        // Constrain segment to constant rest bone length.
        let dx = nx - hx;
        let dy = ny - hy;
        let dz = nz - hz;
        let dLen = Math.hypot(dx, dy, dz);
        if (dLen < 1e-8) {
          nx = hx;
          ny = hy - boneLen;
          nz = hz;
        } else {
          const inv = boneLen / dLen;
          nx = hx + dx * inv;
          ny = hy + dy * inv;
          nz = hz + dz * inv;
        }

        // Resolve sphere & capsule colliders in-place (zero allocations).
        for (let k = 0; k < colliders.length; k += 1) {
          const col = colliders[k];
          if (!col) continue;
          if (hooks?.transformColliderPoint) {
            const pt = hooks.transformColliderPoint(col.node, col.offset);
            colOriginScratch[0] = pt[0];
            colOriginScratch[1] = pt[1];
            colOriginScratch[2] = pt[2];
          } else {
            const wp = readWorldPos(col.node);
            colOriginScratch[0] = wp[0] + col.offset[0];
            colOriginScratch[1] = wp[1] + col.offset[1];
            colOriginScratch[2] = wp[2] + col.offset[2];
          }

          const minDist = col.radius + state.joint.hitRadius;
          let cx = colOriginScratch[0];
          let cy = colOriginScratch[1];
          let cz = colOriginScratch[2];

          if (col.shape === "capsule" && col.tail) {
            if (hooks?.transformColliderPoint) {
              const pt = hooks.transformColliderPoint(col.node, col.tail);
              colTailScratch[0] = pt[0];
              colTailScratch[1] = pt[1];
              colTailScratch[2] = pt[2];
            } else {
              const wp = readWorldPos(col.node);
              colTailScratch[0] = wp[0] + col.tail[0];
              colTailScratch[1] = wp[1] + col.tail[1];
              colTailScratch[2] = wp[2] + col.tail[2];
            }
            const abx = colTailScratch[0] - cx;
            const aby = colTailScratch[1] - cy;
            const abz = colTailScratch[2] - cz;
            const abLenSq = Math.max(1e-8, abx * abx + aby * aby + abz * abz);
            const proj = ((nx - cx) * abx + (ny - cy) * aby + (nz - cz) * abz) / abLenSq;
            const t = proj < 0 ? 0 : proj > 1 ? 1 : proj;
            cx += abx * t;
            cy += aby * t;
            cz += abz * t;
          }

          const cdx = nx - cx;
          const cdy = ny - cy;
          const cdz = nz - cz;
          const cdLen = Math.hypot(cdx, cdy, cdz);
          if (cdLen < minDist) {
            if (cdLen < 1e-8) {
              nx = cx;
              ny = cy - minDist;
              nz = cz;
            } else {
              const push = minDist / cdLen;
              nx = cx + cdx * push;
              ny = cy + cdy * push;
              nz = cz + cdz * push;
            }
            dx = nx - hx;
            dy = ny - hy;
            dz = nz - hz;
            dLen = Math.hypot(dx, dy, dz);
            if (dLen < 1e-8) {
              nx = hx;
              ny = hy - boneLen;
              nz = hz;
            } else {
              const inv = boneLen / dLen;
              nx = hx + dx * inv;
              ny = hy + dy * inv;
              nz = hz + dz * inv;
            }
          }
        }

        // Swap in-place without allocating new tuples!
        state.prevTail[0] = curX;
        state.prevTail[1] = curY;
        state.prevTail[2] = curZ;
        state.currentTail[0] = nx;
        state.currentTail[1] = ny;
        state.currentTail[2] = nz;

        if (applyJointAim) {
          headScratch[0] = hx;
          headScratch[1] = hy;
          headScratch[2] = hz;
          tailScratch[0] = nx;
          tailScratch[1] = ny;
          tailScratch[2] = nz;
          applyJointAim(state.node, headScratch, tailScratch);
        }
      }
    }
  }
}

// --- Zero-GC Flat-Float32Array Verlet Hair & Cloth Secondary-Motion Solver (`EM-6`) ---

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

/**
 * Struct-of-Arrays (SoA) flat-`Float32Array` Verlet secondary-motion solver for hair strands
 * and cloth ribbons (`EM-6`). Pre-allocates all TypedArrays once in the constructor and executes
 * `step()` using strictly stack-local primitive floats — ZERO heap object or array allocations
 * per frame even at 120 Hz.
 */
export class ZeroGcVerletSolver {
  readonly particleCount: number;
  readonly constraintCount: number;

  readonly posX: Float32Array;
  readonly posY: Float32Array;
  readonly posZ: Float32Array;
  readonly prevX: Float32Array;
  readonly prevY: Float32Array;
  readonly prevZ: Float32Array;
  readonly restX: Float32Array;
  readonly restY: Float32Array;
  readonly restZ: Float32Array;
  readonly invMass: Float32Array;
  readonly drag: Float32Array;
  readonly stiffness: Float32Array;
  readonly radius: Float32Array;

  private readonly conA: Int32Array;
  private readonly conB: Int32Array;
  private readonly conLen: Float32Array;
  private readonly conStiff: Float32Array;

  private readonly maxColliders: number;
  private colliderCount = 0;
  private readonly colX: Float32Array;
  private readonly colY: Float32Array;
  private readonly colZ: Float32Array;
  private readonly colR: Float32Array;

  private gravityX: number;
  private gravityY: number;
  private gravityZ: number;
  private readonly constraintIterations: number;
  private readonly maxSubstepSec: number;
  private readonly maxSubsteps: number;
  private stepCount = 0;

  constructor(
    particles: readonly ZeroGcVerletParticleInit[],
    constraints: readonly ZeroGcVerletConstraintInit[] = [],
    config: ZeroGcVerletConfig = {},
    maxColliders = 32,
  ) {
    const n = Math.min(2048, Math.max(0, particles.length));
    this.particleCount = n;
    this.posX = new Float32Array(n);
    this.posY = new Float32Array(n);
    this.posZ = new Float32Array(n);
    this.prevX = new Float32Array(n);
    this.prevY = new Float32Array(n);
    this.prevZ = new Float32Array(n);
    this.restX = new Float32Array(n);
    this.restY = new Float32Array(n);
    this.restZ = new Float32Array(n);
    this.invMass = new Float32Array(n);
    this.drag = new Float32Array(n);
    this.stiffness = new Float32Array(n);
    this.radius = new Float32Array(n);

    for (let i = 0; i < n; i += 1) {
      const p = particles[i];
      const x = p && Number.isFinite(p.x) ? p.x : 0;
      const y = p && Number.isFinite(p.y) ? p.y : 0;
      const z = p && Number.isFinite(p.z) ? p.z : 0;
      this.posX[i] = x;
      this.posY[i] = y;
      this.posZ[i] = z;
      this.prevX[i] = x;
      this.prevY[i] = y;
      this.prevZ[i] = z;
      this.restX[i] = x;
      this.restY[i] = y;
      this.restZ[i] = z;
      this.invMass[i] = p?.pinned ? 0 : 1;
      this.drag[i] = Math.max(0, Math.min(0.99, p?.drag ?? 0.08));
      this.stiffness[i] = Math.max(0, Math.min(12, p?.stiffness ?? 1.2));
      this.radius[i] = Math.max(0, Math.min(2, p?.radius ?? 0.02));
    }

    const validConstraints: ZeroGcVerletConstraintInit[] = [];
    for (const c of constraints) {
      if (
        Number.isInteger(c.a) &&
        Number.isInteger(c.b) &&
        c.a >= 0 &&
        c.a < n &&
        c.b >= 0 &&
        c.b < n &&
        c.a !== c.b
      ) {
        validConstraints.push(c);
      }
    }
    const m = Math.min(4096, validConstraints.length);
    this.constraintCount = m;
    this.conA = new Int32Array(m);
    this.conB = new Int32Array(m);
    this.conLen = new Float32Array(m);
    this.conStiff = new Float32Array(m);

    for (let i = 0; i < m; i += 1) {
      const c = validConstraints[i];
      if (!c) continue;
      this.conA[i] = c.a;
      this.conB[i] = c.b;
      const dx = (this.posX[c.b] ?? 0) - (this.posX[c.a] ?? 0);
      const dy = (this.posY[c.b] ?? 0) - (this.posY[c.a] ?? 0);
      const dz = (this.posZ[c.b] ?? 0) - (this.posZ[c.a] ?? 0);
      const autoLen = Math.max(1e-4, Math.hypot(dx, dy, dz));
      this.conLen[i] =
        typeof c.restLength === "number" && Number.isFinite(c.restLength) && c.restLength > 0
          ? c.restLength
          : autoLen;
      this.conStiff[i] = Math.max(0.05, Math.min(1, c.stiffness ?? 1));
    }

    this.maxColliders = Math.max(1, Math.min(128, Math.trunc(maxColliders)));
    this.colX = new Float32Array(this.maxColliders);
    this.colY = new Float32Array(this.maxColliders);
    this.colZ = new Float32Array(this.maxColliders);
    this.colR = new Float32Array(this.maxColliders);

    const g = config.gravity ?? [0, -9.81, 0];
    this.gravityX = Number.isFinite(g[0]) ? g[0] : 0;
    this.gravityY = Number.isFinite(g[1]) ? g[1] : -9.81;
    this.gravityZ = Number.isFinite(g[2]) ? g[2] : 0;
    this.constraintIterations = Math.max(1, Math.min(8, Math.trunc(config.constraintIterations ?? 3)));
    this.maxSubstepSec = Math.max(1 / 240, Math.min(1 / 30, config.maxSubstepSec ?? 1 / 120));
    this.maxSubsteps = Math.max(1, Math.min(8, Math.trunc(config.maxSubsteps ?? 4)));
  }

  get totalSteps(): number {
    return this.stepCount;
  }

  /** Updates a pinned anchor particle's position in-place with zero allocations. */
  setPinnedAnchor(index: number, x: number, y: number, z: number): void {
    if (index < 0 || index >= this.particleCount) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.posX[index] = x;
    this.posY[index] = y;
    this.posZ[index] = z;
    this.prevX[index] = x;
    this.prevY[index] = y;
    this.prevZ[index] = z;
    this.restX[index] = x;
    this.restY[index] = y;
    this.restZ[index] = z;
  }

  /** Updates a particle's world rest target in-place without allocation. */
  setRestTarget(index: number, x: number, y: number, z: number): void {
    if (index < 0 || index >= this.particleCount) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.restX[index] = x;
    this.restY[index] = y;
    this.restZ[index] = z;
  }

  /** Writes sphere collider slot in-place (zero allocation). */
  setSphereCollider(slot: number, x: number, y: number, z: number, radius: number): void {
    if (slot < 0 || slot >= this.maxColliders) return;
    this.colX[slot] = Number.isFinite(x) ? x : 0;
    this.colY[slot] = Number.isFinite(y) ? y : 0;
    this.colZ[slot] = Number.isFinite(z) ? z : 0;
    this.colR[slot] = Number.isFinite(radius) && radius > 0 ? radius : 0;
    if (slot + 1 > this.colliderCount) {
      this.colliderCount = slot + 1;
    }
  }

  clearColliders(): void {
    this.colliderCount = 0;
  }

  /**
   * Advances all hair/cloth particles by `dtSec` with strictly ZERO heap allocations.
   */
  step(dtSec: number, windX = 0, windY = 0, windZ = 0): void {
    if (this.particleCount === 0) return;
    const clampedDt =
      Number.isFinite(dtSec) && dtSec > 0 ? Math.min(0.05, dtSec) : this.maxSubstepSec;
    const substeps = Math.max(
      1,
      Math.min(this.maxSubsteps, Math.ceil(clampedDt / this.maxSubstepSec)),
    );
    const h = clampedDt / substeps;
    const h2 = h * h;
    const wx = Number.isFinite(windX) ? windX : 0;
    const wy = Number.isFinite(windY) ? windY : 0;
    const wz = Number.isFinite(windZ) ? windZ : 0;
    const gx = this.gravityX + wx;
    const gy = this.gravityY + wy;
    const gz = this.gravityZ + wz;

    const n = this.particleCount;
    const m = this.constraintCount;
    const posX = this.posX;
    const posY = this.posY;
    const posZ = this.posZ;
    const prevX = this.prevX;
    const prevY = this.prevY;
    const prevZ = this.prevZ;
    const restX = this.restX;
    const restY = this.restY;
    const restZ = this.restZ;
    const invMass = this.invMass;
    const drag = this.drag;
    const stiffness = this.stiffness;
    const radius = this.radius;
    const conA = this.conA;
    const conB = this.conB;
    const conLen = this.conLen;
    const conStiff = this.conStiff;
    const colCount = this.colliderCount;
    const colX = this.colX;
    const colY = this.colY;
    const colZ = this.colZ;
    const colR = this.colR;

    const dampingScale = h * 60;
    for (let s = 0; s < substeps; s += 1) {
      // 1. Frame-rate-independent Verlet integration + Hookean rest-pose spring pull
      for (let i = 0; i < n; i += 1) {
        if ((invMass[i] ?? 0) === 0) continue;
        const cx = posX[i] ?? 0;
        const cy = posY[i] ?? 0;
        const cz = posZ[i] ?? 0;
        const damp = Math.max(0.5, 1 - (drag[i] ?? 0.08) * dampingScale);
        const st = Math.min(0.35, (stiffness[i] ?? 1.2) * 12 * h2);
        const nx = cx + (cx - (prevX[i] ?? cx)) * damp + ((restX[i] ?? cx) - cx) * st + gx * h2;
        const ny = cy + (cy - (prevY[i] ?? cy)) * damp + ((restY[i] ?? cy) - cy) * st + gy * h2;
        const nz = cz + (cz - (prevZ[i] ?? cz)) * damp + ((restZ[i] ?? cz) - cz) * st + gz * h2;
        prevX[i] = cx;
        prevY[i] = cy;
        prevZ[i] = cz;
        posX[i] = nx;
        posY[i] = ny;
        posZ[i] = nz;
      }

      // 2. Distance & cloth-bend constraint relaxation
      for (let iter = 0; iter < this.constraintIterations; iter += 1) {
        for (let c = 0; c < m; c += 1) {
          const ia = conA[c] ?? 0;
          const ib = conB[c] ?? 0;
          const wa = invMass[ia] ?? 0;
          const wb = invMass[ib] ?? 0;
          const wSum = wa + wb;
          if (wSum <= 0) continue;
          const ax = posX[ia] ?? 0;
          const ay = posY[ia] ?? 0;
          const az = posZ[ia] ?? 0;
          const bx = posX[ib] ?? 0;
          const by = posY[ib] ?? 0;
          const bz = posZ[ib] ?? 0;
          const dx = bx - ax;
          const dy = by - ay;
          const dz = bz - az;
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-7) continue;
          const diff = ((dist - (conLen[c] ?? dist)) / dist) * (conStiff[c] ?? 1);
          const corrA = (wa / wSum) * diff;
          const corrB = (wb / wSum) * diff;
          if (wa > 0) {
            posX[ia] = ax + dx * corrA;
            posY[ia] = ay + dy * corrA;
            posZ[ia] = az + dz * corrA;
          }
          if (wb > 0) {
            posX[ib] = bx - dx * corrB;
            posY[ib] = by - dy * corrB;
            posZ[ib] = bz - dz * corrB;
          }
        }

        // 3. Sphere collider push-out
        for (let k = 0; k < colCount; k += 1) {
          const cr = colR[k] ?? 0;
          if (cr <= 0) continue;
          const ox = colX[k] ?? 0;
          const oy = colY[k] ?? 0;
          const oz = colZ[k] ?? 0;
          for (let i = 0; i < n; i += 1) {
            if ((invMass[i] ?? 0) === 0) continue;
            const minDist = cr + (radius[i] ?? 0);
            const dx = (posX[i] ?? 0) - ox;
            const dy = (posY[i] ?? 0) - oy;
            const dz = (posZ[i] ?? 0) - oz;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq < minDist * minDist) {
              const dist = Math.sqrt(distSq);
              if (dist < 1e-7) {
                posY[i] = oy + minDist;
              } else {
                const scale = minDist / dist;
                posX[i] = ox + dx * scale;
                posY[i] = oy + dy * scale;
                posZ[i] = oz + dz * scale;
              }
            }
          }
        }
      }
    }
    this.stepCount += 1;
  }

  /** Helper factory for a single hair strand or cloth ribbon anchored at `(rootX, rootY, rootZ)`. */
  static createStrand(options: {
    root: Vec3Tuple;
    segmentCount: number;
    segmentLength: number;
    direction?: Vec3Tuple;
    drag?: number;
    stiffness?: number;
    bendStiffness?: number;
    radius?: number;
    config?: ZeroGcVerletConfig;
  }): ZeroGcVerletSolver {
    const segs = Math.max(1, Math.min(64, Math.trunc(options.segmentCount)));
    const segLen = Math.max(0.01, options.segmentLength);
    const dir = norm3(options.direction ?? [0, -1, 0]);
    const particles: ZeroGcVerletParticleInit[] = [];
    const constraints: ZeroGcVerletConstraintInit[] = [];
    for (let i = 0; i <= segs; i += 1) {
      particles.push({
        x: options.root[0] + dir[0] * segLen * i,
        y: options.root[1] + dir[1] * segLen * i,
        z: options.root[2] + dir[2] * segLen * i,
        pinned: i === 0,
        drag: options.drag ?? 0.08,
        stiffness: options.stiffness ?? 1.2,
        radius: options.radius ?? 0.02,
      });
      if (i > 0) {
        constraints.push({ a: i - 1, b: i, restLength: segLen, stiffness: 1 });
      }
      if (i > 1 && (options.bendStiffness ?? 0.35) > 0) {
        constraints.push({
          a: i - 2,
          b: i,
          restLength: segLen * 2,
          stiffness: options.bendStiffness ?? 0.35,
        });
      }
    }
    return new ZeroGcVerletSolver(particles, constraints, options.config);
  }
}
