import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import type * as OrtModule from "onnxruntime-node";
import { loadSharp } from "./lazySharp.ts";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  type ResourceGovernor,
} from "./resourceGovernor.ts";
import { isPrivateLanHost } from "./workerMesh.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";

let ortPromise: Promise<typeof OrtModule> | null = null;

function loadOrt(): Promise<typeof OrtModule> {
  ortPromise ??= import("onnxruntime-node").catch((error: unknown) => {
    ortPromise = null;
    throw error;
  });
  return ortPromise;
}

/**
 * Fast local OCR for desktop windows and menus.
 *
 * Uses PP-OCRv4 ONNX models (det + rec) with CUDA when available and not yielding to a
 * fullscreen game (falling back to multi-core ONNX CPU when needed), and falls back to
 * cropped-window Tesseract TSV plus a 2× upscaled menu-bar strip when ONNX models have not
 * been installed yet.
 */

export interface OcrBox {
  text: string;
  line: string;
  near: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  confidence: number;
}

export type OcrEngine = "onnx-cuda" | "onnx-cpu" | "tesseract" | "glm-ocr" | "paddleocr-vl";

export interface OcrResult {
  boxes: OcrBox[];
  text: string;
  engine: OcrEngine;
  ms: number;
}

export interface TextSpot {
  line: string;
  near: string;
  x: number;
  y: number;
}

const MAX_TEXT_CHARS = 5000;
const REST_AFTER_MS = DEFAULT_ONNX_IDLE_EVICT_MS;
export const ONNX_POOL_OCR_ID = "ocr:ppocrv4";
/** Conservative CPU RAM footprint estimate for PP-OCRv4 det + rec ONNX sessions. */
export const ESTIMATED_OCR_RAM_BYTES = 180 * MIB;
const ESTIMATED_OCR_CUDA_VRAM_BYTES = 160 * MIB;
const DET_MAX_SIDE = 960;
const REC_HEIGHT = 48;
const REC_MAX_WIDTH = 640;
/** The same for a strip in which every letter counts: a long address is not squeezed. */
const REC_MAX_WIDTH_CLOSE_UP = 2560;
/** As many pixels as a whole screen has at `DET_MAX_SIDE`, twice over. */
const DET_MAX_CLOSE_UP_PIXELS = 2 * DET_MAX_SIDE * 540;
/**
 * The detector marks the core of a line, not all of it, and its makers let every box grow by this
 * ratio of its area to its outline (`text_det_unclip_ratio`). With less, the first letter is cut in
 * half: "bing.com" is read as "oing.com". Only for close-ups: on a whole screen, looked at in half
 * its size, such boxes reach into the lines above and below.
 */
const DET_UNCLIP_RATIO = 1.5;

const SHORT_UI_WORDS = new Set([
  "ok",
  "no",
  "go",
  "on",
  "up",
  "in",
  "to",
  "by",
  "at",
  "or",
  "id",
  "ui",
  "os",
  "3d",
  "2d",
]);

const SHORT_UI_SYMBOLS = new Set(["+", "-", "×", "÷", "=", "✓", "✔", "✕", "✖", "?"]);

/** True when a short token is a real UI label rather than 1-2 character speck noise. */
export function isShortUiLabel(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (SHORT_UI_SYMBOLS.has(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (SHORT_UI_WORDS.has(lower)) return true;
  if (/^f(?:[1-9]|1[0-2])$/i.test(trimmed)) return true;
  if (/^\d{1,2}$/.test(trimmed)) return true;
  return (trimmed.match(/[\p{L}\p{N}]/gu) ?? []).length >= 3;
}

function isReadableLine(lineText: string, words: readonly { text: string; confidence: number }[]): boolean {
  const alnum = (lineText.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alnum >= 3) return true;
  return words.some((word) => isShortUiLabel(word.text) && word.confidence >= 0.45);
}

interface RawTsvWord {
  lineKey: string;
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  confidence: number;
}

/** Parses Tesseract `--psm ... tsv` output into normalized `OcrBox` entries. */
export function parseTsvBoxes(
  tsv: string,
  imageSize: { width: number; height: number },
): OcrBox[] {
  if (imageSize.width <= 0 || imageSize.height <= 0) return [];
  const grouped = new Map<string, RawTsvWord[]>();
  for (const row of tsv.split("\n")) {
    const cells = row.split("\t");
    if (cells.length < 12 || cells[0] !== "5") continue;
    const [leftRaw, topRaw, widthRaw, heightRaw, confRaw] = cells.slice(6, 11).map(Number);
    const text = cells.slice(11).join("\t").trim();
    if (!text) continue;
    if (
      leftRaw === undefined ||
      topRaw === undefined ||
      widthRaw === undefined ||
      heightRaw === undefined ||
      !Number.isFinite(leftRaw) ||
      !Number.isFinite(topRaw) ||
      !Number.isFinite(widthRaw) ||
      !Number.isFinite(heightRaw)
    ) {
      continue;
    }
    if (widthRaw <= 0 || heightRaw <= 0) continue;
    const left = Math.max(0, Math.min(imageSize.width - 1, leftRaw));
    const top = Math.max(0, Math.min(imageSize.height - 1, topRaw));
    const right = Math.max(left + 1, Math.min(imageSize.width, leftRaw + widthRaw));
    const bottom = Math.max(top + 1, Math.min(imageSize.height, topRaw + heightRaw));
    const confidence =
      typeof confRaw === "number" && Number.isFinite(confRaw) && confRaw >= 0
        ? Math.min(1, confRaw / 100)
        : 0.5;
    const lineKey = cells.slice(1, 5).join(".");
    const bucket = grouped.get(lineKey) ?? [];
    bucket.push({ lineKey, text, left, top, right, bottom, confidence });
    grouped.set(lineKey, bucket);
  }

  const out: OcrBox[] = [];
  for (const words of grouped.values()) {
    words.sort((a, b) => a.left - b.left);
    const lineText = words.map((word) => word.text).join(" ");
    if (!isReadableLine(lineText, words)) continue;
    const clippedLine = lineText.slice(0, 120);
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index];
      if (!word) continue;
      const near = words
        .slice(Math.max(0, index - 2), index + 3)
        .map((entry) => entry.text)
        .join(" ")
        .slice(0, 120);
      out.push({
        text: word.text,
        line: clippedLine,
        near,
        left: word.left,
        top: word.top,
        right: word.right,
        bottom: word.bottom,
        confidence: word.confidence,
      });
    }
  }
  return out;
}

