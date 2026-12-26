/**
 * Spatial Stage, Multi-Monitor Edge Docking, Procedural Room Presets,
 * Circadian / Screen-Ambient Lighting, and Opt-In Local Webcam Presence Tracking.
 *
 * Pure TypeScript shared safely between Electron main (`main/index.ts`), Chromium
 * renderer (`renderer/src/stage.ts`), and unit tests with zero `node:*` or DOM imports.
 */

export interface DisplayWorkArea {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
  primary?: boolean;
}

export type DockEdge =
  | "bottom-right"
  | "bottom-left"
  | "top-right"
  | "top-left"
  | "left-center"
  | "right-center";

export interface DockPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  displayId: string;
  edge: DockEdge;
  /** Suggested character torso/head yaw bias in degrees toward screen center. */
  facingYawDeg: number;
}

export function facingYawForEdge(edge: DockEdge): number {
  if (edge === "bottom-left" || edge === "top-left" || edge === "left-center") {
    return 14;
  }
  if (edge === "bottom-right" || edge === "top-right" || edge === "right-center") {
    return -14;
  }
  return 0;
}

/**
 * Places Astra's companion window along a specific edge or corner of any connected
 * display's work area, clamping window bounds strictly inside that monitor and
 * orienting the 3D character toward screen center.
 */
export function computeMultiMonitorDock(
  displays: readonly DisplayWorkArea[],
  targetDisplayId: string | null,
  edge: DockEdge,
  size: { width: number; height: number },
  margin = 20,
): DockPlacement {
  const chosen =
    (targetDisplayId ? displays.find((d) => d.id === targetDisplayId) : undefined) ??
    displays.find((d) => d.primary) ??
    displays[0] ?? {
      id: "default",
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      primary: true,
    };

  const w = Math.min(Math.max(120, Math.round(size.width)), Math.max(120, chosen.width - margin));
  const h = Math.min(Math.max(160, Math.round(size.height)), Math.max(160, chosen.height - margin));
  const leftX = chosen.x + margin;
  const rightX = chosen.x + chosen.width - w - margin;
  const topY = chosen.y + margin;
  const bottomY = chosen.y + chosen.height - h - margin;
  const midY = chosen.y + Math.round((chosen.height - h) / 2);

  let x: number;
  let y: number;
  switch (edge) {
    case "bottom-left":
      x = leftX;
      y = bottomY;
      break;
    case "top-left":
      x = leftX;
      y = topY;
      break;
    case "top-right":
      x = rightX;
      y = topY;
      break;
    case "left-center":
      x = leftX;
      y = midY;
      break;
    case "right-center":
      x = rightX;
      y = midY;
      break;
    case "bottom-right":
    default:
      x = rightX;
      y = bottomY;
      break;
  }

  return {
    x,
    y,
    width: w,
    height: h,
    displayId: chosen.id,
    edge,
    facingYawDeg: facingYawForEdge(edge),
  };
}

/**
 * Snaps dragged window bounds to the nearest monitor corner/edge when within
 * `snapThresholdPx` across multi-monitor work areas. Returns null when far from edges.
 */
export function snapBoundsToMonitorEdge(
  bounds: { x: number; y: number; width: number; height: number },
  displays: readonly DisplayWorkArea[],
  snapThresholdPx = 36,
  margin = 16,
): DockPlacement | null {
  if (displays.length === 0) return null;
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;

  let bestDisplay = displays[0];
  let bestDist = Infinity;
  for (const d of displays) {
    const clampedX = Math.max(d.x, Math.min(d.x + d.width, cx));
    const clampedY = Math.max(d.y, Math.min(d.y + d.height, cy));
    const dist = Math.hypot(cx - clampedX, cy - clampedY);
    if (dist < bestDist) {
      bestDist = dist;
      bestDisplay = d;
    }
  }
  if (!bestDisplay) return null;

  const nearLeft = Math.abs(bounds.x - (bestDisplay.x + margin)) <= snapThresholdPx || bounds.x < bestDisplay.x + margin;
  const nearRight =
    Math.abs(bounds.x + bounds.width - (bestDisplay.x + bestDisplay.width - margin)) <=
      snapThresholdPx || bounds.x + bounds.width > bestDisplay.x + bestDisplay.width - margin;
  const nearTop = Math.abs(bounds.y - (bestDisplay.y + margin)) <= snapThresholdPx || bounds.y < bestDisplay.y + margin;
  const nearBottom =
    Math.abs(bounds.y + bounds.height - (bestDisplay.y + bestDisplay.height - margin)) <=
      snapThresholdPx || bounds.y + bounds.height > bestDisplay.y + bestDisplay.height - margin;

  let edge: DockEdge | null = null;
  if (nearRight && nearBottom) edge = "bottom-right";
  else if (nearLeft && nearBottom) edge = "bottom-left";
  else if (nearRight && nearTop) edge = "top-right";
  else if (nearLeft && nearTop) edge = "top-left";
  else if (nearRight) edge = "right-center";
  else if (nearLeft) edge = "left-center";

  if (!edge) return null;
  return computeMultiMonitorDock(
    displays,
    bestDisplay.id,
    edge,
    { width: bounds.width, height: bounds.height },
    margin,
  );
}

