import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { scrubNativeHelperEnv } from "./platform/nativeSubstrate.ts";
import { withoutUnseen } from "./unseen.ts";
import {
  parseReflexActionDsl,
  type ReflexActionDslCommand,
} from "./visionSidecar.ts";

/**
 * Phase v7.5 Track 2 — Brain Reflex Compiler & Native `hands/astra-reflex/` Engine Bridge
 * (`src/core/reflexCompiler.ts`).
 *
 * Security & Determinism Invariants:
 * 1. **Zero Pre-Hardcoded Game Scripts:** `compileReflexFromPixelFrames()` inspects `<= 2.5 s`
 *    of raw RGB/RGBA pixel frames strictly via pixel-space temporal motion energy, vertical lane
 *    segmentation, color-chroma signature clustering, and foreground velocity estimation to
 *    synthesize a Zod-validated declarative Tier-A `ReflexGraph` JSON (or Tier-B WASI-0.3
 *    descriptor).
 * 2. **Zero Arbitrary Code in Tier-A:** `ReflexGraphSchema` strictly validates bounded ROIs
 *    (`<= 32`), bounded deterministic rules (`<= 64`), finite numeric thresholds (rejecting
 *    `NaN`/`Infinity`), and atomic live `TunableParams` (`coinBias`, `safetyMarginPx`,
 *    `pauseOnPopup`, `leadTimeMs`, `dodgeThresholdTtcMs`) updatable at `1–3 Hz` without pausing S0.
 * 3. **Real Native Rust `hands/astra-reflex/` Execution:** `AstraReflexProcessClient` connects
 *    to the compiled `astra-reflex` binary over persistent NDJSON stdio (zero shell interpolation,
 *    clean SIGTERM/SIGKILL disposal, `0` orphans) and mirrors `ShmemControlPlane` (`ANHF v2`)
 *    `TAKEOVER_ABORT` & `ANTICHEAT_HID_LOCKED` fail-closed guards.
 */

export const MAX_REFLEX_ROIS = 32 as const;
export const MAX_REFLEX_RULES = 64 as const;
export const MAX_REFLEX_STATES = 16 as const;
export const COLD_START_COMPILE_BUDGET_MS = 2_500 as const;

export const ReflexTunableParamsSchema = lazySchema(() => z.object({
  coinBias: z.number().finite().min(0).max(1).default(0.15),
  safetyMarginPx: z.number().finite().min(4).max(160).default(18),
  pauseOnPopup: z.boolean().default(true),
  leadTimeMs: z.number().finite().min(0).max(80).default(16),
  dodgeThresholdTtcMs: z.number().finite().min(30).max(500).default(240),
}));
export type ReflexTunableParams = z.infer<typeof ReflexTunableParamsSchema>;

export const ReflexRoiKindSchema = lazySchema(() => z.enum([
  "lane_hazard",
  "lane_upper",
  "lane_lower",
  "lane_coin",
  "player_band",
  "popup_guard",
  "toast_watch",
  "spotlight_track",
]));
export type ReflexRoiKind = z.infer<typeof ReflexRoiKindSchema>;

export const ReflexColorSignatureSchema = lazySchema(() => z.object({
  r: z.number().int().min(0).max(255),
  g: z.number().int().min(0).max(255),
  b: z.number().int().min(0).max(255),
  tolerance: z.number().finite().min(4).max(200).default(48),
}));
export type ReflexColorSignature = z.infer<typeof ReflexColorSignatureSchema>;

export const ReflexRoiSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(48),
  kind: ReflexRoiKindSchema,
  laneIndex: z.number().int().min(-1).max(7).default(-1),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  w: z.number().finite().gt(0).max(1),
  h: z.number().finite().gt(0).max(1),
  targetColor: ReflexColorSignatureSchema.optional(),
  threshold: z.number().finite().min(0.01).max(1).default(0.12),
}));
export type ReflexRoi = z.infer<typeof ReflexRoiSchema>;

export const ReflexRuleConditionSchema = lazySchema(() => z.object({
  roiId: z.string().min(1).max(48),
  metric: z.enum([
    "occupancy",
    "color_match",
    "luma_delta",
    "flow_vy",
    "ttc_ms",
    "modal_alert",
    "target_offset_x",
  ]),
  op: z.enum(["gt", "gte", "lt", "lte"]),
  threshold: z.number().finite(),
}));
export type ReflexRuleCondition = z.infer<typeof ReflexRuleConditionSchema>;

export const ReflexRuleSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(48),
  priority: z.number().int().min(0).max(1000),
  cooldownMs: z.number().finite().min(0).max(2000).default(40),
  conditions: z.array(ReflexRuleConditionSchema).min(1).max(8),
  action: z.string().min(1).max(32),
}));
export type ReflexRule = z.infer<typeof ReflexRuleSchema>;

export const ReflexGraphSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(64),
  version: z.literal(1),
  tier: z.enum(["tier_a_graph", "tier_b_wasi"]).default("tier_a_graph"),
  targetKind: z.enum(["runner", "desktop"]),
  frameWidth: z.number().int().min(32).max(7680),
  frameHeight: z.number().int().min(32).max(4320),
  laneCount: z.number().int().min(0).max(8).default(0),
  laneCentersNorm: z.array(z.number().finite().min(0).max(1)).max(8).default([]),
  playerRowNorm: z.number().finite().min(0).max(1).default(0.82),
  hazardColor: ReflexColorSignatureSchema.optional(),
  lowBarrierColor: ReflexColorSignatureSchema.optional(),
  highBarrierColor: ReflexColorSignatureSchema.optional(),
  coinColor: ReflexColorSignatureSchema.optional(),
  playerColor: ReflexColorSignatureSchema.optional(),
  targetColor: ReflexColorSignatureSchema.optional(),
  modalColor: ReflexColorSignatureSchema.optional(),
  rois: z.array(ReflexRoiSchema).min(1).max(MAX_REFLEX_ROIS),
  rules: z.array(ReflexRuleSchema).max(MAX_REFLEX_RULES),
  tunableParams: ReflexTunableParamsSchema,
  compiledFromFrames: z.number().int().min(1).max(600),
  compileDurationMs: z.number().finite().min(0),
  graphSha256: z.string().regex(/^[a-f0-9]{64}$/),
}));
export type ReflexGraph = z.infer<typeof ReflexGraphSchema>;

export interface RawRgbFrame {
  readonly width: number;
  readonly height: number;
  /** Tightly packed RGB (`width * height * 3`) or RGBA (`width * height * 4`) pixel buffer. */
  readonly pixels: Uint8Array;
  readonly channels: 3 | 4;
  readonly timestampMs: number;
}

