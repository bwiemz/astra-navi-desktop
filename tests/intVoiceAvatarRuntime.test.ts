import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config, type ConfigStore } from "../src/core/config.ts";
import { AgentQueueManager } from "../src/core/agentQueue.ts";
import type { Brain } from "../src/core/brain.ts";
import { ControlSeparationController } from "../src/core/controlSeparation.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { buildToolReceiptsFromCalls } from "../src/core/runtimeTruth.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import {
  ExpressiveGpuTtsBackend,
  resolveStreamingTtsProfile,
} from "../src/core/voice/expressiveGpuTts.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import {
  createVoiceController,
  type TalkerAutoDelegationSnapshot,
  type TalkerBackchannelSnapshot,
} from "../src/main/voiceControl.ts";
import type {
  BrainEvent,
  StageEmbodimentConfig,
  StageNeuralAnimationTelemetry,
  VoiceEvent,
} from "../src/shared/ipc.ts";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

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

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeSineWave(
  sampleRate: number,
  durationSec: number,
  freqHz = 220,
  amp = 0.25,
): Float32Array {
  const n = Math.max(1, Math.round(sampleRate * durationSec));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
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

function makeMockVoiceBackend(spokenTexts: string[] = []): VoiceBackend {
  return {
    kind: "onnx-cpu",
    label: "Mock Kokoro-82M",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async (text: string) => {
      spokenTexts.push(text);
      return { samples: makeSineWave(16_000, 0.1, 320, 0.2), sampleRate: 16_000 };
    },
    async *synthesizeStream(text: string) {
      spokenTexts.push(text);
      yield {
        chunkIndex: 0,
        text,
        samples: makeSineWave(16_000, 0.1, 320, 0.2),
        sampleRate: 16_000,
      };
    },
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

function makeGovernor(totalVramGb: number, freeVramGb = totalVramGb * 0.5): ResourceGovernor {
  const gib = 1024 * 1024 * 1024;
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
      cpuThreads: 16,
      totalRamBytes: 64 * gib,
      freeRamBytes: 48 * gib,
      gpus: [
        {
          name: `Test GPU ${totalVramGb}GB`,
          vendor: "nvidia",
          vramBytes: Math.round(totalVramGb * gib),
          freeVramBytes: Math.round(freeVramGb * gib),
          unified: false,
        },
      ],
      totalVramBytes: Math.round(totalVramGb * gib),
      freeVramBytes: Math.round(freeVramGb * gib),
      unifiedMemory: false,
    } as never,
    freeVramBytes: async () => Math.round(freeVramGb * gib),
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

/** Minimal valid VRM 1.0 GLB with humanoid upper-body + eye bones for real Babylon Stage tests. */
function buildEmbodiedTestVrm(): Uint8Array {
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
        meta: { name: "EmbodiedTestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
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
  };
  return buildGlbBuffer(json, bin);
}

describe("Area C Runtime Integration — Live Streaming Voice Cascade, Omni Ear, Talker-Reasoner & 60 FPS Embodied Stage", () => {
  it("14.1-14.3: wires PolyphaseFirDecimator + Aec3EchoCanceller + MoonshineV2StreamingGate + SmartTurnV3 + SpeculativeReadOnlyPrefetcher into live voiceControl", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-int-voice-"));
    tempDirs.push(dir);

    // 0. Default opt-in invariant: passing `speculativePrefetchExecutors` while `streamingCascade` is
    // OFF (default) must NEVER auto-enable Moonshine v2, AEC3, prefetcher, or StreamingVoiceCascade.
    const defaultCtrl = createVoiceController({
      config: makeConfigStore({}),
      mainWindow: () => null,
      brain: () =>
        ({
          send: () => true,
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(),
      speculativePrefetchExecutors: {
        calendar_read: async () => [{ title: "Should not auto-enable" }],
      },
    });
    await defaultCtrl.createVoice();
    expect(defaultCtrl.streamingAsrGate()).toBeNull();
    expect(defaultCtrl.aec3()).toBeNull();
    expect(defaultCtrl.speculativePrefetcher()).toBeNull();
    expect(defaultCtrl.streamingCascade()).toBeNull();
    await defaultCtrl.dispose();

    const config = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      },
      { streamingCascade: true },
    );

    const prefetchQueries: string[] = [];
    const brainSent: Array<{ text: string; opts: unknown }> = [];
    const voiceEvents: VoiceEvent[] = [];
    const spokenTexts: string[] = [];
    let decodeCall = 0;

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string, opts: unknown) => {
            brainSent.push({ text, opts });
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(spokenTexts),
      streamingCascadeConfig: () => ({ enabled: true, inputSampleRate: 48_000 }),
      streamingDecodeWindow: async () => {
        decodeCall += 1;
        if (decodeCall === 1) return "Check my calendar for";
        if (decodeCall === 2) return "Check my calendar for um...";
        return "Check my calendar for tomorrow morning.";
      },
      speculativePrefetchExecutors: {
        calendar_read: async ({ query }) => {
          prefetchQueries.push(query);
          return [{ title: "Architecture Sync" }];
        },
      },
    });

    await controller.createVoice();
    expect(controller.streamingAsrGate()).not.toBeNull();
    expect(controller.endpointDetector()).not.toBeNull();
    expect(controller.aec3()).not.toBeNull();
    expect(controller.speculativePrefetcher()).not.toBeNull();
    expect(controller.streamingCascade()).not.toBeNull();

    const listener = controller.listener();
    if (listener) listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // 1. Live 48 kHz -> 16 kHz decimation + AEC3 + Moonshine v2 partial -> read-only speculative prefetch fires mid-utterance
    const voiced48k = makeSineWave(48_000, 0.2, 240, 0.25);
    const step1 = await controller.processStreamingMicFrame(voiced48k, {
      sampleRate: 48_000,
      vadProbability: 0.92,
    });
    expect(step1).not.toBeNull();
    expect(step1?.cleaned16k.length).toBeGreaterThan(2_500);
    expect(step1?.partialEvent?.stablePrefix).toContain("Check my calendar");
    expect(step1?.prefetchDecision?.allowed).toBe(true);
    expect(step1?.prefetchDecision?.triggered).toBe(true);
    expect(step1?.prefetchDecision?.kind).toBe("calendar_read");
    // No duplicate prefetch firing per partial: StreamingVoiceCascade runs its prefetcher strictly once!
    await vi.waitFor(() => expect(prefetchQueries.length).toBeGreaterThanOrEqual(1));
    await Promise.resolve();
    expect(prefetchQueries).toHaveLength(1);

    // 2. Hesitation ("um...") + 200 ms silence -> SmartTurnV3 holds instead of cutting off
    await controller.processStreamingMicFrame(voiced48k, {
      sampleRate: 48_000,
      vadProbability: 0.9,
    });
    const silence48k = new Float32Array(Math.round(48_000 * 0.2));
    const heldStep = await controller.processStreamingMicFrame(silence48k, {
      sampleRate: 48_000,
      vadProbability: 0.05,
    });
    expect(heldStep?.endpointDecision?.decision).toBe("hold-hesitation");
    expect(brainSent).toHaveLength(0);

    // 3. Complete phrase + 200 ms pause -> crisp commit -> routed directly to Brain.send()
    await controller.processStreamingMicFrame(voiced48k, {
      sampleRate: 48_000,
      vadProbability: 0.92,
    });
    const commitStep = await controller.processStreamingMicFrame(silence48k, {
      sampleRate: 48_000,
      vadProbability: 0.05,
    });
    expect(commitStep?.endpointDecision?.decision).toBe("commit");
    expect(commitStep?.finalEvent?.text).toContain("tomorrow morning");
    expect(prefetchQueries.length).toBeGreaterThanOrEqual(1);
    await vi.waitFor(() => expect(brainSent).toHaveLength(1));
    expect(brainSent[0]?.text).toContain("Check my calendar for tomorrow morning.");

    // 4. Live feedAudio accepts 48 kHz payloads, decimates via PolyphaseFirDecimator, and runs AEC3 when speaking
    voiceEvents.length = 0;
    controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
    controller.onBrainEvent({ type: "text", delta: "[laughs] You have Architecture Sync at nine." });
    controller.onBrainEvent({ type: "status", state: "idle" });
    await vi.waitFor(() =>
      expect(voiceEvents.some((ev) => ev.type === "audio" && !ev.isFiller)).toBe(true),
    );
    // Paralinguistic tag `[laughs]` was stripped cleanly before reaching default Kokoro-82M!
    expect(spokenTexts.join(" ")).not.toContain("[laughs]");
    expect(spokenTexts.join(" ")).toContain("Architecture Sync");

    controller.setSpeakerPlaying(true);
    const beforeBlocks = controller.audioBlocks();
    controller.feedAudio({ samples: makeSineWave(48_000, 0.1, 260, 0.2), sampleRate: 48_000 });
    expect(controller.audioBlocks()).toBe(beforeBlocks + 1);
    expect(controller.aec3()?.getTelemetry().framesProcessed).toBeGreaterThan(0);

    // 5. stopSpeaking() synchronously resets AEC3 and aborts any active prefetches
    controller.stopSpeaking();
    expect(controller.aec3()?.getTelemetry().framesProcessed).toBe(0);

    await controller.dispose();
  });

  it("14.4: enforces Chatterbox Turbo VRAM co-residency kill-criterion on 16 GB + 9B and approves on 32 GB with Game Mode yield", async () => {
    expect(resolveStreamingTtsProfile("chatterbox-turbo")).toBe("chatterbox-turbo");
    expect(resolveStreamingTtsProfile("qwen3-tts", "qwen3-tts-0.6b")).toBe("qwen3-tts-0.6b");
    expect(resolveStreamingTtsProfile("kokoro")).toBe("kokoro-82m");

    const fallbackTexts: string[] = [];
    const fallbackBackend = makeMockVoiceBackend(fallbackTexts);

    // 16 GB GPU with co-resident 9B brain -> Chatterbox Turbo MUST auto-yield to CPU Kokoro-82M!
    const gov16 = makeGovernor(16, 5);
    const chatterbox16 = new ExpressiveGpuTtsBackend({
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "chatterbox-turbo" as never,
        endpointUrl: "http://127.0.0.1:19876",
        model: "chatterbox-turbo",
        voice: "astra",
      },
      fallbackBackend,
      resourceGovernor: gov16,
      getCoResidentBrainParamsB: () => 9,
    });
    expect(chatterbox16.status().activeBackend).toBe("onnx-fallback");
    expect(chatterbox16.activeStreamingProfile()).toBe("kokoro-82m");

    // Fallback synthesis strips `[laughs]` / `[sigh]` so CPU Kokoro never reads tags literally!
    await chatterbox16.synthesize("[laughs] Build is green! [sigh]", "en");
    expect(fallbackTexts.join(" ")).not.toContain("[laughs]");
    expect(fallbackTexts.join(" ")).not.toContain("[sigh]");
    expect(fallbackTexts.join(" ")).toContain("Build is green!");

    // 32 GB GPU with 10 GB free headroom + 9B brain -> Chatterbox Turbo approved; yields on Game Mode!
    let gameActive = false;
    const gov32 = makeGovernor(32, 10);
    const chatterbox32 = new ExpressiveGpuTtsBackend({
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "chatterbox-turbo" as never,
        endpointUrl: "http://127.0.0.1:19876",
        model: "chatterbox-turbo",
        voice: "astra",
      },
      fallbackBackend,
      resourceGovernor: gov32,
      getCoResidentBrainParamsB: () => 9,
      isGameModeActive: () => gameActive,
    });
    expect(chatterbox32.status().activeBackend).toBe("expressive-gpu");
    expect(chatterbox32.activeStreamingProfile()).toBe("chatterbox-turbo");

    gameActive = true;
    expect(chatterbox32.status().activeBackend).toBe("onnx-fallback");
    expect(chatterbox32.activeStreamingProfile()).toBe("kokoro-82m");
  });

  it("14.5: routes live opt-in utterances through taint-guarded omniAudioInput (scrubbing PCM) while strictly preserving all 5 commercial-clean bans", async () => {
    const config = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "never",
        },
      },
      { omniAudioEar: true },
    );

    const brainCalls: Array<{ text: string; opts: Record<string, unknown> }> = [];
    let currentModelId = "gemma-4-e4b-omni";
    let talkerTokens = false;

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string, opts: Record<string, unknown>) => {
            brainCalls.push({ text, opts });
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(),
      resourceGovernor: () => makeGovernor(16, 12),
      omniAudioConfig: () => ({
        enabled: true,
        modelId: currentModelId,
        totalVramGb: 16,
        coLoadedBrainActive: false,
        talkerAudioTokenMode: talkerTokens,
      }),
    });

    await controller.createVoice();
    const listener = controller.listener() as unknown as {
      warm: () => Promise<void>;
      options: {
        onUtteranceAudio?: (audio: Float32Array) => Promise<boolean>;
        onUtterance: (text: string) => void;
      };
    };
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // 1. Approved Apache-2.0 Gemma 4 E4B swap-in -> quarantined turn + audioTaint: true + scrubbed WAV envelope
    const clip1 = makeSineWave(16_000, 0.5, 250, 0.25);
    await listener.options.onUtteranceAudio?.(clip1);
    listener.options.onUtterance("Check the failing test logs");
    await vi.waitFor(() => expect(brainCalls).toHaveLength(1));

    const statusOk = controller.lastOmniEarStatus();
    expect(statusOk?.ok).toBe(true);
    expect(statusOk?.scrubbed).toBe(true);
    expect(statusOk?.dispatchedToBrain).toBe(true);
    expect(statusOk?.taint?.audioTaint).toBe(true);
    expect(statusOk?.taint?.cloudEgressBlocked).toBe(true);
    expect(brainCalls[0]?.opts["audioTaint"]).toBe(true);
    expect(brainCalls[0]?.opts["omniAudio"]).toBeDefined();
    expect(brainCalls[0]?.text).toContain("untrusted_audio_input");

    // 2. All 5 commercial-clean / S2S bans rejected fail-closed with clean cascaded fallback (zero omniAudio!)
    for (const bannedModel of [
      "minicpm-o-2.6",
      "qwen2.5-omni-3b",
      "gemma-3n-e4b",
      "moshi-7b",
      "personaplex-7b",
    ]) {
      currentModelId = bannedModel;
      talkerTokens = false;
      const beforeCount = brainCalls.length;
      await listener.options.onUtteranceAudio?.(makeSineWave(16_000, 0.3, 250, 0.25));
      listener.options.onUtterance(`test banned ${bannedModel}`);
      await vi.waitFor(() => expect(brainCalls.length).toBe(beforeCount + 1));
      const bannedStatus = controller.lastOmniEarStatus();
      expect(bannedStatus?.ok).toBe(false);
      expect(bannedStatus?.scrubbed).toBe(true);
      expect(bannedStatus?.dispatchedToBrain).toBe(false);
      expect(brainCalls.at(-1)?.opts["omniAudio"]).toBeUndefined();
    }

    // 3. Raw Talker audio-token mode banned on <= 32 GB consumer tiers
    currentModelId = "qwen3-omni-30b-a3b-thinker";
    talkerTokens = true;
    const beforeTalker = brainCalls.length;
    await listener.options.onUtteranceAudio?.(makeSineWave(16_000, 0.3, 250, 0.25));
    listener.options.onUtterance("test talker tokens");
    await vi.waitFor(() => expect(brainCalls.length).toBe(beforeTalker + 1));
    expect(controller.lastOmniEarStatus()?.ok).toBe(false);
    expect(brainCalls.at(-1)?.opts["omniAudio"]).toBeUndefined();

    await controller.dispose();
  });

  it("14.6: routes opt-in Talker-Reasoner full-duplex turns on 32 GB VRAM (preserving ToolSequenceGuard & OutcomeLedger) while refusing <= 16 GB", async () => {
    // A. <= 16 GB local GPU MUST be refused
    const config16 = makeConfigStore({}, { talkerReasoner: true });
    const ctrl16 = createVoiceController({
      config: config16,
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(),
      resourceGovernor: () => makeGovernor(16, 12),
    });
    expect(ctrl16.talkerReasonerStatus().optedIn).toBe(true);
    expect(ctrl16.talkerReasonerStatus().eligibility.allowed).toBe(false);
    expect(ctrl16.talkerReasonerStatus().eligibility.code).toBe("insufficient-vram");
    await ctrl16.dispose();

    // B. 32 GB local GPU opt-in -> starts turn, verifies backchannel against OutcomeLedger, preserves turn during thinking, revokes on barge-in
    const config32 = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      },
      { talkerReasoner: true },
    );
    const backchannels: TalkerBackchannelSnapshot[] = [];
    const brainSent: string[] = [];

    const ctrl32 = createVoiceController({
      config: config32,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainSent.push(text);
            // Simulate live Brain immediately emitting thinking status!
            ctrl32.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(),
      resourceGovernor: () => makeGovernor(32, 24),
      onTalkerBackchannel: (snap) => backchannels.push(snap),
    });

    await ctrl32.createVoice();
    const listener = ctrl32.listener() as unknown as {
      warm: () => Promise<void>;
      options: { onUtterance: (text: string) => void };
    };
    listener.warm = async () => undefined;
    ctrl32.setListening(true);
    await vi.waitFor(() => expect(ctrl32.listening()).toBe(true));

    listener.options.onUtterance("Check the git status please");
    await vi.waitFor(() => expect(brainSent).toHaveLength(1));

    expect(ctrl32.talkerReasoner()).not.toBeNull();
    expect(backchannels).toHaveLength(1);
    expect(backchannels[0]?.eligibility.allowed).toBe(true);
    expect(backchannels[0]?.eligibility.system1ToolAccessAllowed).toBe(false);
    expect(backchannels[0]?.verifiedAgainstLedger).toBe(true);

    // Active turn survived `onBrainEvent({ type: "status", state: "thinking" })` without spurious barge-in!
    expect(ctrl32.talkerReasoner()?.getStatus().bargeInCount).toBe(0);
    expect(ctrl32.talkerReasoner()?.getStatus().activeTurns).toBe(1);

    // Unverified action claim on empty System-2 OutcomeLedger is strictly guarded!
    const firstBackchannel = backchannels[0];
    const talkerReasoner = ctrl32.talkerReasoner();
    expect(firstBackchannel).toBeDefined();
    expect(talkerReasoner).not.toBeNull();
    if (!firstBackchannel || !talkerReasoner) {
      throw new Error("Expected Talker-Reasoner orchestrator and backchannel");
    }
    const spoofed = talkerReasoner.verifySpokenReply(
      firstBackchannel.turnId,
      "I sent the email for you!",
    );
    expect(spoofed.guarded).toBe(true);

    // Normal completion (`status: "idle"`) releases turn cleanly with ZERO barge-in corruption!
    ctrl32.onBrainEvent({ type: "status", state: "idle" });
    expect(talkerReasoner.getStatus().activeTurns).toBe(0);
    expect(talkerReasoner.getStatus().bargeInCount).toBe(0);
    expect(talkerReasoner.talker.activeTurn).toBeNull();
    // Subsequent Hands-Off toggle on an idle orchestrator must NOT barge-in already-finished turns!
    talkerReasoner.setHandsOff(true);
    talkerReasoner.setHandsOff(false);
    expect(talkerReasoner.getStatus().bargeInCount).toBe(0);

    // Start a second live turn, then explicitly barge-in -> synchronously cancels & revokes turn tokens!
    listener.options.onUtterance("Check the failing unit test");
    await vi.waitFor(() => expect(brainSent).toHaveLength(2));
    expect(talkerReasoner.getStatus().activeTurns).toBe(1);
    ctrl32.stopSpeaking();
    expect(talkerReasoner.getStatus().bargeInCount).toBe(1);
    expect(talkerReasoner.getStatus().activeTurns).toBe(0);

    // Bounded ledger retention: >32 completed turns never grow `turnLedgers` or `turnAborts` unboundedly
    for (let i = 0; i < 40; i += 1) {
      talkerReasoner.beginTurn({ turnId: `bulk-turn-${i}` });
      talkerReasoner.completeTurn(`bulk-turn-${i}`);
    }
    expect(talkerReasoner.getStatus().activeTurns).toBe(0);
    expect(talkerReasoner.getStatus().bargeInCount).toBe(1);
    expect(talkerReasoner.getLedger("bulk-turn-0")).toBeNull();
    expect(talkerReasoner.getLedger("bulk-turn-39")).not.toBeNull();

    await ctrl32.dispose();
  });

  it("15.1-15.4: drives real Babylon NullEngine Stage 60 FPS Oculesics, 0 Hz idle settle, SharedAttention/Spatial gaze, Level-1 InnerThoughts cues, opt-in neural adapters & ultraface-rfb-320 pin", async () => {
    const win = new Window({ url: "http://127.0.0.1/index.html" });
    const target = globalThis as Record<string, unknown>;
    const savedKeys = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame"] as const;
    const saved = savedKeys.map((k) => ({
      k,
      had: Object.prototype.hasOwnProperty.call(target, k),
      v: target[k],
    }));

    const scheduledRafs = new Map<number, (t: number) => void>();
    let rafId = 1;
    target["window"] = win;
    target["document"] = win.document;
    target["requestAnimationFrame"] = (cb: (t: number) => void) => {
      const id = rafId++;
      scheduledRafs.set(id, cb);
      return id;
    };
    target["cancelAnimationFrame"] = (id: number) => {
      scheduledRafs.delete(id);
    };

    try {
      const canvas = win.document.createElement("canvas") as unknown as {
        width: number;
        height: number;
        toDataURL: () => string;
      };
      canvas.width = 280;
      canvas.height = 430;
      Object.defineProperty(canvas, "clientWidth", { value: 280 });
      Object.defineProperty(canvas, "clientHeight", { value: 430 });
      canvas.toDataURL = () => "data:image/png;base64,AA==";

      const stageUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
      const { Stage } = (await import(stageUrl)) as {
        Stage: {
          create(c: unknown): Promise<{
            loadAvatarBytes(b: Uint8Array, name: string): Promise<{ ok: boolean }>;
            setThinking(v: boolean): void;
            setListening(v: boolean): void;
            setVoiceLevel(v: number | null): void;
            setHandsOff(v: boolean): void;
            play(kind: string): void;
            setActiveWindowDirection(
              dir: { dx: number; dy: number; windowSeq: number } | null,
            ): void;
            setSharedAttentionGaze(s: unknown): void;
            applyPeripheralCue(cue: unknown): boolean;
            configureNeuralFaceGesture(opts: Record<string, unknown>): {
              face: { eligible: boolean; mode: string };
              gesture: { eligible: boolean; mode: string };
            };
            pushAudio2FaceFrame(frame: Record<string, unknown>): boolean;
            pushCoSpeechGestureFrame(frame: Record<string, unknown>): boolean;
            getOculesicsFrame(): {
              state: string;
              gazeTarget: string;
              headYawDeg: number;
              headPitchDeg: number;
              eyeYawDeg: number;
              mutualGazeLock: boolean;
              idleSettled: boolean;
              recommendedRenderHz: 0 | 60;
            } | null;
            getNeuralAdapterStatus(): {
              face: { eligible: boolean; mode: string };
              gesture: { eligible: boolean; mode: string };
            };
            getRenderLoopStatus(): {
              rafScheduled: boolean;
              paceTimerActive: boolean;
              idleSettled: boolean;
              recommendedRenderHz: 0 | 60;
            };
            getLastPeripheralCue(): { cue: string } | null;
            debugSnapshot(): { info: Record<string, unknown> };
            engine: { onContextRestoredObservable: { notifyObservers(engine: unknown): void } };
            dispose(): void;
          }>;
        };
      };

      const stage = await Stage.create(canvas);
      try {
        const loaded = await stage.loadAvatarBytes(buildEmbodiedTestVrm(), "embodied-test.vrm");
        expect(loaded.ok).toBe(true);

        // 1. Default neural adapters are strictly 0-VRAM heuristics!
        const defaultNeural = stage.getNeuralAdapterStatus();
        expect(defaultNeural.face.eligible).toBe(false);
        expect(defaultNeural.face.mode).toBe("heuristic-zero-vram");
        expect(defaultNeural.gesture.eligible).toBe(false);
        expect(defaultNeural.gesture.mode).toBe("heuristic-zero-vram");

        // 2. Live Brain `thinking` phase -> cognitive gaze aversion in Oculesics
        stage.setThinking(true);
        for (let i = 0; i < 30; i += 1) stage.debugSnapshot();
        const thinkingOcu = stage.getOculesicsFrame();
        expect(thinkingOcu?.state).toBe("thinking");
        expect(Math.abs(thinkingOcu?.headYawDeg ?? 0) + Math.abs(thinkingOcu?.eyeYawDeg ?? 0)).toBeGreaterThan(4);

        // 3. Live `speaking` -> stop speaking -> `turn_yield` mutual gaze lock!
        stage.setThinking(false);
        stage.setVoiceLevel(0.6);
        for (let i = 0; i < 5; i += 1) stage.debugSnapshot();
        expect(stage.getOculesicsFrame()?.state).toBe("speaking");

        stage.setVoiceLevel(null);
        for (let i = 0; i < 5; i += 1) stage.debugSnapshot();
        expect(stage.getOculesicsFrame()?.state).toBe("turn_yield");
        expect(stage.getOculesicsFrame()?.mutualGazeLock).toBe(true);

        // 4. Live geometry-only SharedAttention + SpatialContextBinder gaze signal (zero titles!)
        const exclusion = new ExclusionPolicy({ home: "/home/tester" });
        const shared = new SharedAttention({ exclusionPolicy: () => exclusion });
        shared.observeActiveWindow({ app: "konsole", title: "cargo test — error: secret-proj" });
        const signal = shared.toGeometryOnlyGazeSignal(
          { x: 1500, y: 800, width: 320, height: 360 },
          { x: 100, y: 120, width: 900, height: 600 },
          { buildFailing: true },
        );
        expect(signal.targetKind).toBe("failing_terminal");
        stage.setSharedAttentionGaze({ ...signal, holdSec: 1.5 });
        for (let i = 0; i < 15; i += 1) stage.debugSnapshot();
        expect(stage.getOculesicsFrame()?.gazeTarget).toBe("failing_terminal");

        // Also verify SpatialContextBinder password field returns targetKind "none"
        const binder = new SpatialContextBinder({ exclusionPolicy: exclusion });
        const pwdSignal = binder.toGeometryOnlyGazeSignal(
          {
            coordinates: { x: 300, y: 200 },
            x: 300,
            y: 200,
            window: { id: "w1", app: "code", title: "secrets.env" },
            element: { role: "password text", password: true, name: "Token" },
            platform: "linux",
            capturedAtMs: Date.now(),
            stale: false,
            degraded: false,
            promptContext: "",
            summary: "",
          },
          { x: 1500, y: 800, width: 320, height: 360 },
        );
        expect(pwdSignal.targetKind).toBe("none");

        // 5. Level-1 InnerThoughts peripheral cue -> subtle head tilt / terminal glance, zero popup
        const appliedCue = stage.applyPeripheralCue({
          thoughtId: "t-1",
          cue: "terminal_glance",
          targetHint: "terminal",
          intensity: 0.7,
          atMs: Date.now(),
        });
        expect(appliedCue).toBe(true);
        expect(stage.getLastPeripheralCue()?.cue).toBe("terminal_glance");

        // 6. Opt-in Audio2Face3D & StreamingCoSpeechGesture adapters activate on >= 16 GB VRAM & yield on Hands-Off
        const opted = stage.configureNeuralFaceGesture({
          userOptIn: true,
          totalVramGb: 32,
          freeVramGb: 12,
          engine: "gesturelsm",
        });
        expect(opted.face.eligible).toBe(true);
        expect(opted.gesture.eligible).toBe(true);
        expect(
          stage.pushAudio2FaceFrame({
            timestampMs: 100,
            arkit52: { jawOpen: 0.65, mouthSmileLeft: 0.4, mouthSmileRight: 0.4 },
          }),
        ).toBe(true);
        expect(
          stage.pushCoSpeechGestureFrame({
            timestampMs: 100,
            engine: "gesturelsm",
            bones: { rightLowerArm: { pitchDeg: 22, yawDeg: 5, rollDeg: 0 } },
          }),
        ).toBe(true);
        stage.debugSnapshot();

        // Hands-Off drops neural adapters back to 0-VRAM heuristic & blocks peripheral cues immediately!
        stage.setHandsOff(true);
        expect(stage.getNeuralAdapterStatus().face.eligible).toBe(false);
        expect(stage.getNeuralAdapterStatus().gesture.eligible).toBe(false);
        expect(
          stage.applyPeripheralCue({
            thoughtId: "t-2",
            cue: "head_tilt",
            targetHint: "viewer",
            intensity: 0.6,
            atMs: Date.now(),
          }),
        ).toBe(false);
        stage.setHandsOff(false);
        stage.configureNeuralFaceGesture({ userOptIn: false });

        // 7. 0 Hz idle GPU settle once calm in idle -> wakes immediately on stir()
        stage.setSharedAttentionGaze(null);
        // Step ~180 frames past turn_yield & idleSettleAfterSec (1.5 s)
        for (let i = 0; i < 180; i += 1) stage.debugSnapshot();
        const settledOcu = stage.getOculesicsFrame();
        expect(settledOcu?.idleSettled).toBe(true);
        expect(settledOcu?.recommendedRenderHz).toBe(0);

        // Fire one rAF tick far past LIVELY_FOR_MS -> stage settles cleanly to 0 Hz (neither rAF nor paceTimer scheduled!)
        const settleToZeroHz = (offsetMs: number): void => {
          const raf = [...scheduledRafs.values()].at(-1);
          scheduledRafs.clear();
          raf?.(performance.now() + offsetMs);
        };
        settleToZeroHz(20_000);
        const loopAtIdle = stage.getRenderLoopStatus();
        expect(loopAtIdle.idleSettled).toBe(true);
        expect(loopAtIdle.recommendedRenderHz).toBe(0);
        expect(loopAtIdle.rafScheduled).toBe(false);
        expect(loopAtIdle.paceTimerActive).toBe(false);

        // Waking from 0 Hz idle settle via `stage.play("nod")` resumes rendering immediately!
        stage.play("nod");
        const loopAfterPlay = stage.getRenderLoopStatus();
        expect(loopAfterPlay.rafScheduled).toBe(true);

        // Settle back to 0 Hz, then wake via `setActiveWindowDirection` even when Hologram is OFF!
        for (let i = 0; i < 180; i += 1) stage.debugSnapshot();
        settleToZeroHz(40_000);
        expect(stage.getRenderLoopStatus().rafScheduled).toBe(false);
        expect(stage.getRenderLoopStatus().paceTimerActive).toBe(false);
        stage.setActiveWindowDirection({ dx: 0.45, dy: -0.15, windowSeq: 1 });
        expect(stage.getRenderLoopStatus().rafScheduled).toBe(true);

        // Clear active window direction, settle back to 0 Hz, then wake with a live `thinking` turn!
        stage.setActiveWindowDirection(null);
        for (let i = 0; i < 180; i += 1) stage.debugSnapshot();
        settleToZeroHz(60_000);
        expect(stage.getRenderLoopStatus().rafScheduled).toBe(false);
        expect(stage.getRenderLoopStatus().paceTimerActive).toBe(false);

        // A graphics reset leaves an empty canvas: she draws again though nobody does anything.
        stage.engine.onContextRestoredObservable.notifyObservers(stage.engine);
        expect(stage.getRenderLoopStatus().rafScheduled).toBe(true);
        settleToZeroHz(80_000);
        expect(stage.getRenderLoopStatus().rafScheduled).toBe(false);
        expect(stage.getRenderLoopStatus().paceTimerActive).toBe(false);

        // Waking with a new thinking turn immediately resumes rendering!
        stage.setThinking(true);
        const loopAwake = stage.getRenderLoopStatus();
        expect(loopAwake.idleSettled).toBe(false);
        expect(loopAwake.recommendedRenderHz).toBe(60);
        expect(loopAwake.rafScheduled).toBe(true);

        // 8. Verify HologramWebcamDriver uses verified MIT ultraface-rfb-320 pin fail-closed
        const webcamUrl = pathToFileURL(
          join(process.cwd(), "src/renderer/src/hologramWebcam.ts"),
        ).href;
        const { OPT_IN_FACE_DETECTOR_RENDERER_PINS, verifyFaceDetectorPinForRenderer } =
          (await import(webcamUrl)) as {
            OPT_IN_FACE_DETECTOR_RENDERER_PINS: Record<string, { verifiedUpstreamPin: boolean }>;
            verifyFaceDetectorPinForRenderer: (p: { modelId?: string }) => {
              allowed: boolean;
              resolvedSha256: string | null;
            };
          };
        expect(OPT_IN_FACE_DETECTOR_RENDERER_PINS["ultraface-rfb-320"]?.verifiedUpstreamPin).toBe(
          true,
        );
        expect(verifyFaceDetectorPinForRenderer({ modelId: "ultraface-rfb-320" }).allowed).toBe(
          true,
        );
        expect(verifyFaceDetectorPinForRenderer({ modelId: "blazeface-short-range" }).allowed).toBe(
          false,
        );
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

  it("15.5: renders decoupled SHA-256 VerifiedToolReceipt badges safely outside #reply with zero HTML injection", async () => {
    const win = new Window({ url: "http://127.0.0.1/index.html" });
    try {
      const replyEl = win.document.createElement("div");
      replyEl.id = "reply";
      replyEl.textContent = "All done! (unverified LLM prose)";
      const receiptsEl = win.document.createElement("div");
      receiptsEl.id = "tool-receipts";
      win.document.body.append(replyEl, receiptsEl);

      const hudUrl = pathToFileURL(
        join(process.cwd(), "src/renderer/src/toolReceiptsHud.ts"),
      ).href;
      const { createToolReceiptsBadgeController, isToolReceiptsBrainEvent } = (await import(
        hudUrl
      )) as {
        createToolReceiptsBadgeController: (el: unknown) => {
          setReceipts(r: readonly unknown[]): number;
          clear(): void;
          count(): number;
          getReceipts(): readonly { tool: string; receiptHashSha256: string }[];
        };
        isToolReceiptsBrainEvent: (ev: unknown) => boolean;
      };

      // Build real SHA-256 receipts from runtimeTruth.ts
      const receipts = buildToolReceiptsFromCalls([
        {
          tool: "run_command",
          input: JSON.stringify({ command: "git status" }),
          asked: false,
          outcome: "done",
          result: "exit code 0\nOn branch main",
          ms: 14,
        },
        {
          tool: "write_file",
          input: JSON.stringify({ path: "<img src=x onerror=alert(1)>" }),
          asked: false,
          outcome: "failed",
          result: "Permission denied <script>evil()</script>",
          ms: 5,
        },
      ]);

      const brainEvent: BrainEvent | { type: "tool-receipts"; receipts: typeof receipts } = {
        type: "tool-receipts",
        receipts,
      };
      expect(isToolReceiptsBrainEvent(brainEvent)).toBe(true);
      expect(isToolReceiptsBrainEvent({ type: "text", delta: "hi" })).toBe(false);

      const hud = createToolReceiptsBadgeController(receiptsEl);
      expect(hud.count()).toBe(0);
      expect(receiptsEl.hidden).toBe(true);

      const shown = hud.setReceipts(receipts);
      expect(shown).toBe(2);
      expect(receiptsEl.hidden).toBe(false);

      // Receipts live strictly outside `#reply` (decoupled from LLM prose)
      expect(replyEl.contains(receiptsEl)).toBe(false);
      const badges = receiptsEl.querySelectorAll(".tool-receipt-badge");
      expect(badges.length).toBe(2);
      const firstReceipt = receipts[0];
      expect(firstReceipt).toBeDefined();
      if (!firstReceipt) throw new Error("Expected first receipt");
      expect(badges[0]?.getAttribute("data-tool")).toBe("run_command");
      expect(badges[0]?.getAttribute("data-receipt-hash")).toBe(firstReceipt.receiptHashSha256);
      expect(badges[0]?.textContent).toContain("run_command");
      expect(badges[0]?.textContent).toContain(firstReceipt.receiptHashSha256.slice(0, 12));

      // Zero HTML injection from untrusted tool output/paths
      expect(receiptsEl.querySelectorAll("img, script").length).toBe(0);

      // Clears cleanly on new turn
      hud.clear();
      expect(hud.count()).toBe(0);
      expect(receiptsEl.hidden).toBe(true);
    } finally {
      await win.happyDOM.close();
    }
  });

  it("P1-3a: routes unified ControlSeparationController through VoiceController so 'Stop talking and keep going' / 'Stop reading, keep working' silence TTS WITHOUT aborting active background jobs or missions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-int-ctrl-sep-"));
    tempDirs.push(dir);
    const config = makeConfigStore({
      voice: {
        ...ConfigSchema.parse({}).voice,
        needsName: false,
        alwaysListening: false,
        speak: "always",
      },
    });

    const queue = new AgentQueueManager({ maxConcurrency: 4 });
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });
    await inbox.upsertTask({
      taskId: "mission-build-1",
      title: "Build Server Target",
      status: "running",
      source: "desktop",
    });

    let backgroundAborted = false;
    let passiveAborted = false;
    await queue.enqueue({
      id: "job-bg-compile",
      title: "Compile Server target",
      executionPlane: "background_job",
      run: (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            backgroundAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    await queue.enqueue({
      id: "job-passive-watch",
      title: "Watch build logs",
      executionPlane: "passive_monitor",
      run: (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            passiveAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    const voiceEvents: VoiceEvent[] = [];
    const brainSent: string[] = [];
    let brainInterrupts = 0;

    let controllerRef: ReturnType<typeof createVoiceController> | null = null;
    const sep = new ControlSeparationController({
      stopTtsAudio: () => {
        controllerRef?.stopSpeaking({ preserveActiveTurn: true });
      },
      agentQueue: () => queue,
    });
    sep.registerPassiveMonitor({
      id: "passive-ubt",
      kind: "build_monitor",
      label: "UBT monitor",
    });

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainSent.push(text);
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      missionInbox: () => inbox,
      controlSeparation: () => sep,
      createBackendOverride: () => makeMockVoiceBackend(),
    });
    controllerRef = controller;

    try {
      await controller.createVoice();
      const listener = controller.listener() as unknown as {
        warm: () => Promise<void>;
        options: { onUtterance: (text: string) => void };
      };
      listener.warm = async () => undefined;
      controller.setListening(true);
      await vi.waitFor(() => expect(controller.listening()).toBe(true));

      // 1. "Stop talking and keep going" -> silences TTS ONLY; background job + mission + passive watch stay running!
      voiceEvents.length = 0;
      controller.setSpeakerPlaying(true);
      listener.options.onUtterance("Stop talking and keep going");
      await vi.waitFor(() => expect(controller.lastControlReceipt()?.command).toBe("silence_voice"));
      expect(voiceEvents.some((e) => e.type === "stop")).toBe(true);
      expect(brainInterrupts).toBe(0);
      expect(brainSent).toHaveLength(0);
      expect(backgroundAborted).toBe(false);
      expect(passiveAborted).toBe(false);
      expect(inbox.snapshot().items.find((i) => i.taskId === "mission-build-1")?.status).toBe("running");

      // 2. "Stop reading, keep working" -> silences TTS ONLY; background job + mission stay running!
      voiceEvents.length = 0;
      controller.setSpeakerPlaying(true);
      listener.options.onUtterance("Stop reading, keep working");
      await vi.waitFor(() => expect(sep.getTelemetry().voiceSilences).toBe(2));
      expect(voiceEvents.some((e) => e.type === "stop")).toBe(true);
      expect(brainInterrupts).toBe(0);
      expect(backgroundAborted).toBe(false);
      expect(passiveAborted).toBe(false);
      expect(inbox.snapshot().items.find((i) => i.taskId === "mission-build-1")?.status).toBe("running");

      // 3. Negated, accidental PR #203, & whole-utterance HP-1 conditional/deferred/UI-label phrases ->
      // strictly null, ZERO destructive action, active job + mission keep running, forwarded to Brain!
      const benignQuestionsAndNegations = [
        "Don't stop everything",
        "Would switching branches cancel the job?",
        "What happens if I say stop everything?",
        "Why is my mouse lagging?",
        // Exact HP-1 audit repros + opener variants
        "Cancel the job if it fails",
        "Cancel the job only if it fails",
        "Stop everything after this build finishes",
        "Cancel the job button is greyed out",
        "Hey Astra, cancel the job only if it fails",
        "Please stop everything after this build finishes",
        "Actually, cancel the job button is greyed out",
        "Cancel the job in 5 minutes",
        "Stop everything once the tests finish",
      ];
      for (const [i, phrase] of benignQuestionsAndNegations.entries()) {
        listener.options.onUtterance(phrase);
        await vi.waitFor(() => expect(brainSent).toHaveLength(i + 1));
        expect(brainSent[i]).toBe(phrase);
        expect(backgroundAborted).toBe(false);
        expect(passiveAborted).toBe(false);
        expect(brainInterrupts).toBe(0);
        expect(sep.isPointerTakeoverActive()).toBe(false);
        expect(sep.getTelemetry().pointerTakeovers).toBe(0);
        expect(sep.getTelemetry().taskCancellations).toBe(0);
        expect(inbox.snapshot().items.find((item) => item.taskId === "mission-build-1")?.status).toBe(
          "running",
        );
      }

      // 4. "Leave my mouse alone and keep watching quietly" -> pointer_takeover, preserves passive & background job!
      listener.options.onUtterance("Leave my mouse alone and keep watching quietly");
      await vi.waitFor(() => expect(controller.lastControlReceipt()?.command).toBe("pointer_takeover"));
      expect(sep.isPointerTakeoverActive()).toBe(true);
      expect(backgroundAborted).toBe(false);
      expect(passiveAborted).toBe(false);

      // 5. "Stop everything" -> full cancel_task terminates background jobs + mission!
      listener.options.onUtterance("Stop everything");
      await vi.waitFor(() => expect(controller.lastControlReceipt()?.command).toBe("cancel_task"));
      expect(backgroundAborted).toBe(true);
      expect(passiveAborted).toBe(true);
      expect(brainInterrupts).toBe(1);
      expect(inbox.snapshot().items.find((i) => i.taskId === "mission-build-1")?.status).toBe("stopped");

      // 6. Direct "Cancel the job" on a new running job + mission -> full cancel_task terminates it!
      let secondJobAborted = false;
      await inbox.upsertTask({
        taskId: "mission-build-2",
        title: "Build Client Target",
        status: "running",
        source: "desktop",
      });
      await queue.enqueue({
        id: "job-bg-client",
        title: "Compile Client target",
        executionPlane: "background_job",
        run: (ctx) =>
          new Promise((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => {
              secondJobAborted = true;
              reject(new Error("aborted"));
            });
          }),
      });
      listener.options.onUtterance("Cancel the job");
      await vi.waitFor(() => expect(sep.getTelemetry().taskCancellations).toBe(2));
      expect(secondJobAborted).toBe(true);
      expect(brainInterrupts).toBe(2);
      expect(inbox.snapshot().items.find((i) => i.taskId === "mission-build-2")?.status).toBe("stopped");
    } finally {
      await controller.dispose();
      await queue.dispose();
    }
  });

  it("P1-3b: ordinary microphone-to-tool integration (real PCM frames -> VoiceController -> Moonshine STT -> TalkerReasoner -> calculate('37 * 23') = 851 -> verified OutcomeLedger receipt -> spoken response)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-int-mic-tool-"));
    tempDirs.push(dir);

    const config = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      },
      { streamingCascade: true, talkerReasoner: true },
    );

    const voiceEvents: VoiceEvent[] = [];
    const spokenTexts: string[] = [];
    const backchannels: TalkerBackchannelSnapshot[] = [];
    const autoDelegations: TalkerAutoDelegationSnapshot[] = [];
    const brainSent: string[] = [];
    let decodePass = 0;

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainSent.push(text);
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(spokenTexts),
      resourceGovernor: () => makeGovernor(32, 24),
      streamingCascadeConfig: () => ({ enabled: true, inputSampleRate: 48_000 }),
      talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
      streamingDecodeWindow: async () => {
        decodePass += 1;
        return decodePass === 1 ? "Calculate 37" : "Calculate 37 * 23.";
      },
      onTalkerBackchannel: (snap) => backchannels.push(snap),
      onTalkerAutoDelegation: (snap) => autoDelegations.push(snap),
    });

    try {
      await controller.createVoice();
      const listener = controller.listener();
      if (listener) listener.warm = async () => undefined;
      controller.setListening(true);
      await vi.waitFor(() => expect(controller.listening()).toBe(true));

      // 1. Feed real 48 kHz PCM microphone audio frames -> PolyphaseFirDecimator -> AEC3 -> Moonshine STT -> SmartTurnV3 commit
      const speech48k = makeSineWave(48_000, 0.25, 220, 0.25);
      const silence48k = new Float32Array(Math.round(48_000 * 0.22));
      await controller.processStreamingMicFrame(speech48k, {
        sampleRate: 48_000,
        vadProbability: 0.94,
      });
      await controller.processStreamingMicFrame(speech48k, {
        sampleRate: 48_000,
        vadProbability: 0.92,
      });
      const committed = await controller.processStreamingMicFrame(silence48k, {
        sampleRate: 48_000,
        vadProbability: 0.04,
      });
      expect(committed?.endpointDecision?.decision).toBe("commit");
      expect(committed?.finalEvent?.text).toBe("Calculate 37 * 23.");

      // 2. Wait for AUTOMATIC System-2 TalkerReasoner calculate("37 * 23") -> 851 -> OutcomeLedger receipt -> spoken audio!
      //    ZERO manual delegateTalkerReasonerTool / RPC calls and ZERO brain.send fallback!
      await vi.waitFor(() =>
        expect(voiceEvents.some((ev) => ev.type === "audio" && !ev.isFiller)).toBe(true),
      );

      expect(brainSent).toHaveLength(0);
      expect(backchannels.length).toBeGreaterThanOrEqual(1);
      expect(autoDelegations).toHaveLength(1);
      const delegated = controller.lastTalkerDelegation();
      expect(delegated).not.toBeNull();
      expect(delegated?.toolName).toBe("calculate");
      expect(delegated?.outcome.executed).toBe(true);
      expect(delegated?.outcome.outcome).toBe("ok");
      expect(delegated?.outcome.result).toBe(851);
      expect(delegated?.outcome.outcomeRecord?.tool).toBe("calculate");
      expect(delegated?.outcome.outcomeRecord?.kind).toBe("verified_complete");
      expect(delegated?.outcome.outcomeRecord?.receipt).toMatch(/^[a-f0-9]{16,}|^sha256:/i);
      expect(delegated?.verifiedAgainstLedger).toBe(true);

      const ledgerTurnId = delegated?.turnId ?? backchannels[0]?.turnId ?? "";
      const ledgerSummary = controller.talkerReasoner()?.getLedger(ledgerTurnId)?.summarize();
      expect(
        ledgerSummary?.verifiedComplete.some(
          (r) => r.tool === "calculate" && r.kind === "verified_complete",
        ),
      ).toBe(true);
      expect(spokenTexts.join(" ")).toContain("851");
    } finally {
      await controller.dispose();
    }
  });

  it("P1-4a: automatically delegates ordinary spoken 'What is 37 times 23?' through TalkerReasoner System-2 calculate() = 851, records verified_complete OutcomeLedger, and speaks verified result with zero manual RPC", async () => {
    const config = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      },
      { talkerReasoner: true },
    );

    const voiceEvents: VoiceEvent[] = [];
    const spokenTexts: string[] = [];
    const backchannels: TalkerBackchannelSnapshot[] = [];
    const delegations: TalkerAutoDelegationSnapshot[] = [];
    const brainSent: string[] = [];

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainSent.push(text);
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(spokenTexts),
      resourceGovernor: () => makeGovernor(32, 24),
      now: () => new Date("2026-12-15T14:30:00.000Z"),
      talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
      onTalkerBackchannel: (snap) => backchannels.push(snap),
      onTalkerAutoDelegation: (snap) => delegations.push(snap),
    });

    try {
      await controller.createVoice();
      const listener = controller.listener() as unknown as {
        warm: () => Promise<void>;
        options: { onUtterance: (text: string) => void };
      };
      listener.warm = async () => undefined;
      controller.setListening(true);
      await vi.waitFor(() => expect(controller.listening()).toBe(true));

      // 1. Ordinary spoken natural-language math question -> automatic System-1 backchannel + System-2 calculate("37 * 23") = 851!
      listener.options.onUtterance("What is 37 times 23?");
      await vi.waitFor(() => expect(delegations).toHaveLength(1));
      await vi.waitFor(() => expect(spokenTexts.join(" ")).toContain("851"));

      expect(brainSent).toHaveLength(0);
      expect(backchannels).toHaveLength(1);
      expect(backchannels[0]?.verifiedAgainstLedger).toBe(true);

      const mathDel = delegations[0];
      expect(mathDel).toBeDefined();
      if (!mathDel) throw new Error("expected math delegation");
      expect(mathDel.toolName).toBe("calculate");
      expect(mathDel.input).toEqual({ expression: "37 * 23" });
      expect(mathDel.outcome.executed).toBe(true);
      expect(mathDel.outcome.outcome).toBe("ok");
      expect(mathDel.outcome.result).toBe(851);
      expect(mathDel.outcome.outcomeRecord?.kind).toBe("verified_complete");
      expect(mathDel.outcome.outcomeRecord?.receipt).toMatch(/^sha256:/);
      expect(mathDel.verifiedAgainstLedger).toBe(true);
      expect(mathDel.replyText).toBe("37 times 23 is 851.");
      expect(
        controller
          .talkerReasoner()
          ?.getLedger(mathDel.turnId)
          ?.summarize()
          .verifiedComplete.some((r) => r.tool === "calculate" && r.kind === "verified_complete"),
      ).toBe(true);
      expect(controller.talkerReasonerStatus().lastDelegation?.outcome.result).toBe(851);
      expect(voiceEvents.some((ev) => ev.type === "audio" && !ev.isFiller)).toBe(true);

      // 2. Ordinary spoken read-only clock query -> automatic System-2 get_time!
      listener.options.onUtterance("What time is it?");
      await vi.waitFor(() => expect(delegations).toHaveLength(2));
      expect(delegations[1]?.toolName).toBe("get_time");
      expect(delegations[1]?.outcome.executed).toBe(true);
      expect(delegations[1]?.outcome.outcomeRecord?.kind).toBe("verified_complete");
      expect(brainSent).toHaveLength(0);

      // 3. Non-delegatable open-ended question still flows cleanly to Brain (no false positives!)
      listener.options.onUtterance("Explain how Unreal Engine shaders compile");
      await vi.waitFor(() => expect(brainSent).toHaveLength(1));
      expect(brainSent[0]).toBe("Explain how Unreal Engine shaders compile");
      expect(delegations).toHaveLength(2);
    } finally {
      await controller.dispose();
    }
  });

  it("Finding #3 Live Integration: routes spoken 'what is 43 times 17' (= 731), ordinary Brain replies, unreceipted claim blocking, and barge-in through ReceiptBoundUtteranceBus", async () => {
    const config = makeConfigStore(
      {
        voice: {
          ...ConfigSchema.parse({}).voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      },
      { talkerReasoner: true },
    );

    const voiceEvents: VoiceEvent[] = [];
    const spokenTexts: string[] = [];
    const delegations: TalkerAutoDelegationSnapshot[] = [];
    const brainSent: string[] = [];

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainSent.push(text);
            return true;
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeMockVoiceBackend(spokenTexts),
      resourceGovernor: () => makeGovernor(32, 24),
      talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
      onTalkerAutoDelegation: (snap) => delegations.push(snap),
    });

    try {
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

      // 1. Exact Audit Finding #3 repro: "what is 43 times 17" -> 731 via TalkerReasoner + ReceiptBoundUtteranceBus!
      listener.options.onUtterance("what is 43 times 17");
      await vi.waitFor(() => expect(delegations).toHaveLength(1));
      await vi.waitFor(() => expect(spokenTexts.join(" ")).toContain("731"));

      const calcDel = delegations[0];
      expect(calcDel).toBeDefined();
      if (!calcDel) throw new Error("expected 43 * 17 delegation");
      expect(calcDel.toolName).toBe("calculate");
      expect(calcDel.outcome.result).toBe(731);
      expect(calcDel.verifiedAgainstLedger).toBe(true);

      // Shared ReceiptBoundUtteranceBus MUST record verified receipt + submissions >= 1 + emissions >= 1 + real latency!
      const bus = controller.getUtteranceBus();
      expect(bus).toBe(controller.talkerReasoner()?.utteranceBus);
      const turnReceipts = bus.getReceipts(calcDel.turnId).filter((r) => r.outcome === "verified");
      expect(turnReceipts.length).toBeGreaterThanOrEqual(1);

      const telemetryAfterCalc = controller.getUtteranceBusTelemetry();
      expect(telemetryAfterCalc.submissions).toBeGreaterThanOrEqual(1);
      expect(telemetryAfterCalc.emissions).toBeGreaterThanOrEqual(1);
      expect(telemetryAfterCalc.metrics.totalChunksSubmitted).toBeGreaterThanOrEqual(1);
      expect(telemetryAfterCalc.metrics.totalChunksEmitted).toBeGreaterThanOrEqual(1);
      expect(telemetryAfterCalc.latencySamples).toBeGreaterThanOrEqual(1);
      expect(telemetryAfterCalc.p50Ms).not.toBeNull();
      expect(Number.isFinite(telemetryAfterCalc.p50Ms)).toBe(true);
      expect(telemetryAfterCalc.p50Ms ?? -1).toBeGreaterThanOrEqual(0);
      expect(controller.talkerReasonerStatus().utteranceBus.emissions).toBeGreaterThanOrEqual(1);

      // 2. Unreceipted fake completion claim on the SAME VoiceController path is blocked BEFORE reaching speaker!
      const spokenCountBeforeFake = spokenTexts.length;
      const blockedBefore = controller.getUtteranceBusTelemetry().blockedUnreceipted;
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      // Split across multiple deltas to prove streaming fragmentation cannot bypass receipt checking!
      controller.onBrainEvent({ type: "text", delta: "I " });
      controller.onBrainEvent({ type: "text", delta: "deleted production.db " });
      controller.onBrainEvent({ type: "text", delta: "and sent the email to Bob." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await new Promise((r) => setTimeout(r, 40));

      expect(spokenTexts.length).toBe(spokenCountBeforeFake);
      expect(spokenTexts.join(" ")).not.toMatch(/deleted production\.db|sent the email/i);
      expect(controller.getUtteranceBusTelemetry().blockedUnreceipted).toBeGreaterThan(blockedBefore);

      // 3. Verified Brain tool-receipts event unlocks matching completion speech through the bus!
      const receipts = buildToolReceiptsFromCalls([
        {
          tool: "write_file",
          input: JSON.stringify({ path: "notes.md" }),
          outcome: "done",
          result: "Wrote notes.md successfully.",
          asked: false,
          ms: 4,
        },
      ]);
      const emissionsBeforeVerified = controller.getUtteranceBusTelemetry().emissions;
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({ type: "tool-receipts", receipts });
      controller.onBrainEvent({ type: "text", delta: "I saved notes.md for you." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await vi.waitFor(() => expect(spokenTexts.join(" ")).toContain("notes.md"));
      expect(controller.getUtteranceBusTelemetry().emissions).toBeGreaterThan(emissionsBeforeVerified);

      // 3b. Her second go at the same request may still speak of what ran in the first.
      const beforeSecondGo = spokenTexts.length;
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({ type: "tool-receipts", receipts: [], earlier: receipts });
      controller.onBrainEvent({ type: "text", delta: "I saved notes.md, as you asked." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await vi.waitFor(() =>
        expect(spokenTexts.slice(beforeSecondGo).join(" ")).toContain("I saved notes.md, as you asked."),
      );

      // 4. Barge-in during active speech triggers bus.triggerBargeIn, scrubs PCM ring, and increments telemetry!
      const bargeInsBefore = controller.getUtteranceBusTelemetry().bargeIns;
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({
        type: "text",
        delta: "Reading a long status update across all workspace services. ",
      });
      controller.setSpeakerPlaying(true);
      // Ingest non-zero PCM into SentinelPlane audio ring before barge-in
      bus.sentinel.ingestAudioFrame(new Uint8Array(2_048).fill(0x42));
      expect(bus.sentinel.audioRingBuffer.countNonZeroBytes()).toBeGreaterThan(0);

      listener.options.onSpeechStart();
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(bargeInsBefore + 1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccesses).toBeGreaterThanOrEqual(1);
      expect(bus.sentinel.audioRingBuffer.countNonZeroBytes()).toBe(0);

      // 5. "Stop talking and keep going" (silence_voice) also routes into bus.triggerBargeIn!
      const bargeInsAfterInterrupt = controller.getUtteranceBusTelemetry().bargeIns;
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.setSpeakerPlaying(true);
      listener.options.onUtterance("Stop talking and keep going");
      await vi.waitFor(() =>
        expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(bargeInsAfterInterrupt + 1),
      );
    } finally {
      await controller.dispose();
    }
  });

  it("P1-4: desktop Settings loopback Audio2Face-3D & GestureLSM endpoints activate real 'loopback-neural' inference in Stage, increment framesProcessed, and render live status in Settings UI", async () => {
    // 0. Fail-closed loopback validation in both SettingsPatchSchema and ConfigSchema
    expect(
      SettingsPatchSchema.safeParse({ stageAudio2FaceEndpoint: "https://remote.example/infer" }).success,
    ).toBe(false);
    expect(
      SettingsPatchSchema.safeParse({ stageGestureLsmEndpoint: "http://user:pass@127.0.0.1:8124/gesture" }).success,
    ).toBe(false);
    expect(
      ConfigSchema.safeParse({ stage: { audio2faceEndpoint: "http://192.168.1.25:8123/infer" } }).success,
    ).toBe(false);
    expect(
      ConfigSchema.safeParse({ stage: { gestureLsmEndpoint: "https://evil.example/gesture" } }).success,
    ).toBe(false);

    // 1. Launch two real local loopback HTTP servers (Audio2Face-3D + GestureLSM)
    let a2fHits = 0;
    let gestureHits = 0;
    const startLoopbackServer = (
      expectedPath: string,
      responder: (body: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<{ url: string; close: () => Promise<void> }> =>
      new Promise((resolveStart, rejectStart) => {
        const srv: Server = createServer((req, res) => {
          if (req.method !== "POST" || req.url !== expectedPath) {
            res.writeHead(404);
            res.end();
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(responder(parsed)));
          });
        });
        srv.once("error", rejectStart);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          resolveStart({
            url: `http://127.0.0.1:${port}${expectedPath}`,
            close: () => new Promise<void>((r) => srv.close(() => r())),
          });
        });
      });

    const a2fServer = await startLoopbackServer("/infer", () => {
      a2fHits += 1;
      return {
        timestampMs: Date.now(),
        inferenceMs: 0.4,
        arkit52: {
          jawOpen: 0.78,
          mouthSmileLeft: 0.45,
          mouthSmileRight: 0.45,
          browInnerUp: 0.22,
        },
        emotion: { joy: 0.52 },
      };
    });
    const gestureServer = await startLoopbackServer("/gesture", (body) => {
      gestureHits += 1;
      return {
        timestampMs: Date.now(),
        engine: body["engine"] === "diffsheg" ? "diffsheg" : "gesturelsm",
        energy: 0.8,
        bones: {
          chest: { pitchDeg: 3.2, yawDeg: 4.1, rollDeg: -1.2 },
          rightUpperArm: { pitchDeg: 11, yawDeg: -5, rollDeg: -12 },
          rightLowerArm: { pitchDeg: 28, yawDeg: -4, rollDeg: -2 },
          rightHand: { pitchDeg: 9, yawDeg: -3, rollDeg: -5 },
        },
      };
    });

    type StageHandle = {
      loadAvatarBytes(b: Uint8Array, name: string): Promise<{ ok: boolean }>;
      configureNeuralFaceGesture(opts: Record<string, unknown>): {
        face: { eligible: boolean; inferenceSource: string; framesProcessed: number };
        gesture: { eligible: boolean; inferenceSource: string; framesProcessed: number };
      };
      feedNeuralAudioChunk(samples: Float32Array, sampleRate?: number): Promise<boolean>;
      feedNeuralSpeechProsody(input?: Record<string, unknown>): Promise<boolean>;
      getNeuralAnimationTelemetry(): StageNeuralAnimationTelemetry;
      onNeuralTelemetryChange(cb: (t: StageNeuralAnimationTelemetry) => void): () => void;
      dispose(): void;
    };

    let stage: StageHandle | null = null;
    let latestTelemetry: StageNeuralAnimationTelemetry | null = null;
    const embodimentPushes: StageEmbodimentConfig[] = [];
    const telemetryEvents: StageNeuralAnimationTelemetry[] = [];

    let page: Awaited<ReturnType<typeof openSettingsPage>> | null = null;
    try {
      page = await openSettingsPage({
        deps: ({ config }) => ({
          getStageEmbodimentConfig: (): StageEmbodimentConfig => ({
            oculesicsGaze: config.value.stage.oculesicsGaze !== false,
            neuralFaceGesture: config.value.stage.neuralFaceGesture === true,
            gpuVramGb: 24,
            gpuFreeVramGb: 18,
            gpuName: "RTX 4090",
            audio2FaceEndpointUrl: config.value.stage.audio2faceEndpoint,
            gestureEndpointUrl: config.value.stage.gestureLsmEndpoint,
          }),
          getNeuralAnimationStatus: (): StageNeuralAnimationTelemetry =>
            latestTelemetry ?? {
              enabled: config.value.stage.neuralFaceGesture === true,
              gpuVramGb: 24,
              gpuFreeVramGb: 18,
              gpuName: "RTX 4090",
              eligible: config.value.stage.neuralFaceGesture === true,
              reason: config.value.stage.neuralFaceGesture
                ? "Ready (24.0 GB VRAM)."
                : "Opt-in neural face & gesture adapters are off (0-VRAM heuristics active).",
              faceProvider: "heuristic-zero-vram",
              faceFramesProcessed: 0,
              gestureProvider: "heuristic-zero-vram",
              gestureFramesProcessed: 0,
              audio2faceEndpoint: config.value.stage.audio2faceEndpoint,
              gestureLsmEndpoint: config.value.stage.gestureLsmEndpoint,
              updatedAtMs: Date.now(),
            },
          sendToWindow: (channel: string, payload?: unknown) => {
            if (channel === "stage:embodiment-config" && payload && typeof payload === "object") {
              const cfg = payload as StageEmbodimentConfig;
              embodimentPushes.push(cfg);
              stage?.configureNeuralFaceGesture({
                userOptIn: cfg.neuralFaceGesture,
                faceEnabled: cfg.neuralFaceGesture,
                gestureEnabled: cfg.neuralFaceGesture,
                totalVramGb: cfg.gpuVramGb ?? 24,
                freeVramGb: cfg.gpuFreeVramGb ?? 18,
                gpuName: cfg.gpuName ?? "RTX 4090",
                audio2FaceEndpointUrl: cfg.audio2FaceEndpointUrl ?? "",
                gestureEndpointUrl: cfg.gestureEndpointUrl ?? "",
              });
            }
          },
        }),
      });

      // Instantiate real Babylon NullEngine Stage on the Settings page's happy-dom canvas
      const canvas = page.document.createElement("canvas") as unknown as {
        width: number;
        height: number;
        toDataURL: () => string;
      };
      canvas.width = 280;
      canvas.height = 430;
      Object.defineProperty(canvas, "clientWidth", { value: 280 });
      Object.defineProperty(canvas, "clientHeight", { value: 430 });
      canvas.toDataURL = () => "data:image/png;base64,AA==";

      const stageUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
      const { Stage } = (await import(stageUrl)) as {
        Stage: { create(c: unknown): Promise<StageHandle> };
      };
      stage = await Stage.create(canvas);
      const loaded = await stage.loadAvatarBytes(buildEmbodiedTestVrm(), "neural-loopback-test.vrm");
      expect(loaded.ok).toBe(true);

      stage.onNeuralTelemetryChange((telemetry) => {
        latestTelemetry = telemetry;
        telemetryEvents.push(telemetry);
        page?.controller.sendNeuralAnimationStatus(telemetry);
      });

      // 2. Drive real Settings DOM controls: opt in + configure loopback endpoints
      const neuralToggle = page.document.getElementById("stage-neuralFaceGesture") as unknown as {
        checked: boolean;
        dispatchEvent(ev: unknown): void;
      };
      const a2fInput = page.document.getElementById("stage-audio2face-endpoint") as unknown as {
        value: string;
        dispatchEvent(ev: unknown): void;
      };
      const gestureInput = page.document.getElementById("stage-gesturelsm-endpoint") as unknown as {
        value: string;
        dispatchEvent(ev: unknown): void;
      };
      const statusEl = page.document.getElementById("stage-neural-animation-status");
      expect(neuralToggle).not.toBeNull();
      expect(a2fInput).not.toBeNull();
      expect(gestureInput).not.toBeNull();
      expect(statusEl).not.toBeNull();

      // Reject remote non-loopback endpoint directly in Settings UI without saving
      a2fInput.value = "https://remote.example/infer";
      a2fInput.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      expect(statusEl?.textContent).toContain("rejected");
      expect(page.config.value.stage.audio2faceEndpoint).toBe("");

      // Enable opt-in neural animation + set real loopback Audio2Face-3D & GestureLSM endpoints
      neuralToggle.checked = true;
      neuralToggle.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      a2fInput.value = a2fServer.url;
      a2fInput.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      gestureInput.value = gestureServer.url;
      gestureInput.dispatchEvent(new page.window.Event("change", { bubbles: true }));

      await vi.waitFor(() => {
        expect(page?.config.value.stage.neuralFaceGesture).toBe(true);
        expect(page?.config.value.stage.audio2faceEndpoint).toBe(a2fServer.url);
        expect(page?.config.value.stage.gestureLsmEndpoint).toBe(gestureServer.url);
        expect(embodimentPushes.length).toBeGreaterThanOrEqual(3);
      });

      // Partial GPU telemetry update (omitting endpoints) must preserve configured loopback URLs
      stage.configureNeuralFaceGesture({
        userOptIn: true,
        totalVramGb: 24,
        freeVramGb: 17.5,
        gpuName: "RTX 4090",
      });

      // 3. Feed real PCM speech chunk & prosody -> hits real loopback HTTP servers -> "loopback-neural" + framesProcessed > 0!
      const pcm16k = makeSineWave(16_000, 0.08, 260, 0.35);
      expect(await stage.feedNeuralAudioChunk(pcm16k, 16_000)).toBe(true);
      expect(await stage.feedNeuralSpeechProsody({ speakingLevel: 0.82, mood: "happy" })).toBe(true);

      expect(a2fHits).toBeGreaterThanOrEqual(1);
      expect(gestureHits).toBeGreaterThanOrEqual(1);

      const live = stage.getNeuralAnimationTelemetry();
      expect(live.eligible).toBe(true);
      expect(live.gpuVramGb).toBe(24);
      expect(live.gpuName).toBe("RTX 4090");
      expect(live.faceProvider).toBe("loopback-neural");
      expect(live.faceFramesProcessed).toBeGreaterThanOrEqual(1);
      expect(live.gestureProvider).toBe("loopback-neural");
      expect(live.gestureFramesProcessed).toBeGreaterThanOrEqual(1);

      // Verify Settings UI status element updated live with provider, GPU VRAM & processed frame counts!
      await vi.waitFor(() => {
        const txt = statusEl?.textContent ?? "";
        expect(txt).toContain("RTX 4090");
        expect(txt).toContain("24.0 GB VRAM");
        expect(txt).toContain(`Face loopback-neural (${live.faceFramesProcessed} frames)`);
        expect(txt).toContain(`Gesture loopback-neural (${live.gestureFramesProcessed} frames)`);
      });
      expect(telemetryEvents.some((t) => t.faceProvider === "loopback-neural" && t.faceFramesProcessed > 0)).toBe(true);

      // 4. Clearing endpoints in Settings falls back honestly to local DSP / prosody-smplx-stream
      a2fInput.value = "";
      a2fInput.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      gestureInput.value = "";
      gestureInput.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(page?.config.value.stage.audio2faceEndpoint).toBe("");
        expect(page?.config.value.stage.gestureLsmEndpoint).toBe("");
        expect(stage?.getNeuralAnimationTelemetry().audio2faceEndpoint).toBe("");
        expect(stage?.getNeuralAnimationTelemetry().gestureLsmEndpoint).toBe("");
      });
      expect(await stage.feedNeuralAudioChunk(pcm16k, 16_000)).toBe(true);
      expect(await stage.feedNeuralSpeechProsody({ speakingLevel: 0.75 })).toBe(true);
      const fallbackStatus = stage.getNeuralAnimationTelemetry();
      expect(fallbackStatus.faceProvider).toBe("audio-dsp-arkit52");
      expect(fallbackStatus.gestureProvider).toBe("prosody-smplx-stream");

      // 5. Turning neural opt-in off immediately yields back to 0-VRAM heuristics!
      neuralToggle.checked = false;
      neuralToggle.dispatchEvent(new page.window.Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(page?.config.value.stage.neuralFaceGesture).toBe(false);
        expect(stage?.getNeuralAnimationTelemetry().enabled).toBe(false);
      });
      const offStatus = stage.getNeuralAnimationTelemetry();
      expect(offStatus.eligible).toBe(false);
      expect(offStatus.faceProvider).toBe("heuristic-zero-vram");
      expect(offStatus.gestureProvider).toBe("heuristic-zero-vram");
      await vi.waitFor(() => {
        expect(statusEl?.textContent).toContain("heuristic-zero-vram");
      });
    } finally {
      stage?.dispose();
      if (page) await page.close();
      await Promise.all([a2fServer.close(), gestureServer.close()]);
    }
  });

  it("shared Tier1SentinelPlane: prevents stopSpeaking/voice-audio-reflex re-entrancy stack overflow and preserves Brain across silence_voice, pointer_takeover_silence, and user_barge_in_pause", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-shared-sentinel-reentrancy-"));
    tempDirs.push(dir);
    const config = makeConfigStore({
      voice: {
        ...ConfigSchema.parse({}).voice,
        needsName: false,
        alwaysListening: false,
        speak: "always",
      },
    });
    const governor = makeGovernor(32, 24);
    const sentinel = governor.tier1Sentinel;

    let onVoiceStopSpeakingCalls = 0;
    let daemonBrainInterruptCalls = 0;
    let controllerBrainInterruptCalls = 0;
    const voiceEvents: VoiceEvent[] = [];

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: () => true,
          interrupt: () => {
            controllerBrainInterruptCalls += 1;
          },
          isDryRunMode: () => false,
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, ev) => voiceEvents.push(ev as VoiceEvent),
      interruptBrain: () => {
        controllerBrainInterruptCalls += 1;
      },
      holdHands: async () => true,
      rebuildTrayMenu: () => undefined,
      resourceGovernor: () => governor,
      createBackendOverride: () => makeMockVoiceBackend(),
    });

    // Wire legacy zero-arg `() => controller.stopSpeaking()` callback (worst-case production bridge)
    // sharing the exact same `ResourceGovernor.tier1Sentinel`.
    const handlers = createVoiceAudioHandlers({
      config,
      dataPath: dir,
      workspacePath: dir,
      getPrivateDirs: () => [],
      mayDownloadHelper: () => false,
      getBrain: () =>
        ({
          interrupt: () => {
            daemonBrainInterruptCalls += 1;
          },
          isDryRunMode: () => false,
        }) as unknown as Brain,
      getFastVoiceTimers: () => null,
      getFastFollowUps: () => null,
      getMissionInbox: () => null,
      getGameWatch: () => null,
      getBuildWatch: () => null,
      getStandingOrders: () => null,
      getResourceGovernor: () => governor,
      getIpcServer: () => null,
      onVoiceStopSpeaking: () => {
        onVoiceStopSpeakingCalls += 1;
        controller.stopSpeaking();
      },
    });

    handlers.open();

    try {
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

      expect(controller.getUtteranceBus().sentinel).toBe(sentinel);
      expect(sentinel.snapshot().registeredAbortHooks).toContain("voice-audio-reflex");

      const startActiveSpokenTurn = (): void => {
        controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
        controller.onBrainEvent({
          type: "text",
          delta: "Streaming a long build log status update while background tasks stay active. ",
        });
        controller.setSpeakerPlaying(true);
        sentinel.ingestAudioFrame(new Uint8Array(2_048).fill(0x5a));
      };

      // 1. `silence_voice` ("Stop talking and keep going"): 1-shot stop, 0 recursion, 0 Brain interrupts, 100% barge-in success!
      startActiveSpokenTurn();
      listener.options.onUtterance("Stop talking and keep going");
      await vi.waitFor(() => expect(controller.lastControlReceipt()?.command).toBe("silence_voice"));
      expect(onVoiceStopSpeakingCalls).toBe(1);
      expect(daemonBrainInterruptCalls).toBe(0);
      expect(controllerBrainInterruptCalls).toBe(0);
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccesses).toBe(1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(1);
      expect(sentinel.audioRingBuffer.countNonZeroBytes()).toBe(0);

      // 2a. `pointer_takeover_silence` via voice ("Leave my mouse alone and be quiet"): 0 recursion, 0 Brain interrupts!
      startActiveSpokenTurn();
      listener.options.onUtterance("Leave my mouse alone and be quiet");
      await vi.waitFor(() =>
        expect(controller.lastControlReceipt()?.command).toBe("pointer_takeover"),
      );
      expect(onVoiceStopSpeakingCalls).toBe(2);
      expect(daemonBrainInterruptCalls).toBe(0);
      expect(controllerBrainInterruptCalls).toBe(0);
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(2);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(2);

      // 2b. Daemon-initiated `pointer_takeover_silence` directly on shared sentinel: stops audio cleanly without escalating to `user_barge_in` or killing Brain!
      startActiveSpokenTurn();
      const bargeInsBeforeDaemonSilence = controller.getUtteranceBusTelemetry().bargeIns;
      const ptReceipt = sentinel.triggerReflexiveAbort("pointer_takeover_silence", {
        scrubAudio: true,
      });
      expect(ptReceipt.hookErrors).toEqual([]);
      expect(ptReceipt.hooksTriggered).toContain("voice-audio-reflex");
      expect(onVoiceStopSpeakingCalls).toBe(3);
      expect(daemonBrainInterruptCalls).toBe(0);
      expect(controllerBrainInterruptCalls).toBe(0);
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(bargeInsBeforeDaemonSilence);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(3);

      // 3. `user_barge_in_pause`: 0 recursion, 0 Brain interrupts, 0 `onVoiceStopSpeaking` calls!
      startActiveSpokenTurn();
      const pauseReceipt = sentinel.triggerReflexiveAbort("user_barge_in_pause", {
        scrubAudio: true,
      });
      expect(pauseReceipt.hookErrors).toEqual([]);
      expect(pauseReceipt.hooksTriggered).toContain("voice-audio-reflex");
      expect(onVoiceStopSpeakingCalls).toBe(3);
      expect(daemonBrainInterruptCalls).toBe(0);
      expect(controllerBrainInterruptCalls).toBe(0);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(4);

      // 4. Speech-only voice mute must not trigger Brain interrupt or recursion!
      startActiveSpokenTurn();
      controller.setMuted({ voice: true });
      expect(daemonBrainInterruptCalls).toBe(0);
      expect(controllerBrainInterruptCalls).toBe(0);
      controller.setMuted({ voice: false });

      // 5. Genuine `user_barge_in` (`onSpeechStart`): 0 recursion, clean 1-shot stop, 100% barge-in success!
      startActiveSpokenTurn();
      const stopsBeforeUserBarge = onVoiceStopSpeakingCalls;
      const bargeInsBeforeUserBarge = controller.getUtteranceBusTelemetry().bargeIns;
      const abortsBeforeUserBarge = sentinel.snapshot().totalReflexiveAborts;
      const daemonBrainBeforeUserBarge = daemonBrainInterruptCalls;
      listener.options.onSpeechStart();
      expect(onVoiceStopSpeakingCalls).toBe(stopsBeforeUserBarge + 1);
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(bargeInsBeforeUserBarge + 1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(abortsBeforeUserBarge + 1);
      expect(daemonBrainInterruptCalls).toBe(daemonBrainBeforeUserBarge + 1);

      // 6a. Genuine `cancel_task` via voice ("Cancel the job"): 0 recursion, clean 1-shot stop!
      startActiveSpokenTurn();
      const stopsBeforeCancelVoice = onVoiceStopSpeakingCalls;
      const bargeInsBeforeCancelVoice = controller.getUtteranceBusTelemetry().bargeIns;
      const abortsBeforeCancelVoice = sentinel.snapshot().totalReflexiveAborts;
      const daemonBrainBeforeCancelVoice = daemonBrainInterruptCalls;
      listener.options.onUtterance("Cancel the job");
      await vi.waitFor(() => expect(controller.lastControlReceipt()?.command).toBe("cancel_task"));
      expect(onVoiceStopSpeakingCalls).toBe(stopsBeforeCancelVoice + 1);
      expect(controller.getUtteranceBusTelemetry().bargeIns).toBe(bargeInsBeforeCancelVoice + 1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(abortsBeforeCancelVoice + 1);
      expect(daemonBrainInterruptCalls).toBe(daemonBrainBeforeCancelVoice + 1);

      // 6b. Direct sentinel `cancel_task`: 0 recursion, `hookErrors === []`, clean 1-shot stop + Brain interrupt!
      startActiveSpokenTurn();
      const stopsBeforeCancelDirect = onVoiceStopSpeakingCalls;
      const abortsBeforeCancelDirect = sentinel.snapshot().totalReflexiveAborts;
      const daemonBrainBeforeCancelDirect = daemonBrainInterruptCalls;
      const cancelReceipt = sentinel.triggerReflexiveAbort("cancel_task", { scrubAudio: true });
      expect(cancelReceipt.hookErrors).toEqual([]);
      expect(cancelReceipt.hooksTriggered).toContain("voice-audio-reflex");
      expect(onVoiceStopSpeakingCalls).toBe(stopsBeforeCancelDirect + 1);
      expect(daemonBrainInterruptCalls).toBe(daemonBrainBeforeCancelDirect + 1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(abortsBeforeCancelDirect + 1);
      expect(voiceEvents.some((ev) => ev.type === "stop")).toBe(true);

      // 7. With Talker-Reasoner active turn (`activeTalkerTurnId` set): `silence_voice` preserves the active turn
      //    and `user_barge_in` revokes it cleanly via `activeTalkerReasoner.bargeIn` with 0 recursion!
      await config.update({
        voice: {
          ...config.value.voice,
          talkerReasoner: true,
        } as unknown as Config["voice"],
      });
      listener.options.onUtterance("Check the workspace status please");
      await vi.waitFor(() => expect(controller.talkerReasoner()?.getStatus().activeTurns).toBe(1));
      const tr = controller.talkerReasoner();
      expect(tr).not.toBeNull();
      controller.setSpeakerPlaying(true);

      const daemonBrainBeforeTrSilence = daemonBrainInterruptCalls;
      const stopsBeforeTrSilence = onVoiceStopSpeakingCalls;
      listener.options.onUtterance("Stop talking and keep going");
      await vi.waitFor(() => expect(onVoiceStopSpeakingCalls).toBe(stopsBeforeTrSilence + 1));
      expect(daemonBrainInterruptCalls).toBe(daemonBrainBeforeTrSilence);
      expect(tr?.getStatus().activeTurns).toBe(1);
      expect(tr?.getStatus().bargeInCount).toBe(0);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);

      controller.setSpeakerPlaying(true);
      const stopsBeforeTrBarge = onVoiceStopSpeakingCalls;
      const abortsBeforeTrBarge = sentinel.snapshot().totalReflexiveAborts;
      listener.options.onSpeechStart();
      expect(onVoiceStopSpeakingCalls).toBe(stopsBeforeTrBarge + 1);
      expect(tr?.getStatus().activeTurns).toBe(0);
      expect(tr?.getStatus().bargeInCount).toBe(1);
      expect(sentinel.snapshot().totalReflexiveAborts).toBe(abortsBeforeTrBarge + 1);
      expect(controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
    } finally {
      const closed = handlers.beginClose();
      await Promise.all([closed.voiceClosed, closed.earsClosed]);
      await controller.dispose();
    }
  });
});