// --- Procedural 3D Desk / Room Scene Presets ------------------------------

export type RoomScenePreset = "none" | "cozy-desk" | "command-bridge" | "minimal-studio";

export interface RoomSceneSpec {
  id: RoomScenePreset;
  label: string;
  backdropColor: readonly [number, number, number, number];
  floorColor: readonly [number, number, number];
  deskColor: readonly [number, number, number];
  accentColor: readonly [number, number, number];
}

export const ROOM_SCENE_SPECS: Record<RoomScenePreset, RoomSceneSpec> = {
  none: {
    id: "none",
    label: "Transparent Overlay (No Room)",
    backdropColor: [0, 0, 0, 0],
    floorColor: [0.1, 0.1, 0.12],
    deskColor: [0.2, 0.18, 0.16],
    accentColor: [0.35, 0.78, 0.96],
  },
  "cozy-desk": {
    id: "cozy-desk",
    label: "Cozy Study Desk",
    backdropColor: [0.11, 0.1, 0.14, 1],
    floorColor: [0.22, 0.17, 0.14],
    deskColor: [0.46, 0.31, 0.21],
    accentColor: [0.98, 0.76, 0.42],
  },
  "command-bridge": {
    id: "command-bridge",
    label: "Orbital Command Bridge",
    backdropColor: [0.06, 0.09, 0.16, 1],
    floorColor: [0.1, 0.14, 0.22],
    deskColor: [0.18, 0.22, 0.31],
    accentColor: [0.26, 0.82, 0.98],
  },
  "minimal-studio": {
    id: "minimal-studio",
    label: "Soft Minimal Studio",
    backdropColor: [0.16, 0.18, 0.24, 1],
    floorColor: [0.24, 0.26, 0.32],
    deskColor: [0.74, 0.75, 0.78],
    accentColor: [0.95, 0.56, 0.72],
  },
};

// --- Circadian Time-of-Day & Screen-Ambient Dynamic Lighting -------------

export type DayPeriod =
  | "night"
  | "dawn"
  | "morning"
  | "midday"
  | "golden-hour"
  | "dusk"
  | "evening";

export interface StageLightingState {
  skyColor: [number, number, number];
  groundColor: [number, number, number];
  sunColor: [number, number, number];
  sunDirection: [number, number, number];
  skyIntensity: number;
  sunIntensity: number;
  ambientColor: [number, number, number];
  period: DayPeriod;
}

interface LightingKeyframe {
  hour: number;
  period: DayPeriod;
  skyColor: readonly [number, number, number];
  groundColor: readonly [number, number, number];
  sunColor: readonly [number, number, number];
  sunDirection: readonly [number, number, number];
  skyIntensity: number;
  sunIntensity: number;
  ambientColor: readonly [number, number, number];
}

