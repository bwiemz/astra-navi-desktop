/**
 * AIRI-Style Magnetic Snap-and-Detach Chat Drawer Geometry & State Machine.
 *
 * Pure, zero-DOM-leak TypeScript module computing magnetic edge/corner snapping of a
 * floating chat drawer against the companion stage bounds across multi-monitor work areas.
 * Designed for direct wiring into `src/renderer/src/main.ts` and offline unit testing.
 */
export {
  computeMagneticSnapBounds,
  type ComputedMagneticSnapBounds,
  type ComputeMagneticSnapBoundsInput,
  type MagneticCorner,
  type MagneticDisplayEdge,
  type MagneticDisplayWorkArea,
  type MagneticSnapRect,
  type MagneticStageEdge,
} from "../../shared/magneticChatSnap.ts";

export interface MagneticRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MagneticSize {
  width: number;
  height: number;
}

/** Compatible with `DisplayWorkArea` in `src/shared/spatialStage.ts`. */
export interface MagneticWorkArea {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
  primary?: boolean;
}

export type MagneticSnapEdge = "left" | "right" | "top" | "bottom";
export type MagneticCornerAlign = "start" | "center" | "end";
export type MagneticChatMode = "snapped" | "detached";

export interface MagneticChatConfig {
  /** Proximity (px) from a stage edge to enter its magnetic snap zone when detached. */
  snapEnterPx: number;
  /** Hysteresis exit distance (px, strictly >= snapEnterPx) to keep snap target stable without chatter. */
  snapExitPx: number;
  /** Outward pull distance (px) away from the snapped edge required to detach slowly. */
  detachPullDistancePx: number;
  /** Outward pull velocity (px/s) away from the snapped edge required to flick-detach. */
  detachVelocityPxPerSec: number;
  /** Minimum outward pull distance (px) before velocity flick-detach triggers (prevents 1px jitter). */
  detachVelocityMinDistancePx: number;
  /** Visual gap (px) between the companion stage edge and a snapped chat drawer. */
  edgeGapPx: number;
  /** Minimum margin (px) maintained inside monitor work areas during clamping. */
  workAreaMarginPx: number;
  /** Threshold (px) along the secondary axis to magnetically align flush with stage start/end/center. */
  cornerSnapPx: number;
  /** Minimum perpendicular overlap (px) between stage and drawer before an edge snap zone activates. */
  minAxisOverlapPx: number;
  /** Automatically flip to the opposite stage edge when the requested edge is blocked by a display border. */
  autoFlipWhenBlocked: boolean;
}

export const DEFAULT_MAGNETIC_CHAT_CONFIG: Readonly<MagneticChatConfig> = Object.freeze({
  snapEnterPx: 28,
  snapExitPx: 48,
  detachPullDistancePx: 44,
  detachVelocityPxPerSec: 650,
  detachVelocityMinDistancePx: 12,
  edgeGapPx: 12,
  workAreaMarginPx: 8,
  cornerSnapPx: 20,
  minAxisOverlapPx: 36,
  autoFlipWhenBlocked: true,
});

export interface MagneticChatState {
  mode: MagneticChatMode;
  snappedEdge: MagneticSnapEdge | null;
  cornerAlign: MagneticCornerAlign;
  /** Offset along the snapped edge (used when `cornerAlign` is not exact flush, or preserved across resizes). */
  offsetAlongEdge: number;
  drawerBounds: MagneticRect;
  displayId: string | null;
  /** Live snap zone highlight while dragging in detached mode. */
  previewEdge: MagneticSnapEdge | null;
  previewCornerAlign: MagneticCornerAlign | null;
  dragging: boolean;
}

export interface SerializedMagneticChatState {
  version: 1;
  mode: MagneticChatMode;
  snappedEdge: MagneticSnapEdge | null;
  cornerAlign: MagneticCornerAlign;
  offsetAlongEdge: number;
  drawerBounds: MagneticRect;
  displayId: string | null;
}

export interface ClampedRectResult {
  rect: MagneticRect;
  displayId: string | null;
  clamped: boolean;
  recoveredFromOffscreen: boolean;
}

export interface SnapZoneMatch {
  edge: MagneticSnapEdge;
  cornerAlign: MagneticCornerAlign;
  offsetAlongEdge: number;
  distancePx: number;
}

export interface DragUpdateResult {
  state: MagneticChatState;
  justDetached: boolean;
  detachReason: "distance" | "velocity" | null;
}

export interface DragEndResult {
  state: MagneticChatState;
  justSnapped: boolean;
}

const VALID_EDGES: readonly MagneticSnapEdge[] = ["left", "right", "top", "bottom"];
const VALID_CORNERS: readonly MagneticCornerAlign[] = ["start", "center", "end"];
const MIN_DRAWER_WIDTH = 160;
const MIN_DRAWER_HEIGHT = 120;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return min;
  return Math.max(min, Math.min(max, value));
}

