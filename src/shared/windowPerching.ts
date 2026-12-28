/**
 * Window Perching — Pure Geometry, Multi-Monitor Hopping, Clamping & Cursor-Dodge Engine.
 *
 * Pure TypeScript shared safely between Electron main (`src/main/windowPerching.ts`),
 * Chromium renderer (`src/renderer/src/stage.ts`), and unit tests with zero `node:*`
 * or DOM imports.
 *
 * Privacy invariant:
 * - Telemetry emitted to the renderer (`PerchTelemetry`, `PerchStatus`) carries strictly
 *   geometric coordinates and state enums — never window titles, app names, PIDs, or IDs.
 */

import { STAGE_FRAME } from "./spatialStage.ts";
import type { StageAnchor } from "./workPresence.ts";

export interface PerchRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PerchPoint {
  x: number;
  y: number;
}

export interface PerchDisplay {
  id: string;
  /** Usable work area in logical DIP coordinates (excludes taskbar/panels). */
  workArea: PerchRect;
  /** Optional full monitor bounds in logical DIP coordinates. */
  bounds?: PerchRect;
  /** Display DPI scale factor (1 = 100%, 1.5 = 150%, 2 = 200%). */
  scaleFactor: number;
  primary: boolean;
}

export interface PerchTargetWindow {
  /** Opaque internal window identifier (never forwarded to renderer telemetry). */
  id: string;
  /** Window outer frame rectangle in logical DIP coordinates. */
  rect: PerchRect;
  maximized?: boolean;
  fullScreen?: boolean;
  minimized?: boolean;
  /** Optional display/output name or id reported by the compositor. */
  displayId?: string | null;
  /** Optional DPI scale factor when source coordinates are physical pixels. */
  dpiScale?: number;
}

export type PerchAnchor =
  "parked" | "titlebar-top" | "titlebar-clamped" | "maximized-top" | "work-visit";

export type PerchState = "off" | "idle" | "perched" | "dodging" | "paused" | "unsupported";

export type PerchPauseReason =
  | "hands-off"
  | "screen-locked"
  | "game-mode"
  | "hidden"
  | "solid-docked"
  | "fullscreen-window"
  | "private-window"
  | "user-dragging"
  | null;

export type PerchBackend = "kwin-wayland" | "electron-bounds" | "unsupported";

/**
 * Live status shown in Settings (never contains window titles, app names, or PIDs).
 */
export interface PerchStatus {
  enabled: boolean;
  state: PerchState;
  backend: PerchBackend;
  pauseReason: PerchPauseReason;
  anchor: PerchAnchor;
  detail: string;
}

/**
 * Purely geometric perch telemetry sent from main to renderer and exposed on
 * `window.aichanDebug().info.perch`. Contains zero window titles, app names, PIDs, or IDs.
 */
export interface PerchTelemetry {
  enabled: boolean;
  state: PerchState;
  backend: PerchBackend;
  pauseReason: PerchPauseReason;
  anchor: PerchAnchor;
  /** Current applied stage window rectangle in logical screen coordinates, or null. */
  stageRect: PerchRect | null;
  /** Target stage window rectangle after clamping and cursor dodge, or null. */
  targetRect: PerchRect | null;
  /** Active work window geometry (numbers only, no title/app/id), or null when parked/paused. */
  activeWindowRect: PerchRect | null;
  displayId: string | null;
  scaleFactor: number;
  dodging: boolean;
  dodgeOffsetPx: number;
  dodgeDirection: -1 | 0 | 1;
  cursorDistancePx: number | null;
  facingYawDeg: number;
  /** Spring velocity of her window in px/s (zero when settled). Numbers only. */
  velocity: { x: number; y: number };
  hasSavedPosition: boolean;
  monitorHops: number;
  windowSwitches: number;
  carryUpdates: number;
  dodgeCount: number;
}

export const DEFAULT_PERCH_OFF_DETAIL =
  "Off (Astra stays in her saved corner; zero active-window or cursor tracking).";

export const DEFAULT_PERCH_STATUS: Readonly<PerchStatus> = {
  enabled: false,
  state: "off",
  backend: "electron-bounds",
  pauseReason: null,
  anchor: "parked",
  detail: DEFAULT_PERCH_OFF_DETAIL,
};

export const DEFAULT_PERCH_TELEMETRY: Readonly<PerchTelemetry> = {
  enabled: false,
  state: "off",
  backend: "electron-bounds",
  pauseReason: null,
  anchor: "parked",
  stageRect: null,
  targetRect: null,
  activeWindowRect: null,
  displayId: null,
  scaleFactor: 1,
  dodging: false,
  dodgeOffsetPx: 0,
  dodgeDirection: 0,
  cursorDistancePx: null,
  facingYawDeg: -14,
  velocity: { x: 0, y: 0 },
  hasSavedPosition: false,
  monitorHops: 0,
  windowSwitches: 0,
  carryUpdates: 0,
  dodgeCount: 0,
};

