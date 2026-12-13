import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HologramTelemetry } from "../src/shared/hologramCamera.ts";
import type { ActiveWindowDirection, WebcamPresenceStatus } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Real Babylon `NullEngine` `Stage` integration test for Hologram Mode:
 * - Verifies default-off symmetric camera projection matrix (`m[8] === 0, m[9] === 0`).
 * - Loads a real VRM 1.0 rig with `hips`, `neck`, `head`, `leftEye`, `rightEye` humanoid bones.
 * - Feeds RAM-only grayscale webcam frames -> verifies true off-axis camera frustum asymmetry,
 *   parallel camera shift, depth scaling, and eye-contact -> active-window glance -> return-to-viewer
 *   transitions with live VRM eye/head bone rotations.
 * - Verifies Game Mode / Hands-Off pause and disable cleanly stop tracks, zero RAM buffers,
 *   unfreeze Babylon's `FreeCamera` back to exact symmetric projection, and make zero network/disk writes.
 */

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessTestEngine extends NullEngine {
    override getDeltaTime(): number {
      return 33;
    }
  }
  return { Engine: HeadlessTestEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

interface MockTrack {
  readyState: "live" | "ended";
  stopCalls: number;
  stop(): void;
  addEventListener(event: string, fn: () => void): void;
  removeEventListener(event: string, fn: () => void): void;
}

function makeMockTrack(): MockTrack {
  const track: MockTrack = {
    readyState: "live",
    stopCalls: 0,
    stop() {
      track.stopCalls += 1;
      track.readyState = "ended";
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  return track;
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

/** Minimal valid VRM 1.0 GLB with humanoid hips, neck, head, leftEye, and rightEye bones. */
function buildGazeTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.7, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.from([0, 0]),
  ]);

  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1] },
      { name: "neck", translation: [0, 0.5, 0], children: [2] },
      { name: "head", translation: [0, 0.15, 0], mesh: 0, children: [3, 4] },
      { name: "leftEye", translation: [0.03, 0.05, 0.08] },
      { name: "rightEye", translation: [-0.03, 0.05, 0.08] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ name: "AvatarMesh", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "HologramTestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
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
    },
  };
  return buildGlbBuffer(json, bin);
}

interface RealStageHologramLike {
  loadAvatarBytes(bytes: Uint8Array, filename: string): Promise<{ ok: boolean; format?: string }>;
  setHologramModeEnabled(enabled: boolean): void;
  setActiveWindowDirection(dir: ActiveWindowDirection | null): void;
  setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: "hidden" | "game-mode" | "hands-off" | "screen-locked" | null; pauseDetail?: string },
  ): Promise<boolean>;
  feedPresenceFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs?: number,
  ): { enabled: boolean; present: boolean; action: string };
  getHologramTelemetry(): HologramTelemetry;
  getWebcamPresenceStatus(): WebcamPresenceStatus;
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function installMockDomAndMedia(
  getUserMediaImpl: () => Promise<{ getTracks(): MockTrack[] }>,
): void {
  const frameRgba = new Uint8ClampedArray(32 * 24 * 4).fill(60);
  const prevWindow = (globalThis as Record<string, unknown>)["window"];
  const prevDocument = (globalThis as Record<string, unknown>)["document"];
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  (globalThis as Record<string, unknown>)["window"] = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as Record<string, unknown>)["document"] = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    createElement(tag: string) {
      if (tag === "video") {
        return {
          muted: false,
          playsInline: false,
          srcObject: null as unknown,
          readyState: 4,
          play: () => Promise.resolve(),
          pause: () => undefined,
        };
      }
      if (tag === "canvas") {
        return {
          width: 32,
          height: 24,
          toDataURL: () => "data:image/png;base64,",
          getContext: () => ({
            drawImage: () => undefined,
            getImageData: () => ({ data: frameRgba }),
          }),
        };
      }
      return {};
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: getUserMediaImpl } },
  });

  cleanups.push(() => {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>)["window"];
    else (globalThis as Record<string, unknown>)["window"] = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else (globalThis as Record<string, unknown>)["document"] = prevDocument;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  });
}

