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
 * converting it again is a no-op.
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
    frame: { x: Math.round(clientOrigin.x), y: Math.round(clientOrigin.y) },
  };
}
