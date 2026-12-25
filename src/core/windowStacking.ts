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

/** The border of a window, in unscaled pixels: beyond the screen when it is maximised. */
const WINDOW_BORDER = 12;

/** A window's own box without its border. */
export function withoutBorder(box: ScreenRect, scale: number): ScreenRect {
  const border = Math.min(WINDOW_BORDER * scale, box.width / 4, box.height / 4);
  return {
    x: box.x + border,
    y: box.y + border,
    width: box.width - 2 * border,
    height: box.height - 2 * border,
  };
}

/**
 * The part of a box that is on the desktop: a window can be dragged past its edge. A desktop that
 * tells the pile of its windows tells where it starts and ends as well.
 */
export function onDesktop(box: ScreenRect, layout: DesktopLayout): ScreenRect | null {
  if (layout.stackingOrderReliable !== true && !layout.edgesKnown) return box;
  const { originX = 0, originY = 0, width, height } = layout;
  return overlap(box, { x: originX, y: originY, width, height });
}

/** How far two windows of one size can be apart: borders and rounding. */
const SAME_SIZE = 4;

/**
 * Whether `lower` stands where `upper` does, and is no smaller. Without reliable places only sizes
 * are left to go by, and those tell it for windows that both fill the only monitor there is.
 */
function fillsTheSamePlace(
  upper: WindowDetail,
  lower: WindowDetail,
  layout: DesktopLayout,
): boolean {
  if (layout.placesReliable !== false) return isCovered(upper, [lower]);
  if (!layout.oneMonitor) return false;
  if (upper.width < layout.width * 0.9 || upper.height < layout.height * 0.9) return false;
  const sameSize =
    Math.abs(upper.width - lower.width) <= SAME_SIZE &&
    Math.abs(upper.height - lower.height) <= SAME_SIZE;
  return sameSize || (lower.width >= layout.width && lower.height >= layout.height);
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
    fillsTheSamePlace(upper, lower, layout)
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

/**
 * The parts of a window that are likely on show: where the desktop tells no full pile, the window
 * in use is taken to lie above the others and to hide them, though it may be translucent.
 */
export function likelyVisibleParts(
  window: WindowDetail,
  layout: DesktopLayout,
  ignore: (other: WindowDetail) => boolean = () => false,
): ScreenRect[] {
  const shown = visibleParts(window, layout, ignore);
  if (layout.stackingOrderReliable === true) return shown;
  const front = layout.windows.find((other) => other.active && !other.minimized);
  const above =
    front && front.id !== window.id && !ignore(front) && !isSurelyAbove(window, front, layout)
      ? [front]
      : [];
  return shown.flatMap((part) => subtractRects(part, above));
}

/**
 * The parts of a window whose own text the picture can be expected to show: a window above that
 * may be see-through counts as covering what it lies over. Not one that lies over all there is to
 * see of the window, as overlays do: it hides either nothing of it, or all.
 */
export function readableParts(
  window: WindowDetail,
  layout: DesktopLayout,
  ignore: (other: WindowDetail) => boolean = () => false,
): ScreenRect[] {
  const shown = onDesktop(withoutBorder(window, window.dpiScale ?? 1), layout);
  if (!shown) return [];
  const seeThrough = layout.windows.filter(
    (other) =>
      other.id !== window.id &&
      other.mayBeSeeThrough === true &&
      !other.minimized &&
      !ignore(other) &&
      isSurelyAbove(other, window, layout),
  );
  const overlays = seeThrough.filter((other) => isCovered(shown, [other]));
  const above = seeThrough.filter((other) => !overlays.includes(other));
  return likelyVisibleParts(window, layout, (other) => ignore(other) || overlays.includes(other))
    .flatMap((part) => onDesktop(part, layout) ?? [])
    .flatMap((part) => subtractRects(part, above));
}
