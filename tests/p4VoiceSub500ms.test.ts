import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config, type ConfigStore } from "../src/core/config.ts";
import { MASKED_SECRET, maskConfigSecrets, SEALED_CONFIG_PATHS } from "../src/core/configSecrets.ts";
import {
  describeOptInVoiceHelper,
  HELPER_MODEL_KEYS,
  OPT_IN_VOICE_HELPER_KEYS,
  OPT_IN_VOICE_HELPER_SPECS,
} from "../src/core/helperModels.ts";
import {
  assertOptInVoiceModelPinDownloadAllowed,
  HUB_MODEL_PINS,
  isOptInVoiceModelPinVerified,
  loadVerifiedByoVoiceOnnx,
  OPT_IN_VOICE_MODEL_PINS,
} from "../src/core/hubModelPins.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  collectConfigRedactionLists,
  FORBIDDEN_BUNDLE_FIELDS,
  redactSupportText,
} from "../src/core/supportBundle.ts";
import type { ProsodyHints, VoiceBackend } from "../src/core/voice/backend.ts";
import { ExpressiveGpuTtsBackend } from "../src/core/voice/expressiveGpuTts.ts";
import {
  Listener,
  MoonshineV2StreamingGate,
  SMART_TURN_V3_MAX_HOLD_MS,
  SMART_TURN_V3_PAUSE_TRIGGER_MS,
  SmartTurnV3EndpointDetector,
  type SmartTurnOnnxSession,
} from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { Speaker, type SpeakerAudioMeta } from "../src/core/voice/speaker.ts";
import {
  parseProsodyScript,
  SentenceSplitter,
  stripProsodyMarkers,
} from "../src/core/voice/speechText.ts";
import {
  buildCharacterVoicedFillerPhrases,
  createVoiceController,
  FILLER_ABORT_CROSSFADE_MS,
  MAX_FILLER_CACHE_BYTES,
  VOICED_FILLER_COOLDOWN_MS,
  VOICED_FILLER_GRACE_MS,
  VoiceMicroFillerCache,
} from "../src/main/voiceControl.ts";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";
import type { ExpressiveGpuTtsConfig } from "../src/shared/nativeVoiceIpc.ts";
import type { SettingsBridge } from "../src/shared/settings.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const PLAYBACK_WORKLET_JS = readFileSync(
  join(ROOT, "src/renderer/public/playback-worklet.js"),
  "utf8",
);
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

/** Computed dynamic import keeps DOM-typed `src/renderer/src/*` out of `tsconfig.node.json`. */
async function importRenderer<T>(rel: string): Promise<T> {
  return (await import(/* @vite-ignore */ join(ROOT, rel))) as T;
}

type AudioVoiceEvent = Extract<VoiceEvent, { type: "audio" }>;
type StopVoiceEvent = Extract<VoiceEvent, { type: "stop" }>;

function isAudioEvent(e: VoiceEvent): e is AudioVoiceEvent {
  return e.type === "audio";
}

function isStopEvent(e: VoiceEvent): e is StopVoiceEvent {
  return e.type === "stop";
}

function makeTonePcm(
  durationSec: number,
  sampleRate: number,
  f0StartHz: number,
  f0EndHz = f0StartHz,
  ampStart = 0.25,
  ampEnd = ampStart,
): Float32Array {
  const len = Math.max(1, Math.round(durationSec * sampleRate));
  const out = new Float32Array(len);
  let phase = 0;
  for (let i = 0; i < len; i += 1) {
    const p = len > 1 ? i / (len - 1) : 0;
    const freq = f0StartHz + (f0EndHz - f0StartHz) * p;
    const amp = ampStart + (ampEnd - ampStart) * p;
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = Math.sin(phase) * amp;
  }
  return out;
}

function makeConfigStore(overrides: Partial<Config> = {}): ConfigStore {
  const base = ConfigSchema.parse({});
  let value: Config = {
    ...base,
    ...overrides,
    voice: {
      ...base.voice,
      ...(overrides.voice ?? {}),
    },
    character: {
      ...base.character,
      ...(overrides.character ?? {}),
    },
  };
  return {
    get value() {
      return value;
    },
    update: async (patch: Partial<Config>) => {
      value = {
        ...value,
        ...patch,
        voice: { ...value.voice, ...(patch.voice ?? {}) },
        character: { ...value.character, ...(patch.character ?? {}) },
      };
      return value;
    },
  } as unknown as ConfigStore;
}

function createHappyDomSandbox(): { window: Window; cleanup: () => void } {
  const win = new Window({ url: "http://127.0.0.1/settings.html" });
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  return {
    window: win,
    cleanup: () => {
      for (const entry of saved) {
        if (entry.had) target[entry.key] = entry.value;
        else Reflect.deleteProperty(target, entry.key);
      }
      void win.happyDOM.close();
    },
  };
}

interface WorkletHarness {
  post(msg: Record<string, unknown>): void;
  renderBlock(blockSize?: number): Float32Array;
  messages: Record<string, unknown>[];
  advanceTime(sec: number): void;
}