const LIGHTING_KEYFRAMES: readonly LightingKeyframe[] = [
  {
    hour: 0,
    period: "night",
    skyColor: [0.42, 0.52, 0.82],
    groundColor: [0.14, 0.16, 0.28],
    sunColor: [0.58, 0.7, 0.98],
    sunDirection: [-0.3, -0.8, 0.8],
    skyIntensity: 0.28,
    sunIntensity: 0.45,
    ambientColor: [0.3, 0.36, 0.5],
  },
  {
    hour: 6,
    period: "dawn",
    skyColor: [0.95, 0.68, 0.62],
    groundColor: [0.32, 0.24, 0.28],
    sunColor: [1.0, 0.74, 0.54],
    sunDirection: [-0.8, -0.45, 0.75],
    skyIntensity: 0.36,
    sunIntensity: 0.72,
    ambientColor: [0.48, 0.42, 0.44],
  },
  {
    hour: 9,
    period: "morning",
    skyColor: [0.88, 0.94, 1.0],
    groundColor: [0.36, 0.38, 0.42],
    sunColor: [1.0, 0.95, 0.88],
    sunDirection: [-0.4, -0.9, 0.85],
    skyIntensity: 0.42,
    sunIntensity: 0.88,
    ambientColor: [0.52, 0.54, 0.56],
  },
  {
    hour: 13,
    period: "midday",
    skyColor: [0.96, 0.98, 1.0],
    groundColor: [0.42, 0.44, 0.46],
    sunColor: [1.0, 0.99, 0.96],
    sunDirection: [0.15, -1.0, 0.9],
    skyIntensity: 0.46,
    sunIntensity: 0.94,
    ambientColor: [0.56, 0.57, 0.58],
  },
  {
    hour: 17.5,
    period: "golden-hour",
    skyColor: [1.0, 0.78, 0.56],
    groundColor: [0.38, 0.27, 0.24],
    sunColor: [1.0, 0.68, 0.42],
    sunDirection: [0.75, -0.5, 0.8],
    skyIntensity: 0.38,
    sunIntensity: 0.82,
    ambientColor: [0.52, 0.44, 0.38],
  },
  {
    hour: 20,
    period: "dusk",
    skyColor: [0.62, 0.54, 0.86],
    groundColor: [0.22, 0.18, 0.3],
    sunColor: [0.76, 0.66, 0.96],
    sunDirection: [0.6, -0.65, 0.85],
    skyIntensity: 0.32,
    sunIntensity: 0.6,
    ambientColor: [0.38, 0.36, 0.48],
  },
  {
    hour: 22.5,
    period: "evening",
    skyColor: [0.46, 0.54, 0.82],
    groundColor: [0.16, 0.18, 0.28],
    sunColor: [0.62, 0.72, 0.98],
    sunDirection: [0.3, -0.8, 0.85],
    skyIntensity: 0.29,
    sunIntensity: 0.5,
    ambientColor: [0.32, 0.36, 0.48],
  },
];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/** Computes smooth circadian lighting parameters from a `Date` or fractional hour `[0..24)`. */
export function computeTimeOfDayLighting(hourOrDate: number | Date = new Date()): StageLightingState {
  const rawHour =
    hourOrDate instanceof Date
      ? hourOrDate.getHours() + hourOrDate.getMinutes() / 60
      : hourOrDate;
  const hour = ((rawHour % 24) + 24) % 24;

  let prev = LIGHTING_KEYFRAMES[LIGHTING_KEYFRAMES.length - 1] ?? LIGHTING_KEYFRAMES[0];
  let next = LIGHTING_KEYFRAMES[0];
  let span = 24 - (prev?.hour ?? 0) + (next?.hour ?? 0);
  let offset = hour >= (prev?.hour ?? 0) ? hour - (prev?.hour ?? 0) : 24 - (prev?.hour ?? 0) + hour;

  for (let i = 0; i < LIGHTING_KEYFRAMES.length - 1; i += 1) {
    const a = LIGHTING_KEYFRAMES[i];
    const b = LIGHTING_KEYFRAMES[i + 1];
    if (a && b && hour >= a.hour && hour < b.hour) {
      prev = a;
      next = b;
      span = b.hour - a.hour;
      offset = hour - a.hour;
      break;
    }
  }
  const t = span > 0 ? Math.max(0, Math.min(1, offset / span)) : 0;
  const p = prev ?? LIGHTING_KEYFRAMES[0];
  const n = next ?? LIGHTING_KEYFRAMES[0];
  if (!p || !n) {
    return {
      skyColor: [1, 1, 1],
      groundColor: [0.3, 0.3, 0.3],
      sunColor: [1, 1, 1],
      sunDirection: [0.4, -1, 1],
      skyIntensity: 0.35,
      sunIntensity: 0.85,
      ambientColor: [0.5, 0.5, 0.5],
      period: "midday",
    };
  }

  return {
    skyColor: lerp3(p.skyColor, n.skyColor, t),
    groundColor: lerp3(p.groundColor, n.groundColor, t),
    sunColor: lerp3(p.sunColor, n.sunColor, t),
    sunDirection: lerp3(p.sunDirection, n.sunDirection, t),
    skyIntensity: lerp(p.skyIntensity, n.skyIntensity, t),
    sunIntensity: lerp(p.sunIntensity, n.sunIntensity, t),
    ambientColor: lerp3(p.ambientColor, n.ambientColor, t),
    period: t < 0.65 ? p.period : n.period,
  };
}

