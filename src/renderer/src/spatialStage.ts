import type { Gesture } from "../../shared/gestures.ts";
import type { Mood } from "../../shared/ipc.ts";
import {
  computeMultiMonitorDock,
  DEFAULT_MODEL_FRAMING,
  type DisplayWorkArea,
  type DockEdge,
  type ModelFraming,
} from "../../shared/spatialStage.ts";

export * from "../../shared/spatialStage.ts";

/**
 * Phase 3.3 Tactile Embodied Presence Engine (Renderer).
 *
 * Pure TypeScript controllers (zero Node APIs, zero hard DOM dependency) powering:
 * 1. Optional window-top & taskbar sitting driven by active window geometry with
 *    smooth cursor-approach slide-aside and maximize fallback.
 * 2. Head-pat & poke tactile hitboxes with reaction + subtle audio cue hooks.
 * 3. VRM SpringBone & MMD Bullet wind physics modulation.
 * 4. Lightweight FFT/Goertzel music-reactive sway & beat onset input hook.
 * 5. Strict user-selectable FPS cap (`15 | 30 | 60`).
 */

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function finiteOr(v: unknown, fallback: number): number {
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
  const dt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, 0.25);
  const w = Math.max(0.5, omega);
  const diff = state.value - target;
  const temp = (state.velocity + w * diff) * dt;
  const decay = Math.exp(-w * dt);
  return {
    value: target + (diff + temp) * decay,
    velocity: (state.velocity - w * temp) * decay,
  };
}

// --- 1. Window-Top & Taskbar Tactile Sitting -------------------------------

export interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ActiveWindowGeometry {
  id: string;
  app: string;
  title?: string;
  rect: DesktopRect;
  maximized?: boolean;
  fullScreen?: boolean;
  minimized?: boolean;
}

export interface CursorPoint {
  x: number;
  y: number;
}

export type SittingMode = "off" | "window-top" | "taskbar" | "auto";
export type SittingAnchor = "window-top" | "taskbar" | "parked";

export interface SittingPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  anchor: SittingAnchor;
  seated: boolean;
  slideAsideOffsetPx: number;
  slidingAside: boolean;
  facingYawDeg: number;
  targetWindowId: string | null;
  displayId: string;
}

export interface TactileSittingOptions {
  mode?: SittingMode;
  companionSize?: { width: number; height: number };
  fallbackEdge?: DockEdge;
  cursorAvoidRadiusPx?: number;
  maxSlideAsidePx?: number;
  edgeMarginPx?: number;
  seatOverlapPx?: number;
  preferredWindowAnchorX?: number;
  smoothOmega?: number;
}

export interface SittingUpdateInput {
  displays: readonly DisplayWorkArea[];
  activeWindow?: ActiveWindowGeometry | null;
  cursor?: CursorPoint | null;
  taskbarRect?: DesktopRect | null;
}

