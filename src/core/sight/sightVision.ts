import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HelperModelNotDownloadedError } from "../helperModels.ts";
import { loadSharp } from "../lazySharp.ts";
import { findPhraseInBoxes, type OcrBox } from "../ocr.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import { buildSomMarks, describeSomMarks, renderSomOverlay } from "../som.ts";
import { loadFromVerifiedHub } from "../verifiedHub.ts";
import type { VisionDescribeOptions } from "../visionSidecar.ts";
import {
  buildAccessibilityTreeContext,
  shouldInvokeVisualGrounder,
  type HybridVisualGrounder,
} from "../visualGrounder.ts";
import {
  DESCRIBE,
  ESTIMATED_FLORENCE2_RAM_BYTES,
  LARGE_ENOUGH_WIDTH,
  MAX_TEXT_CHARS,
  MODEL,
  ONNX_POOL_FLORENCE2_ID,
  REST_AFTER_MS,
} from "./constants.ts";
import {
  enlargeIfSmall,
  loadTransformers,
  maskBlackRectsOnPng,
  scaleHiDpiWindowCrop,
  tidyRecognisedText,
} from "./imageOps.ts";
import type {
  CloseUp,
  Control,
  Described,
  ReadPictureOptions,
  Seen,
  SeenWord,
  SightVisionHost,
  SomSeen,
  TextSpot,
  Vision,
  VisualCaptureSource,
  WindowVisualGroundResult,
} from "./types.ts";

/** Where a picture stands on the desktop, and how many of its pixels make one unit there. */
interface PicturePlace {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
}

/** Text boxes in a picture's pixels, moved to where they stood on the desktop. */
function placeWords(boxes: readonly OcrBox[], picture: PicturePlace): SeenWord[] {
  return boxes.map((box) => ({
    text: box.text,
    left: picture.x + box.left / picture.scaleX,
    top: picture.y + box.top / picture.scaleY,
    right: picture.x + box.right / picture.scaleX,
    bottom: picture.y + box.bottom / picture.scaleY,
  }));
}

async function placeOnDesktop(
  file: string,
  desktop: NonNullable<ReadPictureOptions["desktop"]>,
): Promise<PicturePlace> {
  const sharp = await loadSharp();
  const { width = desktop.width, height = desktop.height } = await sharp(file).metadata();
  return {
    x: desktop.originX ?? 0,
    y: desktop.originY ?? 0,
    scaleX: desktop.width > 0 ? width / desktop.width : 1,
    scaleY: desktop.height > 0 ? height / desktop.height : 1,
  };
}

/** How many times text of ordinary size is enlarged for Tesseract to tell its letters apart. */
const CLOSE_UP_TIMES = 3;

/** Reads strips of the desktop once more, letter by letter; null when that fails. */
async function readCloseUps(
  host: SightVisionHost,
  picture: string | Buffer,
  place: PicturePlace,
  strips: readonly CloseUp[],
  signal?: AbortSignal,
): Promise<SeenWord[] | null> {
  try {
    const sharp = await loadSharp();
    const { width = 0, height = 0 } = await sharp(picture).metadata();
    const read = await Promise.all(
      strips.map(async (strip) => {
        const left = Math.max(0, Math.round((strip.x - place.x) * place.scaleX));
        const top = Math.max(0, Math.round((strip.y - place.y) * place.scaleY));
        const right = Math.min(width, Math.round((strip.x + strip.width - place.x) * place.scaleX));
        const bottom = Math.min(
          height,
          Math.round((strip.y + strip.height - place.y) * place.scaleY),
        );
        if (right - left < 32 || bottom - top < 12) return [];
        const cut = await sharp(picture)
          .extract({ left, top, width: right - left, height: bottom - top })
          .png()
          .toBuffer();
        const { boxes } = await host.ocr.recognize(cut, {
          signal,
          enlarge: Math.max(1, CLOSE_UP_TIMES / (place.scaleX * (strip.dpiScale ?? 1))),
        });
        return placeWords(boxes, {
          ...place,
          x: place.x + left / place.scaleX,
          y: place.y + top / place.scaleY,
        });
      }),
    );
    return read.flat();
  } catch {
    return null;
  }
}

