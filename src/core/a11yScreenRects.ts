import type { Control, ControlList, ControlRect } from "./hands.ts";
import type { DesktopLayout, WindowDetail } from "./desktop.ts";

/**
 * On Wayland, AT-SPI reports control rects relative to the window's client
 * area, not the screen. This module decides when a control list is
 * window-relative and offsets it into screen space.
 */

/** True when the environment describes a Wayland session. */
export function isWaylandSession(env: NodeJS.ProcessEnv): boolean {
  if ((env.WAYLAND_DISPLAY ?? "").trim() !== "") return true;
  return (env.XDG_SESSION_TYPE ?? "").trim().toLowerCase() === "wayland";
}

/** The client area's origin: `clientX/clientY` when both are finite, else the frame origin. */
export function clientOriginOf(w: WindowDetail): { x: number; y: number } {
  if (Number.isFinite(w.clientX) && Number.isFinite(w.clientY)) {
    return { x: w.clientX as number, y: w.clientY as number };
  }
  return { x: w.x, y: w.y };
}

/** The layout window for a target: same pid and exact title, else the only window of that pid, else null. */
export function findLayoutWindow(
  layout: DesktopLayout,
  target: { pid: number; title: string },
): WindowDetail | null {
  const mine = layout.windows.filter((w) => w.pid === target.pid);
  const exact = mine.find((w) => w.title === target.title);
  if (exact) return exact;
  return mine.length === 1 ? (mine[0] ?? null) : null;
}

const nearOrigin = (p: { x: number; y: number }): boolean =>
  Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1;

/**
 * Returns the input unchanged, or a converted copy with rects offset into screen
 * space when the list is window-relative (frame at the origin while the client area
 * is not); never mutates. The copy's `frame` is the client origin it used, so
 * converting it again is a no-op (the origin is kept exactly, not rounded).
 */
export function controlsToScreen(
  list: ControlList,
  clientOrigin: { x: number; y: number } | null,
  wayland: boolean,
): ControlList {
  if (!wayland || !list.frame || !clientOrigin) return list;
  if (!nearOrigin(list.frame) || nearOrigin(clientOrigin)) return list;
  const controls: Control[] = list.controls.map((c) =>
    c.rect
      ? {
          ...c,
          rect: {
            ...c.rect,
            x: Math.round(c.rect.x + clientOrigin.x),
            y: Math.round(c.rect.y + clientOrigin.y),
          },
        }
      : { ...c },
  );
  return {
    ...list,
    controls,
    frame: { x: clientOrigin.x, y: clientOrigin.y },
  };
}

/**
 * True only on Wayland for a GTK 4 (or newer) list: its accessibility positions are wrong
 * in every coordinate type there, so none of them can be used.
 */
export function positionsUntrustworthy(list: ControlList, wayland: boolean): boolean {
  if (!wayland || !list.toolkit) return false;
  if (list.toolkit.name.trim().toLowerCase() !== "gtk") return false;
  const major = /^\s*(\d+)/.exec(list.toolkit.version);
  return major !== null && Number(major[1]) >= 4;
}

/** A copy without any control's `rect`; the input itself when no control has one. Never mutates. */
export function withoutPositions(list: ControlList): ControlList {
  if (!list.controls.some((c) => c.rect)) return list;
  return {
    ...list,
    controls: list.controls.map((c) => {
      const copy = { ...c };
      delete copy.rect;
      return copy;
    }),
  };
}

/** True when the list's frame sits at the screen origin and some control has a rect to move. */
export function mayBeWindowRelative(list: ControlList): boolean {
  return !!list.frame && nearOrigin(list.frame) && list.controls.some((c) => c.rect);
}

/**
 * Toolkits whose Wayland rects were verified to be client-area-relative (Qt 6.12.1: KCalc,
 * KWrite, 2026-12-12). Every other toolkit's rects are left as they come.
 */
export function clientRelativeOnWayland(list: ControlList): boolean {
  return list.toolkit?.name.trim().toLowerCase() === "qt";
}

const ELECTRON_CHROMIUM_TOOLKIT_RE = /\b(?:electron|chromium|chrome|ozone|blink|cef)\b/i;

