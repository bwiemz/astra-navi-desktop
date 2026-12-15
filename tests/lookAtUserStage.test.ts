import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Canvas2DContextLike } from "../src/renderer/src/canvas2dStage.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import {
  LOOK_AT_USER_TAIL_MS,
  type StageReachGeometry,
  type StageWorkPresence,
} from "../src/shared/workPresence.ts";
import {
  createHeadlessStage,
  frames,
  PMX_URL,
  restoreGlobals,
  STAGE_H,
  STAGE_W,
  type HeadlessStage,
} from "./helpers/headlessStage.ts";

/**
 * She looks at him while he speaks or types to her (`Stage.setUserAttention`), on the real
 * `Stage` under Babylon's `NullEngine`: with her bundled MMD model, and with a 2D sprite rig.
 * Where she looks is read from the stage's own gaze diagnostics (`debugSnapshot().info`), which
 * follow the springs that turn her eyes and head. The gaze order (RB32), highest first: her hand
 * while it reaches, then him, then a work `look` cue, then the desktop cursor and idle gaze.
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

interface AttentionStage extends HeadlessStage {
  setUserAttention(source: "voice" | "typing", active: boolean): void;
  setThinking(thinking: boolean): void;
  setDesktopCursorDirection(dx: number, dy: number, nowMs?: number): boolean;
  clearDesktopCursorDirection(): void;
  getReachGeometry(): StageReachGeometry | null;
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: { ctx?: Canvas2DContextLike; loadAsset?: (assetPath: string) => Promise<unknown> },
  ): Promise<boolean>;
  feedPresenceFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs?: number,
  ): { present: boolean; gazeTarget: { x: number; y: number } | null };
}

/** Straight ahead, out of the screen at him: within this of the middle on the x axis. */
const AHEAD = 0.05;
const TAIL_SEC = LOOK_AT_USER_TAIL_MS / 1000;
/** Room for her micro-saccades, which run while she thinks: 1.45/42 sideways, 0.95/26 up. */
const SACCADE_ROOM = 0.04;

function cue(patch: Partial<StageWorkPresence>): StageWorkPresence {
  return {
    phase: "reach",
    targetId: null,
    kind: "press",
    side: "left",
    handTarget: null,
    modelShiftPx: 0,
    lookDir: null,
    ...patch,
  };
}

function gaze(s: AttentionStage): { eye: [number, number]; head: [number, number] } {
  const { info } = s.debugSnapshot();
  return {
    eye: info["eyeGaze"] as [number, number],
    head: info["headGaze"] as [number, number],
  };
}

/**
 * Runs her frames for about this long with the desktop cursor at the screen edge `dx`. The stage
 * counts the cursor as fresh for 4.5 s of wall time, so it is sent again before every run: a
 * slow machine must not turn the cursor stale in the middle of a test.
 */
function run(s: AttentionStage, seconds: number, cursorDx = 1): void {
  s.clearDesktopCursorDirection();
  s.setDesktopCursorDirection(cursorDx, 0);
  frames(s, seconds);
}

