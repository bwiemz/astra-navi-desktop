import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  FastVoiceTimerManager,
  type FastVoiceAudioFrame,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { classifyUserVocalTone } from "../src/core/voice/expressiveAudio.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { Canvas2DContextLike } from "../src/renderer/src/canvas2dStage.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { readModuleTreeSync } from "./helpers/readModuleTree.ts";

/**
 * Phase 4.0 `H-5b` permanent regression suite:
 *   (a) Non-deictic voice turns skip awaiting a slow 600 ms `pendingSpatialPromise`, while
 *       deictic turns ("what is this?") still await & bind full spatial context.
 *   (b) `classifyUserVocalTone()` prefers `Listener`'s VAD-trimmed `audio` buffer over raw
 *       noisy `utterancePcmChunks`, falling back safely when VAD audio is unavailable.
 *   (c) Desktop `voiceControl` wires `tryHandleFastVoiceCommand()` for `< 30 ms` local commands
 *       without invoking `brain`, while strictly preserving `handsOff` / locked / approval invariants.
 *   (d) `Stage.yieldGpuTo2D()` automatically loads the bundled MIT `sample-2d-rig` manifest
 *       instead of dropping into the flat-circle procedural fallback, keeps 0 WebGL draw calls,
 *       and gracefully falls back to portrait snapshot -> procedural only on manifest failure.
 *   (e) `computeStageHardwareScalingLevel()` caps `1.75x` / `1.5x` / `1.0x` across hardware tiers
 *       & battery/low-power, `Stage.create()` enables `adaptToDeviceRatio`, and resize/DPR
 *       listeners update cleanly with zero listener leaks on `dispose()`.
 */

const engineConstructorCalls: Array<{
  canvas: unknown;
  antialias: unknown;
  options: unknown;
  adaptToDeviceRatio: unknown;
}> = [];
const engineScalingHistory: number[] = [];

vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir(),
  },
}));

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class InstrumentedHeadlessEngine extends NullEngine {
    constructor(
      canvas?: unknown,
      antialias?: unknown,
      options?: unknown,
      adaptToDeviceRatio?: unknown,
    ) {
      super();
      engineConstructorCalls.push({ canvas, antialias, options, adaptToDeviceRatio });
    }
    override getDeltaTime(): number {
      return 33;
    }
    override setHardwareScalingLevel(level: number): void {
      engineScalingHistory.push(level);
      super.setHardwareScalingLevel(level);
    }
  }
  return { Engine: InstrumentedHeadlessEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-p40-h5b-"));
  tempDirs.push(dir);
  return dir;
}

/** Deterministic breathy low-RMS PCM that classifies reliably as `"whisper"`. */
function makeWhisperPcm(sampleRate = 16_000, seconds = 0.8): Float32Array {
  const len = Math.round(sampleRate * seconds);
  const out = new Float32Array(len);
  let state = 0x12345678;
  for (let i = 0; i < len; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const white = (state / 0xffffffff) * 2 - 1;
    out[i] = white * 0.025;
  }
  return out;
}

/** Deterministic loud pitch-swept voiced PCM that classifies reliably as `"upbeat"`. */
function makeLoudUpbeatNoisePcm(sampleRate = 16_000, seconds = 1.0): Float32Array {
  const len = Math.round(sampleRate * seconds);
  const out = new Float32Array(len);
  let phase = 0;
  for (let i = 0; i < len; i += 1) {
    const progress = i / len;
    const freq = 185 + 150 * Math.sin(progress * Math.PI * 2) * 0.5 + 75 * progress;
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = 0.24 * Math.sin(phase);
  }
  return out;
}

interface MockListenerInternal {
  warm: () => Promise<void>;
  options: {
    onSpeechStart: () => void;
    onUtteranceAudio?: (audio: Float32Array) => Promise<boolean>;
    onUtterance: (text: string, sttMs?: number) => void;
  };
}

