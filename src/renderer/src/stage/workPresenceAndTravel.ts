import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { Vector3, type Matrix } from "@babylonjs/core/Maths/math.vector";
import type { Gesture } from "../../../shared/gestures.ts";
import {
  LOOK_AT_USER_TAIL_MS,
  type StageReachGeometry,
  type StageWorkPresence,
} from "../../../shared/workPresence.ts";
import {
  armBones,
  armForSide,
  AvatarReach,
  canvasToWorldOnPlane,
  HOVER_HAND_POSE,
  projectedLength,
  REACH_READY_FRACTION,
  REACH_SHIFT_MAX_PX,
  worldToCanvas,
  type ArmSide,
  type ReachFrame,
} from "../avatarReach.ts";
import { TRAVEL_IDLE_FRAME, TravelChoreography, type TravelFrame } from "../avatarTravel.ts";
import { approach, FLIGHT_IK_OFF_DEG, LOOK_AT_USER_UP } from "./choreography.ts";
import type { GazeLayer, Rig, StageBounds } from "./types.ts";

export interface StageWorkPresenceHost {
  readonly canvas: HTMLCanvasElement;
  readonly canvas2d: HTMLCanvasElement | null;
  readonly camera: FreeCamera;
  getRig: () => Rig | null;
  is2DOnlyMode: () => boolean;
  isReducedMotion: () => boolean;
  getBaseBounds: () => StageBounds;
  getClock: () => number;
  getPerchVelocity: () => { x: number; y: number };
  play: (kind: Gesture) => void;
  stir: () => void;
}

/**
 * Coordinates work-presence arm reaching, travel/flight choreography, model lift/shift,
 * MMD leg IK suspension during flight, wrist datapad placement, and layered gaze priority.
 */
export class StageWorkPresenceController {
  private readonly host: StageWorkPresenceHost;
  readonly avatarReach = new AvatarReach();
  reachFrame: ReachFrame | null = null;
  /** The reach whose "hand in place" is still owed to the app, and the last one reported. */
  private reachOwed: string | null = null;
  private reachReported: string | null = null;
  private readonly reachReadyListeners = new Set<(targetId: string) => void>();
  /**
   * Eyes toward a look cue (x right, y up), held until the next cue; `pointing` when it is a
   * reach on a rig with no arm bones, which ranks as the reach.
   */
  private workLook: { x: number; y: number; pointing: boolean } | null = null;
  /** He is speaking or typing to her, by source, and when the last of it stopped (stage clock, s). */
  private readonly userAttention = new Set<"voice" | "typing">();
  private userAttentionEndedAt = -Infinity;
  /** Sideways shift while reaching: goal and eased value in canvas px, applied in world units. */
  workShift = { goalPx: 0, px: 0, world: 0 };
  private workFingers: ArmSide | null = null;
  /** Her flight and her datapad or typing (avatarTravel.ts): idle unless one of them is live. */
  private readonly travel = new TravelChoreography();
  travelFrame: Readonly<TravelFrame> = TRAVEL_IDLE_FRAME;
  /** Her flight's lift of the model root, in world units. */
  private travelLiftWorld = 0;
  /** Where the held datapad sits (between her wrists) and how far apart her wrists are. */
  padSpot: { at: Vector3; span: number } | null = null;
  /** MMD IK states as they were before her flight turned them off, to put back after. */
  private mmdIkBeforeFlight: Uint8Array | null = null;

  constructor(host: StageWorkPresenceHost) {
    this.host = host;
  }

  isReaching(): boolean {
    return this.avatarReach.targeting || this.avatarReach.active || this.workShift.px !== 0;
  }

  observePerchVelocity(velocity: { x: number; y: number }): void {
    // On her way home only her window's motion wakes her lean (RB31).
    const travelResting = !this.travel.active;
    this.travel.observe(velocity);
    if (travelResting && this.travel.active) this.host.stir();
  }

  setUserAttention(source: "voice" | "typing", active: boolean): void {
    const was = this.userAttention.size > 0;
    if (active) this.userAttention.add(source);
    else this.userAttention.delete(source);
    const now = this.userAttention.size > 0;
    if (was && !now) this.userAttentionEndedAt = this.host.getClock();
    if (was !== now) this.host.stir();
  }

