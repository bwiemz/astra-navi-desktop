import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Canvas2DContextLike } from "../src/renderer/src/canvas2dStage.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import type { StageReachGeometry, StageWorkPresence } from "../src/shared/workPresence.ts";

/**
 * Her hand reaching the real spot she is about to press, on the real `Stage` under Babylon's
 * `NullEngine`, with her own bundled model (`assets/models/ai-navigator/ai-navigator.pmx`) loaded
 * through the stage's real load path. Where the wrist lands is measured from the MMD runtime's
 * own bone matrices and the stage camera, never from the code under test.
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

const W = 280;
const H = 430;
const FRAME_SEC = 0.033;
const PMX_URL = pathToFileURL(
  join(process.cwd(), "assets/models/ai-navigator/ai-navigator.pmx"),
).href;

/** Babylon loads files with XMLHttpRequest, which Node lacks: this one serves file:// URLs. */
class FileXhr {
  static readonly DONE = 4;
  readyState = 0;
  status = 0;
  statusText = "";
  response: ArrayBuffer | null = null;
  responseText = "";
  responseType = "";
  responseURL = "";
  private url = "";
  private readonly listeners = new Map<string, Set<() => void>>();
  open(_method: string, url: string): void {
    this.url = url;
    this.readyState = 1;
  }
  setRequestHeader(): void {}
  getResponseHeader(): null {
    return null;
  }
  getAllResponseHeaders(): string {
    return "";
  }
  overrideMimeType(): void {}
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  abort(): void {}
  send(): void {
    setTimeout(() => {
      try {
        const bytes = readFileSync(fileURLToPath(this.url));
        this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        this.status = 200;
      } catch {
        this.status = 404;
      }
      this.readyState = 4;
      for (const fn of [...(this.listeners.get("readystatechange") ?? [])]) fn();
      for (const fn of [...(this.listeners.get("loadend") ?? [])]) fn();
    }, 0);
  }
}

interface MmdBoneLike {
  name: string;
  linkedBone: { rotationQuaternion: Quaternion };
  getWorldMatrixToRef(target: Matrix): Matrix;
}

interface StageInternals {
  rig: {
    mmdModel?: { runtimeBones: readonly MmdBoneLike[]; mesh: { getWorldMatrix(): Matrix } };
    vrmRig?: { humanNodes: ReadonlyMap<string, { getAbsolutePosition(): Vector3 }> };
  } | null;
  camera: { getTransformationMatrix(): Matrix };
}

interface ReachStage {
  loadModel(url: string): Promise<boolean>;
  loadAvatarBytes(bytes: Uint8Array, filename: string): Promise<{ ok: boolean; format?: string }>;
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: { ctx?: Canvas2DContextLike; loadAsset?: (assetPath: string) => Promise<unknown> },
  ): Promise<boolean>;
  rigKind(): string | null;
  yieldGpuTo2D(options?: {
    manifest?: LayeredSpriteRigManifest;
    ctx?: Canvas2DContextLike | null;
    loadAsset?: (assetPath: string) => Promise<unknown>;
  }): Promise<unknown>;
  restoreGpuFrom2D(): unknown;
  setReducedMotion(reduced: boolean): void;
  lookAt(x: number, y: number): void;
  setWorkPresence(msg: StageWorkPresence): void;
  getReachGeometry(): StageReachGeometry | null;
  applyToolActivityChoreography(label: string): unknown;
  getTransientPropsState(): { datapad: { active: boolean } };
  onReachReady(listener: (targetId: string) => void): () => void;
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

const g = globalThis as unknown as Record<string, unknown>;
const saved = [
  "window",
  "document",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "XMLHttpRequest",
].map((key) => [key, g[key]] as const);

function restoreGlobals(): void {
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(g, key);
    else g[key] = value;
  }
}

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
  canvas: { width: W, height: H },
};

