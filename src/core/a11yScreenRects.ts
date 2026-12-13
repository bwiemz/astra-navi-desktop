import type { Control, ControlList } from "./hands.ts";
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
