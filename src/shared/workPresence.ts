/**
 * Work presence: shared, pure types, constants and parsers for "she goes where she works".
 *
 * Tools in the daemon describe where on screen they are about to act (geometry only), the
 * desktop app places her window, and the renderer animates her. Pure TypeScript with no
 * `node:*`, Electron or DOM imports, so main, preload types, renderer, daemon and tests share it.
 *
 * Privacy invariant: nothing here carries window titles, app names, pids, window ids, paths or
 * text. A target is rectangles, a point, a kind and an opaque short id, and nothing else.
 */

export type WorkTargetKind = "press" | "pointer" | "type" | "window" | "look" | "datapad";

export interface PresenceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkTarget {
  targetId: string;
  kind: WorkTargetKind;
  windowRect: PresenceRect;
  elementRect?: PresenceRect;
  clickPoint?: { x: number; y: number };
}

export type WorkTargetRequest = Omit<WorkTarget, "targetId">;

export type WorkTargetReplyOutcome = "ready" | "cannot-move" | "gated";

export interface WorkTargetReply {
  outcome: WorkTargetReplyOutcome;
}

export type WorkTargetOutcome = WorkTargetReplyOutcome | "timeout" | "no-app";

/** What the daemon-side port offers the brain; implemented in src/daemon, consumed by core. */
export interface WorkPresencePort {
  /** Cheap, no waiting: whether `show` could reach a desktop app at all right now. */
  canShow?(): boolean;
  show(
    req: WorkTargetRequest,
    opts: { away: boolean; signal?: AbortSignal },
  ): Promise<WorkTargetOutcome>;
}

export type WorkPresencePhase =
  "home" | "travel" | "arrive" | "reach" | "work" | "look" | "done" | "return";

/** The corner of her window that stays put when it is resized: her body is drawn at that edge. */
export type StageAnchor = "top" | "bottom";

/**
 * One cue from the desktop app to the renderer about where she is in her work.
 *
 * She is "away" (compact window, balloon held) only for cues with a non-null `targetId`: those
 * belong to a visit, from `travel` until `return` / `home`. Work shown where she stands (a
 * datapad while held, or a look toward a target she cannot go to) and `done` / `return` / `home`
 * carry `targetId: null` and never make her away.
 */
export interface StageWorkPresence {
  phase: WorkPresencePhase;
  targetId: string | null;
  kind: WorkTargetKind | null;
  /** Screen side of the canvas the target is on. */
  side: "left" | "right";
  /** Hand target in canvas px. */
  handTarget: { x: number; y: number } | null;
  modelShiftPx: number;
  lookDir: { dx: number; dy: number } | null;
  /**
   * RB45: true only on a visit's cues (non-null `targetId`) when her balloon opens below her at
   * that spot, because the grown window cannot fit above her body there. Absent otherwise.
   */
  balloonBelow?: boolean;
}

/** Canvas px; "left" is screen left. */
export interface StageReachGeometry {
  canvas: { width: number; height: number };
  leftShoulder: { x: number; y: number };
  rightShoulder: { x: number; y: number };
  radiusPx: number;
  shiftMaxPx: number;
}

export interface StageUiOpenState {
  askOpen: boolean;
  logOpen: boolean;
  balloonOpen: boolean;
}

/** The desktop app answers by this long when she flies to a new window. */
export const WORK_PRESENCE_TRIP_CAP_MS = 1200;
/** The desktop app answers by this long for a reach in the window she is already at. */
export const WORK_PRESENCE_REACH_CAP_MS = 400;
/** Daemon-side safety cap on any wait. */
export const WORK_PRESENCE_DAEMON_CAP_MS = 1500;
/** How long she lingers at a work window after the last target. */
export const WORK_PRESENCE_LINGER_MS = 2500;
/**
 * After her turn she stays at the work window for at most this long once her reply balloon is
 * seen open, then goes home with the balloon still showing (RB34).
 */