function loadPlaybackWorkletHarness(sampleRate = 48_000): WorkletHarness {
  type WorkletInstance = {
    port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(m: unknown): void };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  };
  const holder: { ctor: (new () => WorkletInstance) | null } = { ctor: null };
  let currentTime = 0;
  const messages: Record<string, unknown>[] = [];

  const sandbox: Record<string, unknown> = {
    sampleRate,
    get currentTime() {
      return currentTime;
    },
    AudioWorkletProcessor: class {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: (m: unknown) => {
          messages.push(m as Record<string, unknown>);
        },
      };
    },
    registerProcessor: (name: string, ctor: new () => WorkletInstance) => {
      if (name === "voice-playback-ring") holder.ctor = ctor;
    },
  };

  vm.runInNewContext(PLAYBACK_WORKLET_JS, sandbox, { filename: "playback-worklet.js" });
  if (!holder.ctor) {
    throw new Error("playback-worklet.js did not register voice-playback-ring");
  }
  const instance = new holder.ctor();
  return {
    messages,
    post(msg) {
      instance.port.onmessage?.({ data: msg });
    },
    renderBlock(blockSize = 128) {
      const out = new Float32Array(blockSize);
      instance.process([], [[out]]);
      currentTime += blockSize / sampleRate;
      return out;
    },
    advanceTime(sec) {
      currentTime += sec;
    },
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("P4-2 Track 2: Sub-500ms Conversational Voice & #sec-voice Control Center", () => {
  describe("1. Incremental First-Clause Streaming Flush (speechText.ts + speaker.ts)", () => {
    it("flushes Clause 0 at comma/semicolon/em-dash/conjunction/CJK pause while keeping later sentences whole", () => {
      const splitter = new SentenceSplitter({ firstClauseFlush: true });
      const first = splitter.push("I checked your build logs, and all unit tests are passing");
      expect(first).toEqual(["I checked your build logs,"]);

      // Subsequent clauses do NOT split on commas — they wait for full sentence punctuation.
      const mid = splitter.push(" across Linux, macOS, and Windows");
      expect(mid).toEqual([]);

      const tail = splitter.push(". Everything looks clean, fast, and ready.");
      expect(tail).toEqual([
        "and all unit tests are passing across Linux, macOS, and Windows.",
      ]);
      expect(splitter.flush()).toEqual(["Everything looks clean, fast, and ready."]);

      // Clause conjunction flush after 4-6 words without punctuation
      const conjSplitter = new SentenceSplitter({ firstClauseFlush: true });
      expect(conjSplitter.push("I checked the server status and ")).toEqual([
        "I checked the server status",
      ]);
      expect(conjSplitter.push("it is healthy now.")).toEqual([]);
      expect(conjSplitter.flush()).toEqual(["and it is healthy now."]);

      // CJK pause flush (`、`, `，`, `；`)
      const cjkSplitter = new SentenceSplitter({ firstClauseFlush: true });
      expect(cjkSplitter.push("今日の予定を確認したよ、")).toEqual(["今日の予定を確認したよ、"]);
      expect(cjkSplitter.push("午後に会議が二つ、夕方にレビューがあるよ。")).toEqual([]);
      expect(cjkSplitter.flush()).toEqual([
        "午後に会議が二つ、夕方にレビューがあるよ。",
      ]);

      // Legacy default SentenceSplitter() preserves full-sentence behavior
      const legacy = new SentenceSplitter();
      expect(legacy.push("I checked your build logs, and all tests pass")).toEqual([]);
      expect(legacy.push(".")).toEqual([]);
      expect(legacy.flush()).toEqual(["I checked your build logs, and all tests pass."]);
    });

    it("overlaps Clause 0 TTS synthesis while LLM tokens are still streaming", async () => {
      const spokenTexts: string[] = [];
      const emittedChunks: { text: string; streaming?: boolean; atOrder: number }[] = [];
      let tokenStage = 0;

      const backend: VoiceBackend = {
        label: "mock-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async (text) => {
          spokenTexts.push(text);
          return { samples: makeTonePcm(0.12, 24_000, 260), sampleRate: 24_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      };

      let resolveClause0!: () => void;
      const clause0Emitted = new Promise<void>((resolve) => {
        resolveClause0 = resolve;
      });

      const speaker = new Speaker({
        backend,
        language: "en",
        onAudio: (_samples, _rate, meta) => {
          emittedChunks.push({
            text: meta?.text ?? "",
            streaming: meta?.isStreamingChunk,
            atOrder: tokenStage,
          });
          if (emittedChunks.length === 1) resolveClause0();
        },
        onError: (msg) => {
          throw new Error(msg);
        },
      });

      // Stream Clause 0 while the rest of the reply has NOT been generated yet!
      tokenStage = 1;
      speaker.push("I checked your calendar for today, ");
      await clause0Emitted;

      // Clause 0 was synthesized and delivered BEFORE the rest of the sentence even arrived!
      expect(emittedChunks).toHaveLength(1);
      expect(emittedChunks[0]?.text).toBe("I checked your calendar for today,");
      expect(emittedChunks[0]?.atOrder).toBe(1);

      // Now finish streaming the rest of the sentence.
      tokenStage = 2;
      speaker.push("you have a design review at two, and nothing else after four.");
      speaker.end();
      await vi.waitFor(() => {
        expect(emittedChunks).toHaveLength(2);
      });
      expect(spokenTexts).toEqual([
        "I checked your calendar for today,",
        "you have a design review at two, and nothing else after four.",
      ]);
    });
  });

  describe("2. Stateful MoonshineV2StreamingGate, SmartTurnV3EndpointDetector, onnxPool & Pins", () => {
    it("bounds MoonshineV2StreamingGate memory/window strictly (zero O(N^2) growth) and anchors prefixes across slides", async () => {
      const seenLengths: number[] = [];
      const windowMs = 2_000;
      const sampleRate = 16_000;
      const maxWindowSamples = Math.round((sampleRate * windowMs) / 1000);
      const gov = new ResourceGovernor();
      let disposed = false;
      let step = 0;

      const gate = new MoonshineV2StreamingGate({
        tier: "small",
        sampleRate,
        hopMs: 160,
        windowMs,
        autoFlushOnSilence: false,
        resourceGovernor: gov,
        onDisposeSession: () => {
          disposed = true;
        },
        decodeWindow: async (pcm) => {
          seenLengths.push(pcm.length);
          step += 1;
          if (step <= 4) return "open the deployment dashboard";
          if (step <= 8) return "deployment dashboard and check the logs";
          return "check the logs for latency regressions";
        },
      });

      // Feed 10 seconds of active speech in 160ms chunks (5x longer than windowMs!)
      const speechFrame = makeTonePcm(0.16, sampleRate, 210, 210, 0.18, 0.18);
      for (let i = 0; i < 62; i += 1) {
        await gate.pushFrame(speechFrame, 0.9);
      }

      const stats = gate.getStats();
      expect(stats.totalSamples).toBe(62 * speechFrame.length);
      expect(stats.windowCapacitySamples).toBe(maxWindowSamples);
      expect(stats.maxDecodedWindowSamples).toBeLessThanOrEqual(maxWindowSamples);
      expect(Math.max(...seenLengths)).toBeLessThanOrEqual(maxWindowSamples);
      expect(gov.onnxPool.list().some((s) => s.id === "voice:stt:moonshine-v2")).toBe(true);

      const finalEv = await gate.flush();
      expect(finalEv?.isFinal).toBe(true);
      expect(finalEv?.text).toContain("open the deployment dashboard");
      expect(finalEv?.text).toContain("latency regressions");

      // 5-min idle eviction frees the Moonshine v2 session cleanly
      const evicted = await gov.onnxPool.evictIdle(Date.now() + 6 * 60_000);
      expect(evicted).toContain("voice:stt:moonshine-v2");
      expect(disposed).toBe(true);
    });

    it("supports O(hop) stateful incremental decodeStep without re-passing prior frames", async () => {
      const deltaLengths: number[] = [];
      const stepsSeen: number[] = [];
      const gate = new MoonshineV2StreamingGate({
        tier: "tiny",
        hopMs: 160,
        windowMs: 3_000,
        autoFlushOnSilence: false,
        decodeStep: async (delta, state) => {
          deltaLengths.push(delta.length);
          stepsSeen.push(state.stepIndex);
          return state.isFinal ? "turn on desk lamp" : "turn on desk";
        },
      });

      const speechFrame = makeTonePcm(0.16, 16_000, 200, 200, 0.2, 0.2);
      for (let i = 0; i < 6; i += 1) {
        await gate.pushFrame(speechFrame, 0.88);
      }
      const fin = await gate.flush();
      expect(fin?.text).toBe("turn on desk lamp");
      expect(stepsSeen[0]).toBe(0);
      expect(Math.max(...deltaLengths)).toBeLessThanOrEqual(speechFrame.length * 2);
    });

    it("SmartTurnV3EndpointDetector commits complete turns at ~180-220ms and holds hesitations up to 1,400ms", async () => {
      const detector = new SmartTurnV3EndpointDetector();
      expect(detector.pauseTriggerMs).toBe(SMART_TURN_V3_PAUSE_TRIGGER_MS);
      expect(detector.maxHoldMs).toBe(SMART_TURN_V3_MAX_HOLD_MS);

      const fallingDeclarative = makeTonePcm(0.8, 16_000, 240, 175, 0.24, 0.11);
      const flatProlonged = makeTonePcm(0.8, 16_000, 195, 196, 0.22, 0.22);

      // 1. Below 180 ms pause -> continue
      const tooEarly = await detector.evaluate({
        audio16k: fallingDeclarative,
        silenceMs: 120,
        speechMs: 800,
        partialText: "What time is it?",
      });
      expect(tooEarly.decision).toBe("continue");

      // 2. Complete utterance at 180-200 ms pause -> immediate fast commit!
      const fastCommit = await detector.evaluate({
        audio16k: fallingDeclarative,
        silenceMs: 192,
        speechMs: 800,
        partialText: "What time is it?",
      });
      expect(fastCommit.decision).toBe("commit");
      expect(fastCommit.source).toBe("prosody-lexical-fallback");
      expect(fastCommit.targetSilenceMs).toBeLessThanOrEqual(220);

      // 3. Mid-thought hesitation ("um...", trailing conjunction, flat vowel) -> HOLD!
      for (const phrase of [
        "I wanted to check um...",
        "Can you open the project and",
        "えーと",
      ]) {
        const holdMid = await detector.evaluate({
          audio16k: flatProlonged,
          silenceMs: 240,
          speechMs: 800,
          partialText: phrase,
        });
        expect(holdMid.decision).toBe("hold-hesitation");
        expect(holdMid.targetSilenceMs).toBe(1_400);

        const stillHoldingAt900 = await detector.evaluate({
          audio16k: flatProlonged,
          silenceMs: 900,
          speechMs: 800,
          partialText: phrase,
        });
        expect(stillHoldingAt900.decision).toBe("hold-hesitation");
      }

      // 4. Hard upper ceiling at 1,400 ms -> commit cleanly
      const ceiling = await detector.evaluate({
        audio16k: flatProlonged,
        silenceMs: 1_400,
        speechMs: 800,
        partialText: "I wanted to check um...",
      });
      expect(ceiling.decision).toBe("commit");
      expect(ceiling.reason).toBe("max-hold-timeout");
    });

    it("uses opted-in smart-turn-v3 int8 ONNX session with ResourceGovernor.onnxPool 5-min idle eviction", async () => {
      const gov = new ResourceGovernor();
      let onnxDisposed = false;
      let scoreVal = 0.91;
      const mockSession: SmartTurnOnnxSession = {
        score: vi.fn(async () => scoreVal),
        dispose: () => {
          onnxDisposed = true;
        },
      };

      const detector = new SmartTurnV3EndpointDetector({
        optInOnnx: true,
        loadOnnxSession: async () => mockSession,
        resourceGovernor: gov,
      });

      const audio = makeTonePcm(0.6, 16_000, 210);
      const complete = await detector.evaluate({
        audio16k: audio,
        silenceMs: 192,
        speechMs: 600,
        partialText: "Check the weather",
      });
      expect(complete.source).toBe("onnx-int8");
      expect(complete.decision).toBe("commit");
      expect(detector.hasLoadedOnnxSession).toBe(true);
      expect(gov.onnxPool.list().some((s) => s.id === "voice:endpoint:smart-turn-v3")).toBe(true);

      scoreVal = 0.15;
      const hold = await detector.evaluate({
        audio16k: audio,
        silenceMs: 300,
        speechMs: 600,
        partialText: "Check the...",
      });
      expect(hold.source).toBe("onnx-int8");
      expect(hold.decision).toBe("hold-hesitation");

      const evicted = await gov.onnxPool.evictIdle(Date.now() + 6 * 60_000);
      expect(evicted).toContain("voice:endpoint:smart-turn-v3");
      expect(onnxDisposed).toBe(true);
      expect(detector.hasLoadedOnnxSession).toBe(false);
    });

    it("wires Listener with SmartTurnV3EndpointDetector and flushes MoonshineV2StreamingGate on turn commit", async () => {
      let flushedCount = 0;
      const utterances: string[] = [];
      const gate = new MoonshineV2StreamingGate({
        tier: "small",
        hopMs: 96,
        windowMs: 2_000,
        autoFlushOnSilence: false,
        decodeWindow: async () => "what time is it?",
      });
      const origFlush = gate.flush.bind(gate);
      gate.flush = async () => {
        flushedCount += 1;
        return origFlush();
      };

      const detector = new SmartTurnV3EndpointDetector({ pauseTriggerMs: 180, maxHoldMs: 1_400 });
      const listener = new Listener({
        cacheDir: tmpdir(),
        language: null,
        endpointDetector: detector,
        streamingAsrGate: gate,
        onState: () => undefined,
        onSpeechStart: () => undefined,
        onUtterance: (text) => utterances.push(text),
        onError: (msg) => {
          throw new Error(msg);
        },
      });

      const internal = listener as unknown as {
        models: Promise<{
          vad: () => Promise<{ output: { data: Float32Array }; stateN: unknown }>;
          transcribe: () => Promise<{ text: string }>;
        }>;
        loadedModels: {
          vad: () => Promise<{ output: { data: Float32Array }; stateN: unknown }>;
          transcribe: () => Promise<{ text: string }>;
        };
        vadState: unknown;
      };
      let speechMode = true;
      const stubModels = {
        vad: async () => ({
          output: { data: new Float32Array([speechMode ? 0.92 : 0.02]) },
          stateN: internal.vadState,
        }),
        transcribe: async () => ({ text: "fallback stt" }),
      };
      internal.models = Promise.resolve(stubModels);
      internal.loadedModels = stubModels;

      // 416 ms of speech with falling cadence
      const speech = makeTonePcm(0.416, 16_000, 240, 175, 0.25, 0.12);
      listener.feed(speech);
      await vi.waitFor(() => {
        expect(gate.latestText).toBe("what time is it?");
      });

      // Only 224 ms of silence (7 frames * 32 ms) — far faster than legacy 700 ms fixed silence!
      speechMode = false;
      listener.feed(new Float32Array(7 * 512));

      await vi.waitFor(() => {
        expect(utterances).toEqual(["what time is it?"]);
      });
      expect(flushedCount).toBe(1);
      await listener.dispose();
    });

    it("the listener passes when his speech ended to onUtterance", async () => {
      const stamp = 1_800_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(stamp);
      const heard: Array<{ speechEndAt?: number; calledAt: number }> = [];
      const gate = new MoonshineV2StreamingGate({
        tier: "small",
        hopMs: 96,
        windowMs: 2_000,
        autoFlushOnSilence: false,
        decodeWindow: async () => "what time is it?",
      });
      const detector = new SmartTurnV3EndpointDetector({ pauseTriggerMs: 180, maxHoldMs: 1_400 });
      const evaluate = detector.evaluate.bind(detector);
      let committedSilenceMs = -1;
      detector.evaluate = async (input) => {
        const decision = await evaluate(input);
        if (decision.decision === "commit") committedSilenceMs = input.silenceMs;
        // The detector took 300 ms: that time must not be taken off his speech end.
        nowSpy.mockReturnValue(stamp + 300);
        return decision;
      };
      const listener = new Listener({
        cacheDir: tmpdir(),
        language: null,
        endpointDetector: detector,
        streamingAsrGate: gate,
        onState: () => undefined,
        onSpeechStart: () => undefined,
        onUtterance: (_text, _sttMs, _speaker, _stats, meta) =>
          heard.push({ ...meta, calledAt: Date.now() }),
        onError: (msg) => {
          throw new Error(msg);
        },
      });
      const internal = listener as unknown as {
        models: Promise<unknown>;
        loadedModels: unknown;
        vadState: unknown;
      };
      let speechMode = true;
      const stubModels = {
        vad: async () => ({
          output: { data: new Float32Array([speechMode ? 0.92 : 0.02]) },
          stateN: internal.vadState,
        }),
        transcribe: async () => ({ text: "what time is it?" }),
      };
      internal.models = Promise.resolve(stubModels);
      internal.loadedModels = stubModels;

      listener.feed(makeTonePcm(0.416, 16_000, 240, 175, 0.25, 0.12));
      await vi.waitFor(() => {
        expect(gate.latestText).toBe("what time is it?");
      });
      speechMode = false;
      listener.feed(new Float32Array(7 * 512));

      await vi.waitFor(() => {
        expect(heard).toHaveLength(1);
      });
      // The commit time minus the trailing silence that had to pass before it.
      expect(committedSilenceMs).toBeGreaterThan(0);
      expect(heard[0]?.speechEndAt).toBe(stamp - committedSilenceMs);
      expect(heard[0]?.speechEndAt).toBeLessThanOrEqual(heard[0]?.calledAt ?? 0);
      await listener.dispose();
    });

    it("the utterance meta carries when his speech began", async () => {
      const startStamp = 1_800_000_000_000;
      const endStamp = startStamp + 4_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startStamp);
      const heard: Array<{ speechStartAt?: number; speechEndAt?: number }> = [];
      const gate = new MoonshineV2StreamingGate({
        tier: "small",
        hopMs: 96,
        windowMs: 2_000,
        autoFlushOnSilence: false,
        decodeWindow: async () => "what time is it?",
      });
      const detector = new SmartTurnV3EndpointDetector({ pauseTriggerMs: 180, maxHoldMs: 1_400 });
      const listener = new Listener({
        cacheDir: tmpdir(),
        language: null,
        endpointDetector: detector,
        streamingAsrGate: gate,
        onState: () => undefined,
        onSpeechStart: () => undefined,
        onUtterance: (_text, _sttMs, _speaker, _stats, meta) => heard.push({ ...meta }),
        onError: (msg) => {
          throw new Error(msg);
        },
      });
      const internal = listener as unknown as {
        models: Promise<unknown>;
        loadedModels: unknown;
        vadState: unknown;
      };
      let speechMode = true;
      const stubModels = {
        vad: async () => ({
          output: { data: new Float32Array([speechMode ? 0.92 : 0.02]) },
          stateN: internal.vadState,
        }),
        transcribe: async () => ({ text: "what time is it?" }),
      };
      internal.models = Promise.resolve(stubModels);
      internal.loadedModels = stubModels;

      // The clock reads startStamp while the first voiced frame is detected.
      listener.feed(makeTonePcm(0.416, 16_000, 240, 175, 0.25, 0.12));
      await vi.waitFor(() => {
        expect(gate.latestText).toBe("what time is it?");
      });
      // Seconds later the silence arrives: the clock has moved on.
      nowSpy.mockReturnValue(endStamp);
      speechMode = false;
      listener.feed(new Float32Array(7 * 512));

      await vi.waitFor(() => {
        expect(heard).toHaveLength(1);
      });
      expect(heard[0]?.speechStartAt).toBe(startStamp);
      expect(heard[0]?.speechStartAt).toBeLessThanOrEqual(heard[0]?.speechEndAt ?? 0);
      await listener.dispose();
    });

    it("registers OnnxVoice Kokoro-82M session in ResourceGovernor.onnxPool and evicts cleanly after 5-min idle", async () => {
      const gov = new ResourceGovernor();
      let engineDisposed = false;
      const voice = new OnnxVoice({
        cacheDir: tmpdir(),
        voice: "af_heart",
        speed: 1,
        resourceGovernor: gov,
        loadEngine: async () => ({
          generate: async () => ({
            audio: makeTonePcm(0.1, 24_000, 260),
            sampling_rate: 24_000,
          }),
          dispose: () => {
            engineDisposed = true;
          },
        }),
      });

      const out = await voice.synthesize("Hello there.", "en");
      expect(out.sampleRate).toBe(24_000);
      expect(gov.onnxPool.list().some((s) => s.id === "voice:tts:kokoro")).toBe(true);

      const evicted = await gov.onnxPool.evictIdle(Date.now() + 6 * 60_000);
      expect(evicted).toContain("voice:tts:kokoro");
      expect(engineDisposed).toBe(true);
      await voice.dispose();
    });

    it("keeps HUB_MODEL_PINS untouched (6 entries) and fails closed on unverified opt-in voice pins", async () => {
      expect(Object.keys(HUB_MODEL_PINS)).toHaveLength(6);
      expect(HELPER_MODEL_KEYS).toHaveLength(8);

      expect(OPT_IN_VOICE_HELPER_KEYS).toEqual([
        "smartTurnV3",
        "moonshineV2Streaming",
      ]);
      expect(OPT_IN_VOICE_HELPER_SPECS.smartTurnV3.pinId).toBe("smart-turn-v3-int8");
      expect(describeOptInVoiceHelper("smartTurnV3").upstreamPinVerified).toBe(true);
      expect(isOptInVoiceModelPinVerified("smart-turn-v3-int8")).toBe(true);
      expect(assertOptInVoiceModelPinDownloadAllowed("smart-turn-v3-int8").revision).toBe(
        "f766f81d3cfdf7737ac64aad813d91bbfd56bf93",
      );

      for (const pin of Object.values(OPT_IN_VOICE_MODEL_PINS)) {
        expect(pin.optInOnly).toBe(true);
        expect(pin.defaultEnabled).toBe(false);
        if (pin.id === "smart-turn-v3-int8") continue;
        expect(isOptInVoiceModelPinVerified(pin.id)).toBe(false);
        expect(() => assertOptInVoiceModelPinDownloadAllowed(pin.id)).toThrow(/unverified/i);
      }

      // Local BYO ONNX verification succeeds with explicit SHA-256 + consent, refuses mismatch/placeholder
      const dir = mkdtempSync(join(tmpdir(), "p4-voice-pin-"));
      tempDirs.push(dir);
      const modelPath = join(dir, "smart-turn-v3.onnx");
      const fakeOnnx = Buffer.from("ONNX_VOICE_TEST_WEIGHTS_V3");
      writeFileSync(modelPath, fakeOnnx);
      const digest = createHash("sha256").update(fakeOnnx).digest("hex");

      const ok = await loadVerifiedByoVoiceOnnx({
        path: modelPath,
        expectedSha256: digest,
        consentGranted: true,
        allowedRoot: dir,
      });
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.sha256).toBe(digest);

      const placeholderRefused = await loadVerifiedByoVoiceOnnx({
        path: modelPath,
        expectedSha256: OPT_IN_VOICE_MODEL_PINS["moonshine-v2-streaming-small"].file.sha256,
        consentGranted: true,
        allowedRoot: dir,
      });
      expect(placeholderRefused.ok).toBe(false);
      if (!placeholderRefused.ok) {
        expect(placeholderRefused.code).toBe("unverified-placeholder-pin");
      }
    });
  });

  describe("3. Playback AudioWorklet Ring Buffer, Zero-GC Meter & Graceful Fallback", () => {
    it("playback-worklet.js implements 10ms jitter buffer, 5ms clickless OLA crossfade, 25ms filler abort, and RMS/ACK messages", () => {
      const sr = 48_000;
      const harness = loadPlaybackWorkletHarness(sr);

      // 1. 10 ms jitter buffer (480 samples): enqueuing 6.7 ms (320 samples) stays silent while buffering
      const shortChunk = new Float32Array(320).fill(0.5);
      harness.post({ type: "enqueue", samples: shortChunk, chunkId: 1, text: "Hi" });
      const silentBlock = harness.renderBlock(128);
      expect(Math.max(...silentBlock.map(Math.abs))).toBe(0);

      // 2. Enqueue a second streaming chunk (20 ms, -0.5) with 5 ms (240 samples) OLA crossfade -> crosses jitter threshold!
      const chunk2 = new Float32Array(960).fill(-0.5);
      harness.post({
        type: "enqueue",
        samples: chunk2,
        chunkId: 2,
        text: "there",
        crossfadeSamples: 240,
      });

      const rendered: number[] = [];
      for (let b = 0; b < 12; b += 1) {
        rendered.push(...harness.renderBlock(128));
      }

      // Check smooth overlap-add transition across chunk 1 (+0.5) -> chunk 2 (-0.5) seam (zero 1.0 step click!)
      const seamRegion = rendered.slice(0, 700);
      let maxSampleJump = 0;
      for (let i = 1; i < seamRegion.length; i += 1) {
        const diff = Math.abs((seamRegion[i] ?? 0) - (seamRegion[i - 1] ?? 0));
        if (diff > maxSampleJump) maxSampleJump = diff;
      }
      expect(maxSampleJump).toBeLessThan(0.04);
      expect(seamRegion.some((v) => v > 0.45)).toBe(true);
      expect(seamRegion.some((v) => v < -0.45)).toBe(true);
      expect(harness.messages.some((m) => m["type"] === "chunk-started" && m["chunkId"] === 1)).toBe(
        true,
      );
      expect(harness.messages.some((m) => m["type"] === "rms")).toBe(true);

      // 3. 25 ms filler crossfade abort: enqueue long filler (200 ms of +0.4), then abort with TTS frame 0 (40 ms of -0.4)
      const filler = new Float32Array(sr * 0.2).fill(0.4);
      harness.post({ type: "enqueue", samples: filler, chunkId: 10, immediate: true });
      harness.renderBlock(128);

      const ttsFrame0 = new Float32Array(sr * 0.04).fill(-0.4);
      harness.post({
        type: "enqueue",
        samples: ttsFrame0,
        chunkId: 11,
        text: "Real answer",
        abortActiveFadeSamples: Math.round(sr * 0.025),
        immediate: true,
      });

      const abortOut: number[] = [];
      for (let b = 0; b < 25; b += 1) {
        abortOut.push(...harness.renderBlock(128));
      }
      expect(abortOut.some((v) => v < -0.35)).toBe(true);
      expect(harness.messages.some((m) => m["type"] === "drained")).toBe(true);
    });

    it("VoiceIO runs AudioWorklet ring mode, avoids per-frame meter GC, and falls back gracefully without AudioWorklet", async () => {
      interface VoiceIOLike {
        readonly playbackMode: "worklet" | "buffer-source";
        preparePlayback(): Promise<boolean>;
        play(
          samples: Float32Array,
          sampleRate: number,
          options?: {
            chunkId?: number;
            text?: string;
            streaming?: boolean;
            isFiller?: boolean;
          },
        ): { startAtSec: number; durationSec: number } | null;
        stopPlayback(fadeOutMs?: number): void;
        getMeterBufferAllocations(): number;
        dispose(): void;
      }
      interface VoiceModule {
        VoiceIO: new (callbacks: {
          onMicAudio: (samples: Float32Array) => void;
          onSpeakingChange: (speaking: boolean) => void;
          onLevel: (level: number) => void;
          onPlaybackScheduled?: (ack: {
            chunkId?: number;
            text?: string;
            phase?: string;
          }) => void;
        }) => VoiceIOLike;
      }
      const { VoiceIO } = await importRenderer<VoiceModule>("src/renderer/src/voice.ts");

      const target = globalThis as Record<string, unknown>;
      const origAudioContext = target["AudioContext"];
      const origWorkletNode = target["AudioWorkletNode"];
      const origRaf = target["requestAnimationFrame"];
      const origCancelRaf = target["cancelAnimationFrame"];

      try {
        // --- Part A: Full AudioWorklet ring buffer mode ---
        const posted: unknown[] = [];
        const workletMsgHolder: { fn: ((ev: { data: unknown }) => void) | null } = { fn: null };
        const fakeTime = 5.0;

        class MockWorkletNode {
          port = {
            postMessage: (msg: unknown) => {
              posted.push(msg);
            },
            set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
              workletMsgHolder.fn = fn;
            },
            get onmessage() {
              return workletMsgHolder.fn;
            },
          };
          connect() {
            return undefined;
          }
          disconnect() {
            return undefined;
          }
        }

        const analyserCalls: Float32Array[] = [];
        class MockAudioContext {
          sampleRate = 48_000;
          state = "running";
          get currentTime() {
            return fakeTime;
          }
          destination = {};
          audioWorklet = {
            addModule: vi.fn(async () => undefined),
          };
          createAnalyser() {
            return {
              fftSize: 1024,
              connect: () => undefined,
              getFloatTimeDomainData: (buf: Float32Array) => {
                analyserCalls.push(buf);
                buf.fill(0.05);
              },
            };
          }
          createBuffer(ch: number, len: number, sr: number) {
            const data = new Float32Array(len);
            return {
              numberOfChannels: ch,
              length: len,
              sampleRate: sr,
              getChannelData: () => data,
              copyToChannel: () => undefined,
            };
          }
          createBufferSource() {
            return {
              buffer: null,
              onended: null as (() => void) | null,
              connect: () => undefined,
              start: () => undefined,
              stop: () => undefined,
              disconnect: () => undefined,
            };
          }
          createGain() {
            return {
              gain: { value: 1 },
              connect: () => undefined,
              disconnect: () => undefined,
            };
          }
          close() {
            return Promise.resolve();
          }
        }

        target["AudioContext"] = MockAudioContext;
        target["AudioWorkletNode"] = MockWorkletNode;

        const scheduledAcks: { chunkId?: number; text?: string; phase?: string }[] = [];
        const levels: number[] = [];
        const speakingChanges: boolean[] = [];

        const voice = new VoiceIO({
          onMicAudio: () => undefined,
          onSpeakingChange: (s) => speakingChanges.push(s),
          onLevel: (l) => levels.push(l),
          onPlaybackScheduled: (ack) => scheduledAcks.push(ack),
        });

        expect(await voice.preparePlayback()).toBe(true);
        expect(voice.playbackMode).toBe("worklet");

        // Filler followed by real TTS triggers 25 ms overlap-add crossfade abort
        voice.play(makeTonePcm(0.15, 24_000, 240), 24_000, { isFiller: true });
        voice.play(makeTonePcm(0.2, 24_000, 300), 24_000, {
          chunkId: 42,
          text: "Ready.",
          streaming: true,
        });

        expect(posted).toHaveLength(2);
        const secondMsg = posted[1] as {
          type: string;
          abortActiveFadeSamples: number;
          chunkId: number;
        };
        expect(secondMsg.type).toBe("enqueue");
        expect(secondMsg.chunkId).toBe(42);
        expect(secondMsg.abortActiveFadeSamples).toBeGreaterThan(0);

        // Worklet RMS + chunk-started + drained ACKs flow cleanly back to VoiceIO
        workletMsgHolder.fn?.({ data: { type: "rms", rms: 0.1 } });
        workletMsgHolder.fn?.({
          data: {
            type: "chunk-started",
            chunkId: 42,
            text: "Ready.",
            audioTimeSec: 5.01,
            durationSec: 0.2,
          },
        });
        workletMsgHolder.fn?.({ data: { type: "drained" } });

        expect(levels.some((v) => v > 0)).toBe(true);
        expect(scheduledAcks.some((a) => a.chunkId === 42 && a.text === "Ready.")).toBe(true);
        // The hearing record tells the two apart by this field; it was dropped once on the way.
        expect(scheduledAcks.some((a) => a.chunkId === 42 && a.phase === "scheduled")).toBe(true);
        expect(scheduledAcks.some((a) => a.chunkId === 42 && a.phase === "started")).toBe(true);
        expect(speakingChanges.at(-1)).toBe(false);

        voice.stopPlayback(25);
        const clearMsg = posted.at(-1) as { type: string; fadeSamples: number };
        expect(clearMsg.type).toBe("clear");
        expect(clearMsg.fadeSamples).toBe(Math.round(48_000 * 0.025));
        voice.dispose();

        // --- Part B: Graceful AudioBufferSourceNode fallback & zero-GC reusable meterBuffer ---
        target["AudioWorkletNode"] = undefined;
        const rafHolder: { cb: ((t: number) => void) | null } = { cb: null };
        target["requestAnimationFrame"] = (cb: (t: number) => void) => {
          rafHolder.cb = cb;
          return 1;
        };
        target["cancelAnimationFrame"] = () => {
          rafHolder.cb = null;
        };
        analyserCalls.length = 0;

        const fallbackVoice = new VoiceIO({
          onMicAudio: () => undefined,
          onSpeakingChange: () => undefined,
          onLevel: () => undefined,
        });
        expect(await fallbackVoice.preparePlayback()).toBe(false);
        expect(fallbackVoice.playbackMode).toBe("buffer-source");

        const sched = fallbackVoice.play(makeTonePcm(0.2, 24_000, 260), 24_000, { chunkId: 7 });
        expect(sched).not.toBeNull();

        // Pump 10 animation frames and assert meterBuffer was allocated ONLY ONCE (zero 60-fps GC!)
        for (let f = 0; f < 10; f += 1) {
          const cb = rafHolder.cb;
          rafHolder.cb = null;
          cb?.(f * 16.6);
        }
        expect(analyserCalls.length).toBeGreaterThanOrEqual(5);
        expect(new Set(analyserCalls).size).toBe(1);
        expect(fallbackVoice.getMeterBufferAllocations()).toBe(1);
        fallbackVoice.dispose();
      } finally {
        target["AudioContext"] = origAudioContext;
        target["AudioWorkletNode"] = origWorkletNode;
        target["requestAnimationFrame"] = origRaf;
        target["cancelAnimationFrame"] = origCancelRaf;
      }
    });
  });

  describe("4. parseProsodyScript() & Panel-Compliant Voiced Micro-Fillers (Trap #2)", () => {
    it("wires parseProsodyScript() into Speaker with zero tag leakage, silence padding, and CompanionState/UserVocalTone modulation", async () => {
      expect(
        stripProsodyMarkers("Hold on [pause 300ms] [whisper] I checked **this**.\n[emphasis] Done!"),
      ).toBe("Hold on I checked **this**.\nDone!");

      const quietPlan = parseProsodyScript("[whisper] Sleep well.", {
        userVocalTone: "whisper",
        companionState: { mood: "calm", energy: "low" },
      });
      const rushedPlan = parseProsodyScript("[emphasis] Deploy finished!", {
        userVocalTone: "rushed",
        companionState: { mood: "playful", energy: "bright" },
      });
      expect(quietPlan.speakText).toBe("Sleep well.");
      expect(quietPlan.gainScale).toBeLessThan(0.55);
      expect(quietPlan.speedScale).toBeLessThan(1.0);
      expect(rushedPlan.speakText).toBe("Deploy finished!");
      expect(rushedPlan.speedScale).toBeGreaterThan(1.08);
      expect(rushedPlan.gestureHints).toContain("nod");

      const spokenCalls: { text: string; prosody?: ProsodyHints }[] = [];
      const emitted: { samples: Float32Array; meta?: SpeakerAudioMeta }[] = [];
      const baseSamples = makeTonePcm(0.1, 24_000, 250);

      const backend: VoiceBackend = {
        label: "mock-prosody-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async (text) => {
          spokenCalls.push({ text });
          return { samples: baseSamples.slice(), sampleRate: 24_000 };
        },
        async *synthesizeStream(text, _lang, prosody) {
          spokenCalls.push({ text, prosody });
          yield {
            samples: baseSamples.slice(),
            sampleRate: 24_000,
            text,
            chunkIndex: 0,
            isFinal: true,
          };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      };

      const speaker = new Speaker({
        backend,
        language: "en",
        getCompanionState: () => ({ mood: "concerned", energy: "low" }),
        getUserVocalTone: () => "whisper",
        onAudio: (samples, _sr, meta) => emitted.push({ samples, meta }),
        onError: (msg) => {
          throw new Error(msg);
        },
      });

      speaker.say("[pause 300ms] [sigh] [whisper] Everything is quiet now.");
      await vi.waitFor(() => {
        expect(emitted).toHaveLength(1);
      });

      // Zero prosody tag leakage to TTS backend OR emitted text metadata!
      expect(spokenCalls[0]?.text).toBe("Everything is quiet now.");
      expect(emitted[0]?.meta?.text).toBe("Everything is quiet now.");
      expect(emitted[0]?.meta?.text).not.toMatch(/\[(pause|sigh|whisper|emphasis|quiet)/i);

      // 300 ms leading pause was padded cleanly (7200 samples @ 24 kHz)
      expect(emitted[0]?.samples.length).toBe(baseSamples.length + Math.round(24_000 * 0.3));
      expect(emitted[0]?.meta?.gainScale).toBeLessThanOrEqual(0.5);
      expect(emitted[0]?.meta?.speedScale).toBeLessThan(0.92);
      expect(emitted[0]?.meta?.gestureHints).toContain("perk");
      expect(emitted[0]?.meta?.pauseMs).toBe(300);
    });

    it("enforces Trap #2: >=4 character variants (<2MB RAM), zero double-speak on standalone wake, earcon-only inline wake, >=650ms grace timer, >=15s cooldown & 25ms crossfade abort", async () => {
      // A. VoiceMicroFillerCache invariants
      for (const lang of ["en", "ja", "zh"] as const) {
        const phrases = buildCharacterVoicedFillerPhrases({ language: lang, userAddress: "Captain" });
        expect(phrases["wake-voiced"].length).toBeGreaterThanOrEqual(4);
        expect(phrases["activity-voiced"].length).toBeGreaterThanOrEqual(4);
      }
      const cache = new VoiceMicroFillerCache({ language: "en", userAddress: "Captain" });
      expect(cache.totalBytes).toBeLessThan(MAX_FILLER_CACHE_BYTES);
      expect(cache.getVoicedVariants("wake-voiced").length).toBeGreaterThanOrEqual(4);
      expect(cache.getVoicedVariants("activity-voiced").length).toBeGreaterThanOrEqual(4);

      const seenVariantIds = new Set<string>();
      let prevId = "";
      for (let i = 0; i < 4; i += 1) {
        const clip = cache.nextVoiced("activity-voiced");
        expect(clip?.voiced).toBe(true);
        expect(clip?.variantId).toBeTruthy();
        expect(clip?.variantId).not.toBe(prevId);
        prevId = clip?.variantId ?? "";
        seenVariantIds.add(prevId);
      }
      expect(seenVariantIds.size).toBe(4);

      // B. Full controller Trap #2 checks with deterministic fake timers
      vi.useFakeTimers();
      let clockMs = 100_000;
      vi.setSystemTime(clockMs);

      const events: VoiceEvent[] = [];
      const brainInputs: string[] = [];
      let speakBackendCalls = 0;
      const backend: VoiceBackend = {
        label: "mock-trap2-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => {
          speakBackendCalls += 1;
          return { samples: makeTonePcm(0.15, 24_000, 280), sampleRate: 24_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      };

      const config = makeConfigStore({
        voice: {
          ...ConfigSchema.parse({}).voice,
          speak: "always",
          needsName: true,
          alwaysListening: false,
        },
      });

      const controller = createVoiceController({
        config,
        mainWindow: () => null,
        brain: () => null,
        onSpokenSend: (text) => brainInputs.push(text),
        sendToWindow: (_ch, ev) => events.push(ev as VoiceEvent),
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        createBackendOverride: () => backend,
        now: () => new Date(clockMs),
      });

      await controller.createVoice();
      const createdListener = controller.listener();
      if (createdListener) {
        createdListener.warm = async () => undefined;
      }
      controller.setListening(true);

      const triggerUtterance = async (text: string): Promise<void> => {
        const l = controller.listener() as unknown as {
          options: { onUtterance: (t: string) => void };
        };
        l.options.onUtterance(text);
        await vi.advanceTimersByTimeAsync(10);
      };

      // 1. Standalone wake ("Hey Astra") -> voiced filler REPLACES speaker.say(wakeReplyFor) (ZERO double-speak!)
      events.length = 0;
      await triggerUtterance("Hey Astra");
      const standaloneAudios = events.filter(isAudioEvent);
      expect(standaloneAudios).toHaveLength(1);
      expect(standaloneAudios[0]?.isFiller).toBe(true);
      expect(standaloneAudios[0]?.voiced).toBe(true);
      expect(standaloneAudios[0]?.fillerVariantId).toMatch(/^wake-voiced-/);
      expect(speakBackendCalls).toBe(0);
      expect(brainInputs).toHaveLength(0);

      // 2. Inline wake ("Hey Astra, what time is it?") -> soft earcon ONLY (never voiced filler!)
      clockMs += VOICED_FILLER_COOLDOWN_MS + 1_000;
      vi.setSystemTime(clockMs);
      events.length = 0;
      await triggerUtterance("Hey Astra, what time is it?");
      const inlineAudios = events.filter(isAudioEvent);
      expect(inlineAudios).toHaveLength(1);
      expect(inlineAudios[0]?.isFiller).toBe(true);
      expect(inlineAudios[0]?.voiced).toBe(false);
      expect(brainInputs).toEqual(["what time is it?"]);

      // 3. Fast reply (< 650 ms): NO voiced activity filler fires!
      clockMs += VOICED_FILLER_COOLDOWN_MS + 1_000;
      vi.setSystemTime(clockMs);
      events.length = 0;
      const thinkingEvent: BrainEvent = {
        type: "status",
        state: "thinking",
        spoken: true,
        initiated: false,
      };
      controller.onBrainEvent(thinkingEvent);
      clockMs += 200;
      await vi.advanceTimersByTimeAsync(200);
      controller.onBrainEvent({ type: "text", delta: "It is three o'clock." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await vi.advanceTimersByTimeAsync(1_000);
      const fastFillers = events.filter(isAudioEvent).filter((e) => e.isFiller && e.voiced);
      expect(fastFillers).toHaveLength(0);

      // He asked in German while she is set to English: her English "One second..." stays unsaid,
      // for this answer and for her second go at it.
      for (const other of [{ otherLanguage: true }, { correction: true }]) {
        clockMs += VOICED_FILLER_COOLDOWN_MS + 1_000;
        vi.setSystemTime(clockMs);
        events.length = 0;
        controller.onBrainEvent({ ...thinkingEvent, ...other });
        controller.onBrainEvent({ type: "activity", label: "Looking it up" });
        clockMs += VOICED_FILLER_GRACE_MS + 60;
        await vi.advanceTimersByTimeAsync(VOICED_FILLER_GRACE_MS + 60);
        expect(events.filter(isAudioEvent).filter((e) => e.voiced)).toHaveLength(0);
        controller.onBrainEvent({ type: "status", state: "idle" });
      }

      // 4. Slow cold-KV / tool wait crossing >= 650 ms -> voiced filler fires, then 25 ms crossfade abort on TTS frame 0!
      clockMs += VOICED_FILLER_COOLDOWN_MS + 1_000;
      vi.setSystemTime(clockMs);
      events.length = 0;
      controller.onBrainEvent(thinkingEvent);
      controller.onBrainEvent({ type: "activity", label: "Checking calendar" });

      // At 600 ms (< 650 ms grace), still ZERO voiced filler!
      clockMs += VOICED_FILLER_GRACE_MS - 50;
      await vi.advanceTimersByTimeAsync(VOICED_FILLER_GRACE_MS - 50);
      expect(events.filter(isAudioEvent).filter((e) => e.voiced)).toHaveLength(0);

      // Crossing 650 ms fires voiced activity filler!
      clockMs += 60;
      await vi.advanceTimersByTimeAsync(60);
      const slowFillers = events.filter(isAudioEvent).filter((e) => e.isFiller && e.voiced);
      expect(slowFillers).toHaveLength(1);
      const firstVariantId = slowFillers[0]?.fillerVariantId;
      expect(firstVariantId).toMatch(/^activity-voiced-/);

      // Real TTS frame 0 arrives 50 ms later while voiced filler is still playing -> 25 ms crossfade abort stop!
      clockMs += 50;
      vi.setSystemTime(clockMs);
      controller.onBrainEvent({ type: "text", delta: "You are free all afternoon." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await vi.advanceTimersByTimeAsync(50);

      const abortStopIdx = events.findIndex(
        (e) => isStopEvent(e) && e.fadeOutMs === FILLER_ABORT_CROSSFADE_MS,
      );
      const realTtsIdx = events.findIndex((e) => isAudioEvent(e) && !e.isFiller);
      expect(abortStopIdx).toBeGreaterThan(-1);
      expect(realTtsIdx).toBeGreaterThan(abortStopIdx);

      // 5. Cooldown (< 15 s) suppresses a second voiced filler; >= 15 s rotates to a different variant!
      clockMs += 5_000;
      vi.setSystemTime(clockMs);
      events.length = 0;
      controller.onBrainEvent(thinkingEvent);
      clockMs += VOICED_FILLER_GRACE_MS + 20;
      await vi.advanceTimersByTimeAsync(VOICED_FILLER_GRACE_MS + 20);
      expect(events.filter(isAudioEvent).filter((e) => e.voiced)).toHaveLength(0);
      controller.onBrainEvent({ type: "status", state: "idle" });

      clockMs += VOICED_FILLER_COOLDOWN_MS + 1_000;
      vi.setSystemTime(clockMs);
      events.length = 0;
      controller.onBrainEvent(thinkingEvent);
      clockMs += VOICED_FILLER_GRACE_MS + 20;
      await vi.advanceTimersByTimeAsync(VOICED_FILLER_GRACE_MS + 20);
      const nextFillers = events.filter(isAudioEvent).filter((e) => e.voiced);
      expect(nextFillers).toHaveLength(1);
      expect(nextFillers[0]?.fillerVariantId).not.toBe(firstVariantId);

      await controller.dispose();
    });

    it("plays one soft earcon when a spoken reply waits on a long read of her brain, none under Do Not Disturb", async () => {
      vi.useFakeTimers();
      let clockMs = 100_000;
      vi.setSystemTime(clockMs);
      const events: VoiceEvent[] = [];
      const backend: VoiceBackend = {
        label: "mock-waiting-tts",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: makeTonePcm(0.15, 24_000, 280), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      };
      const config = makeConfigStore({
        voice: { ...ConfigSchema.parse({}).voice, speak: "always", alwaysListening: false },
      });
      const controller = createVoiceController({
        config,
        mainWindow: () => null,
        brain: () => null,
        onSpokenSend: () => undefined,
        sendToWindow: (_ch, ev) => events.push(ev as VoiceEvent),
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        createBackendOverride: () => backend,
        now: () => new Date(clockMs),
      });
      await controller.createVoice();
      const spokenTurn: BrainEvent = {
        type: "status",
        state: "thinking",
        spoken: true,
        initiated: false,
      };
      const longRead = async (): Promise<VoiceEvent[]> => {
        clockMs += 60_000;
        vi.setSystemTime(clockMs);
        events.length = 0;
        controller.onBrainEvent(spokenTurn);
        for (const progress of [0.25, 0.5, 0.75, 1]) {
          controller.onBrainEvent({ type: "waiting", label: "Still thinking", progress });
          clockMs += 10_000;
          vi.setSystemTime(clockMs);
        }
        controller.onBrainEvent({ type: "waiting", label: null, progress: null });
        controller.onBrainEvent({ type: "status", state: "idle" });
        await vi.advanceTimersByTimeAsync(10);
        return events.filter(isAudioEvent).filter((e) => e.isFiller && e.voiced === false);
      };

      expect(await longRead()).toHaveLength(1);
      await config.update({ doNotDisturb: true });
      expect(await longRead()).toHaveLength(0);

      await controller.dispose();
    });
  });

  describe("5. ExpressiveGpuTts Config, supportBundle Redaction, VoiceController Wiring & #sec-voice UI", () => {
    it("defaults voice.expressiveGpuTts OFF, seals authToken, and redacts tokens/hosts/pins/caCertPem in supportBundle", () => {
      const parsed = ConfigSchema.parse({});
      expect(parsed.voice.expressiveGpuTts).toBeUndefined();

      const customPin = "a".repeat(64);
      const withExpressive = ConfigSchema.parse({
        voice: {
          expressiveGpuTts: {
            enabled: false,
            userConsented: false,
            mode: "lan-pinned",
            provider: "qwen3-tts-lan",
            endpointUrl: "https://tts-rig.internal.lan:8443",
            pinnedCertSha256: customPin,
            authToken: "expr-secret-token-998877",
            caCertPem: "-----BEGIN CERTIFICATE-----\nFAKECERTDATA12345\n-----END CERTIFICATE-----",
          },
        },
      });
      expect(withExpressive.voice.expressiveGpuTts?.enabled).toBe(false);
      expect(withExpressive.voice.expressiveGpuTts?.provider).toBe("qwen3-tts-lan");
      expect(SEALED_CONFIG_PATHS["voice.expressiveGpuTts.authToken"]).toBe("string");

      const masked = maskConfigSecrets(
        withExpressive as unknown as Record<string, unknown>,
      ) as unknown as Config;
      expect(masked.voice.expressiveGpuTts?.authToken).toBe(MASKED_SECRET);

      for (const field of [
        "expressive_gpu_tts",
        "expressiveGpuTtsToken",
        "expressiveTtsToken",
        "expressiveTtsUrl",
        "expressiveTtsHost",
        "expressiveAuthToken",
        "authTokenEnv",
      ]) {
        expect(FORBIDDEN_BUNDLE_FIELDS).toContain(field);
      }

      const lists = collectConfigRedactionLists(withExpressive);
      const rawLog = [
        `Connecting to https://tts-rig.internal.lan:8443`,
        `Bearer expr-secret-token-998877`,
        `pin=${customPin}`,
        `ca=-----BEGIN CERTIFICATE-----\nFAKECERTDATA12345\n-----END CERTIFICATE-----`,
      ].join("\n");
      const { text: redacted } = redactSupportText(rawLog, lists.identifiers, lists.credentials);
      expect(redacted).not.toContain("expr-secret-token-998877");
      expect(redacted).not.toContain("tts-rig.internal.lan");
      expect(redacted).not.toContain(customPin);
      expect(redacted).not.toContain("FAKECERTDATA12345");
    });

    it("wires expressiveGpuTtsConfig, lazy resourceGovernor, getFreeVramBytes, isGameModeActive & isOffline cleanly into createVoiceController", async () => {
      const gov = new ResourceGovernor({ vramBudgetProfile: "24gb" });
      let gameMode = false;
      let offline = false;
      const expressiveCfg: ExpressiveGpuTtsConfig = {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "qwen3-tts",
        provider: "local-qwen3-tts",
        endpointUrl: "http://127.0.0.1:9090",
        model: "qwen3-tts-0.6b",
        voice: "astra",
        sampleRate: 24_000,
        responseFormat: "pcm_s16le",
        pinnedCertSha256: "",
        timeoutMs: 10_000,
        minVramGb: 16,
        minFreeVramGb: 2.0,
        allowBelow16GbOverride: false,
      };

      const controller = createVoiceController({
        config: makeConfigStore(),
        mainWindow: () => null,
        brain: () => null,
        sendToWindow: () => undefined,
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        expressiveGpuTtsConfig: () => expressiveCfg,
        resourceGovernor: () => gov,
        getFreeVramBytes: async () => 12 * 1024 ** 3,
        isGameModeActive: () => gameMode,
        isOffline: () => offline,
      });

      await controller.createVoice();
      expect(controller.voiceBackend()).toBeInstanceOf(ExpressiveGpuTtsBackend);
      expect(controller.expressiveTtsStatus()?.gpuEligible).toBe(true);

      gameMode = true;
      expect(controller.expressiveTtsStatus()?.gameModeYielded).toBe(true);
      offline = true;
      expect(controller.expressiveTtsStatus()).not.toBeNull();

      await controller.dispose();
    });

    it("mounts the microphone in #sec-voice and Expressive GPU Voice controls in #sec-hearing while keeping raw telemetry in #audio-calibration-root", async () => {
      const { mountPhase1ControlCenterPanels } = await importRenderer<{
        mountPhase1ControlCenterPanels: (bridge: SettingsBridge) => void;
      }>("src/renderer/src/settings/phase1Panels.ts");

      const sandbox = createHappyDomSandbox();
      try {
        sandbox.window.document.documentElement.innerHTML = SETTINGS_HTML;
        const selectedDevices: { preferredDeviceId: string; preferredLabel?: string }[] = [];

        const bridge = {
          getMicHotplugState: vi.fn(async () => ({
            status: "connected" as const,
            activeDeviceId: "usb-mic-1",
            activeLabel: "HyperX SoloCast",
            preferred: { preferredDeviceId: "usb-mic-1", preferredLabel: "HyperX SoloCast" },
            usingFallbackDefault: false,
            lastReason: "ready",
            reconnectAttempts: 0,
            devices: [
              { deviceId: "default", label: "System default", groupId: "g0" },
              { deviceId: "usb-mic-1", label: "HyperX SoloCast", groupId: "g1" },
            ],
            updatedAtMs: Date.now(),
          })),
          selectMicDevice: vi.fn(
            async (pref: { preferredDeviceId: string; preferredLabel?: string }) => {
              selectedDevices.push(pref);
              return {
                status: "connected" as const,
                activeDeviceId: pref.preferredDeviceId,
                activeLabel: pref.preferredLabel ?? "System default",
                preferredDeviceId: pref.preferredDeviceId,
                usingFallbackDefault: false,
                lastReason: "selected",
                reconnectAttempts: 0,
                devices: [],
                updatedAtMs: Date.now(),
              };
            },
          ),
          getCallHushingState: vi.fn(async () => ({
            active: false,
            phase: "clear" as const,
            source: "none" as const,
            streamCount: 0,
            appName: null,
            updatedAtMs: Date.now(),
          })),
          getExpressiveTtsStatus: vi.fn(async () => ({
            enabled: false,
            userConsented: false,
            mode: "off" as const,
            engine: "qwen3-tts" as const,
            activeBackend: "onnx-fallback" as const,
            endpointHost: null,
            endpointScope: "none" as const,
            tlsPinned: false,
            pinPrefix: null,
            vramTier: "24gb+" as const,
            gpuEligible: false,
            gameModeYielded: false,
            lastFallbackReason: "disabled",
            lastError: null,
            lastLatencyMs: null,
            updatedAtMs: Date.now(),
          })),
        } as unknown as SettingsBridge;

        mountPhase1ControlCenterPanels(bridge);
        await vi.waitFor(() => {
          const micSel = sandbox.window.document.getElementById("voice-live-mic-select") as unknown as {
            options?: { length: number };
          } | null;
          expect(micSel?.options?.length ?? 0).toBeGreaterThanOrEqual(2);
        });

        const secVoice = sandbox.window.document.getElementById("sec-voice");
        const devRoot = sandbox.window.document.getElementById("audio-calibration-root");
        const technical = sandbox.window.document.getElementById("sec-hearing");
        expect(secVoice).not.toBeNull();
        expect(technical).not.toBeNull();
        expect(devRoot).not.toBeNull();

        // The microphone is for everyone; a voice of the graphics card is under Advanced
        const voiceMic = secVoice?.querySelector("#voice-live-mic-select");
        const modeSelect = technical?.querySelector("#voice-expressive-mode") as unknown as {
          value: string;
          dispatchEvent: (ev: unknown) => boolean;
        } | null;
        const consent = technical?.querySelector("#voice-expressive-consent") as unknown as {
          checked: boolean;
          dispatchEvent: (ev: unknown) => boolean;
        } | null;
        const endpoint = technical?.querySelector("#voice-expressive-endpoint") as unknown as {
          value: string;
          dispatchEvent: (ev: unknown) => boolean;
        } | null;
        const pin = technical?.querySelector("#voice-expressive-pin") as unknown as {
          value: string;
          dispatchEvent: (ev: unknown) => boolean;
        } | null;
        expect(voiceMic).not.toBeNull();
        expect(modeSelect).not.toBeNull();
        expect(consent).not.toBeNull();
        expect(endpoint).not.toBeNull();
        expect(pin).not.toBeNull();

        // Raw ERLE/X-Ray developer telemetry remains isolated in #audio-calibration-root (#sec-developer)
        expect(devRoot?.querySelector("#audio-mic-device-select")).not.toBeNull();
        expect(devRoot?.textContent).toContain("Developer Audio Calibration, ERLE & X-Ray Telemetry");

        // R-2 opt-in & LAN TLS pin validation feedback works cleanly
        if (modeSelect && consent && endpoint && pin) {
          modeSelect.value = "lan-pinned";
          modeSelect.dispatchEvent(new sandbox.window.Event("change"));
          expect(technical?.textContent).toContain("R-2 user consent");

          consent.checked = true;
          consent.dispatchEvent(new sandbox.window.Event("change"));
          endpoint.value = "https://192.168.1.50:8443";
          endpoint.dispatchEvent(new sandbox.window.Event("input"));
          expect(technical?.textContent).toContain("64-hex");

          pin.value = "b".repeat(64);
          pin.dispatchEvent(new sandbox.window.Event("input"));
          expect(technical?.textContent).toContain("Pinned LAN HTTPS");
        }
      } finally {
        sandbox.cleanup();
      }
    });
  });
});
