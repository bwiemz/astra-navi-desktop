import type { Mood } from "../shared/ipc.ts";
import { computeRms } from "./voice/aec.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Native End-to-End Speech-to-Speech & Streaming Video-Buffer Awareness
 * (ai_chan_plan.pdf p. 16).
 */

export interface PostureHint {
  /** Forward lean in [-1, 1]; positive leans forward attentively/urgently, negative leans back/relaxed. */
  leanForward: number;
  /** Head tilt in degrees in [-12, 12]; positive tilts curiously/hesitantly. */
  headTiltDeg: number;
  /** Breathing/motion energy multiplier in [0.6, 1.6]. */
  energyScale: number;
}

export interface ParalinguisticCue {
  mood: Mood;
  urgency: "low" | "normal" | "high";
  rmsEnergy: number;
  speakingRate: number;
  hesitationRatio: number;
  pitchTrend: "rising" | "falling" | "steady";
  posture: PostureHint;
}

export interface SpeechToSpeechOutput {
  transcript: string;
  replyText: string;
  audioOut?: Float32Array;
  sampleRate?: number;
}

export interface SpeechToSpeechTransport {
  readonly name: string;
  /** Must remain unset (in-process) or a private LAN/loopback host. */
  readonly endpointHost?: string;
  processTurn(pcm16k: Float32Array, cue: ParalinguisticCue): Promise<SpeechToSpeechOutput>;
}

export interface SpeechToSpeechTurnResult extends SpeechToSpeechOutput {
  cue: ParalinguisticCue;
  latencyMs: number;
}

function zeroCrossingsRate(samples: Float32Array): number {
  if (samples.length <= 1) return 0;
  let zeroCrossings = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1] ?? 0;
    const curr = samples[i] ?? 0;
    if ((prev < 0 && curr >= 0) || (prev >= 0 && curr < 0)) {
      zeroCrossings += 1;
    }
  }
  return Math.min(1, zeroCrossings / samples.length);
}

