import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Scene } from "@babylonjs/core/scene";
import { StartupGuard, WEBGPU_FALLBACK_REASONS } from "../src/core/safeMode.ts";
import {
  buildVmcFrameBundle,
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
  encodeOscString,
  MAX_OSC_BUNDLE_DEPTH,
  MAX_OSC_BUNDLE_ITEMS,
  MAX_OSC_PACKET_BYTES,
  OscInboundRateLimiter,
  safeDecodeVmcOscPacket,
  validateVmcInboundBindHost,
  VMC_EXT_ADDRESS_ALLOWLIST,
  VMC_INBOUND_MAX_RATE_HZ,
  VmcBridge,
  VmcInboundOscReceiver,
  type OscMessage,
  type OscPacket,
} from "../src/core/vmcBridge.ts";
import {
  buildMagneticChatCspHeader,
  computeMagneticSnapBounds,
  MAGNETIC_CHAT_CSP,
  MagneticChatWindow,
  type MagneticChatBrowserWindowLike,
  type MagneticDisplayWorkArea,
} from "../src/main/magneticChatWindow.ts";
import { isWebContentsGuarded } from "../src/main/windowSecurity.ts";
import {
  BUNDLED_SAMPLE_2D_RIG_ID,
  RIG_2D_EXPRESSIONS,
  RIG_2D_MOUTH_VISEMES,
  toLayeredSpriteRigManifest,
  validateRig2dAssetPath,
  validateRig2dManifest,
  type Rig2dManifest,
} from "../src/shared/rig2dSchema.ts";
import { ZeroGcVerletSolver } from "../src/shared/vrm.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine: BabylonNull } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessP5Engine extends BabylonNull {
    override getDeltaTime(): number {
      return 16;
    }
  }
  return { Engine: HeadlessP5Engine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: bullet wasm stub")),
}));

const ROOT = resolve(import.meta.dirname, "..");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  vi.restoreAllMocks();
});

