import type { DesktopLayout, WindowDetail } from "./desktop.ts";

/** A box on the desktop, in its own units. */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function subtractOne(base: ScreenRect, cover: ScreenRect): ScreenRect[] {
  const left = Math.max(base.x, cover.x);
  const top = Math.max(base.y, cover.y);
  const right = Math.min(base.x + base.width, cover.x + cover.width);
  const bottom = Math.min(base.y + base.height, cover.y + cover.height);
  if (right <= left || bottom <= top) return [base];
  const parts: ScreenRect[] = [
    { x: base.x, y: base.y, width: base.width, height: top - base.y },
    { x: base.x, y: bottom, width: base.width, height: base.y + base.height - bottom },
    { x: base.x, y: top, width: left - base.x, height: bottom - top },
    { x: right, y: top, width: base.x + base.width - right, height: bottom - top },
  ];
  return parts.filter((part) => part.width > 0 && part.height > 0);
}

/** What is left of `base` once every box in `covers` is cut out of it. */
export function subtractRects(base: ScreenRect, covers: readonly ScreenRect[]): ScreenRect[] {
  let parts: ScreenRect[] = [{ x: base.x, y: base.y, width: base.width, height: base.height }];
  for (const cover of covers) parts = parts.flatMap((part) => subtractOne(part, cover));
  return parts;
}

/** Whether `covers` leave no more than a sliver (2%) of `base`: shadows and rounded edges aside. */
export function isCovered(base: ScreenRect, covers: readonly ScreenRect[]): boolean {
  if (covers.length === 0 || base.width <= 0 || base.height <= 0) return false;
  const left = subtractRects(base, covers).reduce((sum, r) => sum + r.width * r.height, 0);
  return left <= base.width * base.height * 0.02;
}

/** The part of `a` that lies inside `b`, or null when they do not touch. */
export function overlap(a: ScreenRect, b: ScreenRect): ScreenRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Whether `upper` is certain to be drawn above `lower`. False means "below, or not known": GNOME
 * tells no order at all, and the tiling desktops only which layer a window is in.
 */
export function isSurelyAbove(
  upper: WindowDetail,
  lower: WindowDetail,
  layout: DesktopLayout,
): boolean {
  if (
    layout.stackingOrderReliable !== false &&
    Number.isFinite(upper.order) &&
    Number.isFinite(lower.order)
  ) {
    return (upper.order ?? 0) > (lower.order ?? 0);
  }
  const upperLayer = upper.layer ?? 0;
  const lowerLayer = lower.layer ?? 0;
  if (upperLayer !== lowerLayer) return upperLayer > lowerLayer;
  // The window in use is on show, so one that fills the same place can only be beneath it. Told
  // from "active" alone, hence only where a single window claims to be.
  return (
    upper.active &&
    !lower.active &&
    layout.windows.filter((w) => w.active && !w.minimized).length === 1 &&
    isCovered(upper, [lower])
  );
}

/** Whether `upper` is certain to hide what `lower` shows beneath it. */
export function surelyHides(
  upper: WindowDetail,
  lower: WindowDetail,
  layout: DesktopLayout,
): boolean {
  return upper.mayBeSeeThrough !== true && isSurelyAbove(upper, lower, layout);
}

/**
 * The parts of a window that may be on show: all of it but what lies under other windows for
 * certain. `ignore` names windows not to be counted on (her own is mostly transparent).
 */
export function visibleParts(
  window: WindowDetail,
  layout: DesktopLayout,
  ignore: (other: WindowDetail) => boolean = () => false,
): ScreenRect[] {
  if (window.minimized) return [];
  const above = layout.windows.filter(
    (other) =>
      other.id !== window.id &&
      !other.minimized &&
      !ignore(other) &&
      surelyHides(other, window, layout),
  );
  return isCovered(window, above) ? [] : subtractRects(window, above);
}
