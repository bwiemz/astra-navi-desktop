import type { Box } from "./ipc.ts";

/** Her stage page keeps this one size; the window shows a moving crop of it (Linux). */
export const STAGE_PAGE = { width: 760, height: 1210 } as const;
/** Where her body is drawn on the page, in page pixels. */
export const STAGE_BODY = { x: 480, y: 390, width: 280, height: 430 } as const;

export type StageDrawnSide = "top" | "bottom";
export type StageMode = "crop" | "fill";

export interface StageCropState {
  mode: StageMode;
  width: number;
  height: number;
  drawn: StageDrawnSide;
}

const MAX_WINDOW = { width: STAGE_PAGE.width, height: 820 } as const;

function clampSize(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

/** The part of the page a window of this size shows, her body at the drawn corner. */
export function cropFor(size: { width: number; height: number }, drawn: StageDrawnSide): Box {
  const width = clampSize(size.width, STAGE_BODY.width, MAX_WINDOW.width);
  const height = clampSize(size.height, STAGE_BODY.height, MAX_WINDOW.height);
  return {
    x: STAGE_PAGE.width - width,
    y: drawn === "top" ? STAGE_BODY.y : STAGE_BODY.y + STAGE_BODY.height - height,
    width,
    height,
  };
}

/** The page view's bounds inside the window, so that `crop` is what shows. */
export function viewBoundsFor(crop: Box): Box {
  return { x: 0 - crop.x, y: 0 - crop.y, width: STAGE_PAGE.width, height: STAGE_PAGE.height };
}

export function stageModeFor(platform: string, solidDocked: boolean): StageMode {
  return platform === "linux" && !solidDocked ? "crop" : "fill";
}

/** The side her body is drawn on: "top" only for exactly "top". */
export function drawnSideOf(raw: unknown): StageDrawnSide {
  return raw === "top" ? "top" : "bottom";
}
