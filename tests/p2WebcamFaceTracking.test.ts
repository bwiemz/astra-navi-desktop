import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OPT_IN_FACE_DETECTOR_ID,
  HUB_MODEL_PINS,
  OPT_IN_FACE_DETECTOR_PINS,
} from "../src/core/hubModelPins.ts";
import { isWellFormedPin } from "../src/core/pinnedDigest.ts";
import type { HeadPose, HologramTelemetry, OffAxisCameraInput, OffAxisCameraResult } from "../src/shared/hologramCamera.ts";
import { testLimit } from "./helpers/testLimit.ts";

interface OnnxTensorLike {
  readonly data: Float32Array;
  readonly dims: readonly number[];
}

interface OnnxSessionLike {
  run(
    feeds: Readonly<Record<string, OnnxTensorLike>>,
  ): Promise<Readonly<Record<string, OnnxTensorLike>>>;
  release?(): Promise<void> | void;
}

type OnnxSessionFactory = (
  weights: Uint8Array,
  architecture: "ultraface-rfb-320" | "blazeface-short-range",
) => Promise<OnnxSessionLike>;

interface FaceTrackingResultLike {
  frameId: number;
  timestampMs: number;
  mode: "onnx" | "luma-fallback";
  faceDetected: boolean;
  present: boolean;
  presenceAction: "wake" | "sleep" | "none";
  confidence: number;
  headPose: HeadPose;
  box: unknown;
  zSource: "inter-ocular" | "box-width" | "luma-spread" | "none";
}

interface WebcamWorkerPortLike {
  postMessage(message: Record<string, unknown>, transfer?: unknown[]): void;
  onmessage: ((event: { data: Record<string, unknown> }) => void) | null;
  terminate(): void;
}

interface WebcamFaceWorkerMod {
  computeSha256HexWebCrypto(bytes: Uint8Array): Promise<string>;
  createWebcamFaceWorkerHandler(
    postMessageFn: (response: Record<string, unknown>) => void,
    options?: { createOnnxSession?: OnnxSessionFactory },
  ): {
    handleMessage(message: Record<string, unknown>): Promise<void>;
  };
  decodePrimaryFaceBox(outputs: Readonly<Record<string, OnnxTensorLike>>): unknown;
  faceBoxToHeadPose(box: unknown): { pose: HeadPose; zSource: string };
  WebcamFaceDetectorEngine: new (options?: {
    createOnnxSession?: OnnxSessionFactory;
    awayTimeoutMs?: number;
    presentConfirmMs?: number;
  }) => {
    init(msg: Record<string, unknown>): Promise<{
      mode: string;
      weightsVerified: boolean;
      reason: string;
    }>;
    processFrame(msg: Record<string, unknown>): Promise<FaceTrackingResultLike>;
    stop(dispose?: boolean): Promise<{ zeroedBuffers: number; zeroedBytes: number }>;
    getZeroingAudit(): {
      zeroedOperations: number;
      zeroedBytesTotal: number;
      activeAllocatedBuffers: number;
      weightsLoaded: boolean;
    };
  };
}

interface HologramWebcamDriverLike {
  start(override?: Record<string, unknown>): Promise<boolean>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
  getStatus(): {
    enabled: boolean;
    running: boolean;
    mode: string;
    pausedReason: string | null;
    weightsVerified: boolean;
    headPose: HeadPose;
  };
  feedRgbaFrame(
    rgba: Uint8Array,
    width: number,
    height: number,
    timestampMs?: number,
  ): Promise<FaceTrackingResultLike | null>;
  computeCamera(input: Omit<OffAxisCameraInput, "head">): OffAxisCameraResult;
  setGuardState(patch: Record<string, boolean>): Promise<string | null>;
}

interface HologramWebcamMod {
  HologramWebcamDriver: new (options?: Record<string, unknown>) => HologramWebcamDriverLike;
  resolveWebcamHardStopReason(state: Record<string, boolean>): string | null;
}

