import { Bone } from "@babylonjs/core/Bones/bone";
import { Skeleton } from "@babylonjs/core/Bones/skeleton";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { MorphTarget } from "@babylonjs/core/Morph/morphTarget";
import { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";
import type { Scene } from "@babylonjs/core/scene";
import { LayeredSpriteRigManifestSchema, type LayeredSpriteRigManifest } from "../../shared/avatar2d.ts";
import {
  inspectEmbeddedImage,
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
  type GltfAccessor,
  type GltfBufferView,
  type GltfImage,
  type GltfMaterial,
  type GltfMesh,
  type GltfMeshPrimitive,
  type GltfNode,
  type GltfSkin,
  type GltfTexture,
} from "../../shared/vrm.ts";
import { shareOneMorphShader } from "./stage/morphShader.ts";

/**
 * Pure TypeScript & `@babylonjs/core` Fallback Loader for plain `.glb` & `.gltf` meshes,
 * plus drag-and-drop avatar format classification (`.vrm` / `.pmx` / `.pmd` / `.glb` / `.gltf` / 2D `rig.json`).
 *
 * Strictly offline & hardened:
 * - Rejects remote (`http:`, `https:`, `file:`) and relative external URIs in `.gltf` JSON.
 * - Accepts embedded `data:application/octet-stream;base64,...` buffers and `data:image/png|jpeg|webp;base64,...` textures.
 * - Heuristically binds common Mixamo/Blender/glTF humanoid bone names and `extras.targetNames` morphs when present,
 *   while degrading cleanly to a poseable root transform for unrigged fallback meshes.
 */

const GLTF_MAGIC = 0x46546c67; // "glTF"
const GLTF_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"
const MAX_MORPH_TARGETS_PER_PRIM = 128;

export type AvatarAssetFormat = "vrm" | "glb" | "gltf" | "pmx" | "pmd" | "sprite2d" | "unknown";

export interface ParsedFallbackGltfDocument {
  readonly format: "glb" | "gltf";
  readonly name: string;
  readonly generator: string;
  readonly hasVrmExtension: boolean;
  readonly nodes: GltfNode[];
  readonly meshes: (GltfMesh & { targetNames?: string[] })[];
  readonly materials: GltfMaterial[];
  readonly textures: GltfTexture[];
  readonly images: (GltfImage & { decodedData?: { bytes: Uint8Array; mimeType: string } })[];
  readonly skins: GltfSkin[];
  readonly accessors: GltfAccessor[];
  readonly bufferViews: GltfBufferView[];
  readonly buffers: Uint8Array[];
  readonly scenes: { nodes?: number[] }[];
  readonly defaultScene: number;
  /** Heuristically mapped canonical humanoid bone name -> glTF node index. */
  readonly humanoidBones: Record<string, number>;
  /** Discovered morph target names across all meshes (lowercase normalized -> raw indices per node). */
  readonly morphNameSet: ReadonlySet<string>;
}

export interface LoadedGlbFallbackRig {
  readonly doc: ParsedFallbackGltfDocument;
  readonly root: TransformNode;
  readonly meshes: Mesh[];
  readonly materials: readonly StandardMaterial[];
  readonly humanNodes: ReadonlyMap<string, TransformNode>;
  readonly morphNames: ReadonlySet<string>;
  readonly hasHumanoidRig: boolean;
  setMorphWeight(name: string, weight: number): void;
  setBoneLocalRotation(boneName: string, rotation: Quaternion): void;
  setRootSwayRotation(rotation: Quaternion): void;
  resetAllBones(): void;
  applyShaderPreset(preset: {
    specularScale?: number;
    rimLight?: number;
    outlineThickness?: number;
  }): void;
  dispose(): void;
}

const TYPE_COMPONENTS: Record<GltfAccessor["type"], number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
};

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asNonNegInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : undefined;
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function finiteClamp01(v: unknown, fallback: number): number {
  return Math.max(0, Math.min(1, finiteOr(v, fallback)));
}

function asVec3(val: unknown, fallback: readonly [number, number, number]): [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return [fallback[0], fallback[1], fallback[2]];
  return [
    finiteOr(val[0], fallback[0]),
    finiteOr(val[1], fallback[1]),
    finiteOr(val[2], fallback[2]),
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
    finiteOr(val[0], fallback[0]),
    finiteOr(val[1], fallback[1]),
    finiteOr(val[2], fallback[2]),
    finiteOr(val[3], fallback[3]),
  ];
}