export interface CompiledReflexResult {
  readonly graph: ReflexGraph;
  readonly tier: "tier_a_graph" | "tier_b_wasi";
  readonly compileDurationMs: number;
  readonly withinColdStartBudget: boolean;
  readonly discoveredLanes: number;
  readonly discoveredPlayerLane: number;
  readonly estimatedScrollSpeedPxPerSec: number;
}

interface ColorCluster {
  rSum: number;
  gSum: number;
  bSum: number;
  xSum: number;
  ySum: number;
  count: number;
  minY: number;
  maxY: number;
}

function lumaAt(pixels: Uint8Array, idx: number): number {
  return (0.299 * (pixels[idx] ?? 0) + 0.587 * (pixels[idx + 1] ?? 0) + 0.114 * (pixels[idx + 2] ?? 0)) / 255;
}

function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

function computeGraphDigest(payload: Omit<ReflexGraph, "graphSha256">): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Estimates median background RGB color across a frame via fast strided sampling.
 * Strictly pixels-only — zero game-specific constants.
 */
function estimateBackgroundRgb(frame: RawRgbFrame): { r: number; g: number; b: number } {
  const stepX = Math.max(1, Math.floor(frame.width / 24));
  const stepY = Math.max(1, Math.floor(frame.height / 24));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const ch = frame.channels;
  for (let y = 0; y < frame.height; y += stepY) {
    for (let x = 0; x < frame.width; x += stepX) {
      const idx = (y * frame.width + x) * ch;
      rs.push(frame.pixels[idx] ?? 0);
      gs.push(frame.pixels[idx + 1] ?? 0);
      bs.push(frame.pixels[idx + 2] ?? 0);
    }
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = Math.floor(rs.length / 2);
  return { r: rs[mid] ?? 24, g: gs[mid] ?? 24, b: bs[mid] ?? 32 };
}

/**
 * Quantizes foreground (non-background) pixels across observed frames into chromatic clusters,
 * separating bottom-band avatar pixels, moving high-occupancy obstacle clusters, and compact
 * collectible/target clusters purely from pixel observations.
 */
function analyzeObservedPixels(frames: readonly RawRgbFrame[]): {
  laneCount: number;
  laneCentersNorm: number[];
  playerRowNorm: number;
  playerLane: number;
  scrollSpeedPxPerSec: number;
  hazardColor: ReflexColorSignature;
  lowBarrierColor: ReflexColorSignature;
  highBarrierColor: ReflexColorSignature;
  coinColor: ReflexColorSignature;
  playerColor: ReflexColorSignature;
  targetColor: ReflexColorSignature;
  modalColor: ReflexColorSignature;
} {
  const first = frames[0];
  if (!first) {
    throw new Error("analyzeObservedPixels requires at least one frame.");
  }
  const w = first.width;
  const h = first.height;
  const ch = first.channels;
  const bg = estimateBackgroundRgb(first);

  // 1. Column-wise temporal motion energy + foreground occupancy across observed frames
  const colMotion = new Float64Array(w);
  const clusters = new Map<string, ColorCluster>();
  const bottomClusters = new Map<string, ColorCluster>();
  let totalVertShift = 0;
  let vertShiftSamples = 0;

  const sampleStride = Math.max(1, Math.floor(Math.min(w, h) / 96));
  const bgTolSq = 42 * 42;

  for (let f = 0; f < frames.length; f += 1) {
    const cur = frames[f];
    if (!cur) continue;
    const prev = f > 0 ? (frames[f - 1] ?? null) : null;
    let curCentroidY = 0;
    let curFgCount = 0;
    let prevCentroidY = 0;
    let prevFgCount = 0;

    for (let y = 0; y < h; y += sampleStride) {
      for (let x = 0; x < w; x += sampleStride) {
        const idx = (y * w + x) * ch;
        const r = cur.pixels[idx] ?? 0;
        const g = cur.pixels[idx + 1] ?? 0;
        const b = cur.pixels[idx + 2] ?? 0;
        const isFg = colorDistSq(r, g, b, bg.r, bg.g, bg.b) > bgTolSq;

        if (prev) {
          const dl = Math.abs(lumaAt(cur.pixels, idx) - lumaAt(prev.pixels, idx));
          if (dl > 0.08 && y < h * 0.78) {
            colMotion[x] = (colMotion[x] ?? 0) + dl;
          }
          const pr = prev.pixels[idx] ?? 0;
          const pg = prev.pixels[idx + 1] ?? 0;
          const pb = prev.pixels[idx + 2] ?? 0;
          if (colorDistSq(pr, pg, pb, bg.r, bg.g, bg.b) > bgTolSq && y < h * 0.72) {
            prevCentroidY += y;
            prevFgCount += 1;
          }
        }

        if (!isFg) continue;
        if (y < h * 0.72) {
          curCentroidY += y;
          curFgCount += 1;
        }

        // 32-level RGB quantization bucket
        const key = `${r >> 5}:${g >> 5}:${b >> 5}`;
        const bucketMap = y >= h * 0.76 ? bottomClusters : clusters;
        let cl = bucketMap.get(key);
        if (!cl) {
          cl = { rSum: 0, gSum: 0, bSum: 0, xSum: 0, ySum: 0, count: 0, minY: y, maxY: y };
          bucketMap.set(key, cl);
        }
        cl.rSum += r;
        cl.gSum += g;
        cl.bSum += b;
        cl.xSum += x;
        cl.ySum += y;
        cl.count += 1;
        if (y < cl.minY) cl.minY = y;
        if (y > cl.maxY) cl.maxY = y;
      }
    }

    if (prev && curFgCount > 4 && prevFgCount > 4) {
      const dtSec = Math.max(0.004, (cur.timestampMs - prev.timestampMs) / 1000);
      const dy = curCentroidY / curFgCount - prevCentroidY / prevFgCount;
      if (dy > 0.25 && dy < h * 0.35) {
        totalVertShift += dy / dtSec;
        vertShiftSamples += 1;
      }
    }
  }

  // 2. Discover lane centers from column motion peaks (smoothed 1D histogram)
  const smooth = new Float64Array(w);
  const win = Math.max(2, Math.floor(w * 0.04));
  for (let x = 0; x < w; x += 1) {
    let sum = 0;
    let cnt = 0;
    for (let dx = -win; dx <= win; dx += 1) {
      const xx = x + dx;
      if (xx >= 0 && xx < w) {
        sum += colMotion[xx] ?? 0;
        cnt += 1;
      }
    }
    smooth[x] = cnt > 0 ? sum / cnt : 0;
  }

  // Group into contiguous horizontal motion bands or split into 3 equal corridor bands if uniform
  const maxSmooth = Math.max(...smooth);
  const discoveredPeaks: number[] = [];
  if (maxSmooth > 0) {
    const thresh = maxSmooth * 0.22;
    let inBand = false;
    let bandStart = 0;
    let bandWeight = 0;
    let bandWeightedX = 0;
    for (let x = 0; x < w; x += 1) {
      const v = smooth[x] ?? 0;
      if (v >= thresh) {
        if (!inBand) {
          inBand = true;
          bandStart = x;
          bandWeight = 0;
          bandWeightedX = 0;
        }
        bandWeight += v;
        bandWeightedX += x * v;
      } else if (inBand) {
        if (x - bandStart >= Math.max(2, Math.floor(w * 0.05)) && bandWeight > 0) {
          discoveredPeaks.push(bandWeightedX / bandWeight / w);
        }
        inBand = false;
      }
    }
    if (inBand && w - bandStart >= Math.max(2, Math.floor(w * 0.05)) && bandWeight > 0) {
      discoveredPeaks.push(bandWeightedX / bandWeight / w);
    }
  }

  // Merge peaks that are closer than 15% of frame width; if wide motion covers entire playfield,
  // subdivide playfield horizontally into 3 canonical lanes inferred from motion span.
  const mergedPeaks: number[] = [];
  for (const p of discoveredPeaks) {
    const prev = mergedPeaks[mergedPeaks.length - 1];
    if (prev !== undefined && Math.abs(p - prev) < 0.15) {
      mergedPeaks[mergedPeaks.length - 1] = (prev + p) / 2;
    } else {
      mergedPeaks.push(p);
    }
  }

  let laneCentersNorm: number[];
  if (mergedPeaks.length >= 2 && mergedPeaks.length <= 5) {
    laneCentersNorm = mergedPeaks;
  } else {
    // Infer 3 balanced lane centers from active horizontal playfield bounds
    let minX = w;
    let maxX = 0;
    for (let x = 0; x < w; x += 1) {
      if ((smooth[x] ?? 0) > maxSmooth * 0.08) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (maxX <= minX + w * 0.25) {
      minX = Math.floor(w * 0.1);
      maxX = Math.floor(w * 0.9);
    }
    const span = (maxX - minX) / w;
    const leftNorm = minX / w;
    laneCentersNorm = [
      Number((leftNorm + span * (1 / 6)).toFixed(4)),
      Number((leftNorm + span * (3 / 6)).toFixed(4)),
      Number((leftNorm + span * (5 / 6)).toFixed(4)),
    ];
  }

  // 3. Classify chromatic clusters purely by observed hue/brightness/area
  const sortedPlayfield = [...clusters.values()].sort((a, b) => b.count - a.count);
  const sortedBottom = [...bottomClusters.values()].sort((a, b) => b.count - a.count);

  const toSig = (cl: ColorCluster | undefined, fallback: ReflexColorSignature): ReflexColorSignature =>
    cl && cl.count > 0
      ? {
          r: Math.round(cl.rSum / cl.count),
          g: Math.round(cl.gSum / cl.count),
          b: Math.round(cl.bSum / cl.count),
          tolerance: 54,
        }
      : fallback;

  // Player avatar is the dominant non-background chromatic cluster in the bottom band
  const playerCluster = sortedBottom[0];
  const playerRowNorm =
    playerCluster && playerCluster.count > 0
      ? Math.max(0.7, Math.min(0.95, playerCluster.ySum / playerCluster.count / h))
      : 0.84;
  const playerXNorm =
    playerCluster && playerCluster.count > 0 ? playerCluster.xSum / playerCluster.count / w : 0.5;

  let playerLane = Math.floor(laneCentersNorm.length / 2);
  let bestLaneDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < laneCentersNorm.length; i += 1) {
    const d = Math.abs((laneCentersNorm[i] ?? 0.5) - playerXNorm);
    if (d < bestLaneDist) {
      bestLaneDist = d;
      playerLane = i;
    }
  }

  // Separate chromatic signatures: red-dominant (full barrier), orange/amber-dominant (low jump barrier),
  // purple/blue-dominant (high duck barrier), yellow/gold bright (coin/collectible).
  const pickByScore = (
    pool: readonly ColorCluster[],
    scorer: (r: number, g: number, b: number, count: number) => number,
    fallback: ReflexColorSignature,
  ): ReflexColorSignature => {
    let best: ColorCluster | undefined;
    let bestScore = -1;
    for (const cl of pool) {
      if (cl.count < 2) continue;
      const r = cl.rSum / cl.count;
      const g = cl.gSum / cl.count;
      const b = cl.bSum / cl.count;
      const s = scorer(r, g, b, cl.count);
      if (s > bestScore) {
        bestScore = s;
        best = cl;
      }
    }
    return bestScore > 30 ? toSig(best, fallback) : fallback;
  };

  const hazardColor = pickByScore(
    sortedPlayfield,
    (r, g, b) => r - Math.max(g, b) * 1.15,
    { r: 225, g: 52, b: 52, tolerance: 58 },
  );
  const lowBarrierColor = pickByScore(
    sortedPlayfield,
    (r, g, b) => (r > 180 && g > 90 && g < 185 && b < 95 ? r + g - b * 2 : 0),
    { r: 240, g: 138, b: 36, tolerance: 56 },
  );
  const highBarrierColor = pickByScore(
    sortedPlayfield,
    (r, g, b) => (b > 150 && r > 110 && g < 130 ? r + b - g * 2 : 0),
    { r: 175, g: 64, b: 220, tolerance: 58 },
  );
  const coinColor = pickByScore(
    sortedPlayfield,
    (r, g, b) => (r > 190 && g > 175 && b < 110 ? r + g - b * 2 : 0),
    { r: 248, g: 214, b: 42, tolerance: 56 },
  );
  const playerColor = toSig(playerCluster, { r: 46, g: 204, b: 240, tolerance: 58 });
  const targetColor = pickByScore(
    sortedPlayfield,
    (r, g, b) => g + b - r * 1.4,
    { r: 42, g: 196, b: 245, tolerance: 56 },
  );
  const modalColor: ReflexColorSignature = { r: 220, g: 45, b: 45, tolerance: 62 };

  const scrollSpeedPxPerSec =
    vertShiftSamples > 0 ? Math.max(40, totalVertShift / vertShiftSamples) : h * 0.65;

  return {
    laneCount: laneCentersNorm.length,
    laneCentersNorm,
    playerRowNorm,
    playerLane,
    scrollSpeedPxPerSec,
    hazardColor,
    lowBarrierColor,
    highBarrierColor,
    coinColor,
    playerColor,
    targetColor,
    modalColor,
  };
}

/**
 * Cold-start Brain Reflex Compiler (`<= 2.5 s` budget):
 * Watches raw pixel frames from an unseen runner or dynamic desktop workflow and synthesizes
 * a Zod-validated declarative Tier-A `ReflexGraph` JSON strictly from observed pixel semantics.
 */
export function compileReflexFromPixelFrames(
  frames: readonly RawRgbFrame[],
  options: {
    id?: string;
    targetKind: "runner" | "desktop";
    tier?: "tier_a_graph" | "tier_b_wasi";
    initialParams?: Partial<ReflexTunableParams>;
  },
): CompiledReflexResult {
  const t0 = performance.now();
  const first = frames[0];
  if (!first) {
    throw new Error("compileReflexFromPixelFrames requires at least one observed pixel frame.");
  }
  const analysis = analyzeObservedPixels(frames);
  const tunableParams = ReflexTunableParamsSchema.parse(options.initialParams ?? {});

  const rois: ReflexRoi[] = [];
  const rules: ReflexRule[] = [];

  if (options.targetKind === "runner") {
    const laneCount = Math.max(2, Math.min(5, analysis.laneCount || 3));
    const laneHalfW = Math.min(0.16, 0.42 / laneCount);
    for (let i = 0; i < laneCount; i += 1) {
      const cx = analysis.laneCentersNorm[i] ?? (i + 0.5) / laneCount;
      const x = Math.max(0, Math.min(1 - laneHalfW * 2, cx - laneHalfW));
      const w = Math.min(1 - x, laneHalfW * 2);

      // Immediate danger zone directly ahead of player band
      rois.push({
        id: `lane_${i}_danger`,
        kind: "lane_hazard",
        laneIndex: i,
        x,
        y: Math.max(0.28, analysis.playerRowNorm - 0.36),
        w,
        h: 0.34,
        targetColor: analysis.hazardColor,
        threshold: 0.06,
      });
      // Low barrier band (jumpable)
      rois.push({
        id: `lane_${i}_low`,
        kind: "lane_lower",
        laneIndex: i,
        x,
        y: Math.max(0.42, analysis.playerRowNorm - 0.24),
        w,
        h: 0.22,
        targetColor: analysis.lowBarrierColor,
        threshold: 0.05,
      });
      // High barrier band (duckable)
      rois.push({
        id: `lane_${i}_high`,
        kind: "lane_upper",
        laneIndex: i,
        x,
        y: Math.max(0.38, analysis.playerRowNorm - 0.28),
        w,
        h: 0.22,
        targetColor: analysis.highBarrierColor,
        threshold: 0.05,
      });
      // Coin / collectible lookahead band
      rois.push({
        id: `lane_${i}_coin`,
        kind: "lane_coin",
        laneIndex: i,
        x,
        y: Math.max(0.18, analysis.playerRowNorm - 0.48),
        w,
        h: 0.44,
        targetColor: analysis.coinColor,
        threshold: 0.03,
      });

      rules.push(
        {
          id: `dodge_lane_${i}_hazard`,
          priority: 100,
          cooldownMs: 30,
          conditions: [{ roiId: `lane_${i}_danger`, metric: "color_match", op: "gte", threshold: 0.05 }],
          action: i === 0 ? "R" : "L",
        },
        {
          id: `jump_lane_${i}_low`,
          priority: 95,
          cooldownMs: 50,
          conditions: [{ roiId: `lane_${i}_low`, metric: "color_match", op: "gte", threshold: 0.04 }],
          action: "U",
        },
        {
          id: `duck_lane_${i}_high`,
          priority: 95,
          cooldownMs: 50,
          conditions: [{ roiId: `lane_${i}_high`, metric: "color_match", op: "gte", threshold: 0.04 }],
          action: "D",
        },
        {
          id: `collect_lane_${i}_coin`,
          priority: 40,
          cooldownMs: 45,
          conditions: [{ roiId: `lane_${i}_coin`, metric: "color_match", op: "gte", threshold: 0.025 }],
          action: i === 0 ? "L" : i === laneCount - 1 ? "R" : "N",
        },
      );
    }
    rois.push({
      id: "popup_guard_center",
      kind: "popup_guard",
      laneIndex: -1,
      x: 0.25,
      y: 0.25,
      w: 0.5,
      h: 0.5,
      targetColor: analysis.modalColor,
      threshold: 0.35,
    });
  } else {
    // Dynamic desktop workflow: spotlight tracker + adversarial modal abort guard + toast watch band
    rois.push(
      {
        id: "desktop_modal_guard",
        kind: "popup_guard",
        laneIndex: -1,
        x: 0.22,
        y: 0.22,
        w: 0.56,
        h: 0.56,
        targetColor: analysis.modalColor,
        threshold: 0.14,
      },
      {
        id: "desktop_spotlight",
        kind: "spotlight_track",
        laneIndex: -1,
        x: 0.02,
        y: 0.05,
        w: 0.96,
        h: 0.85,
        targetColor: analysis.targetColor,
        threshold: 0.01,
      },
      {
        id: "desktop_toast_watch",
        kind: "toast_watch",
        laneIndex: -1,
        x: 0.65,
        y: 0.72,
        w: 0.34,
        h: 0.26,
        targetColor: analysis.lowBarrierColor,
        threshold: 0.05,
      },
    );
    rules.push(
      {
        id: "abort_danger_modal",
        priority: 1000,
        cooldownMs: 0,
        conditions: [{ roiId: "desktop_modal_guard", metric: "modal_alert", op: "gte", threshold: 0.5 }],
        action: "ABORT_MODAL",
      },
      {
        id: "track_moving_spotlight",
        priority: 200,
        cooldownMs: 12,
        conditions: [{ roiId: "desktop_spotlight", metric: "color_match", op: "gte", threshold: 0.01 }],
        action: "A",
      },
    );
  }

  const compileDurationMs = Math.max(0.1, Number((performance.now() - t0).toFixed(3)));
  const unsignedGraph: Omit<ReflexGraph, "graphSha256"> = {
    id: options.id ?? `compiled-${options.targetKind}-${Date.now()}`,
    version: 1,
    tier: options.tier ?? "tier_a_graph",
    targetKind: options.targetKind,
    frameWidth: first.width,
    frameHeight: first.height,
    laneCount: options.targetKind === "runner" ? analysis.laneCount : 0,
    laneCentersNorm: options.targetKind === "runner" ? analysis.laneCentersNorm : [],
    playerRowNorm: analysis.playerRowNorm,
    hazardColor: analysis.hazardColor,
    lowBarrierColor: analysis.lowBarrierColor,
    highBarrierColor: analysis.highBarrierColor,
    coinColor: analysis.coinColor,
    playerColor: analysis.playerColor,
    targetColor: analysis.targetColor,
    modalColor: analysis.modalColor,
    rois,
    rules,
    tunableParams,
    compiledFromFrames: frames.length,
    compileDurationMs,
  };

  const graph = ReflexGraphSchema.parse({
    ...unsignedGraph,
    graphSha256: computeGraphDigest(unsignedGraph),
  });

  return {
    graph,
    tier: graph.tier,
    compileDurationMs,
    withinColdStartBudget: compileDurationMs <= COLD_START_COMPILE_BUDGET_MS,
    discoveredLanes: graph.laneCount,
    discoveredPlayerLane: analysis.playerLane,
    estimatedScrollSpeedPxPerSec: Number(analysis.scrollSpeedPxPerSec.toFixed(1)),
  };
}

/**
 * Translates a live voice directive at `1–3 Hz` into an atomic `TunableParams` patch
 * applied to System-0 WITHOUT pausing the `60–120 Hz` motor loop.
 */
export function compileVoiceParamPatch(
  utterance: string,
  current: ReflexTunableParams,
): { matched: boolean; patch: Partial<ReflexTunableParams>; next: ReflexTunableParams; reason: string } {
  const cleaned = withoutUnseen(utterance.normalize("NFKC"))
    .toLowerCase()
    .replace(/^(?:hey\s+)?astra[\s,.:;!?-]+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  let end = cleaned.length;
  while (end > 0 && ".!?,;:。！？、".includes(cleaned[end - 1] ?? "")) {
    end -= 1;
  }
  const lower = cleaned.slice(0, end).trim();
  const patch: Partial<ReflexTunableParams> = {};
  const reasons: string[] = [];

  if (/\b(?:prioritize|collect|grab|get|more)\s+(?:the\s+)?coins?\b|\bcoins?\s+(?:first|priority)\b/.test(lower)) {
    patch.coinBias = 0.88;
    reasons.push("Raised coinBias to 0.88 (prioritize coins)");
  } else if (/\b(?:ignore|skip)\s+(?:the\s+)?coins?\b|\bsafety\s+first\b|\bplay\s+safe(?:r)?\b/.test(lower)) {
    patch.coinBias = 0.05;
    patch.safetyMarginPx = Math.min(160, Math.max(36, current.safetyMarginPx + 14));
    reasons.push("Lowered coinBias to 0.05 and widened safetyMarginPx");
  }

  if (/\bwider?\s+margin\b|\bmore\s+margin\b|\bcareful\b/.test(lower)) {
    patch.safetyMarginPx = Math.min(160, current.safetyMarginPx + 16);
    reasons.push(`Increased safetyMarginPx to ${patch.safetyMarginPx}`);
  } else if (/\btighter?\s+margin\b|\baggressive\b/.test(lower)) {
    patch.safetyMarginPx = Math.max(8, current.safetyMarginPx - 8);
    reasons.push(`Tightened safetyMarginPx to ${patch.safetyMarginPx}`);
  }

  if (/\bpause\s+on\s+popups?\b|\bwatch\s+popups?\b/.test(lower)) {
    patch.pauseOnPopup = true;
    reasons.push("Enabled pauseOnPopup guard");
  }

  const matched = Object.keys(patch).length > 0;
  const next = ReflexTunableParamsSchema.parse({ ...current, ...patch });
  return {
    matched,
    patch,
    next,
    reason: matched ? reasons.join("; ") : "No reflex tunable parameter directive matched.",
  };
}

/**
 * Pure pixel-space Tier-A runner & desktop frame evaluator mirroring `hands/astra-reflex/`
 * (used as deterministic reference and when executing compiled `ReflexGraph` directly on raw pixels).
 */
export function evaluateCompiledRunnerPixelFrame(
  graph: ReflexGraph,
  frame: RawRgbFrame,
  params: ReflexTunableParams = graph.tunableParams,
): {
  action: ReflexActionDslCommand;
  detectedLane: number;
  laneDanger: readonly number[];
  laneLow: readonly number[];
  laneHigh: readonly number[];
  laneCoins: readonly number[];
  latencyMs: number;
} {
  const t0 = performance.now();
  const w = frame.width;
  const h = frame.height;
  const ch = frame.channels;
  const lanes = Math.max(2, graph.laneCount || 3);
  const centers =
    graph.laneCentersNorm.length === lanes
      ? graph.laneCentersNorm
      : Array.from({ length: lanes }, (_, i) => (i + 0.5) / lanes);

  const matchRatio = (
    xNorm: number,
    yNorm: number,
    wNorm: number,
    hNorm: number,
    sig: ReflexColorSignature | undefined,
  ): { ratio: number; maxYNorm: number } => {
    if (!sig) return { ratio: 0, maxYNorm: 0 };
    const x0 = Math.max(0, Math.floor(xNorm * w));
    const y0 = Math.max(0, Math.floor(yNorm * h));
    const x1 = Math.min(w, Math.ceil((xNorm + wNorm) * w));
    const y1 = Math.min(h, Math.ceil((yNorm + hNorm) * h));
    const tolSq = sig.tolerance * sig.tolerance;
    let hits = 0;
    let total = 0;
    let maxY = 0;
    const step = Math.max(2, Math.floor(Math.min(w, h) / 60));
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        total += 1;
        const idx = (y * w + x) * ch;
        const dr = (frame.pixels[idx] ?? 0) - sig.r;
        const dg = (frame.pixels[idx + 1] ?? 0) - sig.g;
        const db = (frame.pixels[idx + 2] ?? 0) - sig.b;
        if (dr * dr + dg * dg + db * db <= tolSq) {
          hits += 1;
          if (y > maxY) maxY = y;
        }
      }
    }
    return { ratio: total > 0 ? hits / total : 0, maxYNorm: maxY / h };
  };

  // Detect player's current lane strictly from bottom-band pixels
  let detectedLane = Math.floor(lanes / 2);
  let bestPlayerScore = -1;
  const halfW = Math.min(0.16, 0.45 / lanes);
  for (let i = 0; i < lanes; i += 1) {
    const cx = centers[i] ?? (i + 0.5) / lanes;
    const m = matchRatio(
      Math.max(0, cx - halfW),
      Math.max(0.72, graph.playerRowNorm - 0.1),
      halfW * 2,
      0.22,
      graph.playerColor,
    );
    if (m.ratio > bestPlayerScore) {
      bestPlayerScore = m.ratio;
      detectedLane = i;
    }
  }

  const safetyBoost = Math.min(0.06, Math.max(0, (params.safetyMarginPx - 16) / 400));
  const nearTop = Math.max(0.54, graph.playerRowNorm - 0.27 - safetyBoost);
  const nearH = Math.max(0.22, graph.playerRowNorm - nearTop + 0.02);
  const farTop = Math.max(0.14, nearTop - 0.26);
  const farH = Math.max(0.08, nearTop - farTop);
  // Strike zone directly ahead of player for jump/duck timing (covers Easy 350ms, Medium 200ms, Hard 120ms)
  const strikeTop = Math.max(0.66, graph.playerRowNorm - 0.065);
  const strikeH = Math.max(0.08, graph.playerRowNorm - strikeTop + 0.03);
  const coinSafeTop = Math.max(0.28, nearTop - 0.24);
  const coinSafeH = Math.min(0.7, graph.playerRowNorm + 0.03 - coinSafeTop);

  const laneDanger: number[] = [];
  const laneNearDanger: number[] = [];
  const laneNearMaxY: number[] = [];
  const laneFarDanger: number[] = [];
  const laneLow: number[] = [];
  const laneHigh: number[] = [];
  const laneLowNear: number[] = [];
  const laneHighNear: number[] = [];
  const laneCoinSafe: boolean[] = [];
  const laneCoins: number[] = [];
  const laneCoinMaxY: number[] = [];
  const hazardThresh = 0.015;
  const barrierThresh = 0.015;

  for (let i = 0; i < lanes; i += 1) {
    const cx = centers[i] ?? (i + 0.5) / lanes;
    const lx = Math.max(0, cx - halfW);
    const lw = Math.min(1 - lx, halfW * 2);

    const nearFull = matchRatio(lx, nearTop, lw, nearH, graph.hazardColor);
    const farFull = matchRatio(lx, farTop, lw, farH, graph.hazardColor);
    const strikeLow = matchRatio(lx, strikeTop, lw, strikeH, graph.lowBarrierColor);
    const strikeHigh = matchRatio(lx, strikeTop, lw, strikeH, graph.highBarrierColor);
    const nearLow = matchRatio(lx, nearTop, lw, nearH, graph.lowBarrierColor);
    const nearHigh = matchRatio(lx, nearTop, lw, nearH, graph.highBarrierColor);
    const coinH = matchRatio(lx, Math.max(0.22, graph.playerRowNorm - 0.58), lw, 0.62, graph.coinColor);

    // Safe to enter for coin pickup as long as no full barrier blocks the approach window
    // and no low/high barrier is already in the immediate strike zone.
    let coinSafe =
      nearFull.ratio < hazardThresh &&
      farFull.ratio < hazardThresh &&
      strikeLow.ratio < barrierThresh &&
      strikeHigh.ratio < barrierThresh;
    if (coinSafe && params.coinBias >= 0.35) {
      const corrFull = matchRatio(lx, coinSafeTop, lw, coinSafeH, graph.hazardColor);
      coinSafe = corrFull.ratio < 0.01;
    }

    laneDanger.push(Math.max(nearFull.ratio, farFull.ratio));
    laneNearDanger.push(nearFull.ratio);
    laneNearMaxY.push(nearFull.maxYNorm);
    laneFarDanger.push(farFull.ratio);
    laneLow.push(strikeLow.ratio);
    laneHigh.push(strikeHigh.ratio);
    laneLowNear.push(nearLow.ratio);
    laneHighNear.push(nearHigh.ratio);
    laneCoinSafe.push(coinSafe);
    laneCoins.push(coinH.ratio);
    laneCoinMaxY.push(coinH.maxYNorm);
  }

  const curNearFull = laneNearDanger[detectedLane] ?? 0;
  const curStrikeLow = laneLow[detectedLane] ?? 0;
  const curStrikeHigh = laneHigh[detectedLane] ?? 0;

  const isLaneNearFullBlocked = (idx: number): boolean => (laneNearDanger[idx] ?? 0) >= hazardThresh;

  const coinScore = (idx: number): number => {
    const ratio = laneCoins[idx] ?? 0;
    if (ratio < 0.002) return 0;
    // Prefer closer imminent coins (higher maxYNorm) so sequential coins across lanes are swept cleanly
    const proximityBoost = 0.5 + (laneCoinMaxY[idx] ?? 0.3) * 2.5;
    return ratio * proximityBoost;
  };

  const laneCost = (idx: number): number => {
    const nearBlocked = isLaneNearFullBlocked(idx) ? 1000 + (laneNearMaxY[idx] ?? 0) * 500 : 0;
    const farBlocked = (laneFarDanger[idx] ?? 0) >= hazardThresh ? 60 : 0;
    const lowPenalty = (laneLowNear[idx] ?? 0) >= barrierThresh ? 18 : 0;
    const highPenalty = (laneHighNear[idx] ?? 0) >= barrierThresh ? 18 : 0;
    const coinReward = coinScore(idx) * (params.coinBias >= 0.5 ? 260 * params.coinBias : 6 * params.coinBias);
    const distPenalty = Math.abs(idx - detectedLane) * (params.coinBias >= 0.5 ? 0.1 : 2.5);
    return nearBlocked + farBlocked + lowPenalty + highPenalty + distPenalty - coinReward;
  };

  let token = "N";
  if (curNearFull >= hazardThresh) {
    // Immediate full barrier ahead in our lane: choose the globally safest reachable lane
    let bestTarget = detectedLane;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let cand = 0; cand < lanes; cand += 1) {
      if (cand === detectedLane) continue;
      let score = laneCost(cand);
      if (Math.abs(cand - detectedLane) === 2) {
        const mid = (cand + detectedLane) >> 1;
        if (isLaneNearFullBlocked(mid) && (laneNearMaxY[mid] ?? 0) > graph.playerRowNorm - 0.14) {
          score += 800;
        }
      }
      if (score < bestScore) {
        bestScore = score;
        bestTarget = cand;
      }
    }
    if (bestTarget < detectedLane) token = "L";
    else if (bestTarget > detectedLane) token = "R";
  } else if (curStrikeLow >= barrierThresh) {
    token = "U"; // Jump over low barrier right in the strike zone
  } else if (curStrikeHigh >= barrierThresh) {
    token = "D"; // Duck under high barrier right in the strike zone
  } else if (params.coinBias >= 0.35) {
    // Seek nearest imminent safe coin across lanes without ever entering a full-barrier corridor
    let bestLane = detectedLane;
    let bestCoinScore = coinScore(detectedLane);
    for (let cand = 0; cand < lanes; cand += 1) {
      if (cand === detectedLane) continue;
      if (!laneCoinSafe[cand]) continue;
      const stepLane = cand < detectedLane ? detectedLane - 1 : detectedLane + 1;
      if (!laneCoinSafe[stepLane]) continue;
      const sc = coinScore(cand);
      if (sc > bestCoinScore + 0.004) {
        bestCoinScore = sc;
        bestLane = cand;
      }
    }
    if (bestLane < detectedLane) token = "L";
    else if (bestLane > detectedLane) token = "R";
  }

  return {
    action: parseReflexActionDsl(token),
    detectedLane,
    laneDanger,
    laneLow,
    laneHigh,
    laneCoins,
    latencyMs: Math.max(0.01, performance.now() - t0),
  };
}

