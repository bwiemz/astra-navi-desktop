/**
 * Input-only Linux silhouette click-through helper for transparent companion windows.
 *
 * Design invariants (panel catch #2):
 * 1. NEVER calls Electron's `BrowserWindow.setShape()` — `setShape()` modifies the X11
 *    `ShapeBounding` visual clip mask, shearing off hair strands, aura/glow, shadows, and
 *    speech balloons.
 * 2. Restricts all pointer hit-testing strictly to INPUT-ONLY regions:
 *    - X11: `XShapeCombineRectangles(..., ShapeInput /* 2 *\/, ..., ShapeSet, Unsorted)`
 *      (NEVER `ShapeBounding = 0`).
 *    - Wayland: `wl_surface.set_input_region(wl_region)` + `wl_surface.commit()`
 *      (or `set_input_region(null)` to restore full-surface input).
 * 3. Pads the union of avatar silhouette, speech balloon, and interactive overlays with a
 *    generous hover gutter (plus an inter-element hover bridge) so moving the pointer
 *    between the avatar and speech balloon never drops through to background windows.
 * 4. Strictly throttles compositor/X11 updates (`>= 100 ms`) and deduplicates unchanged
 *    regions so 60 FPS avatar animations never flood X11/Wayland IPC.
 */

export const MIN_INPUT_REGION_THROTTLE_MS = 100 as const;
export const DEFAULT_INPUT_REGION_THROTTLE_MS = 120 as const;
export const DEFAULT_AVATAR_PADDING_PX = 24 as const;
export const MIN_AVATAR_PADDING_PX = 12 as const;
export const DEFAULT_BALLOON_PADDING_PX = 16 as const;
export const MIN_BALLOON_PADDING_PX = 8 as const;
export const DEFAULT_HOVER_GUTTER_PX = 28 as const;
export const MIN_HOVER_GUTTER_PX = 12 as const;
export const MAX_INPUT_REGION_RECTS = 32 as const;

/** X11 `<X11/extensions/shapeconst.h>` constants. `ShapeBounding` (0) is intentionally forbidden. */
export const X11_SHAPE_BOUNDING_FORBIDDEN = 0 as const;
export const X11_SHAPE_INPUT = 2 as const;
export const X11_SHAPE_SET = 0 as const;
export const X11_ORDERING_UNSORTED = 0 as const;

export interface InputRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LinuxInputRegionSources {
  readonly windowBounds: { readonly width: number; readonly height: number };
  readonly avatarRects?: readonly InputRect[];
  readonly speechBalloonRect?: InputRect | null;
  readonly interactiveOverlayRects?: readonly InputRect[];
  readonly avatarPaddingPx?: number;
  readonly balloonPaddingPx?: number;
  readonly hoverGutterPx?: number;
  /** Device pixel ratio (`display.scaleFactor`). Applied ONLY to X11 physical coordinates, never Wayland logical coords. */
  readonly scaleFactor?: number;
}

export type LinuxInputRegionBackendKind = "x11-shape-input" | "wayland-input-region" | "noop";

export interface X11ShapeCombineRectanglesCall {
  readonly windowId: number;
  readonly destKind: typeof X11_SHAPE_INPUT;
  readonly xOff: number;
  readonly yOff: number;
  readonly rects: readonly InputRect[];
  readonly op: typeof X11_SHAPE_SET;
  readonly ordering: typeof X11_ORDERING_UNSORTED;
}

export interface X11ShapeInputBridge {
  /** Invokes X11 `XShapeCombineRectangles` strictly with `destKind === ShapeInput (2)`. */
  combineRectangles(call: X11ShapeCombineRectanglesCall): Promise<boolean> | boolean;
  /** Clears `ShapeInput` back to the full window rectangle (`XShapeCombineMask(..., ShapeInput, None, ShapeSet)`). */
  clearInputShape(windowId: number, destKind: typeof X11_SHAPE_INPUT): Promise<boolean> | boolean;
  dispose?(): void;
}