/** Extracts acoustic energy, hesitation pauses, pitch trend, and posture cues from 16 kHz PCM speech. */
export function inferParalinguisticCue(pcm16k: Float32Array): ParalinguisticCue {
  const rmsEnergy = computeRms(pcm16k);
  if (pcm16k.length === 0) {
    return {
      mood: "neutral",
      urgency: "low",
      rmsEnergy: 0,
      speakingRate: 0,
      hesitationRatio: 0,
      pitchTrend: "steady",
      posture: { leanForward: 0, headTiltDeg: 0, energyScale: 1 },
    };
  }
  const speakingRate = zeroCrossingsRate(pcm16k);
  const frameLen = 512; // 32 ms at 16 kHz
  const voicedFlags: boolean[] = [];
  const voicedZcrs: number[] = [];
  for (let offset = 0; offset + frameLen <= pcm16k.length; offset += frameLen) {
    const frame = pcm16k.subarray(offset, offset + frameLen);
    const voiced = computeRms(frame) >= 0.015;
    voicedFlags.push(voiced);
    if (voiced) voicedZcrs.push(zeroCrossingsRate(frame));
  }
  const firstVoiced = voicedFlags.indexOf(true);
  const lastVoiced = voicedFlags.lastIndexOf(true);
  let hesitationRatio = 0;
  if (firstVoiced !== -1 && lastVoiced > firstVoiced) {
    let pauses = 0;
    for (let i = firstVoiced; i <= lastVoiced; i += 1) {
      if (!voicedFlags[i]) pauses += 1;
    }
    hesitationRatio = Number((pauses / (lastVoiced - firstVoiced + 1)).toFixed(3));
  }

  let pitchTrend: ParalinguisticCue["pitchTrend"] = "steady";
  if (voicedZcrs.length >= 3) {
    const sliceLen = Math.max(1, Math.floor(voicedZcrs.length / 3));
    const firstAvg =
      voicedZcrs.slice(0, sliceLen).reduce((sum, v) => sum + v, 0) / sliceLen;
    const lastAvg =
      voicedZcrs.slice(-sliceLen).reduce((sum, v) => sum + v, 0) / sliceLen;
    const delta = lastAvg - firstAvg;
    if (delta > 0.03) pitchTrend = "rising";
    else if (delta < -0.03) pitchTrend = "falling";
  }

  if (rmsEnergy >= 0.15) {
    const mood: Mood = speakingRate >= 0.2 ? "excited" : "worried";
    return {
      mood,
      urgency: "high",
      rmsEnergy,
      speakingRate,
      hesitationRatio,
      pitchTrend,
      posture: {
        leanForward: 0.65,
        headTiltDeg: mood === "worried" ? 5 : 0,
        energyScale: 1.35,
      },
    };
  }
  if (hesitationRatio >= 0.35 && rmsEnergy >= 0.02) {
    return {
      mood: pitchTrend === "rising" ? "worried" : "thinking",
      urgency: pitchTrend === "rising" ? "normal" : "low",
      rmsEnergy,
      speakingRate,
      hesitationRatio,
      pitchTrend,
      posture: { leanForward: 0.25, headTiltDeg: 8, energyScale: 0.95 },
    };
  }
  if (rmsEnergy >= 0.04) {
    return {
      mood: pitchTrend === "rising" ? "thinking" : "neutral",
      urgency: "normal",
      rmsEnergy,
      speakingRate,
      hesitationRatio,
      pitchTrend,
      posture: {
        leanForward: 0.2,
        headTiltDeg: pitchTrend === "rising" ? 4 : 0,
        energyScale: 1,
      },
    };
  }
  return {
    mood: "neutral",
    urgency: "low",
    rmsEnergy,
    speakingRate,
    hesitationRatio,
    pitchTrend,
    posture: { leanForward: -0.15, headTiltDeg: 0, energyScale: 0.8 },
  };
}

export class LocalSpeechToSpeechSession {
  enabled: boolean;
  private readonly transport: SpeechToSpeechTransport;
  private readonly onMood?: (mood: Mood) => void;
  private readonly onCue?: (cue: ParalinguisticCue) => void;

  constructor(options: {
    enabled?: boolean;
    transport: SpeechToSpeechTransport;
    onMood?: (mood: Mood) => void;
    onCue?: (cue: ParalinguisticCue) => void;
  }) {
    this.enabled = options.enabled ?? false;
    if (options.transport.endpointHost && !isPrivateLanHost(options.transport.endpointHost)) {
      throw new Error(
        `Refused non-local speech-to-speech transport endpoint "${options.transport.endpointHost}".`,
      );
    }
    this.transport = options.transport;
    this.onMood = options.onMood;
    this.onCue = options.onCue;
  }

