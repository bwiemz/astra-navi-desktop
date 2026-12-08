import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Canvas2DContextLike } from "../src/renderer/src/canvas2dStage.ts";
import type { CortanaHologramOptions, CortanaHologramShaderState } from "../src/renderer/src/hologramShader.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";

const TEST_SPRITE_RIG: LayeredSpriteRigManifest = {
  version: 1,
  name: "Test 2D Astra",
  width: 512,
  height: 512,
  layers: [
    { id: "body", role: "body", asset: "sprites/body.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
    { id: "eyes", role: "eyes", asset: "sprites/eyes.png", zIndex: 1, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
    { id: "mouth", role: "mouth", asset: "sprites/mouth.png", zIndex: 2, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
  ],
  visemeAssets: { closed: "sprites/mouth.png", A: "sprites/mouth_a.png", O: "sprites/mouth_o.png" },
  blinkEyeAsset: "sprites/eyes_closed.png",
  moodOverlays: { happy: "sprites/happy.png" },
};

/**
 * Real Babylon `NullEngine` `Stage` integration suite for Phase 1 Track 1 (`A-4`, `A-5`, `A-7`):
 * - `A-5`: Cortana Hologram Shader toggle on real VRM rig (translucent Fresnel rim, scanlines,
 *   floating foot-ring mesh) + clean disable/restoration.
 * - `A-4`: 12 Hz geometry-only cursor gaze (`setDesktopCursorDirection`), co-listening
 *   (`feedMusicSpectrum`), 15 FPS `focused-stand` body-doubling (`setFocusCompanyMode`), and
 *   semantic tool/speech choreography (`applyToolActivityChoreography`, `processSpeechTextDelta`).
 * - `A-7`: Dedicated `<canvas id="stage-2d">` (NEVER calling `getContext("2d")` on `#stage`),
 *   live blink/visemes/gaze/mood on 2D sprite rigs (not hardcoded `asleep ? 1 : 0`), real
 *   `yieldGpuTo2D()` / `restoreGpuFrom2D()`, occlusion/sleep/suspend physics pause, and paced
 *   `setTimeout` -> single `rAF` scheduling when idle/asleep/focus.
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

function buildTestVrmWithMtoonAndSpring(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.7, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer), Buffer.alloc(2)]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1] },
      { name: "neck", translation: [0, 0.45, 0], children: [2] },
      { name: "head", translation: [0, 0.15, 0], mesh: 0, children: [3, 4, 5] },
      { name: "leftEye", translation: [0.03, 0.05, 0.08] },
      { name: "rightEye", translation: [-0.03, 0.05, 0.08] },
      { name: "hairRoot", translation: [0.1, 0.1, -0.05], children: [6] },
      { name: "hairTip", translation: [0, -0.25, 0] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    materials: [
      {
        name: "MToonBody",
        pbrMetallicRoughness: { baseColorFactor: [1, 0.95, 0.95, 1] },
        extensions: {
          VRMC_materials_mtoon: {
            shadeColorFactor: [0.6, 0.55, 0.7],
            shadingToonyFactor: 0.9,
            parametricRimColorFactor: [0.2, 0.9, 1.0],
          },
        },
      },
    ],
    meshes: [{ name: "Avatar", primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "StageTestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            neck: { node: 1 },
            head: { node: 2 },
            leftEye: { node: 3 },
            rightEye: { node: 4 },
          },
        },
        expressions: { preset: {} },
      },
      VRMC_springBone: {
        specVersion: "1.0",
        springs: [
          {
            name: "Hair",
            joints: [
              { node: 5, hitRadius: 0.02, stiffness: 1.0, gravityPower: 1.0, gravityDir: [0, -1, 0], dragForce: 0.3 },
              { node: 6, hitRadius: 0.02, stiffness: 1.0, gravityPower: 1.0, gravityDir: [0, -1, 0], dragForce: 0.3 },
            ],
          },
        ],
      },
    },
  };
  return buildGlbBuffer(json, bin);
}

interface MockStageCanvas {
  id: string;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  hidden: boolean;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  getContext(kind: string): unknown;
  toDataURL(): string;
  addEventListener(): void;
  removeEventListener(): void;
}

interface RealStagePhase1Like {
  rigKind(): string | null;
  loadAvatarBytes(bytes: Uint8Array, filename: string): Promise<{ ok: boolean; format?: string }>;
  setHologramShader(enabled: boolean, options?: CortanaHologramOptions): CortanaHologramShaderState;
  setDesktopCursorDirection(dx: number, dy: number, nowMs?: number): boolean;
  getDesktopCursorDirection(): { dx: number; dy: number } | null;
  applyToolActivityChoreography(label: string): { glanceToActiveWindow: boolean };
  applyToolOutcomeChoreography(outcome: "success" | "error" | "denied"): void;
  processSpeechTextDelta(delta: string, nowMs?: number): { kind: string } | null;
  setMusicReactiveEnabled(enabled: boolean): void;
  feedMusicSpectrum(bins: ArrayLike<number>, nowMs?: number): { bassEnergy: number };
  getMusicReactiveState(): { enabled: boolean };
  getIdleLoopPreset(): string;
  getFpsCap(): number;
  setFocusCompanyMode(active: boolean): { active: boolean; idlePreset: string; fpsCap: number };
  getRenderLoopStatus(): {
    occluded: boolean;
    suspended: boolean;
    gpuYieldedTo2D: boolean;
    physicsPaused: boolean;
    sleep: number;
    currentBlink: number;
    webglRenderCount: number;
    twoDRenderCount: number;
    rafScheduled: boolean;
    paceTimerActive: boolean;
  };
  yieldGpuTo2D(): Promise<{ yielded: true; mode: "2d-sprite"; webglPaused: true }>;
  restoreGpuFrom2D(): { yielded: false; webglPaused: boolean };
  suspendRender(suspended?: boolean): void;
  resumeRender(): void;
  setAsleep(asleep: boolean): void;
  setMood(mood: string): void;
  setVoiceLevel(level: number | null): void;
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: { baseUrl?: string; loadAsset?: (assetPath: string) => Promise<unknown> },
  ): Promise<boolean>;
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

describe("Phase 1 Real Babylon NullEngine Stage: Hologram Shader, 12 Hz Gaze, Co-Listening, Focus Company & Zero-Waste 2D Yield", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const originalWindow = g["window"];
  const originalDocument = g["document"];
  const originalRaf = g["requestAnimationFrame"];
  const originalCancelRaf = g["cancelAnimationFrame"];

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWindow === undefined) delete g["window"];
    else g["window"] = originalWindow;
    if (originalDocument === undefined) delete g["document"];
    else g["document"] = originalDocument;
    if (originalRaf === undefined) delete g["requestAnimationFrame"];
    else g["requestAnimationFrame"] = originalRaf;
    if (originalCancelRaf === undefined) delete g["cancelAnimationFrame"];
    else g["cancelAnimationFrame"] = originalCancelRaf;
  });

  it("verifies index.html mounts dedicated <canvas id='stage-2d'> alongside WebGL #stage", () => {
    const html = readFileSync(join(process.cwd(), "src/renderer/index.html"), "utf8");
    expect(html).toContain('id="stage"');
    expect(html).toContain('id="stage-2d"');
    const css = readFileSync(join(process.cwd(), "src/renderer/src/style.css"), "utf8");
    expect(css).toContain(".stage-2d");
  });

  it("drives Cortana Hologram Shader, 12 Hz cursor gaze, co-listening, focus company, 2D live blink/visemes, and zero-waste yield/occlusion", async () => {
    let stageWebGlGetContext2DCalls = 0;
    const twoDDrawCalls: string[] = [];
    const visRef: { fn: (() => void) | null } = { fn: null };
    let mockVisibilityState: "visible" | "hidden" = "visible";
    let nextRafId = 1;
    const scheduledRafs = new Map<number, (ts: number) => void>();

    const mock2DCtx: Canvas2DContextLike = {
      clearRect: () => twoDDrawCalls.push("clearRect"),
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      drawImage: (img) => twoDDrawCalls.push(`drawImage:${String((img as { src?: string })?.src ?? "img")}`),
      beginPath: () => undefined,
      closePath: () => undefined,
      arc: () => twoDDrawCalls.push("arc"),
      ellipse: () => twoDDrawCalls.push("ellipse"),
      moveTo: () => undefined,
      lineTo: () => undefined,
      fill: () => undefined,
      stroke: () => undefined,
      globalAlpha: 1,
      canvas: { width: 280, height: 430 },
    };

    const webglCanvas: MockStageCanvas = {
      id: "stage",
      width: 280,
      height: 430,
      clientWidth: 280,
      clientHeight: 430,
      hidden: false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 430 }),
      getContext: (kind: string) => {
        if (kind === "2d") stageWebGlGetContext2DCalls += 1;
        return null;
      },
      toDataURL: () => "data:image/png;base64,webgl",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const canvas2d: MockStageCanvas = {
      id: "stage-2d",
      width: 280,
      height: 430,
      clientWidth: 280,
      clientHeight: 430,
      hidden: true,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 430 }),
      getContext: (kind: string) => (kind === "2d" ? mock2DCtx : null),
      toDataURL: () => "data:image/png;base64,sprite2d",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    g["requestAnimationFrame"] = (cb: (ts: number) => void) => {
      const id = nextRafId++;
      scheduledRafs.set(id, cb);
      return id;
    };
    g["cancelAnimationFrame"] = (id: number) => {
      scheduledRafs.delete(id);
    };

    g["window"] = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    g["document"] = {
      get visibilityState() {
        return mockVisibilityState;
      },
      getElementById: (id: string) => (id === "stage-2d" ? canvas2d : id === "stage" ? webglCanvas : null),
      addEventListener: (event: string, fn: () => void) => {
        if (event === "visibilitychange") visRef.fn = fn;
      },
      removeEventListener: (event: string, fn: () => void) => {
        if (event === "visibilitychange" && visRef.fn === fn) visRef.fn = null;
      },
    };

    const stageModuleUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
    const { Stage } = (await import(stageModuleUrl)) as {
      Stage: { create(canvas: unknown, options?: { canvas2d?: unknown }): Promise<RealStagePhase1Like> };
    };
    const stage = await Stage.create(webglCanvas, { canvas2d });

    try {
      // 1. Load VRM rig -> verify MToon material & Cortana Hologram Shader toggle (`A-5`)
      const loaded = await stage.loadAvatarBytes(buildTestVrmWithMtoonAndSpring(), "astra.vrm");
      expect(loaded).toEqual({ ok: true, format: "vrm" });
      expect(stage.rigKind()).toBe("vrm");
      expect(canvas2d.hidden).toBe(true);
      expect(webglCanvas.hidden).toBe(false);

      const holoOn = stage.setHologramShader(true, { tintHex: "#00e5ff", baseOpacity: 0.78 });
      expect(holoOn.enabled).toBe(true);
      expect(holoOn.attachedMaterialCount).toBeGreaterThanOrEqual(1);
      expect(holoOn.footRingActive).toBe(true);
      const snapHolo = stage.debugSnapshot();
      expect((snapHolo.info["hologramShader"] as { enabled: boolean }).enabled).toBe(true);

      const holoOff = stage.setHologramShader(false);
      expect(holoOff.enabled).toBe(false);
      expect(holoOff.footRingActive).toBe(false);

      // 2. 12 Hz geometry-only desktop cursor gaze (`A-4`)
      const now = performance.now();
      expect(stage.setDesktopCursorDirection(0.9, 0.4, now)).toBe(true);
      // Throttled (< 80 ms)
      expect(stage.setDesktopCursorDirection(-0.8, -0.4, now + 20)).toBe(false);
      // Accepted (>= 80 ms) and clamped to [-1, 1]
      expect(stage.setDesktopCursorDirection(2.5, -2.5, now + 100)).toBe(true);
      expect(stage.getDesktopCursorDirection()).toEqual({ dx: 1, dy: -1 });
      for (let i = 0; i < 8; i += 1) stage.debugSnapshot();
      const afterGaze = stage.debugSnapshot();
      const eyeGaze = afterGaze.info["eyeGaze"] as [number, number];
      expect(eyeGaze[0]).toBeGreaterThan(0.25);
      expect(eyeGaze[1]).toBeLessThan(-0.15);

      // 3. Semantic tool & speech choreography (`A-4`)
      const toolDir = stage.applyToolActivityChoreography("Searching codebase for MToon");
      expect(toolDir.glanceToActiveWindow).toBe(true);
      stage.applyToolOutcomeChoreography("success");
      const beat = stage.processSpeechTextDelta("Ready to launch!", now + 5000);
      expect(beat?.kind).toBe("exclamation");

      // 4. Co-listening (`feedMusicSpectrum`) & Quiet Company (`setFocusCompanyMode`, 15 FPS `focused-stand`)
      stage.setMusicReactiveEnabled(true);
      const bassBins = new Uint8Array(64);
      bassBins.fill(210, 0, 10);
      stage.feedMusicSpectrum(bassBins, now + 100);
      const musicFrame = stage.feedMusicSpectrum(bassBins, now + 140);
      expect(musicFrame.bassEnergy).toBeGreaterThan(0.5);
      expect(stage.getMusicReactiveState().enabled).toBe(true);

      const priorPreset = stage.getIdleLoopPreset();
      const priorCap = stage.getFpsCap();
      const focusOn = stage.setFocusCompanyMode(true);
      expect(focusOn.active).toBe(true);
      expect(focusOn.idlePreset).toBe("focused-stand");
      expect(focusOn.fpsCap).toBe(15);
      const focusOff = stage.setFocusCompanyMode(false);
      expect(focusOff.active).toBe(false);
      expect(focusOff.idlePreset).toBe(priorPreset);
      expect(focusOff.fpsCap).toBe(priorCap);

      // 5. Real GPU-yield 2D mode (`A-7`): freezes WebGL render count, pauses physics, draws to #stage-2d
      const beforeYield = stage.getRenderLoopStatus();
      const yieldRes = await stage.yieldGpuTo2D();
      expect(yieldRes).toEqual({ yielded: true, mode: "2d-sprite", webglPaused: true });
      expect(canvas2d.hidden).toBe(false);
      expect(webglCanvas.hidden).toBe(true);

      // Advance several 2D frames and verify WebGL count stays frozen while 2D count advances!
      stage.debugSnapshot();
      stage.debugSnapshot();
      const duringYield = stage.getRenderLoopStatus();
      expect(duringYield.gpuYieldedTo2D).toBe(true);
      expect(duringYield.physicsPaused).toBe(true);
      expect(duringYield.webglRenderCount).toBe(beforeYield.webglRenderCount);
      expect(duringYield.twoDRenderCount).toBeGreaterThan(beforeYield.twoDRenderCount);
      // H-5b: default yieldGpuTo2D() renders the bundled MIT sample-2d-rig sprites (drawImage),
      // never dropping Astra into the flat procedural circle fallback when assets load cleanly.
      expect(twoDDrawCalls.some((c) => c.startsWith("drawImage:data:image/svg+xml"))).toBe(true);

      const restored = stage.restoreGpuFrom2D();
      expect(restored.yielded).toBe(false);
      expect(canvas2d.hidden).toBe(true);
      expect(webglCanvas.hidden).toBe(false);

      // 6. Occlusion & suspend pause physics and cancel rAF immediately (`A-7`)
      mockVisibilityState = "hidden";
      visRef.fn?.();
      expect(stage.getRenderLoopStatus().occluded).toBe(true);
      expect(stage.getRenderLoopStatus().physicsPaused).toBe(true);
      expect(stage.getRenderLoopStatus().rafScheduled).toBe(false);

      mockVisibilityState = "visible";
      visRef.fn?.();
      expect(stage.getRenderLoopStatus().occluded).toBe(false);

      stage.suspendRender(true);
      expect(stage.getRenderLoopStatus().suspended).toBe(true);
      expect(stage.getRenderLoopStatus().physicsPaused).toBe(true);
      stage.resumeRender();
      expect(stage.getRenderLoopStatus().suspended).toBe(false);

      // 7. Sleep > 0.99 pauses physics cleanly
      stage.setAsleep(true);
      for (let i = 0; i < 160; i += 1) {
        stage.debugSnapshot();
      }
      expect(stage.getRenderLoopStatus().sleep).toBeGreaterThan(0.99);
      expect(stage.getRenderLoopStatus().physicsPaused).toBe(true);
      stage.setAsleep(false);
      for (let i = 0; i < 60; i += 1) {
        stage.debugSnapshot();
      }

      // 8. Dedicated 2D sprite rig mode (`load2DSpriteRig`) drives LIVE blink (while awake!) & visemes on #stage-2d
      twoDDrawCalls.length = 0;
      const beforeSprite2DWebGlCount = stage.getRenderLoopStatus().webglRenderCount;
      const loaded2D = await stage.load2DSpriteRig(TEST_SPRITE_RIG, {
        baseUrl: "astranavi://model/9/",
        loadAsset: async (assetPath) => ({ src: assetPath }),
      });
      expect(loaded2D).toBe(true);
      expect(stage.rigKind()).toBe("sprite2d");
      expect(canvas2d.hidden).toBe(false);
      expect(webglCanvas.hidden).toBe(true);

      // Feed live viseme + mood and step across enough frames to trigger at least one natural blink while awake
      stage.setMood("happy");
      stage.setVoiceLevel(0.8);
      let sawNaturalBlinkWhileAwake = false;
      for (let i = 0; i < 220; i += 1) {
        stage.debugSnapshot();
        const st = stage.getRenderLoopStatus();
        if (st.sleep < 0.05 && st.currentBlink > 0.2) {
          sawNaturalBlinkWhileAwake = true;
          break;
        }
      }
      expect(sawNaturalBlinkWhileAwake).toBe(true);
      // Zero WebGL renders occurred during 2D sprite mode!
      expect(stage.getRenderLoopStatus().webglRenderCount).toBe(beforeSprite2DWebGlCount);
      expect(twoDDrawCalls.some((c) => c.startsWith("drawImage:"))).toBe(true);
      // Guardrail: `getContext("2d")` was NEVER called on WebGL `#stage`!
      expect(stageWebGlGetContext2DCalls).toBe(0);

      // 9. Paced setTimeout -> single rAF scheduling in idle/asleep mode (never spins 60/144 Hz rAF)
      stage.setAsleep(true);
      const firstRaf = [...scheduledRafs.values()][0];
      expect(firstRaf).toBeTypeOf("function");
      scheduledRafs.clear();
      // Advance far past LIVELY_FOR_MS so currentPace === "asleep"
      firstRaf?.(performance.now() + 20_000);
      const pacedStatus = stage.getRenderLoopStatus();
      expect(pacedStatus.paceTimerActive).toBe(true);
      expect(pacedStatus.rafScheduled).toBe(false);
    } finally {
      stage.dispose();
    }
  });
});
