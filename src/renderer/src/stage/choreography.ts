import type { CharacterStateFrame } from "../../../core/characterState.ts";
import type { ActiveWindowDirection, CoachOverlayStepState } from "../../../shared/ipc.ts";
import { modelHeight } from "../../../shared/spatialStage.ts";
import type {
  AvatarProxyCapsule,
  GazeLayer,
  SpeechBeatEvent,
  StageHardwareTier,
  ToolChoreographyDirective,
} from "./types.ts";

/** After something happens she stays at the lively rate this long, so easing finishes smoothly. */
export const LIVELY_FOR_MS = 2500;
/** Looking at him: straight out of the screen at the camera, a little up (gaze y is up). */
export const LOOK_AT_USER_UP = 0.05;
export const DEG = Math.PI / 180;
/** Her feet trail more than this in flight: MMD leg IK is off so her legs can move. */
export const FLIGHT_IK_OFF_DEG = 0.5;

/** Moves a value toward its target at a rate that does not depend on the frame rate. */
export function approach(current: number, target: number, perSecond: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-perSecond * dt));
}

/** `base` moved toward each layer by its weight on one axis, lowest first: the last has the say. */
export function towardGaze(
  base: number,
  layers: readonly (GazeLayer | null)[],
  axis: "x" | "y",
): number {
  let at = base;
  for (const layer of layers) if (layer) at += (layer[axis] - at) * layer.w;
  return at;
}

export const VALID_SHARED_ATTENTION_TARGET_KINDS: ReadonlySet<string> = new Set([
  "none",
  "viewer",
  "active_window",
  "text_caret",
  "failing_terminal",
]);

export const VALID_PERIPHERAL_CUE_KINDS: ReadonlySet<string> = new Set([
  "head_tilt",
  "brow_raise",
  "terminal_glance",
  "hologram_tint",
]);

export const VALID_PERIPHERAL_TARGET_HINTS: ReadonlySet<string> = new Set([
  "none",
  "viewer",
  "active_window",
  "terminal",
]);

// --- Semantic Speech & Tool Choreography (`A-4`, 0 extra LLM tokens) --------

const TOOL_ERROR_RE =
  /\b(?:fail(?:ed|ure)?|error|denied|refused|blocked|timeout|timed out|abort(?:ed)?)\b/i;
const TOOL_READ_RE =
  /\b(?:read(?:ing)?|search(?:ing)?|look(?:ing)?|find(?:ing)?|check(?:ing)?|inspect(?:ing)?|brows(?:e|ing)|fetch(?:ing)?|list(?:ing)?|recall(?:ing)?|scan(?:ning)?|view(?:ing)?|screen|calendar|agenda|email|mail|weather|news|memory|doc|pdf|grep|status|diff)\b/i;

/**
 * Deterministic zero-LLM mapping from `BrainEvent` tool `activity` labels to contextual
 * holo-console / active-window poses, glances, and micro-gestures.
 */
export function resolveToolActivityChoreography(label: string): ToolChoreographyDirective {
  const clean = label.trim();
  if (TOOL_ERROR_RE.test(clean)) {
    return {
      category: "error",
      gesture: "shrug",
      mood: "worried",
      glanceToActiveWindow: false,
      posture: { leanForward: -0.1, headTiltDeg: -5.5, energyScale: 0.88 },
    };
  }
  if (TOOL_READ_RE.test(clean)) {
    return {
      category: "reading",
      gesture: "think",
      glanceToActiveWindow: true,
      posture: { leanForward: 0.28, headTiltDeg: 4.5, energyScale: 1.02 },
    };
  }
  return {
    category: "working",
    gesture: "point",
    glanceToActiveWindow: true,
    posture: { leanForward: 0.36, headTiltDeg: -2.5, energyScale: 1.08 },
  };
}

/**
 * Zero-LLM incremental punctuation & emphasis beat detector for streaming text deltas.
 * Rate-limited by cooldown so speech gestures stay organic and calm.
 */
export class SpeechBeatDetector {
  private buffer = "";
  private lastBeatAtMs = -Infinity;
  private readonly cooldownMs: number;

  constructor(cooldownMs = 1800) {
    this.cooldownMs = Math.max(250, cooldownMs);
  }

  reset(): void {
    this.buffer = "";
    this.lastBeatAtMs = -Infinity;
  }

  push(delta: string, nowMs = performance.now()): SpeechBeatEvent | null {
    if (!delta) return null;
    this.buffer = (this.buffer + delta).slice(-160);
    if (nowMs - this.lastBeatAtMs < this.cooldownMs) return null;

    let beat: SpeechBeatEvent | null = null;
    if (/\?\s*$/.test(this.buffer)) {
      beat = { kind: "question", gesture: "think", headTiltDeg: 5.5, eyebrowRaise: 0.35 };
    } else if (/!\s*$/.test(this.buffer)) {
      beat = { kind: "exclamation", gesture: "perk", headTiltDeg: -2.0, eyebrowRaise: 0.45 };
    } else if (/\*\*[^*\n]{2,48}\*\*/.test(this.buffer) || /(?:\.\.\.|…|—)\s*$/.test(this.buffer)) {
      beat = { kind: "emphasis", gesture: "nod", headTiltDeg: 2.5, eyebrowRaise: 0.24 };
    }

    if (beat) {
      this.lastBeatAtMs = nowMs;
      this.buffer = "";
    }
    return beat;
  }
}