  async handleTurn(pcm16k: Float32Array): Promise<SpeechToSpeechTurnResult> {
    if (!this.enabled) {
      throw new Error("Native speech-to-speech is disabled in Experimental options.");
    }
    const started = performance.now();
    const cue = inferParalinguisticCue(pcm16k);
    this.onMood?.(cue.mood);
    this.onCue?.(cue);
    const out = await this.transport.processTurn(pcm16k, cue);
    return {
      ...out,
      cue,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }
}

export interface VisualRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * Coordinate space of this rectangle.
   * When omitted, rectangles contained within `[0, 1] x [0, 1]` are treated as normalized
   * fractions of the frame dimensions; otherwise they are treated as pixel coordinates.
   */
  units?: "normalized" | "pixels";
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChangedTileScore {
  col: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  meanChange: number;
}

export interface TiledChangeOptions {
  /** Tile width in pixels (default `16`). Ignored when `tileCols` is explicitly provided. */
  tileWidth?: number;
  /** Tile height in pixels (default `15`). Ignored when `tileRows` is explicitly provided. */
  tileHeight?: number;
  /** Optional explicit horizontal tile count (overrides `tileWidth`). */
  tileCols?: number;
  /** Optional explicit vertical tile count (overrides `tileHeight`). */
  tileRows?: number;
  /** Minimum per-tile mean absolute pixel change in `[0, 1]` (default `0.20`). */
  tileChangeThreshold?: number;
  /** Minimum connected cluster size of changed tiles required to flag (default `2`). */
  minAdjacentTiles?: number;
  /** Tile adjacency graph connectivity: `4` (orthogonal, default) or `8` (includes diagonals). */
  connectivity?: 4 | 8;
  /** Astra overlay / avatar exclusion rectangles masked out before tile scoring. */
  excludeRects?: readonly VisualRect[];
  /** Optional permitted region of interest; pixels outside are ignored before tile scoring. */
  permittedRegion?: VisualRect;
  /** Optional direct suppression of repetitive periodic animation in the same tile region (default false; contextual A11y/OCR filtering runs in CoWorkingSessionController). */
  suppressPeriodicMotion?: boolean;
  /** Consecutive changed ticks in the same tile region before periodic animation is flagged (default `2`). */
  periodicConsecutiveTicks?: number;
}

export interface TiledChangeAnalysis {
  changed: boolean;
  /** Highest mean absolute pixel change across all tiles (after exclusion/ROI masking). */
  maxTileChange: number;
  /** Whole-frame mean absolute pixel change over unexcluded pixels in `[0, 1]`. */
  globalChange: number;
  tileCols: number;
  tileRows: number;
  /** Tiles whose unexcluded mean change met or exceeded `tileChangeThreshold`. */
  changedTiles: ChangedTileScore[];
  /** Size (in tiles) of the largest adjacent connected component of changed tiles. */
  largestAdjacentCluster: number;
  /** Bounding box (pixels) of all tiles in qualifying adjacent clusters, or `null`. */
  changedRegion: PixelRect | null;
  /** Normalized `[0, 1]` bounding box of qualifying adjacent clusters, or `null`. */
  changedRegionNormalized: NormalizedRect | null;
  /** True when meaningful pixel delta occurred inside `excludeRects` while no unexcluded change fired. */
  excludedOverlaySuppressed: boolean;
  /** Count of changed pixels (`|a - b| > 0`) masked out inside `excludeRects`. */
  excludedChangedPixels: number;
  /** Consecutive tick count where motion repeated in the same/overlapping tile region. */
  sameRegionConsecutiveHits?: number;
  /** True when consecutive repetitive motion occurred in the same tile region (`>= periodicConsecutiveTicks`). */
  periodicAnimationSuspected?: boolean;
  /** True when `suppressPeriodicMotion` suppressed this frame directly in `VideoBufferWatch`. */
  periodicMotionSuppressed?: boolean;
}

export type VideoChangeDetectionMode = "global" | "tiled";

export interface VideoFrameInput {
  atMs: number;
  width: number;
  height: number;
  luma: Uint8Array;
  app: string;
  title: string;
  appName?: string;
  processName?: string;
  windowTitle?: string;
  windowId?: string;
  sourceApp?: string;
  isPrivate?: boolean;
}

export interface VideoPushResult {
  buffered: boolean;
  droppedPrivate: boolean;
  changed: boolean;
  changeScore: number;
  tiled?: TiledChangeAnalysis;
}

export interface VideoSignificantChangeEvent {
  frame: VideoFrameInput;
  changeScore: number;
  tiled?: TiledChangeAnalysis;
}

export interface VideoBufferWatchOptions {
  maxFrames?: number;
  changeThreshold?: number;
  /** Detection mode: `"global"` (legacy whole-frame mean delta) or `"tiled"` (region-aware). */
  mode?: VideoChangeDetectionMode;
  /** Configuration for `"tiled"` mode (`16x15` tiles, `>= 2` adjacent tiles `>= 0.20`, exclusion rects). */
  tiled?: TiledChangeOptions;
  /** When true, any private frame immediately zeroes and clears all buffered RAM frames. */
  clearOnPrivate?: boolean;
  onSignificantChange?: (event: VideoSignificantChangeEvent) => void;
}

export const DEFAULT_TILED_TILE_WIDTH = 16;
export const DEFAULT_TILED_TILE_HEIGHT = 15;
export const DEFAULT_TILED_CHANGE_THRESHOLD = 0.2;
export const DEFAULT_TILED_MIN_ADJACENT_TILES = 2;

/**
 * Resolves a normalized (`[0, 1]`) or pixel rectangle into clamped integer pixel bounds
 * within `[0, frameWidth] x [0, frameHeight]`. Returns `null` when empty or invalid.
 */
export function resolveVisualRectToPixels(
  rect: VisualRect,
  frameWidth: number,
  frameHeight: number,
): PixelRect | null {
  if (
    !Number.isFinite(frameWidth) ||
    !Number.isFinite(frameHeight) ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return null;
  }
  const { x, y, width, height } = rect;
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
  const isNormalized =
    rect.units === "normalized" ||
    (rect.units !== "pixels" &&
      x >= 0 &&
      y >= 0 &&
      x <= 1 &&
      y <= 1 &&
      width <= 1 &&
      height <= 1 &&
      x + width <= 1.0001 &&
      y + height <= 1.0001);

  const rawX0 = isNormalized ? Math.floor(x * frameWidth) : Math.floor(x);
  const rawY0 = isNormalized ? Math.floor(y * frameHeight) : Math.floor(y);
  const rawX1 = isNormalized ? Math.ceil((x + width) * frameWidth) : Math.ceil(x + width);
  const rawY1 = isNormalized ? Math.ceil((y + height) * frameHeight) : Math.ceil(y + height);

  const x0 = Math.max(0, Math.min(frameWidth, rawX0));
  const y0 = Math.max(0, Math.min(frameHeight, rawY0));
  const x1 = Math.max(0, Math.min(frameWidth, rawX1));
  const y1 = Math.max(0, Math.min(frameHeight, rawY1));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Computes Intersection-over-Union (IoU) in `[0, 1]` between two pixel bounding boxes. */
export function tileRegionOverlapRatio(a: PixelRect | null, b: PixelRect | null): number {
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return 0;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/** Normalized Mean Absolute Difference in [0, 1] between two grayscale frames. */
export function frameDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return sum / (a.length * 255);
}

/**
 * Region-aware tiled visual change detector over grayscale (`Uint8Array`) frames.
 *
 * Partitions frames into `16 x 15` pixel tiles by default (or explicit `tileCols x tileRows`),
 * masks out Astra's own overlay/avatar `excludeRects` (and optional `permittedRegion`) before
 * scoring, and flags when `>= 2` adjacent tiles each exhibit mean absolute pixel change `>= 0.20`.
 * Operates strictly in RAM with zero disk persistence.
 */
export function analyzeTiledFrameChange(
  prevLuma: Uint8Array,
  nextLuma: Uint8Array,
  width: number,
  height: number,
  options: TiledChangeOptions = {},
): TiledChangeAnalysis {
  const w = Math.max(0, Math.trunc(width));
  const h = Math.max(0, Math.trunc(height));
  const totalPixels = w * h;
  if (w <= 0 || h <= 0 || prevLuma.length !== totalPixels || nextLuma.length !== totalPixels) {
    // Fail closed on empty, invalid, or mismatched-dimension frames rather than firing false changes.
    return {
      changed: false,
      maxTileChange: 0,
      globalChange: 0,
      tileCols: 0,
      tileRows: 0,
      changedTiles: [],
      largestAdjacentCluster: 0,
      changedRegion: null,
      changedRegionNormalized: null,
      excludedOverlaySuppressed: false,
      excludedChangedPixels: 0,
    };
  }

  const threshold = Math.max(
    0,
    Math.min(1, options.tileChangeThreshold ?? DEFAULT_TILED_CHANGE_THRESHOLD),
  );
  const minAdjacent = Math.max(1, Math.trunc(options.minAdjacentTiles ?? DEFAULT_TILED_MIN_ADJACENT_TILES));
  const connectivity = options.connectivity === 8 ? 8 : 4;

  // Build exclusion mask strictly in RAM when Astra overlay / avatar exclusion rects are provided.
  const excludePixelRects: PixelRect[] = [];
  for (const rect of options.excludeRects ?? []) {
    const resolved = resolveVisualRectToPixels(rect, w, h);
    if (resolved) excludePixelRects.push(resolved);
  }
  let excludedMask: Uint8Array | null = null;
  if (excludePixelRects.length > 0) {
    excludedMask = new Uint8Array(totalPixels);
    for (const r of excludePixelRects) {
      const yEnd = r.y + r.height;
      const xEnd = r.x + r.width;
      for (let y = r.y; y < yEnd; y += 1) {
        const rowOffset = y * w;
        excludedMask.fill(1, rowOffset + r.x, rowOffset + xEnd);
      }
    }
  }

  const hasPermittedSpec = options.permittedRegion !== undefined;
  const permittedRect = options.permittedRegion
    ? resolveVisualRectToPixels(options.permittedRegion, w, h)
    : null;

  // Compute tile column and row edges.
  const colEdges: number[] = [0];
  if (options.tileCols !== undefined && Number.isFinite(options.tileCols) && options.tileCols >= 1) {
    const cols = Math.min(w, Math.max(1, Math.trunc(options.tileCols)));
    for (let c = 1; c <= cols; c += 1) {
      colEdges.push(Math.floor((c * w) / cols));
    }
  } else {
    const tileW = Math.max(1, Math.trunc(options.tileWidth ?? DEFAULT_TILED_TILE_WIDTH));
    for (let x = tileW; x < w; x += tileW) {
      colEdges.push(x);
    }
    colEdges.push(w);
  }

  const rowEdges: number[] = [0];
  if (options.tileRows !== undefined && Number.isFinite(options.tileRows) && options.tileRows >= 1) {
    const rows = Math.min(h, Math.max(1, Math.trunc(options.tileRows)));
    for (let r = 1; r <= rows; r += 1) {
      rowEdges.push(Math.floor((r * h) / rows));
    }
  } else {
    const tileH = Math.max(1, Math.trunc(options.tileHeight ?? DEFAULT_TILED_TILE_HEIGHT));
    for (let y = tileH; y < h; y += tileH) {
      rowEdges.push(y);
    }
    rowEdges.push(h);
  }

  const cols = colEdges.length - 1;
  const rows = rowEdges.length - 1;
  const activeGrid = new Uint8Array(rows * cols);
  const tileScores = new Float64Array(rows * cols);
  const changedTiles: ChangedTileScore[] = [];

  let maxTileChange = 0;
  let unexcludedDiffSum = 0;
  let unexcludedPixelCount = 0;
  let excludedChangedPixels = 0;
  let excludedDiffSum = 0;

  for (let r = 0; r < rows; r += 1) {
    const y0 = rowEdges[r] ?? 0;
    const y1 = rowEdges[r + 1] ?? h;
    for (let c = 0; c < cols; c += 1) {
      const x0 = colEdges[c] ?? 0;
      const x1 = colEdges[c + 1] ?? w;
      const tileArea = (x1 - x0) * (y1 - y0);
      if (tileArea <= 0) continue;

      let tileDiffSum = 0;
      for (let y = y0; y < y1; y += 1) {
        const rowOffset = y * w;
        const rowInPermitted =
          !hasPermittedSpec ||
          (permittedRect !== null && y >= permittedRect.y && y < permittedRect.y + permittedRect.height);
        for (let x = x0; x < x1; x += 1) {
          const idx = rowOffset + x;
          const diff = Math.abs((prevLuma[idx] ?? 0) - (nextLuma[idx] ?? 0));
          if (excludedMask && excludedMask[idx] === 1) {
            if (diff > 0) {
              excludedChangedPixels += 1;
              excludedDiffSum += diff;
            }
            continue;
          }
          if (
            !rowInPermitted ||
            (permittedRect !== null && (x < permittedRect.x || x >= permittedRect.x + permittedRect.width))
          ) {
            continue;
          }
          tileDiffSum += diff;
          unexcludedDiffSum += diff;
          unexcludedPixelCount += 1;
        }
      }

      // Normalize by full tile area so partial exclusion borders cannot amplify tiny cursor slivers.
      const meanChange = tileDiffSum / (tileArea * 255);
      const cellIdx = r * cols + c;
      tileScores[cellIdx] = meanChange;
      if (meanChange > maxTileChange) maxTileChange = meanChange;
      if (meanChange >= threshold) {
        activeGrid[cellIdx] = 1;
        changedTiles.push({
          col: c,
          row: r,
          x: x0,
          y: y0,
          width: x1 - x0,
          height: y1 - y0,
          meanChange,
        });
      }
    }
  }

  // Zero temporary mask buffer before release.
  if (excludedMask) excludedMask.fill(0);

  // Connected-component clustering over changed tiles.
  const visited = new Uint8Array(rows * cols);
  const dirs: readonly (readonly [number, number])[] =
    connectivity === 8
      ? [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
          [-1, -1],
          [-1, 1],
          [1, -1],
          [1, 1],
        ]
      : [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ];

  let largestAdjacentCluster = 0;
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  let hasQualifyingCluster = false;

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const startIdx = r * cols + c;
      if (activeGrid[startIdx] !== 1 || visited[startIdx] === 1) continue;

      const component: Array<{ r: number; c: number }> = [];
      const queue: Array<{ r: number; c: number }> = [{ r, c }];
      visited[startIdx] = 1;

      while (queue.length > 0) {
        const cur = queue.pop();
        if (!cur) break;
        component.push(cur);
        for (const [dr, dc] of dirs) {
          const nr = cur.r + dr;
          const nc = cur.c + dc;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
          const nIdx = nr * cols + nc;
          if (activeGrid[nIdx] === 1 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue.push({ r: nr, c: nc });
          }
        }
      }

      if (component.length > largestAdjacentCluster) {
        largestAdjacentCluster = component.length;
      }
      if (component.length >= minAdjacent) {
        hasQualifyingCluster = true;
        for (const cell of component) {
          const cx0 = colEdges[cell.c] ?? 0;
          const cx1 = colEdges[cell.c + 1] ?? w;
          const cy0 = rowEdges[cell.r] ?? 0;
          const cy1 = rowEdges[cell.r + 1] ?? h;
          if (cx0 < minX) minX = cx0;
          if (cy0 < minY) minY = cy0;
          if (cx1 > maxX) maxX = cx1;
          if (cy1 > maxY) maxY = cy1;
        }
      }
    }
  }

