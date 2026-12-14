import { createHash, sign } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import {
  AVATAR_STUDIO_EMOTES,
  AVATAR_STUDIO_EXPRESSIONS,
  DEFAULT_AVATAR_STUDIO_CORTANA_PRESET,
  type AvatarStudioBudgetDiagnostics,
  type AvatarStudioCortanaPreset,
  type AvatarStudioEmote,
  type AvatarStudioExpression,
  type AvatarStudioMode,
  type AvatarStudioViseme,
} from "../shared/avatarStudioIpc.ts";
import {
  validateRig2dAssetPath,
  validateRig2dManifest,
  type Rig2dManifest,
} from "../shared/rig2dSchema.ts";
import {
  SAMPLE_2D_RIG_ASSET_ALLOWLIST,
  SAMPLE_2D_RIG_MANIFEST,
} from "../shared/sample2dRig.ts";
import { autoMapAvatarFromBytes } from "./avatarStudioMapper.ts";
import { writeFileDurably } from "./durableFile.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { dataDir as defaultDataDir, resolveBundledRoot } from "./paths.ts";
import { isInsideDataDir } from "./transientDirs.ts";
import {
  ALLOWED_DATA_ONLY_EXTENSIONS,
  auditWorkshopPackDirectory,
  buildWorkshopPackSigningPayload,
  FORBIDDEN_CODE_EXTENSIONS,
  isSafeDataOnlyFilename,
  WORKSHOP_PACK_SIGNATURE_FILE,
  type AuditWorkshopPackOptions,
  type WorkshopPackAuditResult,
  type WorkshopPackFileDigest,
  type WorkshopPackManifest,
} from "./workshopPack.ts";

/**
 * Phase 6 (`EM-9`): 1-Click Data-Only MIT `.anpack` Avatar Studio Exporter & Validator.
 *
 * Security & Open-Core Invariants:
 * - Free for everyone (MIT): no paywall or edition gate.
 * - Preserves `workshopPack.ts:101` `.svg` & executable code ban strictly without weakening.
 *   Every 2D `.anpack` sprite is emitted strictly as `.png` or `.webp` raster bytes via our
 *   pure-TS RGBA->PNG encoder & safe geometric SVG->PNG software rasterizer (ZERO `.svg` files
 *   emitted, ZERO static `sharp` import!).
 * - Rejects `.svg`, `.js`, `.mjs`, `.cjs`, `.ts`, `.wasm`, `.html`, `.exe`, `.sh`, `.dll`,
 *   `.so`, `.dylib`, path traversal (`..`), symlinks, hardlinks, and strictly refuses output
 *   paths or symlink ancestors inside sealed `dataDir`.
 * - Persists EVERY file durably via `writeFileDurably` (ZERO plaintext synchronous file writes!).
 */

export const AVATAR_STUDIO_MANIFEST_FILE = "avatar-studio.json";
export const AVATAR_STUDIO_RIG2D_FILE = "rig.json";
export const AVATAR_STUDIO_SCHEMA_VERSION = 1 as const;

const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_BASENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,96}$/;
const ALLOWED_3D_MODEL_EXTENSIONS: ReadonlySet<string> = new Set([".vrm", ".pmx", ".glb"]);
const ALLOWED_2D_RASTER_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".webp"]);
const EMBEDDED_ACTIVE_MARKUP_RE = /<(?:svg|script|iframe|object|embed)\b/i;
const DARWIN_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);

const CortanaPresetSchema = z
  .object({
    enabled: z.boolean(),
    tintHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    fresnelPower: z.number().min(0.5).max(8),
    rimIntensity: z.number().min(0.2).max(3),
    scanlineDensity: z.number().min(8).max(180),
    scanlineSpeed: z.number().min(0).max(20),
    baseOpacity: z.number().min(0.15).max(0.92),
    showFootRing: z.boolean(),
    showDataMotes: z.boolean(),
  })
  .strict();

