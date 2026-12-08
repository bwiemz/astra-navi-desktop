import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window, type HTMLElement as HappyHtmlElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { GuidedCoach, GuidedCoachBlockedError } from "../src/core/guidedCoachCore.ts";
import { SemanticResolver } from "../src/core/semanticBridge.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import {
  computeCompanionStateModulation,
  computeSeatedAndPeekBones,
  ProceduralAvatarController,
  sanitizeCompanionStateEnums,
} from "../src/renderer/src/avatarAnimator.ts";
import { DEFAULT_TOUCH_HITBOXES } from "../src/renderer/src/spatialStage.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import { DEFAULT_PERCH_TELEMETRY } from "../src/shared/windowPerching.ts";

const { bulletWasmInitSpy } = vi.hoisted(() => ({
  bulletWasmInitSpy: vi.fn(async () => Promise.reject(new Error("headless test: bullet wasm stub"))),
}));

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
  GetMmdWasmInstance: bulletWasmInitSpy,
}));

const ROOT = resolve(import.meta.dirname, "..");

interface StageInstanceLike {
  isBulletPhysicsInitialized(): boolean;
  getRenderLoopStatus(): { bulletPhysicsInitialized: boolean };
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: { ctx?: unknown; loadAsset?: (path: string) => Promise<unknown> },
  ): Promise<boolean>;
  loadAvatarBytes(bytes: Uint8Array, filename: string): Promise<{ ok: boolean; format?: string }>;
  setCompanionStateEnums(input: unknown): { mood: string; energy: string; trustTier: string };
  setPerchTelemetry(t: typeof DEFAULT_PERCH_TELEMETRY): void;
  setWhisperPeek(active: boolean, side?: "left" | "right"): void;
  triggerPmxExpression(kind: "blush" | "wink" | "halo", weight?: number, holdMs?: number): void;
  playMotionBytes(
    bytes: Uint8Array,
    opts?: { name?: string; format?: "vrma" | "vmd"; loop?: boolean },
  ): Promise<{ ok: boolean }>;
  stopMotionClip(): void;
  lookAt(x: number, y: number): void;
  setMissionPropActive(active: boolean): void;
  setFocusCompanyMode(active: boolean): void;
  setMusicReactiveEnabled(enabled: boolean): void;
  setReducedMotion(reduced: boolean): void;
  feedMusicSpectrum(bins: ArrayLike<number>): void;
  debugSnapshot(): { info: Record<string, unknown> };
  getEmbodimentState(): {
    seatedBlend: number;
    edgePeekBlend: number;
    edgePeekSide: "left" | "right";
    lastWinkSide: "left" | "right" | null;
    clipLayeredGazeActive: boolean;
    microBlendshapes: {
      eyeSquint: number;
      browInnerUp: number;
      mouthSmileLeft: number;
      mouthSmileRight: number;
      cheekPuff: number;
    };
  };
  getTransientPropsState(): {
    datapad: { active: boolean; triangles: number; drawCalls: number };
    halo: { active: boolean; triangles: number; drawCalls: number; mode: string };
    reducedMotion: boolean;
  };
  dispose(): void;
}

interface StageModuleLike {
  RIG_BONE_KEYS: readonly string[];
  Stage: {
    create(canvas: unknown, opts?: { canvas2d?: unknown }): Promise<StageInstanceLike>;
  };
}

interface ControlsIslandModuleLike {
  CI_PILL_HOLOGRAM_ID: string;
  CI_PILL_LIGHTING_ID: string;
  CI_PILL_SUBTITLES_ID: string;
  CONTROLS_ISLAND_IDLE_HIDE_MS: number;
  computeControlsIslandDockRect(
    stageWidth?: number,
    stageHeight?: number,
    askClearPx?: number,
  ): { x: number; y: number; width: number; height: number };
  rectsOverlap(
    a: { x: number; y: number; width: number; height: number },
    b: { x: number; y: number; width: number; height: number },
  ): boolean;
  mountControlsIslandQuickPills(
    container: unknown,
    options?: { hoverTarget?: unknown; idleHideMs?: number },
  ): {
    isVisible(): boolean;
    unmount(): void;
  };
}

interface StageHudModuleLike {
  MISSION_COMPLETE_AUTOCOLLAPSE_MS: number;
  createMissionHudController(
    elements: Record<string, unknown>,
    options?: {
      onAction?: (action: string, id: string) => void;
      onMissionPropChange?: (active: boolean) => void;
    },
  ): {
    update(event: Record<string, unknown> | null): void;
    isVisible(): boolean;
    unmount(): void;
  };
  createLiveUndoChipsController(
    container: unknown,
    options: {
      onUndo: (snapshotId: string) => Promise<{ ok: boolean; restored?: readonly string[] }>;
    },
  ): {
    pushSnapshot(event: { snapshotId: string; tool: string; paths: readonly string[] }): boolean;
    count(): number;
    unmount(): void;
  };
}