  setWorkPresence(msg: StageWorkPresence): void {
    this.host.stir();
    this.travel.cue(msg);
    if (msg.phase === "done") this.host.play("nod");
    const hand = msg.handTarget;
    const usable = hand !== null && Number.isFinite(hand.x) && Number.isFinite(hand.y);
    const rig = this.host.getRig();
    const arm = Boolean(rig?.getBoneWorld) && !this.host.is2DOnlyMode();
    if (msg.phase === "reach" && hand !== null && usable && arm) {
      const shift = Number.isFinite(msg.modelShiftPx) ? msg.modelShiftPx : 0;
      this.workShift.goalPx = Math.max(-REACH_SHIFT_MAX_PX, Math.min(REACH_SHIFT_MAX_PX, shift));
      this.workLook = null;
      this.avatarReach.setTarget({ canvas: { x: hand.x, y: hand.y }, side: msg.side });
      this.reachOwed = msg.targetId !== this.reachReported ? msg.targetId : null;
      return;
    }
    this.avatarReach.setTarget(null);
    this.reachOwed = null;
    this.workShift.goalPx = 0;
    const look = msg.phase === "look" ? msg.lookDir : null;
    this.workLook = look
      ? {
          x: Math.max(-1, Math.min(1, look.dx)),
          y: Math.max(-1, Math.min(1, -look.dy)),
          pointing: false,
        }
      : null;
    if (msg.phase === "reach") {
      this.host.play("point");
      this.workLook = { x: msg.side === "left" ? -0.8 : 0.8, y: 0, pointing: true };
      if (msg.targetId !== null && msg.targetId !== this.reachReported) {
        this.reportReachReady(msg.targetId);
      }
    }
  }

  /** Her shoulders and arm reach in canvas CSS px at her unshifted place; null without arm bones. */
  getReachGeometry(): StageReachGeometry | null {
    const rig = this.host.getRig();
    const toWorld = rig?.getModelToWorld?.();
    if (!rig || !toWorld) return null;
    const canvas = this.cssCanvasSize();
    const vp = this.freshViewProjection();
    const scale = Vector3.TransformNormal(new Vector3(1, 0, 0), toWorld).length();
    const measure = (
      side: "left" | "right",
    ): { at: { x: number; y: number }; radius: number } | null => {
      const bones = armBones(armForSide(side));
      const rest = rig.getBoneRestPosition?.(bones.upper);
      const upper = rig.getBoneRestDir?.(bones.upper);
      const lower = rig.getBoneRestDir?.(bones.lower);
      if (!rest || !upper || !lower) return null;
      const world = Vector3.TransformCoordinates(rest, toWorld);
      world.x -= this.workShift.world;
      world.y -= this.travelLiftWorld;
      const at = worldToCanvas(world, vp, canvas);
      const radius = projectedLength(world, (upper.length() + lower.length()) * scale, vp, canvas);
      return at && radius !== null ? { at, radius } : null;
    };
    const left = measure("left");
    const right = measure("right");
    if (!left || !right) return null;
    return {
      canvas,
      leftShoulder: left.at,
      rightShoulder: right.at,
      radiusPx: Math.min(left.radius, right.radius),
      shiftMaxPx: REACH_SHIFT_MAX_PX,
    };
  }

  /** Called once per reach target when her hand is in place; returns the unsubscribe. */
  onReachReady(listener: (targetId: string) => void): () => void {
    this.reachReadyListeners.add(listener);
    return () => {
      this.reachReadyListeners.delete(listener);
    };
  }

  private reportReachReady(targetId: string): void {
    this.reachReported = targetId;
    for (const listener of [...this.reachReadyListeners]) {
      try {
        listener(targetId);
      } catch {
        // A listener's failure must not stop her frame; the app's own cap covers a lost answer.
      }
    }
  }