export async function sightLookAtScreen(
host: SightVisionHost,
  signal?: AbortSignal,
  options?: {
    question?: string;
    windowTitle?: string;
    desktop?: { width: number; height: number; originX?: number; originY?: number };
    maskRects?: readonly { x: number; y: number; width: number; height: number }[];
    /** Strips of the desktop to be read letter by letter, for `Seen.closeUpWords`. */
    closeUps?: readonly CloseUp[];
  },
): Promise<Seen> {
  await mkdir(host.workDir, { recursive: true, mode: 0o700 });
  const file = join(host.workDir, `screen-${randomBytes(6).toString("hex")}.png`);
  try {
    await host.captureWholeScreen(file, signal);
    if (options?.maskRects && options.maskRects.length > 0 && options.desktop) {
      const sharp = await loadSharp();
      const raw = await readFile(file);
      const meta = await sharp(raw).metadata();
      const screenW = meta.width ?? options.desktop.width;
      const screenH = meta.height ?? options.desktop.height;
      const ox =
        typeof options.desktop.originX === "number" && Number.isFinite(options.desktop.originX)
          ? options.desktop.originX
          : 0;
      const oy =
        typeof options.desktop.originY === "number" && Number.isFinite(options.desktop.originY)
          ? options.desktop.originY
          : 0;
      const sx = options.desktop.width > 0 ? screenW / options.desktop.width : 1;
      const sy = options.desktop.height > 0 ? screenH / options.desktop.height : 1;
      const scaled = options.maskRects.map((r) => ({
        x: (r.x - ox) * sx,
        y: (r.y - oy) * sy,
        width: r.width * sx,
        height: r.height * sy,
      }));
      const masked = await maskBlackRectsOnPng(raw, { width: screenW, height: screenH }, scaled);
      await writeFile(file, masked, { mode: 0o600 });
    }
    const latch = host.noteVisualCapture({
      source: "screen",
      ...(options?.windowTitle ? { title: options.windowTitle } : {}),
    });
    const seen = await host.read(file, signal, options);
    return {
      ...seen,
      outsideText: true,
      visualTaintTripped: latch.tainted,
    };
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Captures a single window, runs fast local OCR + merges AT-SPI controls into numbered
 * Set-of-Mark boxes, composites the visual marks onto the image, and describes the
 * annotated pixels via the local `llama-server` + `mmproj` sidecar when ready (falling
 * back to Florence-2). Deletes all temporary images before returning.
 */
export async function sightLookAtWindowWithSom(
host: SightVisionHost,options: {
  window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
  desktop: { width: number; height: number; originX?: number; originY?: number };
  controls: readonly Control[];
  /** Her own windows' boxes in layout units: no mark is made on them. */
  excludeRects?: readonly { x: number; y: number; width: number; height: number }[];
  /** Private or excluded windows overlapping this window (in window-local layout units): blacked out before OCR/vision. */
  maskRects?: readonly { x: number; y: number; width: number; height: number }[];
  /** Strips of the desktop to be read letter by letter, for `Seen.closeUpWords`. */
  closeUps?: readonly CloseUp[];
  question?: string;
  signal?: AbortSignal;
}): Promise<SomSeen> {
  await mkdir(host.workDir, { recursive: true, mode: 0o700 });
  const tag = randomBytes(6).toString("hex");
  const screenFile = join(host.workDir, `som-screen-${tag}.png`);
  const annotatedFile = join(host.workDir, `som-ann-${tag}.png`);
  try {
    await host.captureWholeScreen(screenFile, options.signal);
    const latch = host.noteVisualCapture({
      source: "window_som",
      ...(options.window.app ? { app: options.window.app } : {}),
      ...(options.window.title ? { title: options.window.title } : {}),
    });
    const sharp = await loadSharp();
    const meta = await sharp(screenFile).metadata();
    const screenW = meta.width ?? options.desktop.width;
    const screenH = meta.height ?? options.desktop.height;
    if (screenW <= 0 || screenH <= 0) {
      return {
        description: "",
        text: "",
        marks: [],
        ocrMs: 0,
        engine: "tesseract",
        outsideText: true,
        visualTaintTripped: latch.tainted,
      };
    }

    const { left, top, cropW, cropH, scaleX, scaleY } = scaleHiDpiWindowCrop(
      options.window,
      options.desktop,
      { width: screenW, height: screenH },
    );
    if (cropW < 8 || cropH < 8) {
      return {
        description: "",
        text: "",
        marks: [],
        ocrMs: 0,
        engine: "tesseract",
        outsideText: true,
        visualTaintTripped: latch.tainted,
      };
    }

    const rawCropBuf = await sharp(screenFile)
      .extract({ left, top, width: cropW, height: cropH })
      .png()
      .toBuffer();
    const cropBuf = options.maskRects?.length
      ? await maskBlackRectsOnPng(
          rawCropBuf,
          { width: cropW, height: cropH },
          options.maskRects.map((rect) => ({
            x: rect.x * scaleX,
            y: rect.y * scaleY,
            width: rect.width * scaleX,
            height: rect.height * scaleY,
          })),
        )
      : rawCropBuf;

    const scaledControls: readonly Control[] =
      scaleX === 1 && scaleY === 1
        ? options.controls
        : options.controls.map((control) =>
            control.rect
              ? {
                  ...control,
                  rect: {
                    x: Math.round(control.rect.x * scaleX),
                    y: Math.round(control.rect.y * scaleY),
                    width: Math.round(control.rect.width * scaleX),
                    height: Math.round(control.rect.height * scaleY),
                  },
                }
              : control,
          );

    host.busy += 1;
    if (host.restTimer) clearTimeout(host.restTimer);
    try {
      const place: PicturePlace = {
        x: (options.desktop.originX ?? 0) + left / scaleX,
        y: (options.desktop.originY ?? 0) + top / scaleY,
        scaleX,
        scaleY,
      };
      const [ocr, closeUpWords] = await Promise.all([
        host.ocr.recognize(cropBuf, {
          signal: options.signal,
          imageSize: { width: cropW, height: cropH },
        }),
        options.closeUps?.length
          ? readCloseUps(host, cropBuf, place, options.closeUps, options.signal)
          : null,
      ]);
      const combinedExcludeRects = [
        ...(options.excludeRects ?? []),
        ...(options.maskRects ?? []),
      ];
      const marks = buildSomMarks({
        window: { x: left, y: top, width: cropW, height: cropH },
        desktop: { width: screenW, height: screenH },
        controls: scaledControls,
        ocrBoxes: ocr.boxes,
        ...(combinedExcludeRects.length > 0
          ? {
              excludeRects: combinedExcludeRects.map((rect) => ({
                x: rect.x * scaleX,
                y: rect.y * scaleY,
                width: rect.width * scaleX,
                height: rect.height * scaleY,
              })),
            }
          : {}),
      });
      const somBuf = await renderSomOverlay(cropBuf, marks, { width: cropW, height: cropH });
      await writeFile(annotatedFile, somBuf, { mode: 0o600 });
      const visual = await describeWithFallback(host, annotatedFile, somBuf, {
        mode: "som",
        ...(options.question ? { question: options.question } : {}),
        ...(options.window.title ? { windowTitle: options.window.title } : {}),
        marksHint: describeSomMarks(marks),
        signal: options.signal,
      }).catch((error: unknown) => host.undescribed(error, "the SoM window"));
      return {
        description: sanitizeVisualText(visual.description, 1200),
        text: sanitizeVisualText(ocr.text, MAX_TEXT_CHARS),
        words: placeWords(ocr.boxes, place),
        ...(closeUpWords ? { closeUpWords } : {}),
        marks,
        ocrMs: ocr.ms,
        engine: ocr.engine,
        outsideText: true,
        visualTaintTripped: latch.tainted,
        ...(visual.visionEngine ? { visionEngine: visual.visionEngine } : {}),
        ...(visual.needsDownload ? { descriptionNeedsDownload: true as const } : {}),
      };
    } finally {
      host.busy -= 1;
      if (host.busy === 0) {
        host.restTimer = setTimeout(() => void host.rest(), REST_AFTER_MS);
        host.restTimer.unref();
      }
    }
  } finally {
    await Promise.allSettled([
      rm(screenFile, { force: true }),
      rm(annotatedFile, { force: true }),
    ]);
  }
}


export async function sightGroundTargetInWindow(
host: SightVisionHost,options: {
  window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
  desktop: { width: number; height: number; originX?: number; originY?: number };
  controls: readonly Control[];
  targetDescription: string;
  visualGrounder?: HybridVisualGrounder;
  signal?: AbortSignal;
}): Promise<WindowVisualGroundResult> {
  const grounder = options.visualGrounder ?? host.visualGrounder;
  const a11yCtx = buildAccessibilityTreeContext(options.controls, options.targetDescription);
  const eligibility = shouldInvokeVisualGrounder(a11yCtx);
  if (!eligibility.allow) {
    return {
      grounded: false,
      skippedScreenshot: true,
      coordinate: null,
      modelUsed: null,
      usedFallbackModel: false,
      outsideTextTainted: false,
      reason: eligibility.reason,
    };
  }
  if (!grounder) {
    return {
      grounded: false,
      skippedScreenshot: true,
      coordinate: null,
      modelUsed: null,
      usedFallbackModel: false,
      outsideTextTainted: false,
      reason: "No visual grounder configured on Sight.",
    };
  }

  await mkdir(host.workDir, { recursive: true, mode: 0o700 });
  const tag = randomBytes(6).toString("hex");
  const screenFile = join(host.workDir, `ground-screen-${tag}.png`);
  try {
    await host.captureWholeScreen(screenFile, options.signal);
    const latch = host.noteVisualCapture({
      source: "window_som",
      ...(options.window.app ? { app: options.window.app } : {}),
      ...(options.window.title ? { title: options.window.title } : {}),
    });
    const sharp = await loadSharp();
    const meta = await sharp(screenFile).metadata();
    const screenW = meta.width ?? options.desktop.width;
    const screenH = meta.height ?? options.desktop.height;
    if (screenW <= 0 || screenH <= 0) {
      return {
        grounded: false,
        skippedScreenshot: false,
        coordinate: null,
        modelUsed: null,
        usedFallbackModel: false,
        outsideTextTainted: latch.tainted,
        reason: "Captured screenshot has invalid dimensions.",
      };
    }

    const originX = Number.isFinite(options.desktop.originX) ? (options.desktop.originX ?? 0) : 0;
    const originY = Number.isFinite(options.desktop.originY) ? (options.desktop.originY ?? 0) : 0;
    const scaleX = options.desktop.width > 0 ? screenW / options.desktop.width : 1;
    const scaleY = options.desktop.height > 0 ? screenH / options.desktop.height : 1;
    const clamp = (value: number, most: number): number =>
      Math.min(most, Math.max(0, Math.round(value)));
    const left = clamp((options.window.x - originX) * scaleX, screenW - 2);
    const top = clamp((options.window.y - originY) * scaleY, screenH - 2);
    const right = clamp((options.window.x - originX + options.window.width) * scaleX, screenW);
    const bottom = clamp((options.window.y - originY + options.window.height) * scaleY, screenH);
    const cropW = right - left;
    const cropH = bottom - top;
    if (cropW < 8 || cropH < 8) {
      return {
        grounded: false,
        skippedScreenshot: false,
        coordinate: null,
        modelUsed: null,
        usedFallbackModel: false,
        outsideTextTainted: latch.tainted,
        reason: "Target window crop is smaller than 8x8 pixels.",
      };
    }

    const cropBuf = await sharp(screenFile)
      .extract({ left, top, width: cropW, height: cropH })
      .png()
      .toBuffer();

    const grounded = await grounder.groundElement({
      imagePng: cropBuf,
      imageSize: { width: cropW, height: cropH },
      targetDescription: options.targetDescription,
      accessibility: a11yCtx,
      ...(options.window.title ? { windowTitle: options.window.title } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!grounded.grounded || !grounded.coordinate) {
      return {
        grounded: false,
        skippedScreenshot: false,
        coordinate: null,
        modelUsed: grounded.modelUsed,
        usedFallbackModel: grounded.usedFallbackModel,
        outsideTextTainted: true,
        reason: grounded.reason,
      };
    }

    const absX = left + grounded.coordinate.x;
    const absY = top + grounded.coordinate.y;
    const normX = Math.max(0, Math.min(1, absX / screenW));
    const normY = Math.max(0, Math.min(1, absY / screenH));
    const desktopW = options.desktop.width > 0 ? options.desktop.width : screenW;
    const desktopH = options.desktop.height > 0 ? options.desktop.height : screenH;

    return {
      grounded: true,
      skippedScreenshot: false,
      coordinate: {
        x: Math.round(originX + normX * desktopW),
        y: Math.round(originY + normY * desktopH),
        normX: Number(normX.toFixed(4)),
        normY: Number(normY.toFixed(4)),
        windowX: grounded.coordinate.x,
        windowY: grounded.coordinate.y,
        confidence: grounded.coordinate.confidence,
      },
      modelUsed: grounded.modelUsed,
      usedFallbackModel: grounded.usedFallbackModel,
      outsideTextTainted: true,
      reason: grounded.reason,
    };
  } finally {
    await rm(screenFile, { force: true });
  }
}

/**
 * Reads only the text of the window in front, without describing the scene. This is
 * the quick look she takes again and again while keeping watch.
 */
export async function sightReadFrontWindow(
host: SightVisionHost,signal?: AbortSignal): Promise<string> {
  await mkdir(host.workDir, { recursive: true, mode: 0o700 });
  const file = join(host.workDir, `front-${randomBytes(6).toString("hex")}.png`);
  try {
    const captured = await host.captureActiveWindow(file, signal);
    host.noteVisualCapture({
      source: "front_window",
      ...(captured?.app ? { app: captured.app } : {}),
      ...(captured?.title ? { title: captured.title } : {}),
    });
    await enlargeIfSmall(file);
    // Lowest priority: this runs unasked, so it must never be what makes the PC feel slow.
    const ocr = await host.ocr.recognize(file, { signal, background: true });
    return sanitizeVisualText(tidyRecognisedText(ocr.text), MAX_TEXT_CHARS);
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Finds where a phrase is written on the screen. Given the part of the screen to look
 * in (as fractions of it: a window's rectangle), only that part is read, enlarged
 * first when it is small: interface lettering is read far more reliably that way than
 * as a corner of a whole-screen picture. The places come back as fractions of the
 * whole screen either way.
 */
export async function sightFindOnScreen(
host: SightVisionHost,
  phrase: string,
  signal?: AbortSignal,
  within?: { left: number; top: number; width: number; height: number },
): Promise<TextSpot[]> {
  await mkdir(host.workDir, { recursive: true, mode: 0o700 });
  const file = join(host.workDir, `find-${randomBytes(6).toString("hex")}.png`);
  try {
    await host.captureWholeScreen(file, signal);
    host.noteVisualCapture({ source: "find_on_screen" });
    const sharp = await loadSharp();
    const meta = await sharp(file).metadata();
    const screen = { width: meta.width ?? 0, height: meta.height ?? 0 };
    if (screen.width <= 0 || screen.height <= 0) return [];

    let left = 0;
    let top = 0;
    let cropW = screen.width;
    let cropH = screen.height;
    if (within) {
      const clamp = (value: number, most: number): number =>
        Math.min(most, Math.max(0, Math.round(value)));
      left = clamp(within.left * screen.width, screen.width - 2);
      top = clamp(within.top * screen.height, screen.height - 2);
      const right = clamp((within.left + within.width) * screen.width, screen.width);
      const bottom = clamp((within.top + within.height) * screen.height, screen.height);
      cropW = right - left;
      cropH = bottom - top;
      if (cropW < 8 || cropH < 8) return [];
    }

    const enlarged = cropW < LARGE_ENOUGH_WIDTH ? 2 : 1;
    const outW = cropW * enlarged;
    const outH = cropH * enlarged;
    let pipeline = sharp(file);
    if (within) pipeline = pipeline.extract({ left, top, width: cropW, height: cropH });
    if (enlarged > 1) pipeline = pipeline.resize(outW, outH);
    const buf = await pipeline.png().toBuffer();

    const ocr = await host.ocr.recognize(buf, { signal, imageSize: { width: outW, height: outH } });
    return findPhraseInBoxes(ocr.boxes, phrase, { width: outW, height: outH }).map((spot) => ({
      ...spot,
      x: (left + (spot.x * outW) / enlarged) / screen.width,
      y: (top + (spot.y * outH) / enlarged) / screen.height,
    }));
  } finally {
    await rm(file, { force: true });
  }
}

/** Describes a picture file and reads the text in it. */
export async function sightRead(
host: SightVisionHost,
  file: string,
  signal?: AbortSignal,
  options?: ReadPictureOptions,
): Promise<Seen> {
  host.busy += 1;
  if (host.restTimer) clearTimeout(host.restTimer);
  try {
    const place = options?.desktop ? await placeOnDesktop(file, options.desktop) : null;
    const [visual, ocrResult, closeUpWords] = await Promise.all([
      describeWithFallback(host, file, null, {
        mode: "screen",
        ...(options?.question ? { question: options.question } : {}),
        ...(options?.windowTitle ? { windowTitle: options.windowTitle } : {}),
        signal,
      }).catch((error: unknown) => host.undescribed(error, "the picture")),
      host.ocr
        .recognize(file, { signal })
        .catch(() => ({ boxes: [], text: "", engine: "tesseract" as const, ms: 0 })),
      place && options?.closeUps?.length
        ? readCloseUps(host, file, place, options.closeUps, signal)
        : null,
    ]);
    return {
      description: sanitizeVisualText(visual.description, 1200),
      text: sanitizeVisualText(tidyRecognisedText(ocrResult.text), MAX_TEXT_CHARS),
      ...(place ? { words: placeWords(ocrResult.boxes, place) } : {}),
      ...(closeUpWords ? { closeUpWords } : {}),
      outsideText: true,
      ...(visual.visionEngine ? { visionEngine: visual.visionEngine } : {}),
      ...(visual.needsDownload ? { descriptionNeedsDownload: true as const } : {}),
    };
  } finally {
    host.busy -= 1;
    if (host.busy === 0) {
      host.restTimer = setTimeout(() => void host.rest(), REST_AFTER_MS);
      host.restTimer.unref();
    }
  }
}

/**
 * Inspects an in-memory JPEG/PNG buffer (e.g. a borrowed phone camera frame) with zero
 * persistence to the data folder or workspace. Always trips the visual taint latch for
 * external camera sources, validates pixel bounds against decompression bombs, and runs
 * local vision + OCR (using only RAM or transient `workDir` tmpfs deleted in `finally`).
 */
export async function sightReadImageBuffer(
host: SightVisionHost,
  imageBytes: Buffer,
  options?: {
    source?: VisualCaptureSource;
    question?: string;
    maxDimensionPx?: number;
    signal?: AbortSignal;
  },
): Promise<Seen & { width?: number; height?: number }> {
  const source: VisualCaptureSource = options?.source ?? "phone_camera";
  const latch = host.noteVisualCapture({ source });
  const sharp = await loadSharp();
  const meta = await sharp(imageBytes, { limitInputPixels: 25_000_000 }).metadata();
  const width = meta.width && meta.width > 0 ? meta.width : undefined;
  const height = meta.height && meta.height > 0 ? meta.height : undefined;
  if (!width || !height) {
    throw new Error("Captured camera image has invalid or unreadable dimensions.");
  }
  const maxDim = Math.max(256, Math.min(4096, Math.trunc(options?.maxDimensionPx ?? 1600)));
  let pipeline = sharp(imageBytes, { limitInputPixels: 25_000_000 }).rotate();
  if (width > maxDim || height > maxDim) {
    pipeline = pipeline.resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true });
  }
  const pngBuf = await pipeline.png().toBuffer();

  host.busy += 1;
  if (host.restTimer) clearTimeout(host.restTimer);
  let tempFile: string | null = null;
  try {
    const needFileForVision = !host.visionSidecar && !host.pictureModelMissing();
    const ensureTempFile = async (): Promise<string> => {
      if (tempFile) return tempFile;
      await mkdir(host.workDir, { recursive: true, mode: 0o700 });
      const file = join(host.workDir, `phone-cam-${randomBytes(6).toString("hex")}.png`);
      await writeFile(file, pngBuf, { mode: 0o600 });
      tempFile = file;
      return file;
    };

    const describePromise: Promise<Described> = (async () => {
      if (host.visionSidecar) {
        try {
          const nativeDesc = await host.visionSidecar.describeImage(pngBuf, {
            mode: "screen",
            ...(options?.question ? { question: options.question } : {}),
            signal: options?.signal,
          });
          if (nativeDesc && nativeDesc.trim().length > 0) {
            return { description: nativeDesc, visionEngine: "llama-mmproj" as const };
          }
        } catch (error) {
          console.warn("[sight] local llama-server vision fallback for phone camera:", error);
        }
      }
      if (!needFileForVision) {
        return host.undescribed(
          new HelperModelNotDownloadedError("Describing a picture", ["florence2"]),
          "the phone camera frame",
        );
      }
      const file = await ensureTempFile();
      return describeFile(host, file)
        .then((description) => ({
          description,
          ...(description ? { visionEngine: "florence-2" as const } : {}),
        }))
        .catch((error: unknown) => host.undescribed(error, "the phone camera frame"));
    })();

    const ocrPromise = (async () => {
      // Keep even fallback OCR scratch inside workDir (tmpfs on Linux) with cropTopStrip disabled.
      const file = await ensureTempFile();
      return host.ocr
        .recognize(file, {
          signal: options?.signal,
          imageSize: { width, height },
          cropTopStrip: false,
        })
        .catch(() => ({ boxes: [], text: "", engine: "tesseract" as const, ms: 0 }));
    })();

    const [visual, ocrResult] = await Promise.all([describePromise, ocrPromise]);
    return {
      description: sanitizeVisualText(visual.description, 1200),
      text: sanitizeVisualText(tidyRecognisedText(ocrResult.text), MAX_TEXT_CHARS),
      width,
      height,
      outsideText: true,
      visualTaintTripped: latch.tainted,
      ...(visual.visionEngine ? { visionEngine: visual.visionEngine } : {}),
      ...(visual.needsDownload ? { descriptionNeedsDownload: true as const } : {}),
    };
  } finally {
    if (tempFile) await rm(tempFile, { force: true }).catch(() => undefined);
    host.busy -= 1;
    if (host.busy === 0) {
      host.restTimer = setTimeout(() => void host.rest(), REST_AFTER_MS);
      host.restTimer.unref();
    }
  }
}

/** Releases only the Florence-2 ONNX vision session (used by `onnxPool` pressure/idle eviction). */

async function describeWithFallback(
host: SightVisionHost,
  file: string,
  imageBuf: Buffer | null,
  options: VisionDescribeOptions,
): Promise<Described> {
  if (host.visionSidecar) {
    try {
      const png = imageBuf ?? (await readFile(file));
      const nativeDesc = await host.visionSidecar.describeImage(png, options);
      if (nativeDesc && nativeDesc.trim().length > 0) {
        return { description: nativeDesc, visionEngine: "llama-mmproj" };
      }
    } catch (error) {
      console.warn("[sight] local llama-server vision fallback to Florence-2:", error);
    }
  }
  const description = await describeFile(host, file);
  return {
    description,
    ...(description ? { visionEngine: "florence-2" as const } : {}),
  };
}

async function describeFile(
host: SightVisionHost,file: string): Promise<string> {
  const vision = await loadVisionPipeline(host, );
  const leased = host.resourceGovernor?.onnxPool.acquire(ONNX_POOL_FLORENCE2_ID) ?? false;
  try {
    const { RawImage } = await loadTransformers();
    const image = await RawImage.read(file);
    const prompts = vision.processor.construct_prompts(DESCRIBE);
    const ids = await vision.model.generate({
      ...vision.tokenizer(prompts),
      ...(await vision.processor(image)),
      max_new_tokens: 160,
    });
    const written = vision.tokenizer.batch_decode(ids, { skip_special_tokens: false })[0] ?? "";
    const result = vision.processor.post_process_generation(written, DESCRIBE, [
      image.width,
      image.height,
    ]);
    const description = result[DESCRIBE];
    return typeof description === "string" ? description.replace(/\s+/g, " ").trim() : "";
  } finally {
    if (leased) host.resourceGovernor?.onnxPool.release(ONNX_POOL_FLORENCE2_ID);
  }
}

export function loadVisionPipeline(
host: SightVisionHost,): Promise<Vision> {
  if (!host.vision) {
    const mayDownload = host.mayDownload("florence2");
    // Not here and not allowed: refused before the library is asked, so nothing is fetched.
    if (!host.customVisionLoader && host.pictureModelMissing()) {
      return Promise.reject(
        new HelperModelNotDownloadedError("Describing a picture", ["florence2"]),
      );
    }
    // Only the pinned files of the model, each checked against its digest (verifiedHub.ts).
    // Files already here are read without asking anyone; one that is missing or does not
    // match its pin is fetched only once the user has allowed it.
    const options = { repos: [MODEL], cacheDir: host.cacheDir, mayDownload };
    const loading = (async (): Promise<Vision> => {
      await host.resourceGovernor?.onnxPool.prepareAllocation({
        id: ONNX_POOL_FLORENCE2_ID,
        label: "Sight Vision (Florence-2)",
        estimatedRamBytes: ESTIMATED_FLORENCE2_RAM_BYTES,
      });
      if (host.customVisionLoader) {
        return host.customVisionLoader();
      }
      const { AutoProcessor, AutoTokenizer, env, Florence2ForConditionalGeneration } =
        await loadTransformers();
      return loadFromVerifiedHub(env, options, async (): Promise<Vision> => {
        const [model, processor, tokenizer] = await Promise.all([
          Florence2ForConditionalGeneration.from_pretrained(MODEL, {
            dtype: {
              embed_tokens: "fp16",
              vision_encoder: "fp16",
              encoder_model: "q4",
              decoder_model_merged: "q4",
            },
            device: "cpu",
          }),
          AutoProcessor.from_pretrained(MODEL),
          AutoTokenizer.from_pretrained(MODEL),
        ]);
        return { model, processor, tokenizer } as unknown as Vision;
      });
    })();
    host.vision = loading;
    loading.then(
      () => {
        if (host.vision !== loading) return;
        host.resourceGovernor?.onnxPool.register({
          id: ONNX_POOL_FLORENCE2_ID,
          label: "Sight Vision (Florence-2)",
          owner: "sight",
          executionProvider: "cpu",
          estimatedRamBytes: ESTIMATED_FLORENCE2_RAM_BYTES,
          estimatedVramBytes: 0,
          idleEvictMs: REST_AFTER_MS,
          priority: 10,
          dispose: () => host.restVisionOnly(),
        });
      },
      () => {
        if (host.vision === loading) host.vision = null;
      },
    );
  }
  return host.vision;
}