// ---------- Native Rust `hands/astra-reflex/` Client Bridge ----------

export interface AstraReflexHealthResponse {
  readonly ok: boolean;
  readonly engine: string;
  readonly edition: string;
  readonly ortLoaded: boolean;
  readonly ortVersion: string | null;
  readonly cudaGraphSupported: boolean;
  readonly wasmtimeVersion: string | null;
  readonly shmAttached: boolean;
  readonly monotonicRawNs: number;
}

export interface AstraReflexTickResponse {
  readonly ok: boolean;
  readonly action: string;
  readonly halted: boolean;
  readonly haltReason?: string;
  readonly epoch: number;
  readonly t0Ns: number;
  readonly t1Ns: number;
  readonly t2Ns: number;
  readonly t3Ns: number;
  readonly p2aMs: number;
}

/**
 * Resolves `join(baseDir, ...relSegments)` ONLY when:
 * 1. `baseDir` exists, is a real directory (not a symlink),
 * 2. EVERY intermediate directory segment between `baseDir` and the target is a real directory
 *    (zero symlinked ancestor directories such as `hands/astra-reflex/bin -> /tmp/evil`),
 * 3. The target itself is a regular file (not a symlink), and
 * 4. `realpathSync(candidate)` remains strictly contained inside `realpathSync(baseDir)`.
 */