  /** The reach for one frame: runs only while a reach is on, easing back, or she is shifted. */
  stepWorkPresence(rig: Rig, dt: number): void {
    const shift = this.workShift;
    const goal = this.avatarReach.targeting ? shift.goalPx : 0;
    if (!this.avatarReach.active && shift.px === 0 && goal === 0 && this.workFingers === null) {
      this.reachFrame = null;
      return;
    }
    const canvasSize = this.cssCanvasSize();
    const vp = this.freshViewProjection();
    shift.px = Math.abs(goal - shift.px) < 0.05 ? goal : approach(shift.px, goal, 10, dt);
    const root = rig.mmdModel?.mesh ?? rig.vrmRig?.root;
    if (root) {
      const bounds = this.host.getBaseBounds();
      const plane = new Vector3(bounds.centerX, bounds.centerY, 0);
      const mid = { x: canvasSize.width / 2, y: canvasSize.height / 2 };
      const from = canvasToWorldOnPlane(mid, canvasSize, vp, plane);
      const to = canvasToWorldOnPlane({ x: mid.x + shift.px, y: mid.y }, canvasSize, vp, plane);
      shift.world = from && to ? to.x - from.x : 0;
      root.position.x = shift.world;
    }
    const camera = { getTransformationMatrix: (): Matrix => vp };
    const frame = this.avatarReach.update(dt, {
      rig,
      camera,
      canvasSize,
      reducedMotion: this.host.isReducedMotion(),
    });
    this.reachFrame = frame;
    const curl = Math.max(0, Math.min(1, frame.weight));
    if (this.workFingers !== null && (this.workFingers !== frame.arm || curl <= 0)) {
      rig.setFingerPose?.(this.workFingers, { index: 0, others: 0, thumb: 0 });
      this.workFingers = null;
    }
    if (frame.arm && curl > 0) {
      const { index, others, thumb } = HOVER_HAND_POSE;
      rig.setFingerPose?.(frame.arm, {
        index: index * curl,
        others: others * curl,
        thumb: thumb * curl,
      });
      this.workFingers = frame.arm;
    }
    if (this.reachOwed !== null && this.avatarReach.readyFraction() >= REACH_READY_FRACTION) {
      const id = this.reachOwed;
      this.reachOwed = null;
      this.reportReachReady(id);
    }
  }

  /** A swapped or removed model ends any reach; nothing is reported for it. */
  endWorkPresence(): void {
    this.avatarReach.reset();
    this.reachFrame = null;
    this.reachOwed = null;
    this.workShift = { goalPx: 0, px: 0, world: 0 };
    this.workFingers = null;
    this.travel.reset();
    this.travelFrame = TRAVEL_IDLE_FRAME;
    this.travelLiftWorld = 0;
    this.padSpot = null;
    this.mmdIkBeforeFlight = null;
    this.setStageOpacity(1);
  }

  /** Her flight and work poses for one frame: runs only while a travel or work term is live. */
  stepTravel(rig: Rig | null, dt: number): void {
    if (!this.travel.active) {
      this.travelFrame = TRAVEL_IDLE_FRAME;
      // A flight that ended while a 2D picture stood in for her (a GPU yield) left her up with her
      // leg IK off: put both back (two comparisons at rest).
      if (rig && (this.travelLiftWorld !== 0 || this.mmdIkBeforeFlight !== null)) {
        this.liftModel(rig, 0);
        this.holdMmdIk(rig, false);
      }
      return;
    }
    const velocity = this.host.getPerchVelocity();
    const frame = this.travel.step(dt, { velocity, reducedMotion: this.host.isReducedMotion() });
    this.travelFrame = frame;
    this.setStageOpacity(frame.pose.opacity);
    if (rig) {
      this.liftModel(rig, frame.pose.liftPx);
      this.padSpot = frame.pad > 0 ? this.datapadSpot(rig) : null;
      this.holdMmdIk(rig, frame.pose.legTrailDeg > FLIGHT_IK_OFF_DEG);
    }
    this.host.stir();
  }

  /**
   * MMD leg IK keeps her feet planted, which is right for the take-off crouch and the landing
   * but holds her legs still in flight: it is off while her feet trail, and put back after.
   */
  private holdMmdIk(rig: Rig, flying: boolean): void {
    const states = rig.mmdModel?.ikSolverStates;
    if (!states) return;
    if (flying && this.mmdIkBeforeFlight === null) {
      this.mmdIkBeforeFlight = states.slice();
      states.fill(0);
    } else if (!flying && this.mmdIkBeforeFlight !== null) {
      states.set(this.mmdIkBeforeFlight);
      this.mmdIkBeforeFlight = null;
    }
  }

  /** Raises the model root by `liftPx` canvas px (MMD and VRM roots; others stay down). */
  private liftModel(rig: Rig, liftPx: number): void {
    const root = rig.mmdModel?.mesh ?? rig.vrmRig?.root;
    if (!root) return;
    let world = 0;
    if (liftPx !== 0) {
      const canvas = this.cssCanvasSize();
      const vp = this.freshViewProjection();
      const bounds = this.host.getBaseBounds();
      const plane = new Vector3(bounds.centerX, bounds.centerY, 0);
      const mid = { x: canvas.width / 2, y: canvas.height / 2 };
      const from = canvasToWorldOnPlane(mid, canvas, vp, plane);
      const to = canvasToWorldOnPlane({ x: mid.x, y: mid.y - liftPx }, canvas, vp, plane);
      world = from && to ? to.y - from.y : 0;
    }
    this.travelLiftWorld = world;
    root.position.y = world;
  }