async function loadFaceWorkerMod(): Promise<WebcamFaceWorkerMod> {
  const url = pathToFileURL(join(import.meta.dirname, "../src/renderer/src/webcamFaceWorker.ts")).href;
  return (await import(url)) as WebcamFaceWorkerMod;
}

async function loadHologramWebcamMod(): Promise<HologramWebcamMod> {
  const url = pathToFileURL(join(import.meta.dirname, "../src/renderer/src/hologramWebcam.ts")).href;
  return (await import(url)) as HologramWebcamMod;
}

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

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.restoreAllMocks();
});

function makeSyntheticWeights(seed = 42): Uint8Array {
  const out = new Uint8Array(256);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (i * 31 + seed) & 0xff;
  }
  return out;
}

function makeMockOnnxFactory(
  detector: () => {
    box: [number, number, number, number] | null;
    score?: number;
    leftEye?: [number, number];
    rightEye?: [number, number];
  },
): { factory: OnnxSessionFactory; releaseCalls: () => number; runCalls: () => number } {
  let releases = 0;
  let runs = 0;
  const factory: OnnxSessionFactory = async () => ({
    async run() {
      runs += 1;
      const spec = detector();
      if (!spec.box) {
        return {
          scores: { data: new Float32Array([0.99, 0.01]), dims: [1, 1, 2] },
          boxes: { data: new Float32Array([0, 0, 0, 0]), dims: [1, 1, 4] },
        };
      }
      const out: Record<string, { data: Float32Array; dims: readonly number[] }> = {
        scores: { data: new Float32Array([0.05, spec.score ?? 0.96]), dims: [1, 1, 2] },
        boxes: { data: new Float32Array(spec.box), dims: [1, 1, 4] },
      };
      if (spec.leftEye && spec.rightEye) {
        out["keypoints"] = {
          data: new Float32Array([
            spec.leftEye[0],
            spec.leftEye[1],
            spec.rightEye[0],
            spec.rightEye[1],
          ]),
          dims: [1, 1, 4],
        };
      }
      return out;
    },
    release() {
      releases += 1;
    },
  });
  return {
    factory,
    releaseCalls: () => releases,
    runCalls: () => runs,
  };
}