export function normalizeMagneticConfig(
  overrides?: Partial<MagneticChatConfig>,
): MagneticChatConfig {
  const base = DEFAULT_MAGNETIC_CHAT_CONFIG;
  const snapEnterPx = Math.max(
    4,
    isFiniteNumber(overrides?.snapEnterPx) ? overrides.snapEnterPx : base.snapEnterPx,
  );
  const rawExit = isFiniteNumber(overrides?.snapExitPx) ? overrides.snapExitPx : base.snapExitPx;
  const snapExitPx = Math.max(snapEnterPx + 4, rawExit);
  const detachPullDistancePx = Math.max(
    8,
    isFiniteNumber(overrides?.detachPullDistancePx)
      ? overrides.detachPullDistancePx
      : base.detachPullDistancePx,
  );
  const detachVelocityPxPerSec = Math.max(
    50,
    isFiniteNumber(overrides?.detachVelocityPxPerSec)
      ? overrides.detachVelocityPxPerSec
      : base.detachVelocityPxPerSec,
  );
  const detachVelocityMinDistancePx = Math.max(
    2,
    Math.min(
      detachPullDistancePx,
      isFiniteNumber(overrides?.detachVelocityMinDistancePx)
        ? overrides.detachVelocityMinDistancePx
        : base.detachVelocityMinDistancePx,
    ),
  );
  const edgeGapPx = Math.max(
    0,
    isFiniteNumber(overrides?.edgeGapPx) ? overrides.edgeGapPx : base.edgeGapPx,
  );
  const workAreaMarginPx = Math.max(
    0,
    isFiniteNumber(overrides?.workAreaMarginPx)
      ? overrides.workAreaMarginPx
      : base.workAreaMarginPx,
  );
  const cornerSnapPx = Math.max(
    0,
    isFiniteNumber(overrides?.cornerSnapPx) ? overrides.cornerSnapPx : base.cornerSnapPx,
  );
  const minAxisOverlapPx = Math.max(
    0,
    isFiniteNumber(overrides?.minAxisOverlapPx)
      ? overrides.minAxisOverlapPx
      : base.minAxisOverlapPx,
  );
  const autoFlipWhenBlocked = overrides?.autoFlipWhenBlocked ?? base.autoFlipWhenBlocked;

  return {
    snapEnterPx,
    snapExitPx,
    detachPullDistancePx,
    detachVelocityPxPerSec,
    detachVelocityMinDistancePx,
    edgeGapPx,
    workAreaMarginPx,
    cornerSnapPx,
    minAxisOverlapPx,
    autoFlipWhenBlocked,
  };
}

function normalizeRect(rect: MagneticRect): MagneticRect {
  return {
    x: isFiniteNumber(rect.x) ? Math.round(rect.x) : 0,
    y: isFiniteNumber(rect.y) ? Math.round(rect.y) : 0,
    width: Math.max(MIN_DRAWER_WIDTH, isFiniteNumber(rect.width) ? Math.round(rect.width) : 340),
    height: Math.max(MIN_DRAWER_HEIGHT, isFiniteNumber(rect.height) ? Math.round(rect.height) : 420),
  };
}

function intersectionArea(a: MagneticRect, b: MagneticRect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

function rectCenterDistanceToWorkArea(rect: MagneticRect, area: MagneticWorkArea): number {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const nearestX = clamp(cx, area.x, area.x + area.width);
  const nearestY = clamp(cy, area.y, area.y + area.height);
  return Math.hypot(cx - nearestX, cy - nearestY);
}

export function oppositeSnapEdge(edge: MagneticSnapEdge): MagneticSnapEdge {
  switch (edge) {
    case "left":
      return "right";
    case "right":
      return "left";
    case "top":
      return "bottom";
    case "bottom":
      return "top";
  }
}

/**
 * Selects the best target display work area for `rect` (highest overlap area, breaking ties
 * by nearest center distance; falls back to primary monitor when stranded off unplugged displays)
 * and clamps `rect` strictly inside that work area with `marginPx` inset.
 */
export function clampRectToWorkAreas(
  rawRect: MagneticRect,
  workAreas: readonly MagneticWorkArea[],
  marginPx = DEFAULT_MAGNETIC_CHAT_CONFIG.workAreaMarginPx,
): ClampedRectResult {
  const rect = normalizeRect(rawRect);
  if (workAreas.length === 0) {
    return { rect, displayId: null, clamped: false, recoveredFromOffscreen: false };
  }

  let chosen: MagneticWorkArea | null = null;
  let bestOverlap = 0;

  for (const area of workAreas) {
    if (area.width <= 0 || area.height <= 0) continue;
    const overlap = intersectionArea(rect, area);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      chosen = area;
    }
  }

  let recoveredFromOffscreen = false;
  if (!chosen) {
    recoveredFromOffscreen = true;
    // Prefer nearest valid monitor if within 200px (slight drag overshoot), else primary monitor.
    let nearest: MagneticWorkArea | null = null;
    let nearestDist = Infinity;
    for (const area of workAreas) {
      if (area.width <= 0 || area.height <= 0) continue;
      const dist = rectCenterDistanceToWorkArea(rect, area);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = area;
      }
    }
    chosen =
      nearest && nearestDist <= 240
        ? nearest
        : (workAreas.find((a) => a.primary && a.width > 0 && a.height > 0) ??
            nearest ??
            workAreas[0] ??
            null);
  }

  if (!chosen) {
    return { rect, displayId: null, clamped: false, recoveredFromOffscreen: false };
  }

  const safeMargin = Math.max(0, Math.min(marginPx, Math.floor(Math.min(chosen.width, chosen.height) / 4)));
  const maxWidth = Math.max(1, chosen.width - safeMargin * 2);
  const maxHeight = Math.max(1, chosen.height - safeMargin * 2);
  const width = Math.min(rect.width, maxWidth);
  const height = Math.min(rect.height, maxHeight);

  const minX = chosen.x + safeMargin;
  const maxX = chosen.x + chosen.width - safeMargin - width;
  const minY = chosen.y + safeMargin;
  const maxY = chosen.y + chosen.height - safeMargin - height;

  const x = Math.round(clamp(rect.x, minX, maxX));
  const y = Math.round(clamp(rect.y, minY, maxY));
  const clamped = x !== rect.x || y !== rect.y || width !== rect.width || height !== rect.height;

  return {
    rect: { x, y, width, height },
    displayId: chosen.id,
    clamped,
    recoveredFromOffscreen,
  };
}