function decodeBase64Strict(b64: string, maxDecodedBytes: number): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  const estimatedBytes = Math.ceil((clean.length * 3) / 4);
  if (estimatedBytes > maxDecodedBytes) {
    throw new RangeError(`Embedded glTF base64 data exceeds ${maxDecodedBytes} byte safety limit.`);
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(clean, "base64");
    if (buf.byteLength > maxDecodedBytes) {
      throw new RangeError(`Embedded glTF base64 data exceeds ${maxDecodedBytes} byte safety limit.`);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(clean);
  if (binary.length > maxDecodedBytes) {
    throw new RangeError(`Embedded glTF base64 data exceeds ${maxDecodedBytes} byte safety limit.`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function parseEmbeddedDataUri(
  uri: string,
  allowedMimes: readonly string[],
  maxBytes: number,
): { mimeType: string; bytes: Uint8Array } {
  const trimmed = uri.trim();
  if (!/^data:/i.test(trimmed)) {
    throw new Error(
      "External glTF buffer/image URIs are blocked for offline security. Use self-contained .glb or embedded base64 .gltf.",
    );
  }
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match || !match[1] || !match[2]) {
    throw new Error("Unsupported or malformed glTF data URI; expected base64-encoded payload.");
  }
  const mimeType = match[1].trim().toLowerCase();
  if (!allowedMimes.includes(mimeType)) {
    throw new Error(`Disallowed embedded glTF data URI MIME type "${mimeType}".`);
  }
  return { mimeType, bytes: decodeBase64Strict(match[2], maxBytes) };
}

/** Fast inspection determining if binary GLB bytes contain a `VRMC_vrm` (1.0) or `VRM` (0.x) extension. */
export function hasVrmExtension(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 20 || bytes.byteLength > MAX_GLB_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLTF_MAGIC || view.getUint32(4, true) !== GLTF_VERSION) {
    return false;
  }
  const declaredLen = view.getUint32(8, true);
  if (declaredLen < 20 || declaredLen > bytes.byteLength) return false;
  let offset = 12;
  while (offset + 8 <= declaredLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (chunkLen > declaredLen - offset) return false;
    if (chunkType === CHUNK_JSON) {
      if (chunkLen > MAX_JSON_CHUNK_BYTES) return false;
      try {
        const json = asRecord(JSON.parse(new TextDecoder("utf-8").decode(bytes.subarray(offset, offset + chunkLen))));
        const ext = asRecord(json?.["extensions"]);
        return Boolean(asRecord(ext?.["VRMC_vrm"]) || asRecord(ext?.["VRM"]));
      } catch {
        return false;
      }
    }
    offset += chunkLen;
  }
  return false;
}

/**
 * Classifies a dragged/dropped avatar asset by filename and optional magic bytes:
 * supports `.vrm`, plain `.glb`, embedded `.gltf`, `.pmx`, `.pmd`, and open 2D layered-sprite `rig.json`.
 */
export function detectAvatarAssetFormat(filename: string, bytes?: Uint8Array): AvatarAssetFormat {
  const clean = filename.split("?")[0]?.trim().toLowerCase() ?? "";
  if (clean.endsWith(".pmx")) return "pmx";
  if (clean.endsWith(".pmd")) return "pmd";
  if (clean.endsWith(".vrm")) return "vrm";
  if (clean.endsWith(".gltf")) return "gltf";
  if (clean.endsWith(".glb")) {
    if (bytes && hasVrmExtension(bytes)) return "vrm";
    return "glb";
  }
  if (clean.endsWith(".json")) {
    if (!bytes) return "sprite2d";
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as unknown;
      if (LayeredSpriteRigManifestSchema.safeParse(parsed).success) return "sprite2d";
      const rec = asRecord(parsed);
      if (rec && asRecord(rec["asset"])?.["version"] === "2.0") return "gltf";
    } catch {
      return "unknown";
    }
    return "unknown";
  }

  if (bytes && bytes.byteLength >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) === GLTF_MAGIC) {
      return hasVrmExtension(bytes) ? "vrm" : "glb";
    }
    const sig = new TextDecoder("latin1").decode(bytes.subarray(0, 4));
    if (sig === "PMX ") return "pmx";
    if (sig.startsWith("Pmd")) return "pmd";
  }
  return "unknown";
}

/** Parses and validates an open 2D layered-sprite rig manifest JSON buffer safely. */
export function parseDropped2DSpriteManifest(bytesOrJson: Uint8Array | string): LayeredSpriteRigManifest {
  const text = typeof bytesOrJson === "string" ? bytesOrJson : new TextDecoder("utf-8").decode(bytesOrJson);
  if (text.length > 2 * 1024 * 1024) {
    throw new RangeError("2D sprite rig manifest exceeds 2 MB limit.");
  }
  return LayeredSpriteRigManifestSchema.parse(JSON.parse(text));
}

const HEURISTIC_BONE_PATTERNS: readonly [canonical: string, pattern: RegExp][] = [
  ["hips", /(?:^|[:_.\-\s])(hips|pelvis|root_hips|腰|センター)(?:$|[:_.\-\s])/i],
  ["spine", /(?:^|[:_.\-\s])(spine|spine0?1|下半身)(?:$|[:_.\-\s])/i],
  ["chest", /(?:^|[:_.\-\s])(chest|upperchest|spine0?2|torso|上半身)(?:$|[:_.\-\s])/i],
  ["neck", /(?:^|[:_.\-\s])(neck|neck0?1|首)(?:$|[:_.\-\s])/i],
  ["head", /(?:^|[:_.\-\s])(head|head0?1|頭)(?:$|[:_.\-\s])/i],
  ["leftEye", /(?:^|[:_.\-\s])(lefteye|eye_?l|l_?eye|left_?eye|左目)(?:$|[:_.\-\s])/i],
  ["rightEye", /(?:^|[:_.\-\s])(righteye|eye_?r|r_?eye|right_?eye|右目)(?:$|[:_.\-\s])/i],
  ["leftShoulder", /(?:^|[:_.\-\s])(leftshoulder|shoulder_?l|clavicle_?l|左肩)(?:$|[:_.\-\s])/i],
  ["rightShoulder", /(?:^|[:_.\-\s])(rightshoulder|shoulder_?r|clavicle_?r|右肩)(?:$|[:_.\-\s])/i],
  ["leftUpperArm", /(?:^|[:_.\-\s])(leftupperarm|leftarm|upperarm_?l|arm_?l|左腕)(?:$|[:_.\-\s])/i],
  ["rightUpperArm", /(?:^|[:_.\-\s])(rightupperarm|rightarm|upperarm_?r|arm_?r|右腕)(?:$|[:_.\-\s])/i],
  ["leftLowerArm", /(?:^|[:_.\-\s])(leftlowerarm|leftforearm|forearm_?l|左ひじ)(?:$|[:_.\-\s])/i],
  ["rightLowerArm", /(?:^|[:_.\-\s])(rightlowerarm|rightforearm|forearm_?r|右ひじ)(?:$|[:_.\-\s])/i],
];