interface ControlCenterTabsModuleLike {
  clearPersistedControlCenterTab(): void;
  readPersistedControlCenterTab(): string | null;
  wireControlCenterTabs(): {
    getActiveTab(): string;
    selectTab(tab: string): string;
    isQuickJumpOpen(): boolean;
    searchQuickJump(query: string): { id: string; tabId: string; title: string }[];
  };
}

async function importStageModule(): Promise<StageModuleLike> {
  return (await import(
    /* @vite-ignore */ join(ROOT, "src/renderer/src/stage.ts")
  )) as unknown as StageModuleLike;
}

async function importControlsIslandModule(): Promise<ControlsIslandModuleLike> {
  return (await import(
    /* @vite-ignore */ join(ROOT, "src/renderer/src/controlsIsland.ts")
  )) as unknown as ControlsIslandModuleLike;
}

async function importStageHudModule(): Promise<StageHudModuleLike> {
  return (await import(
    /* @vite-ignore */ join(ROOT, "src/renderer/src/stageHud.ts")
  )) as unknown as StageHudModuleLike;
}

async function importControlCenterTabsModule(): Promise<ControlCenterTabsModuleLike> {
  return (await import(
    /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/controlCenterTabs.ts")
  )) as unknown as ControlCenterTabsModuleLike;
}

function buildGlbBuffer(jsonObj: Record<string, unknown>, binData: Uint8Array): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPaddedLen = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonPaddedLen, 0x20);
  jsonBytes.copy(jsonChunk);

  const binPaddedLen = Math.ceil(binData.byteLength / 4) * 4;
  const binChunk = Buffer.alloc(binPaddedLen, 0x00);
  Buffer.from(binData).copy(binChunk);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLength);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);

  let offset = 12;
  out.writeUInt32LE(jsonChunk.length, offset);
  out.writeUInt32LE(0x4e4f534a, offset + 4);
  jsonChunk.copy(out, offset + 8);
  offset += 8 + jsonChunk.length;

  out.writeUInt32LE(binChunk.length, offset);
  out.writeUInt32LE(0x004e4942, offset + 4);
  binChunk.copy(out, offset + 8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Synthetic VRM 1.0 GLB containing full lower-body/hand bones + ARKit-52 micro-blendshapes + WinkL/WinkR. */
function buildFullBodyTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.7, 0]);
  const delta = new Float32Array([0, 0.01, 0, 0, 0.01, 0, 0, 0.01, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(delta.buffer),
    Buffer.from(indices.buffer),
    Buffer.alloc(2),
  ]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1, 7, 10] },
      { name: "chest", translation: [0, 0.3, 0], children: [2, 13, 14] },
      { name: "neck", translation: [0, 0.2, 0], children: [3] },
      { name: "head", translation: [0, 0.12, 0], mesh: 0, children: [4, 5] },
      { name: "leftEye", translation: [0.03, 0.05, 0.08] },
      { name: "rightEye", translation: [-0.03, 0.05, 0.08] },
      { name: "unused", translation: [0, 0, 0] },
      { name: "leftUpperLeg", translation: [0.1, -0.05, 0], children: [8] },
      { name: "leftLowerLeg", translation: [0, -0.4, 0], children: [9] },
      { name: "leftFoot", translation: [0, -0.4, 0.05] },
      { name: "rightUpperLeg", translation: [-0.1, -0.05, 0], children: [11] },
      { name: "rightLowerLeg", translation: [0, -0.4, 0], children: [12] },
      { name: "rightFoot", translation: [0, -0.4, 0.05] },
      { name: "leftHand", translation: [0.35, -0.1, 0] },
      { name: "rightHand", translation: [-0.35, -0.1, 0] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    materials: [
      {
        name: "BodyMat",
        pbrMetallicRoughness: { baseColorFactor: [1, 0.96, 0.96, 1] },
      },
    ],
    meshes: [
      {
        name: "Avatar",
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 2,
            material: 0,
            targets: [
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
              { POSITION: 1 },
            ],
          },
        ],
      },
    ],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "Phase4TestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            chest: { node: 1 },
            neck: { node: 2 },
            head: { node: 3 },
            leftEye: { node: 4 },
            rightEye: { node: 5 },
            leftUpperLeg: { node: 7 },
            leftLowerLeg: { node: 8 },
            leftFoot: { node: 9 },
            rightUpperLeg: { node: 10 },
            rightLowerLeg: { node: 11 },
            rightFoot: { node: 12 },
            leftHand: { node: 13 },
            rightHand: { node: 14 },
          },
        },
        expressions: {
          preset: {
            blink: { morphTargetBinds: [{ node: 3, index: 0, weight: 1 }] },
          },
          custom: {
            WinkL: { morphTargetBinds: [{ node: 3, index: 1, weight: 1 }] },
            WinkR: { morphTargetBinds: [{ node: 3, index: 2, weight: 1 }] },
            eyeSquintLeft: { morphTargetBinds: [{ node: 3, index: 3, weight: 1 }] },
            eyeSquintRight: { morphTargetBinds: [{ node: 3, index: 4, weight: 1 }] },
            browInnerUp: { morphTargetBinds: [{ node: 3, index: 5, weight: 1 }] },
            mouthSmileLeft: { morphTargetBinds: [{ node: 3, index: 6, weight: 1 }] },
            cheekPuff: { morphTargetBinds: [{ node: 3, index: 7, weight: 1 }] },
          },
        },
      },
    },
  };
  return buildGlbBuffer(json, bin);
}