/** True when the control list reports an Electron / Chromium / Ozone accessibility toolkit. */
export function isElectronOrChromiumToolkit(toolkit?: ControlList["toolkit"]): boolean {
  if (!toolkit) return false;
  return ELECTRON_CHROMIUM_TOOLKIT_RE.test(toolkit.name.trim());
}

/** True when an accessibility rectangle is non-finite, zero/negative sized, or wildly out of range. */
export function isRectDegenerate(rect?: ControlRect): boolean {
  if (!rect) return true;
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return true;
  }
  if (rect.width <= 0 || rect.height <= 0) return true;
  if (
    Math.abs(rect.x) > 32_768 ||
    Math.abs(rect.y) > 32_768 ||
    rect.width > 16_384 ||
    rect.height > 16_384
  ) {
    return true;
  }
  return false;
}

/**
 * Scales every finite control rect by `1 / scaleFactor` when Electron/Chromium on Wayland
 * emits physical HiDPI pixels on a logical compositor coordinate surface. Never mutates input.
 */
export function normalizeScaledControlRects(list: ControlList, scaleFactor: number): ControlList {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0 || Math.abs(scaleFactor - 1) < 0.01) {
    return list;
  }
  if (!list.controls.some((c) => c.rect)) return list;
  const controls: Control[] = list.controls.map((c) =>
    c.rect
      ? {
          ...c,
          rect: {
            x: Math.round(c.rect.x / scaleFactor),
            y: Math.round(c.rect.y / scaleFactor),
            width: Math.max(1, Math.round(c.rect.width / scaleFactor)),
            height: Math.max(1, Math.round(c.rect.height / scaleFactor)),
          },
        }
      : { ...c },
  );
  return {
    ...list,
    controls,
    ...(list.frame
      ? {
          frame: {
            x: list.frame.x / scaleFactor,
            y: list.frame.y / scaleFactor,
          },
        }
      : {}),
  };
}

export type WaylandA11yRectTrust =
  | "trusted"
  | "normalized_client_relative"
  | "normalized_hidpi_scale"
  | "untrustworthy_gtk4"
  | "untrustworthy_electron_bounds"
  | "untrustworthy_degenerate";

export interface WaylandA11yRectAssessmentOptions {
  wayland: boolean;
  window?: Pick<WindowDetail, "x" | "y" | "width" | "height" | "clientX" | "clientY"> | null;
  /** Compositor fractional/integer display scale factor (e.g. 1.25, 1.5, 2.0). */
  scaleFactor?: number;
  /** Margin (px) around window bounds tolerated for CSD shadows and sub-pixel rounding (default 24). */
  boundsMarginPx?: number;
}

export interface WaylandA11yRectAssessment {
  readonly trust: WaylandA11yRectTrust;
  readonly controls: ControlList;
  readonly fallbackAction: "use_rects" | "semantic_name_or_visual_grounder";
  readonly usableRectCount: number;
  readonly droppedRectCount: number;
  readonly appliedScaleFactor: number;
  readonly reason: string;
}

function rectPlausibleInWindow(
  rect: ControlRect,
  win: Pick<WindowDetail, "x" | "y" | "width" | "height">,
  marginPx: number,
): boolean {
  if (isRectDegenerate(rect)) return false;
  if (!Number.isFinite(win.width) || !Number.isFinite(win.height) || win.width <= 0 || win.height <= 0) {
    return true;
  }
  const left = win.x - marginPx;
  const top = win.y - marginPx;
  const right = win.x + win.width + marginPx;
  const bottom = win.y + win.height + marginPx;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return cx >= left && cx <= right && cy >= top && cy <= bottom;
}

function countPlausibleRects(
  list: ControlList,
  win: Pick<WindowDetail, "x" | "y" | "width" | "height"> | null | undefined,
  marginPx: number,
): { total: number; usable: number } {
  let total = 0;
  let usable = 0;
  for (const c of list.controls) {
    if (!c || !c.rect) continue;
    total += 1;
    if (!isRectDegenerate(c.rect) && (!win || rectPlausibleInWindow(c.rect, win, marginPx))) {
      usable += 1;
    }
  }
  return { total, usable };
}