function findDisplayForRect(
  displays: readonly DisplayWorkArea[],
  rect?: DesktopRect | null,
): DisplayWorkArea {
  const fallback: DisplayWorkArea =
    displays.find((d) => d.primary) ??
    displays[0] ?? {
      id: "default",
      x: 0,
      y: 0,
      width: 1920,
      height: 1040,
      primary: true,
      scaleFactor: 1,
    };
  if (!rect || displays.length === 0) return fallback;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let best = fallback;
  let bestDist = Infinity;
  for (const d of displays) {
    const clampedX = clamp(cx, d.x, d.x + d.width);
    const clampedY = clamp(cy, d.y, d.y + d.height);
    const dist = Math.hypot(cx - clampedX, cy - clampedY);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

/** True when an active window is explicitly maximized/fullscreen or fills the display workArea. */
export function isWindowMaximizedOnDisplay(
  win: ActiveWindowGeometry,
  display: DisplayWorkArea,
): boolean {
  if (win.maximized === true || win.fullScreen === true) return true;
  if (display.width <= 0 || display.height <= 0) return false;
  const widthRatio = win.rect.width / display.width;
  const heightRatio = win.rect.height / display.height;
  return widthRatio >= 0.94 && heightRatio >= 0.92;
}

/**
 * Computes optional window-top & taskbar sitting geometry driven by active window
 * rects, sliding smoothly aside when the cursor approaches or when the active window
 * maximizes/loses headroom.
 */
export class TactileSittingController {
  private mode: SittingMode;
  private companionSize: { width: number; height: number };
  private readonly fallbackEdge: DockEdge;
  private readonly cursorAvoidRadiusPx: number;
  private readonly maxSlideAsidePx: number;
  private readonly edgeMarginPx: number;
  private readonly seatOverlapPx: number;
  private readonly preferredWindowAnchorX: number;
  private readonly smoothOmega: number;

  private initialized = false;
  private xState: SmoothScalar = { value: 0, velocity: 0 };
  private yState: SmoothScalar = { value: 0, velocity: 0 };
  private slideState: SmoothScalar = { value: 0, velocity: 0 };
  private lastPlacement: SittingPlacement | null = null;

  constructor(options: TactileSittingOptions = {}) {
    this.mode = options.mode ?? "off";
    this.companionSize = {
      width: Math.max(120, Math.round(options.companionSize?.width ?? 280)),
      height: Math.max(160, Math.round(options.companionSize?.height ?? 430)),
    };
    this.fallbackEdge = options.fallbackEdge ?? "bottom-right";
    this.cursorAvoidRadiusPx = Math.max(40, options.cursorAvoidRadiusPx ?? 120);
    this.maxSlideAsidePx = Math.max(48, options.maxSlideAsidePx ?? 180);
    this.edgeMarginPx = Math.max(0, options.edgeMarginPx ?? 16);
    this.seatOverlapPx = Math.max(0, Math.min(80, options.seatOverlapPx ?? 28));
    this.preferredWindowAnchorX = clamp(options.preferredWindowAnchorX ?? 0.78, 0.15, 0.88);
    this.smoothOmega = Math.max(2, options.smoothOmega ?? 11);
  }

  getMode(): SittingMode {
    return this.mode;
  }

  setMode(mode: SittingMode): void {
    this.mode = mode;
  }

  setCompanionSize(width: number, height: number): void {
    this.companionSize = {
      width: Math.max(120, Math.round(finiteOr(width, this.companionSize.width))),
      height: Math.max(160, Math.round(finiteOr(height, this.companionSize.height))),
    };
  }

  reset(): void {
    this.initialized = false;
    this.xState = { value: 0, velocity: 0 };
    this.yState = { value: 0, velocity: 0 };
    this.slideState = { value: 0, velocity: 0 };
    this.lastPlacement = null;
  }

  currentPlacement(): SittingPlacement | null {
    return this.lastPlacement ? { ...this.lastPlacement } : null;
  }

  /** Evaluates the instantaneous unsmoothed target placement for the current desktop geometry. */
  computeTarget(input: SittingUpdateInput): SittingPlacement {
    const active = input.activeWindow ?? null;
    const display = findDisplayForRect(input.displays, active?.rect ?? null);
    const w = Math.min(this.companionSize.width, Math.max(120, display.width - this.edgeMarginPx * 2));
    const h = Math.min(this.companionSize.height, Math.max(160, display.height - this.edgeMarginPx));

    if (this.mode === "off") {
      const dock = computeMultiMonitorDock(
        input.displays,
        display.id,
        this.fallbackEdge,
        { width: w, height: h },
        this.edgeMarginPx,
      );
      return {
        x: dock.x,
        y: dock.y,
        width: dock.width,
        height: dock.height,
        anchor: "parked",
        seated: false,
        slideAsideOffsetPx: 0,
        slidingAside: false,
        facingYawDeg: dock.facingYawDeg,
        targetWindowId: null,
        displayId: dock.displayId,
      };
    }

    const minX = display.x + this.edgeMarginPx;
    const maxX = Math.max(minX, display.x + display.width - w - this.edgeMarginPx);
    const minY = display.y;
    const maxY = Math.max(minY, display.y + display.height - h);

    // Fullscreen windows always park cleanly off-center / non-intrusively rather than sitting atop them.
    if (active?.fullScreen) {
      const dock = computeMultiMonitorDock(
        input.displays,
        display.id,
        this.fallbackEdge,
        { width: w, height: h },
        this.edgeMarginPx,
      );
      return {
        x: dock.x,
        y: dock.y,
        width: dock.width,
        height: dock.height,
        anchor: "parked",
        seated: false,
        slideAsideOffsetPx: 0,
        slidingAside: false,
        facingYawDeg: dock.facingYawDeg,
        targetWindowId: active.id,
        displayId: dock.displayId,
      };
    }

    const activeUsable =
      active !== null &&
      active.minimized !== true &&
      active.rect.width >= 160 &&
      active.rect.height >= 120;
    const maximized = activeUsable && active ? isWindowMaximizedOnDisplay(active, display) : false;
    const topHeadroom = activeUsable && active ? active.rect.y - display.y : 0;
    const canSitOnWindowTop =
      (this.mode === "window-top" || this.mode === "auto") &&
      activeUsable &&
      !maximized &&
      topHeadroom >= Math.round(h * 0.35);

    let anchor: SittingAnchor;
    let baseX: number;
    let baseY: number;
    let targetWindowId: string | null;

    if (canSitOnWindowTop && active) {
      anchor = "window-top";
      targetWindowId = active.id;
      const winLeft = Math.max(minX, active.rect.x + 12);
      const winRight = Math.min(maxX, active.rect.x + active.rect.width - w - 12);
      const rawX = active.rect.x + active.rect.width * this.preferredWindowAnchorX - w / 2;
      baseX = winRight >= winLeft ? clamp(rawX, winLeft, winRight) : clamp(rawX, minX, maxX);
      baseY = clamp(active.rect.y - h + this.seatOverlapPx, minY, maxY);
    } else {
      anchor = "taskbar";
      targetWindowId = activeUsable && active ? active.id : null;
      const taskbarTopY =
        input.taskbarRect && input.taskbarRect.height > 0
          ? input.taskbarRect.y
          : display.y + display.height;
      const rawX =
        this.fallbackEdge.includes("left")
          ? minX
          : maxX;
      baseX = clamp(rawX, minX, maxX);
      baseY = clamp(taskbarTopY - h + this.seatOverlapPx, minY, maxY);
    }

    // Cursor proximity check: smoothly slide horizontally out of the cursor's path.
    let slideAsideOffsetPx = 0;
    let slidingAside = false;
    const cursor = input.cursor ?? null;
    if (cursor && Number.isFinite(cursor.x) && Number.isFinite(cursor.y)) {
      const nearestX = clamp(cursor.x, baseX, baseX + w);
      const nearestY = clamp(cursor.y, baseY, baseY + h);
      const dist = Math.hypot(cursor.x - nearestX, cursor.y - nearestY);
      if (dist < this.cursorAvoidRadiusPx) {
        const proximity = clamp(1 - dist / this.cursorAvoidRadiusPx, 0, 1);
        const desiredShift = Math.round(
          Math.max(w * 0.45, this.maxSlideAsidePx * (0.45 + 0.55 * proximity)),
        );
        const centerX = baseX + w / 2;
        const preferRight = cursor.x <= centerX;
        const roomRight = maxX - baseX;
        const roomLeft = baseX - minX;
        let dir = preferRight ? 1 : -1;
        if (dir > 0 && roomRight < desiredShift * 0.5 && roomLeft > roomRight) {
          dir = -1;
        } else if (dir < 0 && roomLeft < desiredShift * 0.5 && roomRight > roomLeft) {
          dir = 1;
        }
        const shiftedX = clamp(baseX + dir * desiredShift, minX, maxX);
        slideAsideOffsetPx = Math.round(shiftedX - baseX);
        slidingAside = Math.abs(slideAsideOffsetPx) >= 8;
      }
    }

    const finalX = Math.round(clamp(baseX + slideAsideOffsetPx, minX, maxX));
    const finalY = Math.round(baseY);
    const displayCenterX = display.x + display.width / 2;
    const facingYawDeg = finalX + w / 2 >= displayCenterX ? -14 : 14;

    return {
      x: finalX,
      y: finalY,
      width: w,
      height: h,
      anchor,
      seated: anchor === "window-top" || anchor === "taskbar",
      slideAsideOffsetPx,
      slidingAside,
      facingYawDeg,
      targetWindowId,
      displayId: display.id,
    };
  }

  /** Advances smooth spring position & slide-aside offset by `dtSec` seconds. */
  step(dtSec: number, input: SittingUpdateInput): SittingPlacement {
    const target = this.computeTarget(input);
    if (!this.initialized || dtSec <= 0) {
      this.initialized = true;
      this.xState = { value: target.x, velocity: 0 };
      this.yState = { value: target.y, velocity: 0 };
      this.slideState = { value: target.slideAsideOffsetPx, velocity: 0 };
      this.lastPlacement = target;
      return target;
    }

    this.xState = stepCriticallyDamped(this.xState, target.x, this.smoothOmega, dtSec);
    this.yState = stepCriticallyDamped(this.yState, target.y, this.smoothOmega, dtSec);
    this.slideState = stepCriticallyDamped(
      this.slideState,
      target.slideAsideOffsetPx,
      this.smoothOmega * 1.15,
      dtSec,
    );

    const smoothed: SittingPlacement = {
      ...target,
      x: Math.round(this.xState.value),
      y: Math.round(this.yState.value),
      slideAsideOffsetPx: Math.round(this.slideState.value),
      slidingAside: target.slidingAside || Math.abs(this.slideState.value) >= 8,
    };
    this.lastPlacement = smoothed;
    return smoothed;
  }
}

// --- 2. Head-Pat & Poke Tactile Hit/Touch Regions --------------------------

export type TouchRegion = "head" | "cheek" | "torso" | "none";
export type TouchInteractionKind = "head-pat" | "poke";

export interface NormalizedBox {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface TouchHitboxConfig {
  head: NormalizedBox;
  cheek: NormalizedBox;
  torso: NormalizedBox;
}

export const DEFAULT_TOUCH_HITBOXES: Readonly<TouchHitboxConfig> = {
  head: { xMin: 0.24, xMax: 0.76, yMin: 0.05, yMax: 0.28 },
  cheek: { xMin: 0.28, xMax: 0.72, yMin: 0.28, yMax: 0.39 },
  torso: { xMin: 0.2, xMax: 0.8, yMin: 0.39, yMax: 0.8 },
};

export interface TouchAudioCue {
  id: "soft-chime" | "happy-hum" | "gentle-boop" | "playful-squeak";
  pitchHz: number;
  durationMs: number;
  gain: number;
}

export interface TouchReactionEvent {
  kind: TouchInteractionKind;
  region: Exclude<TouchRegion, "none">;
  intensity: number;
  strokeCount: number;
  mood: Mood;
  gesture: Gesture;
  expression: { name: string; weight: number };
  audioCue: TouchAudioCue;
  headSquishDeg: number;
  timestampMs: number;
}

function inBox(x: number, y: number, box: NormalizedBox): boolean {
  return x >= box.xMin && x <= box.xMax && y >= box.yMin && y <= box.yMax;
}

/**
 * Tracks pointer contact across avatar touch regions (`head`, `cheek`, `torso`),
 * recognizing smooth horizontal head-pat rubs and quick pokes, and emitting
 * structured animation + subtle audio cue hooks.
 */
export class TactileTouchController {
  private readonly hitboxes: TouchHitboxConfig;
  private readonly patCooldownMs: number;
  private readonly pokeCooldownMs: number;
  private readonly reactionListeners = new Set<(event: TouchReactionEvent) => void>();
  private readonly audioListeners = new Set<(cue: TouchAudioCue, event: TouchReactionEvent) => void>();

  private activePointer: {
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastDxSign: number;
    downAtMs: number;
    startRegion: TouchRegion;
    headTravelX: number;
    directionReversals: number;
    patTriggeredInStroke: boolean;
  } | null = null;

  private lastPatAtMs = -Infinity;
  private lastPokeAtMs = -Infinity;
  private patStreak = 0;
  private pokeStreak = 0;

  constructor(
    options: {
      hitboxes?: Partial<TouchHitboxConfig>;
      patCooldownMs?: number;
      pokeCooldownMs?: number;
    } = {},
  ) {
    this.hitboxes = {
      head: options.hitboxes?.head ?? DEFAULT_TOUCH_HITBOXES.head,
      cheek: options.hitboxes?.cheek ?? DEFAULT_TOUCH_HITBOXES.cheek,
      torso: options.hitboxes?.torso ?? DEFAULT_TOUCH_HITBOXES.torso,
    };
    this.patCooldownMs = Math.max(100, options.patCooldownMs ?? 450);
    this.pokeCooldownMs = Math.max(80, options.pokeCooldownMs ?? 250);
  }

  onReaction(listener: (event: TouchReactionEvent) => void): () => void {
    this.reactionListeners.add(listener);
    return () => {
      this.reactionListeners.delete(listener);
    };
  }

  onAudioCue(listener: (cue: TouchAudioCue, event: TouchReactionEvent) => void): () => void {
    this.audioListeners.add(listener);
    return () => {
      this.audioListeners.delete(listener);
    };
  }

  /** Hit-tests normalized `[0..1]` canvas coordinates, compensating for framing zoom & pan. */
  hitTest(normX: number, normY: number, framing?: Partial<ModelFraming>): TouchRegion {
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) return "none";
    const scale = clamp(finiteOr(framing?.scale, DEFAULT_MODEL_FRAMING.scale), 0.45, 2.2);
    const offsetX = clamp(finiteOr(framing?.offsetX, DEFAULT_MODEL_FRAMING.offsetX), -0.6, 0.6);
    const offsetY = clamp(finiteOr(framing?.offsetY, DEFAULT_MODEL_FRAMING.offsetY), -0.6, 0.6);
    // Map viewport coords into model-normalized coords centered at (0.5, 0.5).
    const mx = (normX - 0.5 - offsetX * 0.5) / scale + 0.5;
    const my = (normY - 0.5 + offsetY * 0.5) / scale + 0.5;

    if (inBox(mx, my, this.hitboxes.head)) return "head";
    if (inBox(mx, my, this.hitboxes.cheek)) return "cheek";
    if (inBox(mx, my, this.hitboxes.torso)) return "torso";
    return "none";
  }

  onPointerDown(
    normX: number,
    normY: number,
    nowMs = Date.now(),
    framing?: Partial<ModelFraming>,
  ): TouchRegion {
    const region = this.hitTest(normX, normY, framing);
    this.activePointer = {
      startX: normX,
      startY: normY,
      lastX: normX,
      lastY: normY,
      lastDxSign: 0,
      downAtMs: nowMs,
      startRegion: region,
      headTravelX: 0,
      directionReversals: 0,
      patTriggeredInStroke: false,
    };
    return region;
  }

  onPointerMove(
    normX: number,
    normY: number,
    nowMs = Date.now(),
    framing?: Partial<ModelFraming>,
  ): TouchReactionEvent | null {
    const ptr = this.activePointer;
    if (!ptr) return null;
    const region = this.hitTest(normX, normY, framing);
    const dx = normX - ptr.lastX;
    ptr.lastX = normX;
    ptr.lastY = normY;

    if (region === "head" || (ptr.startRegion === "head" && region === "cheek")) {
      const absDx = Math.abs(dx);
      if (absDx >= 0.008) {
        ptr.headTravelX += absDx;
        const sign = dx > 0 ? 1 : -1;
        if (ptr.lastDxSign !== 0 && sign !== ptr.lastDxSign) {
          ptr.directionReversals += 1;
        }
        ptr.lastDxSign = sign;
      }
      const enoughPatMotion = ptr.headTravelX >= 0.14 || (ptr.headTravelX >= 0.08 && ptr.directionReversals >= 1);
      if (enoughPatMotion && nowMs - this.lastPatAtMs >= this.patCooldownMs) {
        ptr.patTriggeredInStroke = true;
        ptr.headTravelX = 0;
        ptr.directionReversals = 0;
        this.patStreak = nowMs - this.lastPatAtMs <= 3500 ? this.patStreak + 1 : 1;
        this.lastPatAtMs = nowMs;
        const intensity = clamp(0.55 + Math.min(3, this.patStreak - 1) * 0.15, 0.5, 1);
        const event: TouchReactionEvent = {
          kind: "head-pat",
          region: "head",
          intensity: Number(intensity.toFixed(3)),
          strokeCount: this.patStreak,
          mood: "happy",
          gesture: this.patStreak >= 3 ? "perk" : "nod",
          expression: { name: "happy", weight: Number(clamp(0.65 + intensity * 0.25, 0, 1).toFixed(3)) },
          audioCue: {
            id: this.patStreak >= 2 ? "happy-hum" : "soft-chime",
            pitchHz: 520 + Math.min(4, this.patStreak) * 35,
            durationMs: 140,
            gain: 0.08,
          },
          headSquishDeg: Number((4.5 + intensity * 3.5).toFixed(2)),
          timestampMs: nowMs,
        };
        this.emit(event);
        return event;
      }
    }
    return null;
  }

  onPointerUp(
    normX: number,
    normY: number,
    nowMs = Date.now(),
    framing?: Partial<ModelFraming>,
  ): TouchReactionEvent | null {
    const ptr = this.activePointer;
    this.activePointer = null;
    if (!ptr || ptr.patTriggeredInStroke) return null;

    const elapsedMs = Math.max(0, nowMs - ptr.downAtMs);
    const travel = Math.hypot(normX - ptr.startX, normY - ptr.startY);
    const region = this.hitTest(normX, normY, framing);
    const hitRegion = region !== "none" ? region : ptr.startRegion;
    if (hitRegion === "none") return null;
    if (elapsedMs > 340 || travel > 0.09) return null;
    if (nowMs - this.lastPokeAtMs < this.pokeCooldownMs) return null;

    this.pokeStreak = nowMs - this.lastPokeAtMs <= 3200 ? this.pokeStreak + 1 : 1;
    this.lastPokeAtMs = nowMs;
    const playfulEscalation = this.pokeStreak >= 3;
    const intensity = clamp(0.5 + Math.min(4, this.pokeStreak - 1) * 0.12, 0.5, 1);
    const mood: Mood =
      hitRegion === "cheek"
        ? playfulEscalation
          ? "smug"
          : "surprised"
        : hitRegion === "head"
          ? playfulEscalation
            ? "happy"
            : "surprised"
          : playfulEscalation
            ? "smug"
            : "excited";
    const gesture: Gesture = playfulEscalation ? "shake" : "perk";
    const event: TouchReactionEvent = {
      kind: "poke",
      region: hitRegion,
      intensity: Number(intensity.toFixed(3)),
      strokeCount: this.pokeStreak,
      mood,
      gesture,
      expression: {
        name: mood === "happy" ? "happy" : mood === "smug" ? "relaxed" : "surprised",
        weight: Number(clamp(0.55 + intensity * 0.35, 0, 1).toFixed(3)),
      },
      audioCue: {
        id: playfulEscalation ? "playful-squeak" : "gentle-boop",
        pitchHz: hitRegion === "cheek" ? 660 : hitRegion === "head" ? 580 : 480,
        durationMs: 95,
        gain: 0.07,
      },
      headSquishDeg: hitRegion === "head" ? 3.5 : hitRegion === "cheek" ? -4.0 : 2.0,
      timestampMs: nowMs,
    };
    this.emit(event);
    return event;
  }

  cancelPointer(): void {
    this.activePointer = null;
  }

  private emit(event: TouchReactionEvent): void {
    for (const listener of this.reactionListeners) {
      try {
        listener(event);
      } catch {
        // Isolate touch listener errors from render loop.
      }
    }
    for (const audioListener of this.audioListeners) {
      try {
        audioListener(event.audioCue, event);
      } catch {
        // Isolate audio listener errors from render loop.
      }
    }
  }
}

/** Plays a tiny optional WebAudio tactile chime in browser contexts; safely no-ops headless/Node. */
export function playSubtleTactileCue(cue: TouchAudioCue): boolean {
  const globalAudio = globalThis as unknown as {
    AudioContext?: new () => {
      currentTime: number;
      destination: unknown;
      createOscillator(): {
        type: string;
        frequency: { setValueAtTime(v: number, t: number): void };
        connect(dest: unknown): void;
        start(t: number): void;
        stop(t: number): void;
      };
      createGain(): {
        gain: {
          setValueAtTime(v: number, t: number): void;
          exponentialRampToValueAtTime(v: number, t: number): void;
        };
        connect(dest: unknown): void;
      };
      close?(): Promise<void>;
    };
  };
  if (typeof globalAudio.AudioContext !== "function") return false;
  try {
    const ctx = new globalAudio.AudioContext();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = cue.id === "soft-chime" || cue.id === "happy-hum" ? "sine" : "triangle";
    osc.frequency.setValueAtTime(clamp(cue.pitchHz, 120, 2400), now);
    gain.gain.setValueAtTime(clamp(cue.gain, 0.005, 0.2), now);
    const durSec = clamp(cue.durationMs / 1000, 0.03, 0.5);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durSec + 0.01);
    if (typeof setTimeout === "function") {
      setTimeout(() => {
        void ctx.close?.();
      }, Math.ceil(durSec * 1000) + 50);
    }
    return true;
  } catch {
    return false;
  }
}

// --- 3. VRM SpringBone & MMD Wind Physics Modulation -----------------------

export interface WindPhysicsConfig {
  enabled: boolean;
  /** Ambient breeze strength in `[0..2]`. */
  baseStrength: number;
  /** Intermittent gust amplitude in `[0..2]`. */
  gustStrength: number;
  /** Primary gust modulation frequency in Hz. */
  gustFrequencyHz: number;
  /** Horizontal breeze bearing in degrees (0 = +X right, 90 = +Z). */
  directionDeg: number;
  /** How strongly music/audio energy amplifies breeze `[0..1.5]`. */
  audioReactivity: number;
  /** How strongly avatar/window horizontal movement injects hair inertia `[0..1.5]`. */
  movementReactivity: number;
}

export const DEFAULT_WIND_PHYSICS: Readonly<WindPhysicsConfig> = {
  enabled: true,
  baseStrength: 0.25,
  gustStrength: 0.35,
  gustFrequencyHz: 0.22,
  directionDeg: 18,
  audioReactivity: 0.45,
  movementReactivity: 0.6,
};

export interface WindForceSample {
  /** World-space external force vector for VRM `VerletSpringSolver.step(...)`. */
  vector: [number, number, number];
  magnitude: number;
  /** Modulated gravity vector `[x, y, z]` for MMD Bullet `MultiPhysicsRuntime.setGravity(...)`. */
  mmdGravity: [number, number, number];
}

const MMD_BASE_GRAVITY_Y = -98;

/**
 * Generates smooth, bounded, multi-octave wind force vectors for both VRM
 * `VRMC_springBone` Verlet chains and MMD Bullet cloth/hair physics.
 */
export class WindPhysicsModulator {
  private config: WindPhysicsConfig;
  private elapsedSec = 0;
  private impulse: [number, number, number] = [0, 0, 0];

  constructor(config: Partial<WindPhysicsConfig> = {}) {
    this.config = {
      enabled: config.enabled ?? DEFAULT_WIND_PHYSICS.enabled,
      baseStrength: clamp(finiteOr(config.baseStrength, DEFAULT_WIND_PHYSICS.baseStrength), 0, 2),
      gustStrength: clamp(finiteOr(config.gustStrength, DEFAULT_WIND_PHYSICS.gustStrength), 0, 2),
      gustFrequencyHz: clamp(
        finiteOr(config.gustFrequencyHz, DEFAULT_WIND_PHYSICS.gustFrequencyHz),
        0.02,
        4,
      ),
      directionDeg: finiteOr(config.directionDeg, DEFAULT_WIND_PHYSICS.directionDeg),
      audioReactivity: clamp(
        finiteOr(config.audioReactivity, DEFAULT_WIND_PHYSICS.audioReactivity),
        0,
        1.5,
      ),
      movementReactivity: clamp(
        finiteOr(config.movementReactivity, DEFAULT_WIND_PHYSICS.movementReactivity),
        0,
        1.5,
      ),
    };
  }

  getConfig(): WindPhysicsConfig {
    return { ...this.config };
  }

  setConfig(patch: Partial<WindPhysicsConfig>): WindPhysicsConfig {
    if (typeof patch.enabled === "boolean") this.config.enabled = patch.enabled;
    if (patch.baseStrength !== undefined) {
      this.config.baseStrength = clamp(finiteOr(patch.baseStrength, this.config.baseStrength), 0, 2);
    }
    if (patch.gustStrength !== undefined) {
      this.config.gustStrength = clamp(finiteOr(patch.gustStrength, this.config.gustStrength), 0, 2);
    }
    if (patch.gustFrequencyHz !== undefined) {
      this.config.gustFrequencyHz = clamp(
        finiteOr(patch.gustFrequencyHz, this.config.gustFrequencyHz),
        0.02,
        4,
      );
    }
    if (patch.directionDeg !== undefined) {
      this.config.directionDeg = finiteOr(patch.directionDeg, this.config.directionDeg);
    }
    if (patch.audioReactivity !== undefined) {
      this.config.audioReactivity = clamp(
        finiteOr(patch.audioReactivity, this.config.audioReactivity),
        0,
        1.5,
      );
    }
    if (patch.movementReactivity !== undefined) {
      this.config.movementReactivity = clamp(
        finiteOr(patch.movementReactivity, this.config.movementReactivity),
        0,
        1.5,
      );
    }
    return this.getConfig();
  }

  /** Injects a transient burst (e.g. head pat, window slide-aside, or fast gesture). */
  injectImpulse(vx: number, vy = 0, vz = 0): void {
    this.impulse[0] = clamp(this.impulse[0] + finiteOr(vx, 0), -3, 3);
    this.impulse[1] = clamp(this.impulse[1] + finiteOr(vy, 0), -1.5, 1.5);
    this.impulse[2] = clamp(this.impulse[2] + finiteOr(vz, 0), -3, 3);
  }

  step(
    dtSec: number,
    options: { audioEnergy?: number; motionVelocityX?: number } = {},
  ): WindForceSample {
    const dt = clamp(finiteOr(dtSec, 0.016), 0, 0.25);
    this.elapsedSec += dt;
    const decay = Math.exp(-5.5 * dt);
    this.impulse[0] *= decay;
    this.impulse[1] *= decay;
    this.impulse[2] *= decay;

    if (!this.config.enabled) {
      return {
        vector: [0, 0, 0],
        magnitude: 0,
        mmdGravity: [0, MMD_BASE_GRAVITY_Y, 0],
      };
    }

    const rad = (this.config.directionDeg * Math.PI) / 180;
    const dirX = Math.cos(rad);
    const dirZ = Math.sin(rad);
    const omega = 2 * Math.PI * this.config.gustFrequencyHz;
    const gustWave =
      0.5 +
      0.35 * Math.sin(this.elapsedSec * omega) +
      0.15 * Math.sin(this.elapsedSec * omega * 2.37 + 1.1);
    const audioBoost = clamp(finiteOr(options.audioEnergy, 0), 0, 1) * this.config.audioReactivity;
    const scalar = this.config.baseStrength + this.config.gustStrength * gustWave + audioBoost;

    // Lateral inertia pushes hair opposite to horizontal movement velocity.
    const motionDragX =
      -clamp(finiteOr(options.motionVelocityX, 0), -4, 4) * this.config.movementReactivity * 0.4;
    const flutterY = Math.sin(this.elapsedSec * omega * 1.7 + 0.5) * scalar * 0.14;

    let fx = dirX * scalar + motionDragX + this.impulse[0];
    let fy = flutterY + this.impulse[1];
    let fz = dirZ * scalar + this.impulse[2];

    const mag = Math.hypot(fx, fy, fz);
    const maxMag = 3.5;
    if (mag > maxMag) {
      const s = maxMag / mag;
      fx *= s;
      fy *= s;
      fz *= s;
    }
    const finalMag = Math.hypot(fx, fy, fz);

    // Scale softly for MMD Bullet gravity units (~98 downward) while preserving stability.
    const mmdGravity: [number, number, number] = [
      Number(clamp(fx * 11, -35, 35).toFixed(3)),
      Number(clamp(MMD_BASE_GRAVITY_Y + fy * 8, -112, -82).toFixed(3)),
      Number(clamp(fz * 11, -35, 35).toFixed(3)),
    ];

    return {
      vector: [Number(fx.toFixed(4)), Number(fy.toFixed(4)), Number(fz.toFixed(4))],
      magnitude: Number(finalMag.toFixed(4)),
      mmdGravity,
    };
  }
}

// --- 4. Lightweight FFT Music-Reactive Sway / Dance Hook -------------------

export interface MusicReactiveConfig {
  enabled: boolean;
  sensitivity: number;
  maxSwayYawDeg: number;
  maxSwayRollDeg: number;
  maxBounceY: number;
  beatThreshold: number;
}

export const DEFAULT_MUSIC_REACTIVE: Readonly<MusicReactiveConfig> = {
  enabled: false,
  sensitivity: 1.0,
  maxSwayYawDeg: 8,
  maxSwayRollDeg: 5.5,
  maxBounceY: 0.025,
  beatThreshold: 1.32,
};

export interface MusicReactiveFrame {
  active: boolean;
  bassEnergy: number;
  midEnergy: number;
  trebleEnergy: number;
  overallEnergy: number;
  beatPulse: number;
  estimatedBpm: number;
  swayYawDeg: number;
  swayRollDeg: number;
  bounceOffsetY: number;
  headNodDeg: number;
}

/**
 * Lightweight Goertzel frequency-band probe for raw mono PCM buffers (zero external
 * FFT packages needed), returning normalized `[0..1]` bass, mid, and treble energies.
 */
export function computeSpectrumBandsFromPcm(
  pcm: ArrayLike<number>,
  sampleRateHz = 16_000,
): { bass: number; mid: number; treble: number } {
  const n = Math.min(pcm.length, 512);
  if (n < 16 || sampleRateHz <= 0) return { bass: 0, mid: 0, treble: 0 };

  const probeFreq = (freqHz: number): number => {
    if (freqHz <= 0 || freqHz >= sampleRateHz / 2) return 0;
    const k = Math.max(1, Math.round((n * freqHz) / sampleRateHz));
    const omega = (2 * Math.PI * k) / n;
    const coeff = 2 * Math.cos(omega);
    let sPrev = 0;
    let sPrev2 = 0;
    for (let i = 0; i < n; i += 1) {
      const sample = clamp(finiteOr(pcm[i], 0), -1, 1);
      // Hann window suppresses spectral leakage on short blocks.
      const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
      const s = sample * win + coeff * sPrev - sPrev2;
      sPrev2 = sPrev;
      sPrev = s;
    }
    const power = Math.max(0, sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2);
    return clamp(Math.sqrt(power) / (n * 0.25), 0, 1);
  };

  const bass = Math.max(probeFreq(80), probeFreq(140), probeFreq(200));
  const mid = Math.max(probeFreq(440), probeFreq(880), probeFreq(1500));
  const treble = Math.max(probeFreq(3000), probeFreq(5000));
  return {
    bass: Number(bass.toFixed(4)),
    mid: Number(mid.toFixed(4)),
    treble: Number(treble.toFixed(4)),
  };
}

/**
 * Lightweight music-reactive sway & beat-onset controller accepting either
 * WebAudio `AnalyserNode` frequency bins (`Uint8Array` `0..255` or `Float32Array` `0..1`)
 * or raw PCM audio frames, producing smooth bounded dance/sway motion cues.
 */
export class MusicReactiveController {
  private config: MusicReactiveConfig;
  private bass = 0;
  private mid = 0;
  private treble = 0;
  private energyEma = 0.08;
  private beatPulse = 0;
  private lastBeatAtMs = 0;
  private estimatedBpm = 112;
  private phaseRad = 0;
  private lastFeedAtMs = -Infinity;

  constructor(config: Partial<MusicReactiveConfig> = {}) {
    this.config = {
      enabled: config.enabled ?? DEFAULT_MUSIC_REACTIVE.enabled,
      sensitivity: clamp(finiteOr(config.sensitivity, DEFAULT_MUSIC_REACTIVE.sensitivity), 0.2, 2.5),
      maxSwayYawDeg: clamp(finiteOr(config.maxSwayYawDeg, DEFAULT_MUSIC_REACTIVE.maxSwayYawDeg), 0, 20),
      maxSwayRollDeg: clamp(finiteOr(config.maxSwayRollDeg, DEFAULT_MUSIC_REACTIVE.maxSwayRollDeg), 0, 15),
      maxBounceY: clamp(finiteOr(config.maxBounceY, DEFAULT_MUSIC_REACTIVE.maxBounceY), 0, 0.08),
      beatThreshold: clamp(finiteOr(config.beatThreshold, DEFAULT_MUSIC_REACTIVE.beatThreshold), 1.05, 2.5),
    };
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  setEnabled(on: boolean): void {
    this.config.enabled = on;
    if (!on) {
      this.bass = 0;
      this.mid = 0;
      this.treble = 0;
      this.beatPulse = 0;
    }
  }

  setConfig(patch: Partial<MusicReactiveConfig>): MusicReactiveConfig {
    if (typeof patch.enabled === "boolean") this.setEnabled(patch.enabled);
    if (patch.sensitivity !== undefined) {
      this.config.sensitivity = clamp(finiteOr(patch.sensitivity, this.config.sensitivity), 0.2, 2.5);
    }
    if (patch.maxSwayYawDeg !== undefined) {
      this.config.maxSwayYawDeg = clamp(finiteOr(patch.maxSwayYawDeg, this.config.maxSwayYawDeg), 0, 20);
    }
    if (patch.maxSwayRollDeg !== undefined) {
      this.config.maxSwayRollDeg = clamp(
        finiteOr(patch.maxSwayRollDeg, this.config.maxSwayRollDeg),
        0,
        15,
      );
    }
    if (patch.maxBounceY !== undefined) {
      this.config.maxBounceY = clamp(finiteOr(patch.maxBounceY, this.config.maxBounceY), 0, 0.08);
    }
    if (patch.beatThreshold !== undefined) {
      this.config.beatThreshold = clamp(
        finiteOr(patch.beatThreshold, this.config.beatThreshold),
        1.05,
        2.5,
      );
    }
    return { ...this.config };
  }

  /** Feeds FFT frequency magnitude bins (`Uint8Array` 0..255 or normalized `0..1` floats). */
  feedFrequencyBins(bins: ArrayLike<number>, nowMs = Date.now()): MusicReactiveFrame {
    if (!this.config.enabled || bins.length === 0) {
      return this.snapshot(false);
    }
    const isByteScale = bins instanceof Uint8Array || this.detectByteScale(bins);
    const scale = isByteScale ? 1 / 255 : 1;
    const len = bins.length;
    const bassEnd = Math.max(1, Math.floor(len * 0.18));
    const midEnd = Math.max(bassEnd + 1, Math.floor(len * 0.55));

    const avgBand = (start: number, end: number): number => {
      let sum = 0;
      let count = 0;
      for (let i = start; i < Math.min(len, end); i += 1) {
        sum += clamp(finiteOr(bins[i], 0) * scale, 0, 1);
        count += 1;
      }
      return count > 0 ? sum / count : 0;
    };

    const bass = clamp(avgBand(0, bassEnd) * this.config.sensitivity, 0, 1);
    const mid = clamp(avgBand(bassEnd, midEnd) * this.config.sensitivity, 0, 1);
    const treble = clamp(avgBand(midEnd, len) * this.config.sensitivity, 0, 1);
    this.ingestBands(bass, mid, treble, nowMs);
    return this.snapshot(this.overall() > 0.03);
  }

  /** Feeds raw mono PCM samples via lightweight Goertzel band analysis. */
  feedPcmSamples(
    pcm: ArrayLike<number>,
    sampleRateHz = 16_000,
    nowMs = Date.now(),
  ): MusicReactiveFrame {
    if (!this.config.enabled || pcm.length === 0) {
      return this.snapshot(false);
    }
    const bands = computeSpectrumBandsFromPcm(pcm, sampleRateHz);
    this.ingestBands(
      clamp(bands.bass * this.config.sensitivity, 0, 1),
      clamp(bands.mid * this.config.sensitivity, 0, 1),
      clamp(bands.treble * this.config.sensitivity, 0, 1),
      nowMs,
    );
    return this.snapshot(this.overall() > 0.03);
  }

  /** Advances sway oscillation and beat decay cleanly between audio updates. */
  step(dtSec: number, nowMs = Date.now()): MusicReactiveFrame {
    const dt = clamp(finiteOr(dtSec, 0.016), 0, 0.25);
    if (!this.config.enabled) return this.snapshot(false);

    // Decay energy if audio stream went quiet or stopped feeding.
    const stale = nowMs - this.lastFeedAtMs > 600;
    const decay = Math.exp(-(stale ? 5.5 : 2.2) * dt);
    this.bass *= decay;
    this.mid *= decay;
    this.treble *= decay;
    this.beatPulse *= Math.exp(-8.5 * dt);

    const beatsPerSec = clamp(this.estimatedBpm / 60, 1, 3.2);
    // Half-beat lateral sway feels like a gentle head/shoulder groove.
    this.phaseRad = (this.phaseRad + dt * Math.PI * beatsPerSec) % (Math.PI * 2);

    return this.snapshot(this.overall() > 0.03 || this.beatPulse > 0.05);
  }

  private detectByteScale(bins: ArrayLike<number>): boolean {
    const sampleCount = Math.min(bins.length, 32);
    for (let i = 0; i < sampleCount; i += 1) {
      if (finiteOr(bins[i], 0) > 1.05) return true;
    }
    return false;
  }

  private ingestBands(bass: number, mid: number, treble: number, nowMs: number): void {
    this.lastFeedAtMs = nowMs;
    this.bass = this.bass * 0.45 + bass * 0.55;
    this.mid = this.mid * 0.5 + mid * 0.5;
    this.treble = this.treble * 0.5 + treble * 0.5;

    const beatEnergy = bass * 0.72 + mid * 0.28;
    const minBeatGapMs = 240; // <= 250 BPM ceiling
    if (
      beatEnergy > 0.22 &&
      beatEnergy >= this.energyEma * this.config.beatThreshold &&
      nowMs - this.lastBeatAtMs >= minBeatGapMs
    ) {
      if (this.lastBeatAtMs > 0) {
        const gapMs = nowMs - this.lastBeatAtMs;
        if (gapMs >= 260 && gapMs <= 1200) {
          const instantBpm = 60_000 / gapMs;
          this.estimatedBpm = clamp(this.estimatedBpm * 0.75 + instantBpm * 0.25, 65, 190);
        }
      }
      this.lastBeatAtMs = nowMs;
      this.beatPulse = clamp(beatEnergy * 1.15, 0.35, 1);
    }
    this.energyEma = clamp(this.energyEma * 0.88 + beatEnergy * 0.12, 0.05, 0.95);
  }

  private overall(): number {
    return clamp(this.bass * 0.5 + this.mid * 0.35 + this.treble * 0.15, 0, 1);
  }

  private snapshot(active: boolean): MusicReactiveFrame {
    const overallEnergy = active ? this.overall() : 0;
    const swayDrive = active ? clamp(overallEnergy * 0.85 + this.beatPulse * 0.25, 0, 1) : 0;
    const swaySin = Math.sin(this.phaseRad);
    const swayYawDeg = swaySin * this.config.maxSwayYawDeg * swayDrive;
    const swayRollDeg = Math.cos(this.phaseRad) * this.config.maxSwayRollDeg * swayDrive;
    const bounceOffsetY = (this.beatPulse * 0.75 + this.bass * 0.25) * this.config.maxBounceY * (active ? 1 : 0);
    const headNodDeg = (this.beatPulse * 5.2 + this.bass * 2.4) * (active ? 1 : 0);

    return {
      active,
      bassEnergy: Number((active ? this.bass : 0).toFixed(4)),
      midEnergy: Number((active ? this.mid : 0).toFixed(4)),
      trebleEnergy: Number((active ? this.treble : 0).toFixed(4)),
      overallEnergy: Number(overallEnergy.toFixed(4)),
      beatPulse: Number((active ? this.beatPulse : 0).toFixed(4)),
      estimatedBpm: Math.round(this.estimatedBpm),
      swayYawDeg: Number(swayYawDeg.toFixed(3)),
      swayRollDeg: Number(swayRollDeg.toFixed(3)),
      bounceOffsetY: Number(bounceOffsetY.toFixed(5)),
      headNodDeg: Number(headNodDeg.toFixed(3)),
    };
  }
}

// --- 5. Strict User-Selectable FPS Cap (`15 | 30 | 60` + Opt-In `120 Hz` Policy) ---

export const STAGE_FPS_CAPS = [15, 30, 60] as const;
export type StageFpsCap = (typeof STAGE_FPS_CAPS)[number];
export const STAGE_EXTENDED_FPS_CAPS = [15, 30, 60, 120] as const;
export type ExtendedStageFpsCap = (typeof STAGE_EXTENDED_FPS_CAPS)[number];
export type StagePace = "lively" | "idle" | "asleep";
/**
 * How frames are spaced. `strict`: a frame only after a full `1000 / fps` ms since the last one (the
 * power-saving default; on a 144 Hz display it draws 48 of 60). `average`: the target rate on any
 * refresh, by carrying the fraction forward (G28, phase 7c).
 */
export type StageFramePacing = "strict" | "average";

/** How early a refresh may come and still count as due, in average pacing: under half a 240 Hz refresh. */
const AVERAGE_PACING_SLACK_MS = 2;

export interface HighRefreshPacingPolicyInput {
  requestedCap: number;
  /** Strictly opt-in (`false` by default) to unlock 120 Hz lively pacing. */
  allowHighRefresh120Hz?: boolean;
  /** Hard-clamps ceiling to `<= 60 Hz` whenever running on battery power. */
  onBattery?: boolean;
  /** Low-power thermal/battery saver mode (caps lively to 30 Hz, hard-clamps <= 60 Hz). */
  lowPower?: boolean;
  /** Hardware VRAM tier; `"8gb"` (or `"battery"`/`"low-power"`) hard-clamps `<= 60 Hz`. */
  vramTier?: string;
}

export interface HighRefreshPacingDecision {
  effectiveCap: ExtendedStageFpsCap;
  highRefreshAllowed: boolean;
  clampReason: "opt-in-disabled" | "battery-power" | "low-power" | "vram-tier-8gb" | null;
}

const BASE_PACE_FPS: Record<StagePace, number> = {
  lively: 60,
  idle: 20,
  asleep: 6,
};

const HIGH_REFRESH_PACE_FPS: Record<StagePace, number> = {
  lively: 120,
  idle: 20,
  asleep: 6,
};

const LOW_POWER_PACE_FPS: Record<StagePace, number> = {
  lively: 30,
  idle: 15,
  asleep: 4,
};

function isConstrainedVramTier(tier: string | undefined): boolean {
  if (typeof tier !== "string") return false;
  const norm = tier.trim().toLowerCase();
  return (
    norm === "8gb" ||
    norm === "8" ||
    norm === "battery" ||
    norm === "low-power" ||
    norm === "lowpower"
  );
}

/** Validates or snaps an arbitrary user/config value strictly into `15 | 30 | 60`. */
export function normalizeFpsCap(value: unknown, fallback: StageFpsCap = 60): StageFpsCap {
  if (value === 15 || value === 30 || value === 60) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 22) return 15;
    if (value <= 45) return 30;
    return 60;
  }
  return fallback;
}

