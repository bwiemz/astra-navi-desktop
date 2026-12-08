/**
 * Pure Multi-Monitor Mixed-DPI Magnetic Chat Edge-Snapping & Docking Math (`EM-4B`).
 *
 * Shared cleanly between Electron main (`src/main/magneticChatWindow.ts`) and Chromium
 * renderer (`src/renderer/src/magneticChat.ts`) with ZERO DOM or `node:*` imports.
 */

export interface MagneticSnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MagneticDisplayWorkArea {
  id: string;
  /** Logical DIP workArea X (may be negative for monitors left/above primary). */
  x: number;
  /** Logical DIP workArea Y (may be negative for monitors above primary). */
  y: number;
  /** Logical DIP workArea width (excludes OS taskbar/dock). */
  width: number;
  /** Logical DIP workArea height (excludes OS taskbar/dock). */
  height: number;
  /** Display DPI scale factor (e.g. `1`, `1.25`, `1.5`, `1.75`, `2`). */
  scaleFactor?: number;
  primary?: boolean;
}

export type MagneticStageEdge = "left" | "right" | "top" | "bottom";
export type MagneticDisplayEdge =
  | "display-left"
  | "display-right"
  | "display-top"
  | "display-bottom";
export type MagneticCorner = "start" | "center" | "end";

export interface ComputeMagneticSnapBoundsInput {
  /** Current or proposed bounds of the chat surface (DIP coordinates). */
  chatBounds: MagneticSnapRect;
  /** Companion stage bounds (DIP coordinates); optional when docking purely to display edges. */
  stageBounds?: MagneticSnapRect | null;
  /** Available monitor workAreas (respecting OS taskbars/docks & mixed DPI scaleFactors). */
  displays: readonly MagneticDisplayWorkArea[];
  /** Explicit stage edge request (when docked to stage). */
  preferredStageEdge?: MagneticStageEdge | null;
  /** Corner alignment along the snapped stage edge (default `"end"`). */
  cornerAlign?: MagneticCorner;
  /** Secondary-axis offset when centered along an edge. */
  offsetAlongEdge?: number;
  /** Magnetic snap capture distance to stage edges in DIP px (default `28`). */
  stageSnapThresholdPx?: number;
  /** Magnetic snap capture distance to display workArea edges in DIP px (default `24`). */
  displayEdgeSnapThresholdPx?: number;
  /** Visual gap between stage and docked chat in DIP px (default `12`). */
  stageGapPx?: number;
  /** Safe margin inside each monitor workArea in DIP px (default `8`). */
  workAreaMarginPx?: number;
  /** Automatically flip to opposite stage edge if blocked by monitor border (default `true`). */
  autoFlipStageEdge?: boolean;
}

export interface ComputedMagneticSnapBounds {
  bounds: MagneticSnapRect;
  displayId: string | null;
  scaleFactor: number;
  snapped: boolean;
  dockKind: "stage-edge" | "display-edge" | "free";
  snappedEdge: MagneticStageEdge | MagneticDisplayEdge | null;
  cornerAlign: MagneticCorner;
  flipped: boolean;
  clamped: boolean;
  recoveredFromOffscreen: boolean;
}

const MIN_CHAT_W = 240;
const MIN_CHAT_H = 180;

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v: number, min: number, max: number): number {
  if (min > max) return min;
  return Math.max(min, Math.min(max, v));
}

function normalizeScaleFactor(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 1;
  return clamp(raw, 0.5, 4);
}

/**
 * Aligns a DIP coordinate to the nearest integer physical pixel boundary on a display
 * with `scaleFactor` (avoiding sub-pixel hairline seams across mixed-DPI monitors)
 * while preserving integer DIP bounds for Electron `BrowserWindow.setBounds`.
 */
function alignDipForScale(value: number, scaleFactor: number): number {
  if (!Number.isFinite(value)) return 0;
  const physical = Math.round(value * scaleFactor);
  return Math.round(physical / scaleFactor);
}

function intersectArea(a: MagneticSnapRect, b: MagneticSnapRect): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