function mockCanvas(id: string): Record<string, unknown> {
  return {
    id,
    width: W,
    height: H,
    clientWidth: W,
    clientHeight: H,
    // The headless engine is handed the canvas as its options and reads its size from these.
    renderWidth: W,
    renderHeight: H,
    hidden: id !== "stage",
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    getContext: (kind: string) => (id === "stage-2d" && kind === "2d" ? mock2DCtx : null),
    toDataURL: () => "data:image/png;base64,",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

async function createStage(): Promise<ReachStage> {
  const canvas = mockCanvas("stage");
  const canvas2d = mockCanvas("stage-2d");
  g["XMLHttpRequest"] = FileXhr;
  g["requestAnimationFrame"] = () => 1;
  g["cancelAnimationFrame"] = () => undefined;
  g["window"] = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  g["document"] = {
    visibilityState: "visible",
    getElementById: (id: string) => (id === "stage-2d" ? canvas2d : id === "stage" ? canvas : null),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const stageModuleUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
  const { Stage } = (await import(stageModuleUrl)) as {
    Stage: { create(canvas: unknown, options?: { canvas2d?: unknown }): Promise<ReachStage> };
  };
  return Stage.create(canvas, { canvas2d });
}

function internals(stage: ReachStage): StageInternals {
  return stage as unknown as StageInternals;
}

function project(stage: ReachStage, world: Vector3): { x: number; y: number } {
  const ndc = Vector3.TransformCoordinates(
    world,
    internals(stage).camera.getTransformationMatrix(),
  );
  return { x: (ndc.x * 0.5 + 0.5) * W, y: (0.5 - ndc.y * 0.5) * H };
}

function mmdBone(stage: ReachStage, name: string): MmdBoneLike {
  const bone = internals(stage).rig?.mmdModel?.runtimeBones.find((b) => b.name === name);
  if (!bone) throw new Error(`no MMD bone ${name}`);
  return bone;
}

/** Where an MMD bone is drawn on the canvas, in CSS px, from the runtime's own matrices. */
function mmdBonePx(stage: ReachStage, name: string): { x: number; y: number } {
  const model = internals(stage).rig?.mmdModel;
  if (!model) throw new Error("no MMD model");
  const local = mmdBone(stage, name).getWorldMatrixToRef(new Matrix()).getTranslation();
  return project(stage, Vector3.TransformCoordinates(local, model.mesh.getWorldMatrix()));
}

function frames(stage: ReachStage, seconds: number): void {
  const count = Math.round(seconds / FRAME_SEC);
  for (let i = 0; i < count; i += 1) stage.debugSnapshot();
}

function reachInfo(stage: ReachStage): {
  reachWeight: number;
  readyFraction: number;
  shiftPx: number;
} {
  return stage.debugSnapshot().info["workPresence"] as {
    reachWeight: number;
    readyFraction: number;
    shiftPx: number;
  };
}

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

function finiteQuat(q: Quaternion | undefined): boolean {
  return q !== undefined && [q.x, q.y, q.z, q.w].every(Number.isFinite);
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** A screen-left spot her right hand can reach: out from her shoulder and a little up. */
function reachableLeftTarget(geometry: StageReachGeometry, shiftPx = 0): { x: number; y: number } {
  return {
    x: geometry.leftShoulder.x + shiftPx - geometry.radiusPx * 0.75,
    y: geometry.leftShoulder.y - geometry.radiusPx * 0.2,
  };
}

describe("avatar reach on the real stage with her bundled MMD model", () => {
  let stage: ReachStage | null = null;

  beforeEach(async () => {
    stage = await createStage();
    expect(await stage.loadModel(PMX_URL)).toBe(true);
    expect(stage.rigKind()).toBe("mmd");
  });

  afterEach(() => {
    stage?.dispose();
    stage = null;
    restoreGlobals();
  });

  it("reports her shoulders and arm reach on the canvas as soon as the model is in", () => {
    const s = stage as ReachStage;
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    expect(geometry.canvas).toEqual({ width: W, height: H });
    expect(geometry.shiftMaxPx).toBe(90);
    expect(geometry.radiusPx).toBeGreaterThan(10);
    for (const p of [geometry.leftShoulder, geometry.rightShoulder]) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(W);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(H);
    }
    // "left" is screen left: her right shoulder, since she faces the viewer.
    expect(geometry.leftShoulder.x).toBeLessThan(geometry.rightShoulder.x);
    frames(s, 0.2);
    const drawn = mmdBonePx(s, "右腕");
    expect(distance(drawn, geometry.leftShoulder)).toBeLessThan(3);
  });

  it("puts her right wrist on a screen-left target, eyes on it, and is ready once", () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const restingWrist = mmdBonePx(s, "右手首");
    const handTarget = reachableLeftTarget(geometry);
    const ready: string[] = [];
    s.onReachReady((id) => ready.push(id));
    // The target is far enough from where her hand hangs that landing on it means she reached.
    expect(distance(restingWrist, handTarget)).toBeGreaterThan(geometry.radiusPx * 0.8);

    s.setWorkPresence(cue({ targetId: "t-1", handTarget }));
    frames(s, 0.5);
    expect(distance(mmdBonePx(s, "右手首"), handTarget)).toBeLessThan(2);
    expect(ready).toEqual(["t-1"]);
    const eyeGaze = s.debugSnapshot().info["eyeGaze"] as [number, number];
    expect(eyeGaze[0]).toBeLessThan(-0.1);
    // Held until the next cue that is not a reach.
    frames(s, 0.5);
    expect(distance(mmdBonePx(s, "右手首"), handTarget)).toBeLessThan(2);
    expect(ready).toEqual(["t-1"]);

    s.setWorkPresence(cue({ phase: "done" }));
    frames(s, 0.396);
    expect(reachInfo(s).reachWeight).toBe(0);
    expect(distance(mmdBonePx(s, "右手首"), restingWrist)).toBeLessThan(3);
    expect(ready).toEqual(["t-1"]);
  });

  it("never reports a reach that was superseded or cleared before her hand got there", () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const ready: string[] = [];
    const stop = s.onReachReady((id) => ready.push(id));
    s.setWorkPresence(cue({ targetId: "old", handTarget: reachableLeftTarget(geometry) }));
    frames(s, 0.1);
    s.setWorkPresence(cue({ targetId: "new", handTarget: reachableLeftTarget(geometry) }));
    frames(s, 0.5);
    expect(ready).toEqual(["new"]);
    s.setWorkPresence(cue({ targetId: "gone", handTarget: reachableLeftTarget(geometry) }));
    frames(s, 0.1);
    s.setWorkPresence(cue({ phase: "travel", targetId: "gone" }));
    frames(s, 0.5);
    expect(ready).toEqual(["new"]);
    stop();
    s.setWorkPresence(cue({ targetId: "after-stop", handTarget: reachableLeftTarget(geometry) }));
    frames(s, 0.5);
    expect(ready).toEqual(["new"]);
  });

  it("shifts her sideways while reaching, still lands the hand, and comes back", () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const shiftPx = 40;
    const handTarget = reachableLeftTarget(geometry, shiftPx);
    s.setWorkPresence(cue({ targetId: "t-shift", handTarget, modelShiftPx: shiftPx }));
    frames(s, 0.6);
    expect(mmdBonePx(s, "右腕").x - geometry.leftShoulder.x).toBeCloseTo(shiftPx, -1);
    expect(distance(mmdBonePx(s, "右手首"), handTarget)).toBeLessThan(2);
    // The geometry she reports is for her unshifted place, which is what the app plans with.
    const during = s.getReachGeometry();
    expect(during && distance(during.leftShoulder, geometry.leftShoulder)).toBeLessThan(1);

    s.setWorkPresence(cue({ phase: "home" }));
    frames(s, 0.8);
    expect(Math.abs(reachInfo(s).shiftPx)).toBeLessThan(0.5);
    expect(distance(mmdBonePx(s, "右腕"), geometry.leftShoulder)).toBeLessThan(3);
  });

  it("RB47: hides the floating datapad while her hand is reaching and brings it back afterwards", () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    s.applyToolActivityChoreography("Reading the screen");
    frames(s, 0.1);
    expect(s.getTransientPropsState().datapad.active).toBe(true);

    s.setWorkPresence(
      cue({ targetId: "t-pad", handTarget: reachableLeftTarget(geometry, 40), modelShiftPx: 40 }),
    );
    frames(s, 0.6);
    expect(s.getTransientPropsState().datapad.active).toBe(false);

    s.setWorkPresence(cue({ phase: "home" }));
    frames(s, 0.05);
    // Still easing back: her body has not returned, so the pad stays away.
    expect(s.getTransientPropsState().datapad.active).toBe(false);
    frames(s, 1);
    expect(Math.abs(reachInfo(s).shiftPx)).toBeLessThan(0.5);
    expect(s.getTransientPropsState().datapad.active).toBe(true);
  });

  it("ends a reach when the model is swapped, and the next frame's arm rotations are finite", async () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const ready: string[] = [];
    s.onReachReady((id) => ready.push(id));
    s.setWorkPresence(cue({ targetId: "t-swap", handTarget: reachableLeftTarget(geometry) }));
    frames(s, 0.1);
    expect(await s.loadModel(PMX_URL)).toBe(true);
    s.debugSnapshot();
    for (const name of ["右腕", "右ひじ", "左腕", "左ひじ"]) {
      expect(finiteQuat(mmdBone(s, name).linkedBone.rotationQuaternion)).toBe(true);
    }
    expect(reachInfo(s).reachWeight).toBe(0);
    frames(s, 0.5);
    expect(ready).toEqual([]);
    for (const name of ["右腕", "右ひじ"]) {
      expect(finiteQuat(mmdBone(s, name).linkedBone.rotationQuaternion)).toBe(true);
    }
  });

  it("M1: yielded to 2D for a game, she points toward the side and is ready at once", async () => {
    const s = stage as ReachStage;
    frames(s, 0.1);
    await s.yieldGpuTo2D({
      manifest: SPRITE_RIG,
      ctx: mock2DCtx,
      loadAsset: async (assetPath) => ({ src: assetPath }),
    });
    // The 3D model is still loaded, so her arm geometry is still reported.
    const geometry = s.getReachGeometry();
    if (!geometry) throw new Error("no reach geometry");
    const ready: string[] = [];
    s.onReachReady((id) => ready.push(id));
    s.setWorkPresence(cue({ targetId: "y-1", handTarget: reachableLeftTarget(geometry) }));
    // No 3D frame steps the reach while she is drawn in 2D: ready now, not at the app's cap.
    expect(ready).toEqual(["y-1"]);
    expect(reachInfo(s).reachWeight).toBe(0);
    // Back in 3D, a reach is stepped by her arm again and reported once the hand is there.
    s.restoreGpuFrom2D();
    s.setWorkPresence(cue({ targetId: "y-2", handTarget: reachableLeftTarget(geometry) }));
    expect(ready).toEqual(["y-1"]);
    frames(s, 0.5);
    expect(ready).toEqual(["y-1", "y-2"]);
  });

  it("looks toward a look cue's direction with no arm reach", () => {
    const s = stage as ReachStage;
    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: 1, dy: 0 } }));
    frames(s, 0.5);
    const eyeGaze = s.debugSnapshot().info["eyeGaze"] as [number, number];
    expect(eyeGaze[0]).toBeGreaterThan(0.2);
    expect(reachInfo(s).reachWeight).toBe(0);
  });
});