  const changedRegion: PixelRect | null =
    hasQualifyingCluster && maxX > minX && maxY > minY
      ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      : null;

  const changedRegionNormalized: NormalizedRect | null = changedRegion
    ? {
        x: Number((changedRegion.x / w).toFixed(4)),
        y: Number((changedRegion.y / h).toFixed(4)),
        width: Number((changedRegion.width / w).toFixed(4)),
        height: Number((changedRegion.height / h).toFixed(4)),
      }
    : null;

  const globalChange =
    unexcludedPixelCount > 0 ? unexcludedDiffSum / (unexcludedPixelCount * 255) : 0;

  // Detect meaningful motion strictly suppressed inside Astra's overlay / avatar exclusion rects.
  const excludedOverlaySuppressed =
    !hasQualifyingCluster && excludedChangedPixels > 0 && excludedDiffSum >= 255 * 8;

  return {
    changed: hasQualifyingCluster,
    maxTileChange,
    globalChange,
    tileCols: cols,
    tileRows: rows,
    changedTiles,
    largestAdjacentCluster,
    changedRegion,
    changedRegionNormalized,
    excludedOverlaySuppressed,
    excludedChangedPixels,
  };
}

/**
 * In-memory bounded rolling frame ring buffer with scene-change detection.
 * Private/incognito/password-manager frames are dropped unconditionally and never buffered.
 * Buffers live strictly in RAM and are zeroed upon eviction, `clear()`, or privacy trigger.
 */
