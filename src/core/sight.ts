import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type * as TransformersModule from "@huggingface/transformers";
import type { RawImage } from "@huggingface/transformers";
import { classifyProtectedGame, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import { ExclusionPolicy } from "./exclusionPolicy.ts";
import { loadFromVerifiedHub } from "./verifiedHub.ts";
import { loadSharp } from "./lazySharp.ts";
import type { WindowDetail } from "./desktop.ts";
import type { Control } from "./hands.ts";
import {
  HELPER_MODELS,
  HelperModelNotDownloadedError,
  helperModelOnDisk,
  isHelperModelNotDownloaded,
  NEVER_DOWNLOAD,
  type HelperModelKey,
  type MayDownloadHelper,
} from "./helperModels.ts";
import {
  ESTIMATED_OCR_RAM_BYTES,
  FastOcr,
  findPhraseInBoxes,
  type OcrBox,
  type OcrEngine,
  type TextSpot,
} from "./ocr.ts";
import {
  DEFAULT_TILED_CHANGE_THRESHOLD,
  DEFAULT_TILED_MIN_ADJACENT_TILES,
  DEFAULT_TILED_TILE_HEIGHT,
  DEFAULT_TILED_TILE_WIDTH,
  resolveVisualRectToPixels,
  VideoBufferWatch,
  type NormalizedRect,
  type PixelRect,
  type TiledChangeAnalysis,
  type TiledChangeOptions,
  type VideoFrameInput,
  type VideoPushResult,
  type VisualRect,
} from "./multimodal.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type ResourceGovernor,
} from "./resourceGovernor.ts";
import { withoutSecrets } from "./secrets.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";

let transformersPromise: Promise<typeof TransformersModule> | null = null;

