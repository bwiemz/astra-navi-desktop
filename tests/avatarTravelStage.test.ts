import type { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PERCH_TELEMETRY } from "../src/shared/windowPerching.ts";
import type { StageReachGeometry, StageWorkPresence } from "../src/shared/workPresence.ts";
import {
  createHeadlessStage,
  frames,
  mmdBonePx,
  mmdBoneWorld,
  PMX_URL,
  projectToCanvas,
  restoreGlobals,
  type HeadlessCanvas,
  type HeadlessStage,
} from "./helpers/headlessStage.ts";

/**
 * Her flight, datapad, typing and "done" on the real `Stage` under Babylon's `NullEngine`, with
 * her own bundled model (`assets/models/ai-navigator/ai-navigator.pmx`) loaded through the
 * stage's real load path. Where her head, hands and feet go is measured from the MMD runtime's
 * own bone matrices and the stage camera, never from the code under test (`avatarTravel.ts`).
 */

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessStageEngine extends NullEngine {
    override getDeltaTime(): number {
      return 33;
    }
  }
  return { Engine: HeadlessStageEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

interface TravelStage extends HeadlessStage {
  getReachGeometry(): StageReachGeometry | null;
  yieldGpuTo2D(options?: { ctx?: null; portraitSnapshot?: string | null }): Promise<unknown>;
  restoreGpuFrom2D(): unknown;
}

interface Internals {
  rig: { mmdModel?: { ikSolverStates: Uint8Array } } | null;
  transientPropDatapad: { mesh: { position: Vector3 } } | null;
}

const BONES = {
  head: "頭",
  centre: "センター",
  hips: "腰",
  rightShoulder: "右腕",
  leftShoulder: "左腕",
  rightWrist: "右手首",
  leftWrist: "左手首",
  rightAnkle: "右足首",
  leftAnkle: "左足首",
} as const;
type BoneKey = keyof typeof BONES;

interface Pose {
  px: Record<BoneKey, { x: number; y: number }>;
  z: Record<BoneKey, number>;
}

function measure(stage: HeadlessStage): Pose {
  const px = {} as Pose["px"];
  const z = {} as Pose["z"];
  for (const [key, name] of Object.entries(BONES) as [BoneKey, string][]) {
    px[key] = mmdBonePx(stage, name);
    z[key] = mmdBoneWorld(stage, name).z;
  }
  return { px, z };
}

function cue(
  phase: StageWorkPresence["phase"],
  patch: Partial<StageWorkPresence> = {},
): StageWorkPresence {
  return {
    phase,
    targetId: "t-1",
    kind: "window",
    side: "right",
    handTarget: null,
    modelShiftPx: 0,
    lookDir: null,
    ...patch,
  };
}

function travelInfo(stage: HeadlessStage): Record<string, number> {
  return stage.debugSnapshot().info["travel"] as Record<string, number>;
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function ikStates(stage: HeadlessStage): number[] {
  const states = (stage as unknown as Internals).rig?.mmdModel?.ikSolverStates;
  return states ? Array.from(states) : [];
}

/** The datapad's centre as drawn on the canvas, and its depth. */
function datapad(stage: HeadlessStage): { px: { x: number; y: number }; z: number } {
  const prop = (stage as unknown as Internals).transientPropDatapad;
  if (!prop) throw new Error("no datapad prop");
  const at = prop.mesh.position.clone();
  return { px: projectToCanvas(stage, at), z: at.z };
}

describe("her flight and work on the real stage with her bundled MMD model", () => {
  let stage: TravelStage | null = null;
  let canvas: HeadlessCanvas | null = null;
  let rest: Pose | null = null;

  const velocity = (x: number, y: number): void => {
    stage?.setPerchTelemetry({ ...DEFAULT_PERCH_TELEMETRY, velocity: { x, y } });
  };

  beforeEach(async () => {
    const made = await createHeadlessStage();
    stage = made.stage as TravelStage;
    canvas = made.canvas;
    expect(await stage.loadModel(PMX_URL)).toBe(true);
    expect(stage.rigKind()).toBe("mmd");
    frames(stage, 0.3);
    rest = measure(stage);
  });

  afterEach(() => {
    stage?.dispose();
    stage = null;
    restoreGlobals();
  });

  it("leans and turns toward where she flies, trails her feet, lifts, and lands where she stood", () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    expect(ikStates(s).length).toBeGreaterThan(0);
    s.setWorkPresence(cue("travel"));
    velocity(1200, 0);
    frames(s, 0.6);
    const right = measure(s);
    // Toward screen right: her head goes right, forward (nearer the viewer at -z) and up.
    expect(right.px.head.x).toBeGreaterThan(r.px.head.x + 6);
    expect(right.z.head).toBeLessThan(r.z.head - 0.5);
    // Turned toward screen right: her right shoulder (screen left) comes forward of her left.
    expect(right.z.rightShoulder).toBeLessThan(right.z.leftShoulder - 0.3);
    // Lifted about 10 px into her hover.
    expect(r.px.centre.y - right.px.centre.y).toBeGreaterThan(7);
    expect(r.px.centre.y - right.px.centre.y).toBeLessThan(13);
    // Feet trailing behind her (her leg IK is off for it), arms swept back from her shoulders.
    expect(right.z.leftAnkle).toBeGreaterThan(r.z.leftAnkle + 1);
    expect(right.z.rightAnkle).toBeGreaterThan(r.z.rightAnkle + 1);
    expect(ikStates(s).every((state) => state === 0)).toBe(true);
    for (const side of ["right", "left"] as const) {
      const wrist = `${side}Wrist` as const;
      const shoulder = `${side}Shoulder` as const;
      expect(right.z[wrist] - right.z[shoulder]).toBeGreaterThan(r.z[wrist] - r.z[shoulder] + 0.3);
    }

    velocity(-1200, 0);
    frames(s, 0.4);
    const left = measure(s);
    expect(left.px.head.x).toBeLessThan(r.px.head.x - 6);
    expect(left.z.leftShoulder).toBeLessThan(left.z.rightShoulder - 0.3);

    // The window settles, she lands, and stands where she stood with her IK back on.
    velocity(0, 0);
    s.setWorkPresence(cue("arrive"));
    frames(s, 0.7);
    const landed = measure(s);
    for (const key of ["head", "centre", "leftAnkle", "rightAnkle", "leftWrist"] as const) {
      expect(distance(landed.px[key], r.px[key])).toBeLessThan(1.5);
    }
    expect(ikStates(s).every((state) => state === 1)).toBe(true);
    const info = travelInfo(s);
    for (const key of ["hipsPitchDeg", "hipsRollDeg", "bodyYawDeg", "liftPx", "pad", "typing"]) {
      expect(info[key]).toBe(0);
    }
    expect(info["opacity"]).toBe(1);
    expect(canvas?.style.opacity).toBe("");
  });

  it("holds the datapad at her chest in both hands, taps it, and puts it away when done", () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    expect(s.getTransientPropsState().datapad.active).toBe(false);
    s.setWorkPresence(cue("work", { targetId: null, kind: "datapad" }));
    frames(s, 0.6);
    const props = s.getTransientPropsState().datapad;
    expect(props.active).toBe(true);
    expect(props.triangles).toBe(12);
    expect(props.drawCalls).toBe(1);
    const held = measure(s);
    for (const side of ["right", "left"] as const) {
      const wrist = held.px[`${side}Wrist`];
      // In front of her, at her chest: below her shoulders, above her hips.
      expect(held.z[`${side}Wrist`]).toBeLessThan(held.z[`${side}Shoulder`] - 0.5);
      expect(wrist.y).toBeGreaterThan(held.px.rightShoulder.y);
      expect(wrist.y).toBeLessThan(held.px.hips.y);
      // Brought in toward her middle, inside her shoulders.
      expect(wrist.x).toBeGreaterThan(held.px.rightShoulder.x);
      expect(wrist.x).toBeLessThan(held.px.leftShoulder.x);
    }
    // The pad sits between her hands, a little nearer the viewer than they are.
    const pad = datapad(s);
    expect(pad.px.x).toBeGreaterThan(held.px.rightWrist.x);
    expect(pad.px.x).toBeLessThan(held.px.leftWrist.x);
    expect(Math.abs(pad.px.y - (held.px.rightWrist.y + held.px.leftWrist.y) / 2)).toBeLessThan(6);
    expect(pad.z).toBeLessThan(Math.min(held.z.rightWrist, held.z.leftWrist));
    // A finger tapping: her right hand beats a little, her left holds still.
    const right: number[] = [];
    const left: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      frames(s, 0.033);
      right.push(mmdBonePx(s, BONES.rightWrist).y);
      left.push(mmdBonePx(s, BONES.leftWrist).y);
    }
    const spread = (values: number[]): number => Math.max(...values) - Math.min(...values);
    expect(spread(right)).toBeGreaterThan(0.2);
    expect(spread(left)).toBeLessThan(spread(right));

    s.setWorkPresence(cue("done", { targetId: null, kind: null }));
    frames(s, 0.9);
    expect(s.getTransientPropsState().datapad.active).toBe(false);
    const after = measure(s);
    expect(distance(after.px.rightWrist, r.px.rightWrist)).toBeLessThan(2);
    expect(distance(after.px.leftWrist, r.px.leftWrist)).toBeLessThan(2);
  });

  it("types turned toward the window, and a reach's arm is the reach's however typing blends", () => {
    const s = stage as TravelStage;
    s.setWorkPresence(cue("work", { kind: "type", side: "left" }));
    frames(s, 0.6);
    const typing = measure(s);
    expect(travelInfo(s)["typing"]).toBe(1);
    for (const side of ["right", "left"] as const) {
      expect(typing.z[`${side}Wrist`]).toBeLessThan(typing.z[`${side}Shoulder`] - 0.5);
    }
    // Turned toward screen left: her left shoulder (screen right) comes forward.
    expect(typing.z.leftShoulder).toBeLessThan(typing.z.rightShoulder - 0.1);

    // A reach while her typing pose is still easing out: her right hand lands on the spot.
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const handTarget = {
      x: geometry.leftShoulder.x - geometry.radiusPx * 0.75,
      y: geometry.leftShoulder.y - geometry.radiusPx * 0.2,
    };
    s.setWorkPresence(cue("reach", { kind: "press", side: "left", handTarget }));
    const path: { x: number; y: number }[] = [];
    for (let i = 0; i < 15; i += 1) {
      frames(s, 0.033);
      path.push(mmdBonePx(s, BONES.rightWrist));
    }
    expect(distance(path.at(-1) ?? { x: 0, y: 0 }, handTarget)).toBeLessThan(2);
    // No step of the hand is a jump: at most this share of her arm's length, however large she is.
    const step = geometry.radiusPx * 0.375;
    for (let i = 1; i < path.length; i += 1) {
      expect(distance(path[i] ?? handTarget, path[i - 1] ?? handTarget)).toBeLessThan(step);
    }
    // Typing again after it (Task 10 lets go of the reach on any other cue): no snapping.
    s.setWorkPresence(cue("work", { kind: "type", side: "left" }));
    let last = mmdBonePx(s, BONES.rightWrist);
    for (let i = 0; i < 15; i += 1) {
      frames(s, 0.033);
      const now = mmdBonePx(s, BONES.rightWrist);
      expect(Number.isFinite(now.x) && Number.isFinite(now.y)).toBe(true);
      expect(distance(now, last)).toBeLessThan(step);
      last = now;
    }
  });

  it("under reduced motion fades out at take-off and back in on landing, with no flight pose", () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    s.setReducedMotion(true);
    s.setWorkPresence(cue("travel"));
    velocity(1200, 0);
    frames(s, 0.08);
    const fading = Number(canvas?.style.opacity);
    expect(fading).toBeGreaterThan(0);
    expect(fading).toBeLessThan(1);
    frames(s, 0.2);
    expect(canvas?.style.opacity).toBe("0.000");
    const flying = measure(s);
    expect(distance(flying.px.head, r.px.head)).toBeLessThan(1);
    expect(distance(flying.px.centre, r.px.centre)).toBeLessThan(0.5);
    expect(ikStates(s).every((state) => state === 1)).toBe(true);

    velocity(0, 0);
    s.setWorkPresence(cue("arrive"));
    frames(s, 0.08);
    expect(Number(canvas?.style.opacity)).toBeGreaterThan(0);
    frames(s, 0.2);
    expect(canvas?.style.opacity).toBe("");
  });

  it("comes down with her leg IK on when her flight ends while a 2D picture stands in for her", async () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    s.setWorkPresence(cue("travel"));
    velocity(1200, 0);
    frames(s, 0.6);
    expect(ikStates(s).every((state) => state === 0)).toBe(true);
    // The desktop app asks for the GPU back mid-flight, and presence pauses while it has it.
    await s.yieldGpuTo2D({ ctx: null, portraitSnapshot: null });
    s.setWorkPresence(cue("home", { targetId: null, kind: null }));
    velocity(0, 0);
    frames(s, 1);
    expect(travelInfo(s)["liftPx"]).toBe(0);
    s.restoreGpuFrom2D();
    frames(s, 0.1);
    const back = measure(s);
    expect(distance(back.px.centre, r.px.centre)).toBeLessThan(0.5);
    expect(ikStates(s).every((state) => state === 1)).toBe(true);
  });

  it("leans on the way home while her window moves, and stands with her IK on once it stops", () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    s.setWorkPresence(cue("travel"));
    velocity(1200, 0);
    frames(s, 0.6);
    velocity(0, 0);
    s.setWorkPresence(cue("arrive"));
    frames(s, 0.7);
    s.setWorkPresence(cue("done", { targetId: null, kind: null }));
    frames(s, 1.5);
    // `return` comes as the flight home starts, before her window moves.
    s.setWorkPresence(cue("return", { targetId: null, kind: null }));
    frames(s, 0.1);
    expect(travelInfo(s)["hipsPitchDeg"]).toBe(0);
    velocity(-1200, 0);
    frames(s, 0.4);
    const flying = measure(s);
    // Toward screen left: her head goes left, her left shoulder (screen right) comes forward,
    // her feet trail with her leg IK off; and she does not lift on the way home.
    expect(flying.px.head.x).toBeLessThan(r.px.head.x - 6);
    expect(flying.z.leftShoulder).toBeLessThan(flying.z.rightShoulder - 0.3);
    expect(flying.z.leftAnkle).toBeGreaterThan(r.z.leftAnkle + 1);
    expect(ikStates(s).every((state) => state === 0)).toBe(true);
    expect(Math.abs(flying.px.centre.y - r.px.centre.y)).toBeLessThan(1.5);
    expect(canvas?.style.opacity).toBe("");

    // Her window slows as the spring settles; she is home, standing where she stood.
    for (const x of [-800, -400, -150, -40, -3, 0]) {
      velocity(x, 0);
      frames(s, 0.1);
    }
    frames(s, 0.3);
    const landed = measure(s);
    for (const key of ["head", "centre", "leftAnkle", "rightAnkle", "leftWrist"] as const) {
      expect(distance(landed.px[key], r.px[key])).toBeLessThan(1.5);
    }
    expect(ikStates(s).every((state) => state === 1)).toBe(true);
    const info = travelInfo(s);
    for (const key of ["hipsPitchDeg", "hipsRollDeg", "bodyYawDeg", "liftPx"]) {
      expect(info[key]).toBe(0);
    }
  });

  it("nods and perks at 'done', then is still again", () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    s.setWorkPresence(cue("done", { targetId: null, kind: null }));
    frames(s, 0.35);
    // Chest up: her head goes back, away from the viewer.
    expect(measure(s).z.head).toBeGreaterThan(r.z.head + 0.15);
    frames(s, 1.5);
    expect(distance(measure(s).px.head, r.px.head)).toBeLessThan(1.5);
    expect(travelInfo(s)["hipsPitchDeg"]).toBe(0);
  });

  it("comes in standing and fully shown when her model is swapped mid-flight", async () => {
    const s = stage as TravelStage;
    const r = rest as Pose;
    s.setReducedMotion(true);
    s.setWorkPresence(cue("travel"));
    frames(s, 0.3);
    expect(canvas?.style.opacity).toBe("0.000");
    expect(await s.loadModel(PMX_URL)).toBe(true);
    expect(canvas?.style.opacity).toBe("");
    s.setReducedMotion(false);
    frames(s, 0.3);
    const fresh = measure(s);
    expect(distance(fresh.px.centre, r.px.centre)).toBeLessThan(0.5);
    for (const value of Object.values(fresh.px)) {
      expect(Number.isFinite(value.x) && Number.isFinite(value.y)).toBe(true);
    }
  });
});