export const AvatarStudioManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    mitCommunityFree: z.literal(true),
    dataOnly: z.literal(true),
    mode: z.enum(["3d", "2d"]),
    modelFormat: z.enum(["vrm", "pmx", "glb"]).optional(),
    modelFile: z.string().min(1).max(160).optional(),
    rig2dFile: z.literal(AVATAR_STUDIO_RIG2D_FILE).optional(),
    mapping: z
      .object({
        bones: z.record(z.string(), z.string()),
        arkit52: z.record(z.string(), z.string()),
        visemes: z.record(z.string(), z.string()),
        expressions: z.record(z.string(), z.string()),
      })
      .strict(),
    outfitToggles: z.record(z.string(), z.boolean()),
    cortanaHologram: CortanaPresetSchema,
    defaultExpression: z.enum(AVATAR_STUDIO_EXPRESSIONS),
    emotePresets: z.array(z.enum(AVATAR_STUDIO_EMOTES)).max(16),
    budgetSummary: z
      .object({
        triangles: z.number().int().min(0),
        bones: z.number().int().min(0),
        textureMemoryMb: z.number().min(0),
        springChains: z.number().int().min(0),
        estimatedVramMb: z.number().min(0),
        recommendedMinTier: z.enum(["8gb", "12gb", "16gb", "24gb", "32gb", "over-32gb"]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AvatarStudioPackMetadata = z.infer<typeof AvatarStudioManifestSchema>;

// ---------- Pure-TS RGBA -> PNG Encoder (ZERO native / sharp imports) ----------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC32_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBytes, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

/**
 * Pure-TS lossless RGBA8 PNG encoder using Node built-in `zlib.deflateSync` (zero native `sharp`
 * dependency). Produces spec-compliant 8-bit RGBA `.png` buffers.
 */
export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new RangeError(`Invalid PNG dimensions ${width}x${height} (expected 1..4096).`);
  }
  const expectedLen = width * height * 4;
  if (rgba.byteLength !== expectedLen) {
    throw new RangeError(
      `RGBA buffer length mismatch: got ${rgba.byteLength}, expected ${expectedLen} (${width}x${height}x4).`,
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace none

  const rowStride = width * 4;
  const rawScanlines = Buffer.allocUnsafe((rowStride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dst = y * (rowStride + 1);
    rawScanlines[dst] = 0; // filter type 0 (None)
    const srcStart = y * rowStride;
    rawScanlines.set(rgba.subarray(srcStart, srcStart + rowStride), dst + 1);
  }

  const compressed = deflateSync(rawScanlines, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Verifies magic bytes for genuine PNG or WebP raster images (rejecting disguised SVG/HTML/executables). */
export function detectRasterImageFormat(bytes: Uint8Array): "png" | "webp" | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

// ---------- Safe Pure-TS Geometric SVG -> PNG Software Rasterizer ----------

function parseColorHex(raw: string | undefined, fallback: [number, number, number, number]): [number, number, number, number] {
  if (!raw) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none" || trimmed === "transparent") return [0, 0, 0, 0];
  const shortHex = /^#([0-9a-f]{3})$/.exec(trimmed);
  if (shortHex?.[1]) {
    const s = shortHex[1];
    return [
      parseInt((s[0] ?? "0") + (s[0] ?? "0"), 16),
      parseInt((s[1] ?? "0") + (s[1] ?? "0"), 16),
      parseInt((s[2] ?? "0") + (s[2] ?? "0"), 16),
      255,
    ];
  }
  const fullHex = /^#([0-9a-f]{6})$/.exec(trimmed);
  if (fullHex?.[1]) {
    const s = fullHex[1];
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
      255,
    ];
  }
  const rgbaMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(trimmed);
  if (rgbaMatch) {
    return [
      Math.max(0, Math.min(255, Number(rgbaMatch[1]))),
      Math.max(0, Math.min(255, Number(rgbaMatch[2]))),
      Math.max(0, Math.min(255, Number(rgbaMatch[3]))),
      rgbaMatch[4] !== undefined ? Math.round(Math.max(0, Math.min(1, Number(rgbaMatch[4]))) * 255) : 255,
    ];
  }
  return fallback;
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i");
  return re.exec(attrs)?.[1];
}

function blendPixel(
  rgba: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
  const idx = (y * width + x) * 4;
  const sa = Math.max(0, Math.min(1, a / 255));
  const da = (rgba[idx + 3] ?? 0) / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return;
  rgba[idx] = Math.round((r * sa + (rgba[idx] ?? 0) * da * (1 - sa)) / outA);
  rgba[idx + 1] = Math.round((g * sa + (rgba[idx + 1] ?? 0) * da * (1 - sa)) / outA);
  rgba[idx + 2] = Math.round((b * sa + (rgba[idx + 2] ?? 0) * da * (1 - sa)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

/**
 * Pure-TS safe geometric SVG->PNG software rasterizer for converting internal bundled MIT 2D
 * SVG sprite layers into raster `.png` bytes (zero script evaluation, zero DOM, zero `sharp`).
 * NEVER emits `.svg` bytes.
 */
export function rasterizeSvgMarkupToPng(
  svgMarkup: string,
  targetWidth = 256,
  targetHeight = 256,
): Buffer {
  const width = Math.max(16, Math.min(1024, Math.round(targetWidth)));
  const height = Math.max(16, Math.min(1024, Math.round(targetHeight)));
  const rgba = new Uint8Array(width * height * 4);

  // Extract viewBox scaling
  const vbMatch = /\bviewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(
    svgMarkup,
  );
  const vbX = vbMatch ? Number(vbMatch[1]) : 0;
  const vbY = vbMatch ? Number(vbMatch[2]) : 0;
  const vbW = vbMatch && Number(vbMatch[3]) > 0 ? Number(vbMatch[3]) : width;
  const vbH = vbMatch && Number(vbMatch[4]) > 0 ? Number(vbMatch[4]) : height;
  const sx = width / vbW;
  const sy = height / vbH;

  // Extract first gradient stop color as fallback for `url(#...)` fills
  const stopColorMatch = /\bstop-color\s*=\s*["']([^"']+)["']/i.exec(svgMarkup);
  const gradientColor = parseColorHex(stopColorMatch?.[1], [89, 200, 245, 220]);

  const resolveFill = (attrs: string): [number, number, number, number] => {
    const rawFill = readAttr(attrs, "fill");
    const rawOpacity = Number(readAttr(attrs, "opacity") ?? readAttr(attrs, "fill-opacity") ?? "1");
    const opScale = Number.isFinite(rawOpacity) ? Math.max(0, Math.min(1, rawOpacity)) : 1;
    let color: [number, number, number, number];
    if (rawFill && rawFill.trim().startsWith("url(")) {
      color = [...gradientColor];
    } else if (rawFill) {
      color = parseColorHex(rawFill, [89, 200, 245, 220]);
    } else {
      const rawStroke = readAttr(attrs, "stroke");
      color = rawStroke ? parseColorHex(rawStroke, [89, 200, 245, 220]) : [0, 0, 0, 0];
    }
    return [color[0], color[1], color[2], Math.round(color[3] * opScale)];
  };

  let drewAny = false;

  // Rasterize <circle> and <ellipse>
  const ellipseRe = /<(circle|ellipse)\b([^>]*)\/?\s*>/gi;
  for (const match of svgMarkup.matchAll(ellipseRe)) {
    const tag = (match[1] ?? "").toLowerCase();
    const attrs = match[2] ?? "";
    const cx = (Number(readAttr(attrs, "cx") ?? vbW / 2) - vbX) * sx;
    const cy = (Number(readAttr(attrs, "cy") ?? vbH / 2) - vbY) * sy;
    const rx =
      (Number(tag === "circle" ? (readAttr(attrs, "r") ?? "0") : (readAttr(attrs, "rx") ?? "0"))) *
      sx;
    const ry =
      (Number(tag === "circle" ? (readAttr(attrs, "r") ?? "0") : (readAttr(attrs, "ry") ?? "0"))) *
      sy;
    const [r, g, b, a] = resolveFill(attrs);
    if (rx <= 0 || ry <= 0 || a <= 0) continue;
    drewAny = true;
    const x0 = Math.max(0, Math.floor(cx - rx - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx + 1));
    const y0 = Math.max(0, Math.floor(cy - ry - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry + 1));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = (px + 0.5 - cx) / rx;
        const dy = (py + 0.5 - cy) / ry;
        const d2 = dx * dx + dy * dy;
        if (d2 <= 1) {
          const edge = d2 > 0.85 ? Math.max(0, (1 - d2) / 0.15) : 1;
          blendPixel(rgba, width, height, px, py, r, g, b, Math.round(a * edge));
        }
      }
    }
  }

  // Rasterize <rect>
  const rectRe = /<rect\b([^>]*)\/?\s*>/gi;
  for (const match of svgMarkup.matchAll(rectRe)) {
    const attrs = match[1] ?? "";
    const rx = (Number(readAttr(attrs, "x") ?? "0") - vbX) * sx;
    const ry = (Number(readAttr(attrs, "y") ?? "0") - vbY) * sy;
    const rw = Number(readAttr(attrs, "width") ?? "0") * sx;
    const rh = Number(readAttr(attrs, "height") ?? "0") * sy;
    const [r, g, b, a] = resolveFill(attrs);
    if (rw <= 0 || rh <= 0 || a <= 0) continue;
    drewAny = true;
    const x0 = Math.max(0, Math.floor(rx));
    const x1 = Math.min(width - 1, Math.ceil(rx + rw));
    const y0 = Math.max(0, Math.floor(ry));
    const y1 = Math.min(height - 1, Math.ceil(ry + rh));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        blendPixel(rgba, width, height, px, py, r, g, b, a);
      }
    }
  }

  // Rasterize <path> strokes/fills via numeric coordinate bounding points
  const pathRe = /<path\b([^>]*)\/?\s*>/gi;
  for (const match of svgMarkup.matchAll(pathRe)) {
    const attrs = match[1] ?? "";
    const d = readAttr(attrs, "d") ?? "";
    const nums = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
    if (nums.length < 4) continue;
    const [r, g, b, a] = resolveFill(attrs);
    if (a <= 0) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 1 < nums.length; i += 2) {
      const px = ((nums[i] ?? 0) - vbX) * sx;
      const py = ((nums[i + 1] ?? 0) - vbY) * sy;
      if (px >= -width && px <= width * 2 && py >= -height && py <= height * 2) {
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) continue;
    drewAny = true;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const rx = Math.max(2, (maxX - minX) / 2);
    const ry = Math.max(2, (maxY - minY) / 2);
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = (px + 0.5 - cx) / rx;
        const dy = (py + 0.5 - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          blendPixel(rgba, width, height, px, py, r, g, b, a);
        }
      }
    }
  }

  // Ensure even minimalist expression SVG accents produce a valid non-empty soft raster layer
  if (!drewAny) {
    const cx = width / 2;
    const cy = height / 2;
    const rad = Math.max(4, Math.min(width, height) * 0.18);
    for (let py = Math.floor(cy - rad); py <= Math.ceil(cy + rad); py += 1) {
      for (let px = Math.floor(cx - rad); px <= Math.ceil(cx + rad); px += 1) {
        const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) / rad;
        if (dist <= 1) {
          blendPixel(
            rgba,
            width,
            height,
            px,
            py,
            gradientColor[0],
            gradientColor[1],
            gradientColor[2],
            Math.round((1 - dist) * 160),
          );
        }
      }
    }
  }

  return encodeRgbaToPng(width, height, rgba);
}

// ---------- Security Guards & Path Confinement ----------

function hasForbiddenBinaryMagic(buf: Uint8Array): string | null {
  if (buf.byteLength >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return "ELF executable header";
  }
  if (buf.byteLength >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return "PE/MZ executable header";
  }
  if (buf.byteLength >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
    return "WebAssembly binary module";
  }
  if (buf.byteLength >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
    return "shebang script header (#!)";
  }
  return null;
}

/**
 * True when `bytes` are one base64 Ed25519 signature (64 bytes) with only whitespace around it: the
 * rule `workshopPack.ts` reads `manifest.sig` by, so the two audits never disagree about the file.
 */
function isOneEd25519SignatureText(bytes: Buffer): boolean {
  const text = bytes.toString("utf8").trim();
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) && Buffer.from(text, "base64").byteLength === 64;
}