function rawSnappedPosition(
  stage: MagneticRect,
  size: MagneticSize,
  edge: MagneticSnapEdge,
  cornerAlign: MagneticCornerAlign,
  offsetAlongEdge: number,
  edgeGapPx: number,
): MagneticRect {
  const width = Math.max(MIN_DRAWER_WIDTH, Math.round(size.width));
  const height = Math.max(MIN_DRAWER_HEIGHT, Math.round(size.height));
  const offset = isFiniteNumber(offsetAlongEdge) ? offsetAlongEdge : 0;

  if (edge === "left" || edge === "right") {
    const x = edge === "left" ? stage.x - edgeGapPx - width : stage.x + stage.width + edgeGapPx;
    let y: number;
    if (cornerAlign === "start") {
      y = stage.y;
    } else if (cornerAlign === "end") {
      y = stage.y + stage.height - height;
    } else {
      y = stage.y + Math.round((stage.height - height) / 2) + offset;
    }
    return { x: Math.round(x), y: Math.round(y), width, height };
  }

  const y = edge === "top" ? stage.y - edgeGapPx - height : stage.y + stage.height + edgeGapPx;
  let x: number;
  if (cornerAlign === "start") {
    x = stage.x;
  } else if (cornerAlign === "end") {
    x = stage.x + stage.width - width;
  } else {
    x = stage.x + Math.round((stage.width - width) / 2) + offset;
  }
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/**
 * Computes the clamped coordinates of a chat drawer snapped to `edge` of `stageBounds`.
 * When `autoFlipWhenBlocked` is enabled and the requested edge would overlap the stage
 * after display-border clamping (e.g. stage docked flush on the right monitor edge),
 * automatically flips to the opposite edge if it gives cleaner non-overlapping clearance.
 */
export function computeSnappedDrawerRect(
  stageBounds: MagneticRect,
  drawerSize: MagneticSize,
  edge: MagneticSnapEdge,
  cornerAlign: MagneticCornerAlign = "end",
  offsetAlongEdge = 0,
  workAreas: readonly MagneticWorkArea[] = [],
  configOverrides?: Partial<MagneticChatConfig>,
): {
  edge: MagneticSnapEdge;
  rect: MagneticRect;
  displayId: string | null;
  flipped: boolean;
} {
  const cfg = normalizeMagneticConfig(configOverrides);
  const primaryRaw = rawSnappedPosition(
    stageBounds,
    drawerSize,
    edge,
    cornerAlign,
    offsetAlongEdge,
    cfg.edgeGapPx,
  );
  const primaryClamped = clampRectToWorkAreas(primaryRaw, workAreas, cfg.workAreaMarginPx);

  if (cfg.autoFlipWhenBlocked && workAreas.length > 0) {
    const primaryOverlap = intersectionArea(primaryClamped.rect, stageBounds);
    if (primaryOverlap > 0) {
      const oppEdge = oppositeSnapEdge(edge);
      const oppRaw = rawSnappedPosition(
        stageBounds,
        drawerSize,
        oppEdge,
        cornerAlign,
        offsetAlongEdge,
        cfg.edgeGapPx,
      );
      const oppClamped = clampRectToWorkAreas(oppRaw, workAreas, cfg.workAreaMarginPx);
      const oppOverlap = intersectionArea(oppClamped.rect, stageBounds);
      if (oppOverlap < primaryOverlap) {
        return {
          edge: oppEdge,
          rect: oppClamped.rect,
          displayId: oppClamped.displayId,
          flipped: true,
        };
      }
    }
  }

  return {
    edge,
    rect: primaryClamped.rect,
    displayId: primaryClamped.displayId,
    flipped: false,
  };
}

function axisOverlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function inferCornerAlignment(
  drawerStart: number,
  drawerSize: number,
  stageStart: number,
  stageSize: number,
  cornerSnapPx: number,
): { cornerAlign: MagneticCornerAlign; offsetAlongEdge: number } {
  const startDiff = Math.abs(drawerStart - stageStart);
  const endDiff = Math.abs(drawerStart + drawerSize - (stageStart + stageSize));
  const centerStage = stageStart + stageSize / 2;
  const centerDrawer = drawerStart + drawerSize / 2;
  const centerDiff = Math.abs(centerDrawer - centerStage);

  if (startDiff <= cornerSnapPx && startDiff <= endDiff && startDiff <= centerDiff) {
    return { cornerAlign: "start", offsetAlongEdge: 0 };
  }
  if (endDiff <= cornerSnapPx && endDiff <= centerDiff) {
    return { cornerAlign: "end", offsetAlongEdge: 0 };
  }
  if (centerDiff <= cornerSnapPx) {
    return { cornerAlign: "center", offsetAlongEdge: 0 };
  }
  return {
    cornerAlign: "center",
    offsetAlongEdge: Math.round(centerDrawer - centerStage),
  };
}

/**
 * Detects whether a floating chat drawer lies inside one of the 4 magnetic snap zones
 * around `stageBounds`, applying hysteresis (`snapExitPx` for `currentCandidateEdge` vs
 * `snapEnterPx` for other edges) to prevent visual flicker along zone boundaries.
 */
export function detectMagneticSnapZone(
  drawerBounds: MagneticRect,
  stageBounds: MagneticRect,
  currentCandidateEdge: MagneticSnapEdge | null = null,
  configOverrides?: Partial<MagneticChatConfig>,
): SnapZoneMatch | null {
  const cfg = normalizeMagneticConfig(configOverrides);
  const verticalOverlap = axisOverlap(
    drawerBounds.y,
    drawerBounds.y + drawerBounds.height,
    stageBounds.y,
    stageBounds.y + stageBounds.height,
  );
  const horizontalOverlap = axisOverlap(
    drawerBounds.x,
    drawerBounds.x + drawerBounds.width,
    stageBounds.x,
    stageBounds.x + stageBounds.width,
  );

  const candidates: SnapZoneMatch[] = [];

  const checkEdge = (edge: MagneticSnapEdge, distancePx: number, overlapPx: number): void => {
    const threshold = currentCandidateEdge === edge ? cfg.snapExitPx : cfg.snapEnterPx;
    if (overlapPx < cfg.minAxisOverlapPx || distancePx > threshold) return;
    const align =
      edge === "left" || edge === "right"
        ? inferCornerAlignment(
            drawerBounds.y,
            drawerBounds.height,
            stageBounds.y,
            stageBounds.height,
            cfg.cornerSnapPx,
          )
        : inferCornerAlignment(
            drawerBounds.x,
            drawerBounds.width,
            stageBounds.x,
            stageBounds.width,
            cfg.cornerSnapPx,
          );
    candidates.push({
      edge,
      cornerAlign: align.cornerAlign,
      offsetAlongEdge: align.offsetAlongEdge,
      distancePx,
    });
  };

  // Left edge of stage: drawer right edge approaches stage.x - edgeGapPx
  const leftTargetRight = stageBounds.x - cfg.edgeGapPx;
  checkEdge("left", Math.abs(drawerBounds.x + drawerBounds.width - leftTargetRight), verticalOverlap);

  // Right edge of stage: drawer left edge approaches stage.x + stage.width + edgeGapPx
  const rightTargetLeft = stageBounds.x + stageBounds.width + cfg.edgeGapPx;
  checkEdge("right", Math.abs(drawerBounds.x - rightTargetLeft), verticalOverlap);

  // Top edge of stage: drawer bottom edge approaches stage.y - edgeGapPx
  const topTargetBottom = stageBounds.y - cfg.edgeGapPx;
  checkEdge("top", Math.abs(drawerBounds.y + drawerBounds.height - topTargetBottom), horizontalOverlap);

  // Bottom edge of stage: drawer top edge approaches stage.y + stage.height + edgeGapPx
  const bottomTargetTop = stageBounds.y + stageBounds.height + cfg.edgeGapPx;
  checkEdge("bottom", Math.abs(drawerBounds.y - bottomTargetTop), horizontalOverlap);

  if (candidates.length === 0) return null;

  // Prefer current candidate edge on close ties for hysteresis stability, else closest distance.
  candidates.sort((a, b) => {
    const aBias = a.edge === currentCandidateEdge ? -4 : 0;
    const bBias = b.edge === currentCandidateEdge ? -4 : 0;
    return a.distancePx + aBias - (b.distancePx + bBias);
  });
  return candidates[0] ?? null;
}

/**
 * Computes the signed outward pull component away from `snappedEdge` (positive = pulling away
 * from the companion stage; negative = pushing into the stage).
 */
export function outwardPullComponent(
  edge: MagneticSnapEdge,
  deltaX: number,
  deltaY: number,
): number {
  switch (edge) {
    case "left":
      return -deltaX;
    case "right":
      return deltaX;
    case "top":
      return -deltaY;
    case "bottom":
      return deltaY;
  }
}

/**
 * Evaluates whether an outward drag pull away from `snappedEdge` exceeds either the
 * pull-distance threshold or the flick-velocity threshold.
 */
export function evaluatePullToDetach(
  edge: MagneticSnapEdge,
  totalDeltaX: number,
  totalDeltaY: number,
  velocityX: number,
  velocityY: number,
  configOverrides?: Partial<MagneticChatConfig>,
): { detach: boolean; reason: "distance" | "velocity" | null; outwardDistancePx: number; outwardVelocityPxPerSec: number } {
  const cfg = normalizeMagneticConfig(configOverrides);
  const outwardDistancePx = outwardPullComponent(edge, totalDeltaX, totalDeltaY);
  const outwardVelocityPxPerSec = outwardPullComponent(edge, velocityX, velocityY);

  if (outwardDistancePx >= cfg.detachPullDistancePx) {
    return { detach: true, reason: "distance", outwardDistancePx, outwardVelocityPxPerSec };
  }
  if (
    outwardDistancePx >= cfg.detachVelocityMinDistancePx &&
    outwardVelocityPxPerSec >= cfg.detachVelocityPxPerSec
  ) {
    return { detach: true, reason: "velocity", outwardDistancePx, outwardVelocityPxPerSec };
  }
  return { detach: false, reason: null, outwardDistancePx, outwardVelocityPxPerSec };
}

/** Serializes state into a strict, versioned plain object safe for JSON persistence. */
export function serializeMagneticChatState(state: MagneticChatState): SerializedMagneticChatState {
  const bounds = normalizeRect(state.drawerBounds);
  const mode: MagneticChatMode =
    state.mode === "snapped" && state.snappedEdge !== null ? "snapped" : "detached";
  return {
    version: 1,
    mode,
    snappedEdge: mode === "snapped" ? state.snappedEdge : null,
    cornerAlign: VALID_CORNERS.includes(state.cornerAlign) ? state.cornerAlign : "end",
    offsetAlongEdge: isFiniteNumber(state.offsetAlongEdge) ? Math.round(state.offsetAlongEdge) : 0,
    drawerBounds: bounds,
    displayId: typeof state.displayId === "string" && state.displayId.length > 0 ? state.displayId : null,
  };
}

/**
 * Parses and validates serialized magnetic chat state from JSON string or unknown object.
 * Returns `null` on corrupted, wrong-version, or non-finite input (fail-closed).
 */
export function deserializeMagneticChatState(raw: unknown): SerializedMagneticChatState | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (rec["version"] !== 1) return null;

  const mode = rec["mode"];
  if (mode !== "snapped" && mode !== "detached") return null;

  const rawEdge = rec["snappedEdge"];
  const snappedEdge =
    rawEdge === null
      ? null
      : typeof rawEdge === "string" && (VALID_EDGES as readonly string[]).includes(rawEdge)
        ? (rawEdge as MagneticSnapEdge)
        : undefined;
  if (snappedEdge === undefined) return null;
  if (mode === "snapped" && snappedEdge === null) return null;

  const rawCorner = rec["cornerAlign"];
  const cornerAlign: MagneticCornerAlign =
    typeof rawCorner === "string" && (VALID_CORNERS as readonly string[]).includes(rawCorner)
      ? (rawCorner as MagneticCornerAlign)
      : "end";

  const offsetAlongEdge = isFiniteNumber(rec["offsetAlongEdge"])
    ? Math.round(rec["offsetAlongEdge"])
    : 0;

  const rawBounds = rec["drawerBounds"];
  if (typeof rawBounds !== "object" || rawBounds === null || Array.isArray(rawBounds)) return null;
  const b = rawBounds as Record<string, unknown>;
  if (
    !isFiniteNumber(b["x"]) ||
    !isFiniteNumber(b["y"]) ||
    !isFiniteNumber(b["width"]) ||
    !isFiniteNumber(b["height"]) ||
    b["width"] <= 0 ||
    b["height"] <= 0
  ) {
    return null;
  }

  const displayId =
    typeof rec["displayId"] === "string" && rec["displayId"].trim().length > 0
      ? rec["displayId"].trim()
      : null;

  return {
    version: 1,
    mode,
    snappedEdge: mode === "snapped" ? snappedEdge : null,
    cornerAlign,
    offsetAlongEdge,
    drawerBounds: normalizeRect({
      x: b["x"],
      y: b["y"],
      width: b["width"],
      height: b["height"],
    }),
    displayId,
  };
}