export interface WaylandInputRegionBridge {
  /**
   * Applies logical surface-local rectangles via `wl_compositor.create_region` +
   * `wl_region.add(x, y, w, h)` + `wl_surface.set_input_region(region)` + `wl_surface.commit()`.
   * Passing `rects = []` sets an empty input region (full pass-through).
   * Passing `rects = null` sets `wl_surface.set_input_region(null)` (full surface interactive).
   */
  setSurfaceInputRegion(rects: readonly InputRect[] | null): Promise<boolean> | boolean;
  dispose?(): void;
}

export interface LinuxInputRegionBackend {
  readonly kind: LinuxInputRegionBackendKind;
  /** Compile-time and runtime guarantee that visual `BrowserWindow.setShape()` is NEVER invoked. */
  readonly usesVisualSetShape: false;
  applyInputRegion(rects: readonly InputRect[], scaleFactor?: number): Promise<boolean> | boolean;
  clearInputRegion(): Promise<boolean> | boolean;
  dispose?(): void;
}

export interface LinuxInputRegionDiagnostics {
  readonly backendKind: LinuxInputRegionBackendKind;
  readonly usesVisualSetShape: false;
  readonly throttleMs: number;
  readonly fullPassThrough: boolean;
  readonly clearedToFullWindow: boolean;
  readonly appliedCount: number;
  readonly skippedDuplicateCount: number;
  readonly throttledCount: number;
  readonly lastRects: readonly InputRect[];
}

/** Detects whether the active Linux session targets Wayland `wl_surface` or X11 `ShapeInput`. */
export function detectLinuxInputRegionBackendKind(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): LinuxInputRegionBackendKind {
  if (platform !== "linux") return "noop";
  const sessionType = (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase();
  if (
    sessionType === "wayland" ||
    Boolean(env["WAYLAND_DISPLAY"]?.trim()) ||
    Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"]?.trim()) ||
    Boolean(env["SWAYSOCK"]?.trim())
  ) {
    return "wayland-input-region";
  }
  if (sessionType === "x11" || Boolean(env["DISPLAY"]?.trim())) {
    return "x11-shape-input";
  }
  return "noop";
}

/**
 * Safely extracts an X11 Window XID from Electron's `BrowserWindow.getNativeWindowHandle()`.
 * Returns `null` when the buffer is empty, zero, or invalid.
 */
export function extractX11WindowIdFromHandle(nativeHandle: Buffer | Uint8Array | null | undefined): number | null {
  if (!nativeHandle || nativeHandle.byteLength < 4) return null;
  const buf = Buffer.isBuffer(nativeHandle)
    ? nativeHandle
    : Buffer.from(nativeHandle.buffer, nativeHandle.byteOffset, nativeHandle.byteLength);
  let xid: number;
  if (buf.byteLength >= 8) {
    const raw = buf.readBigUInt64LE(0);
    if (raw === 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    xid = Number(raw);
  } else {
    xid = buf.readUInt32LE(0);
  }
  return Number.isSafeInteger(xid) && xid > 0 ? xid : null;
}

function sanitizeRect(rect: InputRect | null | undefined): InputRect | null {
  if (!rect) return null;
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
  };
}

function padAndClampRect(
  rect: InputRect,
  padX: number,
  padY: number,
  maxWidth: number,
  maxHeight: number,
): InputRect | null {
  const x1 = Math.max(0, Math.floor(rect.x - padX));
  const y1 = Math.max(0, Math.floor(rect.y - padY));
  const x2 = Math.min(Math.ceil(maxWidth), Math.ceil(rect.x + rect.width + padX));
  const y2 = Math.min(Math.ceil(maxHeight), Math.ceil(rect.y + rect.height + padY));
  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= 0 || height <= 0) return null;
  return { x: x1, y: y1, width, height };
}

