/**
 * Work presence geometry: where her window goes for each kind of work.
 *
 * Pure math (no Node, Electron or DOM): given a work target, the stage size, her reach geometry
 * and the displays, return the stage rectangle, the screen side the target is on, the hand
 * target in canvas px (relative to the returned stage rectangle), the model shift and where she
 * looks. Deterministic: the same input gives the same output. Anything it cannot place safely
 * (no room, a click point it cannot keep clear of, non-finite numbers) is `null`.
 */

import type { PerchDisplay, PerchRect } from "./windowPerching.ts";
import {
  POINTER_CLEARANCE_PX,
  type PresenceRect,
  type StageReachGeometry,
  type WorkTarget,
} from "./workPresence.ts";

interface Point {
  x: number;
  y: number;
}

interface Size {
  width: number;
  height: number;
}

type Side = "left" | "right";

export interface WorkPlacementInput {
  target: WorkTarget;
  stageSize: Size;
  reach: StageReachGeometry;
  displays: readonly PerchDisplay[];
  /** The size her window grows to when her balloon opens; without it the balloon opens above. */
  grownSize?: Size;
}

export interface WorkPlacement {
  stageRect: PerchRect;
  /** Screen side of her window the target is on. */
  side: Side;
  /** In canvas px relative to `stageRect`. */
  handTarget: Point | null;
  modelShiftPx: number;
  lookDir: { dx: number; dy: number };
  /** RB45: her balloon opens below her at this spot (see `balloonGoesBelow`). */
  balloonBelow: boolean;
}

/** A placement before the balloon side is decided on the work area it was placed in. */
type Placed = Omit<WorkPlacement, "balloonBelow">;

/** The hand sits this far outward and up from the shoulder when she presses. */
const PRESS_OUT_FRACTION = 0.75;
const PRESS_UP_FRACTION = 0.1;
const PRESS_RAISE_MAX_PX = 6;
/** The pointing hand stops this far inside the canvas edge. */
const POINTER_EDGE_INSET_PX = 4;
/** Standing beside a window she may overlap its nearer edge by this share of her width. */
const MAX_EDGE_OVERLAP = 0.4;
/** Share of the window height, from its top, where she stands. */
const UPPER_THIRD = 1 / 3;

function finite(...values: number[]): boolean {
  return values.every((value) => Number.isFinite(value));
}

function rectFinite(rect: PresenceRect): boolean {
  return finite(rect.x, rect.y, rect.width, rect.height);
}

function pointFinite(point: Point): boolean {
  return finite(point.x, point.y);
}