/**
 * Resolves the effective FPS ceiling with opt-in 120 Hz support (`EM-6`), strictly
 * hard-clamping to `<= 60 Hz` whenever on battery power, low-power mode, or `8gb` VRAM tier.
 */
export function resolveEffectiveFpsCap(
  input: HighRefreshPacingPolicyInput,
): HighRefreshPacingDecision {
  const wants120 =
    typeof input.requestedCap === "number" &&
    Number.isFinite(input.requestedCap) &&
    input.requestedCap >= 90;

  if (!wants120) {
    return {
      effectiveCap: normalizeFpsCap(input.requestedCap, 60),
      highRefreshAllowed: false,
      clampReason: null,
    };
  }
  if (input.allowHighRefresh120Hz !== true) {
    return { effectiveCap: 60, highRefreshAllowed: false, clampReason: "opt-in-disabled" };
  }
  if (input.onBattery === true) {
    return { effectiveCap: 60, highRefreshAllowed: false, clampReason: "battery-power" };
  }
  if (input.lowPower === true) {
    return { effectiveCap: 60, highRefreshAllowed: false, clampReason: "low-power" };
  }
  if (isConstrainedVramTier(input.vramTier)) {
    return { effectiveCap: 60, highRefreshAllowed: false, clampReason: "vram-tier-8gb" };
  }
  return { effectiveCap: 120, highRefreshAllowed: true, clampReason: null };
}