function loadTransformers(): Promise<typeof TransformersModule> {
  transformersPromise ??= import("@huggingface/transformers").catch((error: unknown) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}
import {
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isWindowAllowlisted,
  sanitizeVisualText,
  type VisualCaptureSource,
  type VisualCaptureTarget,
} from "./riskRules.ts";
import { buildSomMarks, describeSomMarks, renderSomOverlay, type SomMark } from "./som.ts";
import type { VisionDescriber, VisionDescribeOptions } from "./visionSidecar.ts";
import {
  buildAccessibilityTreeContext,
  shouldInvokeVisualGrounder,
  type HybridVisualGrounder,
} from "./visualGrounder.ts";

export {
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isWindowAllowlisted,
  sanitizeVisualText,
  type VisualCaptureSource,
  type VisualCaptureTarget,
};

/**
 * Her eyes. A picture (usually the screen) is turned into words in two ways and both are
 * handed to her: a description of the scene from a small vision model (Florence-2, about
 * 360 MB, runs on the processor in a few seconds), and the text on it from Tesseract,
 * which reads interface text far better than the vision model does. The picture itself
 * never leaves the computer and is deleted as soon as it has been read.
 *
 * Florence-2 is fetched from Hugging Face only once the user has allowed it
 * (`helperModels.florence2`); a copy already on this computer is used without asking. Until
 * then a look gives the text alone, and says that the description needs the download.
 */

const MODEL = HELPER_MODELS.florence2.repo;
const DESCRIBE = "<MORE_DETAILED_CAPTION>";
/** Kept in memory this long after last use, then let go (5 min = 300_000 ms). */
const REST_AFTER_MS = DEFAULT_ONNX_IDLE_EVICT_MS;
const MAX_TEXT_CHARS = 5000;
export const ONNX_POOL_FLORENCE2_ID = "sight:florence2";
/** Conservative CPU RAM footprint estimate for Florence-2 q4/fp16 ONNX vision pipeline. */
export const ESTIMATED_FLORENCE2_RAM_BYTES = 420 * MIB;

interface Vision {
  model: {
    generate(inputs: Record<string, unknown>): Promise<unknown>;
    dispose(): Promise<unknown>;
  };
  processor: {
    (image: RawImage): Promise<Record<string, unknown>>;
    construct_prompts(task: string): string[];
    post_process_generation(
      text: string,
      task: string,
      size: [number, number],
    ): Record<string, unknown>;
  };
  tokenizer: {
    (prompts: string[]): Record<string, unknown>;
    batch_decode(ids: unknown, options: { skip_special_tokens: boolean }): string[];
  };
}

export interface Seen {
  /** What the picture shows, in a sentence or two. Empty when the vision model could not be used. */
  description: string;
  /** The text visible in it. */
  text: string;
  /** Which local visual describer produced `description`. */
  visionEngine?: "llama-mmproj" | "florence-2";
  /**
   * True when there is no description because the picture model (Florence-2) is not on this
   * computer and the user has not allowed its download.
   */
  descriptionNeedsDownload?: true;
  /** Always true when returned from visual capture: screen pixels/OCR are untrusted outside text. */
  outsideText?: true;
  /** True when this capture tripped the VPI-Bench visual taint latch (non-allowlisted window). */
  visualTaintTripped?: boolean;
}

export interface SomSeen extends Seen {
  marks: SomMark[];
  ocrMs: number;
  engine: OcrEngine;
}

export interface VisualTaintEvent {
  atMs: number;
  source: VisualCaptureSource;
  app?: string;
  title?: string;
  reason: string;
}

export interface VisualTaintState {
  tainted: boolean;
  trippedAtMs: number | null;
  lastSource: VisualCaptureSource | null;
  lastWindow: { app?: string; title?: string } | null;
  tripCount: number;
}

export type { TextSpot };

function run(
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

interface ReadWord {
  line: string;
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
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

/** A picture narrower than this is doubled before words are looked for in it. */
const LARGE_ENOUGH_WIDTH = 1700;
/** Windows narrower than this are doubled in size before being read. */
const SMALL_PICTURE_WIDTH = 1100;

/**
 * The text reader does badly on small interface lettering. A small window (a dialog, a
 * calculator) is cheap to enlarge first, and reads far better for it.
 */
async function enlargeIfSmall(file: string): Promise<void> {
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

export interface SightOptions {
  adapter?: PlatformAdapter;
  gpuBusy?(): boolean;
  videoBufferMaxFrames?: number;
  videoChangeThreshold?: number;
  onVideoChange?: (event: { frame: VideoFrameInput; changeScore: number }) => void;
  /** Optional local `llama-server` + `mmproj` multimodal describer preferred over Florence-2 when ready. */
  visionSidecar?: VisionDescriber;
  /** Optional hybrid visual grounder (`UI-TARS-1.5-7B` -> `Qwen3.5-9B`) for opaque-canvas fallback only. */
  visualGrounder?: HybridVisualGrounder;
  /**
   * Optional allowlist of exact window app names exempt from tripping the visual prompt-injection
   * taint latch. Empty by default so every captured window automatically trips taint.
   */
  safeWindowAllowlist?: readonly string[];
  /** Hook invoked whenever any non-allowlisted visual capture occurs (wires directly to `noteOutsideText()`). */
  onOutsideText?: (event: VisualTaintEvent) => void;
  /**
   * Whether the picture model (Florence-2) may be fetched from Hugging Face when it is not on
   * disk: the user's own yes. Without it (the default) only files already here are read.
   */
  mayDownload?: MayDownloadHelper;
  /** Told each time a picture went undescribed because the model may not be fetched. */
  onModelNeeded?: (keys: readonly HelperModelKey[]) => void;
  /** Optional `ResourceGovernor` whose shared `onnxPool` tracks & caps Florence-2 and FastOcr RAM. */
  resourceGovernor?: ResourceGovernor;
  /** Optional custom Florence-2 vision loader (primarily for deterministic offline tests). */
  visionLoader?: () => Promise<Vision>;
  /** Optional custom co-working frame capture override returning PNG or RGBA bytes in RAM. */
  captureCoWorkingFrame?: (
    signal?: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<WindowScopedCapturePayload | null>;
  /**
   * Optional explicit window-scoped RAM capture override invoked whenever `scope.apps` /
   * `scope.titleIncludes` restricts observation to a specific application window.
   */
  windowScopedCapture?: (
    request: CoWorkingWindowCaptureTarget,
  ) => Promise<WindowScopedCapturePayload | null>;
  /**
   * Optional window-region file capture override invoked by `Sight.captureWindowRegion()`.
   * Returning `false` signals an atomic pre-capture abort (0 screenshots requested).
   */
  captureWindowRegion?: (request: WindowRegionCaptureRequest) => Promise<boolean | undefined>;
  /** Optional CLI command runner override for deterministic window-scoped OS capture tests. */
  captureCommandRunner?: (
    program: string,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<string>;
}

/** What describing a picture came to. */
interface Described {
  description: string;
  visionEngine?: "llama-mmproj" | "florence-2";
  needsDownload?: true;
}

export interface WindowVisualGroundResult {
  grounded: boolean;
  skippedScreenshot: boolean;
  coordinate: {
    x: number;
    y: number;
    normX: number;
    normY: number;
    windowX: number;
    windowY: number;
    confidence: number;
  } | null;
  modelUsed: string | null;
  usedFallbackModel: boolean;
  outsideTextTainted: boolean;
  reason: string;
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

export const DEFAULT_COWORK_INTERVAL_MS = 1500;
export const MIN_COWORK_INTERVAL_MS = 250;
export const MAX_COWORK_RING_FRAMES = 60;
export const COWORK_CAPTURE_WIDTH = 320;
export const COWORK_CAPTURE_HEIGHT = 180;
const MAX_TELEMETRY_LATENCY_SAMPLES = 1000;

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
const DEFAULT_OWN_APPS: readonly string[] = [
  "astra navi",
  "astra-navi",
  "astranavi",
  "ai-chan",
  "aichan",
];

export interface CoWorkingWindowMeta {
  app: string;
  title: string;
  appName?: string;
  processName?: string;
  windowTitle?: string;
  sourceApp?: string;
  windowId?: string;
  pid?: number;
  windowBounds?: PixelRect;
  desktopBounds?: { width: number; height: number };
  url?: string;
  path?: string;
  isPrivate?: boolean;
}

export interface CoWorkingWindowCaptureTarget {
  expectedApp: string;
  expectedTitle?: string;
  expectedWindowId?: string;
  expectedBounds?: PixelRect;
  desktopBounds?: { width: number; height: number };
  /**
   * Re-verifies atomically right before invoking the OS screenshot command that the live
   * foreground window still matches the permitted app/window and safety gates.
   */
  verifyStillForeground: () => Promise<boolean>;
  signal: AbortSignal;
}

export interface CoWorkingCaptureExecutionContext {
  signal: AbortSignal;
  /** True whenever `scope.apps` or `scope.titleIncludes` restricts observation to a specific window. */
  windowScoped: boolean;
  /** Permitted window identity, bounds, and atomic foreground verification hook. */
  windowTarget?: CoWorkingWindowCaptureTarget;
}

export interface WindowRegionCaptureRequest {
  file: string;
  expectedApp: string;
  expectedTitle?: string;
  expectedWindowId?: string;
  expectedBounds: PixelRect;
  desktopBounds?: { width: number; height: number };
  /** Optional live accessor read AFTER `verifyStillForeground()` so resized/moved bounds are honored. */
  getExpectedBounds?: () => PixelRect | undefined;
  /** Optional live accessor read AFTER `verifyStillForeground()` so refreshed window IDs are honored. */
  getExpectedWindowId?: () => string | undefined;
  verifyStillForeground?: () => Promise<boolean>;
  signal?: AbortSignal;
}

export interface WindowRegionCaptureResult {
  captured: boolean;
  abortedBeforeCapture: boolean;
  abortedReason?: CoWorkingSuppressionReason;
  captureMode: "window_scoped";
  requestedWindowId?: string;
  requestedBounds: PixelRect;
  commandUsed?: { program: string; args: readonly string[] };
  unavailableReason?: string;
}

export interface WindowScopedCapturePayload {
  png?: Buffer;
  rgba?: Uint8Array;
  width?: number;
  height?: number;
  app?: string;
  title?: string;
  appName?: string;
  processName?: string;
  windowTitle?: string;
  windowId?: string;
  sourceApp?: string;
  isPrivate?: boolean;
  abortedBeforeCapture?: boolean;
  abortedReason?: CoWorkingSuppressionReason;
}

export interface WindowScopedCaptureCommand {
  program: string;
  args: string[];
}

function normalizePositivePixelRect(rect: PixelRect | undefined): PixelRect | null {
  if (!rect) return null;
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

/**
 * Builds OS-native window-scoped capture commands strictly bounded to the permitted window ID
 * or live `{ x, y, width, height }` bounds — NEVER invoking whole-screen capture flags (`-f`,
 * `-window root`, bare `grim`, bare `screencapture`, or `VirtualScreen`).
 */
export function buildWindowScopedCaptureCommands(
  request: {
    file: string;
    expectedWindowId?: string;
    expectedBounds: PixelRect;
  },
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): WindowScopedCaptureCommand[] {
  const bounds = normalizePositivePixelRect(request.expectedBounds);
  if (!bounds) return [];
  const { x, y, width, height } = bounds;
  const winId = request.expectedWindowId?.trim() ?? "";

  if (platform === "darwin") {
    return [
      {
        program: "screencapture",
        args: ["-x", "-t", "png", "-R", `${x},${y},${width},${height}`, request.file],
      },
    ];
  }

  if (platform === "win32") {
    let psProgram: string;
    try {
      psProgram = windowsSystemProgram("powershell.exe", env);
    } catch {
      return [];
    }
    // Base64-encode dynamic output path so PowerShell never interpolates raw paths inside '...'.
    const outPathB64 = Buffer.from(request.file, "utf8").toString("base64");
    const isNumericHwnd = /^(?:0x[0-9a-fA-F]+|\d+)$/.test(winId);
    const script = isNumericHwnd
      ? [
          `$outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outPathB64}'))`,
          `Add-Type -AssemblyName System.Drawing`,
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AstraWinCap { [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags); }'`,
          `$bmp = New-Object System.Drawing.Bitmap(${width}, ${height})`,
          `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
          `$hdc = $g.GetHdc()`,
          `try { [void][AstraWinCap]::PrintWindow([IntPtr]::new([int64]${winId}), $hdc, 2) } finally { $g.ReleaseHdc($hdc); $g.Dispose() }`,
          `$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)`,
          `$bmp.Dispose()`,
        ].join("; ")
      : [
          `$outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${outPathB64}'))`,
          `Add-Type -AssemblyName System.Drawing`,
          `$bmp = New-Object System.Drawing.Bitmap(${width}, ${height})`,
          `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
          `try { $g.CopyFromScreen(${x}, ${y}, 0, 0, (New-Object System.Drawing.Size(${width}, ${height}))) } finally { $g.Dispose() }`,
          `$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)`,
          `$bmp.Dispose()`,
        ].join("; ");
    return [
      {
        program: psProgram,
        args: ["-NoProfile", "-NonInteractive", "-Command", script],
      },
    ];
  }

  const isWayland =
    (env["XDG_SESSION_TYPE"] ?? "").toLowerCase() === "wayland" ||
    Boolean(env["WAYLAND_DISPLAY"]) ||
    Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
    Boolean(env["SWAYSOCK"]);
  const display = env["DISPLAY"] ?? "";
  const isX11WindowId = /^0x[0-9a-fA-F]+$/i.test(winId);
  const commands: WindowScopedCaptureCommand[] = [];

  if (isWayland) {
    // Strictly bounded compositor region capture on wlroots (Sway/Hyprland) — never full screen.
    commands.push({
      program: "grim",
      args: ["-g", `${x},${y} ${width}x${height}`, request.file],
    });
    // Strictly active-window KDE capture (`-a`), NEVER fullscreen (`-f`).
    commands.push({
      program: "spectacle",
      args: ["-b", "-n", "-a", "-o", request.file],
    });
    if (display && isX11WindowId) {
      commands.push({
        program: "import",
        args: ["-window", winId, request.file],
      });
    }
    return commands;
  }

  if (isX11WindowId) {
    commands.push({
      program: "import",
      args: ["-window", winId, request.file],
    });
  }
  if (display) {
    commands.push({
      program: "ffmpeg",
      args: [
        "-y",
        "-f",
        "x11grab",
        "-video_size",
        `${width}x${height}`,
        "-i",
        `${display}+${x},${y}`,
        "-frames:v",
        "1",
        request.file,
      ],
    });
  }
  commands.push({
    program: "spectacle",
    args: ["-b", "-n", "-a", "-o", request.file],
  });
  return commands;
}

export interface CoWorkingPermittedScope {
  /** Allowed app names (case-insensitive normalized match). Empty/omitted = any non-private, non-game app. */
  apps?: readonly string[];
  /** Optional allowed window title substrings (case-insensitive). */
  titleIncludes?: readonly string[];
  /** Optional permitted capture region in pixel or normalized coords; outside motion is ignored. */
  permittedRegion?: VisualRect;
  /** Astra overlay / avatar exclusion rectangles masked out before tile scoring. */
  excludeRects?: readonly VisualRect[];
  /** App names belonging to Astra itself (never trigger self-alerts). */
  ownApps?: readonly string[];
}

export interface CoWorkingAccessibilityReadContext {
  frame: VideoFrameInput;
  changedRegion: PixelRect | null;
  changedRegionNormalized: NormalizedRect | null;
  tiled: TiledChangeAnalysis | null;
  signal: AbortSignal;
}

export interface CoWorkingAccessibilityReadResult {
  text?: string;
  controls?: readonly Control[];
  summary?: string;
}

export interface CoWorkingCroppedOcrContext {
  frame: VideoFrameInput;
  crop: PixelRect | null;
  cropNormalized: NormalizedRect | null;
  tiled: TiledChangeAnalysis | null;
  signal: AbortSignal;
}

export interface CoWorkingCroppedOcrResult {
  text: string;
  engine?: OcrEngine;
  ms?: number;
}

export interface CoWorkingExternalEvent {
  kind: "build_log" | "os_event" | "app_event";
  source: string;
  summary: string;
  app?: string;
  title?: string;
  path?: string;
  url?: string;
  atMs?: number;
  metadata?: Record<string, unknown>;
}

export type CoWorkingSuppressionReason =
  | "session_inactive"
  | "session_superseded"
  | "hands_off"
  | "vault_locked"
  | "private_window"
  | "protected_game_mode"
  | "excluded_overlay"
  | "outside_permitted_scope"
  | "metadata_conflict"
  | "governor_denied"
  | "irrelevant_periodic_animation";

export type CoWorkingSampleFrameResult =
  | VideoFrameInput
  | {
      frame: VideoFrameInput | null;
      unavailableReason?: string;
      ownedBuffer?: boolean;
      captureMode?: "whole_screen" | "window_scoped";
      abortedBeforeCapture?: boolean;
      abortedReason?: CoWorkingSuppressionReason;
      metadataConflict?: boolean;
      metadataConflictReason?: string;
      requestedBounds?: PixelRect;
      requestedWindowId?: string;
    }
  | null;

export type CoWorkingObservationKind =
  | "accessibility_read"
  | "cropped_ocr"
  | "tiled_signal"
  | "external_event";

export interface CoWorkingObservation {
  sessionId: string;
  atMs: number;
  followUpKind: CoWorkingObservationKind;
  app: string;
  title: string;
  text: string;
  controls?: readonly Control[];
  changedRegion: PixelRect | null;
  changedRegionNormalized: NormalizedRect | null;
  changeScore: number;
  reactionLatencyMs: number;
  outsideText: true;
  visualTaintTripped: boolean;
  externalEvent?: CoWorkingExternalEvent;
}

export interface CoWorkingTelemetrySnapshot {
  sessionActive: boolean;
  sessionId: string | null;
  startedAtMs: number | null;
  elapsedMs: number;
  intervalMs: number;
  frameSamplerConfigured: boolean;
  timerRunning: boolean;
  framesCaptured: number;
  captureUnavailableReason: string | null;
  surfaceCaptureSuspendedForGame: boolean;
  framesEvaluated: number;
  visualChangesFlagged: number;
  observationsEmitted: number;
  reactionLatencyMs: number[];
  medianReactionLatencyMs: number | null;
  p95ReactionLatencyMs: number | null;
  capturesSuppressedByPrivacy: number;
  capturesSuppressedByGameMode: number;
  capturesSuppressedByScope: number;
  wholeScreenRequests: number;
  windowScopedRequests: number;
  screenshotsRequested: number;
  discardedOutOfScopeCaptures: number;
  rejectedMetadataConflict: number;
  lateResultsDiscarded: number;
  excludedOverlayHits: number;
  periodicMotionSuppressed: number;
  a11yFollowUps: number;
  ocrFollowUps: number;
  /** Enforced invariant: co-working tiled detection NEVER issues automatic VLM calls. */
  vlmCallsIssued: 0;
  externalEventsProcessed: number;
  governorDenials: number;
}

export interface CoWorkingSessionStatus {
  active: boolean;
  sessionId: string | null;
  startedAtMs: number | null;
  intervalMs: number;
  frameSamplerConfigured: boolean;
  timerRunning: boolean;
  framesCaptured: number;
  captureUnavailableReason: string | null;
  scope: CoWorkingPermittedScope;
  surfaceCaptureSuspendedForGame: boolean;
  bufferedFrames: number;
  lastStopReason?: string;
}

export interface CoWorkingSampleOutcome {
  captured: boolean;
  changed: boolean;
  suppressed: boolean;
  suppressionReason?: CoWorkingSuppressionReason;
  discardedMidFlight?: boolean;
  emitted: boolean;
  observation?: CoWorkingObservation;
  tiled?: TiledChangeAnalysis;
}

export interface CoWorkingControllerOptions {
  resourceGovernor?: ResourceGovernor;
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined);
  antiCheatGuard?: AntiCheatBoundaryGuard | (() => AntiCheatBoundaryGuard | null | undefined);
  isHandsOff?: () => boolean;
  isLocked?: () => boolean;
  isProtectedGameActive?: () => boolean;
  skipApps?: () => readonly string[];
  getActiveWindowMeta?: () => Promise<CoWorkingWindowMeta | null> | CoWorkingWindowMeta | null;
  onVisualCapture?: (target: VisualCaptureTarget) => { tainted: boolean };
  onObservation?: (observation: CoWorkingObservation) => void;
  /** Injectable high-resolution clock in ms for deterministic reaction latency measurements. */
  nowMs?: () => number;
  /** Injectable wall clock in epoch ms for timestamps. */
  epochMs?: () => number;
}

export interface CoWorkingSessionStartOptions {
  /** Optional caller-supplied session identifier; randomly generated when omitted. */
  sessionId?: string;
  /** Sampling cadence in ms (default `1500`, minimum `250`). */
  intervalMs?: number;
  /** Permitted app/title/region scope plus Astra overlay/avatar `excludeRects`. */
  scope?: CoWorkingPermittedScope;
  /** Optional custom tiled change-detection tuning (defaults: `16x15` tiles, `>= 0.20`, `>= 2` adjacent). */
  tiled?: Omit<TiledChangeOptions, "excludeRects" | "permittedRegion">;
  /** Max RAM-only frames held in the rolling ring buffer (default `6`, min `2`). */
  maxFrames?: number;
  /** Optional periodic frame sampler. When omitted, frames are driven via `evaluateFrame()` / `sampleOnce()`. */
  sampleFrame?: (
    signal: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<CoWorkingSampleFrameResult>;
  /** Preferred event-first follow-up: fresh OS/app accessibility read when tiled change fires. */
  readAccessibility?: (
    ctx: CoWorkingAccessibilityReadContext,
  ) => Promise<CoWorkingAccessibilityReadResult | null>;
  /** Secondary follow-up: cropped OCR strictly over the changed region when a11y is unavailable/empty. */
  readCroppedOcr?: (ctx: CoWorkingCroppedOcrContext) => Promise<CoWorkingCroppedOcrResult | null>;
  /** Optional per-session observation callback (in addition to controller-level `onObservation`). */
  onObservation?: (observation: CoWorkingObservation) => void;
}

function normalizeAppToken(name: string): string {
  return name.trim().toLowerCase().replace(/\.(?:exe|app)$/i, "");
}

function collapseAppSeparators(token: string): string {
  return token.replace(/[\s_-]+/g, "");
}

const UNKNOWN_APP_IDENTITY_TOKENS = new Set([
  "unknown",
  "unknownapp",
  "none",
  "na",
  "null",
  "undefined",
]);

function isUnknownAppIdentity(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const collapsed = collapseAppSeparators(normalizeAppToken(trimmed)).replace(/[^a-z0-9]/g, "");
  return !collapsed || UNKNOWN_APP_IDENTITY_TOKENS.has(collapsed);
}

function isReverseDnsAppId(token: string): boolean {
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/i.test(token);
}

function appMatchesName(candidate: string, allowed: string): boolean {
  const c = normalizeAppToken(candidate);
  const a = normalizeAppToken(allowed);
  if (!c || !a) return false;
  if (c === a) return true;
  const cCollapsed = collapseAppSeparators(c);
  const aCollapsed = collapseAppSeparators(a);
  if (cCollapsed && cCollapsed === aCollapsed) return true;
  // Match reverse-DNS desktop IDs (e.g. "com.epicgames.unrealeditor" vs "unrealeditor" / "Unreal Editor")
  // strictly when one side is a reverse-DNS bundle ID and the other is a plain name (never match
  // arbitrary dotted filenames by shared extension like "calc.bin" vs "unreal.bin").
  if (isReverseDnsAppId(c) && !a.includes(".")) {
    const cTail = c.split(".").at(-1) ?? "";
    if (cTail && (cTail === a || collapseAppSeparators(cTail) === aCollapsed)) return true;
  }
  if (isReverseDnsAppId(a) && !c.includes(".")) {
    const aTail = a.split(".").at(-1) ?? "";
    if (aTail && (aTail === c || collapseAppSeparators(aTail) === cCollapsed)) return true;
  }
  return false;
}

function normalizeWindowTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function isTitleWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

function isBoundedTitleSubstring(longer: string, shorter: string): boolean {
  if (shorter.length < 3) return false;
  let idx = longer.indexOf(shorter);
  while (idx !== -1) {
    const before = idx > 0 ? longer[idx - 1] : undefined;
    const after = idx + shorter.length < longer.length ? longer[idx + shorter.length] : undefined;
    if (!isTitleWordChar(before) && !isTitleWordChar(after)) {
      return true;
    }
    idx = longer.indexOf(shorter, idx + 1);
  }
  return false;
}

function titlesCompatible(a: string, b: string): boolean {
  const na = normalizeWindowTitle(a);
  const nb = normalizeWindowTitle(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  if (na.length >= nb.length) {
    return isBoundedTitleSubstring(na, nb);
  }
  return isBoundedTitleSubstring(nb, na);
}

export interface CaptureProviderIdentityFields {
  app?: string;
  appName?: string;
  processName?: string;
  sourceApp?: string;
  title?: string;
  windowTitle?: string;
  windowId?: string;
  isPrivate?: boolean;
}

export interface CaptureProviderMetadataValidationResult {
  valid: boolean;
  conflict: boolean;
  reason?: string;
  canonicalApp?: string;
  canonicalTitle?: string;
  canonicalWindowId?: string;
}

function collectProviderAppFields(
  provider: CaptureProviderIdentityFields,
): Array<{ field: "app" | "appName" | "processName" | "sourceApp"; value: string }> {
  const out: Array<{ field: "app" | "appName" | "processName" | "sourceApp"; value: string }> = [];
  const entries: Array<["app" | "appName" | "processName" | "sourceApp", string | undefined]> = [
    ["app", provider.app],
    ["appName", provider.appName],
    ["processName", provider.processName],
    ["sourceApp", provider.sourceApp],
  ];
  for (const [field, raw] of entries) {
    if (typeof raw === "string" && raw.trim().length > 0) {
      out.push({ field, value: raw.trim() });
    }
  }
  return out;
}

function collectProviderTitleFields(
  provider: CaptureProviderIdentityFields,
): Array<{ field: "title" | "windowTitle"; value: string }> {
  const out: Array<{ field: "title" | "windowTitle"; value: string }> = [];
  if (typeof provider.title === "string" && provider.title.trim().length > 0) {
    out.push({ field: "title", value: provider.title.trim() });
  }
  if (typeof provider.windowTitle === "string" && provider.windowTitle.trim().length > 0) {
    out.push({ field: "windowTitle", value: provider.windowTitle.trim() });
  }
  return out;
}

/**
 * Validates all application-identity metadata returned by a custom capture provider or frame source
 * (`app`, `appName`, `processName`, `sourceApp`, `title`, `windowTitle`, `windowId`) for:
 * 1. Internal consistency across every supplied identity field,
 * 2. Presence of verified non-unknown identity whenever app-restricted observation is enabled,
 * 3. Agreement with the permitted application/title scope, and
 * 4. Agreement with pre-capture and post-capture authoritative foreground window snapshots.
 *
 * Fails closed on ANY conflict, contradiction, spoofing, or missing restricted identity.
 */
export function validateCaptureProviderMetadata(options: {
  provider: CaptureProviderIdentityFields;
  scope?: CoWorkingPermittedScope;
  preCaptureMeta?: CoWorkingWindowMeta | null;
  postCaptureMeta?: CoWorkingWindowMeta | null;
  requireProviderIdentity?: boolean;
  requirePostCaptureLiveMeta?: boolean;
}): CaptureProviderMetadataValidationResult {
  const {
    provider,
    scope,
    preCaptureMeta = null,
    postCaptureMeta = null,
    requireProviderIdentity = false,
    requirePostCaptureLiveMeta = false,
  } = options;

  const appFields = collectProviderAppFields(provider);
  const titleFields = collectProviderTitleFields(provider);
  const providerWindowId =
    typeof provider.windowId === "string" && provider.windowId.trim().length > 0
      ? provider.windowId.trim()
      : undefined;

  // 1. Reject explicit unknown/sentinel app identity fields (e.g. appName: "unknown" or processName: "n/a").
  for (const entry of appFields) {
    if (isUnknownAppIdentity(entry.value)) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider returned unknown application identity in "${entry.field}" ("${entry.value}").`,
      };
    }
  }

  // 2. Internal consistency across all app-identity fields returned by the provider.
  for (let i = 0; i < appFields.length; i += 1) {
    const a = appFields[i];
    if (!a) continue;
    for (let j = i + 1; j < appFields.length; j += 1) {
      const b = appFields[j];
      if (!b) continue;
      if (!appMatchesName(a.value, b.value)) {
        return {
          valid: false,
          conflict: true,
          reason: `Capture provider returned conflicting app metadata: ${a.field}="${a.value}" contradicts ${b.field}="${b.value}".`,
        };
      }
    }
  }

  // 3. Internal consistency across title & windowTitle returned by the provider.
  const t0 = titleFields[0];
  const t1 = titleFields[1];
  if (t0 && t1) {
    if (!titlesCompatible(t0.value, t1.value)) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider returned conflicting window titles: ${t0.field}="${t0.value}" contradicts ${t1.field}="${t1.value}".`,
      };
    }
  }

  const allowedApps = scope?.apps && scope.apps.length > 0 ? scope.apps : null;
  const titleIncludes =
    scope?.titleIncludes && scope.titleIncludes.length > 0 ? scope.titleIncludes : null;
  const appRestricted = Boolean(requireProviderIdentity || allowedApps);

  // 4. Missing provider app identity while restricted to an application -> fail closed!
  if (appRestricted && appFields.length === 0) {
    return {
      valid: false,
      conflict: true,
      reason: "Capture provider omitted application identity while application-restricted observation is active.",
    };
  }
  if (titleIncludes && titleFields.length === 0) {
    return {
      valid: false,
      conflict: true,
      reason: "Capture provider omitted window title while title-restricted observation is active.",
    };
  }

  // 5. Post-capture foreground window must remain known when adapter-backed app-restricted capture runs.
  if (requirePostCaptureLiveMeta && (!postCaptureMeta || isUnknownAppIdentity(postCaptureMeta.app))) {
    return {
      valid: false,
      conflict: true,
      reason: "Post-capture foreground application became unknown during restricted capture.",
    };
  }

  // 6. Pre-capture vs post-capture foreground window continuity check.
  if (preCaptureMeta && postCaptureMeta) {
    if (
      !isUnknownAppIdentity(preCaptureMeta.app) &&
      !isUnknownAppIdentity(postCaptureMeta.app) &&
      !appMatchesName(preCaptureMeta.app, postCaptureMeta.app)
    ) {
      return {
        valid: false,
        conflict: true,
        reason: `Foreground application changed during capture: pre-capture="${preCaptureMeta.app}" vs post-capture="${postCaptureMeta.app}".`,
      };
    }
    const preWinId = preCaptureMeta.windowId?.trim();
    const postWinId = postCaptureMeta.windowId?.trim();
    if (preWinId && postWinId && preWinId !== postWinId) {
      return {
        valid: false,
        conflict: true,
        reason: `Foreground windowId changed during capture: pre-capture="${preWinId}" vs post-capture="${postWinId}".`,
      };
    }
  }

  // 7. Validate every provider identity field against BOTH pre-capture and post-capture foreground snapshots.
  const snapshots: Array<{ phase: "pre-capture" | "post-capture"; meta: CoWorkingWindowMeta }> = [];
  if (preCaptureMeta) snapshots.push({ phase: "pre-capture", meta: preCaptureMeta });
  if (postCaptureMeta) snapshots.push({ phase: "post-capture", meta: postCaptureMeta });

  for (const { phase, meta: fg } of snapshots) {
    if (!isUnknownAppIdentity(fg.app)) {
      for (const entry of appFields) {
        if (!appMatchesName(entry.value, fg.app)) {
          return {
            valid: false,
            conflict: true,
            reason: `Capture provider ${entry.field}="${entry.value}" conflicts with ${phase} foreground app "${fg.app}".`,
          };
        }
      }
    }
    const fgWindowId = fg.windowId?.trim();
    if (providerWindowId && fgWindowId && providerWindowId !== fgWindowId) {
      return {
        valid: false,
        conflict: true,
        reason: `Capture provider windowId="${providerWindowId}" conflicts with ${phase} foreground windowId "${fgWindowId}".`,
      };
    }
    if (fg.title && fg.title.trim().length > 0) {
      for (const tEntry of titleFields) {
        if (!titlesCompatible(tEntry.value, fg.title)) {
          return {
            valid: false,
            conflict: true,
            reason: `Capture provider ${tEntry.field}="${tEntry.value}" conflicts with ${phase} foreground title "${fg.title}".`,
          };
        }
      }
    }
  }

  // 8. Validate every provider identity field against the permitted application/title scope.
  if (allowedApps) {
    for (const entry of appFields) {
      if (!allowedApps.some((allowed) => appMatchesName(entry.value, allowed))) {
        const hasConflictContext =
          snapshots.length > 0 || appFields.length > 1 || entry.field !== "app";
        return {
          valid: false,
          conflict: hasConflictContext,
          reason: `Capture provider ${entry.field}="${entry.value}" is outside permitted app scope.`,
        };
      }
    }
  }
  if (titleIncludes) {
    for (const tEntry of titleFields) {
      const lower = tEntry.value.toLowerCase();
      if (!titleIncludes.some((sub) => sub.trim() && lower.includes(sub.trim().toLowerCase()))) {
        const hasConflictContext =
          snapshots.length > 0 || titleFields.length > 1 || tEntry.field !== "title";
        return {
          valid: false,
          conflict: hasConflictContext,
          reason: `Capture provider ${tEntry.field}="${tEntry.value}" is outside permitted title scope.`,
        };
      }
    }
  }

  const canonicalApp =
    appFields[0]?.value ??
    (postCaptureMeta && !isUnknownAppIdentity(postCaptureMeta.app) ? postCaptureMeta.app.trim() : undefined) ??
    (preCaptureMeta && !isUnknownAppIdentity(preCaptureMeta.app) ? preCaptureMeta.app.trim() : undefined);
  const canonicalTitle =
    titleFields[0]?.value ??
    (postCaptureMeta?.title?.trim() || undefined) ??
    (preCaptureMeta?.title?.trim() || undefined);
  const canonicalWindowId =
    providerWindowId ??
    (postCaptureMeta?.windowId?.trim() || undefined) ??
    (preCaptureMeta?.windowId?.trim() || undefined);

  return {
    valid: true,
    conflict: false,
    ...(canonicalApp ? { canonicalApp } : {}),
    ...(canonicalTitle ? { canonicalTitle } : {}),
    ...(canonicalWindowId ? { canonicalWindowId } : {}),
  };
}

export function computeLatencyPercentile(
  samples: readonly number[],
  percentile: number,
): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  if (percentile === 50) {
    const mid = Math.floor(sorted.length / 2);
    const val =
      sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
    return Number(val.toFixed(3));
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Number((sorted[idx] ?? 0).toFixed(3));
}

/**
 * Explicit foreground co-working session controller built on `VideoBufferWatch` (tiled mode)
 * and gated by `ResourceGovernor`, `ExclusionPolicy`, Hands-Off, vault lock, and protected
 * Game Mode.
 *
 * Hard invariants:
 * - Zero background activity until `startSession()` is explicitly invoked; zero idle inference.
 * - Non-overlapping sampler honoring `1,500 ms` default / `250 ms` minimum cadence.
 * - RAM-only pixel buffers zeroed immediately on `stopSession()`, eviction, or privacy/game trigger.
 * - Double privacy/safety gate: checks private windows, Hands-Off, vault lock, and protected
 *   Game Mode BOTH before capture AND again right before emitting any async observation result.
 * - Protected Game Mode completely suspends surface capture (`0` captures / `0` VLM calls) while
 *   continuing to process permitted external event streams (e.g., build logs).
 * - Prefers OS/accessibility reads first, then ResourceGovernor-gated cropped OCR; NEVER issues
 *   automatic full-screen VLM calls (`vlmCallsIssued === 0`).
 */
export class CoWorkingSessionController {
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly exclusionPolicySource?:
    | ExclusionPolicy
    | (() => ExclusionPolicy | null | undefined);
  private fallbackExclusionPolicy: ExclusionPolicy | null = null;
  private readonly antiCheatGuardSource?:
    | AntiCheatBoundaryGuard
    | (() => AntiCheatBoundaryGuard | null | undefined);
  private readonly isHandsOffCb?: () => boolean;
  private readonly isLockedCb?: () => boolean;
  private readonly isProtectedGameCb?: () => boolean;
  private readonly skipAppsCb?: () => readonly string[];
  private readonly getActiveWindowMetaCb?: () =>
    | Promise<CoWorkingWindowMeta | null>
    | CoWorkingWindowMeta
    | null;
  private readonly onVisualCaptureCb?: (target: VisualCaptureTarget) => { tainted: boolean };
  private readonly onObservationCb?: (observation: CoWorkingObservation) => void;
  private readonly nowMs: () => number;
  private readonly epochMs: () => number;

  private active = false;
  private sessionId: string | null = null;
  private sessionGeneration = 0;
  private startedAtMs: number | null = null;
  private lastElapsedMs = 0;
  private lastStopReason: string | null = null;
  private intervalMs = DEFAULT_COWORK_INTERVAL_MS;
  private scope: CoWorkingPermittedScope = {};
  private videoBuffer: VideoBufferWatch | null = null;
  private sampleFrameFn:
    | ((
        signal: AbortSignal,
        context?: CoWorkingCaptureExecutionContext,
      ) => Promise<CoWorkingSampleFrameResult>)
    | null = null;
  private readAccessibilityFn:
    | ((ctx: CoWorkingAccessibilityReadContext) => Promise<CoWorkingAccessibilityReadResult | null>)
    | null = null;
  private readCroppedOcrFn:
    | ((ctx: CoWorkingCroppedOcrContext) => Promise<CoWorkingCroppedOcrResult | null>)
    | null = null;
  private sessionOnObservationCb: ((observation: CoWorkingObservation) => void) | null = null;

  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly activeAborts = new Set<AbortController>();

  // Live telemetry counters
  private surfaceCaptureSuspendedForGame = false;
  private framesCaptured = 0;
  private captureUnavailableReason: string | null = null;
  private framesEvaluated = 0;
  private visualChangesFlagged = 0;
  private observationsEmitted = 0;
  private reactionLatencyMsSamples: number[] = [];
  private capturesSuppressedByPrivacy = 0;
  private capturesSuppressedByGameMode = 0;
  private capturesSuppressedByScope = 0;
  private wholeScreenRequests = 0;
  private windowScopedRequests = 0;
  private discardedOutOfScopeCaptures = 0;
  private rejectedMetadataConflict = 0;
  private lateResultsDiscarded = 0;
  private excludedOverlayHits = 0;
  private periodicMotionSuppressed = 0;
  private a11yFollowUps = 0;
  private ocrFollowUps = 0;
  private externalEventsProcessed = 0;
  private governorDenials = 0;
  private lastEmittedTextNormalized = "";
  private lastEmittedControlsSig = "";

  constructor(options: CoWorkingControllerOptions = {}) {
    this.resourceGovernor = options.resourceGovernor;
    this.exclusionPolicySource = options.exclusionPolicy;
    this.antiCheatGuardSource = options.antiCheatGuard;
    this.isHandsOffCb = options.isHandsOff;
    this.isLockedCb = options.isLocked;
    this.isProtectedGameCb = options.isProtectedGameActive;
    this.skipAppsCb = options.skipApps;
    this.getActiveWindowMetaCb = options.getActiveWindowMeta;
    this.onVisualCaptureCb = options.onVisualCapture;
    this.onObservationCb = options.onObservation;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.epochMs = options.epochMs ?? (() => Date.now());
  }

  private resolveExclusionPolicy(): ExclusionPolicy {
    const provided =
      typeof this.exclusionPolicySource === "function"
        ? this.exclusionPolicySource()
        : this.exclusionPolicySource;
    if (provided) return provided;
    this.fallbackExclusionPolicy ??= new ExclusionPolicy();
    return this.fallbackExclusionPolicy;
  }

  private resolveAntiCheatGuard(): AntiCheatBoundaryGuard | null {
    const guard =
      typeof this.antiCheatGuardSource === "function"
        ? this.antiCheatGuardSource()
        : this.antiCheatGuardSource;
    return guard ?? null;
  }

  private isHandsOff(): boolean {
    return this.isHandsOffCb?.() === true;
  }

  private isLocked(): boolean {
    return this.isLockedCb?.() === true;
  }

  private isProtectedGame(targetApp?: string, extraApps?: readonly string[]): boolean {
    if (this.isProtectedGameCb?.() === true) return true;
    const guard = this.resolveAntiCheatGuard();
    if (guard?.isVirtualHidLocked() === true) return true;
    if (targetApp && classifyProtectedGame(targetApp).protected) return true;
    if (extraApps) {
      for (const app of extraApps) {
        if (app && classifyProtectedGame(app).protected) return true;
      }
    }
    return false;
  }

  private isWindowPrivate(meta: CoWorkingWindowMeta): boolean {
    if (meta.isPrivate === true) return true;
    const appCandidates = collectProviderAppFields(meta).map((e) => e.value);
    const titleCandidates = collectProviderTitleFields(meta).map((e) => e.value);
    const skipList = this.skipAppsCb?.() ?? [];
    for (const app of appCandidates) {
      if (isPrivateAppName(app)) return true;
      if (skipList.some((skip) => appMatchesName(app, skip))) return true;
    }
    for (const title of titleCandidates) {
      if (isPrivateWindowTitle(title) || isBankingWindowTitle(title)) return true;
    }
    const policy = this.resolveExclusionPolicy();
    if (
      policy.isExcluded({
        app: meta.app,
        title: meta.title,
        ...(meta.url ? { url: meta.url } : {}),
        ...(meta.path ? { path: meta.path } : {}),
      })
    ) {
      return true;
    }
    for (const app of appCandidates) {
      if (app === meta.app) continue;
      if (
        policy.isExcluded({
          app,
          title: meta.title,
          ...(meta.url ? { url: meta.url } : {}),
          ...(meta.path ? { path: meta.path } : {}),
        })
      ) {
        return true;
      }
    }
    for (const title of titleCandidates) {
      if (title === meta.title) continue;
      if (
        policy.isExcluded({
          app: meta.app,
          title,
          ...(meta.url ? { url: meta.url } : {}),
          ...(meta.path ? { path: meta.path } : {}),
        })
      ) {
        return true;
      }
    }
    return false;
  }

  private isOwnApp(app: string): boolean {
    const own = this.scope.ownApps && this.scope.ownApps.length > 0
      ? this.scope.ownApps
      : DEFAULT_OWN_APPS;
    return own.some((name) => appMatchesName(app, name));
  }

  private hasExplicitWindowScope(): boolean {
    return (
      (this.scope.apps !== undefined && this.scope.apps.length > 0) ||
      (this.scope.titleIncludes !== undefined && this.scope.titleIncludes.length > 0)
    );
  }

  private hasKnownWindowIdentityForScope(
    meta: CoWorkingWindowMeta | null,
  ): meta is CoWorkingWindowMeta {
    if (!meta) return false;
    if (this.scope.apps && this.scope.apps.length > 0 && !meta.app.trim()) {
      return false;
    }
    if (this.scope.titleIncludes && this.scope.titleIncludes.length > 0 && !meta.title.trim()) {
      return false;
    }
    return true;
  }

  private isWindowInPermittedScope(meta: CoWorkingWindowMeta): boolean {
    const allowedApps = this.scope.apps;
    if (allowedApps && allowedApps.length > 0) {
      if (!allowedApps.some((allowed) => appMatchesName(meta.app, allowed))) {
        return false;
      }
    }
    const titleIncludes = this.scope.titleIncludes;
    if (titleIncludes && titleIncludes.length > 0) {
      const lowerTitle = meta.title.toLowerCase();
      if (!titleIncludes.some((sub) => sub.trim() && lowerTitle.includes(sub.trim().toLowerCase()))) {
        return false;
      }
    }
    return true;
  }

  private resetTelemetry(): void {
    this.lastElapsedMs = 0;
    this.surfaceCaptureSuspendedForGame = this.isProtectedGame();
    this.framesCaptured = 0;
    this.captureUnavailableReason = null;
    this.framesEvaluated = 0;
    this.visualChangesFlagged = 0;
    this.observationsEmitted = 0;
    this.reactionLatencyMsSamples = [];
    this.capturesSuppressedByPrivacy = 0;
    this.capturesSuppressedByGameMode = 0;
    this.capturesSuppressedByScope = 0;
    this.wholeScreenRequests = 0;
    this.windowScopedRequests = 0;
    this.discardedOutOfScopeCaptures = 0;
    this.rejectedMetadataConflict = 0;
    this.lateResultsDiscarded = 0;
    this.excludedOverlayHits = 0;
    this.periodicMotionSuppressed = 0;
    this.a11yFollowUps = 0;
    this.ocrFollowUps = 0;
    this.externalEventsProcessed = 0;
    this.governorDenials = 0;
    this.lastEmittedTextNormalized = "";
    this.lastEmittedControlsSig = "";
  }

  private recordReactionLatency(latencyMs: number): void {
    const clean = Math.max(0, Number(latencyMs.toFixed(3)));
    this.reactionLatencyMsSamples.push(clean);
    if (this.reactionLatencyMsSamples.length > MAX_TELEMETRY_LATENCY_SAMPLES) {
      this.reactionLatencyMsSamples.shift();
    }
  }

  private clearRamBuffers(): void {
    this.videoBuffer?.clear();
  }

  private abortAllInFlight(): void {
    for (const ctrl of this.activeAborts) {
      ctrl.abort();
    }
    this.activeAborts.clear();
  }

  private isGenerationLive(gen: number, signal: AbortSignal): boolean {
    return (
      this.active &&
      this.videoBuffer !== null &&
      this.sessionId !== null &&
      gen === this.sessionGeneration &&
      !signal.aborted
    );
  }

  /**
   * Starts an explicit foreground co-working session with tiled visual change detection,
   * permitted scope, Astra overlay exclusion rects, and non-overlapping sampling cadence.
   */
  startSession(options: CoWorkingSessionStartOptions = {}): CoWorkingSessionStatus {
    this.stopSession("restart");

    this.sessionGeneration += 1;
    this.active = true;
    this.lastStopReason = null;
    this.sessionId = options.sessionId?.trim() || `cowork-${randomUUID()}`;
    this.startedAtMs = this.epochMs();
    const rawInterval = options.intervalMs ?? DEFAULT_COWORK_INTERVAL_MS;
    this.intervalMs = Number.isFinite(rawInterval)
      ? Math.max(MIN_COWORK_INTERVAL_MS, Math.trunc(rawInterval))
      : DEFAULT_COWORK_INTERVAL_MS;

    const scope: CoWorkingPermittedScope = {
      ...(options.scope?.apps ? { apps: [...options.scope.apps] } : {}),
      ...(options.scope?.titleIncludes ? { titleIncludes: [...options.scope.titleIncludes] } : {}),
      ...(options.scope?.permittedRegion
        ? { permittedRegion: { ...options.scope.permittedRegion } }
        : {}),
      ...(options.scope?.excludeRects
        ? { excludeRects: options.scope.excludeRects.map((r) => ({ ...r })) }
        : {}),
      ...(options.scope?.ownApps ? { ownApps: [...options.scope.ownApps] } : {}),
    };
    this.scope = scope;
    this.sampleFrameFn = options.sampleFrame ?? null;
    this.readAccessibilityFn = options.readAccessibility ?? null;
    this.readCroppedOcrFn = options.readCroppedOcr ?? null;
    this.sessionOnObservationCb = options.onObservation ?? null;

    const requestedMaxFrames =
      options.maxFrames !== undefined && Number.isFinite(options.maxFrames)
        ? Math.trunc(options.maxFrames)
        : 6;
    const boundedMaxFrames = Math.min(MAX_COWORK_RING_FRAMES, Math.max(2, requestedMaxFrames));

    this.videoBuffer = new VideoBufferWatch({
      maxFrames: boundedMaxFrames,
      mode: "tiled",
      clearOnPrivate: true,
      tiled: {
        tileWidth: options.tiled?.tileWidth ?? DEFAULT_TILED_TILE_WIDTH,
        tileHeight: options.tiled?.tileHeight ?? DEFAULT_TILED_TILE_HEIGHT,
        ...(options.tiled?.tileCols !== undefined ? { tileCols: options.tiled.tileCols } : {}),
        ...(options.tiled?.tileRows !== undefined ? { tileRows: options.tiled.tileRows } : {}),
        tileChangeThreshold:
          options.tiled?.tileChangeThreshold ?? DEFAULT_TILED_CHANGE_THRESHOLD,
        minAdjacentTiles: options.tiled?.minAdjacentTiles ?? DEFAULT_TILED_MIN_ADJACENT_TILES,
        connectivity: options.tiled?.connectivity ?? 4,
        ...(scope.excludeRects ? { excludeRects: scope.excludeRects } : {}),
        ...(scope.permittedRegion ? { permittedRegion: scope.permittedRegion } : {}),
      },
    });

    this.resetTelemetry();
    this.resourceGovernor?.admitCoWorkingTiledDetectorSentinel();

    if (this.sampleFrameFn) {
      this.timer = setInterval(() => {
        if (this.inFlight || !this.active) return;
        void this.sampleOnce();
      }, this.intervalMs);
      this.timer.unref();
    }

    return this.getStatus();
  }

  /**
   * Stops the active foreground co-working session immediately, aborts any in-flight follow-up,
   * zeroes and discards all RAM frame buffers, and returns the final telemetry snapshot.
   */
  stopSession(reason = "stopped"): CoWorkingTelemetrySnapshot {
    this.lastStopReason = reason;
    if (this.startedAtMs !== null) {
      this.lastElapsedMs = Math.max(0, this.epochMs() - this.startedAtMs);
    }
    this.sessionGeneration += 1;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortAllInFlight();
    this.inFlight = false;
    this.clearRamBuffers();
    this.sampleFrameFn = null;
    this.readAccessibilityFn = null;
    this.readCroppedOcrFn = null;
    this.sessionOnObservationCb = null;
    this.lastEmittedTextNormalized = "";
    this.lastEmittedControlsSig = "";
    const snap = this.getTelemetry();
    this.videoBuffer = null;
    this.sessionId = null;
    this.startedAtMs = null;
    return snap;
  }

  /** Dynamically updates Astra overlay / avatar exclusion rects on the live tiled detector. */
  setExcludeRects(excludeRects: readonly VisualRect[]): void {
    const copied = excludeRects.map((r) => ({ ...r }));
    this.scope = { ...this.scope, excludeRects: copied };
    this.videoBuffer?.setExcludeRects(copied);
  }

  /** Dynamically updates the permitted region of interest on the live tiled detector. */
  setPermittedRegion(permittedRegion: VisualRect | undefined): void {
    this.scope = {
      ...this.scope,
      ...(permittedRegion ? { permittedRegion: { ...permittedRegion } } : {}),
    };
    if (!permittedRegion) {
      delete this.scope.permittedRegion;
    }
    this.videoBuffer?.setPermittedRegion(permittedRegion ? { ...permittedRegion } : undefined);
  }

  /**
   * Immediately purges & zeroes RAM frame buffers and aborts any in-flight follow-up when
   * Hands-Off, vault lock, private window, or Game Mode activates asynchronously.
   */
  notifySafetyStateChanged(): void {
    if (this.isHandsOff() || this.isLocked() || this.isProtectedGame()) {
      this.clearRamBuffers();
      this.abortAllInFlight();
      if (this.isProtectedGame()) {
        this.surfaceCaptureSuspendedForGame = true;
      }
    } else {
      this.surfaceCaptureSuspendedForGame = false;
    }
  }

  getStatus(): CoWorkingSessionStatus {
    return {
      active: this.active,
      sessionId: this.sessionId,
      startedAtMs: this.startedAtMs,
      intervalMs: this.intervalMs,
      frameSamplerConfigured: this.sampleFrameFn !== null,
      timerRunning: this.active && this.timer !== null,
      framesCaptured: this.framesCaptured,
      captureUnavailableReason: this.captureUnavailableReason,
      scope: {
        ...(this.scope.apps ? { apps: [...this.scope.apps] } : {}),
        ...(this.scope.titleIncludes ? { titleIncludes: [...this.scope.titleIncludes] } : {}),
        ...(this.scope.permittedRegion
          ? { permittedRegion: { ...this.scope.permittedRegion } }
          : {}),
        ...(this.scope.excludeRects
          ? { excludeRects: this.scope.excludeRects.map((r) => ({ ...r })) }
          : {}),
        ...(this.scope.ownApps ? { ownApps: [...this.scope.ownApps] } : {}),
      },
      surfaceCaptureSuspendedForGame: this.surfaceCaptureSuspendedForGame || this.isProtectedGame(),
      bufferedFrames: this.videoBuffer?.size ?? 0,
      ...(this.lastStopReason && !this.active ? { lastStopReason: this.lastStopReason } : {}),
    };
  }

  getTelemetry(): CoWorkingTelemetrySnapshot {
    const elapsedMs =
      this.active && this.startedAtMs !== null
        ? Math.max(0, this.epochMs() - this.startedAtMs)
        : this.lastElapsedMs;
    return {
      sessionActive: this.active,
      sessionId: this.sessionId,
      startedAtMs: this.startedAtMs,
      elapsedMs,
      intervalMs: this.intervalMs,
      frameSamplerConfigured: this.sampleFrameFn !== null,
      timerRunning: this.active && this.timer !== null,
      framesCaptured: this.framesCaptured,
      captureUnavailableReason: this.captureUnavailableReason,
      surfaceCaptureSuspendedForGame: this.surfaceCaptureSuspendedForGame || this.isProtectedGame(),
      framesEvaluated: this.framesEvaluated,
      visualChangesFlagged: this.visualChangesFlagged,
      observationsEmitted: this.observationsEmitted,
      reactionLatencyMs: [...this.reactionLatencyMsSamples],
      medianReactionLatencyMs: computeLatencyPercentile(this.reactionLatencyMsSamples, 50),
      p95ReactionLatencyMs: computeLatencyPercentile(this.reactionLatencyMsSamples, 95),
      capturesSuppressedByPrivacy: this.capturesSuppressedByPrivacy,
      capturesSuppressedByGameMode: this.capturesSuppressedByGameMode,
      capturesSuppressedByScope: this.capturesSuppressedByScope,
      wholeScreenRequests: this.wholeScreenRequests,
      windowScopedRequests: this.windowScopedRequests,
      screenshotsRequested: this.wholeScreenRequests + this.windowScopedRequests,
      discardedOutOfScopeCaptures: this.discardedOutOfScopeCaptures,
      rejectedMetadataConflict: this.rejectedMetadataConflict,
      lateResultsDiscarded: this.lateResultsDiscarded,
      excludedOverlayHits: this.excludedOverlayHits,
      periodicMotionSuppressed: this.periodicMotionSuppressed,
      a11yFollowUps: this.a11yFollowUps,
      ocrFollowUps: this.ocrFollowUps,
      vlmCallsIssued: 0,
      externalEventsProcessed: this.externalEventsProcessed,
      governorDenials: this.governorDenials,
    };
  }

  /**
   * Executes one non-overlapping capture + tiled change evaluation cycle.
   * Checks Gate 1 (Hands-Off, vault lock, protected Game Mode, active window privacy/scope)
   * BEFORE calling `sampleFrame()` so `0` captures ever occur on private or game surfaces.
   */
  async sampleOnce(): Promise<CoWorkingSampleOutcome> {
    if (!this.active || !this.videoBuffer) {
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: "session_inactive",
        emitted: false,
      };
    }
    if (this.inFlight) {
      return { captured: false, changed: false, suppressed: false, emitted: false };
    }
    this.inFlight = true;
    const gen = this.sessionGeneration;
    const abort = new AbortController();
    this.activeAborts.add(abort);
    try {
      // GATE 1a (Pre-Capture): enforce Hands-Off, lock, Game Mode, privacy, and strict
      // application-scoped foreground identity BEFORE sampling (fail closed on unknown app!).
      const preGate = await this.checkGate(null, false, true);
      if (!this.isGenerationLive(gen, abort.signal)) {
        this.clearRamBuffers();
        this.lateResultsDiscarded += 1;
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
        };
      }
      if (!preGate.allowed) {
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: preGate.reason,
          emitted: false,
        };
      }
      if (!this.sampleFrameFn) {
        return { captured: false, changed: false, suppressed: false, emitted: false };
      }

      const explicitScope = this.hasExplicitWindowScope();
      let preCaptureAbortReason: CoWorkingSuppressionReason | null = null;
      const expectedApp = preGate.liveMeta?.app ?? "";
      const expectedWindowId = preGate.liveMeta?.windowId;
      const windowTarget: CoWorkingWindowCaptureTarget = {
        expectedApp,
        ...(preGate.liveMeta?.title ? { expectedTitle: preGate.liveMeta.title } : {}),
        ...(expectedWindowId ? { expectedWindowId } : {}),
        ...(preGate.liveMeta?.windowBounds
          ? { expectedBounds: { ...preGate.liveMeta.windowBounds } }
          : {}),
        ...(preGate.liveMeta?.desktopBounds
          ? { desktopBounds: { ...preGate.liveMeta.desktopBounds } }
          : {}),
        verifyStillForeground: () => verifyStillForeground(),
        signal: abort.signal,
      };
      const verifyStillForeground = async (): Promise<boolean> => {
        if (!this.isGenerationLive(gen, abort.signal)) {
          preCaptureAbortReason = "session_superseded";
          return false;
        }
        if (this.isHandsOff()) {
          this.clearRamBuffers();
          preCaptureAbortReason = "hands_off";
          return false;
        }
        if (this.isLocked()) {
          this.clearRamBuffers();
          preCaptureAbortReason = "vault_locked";
          return false;
        }
        if (this.isProtectedGame()) {
          this.surfaceCaptureSuspendedForGame = true;
          this.clearRamBuffers();
          preCaptureAbortReason = "protected_game_mode";
          return false;
        }
        const freshMeta = this.getActiveWindowMetaCb
          ? await Promise.resolve(this.getActiveWindowMetaCb()).catch(() => null)
          : null;
        if (!this.isGenerationLive(gen, abort.signal)) {
          preCaptureAbortReason = "session_superseded";
          return false;
        }
        if (freshMeta) {
          if (this.isProtectedGame(freshMeta.app)) {
            this.surfaceCaptureSuspendedForGame = true;
            this.clearRamBuffers();
            preCaptureAbortReason = "protected_game_mode";
            return false;
          }
          if (this.isWindowPrivate(freshMeta)) {
            this.clearRamBuffers();
            preCaptureAbortReason = "private_window";
            return false;
          }
          if (this.isOwnApp(freshMeta.app)) {
            preCaptureAbortReason = "excluded_overlay";
            return false;
          }
          if (
            explicitScope &&
            (!this.hasKnownWindowIdentityForScope(freshMeta) || !this.isWindowInPermittedScope(freshMeta))
          ) {
            preCaptureAbortReason = "outside_permitted_scope";
            return false;
          }
          if (explicitScope && expectedApp && !appMatchesName(freshMeta.app, expectedApp)) {
            preCaptureAbortReason = "outside_permitted_scope";
            return false;
          }
          if (
            explicitScope &&
            expectedWindowId &&
            freshMeta.windowId &&
            freshMeta.windowId !== expectedWindowId
          ) {
            preCaptureAbortReason = "outside_permitted_scope";
            return false;
          }
          if (freshMeta.windowBounds) {
            windowTarget.expectedBounds = { ...freshMeta.windowBounds };
          }
          if (freshMeta.desktopBounds) {
            windowTarget.desktopBounds = { ...freshMeta.desktopBounds };
          }
          if (freshMeta.windowId) {
            windowTarget.expectedWindowId = freshMeta.windowId;
          }
          return true;
        }
        if (explicitScope) {
          preCaptureAbortReason = "outside_permitted_scope";
          return false;
        }
        return true;
      };
      const captureContext: CoWorkingCaptureExecutionContext = {
        signal: abort.signal,
        windowScoped: explicitScope,
        windowTarget,
      };

      const sampled = await this.sampleFrameFn(abort.signal, captureContext);
      let frame: VideoFrameInput | null = null;
      let ownedBuffer = false;
      if (sampled && "frame" in sampled) {
        if (sampled.metadataConflict === true) {
          sampled.frame?.luma.fill(0);
          if (sampled.captureMode === "window_scoped") {
            this.windowScopedRequests += 1;
          } else if (sampled.captureMode === "whole_screen") {
            this.wholeScreenRequests += 1;
          }
          if (sampled.metadataConflictReason || sampled.unavailableReason) {
            this.captureUnavailableReason = withoutSecrets(
              sampled.metadataConflictReason ?? sampled.unavailableReason ?? "",
            ).slice(0, 240);
          }
          this.rejectedMetadataConflict += 1;
          this.capturesSuppressedByScope += 1;
          this.discardedOutOfScopeCaptures += 1;
          return {
            captured: false,
            changed: false,
            suppressed: true,
            suppressionReason: "metadata_conflict",
            discardedMidFlight: true,
            emitted: false,
          };
        }
        if (sampled.abortedBeforeCapture === true) {
          const reason = sampled.abortedReason ?? preCaptureAbortReason ?? "outside_permitted_scope";
          if (sampled.unavailableReason) {
            this.captureUnavailableReason = withoutSecrets(sampled.unavailableReason).slice(0, 240);
          }
          if (reason === "outside_permitted_scope") {
            this.capturesSuppressedByScope += 1;
          } else if (reason === "metadata_conflict") {
            this.rejectedMetadataConflict += 1;
            this.capturesSuppressedByScope += 1;
          } else if (reason === "protected_game_mode") {
            this.capturesSuppressedByGameMode += 1;
          } else if (reason === "excluded_overlay") {
            this.excludedOverlayHits += 1;
          } else if (
            reason === "private_window" ||
            reason === "hands_off" ||
            reason === "vault_locked"
          ) {
            this.capturesSuppressedByPrivacy += 1;
          }
          return {
            captured: false,
            changed: false,
            suppressed: true,
            suppressionReason: reason,
            emitted: false,
          };
        }
        frame = sampled.frame;
        ownedBuffer = sampled.ownedBuffer === true;
        if (sampled.captureMode === "window_scoped") {
          this.windowScopedRequests += 1;
        } else if (sampled.captureMode === "whole_screen") {
          this.wholeScreenRequests += 1;
        } else if (frame) {
          if (explicitScope) this.windowScopedRequests += 1;
          else this.wholeScreenRequests += 1;
        }
        if (!frame && sampled.unavailableReason) {
          this.captureUnavailableReason = withoutSecrets(sampled.unavailableReason).slice(0, 240);
        }
      } else {
        frame = sampled;
        if (frame) {
          if (explicitScope) this.windowScopedRequests += 1;
          else this.wholeScreenRequests += 1;
        }
      }
      if (!frame) {
        return { captured: false, changed: false, suppressed: false, emitted: false };
      }
      this.captureUnavailableReason = null;
      try {
        if (!this.isGenerationLive(gen, abort.signal)) {
          this.clearRamBuffers();
          this.lateResultsDiscarded += 1;
          return {
            captured: true,
            changed: false,
            suppressed: true,
            suppressionReason: "session_superseded",
            discardedMidFlight: true,
            emitted: false,
          };
        }
        return await this.evaluateFrameInternal(frame, gen, abort.signal, true, preGate.liveMeta);
      } finally {
        if (ownedBuffer) {
          frame.luma.fill(0);
        }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.trim()) {
        this.captureUnavailableReason = withoutSecrets(msg).slice(0, 240);
      }
      return { captured: false, changed: false, suppressed: false, emitted: false };
    } finally {
      this.activeAborts.delete(abort);
      this.inFlight = false;
    }
  }

  /**
   * Evaluates a single RAM-only grayscale frame directly against the active co-working session's
   * double privacy/game gate, tiled detector, and ResourceGovernor-gated follow-up pipeline.
   */
  async evaluateFrame(frame: VideoFrameInput): Promise<CoWorkingSampleOutcome> {
    if (!this.active || !this.videoBuffer) {
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: "session_inactive",
        emitted: false,
      };
    }
    const gen = this.sessionGeneration;
    const abort = new AbortController();
    this.activeAborts.add(abort);
    try {
      return await this.evaluateFrameInternal(frame, gen, abort.signal);
    } finally {
      this.activeAborts.delete(abort);
    }
  }

  /**
   * Ingests a permitted external event stream (such as Unreal/TypeScript build logs or OS/app
   * events). Continues cleanly while protected Game Mode suspends surface capture (`0` captures
   * on the game surface), while still enforcing Hands-Off, vault lock, and `ExclusionPolicy`.
   */
  pushExternalEvent(event: CoWorkingExternalEvent): {
    accepted: boolean;
    suppressionReason?: CoWorkingSuppressionReason;
    observation?: CoWorkingObservation;
  } {
    if (!this.active || !this.sessionId) {
      return { accepted: false, suppressionReason: "session_inactive" };
    }
    const startedMs = this.nowMs();
    if (this.isHandsOff()) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "hands_off" };
    }
    if (this.isLocked()) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "vault_locked" };
    }
    const policy = this.resolveExclusionPolicy();
    const skipList = this.skipAppsCb?.() ?? [];
    const isExcluded =
      (event.app &&
        (isPrivateAppName(event.app) ||
          skipList.some((skip) => appMatchesName(event.app ?? "", skip)))) ||
      (event.title && (isPrivateWindowTitle(event.title) || isBankingWindowTitle(event.title))) ||
      policy.isExcluded({
        ...(event.app ? { app: event.app } : {}),
        ...(event.title ? { title: event.title } : {}),
        ...(event.path ? { path: event.path } : {}),
        ...(event.url ? { url: event.url } : {}),
      });
    if (isExcluded) {
      this.capturesSuppressedByPrivacy += 1;
      return { accepted: false, suppressionReason: "private_window" };
    }

    this.externalEventsProcessed += 1;
    const latencyMs = Math.max(0, Number((this.nowMs() - startedMs).toFixed(3)));
    this.recordReactionLatency(latencyMs);

    const observation: CoWorkingObservation = {
      sessionId: this.sessionId,
      atMs: event.atMs ?? this.epochMs(),
      followUpKind: "external_event",
      app: event.app ?? event.source,
      title: event.title ?? event.kind,
      text: sanitizeVisualText(event.summary, MAX_TEXT_CHARS),
      changedRegion: null,
      changedRegionNormalized: null,
      changeScore: 1,
      reactionLatencyMs: latencyMs,
      outsideText: true,
      visualTaintTripped: false,
      externalEvent: { ...event },
    };
    this.observationsEmitted += 1;
    this.emitObservation(observation);
    return { accepted: true, observation };
  }

  private async checkGate(
    frameMeta: CoWorkingWindowMeta | null,
    isPostAsync = false,
    requireAuthoritativeScopeMeta = false,
  ): Promise<
    | { allowed: true; liveMeta: CoWorkingWindowMeta | null }
    | { allowed: false; reason: CoWorkingSuppressionReason; liveMeta?: CoWorkingWindowMeta | null }
  > {
    if (this.isHandsOff()) {
      this.clearRamBuffers();
      this.capturesSuppressedByPrivacy += 1;
      if (isPostAsync) this.lateResultsDiscarded += 1;
      return { allowed: false, reason: "hands_off" };
    }
    if (this.isLocked()) {
      this.clearRamBuffers();
      this.capturesSuppressedByPrivacy += 1;
      if (isPostAsync) this.lateResultsDiscarded += 1;
      return { allowed: false, reason: "vault_locked" };
    }
    const frameAppNames = frameMeta ? collectProviderAppFields(frameMeta).map((e) => e.value) : undefined;
    if (this.isProtectedGame(frameMeta?.app, frameAppNames)) {
      this.surfaceCaptureSuspendedForGame = true;
      this.clearRamBuffers();
      this.capturesSuppressedByGameMode += 1;
      if (isPostAsync) this.lateResultsDiscarded += 1;
      return { allowed: false, reason: "protected_game_mode" };
    }
    this.surfaceCaptureSuspendedForGame = false;

    if (frameMeta && this.isWindowPrivate(frameMeta)) {
      this.clearRamBuffers();
      this.capturesSuppressedByPrivacy += 1;
      if (isPostAsync) this.lateResultsDiscarded += 1;
      return { allowed: false, reason: "private_window" };
    }

    const explicitScope = this.hasExplicitWindowScope();
    const liveMeta = this.getActiveWindowMetaCb
      ? await Promise.resolve(this.getActiveWindowMetaCb()).catch(() => null)
      : null;

    if (liveMeta) {
      if (this.isProtectedGame(liveMeta.app)) {
        this.surfaceCaptureSuspendedForGame = true;
        this.clearRamBuffers();
        this.capturesSuppressedByGameMode += 1;
        if (isPostAsync) this.lateResultsDiscarded += 1;
        return { allowed: false, reason: "protected_game_mode", liveMeta };
      }
      if (this.isWindowPrivate(liveMeta)) {
        this.clearRamBuffers();
        this.capturesSuppressedByPrivacy += 1;
        if (isPostAsync) this.lateResultsDiscarded += 1;
        return { allowed: false, reason: "private_window", liveMeta };
      }
      if (this.isOwnApp(liveMeta.app) && ((!isPostAsync && !frameMeta) || requireAuthoritativeScopeMeta)) {
        this.excludedOverlayHits += 1;
        if (isPostAsync) {
          this.clearRamBuffers();
          this.lateResultsDiscarded += 1;
        }
        return { allowed: false, reason: "excluded_overlay", liveMeta };
      }
      if (
        explicitScope &&
        (!this.hasKnownWindowIdentityForScope(liveMeta) || !this.isWindowInPermittedScope(liveMeta))
      ) {
        if (isPostAsync || (frameMeta !== null && requireAuthoritativeScopeMeta)) {
          this.clearRamBuffers();
          this.lateResultsDiscarded += 1;
        }
        this.capturesSuppressedByScope += 1;
        return { allowed: false, reason: "outside_permitted_scope", liveMeta };
      }
    } else if (explicitScope && (!frameMeta || requireAuthoritativeScopeMeta)) {
      // Fail closed when app/title capture scope is restricted and live foreground app identity
      // is unknown — zero frames captured, zero buffers allocated!
      if (isPostAsync || frameMeta !== null) {
        this.clearRamBuffers();
        this.lateResultsDiscarded += 1;
      }
      this.capturesSuppressedByScope += 1;
      return { allowed: false, reason: "outside_permitted_scope", liveMeta: null };
    }

    return { allowed: true, liveMeta };
  }

  private async evaluateFrameInternal(
    frame: VideoFrameInput,
    gen: number,
    signal: AbortSignal,
    fromSampler = false,
    preCaptureMeta: CoWorkingWindowMeta | null = null,
  ): Promise<CoWorkingSampleOutcome> {
    if (!this.active || !this.videoBuffer || !this.sessionId || gen !== this.sessionGeneration) {
      return {
        captured: true,
        changed: false,
        suppressed: true,
        suppressionReason: "session_superseded",
        emitted: false,
      };
    }

    const startedMs = this.nowMs();
    const frameMeta: CoWorkingWindowMeta = {
      app: frame.app,
      title: frame.title,
      ...(frame.appName !== undefined ? { appName: frame.appName } : {}),
      ...(frame.processName !== undefined ? { processName: frame.processName } : {}),
      ...(frame.windowTitle !== undefined ? { windowTitle: frame.windowTitle } : {}),
      ...(frame.sourceApp !== undefined ? { sourceApp: frame.sourceApp } : {}),
      ...(frame.windowId !== undefined ? { windowId: frame.windowId } : {}),
      ...(frame.isPrivate !== undefined ? { isPrivate: frame.isPrivate } : {}),
    };

    // GATE 1b (At-Capture Frame Metadata): reject private windows, Hands-Off, lock, protected games,
    // and mid-capture foreground app switches outside permitted scope BEFORE buffering!
    const atCaptureGate = await this.checkGate(frameMeta, false, fromSampler);
    if (!this.isGenerationLive(gen, signal)) {
      this.clearRamBuffers();
      this.lateResultsDiscarded += 1;
      return {
        captured: true,
        changed: false,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
      };
    }
    if (!atCaptureGate.allowed) {
      if (
        fromSampler ||
        atCaptureGate.reason === "private_window" ||
        atCaptureGate.reason === "protected_game_mode"
      ) {
        frame.luma.fill(0);
      }
      if (atCaptureGate.reason === "outside_permitted_scope") {
        // Distinguish an honest OS mid-capture switch (where frame metadata matches the post-capture
        // live window) from a conflicting provider frame whose metadata contradicts live foreground!
        const postConflict = validateCaptureProviderMetadata({
          provider: frame,
          postCaptureMeta: atCaptureGate.liveMeta ?? null,
        });
        if (!postConflict.valid && postConflict.conflict) {
          frame.luma.fill(0);
          this.rejectedMetadataConflict += 1;
          if (fromSampler) {
            this.discardedOutOfScopeCaptures += 1;
          }
          if (postConflict.reason) {
            this.captureUnavailableReason = withoutSecrets(postConflict.reason).slice(0, 240);
          }
          return {
            captured: false,
            changed: false,
            suppressed: true,
            suppressionReason: "metadata_conflict",
            ...(fromSampler ? { discardedMidFlight: true } : {}),
            emitted: false,
          };
        }
        if (fromSampler) {
          this.discardedOutOfScopeCaptures += 1;
        }
      }
      return {
        captured: !fromSampler,
        changed: false,
        suppressed: true,
        suppressionReason: atCaptureGate.reason,
        ...(fromSampler && atCaptureGate.reason === "outside_permitted_scope"
          ? { discardedMidFlight: true }
          : {}),
        emitted: false,
      };
    }

    // GATE 1c (Fail-Closed Capture Provider Metadata Validation): verify EVERY application-identity
    // field (`app`, `appName`, `processName`, `sourceApp`, `title`, `windowTitle`, `windowId`) for
    // internal consistency, restricted-scope compliance, and pre/post foreground agreement BEFORE
    // any frame can enter the observation buffer!
    const metaValidation = validateCaptureProviderMetadata({
      provider: frame,
      scope: this.scope,
      preCaptureMeta,
      postCaptureMeta: atCaptureGate.liveMeta,
      requireProviderIdentity: this.hasExplicitWindowScope(),
    });
    if (!metaValidation.valid) {
      frame.luma.fill(0);
      this.capturesSuppressedByScope += 1;
      if (fromSampler) {
        this.discardedOutOfScopeCaptures += 1;
      }
      if (metaValidation.conflict) {
        this.rejectedMetadataConflict += 1;
        if (metaValidation.reason) {
          this.captureUnavailableReason = withoutSecrets(metaValidation.reason).slice(0, 240);
        }
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: "metadata_conflict",
          ...(fromSampler ? { discardedMidFlight: true } : {}),
          emitted: false,
        };
      }
      return {
        captured: !fromSampler,
        changed: false,
        suppressed: true,
        suppressionReason: "outside_permitted_scope",
        emitted: false,
      };
    }

    // Never let Astra's own overlay window trigger self-alerts (check all app-identity fields).
    if (collectProviderAppFields(frame).some((e) => this.isOwnApp(e.value))) {
      this.excludedOverlayHits += 1;
      return {
        captured: !fromSampler,
        changed: false,
        suppressed: true,
        suppressionReason: "excluded_overlay",
        emitted: false,
      };
    }

    // Ignore frames outside the explicitly permitted app/title scope.
    if (!this.isWindowInPermittedScope(frameMeta)) {
      this.capturesSuppressedByScope += 1;
      if (fromSampler) {
        this.discardedOutOfScopeCaptures += 1;
      }
      return {
        captured: !fromSampler,
        changed: false,
        suppressed: true,
        suppressionReason: "outside_permitted_scope",
        emitted: false,
      };
    }

    const buffer = this.videoBuffer;
    if (!buffer) {
      return {
        captured: true,
        changed: false,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
      };
    }
    this.framesEvaluated += 1;
    if (fromSampler) {
      this.framesCaptured += 1;
    }
    const pushed = buffer.pushFrame(frame);
    if (pushed.droppedPrivate) {
      this.capturesSuppressedByPrivacy += 1;
      return {
        captured: true,
        changed: false,
        suppressed: true,
        suppressionReason: "private_window",
        emitted: false,
      };
    }
    if (pushed.tiled?.excludedOverlaySuppressed) {
      this.excludedOverlayHits += 1;
    }
    if (!pushed.changed) {
      return {
        captured: true,
        changed: false,
        suppressed: false,
        emitted: false,
        ...(pushed.tiled ? { tiled: pushed.tiled } : {}),
      };
    }

    this.visualChangesFlagged += 1;
    const tiled = pushed.tiled ?? null;
    const changedRegion = tiled?.changedRegion ?? null;
    const changedRegionNormalized = tiled?.changedRegionNormalized ?? null;

    // Event-first follow-up: prefer OS/accessibility read first, then ResourceGovernor-gated cropped OCR.
    let followUpKind: CoWorkingObservationKind = "tiled_signal";
    let extractedText = "";
    let extractedControls: readonly Control[] | undefined;

    if (this.readAccessibilityFn) {
      const a11yGate = this.resourceGovernor
        ? this.resourceGovernor.evaluateCoWorkingVisionGate({
            requestedKind: "accessibility_read",
            sessionActive: this.active,
            gameActive: this.isProtectedGame(frame.app),
            handsOffOrLocked: this.isHandsOff() || this.isLocked(),
            privateWindow: false,
            idleDesktop: false,
          })
        : { allowed: true, effectiveKind: "accessibility_read" as const, device: "cpu" as const };

      if (!a11yGate.allowed) {
        this.governorDenials += 1;
      } else {
        const a11yResult = await this.readAccessibilityFn({
          frame,
          changedRegion,
          changedRegionNormalized,
          tiled,
          signal,
        });

        // GATE 2 (On Async Result Return): re-verify session, privacy, Hands-Off, lock, and Game Mode!
        if (!this.isGenerationLive(gen, signal)) {
          this.clearRamBuffers();
          this.lateResultsDiscarded += 1;
          return {
            captured: true,
            changed: true,
            suppressed: true,
            suppressionReason: "session_superseded",
            discardedMidFlight: true,
            emitted: false,
            ...(tiled ? { tiled } : {}),
          };
        }
        const postA11yGate = await this.checkGate(frameMeta, true, fromSampler);
        if (!this.isGenerationLive(gen, signal)) {
          this.clearRamBuffers();
          this.lateResultsDiscarded += 1;
          return {
            captured: true,
            changed: true,
            suppressed: true,
            suppressionReason: "session_superseded",
            discardedMidFlight: true,
            emitted: false,
            ...(tiled ? { tiled } : {}),
          };
        }
        if (!postA11yGate.allowed) {
          if (fromSampler && postA11yGate.reason === "outside_permitted_scope") {
            this.discardedOutOfScopeCaptures += 1;
          }
          return {
            captured: true,
            changed: true,
            suppressed: true,
            suppressionReason: postA11yGate.reason,
            discardedMidFlight: true,
            emitted: false,
            ...(tiled ? { tiled } : {}),
          };
        }

        const candidateText = (a11yResult?.summary ?? a11yResult?.text ?? "").trim();
        const hasControls = (a11yResult?.controls?.length ?? 0) > 0;
        if (candidateText.length > 0 || hasControls) {
          this.a11yFollowUps += 1;
          followUpKind = "accessibility_read";
          extractedText = candidateText;
          extractedControls = a11yResult?.controls;
        }
      }
    }

    // Only fall back to cropped OCR when a11y was not configured or returned empty content.
    if (followUpKind === "tiled_signal" && this.readCroppedOcrFn) {
      const ocrGate = this.resourceGovernor
        ? this.resourceGovernor.evaluateCoWorkingVisionGate({
            requestedKind: "cropped_ocr",
            sessionActive: this.active,
            gameActive: this.isProtectedGame(frame.app),
            handsOffOrLocked: this.isHandsOff() || this.isLocked(),
            privateWindow: false,
            idleDesktop: false,
            estimatedRamBytes: ESTIMATED_OCR_RAM_BYTES,
          })
        : { allowed: true, effectiveKind: "cropped_ocr" as const, device: "cpu" as const };

      if (!ocrGate.allowed) {
        this.governorDenials += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "governor_denied",
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }

      const ocrResult = await this.readCroppedOcrFn({
        frame,
        crop: changedRegion,
        cropNormalized: changedRegionNormalized,
        tiled,
        signal,
      });

      // GATE 2 (On Async OCR Return): re-verify session, privacy, Hands-Off, lock, and Game Mode!
      if (!this.isGenerationLive(gen, signal)) {
        this.clearRamBuffers();
        this.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
      const postOcrGate = await this.checkGate(frameMeta, true, fromSampler);
      if (!this.isGenerationLive(gen, signal)) {
        this.clearRamBuffers();
        this.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
      if (!postOcrGate.allowed) {
        if (fromSampler && postOcrGate.reason === "outside_permitted_scope") {
          this.discardedOutOfScopeCaptures += 1;
        }
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: postOcrGate.reason,
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }

      this.ocrFollowUps += 1;
      followUpKind = "cropped_ocr";
      extractedText = ocrResult?.text ?? "";
    } else if (followUpKind === "tiled_signal") {
      // Final pre-emission check even when no async follow-up was invoked.
      const finalGate = await this.checkGate(frameMeta, true, fromSampler);
      if (!this.isGenerationLive(gen, signal)) {
        this.clearRamBuffers();
        this.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
      if (!finalGate.allowed) {
        if (fromSampler && finalGate.reason === "outside_permitted_scope") {
          this.discardedOutOfScopeCaptures += 1;
        }
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: finalGate.reason,
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
    }

    const activeSessionId = this.sessionId;
    if (!this.isGenerationLive(gen, signal) || !activeSessionId) {
      this.clearRamBuffers();
      this.lateResultsDiscarded += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }

    // Contextual irrelevant-motion filter: suppress repetitive high-frequency motion in the
    // exact same tile region across consecutive ticks when A11y/OCR confirms no new
    // notification/status text or control change appeared.
    const normalizedExtracted = extractedText.replace(/\s+/g, " ").trim().toLowerCase();
    const controlsSig = extractedControls
      ? extractedControls
          .map((ctrl) => `${ctrl.kind}:${ctrl.name}:${ctrl.value ?? ""}`)
          .join("|")
          .toLowerCase()
      : "";
    if (tiled?.periodicAnimationSuspected === true) {
      const hasNewText =
        normalizedExtracted.length > 0 && normalizedExtracted !== this.lastEmittedTextNormalized;
      const hasNewControls = controlsSig.length > 0 && controlsSig !== this.lastEmittedControlsSig;
      if (!hasNewText && !hasNewControls) {
        this.periodicMotionSuppressed += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "irrelevant_periodic_animation",
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
    }
    if (normalizedExtracted.length > 0) {
      this.lastEmittedTextNormalized = normalizedExtracted;
    }
    if (controlsSig.length > 0) {
      this.lastEmittedControlsSig = controlsSig;
    }

    const latch = this.onVisualCaptureCb
      ? this.onVisualCaptureCb({ source: "video_frame", app: frame.app, title: frame.title })
      : { tainted: true };
    const latencyMs = Math.max(0, Number((this.nowMs() - startedMs).toFixed(3)));
    this.recordReactionLatency(latencyMs);

    const observation: CoWorkingObservation = {
      sessionId: activeSessionId,
      atMs: frame.atMs,
      followUpKind,
      app: frame.app,
      title: frame.title,
      text: sanitizeVisualText(extractedText, MAX_TEXT_CHARS),
      ...(extractedControls ? { controls: extractedControls } : {}),
      changedRegion,
      changedRegionNormalized,
      changeScore: pushed.changeScore,
      reactionLatencyMs: latencyMs,
      outsideText: true,
      visualTaintTripped: latch.tainted,
    };
    this.observationsEmitted += 1;
    this.emitObservation(observation);
    return {
      captured: true,
      changed: true,
      suppressed: false,
      emitted: true,
      observation,
      ...(tiled ? { tiled } : {}),
    };
  }

  private emitObservation(observation: CoWorkingObservation): void {
    try {
      this.sessionOnObservationCb?.(observation);
    } catch {
      // Isolate observer exceptions.
    }
    try {
      this.onObservationCb?.(observation);
    } catch {
      // Isolate observer exceptions.
    }
  }
}

export class Sight {
  private readonly cacheDir: string;
  private readonly workDir: string;
  private readonly adapter?: PlatformAdapter;
  private readonly gpuBusy?: () => boolean;
  private readonly visionSidecar?: VisionDescriber;
  private readonly visualGrounder?: HybridVisualGrounder;
  private readonly ocr: FastOcr;
  private readonly videoBuffer: VideoBufferWatch;
  private safeWindowAllowlist: string[];
  private readonly onOutsideText?: (event: VisualTaintEvent) => void;
  private readonly mayDownload: MayDownloadHelper;
  private readonly onModelNeeded?: (keys: readonly HelperModelKey[]) => void;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly customVisionLoader?: () => Promise<Vision>;
  private readonly customCoWorkingCapture?: SightOptions["captureCoWorkingFrame"];
  private readonly customWindowScopedCapture?: SightOptions["windowScopedCapture"];
  private readonly customWindowRegionCapture?: SightOptions["captureWindowRegion"];
  private readonly captureCommandRunner?: SightOptions["captureCommandRunner"];
  private lastAuthoritativeWindowDetail: WindowDetail | null = null;
  private authoritativeWindowSeq = 0;
  private coWorkingController: CoWorkingSessionController | null = null;
  private visualTaint: VisualTaintState = {
    tainted: false,
    trippedAtMs: null,
    lastSource: null,
    lastWindow: null,
    tripCount: 0,
  };
  private videoTimer: NodeJS.Timeout | null = null;
  private videoInFlight = false;
  private vision: Promise<Vision> | null = null;
  private restTimer: NodeJS.Timeout | null = null;
  private busy = 0;

  /**
   * @param cacheDir Where the vision and OCR models are kept once downloaded.
   * @param workDir A private folder for the picture while it is being read.
   */
  constructor(cacheDir: string, workDir: string, options?: SightOptions) {
    this.cacheDir = cacheDir;
    this.workDir = workDir;
    this.adapter = options?.adapter;
    this.gpuBusy = options?.gpuBusy;
    this.visionSidecar = options?.visionSidecar;
    this.visualGrounder = options?.visualGrounder;
    this.safeWindowAllowlist = [...(options?.safeWindowAllowlist ?? DEFAULT_SAFE_WINDOW_ALLOWLIST)];
    this.onOutsideText = options?.onOutsideText;
    this.mayDownload = options?.mayDownload ?? NEVER_DOWNLOAD;
    this.onModelNeeded = options?.onModelNeeded;
    this.resourceGovernor = options?.resourceGovernor;
    this.customVisionLoader = options?.visionLoader;
    this.customCoWorkingCapture = options?.captureCoWorkingFrame;
    this.customWindowScopedCapture = options?.windowScopedCapture;
    this.customWindowRegionCapture = options?.captureWindowRegion;
    this.captureCommandRunner = options?.captureCommandRunner;
    this.ocr = new FastOcr({
      cacheDir,
      gpuBusy: options?.gpuBusy,
      resourceGovernor: options?.resourceGovernor,
    });
    this.videoBuffer = new VideoBufferWatch({
      maxFrames: options?.videoBufferMaxFrames,
      changeThreshold: options?.videoChangeThreshold,
      onSignificantChange: options?.onVideoChange,
    });
  }

  /** Returns the attached `ResourceGovernor`, if configured on this `Sight` instance. */
  getResourceGovernor(): ResourceGovernor | undefined {
    return this.resourceGovernor;
  }

  /** Returns true when the configured `gpuBusy` predicate signals an active fullscreen game/3D workload. */
  isGpuBusy(): boolean {
    return this.gpuBusy?.() === true;
  }

  /**
   * Queries the authoritative live OS window manager for the currently active foreground window.
   * Never falls back to pinned conversational targets (`SharedAttention` / `SpatialBinding`).
   * Returns `null` when no live foreground window can be verified.
   */
  async getAuthoritativeForegroundWindowMeta(): Promise<CoWorkingWindowMeta | null> {
    if (!this.adapter) return null;
    const layout = await this.adapter.windowManager.layout().catch(() => null);
    const active = layout?.windows.find((win) => win.active && !win.minimized);
    this.lastAuthoritativeWindowDetail = active ?? null;
    this.authoritativeWindowSeq += 1;
    if (!active) return null;
    const windowBounds = normalizePositivePixelRect({
      x: active.x,
      y: active.y,
      width: active.width,
      height: active.height,
    });
    const desktopBounds =
      layout && layout.width > 0 && layout.height > 0
        ? { width: Math.trunc(layout.width), height: Math.trunc(layout.height) }
        : undefined;
    return {
      app: active.app,
      title: active.title,
      ...(active.id ? { windowId: active.id } : {}),
      ...(typeof active.pid === "number" && Number.isFinite(active.pid) ? { pid: active.pid } : {}),
      ...(windowBounds ? { windowBounds } : {}),
      ...(desktopBounds ? { desktopBounds } : {}),
    };
  }

  /**
   * Creates an explicit foreground `CoWorkingSessionController` bound to this `Sight` instance's
   * `ResourceGovernor`, `gpuBusy` game-mode predicate, authoritative OS foreground window probe,
   * and visual taint latch.
   */
  createCoWorkingSession(
    options: CoWorkingControllerOptions = {},
  ): CoWorkingSessionController {
    const defaultGetActiveWindowMeta = this.adapter
      ? () => this.getAuthoritativeForegroundWindowMeta()
      : undefined;
    return new CoWorkingSessionController({
      ...options,
      ...(!options.getActiveWindowMeta && defaultGetActiveWindowMeta
        ? { getActiveWindowMeta: defaultGetActiveWindowMeta }
        : {}),
      resourceGovernor: options.resourceGovernor ?? this.resourceGovernor,
      isProtectedGameActive: () =>
        this.isGpuBusy() || options.isProtectedGameActive?.() === true,
      onVisualCapture: (target) => {
        const res = this.noteVisualCapture(target);
        options.onVisualCapture?.(target);
        return res;
      },
    });
  }

  /** Lazily initializes and returns the primary `CoWorkingSessionController` on this `Sight`. */
  getCoWorkingController(
    options?: CoWorkingControllerOptions,
  ): CoWorkingSessionController {
    if (!this.coWorkingController) {
      this.coWorkingController = this.createCoWorkingSession(options);
    }
    return this.coWorkingController;
  }

  /** Starts an explicit foreground co-working session on this `Sight` instance. */
  startCoWorkingSession(
    startOptions: CoWorkingSessionStartOptions = {},
    controllerOptions?: CoWorkingControllerOptions,
  ): CoWorkingSessionStatus {
    if (controllerOptions) {
      this.coWorkingController?.stopSession("reconfigure");
      this.coWorkingController = this.createCoWorkingSession(controllerOptions);
    }
    return this.getCoWorkingController().startSession(startOptions);
  }

  /** Stops the active foreground co-working session and zeroes all RAM frame buffers. */
  stopCoWorkingSession(reason = "stopped"): CoWorkingTelemetrySnapshot {
    return this.getCoWorkingController().stopSession(reason);
  }

  /** Returns current foreground co-working session status (zero timers created when idle). */
  getCoWorkingStatus(): CoWorkingSessionStatus {
    if (!this.coWorkingController) {
      return {
        active: false,
        sessionId: null,
        startedAtMs: null,
        intervalMs: DEFAULT_COWORK_INTERVAL_MS,
        frameSamplerConfigured: false,
        timerRunning: false,
        framesCaptured: 0,
        captureUnavailableReason: null,
        scope: {},
        surfaceCaptureSuspendedForGame: this.isGpuBusy(),
        bufferedFrames: 0,
      };
    }
    return this.coWorkingController.getStatus();
  }

  /** Returns live telemetry for the foreground co-working session (zero timers created when idle). */
  getCoWorkingTelemetry(): CoWorkingTelemetrySnapshot {
    if (!this.coWorkingController) {
      return {
        sessionActive: false,
        sessionId: null,
        startedAtMs: null,
        elapsedMs: 0,
        intervalMs: DEFAULT_COWORK_INTERVAL_MS,
        frameSamplerConfigured: false,
        timerRunning: false,
        framesCaptured: 0,
        captureUnavailableReason: null,
        surfaceCaptureSuspendedForGame: this.isGpuBusy(),
        framesEvaluated: 0,
        visualChangesFlagged: 0,
        observationsEmitted: 0,
        reactionLatencyMs: [],
        medianReactionLatencyMs: null,
        p95ReactionLatencyMs: null,
        capturesSuppressedByPrivacy: 0,
        capturesSuppressedByGameMode: 0,
        capturesSuppressedByScope: 0,
        wholeScreenRequests: 0,
        windowScopedRequests: 0,
        screenshotsRequested: 0,
        discardedOutOfScopeCaptures: 0,
        rejectedMetadataConflict: 0,
        lateResultsDiscarded: 0,
        excludedOverlayHits: 0,
        periodicMotionSuppressed: 0,
        a11yFollowUps: 0,
        ocrFollowUps: 0,
        vlmCallsIssued: 0,
        externalEventsProcessed: 0,
        governorDenials: 0,
      };
    }
    return this.coWorkingController.getTelemetry();
  }

  /**
   * Captures ONLY the permitted application window (strictly bounded to `windowId` + `windowBounds`)
   * without ever requesting a whole-screen screenshot. Atomically re-verifies foreground state
   * immediately before invoking the OS capture primitive so a pre-capture app switch aborts with
   * `0` screenshots requested and `0` discarded.
   */
  async captureWindowRegion(
    request: WindowRegionCaptureRequest,
  ): Promise<WindowRegionCaptureResult> {
    const initialBounds = normalizePositivePixelRect(request.expectedBounds) ?? {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    };
    if (request.signal?.aborted) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "session_superseded",
        captureMode: "window_scoped",
        requestedBounds: initialBounds,
        ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
      };
    }

    // Atomic foreground re-verification BEFORE touching disk or invoking any capture primitive.
    const seqBefore = this.authoritativeWindowSeq;
    if (request.verifyStillForeground) {
      const stillForeground = await request.verifyStillForeground().catch(() => false);
      if (!stillForeground) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          captureMode: "window_scoped",
          requestedBounds: initialBounds,
          ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
        };
      }
    }
    if (request.signal?.aborted) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "session_superseded",
        captureMode: "window_scoped",
        requestedBounds: initialBounds,
        ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
      };
    }

    // Read bounds & windowId AFTER `verifyStillForeground()` so live resizes/moves are reflected.
    const latestRequestedBounds =
      normalizePositivePixelRect(request.getExpectedBounds?.()) ??
      normalizePositivePixelRect(request.expectedBounds);
    const latestRequestedWindowId = request.getExpectedWindowId?.() ?? request.expectedWindowId;

    if (this.adapter) {
      let liveActive: WindowDetail | null = null;
      const cached = this.lastAuthoritativeWindowDetail;
      if (
        this.authoritativeWindowSeq > seqBefore &&
        cached &&
        cached.active &&
        !cached.minimized &&
        (!request.expectedApp || appMatchesName(cached.app, request.expectedApp)) &&
        (!latestRequestedWindowId || !cached.id || cached.id === latestRequestedWindowId)
      ) {
        liveActive = cached;
      } else {
        const layout = await this.adapter.windowManager.layout().catch(() => null);
        const found = layout?.windows.find((win) => win.active && !win.minimized) ?? null;
        this.lastAuthoritativeWindowDetail = found;
        this.authoritativeWindowSeq += 1;
        if (
          found &&
          (!request.expectedApp || appMatchesName(found.app, request.expectedApp)) &&
          (!latestRequestedWindowId || !found.id || found.id === latestRequestedWindowId)
        ) {
          liveActive = found;
        }
      }

      if (!liveActive) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          abortedReason: "outside_permitted_scope",
          captureMode: "window_scoped",
          requestedBounds: latestRequestedBounds ?? initialBounds,
          ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
        };
      }

      const effectiveBounds =
        normalizePositivePixelRect({
          x: liveActive.x,
          y: liveActive.y,
          width: liveActive.width,
          height: liveActive.height,
        }) ?? latestRequestedBounds;

      if (!effectiveBounds) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          abortedReason: "outside_permitted_scope",
          captureMode: "window_scoped",
          requestedBounds: initialBounds,
          unavailableReason:
            "Window-scoped capture refused: permitted window has invalid bounds (whole-screen fallback forbidden under app scope).",
        };
      }

      const effectiveWindow: WindowDetail = {
        ...liveActive,
        x: effectiveBounds.x,
        y: effectiveBounds.y,
        width: effectiveBounds.width,
        height: effectiveBounds.height,
      };
      const effectiveWindowId = effectiveWindow.id || latestRequestedWindowId;

      if (this.customWindowRegionCapture) {
        await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
        const ran = await this.customWindowRegionCapture({
          ...request,
          ...(effectiveWindowId ? { expectedWindowId: effectiveWindowId } : {}),
          expectedBounds: effectiveBounds,
        });
        if (ran === false) {
          return {
            captured: false,
            abortedBeforeCapture: true,
            captureMode: "window_scoped",
            requestedBounds: effectiveBounds,
            ...(effectiveWindowId ? { requestedWindowId: effectiveWindowId } : {}),
          };
        }
      } else if (typeof this.adapter.screenCapture.captureWindowRegion === "function") {
        await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
        await this.adapter.screenCapture.captureWindowRegion(effectiveWindow, request.file);
      } else {
        await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
        await this.adapter.screenCapture.captureWindow(effectiveWindow, request.file);
      }

      return {
        captured: true,
        abortedBeforeCapture: false,
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        ...(effectiveWindowId ? { requestedWindowId: effectiveWindowId } : {}),
      };
    }

    const effectiveBounds = latestRequestedBounds;
    if (!effectiveBounds) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "outside_permitted_scope",
        captureMode: "window_scoped",
        requestedBounds: initialBounds,
        unavailableReason:
          "Window-scoped capture refused: permitted window bounds unavailable (whole-screen fallback forbidden under app scope).",
      };
    }

    if (this.customWindowRegionCapture) {
      await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
      const ran = await this.customWindowRegionCapture({
        ...request,
        ...(latestRequestedWindowId ? { expectedWindowId: latestRequestedWindowId } : {}),
        expectedBounds: effectiveBounds,
      });
      if (ran === false) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          captureMode: "window_scoped",
          requestedBounds: effectiveBounds,
          ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
        };
      }
      return {
        captured: true,
        abortedBeforeCapture: false,
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
      };
    }

    const commands = buildWindowScopedCaptureCommands(
      {
        file: request.file,
        ...(latestRequestedWindowId ? { expectedWindowId: latestRequestedWindowId } : {}),
        expectedBounds: effectiveBounds,
      },
      process.platform,
      process.env,
    );
    if (commands.length === 0) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "outside_permitted_scope",
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        unavailableReason: "No window-scoped capture command available for this platform.",
      };
    }

    await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
    const runner = this.captureCommandRunner ?? run;
    const errors: string[] = [];
    for (const cmd of commands) {
      if (request.signal?.aborted) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          abortedReason: "session_superseded",
          captureMode: "window_scoped",
          requestedBounds: effectiveBounds,
          ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
        };
      }
      try {
        await runner(cmd.program, cmd.args, 15_000, request.signal);
        return {
          captured: true,
          abortedBeforeCapture: false,
          captureMode: "window_scoped",
          requestedBounds: effectiveBounds,
          commandUsed: cmd,
          ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
        };
      } catch (error: unknown) {
        errors.push(`${cmd.program}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(
      `Window-scoped capture failed without whole-screen fallback (${errors.join("; ")})`,
    );
  }

  /**
   * Captures one production screen frame through `Sight`'s platform capture path and converts it
   * into a RAM-only `320 x 180` grayscale luma `Uint8Array`, zeroing intermediate PNG/RGBA buffers
   * and deleting any transient capture file unconditionally in `finally`.
   *
   * When `windowScoped` is true (e.g. `scope.apps` is active), captures strictly the permitted
   * live OS window via `windowScopedCapture` / `captureWindowRegion` — NEVER whole-screen capture.
   */
  async captureCoWorkingLumaFrame(options: {
    width?: number;
    height?: number;
    signal?: AbortSignal;
    windowMeta?: CoWorkingWindowMeta | null;
    permittedRegion?: VisualRect;
    windowScoped?: boolean;
    windowTarget?: CoWorkingWindowCaptureTarget;
  } = {}): Promise<{
    frame: VideoFrameInput | null;
    unavailableReason?: string;
    ownedBuffer?: boolean;
    captureMode?: "whole_screen" | "window_scoped";
    abortedBeforeCapture?: boolean;
    abortedReason?: CoWorkingSuppressionReason;
    metadataConflict?: boolean;
    metadataConflictReason?: string;
    requestedBounds?: PixelRect;
    requestedWindowId?: string;
  }> {
    if (options.signal?.aborted) {
      return { frame: null, abortedBeforeCapture: true, abortedReason: "session_superseded" };
    }
    const targetW = Math.max(16, Math.trunc(options.width ?? COWORK_CAPTURE_WIDTH));
    const targetH = Math.max(16, Math.trunc(options.height ?? COWORK_CAPTURE_HEIGHT));
    const windowScoped = options.windowScoped === true;
    const effectiveSignal = options.windowTarget?.signal ?? options.signal ?? new AbortController().signal;

    const resolveMeta = async (
      fallback?: { app?: string; title?: string; isPrivate?: boolean },
    ): Promise<CoWorkingWindowMeta> => {
      // Authoritative live OS foreground window ALWAYS takes precedence over caller-supplied
      // or pinned metadata so a pinned SharedAttention target can never spoof foreground app identity.
      if (this.adapter) {
        const live = await this.getAuthoritativeForegroundWindowMeta();
        if (live) {
          return {
            ...live,
            ...(options.windowMeta?.isPrivate || fallback?.isPrivate ? { isPrivate: true } : {}),
          };
        }
        return { app: "", title: "" };
      }
      if (options.windowMeta && (options.windowMeta.app || options.windowMeta.title)) {
        return options.windowMeta;
      }
      if (fallback && (fallback.app || fallback.title || fallback.isPrivate)) {
        return {
          app: fallback.app ?? "",
          title: fallback.title ?? "",
          ...(fallback.isPrivate ? { isPrivate: true } : {}),
        };
      }
      return { app: "", title: "" };
    };

    const buildTarget = (): CoWorkingWindowCaptureTarget => {
      if (options.windowTarget) return options.windowTarget;
      const expectedBounds = normalizePositivePixelRect(options.windowMeta?.windowBounds);
      return {
        expectedApp: options.windowMeta?.app ?? "",
        ...(options.windowMeta?.title ? { expectedTitle: options.windowMeta.title } : {}),
        ...(options.windowMeta?.windowId ? { expectedWindowId: options.windowMeta.windowId } : {}),
        ...(expectedBounds ? { expectedBounds } : {}),
        ...(options.windowMeta?.desktopBounds
          ? { desktopBounds: { ...options.windowMeta.desktopBounds } }
          : {}),
        verifyStillForeground: async () => !effectiveSignal.aborted,
        signal: effectiveSignal,
      };
    };

    const payloadToFrameResult = async (
      captured: WindowScopedCapturePayload | null,
      captureMode: "whole_screen" | "window_scoped",
      extra?: {
        requestedBounds?: PixelRect;
        requestedWindowId?: string;
        fromCustomProvider?: boolean;
        preMeta?: CoWorkingWindowMeta | null;
      },
    ): Promise<{
      frame: VideoFrameInput | null;
      unavailableReason?: string;
      ownedBuffer?: boolean;
      captureMode?: "whole_screen" | "window_scoped";
      abortedBeforeCapture?: boolean;
      abortedReason?: CoWorkingSuppressionReason;
      metadataConflict?: boolean;
      metadataConflictReason?: string;
      requestedBounds?: PixelRect;
      requestedWindowId?: string;
    }> => {
      if (!captured) {
        return { frame: null, unavailableReason: "Capture source returned no frame." };
      }
      if (captured.abortedBeforeCapture === true) {
        captured.png?.fill(0);
        captured.rgba?.fill(0);
        return {
          frame: null,
          abortedBeforeCapture: true,
          abortedReason: captured.abortedReason ?? "outside_permitted_scope",
        };
      }
      try {
        const preMeta = extra?.preMeta ?? options.windowMeta ?? null;
        const postLiveMeta = this.adapter
          ? await this.getAuthoritativeForegroundWindowMeta()
          : null;
        const validation = validateCaptureProviderMetadata({
          provider: captured,
          preCaptureMeta: preMeta,
          postCaptureMeta: postLiveMeta,
          requireProviderIdentity: extra?.fromCustomProvider === true && windowScoped,
          requirePostCaptureLiveMeta: Boolean(this.adapter) && windowScoped,
        });
        if (!validation.valid) {
          const reason =
            validation.reason ??
            "Capture provider returned conflicting or missing application metadata.";
          return {
            frame: null,
            captureMode,
            metadataConflict: true,
            metadataConflictReason: reason,
            unavailableReason: reason,
            ...(extra?.requestedBounds ? { requestedBounds: extra.requestedBounds } : {}),
            ...(extra?.requestedWindowId ? { requestedWindowId: extra.requestedWindowId } : {}),
          };
        }

        const luma = captured.png
          ? await convertFrameToCoWorkingLuma(captured.png, {
              width: targetW,
              height: targetH,
              permittedRegion: options.permittedRegion,
            })
          : captured.rgba && captured.width && captured.height
            ? await convertFrameToCoWorkingLuma(
                { rgba: captured.rgba, width: captured.width, height: captured.height },
                {
                  width: targetW,
                  height: targetH,
                  permittedRegion: options.permittedRegion,
                },
              )
            : null;
        if (!luma) {
          return { frame: null, unavailableReason: "Capture frame missing PNG or RGBA payload." };
        }
        const resolvedApp = validation.canonicalApp ?? postLiveMeta?.app ?? preMeta?.app ?? "";
        const resolvedTitle =
          validation.canonicalTitle ?? postLiveMeta?.title ?? preMeta?.title ?? "";
        const resolvedWindowId =
          validation.canonicalWindowId ?? postLiveMeta?.windowId ?? preMeta?.windowId;
        const resolvedPrivate = Boolean(
          captured.isPrivate || preMeta?.isPrivate || postLiveMeta?.isPrivate,
        );
        return {
          frame: {
            atMs: Date.now(),
            width: targetW,
            height: targetH,
            luma,
            app: resolvedApp,
            title: resolvedTitle,
            ...(captured.appName !== undefined ? { appName: captured.appName } : {}),
            ...(captured.processName !== undefined ? { processName: captured.processName } : {}),
            ...(captured.windowTitle !== undefined ? { windowTitle: captured.windowTitle } : {}),
            ...(captured.sourceApp !== undefined ? { sourceApp: captured.sourceApp } : {}),
            ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
            ...(resolvedPrivate ? { isPrivate: true } : {}),
          },
          ownedBuffer: true,
          captureMode,
          ...(extra?.requestedBounds ? { requestedBounds: extra.requestedBounds } : {}),
          ...(extra?.requestedWindowId ? { requestedWindowId: extra.requestedWindowId } : {}),
        };
      } finally {
        captured.png?.fill(0);
        captured.rgba?.fill(0);
      }
    };

    const metaFromTarget = (
      t: CoWorkingWindowCaptureTarget | undefined,
    ): CoWorkingWindowMeta | null => {
      if (!t) return options.windowMeta ?? null;
      return {
        app: t.expectedApp,
        title: t.expectedTitle ?? options.windowMeta?.title ?? "",
        ...(t.expectedWindowId ? { windowId: t.expectedWindowId } : {}),
        ...(t.expectedBounds ? { windowBounds: { ...t.expectedBounds } } : {}),
        ...(t.desktopBounds ? { desktopBounds: { ...t.desktopBounds } } : {}),
        ...(options.windowMeta?.isPrivate ? { isPrivate: true } : {}),
      };
    };

    if (windowScoped && this.customWindowScopedCapture) {
      const baseTarget = buildTarget();
      let abortedByVerify = false;
      const target: CoWorkingWindowCaptureTarget = {
        ...baseTarget,
        verifyStillForeground: async () => {
          const ok = await baseTarget.verifyStillForeground().catch(() => false);
          if (!ok) abortedByVerify = true;
          return ok;
        },
      };
      const stillOk = await target.verifyStillForeground();
      if (!stillOk) {
        return {
          frame: null,
          abortedBeforeCapture: true,
        };
      }
      if (baseTarget.expectedWindowId) target.expectedWindowId = baseTarget.expectedWindowId;
      if (baseTarget.expectedBounds) target.expectedBounds = { ...baseTarget.expectedBounds };
      let captured: WindowScopedCapturePayload | null;
      try {
        captured = await this.customWindowScopedCapture(target);
      } catch (error: unknown) {
        return {
          frame: null,
          unavailableReason: withoutSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
      if (!captured && abortedByVerify) {
        return {
          frame: null,
          abortedBeforeCapture: true,
        };
      }
      return payloadToFrameResult(captured, "window_scoped", {
        fromCustomProvider: true,
        preMeta: metaFromTarget(baseTarget),
        ...(target.expectedBounds ? { requestedBounds: { ...target.expectedBounds } } : {}),
        ...(target.expectedWindowId ? { requestedWindowId: target.expectedWindowId } : {}),
      });
    }

    if (this.customCoWorkingCapture) {
      const baseTarget = options.windowTarget ?? (windowScoped ? buildTarget() : undefined);
      let abortedByVerify = false;
      const target = baseTarget
        ? {
            ...baseTarget,
            verifyStillForeground: async () => {
              const ok = await baseTarget.verifyStillForeground().catch(() => false);
              if (!ok) abortedByVerify = true;
              return ok;
            },
          }
        : undefined;
      if (target?.verifyStillForeground) {
        const stillOk = await target.verifyStillForeground();
        if (!stillOk) {
          return {
            frame: null,
            abortedBeforeCapture: true,
          };
        }
        if (baseTarget?.expectedWindowId) target.expectedWindowId = baseTarget.expectedWindowId;
        if (baseTarget?.expectedBounds) target.expectedBounds = { ...baseTarget.expectedBounds };
      }
      let captured: WindowScopedCapturePayload | null;
      try {
        captured = await this.customCoWorkingCapture(options.signal, {
          signal: effectiveSignal,
          windowScoped,
          ...(target ? { windowTarget: target } : {}),
        });
      } catch (error: unknown) {
        return {
          frame: null,
          unavailableReason: withoutSecrets(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
      if (!captured && abortedByVerify) {
        return {
          frame: null,
          abortedBeforeCapture: true,
        };
      }
      return payloadToFrameResult(captured, windowScoped ? "window_scoped" : "whole_screen", {
        fromCustomProvider: true,
        preMeta: metaFromTarget(baseTarget),
        ...(target?.expectedBounds ? { requestedBounds: { ...target.expectedBounds } } : {}),
        ...(target?.expectedWindowId ? { requestedWindowId: target.expectedWindowId } : {}),
      });
    }

    if (
      !this.adapter &&
      !this.customWindowRegionCapture &&
      !this.captureCommandRunner &&
      process.platform === "linux" &&
      !process.env["DISPLAY"] &&
      !process.env["WAYLAND_DISPLAY"]
    ) {
      return {
        frame: null,
        unavailableReason:
          "Headless display environment: neither DISPLAY nor WAYLAND_DISPLAY is available for screen capture.",
      };
    }

    const file = join(this.workDir, `cowork-${randomBytes(6).toString("hex")}.png`);
    let rawPng: Buffer | null = null;
    try {
      if (windowScoped) {
        const target = buildTarget();
        const initialBounds =
          normalizePositivePixelRect(target.expectedBounds) ??
          normalizePositivePixelRect(options.windowMeta?.windowBounds);
        const capRes = await this.captureWindowRegion({
          file,
          expectedApp: target.expectedApp,
          ...(target.expectedTitle ? { expectedTitle: target.expectedTitle } : {}),
          ...(target.expectedWindowId ? { expectedWindowId: target.expectedWindowId } : {}),
          expectedBounds: initialBounds ?? { x: 0, y: 0, width: 0, height: 0 },
          ...(target.desktopBounds ? { desktopBounds: target.desktopBounds } : {}),
          getExpectedBounds: () => target.expectedBounds,
          getExpectedWindowId: () => target.expectedWindowId,
          verifyStillForeground: target.verifyStillForeground,
          signal: options.signal ?? target.signal,
        });
        if (!capRes.captured || capRes.abortedBeforeCapture) {
          return {
            frame: null,
            abortedBeforeCapture: true,
            ...(capRes.abortedReason ? { abortedReason: capRes.abortedReason } : {}),
            ...(capRes.unavailableReason ? { unavailableReason: capRes.unavailableReason } : {}),
          };
        }
        rawPng = await readFile(file);
        await rm(file, { force: true }).catch(() => undefined);
        const luma = await convertFrameToCoWorkingLuma(rawPng, {
          width: targetW,
          height: targetH,
          permittedRegion: options.permittedRegion,
        });
        const meta = await resolveMeta();
        return {
          frame: {
            atMs: Date.now(),
            width: targetW,
            height: targetH,
            luma,
            app: meta.app,
            title: meta.title,
            ...(meta.windowId ? { windowId: meta.windowId } : {}),
            ...(meta.isPrivate ? { isPrivate: true } : {}),
          },
          ownedBuffer: true,
          captureMode: "window_scoped",
          requestedBounds: capRes.requestedBounds,
          ...(capRes.requestedWindowId ? { requestedWindowId: capRes.requestedWindowId } : {}),
        };
      }

      // Unscoped whole-screen capture: still verify foreground safety state atomically BEFORE
      // touching disk or invoking the OS screenshot command.
      if (options.windowTarget?.verifyStillForeground) {
        const stillOk = await options.windowTarget.verifyStillForeground().catch(() => false);
        if (!stillOk) {
          return {
            frame: null,
            abortedBeforeCapture: true,
          };
        }
      }
      await mkdir(this.workDir, { recursive: true, mode: 0o700 });
      await this.captureWholeScreen(file, options.signal);
      rawPng = await readFile(file);
      await rm(file, { force: true }).catch(() => undefined);
      const luma = await convertFrameToCoWorkingLuma(rawPng, {
        width: targetW,
        height: targetH,
        permittedRegion: options.permittedRegion,
      });
      const meta = await resolveMeta();
      return {
        frame: {
          atMs: Date.now(),
          width: targetW,
          height: targetH,
          luma,
          app: meta.app,
          title: meta.title,
          ...(meta.windowId ? { windowId: meta.windowId } : {}),
          ...(meta.isPrivate ? { isPrivate: true } : {}),
        },
        ownedBuffer: true,
        captureMode: "whole_screen",
      };
    } catch (error: unknown) {
      return {
        frame: null,
        unavailableReason: withoutSecrets(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      rawPng?.fill(0);
      await rm(file, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Builds a production periodic `sampleFrame` callback wired into `CoWorkingSessionController`
   * so `sight.cowork.start` runs a real non-overlapping screen capture loop.
   */
  createProductionCoWorkingFrameSampler(options: {
    getWindowMeta?: () => Promise<CoWorkingWindowMeta | null> | CoWorkingWindowMeta | null;
    getPermittedRegion?: () => VisualRect | undefined;
    width?: number;
    height?: number;
  } = {}): (
    signal: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ) => Promise<CoWorkingSampleFrameResult> {
    return async (
      signal: AbortSignal,
      context?: CoWorkingCaptureExecutionContext,
    ): Promise<CoWorkingSampleFrameResult> => {
      const windowMeta: CoWorkingWindowMeta | null = context?.windowTarget
        ? {
            app: context.windowTarget.expectedApp,
            title: context.windowTarget.expectedTitle ?? "",
            ...(context.windowTarget.expectedWindowId
              ? { windowId: context.windowTarget.expectedWindowId }
              : {}),
            ...(context.windowTarget.expectedBounds
              ? { windowBounds: { ...context.windowTarget.expectedBounds } }
              : {}),
            ...(context.windowTarget.desktopBounds
              ? { desktopBounds: { ...context.windowTarget.desktopBounds } }
              : {}),
          }
        : options.getWindowMeta
          ? await Promise.resolve(options.getWindowMeta()).catch(() => null)
          : null;
      return this.captureCoWorkingLumaFrame({
        width: options.width ?? COWORK_CAPTURE_WIDTH,
        height: options.height ?? COWORK_CAPTURE_HEIGHT,
        signal,
        windowMeta,
        permittedRegion: options.getPermittedRegion?.(),
        ...(context?.windowScoped ? { windowScoped: true } : {}),
        ...(context?.windowTarget ? { windowTarget: context.windowTarget } : {}),
      });
    };
  }

  /**
   * RAM-only cropped OCR helper for co-working follow-up checks.
   * Crops strictly in memory without writing frames to disk and sanitizes OCR output.
   */
  async recognizeCroppedImageBuffer(
    imageBuf: Buffer,
    options?: {
      crop?: VisualRect;
      signal?: AbortSignal;
      app?: string;
      title?: string;
    },
  ): Promise<{ text: string; boxes: OcrBox[]; engine: OcrEngine; ms: number }> {
    const sharp = await loadSharp();
    const meta = await sharp(imageBuf, { limitInputPixels: 25_000_000 }).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width <= 0 || height <= 0) {
      return { text: "", boxes: [], engine: "tesseract", ms: 0 };
    }
    let workBuf = imageBuf;
    let outW = width;
    let outH = height;
    try {
      if (options?.crop) {
        const rect = resolveVisualRectToPixels(options.crop, width, height);
        if (!rect || rect.width < 4 || rect.height < 4) {
          return { text: "", boxes: [], engine: "tesseract", ms: 0 };
        }
        workBuf = await sharp(imageBuf, { limitInputPixels: 25_000_000 })
          .extract({ left: rect.x, top: rect.y, width: rect.width, height: rect.height })
          .png()
          .toBuffer();
        outW = rect.width;
        outH = rect.height;
      }
      this.noteVisualCapture({
        source: "video_frame",
        ...(options?.app ? { app: options.app } : {}),
        ...(options?.title ? { title: options.title } : {}),
      });
      const ocr = await this.ocr.recognize(workBuf, {
        signal: options?.signal,
        imageSize: { width: outW, height: outH },
        background: true,
        cropTopStrip: false,
      });
      return {
        text: sanitizeVisualText(tidyRecognisedText(ocr.text), MAX_TEXT_CHARS),
        boxes: ocr.boxes,
        engine: ocr.engine,
        ms: ocr.ms,
      };
    } finally {
      if (workBuf !== imageBuf) {
        workBuf.fill(0);
      }
    }
  }

  /**
   * True while the picture model (Florence-2) is neither on this computer nor allowed to be
   * downloaded: a look then gives the text on the screen without a description of it, unless
   * the optional local `llama-server` describer answers instead.
   */
  pictureModelMissing(): boolean {
    return this.pictureModelState() === "not-allowed";
  }

  /**
   * Where the picture model stands, for the words that ask before a look: on this computer,
   * not here and not allowed (a look gives text only), or not here and allowed (a look
   * downloads it first).
   */
  pictureModelState(): "here" | "not-allowed" | "to-download" {
    if (helperModelOnDisk("florence2", this.cacheDir)) return "here";
    return this.mayDownload("florence2") ? "to-download" : "not-allowed";
  }

  /** A picture that went undescribed: said quietly when it is the download that is missing. */
  private undescribed(error: unknown, what: string): Described {
    if (isHelperModelNotDownloaded(error)) {
      this.onModelNeeded?.(error.keys);
      return { description: "", needsDownload: true };
    }
    console.warn(`[sight] ${what} could not be described:`, error);
    return { description: "" };
  }

  /** True once any non-allowlisted window or screen capture has tripped the visual taint latch. */
  isVisuallyTainted(): boolean {
    return this.visualTaint.tainted;
  }

  getVisualTaintState(): Readonly<VisualTaintState> {
    return {
      ...this.visualTaint,
      lastWindow: this.visualTaint.lastWindow ? { ...this.visualTaint.lastWindow } : null,
    };
  }

  getSafeWindowAllowlist(): readonly string[] {
    return [...this.safeWindowAllowlist];
  }

  setSafeWindowAllowlist(apps: readonly string[]): void {
    this.safeWindowAllowlist = [...apps];
  }

  /** Resets the per-turn visual taint latch (e.g. at the start of a fresh user turn). */
  resetVisualTaint(): void {
    this.visualTaint = {
      tainted: false,
      trippedAtMs: null,
      lastSource: null,
      lastWindow: null,
      tripCount: 0,
    };
  }

  /**
   * Evaluates a visual capture against `safeWindowAllowlist` (empty by default).
   * Any non-allowlisted capture trips the visual taint latch and invokes `onOutsideText`.
   */
  noteVisualCapture(target: VisualCaptureTarget): { tainted: boolean; event?: VisualTaintEvent } {
    if (isWindowAllowlisted(target, this.safeWindowAllowlist)) {
      return { tainted: false };
    }
    const atMs = Date.now();
    const label = target.app || target.title || target.source;
    const event: VisualTaintEvent = {
      atMs,
      source: target.source,
      ...(target.app ? { app: target.app } : {}),
      ...(target.title ? { title: target.title } : {}),
      reason: `Captured non-allowlisted visual source "${label}" (${target.source}); tripping visual prompt-injection taint latch.`,
    };
    this.visualTaint = {
      tainted: true,
      trippedAtMs: atMs,
      lastSource: target.source,
      lastWindow:
        target.app || target.title
          ? { ...(target.app ? { app: target.app } : {}), ...(target.title ? { title: target.title } : {}) }
          : null,
      tripCount: this.visualTaint.tripCount + 1,
    };
    this.onOutsideText?.(event);
    return { tainted: true, event };
  }

  /** Pushes a downsampled viewport frame into the non-persistent rolling temporal ring buffer. */
  pushVideoFrame(frame: VideoFrameInput): VideoPushResult {
    const internalCheck = validateCaptureProviderMetadata({ provider: frame });
    if (!internalCheck.valid) {
      frame.luma.fill(0);
      return { buffered: false, droppedPrivate: false, changed: false, changeScore: 0 };
    }
    const res = this.videoBuffer.pushFrame(frame);
    if (res.buffered) {
      this.noteVisualCapture({ source: "video_frame", app: frame.app, title: frame.title });
    }
    return res;
  }

  /** Returns recent non-private frames kept in the rolling buffer. */
  recentVideoFrames(count?: number): VideoFrameInput[] {
    return this.videoBuffer.recent(count);
  }

  /** Summarizes recent non-private buffered frame transitions as compact context text. */
  recentVideoContext(count = 5): string {
    const frames = this.videoBuffer.recent(count);
    if (frames.length === 0) return "";
    return frames
      .map(
        (frame) =>
          `[${new Date(frame.atMs).toISOString()}] ${frame.app}: "${frame.title}" (${frame.width}x${frame.height})`,
      )
      .join("\n");
  }

  /** Clears buffered rolling video frames immediately. */
  clearVideoBuffer(): void {
    this.videoBuffer.clear();
  }

  /** Starts a non-overlapping, throttled background sampler that never stalls a CPU core. */
  startVideoBufferLoop(options: {
    intervalMs?: number;
    sample: () => Promise<VideoFrameInput | null>;
  }): void {
    this.stopVideoBufferLoop();
    const intervalMs = Math.max(250, options.intervalMs ?? 1500);
    this.videoTimer = setInterval(() => {
      if (this.videoInFlight) return;
      this.videoInFlight = true;
      void options
        .sample()
        .then((frame) => {
          if (!frame) return;
          if (!validateCaptureProviderMetadata({ provider: frame }).valid) {
            frame.luma.fill(0);
            return;
          }
          this.videoBuffer.pushFrame(frame);
        })
        .catch((error: unknown) => {
          console.warn("[sight] video buffer sample skipped:", error);
        })
        .finally(() => {
          this.videoInFlight = false;
        });
    }, intervalMs);
    this.videoTimer.unref();
  }

  /** Stops the background video sampler without touching disk. */
  stopVideoBufferLoop(): void {
    if (this.videoTimer) clearInterval(this.videoTimer);
    this.videoTimer = null;
    this.videoInFlight = false;
  }

  private async captureWholeScreen(file: string, signal?: AbortSignal): Promise<void> {
    if (this.adapter) {
      await this.adapter.screenCapture.captureScreen(file);
      return;
    }
    await run("spectacle", ["-b", "-n", "-f", "-o", file], 15_000, signal);
  }

  private async captureActiveWindow(
    file: string,
    signal?: AbortSignal,
  ): Promise<{ app?: string; title?: string } | null> {
    if (this.adapter) {
      const layout = await this.adapter.windowManager.layout().catch(() => null);
      const active = layout?.windows.find((win) => win.active && !win.minimized);
      if (active) {
        await this.adapter.screenCapture.captureWindow(active, file);
        return { app: active.app, title: active.title };
      }
      await this.adapter.screenCapture.captureScreen(file);
      return null;
    }
    await run("spectacle", ["-b", "-n", "-a", "-o", file], 15_000, signal);
    return null;
  }

  /** Takes a picture of the whole screen, reads it, and deletes it. */
  async lookAtScreen(
    signal?: AbortSignal,
    options?: {
      question?: string;
      windowTitle?: string;
      desktop?: { width: number; height: number; originX?: number; originY?: number };
      maskRects?: readonly { x: number; y: number; width: number; height: number }[];
    },
  ): Promise<Seen> {
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const file = join(this.workDir, `screen-${randomBytes(6).toString("hex")}.png`);
    try {
      await this.captureWholeScreen(file, signal);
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
      const latch = this.noteVisualCapture({
        source: "screen",
        ...(options?.windowTitle ? { title: options.windowTitle } : {}),
      });
      const seen = await this.read(file, signal, options);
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
  async lookAtWindowWithSom(options: {
    window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
    desktop: { width: number; height: number; originX?: number; originY?: number };
    controls: readonly Control[];
    /** Her own windows' boxes in layout units: no mark is made on them. */
    excludeRects?: readonly { x: number; y: number; width: number; height: number }[];
    /** Private or excluded windows overlapping this window (in window-local layout units): blacked out before OCR/vision. */
    maskRects?: readonly { x: number; y: number; width: number; height: number }[];
    question?: string;
    signal?: AbortSignal;
  }): Promise<SomSeen> {
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const tag = randomBytes(6).toString("hex");
    const screenFile = join(this.workDir, `som-screen-${tag}.png`);
    const annotatedFile = join(this.workDir, `som-ann-${tag}.png`);
    try {
      await this.captureWholeScreen(screenFile, options.signal);
      const latch = this.noteVisualCapture({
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

      this.busy += 1;
      if (this.restTimer) clearTimeout(this.restTimer);
      try {
        const ocr = await this.ocr.recognize(cropBuf, {
          signal: options.signal,
          imageSize: { width: cropW, height: cropH },
        });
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
        const visual = await this.describeWithFallback(annotatedFile, somBuf, {
          mode: "som",
          ...(options.question ? { question: options.question } : {}),
          ...(options.window.title ? { windowTitle: options.window.title } : {}),
          marksHint: describeSomMarks(marks),
          signal: options.signal,
        }).catch((error: unknown) => this.undescribed(error, "the SoM window"));
        return {
          description: sanitizeVisualText(visual.description, 1200),
          text: sanitizeVisualText(ocr.text, MAX_TEXT_CHARS),
          marks,
          ocrMs: ocr.ms,
          engine: ocr.engine,
          outsideText: true,
          visualTaintTripped: latch.tainted,
          ...(visual.visionEngine ? { visionEngine: visual.visionEngine } : {}),
          ...(visual.needsDownload ? { descriptionNeedsDownload: true as const } : {}),
        };
      } finally {
        this.busy -= 1;
        if (this.busy === 0) {
          this.restTimer = setTimeout(() => void this.rest(), REST_AFTER_MS);
          this.restTimer.unref();
        }
      }
    } finally {
      await Promise.allSettled([
        rm(screenFile, { force: true }),
        rm(annotatedFile, { force: true }),
      ]);
    }
  }

  hasVisualGrounder(): boolean {
    return this.visualGrounder !== undefined;
  }

  /**
   * Last-resort opaque-canvas coordinate grounding inside a single window.
   * Checks `shouldInvokeVisualGrounder(a11yCtx)` BEFORE capturing any screenshot.
   */
  async groundTargetInWindow(options: {
    window: { x: number; y: number; width: number; height: number; title?: string; app?: string };
    desktop: { width: number; height: number; originX?: number; originY?: number };
    controls: readonly Control[];
    targetDescription: string;
    visualGrounder?: HybridVisualGrounder;
    signal?: AbortSignal;
  }): Promise<WindowVisualGroundResult> {
    const grounder = options.visualGrounder ?? this.visualGrounder;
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

    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const tag = randomBytes(6).toString("hex");
    const screenFile = join(this.workDir, `ground-screen-${tag}.png`);
    try {
      await this.captureWholeScreen(screenFile, options.signal);
      const latch = this.noteVisualCapture({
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
  async readFrontWindow(signal?: AbortSignal): Promise<string> {
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const file = join(this.workDir, `front-${randomBytes(6).toString("hex")}.png`);
    try {
      const captured = await this.captureActiveWindow(file, signal);
      this.noteVisualCapture({
        source: "front_window",
        ...(captured?.app ? { app: captured.app } : {}),
        ...(captured?.title ? { title: captured.title } : {}),
      });
      await enlargeIfSmall(file);
      // Lowest priority: this runs unasked, so it must never be what makes the PC feel slow.
      const ocr = await this.ocr.recognize(file, { signal, background: true });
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
  async findOnScreen(
    phrase: string,
    signal?: AbortSignal,
    within?: { left: number; top: number; width: number; height: number },
  ): Promise<TextSpot[]> {
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const file = join(this.workDir, `find-${randomBytes(6).toString("hex")}.png`);
    try {
      await this.captureWholeScreen(file, signal);
      this.noteVisualCapture({ source: "find_on_screen" });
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

      const ocr = await this.ocr.recognize(buf, { signal, imageSize: { width: outW, height: outH } });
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
  async read(
    file: string,
    signal?: AbortSignal,
    options?: { question?: string; windowTitle?: string },
  ): Promise<Seen> {
    this.busy += 1;
    if (this.restTimer) clearTimeout(this.restTimer);
    try {
      const [visual, ocrResult] = await Promise.all([
        this.describeWithFallback(file, null, {
          mode: "screen",
          ...(options?.question ? { question: options.question } : {}),
          ...(options?.windowTitle ? { windowTitle: options.windowTitle } : {}),
          signal,
        }).catch((error: unknown) => this.undescribed(error, "the picture")),
        this.ocr
          .recognize(file, { signal })
          .catch(() => ({ boxes: [], text: "", engine: "tesseract" as const, ms: 0 })),
      ]);
      return {
        description: sanitizeVisualText(visual.description, 1200),
        text: sanitizeVisualText(tidyRecognisedText(ocrResult.text), MAX_TEXT_CHARS),
        outsideText: true,
        ...(visual.visionEngine ? { visionEngine: visual.visionEngine } : {}),
        ...(visual.needsDownload ? { descriptionNeedsDownload: true as const } : {}),
      };
    } finally {
      this.busy -= 1;
      if (this.busy === 0) {
        this.restTimer = setTimeout(() => void this.rest(), REST_AFTER_MS);
        this.restTimer.unref();
      }
    }
  }

  /**
   * Inspects an in-memory JPEG/PNG buffer (e.g. a borrowed phone camera frame) with zero
   * persistence to the data folder or workspace. Always trips the visual taint latch for
   * external camera sources, validates pixel bounds against decompression bombs, and runs
   * local vision + OCR (using only RAM or transient `workDir` tmpfs deleted in `finally`).
   */
  async readImageBuffer(
    imageBytes: Buffer,
    options?: {
      source?: VisualCaptureSource;
      question?: string;
      maxDimensionPx?: number;
      signal?: AbortSignal;
    },
  ): Promise<Seen & { width?: number; height?: number }> {
    const source: VisualCaptureSource = options?.source ?? "phone_camera";
    const latch = this.noteVisualCapture({ source });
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

    this.busy += 1;
    if (this.restTimer) clearTimeout(this.restTimer);
    let tempFile: string | null = null;
    try {
      const needFileForVision = !this.visionSidecar && !this.pictureModelMissing();
      const ensureTempFile = async (): Promise<string> => {
        if (tempFile) return tempFile;
        await mkdir(this.workDir, { recursive: true, mode: 0o700 });
        const file = join(this.workDir, `phone-cam-${randomBytes(6).toString("hex")}.png`);
        await writeFile(file, pngBuf, { mode: 0o600 });
        tempFile = file;
        return file;
      };

      const describePromise: Promise<Described> = (async () => {
        if (this.visionSidecar) {
          try {
            const nativeDesc = await this.visionSidecar.describeImage(pngBuf, {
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
          return this.undescribed(
            new HelperModelNotDownloadedError("Describing a picture", ["florence2"]),
            "the phone camera frame",
          );
        }
        const file = await ensureTempFile();
        return this.describe(file)
          .then((description) => ({
            description,
            ...(description ? { visionEngine: "florence-2" as const } : {}),
          }))
          .catch((error: unknown) => this.undescribed(error, "the phone camera frame"));
      })();

      const ocrPromise = (async () => {
        // Keep even fallback OCR scratch inside workDir (tmpfs on Linux) with cropTopStrip disabled.
        const file = await ensureTempFile();
        return this.ocr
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
      this.busy -= 1;
      if (this.busy === 0) {
        this.restTimer = setTimeout(() => void this.rest(), REST_AFTER_MS);
        this.restTimer.unref();
      }
    }
  }

  /** Releases only the Florence-2 ONNX vision session (used by `onnxPool` pressure/idle eviction). */
  async restVisionOnly(): Promise<void> {
    if (this.busy > 0) return;
    const loaded = this.vision;
    this.vision = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_FLORENCE2_ID);
    if (loaded) {
      await loaded.then((vision) => vision.model.dispose()).catch(() => undefined);
    }
  }

  /** Lets go of the vision and OCR models' memory. They load again when next needed. */
  async rest(): Promise<void> {
    this.stopVideoBufferLoop();
    this.coWorkingController?.stopSession("sight-rest");
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    if (this.busy > 0) return;
    const loaded = this.vision;
    this.vision = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_FLORENCE2_ID);
    await Promise.allSettled([
      loaded ? loaded.then((vision) => vision.model.dispose()) : Promise.resolve(),
      this.visionSidecar ? this.visionSidecar.dispose() : Promise.resolve(),
      this.ocr.rest(),
    ]);
  }

  private async describeWithFallback(
    file: string,
    imageBuf: Buffer | null,
    options: VisionDescribeOptions,
  ): Promise<Described> {
    if (this.visionSidecar) {
      try {
        const png = imageBuf ?? (await readFile(file));
        const nativeDesc = await this.visionSidecar.describeImage(png, options);
        if (nativeDesc && nativeDesc.trim().length > 0) {
          return { description: nativeDesc, visionEngine: "llama-mmproj" };
        }
      } catch (error) {
        console.warn("[sight] local llama-server vision fallback to Florence-2:", error);
      }
    }
    const description = await this.describe(file);
    return {
      description,
      ...(description ? { visionEngine: "florence-2" as const } : {}),
    };
  }

  private async describe(file: string): Promise<string> {
    const vision = await this.load();
    const leased = this.resourceGovernor?.onnxPool.acquire(ONNX_POOL_FLORENCE2_ID) ?? false;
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
      if (leased) this.resourceGovernor?.onnxPool.release(ONNX_POOL_FLORENCE2_ID);
    }
  }

  private load(): Promise<Vision> {
    if (!this.vision) {
      const mayDownload = this.mayDownload("florence2");
      // Not here and not allowed: refused before the library is asked, so nothing is fetched.
      if (!this.customVisionLoader && this.pictureModelMissing()) {
        return Promise.reject(
          new HelperModelNotDownloadedError("Describing a picture", ["florence2"]),
        );
      }
      // Only the pinned files of the model, each checked against its digest (verifiedHub.ts).
      // Files already here are read without asking anyone; one that is missing or does not
      // match its pin is fetched only once the user has allowed it.
      const options = { repos: [MODEL], cacheDir: this.cacheDir, mayDownload };
      const loading = (async (): Promise<Vision> => {
        await this.resourceGovernor?.onnxPool.prepareAllocation({
          id: ONNX_POOL_FLORENCE2_ID,
          label: "Sight Vision (Florence-2)",
          estimatedRamBytes: ESTIMATED_FLORENCE2_RAM_BYTES,
        });
        if (this.customVisionLoader) {
          return this.customVisionLoader();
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
      this.vision = loading;
      loading.then(
        () => {
          if (this.vision !== loading) return;
          this.resourceGovernor?.onnxPool.register({
            id: ONNX_POOL_FLORENCE2_ID,
            label: "Sight Vision (Florence-2)",
            owner: "sight",
            executionProvider: "cpu",
            estimatedRamBytes: ESTIMATED_FLORENCE2_RAM_BYTES,
            estimatedVramBytes: 0,
            idleEvictMs: REST_AFTER_MS,
            priority: 10,
            dispose: () => this.restVisionOnly(),
          });
        },
        () => {
          if (this.vision === loading) this.vision = null;
        },
      );
    }
    return this.vision;
  }
}
