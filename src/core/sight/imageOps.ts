import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import type * as TransformersModule from "@huggingface/transformers";
import { loadSharp } from "../lazySharp.ts";
import { resolveVisualRectToPixels } from "../multimodal.ts";
import {
  COWORK_CAPTURE_HEIGHT,
  COWORK_CAPTURE_WIDTH,
  MAX_TEXT_CHARS,
  SMALL_PICTURE_WIDTH,
} from "./constants.ts";
import type { ReadWord, TextSpot, VisualRect } from "./types.ts";

let transformersPromise: Promise<typeof TransformersModule> | null = null;

export function loadTransformers(): Promise<typeof TransformersModule> {
  transformersPromise ??= import("@huggingface/transformers").catch((error: unknown) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}

export function run(
  program: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
  extraEnv?: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        signal,
        ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
      },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        reject(
          new Error(
            missing
              ? `This needs "${program}", which is not installed.`
              : (error.message.split("\n")[0] ?? "failed"),
          ),
        );
      },
    );
  });
}

/** Tidies recognised text: drops the specks and one-character noise that icons turn into. */
export function tidyRecognisedText(raw: string): string {
  const lines = raw
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => (line.match(/[\p{L}\p{N}]/gu) ?? []).length >= 3);
  const text = lines.join("\n");
  return text.length > MAX_TEXT_CHARS
    ? `${text.slice(0, MAX_TEXT_CHARS)}\n… (more text on screen)`
    : text;
}

/** Letters and digits only, in lower case: how two readings of the same word are compared. */
function plain(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Finds a phrase in what the text reader made of a picture (its table output: one word
 * per row with its box). Returns every place the phrase's words stand side by side on
 * one line, best first: a line that is nothing but the phrase before one that holds it.
 */
export function findPhrase(
  table: string,
  phrase: string,
  size: { width: number; height: number },
): TextSpot[] {
  const wanted = phrase.split(/\s+/).map(plain).filter(Boolean);
  if (wanted.length === 0 || size.width <= 0 || size.height <= 0) return [];
  const lines = new Map<string, ReadWord[]>();
  for (const row of table.split("\n")) {
    const cells = row.split("\t");
    if (cells.length < 12 || cells[0] !== "5") continue;
    const [left, top, width, height] = cells.slice(6, 10).map(Number);
    const text = cells.slice(11).join("\t").trim();
    if (!text || ![left, top, width, height].every((value) => Number.isFinite(value))) continue;
    const line = cells.slice(1, 5).join(".");
    const words = lines.get(line) ?? [];
    words.push({
      line,
      text,
      left: left ?? 0,
      top: top ?? 0,
      right: (left ?? 0) + (width ?? 0),
      bottom: (top ?? 0) + (height ?? 0),
    });
    lines.set(line, words);
  }
  const found: (TextSpot & { extra: number })[] = [];
  for (const words of lines.values()) {
    // A word the reader split or joined ("Save As" read as "SaveAs") still counts.
    const read = words.map((word) => plain(word.text));
    for (let start = 0; start < words.length; start++) {
      let end = start;
      let joined = "";
      const target = wanted.join("");
      while (end < words.length && joined.length < target.length) {
        joined += read[end] ?? "";
        end += 1;
      }
      if (joined !== target) continue;
      const run = words.slice(start, end);
      const left = Math.min(...run.map((word) => word.left));
      const right = Math.max(...run.map((word) => word.right));
      const top = Math.min(...run.map((word) => word.top));
      const bottom = Math.max(...run.map((word) => word.bottom));
      found.push({
        line: words
          .map((word) => word.text)
          .join(" ")
          .slice(0, 120),
        near: words
          .slice(Math.max(0, start - 2), end + 2)
          .map((word) => word.text)
          .join(" ")
          .slice(0, 120),
        x: (left + right) / 2 / size.width,
        y: (top + bottom) / 2 / size.height,
        extra: words.length - run.length,
      });
    }
  }
  return found
    .sort((a, b) => a.extra - b.extra || a.y - b.y || a.x - b.x)
    .map(({ line, near, x, y }) => ({ line, near, x, y }));
}

/**
 * The text reader does badly on small interface lettering. A small window (a dialog, a
 * calculator) is cheap to enlarge first, and reads far better for it.
 */
export async function enlargeIfSmall(file: string): Promise<void> {
  try {
    const sharp = await loadSharp();
    const meta = await sharp(file).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width >= SMALL_PICTURE_WIDTH || width < 8 || height < 8) return;
    const enlarged = await sharp(file)
      .resize(width * 2, height * 2)
      .png()
      .toBuffer();
    await writeFile(file, enlarged, { mode: 0o600 });
  } catch (error) {
    console.warn("[sight] a small picture could not be enlarged:", error);
  }
}

/**
 * Scales a logical window rectangle into physical screenshot coordinates when
 * display scaling (HiDPI / fractional DPI) makes screenshot pixels larger than desktop layout units.
 */