/**
 * Deterministic strict frame-rate limiter enforcing the user-selected FPS ceiling
 * (`15 | 30 | 60`, or strictly opt-in `120 Hz` hard-clamped `<= 60 Hz` on battery / `8gb` VRAM)
 * across arbitrary host display refresh rates (60/120/144/240 Hz).
 */
export class StrictFrameRateLimiter {
  private cap: StageFpsCap;
  private lowPower: boolean;
  private highRefresh120Hz: boolean;
  private onBattery: boolean;
  private vramTier: string;
  private lastRenderedAtMs: number | null = null;
  private renderedCount = 0;
  private pacing: StageFramePacing;
  /** Average pacing: when the next frame is due, and the interval it was counted with. */
  private nextDueMs: number | null = null;
  private dueIntervalMs = 0;

  constructor(
    options: {
      cap?: StageFpsCap;
      lowPower?: boolean;
      highRefresh120Hz?: boolean;
      onBattery?: boolean;
      vramTier?: string;
      pacing?: StageFramePacing;
    } = {},
  ) {
    this.cap = normalizeFpsCap(options.cap, 60);
    this.pacing = options.pacing === "average" ? "average" : "strict";
    this.lowPower = options.lowPower ?? false;
    this.highRefresh120Hz = options.highRefresh120Hz === true;
    this.onBattery = options.onBattery === true;
    this.vramTier = options.vramTier ?? "desktop";
  }