interface ActiveDragContext {
  startPointerX: number;
  startPointerY: number;
  startDrawerX: number;
  startDrawerY: number;
  lastPointerX: number;
  lastPointerY: number;
  lastTimestampMs: number;
  smoothedVx: number;
  smoothedVy: number;
}

/**
 * Stateful AIRI-style Magnetic Snap-and-Detach Chat Controller.
 * Zero DOM dependencies — `renderer/src/main.ts` feeds pointer events, stage bounds,
 * and Electron display work areas into this controller and renders the returned rect.
 */
export class MagneticChatController {
  private readonly config: MagneticChatConfig;
  private state: MagneticChatState;
  private drag: ActiveDragContext | null = null;

  constructor(options: {
    stageBounds: MagneticRect;
    drawerSize?: MagneticSize;
    workAreas?: readonly MagneticWorkArea[];
    initialEdge?: MagneticSnapEdge;
    initialCornerAlign?: MagneticCornerAlign;
    restored?: SerializedMagneticChatState | null;
    config?: Partial<MagneticChatConfig>;
  }) {
    this.config = normalizeMagneticConfig(options.config);
    const workAreas = options.workAreas ?? [];
    const defaultSize = options.drawerSize ?? { width: 340, height: 420 };

    if (options.restored) {
      if (options.restored.mode === "snapped" && options.restored.snappedEdge) {
        const placed = computeSnappedDrawerRect(
          options.stageBounds,
          options.restored.drawerBounds,
          options.restored.snappedEdge,
          options.restored.cornerAlign,
          options.restored.offsetAlongEdge,
          workAreas,
          this.config,
        );
        this.state = {
          mode: "snapped",
          snappedEdge: placed.edge,
          cornerAlign: options.restored.cornerAlign,
          offsetAlongEdge: options.restored.offsetAlongEdge,
          drawerBounds: placed.rect,
          displayId: placed.displayId,
          previewEdge: null,
          previewCornerAlign: null,
          dragging: false,
        };
      } else {
        const clamped = clampRectToWorkAreas(
          options.restored.drawerBounds,
          workAreas,
          this.config.workAreaMarginPx,
        );
        this.state = {
          mode: "detached",
          snappedEdge: null,
          cornerAlign: options.restored.cornerAlign,
          offsetAlongEdge: 0,
          drawerBounds: clamped.rect,
          displayId: clamped.displayId,
          previewEdge: null,
          previewCornerAlign: null,
          dragging: false,
        };
      }
      return;
    }

    const edge = options.initialEdge ?? "left";
    const cornerAlign = options.initialCornerAlign ?? "end";
    const placed = computeSnappedDrawerRect(
      options.stageBounds,
      defaultSize,
      edge,
      cornerAlign,
      0,
      workAreas,
      this.config,
    );
    this.state = {
      mode: "snapped",
      snappedEdge: placed.edge,
      cornerAlign,
      offsetAlongEdge: 0,
      drawerBounds: placed.rect,
      displayId: placed.displayId,
      previewEdge: null,
      previewCornerAlign: null,
      dragging: false,
    };
  }

