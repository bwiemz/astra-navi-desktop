import {
  MAX_ACCESSOR_COUNT,
  MAX_IMAGE_BYTES,
  MAX_TEXTURE_DIM,
  TYPE_COMPONENTS,
} from "./gltfSanitizers.ts";
import type { GltfAccessor, ParsedVrmDocument } from "./types.ts";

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