  getCap(): StageFpsCap {
    return this.cap;
  }

  setCap(cap: StageFpsCap): StageFpsCap {
    this.cap = normalizeFpsCap(cap, this.cap);
    return this.cap;
  }

  isLowPower(): boolean {
    return this.lowPower;
  }

  setLowPower(on: boolean): void {
    this.lowPower = on;
  }

  isHighRefresh120HzEnabled(): boolean {
    return this.highRefresh120Hz;
  }

  /** Opt-in toggle for 120 Hz lively pacing (still hard-clamped <= 60 Hz on battery or 8gb VRAM). */
  setHighRefresh120Hz(enabled: boolean): HighRefreshPacingDecision {
    this.highRefresh120Hz = enabled === true;
    return this.getPacingPolicy();
  }

  isOnBattery(): boolean {
    return this.onBattery;
  }

  setBatteryPower(onBattery: boolean): HighRefreshPacingDecision {
    this.onBattery = onBattery === true;
    return this.getPacingPolicy();
  }

  getVramTier(): string {
    return this.vramTier;
  }

  setVramTier(vramTier: string): HighRefreshPacingDecision {
    this.vramTier = vramTier;
    return this.getPacingPolicy();
  }

  getPacingPolicy(): HighRefreshPacingDecision {
    const requestedCap = this.highRefresh120Hz && this.cap >= 60 ? 120 : this.cap;
    return resolveEffectiveFpsCap({
      requestedCap,
      allowHighRefresh120Hz: this.highRefresh120Hz,
      onBattery: this.onBattery,
      lowPower: this.lowPower,
      vramTier: this.vramTier,
    });
  }

