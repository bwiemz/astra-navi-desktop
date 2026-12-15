import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config, type ConfigStore } from "../src/core/config.ts";
import { buildAudioTaintContext } from "../src/core/omniAudioInput.ts";
import { voiceEnvPython } from "../src/core/paths.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  createProductionTalkerReasonerExecutor,
  TalkerReasonerOrchestrator,
} from "../src/core/talkerReasoner.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import {
  detectCachedLocalQwen3Tts,
  ExpressiveGpuTtsBackend,
} from "../src/core/voice/expressiveGpuTts.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { SelfEchoDetector } from "../src/core/voice/selfEcho.ts";
import { SentenceSplitter } from "../src/core/voice/speechText.ts";
import { StreamingVoiceCascade } from "../src/core/voice/streamingVoiceCascade.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await OnnxVoice.disposeSharedEngines();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeSine(sampleRate: number, durationSec: number, freqHz: number, amp = 0.25): Float32Array {
  const len = Math.max(1, Math.round(sampleRate * durationSec));
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function makeConfigStore(
  overrides: Partial<Config> = {},
  voiceExtras: Record<string, unknown> = {},
): ConfigStore {
  const base = ConfigSchema.parse({});
  let value: Config = {
    ...base,
    ...overrides,
    voice: {
      ...base.voice,
      ...(overrides.voice ?? {}),
      ...voiceExtras,
    } as Config["voice"],
  };
  return {
    get value() {
      return value;
    },
    update: async (patch: Partial<Config>) => {
      value = {
        ...value,
        ...patch,
        voice: {
          ...value.voice,
          ...(patch.voice ?? {}),
        },
      };
      return value;
    },
  } as unknown as ConfigStore;
}

function makeGovernor(totalVramGb: number, freeVramGb = totalVramGb * 0.5): ResourceGovernor {
  const gib = 1024 ** 3;
  const vramBudgetProfile =
    totalVramGb >= 32
      ? "32gb"
      : totalVramGb >= 24
        ? "24gb"
        : totalVramGb >= 16
          ? "16gb"
          : totalVramGb >= 12
            ? "12gb"
            : "8gb";
  return new ResourceGovernor({
    vramBudgetProfile,
    hardwareProfile: {
      gpuName: `Test RTX ${totalVramGb}GB`,
      totalVramBytes: Math.round(totalVramGb * gib),
      freeVramBytes: Math.round(freeVramGb * gib),
      systemRamBytes: 64 * gib,
      cpuThreads: 16,
      unifiedMemory: false,
      activeGameOrRender: false,
    },
  });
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

function buildEmbodiedTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.7, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.from([0, 0]),
  ]);
  return buildGlbBuffer(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: "hips", translation: [0, 0.9, 0], children: [1] },
        { name: "spine", translation: [0, 0.2, 0], children: [2, 6, 7] },
        { name: "neck", translation: [0, 0.3, 0], children: [3] },
        { name: "head", translation: [0, 0.15, 0], mesh: 0, children: [4, 5] },
        { name: "leftEye", translation: [0.03, 0.05, 0.08] },
        { name: "rightEye", translation: [-0.03, 0.05, 0.08] },
        { name: "leftUpperArm", translation: [0.18, 0.2, 0], children: [8] },
        { name: "rightUpperArm", translation: [-0.18, 0.2, 0], children: [9] },
        { name: "leftLowerArm", translation: [0.22, -0.1, 0] },
        { name: "rightLowerArm", translation: [-0.22, -0.1, 0] },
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
          meta: { name: "NeuralTelemetryVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
          humanoid: {
            humanBones: {
              hips: { node: 0 },
              spine: { node: 1 },
              neck: { node: 2 },
              head: { node: 3 },
              leftEye: { node: 4 },
              rightEye: { node: 5 },
              leftUpperArm: { node: 6 },
              rightUpperArm: { node: 7 },
              leftLowerArm: { node: 8 },
              rightLowerArm: { node: 9 },
            },
          },
          expressions: { preset: {} },
        },
      },
    },
    bin,
  );
}