describe("she looks at him while he speaks to her, with her bundled MMD model", () => {
  let stage: AttentionStage | null = null;

  beforeEach(async () => {
    const created = await createHeadlessStage();
    stage = created.stage as AttentionStage;
    expect(await stage.loadModel(PMX_URL)).toBe(true);
    expect(stage.rigKind()).toBe("mmd");
  });

  afterEach(() => {
    stage?.dispose();
    stage = null;
    restoreGlobals();
  });

  it("faces straight out of the screen at him, though the cursor is fresh at the screen's edge", () => {
    const s = stage as AttentionStage;
    run(s, 0.8);
    // Without him speaking, her eyes follow the cursor out to the edge.
    expect(gaze(s).eye[0]).toBeGreaterThan(0.3);

    s.setUserAttention("voice", true);
    run(s, 0.8);
    const { eye, head } = gaze(s);
    expect(Math.abs(eye[0])).toBeLessThan(AHEAD);
    expect(Math.abs(head[0])).toBeLessThan(AHEAD);
  });

  it("goes back to the cursor once he has stopped for the tail, and not before", () => {
    const s = stage as AttentionStage;
    s.setUserAttention("voice", true);
    run(s, 0.8);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    s.setUserAttention("voice", false);
    run(s, TAIL_SEC - 0.3);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);
    run(s, 0.3 + 0.8);
    expect(gaze(s).eye[0]).toBeGreaterThan(0.3);
  });

  it("keeps facing him while he types after he stopped speaking, until both have stopped", () => {
    const s = stage as AttentionStage;
    s.setUserAttention("voice", true);
    s.setUserAttention("typing", true);
    run(s, 0.6);
    s.setUserAttention("voice", false);
    run(s, TAIL_SEC + 0.6);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    s.setUserAttention("typing", false);
    run(s, TAIL_SEC + 0.8);
    expect(gaze(s).eye[0]).toBeGreaterThan(0.3);
  });

  it("turns from a look toward a window she cannot reach to him while he speaks (RB32)", () => {
    const s = stage as AttentionStage;
    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: -1, dy: 0 } }));
    run(s, 0.8);
    expect(gaze(s).eye[0]).toBeLessThan(-0.2);

    s.setUserAttention("voice", true);
    run(s, 0.8);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    // Once he has stopped, the look cue has her eyes again, not the cursor.
    s.setUserAttention("voice", false);
    run(s, TAIL_SEC + 0.8);
    expect(gaze(s).eye[0]).toBeLessThan(-0.2);
  });

  it("keeps her eyes on her hand while it reaches, though he is speaking (RB32)", () => {
    const s = stage as AttentionStage;
    s.setUserAttention("voice", true);
    run(s, 0.8);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    // A screen-left spot her right hand can reach: out from her shoulder and a little up.
    const handTarget = {
      x: geometry.leftShoulder.x - geometry.radiusPx * 0.75,
      y: geometry.leftShoulder.y - geometry.radiusPx * 0.2,
    };
    s.setWorkPresence(cue({ targetId: "t-1", handTarget }));
    run(s, 0.5);
    expect(gaze(s).eye[0]).toBeLessThan(-0.1);

    // Her hand comes down, and he is still speaking: her eyes come back to him.
    s.setWorkPresence(cue({ phase: "done" }));
    run(s, 0.8);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);
  });

  // Thinking, oculesics turns her eyes up and aside; a layer of RB32 holds them instead. Without
  // the hold she is 0.25 or more further off than each bound below.
  it("keeps her eyes down on her reaching hand while she thinks, and looks up again after", () => {
    const s = stage as AttentionStage;
    s.setThinking(true);
    run(s, 0.8);
    expect(gaze(s).eye[1]).toBeGreaterThan(0.15);

    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const handTarget = {
      x: geometry.leftShoulder.x - geometry.radiusPx * 0.75,
      y: geometry.leftShoulder.y - geometry.radiusPx * 0.2,
    };
    s.setWorkPresence(cue({ targetId: "t-2", handTarget }));
    run(s, 0.8);
    const reaching = gaze(s);
    expect(reaching.eye[0]).toBeLessThan(-0.5);
    expect(reaching.eye[1]).toBeLessThan(-0.15);

    s.setWorkPresence(cue({ phase: "done" }));
    run(s, 1.2);
    expect(gaze(s).eye[1]).toBeGreaterThan(0.15);
  });

  it("faces him while he types, though she is thinking", () => {
    const s = stage as AttentionStage;
    s.setThinking(true);
    s.setUserAttention("typing", true);
    run(s, 1.2);
    const { eye, head } = gaze(s);
    expect(Math.abs(eye[0])).toBeLessThan(AHEAD + SACCADE_ROOM);
    expect(Math.abs(head[0])).toBeLessThan(AHEAD);
    expect(eye[1]).toBeLessThan(0.1 + SACCADE_ROOM);
  });

  it("turns all the way to a look cue, though she is thinking", () => {
    const s = stage as AttentionStage;
    s.setThinking(true);
    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: 1, dy: 0 } }));
    run(s, 1.2);
    const { eye } = gaze(s);
    expect(eye[0]).toBeGreaterThan(0.8 - SACCADE_ROOM);
    expect(Math.abs(eye[1])).toBeLessThan(AHEAD + SACCADE_ROOM);
  });
});