  get renderedFrames(): number {
    return this.renderedCount;
  }

  getPacing(): StageFramePacing {
    return this.pacing;
  }

  /** The chosen pacing; it applies only while neither low power nor battery is on. */
  setPacing(pacing: StageFramePacing): StageFramePacing {
    this.pacing = pacing === "average" ? "average" : "strict";
    return this.pacing;
  }

  /** The pacing in force: average only when chosen and no power-saving state is on. */
  activePacing(): StageFramePacing {
    return this.pacing === "average" && !this.lowPower && !this.onBattery ? "average" : "strict";
  }

  reset(): void {
    this.lastRenderedAtMs = null;
    this.renderedCount = 0;
    this.nextDueMs = null;
  }

  /**
   * How long until the next frame may be drawn (0 when it already may). The stage sleeps this long
   * on its timer path in average pacing, so the frame is not refused for waking a little early.
   */
  msUntilNextFrame(nowMs: number, pace: StagePace): number {
    if (this.lastRenderedAtMs === null || !Number.isFinite(nowMs)) return 0;
    const intervalMs = 1000 / Math.max(1, this.effectiveFps(pace));
    if (this.activePacing() === "strict") {
      return Math.max(0, this.lastRenderedAtMs + intervalMs - nowMs);
    }
    return Math.max(0, this.averageDueMs(intervalMs) - AVERAGE_PACING_SLACK_MS - nowMs);
  }