/** Computes perceptually normalized average RGB `[0..1]` from downscaled RGB/RGBA screen buffer. */
export function sampleAmbientScreenColor(
  pixels: Uint8Array,
  channels: 3 | 4 = 4,
): [number, number, number] {
  if (pixels.length < channels) return [0.5, 0.5, 0.5];
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let i = 0; i + channels - 1 < pixels.length; i += channels) {
    rSum += pixels[i] ?? 0;
    gSum += pixels[i + 1] ?? 0;
    bSum += pixels[i + 2] ?? 0;
    count += 1;
  }
  if (count === 0) return [0.5, 0.5, 0.5];
  return [
    Math.min(1, Math.max(0, rSum / (count * 255))),
    Math.min(1, Math.max(0, gSum / (count * 255))),
    Math.min(1, Math.max(0, bSum / (count * 255))),
  ];
}

/** Blends sampled desktop screen ambient color gently onto a base lighting state without washing out skin tones. */
export function blendAmbientScreenLighting(
  base: StageLightingState,
  screenRgb: readonly [number, number, number],
  strength = 0.45,
): StageLightingState {
  const s = Math.max(0, Math.min(0.8, strength));
  const clampRgb = (v: number): number => Math.max(0.18, Math.min(1, v));
  const tint: [number, number, number] = [
    clampRgb(screenRgb[0]),
    clampRgb(screenRgb[1]),
    clampRgb(screenRgb[2]),
  ];
  return {
    ...base,
    skyColor: lerp3(base.skyColor, tint, s * 0.7),
    sunColor: lerp3(base.sunColor, tint, s * 0.55),
    ambientColor: lerp3(base.ambientColor, tint, s * 0.8),
  };
}

// --- Opt-In Local Webcam Presence & Gaze Detection -----------------------

export interface WebcamPresenceSample {
  brightness: number;
  motionScore: number;
  detected: boolean;
  /** Estimated user head/activity direction on screen in `[-1, 1]`. */
  gazeTarget: { x: number; y: number } | null;
}

/**
 * Analyzes a tiny downscaled grayscale webcam frame strictly in memory.
 * Detects user presence and computes a smooth gaze target centroid without
 * ever storing images or invoking external cloud vision services.
 */
export function analyzeWebcamPresenceFrame(
  currLuma: Uint8Array,
  prevLuma: Uint8Array | null,
  width: number,
  height: number,
  motionThreshold = 0.035,
): WebcamPresenceSample {
  const total = Math.min(currLuma.length, width * height);
  if (total <= 0 || width <= 0 || height <= 0) {
    return { brightness: 0, motionScore: 0, detected: false, gazeTarget: null };
  }

  let lumaSum = 0;
  let diffSum = 0;
  let weightSum = 0;
  let weightedX = 0;
  let weightedY = 0;

  for (let i = 0; i < total; i += 1) {
    const val = currLuma[i] ?? 0;
    lumaSum += val;
    if (prevLuma && prevLuma.length === currLuma.length) {
      const diff = Math.abs(val - (prevLuma[i] ?? val)) / 255;
      diffSum += diff;
      if (diff > motionThreshold) {
        const px = i % width;
        const py = Math.floor(i / width);
        weightSum += diff;
        weightedX += (width > 1 ? (px / (width - 1)) * 2 - 1 : 0) * diff;
        weightedY += (height > 1 ? 1 - (py / (height - 1)) * 2 : 0) * diff;
      }
    }
  }

  const brightness = lumaSum / (total * 255);
  const motionScore = prevLuma && prevLuma.length === currLuma.length ? diffSum / total : 0;

  // Fallback silhouette centroid when user sits still in well-lit desk frame.
  let gazeTarget: { x: number; y: number } | null = null;
  if (weightSum > 0.05) {
    // Mirror X because typical webcams face the user (motion on camera right is user left).
    gazeTarget = {
      x: Math.max(-1, Math.min(1, -(weightedX / weightSum))),
      y: Math.max(-1, Math.min(1, weightedY / weightSum)),
    };
  }

  const detected = brightness >= 0.06 && (motionScore >= motionThreshold * 0.5 || prevLuma === null);
  return { brightness, motionScore, detected, gazeTarget };
}

export interface PresenceUpdate {
  enabled: boolean;
  present: boolean;
  action: "wake" | "sleep" | "none";
  gazeTarget: { x: number; y: number } | null;
  motionScore: number;
}

/**
 * Stateful hysteresis tracker for opt-in local webcam presence detection (`enabled: false` default).
 * Wakes the companion when active presence resumes and sleeps cleanly after sustained absence.
 */