interface RealStageMod {
  computeStageHardwareScalingLevel: (dpr: number, tier?: string, lowPower?: boolean) => number;
  Stage: {
    create(
      canvas: unknown,
      options?: { canvas2d?: unknown; hardwareTier?: string; lowPower?: boolean },
    ): Promise<{
      yieldGpuTo2D(options?: {
        manifest?: unknown;
        baseUrl?: string;
        ctx?: Canvas2DContextLike | null;
        loadAsset?: (assetPath: string) => Promise<unknown>;
        portraitSnapshot?: string | null;
      }): Promise<{ yielded: true; mode: "2d-sprite"; webglPaused: true }>;
      restoreGpuFrom2D(): { yielded: false; webglPaused: boolean };
      getYield2DStatus(): {
        yielded: boolean;
        source: "none" | "manifest" | "portrait-snapshot" | "procedural";
        manifestName: string | null;
        loadedAssets: number;
      };
      getRenderLoopStatus(): {
        gpuYieldedTo2D: boolean;
        webglRenderCount: number;
        twoDRenderCount: number;
        physicsPaused: boolean;
      };
      setHardwareTier(tier: string): number;
      setLowPowerMode(on: boolean): void;
      setCustomBrainTelemetry(status: {
        configuredVramProfile: string;
        resolvedVramTier: "8gb" | "12gb" | "16gb" | "24gb" | "32gb" | "enterprise";
        cpuRamCapMb: number;
        activeCustomBrainId: string | null;
        customModelCount: number;
        kinds: {
          "huggingface-gguf": number;
          "local-gguf": number;
          "enterprise-openai": number;
        };
      }): void;
      getHardwareScalingLevel(): number;
      debugSnapshot(): { info: Record<string, unknown>; image: string };
      dispose(): void;
    }>;
  };
}