  /**
   * When the next frame is due in average pacing. It counts on from the last due time while the
   * interval holds; a new interval (pace, cap, clamp) or a switch from strict counts from the last
   * frame drawn, so no change makes frames bunch up.
   */
  private averageDueMs(intervalMs: number): number {
    if (this.nextDueMs === null || this.dueIntervalMs !== intervalMs) {
      return (this.lastRenderedAtMs ?? 0) + intervalMs;
    }
    return this.nextDueMs;
  }

  /** Effective target FPS for the current pace, never exceeding the user's strict cap or hardware clamp. */
  effectiveFps(pace: StagePace): number {
    const policy = this.getPacingPolicy();
    const paceTable = this.lowPower
      ? LOW_POWER_PACE_FPS
      : policy.highRefreshAllowed
        ? HIGH_REFRESH_PACE_FPS
        : BASE_PACE_FPS;
    return Math.min(policy.effectiveCap, paceTable[pace]);
  }

  /**
   * Returns `true` iff enough wall/RAF time has elapsed to render a new frame without
   * exceeding `effectiveFps(pace)`.
   */
  shouldRender(nowMs: number, pace: StagePace): boolean {
    if (!Number.isFinite(nowMs)) return false;
    const fps = this.effectiveFps(pace);
    const minIntervalMs = 1000 / Math.max(1, fps);
    if (this.lastRenderedAtMs === null) {
      this.lastRenderedAtMs = nowMs;
      this.renderedCount += 1;
      this.nextDueMs = nowMs + minIntervalMs;
      this.dueIntervalMs = minIntervalMs;
      return true;
    }
    if (this.activePacing() === "average") {
      return this.shouldRenderAverage(nowMs, minIntervalMs);
    }
    // Strict: average pacing must count from here again if it is switched back on.
    this.nextDueMs = null;
    const elapsed = nowMs - this.lastRenderedAtMs;
    if (elapsed < minIntervalMs - 1e-3) {
      return false;
    }
    this.lastRenderedAtMs = nowMs;
    this.renderedCount += 1;
    return true;
  }

  /**
   * Average pacing: draw when within the slack of the due time, then move the due time on by one
   * interval, carrying the fraction. A frame a whole interval late (a stall) sets the next due time
   * from now instead, so missed frames are skipped rather than drawn in a burst.
   */
  private shouldRenderAverage(nowMs: number, intervalMs: number): boolean {
    // One frame per timestamp: after a late frame the next due time can sit within the slack of
    // now, and a timestamp that went backwards must wait, as strict pacing makes it.
    if (this.lastRenderedAtMs !== null && nowMs <= this.lastRenderedAtMs) return false;
    const dueMs = this.averageDueMs(intervalMs);
    if (nowMs < dueMs - AVERAGE_PACING_SLACK_MS) {
      this.nextDueMs = dueMs;
      this.dueIntervalMs = intervalMs;
      return false;
    }
    let nextDueMs = dueMs + intervalMs;
    if (nowMs >= nextDueMs) nextDueMs = nowMs + intervalMs;
    this.nextDueMs = nextDueMs;
    this.dueIntervalMs = intervalMs;
    this.lastRenderedAtMs = nowMs;
    this.renderedCount += 1;
    return true;
  }
}