  snapshot(): MagneticChatState {
    return {
      ...this.state,
      drawerBounds: { ...this.state.drawerBounds },
    };
  }

  serialize(): SerializedMagneticChatState {
    return serializeMagneticChatState(this.state);
  }

  beginDrag(pointerX: number, pointerY: number, timestampMs: number): MagneticChatState {
    this.drag = {
      startPointerX: pointerX,
      startPointerY: pointerY,
      startDrawerX: this.state.drawerBounds.x,
      startDrawerY: this.state.drawerBounds.y,
      lastPointerX: pointerX,
      lastPointerY: pointerY,
      lastTimestampMs: timestampMs,
      smoothedVx: 0,
      smoothedVy: 0,
    };
    this.state = {
      ...this.state,
      dragging: true,
      previewEdge: null,
      previewCornerAlign: null,
    };
    return this.snapshot();
  }

  updateDrag(
    pointerX: number,
    pointerY: number,
    timestampMs: number,
    stageBounds: MagneticRect,
    workAreas: readonly MagneticWorkArea[],
  ): DragUpdateResult {
    if (!this.drag) {
      this.beginDrag(pointerX, pointerY, timestampMs);
    }
    const drag = this.drag;
    if (!drag) {
      return { state: this.snapshot(), justDetached: false, detachReason: null };
    }
    const dtSec = Math.max(0.001, (timestampMs - drag.lastTimestampMs) / 1000);
    const instVx = (pointerX - drag.lastPointerX) / dtSec;
    const instVy = (pointerY - drag.lastPointerY) / dtSec;
    // Light EMA smoothing while staying responsive to single-frame flicks.
    drag.smoothedVx = drag.smoothedVx === 0 ? instVx : drag.smoothedVx * 0.35 + instVx * 0.65;
    drag.smoothedVy = drag.smoothedVy === 0 ? instVy : drag.smoothedVy * 0.35 + instVy * 0.65;
    drag.lastPointerX = pointerX;
    drag.lastPointerY = pointerY;
    drag.lastTimestampMs = timestampMs;

    const totalDx = pointerX - drag.startPointerX;
    const totalDy = pointerY - drag.startPointerY;

    let justDetached = false;
    let detachReason: "distance" | "velocity" | null = null;

    if (this.state.mode === "snapped" && this.state.snappedEdge) {
      const check = evaluatePullToDetach(
        this.state.snappedEdge,
        totalDx,
        totalDy,
        Math.abs(instVx) > Math.abs(drag.smoothedVx) ? instVx : drag.smoothedVx,
        Math.abs(instVy) > Math.abs(drag.smoothedVy) ? instVy : drag.smoothedVy,
        this.config,
      );

      if (!check.detach) {
        // Still magnetically locked to the edge: allow smooth sliding along the edge's secondary axis.
        const edge = this.state.snappedEdge;
        const proposedRect: MagneticRect = {
          x: drag.startDrawerX + (edge === "top" || edge === "bottom" ? totalDx : 0),
          y: drag.startDrawerY + (edge === "left" || edge === "right" ? totalDy : 0),
          width: this.state.drawerBounds.width,
          height: this.state.drawerBounds.height,
        };
        const align =
          edge === "left" || edge === "right"
            ? inferCornerAlignment(
                proposedRect.y,
                proposedRect.height,
                stageBounds.y,
                stageBounds.height,
                this.config.cornerSnapPx,
              )
            : inferCornerAlignment(
                proposedRect.x,
                proposedRect.width,
                stageBounds.x,
                stageBounds.width,
                this.config.cornerSnapPx,
              );
        const placed = computeSnappedDrawerRect(
          stageBounds,
          this.state.drawerBounds,
          edge,
          align.cornerAlign,
          align.offsetAlongEdge,
          workAreas,
          this.config,
        );
        this.state = {
          ...this.state,
          snappedEdge: placed.edge,
          cornerAlign: align.cornerAlign,
          offsetAlongEdge: align.offsetAlongEdge,
          drawerBounds: placed.rect,
          displayId: placed.displayId,
          previewEdge: null,
          previewCornerAlign: null,
          dragging: true,
        };
        return { state: this.snapshot(), justDetached: false, detachReason: null };
      }

      // Transition from snapped -> detached!
      justDetached = true;
      detachReason = check.reason;
      this.state = {
        ...this.state,
        mode: "detached",
        snappedEdge: null,
        previewEdge: null,
        previewCornerAlign: null,
      };
    }

    // Detached free-float drag with multi-monitor clamping + magnetic snap-zone preview.
    const freeRect: MagneticRect = {
      x: drag.startDrawerX + totalDx,
      y: drag.startDrawerY + totalDy,
      width: this.state.drawerBounds.width,
      height: this.state.drawerBounds.height,
    };
    const clamped = clampRectToWorkAreas(freeRect, workAreas, this.config.workAreaMarginPx);

    // Suppress immediate re-snap preview on the exact frame of detachment so pull feels clean.
    const snapPreview = justDetached
      ? null
      : detectMagneticSnapZone(clamped.rect, stageBounds, this.state.previewEdge, this.config);

    this.state = {
      ...this.state,
      mode: "detached",
      snappedEdge: null,
      drawerBounds: clamped.rect,
      displayId: clamped.displayId,
      previewEdge: snapPreview?.edge ?? null,
      previewCornerAlign: snapPreview?.cornerAlign ?? null,
      dragging: true,
    };
    return { state: this.snapshot(), justDetached, detachReason };
  }

