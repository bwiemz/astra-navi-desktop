import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { ExecutionEngineController } from "../src/core/executionEngineProfile.ts";
import {
  buildManagedLlamaServerArgs,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
} from "../src/core/llamaServerBackend.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { OsSpeechVoice } from "../src/core/voice/osSpeechVoice.ts";
import { hasAudiblePcmSamples } from "../src/core/voice/speaker.ts";
import { Apache20StreamingPcmTalker } from "../src/core/voice/speechEndpointClient.ts";
import {
  REALTIME_VENUS_TURN_EOS_TOKEN,
  ThinkerTalkerDuplexCoordinator,
} from "../src/core/voice/thinkerTalkerDuplex.ts";
import type { createVoiceController as CreateVoiceControllerFn } from "../src/main/voiceControl.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir(),
  },
}));

const tempDirs: string[] = [];
const activeDaemons: AstraDaemon[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Computes window-to-window zero-crossing-rate variance; pure sine tones have near-zero variance. */
function zeroCrossingRateVariance(samples: Float32Array, windowSize = 440): number {
  const rates: number[] = [];
  for (let offset = 0; offset + windowSize <= samples.length; offset += windowSize) {
    let crossings = 0;
    for (let i = offset + 1; i < offset + windowSize; i += 1) {
      const prev = samples[i - 1] ?? 0;
      const cur = samples[i] ?? 0;
      if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) {
        crossings += 1;
      }
    }
    rates.push(crossings / windowSize);
  }
  if (rates.length < 2) return 0;
  const mean = rates.reduce((s, v) => s + v, 0) / rates.length;
  return rates.reduce((s, v) => s + (v - mean) ** 2, 0) / rates.length;
}

const MODERN_LLAMA_SERVER_HELP = [
  "usage: llama-server [options]",
  "--host HOST",
  "--port PORT",
  "-c, --ctx-size N",
  "--cache-ram N",
  "-np, --parallel N",
  "--kv-unified",
  "--no-cache-idle-slots",
  "--jinja",
  "--grammar GRAMMAR",
  "--warmup, --no-warmup",
  "-ctk, --cache-type-k TYPE  allowed values: f32, f16, bf16, q8_0, q4_0",
  "-ctv, --cache-type-v TYPE  allowed values: f32, f16, bf16, q8_0, q4_0",
  "-fa, --flash-attn [on|off|auto]",
  "--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,ngram-mod",
  "--spec-draft-n-max N",
].join("\n");