function stripImplausibleRects(
  list: ControlList,
  win: Pick<WindowDetail, "x" | "y" | "width" | "height"> | null | undefined,
  marginPx: number,
): { cleaned: ControlList; usableRectCount: number; droppedRectCount: number } {
  let usableRectCount = 0;
  let droppedRectCount = 0;
  const controls: Control[] = list.controls
    .filter((c): c is Control => Boolean(c && typeof c === "object"))
    .map((c) => {
      if (!c.rect) return { ...c };
    const ok = !isRectDegenerate(c.rect) && (!win || rectPlausibleInWindow(c.rect, win, marginPx));
    if (ok) {
      usableRectCount += 1;
      return { ...c, rect: { ...c.rect } };
    }
    droppedRectCount += 1;
    const copy = { ...c };
    delete copy.rect;
    return copy;
  });
  return {
    cleaned: droppedRectCount > 0 ? { ...list, controls } : list,
    usableRectCount,
    droppedRectCount,
  };
}

/**
 * Resilient Wayland accessibility-rect validator for GTK 4, Electron/Chromium/Ozone, and Qt.
 *
 * - Strips untrustworthy GTK 4 Wayland rects immediately (`fallbackAction: "semantic_name_or_visual_grounder"`).
 * - Recovers Electron/Chromium Wayland client-relative or HiDPI physical-pixel coordinate drift
 *   when normalized coordinates fit cleanly inside the window bounds; otherwise strips drifted
 *   rects fail-closed so callers use semantic targeting or visual coordinate grounding instead of
 *   clicking wrong screen coordinates.
 */