function rectCentre(rect: PresenceRect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clampRectInto(rect: PerchRect, area: PerchRect): PerchRect {
  return {
    x: clamp(rect.x, area.x, area.x + area.width - rect.width),
    y: clamp(rect.y, area.y, area.y + area.height - rect.height),
    width: rect.width,
    height: rect.height,
  };
}

function intersects(a: PresenceRect, b: PresenceRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function distanceToRect(point: Point, rect: PerchRect): number {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

function nearestDisplay(point: Point, displays: readonly PerchDisplay[]): PerchDisplay | null {
  let best: PerchDisplay | null = null;
  let bestDistance = Infinity;
  for (const display of displays) {
    const distance = distanceToRect(point, display.workArea);
    if (distance < bestDistance) {
      best = display;
      bestDistance = distance;
    }
  }
  return best;
}

function inputIsFinite(input: WorkPlacementInput): boolean {
  const { target, stageSize, reach, displays } = input;
  if (!rectFinite(target.windowRect)) return false;
  if (target.elementRect !== undefined && !rectFinite(target.elementRect)) return false;
  if (target.clickPoint !== undefined && !pointFinite(target.clickPoint)) return false;
  if (!finite(stageSize.width, stageSize.height) || stageSize.width <= 0 || stageSize.height <= 0) {
    return false;
  }
  const { canvas, leftShoulder, rightShoulder } = reach;
  if (!finite(canvas.width, canvas.height) || canvas.width <= 0 || canvas.height <= 0) {
    return false;
  }
  if (!pointFinite(leftShoulder) || !pointFinite(rightShoulder)) return false;
  return displays.every((display) => rectFinite(display.workArea));
}

interface StageScale {
  sx: number;
  sy: number;
  shoulders: Record<Side, Point>;
  /** Reach radius in stage px (the smaller axis scale, so it never over-reaches). */
  radius: number;
}

/** Canvas px to stage px (screen DIP): the canvas origin is the stage window's origin. */
function stageScale(reach: StageReachGeometry, stageSize: Size): StageScale {
  const sx = stageSize.width / reach.canvas.width;
  const sy = stageSize.height / reach.canvas.height;
  const scale = (p: Point): Point => ({ x: p.x * sx, y: p.y * sy });
  return {
    sx,
    sy,
    shoulders: { left: scale(reach.leftShoulder), right: scale(reach.rightShoulder) },
    radius: reach.radiusPx * Math.min(sx, sy),
  };
}

function intersectionArea(a: PresenceRect, b: PresenceRect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function lookDirection(stageRect: PerchRect, at: Point): { dx: number; dy: number } {
  const centre = rectCentre(stageRect);
  const dx = at.x - centre.x;
  const dy = at.y - centre.y;
  const length = Math.hypot(dx, dy);
  if (!(length > 0)) return { dx: 0, dy: 0 };
  return { dx: clamp(dx / length, -1, 1), dy: clamp(dy / length, -1, 1) };
}

function finish(
  stageRect: PerchRect,
  side: Side,
  handTarget: Point | null,
  modelShiftPx: number,
  lookAt: Point,
): Placed {
  return { stageRect, side, handTarget, modelShiftPx, lookDir: lookDirection(stageRect, lookAt) };
}

function placePress(
  target: WorkTarget & { elementRect: PresenceRect },
  stageSize: Size,
  reach: StageReachGeometry,
  area: PerchRect,
): Placed | null {
  if (!Number.isFinite(reach.radiusPx) || reach.radiusPx <= 0) return null;
  const { elementRect, windowRect } = target;
  const centre = rectCentre(elementRect);
  const hand = {
    x: centre.x,
    y: centre.y - Math.min(PRESS_RAISE_MAX_PX, elementRect.height / 4),
  };
  const { sx, sy, shoulders, radius } = stageScale(reach, stageSize);
  const candidates: { side: Side; rect: PerchRect; local: Point; covered: number; room: number }[] =
    [];
  for (const side of ["right", "left"] as const) {
    const shoulder = shoulders[side];
    const outward = side === "right" ? 1 : -1;
    const wanted: PerchRect = {
      x: hand.x - shoulder.x - outward * PRESS_OUT_FRACTION * radius,
      y: hand.y - shoulder.y + PRESS_UP_FRACTION * radius,
      width: stageSize.width,
      height: stageSize.height,
    };
    const rect = clampRectInto(wanted, area);
    const local = { x: hand.x - rect.x, y: hand.y - rect.y };
    if (Math.hypot(local.x - shoulder.x, local.y - shoulder.y) > radius) continue;
    candidates.push({
      side,
      rect,
      local,
      covered: intersectionArea(rect, windowRect),
      room: side === "right" ? centre.x - area.x : area.x + area.width - centre.x,
    });
  }
  const best = candidates.reduce<(typeof candidates)[number] | null>((chosen, next) => {
    if (chosen === null) return next;
    if (Math.abs(chosen.covered - next.covered) > 1) {
      return next.covered < chosen.covered ? next : chosen;
    }
    return next.room > chosen.room ? next : chosen;
  }, null);
  if (best === null) return null;
  return finish(best.rect, best.side, { x: best.local.x / sx, y: best.local.y / sy }, 0, centre);
}

function placePointer(
  clickPoint: Point,
  stageSize: Size,
  reach: StageReachGeometry,
  area: PerchRect,
): Placed | null {
  const { sy, shoulders } = stageScale(reach, stageSize);
  const shiftMax = Number.isFinite(reach.shiftMaxPx) ? Math.abs(reach.shiftMaxPx) : 0;
  const roomRight = clickPoint.x - area.x;
  const roomLeft = area.x + area.width - clickPoint.x;
  const order: Side[] = roomRight >= roomLeft ? ["right", "left"] : ["left", "right"];
  for (const side of order) {
    const shoulder = shoulders[side];
    const wanted: PerchRect = {
      // Whole pixels, rounded away from the click point: the perch engine rounds the window's
      // position, and that must never move her toward it.
      x:
        side === "right"
          ? Math.floor(clickPoint.x - POINTER_CLEARANCE_PX - stageSize.width)
          : Math.ceil(clickPoint.x + POINTER_CLEARANCE_PX),
      y: Math.round(clickPoint.y - shoulder.y),
      width: stageSize.width,
      height: stageSize.height,
    };
    const rect = clampRectInto(wanted, area);
    const clear =
      side === "right"
        ? clickPoint.x - (rect.x + rect.width) >= POINTER_CLEARANCE_PX
        : rect.x - clickPoint.x >= POINTER_CLEARANCE_PX;
    if (!clear) continue;
    const edgeX =
      side === "right" ? reach.canvas.width - POINTER_EDGE_INSET_PX : POINTER_EDGE_INSET_PX;
    return finish(
      rect,
      side,
      // The click point's own height in her window: the clamp may have moved her off the shoulder.
      {
        x: edgeX,
        y: clamp(
          (clickPoint.y - rect.y) / sy,
          POINTER_EDGE_INSET_PX,
          reach.canvas.height - POINTER_EDGE_INSET_PX,
        ),
      },
      side === "right" ? shiftMax : -shiftMax,
      clickPoint,
    );
  }
  return null;
}

/** Stand beside the window, at its upper third; `strict` forbids any overlap (look). */
function placeBesideWindow(
  windowRect: PresenceRect,
  stageSize: Size,
  area: PerchRect,
  strict: boolean,
): Placed | null {
  const centreY = windowRect.y + windowRect.height * UPPER_THIRD;
  const y = centreY - stageSize.height / 2;
  const maxOverlap = stageSize.width * MAX_EDGE_OVERLAP;
  const windowCentre = rectCentre(windowRect);
  const options = (["right", "left"] as const).map((side) => {
    // side "right": the window is on her right, so she stands to its left.
    const x = side === "right" ? windowRect.x - stageSize.width : windowRect.x + windowRect.width;
    const rect = clampRectInto({ x, y, width: stageSize.width, height: stageSize.height }, area);
    const blocked = intersects(rect, windowRect);
    const overlap = blocked
      ? Math.min(rect.x + rect.width, windowRect.x + windowRect.width) -
        Math.max(rect.x, windowRect.x)
      : 0;
    const room =
      side === "right"
        ? windowRect.x - area.x
        : area.x + area.width - windowRect.x - windowRect.width;
    return { side, rect, blocked, overlap, room };
  });
  const usable = options.filter((o) => (strict ? !o.blocked : o.overlap <= maxOverlap));
  let chosen: (typeof options)[number] | undefined;
  if (usable.length > 0) {
    chosen = usable.reduce((a, b) => {
      if (a.overlap !== b.overlap) return b.overlap < a.overlap ? b : a;
      return b.room > a.room ? b : a;
    });
  } else if (!strict) {
    // No room beside it at all (a maximised window): hug the nearer edge of the work area.
    const nearerSide: Side = windowCentre.x >= area.x + area.width / 2 ? "left" : "right";
    chosen = options.find((o) => o.side === nearerSide) ?? options[0];
  }
  if (chosen === undefined) return null;
  return finish(chosen.rect, chosen.side, null, 0, windowCentre);
}

/**
 * RB45: whether her balloon opens below her at `stageRect`, where her window grows to
 * `grownSize`. Grown about its bottom (balloon above), the top clamp of `area` pushes her body
 * down; grown about its top (balloon below), the bottom clamp pushes it up. Below wins only when
 * it moves her body strictly less; a tie goes above.
 */
export function balloonGoesBelow(stageRect: PerchRect, grownSize: Size, area: PerchRect): boolean {
  const h = Math.min(grownSize.height, area.height);
  if (h <= stageRect.height) return false;
  const aboveMove = Math.max(0, area.y - (stageRect.y + stageRect.height - h));
  const belowMove = Math.max(0, stageRect.y + h - (area.y + area.height));
  return belowMove < aboveMove;
}

/**
 * Where her window goes for a work target. `stageRect` is in screen DIP; `handTarget` is in canvas
 * px relative to the stage origin; `modelShiftPx` is in canvas px, +reach.shiftMaxPx (toward screen
 * right) when she reaches with her right shoulder and -reach.shiftMaxPx otherwise. `null` when she cannot be placed safely (the stage
 * does not fit the display, a click point cannot be kept clear, a press cannot be reached from
 * either shoulder, a look cannot avoid the window, or any input number is not finite).
 * `balloonBelow` is decided on the same work area, and is false without `grownSize`.
 */
export function placeForTarget(input: WorkPlacementInput): WorkPlacement | null {
  if (!inputIsFinite(input)) return null;
  const { target, stageSize, reach, displays, grownSize } = input;
  const point =
    target.elementRect !== undefined
      ? rectCentre(target.elementRect)
      : (target.clickPoint ?? rectCentre(target.windowRect));
  const display = nearestDisplay(point, displays);
  if (display === null) return null;
  const area = display.workArea;
  if (stageSize.width > area.width || stageSize.height > area.height) return null;

  let placed: Placed | null;
  if (target.kind === "press" && target.elementRect !== undefined) {
    placed = placePress({ ...target, elementRect: target.elementRect }, stageSize, reach, area);
  } else if (target.kind === "pointer" && target.clickPoint !== undefined) {
    placed = placePointer(target.clickPoint, stageSize, reach, area);
  } else {
    placed = placeBesideWindow(target.windowRect, stageSize, area, target.kind === "look");
  }
  if (placed === null) return null;
  const balloonBelow =
    grownSize !== undefined && balloonGoesBelow(placed.stageRect, grownSize, area);
  return { ...placed, balloonBelow };
}
