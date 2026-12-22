import type { WindowBoundsSnapshot } from "./actionTransaction.ts";
import type { DesktopLayout, WindowDetail } from "./desktop.ts";
import type { Control } from "./hands.ts";
import { listedControl } from "./operateRules.ts";

export function describeControl(control: Control): string {
  const parts = [`${control.n}. ${control.kind} "${control.name}"`];
  if (control.value !== undefined) parts.push(`= "${control.value}"`);
  if (control.on !== undefined) parts.push(control.on ? "(on)" : "(off)");
  if (control.selected) parts.push("(selected)");
  if (control.focused) parts.push("(has the cursor)");
  if (control.greyed) parts.push("(greyed out)");
  if (control.hidden) parts.push("(inside a menu)");
  return parts.join(" ");
}

/** A control's name as the helper compares it: whole, ignoring case and the space around it. */
export function sameName(a: string | undefined, b: string | undefined): boolean {
  return (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
}

/**
 * RB56, RB60: what a press or a fill that gives a number acts on. The helper reads a number against
 * its own last listing, and when the name given with it is the same, its number decides. So the
 * number must still stand, in the last list she was shown for that window, for the name she gives.
 * Gives the control to send, or the rest of a refusal: the caller puts "No control matches:" or
 * "Nothing was filled in:" before it.
 */
export function byListedNumber(
  windowId: string,
  name: string | undefined,
  which: number,
): { name: string; which: number } | { refusal: string } {
  const shown = listedControl(windowId, which);
  if (!shown) {
    return {
      refusal: `there is no number ${which} in the last list for that window. List its controls again.`,
    };
  }
  if (name !== undefined && !sameName(shown.name, name)) {
    // The listed name is left out: she is told to list again, not what the number was.
    return {
      refusal: `number ${which} in the last list for that window is not "${name}". List its controls again.`,
    };
  }
  return { name: shown.name, which };
}

/**
 * The choices the helper itself refused with, kept without their rects: unlike a listing's, they
 * do not pass through the adapter's conversion to screen space.
 */
export function withoutRects(choices: readonly Control[]): Control[] {
  return choices.map(({ n, kind, name }) => ({ n, kind, name }));
}

/**
 * I1: with words the helper lists hidden controls too, such as a closed menu's "Save". When a
 * control that is showing has the name, the hidden ones are left out of the match, as the helper's
 * own search prefers what is showing. When only hidden ones have it, they all stay and the helper
 * decides. The numbers are kept, so they still stand for the helper's listing.
 */
export function preferShowing(controls: readonly Control[], name: string): readonly Control[] {
  const showing = controls.some((control) => !control.hidden && sameName(control.name, name));
  return showing ? controls.filter((control) => !control.hidden) : controls;
}

/** Roughly where on the desktop a spot is, in words. */
export function whereabouts(spot: { x: number; y: number }): string {
  const row = spot.y < 0.34 ? "top" : spot.y > 0.66 ? "bottom" : "middle";
  const column = spot.x < 0.34 ? "left" : spot.x > 0.66 ? "right" : "centre";
  return row === "middle" && column === "centre" ? "centre" : `${row} ${column}`;
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function windowToBounds(w: WindowDetail): WindowBoundsSnapshot {
  return {
    id: w.id,
    pid: w.pid,
    app: w.app,
    title: w.title,
    x: w.x,
    y: w.y,
    width: w.width,
    height: w.height,
    ...(w.dialog ? { dialog: true } : {}),
  };
}

export type WindowHitWithOptionalBounds = {
  id: string;
  app: string;
  title: string;
} & Partial<WindowBoundsSnapshot>;

export function windowAtToBounds(
  hit: WindowHitWithOptionalBounds,
  fromLayout: WindowDetail | null,
): WindowBoundsSnapshot {
  const hasHitBounds =
    typeof hit.x === "number" &&
    typeof hit.y === "number" &&
    typeof hit.width === "number" &&
    typeof hit.height === "number" &&
    Number.isFinite(hit.x) &&
    Number.isFinite(hit.y) &&
    Number.isFinite(hit.width) &&
    Number.isFinite(hit.height) &&
    hit.width > 0 &&
    hit.height > 0;
  return {
    id: hit.id,
    pid: typeof hit.pid === "number" ? hit.pid : (fromLayout?.pid ?? -1),
    app: hit.app,
    title: hit.title,
    x: hasHitBounds ? (hit.x as number) : (fromLayout?.x ?? 0),
    y: hasHitBounds ? (hit.y as number) : (fromLayout?.y ?? 0),
    width: hasHitBounds ? (hit.width as number) : (fromLayout?.width ?? 0),
    height: hasHitBounds ? (hit.height as number) : (fromLayout?.height ?? 0),
    ...(hit.dialog || fromLayout?.dialog ? { dialog: true } : {}),
  };
}

export function boundsDeltaPx(a: WindowBoundsSnapshot, b: WindowBoundsSnapshot): number {
  if (
    !Number.isFinite(a.x) ||
    !Number.isFinite(a.y) ||
    !Number.isFinite(a.width) ||
    !Number.isFinite(a.height) ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y) ||
    !Number.isFinite(b.width) ||
    !Number.isFinite(b.height) ||
    b.width <= 0 ||
    b.height <= 0
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.width - b.width),
    Math.abs(a.height - b.height),
  );
}

export interface LivePreActProbe {
  readonly snapshot: WindowBoundsSnapshot | null;
  readonly under: WindowHitWithOptionalBounds | null;
  readonly freshLayout: DesktopLayout | null;
  readonly freshTarget: WindowDetail | null;
  readonly coveringOtherWindow: boolean;
}