function boxIou(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): number {
  const ix0 = Math.max(a.left, b.left);
  const iy0 = Math.max(a.top, b.top);
  const ix1 = Math.min(a.right, b.right);
  const iy1 = Math.min(a.bottom, b.bottom);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const areaA = Math.max(1, (a.right - a.left) * (a.bottom - a.top));
  const areaB = Math.max(1, (b.right - b.left) * (b.bottom - b.top));
  return inter / (areaA + areaB - inter);
}

/** Merges menu-bar strip OCR detections not already covered in `mainBoxes`. */
export function mergeMenuBarBoxes(
  mainBoxes: readonly OcrBox[],
  stripBoxes: readonly OcrBox[],
  iouThreshold = 0.35,
): OcrBox[] {
  const merged = [...mainBoxes];
  for (const candidate of stripBoxes) {
    const cx = (candidate.left + candidate.right) / 2;
    const cy = (candidate.top + candidate.bottom) / 2;
    const covered = mainBoxes.some((existing) => {
      if (boxIou(existing, candidate) >= iouThreshold) return true;
      return (
        cx >= existing.left &&
        cx <= existing.right &&
        cy >= existing.top &&
        cy <= existing.bottom
      );
    });
    if (!covered) merged.push(candidate);
  }
  return merged;
}

/**
 * Extracts merged word/line detection boxes from a PP-OCRv4 DBNet probability map
 * using 4-connected component analysis, scaled back to `(origW, origH)`. With `unclipRatio` the
 * boxes grow as the model expects, by that ratio of their area to their outline.
 */
export function extractDetBoxes(
  probMap: Float32Array,
  mapW: number,
  mapH: number,
  origW: number,
  origH: number,
  threshold = 0.3,
  unclipRatio?: number,
): { left: number; top: number; right: number; bottom: number; score: number }[] {
  if (mapW <= 0 || mapH <= 0 || origW <= 0 || origH <= 0) return [];
  const total = mapW * mapH;
  if (probMap.length < total) return [];
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const scaleX = origW / mapW;
  const scaleY = origH / mapH;
  const boxes: { left: number; top: number; right: number; bottom: number; score: number }[] = [];

  for (let startIdx = 0; startIdx < total; startIdx += 1) {
    if (visited[startIdx] || (probMap[startIdx] ?? 0) < threshold) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    visited[startIdx] = 1;

    let minX = mapW;
    let maxX = 0;
    let minY = mapH;
    let maxY = 0;
    let scoreSum = 0;
    let area = 0;

    while (head < tail) {
      const idx = queue[head++] ?? 0;
      const x = idx % mapW;
      const y = (idx - x) / mapW;
      const prob = probMap[idx] ?? 0;
      scoreSum += prob;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const neighbors = [
        x > 0 ? idx - 1 : -1,
        x + 1 < mapW ? idx + 1 : -1,
        y > 0 ? idx - mapW : -1,
        y + 1 < mapH ? idx + mapW : -1,
      ];
      for (const n of neighbors) {
        if (n >= 0 && !visited[n] && (probMap[n] ?? 0) >= threshold) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
    }

    if (area < 2) continue;
    const rawH = (maxY - minY + 1) * scaleY;
    const rawW = (maxX - minX + 1) * scaleX;
    const unclip =
      unclipRatio === undefined
        ? undefined
        : Math.round((rawW * rawH * unclipRatio) / (2 * (rawW + rawH)));
    const padX = unclip ?? Math.min(8, Math.max(0, Math.round(rawH * 0.12)));
    const padY = unclip ?? Math.min(6, Math.max(0, Math.round(rawH * 0.12)));
    const left = Math.max(0, Math.floor(minX * scaleX) - padX);
    const top = Math.max(0, Math.floor(minY * scaleY) - padY);
    const right = Math.min(origW, Math.ceil((maxX + 1) * scaleX) + padX);
    const bottom = Math.min(origH, Math.ceil((maxY + 1) * scaleY) + padY);
    if (right - left < 2 || bottom - top < 2) continue;
    boxes.push({
      left,
      top,
      right,
      bottom,
      score: scoreSum / area,
    });
  }

  return boxes.sort((a, b) => Math.floor(a.top / 16) - Math.floor(b.top / 16) || a.left - b.left);
}

/** PP-OCRv4 CTC greedy decode (class 0 = blank, classes `1..dict.length` -> `dict[idx - 1]`). */
export function ctcGreedyDecode(
  logits: Float32Array,
  timesteps: number,
  numClasses: number,
  dict: readonly string[],
): { text: string; confidence: number } {
  if (timesteps <= 0 || numClasses <= 1 || logits.length < timesteps * numClasses) {
    return { text: "", confidence: 0 };
  }
  const chars: string[] = [];
  let prevIdx = 0;
  let confSum = 0;
  let confCount = 0;

  for (let t = 0; t < timesteps; t += 1) {
    const offset = t * numClasses;
    let bestIdx = 0;
    let bestVal = -Infinity;
    let sumRaw = 0;
    let looksProb = true;
    for (let c = 0; c < numClasses; c += 1) {
      const val = logits[offset + c] ?? 0;
      if (val < -0.001 || val > 1.001) looksProb = false;
      sumRaw += val;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = c;
      }
    }
    if (bestIdx !== 0 && bestIdx !== prevIdx) {
      const token = dict[bestIdx - 1];
      if (token !== undefined) {
        chars.push(token);
        let prob = bestVal;
        if (!looksProb || Math.abs(sumRaw - 1) > 0.05) {
          let denom = 0;
          for (let c = 0; c < numClasses; c += 1) {
            denom += Math.exp((logits[offset + c] ?? 0) - bestVal);
          }
          prob = denom > 0 ? 1 / denom : 0;
        }
        confSum += Math.max(0, Math.min(1, prob));
        confCount += 1;
      }
    }
    prevIdx = bestIdx;
  }

  return {
    text: chars.join("").trim(),
    confidence: confCount > 0 ? confSum / confCount : 0,
  };
}