describe("Phase 4.0 H-5b: Voice & Stage Dead-Wire Fixes, 2D Yield Rig & HiDPI Sharpness", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const originalWindow = g["window"];
  const originalDocument = g["document"];
  const originalRaf = g["requestAnimationFrame"];
  const originalCancelRaf = g["cancelAnimationFrame"];

  afterEach(async () => {
    vi.restoreAllMocks();
    engineConstructorCalls.length = 0;
    engineScalingHistory.length = 0;
    if (originalWindow === undefined) delete g["window"];
    else g["window"] = originalWindow;
    if (originalDocument === undefined) delete g["document"];
    else g["document"] = originalDocument;
    if (originalRaf === undefined) delete g["requestAnimationFrame"];
    else g["requestAnimationFrame"] = originalRaf;
    if (originalCancelRaf === undefined) delete g["cancelAnimationFrame"];
    else g["cancelAnimationFrame"] = originalCancelRaf;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("(a) skips awaiting slow 600ms pendingSpatialPromise on non-deictic turns while awaiting it on deictic turns", async () => {
    const dir = await makeTempDir();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "never" },
    });

    const sent: Array<{ text: string; atMs: number }> = [];
    const slowBinder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 420, y: 210 }),
      getWindowAt: async () => ({ id: "win-deploy", app: "code", title: "Release Console" }),
      getElementAtPoint: async () => {
        await new Promise((r) => setTimeout(r, 600));
        return {
          role: "button",
          name: "Deploy Build",
          bounds: { x: 400, y: 200, width: 120, height: 32 },
        };
      },
    });

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            sent.push({ text, atMs: performance.now() });
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      spatialBinder: slowBinder,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });

    await controller.createVoice();
    const listener = controller.listener() as unknown as MockListenerInternal;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // 1. Non-deictic turn MUST NOT wait on the 600ms spatial promise!
    void controller.captureSpatialForTurn();
    const nonDeicticStart = performance.now();
    listener.options.onUtterance("what is the weather in Tokyo");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const nonDeicticElapsed = (sent[0]?.atMs ?? performance.now()) - nonDeicticStart;
    expect(nonDeicticElapsed).toBeLessThan(200);
    expect(sent[0]?.text).toBe("what is the weather in Tokyo");
    expect(sent[0]?.text).not.toContain("Deploy Build");

    // 2. Deictic turn MUST await the 600ms spatial promise and attach spatial binding!
    void controller.captureSpatialForTurn();
    const deicticStart = performance.now();
    listener.options.onUtterance("what is this button?");
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 2500 });
    const deicticElapsed = (sent[1]?.atMs ?? performance.now()) - deicticStart;
    expect(deicticElapsed).toBeGreaterThanOrEqual(480);
    expect(sent[1]?.text).toContain("what is this button?");
    expect(sent[1]?.text).toContain("Deploy Build");

    await controller.dispose();
  });

  it("(b) classifies vocal tone from Listener's VAD-trimmed audio over noisy raw ring, with safe fallback", async () => {
    const whisperAudio = makeWhisperPcm();
    const loudNoiseAudio = makeLoudUpbeatNoisePcm();
    expect(classifyUserVocalTone(whisperAudio, 16_000).tone).toBe("whisper");
    expect(classifyUserVocalTone(loudNoiseAudio, 16_000).tone).toBe("upbeat");

    const dir = await makeTempDir();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "never" },
    });

    const sentOpts: Array<{ vocalTone?: string; vocalToneConfidence?: number }> = [];
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (_text: string, opts: { vocalTone?: string; vocalToneConfidence?: number }) => {
            sentOpts.push(opts);
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });

    await controller.createVoice();
    const listener = controller.listener() as unknown as MockListenerInternal;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // Pollute raw `utterancePcmChunks` ring with loud pre-speech room noise ("upbeat").
    controller.feedAudio(loudNoiseAudio);
    // Deliver clean VAD-trimmed whisper utterance via `onUtteranceAudio` (as real `Listener` does).
    expect(typeof listener.options.onUtteranceAudio).toBe("function");
    const handledNatively = await listener.options.onUtteranceAudio?.(whisperAudio);
    expect(handledNatively).toBe(false);
    listener.options.onUtterance("can you dim the lights");
    await vi.waitFor(() => expect(sentOpts).toHaveLength(1));
    expect(sentOpts[0]?.vocalTone).toBe("whisper");

    // Fallback: when VAD-trimmed audio is absent, safely classify from `utterancePcmChunks`.
    controller.feedAudio(whisperAudio);
    listener.options.onUtterance("keep it super quiet");
    await vi.waitFor(() => expect(sentOpts).toHaveLength(2));
    expect(sentOpts[1]?.vocalTone).toBe("whisper");

    await controller.dispose();
  });

  it("(c) wires desktop tryHandleFastVoiceCommand (<30ms, zero LLM) and preserves handsOff / locked / approval invariants", async () => {
    const dir = await makeTempDir();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      handsOff: false,
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
    });

    const timers = new FastVoiceTimerManager({ file: join(dir, "timers.json") });
    await timers.start();
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });
    const undoSpy = vi.spyOn(inbox, "undoActiveTask");

    let screenLocked = false;
    let brainInterrupts = 0;
    const launchedApps: string[] = [];
    const brainCalls: string[] = [];
    const voiceEvents: VoiceEvent[] = [];
    const fastFrames: FastVoiceAudioFrame[] = [];
    const fastResults: FastVoiceCommandResult[] = [];

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainCalls.push(text);
          },
          standingPolicy: () => ({
            workspace: dir,
            handsOff: config.value.handsOff,
          }),
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, payload) => voiceEvents.push(payload as VoiceEvent),
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      fastVoiceTimers: timers,
      missionInbox: inbox,
      isScreenLocked: () => screenLocked,
      fastVoice: {
        listApps: async () => [
          {
            id: "code.desktop",
            name: "Visual Studio Code",
            description: "Code editor",
            keywords: ["code", "vscode"],
          },
        ],
        openApp: async (id) => {
          launchedApps.push(id);
          return {
            id,
            name: "Visual Studio Code",
            description: "Code editor",
            keywords: ["code", "vscode"],
          };
        },
        onAudioFrame: (frame) => fastFrames.push(frame),
        onResult: (res) => fastResults.push(res),
      },
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });

    await controller.createVoice();
    const listener = controller.listener() as unknown as MockListenerInternal;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // 1. Safe deterministic local commands respond locally without ever hitting Brain.
    const t0 = performance.now();
    listener.options.onUtterance("mute voice");
    await vi.waitFor(() => expect(fastResults).toHaveLength(1));
    expect(performance.now() - t0).toBeLessThan(100);
    expect(controller.muteState().voice).toBe(true);
    expect(fastFrames.at(-1)?.earcon).toBe("muted");
    expect(brainCalls).toEqual([]);

    listener.options.onUtterance("unmute voice");
    await vi.waitFor(() => expect(fastResults).toHaveLength(2));
    expect(controller.muteState().voice).toBe(false);
    expect(brainCalls).toEqual([]);

    listener.options.onUtterance("task status");
    await vi.waitFor(() => expect(fastResults).toHaveLength(3));
    const statusRes = fastResults[2];
    expect(statusRes?.matched && statusRes.commandKind === "task_status").toBe(true);
    expect(brainCalls).toEqual([]);

    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(4));
    expect(brainInterrupts).toBe(1);
    expect(brainCalls).toEqual([]);

    // 2. `handsOff: true` blocks app launch & undo mutations!
    await config.update({ handsOff: true });
    listener.options.onUtterance("open VS Code");
    await vi.waitFor(() => expect(fastResults).toHaveLength(5));
    expect(fastResults[4]?.matched && fastResults[4].ok).toBe(false);
    expect(launchedApps).toEqual([]);
    expect(brainCalls).toEqual([]);

    listener.options.onUtterance("undo that");
    await new Promise((r) => setTimeout(r, 25));
    expect(undoSpy).not.toHaveBeenCalled();
    expect(brainCalls).toEqual([]);

    // 3. Pending approval prompt preserves approval invariant: blocks app launch/undo AND
    //    `stop` silences TTS without cancelling/approving the pending permission prompt.
    await config.update({ handsOff: false });
    controller.onBrainEvent({
      type: "permission",
      request: {
        id: "perm-1",
        title: "Write file?",
        detail: "test.txt",
        note: null,
        sensitive: false,
        canRemember: false,
      },
    });
    listener.options.onUtterance("open VS Code");
    await vi.waitFor(() => expect(fastResults).toHaveLength(6));
    expect(fastResults[5]?.matched && fastResults[5].ok).toBe(false);
    expect(launchedApps).toEqual([]);

    const interruptsBeforePendingStop = brainInterrupts;
    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(7));
    expect(brainInterrupts).toBe(interruptsBeforePendingStop);
    controller.onBrainEvent({ type: "permission-resolved", id: "perm-1", allowed: false });

    // 4. Screen locked invariant: blocks unmute, app launch, undo, and "resume hands", while
    //    still permitting fail-closed `mute voice`.
    screenLocked = true;
    await config.update({ handsOff: true });
    listener.options.onUtterance("resume hands");
    await new Promise((r) => setTimeout(r, 25));
    expect(config.value.handsOff).toBe(true);

    listener.options.onUtterance("open VS Code");
    await new Promise((r) => setTimeout(r, 25));
    expect(launchedApps).toEqual([]);

    listener.options.onUtterance("mute voice");
    await vi.waitFor(() => expect(controller.muteState().voice).toBe(true));

    listener.options.onUtterance("unmute voice");
    await new Promise((r) => setTimeout(r, 25));
    expect(controller.muteState().voice).toBe(true);
    expect(brainCalls).toEqual([]);

    timers.stop();
    await controller.dispose();
  });

  it("(d) defaults yieldGpuTo2D() to bundled sample-2d-rig manifest (0 WebGL draw calls) with graceful fallback", async () => {
    const twoDDrawCalls: string[] = [];
    const mock2DCtx: Canvas2DContextLike = {
      clearRect: () => twoDDrawCalls.push("clearRect"),
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      drawImage: (img) =>
        twoDDrawCalls.push(`drawImage:${String((img as { src?: string })?.src ?? "img")}`),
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

    const webglCanvas = {
      id: "stage",
      width: 280,
      height: 430,
      clientWidth: 280,
      clientHeight: 430,
      hidden: false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 430 }),
      getContext: () => null,
      toDataURL: () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const canvas2d = {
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

    g["requestAnimationFrame"] = () => 1;
    g["cancelAnimationFrame"] = () => undefined;
    g["window"] = {
      devicePixelRatio: 2,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    g["document"] = {
      visibilityState: "visible",
      getElementById: (id: string) =>
        id === "stage-2d" ? canvas2d : id === "stage" ? webglCanvas : null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const stageModuleUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
    const { Stage } = (await import(stageModuleUrl)) as unknown as RealStageMod;
    const stage = await Stage.create(webglCanvas, { canvas2d });

    try {
      const before = stage.getRenderLoopStatus();
      // Calling yieldGpuTo2D() with NO manifest automatically loads bundled MIT sample-2d-rig!
      const res = await stage.yieldGpuTo2D();
      expect(res).toEqual({ yielded: true, mode: "2d-sprite", webglPaused: true });
      const yieldInfo = stage.getYield2DStatus();
      expect(yieldInfo.yielded).toBe(true);
      expect(yieldInfo.source).toBe("manifest");
      expect(yieldInfo.manifestName).toContain("MIT Sample 2D Rig");
      expect(yieldInfo.loadedAssets).toBeGreaterThanOrEqual(15);
      expect(twoDDrawCalls.some((c) => c.startsWith("drawImage:data:image/svg+xml"))).toBe(true);
      expect(twoDDrawCalls.some((c) => c === "arc" || c === "ellipse")).toBe(false);

      stage.debugSnapshot();
      stage.debugSnapshot();
      const during = stage.getRenderLoopStatus();
      expect(during.webglRenderCount).toBe(before.webglRenderCount);
      expect(during.twoDRenderCount).toBeGreaterThan(before.twoDRenderCount);

      // Graceful fallback 1: manifest load fails -> cached 2D avatar portrait snapshot
      twoDDrawCalls.length = 0;
      await stage.yieldGpuTo2D({
        loadAsset: async () => null,
        portraitSnapshot: "data:image/png;base64,cachedPortraitSnapshotData",
      });
      expect(stage.getYield2DStatus().source).toBe("portrait-snapshot");
      expect(
        twoDDrawCalls.some((c) => c.includes("drawImage:data:image/png;base64,cachedPortrait")),
      ).toBe(true);

      // Graceful fallback 2: manifest load fails & no portrait snapshot -> procedural 2D companion
      twoDDrawCalls.length = 0;
      await stage.yieldGpuTo2D({
        loadAsset: async () => {
          throw new Error("corrupt sprite pack");
        },
        portraitSnapshot: null,
      });
      expect(stage.getYield2DStatus().source).toBe("procedural");
      expect(twoDDrawCalls.some((c) => c === "arc" || c === "ellipse")).toBe(true);
      expect(stage.getRenderLoopStatus().webglRenderCount).toBe(before.webglRenderCount);

      stage.restoreGpuFrom2D();
      expect(stage.getYield2DStatus().yielded).toBe(false);

      // Confirm main.ts and its split submodules never invoke bare `yieldGpuTo2D()` without bundled options.
      const mainSrc = readModuleTreeSync(process.cwd(), "src/renderer/src/main.ts");
      expect(mainSrc).not.toMatch(/yieldGpuTo2D\??\.\(\s*\)/);
      expect(mainSrc).toContain("getBundledYield2DOptions()");
    } finally {
      stage.dispose();
    }
  });

  it("(e) caps HiDPI hardware scaling across 16gb/12gb/8gb/battery tiers and cleans up resize/DPR listeners on dispose", async () => {
    const stageModuleUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
    const { computeStageHardwareScalingLevel, Stage } = (await import(
      stageModuleUrl
    )) as unknown as RealStageMod;

    // Pure tier-aware scaling contract:
    expect(computeStageHardwareScalingLevel(2.0, "16gb", false)).toBeCloseTo(1 / 1.75, 6);
    expect(computeStageHardwareScalingLevel(3.0, "desktop", false)).toBeCloseTo(1 / 1.75, 6);
    expect(computeStageHardwareScalingLevel(2.5, "24gb", false)).toBeCloseTo(1 / 1.75, 6);
    expect(computeStageHardwareScalingLevel(1.25, "16gb", false)).toBeCloseTo(1 / 1.25, 6);
    expect(computeStageHardwareScalingLevel(1.0, "desktop", false)).toBe(1);

    expect(computeStageHardwareScalingLevel(2.0, "12gb", false)).toBeCloseTo(1 / 1.5, 6);
    expect(computeStageHardwareScalingLevel(1.25, "12gb", false)).toBeCloseTo(1 / 1.25, 6);

    expect(computeStageHardwareScalingLevel(2.0, "8gb", false)).toBe(1);
    expect(computeStageHardwareScalingLevel(2.0, "battery", false)).toBe(1);
    expect(computeStageHardwareScalingLevel(2.0, "low-power", false)).toBe(1);
    expect(computeStageHardwareScalingLevel(2.0, "16gb", true)).toBe(1);
    expect(computeStageHardwareScalingLevel(0, "16gb", false)).toBe(1);
    expect(computeStageHardwareScalingLevel(Number.NaN, "desktop", false)).toBe(1);

    // Live Stage.create() HiDPI + resize/DPR listener lifecycle:
    let currentDpr = 2.0;
    const resizeListeners = new Set<() => void>();
    const mediaListeners = new Set<() => void>();

    g["requestAnimationFrame"] = () => 1;
    g["cancelAnimationFrame"] = () => undefined;
    g["window"] = {
      get devicePixelRatio() {
        return currentDpr;
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === "resize") resizeListeners.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        if (ev === "resize") resizeListeners.delete(fn);
      },
      matchMedia: () => ({
        matches: true,
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === "change") mediaListeners.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          if (ev === "change") mediaListeners.delete(fn);
        },
      }),
    };
    g["document"] = {
      visibilityState: "visible",
      getElementById: () => null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const webglCanvas = {
      id: "stage",
      width: 280,
      height: 430,
      clientWidth: 280,
      clientHeight: 430,
      hidden: false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 430 }),
      getContext: () => null,
      toDataURL: () => "data:image/png;base64,webgl",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const stage = await Stage.create(webglCanvas, { hardwareTier: "16gb" });
    try {
      // 4th arg `adaptToDeviceRatio` MUST be `true`!
      expect(engineConstructorCalls.at(-1)?.adaptToDeviceRatio).toBe(true);
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.75, 6);
      expect(engineScalingHistory.at(-1)).toBeCloseTo(1 / 1.75, 6);
      expect(resizeListeners.size).toBe(1);
      expect(mediaListeners.size).toBe(1);

      // Moving to a 1.25x display and firing `resize` updates scaling cleanly.
      currentDpr = 1.25;
      for (const fn of [...resizeListeners]) fn();
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.25, 6);

      // Moving back to a 2x display via matchMedia DPR change + tier downgrade to 12gb / 8gb.
      currentDpr = 2.0;
      for (const fn of [...mediaListeners]) fn();
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.75, 6);

      stage.setHardwareTier("12gb");
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.5, 6);

      stage.setCustomBrainTelemetry({
        configuredVramProfile: "auto",
        resolvedVramTier: "8gb",
        cpuRamCapMb: 4096,
        activeCustomBrainId: null,
        customModelCount: 0,
        kinds: { "huggingface-gguf": 0, "local-gguf": 0, "enterprise-openai": 0 },
      });
      expect(stage.getHardwareScalingLevel()).toBe(1);

      // Restoring 16gb tier + toggling lowPowerMode locks 1.0x then restores 1.75x.
      stage.setHardwareTier("16gb");
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.75, 6);
      stage.setLowPowerMode(true);
      expect(stage.getHardwareScalingLevel()).toBe(1);
      stage.setLowPowerMode(false);
      expect(stage.getHardwareScalingLevel()).toBeCloseTo(1 / 1.75, 6);
    } finally {
      stage.dispose();
    }

    // Zero leaked resize or matchMedia DPR listeners after dispose()!
    expect(resizeListeners.size).toBe(0);
    expect(mediaListeners.size).toBe(0);
  });
});