export const WORK_PRESENCE_READ_MS = 8000;
/** She goes home this long after the last target even if no turn end arrives. */
export const WORK_PRESENCE_STALE_HOME_MS = 20000;
/** RB46: after a visit with her balloon below her, `home` comes by this long after `return`. */
export const WORK_PRESENCE_RETURN_CAP_MS = 3000;
/** How long a window that has not appeared yet is watched for. */
export const LATE_WINDOW_WATCH_MS = 4000;
export const LATE_WINDOW_POLL_MS = 400;
/** A pointer click point stays at least this far outside her window rect. */
export const POINTER_CLEARANCE_PX = 8;
/** Looking at him ends this long after he stops. */
export const LOOK_AT_USER_TAIL_MS = 1500;
/** Daemon capability name advertised by an attached app that can place her. */
export const WORK_PRESENCE_CAPABILITY = "ui-work-presence";

const KINDS: readonly string[] = ["press", "pointer", "type", "window", "look", "datapad"];
const MAX_TARGET_ID_LENGTH = 64;

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function finite(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw);
}

function parsePoint(raw: unknown): { x: number; y: number } | null {
  if (!isRecord(raw) || !finite(raw.x) || !finite(raw.y)) {
    return null;
  }
  return { x: raw.x, y: raw.y };
}

function parseSize(raw: unknown): { width: number; height: number } | null {
  if (!isRecord(raw) || !finite(raw.width) || !finite(raw.height)) {
    return null;
  }
  if (raw.width <= 0 || raw.height <= 0) {
    return null;
  }
  return { width: raw.width, height: raw.height };
}

function parseRect(raw: unknown): PresenceRect | null {
  const origin = parsePoint(raw);
  const size = parseSize(raw);
  if (!origin || !size) {
    return null;
  }
  return { x: origin.x, y: origin.y, width: size.width, height: size.height };
}

/** Strict: a new object holding only the known keys, or null on any invalid field. */
export function parseWorkTarget(raw: unknown): WorkTarget | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { targetId, kind } = raw;
  if (typeof targetId !== "string" || targetId.length > MAX_TARGET_ID_LENGTH) {
    return null;
  }
  if (typeof kind !== "string" || !KINDS.includes(kind)) {
    return null;
  }
  const windowRect = parseRect(raw.windowRect);
  if (!windowRect) {
    return null;
  }
  const target: WorkTarget = { targetId, kind: kind as WorkTargetKind, windowRect };
  if (raw.elementRect !== undefined) {
    const elementRect = parseRect(raw.elementRect);
    if (!elementRect) {
      return null;
    }
    target.elementRect = elementRect;
  }
  if (raw.clickPoint !== undefined) {
    const clickPoint = parsePoint(raw.clickPoint);
    if (!clickPoint) {
      return null;
    }
    target.clickPoint = clickPoint;
  }
  return target;
}

export function parseStageReachGeometry(raw: unknown): StageReachGeometry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const canvas = parseSize(raw.canvas);
  const leftShoulder = parsePoint(raw.leftShoulder);
  const rightShoulder = parsePoint(raw.rightShoulder);
  if (!canvas || !leftShoulder || !rightShoulder) {
    return null;
  }
  if (!finite(raw.radiusPx) || !finite(raw.shiftMaxPx)) {
    return null;
  }
  return {
    canvas,
    leftShoulder,
    rightShoulder,
    radiusPx: raw.radiusPx,
    shiftMaxPx: raw.shiftMaxPx,
  };
}

export function parseStageUiOpenState(raw: unknown): StageUiOpenState | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { askOpen, logOpen, balloonOpen } = raw;
  if (typeof askOpen !== "boolean" || typeof logOpen !== "boolean") {
    return null;
  }
  if (typeof balloonOpen !== "boolean") {
    return null;
  }
  return { askOpen, logOpen, balloonOpen };
}