describe("Phase 2 Track 2 (A-6): Renderer WebWorker RAM-only ONNX webcam head tracking", () => {
  it("pins opt-in UltraFace & BlazeFace ONNX metadata in hubModelPins.ts without altering HUB_MODEL_PINS", () => {
    expect(Object.keys(HUB_MODEL_PINS)).toHaveLength(6);
    expect(OPT_IN_FACE_DETECTOR_PINS[DEFAULT_OPT_IN_FACE_DETECTOR_ID]).toBeDefined();

    for (const pin of Object.values(OPT_IN_FACE_DETECTOR_PINS)) {
      expect(pin.defaultEnabled).toBe(false);
      expect(pin.optInOnly).toBe(true);
      expect(pin.rendererWorkerOnly).toBe(true);
      expect(pin.ramOnly).toBe(true);
      expect(pin.revision).toMatch(/^[a-f0-9]{40}$/);
      expect(pin.file.size).toBeGreaterThan(0);
      expect(isWellFormedPin(pin.file)).toBe(true);
      expect(pin.file.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("refuses unconsented or SHA-256-mismatched ONNX weights, zeroes rejected buffers, and falls back to 32x24 luma", async () => {
    const { WebcamFaceDetectorEngine, computeSha256HexWebCrypto } = await loadFaceWorkerMod();
    const mockOnnx = makeMockOnnxFactory(() => ({ box: [0.3, 0.25, 0.6, 0.65] }));
    const engine = new WebcamFaceDetectorEngine({ createOnnxSession: mockOnnx.factory });
    const weights = makeSyntheticWeights(11);
    const validSha = await computeSha256HexWebCrypto(weights);

    // 1. Default-OFF consent refusal: weights rejected and overwritten with zeros.
    const unconsentedCopy = weights.slice();
    const res1 = await engine.init({
      type: "init",
      modelId: "ultraface-rfb-320",
      expectedSha256: validSha,
      consentGranted: false,
      weights: unconsentedCopy.buffer,
    });
    expect(res1.mode).toBe("luma-fallback");
    expect(res1.weightsVerified).toBe(false);
    expect(unconsentedCopy.every((b) => b === 0)).toBe(true);

    // 2. Tampered SHA-256 refusal: weights rejected, zeroed, and fallback stays clean.
    const tamperedCopy = weights.slice();
    const res2 = await engine.init({
      type: "init",
      modelId: "ultraface-rfb-320",
      expectedSha256: "f".repeat(64),
      consentGranted: true,
      weights: tamperedCopy.buffer,
    });
    expect(res2.mode).toBe("luma-fallback");
    expect(res2.weightsVerified).toBe(false);
    expect(res2.reason).toContain("SHA-256 mismatch");
    expect(tamperedCopy.every((b) => b === 0)).toBe(true);

    // 3. Missing weights -> clean 32x24 luma fallback with zero network requests.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res3 = await engine.init({
      type: "init",
      modelId: "ultraface-rfb-320",
      expectedSha256: validSha,
      consentGranted: true,
    });
    expect(res3.mode).toBe("luma-fallback");
    const lumaFrame = new Uint8Array(32 * 24).fill(140);
    const lumaRes = await engine.processFrame({
      type: "frame",
      frameId: 1,
      width: 32,
      height: 24,
      timestampMs: 1000,
      luma: lumaFrame.buffer,
    });
    expect(lumaRes.mode).toBe("luma-fallback");
    // Input luma buffer is immediately zeroed after processing!
    expect(lumaFrame.every((b) => b === 0)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("tracks face center + inter-ocular Z-depth, avoids 45s false sleep while sitting still reading, and zeroes all RAM buffers on stop/dispose", async () => {
    const { WebcamFaceDetectorEngine, computeSha256HexWebCrypto } = await loadFaceWorkerMod();
    let currentDetection: {
      box: [number, number, number, number] | null;
      leftEye?: [number, number];
      rightEye?: [number, number];
    } = {
      // Viewer leaning viewer-right (camera-left x in [0.15, 0.45]) & slightly closer (wide IOD)
      box: [0.15, 0.22, 0.45, 0.58],
      leftEye: [0.22, 0.36],
      rightEye: [0.38, 0.36], // IOD = 0.16 > baseline 0.11 -> positive Z
    };
    const mockOnnx = makeMockOnnxFactory(() => currentDetection);
    const engine = new WebcamFaceDetectorEngine({
      createOnnxSession: mockOnnx.factory,
      awayTimeoutMs: 45_000,
      presentConfirmMs: 200,
    });

    const weights = makeSyntheticWeights(77);
    const expectedSha256 = await computeSha256HexWebCrypto(weights);
    const weightsBuf = weights.slice();

    const init = await engine.init({
      type: "init",
      modelId: "blazeface-short-range",
      expectedSha256,
      consentGranted: true,
      weights: weightsBuf.buffer,
    });
    expect(init.mode).toBe("onnx");
    expect(init.weightsVerified).toBe(true);

    // Feed identical static RGBA frames (simulating user sitting completely motionless reading!)
    // for > 90 seconds (twice the 45s luma motion timeout!).
    let lastRes = null;
    const timestamps = [1000, 1250, 15_000, 35_000, 60_000, 95_000];
    for (let i = 0; i < timestamps.length; i += 1) {
      const rgba = new Uint8Array(128 * 128 * 4).fill(180);
      lastRes = await engine.processFrame({
        type: "frame",
        frameId: i + 1,
        width: 128,
        height: 128,
        timestampMs: timestamps[i] ?? 0,
        rgba: rgba.buffer,
      });
      // Every RGBA frame buffer is zeroed immediately inside processFrame!
      expect(rgba.every((b) => b === 0)).toBe(true);
      if (i >= 1) {
        expect(lastRes.present).toBe(true);
        expect(lastRes.faceDetected).toBe(true);
        expect(lastRes.presenceAction).not.toBe("sleep");
      }
    }

    expect(lastRes?.zSource).toBe("inter-ocular");
    expect(lastRes?.headPose.headX).toBeGreaterThan(0.25);
    expect(lastRes?.headPose.headZ).toBeGreaterThan(0.15);

    // User actually leaves camera view -> after 45s continuous absence, transitions cleanly to sleep.
    currentDetection = { box: null };
    const awayStillPresent = await engine.processFrame({
      type: "frame",
      frameId: 10,
      width: 128,
      height: 128,
      timestampMs: 110_000, // 15s since last face at 95s -> not asleep yet
      rgba: new Uint8Array(128 * 128 * 4).fill(50).buffer,
    });
    expect(awayStillPresent.present).toBe(true);
    expect(awayStillPresent.presenceAction).toBe("none");

    const slept = await engine.processFrame({
      type: "frame",
      frameId: 11,
      width: 128,
      height: 128,
      timestampMs: 141_000, // 46s since last face -> sleeps cleanly
      rgba: new Uint8Array(128 * 128 * 4).fill(50).buffer,
    });
    expect(slept.present).toBe(false);
    expect(slept.presenceAction).toBe("sleep");

    // Stop & dispose: zeroes internal Float32Array tensor + weightsCopy and releases ONNX session!
    const stopStats = await engine.stop(true);
    expect(stopStats.zeroedBuffers).toBeGreaterThanOrEqual(2);
    expect(stopStats.zeroedBytes).toBeGreaterThan(weights.byteLength);
    expect(weightsBuf.every((b) => b === 0)).toBe(true);
    expect(mockOnnx.releaseCalls()).toBe(1);
    const audit = engine.getZeroingAudit();
    expect(audit.activeAllocatedBuffers).toBe(0);
    expect(audit.weightsLoaded).toBe(false);
    expect(audit.zeroedOperations).toBeGreaterThan(0);
  });

  it("enforces hard-stops in HologramWebcamDriver for handsOff, gameMode, screenLocked, hidden, and ResourceGovernor pressure", async () => {
    const { computeSha256HexWebCrypto, createWebcamFaceWorkerHandler } = await loadFaceWorkerMod();
    const { HologramWebcamDriver, resolveWebcamHardStopReason } = await loadHologramWebcamMod();
    expect(
      resolveWebcamHardStopReason({
        handsOff: false,
        gameMode: false,
        screenLocked: false,
        hidden: false,
        resourcePressure: false,
      }),
    ).toBeNull();

    const weights = makeSyntheticWeights(5);
    const sha = await computeSha256HexWebCrypto(weights);
    const mockOnnx = makeMockOnnxFactory(() => ({
      box: [0.14, 0.24, 0.44, 0.62],
      leftEye: [0.21, 0.38],
      rightEye: [0.37, 0.38],
    }));

    // Run through a simulated WebWorker port (verifying zero Electron IPC, Transferable messaging).
    const portMessages: Record<string, unknown>[] = [];
    const createMockWorker = (): WebcamWorkerPortLike => {
      const port: WebcamWorkerPortLike = {
        onmessage: null,
        postMessage(msg) {
          portMessages.push(msg);
          void handler.handleMessage(msg);
        },
        terminate() {
          void handler.handleMessage({ type: "dispose" });
        },
      };
      const handler = createWebcamFaceWorkerHandler(
        (response) => {
          queueMicrotask(() => {
            port.onmessage?.({ data: response });
          });
        },
        { createOnnxSession: mockOnnx.factory },
      );
      return port;
    };

    const driver = new HologramWebcamDriver({
      createWorker: createMockWorker,
      modelId: "blazeface-short-range",
      expectedSha256: sha,
      onnxConsentGranted: true,
      onnxWeights: weights.slice().buffer,
      presentConfirmMs: 0,
    });
    cleanups.push(() => driver.dispose());

    // Default-OFF before explicit start()
    expect(driver.getStatus()).toMatchObject({ enabled: false, running: false, mode: "off" });

    expect(await driver.start()).toBe(true);
    expect(driver.getStatus()).toMatchObject({
      enabled: true,
      running: true,
      mode: "onnx",
      weightsVerified: true,
    });

    const callerRgba = new Uint8Array(64 * 48 * 4).fill(200);
    const res = await driver.feedRgbaFrame(callerRgba, 64, 48, 1000);
    expect(res?.mode).toBe("onnx");
    expect(res?.present).toBe(true);
    // Scalar-only: every leaf of what leaves the worker is a plain number/boolean/string/null,
    // never pixels (no ArrayBuffer or typed array anywhere in the frame result).
    const leaves: unknown[] = [];
    const collectLeaves = (value: unknown): void => {
      if (value !== null && typeof value === "object") {
        expect(ArrayBuffer.isView(value) || value instanceof ArrayBuffer).toBe(false);
        for (const inner of Object.values(value)) collectLeaves(inner);
      } else leaves.push(value);
    };
    collectLeaves(res);
    for (const leaf of leaves) {
      expect(leaf === null || ["number", "boolean", "string"].includes(typeof leaf)).toBe(true);
    }
    // Caller RGBA buffer is immediately zeroed upon transfer!
    expect(callerRgba.every((b) => b === 0)).toBe(true);

    // Feeds directly into computeOffAxisCamera() with real frustum asymmetry + depth scale!
    const offAxis = driver.computeCamera({
      basePosition: [0, 10, -45],
      baseTarget: [0, 10, 0],
      modelHeight: 20,
      fovRad: (20 * Math.PI) / 180,
      aspect: 280 / 430,
      near: 1,
      far: 500,
    });
    expect(offAxis.frustumAsymmetry.horizontal).toBeGreaterThan(0.15);
    expect(offAxis.frustumAsymmetry.depthScale).toBeGreaterThan(1.01);

    // Every single hard-stop reason halts immediately, resets pose to neutral, and refuses frames!
    const guardsToVerify: Array<[string, string]> = [
      ["handsOff", "hands-off"],
      ["gameMode", "game-mode"],
      ["screenLocked", "screen-locked"],
      ["hidden", "hidden"],
      ["resourcePressure", "resource-pressure"],
    ];

    for (const [flag, expectedReason] of guardsToVerify) {
      // Every hard stop (handsOff first) tears the tracker down well inside 50 ms.
      const stopStartedAt = performance.now();
      await driver.setGuardState({ [flag]: true });
      const stopBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
      expect(performance.now() - stopStartedAt).toBeLessThan(stopBudgetMs);
      expect(driver.getStatus()).toMatchObject({
        running: false,
        pausedReason: expectedReason,
        headPose: { headX: 0, headY: 0, headZ: 0 },
      });
      const blockedBuf = new Uint8Array(64 * 48 * 4).fill(99);
      expect(await driver.feedRgbaFrame(blockedBuf, 64, 48, 2000)).toBeNull();
      expect(blockedBuf.every((b) => b === 0)).toBe(true);

      // Clearing guard resumes cleanly
      await driver.setGuardState({ [flag]: false });
      expect(driver.getStatus().running).toBe(true);
      expect(driver.getStatus().pausedReason).toBeNull();
    }

    expect(portMessages.some((m) => m["type"] === "stop")).toBe(true);
  });

  it("integrates HologramWebcamDriver into real Stage (NullEngine) and restores symmetric projection on ResourceGovernor pressure", async () => {
    const { computeSha256HexWebCrypto } = await loadFaceWorkerMod();
    const { HologramWebcamDriver } = await loadHologramWebcamMod();
    const weights = makeSyntheticWeights(99);
    const sha = await computeSha256HexWebCrypto(weights);
    const mockOnnx = makeMockOnnxFactory(() => ({
      box: [0.12, 0.25, 0.44, 0.62],
      leftEye: [0.19, 0.4],
      rightEye: [0.36, 0.4],
    }));

    const stageModPath = pathToFileURL(
      join(import.meta.dirname, "../src/renderer/src/stage.ts"),
    ).href;
    const mod = (await import(stageModPath)) as {
      Stage: {
        create(canvas: unknown): Promise<{
          setHologramModeEnabled(enabled: boolean): void;
          attachHologramWebcamDriver(driver: HologramWebcamDriverLike | null): void;
          setWebcamResourcePressure(underPressure: boolean): void;
          debugSnapshot(): { info: Record<string, unknown> };
          dispose(): void;
        }>;
      };
    };

    const stage = await mod.Stage.create({
      width: 280,
      height: 430,
      toDataURL: () => "data:image/png;base64,",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    cleanups.push(() => stage.dispose());

    const driver = new HologramWebcamDriver({
      createOnnxSession: mockOnnx.factory,
      modelId: "blazeface-short-range",
      expectedSha256: sha,
      onnxConsentGranted: true,
      onnxWeights: weights.slice().buffer,
      presentConfirmMs: 0,
    });
    cleanups.push(() => driver.dispose());

    stage.setHologramModeEnabled(true);
    stage.attachHologramWebcamDriver(driver);
    expect(await driver.start()).toBe(true);

    for (let i = 0; i < 4; i += 1) {
      await driver.feedRgbaFrame(new Uint8Array(64 * 48 * 4).fill(120), 64, 48, 1000 + i * 100);
      stage.debugSnapshot();
    }
    for (let i = 0; i < 14; i += 1) {
      stage.debugSnapshot();
    }

    const activeSnap = stage.debugSnapshot().info;
    const holo = activeSnap["hologram"] as HologramTelemetry;
    expect(holo.active).toBe(true);
    expect(holo.headX).toBeGreaterThan(0.2);
    expect(holo.frustumAsymmetry.horizontal).toBeGreaterThan(0.15);

    // ResourceGovernor pressure hard-stops webcam driver and restores symmetric projection!
    stage.setWebcamResourcePressure(true);
    await new Promise((r) => setTimeout(r, 15));
    const pressuredSnap = stage.debugSnapshot().info;
    const pressuredProj = pressuredSnap["projectionMatrix"] as number[];
    expect((pressuredSnap["hologram"] as HologramTelemetry).active).toBe(false);
    expect(Math.abs(pressuredProj[8] ?? 0)).toBeLessThan(1e-6);
    expect(Math.abs(pressuredProj[9] ?? 0)).toBeLessThan(1e-6);
  }, testLimit(20_000));

  it("handles pure box-width Z-depth and NMS face selection cleanly", async () => {
    const { decodePrimaryFaceBox, faceBoxToHeadPose } = await loadFaceWorkerMod();
    const primary = decodePrimaryFaceBox({
      scores: {
        data: new Float32Array([0.1, 0.92, 0.2, 0.78, 0.95, 0.05]),
        dims: [1, 3, 2],
      },
      boxes: {
        data: new Float32Array([
          0.25, 0.2, 0.65, 0.65, // prominent close face
          0.26, 0.21, 0.64, 0.64, // overlapping duplicate (suppressed by NMS)
          0.8, 0.8, 0.9, 0.9, // below score threshold
        ]),
        dims: [1, 3, 4],
      },
    });
    expect(primary).not.toBeNull();
    if (!primary) return;
    const pose = faceBoxToHeadPose(primary);
    expect(pose.zSource).toBe("box-width");
    expect(pose.pose.headZ).toBeGreaterThan(0.3);
  });
});