/** Minimal valid VRMA clip driving hips + head so clip-layered gaze/head look-at can be asserted. */
function buildMinimalVrmaClip(): Uint8Array {
  const times = new Float32Array([0, 1]);
  const rots = new Float32Array([0, 0, 0, 1, 0, 0.1, 0, 0.995]);
  const bin = Buffer.concat([Buffer.from(times.buffer), Buffer.from(rots.buffer)]);
  const json = {
    asset: { version: "2.0" },
    nodes: [{ name: "hips" }, { name: "head" }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 8 },
      { buffer: 0, byteOffset: 8, byteLength: 32 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 1, componentType: 5126, count: 2, type: "VEC4" },
    ],
    animations: [
      {
        name: "IdleWaveClip",
        samplers: [{ input: 0, output: 1, interpolation: "LINEAR" }],
        channels: [
          { sampler: 0, target: { node: 0, path: "rotation" } },
          { sampler: 0, target: { node: 1, path: "rotation" } },
        ],
      },
    ],
    extensions: {
      VRMC_vrm_animation: {
        specVersion: "1.0",
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            head: { node: 1 },
          },
        },
      },
    },
  };
  return buildGlbBuffer(json, bin);
}

const TEST_2D_RIG: LayeredSpriteRigManifest = {
  version: 1,
  name: "Phase4 2D Test",
  width: 280,
  height: 430,
  layers: [
    { id: "body", role: "body", asset: "body.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
  ],
  visemeAssets: { closed: "body.png", A: "body.png" },
  blinkEyeAsset: "body.png",
  moodOverlays: {},
};

function makeMockCanvas(id: string) {
  return {
    id,
    width: 280,
    height: 430,
    clientWidth: 280,
    clientHeight: 430,
    hidden: false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 430 }),
    getContext: () => null,
    toDataURL: () => "data:image/png;base64,AA==",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

function mountDomSandbox(url = "https://local.test/index.html", html?: string) {
  const win = new Window({ url });
  if (html) win.document.write(html);
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event", "KeyboardEvent"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  target["KeyboardEvent"] = win.KeyboardEvent;
  return {
    win,
    cleanup: () => {
      for (const entry of saved) {
        if (entry.had) target[entry.key] = entry.value;
        else Reflect.deleteProperty(target, entry.key);
      }
      void win.happyDOM.close();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  bulletWasmInitSpy.mockClear();
});

describe("Phase 4 Track 4 — Living Embodiment, Zero-Clutter Stage UX & Grounded GuidedCoach (P4-5)", () => {
  it("1. extends RigBoneKey, defers Bullet WASM on VRM/2D boot, drives seated/peek + clip-layered gaze + alternating WinkL/WinkR + enum-only companion state + 2 transient props (<150 tris)", async () => {
    const { RIG_BONE_KEYS, Stage } = await importStageModule();

    // 1a. Lower-body & hand bones are first-class RigBoneKeys
    for (const key of [
      "leftUpperLeg",
      "rightUpperLeg",
      "leftLowerLeg",
      "rightLowerLeg",
      "leftFoot",
      "rightFoot",
      "leftHand",
      "rightHand",
    ] as const) {
      expect(RIG_BONE_KEYS).toContain(key);
    }

    // 1b. Companion state sanitization strictly drops free-text fields like `recentTopic`
    const sanitized = sanitizeCompanionStateEnums({
      mood: "playful",
      energy: "bright",
      trustTier: "close",
      recentTopic: "PRIVATE_SECRET_TOPIC_MUST_NOT_LEAK",
      extra: "ignore-me",
    });
    expect(sanitized).toEqual({ mood: "playful", energy: "bright", trustTier: "close" });
    expect("recentTopic" in (sanitized as unknown as Record<string, unknown>)).toBe(false);

    const mod = computeCompanionStateModulation(sanitized);
    expect(mod.breathCadenceScale).toBeGreaterThan(1);
    expect(mod.postureEnergyScale).toBeGreaterThan(1);
    expect(mod.microBlendshapes.eyeSquint).toBeGreaterThan(0.2);
    expect(mod.microBlendshapes.mouthSmileLeft).toBeGreaterThan(0.3);
    expect(mod.microBlendshapes.cheekPuff).toBeGreaterThan(0.2);

    // 1c. Seated titlebar-top bone math bends thighs/knees and swings legs gently
    const seatedA = computeSeatedAndPeekBones({
      seatedBlend: 1,
      edgePeekBlend: 0,
      edgePeekSide: "right",
      elapsedSec: 0.4,
      awake: 1,
      energy: 1,
    });
    const seatedB = computeSeatedAndPeekBones({
      seatedBlend: 1,
      edgePeekBlend: 0,
      edgePeekSide: "right",
      elapsedSec: 1.2,
      awake: 1,
      energy: 1,
    });
    expect(Math.abs(seatedA.leftUpperLeg[0])).toBeGreaterThan(0.5);
    expect(Math.abs(seatedA.leftLowerLeg[0])).toBeGreaterThan(0.5);
    expect(seatedA.leftLegSwingDeg).not.toBeCloseTo(seatedB.leftLegSwingDeg, 2);

    // 1d. Real Babylon NullEngine Stage: lazy Bullet WASM is NOT invoked on boot, VRM, or 2D load!
    const canvas = makeMockCanvas("stage");
    const canvas2d = makeMockCanvas("stage-2d");
    const stage = await Stage.create(canvas, { canvas2d });
    try {
      expect(bulletWasmInitSpy).not.toHaveBeenCalled();
      expect(stage.isBulletPhysicsInitialized()).toBe(false);
      expect(stage.getRenderLoopStatus().bulletPhysicsInitialized).toBe(false);

      // Load 2D rig -> still zero Bullet WASM init
      const loaded2d = await stage.load2DSpriteRig(TEST_2D_RIG, {
        ctx: null,
        loadAsset: async () => ({ width: 280, height: 430 }),
      });
      expect(loaded2d).toBe(true);
      expect(bulletWasmInitSpy).not.toHaveBeenCalled();

      // Load full-body VRM 1.0 -> still zero Bullet WASM init
      const vrmRes = await stage.loadAvatarBytes(buildFullBodyTestVrm(), "phase4.vrm");
      expect(vrmRes).toEqual({ ok: true, format: "vrm" });
      expect(bulletWasmInitSpy).not.toHaveBeenCalled();
      expect(stage.isBulletPhysicsInitialized()).toBe(false);

      // Set companion state enums (strictly strips recentTopic) & step frames
      const appliedEnums = stage.setCompanionStateEnums({
        mood: "playful",
        energy: "bright",
        trustTier: "close",
        recentTopic: "DO_NOT_PASS_TO_STAGE",
      });
      expect(appliedEnums).toEqual({ mood: "playful", energy: "bright", trustTier: "close" });

      // Titlebar-top perch -> seated posture blends up; whisper peek -> edgePeek blends up
      stage.setPerchTelemetry({
        ...DEFAULT_PERCH_TELEMETRY,
        enabled: true,
        state: "perched",
        anchor: "titlebar-top",
      });
      stage.setWhisperPeek(true, "left");
      for (let i = 0; i < 14; i += 1) {
        stage.debugSnapshot();
      }
      const emb = stage.getEmbodimentState();
      expect(emb.seatedBlend).toBeGreaterThan(0.5);
      expect(emb.edgePeekBlend).toBeGreaterThan(0.5);
      expect(emb.edgePeekSide).toBe("left");
      expect(emb.microBlendshapes.eyeSquint).toBeGreaterThan(0.2);

      // Alternating WinkL / WinkR
      stage.triggerPmxExpression("wink", 0.9, 500);
      expect(stage.getEmbodimentState().lastWinkSide).toBe("left");
      stage.triggerPmxExpression("wink", 0.9, 500);
      expect(stage.getEmbodimentState().lastWinkSide).toBe("right");
      stage.triggerPmxExpression("wink", 0.9, 500);
      expect(stage.getEmbodimentState().lastWinkSide).toBe("left");

      // VRMA motion clip playback STILL layers live eye gaze & head look-at (no early return!)
      const clipRes = await stage.playMotionBytes(buildMinimalVrmaClip(), {
        name: "wave.vrma",
        format: "vrma",
        loop: true,
      });
      expect(clipRes.ok).toBe(true);
      stage.lookAt(0.85, -0.5);
      for (let i = 0; i < 10; i += 1) {
        stage.debugSnapshot();
      }
      const snapWithClip = stage.debugSnapshot();
      const [eyeX, eyeY] = snapWithClip.info["eyeGaze"] as [number, number];
      expect(eyeX).toBeGreaterThan(0.25);
      expect(eyeY).toBeLessThan(-0.15);
      expect(stage.getEmbodimentState().clipLayeredGazeActive).toBe(true);
      stage.stopMotionClip();

      // Strictly 2 transient holographic props (<150 tris, 1 draw call each), hidden at idle
      expect(stage.getTransientPropsState().datapad.active).toBe(false);
      expect(stage.getTransientPropsState().halo.active).toBe(false);

      stage.setMissionPropActive(true);
      stage.setFocusCompanyMode(true);
      stage.debugSnapshot();
      const activeProps = stage.getTransientPropsState();
      expect(activeProps.datapad.active).toBe(true);
      expect(activeProps.datapad.triangles).toBeGreaterThan(0);
      expect(activeProps.datapad.triangles).toBeLessThan(150);
      expect(activeProps.datapad.drawCalls).toBe(1);
      expect(activeProps.halo.active).toBe(true);
      expect(activeProps.halo.mode).toBe("focus");
      expect(activeProps.halo.triangles).toBeGreaterThan(0);
      expect(activeProps.halo.triangles).toBeLessThan(150);
      expect(activeProps.halo.drawCalls).toBe(1);

      // prefers-reduced-motion suppresses music beat-drop halo while keeping props hidden at idle
      stage.setMissionPropActive(false);
      stage.setFocusCompanyMode(false);
      stage.setMusicReactiveEnabled(true);
      stage.setReducedMotion(true);
      stage.feedMusicSpectrum(new Uint8Array(32).fill(255));
      stage.debugSnapshot();
      expect(stage.getTransientPropsState().halo.active).toBe(false);
      expect(stage.getTransientPropsState().datapad.active).toBe(false);
    } finally {
      stage.dispose();
    }

    // ProceduralAvatarController direct blink-coupled saccade verification
    const proc = new ProceduralAvatarController();
    const saccade = proc.triggerBlinkCoupledSaccade(3.2, -1.4);
    expect(saccade.yawDeg).toBeCloseTo(3.2, 2);
    const stepped = proc.step(0.08);
    expect(Math.abs(stepped.saccadeYawDeg)).toBeGreaterThan(0.5);
  });

  it("2. relocates Controls Island clear of DEFAULT_TOUCH_HITBOXES.head with 0px horizontal overflow and 1.5s idle auto-hide", async () => {
    const ci = await importControlsIslandModule();
    const stageW = 280;
    const stageH = 430;
    const headRect = {
      x: DEFAULT_TOUCH_HITBOXES.head.xMin * stageW,
      y: DEFAULT_TOUCH_HITBOXES.head.yMin * stageH,
      width: (DEFAULT_TOUCH_HITBOXES.head.xMax - DEFAULT_TOUCH_HITBOXES.head.xMin) * stageW,
      height: (DEFAULT_TOUCH_HITBOXES.head.yMax - DEFAULT_TOUCH_HITBOXES.head.yMin) * stageH,
    };

    for (const askClearPx of [0, 56, 120, 200]) {
      const dock = ci.computeControlsIslandDockRect(stageW, stageH, askClearPx);
      expect(ci.rectsOverlap(dock, headRect), `askClearPx=${askClearPx}`).toBe(false);
      expect(dock.x).toBeGreaterThanOrEqual(0);
      expect(dock.x + dock.width).toBeLessThanOrEqual(stageW);
    }

    // CSS also relocates .controls-island off the top head zone
    const styleCss = readFileSync(resolve(ROOT, "src/renderer/src/style.css"), "utf8");
    expect(styleCss).toMatch(/\.controls-island\s*\{[^}]*top:\s*auto/s);
    expect(styleCss).toMatch(/\.controls-island\[data-dock-visible="true"\]/);

    // 1.5s idle auto-hide + 3 Phase 3 quick pills preserved
    vi.useFakeTimers();
    const dom = mountDomSandbox();
    try {
      const stageWrap = dom.win.document.createElement("div");
      const island = dom.win.document.createElement("div");
      stageWrap.append(island);
      dom.win.document.body.append(stageWrap);

      const ctrl = ci.mountControlsIslandQuickPills(island, { hoverTarget: stageWrap });

      expect(island.querySelector(`#${ci.CI_PILL_HOLOGRAM_ID}`)).not.toBeNull();
      expect(island.querySelector(`#${ci.CI_PILL_LIGHTING_ID}`)).not.toBeNull();
      expect(island.querySelector(`#${ci.CI_PILL_SUBTITLES_ID}`)).not.toBeNull();
      expect(island.dataset["dockEdge"]).toBe("bottom-edge");
      expect(ctrl.isVisible()).toBe(false);

      stageWrap.dispatchEvent(new dom.win.Event("pointerenter"));
      expect(ctrl.isVisible()).toBe(true);
      expect(island.dataset["dockVisible"]).toBe("true");

      vi.advanceTimersByTime(ci.CONTROLS_ISLAND_IDLE_HIDE_MS - 100);
      expect(ctrl.isVisible()).toBe(true);

      vi.advanceTimersByTime(150);
      expect(ctrl.isVisible()).toBe(false);
      expect(island.dataset["dockVisible"]).toBe("false");

      ctrl.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it("3. provides active-only collapsible Mission HUD pill (auto-collapses 10s after complete) and #live-footer Quick-Undo chips", async () => {
    const hudMod = await importStageHudModule();
    vi.useFakeTimers();
    const indexHtml = readFileSync(resolve(ROOT, "src/renderer/index.html"), "utf8");
    const dom = mountDomSandbox("https://local.test/index.html", indexHtml);

    try {
      const liveFooter = dom.win.document.getElementById("live-footer") as HappyHtmlElement | null;
      const undoWrap = dom.win.document.getElementById("live-undo-chips") as HappyHtmlElement | null;
      const missionRoot = dom.win.document.getElementById("mission-hud-pill") as HappyHtmlElement | null;
      if (!liveFooter || !undoWrap || !missionRoot) {
        throw new Error("Expected Stage HUD elements in index.html");
      }
      expect(liveFooter.contains(undoWrap)).toBe(true);
      expect(missionRoot.hidden).toBe(true);

      const actions: string[] = [];
      const propStates: boolean[] = [];
      const hud = hudMod.createMissionHudController(
        {
          root: missionRoot,
          toggleBtn: dom.win.document.getElementById("mission-hud-toggle"),
          stepLabel: dom.win.document.getElementById("mission-hud-step"),
          controlsWrap: dom.win.document.getElementById("mission-hud-controls"),
          pauseResumeBtn: dom.win.document.getElementById("mission-hud-pause"),
          cancelBtn: dom.win.document.getElementById("mission-hud-cancel"),
        },
        {
          onAction: (action, id) => {
            actions.push(`${action}:${id}`);
          },
          onMissionPropChange: (active) => {
            propStates.push(active);
          },
        },
      );

      expect(hud.isVisible()).toBe(false);
      hud.update({
        missionId: "m-1",
        status: "running",
        activeStepTitle: "Audit dependencies",
        stepIndex: 1,
        totalSteps: 4,
      });
      expect(hud.isVisible()).toBe(true);
      expect(missionRoot.hidden).toBe(false);
      expect(dom.win.document.getElementById("mission-hud-step")?.textContent).toContain(
        "Audit dependencies (2/4)",
      );
      expect(propStates).toEqual([true]);

      (dom.win.document.getElementById("mission-hud-pause") as HappyHtmlElement | null)?.click();
      expect(actions).toEqual(["pause:m-1"]);

      hud.update({
        missionId: "m-1",
        status: "paused",
        activeStepTitle: "Audit dependencies",
        stepIndex: 1,
        totalSteps: 4,
      });
      expect(dom.win.document.getElementById("mission-hud-pause")?.textContent).toBe("Resume");
      expect(propStates).toEqual([true, false]);

      hud.update({
        missionId: "m-1",
        status: "completed",
        activeStepTitle: "Audit dependencies",
      });
      expect(hud.isVisible()).toBe(true);
      vi.advanceTimersByTime(hudMod.MISSION_COMPLETE_AUTOCOLLAPSE_MS - 50);
      expect(hud.isVisible()).toBe(true);
      vi.advanceTimersByTime(100);
      expect(hud.isVisible()).toBe(false);
      expect(missionRoot.hidden).toBe(true);
      hud.unmount();

      // Calm 1-Click Quick-Undo chips inside #live-footer
      const undoneIds: string[] = [];
      const undoCtrl = hudMod.createLiveUndoChipsController(undoWrap, {
        onUndo: async (id) => {
          undoneIds.push(id);
          return { ok: true, restored: ["src/app.ts"] };
        },
      });
      expect(undoWrap.hidden).toBe(true);
      expect(
        undoCtrl.pushSnapshot({
          snapshotId: "snap-42",
          tool: "edit_file",
          paths: ["src/app.ts", "src/utils.ts"],
        }),
      ).toBe(true);
      expect(undoWrap.hidden).toBe(false);
      expect(undoCtrl.count()).toBe(1);

      const chipBtn = undoWrap.querySelector('[data-snapshot-id="snap-42"]') as
        | { textContent: string | null; click(): void }
        | null;
      expect(chipBtn).not.toBeNull();
      expect(chipBtn?.textContent).toBe("Undo app.ts (+1)");
      chipBtn?.click();
      await vi.waitFor(() => {
        expect(undoneIds).toEqual(["snap-42"]);
        expect(chipBtn?.textContent).toBe("Undone");
      });
      undoCtrl.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it("4. removes legacy #sections atomically, preserves default 'all' + ?tab=companion persistence, and provides textContent-only Ctrl+K quick-jump across all 6 tabs", async () => {
    const ccMod = await importControlCenterTabsModule();
    const settingsHtml = readFileSync(resolve(ROOT, "src/renderer/settings.html"), "utf8");
    expect(settingsHtml).not.toContain('id="sections"');
    expect(settingsHtml).toMatch(/linux[- ]only/i);

    // 4a. Default launch (no ?tab= query): defaults strictly to "all", cc-tab-all active, zero #sections crash
    const domDefault = mountDomSandbox("https://local.test/settings.html", settingsHtml);
    try {
      ccMod.clearPersistedControlCenterTab();
      const cc = ccMod.wireControlCenterTabs();
      expect(cc.getActiveTab()).toBe("all");
      expect(domDefault.win.document.getElementById("cc-tab-all")?.getAttribute("aria-selected")).toBe(
        "true",
      );
      expect(domDefault.win.document.getElementById("sections")).toBeNull();

      // Ctrl+K opens quick-jump palette and searches across ALL 6 Control Center tabs & sections
      expect(cc.isQuickJumpOpen()).toBe(false);
      domDefault.win.document.dispatchEvent(
        new domDefault.win.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
      );
      expect(cc.isQuickJumpOpen()).toBe(true);

      const tailscaleHits = cc.searchQuickJump("Tailscale");
      expect(tailscaleHits.some((e) => e.tabId === "devices")).toBe(true);
      const pluginsHits = cc.searchQuickJump("Plugins");
      expect(pluginsHits.some((e) => e.tabId === "safety")).toBe(true);
      const xrayHits = cc.searchQuickJump("X-Ray");
      expect(xrayHits.some((e) => e.tabId === "developer")).toBe(true);

      // Typing in input + pressing Enter jumps to the matched tab & closes palette
      const qjInput = domDefault.win.document.getElementById("cc-quick-jump-input") as unknown as {
        value: string;
        dispatchEvent(ev: unknown): boolean;
      };
      qjInput.value = "Brain";
      qjInput.dispatchEvent(new domDefault.win.Event("input", { bubbles: true }));
      qjInput.dispatchEvent(new domDefault.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(cc.isQuickJumpOpen()).toBe(false);
      expect(cc.getActiveTab()).toBe("brain");

      // Re-selecting cc-tab-all works cleanly
      cc.selectTab("all");
      expect(cc.getActiveTab()).toBe("all");
    } finally {
      domDefault.cleanup();
    }

    // 4b. Production ?tab=companion launch defaults to "companion" and persists/restores last-selected tab
    const domFirst = mountDomSandbox("https://local.test/settings.html?tab=companion", settingsHtml);
    let savedStorageValue: string | null;
    try {
      ccMod.clearPersistedControlCenterTab();
      const cc1 = ccMod.wireControlCenterTabs();
      expect(cc1.getActiveTab()).toBe("companion");
      cc1.selectTab("memory");
      expect(ccMod.readPersistedControlCenterTab()).toBe("memory");
      savedStorageValue = domFirst.win.localStorage.getItem("astra.controlCenter.lastTab");
    } finally {
      domFirst.cleanup();
    }

    const domSecond = mountDomSandbox("https://local.test/settings.html?tab=companion", settingsHtml);
    try {
      if (savedStorageValue) {
        domSecond.win.localStorage.setItem("astra.controlCenter.lastTab", savedStorageValue);
      }
      const cc2 = ccMod.wireControlCenterTabs();
      expect(cc2.getActiveTab()).toBe("memory");
      // cc-tab-all stays selectable even in ?tab=companion launches
      cc2.selectTab("all");
      expect(cc2.getActiveTab()).toBe("all");
      ccMod.clearPersistedControlCenterTab();
    } finally {
      domSecond.cleanup();
    }
  });

  it("5. grounds GuidedCoach via SemanticResolver (a11y first) + spatialBinder, re-anchors on move/resize, and enforces ExclusionPolicy/password/banking/AntiCheat/handsOff teardown", async () => {
    let winRect = {
      id: "win-editor",
      app: "code",
      title: "README.md - VS Code",
      pid: 4242,
      x: 100,
      y: 80,
      width: 900,
      height: 600,
    };
    let buttonRect = { x: 740, y: 120, width: 110, height: 32 };
    const highlights: unknown[] = [];
    const resolver = new SemanticResolver();

    const coach = new GuidedCoach({
      semanticResolver: resolver,
      resolveWindow: async () => ({ ...winRect }),
      resolveAccessibilityControls: async () => [
        { name: "Cancel", role: "push-button", bounds: { x: 610, y: 120, width: 90, height: 32 } },
        {
          name: "Export Settings",
          role: "push-button",
          bounds: { ...buttonRect },
          selector: "button:export",
        },
      ],
      onHighlight: (payload) => highlights.push(payload),
    });

    const session = await coach.start("Export settings", {
      steps: [{ label: "Export Settings", instruction: "Click Export Settings button" }],
    });
    expect(session.currentStep?.targetVerified).toBe(true);
    expect(session.currentStep?.groundingSource).toBe("accessibility");
    expect(session.currentStep?.groundingTier).toBe("accessibility");
    expect(session.currentStep?.targetRect).toEqual(buttonRect);
    expect(
      resolver.getLastTrace().some((t) => t.tier === "accessibility" && t.status === "hit"),
    ).toBe(true);

    // Move & resize window -> reanchor() re-queries real a11y target bounding box
    winRect = { ...winRect, x: 300, y: 200, width: 1050, height: 700 };
    buttonRect = { x: 960, y: 245, width: 115, height: 34 };
    const reanchored = await coach.reanchor(session.sessionId);
    expect(reanchored?.reanchored).toBe(true);
    expect(reanchored?.targetVerified).toBe(true);
    expect(reanchored?.targetRect).toEqual(buttonRect);
    await coach.stop(session.sessionId);

    // SpatialContextBinder fallback grounding when resolveWindow is omitted
    const binder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 240, y: 190 }),
      getWindowAt: async () => ({
        id: "win-calc",
        app: "kcalc",
        title: "Calculator",
        pid: 99,
        bounds: { x: 100, y: 100, width: 400, height: 420 },
      }),
      getElementAtPoint: async () => ({
        role: "push-button",
        name: "Equals",
        bounds: { x: 210, y: 170, width: 64, height: 44 },
      }),
    });
    const binderCoach = new GuidedCoach({ spatialBinder: binder });
    const binderSession = await binderCoach.start("Press Equals", {
      steps: [{ label: "Equals", instruction: "Click Equals" }],
    });
    expect(binderSession.currentStep?.targetVerified).toBe(true);
    expect(binderSession.currentStep?.groundingSource).toBe("spatial-binder");
    expect(binderSession.currentStep?.targetRect).toEqual({ x: 210, y: 170, width: 64, height: 44 });
    await binderCoach.stop(binderSession.sessionId);

    // ExclusionPolicy blocks private / custom-excluded app & banking window immediately
    const exclusion = new ExclusionPolicy({ apps: ["secret-vault"] });
    const excludedCoach = new GuidedCoach({
      exclusionPolicy: exclusion,
      resolveWindow: async () => ({
        id: "win-sec",
        app: "secret-vault",
        title: "Vault",
        x: 10,
        y: 10,
        width: 500,
        height: 400,
      }),
    });
    await expect(excludedCoach.start("Show vault")).rejects.toMatchObject({
      code: "GUIDED_COACH_BLOCKED",
      reason: "excluded-window",
    });

    const bankCoach = new GuidedCoach({
      resolveWindow: async () => ({
        id: "win-bank",
        app: "firefox",
        title: "Chase Online Banking - Account Summary",
        x: 10,
        y: 10,
        width: 900,
        height: 600,
      }),
    });
    await expect(bankCoach.start("Check balance")).rejects.toMatchObject({
      code: "GUIDED_COACH_BLOCKED",
      reason: "excluded-window",
    });

    // Password / AXSecureTextField element triggers immediate session destroy & highlight clear
    const pwHighlights: unknown[] = [];
    const pwCoach = new GuidedCoach({
      resolveWindow: async () => ({
        id: "win-login",
        app: "app",
        title: "Sign In",
        x: 0,
        y: 0,
        width: 600,
        height: 500,
      }),
      resolveAccessibilityControls: async () => [
        {
          name: "Master Password",
          role: "AXSecureTextField",
          password: true,
          bounds: { x: 100, y: 120, width: 220, height: 32 },
        },
      ],
      onHighlight: (p) => pwHighlights.push(p),
    });
    await expect(
      pwCoach.start("Enter master password", {
        steps: [{ label: "Master Password", instruction: "Type password" }],
      }),
    ).rejects.toBeInstanceOf(GuidedCoachBlockedError);
    expect(pwHighlights[pwHighlights.length - 1]).toBeNull();

    // AntiCheatBoundaryGuard & handsOff immediate destroy
    let handsOff = false;
    const guard = new AntiCheatBoundaryGuard();
    const guardedHighlights: unknown[] = [];
    const guardedCoach = new GuidedCoach({
      antiCheatGuard: guard,
      isHandsOff: () => handsOff,
      resolveWindow: async () => ({
        id: "win-ok",
        app: "editor",
        title: "Notes",
        x: 10,
        y: 10,
        width: 600,
        height: 500,
      }),
      onHighlight: (p) => guardedHighlights.push(p),
    });
    const activeSess = await guardedCoach.start("Edit notes");
    expect(activeSess.active).toBe(true);
    guard.enterGame("Valorant");
    expect(guardedCoach.getSession(activeSess.sessionId)?.active).toBe(false);
    expect(guardedHighlights[guardedHighlights.length - 1]).toBeNull();
    guard.exitGame();

    handsOff = true;
    await expect(guardedCoach.start("Edit notes")).rejects.toMatchObject({
      code: "GUIDED_COACH_BLOCKED",
      reason: "hands-off",
    });
    await guardedCoach.dispose();
  });
});