export function assessWaylandControlListRects(
  list: ControlList,
  options: WaylandA11yRectAssessmentOptions,
): WaylandA11yRectAssessment {
  const marginPx = Math.max(0, options.boundsMarginPx ?? 24);
  const rawRectTotal = Array.isArray(list.controls)
    ? list.controls.filter((c) => Boolean(c && c.rect)).length
    : 0;

  // 1. GTK 4+ on Wayland: AT-SPI positions are known-invalid in every coordinate mode.
  if (positionsUntrustworthy(list, options.wayland)) {
    return {
      trust: "untrustworthy_gtk4",
      controls: withoutPositions(list),
      fallbackAction: "semantic_name_or_visual_grounder",
      usableRectCount: 0,
      droppedRectCount: rawRectTotal,
      appliedScaleFactor: 1,
      reason:
        "GTK 4+ Wayland AT-SPI rects are untrustworthy; stripped positions in favor of semantic name press or visual grounding.",
    };
  }

  if (rawRectTotal === 0) {
    return {
      trust: "trusted",
      controls: list,
      fallbackAction:
        list.controls.length > 0 ? "semantic_name_or_visual_grounder" : "use_rects",
      usableRectCount: 0,
      droppedRectCount: 0,
      appliedScaleFactor: 1,
      reason: "Control list has no rect positions; rely on semantic name press or visual grounding.",
    };
  }

  const win = options.window ?? null;
  const origin = win
    ? clientOriginOf({
        id: "",
        title: "",
        app: "",
        active: false,
        minimized: false,
        pid: 0,
        fullScreen: false,
        dialog: false,
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height,
        ...(win.clientX !== undefined ? { clientX: win.clientX } : {}),
        ...(win.clientY !== undefined ? { clientY: win.clientY } : {}),
      })
    : null;

  // 2. Qt client-relative conversion on Wayland.
  if (options.wayland && clientRelativeOnWayland(list) && origin && mayBeWindowRelative(list)) {
    const shifted = controlsToScreen(list, origin, true);
    const { cleaned, usableRectCount, droppedRectCount } = stripImplausibleRects(
      shifted,
      win,
      marginPx,
    );
    return {
      trust: usableRectCount > 0 ? "normalized_client_relative" : "untrustworthy_degenerate",
      controls: usableRectCount > 0 ? cleaned : withoutPositions(list),
      fallbackAction: usableRectCount > 0 ? "use_rects" : "semantic_name_or_visual_grounder",
      usableRectCount,
      droppedRectCount,
      appliedScaleFactor: 1,
      reason:
        usableRectCount > 0
          ? "Converted Qt Wayland client-relative rects into screen coordinates."
          : "Qt Wayland rects fell outside window bounds after offset; falling back to semantic/visual targeting.",
    };
  }

  // 3. Electron / Chromium / Ozone Wayland resilience (client-relative & HiDPI physical-pixel drift).
  if (options.wayland && isElectronOrChromiumToolkit(list.toolkit)) {
    const rawFit = countPlausibleRects(list, win, marginPx);
    const minAcceptable = Math.max(1, Math.ceil(rawRectTotal * 0.5));

    if (rawFit.usable >= minAcceptable) {
      const { cleaned, usableRectCount, droppedRectCount } = stripImplausibleRects(
        list,
        win,
        marginPx,
      );
      return {
        trust: "trusted",
        controls: cleaned,
        fallbackAction: "use_rects",
        usableRectCount,
        droppedRectCount,
        appliedScaleFactor: 1,
        reason: "Electron/Chromium Wayland rects fit cleanly within window bounds.",
      };
    }

    // Try client-relative offset if frame sits at origin.
    if (origin && mayBeWindowRelative(list)) {
      const shifted = controlsToScreen(list, origin, true);
      const shiftedFit = countPlausibleRects(shifted, win, marginPx);
      if (shiftedFit.usable >= minAcceptable) {
        const { cleaned, usableRectCount, droppedRectCount } = stripImplausibleRects(
          shifted,
          win,
          marginPx,
        );
        return {
          trust: "normalized_client_relative",
          controls: cleaned,
          fallbackAction: "use_rects",
          usableRectCount,
          droppedRectCount,
          appliedScaleFactor: 1,
          reason:
            "Recovered Electron/Chromium Wayland window-relative rects by offsetting from client origin.",
        };
      }
    }

    // Try HiDPI scale-factor normalization (physical pixels emitted on logical Wayland surface).
    const scale = options.scaleFactor;
    if (typeof scale === "number" && Number.isFinite(scale) && scale > 1.01) {
      const scaled = normalizeScaledControlRects(list, scale);
      const scaledCandidates: Array<{ candidate: ControlList; mode: string }> = [
        { candidate: scaled, mode: "screen-scaled" },
      ];
      if (origin && mayBeWindowRelative(scaled)) {
        scaledCandidates.push({
          candidate: controlsToScreen(scaled, origin, true),
          mode: "client-relative-scaled",
        });
      }
      for (const { candidate, mode } of scaledCandidates) {
        const fit = countPlausibleRects(candidate, win, marginPx);
        if (fit.usable >= minAcceptable) {
          const { cleaned, usableRectCount, droppedRectCount } = stripImplausibleRects(
            candidate,
            win,
            marginPx,
          );
          return {
            trust: "normalized_hidpi_scale",
            controls: cleaned,
            fallbackAction: "use_rects",
            usableRectCount,
            droppedRectCount,
            appliedScaleFactor: scale,
            reason: `Normalized Electron/Chromium Wayland HiDPI rects (scale=${scale}, mode=${mode}).`,
          };
        }
      }
    }

    return {
      trust: "untrustworthy_electron_bounds",
      controls: withoutPositions(list),
      fallbackAction: "semantic_name_or_visual_grounder",
      usableRectCount: 0,
      droppedRectCount: rawRectTotal,
      appliedScaleFactor: 1,
      reason:
        "Electron/Chromium Wayland rects drifted outside window bounds; stripped positions to prevent misclicks and fell back to semantic/visual targeting.",
    };
  }

  // 4. General toolkit plausibility filter (degenerate or wildly out-of-bounds rects).
  const { cleaned, usableRectCount, droppedRectCount } = stripImplausibleRects(list, win, marginPx);
  if (usableRectCount === 0) {
    return {
      trust: "untrustworthy_degenerate",
      controls: withoutPositions(list),
      fallbackAction: "semantic_name_or_visual_grounder",
      usableRectCount: 0,
      droppedRectCount: rawRectTotal,
      appliedScaleFactor: 1,
      reason:
        "No control rects were finite/within window bounds; stripped positions in favor of semantic name press or visual grounding.",
    };
  }

  return {
    trust: "trusted",
    controls: cleaned,
    fallbackAction: "use_rects",
    usableRectCount,
    droppedRectCount,
    appliedScaleFactor: 1,
    reason:
      droppedRectCount > 0
        ? `Kept ${usableRectCount} plausible control rect(s) and dropped ${droppedRectCount} degenerate/out-of-bounds rect(s).`
        : "All control rects passed Wayland/bounds validation.",
  };
}