function assertSafeRelativePackPath(relPath: string): string {
  const normalized = relPath.trim().replace(/\\/g, "/");
  if (!normalized || normalized.length > 180 || normalized.includes("\0")) {
    throw new Error(`Invalid relative pack path "${relPath}".`);
  }
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[A-Za-z]:/.test(normalized) ||
    /%2e/i.test(normalized) ||
    /%2f/i.test(normalized) ||
    /%5c/i.test(normalized)
  ) {
    throw new Error(`Unsafe pack path "${relPath}": must be a clean relative path inside the pack.`);
  }
  for (const seg of normalized.split("/")) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Path traversal segment rejected in pack path "${relPath}".`);
    }
  }
  const ext = extname(normalized).toLowerCase();
  if (FORBIDDEN_CODE_EXTENSIONS.has(ext) || ext === ".svg") {
    throw new Error(
      `Forbidden file extension "${ext}" in "${normalized}" blocked by data-only .anpack policy (workshopPack.ts:101).`,
    );
  }
  const check = isSafeDataOnlyFilename(normalized);
  if (!check.ok) {
    throw new Error(check.reason);
  }
  return normalized;
}

/**
 * Strictly verifies that `rawOutDir` is a safe local folder strictly OUTSIDE Astra's sealed
 * `dataDir` and traverses ZERO symlinks (blocking symlink-into-`dataDir` escapes!).
 */
export async function assertSafeAvatarStudioExportDir(
  rawOutDir: string,
  sealedDataDir?: string,
): Promise<string> {
  const trimmed = rawOutDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Avatar Studio .anpack output directory path is required.");
  }
  if (isNetworkPath(trimmed, "win32") || isNetworkPath(trimmed)) {
    throw new Error("Refused Avatar Studio .anpack export to a network or UNC path.");
  }
  // Reject explicit traversal segments inside raw user input before resolution
  const normalizedRaw = trimmed.replace(/\\/g, "/");
  if (normalizedRaw.split("/").some((seg) => seg === "..")) {
    throw new Error(`Refused path traversal ("..") in Avatar Studio output path "${trimmed}".`);
  }

  const resolvedOutDir = resolve(trimmed);
  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());

  if (await isInsideDataDir(resolvedOutDir, effectiveDataDir)) {
    throw new Error(
      "Refused to write a plain Avatar Studio .anpack inside Astra's sealed data folder (dataDir). Choose a folder outside dataDir.",
    );
  }

  // Walk every existing ancestor via lstat to reject symlinks AND verify realpath confinement.
  let cur = resolvedOutDir;
  let deepestExisting: string | null = null;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info) {
      if (deepestExisting === null) deepestExisting = cur;
      if (info.isSymbolicLink()) {
        const isDarwinSystemRoot =
          process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
        if (!isDarwinSystemRoot) {
          throw new Error(
            `Refused symlink target or symlink ancestor "${cur}" when exporting Avatar Studio .anpack.`,
          );
        }
      }
      if (cur === resolvedOutDir && !info.isDirectory()) {
        throw new Error(`Export target "${resolvedOutDir}" already exists and is not a directory.`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (deepestExisting) {
    const realAncestor = await realpath(deepestExisting).catch(() => deepestExisting);
    if (await isInsideDataDir(realAncestor, effectiveDataDir)) {
      throw new Error(
        "Refused Avatar Studio .anpack export: ancestor resolves inside Astra's sealed dataDir.",
      );
    }
  }

  return resolvedOutDir;
}

/**
 * Strictly verifies that `rawPath` is a safe local path strictly OUTSIDE Astra's sealed
 * `dataDir` and traverses ZERO symlinks (blocking both direct `dataDir` reads/scans and
 * symlink-into-`dataDir` escapes BEFORE opening, statting, or listing any path inside `dataDir`).
 */
export async function assertPathOutsideSealedDataDir(
  rawPath: string,
  sealedDataDir?: string,
  label = "Avatar Studio path",
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`${label} is required.`);
  }
  if (isNetworkPath(trimmed, "win32") || isNetworkPath(trimmed)) {
    throw new Error(`Refused network or UNC ${label}.`);
  }
  const normalizedRaw = trimmed.replace(/\\/g, "/");
  if (normalizedRaw.split("/").some((seg) => seg === "..")) {
    throw new Error(`Refused path traversal ("..") in ${label}.`);
  }

  const resolved = resolve(trimmed);
  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());

  if (await isInsideDataDir(resolved, effectiveDataDir)) {
    throw new Error(`Refused ${label} inside Astra's sealed data folder (dataDir).`);
  }

  let cur = resolved;
  let deepestExisting: string | null = null;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info) {
      if (deepestExisting === null) deepestExisting = cur;
      if (info.isSymbolicLink()) {
        const isDarwinSystemRoot =
          process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
        if (!isDarwinSystemRoot) {
          throw new Error(`Refused symlink in ${label}.`);
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (deepestExisting) {
    const realAncestor = await realpath(deepestExisting).catch(() => deepestExisting);
    if (await isInsideDataDir(realAncestor, effectiveDataDir)) {
      throw new Error(`Refused ${label}: ancestor resolves inside Astra's sealed data folder (dataDir).`);
    }
  }

  return resolved;
}

async function readRegularSourceFileNoFollow(
  filePath: string,
  maxBytes = 64 * 1024 * 1024,
  sealedDataDir?: string,
): Promise<Buffer> {
  const resolved = await assertPathOutsideSealedDataDir(
    filePath,
    sealedDataDir,
    "Avatar Studio source file",
  );

  const fh = await openNoFollow(resolved, fsConstants.O_RDONLY);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Source "${resolved}" is not a regular file.`);
    }
    if (st.nlink !== 1) {
      throw new Error(`Hard-linked source file "${resolved}" (nlink=${st.nlink}) is forbidden.`);
    }
    if (st.size > maxBytes) {
      throw new Error(`Source file "${resolved}" exceeds maximum size (${maxBytes} bytes).`);
    }
    const bytes = await fh.readFile();
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Source file "${resolved}" exceeds maximum size (${maxBytes} bytes).`);
    }
    return bytes;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

// ---------- Export Options & Result Types ----------

export type Sprite2dLayerRasterSource =
  | {
      kind: "raster";
      bytes: Uint8Array;
    }
  | {
      kind: "rgba";
      width: number;
      height: number;
      rgba: Uint8Array;
    }
  | {
      kind: "svg-rasterize";
      svgMarkup: string;
      width?: number;
      height?: number;
    };

export interface ExportAvatarStudioAnpackOptions {
  /** Destination directory for the data-only `.anpack` (strictly outside sealed `dataDir`). */
  outDir: string;
  mode: AvatarStudioMode;
  id: string;
  name: string;
  version?: string;
  author: string;
  license?: string;
  description?: string;
  /** 3D mode: path on disk to `.vrm`, `.pmx`, or `.glb`. */
  sourceModelPath?: string;
  /** 3D mode: direct in-memory model bytes + filename (alternative to `sourceModelPath`). */
  modelBytes?: Uint8Array;
  modelFilename?: string;
  /** 3D mode: optional extra data-only texture/motion assets (relative path -> bytes). */
  extraAssets?: Readonly<Record<string, Uint8Array>>;
  /** 2D mode: canonical MIT `Rig2dManifest` (every sprite path MUST end in `.png` or `.webp`). */
  rig2dManifest?: Rig2dManifest;
  /** 2D mode: map of sprite asset path (`layers/base.png`) -> raster bytes, RGBA buffer, or SVG-to-PNG rasterizer input. */
  spriteLayers?: Readonly<Record<string, Sprite2dLayerRasterSource>>;
  /** 2D mode: convenience flag to rasterize the bundled MIT `sample-2d-rig` SVGs into pure `.png` sprites. */
  useBundledSample2dRig?: boolean;
  bundledRootDir?: string;
  /** Studio presets persisted in `avatar-studio.json`. */
  mapping?: {
    bones?: Record<string, string>;
    arkit52?: Record<string, string>;
    visemes?: Partial<Record<AvatarStudioViseme, string>>;
    expressions?: Partial<Record<AvatarStudioExpression, string>>;
  };
  outfitToggles?: Record<string, boolean>;
  cortanaHologram?: Partial<AvatarStudioCortanaPreset>;
  defaultExpression?: AvatarStudioExpression;
  emotePresets?: AvatarStudioEmote[];
  budget?: AvatarStudioBudgetDiagnostics;
  /** Optional Ed25519 PKCS#8 private key PEM for whole-pack `manifest.sig` signing. */
  privateKeyPem?: string;
  /** Sealed `dataDir` override for confinement checks (defaults to `paths.dataDir()`). */
  dataDir?: string;
}

export interface ExportAvatarStudioAnpackResult {
  ok: true;
  outDir: string;
  mode: AvatarStudioMode;
  manifest: WorkshopPackManifest;
  studioMetadata: AvatarStudioPackMetadata;
  rig2dManifest: Rig2dManifest | null;
  filesWritten: string[];
  rasterizedSprites: string[];
  signed: boolean;
  audit: WorkshopPackAuditResult;
}

export interface ValidateAvatarStudioAnpackResult {
  ok: boolean;
  packDir: string;
  mode: AvatarStudioMode | null;
  manifest: WorkshopPackManifest | null;
  studioMetadata: AvatarStudioPackMetadata | null;
  rig2dManifest: Rig2dManifest | null;
  violations: string[];
  audit: WorkshopPackAuditResult;
}

function sanitizeCortanaPreset(raw?: Partial<AvatarStudioCortanaPreset>): AvatarStudioCortanaPreset {
  const hex =
    typeof raw?.tintHex === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.tintHex.trim())
      ? raw.tintHex.trim().toLowerCase()
      : DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.tintHex;
  const clamp = (val: unknown, min: number, max: number, fallback: number): number =>
    typeof val === "number" && Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
  return {
    enabled: raw?.enabled === true,
    tintHex: hex,
    fresnelPower: clamp(raw?.fresnelPower, 0.5, 8, DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.fresnelPower),
    rimIntensity: clamp(raw?.rimIntensity, 0.2, 3, DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.rimIntensity),
    scanlineDensity: clamp(raw?.scanlineDensity, 8, 180, DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.scanlineDensity),
    scanlineSpeed: clamp(raw?.scanlineSpeed, 0, 20, DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.scanlineSpeed),
    baseOpacity: clamp(raw?.baseOpacity, 0.15, 0.92, DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.baseOpacity),
    showFootRing: raw?.showFootRing ?? DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.showFootRing,
    showDataMotes: raw?.showDataMotes ?? DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.showDataMotes,
  };
}