/** Puts boxes that stand side by side into rows, top to bottom, each from left to right. */
export function groupBoxesIntoLines<
  T extends Pick<OcrBox, "left" | "top" | "right" | "bottom">,
>(boxes: readonly T[]): T[][] {
  if (boxes.length === 0) return [];
  const sorted = [...boxes].sort(
    (a, b) => (a.top + a.bottom) / 2 - (b.top + b.bottom) / 2 || a.left - b.left,
  );
  const rows: { midY: number; height: number; boxes: T[] }[] = [];
  for (const box of sorted) {
    const midY = (box.top + box.bottom) / 2;
    const h = Math.max(8, box.bottom - box.top);
    const target = rows.find((row) => Math.abs(midY - row.midY) <= Math.max(8, row.height * 0.55));
    if (target) {
      target.boxes.push(box);
      const count = target.boxes.length;
      target.midY = (target.midY * (count - 1) + midY) / count;
      target.height = (target.height * (count - 1) + h) / count;
    } else {
      rows.push({ midY, height: h, boxes: [box] });
    }
  }
  return rows.map((row) => row.boxes.sort((a, b) => a.left - b.left));
}

/** Converts ordered OCR boxes into clean multi-line readable text. */
export function boxesToText(boxes: readonly OcrBox[], maxChars = MAX_TEXT_CHARS): string {
  const rows = groupBoxesIntoLines(boxes);
  const lines: string[] = [];
  for (const row of rows) {
    const joined = row
      .map((box) => box.text.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!joined) continue;
    if (isReadableLine(joined, row)) lines.push(joined);
  }
  const combined = lines.join("\n");
  return combined.length > maxChars
    ? `${combined.slice(0, maxChars)}\n… (more text on screen)`
    : combined;
}