/**
 * Deterministic gaze target coordinates in `[-1, 1]` driven by an authoritative
 * `CharacterStateFrame` (incorporating geometry-only `activeWindowDir` when looking at work).
 */
export function resolveStageGazeForCharacterState(
  frame: CharacterStateFrame,
  activeWindowDir: ActiveWindowDirection | null = null,
): { x: number; y: number } {
  const clamp = (value: number): number => Math.max(-1, Math.min(1, value));
  const w = Math.max(0, Math.min(1, Number.isFinite(frame.gaze.weight) ? frame.gaze.weight : 1));
  switch (frame.gaze.target) {
    case "user":
      return { x: 0, y: Number((0.08 * w).toFixed(4)) };
    case "active_window":
      if (activeWindowDir) {
        return {
          x: Number(clamp(activeWindowDir.dx * 0.85 * w).toFixed(4)),
          y: Number(clamp(activeWindowDir.dy * 0.65 * w).toFixed(4)),
        };
      }
      return { x: Number((0.42 * w).toFixed(4)), y: Number((0.05 * w).toFixed(4)) };
    case "approval_card":
      return { x: Number((-0.48 * w).toFixed(4)), y: Number((-0.18 * w).toFixed(4)) };
    case "alert":
      return { x: 0, y: Number((0.24 * w).toFixed(4)) };
    case "down_thinking":
      return { x: Number((0.24 * w).toFixed(4)), y: Number((-0.38 * w).toFixed(4)) };
  }
}

// --- 5-Capsule CPU Silhouette Hit-Testing (`A-3a`, zero GPU pixel readback) ---

/**
 * Builds 5 low-cost world-space proxy capsules covering head, torso, both arms, and lower body
 * (`~0.02 ms` CPU projection, zero synchronous GPU stalls). The arms stand a little outside
 * hers, so that long hair beside them takes a click too.
 */
export function buildAvatarProxyCapsules(bounds: {
  centerX: number;
  centerY: number;
  height: number;
}): AvatarProxyCapsule[] {
  const h = modelHeight(bounds.height);
  const cx = Number.isFinite(bounds.centerX) ? bounds.centerX : 0;
  const bottom = (Number.isFinite(bounds.centerY) ? bounds.centerY : h * 0.5) - h * 0.5;
  return [
    {
      name: "head",
      ax: cx,
      ay: bottom + h * 0.81,
      az: 0,
      bx: cx,
      by: bottom + h * 0.96,
      bz: 0,
      radius: h * 0.13,
    },
    {
      name: "torso",
      ax: cx,
      ay: bottom + h * 0.44,
      az: 0,
      bx: cx,
      by: bottom + h * 0.78,
      bz: 0,
      radius: h * 0.16,
    },
    {
      name: "leftArm",
      ax: cx - h * 0.21,
      ay: bottom + h * 0.74,
      az: 0,
      bx: cx - h * 0.29,
      by: bottom + h * 0.36,
      bz: 0,
      radius: h * 0.085,
    },
    {
      name: "rightArm",
      ax: cx + h * 0.21,
      ay: bottom + h * 0.74,
      az: 0,
      bx: cx + h * 0.29,
      by: bottom + h * 0.36,
      bz: 0,
      radius: h * 0.085,
    },
    {
      name: "lowerBody",
      ax: cx,
      ay: bottom + h * 0.04,
      az: 0,
      bx: cx,
      by: bottom + h * 0.46,
      bz: 0,
      radius: h * 0.2,
    },
  ];
}

/** Projects a 3D world point through a row-major 4x4 Babylon View-Projection matrix into 2D viewport px. */
export function projectWorldPointToViewport(
  x: number,
  y: number,
  z: number,
  vpMatrix: ArrayLike<number>,
  width: number,
  height: number,
): { x: number; y: number; clipW: number } | null {
  if (vpMatrix.length < 16 || width <= 0 || height <= 0) return null;
  const m0 = vpMatrix[0] ?? 0;
  const m1 = vpMatrix[1] ?? 0;
  const m3 = vpMatrix[3] ?? 0;
  const m4 = vpMatrix[4] ?? 0;
  const m5 = vpMatrix[5] ?? 0;
  const m7 = vpMatrix[7] ?? 0;
  const m8 = vpMatrix[8] ?? 0;
  const m9 = vpMatrix[9] ?? 0;
  const m11 = vpMatrix[11] ?? 0;
  const m12 = vpMatrix[12] ?? 0;
  const m13 = vpMatrix[13] ?? 0;
  const m15 = vpMatrix[15] ?? 1;

  const clipX = x * m0 + y * m4 + z * m8 + m12;
  const clipY = x * m1 + y * m5 + z * m9 + m13;
  const clipW = x * m3 + y * m7 + z * m11 + m15;
  if (!Number.isFinite(clipW) || Math.abs(clipW) < 1e-5) return null;

  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    clipW,
  };
}