  endDrag(stageBounds: MagneticRect, workAreas: readonly MagneticWorkArea[]): DragEndResult {
    this.drag = null;

    if (this.state.mode === "detached" && this.state.previewEdge) {
      const match = detectMagneticSnapZone(
        this.state.drawerBounds,
        stageBounds,
        this.state.previewEdge,
        this.config,
      );
      const edge = match?.edge ?? this.state.previewEdge;
      const cornerAlign = match?.cornerAlign ?? this.state.previewCornerAlign ?? "end";
      const offsetAlongEdge = match?.offsetAlongEdge ?? 0;
      const placed = computeSnappedDrawerRect(
        stageBounds,
        this.state.drawerBounds,
        edge,
        cornerAlign,
        offsetAlongEdge,
        workAreas,
        this.config,
      );
      this.state = {
        mode: "snapped",
        snappedEdge: placed.edge,
        cornerAlign,
        offsetAlongEdge,
        drawerBounds: placed.rect,
        displayId: placed.displayId,
        previewEdge: null,
        previewCornerAlign: null,
        dragging: false,
      };
      return { state: this.snapshot(), justSnapped: true };
    }

    const clamped = clampRectToWorkAreas(
      this.state.drawerBounds,
      workAreas,
      this.config.workAreaMarginPx,
    );
    this.state = {
      ...this.state,
      drawerBounds: clamped.rect,
      displayId: clamped.displayId,
      previewEdge: null,
      previewCornerAlign: null,
      dragging: false,
    };
    return { state: this.snapshot(), justSnapped: false };
  }