export function scaleHiDpiWindowCrop(
  window: { x: number; y: number; width: number; height: number },
  desktop: { width: number; height: number; originX?: number; originY?: number },
  image: { width: number; height: number },
): { left: number; top: number; cropW: number; cropH: number; scaleX: number; scaleY: number } {
  const screenW = Math.max(0, Math.round(image.width));
  const screenH = Math.max(0, Math.round(image.height));
  const originX = typeof desktop.originX === "number" && Number.isFinite(desktop.originX) ? desktop.originX : 0;
  const originY = typeof desktop.originY === "number" && Number.isFinite(desktop.originY) ? desktop.originY : 0;
  const scaleX = desktop.width > 0 ? screenW / desktop.width : 1;
  const scaleY = desktop.height > 0 ? screenH / desktop.height : 1;
  const clamp = (value: number, most: number): number =>
    Math.min(most, Math.max(0, Math.round(value)));
  const left = clamp((window.x - originX) * scaleX, Math.max(0, screenW - 2));
  const top = clamp((window.y - originY) * scaleY, Math.max(0, screenH - 2));
  const right = clamp((window.x + window.width - originX) * scaleX, screenW);
  const bottom = clamp((window.y + window.height - originY) * scaleY, screenH);
  return {
    left,
    top,
    cropW: Math.max(0, right - left),
    cropH: Math.max(0, bottom - top),
    scaleX,
    scaleY,
  };
}

/** Redacts rectangular regions on a PNG buffer with solid opaque `#000000` before OCR or vision. */
export async function maskBlackRectsOnPng(
  buf: Buffer,
  imageSize: { width: number; height: number },
  rects: readonly { x: number; y: number; width: number; height: number }[],
): Promise<Buffer> {
  if (rects.length === 0 || imageSize.width <= 0 || imageSize.height <= 0) return buf;
  const clamped = rects
    .map((r) => {
      const x1 = Math.max(0, Math.min(imageSize.width, Math.floor(r.x)));
      const y1 = Math.max(0, Math.min(imageSize.height, Math.floor(r.y)));
      const x2 = Math.max(0, Math.min(imageSize.width, Math.ceil(r.x + r.width)));
      const y2 = Math.max(0, Math.min(imageSize.height, Math.ceil(r.y + r.height)));
      return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    })
    .filter((r) => r.width > 0 && r.height > 0);
  if (clamped.length === 0) return buf;
  const sharp = await loadSharp();
  const svgRects = clamped
    .map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="#000000"/>`)
    .join("");
  const overlay = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(imageSize.width)}" height="${Math.round(imageSize.height)}">${svgRects}</svg>`,
  );
  return sharp(buf)
    .composite([{ input: overlay, top: 0, left: 0 }])
    .png()
    .toBuffer();
}

/**
 * Converts a captured PNG/encoded image buffer or raw RGBA frame into a RAM-only
 * `320 x 180` grayscale luma `Uint8Array`, zeroing intermediate decode buffers in `finally`
 * and optionally masking out pixels outside `permittedRegion` in memory.
 */
export async function convertFrameToCoWorkingLuma(
  input: Buffer | { rgba: Uint8Array; width: number; height: number },
  options: { width?: number; height?: number; permittedRegion?: VisualRect } = {},
): Promise<Uint8Array> {
  const targetW = Math.max(16, Math.trunc(options.width ?? COWORK_CAPTURE_WIDTH));
  const targetH = Math.max(16, Math.trunc(options.height ?? COWORK_CAPTURE_HEIGHT));
  const luma = new Uint8Array(targetW * targetH);

  if (Buffer.isBuffer(input)) {
    const sharp = await loadSharp();
    let rawGrey: Buffer | null = null;
    try {
      rawGrey = await sharp(input, { limitInputPixels: 25_000_000 })
        .resize(targetW, targetH, { fit: "fill" })
        .greyscale()
        .raw()
        .toBuffer();
      const copyLen = Math.min(luma.length, rawGrey.length);
      for (let i = 0; i < copyLen; i += 1) {
        luma[i] = rawGrey[i] ?? 0;
      }
    } finally {
      rawGrey?.fill(0);
    }
  } else {
    const srcW = Math.max(1, Math.trunc(input.width));
    const srcH = Math.max(1, Math.trunc(input.height));
    const rgba = input.rgba;
    if (rgba.length >= srcW * srcH * 4) {
      for (let ty = 0; ty < targetH; ty += 1) {
        const sy = Math.min(srcH - 1, Math.floor(((ty + 0.5) * srcH) / targetH));
        const srcRowOffset = sy * srcW * 4;
        const dstRowOffset = ty * targetW;
        for (let tx = 0; tx < targetW; tx += 1) {
          const sx = Math.min(srcW - 1, Math.floor(((tx + 0.5) * srcW) / targetW));
          const px = srcRowOffset + sx * 4;
          const r = rgba[px] ?? 0;
          const g = rgba[px + 1] ?? 0;
          const b = rgba[px + 2] ?? 0;
          luma[dstRowOffset + tx] = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        }
      }
    }
  }

  if (options.permittedRegion) {
    const allowed = resolveVisualRectToPixels(options.permittedRegion, targetW, targetH);
    if (!allowed) {
      luma.fill(0);
    } else {
      for (let y = 0; y < targetH; y += 1) {
        const rowOffset = y * targetW;
        if (y < allowed.y || y >= allowed.y + allowed.height) {
          luma.fill(0, rowOffset, rowOffset + targetW);
          continue;
        }
        if (allowed.x > 0) luma.fill(0, rowOffset, rowOffset + allowed.x);
        const rightEnd = allowed.x + allowed.width;
        if (rightEnd < targetW) luma.fill(0, rowOffset + rightEnd, rowOffset + targetW);
      }
    }
  }

  return luma;
}