describe("she looks at him while he speaks to her, with a 2D sprite rig", () => {
  let stage: AttentionStage | null = null;

  beforeEach(async () => {
    const created = await createHeadlessStage();
    stage = created.stage as AttentionStage;
    const loaded = await stage.load2DSpriteRig(SPRITE_RIG, {
      ctx: mock2DCtx,
      loadAsset: async (assetPath) => ({ src: assetPath }),
    });
    expect(loaded).toBe(true);
    expect(stage.rigKind()).toBe("sprite2d");
  });

  afterEach(() => {
    stage?.dispose();
    stage = null;
    restoreGlobals();
  });

  it("faces him over the cursor and a look cue, and turns back once he has stopped for the tail", () => {
    const s = stage as AttentionStage;
    run(s, 0.5);
    expect(gaze(s).eye[0]).toBeCloseTo(0.65, 2);

    s.setUserAttention("typing", true);
    run(s, 0.5);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: -1, dy: 0 } }));
    run(s, 0.5);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);

    s.setUserAttention("typing", false);
    run(s, TAIL_SEC - 0.3);
    expect(Math.abs(gaze(s).eye[0])).toBeLessThan(AHEAD);
    run(s, 0.3 + 0.5);
    expect(gaze(s).eye[0]).toBeCloseTo(-1, 2);
  });

  it("keeps her eyes on the side she points to for a reach, though he is speaking (RB32)", () => {
    const s = stage as AttentionStage;
    s.setUserAttention("voice", true);
    run(s, 0.5);
    s.setWorkPresence(cue({ targetId: "s-right", side: "right", handTarget: { x: 260, y: 200 } }));
    run(s, 0.5);
    expect(gaze(s).eye[0]).toBeCloseTo(0.8, 2);
  });

  it("looks at his face where her webcam presence sees it, rather than straight ahead", () => {
    const s = stage as AttentionStage;
    // Webcam presence as the camera loop runs it, without a camera: frames fed straight in.
    (
      s as unknown as { presenceTracker: { setEnabled(on: boolean): void } }
    ).presenceTracker.setEnabled(true);
    const w = 32;
    const h = 24;
    const bg = new Uint8Array(w * h).fill(60);
    const leanRight = new Uint8Array(bg);
    for (let y = 4; y < 14; y += 1) {
      for (let x = 2; x < 9; x += 1) leanRight[y * w + x] = 225;
    }
    s.feedPresenceFrame(bg, w, h, 1000);
    s.feedPresenceFrame(leanRight, w, h, 1250);
    s.feedPresenceFrame(bg, w, h, 1700);
    const face = s.feedPresenceFrame(leanRight, w, h, 1950);
    expect(face.present).toBe(true);
    const faceX = face.gazeTarget?.x ?? 0;
    expect(faceX).toBeGreaterThan(0.2);

    // The cursor at the other edge has her eyes until he speaks.
    run(s, 0.5, -1);
    expect(gaze(s).eye[0]).toBeLessThan(-0.5);
    s.setUserAttention("voice", true);
    run(s, 0.5, -1);
    expect(gaze(s).eye[0]).toBeCloseTo(faceX, 2);
  });
});

const mock2DCtx: Canvas2DContextLike = {
  clearRect: () => undefined,
  save: () => undefined,
  restore: () => undefined,
  translate: () => undefined,
  rotate: () => undefined,
  scale: () => undefined,
  drawImage: () => undefined,
  beginPath: () => undefined,
  closePath: () => undefined,
  arc: () => undefined,
  ellipse: () => undefined,
  moveTo: () => undefined,
  lineTo: () => undefined,
  fill: () => undefined,
  stroke: () => undefined,
  globalAlpha: 1,
  canvas: { width: STAGE_W, height: STAGE_H },
};

const SPRITE_RIG: LayeredSpriteRigManifest = {
  version: 1,
  name: "Look-at-him test 2D",
  width: 512,
  height: 512,
  layers: [
    {
      id: "body",
      role: "body",
      asset: "body.png",
      zIndex: 0,
      anchorX: 0.5,
      anchorY: 0.5,
      opacity: 1,
    },
  ],
  visemeAssets: {},
  moodOverlays: {},
};