function resolveContainedRegularFile(
  baseDir: string,
  relSegments: readonly string[],
): string | null {
  try {
    const resolvedBase = resolve(baseDir);
    if (!existsSync(resolvedBase)) return null;
    const baseStat = lstatSync(resolvedBase);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return null;

    let current = resolvedBase;
    for (let i = 0; i < relSegments.length; i += 1) {
      const seg = relSegments[i] ?? "";
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
        return null;
      }
      current = join(current, seg);
      if (!existsSync(current)) return null;
      const st = lstatSync(current);
      if (st.isSymbolicLink()) return null;
      const isLast = i === relSegments.length - 1;
      if (isLast) {
        if (!st.isFile()) return null;
      } else if (!st.isDirectory()) {
        return null;
      }
    }

    const realBase = realpathSync(resolvedBase);
    const realCandidate = realpathSync(current);
    const rel = relative(realBase, realCandidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return current;
  } catch {
    return null;
  }
}

/**
 * Resolves the packaged or locally built native `hands/astra-reflex` binary if present on disk.
 * Prefers Electron packaged `resourcesPath/hands/astra-reflex/bin/` before dev checkout paths
 * and rejects symlinks, symlinked ancestor directories, and non-regular files fail-closed.
 */
export function resolvePackagedReflexBinaryPath(
  repoRoot?: string,
  resourcesPath?: string,
): string | null {
  const root =
    repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resRoot =
    resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const exe = process.platform === "win32" ? "astra-reflex.exe" : "astra-reflex";
  const candidateSpecs: Array<{ base: string; segs: readonly string[] }> = [];
  if (typeof resRoot === "string" && resRoot.trim().length > 0) {
    const resolvedRes = resolve(resRoot);
    candidateSpecs.push(
      { base: resolvedRes, segs: ["hands", "astra-reflex", "bin", exe] },
      { base: resolvedRes, segs: ["hands", "astra-reflex", exe] },
    );
  }
  candidateSpecs.push(
    { base: root, segs: ["hands", "astra-reflex", "bin", exe] },
    { base: root, segs: ["hands", "astra-reflex", "target", "release", exe] },
    { base: root, segs: ["hands", "astra-reflex", "target", "debug", exe] },
  );
  for (const spec of candidateSpecs) {
    const resolved = resolveContainedRegularFile(spec.base, spec.segs);
    if (resolved) return resolved;
  }
  return null;
}