function pointToSegmentDistSq2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

/**
 * Pure CPU 5-capsule silhouette hit-test (`~0.02 ms`, zero GPU stall).
 * Projects each capsule's axis and world radius through the camera View-Projection matrix.
 */
export function hitTestAvatarCapsules(
  px: number,
  py: number,
  capsules: readonly AvatarProxyCapsule[],
  vpMatrix: ArrayLike<number>,
  width: number,
  height: number,
): { hit: boolean; capsule: AvatarProxyCapsule["name"] | null } {
  if (!Number.isFinite(px) || !Number.isFinite(py) || width <= 0 || height <= 0) {
    return { hit: false, capsule: null };
  }
  for (const cap of capsules) {
    const a = projectWorldPointToViewport(cap.ax, cap.ay, cap.az, vpMatrix, width, height);
    const b = projectWorldPointToViewport(cap.bx, cap.by, cap.bz, vpMatrix, width, height);
    if (!a || !b) continue;
    const midX = (cap.ax + cap.bx) * 0.5;
    const midY = (cap.ay + cap.by) * 0.5;
    const midZ = (cap.az + cap.bz) * 0.5;
    const center = projectWorldPointToViewport(midX, midY, midZ, vpMatrix, width, height);
    const edge = projectWorldPointToViewport(
      midX + cap.radius,
      midY,
      midZ,
      vpMatrix,
      width,
      height,
    );
    const rPx =
      center && edge
        ? Math.max(8, Math.hypot(edge.x - center.x, edge.y - center.y))
        : Math.max(10, Math.min(width, height) * 0.1);
    const distSq = pointToSegmentDistSq2D(px, py, a.x, a.y, b.x, b.y);
    if (distSq <= rPx * rPx) {
      return { hit: true, capsule: cap.name };
    }
  }
  return { hit: false, capsule: null };
}

/**
 * Computes Babylon.js `hardwareScalingLevel` (`1 / effectiveDpr`) for crisp HiDPI rendering
 * bounded by hardware tier & low-power / battery state:
 * - `>= 16 GB` / `desktop`: cap effective DPR at `Math.min(dpr, 1.75)`
 * - `12 GB` / `laptop`:     cap effective DPR at `Math.min(dpr, 1.5)`
 * - `8 GB` / low-power / battery: lock effective DPR at `1.0` (`hardwareScalingLevel = 1`)
 */
export function computeStageHardwareScalingLevel(
  dpr: number,
  tier: StageHardwareTier | string = "desktop",
  lowPower = false,
): number {
  if (lowPower) return 1;
  const normalized = String(tier ?? "desktop")
    .trim()
    .toLowerCase();
  if (
    normalized === "8gb" ||
    normalized === "8" ||
    normalized === "low-power" ||
    normalized === "lowpower" ||
    normalized === "battery"
  ) {
    return 1;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const maxDpr =
    normalized === "12gb" || normalized === "12" || normalized === "laptop" ? 1.5 : 1.75;
  const effectiveDpr = Math.max(1, Math.min(safeDpr, maxDpr));
  return 1 / effectiveDpr;
}

/** Updates `#coach-overlay` and `#coach-announce` safely using DOM `textContent` properties only. */
export function setCoachGuideState(step: CoachOverlayStepState | null): void {
  if (typeof document === "undefined") return;
  const overlay = document.getElementById("coach-overlay");
  const counter = document.getElementById("coach-step-counter");
  const titleEl = document.getElementById("coach-step-title");
  const instructionEl = document.getElementById("coach-step-instruction");
  const announceEl = document.getElementById("coach-announce");

  if (!step) {
    if (overlay) overlay.hidden = true;
    if (titleEl) titleEl.textContent = "";
    if (instructionEl) instructionEl.textContent = "";
    if (announceEl) announceEl.textContent = "Guided coaching stopped.";
    return;
  }

  const stepNum = Math.max(1, step.stepIndex + 1);
  const total = Math.max(stepNum, step.totalSteps);
  if (counter) counter.textContent = `Step ${stepNum} of ${total}`;
  if (titleEl) titleEl.textContent = step.title;
  if (instructionEl) instructionEl.textContent = step.instruction;
  if (overlay) overlay.hidden = false;
  if (announceEl) {
    announceEl.textContent =
      step.ariaAnnouncement ?? `Step ${stepNum} of ${total}: ${step.title}. ${step.instruction}`;
  }
}