export class PresenceTracker {
  private _enabled = false;
  private _present = false;
  private prevLuma: Uint8Array | null = null;
  private lastMotionAtMs = 0;
  private firstDetectedAtMs: number | null = null;
  private readonly presentConfirmMs: number;
  private readonly awayTimeoutMs: number;
  private readonly motionThreshold: number;

  constructor(
    options: {
      enabled?: boolean;
      presentConfirmMs?: number;
      awayTimeoutMs?: number;
      motionThreshold?: number;
    } = {},
  ) {
    this._enabled = options.enabled ?? false;
    this.presentConfirmMs = Math.max(0, options.presentConfirmMs ?? 400);
    this.awayTimeoutMs = Math.max(500, options.awayTimeoutMs ?? 45_000);
    this.motionThreshold = Math.max(0.005, options.motionThreshold ?? 0.035);
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get present(): boolean {
    return this._present;
  }

  setEnabled(on: boolean): void {
    this._enabled = on;
    if (!on) {
      this._present = false;
      this.prevLuma = null;
      this.lastMotionAtMs = 0;
      this.firstDetectedAtMs = null;
    }
  }

  processFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs = Date.now(),
  ): PresenceUpdate {
    if (!this._enabled) {
      return {
        enabled: false,
        present: false,
        action: "none",
        gazeTarget: null,
        motionScore: 0,
      };
    }

    const sample = analyzeWebcamPresenceFrame(
      luma,
      this.prevLuma,
      width,
      height,
      this.motionThreshold,
    );
    this.prevLuma = new Uint8Array(luma);

    let action: PresenceUpdate["action"] = "none";
    const activeMotion = sample.brightness >= 0.06 && sample.motionScore >= this.motionThreshold * 0.5;
    if (activeMotion) {
      this.lastMotionAtMs = nowMs;
      if (this.firstDetectedAtMs === null) {
        this.firstDetectedAtMs = nowMs;
      }
      if (!this._present && nowMs - this.firstDetectedAtMs >= this.presentConfirmMs) {
        this._present = true;
        action = "wake";
      }
    } else if (sample.brightness < 0.05 || (this.lastMotionAtMs > 0 && nowMs - this.lastMotionAtMs >= this.awayTimeoutMs)) {
      this.firstDetectedAtMs = null;
      if (this._present) {
        this._present = false;
        action = "sleep";
      }
    }

    return {
      enabled: true,
      present: this._present,
      action,
      gazeTarget: this._present ? sample.gazeTarget : null,
      motionScore: sample.motionScore,
    };
  }
}

// --- Per-Model Avatar Framing, Ergonomics & Multi-Monitor Visibility ---

export interface ModelFraming {
  scale: number;
  offsetX: number;
  offsetY: number;
  rimLight: number;
  outlineThickness: number;
}

export const DEFAULT_MODEL_FRAMING: Readonly<ModelFraming> = {
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  rimLight: 1,
  outlineThickness: 1,
};

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

/** Clamps untrusted/stored per-model framing overrides to ergonomic bounds. */
export function clampModelFraming(raw: Partial<ModelFraming> | null | undefined): ModelFraming {
  return {
    scale: clampFinite(raw?.scale, 0.45, 2.2, DEFAULT_MODEL_FRAMING.scale),
    offsetX: clampFinite(raw?.offsetX, -0.6, 0.6, DEFAULT_MODEL_FRAMING.offsetX),
    offsetY: clampFinite(raw?.offsetY, -0.6, 0.6, DEFAULT_MODEL_FRAMING.offsetY),
    rimLight: clampFinite(raw?.rimLight, 0.4, 1.8, DEFAULT_MODEL_FRAMING.rimLight),
    outlineThickness: clampFinite(
      raw?.outlineThickness,
      0,
      2.5,
      DEFAULT_MODEL_FRAMING.outlineThickness,
    ),
  };
}

/** Computes next zoom scale from a mouse-wheel event (scrolling up zooms in). */
export function computeWheelZoom(currentScale: number, deltaY: number): number {
  const safeScale = clampFinite(currentScale, 0.45, 2.2, 1);
  if (!Number.isFinite(deltaY) || deltaY === 0) return safeScale;
  const clampedDelta = Math.max(-240, Math.min(240, deltaY));
  const factor = Math.exp(-clampedDelta * 0.0016);
  return Math.max(0.45, Math.min(2.2, safeScale * factor));
}