describe("avatar reach on rigs other than her MMD model", () => {
  afterEach(() => {
    restoreGlobals();
  });

  it("reaches with a VRM whose arm bones carry non-identity rest rotations", async () => {
    const stage = await createStage();
    try {
      const loaded = await stage.loadAvatarBytes(buildArmedTestVrm(), "armed.vrm");
      expect(loaded).toEqual({ ok: true, format: "vrm" });
      frames(stage, 0.1);
      const geometry = stage.getReachGeometry();
      if (!geometry) throw new Error("no reach geometry");
      expect(geometry.radiusPx).toBeGreaterThan(10);
      expect(geometry.leftShoulder.x).toBeLessThan(geometry.rightShoulder.x);
      const hand = internals(stage).rig?.vrmRig?.humanNodes.get("rightHand");
      if (!hand) throw new Error("no right hand");
      const handTarget = reachableLeftTarget(geometry);
      const restingHand = project(stage, hand.getAbsolutePosition());
      expect(distance(restingHand, handTarget)).toBeGreaterThan(geometry.radiusPx * 0.25);
      const ready: string[] = [];
      stage.onReachReady((id) => ready.push(id));
      stage.setWorkPresence(cue({ targetId: "v-1", handTarget }));
      frames(stage, 0.5);
      expect(distance(project(stage, hand.getAbsolutePosition()), handTarget)).toBeLessThan(2);
      expect(ready).toEqual(["v-1"]);
    } finally {
      stage.dispose();
    }
  });

  it("points toward the side and is ready at once on a rig with no arm bones", async () => {
    const stage = await createStage();
    try {
      const loaded = await stage.load2DSpriteRig(SPRITE_RIG, {
        ctx: mock2DCtx,
        loadAsset: async (assetPath) => ({ src: assetPath }),
      });
      expect(loaded).toBe(true);
      expect(stage.getReachGeometry()).toBeNull();
      const ready: string[] = [];
      stage.onReachReady((id) => ready.push(id));
      stage.setWorkPresence(cue({ targetId: "s-1", handTarget: { x: 20, y: 200 } }));
      expect(ready).toEqual(["s-1"]);
    } finally {
      stage.dispose();
    }
  });
});