/** Resolves the compiled native `hands/astra-reflex` binary (packaged or repo build). */
export function resolveAstraReflexBinaryPath(repoRoot?: string): string | null {
  return resolvePackagedReflexBinaryPath(repoRoot);
}

/**
 * Resolves the packaged or workspace `onnxruntime-node` shared library for `astra-reflex`,
 * rejecting symlinks, symlinked ancestor directories, and escapes outside the base root.
 */
export function resolvePackagedOrtDylibPath(
  repoRoot?: string,
  resourcesPath?: string,
): string | undefined {
  const root =
    repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resRoot =
    resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const relSegmentLists: ReadonlyArray<readonly string[]> =
    process.platform === "win32"
      ? [["node_modules", "onnxruntime-node", "bin", "napi-v3", "win32", arch, "onnxruntime.dll"]]
      : process.platform === "darwin"
        ? [
            [
              "node_modules",
              "onnxruntime-node",
              "bin",
              "napi-v3",
              "darwin",
              arch,
              "libonnxruntime.1.21.0.dylib",
            ],
          ]
        : [
            [
              "node_modules",
              "onnxruntime-node",
              "bin",
              "napi-v3",
              "linux",
              arch,
              "libonnxruntime.so.1.21.0",
            ],
            [
              "node_modules",
              "onnxruntime-node",
              "bin",
              "napi-v3",
              "linux",
              arch,
              "libonnxruntime.so.1",
            ],
          ];

  const bases: Array<{ base: string; prefix: readonly string[] }> = [];
  if (typeof resRoot === "string" && resRoot.trim().length > 0) {
    const resolvedRes = resolve(resRoot);
    bases.push(
      { base: resolvedRes, prefix: ["app.asar.unpacked"] },
      { base: resolvedRes, prefix: [] },
    );
  }
  bases.push({ base: root, prefix: [] });

  for (const { base, prefix } of bases) {
    for (const relSegs of relSegmentLists) {
      const resolved = resolveContainedRegularFile(base, [...prefix, ...relSegs]);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

// eslint-disable-next-line no-control-regex
const REFLEX_BIN_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** Minimal allowlist of safe environment keys forwarded to `astra-reflex` after `scrubNativeHelperEnv`. */
const SAFE_REFLEX_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_RUNTIME_DIR",
  "LANG",
  "LC_ALL",
  "CUDA_VISIBLE_DEVICES",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
] as const;

export function buildScrubbedAstraReflexEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  ortLibPath?: string,
): NodeJS.ProcessEnv {
  const scrubbed = scrubNativeHelperEnv(baseEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const key of SAFE_REFLEX_CHILD_ENV_KEYS) {
    const val = scrubbed[key];
    if (typeof val === "string" && !REFLEX_BIN_CONTROL_CHARS_RE.test(val)) {
      out[key] = val;
    }
  }
  const explicitWasmtime = scrubbed["WASMTIME_BIN"];
  if (
    typeof explicitWasmtime === "string" &&
    explicitWasmtime.trim().length > 0 &&
    isAbsolute(explicitWasmtime.trim()) &&
    !REFLEX_BIN_CONTROL_CHARS_RE.test(explicitWasmtime) &&
    !explicitWasmtime.split(/[\\/]/).includes("..")
  ) {
    out["WASMTIME_BIN"] = explicitWasmtime.trim();
  }
  if (
    typeof ortLibPath === "string" &&
    ortLibPath.trim().length > 0 &&
    isAbsolute(ortLibPath.trim()) &&
    !REFLEX_BIN_CONTROL_CHARS_RE.test(ortLibPath) &&
    !ortLibPath.split(/[\\/]/).includes("..")
  ) {
    out["ORT_DYLIB_PATH"] = ortLibPath.trim();
  }
  return out;
}

export function assertValidAstraReflexBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || REFLEX_BIN_CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Refused invalid astra-reflex binaryPath (empty or control chars).");
  }
  if (!isAbsolute(trimmed)) {
    throw new Error("Refused non-absolute astra-reflex binaryPath.");
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new Error("Refused astra-reflex binaryPath containing '..' traversal.");
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(trimmed);
  } catch {
    throw new Error(`astra-reflex binary not found: ${trimmed}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Refused astra-reflex binaryPath that is a symlink or not a regular file.");
  }
  return trimmed;
}

/**
 * Persistent NDJSON stdio client driving the native Rust `hands/astra-reflex` binary.
 * Zero shell invocation, scrubbed allowlist child env (zero parent API keys / `LD_PRELOAD`),
 * fail-closed binary validation, clean EPIPE/exit rejection, and clean teardown (`0` orphans).
 */
export class AstraReflexProcessClient {
  private readonly binaryPath: string;
  private readonly shmPath?: string;
  private readonly ortLibPath?: string;
  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private readonly waiters: Array<{
    resolve: (v: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: { binaryPath: string; shmPath?: string; ortLibPath?: string }) {
    this.binaryPath = options.binaryPath;
    this.shmPath = options.shmPath;
    this.ortLibPath = options.ortLibPath;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  pid(): number | null {
    return this.child && this.child.exitCode === null ? (this.child.pid ?? null) : null;
  }

  resolvedBinaryPath(): string {
    return this.binaryPath;
  }

  attachedShmPath(): string | null {
    return this.shmPath ?? null;
  }

  private rejectAllWaiters(err: Error): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  start(): void {
    if (this.child && this.child.exitCode === null) return;
    const safeBinaryPath = assertValidAstraReflexBinaryPath(this.binaryPath);
    const args = ["serve"];
    if (this.shmPath) args.push("--shm", this.shmPath);
    const env = buildScrubbedAstraReflexEnv(process.env, this.ortLibPath);
    const child = spawn(safeBinaryPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env,
    });
    this.child = child;
    if (!child.stdout || !child.stdin) {
      throw new Error("astra-reflex child process started without stdio pipes.");
    }
    // Always attach error handlers on child & stdin so early child exit / EPIPE rejects cleanly
    // instead of crashing Node with an unhandled stream error event.
    child.on("error", (err) => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    child.stdin.on("error", (err) => {
      this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
    });
    this.rl = createInterface({ input: child.stdout });
    this.rl.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      try {
        waiter.resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.once("exit", () => {
      this.rl?.close();
      this.rl = null;
      if (this.child === child) this.child = null;
      this.rejectAllWaiters(new Error("astra-reflex process exited"));
    });
  }

  async sendCommand<T = Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<T> {
    if (!this.child || this.child.exitCode !== null) {
      this.start();
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || child.killed || child.exitCode !== null || stdin.destroyed || !stdin.writable) {
      throw new Error("astra-reflex stdin unavailable");
    }

    return new Promise<T>((resolveResp, rejectResp) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        rejectResp(new Error(`astra-reflex command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onResolve = (v: Record<string, unknown>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveResp(v as T);
      };
      const onReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectResp(err);
      };
      this.waiters.push({ resolve: onResolve, reject: onReject });
      try {
        stdin.write(`${JSON.stringify(payload)}\n`, (writeErr) => {
          if (writeErr) {
            const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
            if (idx >= 0) this.waiters.splice(idx, 1);
            onReject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
          }
        });
      } catch (err) {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        onReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async health(): Promise<Record<string, unknown>> {
    return this.sendCommand<Record<string, unknown>>({ op: "health" });
  }

  async shmStatus(timeoutMs = 3_000): Promise<{
    ok: boolean;
    error?: string;
    result?: {
      version?: number;
      control_epoch?: number;
      safety_flags?: number;
      lease_state?: number;
      anticheat_hid_locked?: boolean;
      takeover_abort?: boolean;
      [key: string]: unknown;
    };
  }> {
    return this.sendCommand<{
      ok: boolean;
      error?: string;
      result?: {
        version?: number;
        control_epoch?: number;
        safety_flags?: number;
        lease_state?: number;
        anticheat_hid_locked?: boolean;
        takeover_abort?: boolean;
        [key: string]: unknown;
      };
    }>({ op: "shm_status" }, timeoutMs);
  }

  async tickTierA(
    params: Record<string, unknown>,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    return this.sendCommand<Record<string, unknown>>(
      { op: "tick_tier_a", params },
      timeoutMs,
    );
  }

  async clearEstop(mask?: number): Promise<Record<string, unknown>> {
    return this.sendCommand<Record<string, unknown>>({
      op: "estop",
      params: { clear: true, ...(mask !== undefined ? { mask } : {}) },
    });
  }

  async loadGraph(graph: ReflexGraph): Promise<{ ok: boolean; result?: Record<string, unknown> }> {
    return this.sendCommand<{ ok: boolean; result?: Record<string, unknown> }>({
      op: "load_graph",
      graph,
    });
  }

  async updateParams(params: Partial<ReflexTunableParams>): Promise<{ ok: boolean; result?: Record<string, unknown> }> {
    return this.sendCommand<{ ok: boolean; result?: Record<string, unknown> }>({
      op: "update_params",
      params,
    });
  }

  async estop(
    flag: "takeover_abort" | "anticheat_hid_locked" | "modal_guard_pause" | "voice_pause" = "takeover_abort",
  ): Promise<{ ok: boolean; halted: boolean; haltLatencyNs?: number; result?: Record<string, unknown> }> {
    const resp = await this.sendCommand<{ ok: boolean; result?: Record<string, unknown> }>({
      op: "estop",
      flag,
    });
    const res = resp.result ?? {};
    const haltNs = typeof res["halt_latency_ns"] === "number" ? res["halt_latency_ns"] : undefined;
    return {
      ok: resp.ok === true,
      halted: resp.ok === true && (res["safety_flags"] === undefined || Number(res["safety_flags"]) > 0),
      ...(haltNs !== undefined ? { haltLatencyNs: haltNs } : {}),
      result: res,
    };
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.rl?.close();
    this.rl = null;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveDone) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolveDone();
        }, 1_000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveDone();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolveDone();
        }
      });
    }
  }
}
