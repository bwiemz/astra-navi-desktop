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
  VrmMeta,
  VrmMtoonExtension,
} from "./types.ts";

export const GLTF_MAGIC = 0x46546c67; // "glTF" little-endian
export const GLTF_VERSION = 2;
export const CHUNK_JSON = 0x4e4f534a; // "JSON"
export const CHUNK_BIN = 0x004e4942; // "BIN\0"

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

export const TYPE_COMPONENTS: Record<GltfAccessor["type"], number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
};

export const VRM0_EXPRESSION_MAP: Record<string, string> = {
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

export const VRM0_BONE_MAP: Record<string, string> = {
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

export function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

export function asNumber(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

export function asNonNegInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : undefined;
}

export function asVec3(val: unknown, fallback: readonly [number, number, number]): [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [
    asNumber(val[0], fallback[0]),
    asNumber(val[1], fallback[1]),
    asNumber(val[2], fallback[2]),
  ];
}

export function asVec4(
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

export function vec3ObjToTuple(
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

export function extractGlbChunks(bytes: Uint8Array): { json: Record<string, unknown>; bin: Uint8Array } {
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

export function parseVrm1Meta(vrmc: Record<string, unknown>, nodes: GltfNode[]): VrmMeta {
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

export function parseVrm0Meta(vrm0: Record<string, unknown>): VrmMeta {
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

export function sanitizeNodes(raw: unknown): GltfNode[] {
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

export function sanitizeMeshes(raw: unknown): GltfMesh[] {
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

export function sanitizeAccessors(raw: unknown): GltfAccessor[] {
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

export function sanitizeBufferViews(raw: unknown): GltfBufferView[] {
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

export function sanitizeImages(raw: unknown): GltfImage[] {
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

export function sanitizeTextures(raw: unknown): GltfTexture[] {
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

export function clampFinite(val: unknown, min: number, max: number): number | undefined {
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

export function sanitizeMaterials(raw: unknown): GltfMaterial[] {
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

export function sanitizeSkins(raw: unknown): GltfSkin[] {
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