describe("work gaze on a 2D sprite rig", () => {
  let stage: ReachStage | null = null;

  beforeEach(async () => {
    stage = await createStage();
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

  function eyeGaze(s: ReachStage): [number, number] {
    return s.debugSnapshot().info["eyeGaze"] as [number, number];
  }

  it("turns her eyes toward a look cue's direction, with screen-down as down", () => {
    const s = stage as ReachStage;
    frames(s, 0.3);
    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: 1, dy: 0.5 } }));
    frames(s, 0.5);
    const [x, y] = eyeGaze(s);
    expect(x).toBeCloseTo(1, 2);
    expect(y).toBeCloseTo(-0.5, 2);

    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: -0.6, dy: -0.4 } }));
    frames(s, 0.5);
    const [x2, y2] = eyeGaze(s);
    expect(x2).toBeCloseTo(-0.6, 2);
    expect(y2).toBeCloseTo(0.4, 2);
  });

  it("turns her eyes toward the side of a reach and is still ready at once", () => {
    const s = stage as ReachStage;
    const ready: string[] = [];
    s.onReachReady((id) => ready.push(id));
    s.setWorkPresence(cue({ targetId: "s-left", side: "left", handTarget: { x: 20, y: 200 } }));
    expect(ready).toEqual(["s-left"]);
    frames(s, 0.5);
    const [x, y] = eyeGaze(s);
    expect(x).toBeCloseTo(-0.8, 2);
    expect(y).toBeCloseTo(0, 2);

    s.setWorkPresence(cue({ targetId: "s-right", side: "right", handTarget: { x: 260, y: 200 } }));
    expect(ready).toEqual(["s-left", "s-right"]);
    frames(s, 0.5);
    expect(eyeGaze(s)[0]).toBeCloseTo(0.8, 2);
  });

  it("leaves her gaze as it was when there is no work cue, and returns to it after one", () => {
    const s = stage as ReachStage;
    s.lookAt(0.4, -0.3);
    frames(s, 0.5);
    const [x, y] = eyeGaze(s);
    expect(x).toBeCloseTo(0.4, 2);
    expect(y).toBeCloseTo(-0.3, 2);

    s.setWorkPresence(cue({ phase: "look", lookDir: { dx: -1, dy: 0 } }));
    frames(s, 0.5);
    expect(eyeGaze(s)[0]).toBeLessThan(-0.5);

    s.setWorkPresence(cue({ phase: "done" }));
    frames(s, 0.5);
    const [x2, y2] = eyeGaze(s);
    expect(x2).toBeCloseTo(0.4, 2);
    expect(y2).toBeCloseTo(-0.3, 2);
  });
});