  /** Between her wrists in the scene, with their distance apart; null without arm bones. */
  private datapadSpot(rig: Rig): { at: Vector3; span: number } | null {
    const toWorld = rig.getModelToWorld?.();
    const left = rig.getBoneWorld?.("leftHand")?.position;
    const right = rig.getBoneWorld?.("rightHand")?.position;
    if (!toWorld || !left || !right) return null;
    const a = Vector3.TransformCoordinates(left, toWorld);
    const b = Vector3.TransformCoordinates(right, toWorld);
    const at = a.add(b).scale(0.5);
    const span = Vector3.Distance(a, b);
    return [at.x, at.y, at.z, span].every(Number.isFinite) && span > 0 ? { at, span } : null;
  }

  /** Reduced motion's fade: her whole stage, both canvases, so every kind of model fades. */
  private setStageOpacity(opacity: number): void {
    const value = opacity >= 1 ? "" : opacity.toFixed(3);
    for (const el of [this.host.canvas, this.host.canvas2d]) {
      // Headless test canvases have no style.
      const style = (el as { style?: CSSStyleDeclaration } | null)?.style;
      if (style && style.opacity !== value) style.opacity = value;
    }
  }

  /**
   * What wants her eyes over the cursor and idle gaze, lowest first (RB32): a work look cue, then
   * him while he speaks or types to her, then her hand while it reaches (or, with no arm bones,
   * the side she points to for a reach).
   */
  gazeLayers(trackedFaceDir: { x: number; y: number } | null): readonly (GazeLayer | null)[] {
    const frame = this.reachFrame;
    const hand =
      frame?.gaze && frame.weight > 0 ? { ...frame.gaze, w: Math.min(1, frame.weight) } : null;
    const look = this.workLook ? { x: this.workLook.x, y: this.workLook.y, w: 1 } : null;
    const pointing = this.workLook?.pointing === true;
    return [pointing ? null : look, this.userGaze(trackedFaceDir), pointing ? look : hand];
  }

  /** Him, while he speaks or types to her and for the tail after: his face if seen, else ahead. */
  private userGaze(trackedFaceDir: { x: number; y: number } | null): GazeLayer | null {
    const tailSec = LOOK_AT_USER_TAIL_MS / 1000;
    if (
      this.userAttention.size === 0 &&
      this.host.getClock() - this.userAttentionEndedAt >= tailSec
    ) {
      return null;
    }
    return trackedFaceDir ? { ...trackedFaceDir, w: 1 } : { x: 0, y: LOOK_AT_USER_UP, w: 1 };
  }

  /** The stage canvas in CSS px, as the silhouette hit test measures it. */
  private cssCanvasSize(): { width: number; height: number } {
    const rect = this.host.canvas.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width : this.host.canvas.clientWidth || 280,
      height: rect.height > 0 ? rect.height : this.host.canvas.clientHeight || 430,
    };
  }

  /** View-projection now, even if the camera moved since the last render. */
  private freshViewProjection(): Matrix {
    return this.host.camera.getViewMatrix().multiply(this.host.camera.getProjectionMatrix());
  }

  getWorkPresenceDebugInfo(): { reachWeight: number; readyFraction: number; shiftPx: number } {
    return {
      reachWeight: Number((this.reachFrame?.weight ?? 0).toFixed(4)),
      readyFraction: Number(this.avatarReach.readyFraction().toFixed(4)),
      shiftPx: Number(this.workShift.px.toFixed(2)),
    };
  }

  getTravelDebugInfo(): {
    hipsPitchDeg: number;
    hipsRollDeg: number;
    bodyYawDeg: number;
    liftPx: number;
    opacity: number;
    pad: number;
    typing: number;
  } {
    return {
      hipsPitchDeg: Number(this.travelFrame.pose.hipsPitchDeg.toFixed(3)),
      hipsRollDeg: Number(this.travelFrame.pose.hipsRollDeg.toFixed(3)),
      bodyYawDeg: Number(this.travelFrame.pose.bodyYawDeg.toFixed(3)),
      liftPx: Number(this.travelFrame.pose.liftPx.toFixed(3)),
      opacity: Number(this.travelFrame.pose.opacity.toFixed(3)),
      pad: Number(this.travelFrame.pad.toFixed(3)),
      typing: Number(this.travelFrame.typing.toFixed(3)),
    };
  }
}
