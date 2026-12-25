import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import type { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";
import type { Scene } from "@babylonjs/core/scene";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadGlbFallbackIntoScene } from "../src/renderer/src/glbFallbackLoader.ts";
import { shareOneMorphShader } from "../src/renderer/src/stage/morphShader.ts";
import { loadVrmIntoScene } from "../src/renderer/src/vrmLoader.ts";
import { createHeadlessStage, PMX_URL, restoreGlobals } from "./helpers/headlessStage.ts";

/** Whether the graphics card of the stand-in engine can keep face shapes in a texture (WebGL 2). */
const card = vi.hoisted(() => ({ storesShapes: false, timesStored: 0 }));

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  const { InternalTexture, InternalTextureSource } =
    await import("@babylonjs/core/Materials/Textures/internalTexture");
  class HeadlessStageEngine extends NullEngine {
    constructor(options: ConstructorParameters<typeof NullEngine>[0]) {
      super(options);
      const caps = this.getCaps();
      caps.maxVertexUniformVectors = 1024;
      caps.canUseGLVertexID = card.storesShapes;
      caps.textureFloat = card.storesShapes;
      caps.maxVertexTextureImageUnits = 16;
      caps.texture2DArrayMaxLayerCount = 256;
    }
    override getDeltaTime(): number {
      return 33;
    }
    override createRawTexture2DArray(): InstanceType<typeof InternalTexture> {
      card.timesStored += 1;
      const made = new InternalTexture(this, InternalTextureSource.Unknown);
      made.isReady = true;
      return made;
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

interface StageUnderTest {
  loadModel(url: string): Promise<boolean>;
  playMotionBytes(bytes: Uint8Array, options: { name: string }): Promise<{ ok: boolean }>;
  stopMotionClip(): void;
  dispose(): void;
  readonly scene: Scene;
}

afterEach(() => {
  restoreGlobals();
  card.storesShapes = false;
});

async function stageWithHer(): Promise<StageUnderTest> {
  const { stage } = await createHeadlessStage();
  const it = stage as unknown as StageUnderTest;
  expect(await it.loadModel(PMX_URL)).toBe(true);
  return it;
}

function shapesOf(stage: StageUnderTest): MorphTargetManager[] {
  const found = stage.scene.meshes.flatMap((mesh: AbstractMesh) => mesh.morphTargetManager ?? []);
  return [...new Set(found)];
}

/** A dance clip that moves one face shape: a blink of one second. */
function blinkClip(): Uint8Array {
  const clip = new Uint8Array(30 + 20 + 4 + 4 + 3 * 23 + 16);
  const view = new DataView(clip.buffer);
  clip.set(new TextEncoder().encode("Vocaloid Motion Data 0002"));
  view.setUint32(54, 3, true);
  for (const [at, [frame, weight]] of [
    [0, 0],
    [15, 1],
    [30, 0],
  ].entries()) {
    const start = 58 + at * 23;
    clip.set([0x82, 0xdc, 0x82, 0xce, 0x82, 0xbd, 0x82, 0xab], start); // まばたき in Shift JIS
    view.setUint32(start + 15, frame ?? 0, true);
    view.setFloat32(start + 19, weight ?? 0, true);
  }
  return clip;
}

/** The smallest humanoid file with a face that has two shapes: one triangle. */
function avatarWithTwoShapes(): Uint8Array {
  const numbers = new Float32Array(27);
  numbers.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  numbers.set([0, 0.1, 0], 9);
  numbers.set([0.1, 0, 0], 18);
  const body = Buffer.concat([Buffer.from(numbers.buffer), Buffer.from([0, 0, 1, 0, 2, 0, 0, 0])]);
  const place = (accessor: number): object => ({
    bufferView: accessor,
    componentType: 5126,
    count: 3,
    type: "VEC3",
  });
  const text = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "hips", mesh: 0 }],
    buffers: [{ byteLength: body.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 36 },
      { buffer: 0, byteOffset: 108, byteLength: 6 },
    ],
    accessors: [
      place(0),
      place(1),
      place(2),
      { bufferView: 3, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0 }, indices: 3, targets: [{ POSITION: 1 }, { POSITION: 2 }] },
        ],
      },
    ],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "Two shapes" },
        humanoid: { humanBones: { hips: { node: 0 } } },
      },
    },
  });
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4));
  const word = (...values: number[]): Buffer => Buffer.from(new Uint32Array(values).buffer);
  return Buffer.concat([
    word(0x46546c67, 2, 28 + json.length + body.length, json.length, 0x4e4f534a),
    json,
    word(body.length, 0x004e4942),
    body,
  ]);
}

describe("one shader for every number of moving face shapes", () => {
  it("is set on every part of her bundled model, and a dance clip does not take it back", async () => {
    card.storesShapes = true;
    const stage = await stageWithHer();
    const shapes = shapesOf(stage);
    expect(shapes.length).toBeGreaterThan(0);
    const all = shapes.map((part) => part.numTargets);
    expect(Math.max(...all)).toBeGreaterThan(10);
    expect(shapes.map((part) => part.numMaxInfluencers)).toEqual(all);

    expect(await stage.playMotionBytes(blinkClip(), { name: "blink.vmd" })).toMatchObject({
      ok: true,
    });
    expect(shapes.map((part) => part.numMaxInfluencers)).toEqual(all);
    stage.stopMotionClip();
    expect(shapes.map((part) => part.numMaxInfluencers)).toEqual(all);
    stage.dispose();
  }, 60_000);

  it("is left alone where the card cannot store shapes in a texture", async () => {
    const stage = await stageWithHer();
    expect(shapesOf(stage).map((part) => part.numMaxInfluencers)).toEqual(
      shapesOf(stage).map(() => 0),
    );
    stage.dispose();
  }, 60_000);

  it("is set for a VRM and a GLB avatar too, whose shapes are stored once", async () => {
    card.storesShapes = true;
    const { stage } = await createHeadlessStage();
    const { scene } = stage as unknown as StageUnderTest;
    for (const load of [loadVrmIntoScene, loadGlbFallbackIntoScene]) {
      const before = new Set(scene.meshes);
      card.timesStored = 0;
      const rig = await load(scene, avatarWithTwoShapes());
      const shapes = scene.meshes
        .filter((mesh) => !before.has(mesh))
        .flatMap((mesh) => mesh.morphTargetManager ?? []);
      expect(shapes.map((part) => [part.numTargets, part.numMaxInfluencers])).toEqual([[2, 2]]);
      expect(card.timesStored).toBe(1);
      rig.dispose();
    }
    stage.dispose();
  }, 60_000);

  it("is only used as far as the card's uniform room allows", () => {
    const shapes = (numTargets: number): MorphTargetManager =>
      ({ isUsingTextureForTargets: true, numTargets, numMaxInfluencers: 0 }) as MorphTargetManager;
    const given = (count: number, room: number): number => {
      const part = shapes(count);
      shareOneMorphShader(part, room);
      return part.numMaxInfluencers;
    };
    // 256 vectors is the least WebGL 2 allows.
    expect(given(32, 256)).toBe(32);
    expect(given(33, 256)).toBe(0);
    expect(given(52, 1024)).toBe(52);
    expect(() => shareOneMorphShader(null, 1024)).not.toThrow();
  });
});