function boundingUnion(rects: readonly InputRect[]): InputRect | null {
  if (rects.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function rectsOverlapOrTouch(a: InputRect, b: InputRect): boolean {
  const aRight = a.x + a.width;
  const aBottom = a.y + a.height;
  const bRight = b.x + b.width;
  const bBottom = b.y + b.height;
  return a.x <= bRight && b.x <= aRight && a.y <= bBottom && b.y <= aBottom;
}

function rectContains(outer: InputRect, inner: InputRect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height
  );
}

/**
 * Builds a generous hover-gutter bridge connecting two regions (e.g. avatar and speech balloon)
 * when they sit separated by a narrow gap so moving the pointer between them never drops through.
 */
function buildHoverGutterBridge(
  a: InputRect,
  b: InputRect,
  gutterPx: number,
  maxWidth: number,
  maxHeight: number,
): InputRect | null {
  if (rectsOverlapOrTouch(a, b)) return null;
  const aRight = a.x + a.width;
  const aBottom = a.y + a.height;
  const bRight = b.x + b.width;
  const bBottom = b.y + b.height;

  const hGap = Math.max(0, b.x - aRight, a.x - bRight);
  const vGap = Math.max(0, b.y - aBottom, a.y - bBottom);
  const maxBridgeGap = Math.max(gutterPx * 4, 96);
  if (hGap > maxBridgeGap || vGap > maxBridgeGap) return null;

  const overlapX1 = Math.max(a.x, b.x);
  const overlapX2 = Math.min(aRight, bRight);
  const overlapY1 = Math.max(a.y, b.y);
  const overlapY2 = Math.min(aBottom, bBottom);

  let bridge: InputRect;
  if (vGap > 0 && overlapX2 > overlapX1) {
    // Vertical stack (typical speech balloon above avatar head)
    const top = Math.min(aBottom, bBottom);
    const bottom = Math.max(a.y, b.y);
    bridge = {
      x: overlapX1,
      y: top,
      width: Math.max(gutterPx, overlapX2 - overlapX1),
      height: bottom - top,
    };
  } else if (hGap > 0 && overlapY2 > overlapY1) {
    // Horizontal side-by-side (speech balloon or controls docked to avatar flank)
    const left = Math.min(aRight, bRight);
    const right = Math.max(a.x, b.x);
    bridge = {
      x: left,
      y: overlapY1,
      width: right - left,
      height: Math.max(gutterPx, overlapY2 - overlapY1),
    };
  } else {
    // Diagonal proximity: connect inner corners with a generous gutter corridor
    const cx1 = Math.min(a.x + a.width / 2, b.x + b.width / 2);
    const cx2 = Math.max(a.x + a.width / 2, b.x + b.width / 2);
    const cy1 = Math.min(a.y + a.height / 2, b.y + b.height / 2);
    const cy2 = Math.max(a.y + a.height / 2, b.y + b.height / 2);
    bridge = {
      x: cx1,
      y: cy1,
      width: Math.max(gutterPx, cx2 - cx1),
      height: Math.max(gutterPx, cy2 - cy1),
    };
  }

  return padAndClampRect(bridge, Math.round(gutterPx / 2), Math.round(gutterPx / 2), maxWidth, maxHeight);
}

/**
 * Coalesces redundant/contained rectangles and merges exact edge-aligned neighbors
 * without inflating disjoint L-shaped regions into a huge bounding box (unless count > MAX).
 */
export function normalizeAndCoalesceInputRects(rects: readonly InputRect[]): InputRect[] {
  let working: InputRect[] = [];
  for (const r of rects) {
    const clean = sanitizeRect(r);
    if (clean) {
      working.push({
        x: Math.round(clean.x),
        y: Math.round(clean.y),
        width: Math.max(1, Math.round(clean.width)),
        height: Math.max(1, Math.round(clean.height)),
      });
    }
  }
  if (working.length <= 1) return working;

  let changed = true;
  let guard = 0;
  while (changed && guard < 16) {
    changed = false;
    guard += 1;
    // Remove rectangles fully contained inside another rectangle.
    const filtered: InputRect[] = [];
    for (let i = 0; i < working.length; i += 1) {
      const candidate = working[i];
      if (!candidate) continue;
      let contained = false;
      for (let j = 0; j < working.length; j += 1) {
        if (i === j) continue;
        const other = working[j];
        if (!other) continue;
        if (
          rectContains(other, candidate) &&
          !(
            other.x === candidate.x &&
            other.y === candidate.y &&
            other.width === candidate.width &&
            other.height === candidate.height &&
            j > i
          )
        ) {
          contained = true;
          break;
        }
      }
      if (!contained) filtered.push(candidate);
      else changed = true;
    }
    working = filtered;

    // Merge axis-aligned adjacent/overlapping bands sharing exact X-span or Y-span.
    outer: for (let i = 0; i < working.length; i += 1) {
      for (let j = i + 1; j < working.length; j += 1) {
        const a = working[i];
        const b = working[j];
        if (!a || !b) continue;
        const sameX = a.x === b.x && a.width === b.width;
        const sameY = a.y === b.y && a.height === b.height;
        if ((sameX || sameY) && rectsOverlapOrTouch(a, b)) {
          const merged = boundingUnion([a, b]);
          if (merged) {
            working.splice(j, 1);
            working[i] = merged;
            changed = true;
            break outer;
          }
        }
      }
    }
  }

  working.sort((a, b) => a.y - b.y || a.x - b.x || a.width - b.width || a.height - b.height);

  if (working.length > MAX_INPUT_REGION_RECTS) {
    const union = boundingUnion(working);
    return union ? [union] : [];
  }
  return working;
}

/**
 * Computes generous input-only silhouette rectangles covering the avatar, speech balloon,
 * interactive overlays, and inter-region hover gutters, clamped cleanly to `windowBounds`.
 */
export function computePaddedInputRegion(sources: LinuxInputRegionSources): InputRect[] {
  const maxW = Math.max(0, Math.round(sources.windowBounds.width));
  const maxH = Math.max(0, Math.round(sources.windowBounds.height));
  if (maxW <= 0 || maxH <= 0) return [];

  const avatarPad = Math.max(
    MIN_AVATAR_PADDING_PX,
    Math.round(sources.avatarPaddingPx ?? DEFAULT_AVATAR_PADDING_PX),
  );
  const balloonPad = Math.max(
    MIN_BALLOON_PADDING_PX,
    Math.round(sources.balloonPaddingPx ?? DEFAULT_BALLOON_PADDING_PX),
  );
  const hoverGutter = Math.max(
    MIN_HOVER_GUTTER_PX,
    Math.round(sources.hoverGutterPx ?? DEFAULT_HOVER_GUTTER_PX),
  );

  const paddedAvatarRects: InputRect[] = [];
  for (const raw of sources.avatarRects ?? []) {
    const clean = sanitizeRect(raw);
    if (!clean) continue;
    const padded = padAndClampRect(clean, avatarPad + Math.round(hoverGutter / 2), avatarPad + Math.round(hoverGutter / 2), maxW, maxH);
    if (padded) paddedAvatarRects.push(padded);
  }

  const cleanBalloon = sanitizeRect(sources.speechBalloonRect);
  const paddedBalloon = cleanBalloon
    ? padAndClampRect(cleanBalloon, balloonPad + Math.round(hoverGutter / 2), balloonPad + Math.round(hoverGutter / 2), maxW, maxH)
    : null;

  const paddedOverlays: InputRect[] = [];
  for (const raw of sources.interactiveOverlayRects ?? []) {
    const clean = sanitizeRect(raw);
    if (!clean) continue;
    const pad = Math.max(8, Math.round(hoverGutter / 2));
    const padded = padAndClampRect(clean, pad, pad, maxW, maxH);
    if (padded) paddedOverlays.push(padded);
  }

  const allRects: InputRect[] = [...paddedAvatarRects];
  if (paddedBalloon) {
    allRects.push(paddedBalloon);
    const avatarUnion = boundingUnion(paddedAvatarRects);
    if (avatarUnion) {
      const bridge = buildHoverGutterBridge(avatarUnion, paddedBalloon, hoverGutter, maxW, maxH);
      if (bridge) allRects.push(bridge);
    }
  }
  for (const overlay of paddedOverlays) {
    allRects.push(overlay);
    const avatarUnion = boundingUnion(paddedAvatarRects);
    if (avatarUnion) {
      const bridge = buildHoverGutterBridge(avatarUnion, overlay, hoverGutter, maxW, maxH);
      if (bridge) allRects.push(bridge);
    }
  }

  return normalizeAndCoalesceInputRects(allRects);
}

/** Scales logical DIP rectangles into X11 physical pixel rectangles using outward rounding. */
export function scaleRectsForX11(rects: readonly InputRect[], scaleFactor = 1): InputRect[] {
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  if (Math.abs(safeScale - 1) < 0.001) {
    return rects.map((r) => ({ ...r }));
  }
  return rects.map((r) => {
    const x1 = Math.floor(r.x * safeScale);
    const y1 = Math.floor(r.y * safeScale);
    const x2 = Math.ceil((r.x + r.width) * safeScale);
    const y2 = Math.ceil((r.y + r.height) * safeScale);
    return {
      x: x1,
      y: y1,
      width: Math.max(1, x2 - x1),
      height: Math.max(1, y2 - y1),
    };
  });
}

export function areInputRectListsEqual(a: readonly InputRect[], b: readonly InputRect[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (!ra || !rb) return false;
    if (ra.x !== rb.x || ra.y !== rb.y || ra.width !== rb.width || ra.height !== rb.height) {
      return false;
    }
  }
  return true;
}

/** X11 backend strictly issuing `XShapeCombineRectangles(..., ShapeInput /* 2 *\/, ...)`, NEVER `ShapeBounding`. */
export class X11ShapeInputBackend implements LinuxInputRegionBackend {
  readonly kind = "x11-shape-input" as const;
  readonly usesVisualSetShape = false as const;
  private readonly windowId: number;
  private readonly bridge: X11ShapeInputBridge | null;

  constructor(options: { windowId: number; bridge?: X11ShapeInputBridge | null }) {
    if (!Number.isSafeInteger(options.windowId) || options.windowId <= 0) {
      throw new Error(`Invalid X11 window ID for ShapeInput: ${String(options.windowId)}.`);
    }
    this.windowId = options.windowId;
    this.bridge = options.bridge ?? null;
  }

  applyInputRegion(rects: readonly InputRect[], scaleFactor = 1): Promise<boolean> | boolean {
    if (!this.bridge) return false;
    const physicalRects = scaleRectsForX11(rects, scaleFactor);
    return this.bridge.combineRectangles({
      windowId: this.windowId,
      destKind: X11_SHAPE_INPUT,
      xOff: 0,
      yOff: 0,
      rects: physicalRects,
      op: X11_SHAPE_SET,
      ordering: X11_ORDERING_UNSORTED,
    });
  }

  clearInputRegion(): Promise<boolean> | boolean {
    if (!this.bridge) return false;
    return this.bridge.clearInputShape(this.windowId, X11_SHAPE_INPUT);
  }

  dispose(): void {
    this.bridge?.dispose?.();
  }
}

/** Wayland backend targeting `wl_surface.set_input_region` in logical surface coordinates (zero visual clip). */
export class WaylandInputRegionBackend implements LinuxInputRegionBackend {
  readonly kind = "wayland-input-region" as const;
  readonly usesVisualSetShape = false as const;
  private readonly bridge: WaylandInputRegionBridge | null;

  constructor(options: { bridge?: WaylandInputRegionBridge | null } = {}) {
    this.bridge = options.bridge ?? null;
  }

  applyInputRegion(rects: readonly InputRect[]): Promise<boolean> | boolean {
    if (!this.bridge) return false;
    // Wayland `wl_surface.set_input_region` operates in surface-local logical coordinates.
    return this.bridge.setSurfaceInputRegion(rects.map((r) => ({ ...r })));
  }

  clearInputRegion(): Promise<boolean> | boolean {
    if (!this.bridge) return false;
    return this.bridge.setSurfaceInputRegion(null);
  }

  dispose(): void {
    this.bridge?.dispose?.();
  }
}

/** Safe fallback backend when no X11/Wayland input-region bridge is attached (never calls `setShape`). */
export class NoopInputRegionBackend implements LinuxInputRegionBackend {
  readonly kind = "noop" as const;
  readonly usesVisualSetShape = false as const;

  applyInputRegion(): boolean {
    return false;
  }

  clearInputRegion(): boolean {
    return false;
  }
}

export function createLinuxInputRegionBackend(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nativeWindowHandle?: Buffer | Uint8Array | null;
  x11WindowId?: number | null;
  x11Bridge?: X11ShapeInputBridge | null;
  waylandBridge?: WaylandInputRegionBridge | null;
}): LinuxInputRegionBackend {
  const kind = detectLinuxInputRegionBackendKind(options?.env, options?.platform);
  if (kind === "wayland-input-region") {
    return new WaylandInputRegionBackend({ bridge: options?.waylandBridge ?? null });
  }
  if (kind === "x11-shape-input") {
    const windowId =
      options?.x11WindowId ?? extractX11WindowIdFromHandle(options?.nativeWindowHandle);
    if (windowId !== null && windowId > 0) {
      return new X11ShapeInputBackend({ windowId, bridge: options?.x11Bridge ?? null });
    }
  }
  return new NoopInputRegionBackend();
}