export interface PerchPauseInput {
  enabled: boolean;
  windowVisible: boolean;
  windowMode: "floating" | "solid-docked";
  handsOff: boolean;
  gameActive: boolean;
  screenLocked: boolean;
  userDragging?: boolean;
  activeWindowFullScreen?: boolean;
  activeWindowPrivate?: boolean;
}

/**
 * Deterministic safety-gate pause resolver. Priority order ensures privacy and
 * safety locks (`hands-off`, `screen-locked`, `game-mode`) take precedence over
 * per-window states (`fullscreen-window`, `private-window`).
 */
export function resolvePerchPauseReason(input: PerchPauseInput): PerchPauseReason {
  if (!input.enabled) return null;
  if (input.handsOff) return "hands-off";
  if (input.screenLocked) return "screen-locked";
  if (input.gameActive) return "game-mode";
  if (input.windowMode === "solid-docked") return "solid-docked";
  if (!input.windowVisible) return "hidden";
  if (input.userDragging) return "user-dragging";
  if (input.activeWindowFullScreen) return "fullscreen-window";
  if (input.activeWindowPrivate) return "private-window";
  return null;
}

export function formatPerchStatusDetail(input: {
  enabled: boolean;
  state: PerchState;
  backend: PerchBackend;
  pauseReason: PerchPauseReason;
  anchor: PerchAnchor;
}): string {
  if (!input.enabled || input.state === "off") {
    return DEFAULT_PERCH_OFF_DETAIL;
  }
  if (input.state === "unsupported" || input.backend === "unsupported") {
    return "Unavailable on this Wayland compositor (requires KDE Plasma KWin, X11, Windows, or macOS).";
  }
  if (input.pauseReason !== null) {
    switch (input.pauseReason) {
      case "hands-off":
        return "Paused while Hands-Off is active (restored to saved position).";
      case "screen-locked":
        return "Paused while the screen is locked or suspended (restored to saved position).";
      case "game-mode":
        return "Paused during Game Mode (restored to saved position).";
      case "solid-docked":
        return "Paused in Solid-Docked window mode (switch to Floating overlay to perch).";
      case "hidden":
        return "Paused while Astra's window is hidden.";
      case "user-dragging":
        return "Paused while you drag Astra's window.";
      case "fullscreen-window":
        return "Paused for fullscreen window (restored to saved position).";
      case "private-window":
        return "Paused for private or excluded window (restored to saved position).";
    }
  }
  const backendLabel = input.backend === "kwin-wayland" ? "KWin Wayland" : "desktop overlay";
  if (input.state === "dodging") {
    return `Active (${backendLabel}) — stepping out of the cursor's way along the title bar.`;
  }
  if (input.state === "perched") {
    if (input.anchor === "work-visit") {
      return `Active (${backendLabel}) — visiting the window she is working in.`;
    }
    if (input.anchor === "maximized-top") {
      return `Active (${backendLabel}) — perched inside top edge of maximized window (clear of window controls).`;
    }
    if (input.anchor === "titlebar-clamped") {
      return `Active (${backendLabel}) — perched on active window (clamped cleanly inside top edge).`;
    }
    return `Active (${backendLabel}) — perched on active window title bar.`;
  }
  return `Waiting (${backendLabel}) — focus any desktop window for Astra to perch on.`;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (max < min) return min;
  return Math.max(min, Math.min(max, v));
}