/** Computes next normalized framing offset from pointer drag pixel deltas. */
export function computeDragPan(
  current: { offsetX: number; offsetY: number },
  dxPx: number,
  dyPx: number,
  canvasHeight: number,
  scale: number,
): { offsetX: number; offsetY: number } {
  const h = Math.max(120, Number.isFinite(canvasHeight) ? canvasHeight : 430);
  const s = clampFinite(scale, 0.45, 2.2, 1);
  const stepX = (Number.isFinite(dxPx) ? dxPx : 0) / (h * s);
  const stepY = -(Number.isFinite(dyPx) ? dyPx : 0) / (h * s);
  return {
    offsetX: clampFinite(current.offsetX + stepX, -0.6, 0.6, 0),
    offsetY: clampFinite(current.offsetY + stepY, -0.6, 0.6, 0),
  };
}

/**
 * Where she stands on her stage, in CSS pixels of the 280 x 430 stage: every character, whatever
 * its height in the file, is drawn `bodyHeight` tall with the feet `feet` above the lower edge,
 * which is the middle of the ring under her.
 */
export const STAGE_FRAME = {
  width: 280,
  height: 430,
  bodyHeight: 232,
  /** On her ring, clear above the plate that says what she is doing (style.css). */
  feet: 56,
  /** Kept free over her head when she is zoomed larger than the stage. */
  headroom: 12,
} as const;

const FEET = STAGE_FRAME.feet / STAGE_FRAME.height;
const HEADROOM = STAGE_FRAME.headroom / STAGE_FRAME.height;
const BODY = STAGE_FRAME.bodyHeight / STAGE_FRAME.height;

/**
 * A character's height in the units of its file, whatever those are: an MMD model is about 20 tall,
 * one in metres 1.7, and a small figure in metres less than 1.
 */
export function modelHeight(height: number): number {
  return Number.isFinite(height) && height > 0 ? height : 20;
}

/**
 * What the stage shows, in units of the height it shows at zoom 1, measured up from her feet and
 * sideways from her middle. Zooming keeps the feet on the ring until her head would leave the
 * stage; from there on her head stays and the feet go. `body` is her height in these units.
 */
function framedView(framing: ModelFraming, body: number): { size: number; bottom: number; centerX: number } {
  const size = 1 / framing.scale;
  const standing = -FEET * size;
  const headShown = body - (1 - HEADROOM) * size;
  return {
    size,
    bottom: Math.max(standing, headShown) - framing.offsetY,
    centerX: -framing.offsetX,
  };
}

/** Computes camera position/target for any bounding box and per-model framing overrides. */
export function computeFramedCamera(
  bounds: { centerX: number; centerY: number; height: number; width?: number },
  fovRad: number,
  framing: ModelFraming,
): {
  position: [number, number, number];
  target: [number, number, number];
  minZ: number;
  maxZ: number;
} {
  const safeFraming = clampModelFraming(framing);
  const safeHeight = modelHeight(bounds.height);
  const safeFov = Math.max(0.05, Number.isFinite(fovRad) ? fovRad : (20 * Math.PI) / 180);
  const safeWidth = bounds.width !== undefined && Number.isFinite(bounds.width) ? bounds.width : 0;
  // A character wider than the stage at the usual size (wings, a long tail) is drawn smaller.
  const unit = Math.max(safeHeight / BODY, (safeWidth * STAGE_FRAME.height) / STAGE_FRAME.width);
  const view = framedView(safeFraming, safeHeight / unit);
  const feetY = (Number.isFinite(bounds.centerY) ? bounds.centerY : 10) - safeHeight / 2;
  const targetX = (Number.isFinite(bounds.centerX) ? bounds.centerX : 0) + view.centerX * unit;
  const targetY = feetY + (view.bottom + view.size / 2) * unit;
  const distance = (view.size * unit) / 2 / Math.tan(safeFov / 2);
  return {
    position: [targetX, targetY, -distance],
    target: [targetX, targetY, 0],
    // Well in front of a small character too, whom the camera stands closer to.
    minZ: Math.min(1, distance / 4),
    maxZ: Math.max(200, distance * 4),
  };
}

/**
 * Takes a point of the stage (0 to 1 from the left and the top) to where the same part of her is
 * with the framing untouched.
 */
export function unframedStagePoint(
  x: number,
  y: number,
  framing: Partial<ModelFraming> | null | undefined,
): { x: number; y: number } {
  const view = framedView(clampModelFraming(framing), BODY);
  return {
    x: 0.5 + view.centerX + (x - 0.5) * view.size,
    y: 1 - FEET - (view.bottom + (1 - y) * view.size),
  };
}