function inferHumanoidBones(nodes: readonly GltfNode[]): Record<string, number> {
  const found: Record<string, number> = {};
  for (let i = 0; i < nodes.length; i += 1) {
    const rawName = nodes[i]?.name?.trim();
    if (!rawName) continue;
    // Strip common rig prefixes like `mixamorig:` or `Armature|`.
    const clean = rawName.replace(/^mixamorig\d*[:_]?/i, "").replace(/^.*\|/, "");
    for (const [canonical, re] of HEURISTIC_BONE_PATTERNS) {
      if (!(canonical in found) && (re.test(clean) || re.test(rawName))) {
        found[canonical] = i;
      }
    }
  }
  return found;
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

function parseGltfJsonObject(
  json: Record<string, unknown>,
  format: "glb" | "gltf",
  binChunk: Uint8Array | null,
  fallbackName: string,
): ParsedFallbackGltfDocument {
  const asset = asRecord(json["asset"]);
  const version = typeof asset?.["version"] === "string" ? asset["version"] : "";
  if (version && !version.startsWith("2.")) {
    throw new Error(`Unsupported glTF asset version "${version}"; expected 2.x.`);
  }
  const generator = typeof asset?.["generator"] === "string" ? asset["generator"].slice(0, 120) : "";

  const buffers: Uint8Array[] = [];
  const rawBuffers = Array.isArray(json["buffers"]) ? json["buffers"] : [];
  if (format === "glb" && binChunk !== null) {
    buffers.push(binChunk);
    for (let i = 1; i < Math.min(rawBuffers.length, 16); i += 1) {
      const bRec = asRecord(rawBuffers[i]);
      const uri = typeof bRec?.["uri"] === "string" ? bRec["uri"] : "";
      if (uri) {
        buffers.push(
          parseEmbeddedDataUri(uri, ["application/octet-stream", "application/gltf-buffer"], MAX_GLB_BYTES)
            .bytes,
        );
      } else {
        buffers.push(new Uint8Array(0));
      }
    }
  } else {
    for (const item of rawBuffers.slice(0, 16)) {
      const bRec = asRecord(item);
      const uri = typeof bRec?.["uri"] === "string" ? bRec["uri"] : "";
      if (!uri) {
        buffers.push(binChunk ?? new Uint8Array(0));
      } else {
        buffers.push(
          parseEmbeddedDataUri(uri, ["application/octet-stream", "application/gltf-buffer"], MAX_GLB_BYTES)
            .bytes,
        );
      }
    }
  }

  const rawNodes = Array.isArray(json["nodes"]) ? json["nodes"] : [];
  const nodes: GltfNode[] = rawNodes.slice(0, MAX_NODES).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const children = Array.isArray(rec["children"])
      ? rec["children"].filter((c): c is number => typeof c === "number" && Number.isInteger(c) && c >= 0)
      : undefined;
    const mesh = asNonNegInt(rec["mesh"]);
    const skin = asNonNegInt(rec["skin"]);
    const translation = Array.isArray(rec["translation"]) ? asVec3(rec["translation"], [0, 0, 0]) : undefined;
    const rotation = Array.isArray(rec["rotation"]) ? asVec4(rec["rotation"], [0, 0, 0, 1]) : undefined;
    const scale = Array.isArray(rec["scale"]) ? asVec3(rec["scale"], [1, 1, 1]) : undefined;
    return {
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(mesh !== undefined ? { mesh } : {}),
      ...(skin !== undefined ? { skin } : {}),
      ...(children ? { children } : {}),
      ...(translation ? { translation } : {}),
      ...(rotation ? { rotation } : {}),
      ...(scale ? { scale } : {}),
    };
  });

  const morphNameSet = new Set<string>();
  const rawMeshes = Array.isArray(json["meshes"]) ? json["meshes"] : [];
  const meshes: (GltfMesh & { targetNames?: string[] })[] = [];
  let totalPrims = 0;
  for (const item of rawMeshes.slice(0, MAX_MESHES)) {
    const rec = asRecord(item);
    if (!rec) {
      meshes.push({ primitives: [] });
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
        ? rawTargets.slice(0, MAX_MORPH_TARGETS_PER_PRIM).map((t) => sanitizeAttrMap(t))
        : undefined;
      primitives.push({
        attributes: sanitizeAttrMap(pRec["attributes"]),
        ...(indices !== undefined ? { indices } : {}),
        ...(material !== undefined ? { material } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(targets ? { targets } : {}),
      });
    }
    const extras = asRecord(rec["extras"]);
    const targetNames = Array.isArray(extras?.["targetNames"])
      ? extras["targetNames"]
          .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
          .slice(0, MAX_MORPH_TARGETS_PER_PRIM)
      : undefined;
    if (targetNames) {
      for (const n of targetNames) morphNameSet.add(n);
    }
    meshes.push({
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      primitives,
      ...(targetNames ? { targetNames } : {}),
    });
  }

  const rawAccessors = Array.isArray(json["accessors"]) ? json["accessors"] : [];
  const accessors: GltfAccessor[] = rawAccessors.slice(0, MAX_ACCESSORS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return { componentType: 0, count: 0, type: "SCALAR" };
    const bufferView = asNonNegInt(rec["bufferView"]);
    const byteOffset = asNonNegInt(rec["byteOffset"]);
    const componentType = asNonNegInt(rec["componentType"]) ?? 0;
    const count = asNonNegInt(rec["count"]) ?? 0;
    const rawType = typeof rec["type"] === "string" ? rec["type"] : "SCALAR";
    const type: GltfAccessor["type"] = Object.hasOwn(TYPE_COMPONENTS, rawType)
      ? (rawType as GltfAccessor["type"])
      : "SCALAR";
    return {
      ...(bufferView !== undefined ? { bufferView } : {}),
      ...(byteOffset !== undefined ? { byteOffset } : {}),
      componentType,
      count,
      type,
    };
  });

  const rawBufferViews = Array.isArray(json["bufferViews"]) ? json["bufferViews"] : [];
  const bufferViews: GltfBufferView[] = rawBufferViews.slice(0, MAX_BUFFER_VIEWS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return { buffer: 0, byteLength: 0 };
    const buffer = asNonNegInt(rec["buffer"]) ?? 0;
    const byteOffset = asNonNegInt(rec["byteOffset"]);
    const byteLength = asNonNegInt(rec["byteLength"]) ?? 0;
    const byteStride = asNonNegInt(rec["byteStride"]);
    return {
      buffer,
      ...(byteOffset !== undefined ? { byteOffset } : {}),
      byteLength,
      ...(byteStride !== undefined ? { byteStride } : {}),
    };
  });

  const rawMaterials = Array.isArray(json["materials"]) ? json["materials"] : [];
  const materials: GltfMaterial[] = rawMaterials.slice(0, MAX_MATERIALS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const pbr = asRecord(rec["pbrMetallicRoughness"]);
    const baseColorTex = asRecord(pbr?.["baseColorTexture"]);
    const texIndex = asNonNegInt(baseColorTex?.["index"]);
    const alphaRaw = rec["alphaMode"];
    const alphaMode =
      alphaRaw === "OPAQUE" || alphaRaw === "MASK" || alphaRaw === "BLEND" ? alphaRaw : undefined;
    return {
      ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
      ...(pbr
        ? {
            pbrMetallicRoughness: {
              ...(Array.isArray(pbr["baseColorFactor"])
                ? { baseColorFactor: asVec4(pbr["baseColorFactor"], [1, 1, 1, 1]) }
                : {}),
              ...(texIndex !== undefined ? { baseColorTexture: { index: texIndex } } : {}),
            },
          }
        : {}),
      ...(alphaMode ? { alphaMode } : {}),
      ...(rec["doubleSided"] === true ? { doubleSided: true } : {}),
    };
  });

  const rawTextures = Array.isArray(json["textures"]) ? json["textures"] : [];
  const textures: GltfTexture[] = rawTextures.slice(0, MAX_MATERIALS).map((item) => {
    const rec = asRecord(item);
    if (!rec) return {};
    const source = asNonNegInt(rec["source"]);
    const sampler = asNonNegInt(rec["sampler"]);
    return {
      ...(source !== undefined ? { source } : {}),
      ...(sampler !== undefined ? { sampler } : {}),
    };
  });

  const rawImages = Array.isArray(json["images"]) ? json["images"] : [];
  const images: (GltfImage & { decodedData?: { bytes: Uint8Array; mimeType: string } })[] = rawImages
    .slice(0, MAX_IMAGES)
    .map((item) => {
      const rec = asRecord(item);
      if (!rec) return {};
      const bufferView = asNonNegInt(rec["bufferView"]);
      const uri = typeof rec["uri"] === "string" ? rec["uri"] : undefined;
      let decodedData: { bytes: Uint8Array; mimeType: string } | undefined;
      if (uri) {
        decodedData = parseEmbeddedDataUri(
          uri,
          ["image/png", "image/jpeg", "image/webp"],
          MAX_IMAGE_BYTES,
        );
      }
      return {
        ...(typeof rec["name"] === "string" ? { name: rec["name"].slice(0, 120) } : {}),
        ...(typeof rec["mimeType"] === "string" ? { mimeType: rec["mimeType"] } : {}),
        ...(bufferView !== undefined ? { bufferView } : {}),
        ...(decodedData ? { decodedData } : {}),
      };
    });

  const rawSkins = Array.isArray(json["skins"]) ? json["skins"] : [];
  const skins: GltfSkin[] = rawSkins.slice(0, MAX_SKINS).map((item) => {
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

  const ext = asRecord(json["extensions"]);
  const hasVrm = Boolean(asRecord(ext?.["VRMC_vrm"]) || asRecord(ext?.["VRM"]));
  const firstSceneName = typeof asRecord(rawScenes[defaultScene])?.["name"] === "string"
    ? String(asRecord(rawScenes[defaultScene])?.["name"]).slice(0, 80)
    : "";

  return {
    format,
    name: firstSceneName || meshes[0]?.name || fallbackName,
    generator,
    hasVrmExtension: hasVrm,
    nodes,
    meshes,
    materials,
    textures,
    images,
    skins,
    accessors,
    bufferViews,
    buffers,
    scenes,
    defaultScene,
    humanoidBones: inferHumanoidBones(nodes),
    morphNameSet,
  };
}

/** Parses a plain glTF 2.0 binary `.glb` buffer (without requiring VRM extensions). */
export function parseFallbackGlb(bytes: Uint8Array, name = "glb-avatar"): ParsedFallbackGltfDocument {
  if (bytes.byteLength > MAX_GLB_BYTES) {
    throw new RangeError(`GLB file exceeds maximum allowed size (${MAX_GLB_BYTES} bytes).`);
  }
  if (bytes.byteLength < 20) {
    throw new RangeError("GLB file is truncated (smaller than 20-byte header).");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLTF_MAGIC) {
    throw new Error("Invalid GLB file: missing glTF magic header.");
  }
  const version = view.getUint32(4, true);
  if (version !== GLTF_VERSION) {
    throw new Error(`Unsupported GLB version ${version}; expected 2.`);
  }
  const declaredLen = view.getUint32(8, true);
  if (declaredLen < 20 || declaredLen > bytes.byteLength) {
    throw new RangeError("Invalid GLB container: declared length is out of bounds.");
  }

  let offset = 12;
  let jsonRecord: Record<string, unknown> | null = null;
  let binChunk: Uint8Array = new Uint8Array(0);
  const decoder = new TextDecoder("utf-8");

  while (offset + 8 <= declaredLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (chunkLen > declaredLen - offset) {
      throw new RangeError("Corrupted GLB chunk: length exceeds container bounds.");
    }
    const slice = bytes.subarray(offset, offset + chunkLen);
    if (chunkType === CHUNK_JSON && jsonRecord === null) {
      if (chunkLen > MAX_JSON_CHUNK_BYTES) {
        throw new RangeError(`GLB JSON chunk exceeds ${MAX_JSON_CHUNK_BYTES} bytes.`);
      }
      const parsed = asRecord(JSON.parse(decoder.decode(slice)));
      if (!parsed) throw new Error("GLB JSON chunk must be a JSON object.");
      jsonRecord = parsed;
    } else if (chunkType === CHUNK_BIN && binChunk.byteLength === 0) {
      binChunk = slice;
    }
    offset += chunkLen;
  }

  if (!jsonRecord) throw new Error("Invalid GLB file: missing JSON chunk.");
  return parseGltfJsonObject(jsonRecord, "glb", binChunk, name);
}

/** Parses a self-contained JSON `.gltf` file (embedded base64 buffers/images only). */
export function parseFallbackGltfJson(
  textOrBytes: string | Uint8Array,
  name = "gltf-avatar",
): ParsedFallbackGltfDocument {
  const rawText = typeof textOrBytes === "string"
    ? textOrBytes
    : new TextDecoder("utf-8").decode(textOrBytes);
  if (rawText.length > MAX_JSON_CHUNK_BYTES) {
    throw new RangeError(`glTF JSON file exceeds ${MAX_JSON_CHUNK_BYTES} byte limit.`);
  }
  const parsed = asRecord(JSON.parse(rawText));
  if (!parsed) throw new Error("Invalid .gltf file: root must be a JSON object.");
  return parseGltfJsonObject(parsed, "gltf", null, name);
}

function validateFallbackAccessor(
  doc: ParsedFallbackGltfDocument,
  accessorIndex: number,
  compBytes: number,
  numComps: number,
): { accessor: GltfAccessor; buffer: Uint8Array; baseOffset: number; stride: number } {
  if (!Number.isInteger(accessorIndex) || accessorIndex < 0 || accessorIndex >= doc.accessors.length) {
    throw new RangeError(`glTF accessor index ${accessorIndex} out of bounds.`);
  }
  const accessor = doc.accessors[accessorIndex];
  if (!accessor || accessor.bufferView === undefined) {
    throw new RangeError(`Missing glTF accessor ${accessorIndex} or bufferView.`);
  }
  const bv = doc.bufferViews[accessor.bufferView];
  if (!bv) throw new RangeError(`Missing glTF bufferView ${accessor.bufferView}.`);
  const buffer = doc.buffers[bv.buffer];
  if (!buffer) throw new RangeError(`Missing glTF buffer ${bv.buffer}.`);

  const count = accessor.count;
  if (!Number.isInteger(count) || count < 0 || count > MAX_ACCESSOR_COUNT) {
    throw new RangeError(`glTF accessor ${accessorIndex} count (${count}) exceeds safety cap.`);
  }
  const bvOffset = bv.byteOffset ?? 0;
  const bvLen = bv.byteLength;
  const accOffset = accessor.byteOffset ?? 0;
  if (bvOffset < 0 || bvLen < 0 || accOffset < 0 || bvOffset + bvLen > buffer.byteLength) {
    throw new RangeError(`glTF bufferView ${accessor.bufferView} exceeds buffer bounds.`);
  }
  const minStride = numComps * compBytes;
  const stride = bv.byteStride ?? minStride;
  if (!Number.isInteger(stride) || stride < minStride) {
    throw new RangeError(`glTF bufferView ${accessor.bufferView} has invalid stride (${stride}).`);
  }
  const baseOffset = bvOffset + accOffset;
  if (count > 0) {
    const requiredEnd = baseOffset + (count - 1) * stride + minStride;
    if (requiredEnd > bvOffset + bvLen || requiredEnd > buffer.byteLength) {
      throw new RangeError(`glTF accessor ${accessorIndex} exceeds bufferView/buffer bounds.`);
    }
  }
  return { accessor, buffer, baseOffset, stride };
}

export function readFallbackAccessorFloat32(
  doc: ParsedFallbackGltfDocument,
  accessorIndex: number,
): Float32Array {
  const rawAcc = doc.accessors[accessorIndex];
  if (!rawAcc) throw new RangeError(`Missing glTF accessor ${accessorIndex}.`);
  const compBytes =
    rawAcc.componentType === 5126
      ? 4
      : rawAcc.componentType === 5123 || rawAcc.componentType === 5122
        ? 2
        : rawAcc.componentType === 5121 || rawAcc.componentType === 5120
          ? 1
          : null;
  if (compBytes === null) {
    throw new RangeError(`Unsupported glTF float componentType ${rawAcc.componentType}.`);
  }
  const numComps = TYPE_COMPONENTS[rawAcc.type];
  const { accessor, buffer, baseOffset, stride } = validateFallbackAccessor(
    doc,
    accessorIndex,
    compBytes,
    numComps,
  );
  const out = new Float32Array(accessor.count * numComps);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (let i = 0; i < accessor.count; i += 1) {
    const rowStart = baseOffset + i * stride;
    for (let c = 0; c < numComps; c += 1) {
      const bytePos = rowStart + c * compBytes;
      let val: number;
      if (accessor.componentType === 5126) val = view.getFloat32(bytePos, true);
      else if (accessor.componentType === 5123) val = view.getUint16(bytePos, true);
      else if (accessor.componentType === 5121) val = view.getUint8(bytePos);
      else if (accessor.componentType === 5122) val = view.getInt16(bytePos, true);
      else val = view.getInt8(bytePos);
      out[i * numComps + c] = Number.isFinite(val) ? val : 0;
    }
  }
  return out;
}

export function readFallbackAccessorIndices(
  doc: ParsedFallbackGltfDocument,
  accessorIndex: number,
): Uint32Array {
  const rawAcc = doc.accessors[accessorIndex];
  if (!rawAcc) throw new RangeError(`Missing glTF index accessor ${accessorIndex}.`);
  const compBytes =
    rawAcc.componentType === 5125 ? 4 : rawAcc.componentType === 5123 ? 2 : rawAcc.componentType === 5121 ? 1 : null;
  if (compBytes === null) {
    throw new RangeError(`Unsupported glTF index componentType ${rawAcc.componentType}.`);
  }
  const { accessor, buffer, baseOffset, stride } = validateFallbackAccessor(
    doc,
    accessorIndex,
    compBytes,
    1,
  );
  const out = new Uint32Array(accessor.count);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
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

function extractFallbackImageBytes(
  doc: ParsedFallbackGltfDocument,
  imageIndex: number,
): { bytes: Uint8Array; mimeType: string } | null {
  const img = doc.images[imageIndex];
  if (!img) return null;
  if (img.decodedData) {
    return inspectEmbeddedImage(img.decodedData.bytes, img.decodedData.mimeType).ok
      ? img.decodedData
      : null;
  }
  if (img.bufferView === undefined) return null;
  const bv = doc.bufferViews[img.bufferView];
  if (!bv) return null;
  const buf = doc.buffers[bv.buffer];
  if (!buf) return null;
  const start = bv.byteOffset ?? 0;
  const len = bv.byteLength;
  if (start < 0 || len <= 0 || len > MAX_IMAGE_BYTES || start + len > buf.byteLength) return null;
  const mimeType = (img.mimeType || "image/png").trim().toLowerCase();
  const slice = buf.subarray(start, start + len);
  return inspectEmbeddedImage(slice, mimeType).ok ? { bytes: slice, mimeType } : null;
}

function wouldCreateCycle(parentOf: ReadonlyMap<number, number>, parentIdx: number, childIdx: number): boolean {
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

function buildFallbackRigFromDocument(
  scene: Scene,
  doc: ParsedFallbackGltfDocument,
  name: string,
): LoadedGlbFallbackRig {
  const root = new TransformNode(`${name}:glb-root`, scene);
  // Standard glTF models face +Z; rotate 180 deg around Y and mirror Z for RH -> LH Babylon scene.
  root.scaling = new Vector3(1, 1, -1);
  const restRootRot = Quaternion.RotationYawPitchRoll(Math.PI, 0, 0);
  root.rotationQuaternion = restRootRot.clone();

  const objectUrls: string[] = [];
  const textures: Texture[] = [];
  const materials: StandardMaterial[] = [];
  const skeletons: Skeleton[] = [];
  const morphManagers: MorphTargetManager[] = [];
  const meshes: Mesh[] = [];
  const nodeTransforms: TransformNode[] = [];

  const dispose = (): void => {
    for (const mesh of meshes) mesh.dispose();
    for (const manager of morphManagers) manager.dispose();
    for (const skel of skeletons) skel.dispose();
    for (const mat of materials) mat.dispose();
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
    const getTextureForImage = (imageIndex: number): Texture | null => {
      const img = extractFallbackImageBytes(doc, imageIndex);
      if (!img) return null;
      if (typeof URL === "undefined" || typeof Blob === "undefined") return null;
      try {
        const copy = new Uint8Array(img.bytes.byteLength);
        copy.set(img.bytes);
        const objUrl = URL.createObjectURL(new Blob([copy], { type: img.mimeType }));
        objectUrls.push(objUrl);
        const tex = new Texture(objUrl, scene, false, false);
        textures.push(tex);
        return tex;
      } catch {
        return null;
      }
    };

    for (let i = 0; i < doc.materials.length; i += 1) {
      const gm = doc.materials[i];
      const mat = new StandardMaterial(`${name}:glb-mat:${gm?.name ?? i}`, scene);
      const factor = gm?.pbrMetallicRoughness?.baseColorFactor;
      if (factor && factor.length >= 3) {
        mat.diffuseColor = new Color3(
          finiteClamp01(factor[0], 1),
          finiteClamp01(factor[1], 1),
          finiteClamp01(factor[2], 1),
        );
        const alpha = finiteClamp01(factor[3], 1);
        if (alpha < 0.99 && gm?.alphaMode === "BLEND") mat.alpha = alpha;
      }
      mat.ambientColor = new Color3(0.35, 0.35, 0.35);
      mat.specularColor = new Color3(0.15, 0.15, 0.15);
      mat.specularPower = 24;
      if (gm?.doubleSided) mat.backFaceCulling = false;
      const texIndex = gm?.pbrMetallicRoughness?.baseColorTexture?.index;
      if (typeof texIndex === "number") {
        const srcIdx = doc.textures[texIndex]?.source;
        if (typeof srcIdx === "number") {
          const tex = getTextureForImage(srcIdx);
          if (tex) {
            mat.diffuseTexture = tex;
            if (gm?.alphaMode === "MASK" || gm?.alphaMode === "BLEND") {
              tex.hasAlpha = true;
              mat.useAlphaFromDiffuseTexture = true;
            }
          }
        }
      }
      materials.push(mat);
    }
    const baseAmbients = materials.map((m) => m.ambientColor.clone());

    for (let idx = 0; idx < doc.nodes.length; idx += 1) {
      const node = doc.nodes[idx];
      const tn = new TransformNode(node?.name ?? `glb-node-${idx}`, scene);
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
      for (const childIdx of doc.nodes[p]?.children ?? []) {
        if (!Number.isInteger(childIdx) || childIdx < 0 || childIdx >= nodeTransforms.length) continue;
        if (parentOf.has(childIdx) || wouldCreateCycle(parentOf, p, childIdx)) continue;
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

    const restLocalRotations = new Map<number, Quaternion>();
    for (let i = 0; i < nodeTransforms.length; i += 1) {
      const q = nodeTransforms[i]?.rotationQuaternion;
      restLocalRotations.set(i, q ? q.clone() : Quaternion.Identity());
    }

    const skinMap = new Map<number, Skeleton>();
    for (let sIdx = 0; sIdx < doc.skins.length; sIdx += 1) {
      const skin = doc.skins[sIdx];
      if (!skin) continue;
      const skel = new Skeleton(`${name}:glb-skel:${skin.name ?? sIdx}`, `glb-skel-${sIdx}`, scene);
      let ibmData: Float32Array | null = null;
      if (typeof skin.inverseBindMatrices === "number") {
        try {
          ibmData = readFallbackAccessorFloat32(doc, skin.inverseBindMatrices);
        } catch {
          ibmData = null;
        }
      }
      const jointSet = new Set(skin.joints.filter((j) => Number.isInteger(j) && j >= 0 && j < doc.nodes.length));
      const jointBones = new Map<number, Bone>();
      const jointParentMap = new Map<number, number>();
      for (const jNode of jointSet) {
        for (const c of doc.nodes[jNode]?.children ?? []) {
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
      skinMap.set(sIdx, skel);
    }

    const morphTargetsByName = new Map<string, MorphTarget[]>();
    const morphNames = new Set<string>();

    for (let nodeIdx = 0; nodeIdx < doc.nodes.length; nodeIdx += 1) {
      const gNode = doc.nodes[nodeIdx];
      const gMeshIdx = gNode?.mesh;
      if (!gNode || typeof gMeshIdx !== "number") continue;
      const gMesh = doc.meshes[gMeshIdx];
      const parentTn = nodeTransforms[nodeIdx];
      if (!gMesh || !parentTn) continue;

      for (let pIdx = 0; pIdx < gMesh.primitives.length; pIdx += 1) {
        const prim = gMesh.primitives[pIdx];
        if (!prim) continue;
        const posIdx = prim.attributes["POSITION"];
        if (typeof posIdx !== "number") continue;
        let positions: Float32Array;
        try {
          positions = readFallbackAccessorFloat32(doc, posIdx);
        } catch {
          continue;
        }
        if (positions.length < 9 || positions.length % 3 !== 0) continue;
        const vertexCount = positions.length / 3;
        let indices: Uint32Array;
        try {
          indices =
            typeof prim.indices === "number"
              ? readFallbackAccessorIndices(doc, prim.indices)
              : Uint32Array.from({ length: vertexCount }, (_, k) => k);
        } catch {
          continue;
        }
        if (indices.length === 0) continue;
        let badIdx = false;
        for (let k = 0; k < indices.length; k += 1) {
          if ((indices[k] ?? 0) >= vertexCount) {
            badIdx = true;
            break;
          }
        }
        if (badIdx) continue;

        try {
          const vertexData = new VertexData();
          vertexData.positions = positions;
          vertexData.indices = indices;

          const normIdx = prim.attributes["NORMAL"];
          let loadedNormals = false;
          if (typeof normIdx === "number") {
            try {
              const norms = readFallbackAccessorFloat32(doc, normIdx);
              if (norms.length === positions.length) {
                vertexData.normals = norms;
                loadedNormals = true;
              }
            } catch {
              loadedNormals = false;
            }
          }
          if (!loadedNormals) {
            const computed: number[] = [];
            VertexData.ComputeNormals(positions, Array.from(indices), computed);
            vertexData.normals = computed;
          }

          const uvIdx = prim.attributes["TEXCOORD_0"];
          if (typeof uvIdx === "number") {
            try {
              const uvs = readFallbackAccessorFloat32(doc, uvIdx);
              if (uvs.length === vertexCount * 2) vertexData.uvs = uvs;
            } catch {
              // Ignore broken UVs cleanly.
            }
          }

          const jointsIdx = prim.attributes["JOINTS_0"];
          const weightsIdx = prim.attributes["WEIGHTS_0"];
          if (typeof jointsIdx === "number" && typeof weightsIdx === "number") {
            try {
              const joints = readFallbackAccessorFloat32(doc, jointsIdx);
              const weights = readFallbackAccessorFloat32(doc, weightsIdx);
              if (joints.length === vertexCount * 4 && weights.length === vertexCount * 4) {
                vertexData.matricesIndices = Array.from(joints);
                vertexData.matricesWeights = Array.from(weights);
              }
            } catch {
              // Ignore broken skin weights cleanly.
            }
          }

          const mesh = new Mesh(`${gMesh.name ?? "glb-mesh"}-${nodeIdx}-${pIdx}`, scene);
          vertexData.applyToMesh(mesh, false);
          mesh.parent = parentTn;
          if (typeof prim.material === "number" && materials[prim.material]) {
            mesh.material = materials[prim.material] ?? null;
          }
          if (typeof gNode.skin === "number") {
            const skel = skinMap.get(gNode.skin);
            if (skel) mesh.skeleton = skel;
          }

          if (prim.targets && prim.targets.length > 0) {
            const manager = new MorphTargetManager(scene);
            // All shapes are stored once at the end, instead of all so far again with each one.
            manager.areUpdatesFrozen = true;
            mesh.morphTargetManager = manager;
            morphManagers.push(manager);
            const targetList = prim.targets.slice(0, MAX_MORPH_TARGETS_PER_PRIM);
            for (let tIdx = 0; tIdx < targetList.length; tIdx += 1) {
              const targetMap = targetList[tIdx];
              const targetName = gMesh.targetNames?.[tIdx] ?? `morph-${tIdx}`;
              const target = new MorphTarget(`${targetName}-${nodeIdx}-${pIdx}`, 0, scene, manager);
              const deltaPosIdx = targetMap?.["POSITION"];
              if (typeof deltaPosIdx === "number") {
                try {
                  const deltas = readFallbackAccessorFloat32(doc, deltaPosIdx);
                  const absPos = new Float32Array(positions.length);
                  for (let k = 0; k < positions.length; k += 1) {
                    const sum = (positions[k] ?? 0) + (deltas[k] ?? 0);
                    absPos[k] = Number.isFinite(sum) ? sum : (positions[k] ?? 0);
                  }
                  target.setPositions(absPos);
                } catch {
                  // Ignore broken morph deltas cleanly.
                }
              }
              manager.addTarget(target);
              morphNames.add(targetName);
              const list = morphTargetsByName.get(targetName) ?? [];
              list.push(target);
              morphTargetsByName.set(targetName, list);
            }
            shareOneMorphShader(manager, scene.getEngine().getCaps().maxVertexUniformVectors);
            manager.areUpdatesFrozen = false;
          }

          meshes.push(mesh);
        } catch {
          // Skip malformed primitive cleanly.
        }
      }
    }

    const humanNodes = new Map<string, TransformNode>();
    const humanNodeIndex = new Map<string, number>();
    for (const [boneName, nodeIdx] of Object.entries(doc.humanoidBones)) {
      const tn = nodeTransforms[nodeIdx];
      if (tn) {
        humanNodes.set(boneName, tn);
        humanNodeIndex.set(boneName, nodeIdx);
      }
    }

    const setMorphWeight = (morphName: string, weight: number): void => {
      if (!Number.isFinite(weight)) return;
      const targets = morphTargetsByName.get(morphName);
      if (!targets) return;
      const clamped = Math.max(0, Math.min(1, weight));
      for (const t of targets) t.influence = clamped;
    };

    const setBoneLocalRotation = (boneName: string, deltaRotation: Quaternion): void => {
      const nodeIdx = humanNodeIndex.get(boneName);
      const tn = humanNodes.get(boneName);
      if (nodeIdx === undefined || !tn) return;
      const rest = restLocalRotations.get(nodeIdx) ?? Quaternion.Identity();
      tn.rotationQuaternion = rest.multiply(deltaRotation);
    };

    const setRootSwayRotation = (deltaRotation: Quaternion): void => {
      root.rotationQuaternion = restRootRot.multiply(deltaRotation);
    };

    const resetAllBones = (): void => {
      root.rotationQuaternion = restRootRot.clone();
      for (const [boneName, tn] of humanNodes) {
        const nodeIdx = humanNodeIndex.get(boneName);
        if (nodeIdx === undefined) continue;
        tn.rotationQuaternion = (restLocalRotations.get(nodeIdx) ?? Quaternion.Identity()).clone();
      }
    };

    const applyShaderPreset = (preset: {
      specularScale?: number;
      rimLight?: number;
      outlineThickness?: number;
    }): void => {
      if (typeof preset.specularScale === "number" && Number.isFinite(preset.specularScale)) {
        for (const mat of materials) mat.specularPower = Math.max(1, 24 * preset.specularScale);
      }
      if (typeof preset.rimLight === "number" && Number.isFinite(preset.rimLight)) {
        const scale = Math.max(0.4, Math.min(1.8, preset.rimLight));
        for (let i = 0; i < materials.length; i += 1) {
          const mat = materials[i];
          const base = baseAmbients[i];
          if (!mat || !base) continue;
          mat.ambientColor = new Color3(
            Math.min(1, base.r * scale),
            Math.min(1, base.g * scale),
            Math.min(1, base.b * scale),
          );
        }
      }
      if (typeof preset.outlineThickness === "number" && Number.isFinite(preset.outlineThickness)) {
        const thickness = Math.max(0, Math.min(2.5, preset.outlineThickness));
        for (const mesh of meshes) {
          mesh.renderOutline = thickness > 0.05;
          mesh.outlineWidth = 0.008 * thickness;
          mesh.outlineColor = new Color3(0.11, 0.12, 0.23);
        }
      }
    };

    return {
      doc,
      root,
      meshes,
      materials,
      humanNodes,
      morphNames,
      hasHumanoidRig: humanNodes.size > 0,
      setMorphWeight,
      setBoneLocalRotation,
      setRootSwayRotation,
      resetAllBones,
      applyShaderPreset,
      dispose,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

/** Loads a plain binary `.glb` mesh into Babylon.js as a fallback avatar rig. */
export async function loadGlbFallbackIntoScene(
  scene: Scene,
  bytes: Uint8Array,
  name = "glb-avatar",
): Promise<LoadedGlbFallbackRig> {
  const doc = parseFallbackGlb(bytes, name);
  return buildFallbackRigFromDocument(scene, doc, name);
}

/** Loads a self-contained JSON `.gltf` mesh (embedded data URIs) into Babylon.js. */
export async function loadGltfJsonIntoScene(
  scene: Scene,
  textOrBytes: string | Uint8Array,
  name = "gltf-avatar",
): Promise<LoadedGlbFallbackRig> {
  const doc = parseFallbackGltfJson(textOrBytes, name);
  return buildFallbackRigFromDocument(scene, doc, name);
}