function plain(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Finds all occurrences of `phrase` across structured `OcrBox` lines with normalized `[0..1]` centers. */
export function findPhraseInBoxes(
  boxes: readonly OcrBox[],
  phrase: string,
  size: { width: number; height: number },
): TextSpot[] {
  const wanted = phrase.split(/\s+/).map(plain).filter(Boolean);
  if (wanted.length === 0 || size.width <= 0 || size.height <= 0) return [];
  const target = wanted.join("");
  const found: (TextSpot & { extra: number })[] = [];

  for (const words of groupBoxesIntoLines(boxes)) {
    const read = words.map((word) => plain(word.text));
    const fullLine = words.map((word) => word.text).join(" ").slice(0, 120);
    for (let start = 0; start < words.length; start += 1) {
      let end = start;
      let joined = "";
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
        line: fullLine,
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

function runCommand(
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

interface LoadedOnnxOcr {
  ort: typeof OrtModule;
  det: OrtModule.InferenceSession;
  rec: OrtModule.InferenceSession;
  dict: string[];
  recHeight: number;
  engine: "onnx-cuda" | "onnx-cpu";
}

export interface FastOcrOptions {
  cacheDir: string;
  gpuBusy?(): boolean;
  /** Optional `ResourceGovernor` whose shared `onnxPool` tracks & caps PP-OCRv4 session RAM. */
  resourceGovernor?: ResourceGovernor;
  /** Optional custom ONNX session loader (primarily for deterministic offline tests). */
  onnxLoader?: (forceCpu: boolean) => Promise<LoadedOnnxOcr | null>;
}

export interface RecognizeOptions {
  signal?: AbortSignal;
  background?: boolean;
  imageSize?: { width: number; height: number };
  cropTopStrip?: boolean;
  /**
   * For a strip of a picture in which every letter counts, as in an address: Tesseract is given it
   * enlarged so many times, PP-OCR in full size. The boxes are told in the pixels of the strip.
   */
  enlarge?: number;
}

export class FastOcr {
  private readonly cacheDir: string;
  private readonly gpuBusy?: () => boolean;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly customOnnxLoader?: (forceCpu: boolean) => Promise<LoadedOnnxOcr | null>;
  private loaded: Promise<LoadedOnnxOcr | null> | null = null;
  private loadedEngine: OcrEngine | null = null;
  private restTimer: NodeJS.Timeout | null = null;
  private busy = 0;

  constructor(options: FastOcrOptions) {
    this.cacheDir = options.cacheDir;
    this.gpuBusy = options.gpuBusy;
    this.resourceGovernor = options.resourceGovernor;
    this.customOnnxLoader = options.onnxLoader;
  }

  /** Resolves `<cacheDir>/ocr` or sibling `<dirname(cacheDir)>/ocr` (e.g. `models/ocr` next to `models/speech`). */
  resolveOcrDir(): string | null {
    const candidates = [join(this.cacheDir, "ocr"), join(dirname(this.cacheDir), "ocr")];
    for (const dir of candidates) {
      if (
        existsSync(join(dir, "det.onnx")) &&
        existsSync(join(dir, "rec.onnx")) &&
        existsSync(join(dir, "dict.txt"))
      ) {
        return dir;
      }
    }
    return null;
  }

  private async ensureOnnx(forceCpu = false): Promise<LoadedOnnxOcr | null> {
    const ocrDir = this.customOnnxLoader ? "__custom__" : this.resolveOcrDir();
    if (!ocrDir) return null;
    const wantCpuOnly = forceCpu || this.gpuBusy?.() === true;
    if (this.loaded && this.loadedEngine === "onnx-cuda" && wantCpuOnly) {
      await this.rest().catch(() => undefined);
    }
    if (!this.loaded) {
      const loading = (async (): Promise<LoadedOnnxOcr | null> => {
        await this.resourceGovernor?.onnxPool.prepareAllocation({
          id: ONNX_POOL_OCR_ID,
          label: "FastOcr (PP-OCRv4)",
          estimatedRamBytes: ESTIMATED_OCR_RAM_BYTES,
        });
        if (this.customOnnxLoader) {
          const custom = await this.customOnnxLoader(wantCpuOnly);
          if (custom) {
            this.loadedEngine = custom.engine;
            this.resourceGovernor?.onnxPool.register({
              id: ONNX_POOL_OCR_ID,
              label: `FastOcr (PP-OCRv4, ${custom.engine})`,
              owner: "ocr",
              executionProvider: custom.engine === "onnx-cuda" ? "cuda" : "cpu",
              estimatedRamBytes: ESTIMATED_OCR_RAM_BYTES,
              estimatedVramBytes: custom.engine === "onnx-cuda" ? ESTIMATED_OCR_CUDA_VRAM_BYTES : 0,
              idleEvictMs: REST_AFTER_MS,
              priority: 15,
              dispose: () => this.rest(),
            });
          }
          return custom;
        }
        const ort = await loadOrt();
        const backends = ort.listSupportedBackends();
        const cudaBundled = backends.some((b) => b.name === "cuda" && b.bundled);
        const useCuda = cudaBundled && !wantCpuOnly;
        const providers: OrtModule.InferenceSession.SessionOptions["executionProviders"] = useCuda
          ? ["cuda", "cpu"]
          : ["cpu"];
        const threads = Math.min(8, Math.max(1, cpus().length));
        const sessionOptions: OrtModule.InferenceSession.SessionOptions = {
          executionProviders: providers,
          intraOpNumThreads: threads,
          graphOptimizationLevel: "all",
        };
        const [det, rec, dictRaw] = await Promise.all([
          ort.InferenceSession.create(join(ocrDir, "det.onnx"), sessionOptions),
          ort.InferenceSession.create(join(ocrDir, "rec.onnx"), sessionOptions),
          readFile(join(ocrDir, "dict.txt"), "utf8"),
        ]);
        const dict = dictRaw
          .split(/\r?\n/)
          .filter((line) => line.length > 0);
        // Append trailing space token used by PP-OCR dictionaries when absent
        if (dict.at(-1) !== " ") dict.push(" ");
        const engine: "onnx-cuda" | "onnx-cpu" = useCuda ? "onnx-cuda" : "onnx-cpu";
        this.loadedEngine = engine;
        this.resourceGovernor?.onnxPool.register({
          id: ONNX_POOL_OCR_ID,
          label: `FastOcr (PP-OCRv4, ${engine})`,
          owner: "ocr",
          executionProvider: useCuda ? "cuda" : "cpu",
          estimatedRamBytes: ESTIMATED_OCR_RAM_BYTES,
          estimatedVramBytes: useCuda ? ESTIMATED_OCR_CUDA_VRAM_BYTES : 0,
          idleEvictMs: REST_AFTER_MS,
          priority: 15,
          dispose: () => this.rest(),
        });
        return { ort, det, rec, dict, recHeight: REC_HEIGHT, engine };
      })();
      this.loaded = loading;
      loading.catch(() => {
        if (this.loaded === loading) this.loaded = null;
      });
    }
    return this.loaded;
  }

  /** Recognizes text and bounding boxes in an image file or encoded image buffer. */
  async recognize(input: string | Buffer, options: RecognizeOptions = {}): Promise<OcrResult> {
    const startMs = Date.now();
    this.busy += 1;
    if (this.restTimer) clearTimeout(this.restTimer);
    try {
      const sharp = await loadSharp();
      const meta = await sharp(input).metadata();
      const origW = options.imageSize?.width ?? meta.width ?? 0;
      const origH = options.imageSize?.height ?? meta.height ?? 0;
      if (origW <= 0 || origH <= 0) {
        return { boxes: [], text: "", engine: "tesseract", ms: Date.now() - startMs };
      }

      if (!options.background || process.platform === "win32") {
        const onnx = await this.ensureOnnx(options.background === true).catch((error: unknown) => {
          console.warn("[ocr] ONNX initialization failed, falling back to Tesseract:", error);
          return null;
        });
        if (onnx) {
          const leased = this.resourceGovernor?.onnxPool.acquire(ONNX_POOL_OCR_ID) ?? false;
          try {
            const boxes = await this.runOnnx(onnx, input, origW, origH, options);
            return {
              boxes,
              text: boxesToText(boxes),
              engine: onnx.engine,
              ms: Date.now() - startMs,
            };
          } finally {
            if (leased) this.resourceGovernor?.onnxPool.release(ONNX_POOL_OCR_ID);
          }
        }
      }

      const boxes = await this.runTesseractFallback(input, origW, origH, options);
      return {
        boxes,
        text: boxesToText(boxes),
        engine: "tesseract",
        ms: Date.now() - startMs,
      };
    } finally {
      this.busy -= 1;
      if (this.busy === 0) {
        this.restTimer = setTimeout(() => void this.rest(), REST_AFTER_MS);
        this.restTimer.unref();
      }
    }
  }

  private async runOnnx(
    onnx: LoadedOnnxOcr,
    input: string | Buffer,
    origW: number,
    origH: number,
    { signal, enlarge }: RecognizeOptions,
  ): Promise<OcrBox[]> {
    const closeUp = enlarge !== undefined;
    const maxRecWidth = closeUp ? REC_MAX_WIDTH_CLOSE_UP : REC_MAX_WIDTH;
    const scale = Math.min(
      1,
      closeUp
        ? Math.sqrt(DET_MAX_CLOSE_UP_PIXELS / (origW * origH))
        : DET_MAX_SIDE / Math.max(origW, origH),
    );
    const detW = Math.max(32, Math.round((origW * scale) / 32) * 32);
    const detH = Math.max(32, Math.round((origH * scale) / 32) * 32);
    const sharp = await loadSharp();
    const { data: rgbDet } = await sharp(input)
      .resize(detW, detH, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const mean = [0.485, 0.456, 0.406] as const;
    const std = [0.229, 0.224, 0.225] as const;
    const planeSize = detW * detH;
    const detFloat = new Float32Array(3 * planeSize);
    for (let i = 0; i < planeSize; i += 1) {
      const r = (rgbDet[i * 3] ?? 0) / 255;
      const g = (rgbDet[i * 3 + 1] ?? 0) / 255;
      const b = (rgbDet[i * 3 + 2] ?? 0) / 255;
      detFloat[i] = (r - mean[0]) / std[0];
      detFloat[planeSize + i] = (g - mean[1]) / std[1];
      detFloat[2 * planeSize + i] = (b - mean[2]) / std[2];
    }

    const detInputName = onnx.det.inputNames[0] ?? "x";
    const detOutputName = onnx.det.outputNames[0] ?? "sigmoid_0.tmp_0";
    const detOut = await onnx.det.run({
      [detInputName]: new onnx.ort.Tensor("float32", detFloat, [1, 3, detH, detW]),
    });
    const probTensor = detOut[detOutputName];
    if (!probTensor || !(probTensor.data instanceof Float32Array)) return [];
    const detBoxes = extractDetBoxes(
      probTensor.data,
      detW,
      detH,
      origW,
      origH,
      0.3,
      closeUp ? DET_UNCLIP_RATIO : undefined,
    );
    if (detBoxes.length === 0) return [];

    const sourceBuf =
      typeof input === "string"
        ? await readFile(input)
        : input;
    const recInputName = onnx.rec.inputNames[0] ?? "x";
    const recOutputName = onnx.rec.outputNames[0] ?? "softmax_11.tmp_0";

    const outBoxes: OcrBox[] = [];
    const runRec = async (
      left: number,
      top: number,
      cropW: number,
      cropH: number,
      height: number,
    ) => {
      const recW = Math.min(maxRecWidth, Math.max(16, Math.round((cropW / cropH) * height)));
      const { data: rgbCrop } = await sharp(sourceBuf)
        .extract({ left, top, width: cropW, height: cropH })
        .resize(recW, height, { fit: "fill" })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const recPlane = recW * height;
      const recFloat = new Float32Array(3 * recPlane);
      for (let i = 0; i < recPlane; i += 1) {
        recFloat[i] = (rgbCrop[i * 3] ?? 0) / 127.5 - 1;
        recFloat[recPlane + i] = (rgbCrop[i * 3 + 1] ?? 0) / 127.5 - 1;
        recFloat[2 * recPlane + i] = (rgbCrop[i * 3 + 2] ?? 0) / 127.5 - 1;
      }

      return onnx.rec.run({
        [recInputName]: new onnx.ort.Tensor("float32", recFloat, [1, 3, height, recW]),
      });
    };

    for (const detBox of detBoxes.slice(0, 120)) {
      if (signal?.aborted) break;
      const cropW = Math.max(2, detBox.right - detBox.left);
      const cropH = Math.max(2, detBox.bottom - detBox.top);
      let recOut: Awaited<ReturnType<typeof onnx.rec.run>>;
      try {
        recOut = await runRec(detBox.left, detBox.top, cropW, cropH, onnx.recHeight);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (onnx.recHeight === 48 && /expected:\s*32\b/i.test(msg)) {
          onnx.recHeight = 32;
          recOut = await runRec(detBox.left, detBox.top, cropW, cropH, 32);
        } else {
          throw error;
        }
      }
      const recTensor = recOut[recOutputName];
      if (!recTensor || !(recTensor.data instanceof Float32Array)) continue;
      const dims = recTensor.dims;
      const timesteps = Number(dims[1] ?? 0);
      const numClasses = Number(dims[2] ?? 0);
      const decoded = ctcGreedyDecode(recTensor.data, timesteps, numClasses, onnx.dict);
      if (!decoded.text || decoded.confidence < 0.35) continue;
      outBoxes.push({
        text: decoded.text,
        line: decoded.text.slice(0, 120),
        near: decoded.text.slice(0, 120),
        left: detBox.left,
        top: detBox.top,
        right: detBox.right,
        bottom: detBox.bottom,
        confidence: decoded.confidence,
      });
    }
    return outBoxes;
  }

  private async runTesseractFallback(
    input: string | Buffer,
    origW: number,
    origH: number,
    options: RecognizeOptions,
  ): Promise<OcrBox[]> {
    const tempFiles: string[] = [];
    const runTsv = async (file: string, psm: string): Promise<string> => {
      if (options.background) {
        return runCommand(
          "nice",
          ["-n", "19", "tesseract", file, "stdout", "--psm", psm, "tsv"],
          45_000,
          options.signal,
          { OMP_THREAD_LIMIT: "1" },
        );
      }
      return runCommand(
        "tesseract",
        [file, "stdout", "--psm", psm, "tsv"],
        30_000,
        options.signal,
        { OMP_THREAD_LIMIT: String(Math.min(4, Math.max(1, cpus().length))) },
      );
    };

    /** The top of the picture, enlarged; the boxes are told in its own pixels. */
    const readEnlarged = async (height: number, times: number, psm: string): Promise<OcrBox[]> => {
      const file = join(tmpdir(), `aichan-strip-${randomBytes(6).toString("hex")}.png`);
      tempFiles.push(file);
      const sharp = await loadSharp();
      const width = Math.round(origW * times);
      const enlargedHeight = Math.round(height * times);
      const enlarged = await sharp(input)
        .extract({ left: 0, top: 0, width: origW, height })
        .resize(width, enlargedHeight, { fit: "fill" })
        .png()
        .toBuffer();
      await writeFile(file, enlarged, { mode: 0o600 });
      const tsv = await runTsv(file, psm).catch(() => "");
      return parseTsvBoxes(tsv, { width, height: enlargedHeight }).map((box) => ({
        ...box,
        left: Math.round(box.left / times),
        top: Math.round(box.top / times),
        right: Math.round(box.right / times),
        bottom: Math.round(box.bottom / times),
      }));
    };

    try {
      if (options.enlarge !== undefined) return await readEnlarged(origH, options.enlarge, "11");

      let mainFile: string;
      if (typeof input === "string") {
        mainFile = input;
      } else {
        mainFile = join(tmpdir(), `aichan-ocr-${randomBytes(6).toString("hex")}.png`);
        tempFiles.push(mainFile);
        await writeFile(mainFile, input, { mode: 0o600 });
      }

      const mainTsv = await runTsv(mainFile, "11").catch(() => "");
      const mainBoxes = parseTsvBoxes(mainTsv, { width: origW, height: origH });

      const wantStrip = options.cropTopStrip !== false && !options.background && origH >= 120 && origW >= 32;
      if (!wantStrip) return mainBoxes;

      const stripHeight = Math.min(72, Math.round(origH * 0.14));
      if (stripHeight < 12) return mainBoxes;

      return mergeMenuBarBoxes(mainBoxes, await readEnlarged(stripHeight, 2, "6"));
    } finally {
      await Promise.allSettled(tempFiles.map((file) => rm(file, { force: true })));
    }
  }

  /** Releases cached ONNX inference sessions to free memory/VRAM. */
  async rest(): Promise<void> {
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    if (this.busy > 0 || !this.loaded) return;
    const pending = this.loaded;
    this.loaded = null;
    this.loadedEngine = null;
    this.resourceGovernor?.onnxPool.unregister(ONNX_POOL_OCR_ID);
    await pending
      .then(async (onnx) => {
        if (!onnx) return;
        await Promise.allSettled([onnx.det.release(), onnx.rec.release()]);
      })
      .catch(() => undefined);
  }

  async dispose(): Promise<void> {
    await this.rest();
  }
}

export async function ensureOcrDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

// --- GLM-OCR / PaddleOCR-VL Local HTTP & CLI Document OCR Adapter ---------

export type DocumentOcrBackend = "glm-ocr" | "paddleocr-vl";

export interface ExtractedTable {
  headers: string[];
  rows: string[][];
  markdown: string;
  page?: number;
}

export interface DocumentOcrPage {
  page: number;
  text: string;
  markdown: string;
  tables: ExtractedTable[];
}

export interface DocumentOcrResult {
  engine: DocumentOcrBackend;
  text: string;
  markdown: string;
  tables: ExtractedTable[];
  pages: DocumentOcrPage[];
  ms: number;
}

export interface DocumentOcrAdapterOptions {
  backend: DocumentOcrBackend;
  /** Local loopback/private-LAN HTTP endpoint (e.g. `http://127.0.0.1:8090`). */
  endpointUrl?: string;
  /** Local CLI executable path (e.g. `glm-ocr` or `paddleocr`). Executed via `execFile`, `shell: false`. */
  cliPath?: string;
  /** Optional extra fixed CLI args (must not contain control/shell metacharacters). */
  cliExtraArgs?: readonly string[];
  model?: string;
  authToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Injectable CLI runner for deterministic unit testing. */
  execCli?: (program: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;
}

function assertSafeOcrEndpoint(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid document OCR endpoint URL "${rawUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported document OCR scheme "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Document OCR endpoint URL must not embed credentials.");
  }
  if (!isPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refusing non-LAN document OCR endpoint host "${parsed.hostname}"; scanned documents must stay local or on private LAN.`,
    );
  }
  return parsed;
}

function hasUnsafeCliChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>]/.test(value);
}

const CELL_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", nbsp: " " };

/** Converts simple HTML `<table>...</table>` fragments (common in PaddleOCR-VL output) into GFM Markdown tables. */
export function htmlTableToMarkdown(html: string): string {
  const rowMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi);
  if (!rowMatches || rowMatches.length === 0) return "";
  const parsedRows: string[][] = [];
  for (const rowHtml of rowMatches) {
    const cells = rowHtml.match(/<t[hd]\b[^>]*>[\s\S]*?<\/t[hd]>/gi) ?? [];
    const values = cells.map((cell) =>
      cell
        .replace(/<[^>]+>/g, " ")
        // In one pass: "&amp;lt;" is the text "&lt;", not a "<".
        .replace(/&(amp|lt|gt|nbsp);/g, (_entity, name: string) => CELL_ENTITIES[name] ?? "")
        // A pipe is escaped, and the backslashes right before it, so that they stay text.
        .replace(/(?<!\\)(\\*)\|/g, (_pipe, before: string) => `${before}${before}\\|`)
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (values.length > 0) parsedRows.push(values);
  }
  if (parsedRows.length === 0) return "";
  const colCount = Math.max(...parsedRows.map((r) => r.length));
  const normalize = (row: string[]): string[] =>
    Array.from({ length: colCount }, (_, i) => row[i] ?? "");
  const header = normalize(parsedRows[0] ?? []);
  const sep = header.map(() => "---");
  const body = parsedRows.slice(1).map(normalize);
  return [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

/** The cells of a row. A pipe behind an odd number of backslashes is text of its cell. */
function splitMarkdownRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|(?<=(?<!\\)(?:\\\\)*\|)$/, "")
    .split(/\|(?<=(?<!\\)(?:\\\\)*\|)/)
    .map((cell) =>
      cell
        .replace(/(?<!\\)(\\+)\|/g, (_pipe, before: string) => `${before.slice((before.length + 1) / 2)}|`)
        .trim(),
    );
}

/** Extracts structured Markdown (and embedded HTML) tables from GLM-OCR / PaddleOCR-VL output. */
export function parseMarkdownTables(markdown: string, page?: number): ExtractedTable[] {
  const normalized = markdown.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tableHtml) => {
    const converted = htmlTableToMarkdown(tableHtml);
    return converted ? `\n${converted}\n` : "";
  });

  const lines = normalized.split(/\r?\n/);
  const tables: ExtractedTable[] = [];
  let i = 0;
  while (i < lines.length) {
    const headerLine = lines[i] ?? "";
    const sepLine = lines[i + 1] ?? "";
    if (
      headerLine.includes("|") &&
      /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(sepLine)
    ) {
      const headers = splitMarkdownRow(headerLine);
      const blockLines = [headerLine.trim(), sepLine.trim()];
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        const cells = splitMarkdownRow(rowLine);
        if (cells.length === 0) break;
        rows.push(
          Array.from({ length: headers.length }, (_, idx) => cells[idx] ?? ""),
        );
        blockLines.push(rowLine.trim());
        j += 1;
      }
      if (headers.length >= 2) {
        tables.push({
          headers,
          rows,
          markdown: blockLines.join("\n"),
          ...(page !== undefined ? { page } : {}),
        });
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return tables;
}

function inferDocumentMimeType(inputPath: string): string {
  const ext = extname(inputPath).toLowerCase();
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".tif" || ext === ".tiff") return "image/tiff";
  return "image/png";
}

function stripMarkdownToPlainText(markdown: string): string {
  return markdown
    .replace(/<[^>]+>/g, " ")
    .replace(/^[#>*\s]+/gm, "")
    .replace(/\|/g, " ")
    .replace(/-{3,}/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Local HTTP / CLI adapter for high-accuracy structured document & table OCR
 * supporting **GLM-OCR** and **PaddleOCR-VL** on scanned PDFs, invoices, and tables.
 */
export class DocumentOcrAdapter {
  readonly backend: DocumentOcrBackend;
  private readonly endpointUrl: URL | null;
  private readonly cliPath: string | null;
  private readonly cliExtraArgs: readonly string[];
  private readonly model: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly execCli: (
    program: string,
    args: readonly string[],
    signal?: AbortSignal,
  ) => Promise<string>;

  constructor(options: DocumentOcrAdapterOptions) {
    this.backend = options.backend;
    this.endpointUrl = options.endpointUrl ? assertSafeOcrEndpoint(options.endpointUrl) : null;
    if (options.cliPath) {
      const cleanCli = options.cliPath.trim();
      if (!cleanCli || hasUnsafeCliChars(cleanCli)) {
        throw new Error(`Unsafe document OCR CLI path "${options.cliPath}".`);
      }
      this.cliPath = cleanCli;
    } else {
      this.cliPath = null;
    }
    this.cliExtraArgs = (options.cliExtraArgs ?? []).map((arg) => {
      if (hasUnsafeCliChars(arg)) {
        throw new Error(`Unsafe document OCR CLI argument "${arg}".`);
      }
      return arg;
    });
    if (!this.endpointUrl && !this.cliPath) {
      throw new Error(
        `DocumentOcrAdapter (${options.backend}) requires either a local endpointUrl or a cliPath.`,
      );
    }
    this.model =
      options.model ?? (options.backend === "glm-ocr" ? "glm-ocr" : "paddleocr-vl-0.9b");
    this.authToken = options.authToken;
    this.timeoutMs = Math.max(2_000, options.timeoutMs ?? 60_000);
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.execCli =
      options.execCli ??
      ((program, args, signal) => runCommand(program, args, this.timeoutMs, signal));
  }

  /** Builds fixed argv for local GLM-OCR / PaddleOCR-VL CLI execution (`shell: false`). */
  buildCliArgs(filePath: string): string[] {
    if (this.backend === "glm-ocr") {
      return [
        "parse",
        "--input",
        filePath,
        "--format",
        "markdown",
        "--tables",
        ...this.cliExtraArgs,
      ];
    }
    return [
      "doc_parser",
      "--input",
      filePath,
      "--output_format",
      "markdown",
      "--use_table_recognition",
      "true",
      ...this.cliExtraArgs,
    ];
  }

  async recognizeDocument(
    input: string | Buffer,
    options: { mimeType?: string; prompt?: string; page?: number; signal?: AbortSignal } = {},
  ): Promise<DocumentOcrResult> {
    const startMs = Date.now();
    if (this.endpointUrl) {
      return this.recognizeViaHttp(input, options, startMs);
    }
    return this.recognizeViaCli(input, options, startMs);
  }

  private async recognizeViaHttp(
    input: string | Buffer,
    options: { mimeType?: string; prompt?: string; page?: number; signal?: AbortSignal },
    startMs: number,
  ): Promise<DocumentOcrResult> {
    if (!this.endpointUrl) {
      throw new Error("DocumentOcrAdapter HTTP endpoint is not configured.");
    }
    const bytes = typeof input === "string" ? await readFile(input) : input;
    const mimeType =
      options.mimeType ?? (typeof input === "string" ? inferDocumentMimeType(input) : "image/png");
    const base64 = bytes.toString("base64");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const endpointPath =
      this.backend === "glm-ocr" ? "/v1/chat/completions" : "/v1/ocr/document";
    const url = new URL(endpointPath, this.endpointUrl);
    const body =
      this.backend === "glm-ocr"
        ? {
            model: this.model,
            temperature: 0,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text:
                      options.prompt ??
                      "Parse this scanned document page into clean Markdown, preserving all tables faithfully.",
                  },
                  {
                    type: "image_url",
                    image_url: { url: `data:${mimeType};base64,${base64}` },
                  },
                ],
              },
            ],
          }
        : {
            model: this.model,
            mime_type: mimeType,
            document_base64: base64,
            extract_tables: true,
            output_format: "markdown",
          };

    const res = await this.fetchImpl(url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(`${this.backend} HTTP OCR failed with status ${res.status}.`);
    }

    const payload = (await res.json()) as {
      markdown?: string;
      text?: string;
      pages?: { page?: number; markdown?: string; text?: string }[];
      choices?: { message?: { content?: string } }[];
    };

    const rawPages: DocumentOcrPage[] = [];
    if (Array.isArray(payload.pages) && payload.pages.length > 0) {
      payload.pages.forEach((p, idx) => {
        const pageNum = p.page ?? idx + 1;
        const md = (p.markdown ?? p.text ?? "").trim();
        const tables = parseMarkdownTables(md, pageNum);
        rawPages.push({
          page: pageNum,
          markdown: md,
          text: (p.text ?? stripMarkdownToPlainText(md)).trim(),
          tables,
        });
      });
    } else {
      const md = (
        payload.markdown ??
        payload.choices?.[0]?.message?.content ??
        payload.text ??
        ""
      ).trim();
      const pageNum = options.page ?? 1;
      const tables = parseMarkdownTables(md, pageNum);
      rawPages.push({
        page: pageNum,
        markdown: md,
        text: (payload.text ?? stripMarkdownToPlainText(md)).trim(),
        tables,
      });
    }

    const markdown = rawPages.map((p) => p.markdown).filter(Boolean).join("\n\n---\n\n");
    const text = rawPages.map((p) => p.text).filter(Boolean).join("\n\n");
    const tables = rawPages.flatMap((p) => p.tables);

    return {
      engine: this.backend,
      text,
      markdown,
      tables,
      pages: rawPages,
      ms: Math.max(0, Date.now() - startMs),
    };
  }

  private async recognizeViaCli(
    input: string | Buffer,
    options: { mimeType?: string; page?: number; signal?: AbortSignal },
    startMs: number,
  ): Promise<DocumentOcrResult> {
    if (!this.cliPath) {
      throw new Error("DocumentOcrAdapter CLI path is not configured.");
    }
    let filePath: string;
    let tempFile: string | null = null;
    if (typeof input === "string") {
      filePath = input;
    } else {
      const ext = options.mimeType === "application/pdf" ? ".pdf" : ".png";
      tempFile = join(tmpdir(), `astra-doc-ocr-${randomBytes(6).toString("hex")}${ext}`);
      await writeFile(tempFile, input, { mode: 0o600 });
      filePath = tempFile;
    }

    try {
      const stdout = await this.execCli(this.cliPath, this.buildCliArgs(filePath), options.signal);
      const trimmed = stdout.trim();
      let markdown = trimmed;
      let plainText = stripMarkdownToPlainText(trimmed);

      // Support JSON-formatted CLI responses from PaddleOCR-VL / GLM-OCR wrappers as well as raw Markdown.
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed) as { markdown?: string; text?: string };
          if (typeof parsed.markdown === "string") markdown = parsed.markdown.trim();
          if (typeof parsed.text === "string") plainText = parsed.text.trim();
          else plainText = stripMarkdownToPlainText(markdown);
        } catch {
          // Treat stdout as Markdown directly.
        }
      }

      const pageNum = options.page ?? 1;
      const tables = parseMarkdownTables(markdown, pageNum);
      return {
        engine: this.backend,
        text: plainText,
        markdown,
        tables,
        pages: [{ page: pageNum, text: plainText, markdown, tables }],
        ms: Math.max(0, Date.now() - startMs),
      };
    } finally {
      if (tempFile) {
        await rm(tempFile, { force: true }).catch(() => undefined);
      }
    }
  }
}