/** How far the top of her head is above the lower edge of the stage, in CSS pixels. */
export function framedHeadTopPx(framing: Partial<ModelFraming> | null | undefined): number {
  const view = framedView(clampModelFraming(framing), BODY);
  return ((BODY - view.bottom) / view.size) * STAGE_FRAME.height;
}

/** From the top of her head to the underside of what she says, in CSS pixels: her quick bar fits in. */
const ABOVE_HER_HEAD = 45;

/**
 * How far above the lower edge of the stage her balloon and the message box start. They keep to
 * her height, within what leaves room for them and stays in the compact window.
 */
export function overHerPx(framing: Partial<ModelFraming> | null | undefined): number {
  const wanted = Math.round(framedHeadTopPx(framing)) + ABOVE_HER_HEAD;
  return Math.max(240, Math.min(STAGE_FRAME.height - 10, wanted));
}

/**
 * True when a reasonable portion (>= 48px wide and tall) of `bounds` intersects
 * at least one active monitor workArea, catching windows stranded on unplugged monitors.
 */
export function isBoundsOnAnyDisplay(
  bounds: { x: number; y: number; width: number; height: number },
  displays: readonly DisplayWorkArea[],
  minVisiblePx = 48,
): boolean {
  if (displays.length === 0) return false;
  return displays.some((d) => {
    const overlapW = Math.min(bounds.x + bounds.width, d.x + d.width) - Math.max(bounds.x, d.x);
    const overlapH = Math.min(bounds.y + bounds.height, d.y + d.height) - Math.max(bounds.y, d.y);
    return overlapW >= Math.min(minVisiblePx, bounds.width) && overlapH >= Math.min(minVisiblePx, bounds.height);
  });
}

export interface DeferredNotice {
  id: string;
  text: string;
  urgent: boolean;
  atMs: number;
}

/**
 * Coordinates desktop notification delivery with opt-in local presence state:
 * delivers urgent alerts immediately, holds non-urgent alerts while stepped away,
 * and flushes queued notices upon sit-down wake.
 */
export class PresenceNotificationGate {
  private present: boolean;
  private readonly maxQueue: number;
  private readonly queue: DeferredNotice[] = [];

  constructor(options: { initialPresent?: boolean; maxQueue?: number } = {}) {
    this.present = options.initialPresent ?? true;
    this.maxQueue = Math.max(1, options.maxQueue ?? 50);
  }

  get isPresent(): boolean {
    return this.present;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  updatePresence(present: boolean): { wokeUp: boolean; flushed: DeferredNotice[] } {
    const wokeUp = !this.present && present;
    this.present = present;
    if (!wokeUp) {
      return { wokeUp: false, flushed: [] };
    }
    return { wokeUp: true, flushed: this.flushDeferred() };
  }

  enqueue(notice: DeferredNotice): {
    deliverNow: boolean;
    held: boolean;
    notice: DeferredNotice;
  } {
    if (notice.urgent || this.present) {
      return { deliverNow: true, held: false, notice };
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
    }
    this.queue.push(notice);
    return { deliverNow: false, held: true, notice };
  }

  flushDeferred(): DeferredNotice[] {
    if (this.queue.length === 0) return [];
    return this.queue.splice(0, this.queue.length);
  }
}

// --- Screen-Edge Sampling, Webcam Parallax & Holographic Desk Props ----

/** Samples pixels strictly along outer monitor border bands to tint rim/fill light naturally. */
export function sampleEdgeAmbientColor(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4 = 4,
  borderFraction = 0.12,
): [number, number, number] {
  if (width <= 0 || height <= 0 || pixels.length < width * height * channels) {
    return [0.5, 0.5, 0.5];
  }
  const marginX = Math.max(1, Math.round(width * Math.max(0.02, Math.min(0.45, borderFraction))));
  const marginY = Math.max(1, Math.round(height * Math.max(0.02, Math.min(0.45, borderFraction))));
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    const onYEdge = y < marginY || y >= height - marginY;
    for (let x = 0; x < width; x += 1) {
      if (!onYEdge && x >= marginX && x < width - marginX) continue;
      const idx = (y * width + x) * channels;
      rSum += pixels[idx] ?? 0;
      gSum += pixels[idx + 1] ?? 0;
      bSum += pixels[idx + 2] ?? 0;
      count += 1;
    }
  }
  if (count === 0) return [0.5, 0.5, 0.5];
  return [
    Math.min(1, Math.max(0, Number((rSum / (count * 255)).toFixed(4)))),
    Math.min(1, Math.max(0, Number((gSum / (count * 255)).toFixed(4)))),
    Math.min(1, Math.max(0, Number((bSum / (count * 255)).toFixed(4)))),
  ];
}