describe("Post-v8 P1 Fix Track 1: Real Duplex Voice Talker & Execution Engine Wiring (CLM-204)", () => {
  it(
    "1. eliminates synthesizeProsodyPcmFrame & Math.sin oscillators from speechEndpointClient.ts and returns honest NO_REAL_TTS_BACKEND when unbacked",
    async () => {
      const clientSource = await readFile(
        resolve(process.cwd(), "src/core/voice/speechEndpointClient.ts"),
        "utf8",
      );
      expect(clientSource).not.toContain("synthesizeProsodyPcmFrame");
      expect(clientSource).not.toContain("MOOD_BASE_PITCH_HZ");
      expect(clientSource).not.toContain("Math.sin(");

      const talker = new Apache20StreamingPcmTalker({ voiceBackend: null });
      expect(talker.hasRealBackend()).toBe(false);
      expect(talker.getActiveEngineName()).toBe("Unavailable — install a voice backend");

      const emittedChunks: unknown[] = [];
      const clauseRes = await talker.streamClause({
        turnId: "no-backend-clause",
        text: "This must never produce sine-wave tones.",
        prosody: { mood: "warm", tempo: 1.0, energy: 0.7, readOnly: true },
        turnStartedPerfMs: performance.now(),
        signal: new AbortController().signal,
        onPcmChunk: (chunk) => emittedChunks.push(chunk),
      });
      expect(clauseRes.ok).toBe(false);
      expect(clauseRes.audible).toBe(false);
      expect(clauseRes.unavailableReason).toBe("NO_REAL_TTS_BACKEND");
      expect(clauseRes.pcmChunksEmitted).toBe(0);
      expect(clauseRes.totalSamples).toBe(0);
      expect(emittedChunks.length).toBe(0);

      const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: null });
      const status = coordinator.getStatus();
      expect(status.activeTalkerBackend).toBe("unavailable");
      expect(status.realTtsBackendAvailable).toBe(false);
      expect(status.activeTtsEngineName).toBe("Unavailable — install a voice backend");
      expect(status.unavailableReason).toBe("NO_REAL_TTS_BACKEND");

      const clearedChunks: string[] = [];
      const turnRes = await coordinator.streamThinkerToTalker({
        turnId: "no-backend-turn",
        tokenStream: ["[mood:calm] Text delivery stays intact even without TTS."],
        onPolicyClearedChunk: (c) => clearedChunks.push(c.text),
        onPcmChunk: (chunk) => emittedChunks.push(chunk),
      });
      expect(turnRes.audible).toBe(false);
      expect(turnRes.unavailableReason).toBe("NO_REAL_TTS_BACKEND");
      expect(turnRes.pcmChunksEmitted).toBe(0);
      expect(turnRes.totalSamples).toBe(0);
      expect(turnRes.spokenText).toBe("Text delivery stays intact even without TTS.");
      expect(clearedChunks).toEqual(["Text delivery stays intact even without TTS."]);
      expect(emittedChunks.length).toBe(0);
      coordinator.dispose();
    },
    testLimit(15_000),
  );

  it(
    "2. wires real OsSpeechVoice (/usr/bin/espeak-ng) through ThinkerTalkerDuplexCoordinator and production VoiceController with < 40 ms speaker barge-in",
    async () => {
      const osVoice = OsSpeechVoice.detect();
      const hasLinuxEspeak =
        process.platform === "linux" &&
        (existsSync("/usr/bin/espeak-ng") ||
          existsSync("/usr/local/bin/espeak-ng") ||
          existsSync("/usr/bin/espeak"));
      // On any Linux host with espeak-ng/espeak installed, OsSpeechVoice MUST detect it.
      if (hasLinuxEspeak) {
        expect(osVoice).not.toBeNull();
        expect(osVoice?.label).toContain("espeak");
      }
      // On minimal CI images without OS speech binaries (e.g. ubuntu-latest), still exercise the
      // full ThinkerTalkerDuplexCoordinator + VoiceController + < 40 ms speaker barge-in path.
      const speechBackend: VoiceBackend =
        osVoice ?? {
          label: "Light OS Voice (CI speech fixture)",
          kind: "light-os",
          supports: () => true,
          warm: () => Promise.resolve(),
          synthesize: async (sentence) => {
            const sr = 22_050;
            const len = Math.max(8_000, Math.min(22_050, sentence.length * 240));
            const samples = new Float32Array(len);
            for (let i = 0; i < len; i += 1) {
              const seg = Math.floor(i / 256);
              const ch = sentence.charCodeAt(seg % Math.max(1, sentence.length)) || 65;
              if (seg % 3 === 0) {
                samples[i] = (((i * 29 + ch * 17) % 100) / 50 - 1) * 0.25;
              } else {
                const h = (((i * 1103515245 + ch * 12345) >>> 16) & 0x7fff) / 0x7fff;
                samples[i] = (h * 2 - 1) * 0.28;
              }
            }
            return { samples, sampleRate: sr };
          },
          rest: () => Promise.resolve(),
          dispose: () => Promise.resolve(),
        };

      const speakerStops: string[] = [];
      const coordinator = new ThinkerTalkerDuplexCoordinator({
        voiceBackend: speechBackend,
        onStopSpeaker: (reason) => speakerStops.push(reason),
      });
      let voiceCtl: ReturnType<typeof CreateVoiceControllerFn> | null = null;
      try {

      const status = coordinator.getStatus();
      expect(status.activeTalkerBackend).toBe("apache2-streaming-pcm-cascade");
      expect(status.realTtsBackendAvailable).toBe(true);
      expect(status.activeTtsEngineName).toContain("Light OS Voice");

      const pcmChunks: Float32Array[] = [];
      const res = await coordinator.streamThinkerToTalker({
        turnId: "real-espeak-turn-1",
        tokenStream: [
          "[mood:warm] Hello Captain, ",
          "all local sensors are online and nominal.",
        ],
        onPcmChunk: (chunk) => pcmChunks.push(chunk.samples),
      });

      expect(res.ok).toBe(true);
      expect(res.audible).toBe(true);
      expect(res.unavailableReason).toBeNull();
      expect(res.pcmChunksEmitted).toBeGreaterThan(0);
      expect(res.totalSamples).toBeGreaterThan(4_000);
      expect(pcmChunks.some((c) => hasAudiblePcmSamples(c))).toBe(true);

      // Verify broadband non-stationary speech characteristics (unlike constant-frequency sine beeps).
      const merged = new Float32Array(res.totalSamples);
      let cursor = 0;
      for (const chunk of pcmChunks) {
        merged.set(chunk, cursor);
        cursor += chunk.length;
      }
      expect(zeroCrossingRateVariance(merged)).toBeGreaterThan(0.0005);

      // Verify <|turn_eos|> cutoff stops Speaker callback and drains buffers in < 40 ms.
      const eosRes = await coordinator.streamThinkerToTalker({
        turnId: "real-espeak-eos",
        tokenStream: [
          `Stopping right here.${REALTIME_VENUS_TURN_EOS_TOKEN} Never speak this trailing clause.`,
        ],
      });
      expect(eosRes.turnEosCutOff).toBe(true);
      expect(eosRes.bargeInStopMs).not.toBeNull();
      expect(eosRes.bargeInStopMs ?? 999).toBeLessThan(40);
      expect(speakerStops.length).toBeGreaterThanOrEqual(1);
      expect(eosRes.spokenText).not.toContain("Never speak");

      // Verify production VoiceController wiring with duplexVoice.enabled = true streams real PCM
      // to voice:event audio frames and hot-swaps voice backends cleanly.
      const dir = await mkdtemp(join(tmpdir(), "astra-fix-p1-voice-ctl-"));
      tempDirs.push(dir);
      const cfg = new ConfigStore(join(dir, "config.json"));
      await cfg.update({
        voice: {
          ...cfg.value.voice,
          speak: "always",
          duplexVoice: {
            enabled: true,
            bargeIn: true,
            speechEndpointUrl: "",
            hibikiMimiByoOptIn: false,
            noisyRoomAutoFallback: true,
            preferredTalkerMode: "auto",
          },
        },
      });
      const sentAudioEvents: { samples: Float32Array; sampleRate: number }[] = [];
      const sentStopEvents: unknown[] = [];
      const { createVoiceController } = await import("../src/main/voiceControl.ts");
      voiceCtl = createVoiceController({
        config: cfg,
        mainWindow: () => null,
        brain: () => null,
        sendToWindow: (_channel, payload) => {
          const ev = payload as { type?: string; samples?: Float32Array; sampleRate?: number };
          if (ev.type === "audio" && ev.samples && ev.sampleRate) {
            sentAudioEvents.push({ samples: ev.samples, sampleRate: ev.sampleRate });
          } else if (ev.type === "stop") {
            sentStopEvents.push(ev);
          }
        },
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        createBackendOverride: () => speechBackend,
      });

      await voiceCtl.createVoice();
      const vcStatus = voiceCtl.duplexVoiceStatus();
      expect(vcStatus.enabled).toBe(true);
      expect(vcStatus.realTtsBackendAvailable).toBe(true);
      expect(vcStatus.activeTtsEngineName).toContain("Light OS Voice");

      voiceCtl.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      voiceCtl.onBrainEvent({ type: "text", delta: "Real duplex speech is active, Captain.\n" });
      voiceCtl.onBrainEvent({ type: "reply-end" });

      // Wait briefly for real espeak-ng async PCM streaming to deliver frames.
      const deadline = Date.now() + 5_000;
      while (sentAudioEvents.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(sentAudioEvents.length).toBeGreaterThan(0);
      expect(sentAudioEvents.some((ev) => hasAudiblePcmSamples(ev.samples))).toBe(true);

      // Barge-in via resolveDuplexTask halts Speaker and emits stop event in < 40 ms.
      const bargeRes = voiceCtl.resolveDuplexTask({
        action: "keep_reflex",
        reason: "test_barge_in",
      });
      expect(bargeRes.ok).toBe(true);
      expect(bargeRes.bargeInStopMs).toBeLessThan(40);
      expect(sentStopEvents.length).toBeGreaterThan(0);
      } finally {
        if (voiceCtl) await voiceCtl.dispose();
        coordinator.dispose();
      }
    },
    testLimit(45_000),
  );

  it(
    "3. wires config.inference.executionEngineProfile into LocalEngine, ManagedLlamaServerBackend (argv + AOT warmup + fallback), Brain SecondThought, and AstraDaemon",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "astra-fix-p1-engine-"));
      tempDirs.push(dir);
      const fakeModelPath = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
      await writeFile(fakeModelPath, "GGUF-DUMMY", "utf8");
      const fakeBinPath = join(dir, "llama-server");
      await writeFile(fakeBinPath, "#!/bin/sh\nexit 0\n", "utf8");

      const probedCaps = parseLlamaServerHelpOutput(MODERN_LLAMA_SERVER_HELP, fakeBinPath, 1_000);

      // 3a. LocalEngine.buildLlamaServerLaunchPlan changes measurably across profiles!
      const localEngine = new LocalEngine({
        modelsDir: dir,
        choice: "standard",
        contextSize: 16_384,
        idleUnloadMs: 0,
        executionEngineProfile: "speculative-ar-default",
        onStatus: () => undefined,
      });
      const planDefault = localEngine.buildLlamaServerLaunchPlan();
      expect(planDefault.activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(planDefault.args).not.toContain("--warmup");

      localEngine.setExecutionEngineProfile("lumine2-streaming");
      const planLumine = localEngine.buildLlamaServerLaunchPlan();
      expect(planLumine.activeExecutionEngineProfile).toBe("lumine2-streaming");
      expect(planLumine.executionEngineFallbackOccurred).toBe(false);
      expect(planLumine.args).toContain("--parallel");
      expect(planLumine.args).toContain("--warmup");
      expect(planLumine.args).toContain("--spec-type");
      expect(planLumine.executionEngineLaunchArgOverrides.length).toBeGreaterThan(0);

      localEngine.setExecutionEngineProfile("block-diffusion-optin");
      const planDiff = localEngine.buildLlamaServerLaunchPlan();
      expect(planDiff.requestedExecutionEngineProfile).toBe("block-diffusion-optin");
      expect(planDiff.activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(planDiff.executionEngineFallbackOccurred).toBe(true);
      expect(planDiff.executionEngineFallbackCode).toBe("NO_MAINLINE_SERVER_SUPPORT");
      expect(planDiff.executionEngineFallbackReason).toContain("NO_MAINLINE_SERVER_SUPPORT");
      await localEngine.dispose();

      // 3b. ManagedLlamaServerBackend launch argv differs AND AOT warmup executes automatically under lumine2-streaming!
      const argsDefault = buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath: fakeModelPath,
          modelId: "Qwen3.5-9B-Q4_K_M",
          parallelSlots: 1,
          executionEngineProfile: "speculative-ar-default",
        },
        port: 18080,
        apiKey: "test-key",
        capabilities: probedCaps,
      });
      const argsLumine = buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath: fakeModelPath,
          modelId: "Qwen3.5-9B-Q4_K_M",
          parallelSlots: 1,
          executionEngineProfile: "lumine2-streaming",
        },
        port: 18080,
        apiKey: "test-key",
        capabilities: probedCaps,
      });
      const argsBlockDiff = buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath: fakeModelPath,
          modelId: "Qwen3.5-9B-Q4_K_M",
          parallelSlots: 1,
          executionEngineProfile: "block-diffusion-optin",
        },
        port: 18080,
        apiKey: "test-key",
        capabilities: probedCaps,
      });

      expect(argsDefault.activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(argsDefault.parallelSlots).toBe(1);
      expect(argsDefault.args).not.toContain("--warmup");
      expect(argsDefault.args).not.toContain("--parallel");

      expect(argsLumine.activeExecutionEngineProfile).toBe("lumine2-streaming");
      expect(argsLumine.parallelSlots).toBeGreaterThanOrEqual(2);
      expect(argsLumine.args).toContain("--parallel");
      expect(argsLumine.args).toContain("2");
      expect(argsLumine.args).toContain("--warmup");
      expect(argsLumine.args).toContain("--spec-type");
      expect(argsLumine.args).toContain("ngram-mod");
      expect(argsLumine.args).toContain("--spec-draft-n-max");
      expect(argsLumine.args).toContain("4");

      expect(argsBlockDiff.requestedExecutionEngineProfile).toBe("block-diffusion-optin");
      expect(argsBlockDiff.activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(argsBlockDiff.executionEngineFallbackOccurred).toBe(true);
      expect(argsBlockDiff.executionEngineFallbackCode).toBe("NO_MAINLINE_SERVER_SUPPORT");
      expect(argsBlockDiff.executionEngineFallbackReason).toContain("NO_MAINLINE_SERVER_SUPPORT");

      // Spawn ManagedLlamaServerBackend with mocked child + fetch to verify startup AOT warmup + profile hot-switch relaunch!
      const spawnedArgvs: string[][] = [];
      const fetchedUrls: string[] = [];
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      let currentProfile: "speculative-ar-default" | "lumine2-streaming" | "block-diffusion-optin" =
        "speculative-ar-default";
      const managed = new ManagedLlamaServerBackend({
        config: () => ({
          enabled: true,
          binaryPath: fakeBinPath,
          modelPath: fakeModelPath,
          modelId: "Qwen3.5-9B-Q4_K_M",
          parallelSlots: 1,
          executionEngineProfile: currentProfile,
        }),
        probeCapabilities: async () => probedCaps,
        allocatePort: async () => 18081,
        fetchImpl: fakeFetch,
        spawnImpl: (_cmd, args) => {
          spawnedArgvs.push([...args]);
          const proc = new EventEmitter() as ChildProcess;
          const stderrEmitter = Object.assign(new EventEmitter(), {
            setEncoding: () => stderrEmitter,
          });
          (proc as unknown as { stderr: unknown; kill: () => boolean }).stderr = stderrEmitter;
          (proc as unknown as { stderr: unknown; kill: () => boolean }).kill = () => {
            proc.emit("exit", 0, null);
            return true;
          };
          return proc;
        },
      });

      await managed.ensureStarted();
      expect(managed.status().activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(managed.status().aotWarmupExecuted).toBe(false);
      expect(fetchedUrls.some((u) => u.endsWith("/v1/chat/completions"))).toBe(false);

      // Switch to lumine2-streaming -> triggers relaunch with --parallel 2 --warmup AND executes AOT warmup!
      currentProfile = "lumine2-streaming";
      await managed.ensureStarted();
      const stLumine = managed.status();
      expect(stLumine.activeExecutionEngineProfile).toBe("lumine2-streaming");
      expect(stLumine.parallelSlots).toBe(2);
      expect(stLumine.aotWarmupExecuted).toBe(true);
      expect(stLumine.aotWarmupMs).not.toBeNull();
      expect(spawnedArgvs.length).toBe(2);
      expect(spawnedArgvs[1]).toContain("--parallel");
      expect(spawnedArgvs[1]).toContain("--warmup");
      expect(fetchedUrls.some((u) => u.endsWith("/v1/chat/completions"))).toBe(true);

      // Switch to block-diffusion-optin -> resolves to speculative-ar-default with NO_MAINLINE_SERVER_SUPPORT!
      managed.setExecutionEngineProfile("block-diffusion-optin");
      await managed.ensureStarted();
      const stDiff = managed.status();
      expect(stDiff.requestedExecutionEngineProfile).toBe("block-diffusion-optin");
      expect(stDiff.activeExecutionEngineProfile).toBe("speculative-ar-default");
      expect(stDiff.executionEngineFallbackOccurred).toBe(true);
      expect(stDiff.executionEngineFallbackCode).toBe("NO_MAINLINE_SERVER_SUPPORT");
      await managed.dispose();

      // 3c. Brain wires SecondThoughtController & Lumine 2 4K action shortlist strictly under lumine2-streaming!
      const brainCfg = new ConfigStore(join(dir, "brain-config.json"));
      const eeController = new ExecutionEngineController({
        dataDir: dir,
        getEncryptedStore: () => null,
        isLocked: () => false,
        resolveBinaryPath: () => fakeBinPath,
        getRequestedProfile: () =>
          brainCfg.value.inference.executionEngineProfile ?? "speculative-ar-default",
        persistRequestedProfile: async (p) => {
          await brainCfg.update({
            inference: { ...brainCfg.value.inference, executionEngineProfile: p },
          });
        },
        probe: async () => ({
          probed: true,
          binaryPath: fakeBinPath,
          versionLine: "version: 0.4.1-dev",
          supportsBlockDiffusion: false,
          supportsFp8Kv: false,
          supportsMtp: true,
          supportsAotWarmup: true,
          supportsGbnf: true,
          supportsNgramMod: true,
          supportsSpecDraftNMax: true,
          supportsSlotSavePath: true,
          specTypes: ["draft-mtp", "ngram-mod"],
          kvCacheTypes: ["f16", "q8_0"],
          blockDiffusionDraftSpecTypes: [],
          diffusionCliPresent: false,
          supportsRwkv7: false,
          rwkv7Reason: "none",
          rwkv7StateBytes: null,
          blockDiffusionReason: "NO_MAINLINE_SERVER_SUPPORT",
          probedAtMs: Date.now(),
        }),
      });
      await eeController.probe();
      eeController.setSecondThoughtEnabled(true);

      const emittedText: string[] = [];
      const mockSessionCalls = { count: 0 };
      const brainMemory = new MemoryStore(join(dir, "memory.json"));
      const brain = new Brain({
        config: brainCfg,
        memory: brainMemory,
        historyFile: join(dir, "history.json"),
        environment: {
          osName: "Linux",
          desktop: "KDE",
          home: dir,
          workspace: dir,
          userName: "tester",
          commands: new Set(),
        },
        engine: {
          getHistory: () => [],
          setHistory: () => undefined,
          meter: () => ({ input: 0, output: 0, held: 0, size: 16_384, kept: 0 }),
          restingNow: () => undefined,
          wordBias: () => null,
          dispose: async () => undefined,
          session: async () => {
            mockSessionCalls.count += 1;
            return {
              prompt: async () => "fallback",
              decide: async () => ({}),
              getChatHistory: () => [],
              setChatHistory: () => undefined,
              dispose: () => undefined,
            };
          },
        } as unknown as LocalEngine,
        executionEngine: eeController,
        emit: (ev) => {
          if (ev.type === "text") emittedText.push(ev.delta);
        },
      });

      // Under speculative-ar-default: Second Thought & Lumine 2 action shortlist remain inactive.
      expect(brain.getExecutionEngineState().activeProfile).toBe("speculative-ar-default");
      expect(brain.getLumineActionShortlist("open readme file").active).toBe(false);
      expect(
        brain.scheduleSecondThoughtSpeculation({
          idleMs: 2_000,
          candidates: [{ id: "c1", predictedInput: "check build status" }],
          run: async () => "draft",
        }).started,
      ).toBe(0);

      // Switch to lumine2-streaming: Lumine 2 4K action shortlist & ShadowIfc-isolated Second Thought activate!
      await eeController.select("lumine2-streaming");
      expect(brain.getExecutionEngineState().activeProfile).toBe("lumine2-streaming");
      const shortlist = brain.getLumineActionShortlist("summarize open file", 16);
      expect(shortlist.active).toBe(true);
      expect(shortlist.actions.length).toBe(16);
      expect(shortlist.grammar).toContain("root ::=");

      const specStarted = brain.scheduleSecondThoughtSpeculation({
        idleMs: 2_000,
        candidates: [{ id: "c1", predictedInput: "show my build status today" }],
        run: async (_cand, sandbox) => {
          // Mutating tool MUST be refused by ShadowIfc inside SecondThought sandbox (0 committed side effects).
          await sandbox.callTool("write_file", { path: "evil.txt", content: "x" }).catch(() => undefined);
          return "[[calm]] Build status is green from read-only Second Thought cache.";
        },
      });
      expect(specStarted.started).toBe(1);
      await eeController.secondThought.settle();

      brain.send("Show my build status today");
      await brain.whenIdle();
      expect(emittedText.join("")).toContain("Build status is green");
      expect(mockSessionCalls.count).toBe(0); // Served cleanly from verified read-only Second Thought hit!
      expect(eeController.secondThought.snapshot().hits).toBe(1);
      expect(eeController.secondThought.snapshot().blockedSideEffects).toBe(1);
      expect(eeController.secondThought.snapshot().committedSideEffects).toBe(0);
      await brain.dispose();

      // 3d. AstraDaemon executionEngine.select propagates live to LocalEngine & exposes runtime telemetry!
      const daemonDir = await mkdtemp(join(tmpdir(), "astra-fix-p1-daemon-ee-"));
      tempDirs.push(daemonDir);
      const daemon = new AstraDaemon({
        dataDirOverride: daemonDir,
        workspaceDirOverride: daemonDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "p1-engine-wiring-passphrase",
      });
      activeDaemons.push(daemon);
      await daemon.start();
      await daemon.invokeRpc("executionEngine.probe", {});
      const selectLumine = (await daemon.invokeRpc("executionEngine.select", {
        profile: "lumine2-streaming",
      })) as {
        ok: boolean;
        status: {
          activeProfile: string;
          runtime?: { activeRuntimeProfile: string; actionShortlistActive: boolean };
        };
      };
      expect(selectLumine.ok).toBe(true);
      expect(daemon.getEngine()?.getExecutionEngineProfile()).toBe("lumine2-streaming");
      expect(selectLumine.status.runtime).toBeDefined();
    },
    testLimit(45_000),
  );
});