export class VideoBufferWatch {
  private readonly maxFrames: number;
  private readonly changeThreshold: number;
  private readonly mode: VideoChangeDetectionMode;
  private readonly clearOnPrivate: boolean;
  private tiledOptions: TiledChangeOptions;
  private readonly onSignificantChange?: (event: VideoSignificantChangeEvent) => void;
  private readonly buffer: VideoFrameInput[] = [];
  private pushCounter = 0;
  private lastChangedRegion: PixelRect | null = null;
  private lastChangedPush = -10;
  private sameRegionStreak = 0;

  constructor(options: VideoBufferWatchOptions = {}) {
    this.maxFrames = Math.max(1, options.maxFrames ?? 12);
    this.changeThreshold = Math.max(0, Math.min(1, options.changeThreshold ?? 0.08));
    this.mode = options.mode ?? "global";
    this.clearOnPrivate = options.clearOnPrivate ?? false;
    this.tiledOptions = {
      ...(options.tiled ?? {}),
      ...(options.tiled?.excludeRects ? { excludeRects: [...options.tiled.excludeRects] } : {}),
    };
    this.onSignificantChange = options.onSignificantChange;
  }

  get size(): number {
    return this.buffer.length;
  }

  get detectionMode(): VideoChangeDetectionMode {
    return this.mode;
  }