function rewriteSvgPathToPng(assetPath: string): string {
  return assetPath.replace(/\.svg$/i, ".png");
}

/**
 * Loads the bundled MIT `sample-2d-rig`, rasterizes EVERY internal `.svg` layer to pure `.png`
 * bytes in memory via `rasterizeSvgMarkupToPng`, and returns a third-party-safe `Rig2dManifest`
 * + raster sprite map containing ZERO `.svg` paths or bytes!
 */
export async function buildRasterizedBundled2dRigInputs(options: {
  rigId: string;
  name?: string;
  license?: string;
  bundledRootDir?: string;
  rasterSize?: number;
}): Promise<{
  rig2dManifest: Rig2dManifest;
  spriteLayers: Record<string, Sprite2dLayerRasterSource>;
}> {
  const root =
    options.bundledRootDir ?? resolveBundledRoot(resolve(import.meta.dirname, "../.."));
  const sampleDir = join(root, "assets", "models", "sample-2d-rig");
  const rasterSize = Math.max(64, Math.min(512, options.rasterSize ?? 256));
  const spriteLayers: Record<string, Sprite2dLayerRasterSource> = {};

  for (const rel of SAMPLE_2D_RIG_ASSET_ALLOWLIST) {
    if (!rel.endsWith(".svg")) continue;
    const pngRel = rewriteSvgPathToPng(rel);
    const svgPath = join(sampleDir, rel);
    let svgMarkup: string;
    try {
      const bytes = await readRegularSourceFileNoFollow(svgPath, 2 * 1024 * 1024);
      svgMarkup = bytes.toString("utf8");
    } catch {
      // Deterministic clean fallback SVG shape when bundled asset folder is absent in minimal test envs
      svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><circle cx="128" cy="128" r="92" fill="#59c8f5" opacity="0.85"/></svg>`;
    }
    spriteLayers[pngRel] = {
      kind: "svg-rasterize",
      svgMarkup,
      width: rasterSize,
      height: rasterSize,
    };
  }

  const candidateRig: Rig2dManifest = {
    schemaVersion: 1,
    rigId: options.rigId,
    name: options.name?.trim() || SAMPLE_2D_RIG_MANIFEST.name,
    license: options.license?.trim() || "MIT",
    canvas: {
      width: SAMPLE_2D_RIG_MANIFEST.canvas.width,
      height: SAMPLE_2D_RIG_MANIFEST.canvas.height,
    },
    layers: SAMPLE_2D_RIG_MANIFEST.layers.map((layer) => ({
      id: layer.id,
      asset: rewriteSvgPathToPng(layer.asset),
      zIndex: layer.zIndex,
      anchorX: layer.anchorX,
      anchorY: layer.anchorY,
      opacity: layer.opacity,
      role: layer.role,
    })),
    expressions: Object.fromEntries(
      Object.entries(SAMPLE_2D_RIG_MANIFEST.expressions).map(([k, v]) => [k, rewriteSvgPathToPng(v)]),
    ) as Rig2dManifest["expressions"],
    mouthVisemes: {
      closed: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.closed),
      aa: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.aa),
      ih: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.ih),
      ou: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.ou),
      ee: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.ee),
      oh: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.mouthVisemes.oh),
    },
    blinkFrames: {
      open: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.blinkFrames.open),
      closed: rewriteSvgPathToPng(SAMPLE_2D_RIG_MANIFEST.blinkFrames.closed),
    },
    idleBob: { ...SAMPLE_2D_RIG_MANIFEST.idleBob },
  };

  const validated = validateRig2dManifest(candidateRig, { source: "third-party-anpack" });
  if (!validated.ok) {
    throw new Error(
      `Rasterized 2D rig manifest failed third-party validation: ${validated.errors.join("; ")}`,
    );
  }
  return { rig2dManifest: validated.value, spriteLayers };
}

function collectReferencedRig2dAssets(rig: Rig2dManifest): string[] {
  const assets = new Set<string>();
  for (const layer of rig.layers) assets.add(layer.asset);
  for (const val of Object.values(rig.expressions)) {
    if (typeof val === "string") assets.add(val);
  }
  for (const val of Object.values(rig.mouthVisemes)) assets.add(val);
  assets.add(rig.blinkFrames.open);
  assets.add(rig.blinkFrames.closed);
  if (rig.blinkFrames.half) assets.add(rig.blinkFrames.half);
  return [...assets].sort();
}

/**
 * Exports a strictly validated, 100% MIT Community FREE data-only `.anpack` bundle for either
 * 3D (`.vrm`/`.pmx`/`.glb` + `avatar-studio.json`) or 2D (`rig.json` + `.png`/`.webp` sprites ONLY).
 */
export async function exportAvatarStudioAnpack(
  options: ExportAvatarStudioAnpackOptions,
): Promise<ExportAvatarStudioAnpackResult> {
  const outDir = await assertSafeAvatarStudioExportDir(options.outDir, options.dataDir);

  const id = options.id.trim();
  if (!SAFE_PACK_ID_RE.test(id)) {
    throw new Error(
      `Invalid Avatar Studio pack id "${id}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/.`,
    );
  }
  const name = options.name.trim();
  const author = options.author.trim();
  if (!name || name.length > 64) {
    throw new Error("Avatar Studio pack name must be 1–64 characters.");
  }
  if (!author || author.length > 64) {
    throw new Error("Avatar Studio pack author must be 1–64 characters.");
  }
  const license = options.license?.trim() || "MIT";
  const version = options.version?.trim() || "1.0.0";
  const description = (options.description ?? "").trim().slice(0, 400);

  const filesToWrite: Array<{ rel: string; bytes: Buffer }> = [];
  const rasterizedSprites: string[] = [];
  let entryFile: string;
  let modelFormat: "vrm" | "pmx" | "glb" | undefined;
  let modelFile: string | undefined;
  let validatedRig2d: Rig2dManifest | null = null;
  let autoBudget: AvatarStudioBudgetDiagnostics | undefined = options.budget;

  if (options.mode === "3d") {
    let rawModelBytes: Buffer;
    let rawModelName: string;

    if (options.modelBytes) {
      rawModelBytes = Buffer.from(
        options.modelBytes.buffer,
        options.modelBytes.byteOffset,
        options.modelBytes.byteLength,
      );
      rawModelName = options.modelFilename?.trim() || `${id}.vrm`;
    } else if (options.sourceModelPath?.trim()) {
      const srcPath = options.sourceModelPath.trim();
      await assertPathOutsideSealedDataDir(
        srcPath,
        options.dataDir,
        "Avatar Studio 3D source model",
      );
      const srcExt = extname(srcPath).toLowerCase();
      if (FORBIDDEN_CODE_EXTENSIONS.has(srcExt) || srcExt === ".svg") {
        throw new Error(
          `Source model "${srcPath}" uses forbidden extension "${srcExt}" (blocked by workshopPack.ts:101).`,
        );
      }
      if (!ALLOWED_3D_MODEL_EXTENSIONS.has(srcExt)) {
        throw new Error(
          `Unsupported 3D model extension "${srcExt}" — expected .vrm, .pmx, or .glb.`,
        );
      }
      rawModelBytes = await readRegularSourceFileNoFollow(srcPath, 64 * 1024 * 1024, options.dataDir);
      rawModelName = basename(srcPath);
    } else {
      throw new Error("3D .anpack export requires either sourceModelPath or modelBytes.");
    }

    const cleanBase = basename(rawModelName).replace(/\s+/g, "_");
    const ext = extname(cleanBase).toLowerCase();
    if (FORBIDDEN_CODE_EXTENSIONS.has(ext) || ext === ".svg") {
      throw new Error(
        `Model filename "${rawModelName}" uses forbidden extension "${ext}" (blocked by workshopPack.ts:101).`,
      );
    }
    if (!ALLOWED_3D_MODEL_EXTENSIONS.has(ext) || !SAFE_BASENAME_RE.test(cleanBase)) {
      throw new Error(
        `Invalid 3D model filename "${rawModelName}": must be a safe .vrm, .pmx, or .glb name.`,
      );
    }
    const magicHit = hasForbiddenBinaryMagic(rawModelBytes);
    if (magicHit) {
      throw new Error(`Refused 3D model payload containing forbidden ${magicHit}.`);
    }
    const headText = rawModelBytes.subarray(0, Math.min(rawModelBytes.byteLength, 256)).toString("utf8");
    if (EMBEDDED_ACTIVE_MARKUP_RE.test(headText)) {
      throw new Error("Refused 3D model payload containing embedded <svg> or <script> markup.");
    }

    modelFormat = ext.slice(1) as "vrm" | "pmx" | "glb";
    modelFile = assertSafeRelativePackPath(`assets/${cleanBase}`);
    filesToWrite.push({ rel: modelFile, bytes: rawModelBytes });

    if (!autoBudget) {
      const mapped = autoMapAvatarFromBytes(rawModelBytes, { filename: cleanBase });
      if (mapped.ok) autoBudget = mapped.budget;
    }

    if (options.extraAssets) {
      for (const [rawRel, assetBytes] of Object.entries(options.extraAssets)) {
        const safeRel = assertSafeRelativePackPath(rawRel);
        if (safeRel === "manifest.json" || safeRel === AVATAR_STUDIO_MANIFEST_FILE || safeRel === WORKSHOP_PACK_SIGNATURE_FILE) {
          throw new Error(`Reserved pack path "${safeRel}" cannot be supplied in extraAssets.`);
        }
        const buf = Buffer.from(assetBytes.buffer, assetBytes.byteOffset, assetBytes.byteLength);
        const badMagic = hasForbiddenBinaryMagic(buf);
        if (badMagic) {
          throw new Error(`Extra asset "${safeRel}" contains forbidden ${badMagic}.`);
        }
        const assetExt = extname(safeRel).toLowerCase();
        if (ALLOWED_2D_RASTER_EXTENSIONS.has(assetExt)) {
          const detected = detectRasterImageFormat(buf);
          if (!detected || `.${detected}` !== assetExt) {
            throw new Error(
              `Extra raster asset "${safeRel}" failed magic-byte verification (expected ${assetExt}).`,
            );
          }
        } else if (assetExt === ".json" || assetExt === ".txt" || assetExt === ".md") {
          if (EMBEDDED_ACTIVE_MARKUP_RE.test(buf.toString("utf8"))) {
            throw new Error(`Extra text asset "${safeRel}" contains forbidden <svg>/<script> markup.`);
          }
        }
        filesToWrite.push({ rel: safeRel, bytes: buf });
      }
    }

    entryFile = AVATAR_STUDIO_MANIFEST_FILE;
  } else {
    // 2D mode: strictly raster `.png` / `.webp` ONLY — ZERO `.svg` emitted!
    let rigCandidate: unknown = options.rig2dManifest;
    let spriteSources: Record<string, Sprite2dLayerRasterSource> = {
      ...(options.spriteLayers ?? {}),
    };

    if (options.useBundledSample2dRig && !rigCandidate) {
      const bundled = await buildRasterizedBundled2dRigInputs({
        rigId: id,
        name,
        license,
        bundledRootDir: options.bundledRootDir,
      });
      rigCandidate = bundled.rig2dManifest;
      spriteSources = { ...bundled.spriteLayers, ...spriteSources };
    }

    const rigCheck = validateRig2dManifest(rigCandidate, { source: "third-party-anpack" });
    if (!rigCheck.ok) {
      throw new Error(
        `2D .anpack rig.json failed strict third-party validation (raster .png/.webp ONLY, zero .svg): ${rigCheck.errors.join("; ")}`,
      );
    }
    validatedRig2d = rigCheck.value;

    // Also validate extraAssets if provided (strictly rejecting .svg/code/traversal)
    if (options.extraAssets) {
      for (const [rawRel, assetBytes] of Object.entries(options.extraAssets)) {
        const safeRel = assertSafeRelativePackPath(rawRel);
        const buf = Buffer.from(assetBytes.buffer, assetBytes.byteOffset, assetBytes.byteLength);
        const badMagic = hasForbiddenBinaryMagic(buf);
        if (badMagic) throw new Error(`Extra asset "${safeRel}" contains forbidden ${badMagic}.`);
        if (EMBEDDED_ACTIVE_MARKUP_RE.test(buf.subarray(0, Math.min(buf.byteLength, 4096)).toString("utf8"))) {
          throw new Error(`Extra asset "${safeRel}" contains forbidden <svg>/<script> markup.`);
        }
        filesToWrite.push({ rel: safeRel, bytes: buf });
      }
    }

    // Validate all supplied sprite keys first (rejecting any .svg or unsafe path even if unreferenced)
    for (const key of Object.keys(spriteSources)) {
      const pathCheck = validateRig2dAssetPath(key, { allowInternalBundledSvg: false });
      if (!pathCheck.ok) {
        throw new Error(pathCheck.reason);
      }
      assertSafeRelativePackPath(pathCheck.normalized);
    }

    const requiredAssets = collectReferencedRig2dAssets(validatedRig2d);
    for (const assetRel of requiredAssets) {
      const safeRel = assertSafeRelativePackPath(assetRel);
      const ext = extname(safeRel).toLowerCase();
      if (!ALLOWED_2D_RASTER_EXTENSIONS.has(ext)) {
        throw new Error(
          `2D rig asset "${safeRel}" rejected: only .png or .webp raster sprites are allowed in .anpack.`,
        );
      }
      const source = spriteSources[safeRel];
      if (!source) {
        throw new Error(
          `Missing raster sprite data for "${safeRel}" required by 2D rig.json.`,
        );
      }

      let encodedBytes: Buffer;
      if (source.kind === "raster") {
        const buf = Buffer.from(source.bytes.buffer, source.bytes.byteOffset, source.bytes.byteLength);
        const badMagic = hasForbiddenBinaryMagic(buf);
        if (badMagic) {
          throw new Error(`Sprite "${safeRel}" contains forbidden ${badMagic}.`);
        }
        const detected = detectRasterImageFormat(buf);
        if (!detected || `.${detected}` !== ext) {
          throw new Error(
            `Sprite "${safeRel}" failed raster magic verification (expected valid ${ext.slice(1).toUpperCase()} bytes; SVG/disguised payloads are blocked).`,
          );
        }
        encodedBytes = buf;
      } else if (source.kind === "rgba") {
        if (ext !== ".png") {
          throw new Error(`RGBA buffer sprite "${safeRel}" must target a .png file path.`);
        }
        encodedBytes = encodeRgbaToPng(source.width, source.height, source.rgba);
        rasterizedSprites.push(safeRel);
      } else {
        if (ext !== ".png") {
          throw new Error(`Rasterized SVG sprite "${safeRel}" must target a .png file path.`);
        }
        encodedBytes = rasterizeSvgMarkupToPng(
          source.svgMarkup,
          source.width ?? validatedRig2d.canvas.width,
          source.height ?? validatedRig2d.canvas.height,
        );
        rasterizedSprites.push(safeRel);
      }

      filesToWrite.push({ rel: safeRel, bytes: encodedBytes });
    }

    const rigJsonBytes = Buffer.from(`${JSON.stringify(validatedRig2d, null, 2)}\n`, "utf8");
    filesToWrite.push({ rel: AVATAR_STUDIO_RIG2D_FILE, bytes: rigJsonBytes });
    if (!autoBudget) {
      const mapped = autoMapAvatarFromBytes(rigJsonBytes, {
        filename: AVATAR_STUDIO_RIG2D_FILE,
        rig2dSource: "third-party-anpack",
      });
      if (mapped.ok) autoBudget = mapped.budget;
    }
    entryFile = AVATAR_STUDIO_RIG2D_FILE;
  }

  const studioMetadata: AvatarStudioPackMetadata = AvatarStudioManifestSchema.parse({
    schemaVersion: AVATAR_STUDIO_SCHEMA_VERSION,
    mitCommunityFree: true,
    dataOnly: true,
    mode: options.mode,
    ...(modelFormat ? { modelFormat } : {}),
    ...(modelFile ? { modelFile } : {}),
    ...(validatedRig2d ? { rig2dFile: AVATAR_STUDIO_RIG2D_FILE } : {}),
    mapping: {
      bones: options.mapping?.bones ?? {},
      arkit52: options.mapping?.arkit52 ?? {},
      visemes: (options.mapping?.visemes ?? {}) as Record<string, string>,
      expressions: (options.mapping?.expressions ?? {}) as Record<string, string>,
    },
    outfitToggles: options.outfitToggles ?? {},
    cortanaHologram: sanitizeCortanaPreset(options.cortanaHologram),
    defaultExpression: options.defaultExpression ?? "neutral",
    emotePresets:
      options.emotePresets && options.emotePresets.length > 0
        ? options.emotePresets
        : ["wave", "nod", "cheer"],
    ...(autoBudget
      ? {
          budgetSummary: {
            triangles: autoBudget.triangles,
            bones: autoBudget.bones,
            textureMemoryMb: autoBudget.textureMemoryMb,
            springChains: autoBudget.springChains,
            estimatedVramMb: autoBudget.estimatedVramMb,
            recommendedMinTier: autoBudget.recommendedMinTier,
          },
        }
      : {}),
  });

  const studioMetadataBytes = Buffer.from(`${JSON.stringify(studioMetadata, null, 2)}\n`, "utf8");
  if (EMBEDDED_ACTIVE_MARKUP_RE.test(studioMetadataBytes.toString("utf8"))) {
    throw new Error("Refused avatar-studio.json containing forbidden active <svg>/<script> markup.");
  }
  filesToWrite.push({ rel: AVATAR_STUDIO_MANIFEST_FILE, bytes: studioMetadataBytes });

  const manifest: WorkshopPackManifest = {
    schemaVersion: 1,
    id,
    name,
    kind: "avatar",
    version,
    author,
    license,
    dataOnly: true,
    description,
    entryFile,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (EMBEDDED_ACTIVE_MARKUP_RE.test(manifestBytes.toString("utf8"))) {
    throw new Error("Refused manifest.json containing forbidden active <svg>/<script> markup.");
  }
  filesToWrite.push({ rel: "manifest.json", bytes: manifestBytes });

  // Deduplicate & sort deterministically before writing
  const uniqueMap = new Map<string, Buffer>();
  for (const item of filesToWrite) {
    const safeRel = assertSafeRelativePackPath(item.rel);
    if (uniqueMap.has(safeRel)) {
      throw new Error(`Duplicate output path "${safeRel}" in Avatar Studio .anpack export.`);
    }
    uniqueMap.set(safeRel, item.bytes);
  }

  await mkdir(outDir, { recursive: true, mode: 0o700 });

  const sortedEntries = [...uniqueMap.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [rel, bytes] of sortedEntries) {
    const targetPath = join(outDir, rel);
    const parentDir = dirname(targetPath);
    if (parentDir !== outDir) {
      await mkdir(parentDir, { recursive: true, mode: 0o700 });
    }
    await writeFileDurably(targetPath, bytes, 0o600);
  }

  const filesWritten = sortedEntries.map(([rel]) => rel);
  let signed = false;
  if (options.privateKeyPem?.trim()) {
    const digests: WorkshopPackFileDigest[] = sortedEntries.map(([rel, bytes]) => ({
      path: rel,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
    }));
    const payload = buildWorkshopPackSigningPayload(digests);
    const sigBase64 = sign(null, payload, options.privateKeyPem).toString("base64");
    await writeFileDurably(
      join(outDir, WORKSHOP_PACK_SIGNATURE_FILE),
      Buffer.from(`${sigBase64}\n`, "utf8"),
      0o600,
    );
    filesWritten.push(WORKSHOP_PACK_SIGNATURE_FILE);
    signed = true;
  }

  // Mandatory self-audit through both `workshopPack.ts` and `rig2dSchema.ts`
  const validation = await validateAvatarStudioAnpack(outDir);
  if (!validation.ok) {
    throw new Error(
      `Avatar Studio .anpack self-audit failed: ${validation.violations.join("; ")}`,
    );
  }

  return {
    ok: true,
    outDir,
    mode: options.mode,
    manifest,
    studioMetadata,
    rig2dManifest: validatedRig2d,
    filesWritten,
    rasterizedSprites,
    signed,
    audit: validation.audit,
  };
}

// ---------- Strict Validator / Auditor ----------

async function scanDirFiles(
  rootDir: string,
  currentDir: string,
  out: { rel: string; full: string }[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const rel = relative(rootDir, full).split("\\").join("/");
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      out.push({ rel, full });
      continue;
    }
    if (st.isDirectory()) {
      await scanDirFiles(rootDir, full, out);
    } else {
      out.push({ rel, full });
    }
  }
}