describe("P1-1: Neural Animation Real GPU Telemetry + Production Inference Sources", () => {
  it("propagates real GPU VRAM into Stage (32 GB active with live DSP/prosody frames, 8 GB cleanly refused) while preserving 0 Hz idle settle", async () => {
    const win = new Window({ url: "http://127.0.0.1/index.html" });
    const target = globalThis as Record<string, unknown>;
    const keys = [
      "window",
      "document",
      "HTMLElement",
      "HTMLCanvasElement",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "devicePixelRatio",
    ] as const;
    const saved = keys.map((k) => ({
      k,
      had: Object.prototype.hasOwnProperty.call(target, k),
      v: target[k],
    }));

    const scheduledRafs = new Map<number, (t: number) => void>();
    let rafSeq = 0;
    try {
      target["window"] = win;
      target["document"] = win.document;
      target["HTMLElement"] = win.HTMLElement;
      target["HTMLCanvasElement"] = win.HTMLCanvasElement;
      target["devicePixelRatio"] = 1;
      target["requestAnimationFrame"] = (cb: (t: number) => void) => {
        rafSeq += 1;
        scheduledRafs.set(rafSeq, cb);
        return rafSeq;
      };
      target["cancelAnimationFrame"] = (id: number) => {
        scheduledRafs.delete(id);
      };

      const canvas = win.document.createElement("canvas") as unknown as {
        width: number;
        height: number;
        toDataURL: () => string;
      };
      canvas.width = 320;
      canvas.height = 420;
      canvas.toDataURL = () => "data:image/png;base64,AA==";

      const stageUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
      const { Stage } = (await import(stageUrl)) as {
        Stage: {
          create(c: unknown): Promise<{
            loadAvatarBytes(b: Uint8Array, name: string): Promise<{ ok: boolean }>;
            configureNeuralFaceGesture(opts: Record<string, unknown>): {
              face: {
                eligible: boolean;
                mode: string;
                reason: string;
                gpuVramGb: number;
                gpuName: string | null;
                inferenceSource: string;
                framesProcessed: number;
              };
              gesture: {
                eligible: boolean;
                mode: string;
                reason: string;
                gpuVramGb: number;
                gpuName: string | null;
                inferenceSource: string;
                framesProcessed: number;
              };
            };
            getNeuralAdapterStatus(): {
              face: {
                eligible: boolean;
                mode: string;
                reason: string;
                gpuVramGb: number;
                gpuName: string | null;
                inferenceSource: string;
                framesProcessed: number;
              };
              gesture: {
                eligible: boolean;
                mode: string;
                reason: string;
                gpuVramGb: number;
                gpuName: string | null;
                inferenceSource: string;
                framesProcessed: number;
              };
            };
            setVoiceLevel(level: number | null): void;
            feedNeuralAudioChunk(samples: Float32Array, sampleRate?: number): Promise<boolean>;
            getRenderLoopStatus(): { idleSettled: boolean; recommendedRenderHz: 0 | 60 };
            debugSnapshot(): { info: Record<string, unknown> };
            dispose(): void;
          }>;
        };
      };

      const stage = await Stage.create(canvas);
      try {
        expect((await stage.loadAvatarBytes(buildEmbodiedTestVrm(), "neural-vrm.vrm")).ok).toBe(true);

        // 1. 8 GB GPU VRAM -> cleanly refused with exact VRAM reason (ZERO silent 0.0 GB fallback!)
        const refused8 = stage.configureNeuralFaceGesture({
          userOptIn: true,
          totalVramGb: 8,
          freeVramGb: 4.5,
          gpuName: "Test 8GB GPU",
        });
        expect(refused8.face.eligible).toBe(false);
        expect(refused8.face.mode).toBe("heuristic-zero-vram");
        expect(refused8.face.gpuVramGb).toBe(8);
        expect(refused8.face.gpuName).toBe("Test 8GB GPU");
        expect(refused8.face.inferenceSource).toBe("heuristic-zero-vram");
        expect(refused8.face.reason).toContain("detected 8.0 GB");
        expect(refused8.gesture.eligible).toBe(false);
        expect(refused8.gesture.gpuVramGb).toBe(8);
        expect(refused8.gesture.reason).toContain("detected 8.0 GB");

        // 2. 32 GB GPU VRAM -> active with real live DSP ARKit-52 + SMPL-X prosody frame consumption!
        const active32 = stage.configureNeuralFaceGesture({
          userOptIn: true,
          totalVramGb: 32,
          freeVramGb: 24,
          gpuName: "NVIDIA RTX PRO 4500",
          engine: "gesturelsm",
        });
        expect(active32.face.eligible).toBe(true);
        expect(active32.face.mode).toBe("neural-opt-in");
        expect(active32.face.gpuVramGb).toBe(32);
        expect(active32.face.gpuName).toBe("NVIDIA RTX PRO 4500");
        expect(active32.gesture.eligible).toBe(true);
        expect(active32.gesture.gpuVramGb).toBe(32);

        // Live TTS audio chunk + voice level drives real frames into both adapters!
        const audioConsumed = await stage.feedNeuralAudioChunk(makeSine(24_000, 0.1, 280, 0.3), 24_000);
        expect(audioConsumed).toBe(true);
        stage.setVoiceLevel(0.75);
        for (let i = 0; i < 6; i += 1) stage.debugSnapshot();

        const liveStatus = stage.getNeuralAdapterStatus();
        expect(liveStatus.face.framesProcessed).toBeGreaterThan(0);
        expect(liveStatus.face.inferenceSource).toBe("audio-dsp-arkit52");
        expect(liveStatus.gesture.framesProcessed).toBeGreaterThan(0);
        expect(liveStatus.gesture.inferenceSource).toBe("prosody-smplx-stream");

        // 3. Stop speaking -> transition into turn_yield, then advance past 900 ms hold & 1.5 s settle -> 0 Hz idle!
        stage.setVoiceLevel(null);
        stage.debugSnapshot();
        const origPerfNow = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => origPerfNow() + 2_500);
        for (let i = 0; i < 180; i += 1) stage.debugSnapshot();
        const raf = [...scheduledRafs.values()].at(-1);
        scheduledRafs.clear();
        raf?.(performance.now() + 20_000);
        expect(stage.getRenderLoopStatus().idleSettled).toBe(true);
        expect(stage.getRenderLoopStatus().recommendedRenderHz).toBe(0);
      } finally {
        stage.dispose();
      }
    } finally {
      for (const entry of saved) {
        if (entry.had) target[entry.k] = entry.v;
        else Reflect.deleteProperty(target, entry.k);
      }
      await win.happyDOM.close();
    }
  });

  it("enforces strict loopback-only HTTP endpoints with redirect:error and bounded abort timeouts for optional neural inference bridges", async () => {
    const modUrl = pathToFileURL(
      join(process.cwd(), "src/renderer/src/neuralFaceGestureAdapters.ts"),
    ).href;
    const {
      Audio2Face3DAdapter,
      StreamingCoSpeechGestureAdapter,
      createLoopbackAudio2FaceProvider,
      createLoopbackCoSpeechGestureProvider,
      validateLoopbackNeuralEndpoint,
    } = (await import(modUrl)) as {
      Audio2Face3DAdapter: new (opts: Record<string, unknown>) => {
        processAudioChunk(pcm: Float32Array): Promise<{ source: string; inferenceSource?: string }>;
        getTelemetry(): { inferenceSource: string; framesProcessed: number; consecutiveFailures: number };
      };
      StreamingCoSpeechGestureAdapter: new (opts: Record<string, unknown>) => {
        requestNeuralGestureFrame(input: { speakingLevel: number }): Promise<boolean>;
        getTelemetry(): { inferenceSource: string; framesProcessed: number; consecutiveFailures: number };
      };
      createLoopbackAudio2FaceProvider: (
        url: string,
        fetchImpl?: typeof fetch,
        timeoutMs?: number,
      ) => unknown;
      createLoopbackCoSpeechGestureProvider: (
        url: string,
        engine?: string,
        fetchImpl?: typeof fetch,
        timeoutMs?: number,
      ) => unknown;
      validateLoopbackNeuralEndpoint: (url?: string) => URL | null;
    };

    expect(validateLoopbackNeuralEndpoint("https://evil.example/infer")).toBeNull();
    expect(validateLoopbackNeuralEndpoint("http://user:pass@127.0.0.1:9191/infer")).toBeNull();
    expect(validateLoopbackNeuralEndpoint("http://127.0.0.1:9191/infer")?.hostname).toBe("127.0.0.1");

    const seenInits: Array<RequestInit | undefined> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seenInits.push(init);
      return {
        ok: true,
        json: async () => ({
          timestampMs: 42,
          arkit52: { jawOpen: 0.72, mouthSmileLeft: 0.4, mouthSmileRight: 0.4 },
          engine: "gesturelsm",
          bones: { chest: { pitchDeg: 3, yawDeg: 4, rollDeg: 1 } },
          inferenceMs: 0.4,
        }),
      };
    }) as unknown as typeof fetch;
    const provider = createLoopbackAudio2FaceProvider("http://127.0.0.1:9191/infer", mockFetch);
    expect(provider).not.toBeNull();

    const adapter = new Audio2Face3DAdapter({
      eligibility: { userOptIn: true, totalVramGb: 32, freeVramGb: 20 },
      infer: provider,
      inferenceSource: "loopback-neural",
    });
    const out = await adapter.processAudioChunk(makeSine(16_000, 0.04, 240, 0.2));
    expect(out.source).toBe("audio2face-3d-v2.3.1");
    expect(out.inferenceSource).toBe("loopback-neural");
    expect(adapter.getTelemetry().inferenceSource).toBe("loopback-neural");
    expect(adapter.getTelemetry().framesProcessed).toBe(1);

    const gestureProvider = createLoopbackCoSpeechGestureProvider(
      "http://127.0.0.1:9192/gesture",
      "gesturelsm",
      mockFetch,
    );
    expect(gestureProvider).not.toBeNull();
    const gestureAdapter = new StreamingCoSpeechGestureAdapter({
      engine: "gesturelsm",
      eligibility: { userOptIn: true, totalVramGb: 32, freeVramGb: 20 },
      infer: gestureProvider,
      inferenceSource: "loopback-neural",
    });
    expect(await gestureAdapter.requestNeuralGestureFrame({ speakingLevel: 0.7 })).toBe(true);
    expect(gestureAdapter.getTelemetry().framesProcessed).toBe(1);

    // Both loopback providers MUST enforce redirect:"error" and attach an AbortSignal!
    expect(seenInits).toHaveLength(2);
    for (const init of seenInits) {
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }

    // Hung loopback servers MUST abort within timeoutMs and degrade cleanly without stalling!
    let abortCount = 0;
    const hangingFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              abortCount += 1;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    ) as unknown as typeof fetch;

    const timeoutFace = new Audio2Face3DAdapter({
      eligibility: {
        userOptIn: true,
        totalVramGb: 32,
        freeVramGb: 20,
        inferenceEndpointUrl: "http://127.0.0.1:9191/hang",
      },
      fetchImpl: hangingFetch,
      fetchTimeoutMs: 60,
    });
    const fallbackFace = await timeoutFace.processAudioChunk(makeSine(16_000, 0.04, 240, 0.2));
    expect(fallbackFace.source).toBe("heuristic-zero-vram");
    expect(timeoutFace.getTelemetry().consecutiveFailures).toBe(1);

    const timeoutGesture = new StreamingCoSpeechGestureAdapter({
      engine: "gesturelsm",
      eligibility: {
        userOptIn: true,
        totalVramGb: 32,
        freeVramGb: 20,
        inferenceEndpointUrl: "http://127.0.0.1:9192/hang",
      },
      fetchImpl: hangingFetch,
      fetchTimeoutMs: 60,
    });
    expect(await timeoutGesture.requestNeuralGestureFrame({ speakingLevel: 0.8 })).toBe(false);
    expect(timeoutGesture.getTelemetry().consecutiveFailures).toBe(1);
    expect(timeoutGesture.getTelemetry().inferenceSource).toBe("heuristic-zero-vram");
    expect(timeoutFace.getTelemetry().inferenceSource).toBe("heuristic-zero-vram");
    expect(abortCount).toBe(2);
  });

  it("resets framesProcessed on provider switch, reports honest heuristic-zero-vram on failing loopback, and routes Stage loopback calls through Main IPC bridge", async () => {
    const modUrl = pathToFileURL(
      join(process.cwd(), "src/renderer/src/neuralFaceGestureAdapters.ts"),
    ).href;
    const { Audio2Face3DAdapter, StreamingCoSpeechGestureAdapter } = (await import(modUrl)) as {
      Audio2Face3DAdapter: new (opts: Record<string, unknown>) => {
        updateEligibility(patch: Record<string, unknown>): unknown;
        processAudioChunk(pcm: Float32Array): Promise<{ source: string; inferenceSource?: string }>;
        getTelemetry(): { inferenceSource: string; framesProcessed: number; consecutiveFailures: number };
      };
      StreamingCoSpeechGestureAdapter: new (opts: Record<string, unknown>) => {
        updateEligibility(patch: Record<string, unknown>): unknown;
        feedSpeechProsody(input: { speakingLevel: number }): boolean;
        requestNeuralGestureFrame(input: { speakingLevel: number }): Promise<boolean>;
        getTelemetry(): { inferenceSource: string; framesProcessed: number; consecutiveFailures: number };
      };
    };

    const failingFetch = vi.fn(async () => {
      throw new Error("CSP blocked direct renderer loopback fetch");
    }) as unknown as typeof fetch;

    const face = new Audio2Face3DAdapter({
      eligibility: { userOptIn: true, totalVramGb: 32, freeVramGb: 24 },
      fetchImpl: failingFetch,
    });
    await face.processAudioChunk(makeSine(16_000, 0.04, 240, 0.3));
    expect(face.getTelemetry().inferenceSource).toBe("audio-dsp-arkit52");
    expect(face.getTelemetry().framesProcessed).toBe(1);

    // Switching to loopback-neural MUST reset framesProcessed so DSP frames are never misattributed!
    face.updateEligibility({ inferenceEndpointUrl: "http://127.0.0.1:9201/infer" });
    expect(face.getTelemetry().framesProcessed).toBe(0);
    await face.processAudioChunk(makeSine(16_000, 0.04, 240, 0.3));
    expect(face.getTelemetry().consecutiveFailures).toBe(1);
    expect(face.getTelemetry().framesProcessed).toBe(0);
    expect(face.getTelemetry().inferenceSource).toBe("heuristic-zero-vram");

    const gesture = new StreamingCoSpeechGestureAdapter({
      engine: "gesturelsm",
      eligibility: { userOptIn: true, totalVramGb: 32, freeVramGb: 24 },
      fetchImpl: failingFetch,
    });
    expect(gesture.feedSpeechProsody({ speakingLevel: 0.75 })).toBe(true);
    expect(gesture.getTelemetry().inferenceSource).toBe("prosody-smplx-stream");
    expect(gesture.getTelemetry().framesProcessed).toBe(1);

    gesture.updateEligibility({ inferenceEndpointUrl: "http://127.0.0.1:9202/gesture" });
    expect(gesture.getTelemetry().framesProcessed).toBe(0);
    expect(await gesture.requestNeuralGestureFrame({ speakingLevel: 0.75 })).toBe(false);
    expect(gesture.getTelemetry().consecutiveFailures).toBe(1);
    expect(gesture.getTelemetry().framesProcessed).toBe(0);
    expect(gesture.getTelemetry().inferenceSource).toBe("heuristic-zero-vram");

    // Verify Stage.setNeuralLoopbackBridge routes both face & gesture calls through Main IPC bridge!
    const win = new Window({ url: "http://127.0.0.1/index.html" });
    const target = globalThis as Record<string, unknown>;
    const keys = [
      "window",
      "document",
      "HTMLElement",
      "HTMLCanvasElement",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "devicePixelRatio",
    ] as const;
    const saved = keys.map((k) => ({
      k,
      had: Object.prototype.hasOwnProperty.call(target, k),
      v: target[k],
    }));
    try {
      target["window"] = win;
      target["document"] = win.document;
      target["HTMLElement"] = win.HTMLElement;
      target["HTMLCanvasElement"] = win.HTMLCanvasElement;
      target["devicePixelRatio"] = 1;
      target["requestAnimationFrame"] = () => 1;
      target["cancelAnimationFrame"] = () => undefined;

      const canvas = win.document.createElement("canvas") as unknown as {
        width: number;
        height: number;
        toDataURL: () => string;
      };
      canvas.width = 320;
      canvas.height = 420;
      canvas.toDataURL = () => "data:image/png;base64,AA==";

      const stageUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
      const { Stage } = (await import(stageUrl)) as {
        Stage: {
          create(c: unknown): Promise<{
            setNeuralLoopbackBridge(
              bridge: (
                kind: "audio2face" | "gesturelsm",
                bodyJson: string,
              ) => Promise<{ ok: boolean; status: number; bodyJson: string }>,
            ): void;
            configureNeuralFaceGesture(opts: Record<string, unknown>): unknown;
            feedNeuralAudioChunk(samples: Float32Array, sampleRate?: number): Promise<boolean>;
            feedNeuralSpeechProsody(input?: Record<string, unknown>): Promise<boolean>;
            getNeuralAnimationTelemetry(): {
              faceProvider: string;
              faceFramesProcessed: number;
              gestureProvider: string;
              gestureFramesProcessed: number;
            };
            dispose(): void;
          }>;
        };
      };

      const stage = await Stage.create(canvas);
      const bridgeKinds: string[] = [];
      try {
        stage.setNeuralLoopbackBridge(async (kind) => {
          bridgeKinds.push(kind);
          if (kind === "audio2face") {
            return {
              ok: true,
              status: 200,
              bodyJson: JSON.stringify({
                timestampMs: Date.now(),
                arkit52: { jawOpen: 0.7 },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            bodyJson: JSON.stringify({
              timestampMs: Date.now(),
              engine: "gesturelsm",
              bones: { chest: { pitchDeg: 2, yawDeg: 3, rollDeg: 0 } },
            }),
          };
        });
        stage.configureNeuralFaceGesture({
          userOptIn: true,
          totalVramGb: 32,
          freeVramGb: 24,
          gpuName: "NVIDIA RTX PRO 4500",
          audio2FaceEndpointUrl: "http://127.0.0.1:9201/infer",
          gestureEndpointUrl: "http://127.0.0.1:9202/gesture",
        });
        expect(await stage.feedNeuralAudioChunk(makeSine(16_000, 0.04, 240, 0.3), 16_000)).toBe(true);
        expect(await stage.feedNeuralSpeechProsody({ speakingLevel: 0.8 })).toBe(true);
        const tel = stage.getNeuralAnimationTelemetry();
        expect(tel.faceProvider).toBe("loopback-neural");
        expect(tel.faceFramesProcessed).toBe(1);
        expect(tel.gestureProvider).toBe("loopback-neural");
        expect(tel.gestureFramesProcessed).toBe(1);
        expect(bridgeKinds).toEqual(["audio2face", "gesturelsm"]);
      } finally {
        stage.dispose();
      }
    } finally {
      for (const entry of saved) {
        if (entry.had) target[entry.k] = entry.v;
        else Reflect.deleteProperty(target, entry.k);
      }
      await win.happyDOM.close();
    }
  });
});

describe("P1-2: Production Talker–Reasoner Real Tool Executor (Zero Stubs)", () => {
  it("never reports executed:true on missing or failing System-2 executor", async () => {
    const missingExec = new TalkerReasonerOrchestrator({
      eligibility: { userOptIn: true, totalVramGb: 32 },
    });
    missingExec.beginTurn({ turnId: "t-missing" });
    const tok1 = missingExec.issueDelegationToken({
      turnId: "t-missing",
      sessionId: "s-1",
      toolName: "calculate",
      input: { expression: "6 * 14" },
    });
    const res1 = await missingExec.executeDelegatedTool({
      turnId: "t-missing",
      sessionId: "s-1",
      token: tok1,
      toolName: "calculate",
      input: { expression: "6 * 14" },
    });
    expect(res1.executed).toBe(false);
    expect(res1.outcome).toBe("failed");
    expect(res1.blockedBy).toBe("executor-error");
    expect(res1.verifiedPrefillChunk).toBeUndefined();

    const failingExec = new TalkerReasonerOrchestrator({
      eligibility: { userOptIn: true, totalVramGb: 32 },
      executor: async () => ({
        ok: false,
        result: "Division by zero.",
        explicitKind: "failed",
      }),
    });
    failingExec.beginTurn({ turnId: "t-fail" });
    const tok2 = failingExec.issueDelegationToken({
      turnId: "t-fail",
      sessionId: "s-1",
      toolName: "calculate",
      input: { expression: "1 / 0" },
    });
    const res2 = await failingExec.executeDelegatedTool({
      turnId: "t-fail",
      sessionId: "s-1",
      token: tok2,
      toolName: "calculate",
      input: { expression: "1 / 0" },
    });
    expect(res2.executed).toBe(false);
    expect(res2.outcome).toBe("failed");
    expect(res2.blockedBy).toBe("executor-error");
    expect(res2.outcomeRecord?.kind).toBe("failed");
    expect(failingExec.getStatus().executedCount).toBe(0);
  });

  it("executes real calculate (6 * 14 -> 84), get_time, and workspace read_file via voiceControl & AstraDaemon while blocking tainted/locked/Hands-Off calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p1-talker-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "notes.txt"), "Launch checklist ready.\n", "utf8");

    // 1. Desktop voiceControl production Talker-Reasoner executor (NO custom executor injected!)
    const vc = createVoiceController({
      config: makeConfigStore({}, { talkerReasoner: true }),
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      resourceGovernor: () => makeGovernor(32, 20),
      getWorkspaceDir: () => workspace,
      talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
    });
    cleanups.push(() => vc.dispose());
    await vc.createVoice();

    const desktopCalc = await vc.delegateTalkerReasonerTool({
      toolName: "calculate",
      input: { expression: "6 * 14" },
    });
    expect(desktopCalc.executed).toBe(true);
    expect(desktopCalc.outcome).toBe("ok");
    expect(desktopCalc.result).toBe(84);
    expect(desktopCalc.outcomeRecord?.kind).toBe("verified_complete");
    expect(desktopCalc.outcomeRecord?.receipt).toMatch(/^sha256:/);

    const desktopRead = await vc.delegateTalkerReasonerTool({
      toolName: "read_file",
      input: { path: "notes.txt" },
    });
    expect(desktopRead.executed).toBe(true);
    expect(desktopRead.outcome).toBe("ok");
    expect(desktopRead.result).toBe("Launch checklist ready.\n");

    const desktopTraversal = await vc.delegateTalkerReasonerTool({
      toolName: "read_file",
      input: { path: "../../etc/passwd" },
    });
    expect(desktopTraversal.executed).toBe(false);
    expect(desktopTraversal.outcome).toBe("failed");

    const desktopTainted = await vc.delegateTalkerReasonerTool({
      toolName: "run_command",
      input: { command: "rm -rf /" },
      audioTaint: buildAudioTaintContext("omni-audio-input"),
    });
    expect(desktopTainted.executed).toBe(false);
    expect(desktopTainted.outcome).toBe("blocked");
    expect(desktopTainted.blockedBy).toBe("audio-taint");

    // 2. Live AstraDaemon RPC `voice.talkerReasoner.delegate`
    const daemonData = join(dir, "daemon-data");
    const daemon = new AstraDaemon({
      dataDirOverride: daemonData,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "p1-talker-passphrase",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await daemon.getConfigStore().update({
      hardware: { ...daemon.getConfigStore().value.hardware, vramBudgetProfile: "32gb" },
    });

    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`Missing RPC handler: ${method}`);
      return handler(params, { emitEvent: () => undefined });
    };

    const daemonCalc = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      totalVramGb: 32,
      toolName: "calculate",
      input: { expression: "6 * 14" },
      sessionId: "p1-daemon-sess",
    })) as {
      executed: boolean;
      outcome: string;
      result?: unknown;
      outcomeRecord?: { kind: string; receipt?: string };
    };
    expect(daemonCalc.executed).toBe(true);
    expect(daemonCalc.outcome).toBe("ok");
    expect(daemonCalc.result).toBe(84);
    expect(daemonCalc.outcomeRecord?.kind).toBe("verified_complete");
    expect(daemonCalc.outcomeRecord?.receipt).toMatch(/^sha256:/);

    // Omitting totalVramGb defaults cleanly to daemon VRAM cap (32gb) rather than hardcoded 0 GB!
    const daemonStatusOmitted = (await rpc("voice.talkerReasoner.status", {
      userOptIn: true,
    })) as { eligibility: { allowed: boolean; code: string } };
    expect(daemonStatusOmitted.eligibility.allowed).toBe(true);
    expect(daemonStatusOmitted.eligibility.code).toBe("approved-local-text-split");

    const daemonCalcOmittedVram = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      toolName: "calculate",
      input: { expression: "6 * 14" },
      sessionId: "p1-daemon-omitted-vram",
    })) as { executed: boolean; outcome: string; result?: unknown };
    expect(daemonCalcOmittedVram.executed).toBe(true);
    expect(daemonCalcOmittedVram.outcome).toBe("ok");
    expect(daemonCalcOmittedVram.result).toBe(84);

    // Lowering daemon VRAM budget to 16gb refuses both omitted VRAM AND caller-spoofed 64 GB!
    await daemon.getConfigStore().update({
      hardware: { ...daemon.getConfigStore().value.hardware, vramBudgetProfile: "16gb" },
    });
    const daemonRefused16Omitted = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      toolName: "calculate",
      input: { expression: "6 * 14" },
    })) as { executed: boolean; outcome: string; blockedBy?: string; reason?: string };
    expect(daemonRefused16Omitted.executed).toBe(false);
    expect(daemonRefused16Omitted.outcome).toBe("blocked");
    expect(daemonRefused16Omitted.blockedBy).toBe("ineligible");
    expect(daemonRefused16Omitted.reason).toContain("16.0 GB");

    const daemonRefused16Spoofed = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      totalVramGb: 64,
      toolName: "calculate",
      input: { expression: "6 * 14" },
    })) as { executed: boolean; outcome: string; blockedBy?: string };
    expect(daemonRefused16Spoofed.executed).toBe(false);
    expect(daemonRefused16Spoofed.outcome).toBe("blocked");
    expect(daemonRefused16Spoofed.blockedBy).toBe("ineligible");

    await daemon.getConfigStore().update({
      hardware: { ...daemon.getConfigStore().value.hardware, vramBudgetProfile: "32gb" },
    });

    const daemonTainted = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      totalVramGb: 32,
      toolName: "run_command",
      input: { command: "echo hi" },
      audioTaint: true,
      sessionId: "p1-daemon-sess",
    })) as { executed: boolean; outcome: string; blockedBy: string };
    expect(daemonTainted.executed).toBe(false);
    expect(daemonTainted.outcome).toBe("blocked");
    expect(daemonTainted.blockedBy).toBe("audio-taint");

    daemon.setP6Locked(true);
    const daemonLocked = (await rpc("voice.talkerReasoner.delegate", {
      userOptIn: true,
      totalVramGb: 32,
      toolName: "calculate",
      input: { expression: "2 + 2" },
    })) as { executed: boolean; outcome: string };
    expect(daemonLocked.executed).toBe(false);
    expect(daemonLocked.outcome).toBe("blocked");
    daemon.setP6Locked(false);

    // Sanity check direct factory execution for get_time
    const directExec = createProductionTalkerReasonerExecutor({
      now: () => new Date("2026-12-14T15:30:00Z"),
    });
    const timeRes = await directExec({
      toolName: "get_time",
      input: {},
      turnId: "t-clock",
      sessionId: "s-clock",
      audioTaint: null,
      signal: new AbortController().signal,
    });
    expect(timeRes.ok).toBe(true);
    expect(timeRes.receipt).toMatch(/^sha256:/);
  });
});

