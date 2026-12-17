/**
 * Work presence, desktop-app side: "she goes where she works".
 *
 * When a tool in the daemon is about to act in a window, it asks this controller (in-process
 * `uiBridge.onWorkTarget`, attached reverse RPC `ui.workTarget`). The controller places her window
 * beside the spot with pure geometry, sends her there through the perch controller's on-demand
 * visit, tells the renderer which phase she is in (`stage:work-presence`), and answers the
 * daemon's bounded wait once she is in place. After the turn she shows "done", lingers, and goes
 * home.
 *
 * Geometry only: no titles, app names, pids, window ids, paths or text reach this module or leave
 * it, and nothing here is logged. `targetId` is an opaque id.
 *
 * No timers at rest: the answer cap, the linger and the stale-home timers exist only while she is
 * showing work, the return cap (RB46) only from the end of a visit with her balloon below her
 * until she lands, and `dispose()` clears them.
 */

import type { BrainEvent } from "../shared/ipc.ts";
import type {
  PerchDisplay,
  PerchPauseReason,
  PerchRect,
  PerchStatus,
} from "../shared/windowPerching.ts";
import {
  POINTER_CLEARANCE_PX,
  WORK_PRESENCE_LINGER_MS,
  WORK_PRESENCE_REACH_CAP_MS,
  WORK_PRESENCE_READ_MS,
  WORK_PRESENCE_RETURN_CAP_MS,
  WORK_PRESENCE_STALE_HOME_MS,
  WORK_PRESENCE_TRIP_CAP_MS,
  type PresenceRect,
  type StageReachGeometry,
  type StageUiOpenState,
  type StageWorkPresence,
  type WorkPresencePhase,
  type WorkTarget,
  type WorkTargetKind,
  type WorkTargetReply,
  type WorkTargetReplyOutcome,
} from "../shared/workPresence.ts";
import { placeForTarget, type WorkPlacement } from "../shared/workPresenceGeometry.ts";
import type { WindowPerchController } from "./windowPerching.ts";

type Side = "left" | "right";
type Timer = ReturnType<typeof setTimeout>;

interface Point {
  x: number;
  y: number;
}

interface Size {
  width: number;
  height: number;
}

/** A visit is a flight to a new window (the longer answer cap) when she moves this far or more. */
const TRIP_MIN_MOVE_PX = 40;
/** A target window covering a display's full bounds to within this much is fullscreen. */
const FULLSCREEN_SLACK_PX = 1;

export type WorkPresencePerch = Pick<
  WindowPerchController,
  "visit" | "endVisit" | "isVisiting" | "canTravel" | "onVisitSettled" | "onReturnSettled"
>;