  /** Dynamically updates Astra overlay / avatar exclusion rects masked out before tile scoring. */
  setExcludeRects(excludeRects: readonly VisualRect[]): void {
    this.tiledOptions = {
      ...this.tiledOptions,
      excludeRects: [...excludeRects],
    };
  }

  /** Returns a shallow copy of currently active overlay / avatar exclusion rectangles. */
  getExcludeRects(): readonly VisualRect[] {
    return [...(this.tiledOptions.excludeRects ?? [])];
  }

  /** Dynamically updates the permitted capture region of interest (undefined = full frame). */
  setPermittedRegion(permittedRegion: VisualRect | undefined): void {
    this.tiledOptions = {
      ...this.tiledOptions,
      permittedRegion,
    };
  }

  pushFrame(frame: VideoFrameInput): VideoPushResult {
    if (frame.isPrivate) {
      if (this.clearOnPrivate) {
        this.clear();
      }
      return { buffered: false, droppedPrivate: true, changed: false, changeScore: 0 };
    }
    const prev = this.buffer.at(-1);

    let changed: boolean;
    let changeScore: number;
    let tiledAnalysis: TiledChangeAnalysis | undefined;

    if (this.mode === "tiled") {
      const validFrame =
        Number.isFinite(frame.width) &&
        Number.isFinite(frame.height) &&
        frame.width > 0 &&
        frame.height > 0 &&
        frame.luma.length === Math.trunc(frame.width) * Math.trunc(frame.height);
      if (!validFrame) {
        return { buffered: false, droppedPrivate: false, changed: false, changeScore: 0 };
      }
      if (
        prev &&
        prev.width === frame.width &&
        prev.height === frame.height &&
        prev.luma.length === frame.width * frame.height
      ) {
        this.pushCounter += 1;
        tiledAnalysis = analyzeTiledFrameChange(
          prev.luma,
          frame.luma,
          frame.width,
          frame.height,
          this.tiledOptions,
        );
        if (tiledAnalysis.changed) {
          const consecutive =
            this.lastChangedRegion !== null &&
            this.pushCounter - this.lastChangedPush <= 2 &&
            tileRegionOverlapRatio(this.lastChangedRegion, tiledAnalysis.changedRegion) >= 0.6;
          this.sameRegionStreak = consecutive ? this.sameRegionStreak + 1 : 1;
          this.lastChangedRegion = tiledAnalysis.changedRegion
            ? { ...tiledAnalysis.changedRegion }
            : null;
          this.lastChangedPush = this.pushCounter;
          const minPeriodic = Math.max(
            2,
            Math.trunc(this.tiledOptions.periodicConsecutiveTicks ?? 2),
          );
          const periodicSuspected = this.sameRegionStreak >= minPeriodic;
          tiledAnalysis.sameRegionConsecutiveHits = this.sameRegionStreak;
          tiledAnalysis.periodicAnimationSuspected = periodicSuspected;
          if (this.tiledOptions.suppressPeriodicMotion === true && periodicSuspected) {
            tiledAnalysis.changed = false;
            tiledAnalysis.periodicMotionSuppressed = true;
          }
        } else if (this.pushCounter - this.lastChangedPush > 2) {
          this.sameRegionStreak = 0;
          this.lastChangedRegion = null;
        }
        changed = tiledAnalysis.changed;
        changeScore = tiledAnalysis.maxTileChange;
      } else if (prev) {
        // Dimension change: zero prior incompatible frames and reset baseline fail-closed
        // (never bypass excludeRects/permittedRegion via whole-frame fallback).
        this.clear();
        changed = false;
        changeScore = 0;
      } else {
        changed = false;
        changeScore = 0;
      }
    } else {
      changeScore = prev ? frameDifference(prev.luma, frame.luma) : 1;
      changed = changeScore >= this.changeThreshold;
    }

    const stored: VideoFrameInput = {
      ...frame,
      luma: new Uint8Array(frame.luma),
    };
    this.buffer.push(stored);
    if (this.buffer.length > this.maxFrames) {
      const evicted = this.buffer.shift();
      evicted?.luma.fill(0);
    }
    if (changed && prev) {
      this.onSignificantChange?.(
        tiledAnalysis
          ? { frame: stored, changeScore, tiled: tiledAnalysis }
          : { frame: stored, changeScore },
      );
    }
    if (tiledAnalysis) {
      return {
        buffered: true,
        droppedPrivate: false,
        changed,
        changeScore,
        tiled: tiledAnalysis,
      };
    }
    return { buffered: true, droppedPrivate: false, changed, changeScore };
  }

  recent(count = this.maxFrames): VideoFrameInput[] {
    return this.buffer.slice(-Math.max(0, count));
  }

  /** Zeroes every RAM pixel buffer before discarding all references. */
  clear(): void {
    for (const frame of this.buffer) {
      frame.luma.fill(0);
    }
    this.buffer.length = 0;
    this.pushCounter = 0;
    this.lastChangedRegion = null;
    this.lastChangedPush = -10;
    this.sameRegionStreak = 0;
  }
}

// --- Full-Duplex Native Speech-to-Speech Streaming Pipeline ---------------

export interface S2sStreamChunk {
  textDelta?: string;
  audioOut?: Float32Array;
  sampleRate?: number;
  done?: boolean;
}

export interface StreamingS2sTransport {
  readonly name: string;
  /** Must remain unset (in-process) or a private LAN/loopback host. */
  readonly endpointHost?: string;
  streamTurn(
    pcm16k: Float32Array,
    cue: ParalinguisticCue,
    signal: AbortSignal,
  ): AsyncIterable<S2sStreamChunk>;
}