const SPRITE_RIG: LayeredSpriteRigManifest = {
  version: 1,
  name: "Reach test 2D",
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

function buildGlb(json: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(json), "utf8");
  const jsonChunk = Buffer.alloc(Math.ceil(jsonBytes.length / 4) * 4, 0x20);
  jsonBytes.copy(jsonChunk);
  const binChunk = Buffer.alloc(Math.ceil(bin.byteLength / 4) * 4, 0);
  Buffer.from(bin).copy(binChunk);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  const binAt = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, binAt);
  out.writeUInt32LE(0x004e4942, binAt + 4);
  binChunk.copy(out, binAt + 8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

type Tuple3 = [number, number, number];
type Tuple4 = [number, number, number, number];

/** `v` in the frame `rest` rotates into: what a child's translation is when its parent is rotated. */
function inFrame(rest: Quaternion, v: Tuple3): Tuple3 {
  const out = Vector3.Zero();
  new Vector3(...v).rotateByQuaternionToRef(Quaternion.Inverse(rest), out);
  return [out.x, out.y, out.z];
}

function tuple(q: Quaternion): Tuple4 {
  return [q.x, q.y, q.z, q.w];
}

/**
 * A small humanoid in a T-pose, laid out facing -Z the way VRM 0.x files are, so the loader shows
 * her facing the camera (her right arm on the screen's left). Her right upper and lower arm have rest rotations that are not
 * identity, with child translations expressed in those rotated frames, as some exporters write.
 */
function buildArmedTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.3, -0.9, 0, 0.3, -0.9, 0, 0, 0.8, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.alloc(2),
  ]);
  const upperRest = Quaternion.RotationAxis(Vector3.Up(), Math.PI / 2);
  const lowerRest = Quaternion.RotationAxis(new Vector3(1, 0, 0), Math.PI / 4);
  const upperWorld = upperRest;
  const lowerWorld = upperRest.multiply(lowerRest);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1], mesh: 0 },
      { name: "chest", translation: [0, 0.3, 0], children: [2, 3, 4] },
      { name: "neck", translation: [0, 0.2, 0], children: [10] },
      { name: "rightShoulder", translation: [0.06, 0.15, 0], children: [5] },
      { name: "leftShoulder", translation: [-0.06, 0.15, 0], children: [7] },
      {
        name: "rightUpperArm",
        translation: [0.1, 0, 0],
        rotation: tuple(upperRest),
        children: [6],
      },
      {
        name: "rightLowerArm",
        translation: inFrame(upperWorld, [0.25, 0, 0]),
        rotation: tuple(lowerRest),
        children: [9],
      },
      { name: "leftUpperArm", translation: [-0.1, 0, 0], children: [8] },
      { name: "leftLowerArm", translation: [-0.25, 0, 0], children: [11] },
      { name: "rightHand", translation: inFrame(lowerWorld, [0.22, 0, 0]) },
      { name: "head", translation: [0, 0.12, 0] },
      { name: "leftHand", translation: [-0.22, 0, 0] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-0.3, -0.9, 0],
        max: [0.3, 0.8, 0],
      },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ name: "Body", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "ReachTestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            chest: { node: 1 },
            neck: { node: 2 },
            head: { node: 10 },
            rightShoulder: { node: 3 },
            leftShoulder: { node: 4 },
            rightUpperArm: { node: 5 },
            rightLowerArm: { node: 6 },
            rightHand: { node: 9 },
            leftUpperArm: { node: 7 },
            leftLowerArm: { node: 8 },
            leftHand: { node: 11 },
          },
        },
        expressions: { preset: {} },
      },
    },
  };
  return buildGlb(json, bin);
}