export interface WorkPresenceDeps {
  /** The "go where she works" setting. */
  enabled(): boolean;
  perch: WorkPresencePerch;
  /** Why presence is paused (hands-off, locked, game, hidden, docked, dragging), or null. */
  pauseReason(): PerchPauseReason;
  /** Displays in logical DIP, with their full bounds where known. */
  displays(): readonly PerchDisplay[];
  /** Layout units to her window's DIP space, converted the way the perch controller does. */
  toLogical(rect: PresenceRect): PresenceRect;
  /** Her window size during a trip (compact: the renderer holds the balloon back). */
  stageSize(): Size;
  /** RB45: the size her window grows to when her balloon opens. */
  grownSize(): Size;
  /** Her window's live rect in DIP, or null when unknown. */
  currentStageRect(): PresenceRect | null;
  /** Her arm geometry as the renderer last reported it, or null before the first report. */
  reach(): StageReachGeometry | null;
  uiOpen(): StageUiOpenState;
  sendToStage(msg: StageWorkPresence): void;
  now(): number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** The visit she was last sent on. */
interface Trip {
  targetId: string;
  kind: WorkTargetKind;
  placement: WorkPlacement;
  /** The stage size and arm geometry the placement was computed with (RB17 spaces). */
  stageSize: Size;
  reach: StageReachGeometry;
  settled: boolean;
}

interface PendingReply {
  targetId: string;
  resolve(reply: WorkTargetReply): void;
  cap: Timer;
}

type StageFields = Partial<
  Pick<
    StageWorkPresence,
    "targetId" | "kind" | "handTarget" | "modelShiftPx" | "lookDir" | "balloonBelow"
  >
>;

function answer(outcome: WorkTargetReplyOutcome): Promise<WorkTargetReply> {
  return Promise.resolve({ outcome });
}

function centre(rect: PresenceRect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/** The point the work is about: the element, else the click, else the window. */
function targetPoint(target: WorkTarget): Point {
  if (target.elementRect !== undefined) return centre(target.elementRect);
  return target.clickPoint ?? centre(target.windowRect);
}

/** A press on an element or a pointer click needs her real arm; the rest stand beside a window. */
function needsArm(target: WorkTarget): boolean {
  return (
    (target.kind === "press" && target.elementRect !== undefined) ||
    (target.kind === "pointer" && target.clickPoint !== undefined)
  );
}

/**
 * I4: whether her window, with the pointer clearance around it, covers a click's point or
 * overlaps a window she is about to look at. Press, typing and the rest do not need her clear.
 */
function inTheWay(here: PresenceRect, target: WorkTarget): boolean {
  const pad = POINTER_CLEARANCE_PX;
  const left = here.x - pad;
  const top = here.y - pad;
  const right = here.x + here.width + pad;
  const bottom = here.y + here.height + pad;
  if (target.kind === "pointer" && target.clickPoint !== undefined) {
    const { x, y } = target.clickPoint;
    return x >= left && x <= right && y >= top && y <= bottom;
  }
  if (target.kind !== "look") return false;
  const w = target.windowRect;
  return w.x < right && w.x + w.width > left && w.y < bottom && w.y + w.height > top;
}

/**
 * RB19(d): the placement's hand target is in canvas px relative to the rect asked for, but she
 * settled at a clamped, live-sized rect. Canvas → screen through the asked-for origin, then
 * screen → canvas through the settled origin; with canvas == stage this is a plain offset.
 */
function handTargetAt(trip: Trip, settled: PerchRect): Point | null {
  const hand = trip.placement.handTarget;
  if (hand === null) return null;
  const sx = trip.stageSize.width / trip.reach.canvas.width;
  const sy = trip.stageSize.height / trip.reach.canvas.height;
  const screenX = trip.placement.stageRect.x + hand.x * sx;
  const screenY = trip.placement.stageRect.y + hand.y * sy;
  const x = (screenX - settled.x) / sx;
  const y = (screenY - settled.y) / sy;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export class WorkPresenceController {
  private readonly deps: WorkPresenceDeps;
  private readonly unsubscribeSettled: () => void;
  private readonly unsubscribeReturned: () => void;
  /** True from the first target shown until she is home again. */
  private active = false;
  /** The visit she was sent on, or null while she works in place. */
  private trip: Trip | null = null;
  private pending: PendingReply | null = null;
  private side: Side = "right";
  private turnEnded = false;
  /**
   * After the turn: when her reading cap runs out, set the first time her balloon is reported
   * open (RB34); null until then.
   */
  private readUntil: number | null = null;
  private lastActivityAt = 0;
  /** After the turn: the linger, or the wait for a first report of her balloon. */
  private homeTimer: Timer | null = null;
  /** Until a turn end arrives: home once no target has come for the stale-home span. */
  private staleTimer: Timer | null = null;
  /**
   * RB46: after a visit with her balloon below her, `home` once she has landed or at the return
   * cap, whichever comes first; null otherwise. RB55: any newer target calls it off.
   */
  private returnTimer: Timer | null = null;
  private disposed = false;

  constructor(deps: WorkPresenceDeps) {
    this.deps = deps;
    this.unsubscribeSettled = deps.perch.onVisitSettled((rect) => this.onSettled(rect));
    this.unsubscribeReturned = deps.perch.onReturnSettled(() => this.onReturned());
  }

  /** A tool is about to act here: place her, and answer when she is there (bounded). */
  handle(target: WorkTarget): Promise<WorkTargetReply> {
    if (this.disposed) return answer("gated");
    // A newer target supersedes the one still waiting: that tool goes ahead at once.
    this.settlePending("ready");
    try {
      return this.show(target);
    } catch {
      return answer("gated");
    }
  }

  /** The renderer reports her hand in place for `targetId`. */
  onStageReady(targetId: string): void {
    if (this.disposed) return;
    this.settlePending("ready", targetId);
  }

  /**
   * Her turn is over: "done". Without reply text she goes home after the linger. With text she
   * waits for her balloon: once it is reported open she stays until it closes plus the linger, or
   * until the reading cap, whichever comes first (RB34), and goes home with the balloon still
   * showing; if it is never reported open she goes home after the stale-home span (a renderer
   * that does not report it).
   */
  onTurnEnded(hasReplyText: boolean): void {
    if (this.disposed || !this.active || this.turnEnded) return;
    this.turnEnded = true;
    this.settlePending("ready");
    this.send("done", {});
    // A turn end did arrive: the stale-home backstop is only for one that never does.
    this.clearStaleHome();
    this.goHomeIn(hasReplyText ? WORK_PRESENCE_STALE_HOME_MS : WORK_PRESENCE_LINGER_MS);
  }

  /**
   * Her ask box, log or balloon opened or closed; once her turn is over the balloon decides. On
   * Linux her whole window takes clicks, so she never stays over his work longer than the
   * reading cap: the balloon is part of her window and goes home with her, never hidden.
   */
  onUiOpenState(state: StageUiOpenState): void {
    if (this.disposed || !this.active || !this.turnEnded) return;
    const now = this.deps.now();
    if (state.balloonOpen) {
      // He is reading her reply: she stays until it closes, or until the reading cap.
      this.readUntil ??= now + WORK_PRESENCE_READ_MS;
      this.goHomeIn(Math.max(0, this.readUntil - now));
    } else if (this.readUntil !== null) {
      this.goHomeIn(Math.max(0, Math.min(WORK_PRESENCE_LINGER_MS, this.readUntil - now)));
    }
  }

  /**
   * RB36: something happened in her turn (a status, her words, a tool starting). While the turn
   * runs, the stale-home span counts from the last such event, not only from the last target, so
   * a slow model does not send her home mid-turn. The running stale-home timer re-arms itself
   * from this; nothing new is scheduled, and it does nothing at rest or after the turn end.
   */
  onTurnActivity(): void {
    if (this.disposed || !this.active || this.turnEnded) return;
    this.lastActivityAt = this.deps.now();
  }

  /** Presence paused (or he took hold of her window): home at once, nothing waits. */
  onPause(): void {
    if (this.disposed) return;
    if (!this.active && this.pending === null && this.returnTimer === null) return;
    this.settlePending("gated");
    if (this.trip !== null) this.deps.perch.endVisit();
    this.send("home", {});
    this.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.settlePending("gated");
    this.reset();
    this.disposed = true;
    this.unsubscribeSettled();
    this.unsubscribeReturned();
  }

  private show(raw: WorkTarget): Promise<WorkTargetReply> {
    const paused = this.deps.pauseReason() !== null;
    if (paused) this.onPause();
    // RB46, RB55: a newer target, a trip or work shown in place, calls off the last trip's late
    // `home`, which would cut its cue short. The renderer's own cap releases her balloon's fold.
    this.clearReturnTimer();
    const target = this.logical(raw);
    const ui = this.deps.uiOpen();
    if (paused || !this.deps.enabled() || ui.askOpen || ui.logOpen) {
      return this.datapadHere(target);
    }
    if (this.isFullscreen(target)) return this.datapadHere(target);
    if (!this.deps.perch.canTravel()) return this.lookFromHere(target);
    const stageSize = this.deps.stageSize();
    const reach = this.reachFor(target, stageSize);
    const placement =
      reach === null
        ? null
        : placeForTarget({
            target,
            stageSize,
            reach,
            displays: this.deps.displays(),
            grownSize: this.deps.grownSize(),
          });
    if (reach === null || placement === null) return this.lookFromHere(target);
    const flight = this.movesFar(placement.stageRect);
    if (!this.deps.perch.visit(placement.stageRect)) return this.lookFromHere(target);
    this.noteActivity();
    this.side = placement.side;
    const trip: Trip = {
      targetId: target.targetId,
      kind: target.kind,
      placement,
      stageSize,
      reach,
      settled: false,
    };
    this.trip = trip;
    this.send("travel", this.tripFields(trip));
    return this.wait(
      target.targetId,
      flight ? WORK_PRESENCE_TRIP_CAP_MS : WORK_PRESENCE_REACH_CAP_MS,
    );
  }

  /**
   * Held where she is: she shows a datapad, and the tool does not wait. Cues shown in place carry
   * no `targetId`, so the renderer never takes them for a trip (she is not away).
   */
  private datapadHere(target: WorkTarget): Promise<WorkTargetReply> {
    this.standClear(target);
    this.noteActivity(true);
    this.send("work", { kind: "datapad" });
    return answer("gated");
  }

  /** She cannot go there: she looks (and points) toward it from where she is, with no wait. */
  private lookFromHere(target: WorkTarget): Promise<WorkTargetReply> {
    this.standClear(target);
    const lookDir = this.directionFromHere(targetPoint(target));
    this.noteActivity(true);
    if (lookDir.dx !== 0) this.side = lookDir.dx < 0 ? "left" : "right";
    this.send("look", { kind: target.kind, lookDir });
    return answer("cannot-move");
  }

  /**
   * I4: a click or a look she cannot move for, while she stands at a visit. If she is in its
   * way she goes home first: the click-safety look would refuse a click on her own window, and a
   * capture under her would find only her mask. Otherwise she stays where she is.
   */
  private standClear(target: WorkTarget): void {
    if (this.trip === null) return;
    const here = this.deps.currentStageRect();
    if (here !== null && inTheWay(here, target)) this.goHome();
  }

  private onSettled(rect: PerchRect): void {
    const trip = this.trip;
    if (this.disposed || trip === null || trip.settled) return;
    trip.settled = true;
    // After "done" she is only finishing the move: the renderer is already showing her reply.
    if (this.turnEnded) return;
    const fields = this.tripFields(trip);
    this.send("arrive", fields);
    const handTarget = handTargetAt(trip, rect);
    if (handTarget !== null) {
      // Ready when the renderer reports the hand there, or at the cap.
      this.send("reach", { ...fields, handTarget, modelShiftPx: trip.placement.modelShiftPx });
      return;
    }
    this.send(trip.kind === "look" ? "look" : "work", fields);
    this.settlePending("ready", trip.targetId);
  }

  private tripFields(trip: Trip): StageFields {
    const fields: StageFields = {
      targetId: trip.targetId,
      kind: trip.kind,
      lookDir: trip.placement.lookDir,
    };
    // RB45: only said when true, so every other cue keeps exactly the keys it always had.
    if (trip.placement.balloonBelow) fields.balloonBelow = true;
    return fields;
  }

  private logical(target: WorkTarget): WorkTarget {
    const { toLogical } = this.deps;
    const out: WorkTarget = {
      targetId: target.targetId,
      kind: target.kind,
      windowRect: toLogical(target.windowRect),
    };
    if (target.elementRect !== undefined) out.elementRect = toLogical(target.elementRect);
    if (target.clickPoint !== undefined) {
      const { x, y } = toLogical({ ...target.clickPoint, width: 1, height: 1 });
      out.clickPoint = { x, y };
    }
    return out;
  }

  /** RB19(a): covering a display's full bounds is fullscreen; a maximized window is not. */
  private isFullscreen(target: WorkTarget): boolean {
    const w = target.windowRect;
    const slack = FULLSCREEN_SLACK_PX;
    return this.deps
      .displays()
      .some(
        ({ bounds: b }) =>
          b !== undefined &&
          w.x <= b.x + slack &&
          w.y <= b.y + slack &&
          w.x + w.width >= b.x + b.width - slack &&
          w.y + w.height >= b.y + b.height - slack,
      );
  }

  /**
   * The arm geometry to place with. A press or a click cannot be placed before the renderer
   * reports her arm; standing beside a window reads no arm geometry, so a neutral one stands in.
   */
  private reachFor(target: WorkTarget, stageSize: Size): StageReachGeometry | null {
    const reach = this.deps.reach();
    if (reach !== null) return reach;
    if (needsArm(target)) return null;
    const middle = { x: stageSize.width / 2, y: stageSize.height / 2 };
    return {
      canvas: { width: stageSize.width, height: stageSize.height },
      leftShoulder: middle,
      rightShoulder: { ...middle },
      radiusPx: 0,
      shiftMaxPx: 0,
    };
  }

  /** A flight when her bottom-right corner (where a visit is anchored) moves 40 px or more. */
  private movesFar(to: PerchRect): boolean {
    const here = this.deps.currentStageRect();
    if (here === null) return true;
    const dx = here.x + here.width - (to.x + to.width);
    const dy = here.y + here.height - (to.y + to.height);
    return Math.hypot(dx, dy) >= TRIP_MIN_MOVE_PX;
  }

  private directionFromHere(point: Point): { dx: number; dy: number } {
    const here = this.deps.currentStageRect();
    if (here === null) return { dx: 0, dy: 0 };
    const from = centre(here);
    const dx = point.x - from.x;
    const dy = point.y - from.y;
    const length = Math.hypot(dx, dy);
    if (!(length > 0) || !Number.isFinite(length)) return { dx: 0, dy: 0 };
    return { dx: dx / length, dy: dy / length };
  }

  /**
   * A target arrived: any "done" or linger is called off, and the stale-home span restarts. A
   * target shown in place also silences the arrival of a visit still under way, so the renderer's
   * last cue is always the newest target's.
   */
  private noteActivity(inPlace = false): void {
    if (inPlace && this.trip !== null) this.trip.settled = true;
    this.active = true;
    this.turnEnded = false;
    this.readUntil = null;
    this.clearHomeTimer();
    this.armStaleHome();
  }

  private wait(targetId: string, capMs: number): Promise<WorkTargetReply> {
    return new Promise((resolve) => {
      const cap = this.schedule(() => this.onCap(targetId), capMs);
      this.pending = { targetId, resolve, cap };
    });
  }

  /**
   * The answer cap. I1: when the perch dropped the visit on its own meanwhile (its bridge failed
   * to start, the setting went off), she is not on her way anywhere: home, and the tool is told
   * `gated`. Otherwise the tool goes ahead.
   */
  private onCap(targetId: string): void {
    if (this.trip !== null && !this.deps.perch.isVisiting()) {
      // There is no visit left to end.
      this.settlePending("gated");
      this.send("home", {});
      this.reset();
      return;
    }
    this.settlePending("ready", targetId);
  }

  private settlePending(outcome: WorkTargetReplyOutcome, targetId?: string): void {
    const pending = this.pending;
    if (pending === null || (targetId !== undefined && pending.targetId !== targetId)) return;
    this.pending = null;
    this.cancel(pending.cap);
    pending.resolve({ outcome });
  }

  private goHomeIn(delayMs: number): void {
    this.clearHomeTimer();
    this.homeTimer = this.schedule(() => {
      this.homeTimer = null;
      this.goHome();
    }, delayMs);
  }

  private clearHomeTimer(): void {
    if (this.homeTimer === null) return;
    this.cancel(this.homeTimer);
    this.homeTimer = null;
  }

  /** One timer until the turn end, pushed back by each target instead of re-armed per target. */
  private armStaleHome(): void {
    this.lastActivityAt = this.deps.now();
    if (this.staleTimer === null) this.scheduleStaleHome(WORK_PRESENCE_STALE_HOME_MS);
  }

  private scheduleStaleHome(delayMs: number): void {
    this.staleTimer = this.schedule(() => {
      this.staleTimer = null;
      const left = this.lastActivityAt + WORK_PRESENCE_STALE_HOME_MS - this.deps.now();
      if (left > 0) this.scheduleStaleHome(left);
      else this.goHome();
    }, delayMs);
  }

  /**
   * The work is over: back from the visit (`return`), or `home` when she never left. After a
   * visit with her balloon below her, `home` follows once she has landed (RB46): the renderer
   * keeps the balloon folded for the flight and opens it above her then.
   */
  private goHome(): void {
    this.settlePending("ready");
    const trip = this.trip;
    const away = trip !== null && this.deps.perch.isVisiting();
    if (away) this.deps.perch.endVisit();
    this.send(away ? "return" : "home", {});
    this.reset();
    if (away && trip.placement.balloonBelow) {
      this.returnTimer = this.schedule(() => {
        this.returnTimer = null;
        this.send("home", {});
      }, WORK_PRESENCE_RETURN_CAP_MS);
    }
  }

  /** RB46: she has landed after a visit; `home` if the end of a below visit is waiting on it. */
  private onReturned(): void {
    if (this.disposed || this.returnTimer === null) return;
    this.clearReturnTimer();
    this.send("home", {});
  }

  private clearReturnTimer(): void {
    if (this.returnTimer === null) return;
    this.cancel(this.returnTimer);
    this.returnTimer = null;
  }

  private clearStaleHome(): void {
    if (this.staleTimer === null) return;
    this.cancel(this.staleTimer);
    this.staleTimer = null;
  }

  private reset(): void {
    this.clearHomeTimer();
    this.clearStaleHome();
    this.clearReturnTimer();
    this.active = false;
    this.trip = null;
    this.turnEnded = false;
    this.readUntil = null;
  }

  /** Exactly the `StageWorkPresence` keys, numbers copied: nothing else can ride along. */
  private send(phase: WorkPresencePhase, fields: StageFields): void {
    const { handTarget, lookDir } = fields;
    const msg: StageWorkPresence = {
      phase,
      targetId: fields.targetId ?? null,
      kind: fields.kind ?? null,
      side: this.side,
      handTarget: handTarget ? { x: handTarget.x, y: handTarget.y } : null,
      modelShiftPx: fields.modelShiftPx ?? 0,
      lookDir: lookDir ? { dx: lookDir.dx, dy: lookDir.dy } : null,
    };
    if (fields.balloonBelow === true) msg.balloonBelow = true;
    try {
      this.deps.sendToStage(msg);
    } catch {
      // Her window may be closing; the phase is only a cue for the renderer.
    }
  }

  private schedule(run: () => void, delayMs: number): Timer {
    const { setTimeout: schedule } = this.deps;
    return schedule(run, delayMs);
  }

  private cancel(timer: Timer): void {
    const { clearTimeout: cancel } = this.deps;
    cancel(timer);
  }
}

/**
 * I1: perch statuses after which nothing may wait on a visit: paused (or he is dragging her), or
 * the backend can no longer move her window (its bridge failed to start).
 */
export function perchStatusEndsPresence(status: Pick<PerchStatus, "state">): boolean {
  return status.state === "paused" || status.state === "unsupported";
}

/**
 * Follows her brain events for the end of a turn (`reply-end`, `status idle` or `error`, told
 * once per turn) and calls `onTurnEnded` with whether her reply had text. Every other event from
 * `status thinking` until that end is told to `onTurnActivity` (RB36). Only that boolean is kept:
 * the reply's words never reach work presence.
 */
export function watchTurnEnd(
  onTurnEnded: (hasReplyText: boolean) => void,
  onTurnActivity: () => void = () => undefined,
): (event: BrainEvent) => void {
  let hasText = false;
  let told = false;
  let running = false;
  return (event) => {
    if (event.type === "status" && event.state === "thinking") {
      hasText = false;
      told = false;
      running = true;
      onTurnActivity();
      return;
    }
    const ended =
      event.type === "reply-end" ||
      event.type === "error" ||
      (event.type === "status" && event.state === "idle");
    if (!ended) {
      if (event.type === "text" && event.delta.length > 0) hasText = true;
      if (running) onTurnActivity();
      return;
    }
    running = false;
    if (told) return;
    told = true;
    onTurnEnded(hasText);
  };
}