  /** Updates drawer placement whenever the companion stage moves/resizes or displays change. */
  onStageMoved(
    stageBounds: MagneticRect,
    workAreas: readonly MagneticWorkArea[],
  ): MagneticChatState {
    if (this.state.mode === "snapped" && this.state.snappedEdge) {
      const placed = computeSnappedDrawerRect(
        stageBounds,
        this.state.drawerBounds,
        this.state.snappedEdge,
        this.state.cornerAlign,
        this.state.offsetAlongEdge,
        workAreas,
        this.config,
      );
      this.state = {
        ...this.state,
        snappedEdge: placed.edge,
        drawerBounds: placed.rect,
        displayId: placed.displayId,
      };
    } else {
      const clamped = clampRectToWorkAreas(
        this.state.drawerBounds,
        workAreas,
        this.config.workAreaMarginPx,
      );
      this.state = {
        ...this.state,
        drawerBounds: clamped.rect,
        displayId: clamped.displayId,
      };
    }
    return this.snapshot();
  }

  /** Programmatically snaps the chat drawer to a specific stage edge & alignment. */
  snapTo(
    edge: MagneticSnapEdge,
    stageBounds: MagneticRect,
    workAreas: readonly MagneticWorkArea[],
    cornerAlign: MagneticCornerAlign = this.state.cornerAlign,
    offsetAlongEdge = 0,
  ): MagneticChatState {
    const placed = computeSnappedDrawerRect(
      stageBounds,
      this.state.drawerBounds,
      edge,
      cornerAlign,
      offsetAlongEdge,
      workAreas,
      this.config,
    );
    this.drag = null;
    this.state = {
      mode: "snapped",
      snappedEdge: placed.edge,
      cornerAlign,
      offsetAlongEdge,
      drawerBounds: placed.rect,
      displayId: placed.displayId,
      previewEdge: null,
      previewCornerAlign: null,
      dragging: false,
    };
    return this.snapshot();
  }