function overlap1d(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function centerDistToDisplay(rect: MagneticSnapRect, area: MagneticDisplayWorkArea): number {
  const cx = rect.x + rect.width * 0.5;
  const cy = rect.y + rect.height * 0.5;
  const nx = clamp(cx, area.x, area.x + area.width);
  const ny = clamp(cy, area.y, area.y + area.height);
  return Math.hypot(cx - nx, cy - ny);
}

function oppositeEdge(edge: MagneticStageEdge): MagneticStageEdge {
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

function selectTargetDisplay(
  rect: MagneticSnapRect,
  displays: readonly MagneticDisplayWorkArea[],
): { display: MagneticDisplayWorkArea | null; recoveredFromOffscreen: boolean } {
  const valid = displays.filter(
    (d) =>
      isFiniteNum(d.x) &&
      isFiniteNum(d.y) &&
      isFiniteNum(d.width) &&
      isFiniteNum(d.height) &&
      d.width > 0 &&
      d.height > 0,
  );
  if (valid.length === 0) {
    return { display: null, recoveredFromOffscreen: false };
  }

  let best: MagneticDisplayWorkArea | null = null;
  let bestOverlap = 0;
  for (const d of valid) {
    const ov = intersectArea(rect, d);
    if (ov > bestOverlap) {
      bestOverlap = ov;
      best = d;
    }
  }
  if (best) {
    return { display: best, recoveredFromOffscreen: false };
  }

  let nearest: MagneticDisplayWorkArea | null = null;
  let nearestDist = Infinity;
  for (const d of valid) {
    const dist = centerDistToDisplay(rect, d);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = d;
    }
  }
  const chosen =
    nearest && nearestDist <= 260
      ? nearest
      : (valid.find((d) => d.primary) ?? nearest ?? valid[0] ?? null);
  return { display: chosen, recoveredFromOffscreen: true };
}

function clampToDisplay(
  rect: MagneticSnapRect,
  display: MagneticDisplayWorkArea | null,
  marginPx: number,
): { rect: MagneticSnapRect; clamped: boolean; scaleFactor: number } {
  if (!display) {
    return { rect: { ...rect }, clamped: false, scaleFactor: 1 };
  }
  const scaleFactor = normalizeScaleFactor(display.scaleFactor);
  const safeMargin = Math.max(
    0,
    Math.min(marginPx, Math.floor(Math.min(display.width, display.height) / 4)),
  );
  const maxW = Math.max(1, Math.floor(display.width - safeMargin * 2));
  const maxH = Math.max(1, Math.floor(display.height - safeMargin * 2));
  const width = Math.min(Math.max(1, Math.round(rect.width)), maxW);
  const height = Math.min(Math.max(1, Math.round(rect.height)), maxH);
  const minX = display.x + safeMargin;
  const maxX = display.x + display.width - safeMargin - width;
  const minY = display.y + safeMargin;
  const maxY = display.y + display.height - safeMargin - height;

  const alignedX = alignDipForScale(clamp(rect.x, minX, maxX), scaleFactor);
  const alignedY = alignDipForScale(clamp(rect.y, minY, maxY), scaleFactor);
  const x = clamp(alignedX, minX, maxX);
  const y = clamp(alignedY, minY, maxY);

  const clamped = x !== rect.x || y !== rect.y || width !== rect.width || height !== rect.height;
  return {
    rect: { x, y, width, height },
    clamped,
    scaleFactor,
  };
}

function rawStageEdgeRect(
  stage: MagneticSnapRect,
  width: number,
  height: number,
  edge: MagneticStageEdge,
  cornerAlign: MagneticCorner,
  offsetAlongEdge: number,
  gapPx: number,
): MagneticSnapRect {
  if (edge === "left" || edge === "right") {
    const x = edge === "left" ? stage.x - gapPx - width : stage.x + stage.width + gapPx;
    const y =
      cornerAlign === "start"
        ? stage.y
        : cornerAlign === "end"
          ? stage.y + stage.height - height
          : stage.y + Math.round((stage.height - height) / 2) + offsetAlongEdge;
    return { x: Math.round(x), y: Math.round(y), width, height };
  }
  const y = edge === "top" ? stage.y - gapPx - height : stage.y + stage.height + gapPx;
  const x =
    cornerAlign === "start"
      ? stage.x
      : cornerAlign === "end"
        ? stage.x + stage.width - width
        : stage.x + Math.round((stage.width - width) / 2) + offsetAlongEdge;
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/**
 * Multi-monitor, mixed-DPI edge-snapping & docking solver (`EM-4B`).
 * Respects `workArea` bounds on every monitor (never clipping behind taskbars or stranding
 * offscreen on disconnected displays) and handles both stage-edge docking and display-edge snapping.
 */
export function computeMagneticSnapBounds(
  input: ComputeMagneticSnapBoundsInput,
): ComputedMagneticSnapBounds {
  const gapPx = Math.max(0, isFiniteNum(input.stageGapPx) ? input.stageGapPx : 12);
  const marginPx = Math.max(0, isFiniteNum(input.workAreaMarginPx) ? input.workAreaMarginPx : 8);
  const stageSnapPx = Math.max(
    4,
    isFiniteNum(input.stageSnapThresholdPx) ? input.stageSnapThresholdPx : 28,
  );
  const displaySnapPx = Math.max(
    4,
    isFiniteNum(input.displayEdgeSnapThresholdPx) ? input.displayEdgeSnapThresholdPx : 24,
  );
  const autoFlip = input.autoFlipStageEdge ?? true;
  const cornerAlign: MagneticCorner = input.cornerAlign ?? "end";
  const offsetAlongEdge = isFiniteNum(input.offsetAlongEdge) ? Math.round(input.offsetAlongEdge) : 0;

  const baseRect: MagneticSnapRect = {
    x: isFiniteNum(input.chatBounds.x) ? Math.round(input.chatBounds.x) : 0,
    y: isFiniteNum(input.chatBounds.y) ? Math.round(input.chatBounds.y) : 0,
    width: Math.max(
      MIN_CHAT_W,
      isFiniteNum(input.chatBounds.width) ? Math.round(input.chatBounds.width) : 360,
    ),
    height: Math.max(
      MIN_CHAT_H,
      isFiniteNum(input.chatBounds.height) ? Math.round(input.chatBounds.height) : 440,
    ),
  };

  // 1. Explicit stage-edge docking request (with auto-flip if monitor border blocks requested side).
  if (input.stageBounds && input.preferredStageEdge) {
    const stage = input.stageBounds;
    const edge = input.preferredStageEdge;
    const primaryRaw = rawStageEdgeRect(
      stage,
      baseRect.width,
      baseRect.height,
      edge,
      cornerAlign,
      offsetAlongEdge,
      gapPx,
    );
    const { display: primaryDisplay, recoveredFromOffscreen } = selectTargetDisplay(
      primaryRaw,
      input.displays,
    );
    const primaryClamped = clampToDisplay(primaryRaw, primaryDisplay, marginPx);

    if (autoFlip && input.displays.length > 0) {
      const primaryOverlap = intersectArea(primaryClamped.rect, stage);
      if (primaryOverlap > 0) {
        const opp = oppositeEdge(edge);
        const oppRaw = rawStageEdgeRect(
          stage,
          baseRect.width,
          baseRect.height,
          opp,
          cornerAlign,
          offsetAlongEdge,
          gapPx,
        );
        const oppPick = selectTargetDisplay(oppRaw, input.displays);
        const oppClamped = clampToDisplay(oppRaw, oppPick.display, marginPx);
        if (intersectArea(oppClamped.rect, stage) < primaryOverlap) {
          return {
            bounds: oppClamped.rect,
            displayId: oppPick.display?.id ?? null,
            scaleFactor: oppClamped.scaleFactor,
            snapped: true,
            dockKind: "stage-edge",
            snappedEdge: opp,
            cornerAlign,
            flipped: true,
            clamped: oppClamped.clamped,
            recoveredFromOffscreen: oppPick.recoveredFromOffscreen,
          };
        }
      }
    }

    return {
      bounds: primaryClamped.rect,
      displayId: primaryDisplay?.id ?? null,
      scaleFactor: primaryClamped.scaleFactor,
      snapped: true,
      dockKind: "stage-edge",
      snappedEdge: edge,
      cornerAlign,
      flipped: false,
      clamped: primaryClamped.clamped,
      recoveredFromOffscreen,
    };
  }

  // 2. Proximity magnetic snap to stage edges if stageBounds supplied.
  if (input.stageBounds) {
    const stage = input.stageBounds;
    const vOverlap = overlap1d(
      baseRect.y,
      baseRect.y + baseRect.height,
      stage.y,
      stage.y + stage.height,
    );
    const hOverlap = overlap1d(
      baseRect.x,
      baseRect.x + baseRect.width,
      stage.x,
      stage.x + stage.width,
    );

    const candidates: Array<{ edge: MagneticStageEdge; dist: number }> = [];
    if (vOverlap >= 36) {
      const dLeft = Math.abs(baseRect.x + baseRect.width - (stage.x - gapPx));
      if (dLeft <= stageSnapPx) candidates.push({ edge: "left", dist: dLeft });
      const dRight = Math.abs(baseRect.x - (stage.x + stage.width + gapPx));
      if (dRight <= stageSnapPx) candidates.push({ edge: "right", dist: dRight });
    }
    if (hOverlap >= 36) {
      const dTop = Math.abs(baseRect.y + baseRect.height - (stage.y - gapPx));
      if (dTop <= stageSnapPx) candidates.push({ edge: "top", dist: dTop });
      const dBottom = Math.abs(baseRect.y - (stage.y + stage.height + gapPx));
      if (dBottom <= stageSnapPx) candidates.push({ edge: "bottom", dist: dBottom });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    const hit = candidates[0];
    if (hit) {
      const raw = rawStageEdgeRect(
        stage,
        baseRect.width,
        baseRect.height,
        hit.edge,
        cornerAlign,
        offsetAlongEdge,
        gapPx,
      );
      const picked = selectTargetDisplay(raw, input.displays);
      const clampedRes = clampToDisplay(raw, picked.display, marginPx);
      return {
        bounds: clampedRes.rect,
        displayId: picked.display?.id ?? null,
        scaleFactor: clampedRes.scaleFactor,
        snapped: true,
        dockKind: "stage-edge",
        snappedEdge: hit.edge,
        cornerAlign,
        flipped: false,
        clamped: clampedRes.clamped,
        recoveredFromOffscreen: picked.recoveredFromOffscreen,
      };
    }
  }

  // 3. Free / detached placement: clamp to display workArea and magnetically snap to monitor edges.
  const { display, recoveredFromOffscreen } = selectTargetDisplay(baseRect, input.displays);
  const clampedRes = clampToDisplay(baseRect, display, marginPx);
  if (!display) {
    return {
      bounds: clampedRes.rect,
      displayId: null,
      scaleFactor: 1,
      snapped: false,
      dockKind: "free",
      snappedEdge: null,
      cornerAlign,
      flipped: false,
      clamped: clampedRes.clamped,
      recoveredFromOffscreen,
    };
  }

  const safeMargin = Math.max(
    0,
    Math.min(marginPx, Math.floor(Math.min(display.width, display.height) / 4)),
  );
  const minX = display.x + safeMargin;
  const maxX = display.x + display.width - safeMargin - clampedRes.rect.width;
  const minY = display.y + safeMargin;
  const maxY = display.y + display.height - safeMargin - clampedRes.rect.height;

  const dLeft = Math.abs(clampedRes.rect.x - minX);
  const dRight = Math.abs(clampedRes.rect.x - maxX);
  const dTop = Math.abs(clampedRes.rect.y - minY);
  const dBottom = Math.abs(clampedRes.rect.y - maxY);

  const edgeHits: Array<{ edge: MagneticDisplayEdge; dist: number }> = [];
  if (dLeft <= displaySnapPx) edgeHits.push({ edge: "display-left", dist: dLeft });
  if (dRight <= displaySnapPx) edgeHits.push({ edge: "display-right", dist: dRight });
  if (dTop <= displaySnapPx) edgeHits.push({ edge: "display-top", dist: dTop });
  if (dBottom <= displaySnapPx) edgeHits.push({ edge: "display-bottom", dist: dBottom });
  edgeHits.sort((a, b) => a.dist - b.dist);

  const bestEdge = edgeHits[0];
  if (bestEdge) {
    const snappedRect = { ...clampedRes.rect };
    if (bestEdge.edge === "display-left") snappedRect.x = minX;
    else if (bestEdge.edge === "display-right") snappedRect.x = maxX;
    else if (bestEdge.edge === "display-top") snappedRect.y = minY;
    else if (bestEdge.edge === "display-bottom") snappedRect.y = maxY;
    return {
      bounds: snappedRect,
      displayId: display.id,
      scaleFactor: clampedRes.scaleFactor,
      snapped: true,
      dockKind: "display-edge",
      snappedEdge: bestEdge.edge,
      cornerAlign,
      flipped: false,
      clamped: clampedRes.clamped,
      recoveredFromOffscreen,
    };
  }

  return {
    bounds: clampedRes.rect,
    displayId: display.id,
    scaleFactor: clampedRes.scaleFactor,
    snapped: false,
    dockKind: "free",
    snappedEdge: null,
    cornerAlign,
    flipped: false,
    clamped: clampedRes.clamped,
    recoveredFromOffscreen,
  };
}