export interface LinuxInputRegionControllerOptions {
  backend: LinuxInputRegionBackend;
  /** Minimum interval between compositor/X11 region commits; strictly clamped to `>= 100 ms`. */
  throttleMs?: number;
  now?: () => number;
}

/**
 * Throttled (`>= 100 ms`), deduplicated controller coordinating input-only Linux click-through
 * regions for `src/main/index.ts`.
 */
export class LinuxInputRegionController {
  private readonly backend: LinuxInputRegionBackend;
  private readonly throttleMs: number;
  private readonly now: () => number;
  private lastAppliedAt = Number.NEGATIVE_INFINITY;
  private lastRects: InputRect[] = [];
  private lastScaleFactor = 1;
  private fullPassThrough = false;
  private clearedToFullWindow = true;
  private appliedCount = 0;
  private skippedDuplicateCount = 0;
  private throttledCount = 0;
  private pendingUpdate: { rects: InputRect[]; scaleFactor: number } | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: LinuxInputRegionControllerOptions) {
    this.backend = options.backend;
    const requested = options.throttleMs ?? DEFAULT_INPUT_REGION_THROTTLE_MS;
    this.throttleMs = Math.max(
      MIN_INPUT_REGION_THROTTLE_MS,
      Number.isFinite(requested) ? Math.round(requested) : DEFAULT_INPUT_REGION_THROTTLE_MS,
    );
    this.now = options.now ?? (() => Date.now());
  }

  /** Computes generous padded silhouette rects and schedules a throttled input-only region commit. */
  updateFromSources(sources: LinuxInputRegionSources): InputRect[] {
    const rects = computePaddedInputRegion(sources);
    if (this.disposed || this.fullPassThrough) {
      return rects;
    }
    this.scheduleApply(rects, sources.scaleFactor ?? 1);
    return rects;
  }

  /**
   * Engages or disengages full click-through (empty input region `[]`, leaving visuals 100% intact).
   * When disabled, restores full-window pointer capture until the next `updateFromSources`.
   */
  setFullPassThrough(enabled: boolean): void {
    if (this.disposed) return;
    if (this.fullPassThrough === enabled && (!enabled || !this.clearedToFullWindow)) {
      return;
    }
    this.fullPassThrough = enabled;
    this.cancelPendingTimer();
    if (enabled) {
      this.commitNow([], this.lastScaleFactor);
    } else {
      this.clear();
    }
  }

  /** Restores full-window input acceptance (e.g. for solid-docked mode or hover lock). */
  clear(): void {
    if (this.disposed) return;
    this.cancelPendingTimer();
    this.fullPassThrough = false;
    if (this.clearedToFullWindow) return;
    this.clearedToFullWindow = true;
    this.lastRects = [];
    this.lastAppliedAt = this.now();
    this.appliedCount += 1;
    void Promise.resolve(this.backend.clearInputRegion()).catch(() => undefined);
  }

  /** Immediately flushes any pending throttled update (useful on drag end or tests). */
  flush(): void {
    if (this.disposed || !this.pendingUpdate) return;
    const next = this.pendingUpdate;
    this.cancelPendingTimer();
    this.commitNow(next.rects, next.scaleFactor);
  }

  diagnostics(): LinuxInputRegionDiagnostics {
    return {
      backendKind: this.backend.kind,
      usesVisualSetShape: false,
      throttleMs: this.throttleMs,
      fullPassThrough: this.fullPassThrough,
      clearedToFullWindow: this.clearedToFullWindow,
      appliedCount: this.appliedCount,
      skippedDuplicateCount: this.skippedDuplicateCount,
      throttledCount: this.throttledCount,
      lastRects: this.lastRects.map((r) => ({ ...r })),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancelPendingTimer();
    if (!this.clearedToFullWindow) {
      this.clearedToFullWindow = true;
      this.lastRects = [];
      void Promise.resolve(this.backend.clearInputRegion()).catch(() => undefined);
    }
    this.disposed = true;
    this.backend.dispose?.();
  }

  private cancelPendingTimer(): void {
    if (this.pendingTimer !== null) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingUpdate = null;
  }

  private scheduleApply(rects: InputRect[], scaleFactor: number): void {
    if (
      !this.clearedToFullWindow &&
      areInputRectListsEqual(rects, this.lastRects) &&
      Math.abs(scaleFactor - this.lastScaleFactor) < 0.001 &&
      this.pendingUpdate === null
    ) {
      this.skippedDuplicateCount += 1;
      return;
    }

    const elapsed = this.now() - this.lastAppliedAt;
    if (elapsed >= this.throttleMs) {
      this.cancelPendingTimer();
      this.commitNow(rects, scaleFactor);
      return;
    }

    this.throttledCount += 1;
    this.pendingUpdate = { rects, scaleFactor };
    if (this.pendingTimer === null) {
      const waitMs = Math.max(1, this.throttleMs - elapsed);
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null;
        const latest = this.pendingUpdate;
        this.pendingUpdate = null;
        if (!latest || this.disposed || this.fullPassThrough) return;
        if (
          !this.clearedToFullWindow &&
          areInputRectListsEqual(latest.rects, this.lastRects) &&
          Math.abs(latest.scaleFactor - this.lastScaleFactor) < 0.001
        ) {
          this.skippedDuplicateCount += 1;
          return;
        }
        this.commitNow(latest.rects, latest.scaleFactor);
      }, waitMs);
      this.pendingTimer.unref?.();
    }
  }

  private commitNow(rects: InputRect[], scaleFactor: number): void {
    this.lastAppliedAt = this.now();
    this.lastRects = rects.map((r) => ({ ...r }));
    this.lastScaleFactor = scaleFactor;
    this.clearedToFullWindow = false;
    this.appliedCount += 1;
    void Promise.resolve(this.backend.applyInputRegion(this.lastRects, scaleFactor)).catch(
      () => undefined,
    );
  }
}