  /** Programmatically detaches the chat drawer into free-floating mode with optional offset. */
  detach(
    workAreas: readonly MagneticWorkArea[],
    offset?: { dx?: number; dy?: number },
  ): MagneticChatState {
    const dx = isFiniteNumber(offset?.dx) ? offset.dx : 0;
    const dy = isFiniteNumber(offset?.dy) ? offset.dy : 0;
    const clamped = clampRectToWorkAreas(
      {
        ...this.state.drawerBounds,
        x: this.state.drawerBounds.x + dx,
        y: this.state.drawerBounds.y + dy,
      },
      workAreas,
      this.config.workAreaMarginPx,
    );
    this.drag = null;
    this.state = {
      ...this.state,
      mode: "detached",
      snappedEdge: null,
      drawerBounds: clamped.rect,
      displayId: clamped.displayId,
      previewEdge: null,
      previewCornerAlign: null,
      dragging: false,
    };
    return this.snapshot();
  }

  /** Resizes the drawer while maintaining snap alignment or work-area clamping. */
  resize(
    size: MagneticSize,
    stageBounds: MagneticRect,
    workAreas: readonly MagneticWorkArea[],
  ): MagneticChatState {
    const width = Math.max(MIN_DRAWER_WIDTH, Math.round(size.width));
    const height = Math.max(MIN_DRAWER_HEIGHT, Math.round(size.height));
    if (this.state.mode === "snapped" && this.state.snappedEdge) {
      const placed = computeSnappedDrawerRect(
        stageBounds,
        { width, height },
        this.state.snappedEdge,
        this.state.cornerAlign,
        this.state.offsetAlongEdge,
        workAreas,
        this.config,
      );
      this.state = {
        ...this.state,
        snappedEdge: placed.edge,
        drawerBounds: placed.rect,
        displayId: placed.displayId,
      };
    } else {
      const clamped = clampRectToWorkAreas(
        { ...this.state.drawerBounds, width, height },
        workAreas,
        this.config.workAreaMarginPx,
      );
      this.state = {
        ...this.state,
        drawerBounds: clamped.rect,
        displayId: clamped.displayId,
      };
    }
    return this.snapshot();
  }
}