function finite(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

interface SmoothScalar {
  value: number;
  velocity: number;
}

function stepCriticallyDamped(
  state: SmoothScalar,
  target: number,
  omega: number,
  dtSec: number,
): SmoothScalar {
  const dt = clamp(dtSec, 0, 0.25);
  if (dt <= 0) return { ...state };
  const w = Math.max(1, omega);
  const diff = state.value - target;
  const temp = (state.velocity + w * diff) * dt;
  const decay = Math.exp(-w * dt);
  return {
    value: target + (diff + temp) * decay,
    velocity: (state.velocity - w * temp) * decay,
  };
}

/**
 * Converts physical-pixel window rects (such as Win32 / X11 raw pixel coordinates)
 * into logical DIP coordinates matching Electron `screen.getAllDisplays()` when
 * `sourceIsPhysicalPixels` is true and a valid `dpiScale > 0` is present.
 * KWin Wayland and macOS already report logical DIP coordinates (`sourceIsPhysicalPixels: false`).
 */
export function normalizeWindowRectToDip(
  rect: PerchRect,
  options: { sourceIsPhysicalPixels?: boolean; dpiScale?: number } = {},
): PerchRect {
  const scale =
    options.sourceIsPhysicalPixels &&
    typeof options.dpiScale === "number" &&
    Number.isFinite(options.dpiScale) &&
    options.dpiScale > 0
      ? options.dpiScale
      : 1;
  return {
    x: Math.round(finite(rect.x, 0) / scale),
    y: Math.round(finite(rect.y, 0) / scale),
    width: Math.max(1, Math.round(finite(rect.width, 1) / scale)),
    height: Math.max(1, Math.round(finite(rect.height, 1) / scale)),
  };
}

/** Finds the connected display whose work area best contains or lies closest to `rect`. */
export function resolveDisplayForRect(
  displays: readonly PerchDisplay[],
  rect: PerchRect | null,
  preferredDisplayId?: string | null,
): PerchDisplay {
  const fallback: PerchDisplay =
    displays.find((d) => d.primary) ??
    displays[0] ?? {
      id: "default",
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      primary: true,
    };

  if (preferredDisplayId) {
    const byId = displays.find((d) => d.id === preferredDisplayId);
    if (byId) return byId;
  }
  if (!rect || displays.length === 0) return fallback;

  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  // Prefer the display with largest intersection area with the window; break ties by center distance.
  let best = fallback;
  let bestOverlap = -1;
  let bestDist = Infinity;

  for (const d of displays) {
    const area = d.bounds ?? d.workArea;
    const ow = Math.max(0, Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x));
    const oh = Math.max(0, Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y));
    const overlap = ow * oh;
    const clampedX = clamp(cx, area.x, area.x + area.width);
    const clampedY = clamp(cy, area.y, area.y + area.height);
    const dist = Math.hypot(cx - clampedX, cy - clampedY);
    if (overlap > bestOverlap || (overlap === bestOverlap && dist < bestDist)) {
      bestOverlap = overlap;
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

/** True when a window is explicitly maximized or fills the monitor's usable work area. */
export function isTargetWindowMaximized(win: PerchTargetWindow, display: PerchDisplay): boolean {
  if (win.maximized === true || win.fullScreen === true) return true;
  const wa = display.workArea;
  if (wa.width <= 0 || wa.height <= 0) return false;
  const widthRatio = win.rect.width / wa.width;
  const heightRatio = win.rect.height / wa.height;
  return widthRatio >= 0.94 && heightRatio >= 0.92;
}

export interface WindowPerchEngineOptions {
  /** Logical size of Astra's visible character canvas inside the stage window (bottom-right anchored). */
  characterSize?: { width: number; height: number };
  /** Overlap (px) so Astra's feet visually rest on the window's top title-bar edge. */
  seatOverlapPx?: number;
  /** Keepout width (px) on the right side of title bars for minimize/maximize/close controls. */
  rightControlsKeepoutPx?: number;
  /** Keepout width (px) on the left side of title bars for app icon / macOS traffic lights. */
  leftControlsKeepoutPx?: number;
  /** Vertical inset (px) below the top edge when perched on a maximized window, clear of title bar/tabs. */
  maximizedTopInsetPx?: number;
  /** Preferred horizontal perch ratio along the usable title-bar span `[0..1]`. */
  preferredAnchorRatio?: number;
  /** Edge margin inside monitor workArea (px). */
  edgeMarginPx?: number;
  /** Cursor distance (px) from Astra's perch rect that triggers stepping aside. */
  cursorAvoidRadiusPx?: number;
  /** Extra hysteresis buffer (px) added before returning from a dodge (prevents jitter). */
  cursorExitHysteresisPx?: number;
  /** Minimum delay (ms) after cursor leaves the avoidance zone before gliding back. */
  dodgeReturnDelayMs?: number;
  /** Extra clearance margin (px) between cursor and Astra's dodged edge. */
  dodgeClearancePx?: number;
  /** Maximum horizontal dodge travel (px). */
  maxDodgeDistancePx?: number;
  /** Critically-damped spring frequency (rad/s) for normal window switches. */
  switchOmega?: number;
  /** Critically-damped spring frequency (rad/s) for active drag/resize carry. */
  carryOmega?: number;
  /** Critically-damped spring frequency (rad/s) for cursor dodge glides. */
  dodgeOmega?: number;
}

export interface PerchStepInput {
  displays: readonly PerchDisplay[];
  stageSize: { width: number; height: number };
  activeWindow: PerchTargetWindow | null;
  cursor: PerchPoint | null;
  /** Optional saved stage window rect to restore when parked/paused/disabled. */
  savedRect?: PerchRect | null;
  /** When true, engine glides cleanly toward savedRect (or default corner). */
  park?: boolean;
  /** Current timestamp in milliseconds (used for dodge return hysteresis). */
  nowMs: number;
  /** Elapsed time since last step in seconds. */
  dtSec: number;
  /**
   * On-demand visit: fly to this stage rect (clamped into the work area), with no cursor dodge.
   * Ignored while `park` is set. `anchor` is the edge of her window her body is drawn at (RB45):
   * "top" keeps the visit rect's top-right, "bottom" (the default) its bottom-right.
   */
  visit?: { stageRect: PerchRect; anchor?: StageAnchor } | null;
}

export interface PerchStepResult {
  /** Smoothed stage window bounds to apply on the desktop. */
  rect: PerchRect;
  /** Instantaneous unsmoothed target stage window bounds. */
  targetRect: PerchRect;
  /** Character sub-rect (bottom-right 280x430 footprint inside stage window). */
  characterRect: PerchRect;
  anchor: PerchAnchor;
  displayId: string;
  scaleFactor: number;
  dodging: boolean;
  dodgeOffsetPx: number;
  dodgeDirection: -1 | 0 | 1;
  cursorDistancePx: number | null;
  /** True when the cursor is near the title bar or overlapping the stage during a dodge. */
  cursorNearControls: boolean;
  facingYawDeg: number;
  /** Spring velocity in px/s after this step (zero when settled). */
  velocity: { x: number; y: number };
  /** True when spring motion has settled within sub-pixel threshold of targetRect. */
  settled: boolean;
  /** True when this step moved to a different monitor than the previous step. */
  monitorHopped: boolean;
  /** True when this step switched to a different active window ID. */
  windowSwitched: boolean;
  /** True when the same active window moved or resized on this step. */
  carried: boolean;
  /** True on the rising edge of entering a cursor dodge. */
  dodgeStarted: boolean;
}

function pointToRectDistance(pt: PerchPoint, rect: PerchRect): number {
  const nx = clamp(pt.x, rect.x, rect.x + rect.width);
  const ny = clamp(pt.y, rect.y, rect.y + rect.height);
  return Math.hypot(pt.x - nx, pt.y - ny);
}

/**
 * Pure deterministic window-perching geometry & spring controller.
 *
 * Handles:
 * - Sitting on the active window's title bar while avoiding close/min/max controls
 * - Clamping smoothly when maximized or near the top screen edge (zero off-screen clipping)
 * - Smoothly carrying Astra during window drags/resizes and hopping across multi-monitor work areas
 * - Stepping out of the cursor's way along the title bar with hysteresis and returning smoothly
 */
export class WindowPerchEngine {
  private readonly charWidth: number;
  private readonly charHeight: number;
  private readonly seatOverlapPx: number;
  private readonly rightControlsKeepoutPx: number;
  private readonly leftControlsKeepoutPx: number;
  private readonly maximizedTopInsetPx: number;
  private readonly preferredAnchorRatio: number;
  private readonly edgeMarginPx: number;
  private readonly cursorAvoidRadiusPx: number;
  private readonly cursorExitHysteresisPx: number;
  private readonly dodgeReturnDelayMs: number;
  private readonly dodgeClearancePx: number;
  private readonly maxDodgeDistancePx: number;
  private readonly switchOmega: number;
  private readonly carryOmega: number;
  private readonly dodgeOmega: number;

  private initialized = false;
  private xState: SmoothScalar = { value: 0, velocity: 0 };
  private yState: SmoothScalar = { value: 0, velocity: 0 };
  private lastDisplayId: string | null = null;
  private lastWindowId: string | null = null;
  private lastWindowRect: PerchRect | null = null;
  private activeDodgeDir: -1 | 0 | 1 = 0;
  private lastDodgeTriggerMs = -Infinity;
  private wasDodging = false;
  private visitYawDeg: number | null = null;

  constructor(options: WindowPerchEngineOptions = {}) {
    this.charWidth = Math.max(120, Math.round(options.characterSize?.width ?? 280));
    this.charHeight = Math.max(160, Math.round(options.characterSize?.height ?? 430));
    // Her soles a little below the upper edge of the title bar.
    this.seatOverlapPx = clamp(options.seatOverlapPx ?? STAGE_FRAME.feet - 7, 0, 96);
    this.rightControlsKeepoutPx = clamp(options.rightControlsKeepoutPx ?? 148, 0, 320);
    this.leftControlsKeepoutPx = clamp(options.leftControlsKeepoutPx ?? 72, 0, 320);
    this.maximizedTopInsetPx = clamp(options.maximizedTopInsetPx ?? 44, 0, 120);
    this.preferredAnchorRatio = clamp(options.preferredAnchorRatio ?? 0.68, 0.15, 0.85);
    this.edgeMarginPx = clamp(options.edgeMarginPx ?? 8, 0, 64);
    this.cursorAvoidRadiusPx = clamp(options.cursorAvoidRadiusPx ?? 96, 32, 260);
    this.cursorExitHysteresisPx = clamp(options.cursorExitHysteresisPx ?? 56, 16, 160);
    this.dodgeReturnDelayMs = clamp(options.dodgeReturnDelayMs ?? 360, 0, 2000);
    this.dodgeClearancePx = clamp(options.dodgeClearancePx ?? 40, 12, 160);
    this.maxDodgeDistancePx = clamp(options.maxDodgeDistancePx ?? 340, 80, 720);
    this.switchOmega = clamp(options.switchOmega ?? 14, 3, 40);
    this.carryOmega = clamp(options.carryOmega ?? 28, 6, 60);
    this.dodgeOmega = clamp(options.dodgeOmega ?? 20, 4, 50);
  }

  /** Seeds current stage position without jumping (e.g. right when perching turns on). */
  seedPosition(rect: PerchRect, displayId?: string | null): void {
    this.initialized = true;
    this.xState = { value: finite(rect.x, 0), velocity: 0 };
    this.yState = { value: finite(rect.y, 0), velocity: 0 };
    if (displayId !== undefined) this.lastDisplayId = displayId;
  }

  reset(): void {
    this.initialized = false;
    this.xState = { value: 0, velocity: 0 };
    this.yState = { value: 0, velocity: 0 };
    this.lastDisplayId = null;
    this.lastWindowId = null;
    this.lastWindowRect = null;
    this.activeDodgeDir = 0;
    this.lastDodgeTriggerMs = -Infinity;
    this.wasDodging = false;
    this.visitYawDeg = null;
  }

  /**
   * Computes the unsmoothed target placement, cursor dodge offset, and anchor kind
   * for the current desktop snapshot.
   */
  computeTarget(input: Omit<PerchStepInput, "dtSec">): {
    targetRect: PerchRect;
    characterRect: PerchRect;
    anchor: PerchAnchor;
    display: PerchDisplay;
    dodging: boolean;
    dodgeOffsetPx: number;
    dodgeDirection: -1 | 0 | 1;
    cursorDistancePx: number | null;
    cursorNearControls: boolean;
    facingYawDeg: number;
  } {
    const stageW = Math.max(120, Math.round(finite(input.stageSize.width, this.charWidth)));
    const stageH = Math.max(160, Math.round(finite(input.stageSize.height, this.charHeight)));
    const charW = Math.min(stageW, this.charWidth);
    const charH = Math.min(stageH, this.charHeight);
    // The 3D character canvas is pinned to the bottom-right of the stage BrowserWindow
    // (`.stage-wrap { right: 0; bottom: 0 }`). Extra width/height belongs to speech balloon/log.
    const extraLeft = stageW - charW;
    const extraTop = stageH - charH;

    if (input.visit && !input.park) {
      return this.computeVisitTarget(
        input.visit.stageRect,
        input.displays,
        { width: stageW, height: stageH },
        input.visit.anchor ?? "bottom",
      );
    }

    const active = input.park ? null : input.activeWindow;
    const usableActive =
      active !== null &&
      active.minimized !== true &&
      active.fullScreen !== true &&
      active.rect.width >= 160 &&
      active.rect.height >= 90
        ? active
        : null;

    if (!usableActive) {
      const saved = input.savedRect ?? null;
      const display = resolveDisplayForRect(input.displays, saved);
      const wa = display.workArea;
      const fallbackX = wa.x + wa.width - stageW - 24;
      const fallbackY = wa.y + wa.height - stageH - 8;
      const rawX = saved ? saved.x + saved.width - stageW : fallbackX;
      const rawY = saved ? saved.y + saved.height - stageH : fallbackY;
      const x = Math.round(clamp(rawX, wa.x, wa.x + wa.width - stageW));
      const y = Math.round(clamp(rawY, wa.y, wa.y + wa.height - stageH));
      const targetRect: PerchRect = { x, y, width: stageW, height: stageH };
      const characterRect: PerchRect = {
        x: x + extraLeft,
        y: y + extraTop,
        width: charW,
        height: charH,
      };
      this.activeDodgeDir = 0;
      const displayCenterX = wa.x + wa.width / 2;
      return {
        targetRect,
        characterRect,
        anchor: "parked",
        display,
        dodging: false,
        dodgeOffsetPx: 0,
        dodgeDirection: 0,
        cursorDistancePx: input.cursor ? Math.round(pointToRectDistance(input.cursor, characterRect)) : null,
        cursorNearControls: false,
        facingYawDeg: characterRect.x + charW / 2 >= displayCenterX ? -14 : 14,
      };
    }

    const display = resolveDisplayForRect(input.displays, usableActive.rect, usableActive.displayId);
    const wa = display.workArea;
    const win = usableActive.rect;

    // Clamping limits for Astra's character footprint so the entire stage window stays on-screen.
    const minCharX = wa.x + extraLeft + this.edgeMarginPx;
    const maxCharX = Math.max(minCharX, wa.x + wa.width - charW - this.edgeMarginPx);
    const minCharY = wa.y + extraTop;
    const maxCharY = Math.max(minCharY, wa.y + wa.height - charH);

    const maximized = isTargetWindowMaximized(usableActive, display);
    const idealTitlebarCharY = win.y - charH + this.seatOverlapPx;

    // Usable horizontal span along the window's title bar, keeping clear of left/right controls.
    const winSpanLeft = clamp(win.x + this.leftControlsKeepoutPx, minCharX, maxCharX);
    const winSpanRight = clamp(
      win.x + win.width - this.rightControlsKeepoutPx - charW,
      minCharX,
      maxCharX,
    );
    const hasTitlebarSpan = winSpanRight >= winSpanLeft;

    let anchor: PerchAnchor;
    let homeCharX: number;
    let homeCharY: number;

    if (maximized) {
      anchor = "maximized-top";
      // Sit neatly in the upper-right of the maximized window, clear of close/min/max and title bar.
      const desiredX = win.x + win.width - this.rightControlsKeepoutPx - charW - 16;
      homeCharX = clamp(desiredX, minCharX, maxCharX);
      homeCharY = clamp(wa.y + this.maximizedTopInsetPx + extraTop, minCharY, maxCharY);
    } else {
      const desiredX = hasTitlebarSpan
        ? winSpanLeft + (winSpanRight - winSpanLeft) * this.preferredAnchorRatio
        : clamp(win.x + win.width * this.preferredAnchorRatio - charW / 2, minCharX, maxCharX);
      homeCharX = clamp(desiredX, minCharX, maxCharX);

      if (idealTitlebarCharY >= minCharY) {
        anchor = "titlebar-top";
        homeCharY = clamp(idealTitlebarCharY, minCharY, maxCharY);
      } else {
        // Window is near the top edge of the screen: clamp flush inside workArea so Astra never clips.
        anchor = "titlebar-clamped";
        homeCharY = minCharY;
      }
    }

    const homeCharRect: PerchRect = {
      x: Math.round(homeCharX),
      y: Math.round(homeCharY),
      width: charW,
      height: charH,
    };

    // Title-bar interaction zone directly under Astra's home perch + window control buttons.
    const titlebarBandY = maximized ? wa.y : win.y - 10;
    const titlebarBandH = 62;
    const rightControlsRect: PerchRect = {
      x: Math.max(wa.x, win.x + win.width - this.rightControlsKeepoutPx),
      y: titlebarBandY,
      width: Math.min(this.rightControlsKeepoutPx, win.width),
      height: titlebarBandH,
    };

    // Horizontal rails available for dodging along the active window (and within display workArea).
    const railMinX = maximized
      ? minCharX
      : clamp(Math.max(minCharX, win.x + 8), minCharX, maxCharX);
    const railMaxX = maximized
      ? maxCharX
      : clamp(Math.min(maxCharX, win.x + win.width - charW - 8), railMinX, maxCharX);

    let dodgeOffsetPx = 0;
    let dodging = false;
    let cursorDistancePx: number | null = null;
    let cursorNearControls = false;

    const cursor = input.cursor;
    if (cursor && Number.isFinite(cursor.x) && Number.isFinite(cursor.y)) {
      const distHome = pointToRectDistance(cursor, homeCharRect);
      const distRightControls = pointToRectDistance(cursor, rightControlsRect);
      const inTitlebarBand =
        cursor.y >= titlebarBandY - 12 &&
        cursor.y <= titlebarBandY + titlebarBandH + 16 &&
        cursor.x >= win.x - 16 &&
        cursor.x <= win.x + win.width + 16;

      cursorDistancePx = Math.round(distHome);
      cursorNearControls = inTitlebarBand || distRightControls <= 48;

      const enterThreshold = inTitlebarBand
        ? this.cursorAvoidRadiusPx + 32
        : this.cursorAvoidRadiusPx;
      const exitThreshold = enterThreshold + this.cursorExitHysteresisPx;

      const shouldTrigger =
        distHome < enterThreshold ||
        (distRightControls < 44 && distHome < enterThreshold + 90);
      const stillInHysteresis =
        this.activeDodgeDir !== 0 &&
        (distHome < exitThreshold ||
          input.nowMs - this.lastDodgeTriggerMs < this.dodgeReturnDelayMs);

      if (shouldTrigger) {
        this.lastDodgeTriggerMs = input.nowMs;
      }

      if (shouldTrigger || stillInHysteresis) {
        const homeCenterX = homeCharX + charW / 2;
        const roomLeft = Math.max(0, homeCharX - railMinX);
        const roomRight = Math.max(0, railMaxX - homeCharX);

        // Compute how far we must slide in each direction to clear cursor + clearance margin.
        const neededLeft = Math.max(
          charW * 0.55,
          homeCharX + charW - (cursor.x - this.dodgeClearancePx),
        );
        const neededRight = Math.max(
          charW * 0.55,
          cursor.x + this.dodgeClearancePx - homeCharX,
        );

        let dir: -1 | 1;
        if (this.activeDodgeDir !== 0 && !shouldTrigger) {
          // Keep existing dodge side during hysteresis tail to eliminate flip-flopping.
          dir = this.activeDodgeDir;
        } else if (this.activeDodgeDir !== 0) {
          // Keep current direction if that side still has usable room; flip only if pinned.
          const currentRoom = this.activeDodgeDir < 0 ? roomLeft : roomRight;
          const otherRoom = this.activeDodgeDir < 0 ? roomRight : roomLeft;
          dir = currentRoom >= Math.min(90, otherRoom * 0.6) ? this.activeDodgeDir : (this.activeDodgeDir === -1 ? 1 : -1);
        } else {
          // Prefer stepping AWAY from cursor and AWAY from right-hand window control buttons.
          const cursorOnRight = cursor.x >= homeCenterX || distRightControls < 52;
          dir = cursorOnRight ? -1 : 1;
          if (dir < 0 && roomLeft < 80 && roomRight > roomLeft) dir = 1;
          else if (dir > 0 && roomRight < 80 && roomLeft > roomRight) dir = -1;
        }

        const rawShift = dir < 0 ? neededLeft : neededRight;
        const clampedShift = Math.min(this.maxDodgeDistancePx, rawShift);
        // Allow stepping past a narrow window's edge (still strictly inside monitor workArea)
        // when the window itself is too narrow to fit both cursor and Astra.
        const effectiveMinX = roomLeft >= 80 || roomRight >= 80 ? railMinX : minCharX;
        const effectiveMaxX = roomLeft >= 80 || roomRight >= 80 ? railMaxX : maxCharX;
        const dodgedCharX = clamp(homeCharX + dir * clampedShift, effectiveMinX, effectiveMaxX);
        dodgeOffsetPx = Math.round(dodgedCharX - homeCharX);

        if (Math.abs(dodgeOffsetPx) >= 8) {
          this.activeDodgeDir = dir;
          dodging = true;
        } else {
          this.activeDodgeDir = 0;
        }
      } else {
        this.activeDodgeDir = 0;
      }
    } else {
      this.activeDodgeDir = 0;
    }

    const finalCharX = Math.round(clamp(homeCharX + dodgeOffsetPx, minCharX, maxCharX));
    const finalCharY = Math.round(clamp(homeCharY, minCharY, maxCharY));
    const stageX = Math.round(clamp(finalCharX - extraLeft, wa.x, wa.x + wa.width - stageW));
    const stageY = Math.round(clamp(finalCharY - extraTop, wa.y, wa.y + wa.height - stageH));

    const targetRect: PerchRect = {
      x: stageX,
      y: stageY,
      width: stageW,
      height: stageH,
    };
    const characterRect: PerchRect = {
      x: stageX + extraLeft,
      y: stageY + extraTop,
      width: charW,
      height: charH,
    };

    const displayCenterX = wa.x + wa.width / 2;
    const facingYawDeg = characterRect.x + charW / 2 >= displayCenterX ? -14 : 14;

    return {
      targetRect,
      characterRect,
      anchor,
      display,
      dodging,
      dodgeOffsetPx,
      dodgeDirection: dodging ? this.activeDodgeDir : 0,
      cursorDistancePx,
      cursorNearControls,
      facingYawDeg,
    };
  }

  /**
   * Target for an on-demand visit: the requested stage rect clamped into the work area of the
   * display it lies on, never dodging the cursor, facing the way she is travelling.
   */
  private computeVisitTarget(
    wanted: PerchRect,
    displays: readonly PerchDisplay[],
    stage: { width: number; height: number },
    anchor: StageAnchor,
  ): ReturnType<WindowPerchEngine["computeTarget"]> {
    const display = resolveDisplayForRect(displays, wanted);
    const wa = display.workArea;
    // The window keeps its live size (balloon/log may be open); the visit rect's bottom-right is
    // where the character stands, like every other target. With her balloon below her (RB45)
    // she is drawn at the window's top, so the visit rect's top-right is kept instead.
    const width = Math.min(wa.width, stage.width);
    const height = Math.min(wa.height, stage.height);
    const rawX = finite(wanted.x, wa.x) + finite(wanted.width, width) - width;
    const rawY =
      anchor === "top"
        ? finite(wanted.y, wa.y)
        : finite(wanted.y, wa.y) + finite(wanted.height, height) - height;
    const x = Math.round(clamp(rawX, wa.x, wa.x + wa.width - width));
    const y = Math.round(clamp(rawY, wa.y, wa.y + wa.height - height));
    const targetRect: PerchRect = { x, y, width, height };
    const cw = Math.min(width, this.charWidth);
    const ch = Math.min(height, this.charHeight);
    const characterRect: PerchRect = {
      x: x + (width - cw),
      y: anchor === "top" ? y : y + (height - ch),
      width: cw,
      height: ch,
    };
    this.activeDodgeDir = 0;
    // Face the direction of travel; hold the last heading while (almost) not moving sideways.
    const dx = x - this.xState.value;
    if (Math.abs(dx) >= 24) this.visitYawDeg = dx > 0 ? 14 : -14;
    else if (this.visitYawDeg === null) {
      this.visitYawDeg = characterRect.x + cw / 2 >= wa.x + wa.width / 2 ? -14 : 14;
    }
    return {
      targetRect,
      characterRect,
      anchor: "work-visit",
      display,
      dodging: false,
      dodgeOffsetPx: 0,
      dodgeDirection: 0,
      cursorDistancePx: null,
      cursorNearControls: false,
      facingYawDeg: this.visitYawDeg,
    };
  }

  /** Advances smooth critically-damped motion by `dtSec` seconds toward the computed perch target. */
  step(input: PerchStepInput): PerchStepResult {
    if (!input.visit || input.park) this.visitYawDeg = null;
    const computed = this.computeTarget(input);
    const active = input.park ? null : input.activeWindow;
    const winId = active && active.minimized !== true && active.fullScreen !== true ? active.id : null;

    const windowSwitched = winId !== null && this.lastWindowId !== null && winId !== this.lastWindowId;
    const monitorHopped =
      this.lastDisplayId !== null && computed.display.id !== this.lastDisplayId;

    const carried =
      winId !== null &&
      winId === this.lastWindowId &&
      this.lastWindowRect !== null &&
      active !== null &&
      (Math.abs(active.rect.x - this.lastWindowRect.x) >= 1 ||
        Math.abs(active.rect.y - this.lastWindowRect.y) >= 1 ||
        Math.abs(active.rect.width - this.lastWindowRect.width) >= 1 ||
        Math.abs(active.rect.height - this.lastWindowRect.height) >= 1);

    const dodgeStarted = computed.dodging && !this.wasDodging;
    this.wasDodging = computed.dodging;
    this.lastDisplayId = computed.display.id;
    this.lastWindowId = winId;
    this.lastWindowRect = active ? { ...active.rect } : null;

    // Only a placement with nothing seeded (a new or reset engine) jumps. A step with no time passed
    // (two events in the same millisecond) falls through to the spring, which holds still at dt <= 0.
    if (!this.initialized) {
      this.initialized = true;
      this.xState = { value: computed.targetRect.x, velocity: 0 };
      this.yState = { value: computed.targetRect.y, velocity: 0 };
      return {
        rect: { ...computed.targetRect },
        targetRect: computed.targetRect,
        characterRect: computed.characterRect,
        anchor: computed.anchor,
        displayId: computed.display.id,
        scaleFactor: computed.display.scaleFactor,
        dodging: computed.dodging,
        dodgeOffsetPx: computed.dodgeOffsetPx,
        dodgeDirection: computed.dodgeDirection,
        cursorDistancePx: computed.cursorDistancePx,
        cursorNearControls: computed.cursorNearControls,
        facingYawDeg: computed.facingYawDeg,
        velocity: { x: 0, y: 0 },
        settled: true,
        monitorHopped,
        windowSwitched,
        carried,
        dodgeStarted,
      };
    }

    const omega = carried
      ? this.carryOmega
      : computed.dodging || Math.abs(computed.dodgeOffsetPx) > 0
        ? this.dodgeOmega
        : this.switchOmega;

    this.xState = stepCriticallyDamped(this.xState, computed.targetRect.x, omega, input.dtSec);
    this.yState = stepCriticallyDamped(this.yState, computed.targetRect.y, omega, input.dtSec);

    const distToTarget = Math.hypot(
      computed.targetRect.x - this.xState.value,
      computed.targetRect.y - this.yState.value,
    );
    const speed = Math.hypot(this.xState.velocity, this.yState.velocity);
    const settled = distToTarget < 0.75 && speed < 4;

    if (settled) {
      this.xState = { value: computed.targetRect.x, velocity: 0 };
      this.yState = { value: computed.targetRect.y, velocity: 0 };
    }

    const x = Math.round(this.xState.value);
    const y = Math.round(this.yState.value);
    const rect: PerchRect = {
      x,
      y,
      width: computed.targetRect.width,
      height: computed.targetRect.height,
    };
    const charW = Math.min(rect.width, this.charWidth);
    const charH = Math.min(rect.height, this.charHeight);
    const characterRect: PerchRect = {
      x: x + (rect.width - charW),
      y: y + (rect.height - charH),
      width: charW,
      height: charH,
    };

    return {
      rect,
      targetRect: computed.targetRect,
      characterRect,
      anchor: computed.anchor,
      displayId: computed.display.id,
      scaleFactor: computed.display.scaleFactor,
      dodging: computed.dodging,
      dodgeOffsetPx: computed.dodgeOffsetPx,
      dodgeDirection: computed.dodgeDirection,
      cursorDistancePx: computed.cursorDistancePx,
      cursorNearControls: computed.cursorNearControls,
      facingYawDeg: computed.facingYawDeg,
      velocity: { x: this.xState.velocity, y: this.yState.velocity },
      settled,
      monitorHopped,
      windowSwitched,
      carried,
      dodgeStarted,
    };
  }
}