async function makeTempDir(prefix = "astra-p5-stage-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function importRendererMod<T>(relPath: string): Promise<T> {
  return (await import(/* @vite-ignore */ join(ROOT, relPath))) as T;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeMockCanvas(id = "stage") {
  return {
    id,
    width: 320,
    height: 480,
    clientWidth: 320,
    clientHeight: 480,
    hidden: false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 480 }),
    getContext: () => null,
    toDataURL: () => "data:image/png;base64,AA==",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

function buildEyeMtoonTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.6, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.alloc(2),
  ]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1] },
      { name: "head", translation: [0, 0.6, 0], mesh: 0 },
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
        name: "Eye_Iris_MToon",
        pbrMetallicRoughness: { baseColorFactor: [0.95, 0.98, 1, 1] },
        extensions: {
          VRMC_materials_mtoon: {
            specVersion: "1.0",
            shadeColorFactor: [0.65, 0.72, 0.88],
            shadingToonyFactor: 0.92,
            renderQueueOffsetNumber: 2,
            uvAnimationScrollXSpeedFactor: 0.25,
            uvAnimationRotationSpeedFactor: 0.4,
          },
        },
      },
    ],
    meshes: [{ name: "EyeMesh", primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "P5EyeVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
        humanoid: { humanBones: { hips: { node: 0 }, head: { node: 1 } } },
        expressions: { preset: {} },
      },
    },
  };
  const jsonBytes = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonPad, 0x20);
  jsonBytes.copy(jsonChunk);
  const binPad = Math.ceil(bin.byteLength / 4) * 4;
  const binChunk = Buffer.alloc(binPad, 0);
  bin.copy(binChunk);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  const binOff = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4);
  binChunk.copy(out, binOff + 8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Deterministic PRNG (`mulberry32`) for the 500-case adversarial OSC fuzz suite. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function collectFloatsAndAddresses(
  pkt: OscPacket,
  floats: number[],
  addresses: string[],
): void {
  if (pkt.kind === "message") {
    addresses.push(pkt.address);
    for (const arg of pkt.args) {
      if (arg.type === "f") floats.push(arg.value);
    }
  } else {
    for (const el of pkt.elements) {
      collectFloatsAndAddresses(el, floats, addresses);
    }
  }
}

describe("Phase 5 Track p5-stage-fx-vmc (EM-1B / EM-3 / EM-4B / EM-5b / EM-6 / EM-7B / EM-8)", () => {
  // =========================================================================
  // 1. EM-1B + EM-6: MToon 1.0 Parity, Eye-Highlight Parallax, Cortana FX, Opt-In WebGPU, Zero-GC Verlet, 120 Hz
  // =========================================================================
  describe("EM-1B + EM-6: WebGL2 Cortana FX First, Opt-In WebGPU + StartupGuard Fallback, Zero-GC Verlet & 120 Hz Policy", () => {
    it("delivers MToon 1.0 parity, eye-highlight parallax, and WebGL2 Cortana FX (beam-in, glitch, dual pedestal rings, 48 rising motes)", async () => {
      const holoMod = await importRendererMod<{
        CORTANA_MOTE_COUNT: number;
        CortanaHologramController: new (scene: Scene) => {
          attachToMaterials(mats: readonly StandardMaterial[]): void;
          setEnabled(enabled: boolean): {
            enabled: boolean;
            dualRingsActive: boolean;
            pedestalRingCount: number;
            dataMotesActive: boolean;
            dataMoteCount: number;
            beamProgress: number;
            glitchIntensity: number;
          };
          triggerBeamIn(durationSec?: number): void;
          triggerGlitchPulse(intensity?: number, durationSec?: number): void;
          setReducedMotion(reduced: boolean): void;
          step(dtSec: number): void;
          getState(): {
            enabled: boolean;
            dualRingsActive: boolean;
            pedestalRingCount: number;
            dataMotesActive: boolean;
            dataMoteCount: number;
            beamProgress: number;
            glitchIntensity: number;
            reducedMotion: boolean;
          };
          dispose(): void;
        };
        computeEyeHighlightParallax: (
          gazeX: number,
          gazeY: number,
          viewYaw?: number,
          viewPitch?: number,
          strength?: number,
          out?: { offsetX: number; offsetY: number; intensity: number },
        ) => { offsetX: number; offsetY: number; intensity: number };
        isEyeHighlightMaterialName: (name?: string) => boolean;
        registerHologramWgslShaders: () => boolean;
        resolveMtoonMaterialConfig: (gm?: Record<string, unknown>) => {
          renderQueueOffsetNumber: number;
          uvAnimationScrollX: number;
          uvAnimationRotation: number;
          eyeHighlightParallax: boolean;
          eyeHighlightStrength: number;
        };
      }>("src/renderer/src/hologramShader.ts");

      // MToon 1.0 parity & eye-highlight material detection
      expect(holoMod.isEyeHighlightMaterialName("Eye_Iris_Mat")).toBe(true);
      expect(holoMod.isEyeHighlightMaterialName("Eyelash_Mat")).toBe(false);
      expect(holoMod.isEyeHighlightMaterialName("BodySkin")).toBe(false);

      const mtoonCfg = holoMod.resolveMtoonMaterialConfig({
        name: "Eye_Iris_Mat",
        extensions: {
          VRMC_materials_mtoon: {
            renderQueueOffsetNumber: 4,
            uvAnimationScrollXSpeedFactor: 0.5,
            uvAnimationRotationSpeedFactor: 1.2,
          },
        },
      });
      expect(mtoonCfg.renderQueueOffsetNumber).toBe(4);
      expect(mtoonCfg.uvAnimationScrollX).toBe(0.5);
      expect(mtoonCfg.uvAnimationRotation).toBe(1.2);
      expect(mtoonCfg.eyeHighlightParallax).toBe(true);

      // Zero-allocation scratch eye-highlight parallax computation
      const scratch = { offsetX: 0, offsetY: 0, intensity: 0 };
      const pRes = holoMod.computeEyeHighlightParallax(0.8, -0.4, 0.2, 0.1, 0.05, scratch);
      expect(pRes).toBe(scratch);
      expect(pRes.offsetX).toBeGreaterThan(0);
      expect(pRes.offsetY).toBeLessThan(0);
      expect(pRes.intensity).toBeGreaterThan(0.65);

      // WGSL shaders register cleanly for opt-in WebGPU
      expect(holoMod.registerHologramWgslShaders()).toBe(true);
      expect(ShaderStore.ShadersStoreWGSL["vrmMtoonFragmentShader"]).toContain("@fragment");
      expect(ShaderStore.ShadersStoreWGSL["cortanaFootRingFragmentShader"]).toContain("@fragment");

      // Cortana Hologram FX on WebGL2/NullEngine: beam-in, glitch pulse, dual rings, 48 motes
      const engine = new NullEngine();
      const scene = new Scene(engine);
      cleanups.push(() => {
        scene.dispose();
        engine.dispose();
      });

      const avatarMat = new StandardMaterial("avatar-body", scene);
      const holo = new holoMod.CortanaHologramController(scene);
      holo.attachToMaterials([avatarMat]);

      const enabledState = holo.setEnabled(true);
      expect(enabledState.enabled).toBe(true);
      expect(enabledState.dualRingsActive).toBe(true);
      expect(enabledState.pedestalRingCount).toBe(2);
      expect(enabledState.dataMotesActive).toBe(true);
      expect(enabledState.dataMoteCount).toBe(48);
      expect(holoMod.CORTANA_MOTE_COUNT).toBe(48);
      expect(enabledState.beamProgress).toBe(0);

      // Beam-in materialization sweep advances smoothly from 0 -> 1
      holo.step(0.25);
      expect(holo.getState().beamProgress).toBeGreaterThan(0.2);
      expect(holo.getState().beamProgress).toBeLessThan(1);
      for (let i = 0; i < 6; i += 1) holo.step(0.2);
      expect(holo.getState().beamProgress).toBe(1);

      // Brief glitch pulse rises and decays back to 0 cleanly
      holo.triggerGlitchPulse(0.9, 0.2);
      expect(holo.getState().glitchIntensity).toBeCloseTo(0.9, 2);
      holo.step(0.1);
      expect(holo.getState().glitchIntensity).toBeGreaterThan(0);
      expect(holo.getState().glitchIntensity).toBeLessThan(0.9);
      holo.step(0.15);
      expect(holo.getState().glitchIntensity).toBe(0);

      // Reduced motion suppresses glitch pulses and snaps beam-in immediately
      holo.setReducedMotion(true);
      holo.triggerBeamIn(1.0);
      holo.triggerGlitchPulse(0.9, 0.3);
      expect(holo.getState().beamProgress).toBe(1);
      expect(holo.getState().glitchIntensity).toBe(0);
      holo.dispose();

      // Real Stage integration: WebGL2 default + VRM eye parallax + Cortana beam/glitch helpers
      const stageMod = await importRendererMod<{
        Stage: {
          create(canvas: unknown, opts?: Record<string, unknown>): Promise<{
            loadAvatarBytes(bytes: Uint8Array, name: string): Promise<{ ok: boolean }>;
            lookAt(x: number, y: number): void;
            debugSnapshot(): { info: Record<string, unknown> };
            getGraphicsBackendStatus(): { activeBackend: string; requestedWebGpu: boolean; wgslEnabled: boolean };
            getEyeHighlightParallax(): { offsetX: number; offsetY: number; intensity: number };
            setHologramShader(enabled: boolean): { dataMoteCount: number; pedestalRingCount: number };
            triggerCortanaGlitchPulse(intensity?: number, dur?: number): { glitchIntensity: number };
            dispose(): void;
          }>;
        };
      }>("src/renderer/src/stage.ts");

      const stage = await stageMod.Stage.create(makeMockCanvas("p5-stage"));
      cleanups.push(() => stage.dispose());
      expect(stage.getGraphicsBackendStatus()).toMatchObject({
        activeBackend: "webgl2",
        requestedWebGpu: false,
        wgslEnabled: false,
      });
      expect((await stage.loadAvatarBytes(buildEyeMtoonTestVrm(), "eye.vrm")).ok).toBe(true);
      stage.lookAt(0.9, 0.6);
      for (let i = 0; i < 8; i += 1) stage.debugSnapshot();
      const parallax = stage.getEyeHighlightParallax();
      expect(Math.abs(parallax.offsetX) + Math.abs(parallax.offsetY)).toBeGreaterThan(0.001);
      const holoState = stage.setHologramShader(true);
      expect(holoState.pedestalRingCount).toBe(2);
      expect(holoState.dataMoteCount).toBe(48);
      expect(stage.triggerCortanaGlitchPulse(0.8, 0.25).glitchIntensity).toBeGreaterThan(0.5);
    });

    it("gates opt-in WebGPUEngine + WGSL behind capability probe and falls back to WebGL2 via StartupGuard on init failure or device loss", async () => {
      const tmp = await makeTempDir("astra-p5-webgpu-");
      const guard = new StartupGuard(tmp, 2);

      // Default boot never writes gpu-backend-state.json
      expect(await guard.shouldSkipWebGpu()).toBe(false);
      expect(existsSync(guard.graphicsStateFile)).toBe(false);

      const gfxMod = await importRendererMod<{
        probeWebGpuCapability: (gpu: unknown) => Promise<{ supported: boolean; reason: string | null }>;
        createStageGraphicsEngine: (
          canvas: unknown,
          options: Record<string, unknown>,
        ) => Promise<{
          engine: { dispose(): void };
          status: {
            activeBackend: string;
            requestedWebGpu: boolean;
            wgslEnabled: boolean;
            fallbackTriggered: boolean;
            fallbackReason: string | null;
            deviceLostHandled: boolean;
          };
          onDeviceLost: (cb: (reason: string) => void) => () => void;
          detachListeners: () => void;
        }>;
      }>("src/renderer/src/stageGraphicsBackend.ts");

      // 1. Unsupported adapter probe -> automatic WebGL2 fallback + durable StartupGuard persistence
      const unsupportedProbe = await gfxMod.probeWebGpuCapability(null);
      expect(unsupportedProbe.supported).toBe(false);
      expect(unsupportedProbe.reason).toBe("unsupported-adapter");

      const fallback1 = await gfxMod.createStageGraphicsEngine(makeMockCanvas(), {
        preferWebGpu: true,
        startupGuard: guard,
        navigatorGpu: null,
      });
      cleanups.push(() => {
        fallback1.detachListeners();
        fallback1.engine.dispose();
      });
      expect(fallback1.status.activeBackend).toBe("webgl2");
      expect(fallback1.status.fallbackTriggered).toBe(true);
      expect(fallback1.status.fallbackReason).toBe("unsupported-adapter");
      expect(await guard.shouldSkipWebGpu()).toBe(true);

      // Persisted state uses closed codes ONLY (no raw error text or fs.writeFileSync)
      const persistedText = readFileSync(guard.graphicsStateFile, "utf8");
      const parsed = JSON.parse(persistedText) as Record<string, unknown>;
      expect(WEBGPU_FALLBACK_REASONS).toContain(parsed["fallbackReason"]);
      expect(parsed["webgpuDisabled"]).toBe(true);

      // 2. Clear latch -> opt-in WebGPU init failure triggers automatic WebGL2 fallback
      await guard.clearWebGpuFallback();
      const goodGpu = {
        requestAdapter: async () => ({
          name: "Mock Vulkan WebGPU Adapter",
          isFallbackAdapter: false,
          limits: { maxTextureDimension2D: 8192 },
        }),
      };
      const initFail = await gfxMod.createStageGraphicsEngine(makeMockCanvas(), {
        preferWebGpu: true,
        startupGuard: guard,
        navigatorGpu: goodGpu,
        createWebGpuEngine: () => {
          const fake = new NullEngine() as unknown as { initAsync(): Promise<void>; dispose(): void };
          fake.initAsync = async () => {
            throw new Error("Simulated Dawn adapter failure at C:\\secret\\path");
          };
          return fake;
        },
      });
      cleanups.push(() => {
        initFail.detachListeners();
        initFail.engine.dispose();
      });
      expect(initFail.status.activeBackend).toBe("webgl2");
      expect(initFail.status.fallbackReason).toBe("init-failed");
      const initFailPersisted = readFileSync(guard.graphicsStateFile, "utf8");
      expect(initFailPersisted).not.toContain("secret");
      expect(initFailPersisted).toContain('"init-failed"');

      // 3. Successful opt-in WebGPU + WGSL, then mid-session GPU device.lost -> automatic fallback + guard latch
      await guard.clearWebGpuFallback();
      let resolveLost!: (info: { reason: string }) => void;
      const lostPromise = new Promise<{ reason: string }>((r) => {
        resolveLost = r;
      });
      const fallbackEvents: string[] = [];
      const webgpuOk = await gfxMod.createStageGraphicsEngine(makeMockCanvas(), {
        preferWebGpu: true,
        startupGuard: guard,
        navigatorGpu: goodGpu,
        onFallbackToWebGl2: (r: string) => {
          fallbackEvents.push(r);
        },
        createWebGpuEngine: () => {
          const fake = new NullEngine() as unknown as {
            initAsync(): Promise<void>;
            _device: { lost: Promise<{ reason: string }> };
            dispose(): void;
          };
          fake.initAsync = async () => undefined;
          fake._device = { lost: lostPromise };
          return fake;
        },
      });
      cleanups.push(() => {
        webgpuOk.detachListeners();
        webgpuOk.engine.dispose();
      });
      expect(webgpuOk.status.activeBackend).toBe("webgpu");
      expect(webgpuOk.status.wgslEnabled).toBe(true);

      const deviceLostCb: string[] = [];
      webgpuOk.onDeviceLost((r) => deviceLostCb.push(r));
      resolveLost({ reason: "destroyed" });
      await vi.waitFor(async () => {
        expect(webgpuOk.status.deviceLostHandled).toBe(true);
        expect(webgpuOk.status.activeBackend).toBe("webgl2");
        expect(webgpuOk.status.fallbackReason).toBe("device-lost");
        expect(deviceLostCb).toEqual(["device-lost"]);
        expect(fallbackEvents).toEqual(["device-lost"]);
        expect(await guard.shouldSkipWebGpu()).toBe(true);
      });
    });

    it("runs Zero-GC Verlet hair/cloth solver at 120 Hz without TypedArray reallocation and hard-clamps 120 Hz pacing <= 60 Hz on battery or 8gb VRAM", async () => {
      // Zero-GC Verlet strand with sphere head collider + wind impulse across 1,000 120 Hz steps
      const solver = ZeroGcVerletSolver.createStrand({
        root: [0, 1.5, 0],
        segmentCount: 6,
        segmentLength: 0.12,
        drag: 0.06,
        stiffness: 1.4,
        bendStiffness: 0.3,
      });
      const origPosX = solver.posX;
      const origPosY = solver.posY;
      const origPosZ = solver.posZ;

      // Place head sphere collider centered at x=-0.12 so wind along +X pushes the strand clear of it.
      solver.setSphereCollider(0, -0.12, 1.15, 0, 0.18);
      for (let step = 0; step < 1000; step += 1) {
        solver.setPinnedAnchor(0, Math.sin(step * 0.04) * 0.05, 1.5, 0);
        solver.step(1 / 120, 6.5, 0, 1.2);
      }

      // Strictly same pre-allocated Float32Arrays (zero reallocation), all finite, respects collider
      expect(solver.posX).toBe(origPosX);
      expect(solver.posY).toBe(origPosY);
      expect(solver.posZ).toBe(origPosZ);
      expect(solver.totalSteps).toBe(1000);
      for (let i = 0; i < solver.particleCount; i += 1) {
        const px = solver.posX[i] ?? Number.NaN;
        const py = solver.posY[i] ?? Number.NaN;
        const pz = solver.posZ[i] ?? Number.NaN;
        expect(Number.isFinite(px)).toBe(true);
        expect(Number.isFinite(py)).toBe(true);
        expect(Number.isFinite(pz)).toBe(true);
        if (i > 0) {
          const distToCol = Math.hypot(px + 0.12, py - 1.15, pz);
          expect(distToCol).toBeGreaterThanOrEqual(0.18 + (solver.radius[i] ?? 0) - 0.015);
        }
      }
      // Wind along +X deflects hair tip positively
      expect(solver.posX[solver.particleCount - 1] ?? 0).toBeGreaterThan(0.05);

      // Opt-in 120 Hz pacing hard-clamped <= 60 Hz on battery power or 8gb VRAM tier
      const spatialMod = await importRendererMod<{
        resolveEffectiveFpsCap: (input: Record<string, unknown>) => {
          effectiveCap: number;
          highRefreshAllowed: boolean;
          clampReason: string | null;
        };
        StrictFrameRateLimiter: new (opts?: Record<string, unknown>) => {
          setHighRefresh120Hz(on: boolean): { effectiveCap: number; clampReason: string | null };
          setBatteryPower(on: boolean): { effectiveCap: number; clampReason: string | null };
          setVramTier(tier: string): { effectiveCap: number; clampReason: string | null };
          effectiveFps(pace: "lively" | "idle" | "asleep"): number;
          shouldRender(nowMs: number, pace: "lively" | "idle" | "asleep"): boolean;
          reset(): void;
        };
      }>("src/renderer/src/spatialStage.ts");

      // Default (opt-in OFF) clamps 120 -> 60
      expect(
        spatialMod.resolveEffectiveFpsCap({ requestedCap: 120, allowHighRefresh120Hz: false }),
      ).toEqual({
        effectiveCap: 60,
        highRefreshAllowed: false,
        clampReason: "opt-in-disabled",
      });

      // Opt-in ON + AC + 16gb -> allows 120 Hz lively pacing
      const limiter = new spatialMod.StrictFrameRateLimiter({
        cap: 60,
        highRefresh120Hz: true,
        onBattery: false,
        vramTier: "16gb",
      });
      expect(limiter.effectiveFps("lively")).toBe(120);
      let drawn120 = 0;
      for (let tick = 0; tick < 240; tick += 1) {
        if (limiter.shouldRender((tick * 1000) / 240, "lively")) drawn120 += 1;
      }
      expect(drawn120).toBe(120);

      // Battery power hard-clamps <= 60 Hz!
      const batPolicy = limiter.setBatteryPower(true);
      expect(batPolicy.effectiveCap).toBeLessThanOrEqual(60);
      expect(batPolicy.clampReason).toBe("battery-power");
      expect(limiter.effectiveFps("lively")).toBeLessThanOrEqual(60);

      limiter.reset();
      let drawnBat = 0;
      for (let tick = 0; tick < 240; tick += 1) {
        if (limiter.shouldRender((tick * 1000) / 240, "lively")) drawnBat += 1;
      }
      expect(drawnBat).toBeLessThanOrEqual(60);

      // AC power + 8gb VRAM tier ALSO hard-clamps <= 60 Hz!
      limiter.setBatteryPower(false);
      const vram8Policy = limiter.setVramTier("8gb");
      expect(vram8Policy.effectiveCap).toBeLessThanOrEqual(60);
      expect(vram8Policy.clampReason).toBe("vram-tier-8gb");
      expect(limiter.effectiveFps("lively")).toBeLessThanOrEqual(60);
    });
  });

  // =========================================================================
  // 2. EM-3: 0-VRAM WASM SIMD Local Face Tracker
  // =========================================================================
  describe("EM-3: 0-VRAM WASM SIMD Face Tracker (SHA-256 Pinning, Privacy Boundary & <50ms Teardown)", () => {
    it("verifies pinned UltraFace/BlazeFace SHA-256 assets, blocks unverified auto-downloads, emits scalar-only quantized rig frames, and tears down tracks in <50ms on handsOff & vault lock", async () => {
      const ftMod = await importRendererMod<{
        FACE_TRACKER_MODEL_SPECS: Record<
          string,
          { license: string; vramBytes: number; executionProvider: string; defaultPinnedSha256: string }
        >;
        assertScalarOnlyRigPayload: (payload: unknown) => boolean;
        verifyFaceTrackerAssetPin: (input: Record<string, unknown>) => Promise<{
          ok: boolean;
          code: string;
        }>;
        WasmFaceTracker: new (opts?: Record<string, unknown>) => {
          start(override?: Record<string, unknown>): Promise<{ ok: boolean; pinCheck: { ok: boolean; code: string } | null }>;
          attachMediaStream(stream: unknown): boolean;
          processRgbaFrame(rgba: Uint8Array, w: number, h: number, ts?: number): Promise<{
            backend: string;
            vramBytes: number;
            faceDetected: boolean;
            gazeX: number;
            gazeY: number;
            blendshapes: Record<string, number>;
          } | null>;
          setHandsOff(active: boolean): { ok: true; reason: string; stoppedTracks: number; zeroedBytes: number; teardownMs: number } | null;
          setVaultLocked(locked: boolean): { ok: true; reason: string; stoppedTracks: number; zeroedBytes: number; teardownMs: number } | null;
          getStatus(): { running: boolean; vramBytes: number; weightsVerified: boolean; activeCameraTracks: number };
          dispose(): void;
        };
      }>("src/renderer/src/faceTracker.ts");

      // Check model licenses & 0-VRAM WASM contract
      expect(ftMod.FACE_TRACKER_MODEL_SPECS["ultraface-rfb-320"]?.license).toBe("MIT");
      expect(ftMod.FACE_TRACKER_MODEL_SPECS["blazeface-short-range"]?.license).toBe("Apache-2.0");
      expect(ftMod.FACE_TRACKER_MODEL_SPECS["ultraface-rfb-320"]?.vramBytes).toBe(0);
      expect(ftMod.FACE_TRACKER_MODEL_SPECS["blazeface-short-range"]?.executionProvider).toBe("wasm");

      const modelBytes = new Uint8Array([0x08, 0x07, 0x12, 0x20, 0x42, 0x6c, 0x61, 0x7a, 0x65]);
      const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const validModelSha = sha256Hex(modelBytes);
      const validWasmSha = sha256Hex(wasmBytes);

      // Rejects remote auto-download URLs fail-closed
      expect(
        (
          await ftMod.verifyFaceTrackerAssetPin({
            modelId: "ultraface-rfb-320",
            sourceUri: "https://huggingface.co/onnxmodelzoo/version-RFB-320/resolve/main/model.onnx",
            weightsBytes: modelBytes,
            expectedSha256: validModelSha,
          })
        ).code,
      ).toBe("auto-download-blocked");

      // Rejects unverified placeholder digest & mismatched SHA-256
      expect(
        (
          await ftMod.verifyFaceTrackerAssetPin({
            modelId: "ultraface-rfb-320",
            weightsBytes: modelBytes,
            expectedSha256: ftMod.FACE_TRACKER_MODEL_SPECS["ultraface-rfb-320"]?.defaultPinnedSha256,
          })
        ).code,
      ).toBe("unverified-placeholder-pin");
      expect(
        (
          await ftMod.verifyFaceTrackerAssetPin({
            modelId: "blazeface-short-range",
            weightsBytes: modelBytes,
            expectedSha256: "f".repeat(64),
          })
        ).code,
      ).toBe("sha256-mismatch");

      // Rejects tampered WASM SIMD runtime binary
      expect(
        (
          await ftMod.verifyFaceTrackerAssetPin({
            modelId: "blazeface-short-range",
            weightsBytes: modelBytes,
            expectedSha256: validModelSha,
            wasmRuntimeBytes: wasmBytes,
            expectedWasmSha256: "0".repeat(64),
          })
        ).code,
      ).toBe("wasm-sha256-mismatch");

      // Accepts verified local BlazeFace ONNX + WASM SIMD runtime pin with strictly 0 VRAM
      let observedExecProvider: readonly string[] = [];
      let observedVram = -1;
      const emitted: unknown[] = [];

      const tracker = new ftMod.WasmFaceTracker({
        modelId: "blazeface-short-range",
        onRigFrame: (frame: unknown) => emitted.push(frame),
        createWasmSimdSession: async (
          _weights: Uint8Array,
          _id: string,
          execCfg: { executionProviders: readonly string[]; vramBytes: number; simd: boolean },
        ) => {
          observedExecProvider = execCfg.executionProviders;
          observedVram = execCfg.vramBytes;
          expect(execCfg.simd).toBe(true);
          return {
            run: async () => ({
              scores: { data: new Float32Array([0.05, 0.94]), dims: [1, 1, 2] },
              boxes: { data: new Float32Array([0.32, 0.24, 0.62, 0.64]), dims: [1, 1, 4] },
              keypoints: {
                data: new Float32Array([0.41, 0.39, 0.53, 0.4, 0, 0, 0, 0, 0, 0, 0, 0]),
                dims: [1, 1, 12],
              },
            }),
          };
        },
      });
      cleanups.push(() => tracker.dispose());

      const startRes = await tracker.start({
        consentGranted: true,
        weightsBytes: modelBytes,
        expectedSha256: validModelSha,
        wasmRuntimeBytes: wasmBytes,
        expectedWasmSha256: validWasmSha,
      });
      expect(startRes.ok).toBe(true);
      expect(startRes.pinCheck?.code).toBe("verified");
      expect(observedExecProvider).toEqual(["wasm"]);
      expect(observedVram).toBe(0);
      expect(tracker.getStatus().weightsVerified).toBe(true);

      // Raw RGBA frame stays strictly in renderer memory, gets zeroed immediately, and emits ONLY quantized scalars
      const rgba = new Uint8Array(64 * 48 * 4).fill(180);
      const rigFrame = await tracker.processRgbaFrame(rgba, 64, 48, 1000);
      expect(rgba.every((b) => b === 0)).toBe(true); // caller buffer zeroed immediately!
      expect(rigFrame).not.toBeNull();
      expect(rigFrame?.backend).toBe("wasm-simd-onnx");
      expect(rigFrame?.vramBytes).toBe(0);
      expect(rigFrame?.faceDetected).toBe(true);
      expect(ftMod.assertScalarOnlyRigPayload(rigFrame)).toBe(true);
      expect(ftMod.assertScalarOnlyRigPayload({ ...rigFrame, leakedFrame: new Uint8Array(4) })).toBe(false);
      expect(emitted).toHaveLength(1);

      // Attach live MediaStream tracks -> instant <50ms teardown on handsOff
      const makeTrack = () => {
        const t = {
          readyState: "live" as "live" | "ended",
          stopped: 0,
          stop() {
            t.stopped += 1;
            t.readyState = "ended";
          },
        };
        return t;
      };
      const t1 = makeTrack();
      expect(tracker.attachMediaStream({ getTracks: () => [t1] })).toBe(true);
      const handsOffReceipt = tracker.setHandsOff(true);
      expect(handsOffReceipt?.reason).toBe("hands-off");
      expect(handsOffReceipt?.stoppedTracks).toBe(1);
      expect(t1.stopped).toBe(1);
      expect(handsOffReceipt?.teardownMs).toBeLessThan(50);
      expect(tracker.getStatus().running).toBe(false);
      expect(tracker.getStatus().activeCameraTracks).toBe(0);

      // Re-start after clearing handsOff -> instant <50ms teardown on vault lock
      tracker.setHandsOff(false);
      await tracker.start({
        consentGranted: true,
        weightsBytes: modelBytes,
        expectedSha256: validModelSha,
      });
      const t2 = makeTrack();
      expect(tracker.attachMediaStream({ getTracks: () => [t2] })).toBe(true);
      const vaultReceipt = tracker.setVaultLocked(true);
      expect(vaultReceipt?.reason).toBe("vault-locked");
      expect(vaultReceipt?.stoppedTracks).toBe(1);
      expect(t2.stopped).toBe(1);
      expect(vaultReceipt?.teardownMs).toBeLessThan(50);
    });
  });

  // =========================================================================
  // 3. EM-4B: Detachable Multi-Monitor MagneticChat
  // =========================================================================
  describe("EM-4B: Detachable Multi-Monitor MagneticChat Window & Mixed-DPI Snap Math", () => {
    const MIXED_DPI_DISPLAYS: readonly MagneticDisplayWorkArea[] = [
      // Left 1080p @ 100% with 40px taskbar at bottom
      { id: "left-1080p", x: -1920, y: 0, width: 1920, height: 1040, scaleFactor: 1.0, primary: false },
      // Primary 1440p @ 150% (logical workArea 1706x920)
      { id: "primary-150", x: 0, y: 0, width: 1706, height: 920, scaleFactor: 1.5, primary: true },
      // Top 4K @ 200% stacked above primary (negative Y!)
      { id: "top-4k-200", x: 0, y: -1040, width: 1920, height: 1040, scaleFactor: 2.0, primary: false },
    ];

    it("computes mixed-DPI multi-monitor edge snapping, auto-flip, taskbar workArea clamping, and offscreen recovery", async () => {
      const rendererMag = await importRendererMod<{
        computeMagneticSnapBounds: typeof computeMagneticSnapBounds;
      }>("src/renderer/src/magneticChat.ts");
      expect(rendererMag.computeMagneticSnapBounds).toBe(computeMagneticSnapBounds);

      // 1. Stage docked flush right on primary 150% DPI monitor -> auto-flips chat to left edge
      const rightStage = { x: 1380, y: 400, width: 320, height: 480 };
      const flipped = computeMagneticSnapBounds({
        chatBounds: { x: 1500, y: 400, width: 360, height: 460 },
        stageBounds: rightStage,
        displays: MIXED_DPI_DISPLAYS,
        preferredStageEdge: "right",
      });
      expect(flipped.snapped).toBe(true);
      expect(flipped.dockKind).toBe("stage-edge");
      expect(flipped.snappedEdge).toBe("left");
      expect(flipped.flipped).toBe(true);
      expect(flipped.displayId).toBe("primary-150");
      expect(flipped.scaleFactor).toBe(1.5);
      expect(flipped.bounds.x + flipped.bounds.width).toBeLessThanOrEqual(rightStage.x);

      // 2. Detached chat dragged near negative-X left monitor edge snaps cleanly to display-left inside workArea
      const leftSnap = computeMagneticSnapBounds({
        chatBounds: { x: -1905, y: 120, width: 360, height: 460 },
        stageBounds: rightStage,
        displays: MIXED_DPI_DISPLAYS,
      });
      expect(leftSnap.snapped).toBe(true);
      expect(leftSnap.dockKind).toBe("display-edge");
      expect(leftSnap.snappedEdge).toBe("display-left");
      expect(leftSnap.displayId).toBe("left-1080p");
      expect(leftSnap.bounds.x).toBe(-1920 + 8);

      // 3. Top 200% stacked display respects negative Y workArea bounds
      const topMonitor = computeMagneticSnapBounds({
        chatBounds: { x: 400, y: -1060, width: 360, height: 460 },
        displays: MIXED_DPI_DISPLAYS,
      });
      expect(topMonitor.displayId).toBe("top-4k-200");
      expect(topMonitor.scaleFactor).toBe(2.0);
      expect(topMonitor.bounds.y).toBeGreaterThanOrEqual(-1040 + 8);

      // 4. Stranded window after monitor unplug recovers onto primary display workArea
      const recovered = computeMagneticSnapBounds({
        chatBounds: { x: 9999, y: 400, width: 360, height: 460 },
        displays: MIXED_DPI_DISPLAYS,
      });
      expect(recovered.recoveredFromOffscreen).toBe(true);
      expect(recovered.displayId).toBe("primary-150");
      expect(recovered.bounds.x + recovered.bounds.width).toBeLessThanOrEqual(1706);
      expect(recovered.bounds.y + recovered.bounds.height).toBeLessThanOrEqual(920);
    });

    it("enforces buildHardenedWebPreferences, strict CSP, and navigation guards on MagneticChatWindow", () => {
      let capturedOpts: Record<string, unknown> | null = null;
      let loadedUrl = "";
      let destroyed = false;
      let currentBounds = { x: 0, y: 0, width: 360, height: 460 };
      const wcEvents = new Map<string, (...args: unknown[]) => void>();
      const openHandlers: Array<() => { action: "deny" }> = [];

      const fakeWebContents = {
        send: vi.fn(),
        setWindowOpenHandler(fn: () => { action: "deny" }) {
          openHandlers.push(fn);
        },
        on(event: string, fn: (...args: unknown[]) => void) {
          wcEvents.set(event, fn);
        },
      };

      const fakeWin: MagneticChatBrowserWindowLike = {
        webContents: fakeWebContents,
        isDestroyed: () => destroyed,
        setBounds: (b) => {
          currentBounds = { ...b };
        },
        getBounds: () => ({ ...currentBounds }),
        setAlwaysOnTop: vi.fn(),
        show: vi.fn(),
        showInactive: vi.fn(),
        hide: vi.fn(),
        close: vi.fn(),
        destroy: () => {
          destroyed = true;
        },
        once: vi.fn(),
        on: vi.fn(),
        loadURL: (url) => {
          loadedUrl = url;
        },
      };

      const chatWin = new MagneticChatWindow({
        appOrigin: "astranavi://app",
        isPackaged: true,
        getDisplays: () => MIXED_DPI_DISPLAYS,
        createWindow: (opts) => {
          capturedOpts = opts;
          return fakeWin;
        },
      });
      cleanups.push(() => chatWin.dispose());

      const snap = chatWin.openDetached({
        chatBounds: { x: 500, y: 200, width: 360, height: 460 },
        stageBounds: { x: 900, y: 200, width: 320, height: 480 },
        preferredStageEdge: "left",
      });

      expect(snap.snapped).toBe(true);
      expect(chatWin.hasWindow).toBe(true);
      expect(loadedUrl).toBe("astranavi://app/index.html?view=magnetic-chat");

      // Hardened webPreferences verification
      const wp = (capturedOpts as Record<string, unknown> | null)?.["webPreferences"] as Record<
        string,
        unknown
      >;
      expect(wp["contextIsolation"]).toBe(true);
      expect(wp["nodeIntegration"]).toBe(false);
      expect(wp["sandbox"]).toBe(true);
      expect(wp["webSecurity"]).toBe(true);
      expect(wp["webviewTag"]).toBe(false);
      expect(wp["allowRunningInsecureContent"]).toBe(false);
      expect(wp["navigateOnDragDrop"]).toBe(false);
      expect(wp["devTools"]).toBe(false);

      // Strict CSP + navigation guards verified
      expect(buildMagneticChatCspHeader()).toBe(MAGNETIC_CHAT_CSP);
      expect(MAGNETIC_CHAT_CSP).toContain("default-src 'none'");
      expect(MAGNETIC_CHAT_CSP).toContain("script-src 'self'");
      expect(MAGNETIC_CHAT_CSP).toContain("object-src 'none'");
      expect(isWebContentsGuarded(fakeWebContents)).toBe(true);
      expect(openHandlers[0]?.()).toEqual({ action: "deny" });

      const navPrevented = vi.fn();
      wcEvents.get("will-navigate")?.({ preventDefault: navPrevented }, "https://evil.example/phish");
      expect(navPrevented).toHaveBeenCalledTimes(1);

      chatWin.reattach();
      expect(chatWin.hasWindow).toBe(false);
      expect(destroyed).toBe(true);
    });
  });

  // =========================================================================
  // 4. EM-5b: GuidedCoach SVG Spotlights, Directional Arrows & Opaque Fallback
  // =========================================================================
  describe("EM-5b: GuidedCoach SVG Spotlight Cutouts, Directional Arrows & Opaque-Canvas Fallback", () => {
    it("renders SVG spotlight cutouts and directional arrows via createElementNS (zero innerHTML) and falls back cleanly to opaque canvas when transparency is unavailable", async () => {
      // Static zero-innerHTML verification across GuidedCoach renderer modules
      const forbiddenSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
      for (const rel of [
        "src/renderer/src/guidedCoachOverlay.ts",
        "src/renderer/src/coach.ts",
      ]) {
        const src = readFileSync(join(ROOT, rel), "utf8");
        expect(src, `${rel} must contain ZERO unsafe HTML sinks`).not.toMatch(forbiddenSink);
      }

      const coachHtml = readFileSync(join(ROOT, "src/renderer/coach.html"), "utf8");
      const win = new Window({ url: "http://127.0.0.1/coach.html" });
      win.document.write(coachHtml);
      const prevDoc = (globalThis as Record<string, unknown>)["document"];
      (globalThis as Record<string, unknown>)["document"] = win.document;
      cleanups.push(() => {
        if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
        else (globalThis as Record<string, unknown>)["document"] = prevDoc;
        void win.happyDOM.close();
      });

      const coachMod = await importRendererMod<{
        renderCoachOverlay: (payload: Record<string, unknown> | null) => void;
        getCoachOverlayDebugSnapshot: () => {
          active: boolean;
          renderMode: string;
          hasSpotlightCutout: boolean;
          hasDirectionalArrow: boolean;
        };
      }>("src/renderer/src/coach.ts");

      // 1. Transparent compositor -> SVG spotlight cutout mask + directional arrow path & polygon
      coachMod.renderCoachOverlay({
        sessionId: "p5-coach-1",
        active: true,
        stepIndex: 0,
        totalSteps: 2,
        label: "Save Changes",
        title: "Save Changes",
        instruction: "Click Save Changes in the toolbar.",
        targetRect: { x: 260, y: 140, width: 150, height: 38 },
        windowTitle: "Editor",
        targetVerified: true,
        ariaAnnouncement: "Step 1 of 2: Save Changes",
        reanchorRequired: false,
        viewport: { width: 1280, height: 720 },
        compositorTransparent: true,
      });

      const svg = win.document.getElementById("coach-spotlight-svg");
      expect(svg).not.toBeNull();
      expect(svg?.namespaceURI).toBe("http://www.w3.org/2000/svg");
      expect(win.document.getElementById("coach-spotlight-mask")).not.toBeNull();
      expect(win.document.getElementById("coach-spotlight-cutout-rect")).not.toBeNull();
      const arrowPath = win.document.getElementById("coach-directional-arrow-path");
      const arrowHead = win.document.getElementById("coach-directional-arrow-head");
      expect(arrowPath?.getAttribute("d")).toMatch(/^M\s+[\d.]+\s+[\d.]+\s+Q\s+/);
      expect(arrowHead?.getAttribute("points")).toMatch(/[\d.]+,[\d.]+\s+[\d.]+,[\d.]+\s+[\d.]+,[\d.]+/);
      expect(coachMod.getCoachOverlayDebugSnapshot()).toMatchObject({
        active: true,
        renderMode: "svg-transparent",
        hasSpotlightCutout: true,
        hasDirectionalArrow: true,
      });

      // 2. Opaque compositor fallback -> switches cleanly to opaque <canvas> with 2D vector draw calls
      const drawOps: string[] = [];
      const origCreate = win.document.createElement.bind(win.document);
      vi.spyOn(win.document, "createElement").mockImplementation(((tag: string) => {
        const el = origCreate(tag);
        if (tag.toLowerCase() === "canvas") {
          (el as unknown as { getContext: () => unknown }).getContext = () => ({
            fillStyle: "",
            strokeStyle: "",
            lineWidth: 1,
            font: "",
            fillRect: () => drawOps.push("fillRect"),
            strokeRect: () => drawOps.push("strokeRect"),
            fillText: () => drawOps.push("fillText"),
            beginPath: () => drawOps.push("beginPath"),
            moveTo: () => drawOps.push("moveTo"),
            quadraticCurveTo: () => drawOps.push("quadraticCurveTo"),
            lineTo: () => drawOps.push("lineTo"),
            closePath: () => drawOps.push("closePath"),
            stroke: () => drawOps.push("stroke"),
            fill: () => drawOps.push("fill"),
          });
        }
        return el;
      }) as typeof win.document.createElement);

      coachMod.renderCoachOverlay({
        sessionId: "p5-coach-1",
        active: true,
        stepIndex: 1,
        totalSteps: 2,
        label: "Export",
        title: "Export",
        instruction: "Click Export to confirm.",
        targetRect: { x: 400, y: 180, width: 120, height: 36 },
        windowTitle: "Editor",
        targetVerified: true,
        ariaAnnouncement: "Step 2 of 2: Export",
        reanchorRequired: false,
        viewport: { width: 1280, height: 720 },
        compositorTransparent: false,
      });

      const root = win.document.getElementById("coach-overlay-root") as unknown as {
        dataset: Record<string, string | undefined>;
      } | null;
      const fallbackCanvas = win.document.getElementById(
        "coach-opaque-fallback-canvas",
      ) as unknown as { dataset: Record<string, string | undefined> } | null;
      expect(root?.dataset["fallbackMode"]).toBe("opaque-canvas");
      expect(fallbackCanvas).not.toBeNull();
      expect(fallbackCanvas?.dataset["opaqueFallback"]).toBe("true");
      expect(drawOps).toContain("fillRect");
      expect(drawOps).toContain("strokeRect");
      expect(drawOps).toContain("quadraticCurveTo");
      expect(coachMod.getCoachOverlayDebugSnapshot().renderMode).toBe("opaque-canvas");

      coachMod.renderCoachOverlay(null);
      expect(coachMod.getCoachOverlayDebugSnapshot().renderMode).toBe("inactive");
    });
  });

  // =========================================================================
  // 5. EM-7B: Canonical Shared MIT 2D sample-2d-rig Schema & .svg Ban
  // =========================================================================
  describe("EM-7B: Canonical Shared MIT 2D Rig Schema & Third-Party .anpack .svg Ban", () => {
    const validThirdPartyRig: Rig2dManifest = {
      schemaVersion: 1,
      rigId: "community-chibi-raster",
      name: "Community Chibi Raster Rig",
      license: "MIT",
      canvas: { width: 512, height: 512 },
      layers: [
        { id: "body", asset: "sprites/body.png", zIndex: 10, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "body" },
        { id: "eyes", asset: "sprites/eyes_open.webp", zIndex: 20, anchorX: 0.5, anchorY: 0.45, opacity: 1, role: "eyes" },
        { id: "mouth", asset: "sprites/mouth_closed.png", zIndex: 30, anchorX: 0.5, anchorY: 0.55, opacity: 1, role: "mouth" },
      ],
      expressions: {
        neutral: "sprites/expr_neutral.webp",
        happy: "sprites/expr_happy.webp",
        warm: "sprites/expr_warm.png",
        focused: "sprites/expr_focused.png",
        thinking: "sprites/expr_thinking.png",
        surprised: "sprites/expr_surprised.png",
        sleepy: "sprites/expr_sleepy.png",
        alert: "sprites/expr_alert.png",
      },
      mouthVisemes: {
        closed: "sprites/mouth_closed.png",
        aa: "sprites/mouth_aa.png",
        ih: "sprites/mouth_ih.png",
        ou: "sprites/mouth_ou.png",
        ee: "sprites/mouth_ee.png",
        oh: "sprites/mouth_oh.png",
      },
      blinkFrames: {
        open: "sprites/eyes_open.webp",
        half: "sprites/eyes_half.webp",
        closed: "sprites/eyes_closed.webp",
      },
      idleBob: {
        amplitudePx: 4,
        periodSec: 3.4,
        swayDeg: 2.0,
      },
    };

    it("accepts valid raster .png/.webp third-party rigs and strictly rejects .svg, javascript:, remote URLs, path traversal, and prototype pollution", () => {
      expect(RIG_2D_EXPRESSIONS).toEqual([
        "neutral",
        "happy",
        "warm",
        "focused",
        "thinking",
        "surprised",
        "sleepy",
        "alert",
      ]);
      expect(RIG_2D_MOUTH_VISEMES).toEqual(["closed", "aa", "ih", "ou", "ee", "oh"]);

      const ok = validateRig2dManifest(validThirdPartyRig);
      expect(ok.ok).toBe(true);

      // CRITICAL: workshopPack.ts:101 .svg ban on third-party .anpack 2D rigs!
      const badPaths = [
        "sprites/body.svg",
        "sprites/BODY.SVG",
        "javascript:alert(1)",
        "https://evil.example/body.png",
        "http://127.0.0.1/body.png",
        "data:image/svg+xml,<svg/>",
        "file:///etc/passwd.png",
        "../outside.png",
        "sprites/../../secret.png",
        "sprites/%2e%2e/secret.png",
        "/abs/body.png",
        "C:\\Windows\\body.png",
        "sprites/body.gif",
        "sprites/body.html",
      ];
      for (const p of badPaths) {
        expect(validateRig2dAssetPath(p).ok, `Expected "${p}" to be rejected`).toBe(false);
      }

      // Third-party rig using .svg in layer or expression is strictly rejected
      const firstLayer = validThirdPartyRig.layers[0];
      if (!firstLayer) throw new Error("Expected first layer");
      const svgThirdParty = {
        ...validThirdPartyRig,
        layers: [{ ...firstLayer, asset: "sprites/body.svg" }],
      };
      const svgRes = validateRig2dManifest(svgThirdParty);
      expect(svgRes.ok).toBe(false);
      if (!svgRes.ok) {
        expect(svgRes.errors.join(" ")).toMatch(/\.svg.*banned|workshopPack/i);
      }

      // Spoofing source: "bundled-internal" with a non-sample-2d-rig ID STILL bans .svg!
      expect(validateRig2dManifest(svgThirdParty, { source: "bundled-internal" }).ok).toBe(false);

      // Prototype-pollution keys rejected
      const protoPayload = JSON.parse(
        `{"__proto__":{"polluted":true}, ${JSON.stringify(validThirdPartyRig).slice(1)}`,
      );
      expect(validateRig2dManifest(protoPayload).ok).toBe(false);
    });

    it("wires bundled MIT sample-2d-rig to conform to the canonical schema while keeping .svg strictly internal-only", async () => {
      const bundledMod = await importRendererMod<{
        getBundledCanonical2DRig: () => Rig2dManifest;
        getBundledSample2DRig: () => { manifest: { version: number; name: string }; canonicalManifest: Rig2dManifest };
      }>("src/renderer/src/bundled2dRig.ts");

      const canonical = bundledMod.getBundledCanonical2DRig();
      expect(canonical.schemaVersion).toBe(1);
      expect(canonical.rigId).toBe(BUNDLED_SAMPLE_2D_RIG_ID);
      expect(canonical.canvas).toEqual({ width: 512, height: 512 });
      expect(Object.keys(canonical.mouthVisemes).sort()).toEqual([...RIG_2D_MOUTH_VISEMES].sort());
      expect(canonical.blinkFrames.open).toBeTruthy();
      expect(canonical.blinkFrames.closed).toBeTruthy();
      expect(canonical.idleBob.periodSec).toBeGreaterThan(0);

      // Bundled internal validation passes, whereas third-party validation rejects its internal .svg paths!
      expect(validateRig2dManifest(canonical, { source: "bundled-internal" }).ok).toBe(true);
      expect(validateRig2dManifest(canonical, { source: "third-party-anpack" }).ok).toBe(false);

      // Clean interop with Desktop Canvas2DAvatarRenderer manifest
      const desktopManifest = toLayeredSpriteRigManifest(canonical);
      expect(desktopManifest.version).toBe(1);
      expect(desktopManifest.width).toBe(512);
      expect(desktopManifest.visemeAssets.A).toBe(canonical.mouthVisemes.aa);
    });
  });

  // =========================================================================
  // 6. EM-8: Hardened Bi-Directional 127.0.0.1 VMC OSC + 500-Case Adversarial Fuzz
  // =========================================================================
  describe("EM-8: Hardened Bi-Directional 127.0.0.1 VMC OSC & 500-Case Adversarial Fuzz", () => {
    it("enforces 127.0.0.1-only bind, <=4096 B cap, <=120 Hz rate cap, <=2 bundle depth, <=64 items, allowlist, finite floats, live loopback roundtrip, and <50ms handsOff/vault-lock teardown", async () => {
      // 1. Strict 127.0.0.1 bind enforcement (rejects 0.0.0.0, ::, LAN, hostnames)
      for (const badHost of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "localhost", "evil.example", ""]) {
        expect(validateVmcInboundBindHost(badHost).ok, `bindHost "${badHost}"`).toBe(false);
        expect(() => new VmcInboundOscReceiver({ bindHost: badHost })).toThrow(/127\.0\.0\.1|loopback/i);
      }
      expect(validateVmcInboundBindHost("127.0.0.1")).toEqual({ ok: true, host: "127.0.0.1" });

      // 2. Packet size cap (>4096 B rejected), depth > 2 rejected, >64 items rejected, NaN/Inf rejected, non-allowlisted rejected
      const oversize = Buffer.alloc(MAX_OSC_PACKET_BYTES + 4);
      expect(safeDecodeVmcOscPacket(oversize).ok).toBe(false);
      expect(() => decodeOscPacket(oversize)).toThrow(/size cap/i);

      const leaf = encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: 1.5 }]);
      const d1 = encodeOscBundle([leaf]);
      const d2 = encodeOscBundle([d1]);
      const d3 = encodeOscBundle([d2]);
      expect(safeDecodeVmcOscPacket(d1).ok).toBe(true);
      expect(safeDecodeVmcOscPacket(d2).ok).toBe(true);
      expect(safeDecodeVmcOscPacket(d3).ok).toBe(false);

      const tooMany = encodeOscBundle(Array.from({ length: MAX_OSC_BUNDLE_ITEMS + 1 }, () => leaf));
      expect(safeDecodeVmcOscPacket(tooMany).ok).toBe(false);

      // Non-finite float injection (NaN & +Infinity) rejected
      const nanPacket = Buffer.concat([
        encodeOscString("/VMC/Ext/T"),
        encodeOscString(",f"),
        Buffer.from([0x7f, 0xc0, 0x00, 0x00]), // IEEE754 NaN
      ]);
      expect(safeDecodeVmcOscPacket(nanPacket)).toMatchObject({ ok: false, code: "NON_FINITE_FLOAT" });

      const infPacket = Buffer.concat([
        encodeOscString("/VMC/Ext/T"),
        encodeOscString(",f"),
        Buffer.from([0x7f, 0x80, 0x00, 0x00]), // IEEE754 +Infinity
      ]);
      expect(safeDecodeVmcOscPacket(infPacket)).toMatchObject({ ok: false, code: "NON_FINITE_FLOAT" });

      // Non-zero string padding rejected
      const badPad = encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: 1 }]);
      badPad[11] = 0xff; // corrupt trailing pad byte of "/VMC/Ext/T\0\0"
      expect(safeDecodeVmcOscPacket(badPad)).toMatchObject({ ok: false, code: "MALFORMED_PADDING" });

      // Non-allowlisted path rejected
      const disallowed = encodeOscMessage("/avatar/parameters/ShellExec", [{ type: "f", value: 1 }]);
      expect(safeDecodeVmcOscPacket(disallowed)).toMatchObject({ ok: false, code: "DISALLOWED_ADDRESS" });

      // 3. Inbound rate limiter strictly caps at <= 120 Hz
      const rl = new OscInboundRateLimiter(VMC_INBOUND_MAX_RATE_HZ);
      let admitted = 0;
      for (let i = 0; i < 200; i += 1) {
        if (rl.allow(1000 + i * 4)) admitted += 1; // 200 packets in 800ms
      }
      expect(admitted).toBe(120);

      // 4. Live bi-directional 127.0.0.1 UDP roundtrip + <50ms handsOff & vaultLocked teardown
      const bridge = new VmcBridge({
        initialConfig: { mode: "vmc", vmcHost: "127.0.0.1", sendNeutralOnStop: false },
      });
      cleanups.push(() => bridge.close());

      await bridge.setEnabled(true);
      const rxPort = await bridge.startInboundReceiver({ bindHost: "127.0.0.1", port: 0 });
      expect(rxPort).toBeGreaterThan(0);

      // Send real VMC OSC bundle from bridge -> bridge's own 127.0.0.1 inbound receiver
      await bridge.configure({ vmcHost: "127.0.0.1", vmcPort: rxPort });
      const sent = await bridge.sendFrame({
        timestampSec: 12.75,
        head: { yaw: 0.25, pitch: -0.1, roll: 0.05 },
        blink: 0.65,
        visemes: { A: 0.8 },
      });
      expect(sent.ok).toBe(true);

      await vi.waitFor(() => {
        const pose = bridge.getInboundPoseSnapshot();
        expect(pose?.bones["Head"]).toBeDefined();
        expect(pose?.blendshapes["Blink"]).toBeCloseTo(0.65, 4);
        expect(pose?.blendshapes["A"]).toBeCloseTo(0.8, 4);
        expect(pose?.lastTimestampSec).toBeCloseTo(12.75, 3);
      });

      // Instant <50ms handsOff teardown closes UDP sockets & clears inbound pose state
      await bridge.setHandsOff(true);
      expect(bridge.getLastTeardownMs()).not.toBeNull();
      expect(bridge.getLastTeardownMs() ?? 999).toBeLessThan(50);
      expect(bridge.getInboundPoseSnapshot()).toBeNull();
      expect(bridge.getStatus().vmcTarget.active).toBe(false);

      // Re-enable, start inbound again, and verify <50ms vault-lock teardown!
      await bridge.setHandsOff(false);
      await bridge.setEnabled(true);
      const rxPort2 = await bridge.startInboundReceiver({ bindHost: "127.0.0.1", port: 0 });
      await bridge.configure({ vmcHost: "127.0.0.1", vmcPort: rxPort2 });
      await bridge.sendFrame({ blink: 0.4, timestampSec: 1.0 });
      await vi.waitFor(() => expect(bridge.getInboundPoseSnapshot()?.blendshapes["Blink"]).toBeCloseTo(0.4, 3));

      await bridge.setVaultLocked(true);
      expect(bridge.isVaultLocked).toBe(true);
      expect(bridge.getLastTeardownMs() ?? 999).toBeLessThan(50);
      expect(bridge.getInboundPoseSnapshot()).toBeNull();
      expect(bridge.getStatus().enabled).toBe(false);
      expect(bridge.getStatus().vmcTarget.active).toBe(false);
    });

    it("passes 500-case deterministic adversarial decodeOscPacket() fuzz with 0 uncaught throws, 0 hangs, 0 NaN/Inf leaks, and 0 non-allowlisted accepts", () => {
      const rand = mulberry32(0x50a5f00d);
      const receiver = new VmcInboundOscReceiver({ bindHost: "127.0.0.1", now: () => 10_000 });
      const validPaths = Object.keys(VMC_EXT_ADDRESS_ALLOWLIST);
      const startTime = performance.now();

      let acceptedCount = 0;
      let rejectedCount = 0;

      for (let i = 0; i < 500; i += 1) {
        const family = i % 14;
        let pkt: Buffer;

        switch (family) {
          case 0: {
            // Pure random garbage bytes of varying (including non-4-aligned) lengths
            const len = Math.floor(rand() * 512);
            pkt = Buffer.allocUnsafe(len);
            for (let b = 0; b < len; b += 1) pkt[b] = Math.floor(rand() * 256);
            break;
          }
          case 1: {
            // Oversized packets > 4096 B
            const len = MAX_OSC_PACKET_BYTES + 4 + Math.floor(rand() * 1024);
            pkt = Buffer.alloc(len, 0x41);
            break;
          }
          case 2: {
            // Deeply nested #bundles (depth 3..6 > MAX_OSC_BUNDLE_DEPTH=2)
            let inner = encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: 1 }]);
            const depth = MAX_OSC_BUNDLE_DEPTH + 1 + (i % 4);
            for (let d = 0; d < depth; d += 1) inner = encodeOscBundle([inner]);
            pkt = inner;
            break;
          }
          case 3: {
            // Item-count bomb (65..90 messages > MAX_OSC_BUNDLE_ITEMS=64)
            const n = MAX_OSC_BUNDLE_ITEMS + 1 + (i % 25);
            const tiny = encodeOscMessage("/VMC/Ext/Blend/Apply", []);
            pkt = encodeOscBundle(Array.from({ length: n }, () => tiny));
            break;
          }
          case 4: {
            // IEEE 754 NaN / +Infinity / -Infinity float32 smuggling in valid /VMC/Ext/* messages
            const badFloats = [
              Buffer.from([0x7f, 0xc0, 0x00, 0x00]), // qNaN
              Buffer.from([0x7f, 0x80, 0x00, 0x01]), // sNaN
              Buffer.from([0x7f, 0x80, 0x00, 0x00]), // +Inf
              Buffer.from([0xff, 0x80, 0x00, 0x00]), // -Inf
            ];
            pkt = Buffer.concat([
              encodeOscString("/VMC/Ext/Blend/Val"),
              encodeOscString(",sf"),
              encodeOscString("Blink"),
              badFloats[i % badFloats.length] ?? Buffer.from([0x7f, 0xc0, 0x00, 0x00]),
            ]);
            break;
          }
          case 5: {
            // Disallowed / arbitrary OSC addresses (path injection / non-VMC namespaces)
            const evilPaths = [
              "/VMC/Ext/Evil",
              "/VMC/Ext/Bone/Pos/../../etc",
              "/avatar/parameters/Velocity",
              "/system/shell",
              "/chatbox/input",
              "/VMC/Ext/Blend/Val/Extra",
            ];
            pkt = encodeOscMessage(evilPaths[i % evilPaths.length] ?? "/system/shell", [
              { type: "f", value: 0.5 },
            ]);
            break;
          }
          case 6: {
            // Corrupted non-zero alignment padding bytes in OSC strings
            const base = encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: 0.5 }]);
            base[11] = 1 + (i % 254);
            pkt = base;
            break;
          }
          case 7: {
            // Oversized OSC string (> 256 bytes)
            const hugeStr = "A".repeat(260 + (i % 200));
            pkt = encodeOscMessage("/VMC/Ext/Blend/Val", [
              { type: "s", value: hugeStr },
              { type: "f", value: 0.5 },
            ]);
            break;
          }
          case 8: {
            // Malformed #bundle element length (negative, zero, unaligned, integer overflow)
            const hdr = Buffer.concat([encodeOscString("#bundle"), Buffer.alloc(8)]);
            const badLens = [-4, 0, 3, 0x7fffffff, 4096];
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeInt32BE(badLens[i % badLens.length] ?? -4, 0);
            pkt = Buffer.concat([hdr, lenBuf, Buffer.alloc(16)]);
            break;
          }
          case 9: {
            // Prototype-pollution identifiers in bone/blend names
            const badNames = ["__proto__", "constructor", "prototype", "bad name with spaces", "../head"];
            pkt = encodeOscMessage("/VMC/Ext/Blend/Val", [
              { type: "s", value: badNames[i % badNames.length] ?? "__proto__" },
              { type: "f", value: 0.5 },
            ]);
            break;
          }
          case 10: {
            // Wrong argument signature / trailing garbage bytes
            const m = encodeOscMessage("/VMC/Ext/Bone/Pos", [
              { type: "s", value: "Head" },
              { type: "f", value: 1 },
            ]);
            pkt = i % 2 === 0 ? m : Buffer.concat([encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: 1 }]), Buffer.alloc(4, 0x2a)]);
            break;
          }
          case 11: {
            // Mutated / bit-flipped valid VMC bundle
            const validBuf = buildVmcFrameBundle({
              timestampSec: 1 + (i % 50),
              head: { yaw: 0.1, pitch: -0.05, roll: 0.02 },
              blink: 0.3,
            });
            const mutated = Buffer.from(validBuf);
            const flipIdx = Math.floor(rand() * mutated.byteLength);
            mutated[flipIdx] = (mutated[flipIdx] ?? 0) ^ (1 << (i % 8));
            pkt = mutated;
            break;
          }
          case 12: {
            // Truncated valid VMC bundle at random slice boundary
            const validBuf = buildVmcFrameBundle({ blink: 0.5, timestampSec: 2.0 });
            const cut = Math.floor(rand() * (validBuf.byteLength - 1));
            pkt = validBuf.subarray(0, cut);
            break;
          }
          default: {
            // Legitimate valid VMC frame mixed into the 500-case corpus to ensure real traffic still decodes!
            pkt = buildVmcFrameBundle({
              timestampSec: i * 0.01,
              head: { yaw: (rand() - 0.5) * 0.8, pitch: (rand() - 0.5) * 0.4, roll: 0 },
              blink: rand(),
              visemes: { A: rand(), O: rand() },
            });
            break;
          }
        }

        // 1) Direct decodeOscPacket() MUST NEVER leak NaN/±Infinity floats or hang (throws controlled Error on invalid)
        try {
          const rawDecoded = decodeOscPacket(pkt);
          const rawFloats: number[] = [];
          const rawAddrs: string[] = [];
          collectFloatsAndAddresses(rawDecoded, rawFloats, rawAddrs);
          for (const f of rawFloats) {
            expect(Number.isFinite(f), `Case ${i}: raw decodeOscPacket leaked non-finite float ${f}`).toBe(true);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
        }

        // 2) safeDecodeVmcOscPacket() MUST NEVER throw, MUST NEVER leak NaN/Inf, MUST NEVER accept non-allowlisted paths!
        const safeRes = safeDecodeVmcOscPacket(pkt);
        if (safeRes.ok) {
          acceptedCount += 1;
          const floats: number[] = [];
          const addrs: string[] = [];
          collectFloatsAndAddresses(safeRes.packet, floats, addrs);
          for (const f of floats) {
            expect(Number.isFinite(f), `Case ${i}: safeDecode leaked non-finite float ${f}`).toBe(true);
          }
          for (const addr of addrs) {
            expect(validPaths, `Case ${i}: non-allowlisted OSC path "${addr}" accepted`).toContain(addr);
          }
          for (const m of safeRes.messages as OscMessage[]) {
            expect(validPaths).toContain(m.address);
          }
        } else {
          rejectedCount += 1;
        }

        // 3) Inbound receiver ingestDatagram() MUST NEVER throw on any fuzzed packet
        const rxRes = receiver.ingestDatagram(pkt, "127.0.0.1", 10_000 + i * 20);
        expect(typeof rxRes.accepted).toBe("boolean");
      }

      const elapsedMs = performance.now() - startTime;
      expect(elapsedMs).toBeLessThan(2000);
      expect(acceptedCount + rejectedCount).toBe(500);
      expect(acceptedCount).toBeGreaterThan(20); // legitimate mixed corpus cases accepted
      expect(rejectedCount).toBeGreaterThan(400); // >400 adversarial cases rejected!
    });
  });
});