/** Shifts camera parallax gently in response to local webcam head-lean position `[-1, 1]`. */
export function computeWebcamParallaxOffset(
  gazeTarget: { x: number; y: number } | null,
  strength = 0.08,
): { offsetX: number; offsetY: number; yawDeg: number } {
  if (!gazeTarget) return { offsetX: 0, offsetY: 0, yawDeg: 0 };
  const gx = Math.max(-1, Math.min(1, Number.isFinite(gazeTarget.x) ? gazeTarget.x : 0));
  const gy = Math.max(-1, Math.min(1, Number.isFinite(gazeTarget.y) ? gazeTarget.y : 0));
  const s = Math.max(0, Math.min(0.25, strength));
  return {
    offsetX: Number((gx * s).toFixed(4)),
    offsetY: Number((gy * s * 0.6).toFixed(4)),
    yawDeg: Number((gx * 8.5).toFixed(2)),
  };
}

export interface TimerRingPropState {
  visible: boolean;
  progress: number;
  remainingSec: number;
  colorHex: string;
  pulse: number;
}

export function computeTimerRingProp(input: {
  enabled: boolean;
  totalSec: number;
  remainingSec: number;
}): TimerRingPropState {
  if (!input.enabled || input.totalSec <= 0 || input.remainingSec <= 0) {
    return { visible: false, progress: 0, remainingSec: 0, colorHex: "#38bdf8", pulse: 0 };
  }
  const clampedRem = Math.max(0, Math.min(input.totalSec, input.remainingSec));
  const progress = clampedRem / input.totalSec;
  const urgent = clampedRem <= 15;
  return {
    visible: true,
    progress: Number(progress.toFixed(4)),
    remainingSec: Math.ceil(clampedRem),
    colorHex: urgent ? "#f59e0b" : "#38bdf8",
    pulse: urgent ? 1 : 0.2,
  };
}

export interface AudioVisualizerPropState {
  visible: boolean;
  bars: number[];
  peak: number;
}

export function computeAudioVisualizerProp(input: {
  enabled: boolean;
  samples: ArrayLike<number>;
  barCount?: number;
}): AudioVisualizerPropState {
  const count = Math.max(4, Math.min(24, input.barCount ?? 8));
  if (!input.enabled || input.samples.length === 0) {
    return { visible: false, bars: new Array<number>(count).fill(0), peak: 0 };
  }
  const bars: number[] = [];
  const step = Math.max(1, Math.floor(input.samples.length / count));
  let peak = 0;
  for (let b = 0; b < count; b += 1) {
    const start = b * step;
    const end = b === count - 1 ? input.samples.length : Math.min(input.samples.length, start + step);
    let sq = 0;
    for (let i = start; i < end; i += 1) {
      const s = input.samples[i] ?? 0;
      sq += s * s;
    }
    const rms = Math.min(1, Math.sqrt(sq / Math.max(1, end - start)) * 2.5);
    const val = Number(rms.toFixed(3));
    if (val > peak) peak = val;
    bars.push(val);
  }
  return { visible: peak > 0.01, bars, peak };
}

export interface ThermalCrystalPropState {
  visible: boolean;
  colorHex: string;
  vramFillRatio: number;
  glowIntensity: number;
  status: "cool" | "warm" | "hot";
}

export function computeThermalCrystalProp(input: {
  enabled: boolean;
  gpu: {
    tempC: number | null;
    vramUsedMb: number | null;
    vramTotalMb: number | null;
    throttled: boolean;
  };
}): ThermalCrystalPropState {
  if (!input.enabled) {
    return {
      visible: false,
      colorHex: "#38bdf8",
      vramFillRatio: 0,
      glowIntensity: 0,
      status: "cool",
    };
  }
  const temp = input.gpu.tempC ?? 45;
  const vramRatio =
    input.gpu.vramTotalMb && input.gpu.vramTotalMb > 0 && input.gpu.vramUsedMb !== null
      ? Math.max(0, Math.min(1, input.gpu.vramUsedMb / input.gpu.vramTotalMb))
      : 0;
  const hot = input.gpu.throttled || temp >= 82;
  const warm = !hot && (temp >= 68 || vramRatio >= 0.85);
  return {
    visible: true,
    colorHex: hot ? "#ef4444" : warm ? "#f59e0b" : "#38bdf8",
    vramFillRatio: Number(vramRatio.toFixed(3)),
    glowIntensity: hot ? 1.0 : warm ? 0.65 : 0.35,
    status: hot ? "hot" : warm ? "warm" : "cool",
  };
}