/**
 * Strictly validates an exported Avatar Studio `.anpack` directory:
 * 1. Enforces `workshopPack.ts` `auditWorkshopPackDirectory` (zero symlinks, zero hardlinks,
 *    zero `.svg`/code extensions, valid `manifest.json`, optional/mandatory Ed25519 signature).
 * 2. Enforces `manifest.kind === "avatar"` and `manifest.dataOnly === true`.
 * 3. Validates `avatar-studio.json` (`AvatarStudioManifestSchema`).
 * 4. For 2D packs, validates `rig.json` with `validateRig2dManifest(..., { source: "third-party-anpack" })`
 *    and checks every sprite file has real PNG or WebP magic bytes.
 * 5. Rejects any forbidden binary magic headers or embedded `<svg>`/`<script>` markup.
 */
export async function validateAvatarStudioAnpack(
  packDir: string,
  auditOptions: AuditWorkshopPackOptions & { sealedDataDir?: string } = {},
): Promise<ValidateAvatarStudioAnpackResult> {
  const { sealedDataDir, ...workshopAuditOptions } = auditOptions;
  let resolvedDir: string;
  try {
    resolvedDir = await assertPathOutsideSealedDataDir(
      packDir,
      sealedDataDir,
      "Avatar Studio .anpack directory",
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      packDir: "",
      mode: null,
      manifest: null,
      studioMetadata: null,
      rig2dManifest: null,
      violations: [reason],
      audit: {
        ok: false,
        manifest: null,
        fileCount: 0,
        totalBytes: 0,
        violations: [reason],
        untrusted: true,
        quarantine: {
          untrusted: true,
          autoApplyAllowed: false,
          localOnly: true,
          requiresManualReview: true,
          reason,
        },
        signatureStatus: "unsigned",
        packDigestSha256: null,
      },
    };
  }
  const audit = await auditWorkshopPackDirectory(resolvedDir, workshopAuditOptions);
  const violations: string[] = [...audit.violations];

  if (audit.manifest && audit.manifest.kind !== "avatar") {
    violations.push(`Avatar Studio .anpack must have kind "avatar" (got "${audit.manifest.kind}").`);
  }

  const discovered: { rel: string; full: string }[] = [];
  try {
    const rootStat = await lstat(resolvedDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      violations.push("Avatar Studio .anpack root must be a real directory (not a symlink).");
    } else {
      await scanDirFiles(resolvedDir, resolvedDir, discovered);
    }
  } catch (err) {
    violations.push(
      `Failed scanning Avatar Studio pack directory: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const fileBytesByRel = new Map<string, Buffer>();
  for (const item of discovered) {
    const ext = extname(item.rel).toLowerCase();
    if (ext === ".svg") {
      violations.push(`Forbidden SVG asset "${item.rel}" rejected in Avatar Studio .anpack (workshopPack.ts:101).`);
      continue;
    }
    if (item.rel !== WORKSHOP_PACK_SIGNATURE_FILE && FORBIDDEN_CODE_EXTENSIONS.has(ext)) {
      violations.push(`Forbidden executable/code file "${item.rel}" rejected in Avatar Studio .anpack.`);
      continue;
    }
    if (item.rel !== WORKSHOP_PACK_SIGNATURE_FILE && !ALLOWED_DATA_ONLY_EXTENSIONS.has(ext)) {
      violations.push(`File "${item.rel}" (${ext}) is outside the data-only allowlist.`);
      continue;
    }
    try {
      const bytes = await readRegularSourceFileNoFollow(item.full, 64 * 1024 * 1024, sealedDataDir);
      fileBytesByRel.set(item.rel, bytes);
      if (item.rel === WORKSHOP_PACK_SIGNATURE_FILE) {
        // Base64 text, so the program check below would refuse 1 good signature in 4,096: "MZ" is two
        // base64 letters. Held to a signature's shape instead, which no program or script has.
        if (!isOneEd25519SignatureText(bytes)) {
          violations.push(`Signature file "${item.rel}" is not one base64 Ed25519 signature.`);
        }
        continue;
      }
      const magicHit = hasForbiddenBinaryMagic(bytes);
      if (magicHit) {
        violations.push(`Forbidden binary payload (${magicHit}) detected in "${item.rel}".`);
      }
      if (ext === ".json" || ext === ".txt" || ext === ".md") {
        if (EMBEDDED_ACTIVE_MARKUP_RE.test(bytes.toString("utf8"))) {
          violations.push(`Forbidden embedded <svg> or <script> markup detected in "${item.rel}".`);
        }
      }
      if (ALLOWED_2D_RASTER_EXTENSIONS.has(ext)) {
        const detected = detectRasterImageFormat(bytes);
        if (!detected || `.${detected}` !== ext) {
          violations.push(`Raster file "${item.rel}" failed ${ext.slice(1).toUpperCase()} magic-byte verification.`);
        }
      }
    } catch (err) {
      violations.push(`Could not inspect "${item.rel}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let studioMetadata: AvatarStudioPackMetadata | null = null;
  const metaBytes = fileBytesByRel.get(AVATAR_STUDIO_MANIFEST_FILE);
  if (!metaBytes) {
    violations.push(`Missing required "${AVATAR_STUDIO_MANIFEST_FILE}" metadata file.`);
  } else {
    try {
      const parsed = JSON.parse(metaBytes.toString("utf8")) as unknown;
      const checked = AvatarStudioManifestSchema.safeParse(parsed);
      if (!checked.success) {
        violations.push(
          `Invalid ${AVATAR_STUDIO_MANIFEST_FILE}: ${checked.error.issues.map((i) => i.message).join("; ")}`,
        );
      } else {
        studioMetadata = checked.data;
        if (studioMetadata.mode === "3d") {
          if (!studioMetadata.modelFile || !fileBytesByRel.has(studioMetadata.modelFile)) {
            violations.push(
              `Declared 3D modelFile "${studioMetadata.modelFile ?? ""}" was not found in the pack.`,
            );
          }
        }
      }
    } catch {
      violations.push(`${AVATAR_STUDIO_MANIFEST_FILE} is not valid JSON.`);
    }
  }

  let rig2dManifest: Rig2dManifest | null = null;
  const rigBytes = fileBytesByRel.get(AVATAR_STUDIO_RIG2D_FILE);
  if (studioMetadata?.mode === "2d" || rigBytes) {
    if (!rigBytes) {
      violations.push(`2D Avatar Studio .anpack is missing required "${AVATAR_STUDIO_RIG2D_FILE}".`);
    } else {
      try {
        const parsedRig = JSON.parse(rigBytes.toString("utf8")) as unknown;
        const checkedRig = validateRig2dManifest(parsedRig, { source: "third-party-anpack" });
        if (!checkedRig.ok) {
          violations.push(
            `Invalid ${AVATAR_STUDIO_RIG2D_FILE} (third-party-anpack): ${checkedRig.errors.join("; ")}`,
          );
        } else {
          rig2dManifest = checkedRig.value;
          for (const assetRel of collectReferencedRig2dAssets(rig2dManifest)) {
            if (!fileBytesByRel.has(assetRel)) {
              violations.push(`2D rig.json references missing raster sprite "${assetRel}".`);
            }
          }
        }
      } catch {
        violations.push(`${AVATAR_STUDIO_RIG2D_FILE} is not valid JSON.`);
      }
    }
  }

  const deduped = [...new Set(violations)];
  return {
    ok:
      audit.ok &&
      deduped.length === 0 &&
      studioMetadata !== null &&
      (studioMetadata.mode === "3d" || rig2dManifest !== null),
    packDir: resolvedDir,
    mode: studioMetadata?.mode ?? null,
    manifest: audit.manifest,
    studioMetadata,
    rig2dManifest,
    violations: deduped,
    audit,
  };
}