describe("P1-3: Interruption Handling Regressions & SelfEchoDetector Non-Interruption", () => {
  it("prevents Astra's own acoustic echo from self-interrupting while real user barge-in immediately aborts in-flight LLM stream & resets turn state", async () => {
    const selfEcho = new SelfEchoDetector();
    const ttsRef = makeSine(16_000, 0.08, 310, 0.3);
    // Attenuated & delayed speaker echo of Astra's own voice (lag = 8 samples, gain = 0.55)
    const pureEcho = new Float32Array(ttsRef.length);
    for (let i = 8; i < ttsRef.length; i += 1) {
      pureEcho[i] = (ttsRef[i - 8] ?? 0) * 0.55;
    }

    const echoEval = selfEcho.evaluateAcousticEcho(pureEcho, ttsRef);
    expect(echoEval.isSelfEcho).toBe(true);
    expect(echoEval.reason).toBe("correlated-self-echo");

    // Genuine user double-talk (uncorrelated strong human voice added on top of echo)
    const userDoubleTalk = new Float32Array(ttsRef.length);
    for (let i = 0; i < ttsRef.length; i += 1) {
      const userVoice = Math.sin((2 * Math.PI * 195 * i) / 16_000) * 0.35 +
        Math.cos((2 * Math.PI * 640 * i) / 16_000) * 0.22;
      userDoubleTalk[i] = (pureEcho[i] ?? 0) + userVoice;
    }
    const doubleTalkEval = selfEcho.evaluateAcousticEcho(userDoubleTalk, ttsRef);
    expect(doubleTalkEval.isSelfEcho).toBe(false);

    // End-to-end StreamingVoiceCascade: pure echo does NOT self-interrupt; real user barge-in ABORTS in-flight async stream!
    let bargeIns = 0;
    const emittedChunks: string[] = [];
    const cascade = new StreamingVoiceCascade({
      inputSampleRate: 16_000,
      moonshine: {
        tier: "tiny",
        hopMs: 64,
        decodeWindow: async () => "wait switch to python",
      },
      ttsBackend: {
        label: "mock-barge-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async (text) => {
          emittedChunks.push(text);
          return { samples: ttsRef.slice(), sampleRate: 16_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      },
      onBargeIn: () => {
        bargeIns += 1;
      },
    });
    cleanups.push(() => cascade.dispose());

    // Async generator that stalls after chunk 1 until aborted by barge-in!
    const signalHolder: { signal: AbortSignal | null } = { signal: null };
    async function* stalledReply(): AsyncGenerator<string> {
      yield "First sentence playing now. ";
      await new Promise<void>(() => {
        // Intentionally never resolves — only AbortController cancellation exits this stream!
      });
      yield "Stale second sentence that must never play.";
    }

    const replyPromise = cascade.streamReplyToSpeech(stalledReply(), {
      onAbortController: (ctrl) => {
        signalHolder.signal = ctrl.signal;
      },
    });
    await vi.waitFor(() => expect(emittedChunks).toHaveLength(1));

    // 1. Pure acoustic echo during active playback MUST NOT self-interrupt!
    cascade.pushPlaybackReference(ttsRef);
    const echoStep = await cascade.processMicFrame(pureEcho, { refFrame16k: ttsRef });
    expect(echoStep.selfEchoSuppressed).toBe(true);
    expect(echoStep.bargeInTriggered).toBe(false);
    expect(bargeIns).toBe(0);
    expect(signalHolder.signal?.aborted).toBe(false);

    // 2. Genuine user double-talk immediately interrupts, aborts AbortController, & exits stalled stream!
    const bargeStep = await cascade.processMicFrame(userDoubleTalk, {
      refFrame16k: ttsRef,
      vadProbability: 0.95,
    });
    expect(bargeStep.bargeInTriggered).toBe(true);
    expect(bargeIns).toBe(1);
    expect(signalHolder.signal?.aborted).toBe(true);

    const replyResult = await replyPromise;
    expect(replyResult.abortedByBargeIn).toBe(true);
    expect(emittedChunks).toEqual(["First sentence playing now."]);
  });

  it("cancels queued TTS, aborts Brain, drops leaked self-echo transcript, and handles barge-in during long needsName replies in voiceControl", async () => {
    const events: VoiceEvent[] = [];
    const brainInputs: string[] = [];
    let brainInterrupts = 0;
    let synthCount = 0;

    const controller = createVoiceController({
      config: makeConfigStore({
        voice: {
          ...ConfigSchema.parse({}).voice,
          speak: "always",
          needsName: true,
          alwaysListening: false,
        },
      }),
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainInputs.push(text);
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => events.push(ev as VoiceEvent),
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      getCursorPosition: async () => null,
      spatialBinder: { capture: async () => null } as unknown as NonNullable<
        Parameters<typeof createVoiceController>[0]["spatialBinder"]
      >,
      createBackendOverride: () => ({
        label: "mock-slow-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => {
          synthCount += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { samples: makeSine(16_000, 0.25, 290, 0.25), sampleRate: 16_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => controller.dispose());
    await controller.createVoice();

    const listener = controller.listener() as unknown as {
      warm: () => Promise<void>;
      options: {
        onSpeechStart: () => void;
        onUtterance: (text: string) => void;
      };
    };
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // Start a long multi-sentence spoken reply to the user (even with needsName: true!)
    controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
    const replySig = controller.activeReplySignal();
    expect(replySig?.aborted).toBe(false);
    controller.onBrainEvent({
      type: "text",
      delta: "Here is the complete deployment summary across all twelve cluster nodes. Second queued sentence should never speak after barge-in.",
    });
    await vi.waitFor(() => expect(synthCount).toBeGreaterThanOrEqual(1));
    controller.setSpeakerPlaying(true);

    // 1. Leaked lexical self-echo matching Astra's just-spoken sentence is suppressed (ZERO brain turns!)
    listener.options.onUtterance("Here is the complete deployment summary across all twelve cluster nodes");
    await new Promise((r) => setTimeout(r, 20));
    expect(brainInputs).toHaveLength(0);

    // 2. Real user barge-in interrupts active TTS, aborts activeReplySignal, calls interruptBrain, & flushes sentence 2!
    events.length = 0;
    listener.options.onSpeechStart();
    expect(brainInterrupts).toBe(1);
    expect(replySig?.aborted).toBe(true);
    expect(events.some((e) => e.type === "stop")).toBe(true);

    // 3. Interrupting user utterance right after barge-in reaches Brain cleanly (NOT dropped by wake gate!)
    listener.options.onUtterance("Check the failing unit test instead");
    await vi.waitFor(() => expect(brainInputs).toHaveLength(1));
    expect(brainInputs[0]).toContain("Check the failing unit test instead");
  });

  it("resamples 24 kHz TTS refs once (zero double-push) and keeps activeAec3RefRing in lockstep during self-echo suppression", async () => {
    // 1. StreamingVoiceCascade.streamReplyToSpeech with 24 kHz TTS resamples playback ref cleanly to 16 kHz
    const tts24k = makeSine(24_000, 0.1, 310, 0.3); // 2,400 samples @ 24 kHz -> 1,600 samples @ 16 kHz
    const expected16k = makeSine(16_000, 0.1, 310, 0.3);
    const echo16k = new Float32Array(expected16k.length);
    for (let i = 6; i < expected16k.length; i += 1) {
      echo16k[i] = (expected16k[i - 6] ?? 0) * 0.5;
    }

    const cascade24k = new StreamingVoiceCascade({
      inputSampleRate: 16_000,
      moonshine: { tier: "tiny", hopMs: 64, decodeWindow: async () => "" },
      ttsBackend: {
        label: "mock-24k-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: tts24k.slice(), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      },
    });
    cleanups.push(() => cascade24k.dispose());

    let emitted = false;
    async function* singleChunkHold(): AsyncGenerator<string> {
      yield "Resampled twenty four kilohertz test sentence. ";
      await new Promise<void>(() => undefined);
    }
    const streamPromise = cascade24k.streamReplyToSpeech(singleChunkHold(), {
      onChunk: () => {
        emitted = true;
      },
    });
    await vi.waitFor(() => expect(emitted).toBe(true));

    // Process pure 16 kHz echo WITHOUT explicit refFrame16k -> consumes resampled internal queue!
    const step24k = await cascade24k.processMicFrame(echo16k);
    expect(step24k.selfEchoSuppressed).toBe(true);
    expect(step24k.bargeInTriggered).toBe(false);
    cascade24k.cancelActiveReply();
    await streamPromise;

    // 2. voiceControl with streamingCascade:true pushes into shared selfEcho ONCE (no 2x double-push!)
    //    AND drains activeAec3RefRing in lockstep when feedAudio suppresses pure echo!
    let brainInterrupts = 0;
    const chunkA24k = makeSine(24_000, 0.1, 310, 0.3);
    const chunkB24k = makeSine(24_000, 0.1, 520, 0.3);
    let synthIdx = 0;

    const vc = createVoiceController({
      config: makeConfigStore(
        {
          voice: {
            ...ConfigSchema.parse({}).voice,
            speak: "always",
            needsName: false,
            alwaysListening: false,
            streamingCascade: true,
          },
        },
        { streamingCascade: true },
      ),
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: () => undefined,
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      getCursorPosition: async () => null,
      spatialBinder: { capture: async () => null } as unknown as NonNullable<
        Parameters<typeof createVoiceController>[0]["spatialBinder"]
      >,
      createBackendOverride: () => ({
        label: "mock-24k-seq-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => {
          synthIdx += 1;
          return {
            samples: (synthIdx === 1 ? chunkA24k : chunkB24k).slice(),
            sampleRate: 24_000,
          };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => vc.dispose());
    await vc.createVoice();

    const listener = vc.listener() as unknown as { warm: () => Promise<void> };
    listener.warm = async () => undefined;
    vc.setListening(true);
    await vi.waitFor(() => expect(vc.listening()).toBe(true));

    // Emit chunk A (2400 @ 24kHz -> 1600 @ 16kHz) and assert single-push (EXACTLY 1600, NOT 3200!)
    vc.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
    vc.onBrainEvent({ type: "text", delta: "First twenty four kilohertz chunk. " });
    await vi.waitFor(() => expect(synthIdx).toBe(1));
    expect(vc.selfEchoDetector().getStats().bufferedRefSamples).toBe(1600);

    // Emit chunk B -> bufferedRefSamples becomes 3200 (2 chunks x 1600), NEVER 6400!
    vc.onBrainEvent({ type: "text", delta: "Second twenty four kilohertz chunk. " });
    await vi.waitFor(() => expect(synthIdx).toBe(2));
    expect(vc.selfEchoDetector().getStats().bufferedRefSamples).toBe(3200);

    // Feed pure echo of chunk A then chunk B via feedAudio while speakerPlaying=true:
    // both suppress cleanly, ZERO barge-in, AND AEC3 advances in lockstep (framesProcessed > 0)!
    vc.setSpeakerPlaying(true);
    const chunkA16kEcho = makeSine(16_000, 0.1, 310, 0.16);
    const chunkB16kEcho = makeSine(16_000, 0.1, 520, 0.16);

    vc.feedAudio({ samples: chunkA16kEcho, sampleRate: 16_000 });
    expect(vc.selfEchoDetector().getStats().suppressedAcousticCount).toBe(1);
    const aecFramesAfterA = vc.aec3()?.getTelemetry().framesProcessed ?? 0;
    expect(aecFramesAfterA).toBeGreaterThan(0);

    vc.feedAudio({ samples: chunkB16kEcho, sampleRate: 16_000 });
    expect(vc.selfEchoDetector().getStats().suppressedAcousticCount).toBe(2);
    expect(vc.aec3()?.getTelemetry().framesProcessed ?? 0).toBeGreaterThan(aecFramesAfterA);
    expect(vc.selfEchoDetector().getStats().bufferedRefSamples).toBe(0);
    expect(brainInterrupts).toBe(0);
  });
});

describe("P2-2: Conversational Voice Latency Optimization & Cached Local GPU Qwen3-TTS", () => {
  it("flushes Clause 0 aggressively on unpunctuated long first sentences and reuses primed OnnxVoice shared sessions", async () => {
    const splitter = new SentenceSplitter({ firstClauseFlush: true });
    // 11 words with ZERO commas or conjunctions -> flushes Clause 0 at word 9 immediately!
    const early = splitter.push(
      "The build pipeline verified fourteen modules across every Linux target ",
    );
    expect(early).toEqual(["The build pipeline verified fourteen modules across every Linux"]);
    // Remainder waits cleanly for full sentence completion
    expect(splitter.push("without any warnings")).toEqual([]);
    expect(splitter.flush()).toEqual(["target without any warnings"]);

    // Persistent shared-session reuse + single-shot inference primer
    let loadCalls = 0;
    let generateCalls = 0;
    const customLoader = async () => {
      loadCalls += 1;
      return {
        generate: async () => {
          generateCalls += 1;
          return { audio: makeSine(24_000, 0.05, 260, 0.2), sampling_rate: 24_000 };
        },
      };
    };

    const cacheDir = await mkdtemp(join(tmpdir(), "astra-kokoro-warm-"));
    cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));

    const v1 = new OnnxVoice({
      cacheDir,
      voice: "af_heart",
      speed: 1,
      shareSession: true,
      loadEngine: customLoader,
    });
    expect(v1.isWarm()).toBe(false);
    await v1.warm({ primeInference: true });
    expect(v1.isWarm()).toBe(true);
    expect(loadCalls).toBe(1);
    expect(generateCalls).toBe(1);

    // Second instance reuses the EXACT shared warm ONNX engine without re-loading or re-priming!
    const v2 = new OnnxVoice({
      cacheDir,
      voice: "af_bella",
      speed: 1,
      shareSession: true,
      loadEngine: customLoader,
    });
    expect(v2.isWarm()).toBe(true);
    await v2.warm({ primeInference: true });
    expect(loadCalls).toBe(1);
    expect(generateCalls).toBe(1);
  });

  it("detects cached local Qwen3-TTS-12Hz-0.6B-Base layouts, activates in ExpressiveGpuTtsBackend & StreamingVoiceCascade, and auto-yields to 0-VRAM Kokoro-82M on Game Mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-qwen3-cache-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    // 1. Direct layout: <modelsRoot>/Qwen3-TTS-12Hz-0.6B-Base
    const directRoot = join(root, "direct");
    const directModel = join(directRoot, "Qwen3-TTS-12Hz-0.6B-Base");
    await mkdir(directModel, { recursive: true });
    await writeFile(join(directModel, "config.json"), "{}", "utf8");
    const detectedDirect = detectCachedLocalQwen3Tts(directRoot);
    expect(detectedDirect).toEqual({
      found: true,
      modelDir: directModel,
      layout: "direct",
    });

    // 2. HF hub cache layout: <modelsRoot>/voice-hf/hub/models--Qwen--Qwen3-TTS-12Hz-0.6B-Base/snapshots/<rev>
    const hfRoot = join(root, "hf");
    const hfSnap = join(
      hfRoot,
      "voice-hf",
      "hub",
      "models--Qwen--Qwen3-TTS-12Hz-0.6B-Base",
      "snapshots",
      "abc123",
    );
    await mkdir(hfSnap, { recursive: true });
    await writeFile(join(hfSnap, "config.json"), "{}", "utf8");
    const detectedHf = detectCachedLocalQwen3Tts(hfRoot);
    expect(detectedHf).toEqual({
      found: true,
      modelDir: hfSnap,
      layout: "hf-cache",
    });

    // 3. ExpressiveGpuTtsBackend selects cached local Qwen3-TTS on 32 GB GPU & yields cleanly to 0-VRAM Kokoro-82M on Game Mode!
    const gpuCalls: string[] = [];
    const kokoroCalls: string[] = [];
    let gpuYieldCount = 0;

    const localGpuMock: VoiceBackend = {
      label: "local Qwen3-TTS-12Hz-0.6B-Base",
      isGpuBacked: true,
      supports: () => true,
      warm: async () => undefined,
      synthesize: async (text) => {
        gpuCalls.push(text);
        return { samples: makeSine(24_000, 0.1, 300, 0.25), sampleRate: 24_000 };
      },
      yieldForGame: async () => {
        gpuYieldCount += 1;
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };
    const kokoroMock: VoiceBackend = {
      label: "Kokoro-82M CPU fallback",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async (text) => {
        kokoroCalls.push(text);
        return { samples: makeSine(24_000, 0.1, 240, 0.2), sampleRate: 24_000 };
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };

    const expressive = new ExpressiveGpuTtsBackend({
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "qwen3-tts",
        endpointUrl: "local-cached",
        model: "Qwen3-TTS-12Hz-0.6B-Base",
        minVramGb: 16,
        minFreeVramGb: 2.0,
      },
      fallbackBackend: kokoroMock,
      localGpuBackend: localGpuMock,
      resourceGovernor: makeGovernor(32, 22),
    });

    await expressive.synthesize("Running local Qwen3 TTS on GPU.", "en");
    expect(gpuCalls).toEqual(["Running local Qwen3 TTS on GPU."]);
    expect(kokoroCalls).toEqual([]);
    expect(expressive.status().activeBackend).toBe("expressive-gpu");
    expect(expressive.activeStreamingProfile()).toBe("qwen3-tts-0.6b");

    // Engage Game Mode -> GPU backend yields immediately and falls back to 0-VRAM Kokoro-82M!
    await expressive.yieldForGame();
    expect(gpuYieldCount).toBe(1);
    await expressive.synthesize("Yielded cleanly to CPU Kokoro during gameplay.", "en");
    expect(kokoroCalls).toEqual(["Yielded cleanly to CPU Kokoro during gameplay."]);
    expect(expressive.status().activeBackend).toBe("onnx-fallback");
    expect(expressive.status().lastFallbackReason).toBe("game-mode");
    expect(expressive.activeStreamingProfile()).toBe("kokoro-82m");

    // StreamingVoiceCascade also switches automatically between GPU Qwen3-TTS and 0-VRAM Kokoro-82M
    const cascade = new StreamingVoiceCascade({
      moonshine: { tier: "tiny", decodeWindow: async () => "" },
      ttsBackend: kokoroMock,
      gpuTtsBackend: localGpuMock,
      ttsTierOptions: {
        requestedProfile: "qwen3-tts-0.6b",
        userOptIn: true,
        totalVramGb: 32,
        freeVramGb: 20,
      },
    });
    cleanups.push(() => cascade.dispose());

    const gpuRes = await cascade.streamReplyToSpeech(["Streaming with GPU Qwen3."]);
    expect(gpuRes.ttsTier.selected.id).toBe("qwen3-tts-0.6b");
    expect(gpuCalls.at(-1)).toBe("Streaming with GPU Qwen3.");

    const gameRes = await cascade.streamReplyToSpeech(["Back on zero VRAM Kokoro."], {
      tierOverride: { gameModeActive: true },
    });
    expect(gameRes.ttsTier.selected.id).toBe("kokoro-82m");
    expect(kokoroCalls.at(-1)).toBe("Back on zero VRAM Kokoro.");
  });
});

describe("P1-4b: Real Local Opt-In PyTorch Neural Avatar Inference Worker", () => {
  it(
    "parses & surfaces modelBackend/inferenceMs/paramCount/tensorShape metadata and runs live loopback PyTorch forward passes against scripts/local-neural-avatar-worker.py",
    async () => {
      const modUrl = pathToFileURL(
        join(process.cwd(), "src/renderer/src/neuralFaceGestureAdapters.ts"),
      ).href;
      const { Audio2Face3DAdapter, StreamingCoSpeechGestureAdapter } = (await import(modUrl)) as {
        Audio2Face3DAdapter: new (opts: Record<string, unknown>) => {
          processAudioChunk(
            pcm: Float32Array,
            emotionHint?: Record<string, number>,
          ): Promise<{
            source: string;
            inferenceSource?: string;
            modelBackend?: string | null;
            inferenceMs?: number | null;
            vrm1: Record<string, number>;
            pmx: Record<string, number>;
            arkit52: Record<string, number>;
          }>;
          getTelemetry(): {
            inferenceSource: string;
            modelBackend: string | null;
            modelProvider: string | null;
            modelParamCount: number | null;
            lastTensorShape: number[] | null;
            framesProcessed: number;
            lastInferenceMs: number | null;
          };
          reset(): void;
        };
        StreamingCoSpeechGestureAdapter: new (opts: Record<string, unknown>) => {
          requestNeuralGestureFrame(input: Record<string, unknown>): Promise<boolean>;
          step(dtSec: number, opts?: Record<string, unknown>): {
            source: string;
            inferenceSource?: string;
            modelBackend?: string | null;
            inferenceMs?: number | null;
            boneRotations: Record<string, [number, number, number, number]>;
          };
          getTelemetry(): {
            inferenceSource: string;
            modelBackend: string | null;
            modelProvider: string | null;
            modelParamCount: number | null;
            lastTensorShape: number[] | null;
            framesProcessed: number;
            lastInferenceMs: number | null;
          };
          clearStream(): void;
        };
      };

      const workerScript = join(process.cwd(), "scripts", "local-neural-avatar-worker.py");
      expect(existsSync(workerScript)).toBe(true);

      // 1. Contract check via mocked loopback fetch (always runs even in torch-less CI environments)
      const mockMetaFetch = vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("/audio2face")) {
          return {
            ok: true,
            json: async () => ({
              timestampMs: Date.now(),
              provider: "audio2face-3d-local-nn",
              modelBackend: "pytorch-cuda",
              paramCount: 141234,
              tensorShape: [1, 52],
              inferenceMs: 0.42,
              arkit52: { jawOpen: 0.68, mouthSmileLeft: 0.42, mouthSmileRight: 0.42 },
              emotion: { joy: 0.5 },
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            timestampMs: Date.now(),
            engine: "gesturelsm",
            provider: "gesturelsm-local-nn",
            modelBackend: "pytorch-cuda",
            paramCount: 122880,
            tensorShape: [1, 11, 3],
            inferenceMs: 0.31,
            energy: 0.75,
            bones: {
              chest: { pitchDeg: 3.1, yawDeg: 2.4, rollDeg: -1.1 },
              rightLowerArm: { pitchDeg: 24, yawDeg: -3, rollDeg: -2 },
            },
          }),
        };
      }) as unknown as typeof fetch;

      const mockFace = new Audio2Face3DAdapter({
        eligibility: {
          userOptIn: true,
          totalVramGb: 32,
          freeVramGb: 24,
          inferenceEndpointUrl: "http://127.0.0.1:18123/audio2face",
        },
        fetchImpl: mockMetaFetch,
      });
      const mockFaceOut = await mockFace.processAudioChunk(makeSine(16_000, 0.04, 240, 0.3), {
        joy: 0.6,
      });
      expect(mockFaceOut.source).toBe("audio2face-3d-v2.3.1");
      expect(mockFaceOut.modelBackend).toBe("pytorch-cuda");
      expect(mockFaceOut.inferenceMs).toBe(0.42);
      expect(mockFace.getTelemetry()).toMatchObject({
        inferenceSource: "loopback-neural",
        modelBackend: "pytorch-cuda",
        modelProvider: "audio2face-3d-local-nn",
        modelParamCount: 141234,
        lastTensorShape: [1, 52],
        lastInferenceMs: 0.42,
      });
      mockFace.reset();
      expect(mockFace.getTelemetry().modelBackend).toBeNull();

      const mockGesture = new StreamingCoSpeechGestureAdapter({
        engine: "gesturelsm",
        eligibility: {
          userOptIn: true,
          totalVramGb: 32,
          freeVramGb: 24,
          inferenceEndpointUrl: "http://127.0.0.1:18123/gesture",
        },
        fetchImpl: mockMetaFetch,
      });
      expect(await mockGesture.requestNeuralGestureFrame({ speakingLevel: 0.75 })).toBe(true);
      expect(mockGesture.getTelemetry()).toMatchObject({
        inferenceSource: "loopback-neural",
        modelBackend: "pytorch-cuda",
        modelProvider: "gesturelsm-local-nn",
        modelParamCount: 122880,
        lastTensorShape: [1, 11, 3],
        lastInferenceMs: 0.31,
      });
      const mockPose = mockGesture.step(1 / 60, { speakingLevel: 0.75 });
      expect(mockPose.modelBackend).toBe("pytorch-cuda");
      expect(mockPose.inferenceMs).toBe(0.31);
      mockGesture.clearStream();
      expect(mockGesture.getTelemetry().modelBackend).toBeNull();

      // 2. Discover local PyTorch Python binary (`ASTRA_NAVI_NEURAL_WORKER_PYTHON` -> `voiceEnvPython()` -> `python3`)
      const candidates = [
        process.env["ASTRA_NAVI_NEURAL_WORKER_PYTHON"]?.trim(),
        voiceEnvPython(),
        "python3",
      ].filter((p, idx, arr): p is string => Boolean(p) && arr.indexOf(p) === idx);
      let torchPython: string | null = null;
      for (const py of candidates) {
        try {
          await execFileAsync(py, ["-c", "import torch"], { timeout: 10_000 });
          torchPython = py;
          break;
        } catch {
          // Try next candidate
        }
      }
      if (!torchPython) {
        return;
      }

      // 3. Fail-closed non-loopback bind rejection on the real Python worker!
      let nonLoopbackExit: number;
      try {
        await execFileAsync(torchPython, [workerScript, "--host", "0.0.0.0", "--port", "0"], {
          timeout: 10_000,
        });
        nonLoopbackExit = 0;
      } catch (err) {
        const e = err as { code?: number; stderr?: string };
        nonLoopbackExit = typeof e.code === "number" ? e.code : 1;
        expect(String(e.stderr ?? "")).toMatch(/Refused non-loopback/i);
      }
      expect(nonLoopbackExit).toBe(2);

      // 4. Spawn REAL local PyTorch neural worker on ephemeral loopback 127.0.0.1:0 & run live CUDA/CPU inference!
      const child = spawn(
        torchPython,
        [workerScript, "--host", "127.0.0.1", "--port", "0", "--print-ready-json"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const readyLine = await new Promise<string>((resolveReady, rejectReady) => {
          let buf = "";
          let stderrBuf = "";
          const timer = setTimeout(() => {
            rejectReady(new Error(`Timed out waiting for neural worker ready JSON. stderr=${stderrBuf}`));
          }, 20_000);
          child.stderr.on("data", (chunk: Buffer) => {
            stderrBuf += chunk.toString("utf8");
          });
          child.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
              clearTimeout(timer);
              resolveReady(buf.slice(0, nl).trim());
            }
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`Neural worker exited prematurely (${String(code)}). stderr=${stderrBuf}`));
          });
        });

        const ready = JSON.parse(readyLine) as {
          ok: boolean;
          host: string;
          port: number;
          modelBackend: string;
          endpoints: { health: string; audio2face: string; gesture: string };
        };
        expect(ready.ok).toBe(true);
        expect(ready.host).toBe("127.0.0.1");
        expect(ready.port).toBeGreaterThan(0);
        expect(["pytorch-cuda", "pytorch-cpu"]).toContain(ready.modelBackend);

        // Live GET /health check
        const healthResp = await fetch(ready.endpoints.health);
        expect(healthResp.ok).toBe(true);
        const health = (await healthResp.json()) as {
          ok: boolean;
          modelBackend: string;
          models: {
            audio2face: { provider: string; paramCount: number; tensorShape: number[] };
            gesturelsm: { provider: string; paramCount: number; tensorShape: number[] };
          };
        };
        expect(health.ok).toBe(true);
        expect(health.modelBackend).toBe(ready.modelBackend);
        expect(health.models.audio2face.provider).toBe("audio2face-3d-local-nn");
        expect(health.models.audio2face.paramCount).toBeGreaterThan(50_000);
        expect(health.models.audio2face.tensorShape).toEqual([1, 52]);
        expect(health.models.gesturelsm.provider).toBe("gesturelsm-local-nn");
        expect(health.models.gesturelsm.paramCount).toBeGreaterThan(50_000);
        expect(health.models.gesturelsm.tensorShape).toEqual([1, 11, 3]);

        // Live Audio2Face3DAdapter -> real PyTorch forward pass over loopback HTTP!
        const liveFace = new Audio2Face3DAdapter({
          eligibility: {
            userOptIn: true,
            totalVramGb: 32,
            freeVramGb: 24,
            inferenceEndpointUrl: ready.endpoints.audio2face,
          },
          fetchTimeoutMs: 5_000,
        });
        const faceMorphs = await liveFace.processAudioChunk(makeSine(16_000, 0.08, 260, 0.35), {
          joy: 0.65,
        });
        expect(faceMorphs.source).toBe("audio2face-3d-v2.3.1");
        expect(faceMorphs.inferenceSource).toBe("loopback-neural");
        expect(faceMorphs.modelBackend).toBe(ready.modelBackend);
        expect(Object.keys(faceMorphs.arkit52).length).toBeGreaterThan(0);
        expect(Number.isFinite(faceMorphs.vrm1["aa"])).toBe(true);
        expect(Number.isFinite(faceMorphs.pmx["あ"])).toBe(true);

        const faceTel = liveFace.getTelemetry();
        expect(faceTel.inferenceSource).toBe("loopback-neural");
        expect(faceTel.modelBackend).toBe(ready.modelBackend);
        expect(faceTel.modelProvider).toBe("audio2face-3d-local-nn");
        expect(faceTel.modelParamCount).toBe(health.models.audio2face.paramCount);
        expect(faceTel.lastTensorShape).toEqual([1, 52]);
        expect(faceTel.framesProcessed).toBe(1);
        expect(faceTel.lastInferenceMs).not.toBeNull();
        expect(faceTel.lastInferenceMs ?? 0).toBeGreaterThan(0);

        // Live StreamingCoSpeechGestureAdapter -> real PyTorch GRU/MLP forward pass over loopback HTTP!
        const liveGesture = new StreamingCoSpeechGestureAdapter({
          engine: "gesturelsm",
          eligibility: {
            userOptIn: true,
            totalVramGb: 32,
            freeVramGb: 24,
            inferenceEndpointUrl: ready.endpoints.gesture,
          },
          fetchTimeoutMs: 5_000,
        });
        const okGesture = await liveGesture.requestNeuralGestureFrame({
          speakingLevel: 0.8,
          phrasePhaseSec: 0.45,
          emphasis: 0.5,
          mood: "happy",
        });
        expect(okGesture).toBe(true);

        const gestureTel = liveGesture.getTelemetry();
        expect(gestureTel.inferenceSource).toBe("loopback-neural");
        expect(gestureTel.modelBackend).toBe(ready.modelBackend);
        expect(gestureTel.modelProvider).toBe("gesturelsm-local-nn");
        expect(gestureTel.modelParamCount).toBe(health.models.gesturelsm.paramCount);
        expect(gestureTel.lastTensorShape).toEqual([1, 11, 3]);
        expect(gestureTel.framesProcessed).toBe(1);
        expect(gestureTel.lastInferenceMs).not.toBeNull();
        expect(gestureTel.lastInferenceMs ?? 0).toBeGreaterThan(0);

        const livePose = liveGesture.step(1 / 60, { speakingLevel: 0.8, seatedBlend: 0.5 });
        expect(livePose.source).toBe("gesturelsm");
        expect(livePose.inferenceSource).toBe("loopback-neural");
        expect(livePose.modelBackend).toBe(ready.modelBackend);
        expect(Object.keys(livePose.boneRotations)).toContain("chest");
        expect(Object.keys(livePose.boneRotations)).toContain("rightLowerArm");
      } finally {
        if (!child.killed && child.exitCode === null) {
          child.kill("SIGTERM");
          await new Promise<void>((resolveExit) => {
            const killTimer = setTimeout(() => {
              if (child.exitCode === null) child.kill("SIGKILL");
              resolveExit();
            }, 3_000);
            child.once("exit", () => {
              clearTimeout(killTimer);
              resolveExit();
            });
          });
        }
      }
    },
    testLimit(30_000),
  );
});