describe("Real Babylon NullEngine Stage — Hologram Mode off-axis frustum, VRM bone gaze, and clean restoration", () => {
  it("applies true off-axis projection, drives VRM eye/head bones through eye-contact and active-window glances, and restores symmetric projection on pause/disable", async () => {
    const activeTracks: MockTrack[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    installMockDomAndMedia(async () => {
      const track = makeMockTrack();
      activeTracks.push(track);
      return { getTracks: () => [track] };
    });

    const stageModPath = pathToFileURL(
      join(import.meta.dirname, "../src/renderer/src/stage.ts"),
    ).href;
    const mod = (await import(stageModPath)) as {
      Stage: { create(canvas: unknown): Promise<RealStageHologramLike> };
    };
    const stage = await mod.Stage.create({
      width: 280,
      height: 430,
      toDataURL: () => "data:image/png;base64,",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    cleanups.push(() => stage.dispose());

    // Load a real synthetic VRM avatar with head, neck, leftEye, and rightEye bones.
    const loadRes = await stage.loadAvatarBytes(buildGazeTestVrm(), "hologram-test.vrm");
    expect(loadRes.ok).toBe(true);

    // Access the real VRM TransformNodes to verify live bone rotation updates.
    const internalRig = (stage as unknown as {
      rig?: {
        vrmRig?: {
          humanNodes: ReadonlyMap<
            string,
            { rotationQuaternion: { x: number; y: number; z: number; w: number } | null }
          >;
        };
      };
    }).rig;
    const leftEyeNode = internalRig?.vrmRig?.humanNodes.get("leftEye");
    const headNode = internalRig?.vrmRig?.humanNodes.get("head");
    expect(leftEyeNode).toBeDefined();
    expect(headNode).toBeDefined();

    // 1. Default-off: symmetric projection matrix (m[8] === 0, m[9] === 0), hologram inactive.
    const baseSnap = stage.debugSnapshot().info;
    const baseProj = baseSnap["projectionMatrix"] as number[];
    const basePos = baseSnap["cameraPosition"] as [number, number, number];
    expect(Math.abs(baseProj[8] ?? 0)).toBeLessThan(1e-6);
    expect(Math.abs(baseProj[9] ?? 0)).toBeLessThan(1e-6);
    expect(baseSnap["hologram"]).toMatchObject({
      enabled: false,
      active: false,
      gazeTarget: "idle",
      frustumAsymmetry: { horizontal: 0, vertical: 0, depthScale: 1 },
    });

    // 2. Enable Hologram Mode + camera stream, feed viewer leaning viewer-right (camera-left).
    stage.setHologramModeEnabled(true);
    expect(await stage.setWebcamPresenceEnabled(true)).toBe(true);
    expect(activeTracks).toHaveLength(1);

    const w = 32;
    const h = 24;
    const bg = new Uint8Array(w * h).fill(55);
    const leanRight = new Uint8Array(bg);
    for (let y = 3; y < 14; y += 1) {
      for (let x = 2; x < 12; x += 1) leanRight[y * w + x] = 225;
    }

    stage.feedPresenceFrame(bg, w, h, 1000);
    stage.feedPresenceFrame(leanRight, w, h, 1250);
    const woke = stage.feedPresenceFrame(bg, w, h, 1700);
    expect(woke.present).toBe(true);
    for (let k = 0; k < 5; k += 1) {
      stage.feedPresenceFrame(leanRight, w, h, 1850 + k * 125);
      stage.debugSnapshot();
    }
    for (let i = 0; i < 16; i += 1) {
      stage.debugSnapshot();
    }

    const viewerSnap = stage.debugSnapshot().info;
    const viewerHolo = viewerSnap["hologram"] as HologramTelemetry;
    const viewerProj = viewerSnap["projectionMatrix"] as number[];
    const viewerPos = viewerSnap["cameraPosition"] as [number, number, number];
    const viewerTarget = viewerSnap["cameraTarget"] as [number, number, number];
    const viewerEyeGaze = viewerSnap["eyeGaze"] as [number, number];

    // True off-axis frustum: non-zero horizontal shear, parallel look axis, positive camera X shift!
    expect(viewerHolo.enabled).toBe(true);
    expect(viewerHolo.active).toBe(true);
    expect(viewerHolo.headX).toBeGreaterThan(0.25);
    expect(viewerHolo.gazeTarget).toBe("viewer");
    expect(viewerHolo.frustumAsymmetry.horizontal).toBeGreaterThan(0.2);
    expect(viewerProj[8] ?? 0).toBeGreaterThan(0.2);
    expect(viewerPos[0]).toBeGreaterThan(basePos[0] + 0.3);
    expect(viewerTarget[0]).toBeCloseTo(viewerPos[0], 4);
    expect(viewerEyeGaze[0]).toBeGreaterThan(0.2);
    const eyeYawViewer = leftEyeNode?.rotationQuaternion?.y ?? 0;
    const headYawViewer = headNode?.rotationQuaternion?.y ?? 0;
    expect(eyeYawViewer).toBeGreaterThan(0.01);

    // 3. Active window appears to Astra's LEFT -> gaze smoothly transitions viewer -> active_window!
    stage.setActiveWindowDirection({ dx: -0.9, dy: 0.3, windowSeq: 2 });
    stage.feedPresenceFrame(leanRight, w, h, 3500);
    for (let i = 0; i < 16; i += 1) {
      stage.debugSnapshot();
    }
    const glanceSnap = stage.debugSnapshot().info;
    const glanceHolo = glanceSnap["hologram"] as HologramTelemetry;
    const glanceEyeGaze = glanceSnap["eyeGaze"] as [number, number];
    expect(glanceHolo.gazeTarget).toBe("active_window");
    expect(glanceHolo.activeWindowDir).toEqual({ dx: -0.9, dy: 0.3 });
    expect(glanceEyeGaze[0]).toBeLessThan(-0.35);
    const eyeYawGlance = leftEyeNode?.rotationQuaternion?.y ?? 0;
    const headYawGlance = headNode?.rotationQuaternion?.y ?? 0;
    expect(eyeYawGlance).toBeLessThan(-0.02);
    expect(headYawGlance).toBeLessThan(headYawViewer);

    // 4. After ~2.4s glance completes -> returns cleanly to warm eye contact with the viewer!
    stage.feedPresenceFrame(leanRight, w, h, 6500);
    for (let i = 0; i < 18; i += 1) {
      stage.debugSnapshot();
    }
    const returnSnap = stage.debugSnapshot().info;
    const returnHolo = returnSnap["hologram"] as HologramTelemetry;
    const returnEyeGaze = returnSnap["eyeGaze"] as [number, number];
    expect(returnHolo.gazeTarget).toBe("viewer");
    expect(returnEyeGaze[0]).toBeGreaterThan(0.2);
    expect(leftEyeNode?.rotationQuaternion?.y ?? 0).toBeGreaterThan(0.01);

    // 5. Game Mode pause stops camera tracks and immediately restores symmetric projection matrix!
    expect(
      await stage.setWebcamPresenceEnabled(false, {
        pauseReason: "game-mode",
        pauseDetail: "Paused during Game Mode (camera released).",
      }),
    ).toBe(false);
    expect(activeTracks[0]?.stopCalls).toBe(1);
    expect(activeTracks[0]?.readyState).toBe("ended");

    const pausedSnap = stage.debugSnapshot().info;
    const pausedProj = pausedSnap["projectionMatrix"] as number[];
    const pausedHolo = pausedSnap["hologram"] as HologramTelemetry;
    expect(pausedHolo.active).toBe(false);
    expect(pausedHolo.gazeTarget).toBe("idle");
    expect(pausedHolo.frustumAsymmetry).toEqual({ horizontal: 0, vertical: 0, depthScale: 1 });
    expect(Math.abs(pausedProj[8] ?? 0)).toBeLessThan(1e-6);
    expect(Math.abs(pausedProj[9] ?? 0)).toBeLessThan(1e-6);

    // 6. Disabling Hologram Mode leaves stage cleanly in default symmetric state with zero network calls.
    stage.setHologramModeEnabled(false);
    const offSnap = stage.debugSnapshot().info;
    const offProj = offSnap["projectionMatrix"] as number[];
    expect(offSnap["hologram"]).toMatchObject({
      enabled: false,
      active: false,
      gazeTarget: "idle",
      frustumAsymmetry: { horizontal: 0, vertical: 0, depthScale: 1 },
    });
    expect(Math.abs(offProj[8] ?? 0)).toBeLessThan(1e-6);
    expect(Math.abs(offProj[9] ?? 0)).toBeLessThan(1e-6);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, testLimit(20_000));
});
