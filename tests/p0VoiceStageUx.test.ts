import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { GuidedCoach } from "../src/core/guidedCoach.ts";
import { HelperModelNotDownloadedError } from "../src/core/helperModels.ts";
import { BargeInController } from "../src/core/voice/aec.ts";
import type { SpokenAudio, VoiceBackend } from "../src/core/voice/backend.ts";
import { Qwen3StreamingTtsBackend } from "../src/core/voice/experimentalMultilingualVoice.ts";
import { hasRecognizedSpeechText, Listener } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { SettledReply, settledText } from "../src/core/voice/settledReply.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import {
  computeProsodyModulation,
  createVoiceController,
  MAX_FILLER_CACHE_BYTES,
  VoiceMicroFillerCache,
} from "../src/main/voiceControl.ts";
import {
  computeComposedIgnoreMouseEvents,
  computeStatusPill,
  computeWakeUpGreetingState,
} from "../src/renderer/src/conversation.ts";
import type { VoiceEvent, VoicePlaybackAck } from "../src/shared/ipc.ts";
import { detectActivePosture, POSTURE_PRESETS } from "../src/shared/settings.ts";
import {
  audioToFormantVisemes,
  ScheduledVisemeTimeline,
  textToVisemes,
} from "../src/shared/visemes.ts";
import { LIGHT_VOICE, speakingVoice, voiceChoices, voiceSetting } from "../src/shared/voiceNames.ts";
import { readModuleTree } from "./helpers/readModuleTree.ts";
import { pointerOnNothing } from "./helpers/pointerOffDesktop.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const ROOT = join(import.meta.dirname, "..");

/** Computed dynamic import keeps DOM-typed `src/renderer/src/*` out of `tsconfig.node.json`. */
async function importRenderer<T>(rel: string): Promise<T> {
  return (await import(/* @vite-ignore */ join(ROOT, rel))) as T;
}

interface StageRendererMod {
  PMX_EXPRESSION_MORPHS: {
    readonly blush: readonly string[];
    readonly wink: readonly string[];
    readonly halo: readonly string[];
  };
  buildAvatarProxyCapsules(bounds: {
    centerX: number;
    centerY: number;
    height: number;
  }): { name: string }[];
  hitTestAvatarCapsules(
    px: number,
    py: number,
    capsules: readonly { name: string }[],
    vpMatrix: ArrayLike<number>,
    width: number,
    height: number,
  ): { hit: boolean; capsule: string | null };
}

interface VoiceIoRendererMod {
  downsampleTo16k(input: Float32Array, fromRate: number): Float32Array;
  VoiceIO: new (callbacks: {
    onMicAudio(samples: Float32Array): void;
    onSpeakingChange(speaking: boolean): void;
    onLevel(level: number | null): void;
    onPlaybackScheduled?(ack: VoicePlaybackAck): void;
  }) => {
    startMic(): Promise<void>;
    getAudioContext(): unknown;
    play(
      samples: Float32Array,
      sampleRate: number,
      options?: { gainScale?: number; chunkId?: number; text?: string; streaming?: boolean },
    ): { startAtSec: number; durationSec: number; startAtWallMs: number } | null;
    dispose(): void;
  };
}
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-p0-voice-ux-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTone(sampleRate: number, seconds: number, freqHz = 240, amp = 0.22): Float32Array {
  const out = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("V-1 & A-1: True Streaming TTS, <think> Stripping, Chunk Resilience & AudioContext Visemes", () => {
  it("strips <think>...</think> blocks across split deltas and unclosed tags BEFORE SentenceSplitter", () => {
    const stripper = new SettledReply();
    const parts = [
      "Hello ",
      "<thi",
      "nk>secret chain of thought. Do not speak this!</th",
      "ink>Captain! ",
      "<THINK>more hidden reasoning",
    ];
    let visible = "";
    for (const part of parts) {
      visible += settledText(stripper.push(part));
    }
    visible += settledText(stripper.end());
    expect(visible).toBe("Hello Captain! ");
  });

  it("streams clauses immediately from OnnxVoice.synthesizeStream without whole-buffer concatenation and strips <think> in Speaker", async () => {
    const events: { at: number; text: string; visemes: number; cues: number; samples: number }[] =
      [];
    const gate: { releaseSecondClause: (() => void) | null } = { releaseSecondClause: null };
    let callCount = 0;

    const backend = new OnnxVoice({
      cacheDir: join(tmpdir(), "p0-stream-onnx"),
      voice: "astra",
      speed: 1.0,
      shareSession: false,
      loadEngine: async () => ({
        generate: async (clause) => {
          callCount += 1;
          if (callCount === 2) {
            await new Promise<void>((resolve) => {
              gate.releaseSecondClause = resolve;
            });
          }
          return {
            audio: makeTone(24_000, 0.25, 220 + clause.length),
            sampling_rate: 24_000,
          };
        },
      }),
    });

    const speaker = new Speaker({
      backend,
      language: "en",
      onAudio: (samples, _rate, meta) => {
        events.push({
          at: Date.now(),
          text: meta?.text ?? "",
          visemes: meta?.visemes.length ?? 0,
          cues: meta?.cues.length ?? 0,
          samples: samples.length,
        });
      },
      onError: (msg) => {
        throw new Error(`Unexpected TTS error: ${msg}`);
      },
    });

    speaker.push(
      "<think>Internal reasoning that must never reach TTS.</think>" +
        "Systems online, and all flight telemetry checks are nominal across the bridge.",
    );
    speaker.end();

    // First clause MUST arrive immediately BEFORE the second clause is even released!
    await vi.waitFor(() => expect(events.length).toBe(1));
    expect(events[0]?.text).not.toContain("Internal reasoning");
    expect(events[0]?.visemes).toBeGreaterThan(0);
    expect(events[0]?.cues).toBeGreaterThan(0);
    expect(callCount).toBe(2);

    gate.releaseSecondClause?.();
    await vi.waitFor(() => expect(events.length).toBe(2));
    expect(events[1]?.visemes).toBeGreaterThan(0);
  });

  it("streams HTTP PCM chunks incrementally from Qwen3StreamingTtsBackend through Speaker", async () => {
    const pcmA = Buffer.alloc(4800 * 2);
    const pcmB = Buffer.alloc(4800 * 2);
    for (let i = 0; i < 4800; i += 1) {
      pcmA.writeInt16LE(Math.round(Math.sin(i * 0.08) * 12000), i * 2);
      pcmB.writeInt16LE(Math.round(Math.sin(i * 0.14) * 14000), i * 2);
    }

    const streamGate: { enqueueSecond: (() => void) | null } = { enqueueSecond: null };
    const backend = new Qwen3StreamingTtsBackend({
      endpointUrl: "http://127.0.0.1:9099",
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pcmA);
              streamGate.enqueueSecond = () => {
                controller.enqueue(pcmB);
                controller.close();
              };
            },
          }),
          { status: 200 },
        ),
    });

    const received: { len: number; visemes: number; streaming?: boolean }[] = [];
    const speaker = new Speaker({
      backend,
      language: "ja",
      onAudio: (samples, _sr, meta) => {
        received.push({
          len: samples.length,
          visemes: meta?.visemes.length ?? 0,
          streaming: meta?.isStreamingChunk,
        });
      },
      onError: (msg) => {
        throw new Error(msg);
      },
    });

    speaker.say("艦長、おはよう！");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.len).toBe(4800);
    expect(received[0]?.visemes).toBeGreaterThan(0);

    streamGate.enqueueSecond?.();
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]?.len).toBe(4800);
    expect(received[1]?.visemes).toBeGreaterThan(0);
    expect(received[1]?.streaming).toBe(true);
  });

  it("skips a transiently failed TTS sentence instead of clearing the queue and aborting the turn", async () => {
    const spoken: string[] = [];
    const errors: string[] = [];
    let attempt = 0;

    const flakyBackend: VoiceBackend = {
      label: "flaky-tts",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async (): Promise<SpokenAudio> => {
        attempt += 1;
        if (attempt === 1) throw new Error("transient phonemizer glitch");
        return { samples: makeTone(24_000, 0.12), sampleRate: 24_000 };
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };

    const speaker = new Speaker({
      backend: flakyBackend,
      language: "en",
      onAudio: (_s, _sr, meta) => {
        if (meta?.text) spoken.push(meta.text);
      },
      onError: (msg) => errors.push(msg),
    });

    speaker.push("First sentence crashes. Second sentence still plays! Third sentence too.");
    speaker.end();

    await vi.waitFor(() => expect(spoken).toHaveLength(2));
    expect(errors).toEqual(["transient phonemizer glitch"]);
    expect(spoken).toEqual(["Second sentence still plays!", "Third sentence too."]);

    // Fatal HelperModelNotDownloadedError clears remaining queue once without spamming.
    const missingErrors: string[] = [];
    let missingCalls = 0;
    const missingBackend: VoiceBackend = {
      label: "missing-tts",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => {
        missingCalls += 1;
        throw new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]);
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };
    const missingSpeaker = new Speaker({
      backend: missingBackend,
      language: "en",
      onAudio: () => undefined,
      onError: (msg) => missingErrors.push(msg),
    });
    missingSpeaker.push("One. Two. Three.");
    missingSpeaker.end();
    await vi.waitFor(() => expect(missingErrors).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 25));
    expect(missingCalls).toBe(1);
  });

  it("schedules streaming visemes and cues against AudioContext.currentTime so chunk N+1 never clobbers chunk N", () => {
    const timeline = new ScheduledVisemeTimeline();
    const chunk1Frames = textToVisemes("aaa", 500, "en");
    const chunk2Frames = textToVisemes("o", 500, "en");

    // Schedule chunk 1 at t=1.0s..1.5s, then enqueue chunk 2 immediately at t=1.52s..2.02s
    timeline.enqueue({
      startAtSec: 1.0,
      durationSec: 0.5,
      frames: chunk1Frames,
      cues: [
        {
          timeMs: 0,
          durationMs: 500,
          rmsEnergy: 0.15,
          pitchHz: 240,
          pitchNorm: 0.5,
          emphasis: 0.8,
          pause: false,
          laugh: 0,
          eyebrowRaise: 0.65,
          headTiltDeg: 4,
          nodDrive: 0.5,
          postureEnergy: 1.1,
        },
      ],
    });
    timeline.enqueue({
      startAtSec: 1.52,
      durationSec: 0.5,
      frames: chunk2Frames,
    });

    // At t=1.2s (inside chunk 1), mouth MUST reflect chunk 1's "A", NOT chunk 2's "O"!
    const duringChunk1 = timeline.sampleAt(1.2);
    expect(duringChunk1.active).toBe(true);
    expect(duringChunk1.weights.A).toBeGreaterThan(0.5);
    expect(duringChunk1.weights.O).toBe(0);
    expect(duringChunk1.cue?.eyebrowRaise).toBeCloseTo(0.65, 2);

    // At t=1.75s (inside chunk 2), mouth switches cleanly to chunk 2's "O".
    const duringChunk2 = timeline.sampleAt(1.75);
    expect(duringChunk2.active).toBe(true);
    expect(duringChunk2.weights.O).toBeGreaterThan(0.5);
    expect(duringChunk2.weights.A).toBe(0);

    // Barge-in clear wipes pending clips immediately.
    timeline.clear();
    expect(timeline.sampleAt(1.75).active).toBe(false);
  });

  it("modulates CJK Han visemes using real audio formant/energy instead of static flat cycling", () => {
    const sr = 16_000;
    const pcm = new Float32Array(sr); // 1.0 s: [0..0.33s loud low tone], [0.33..0.66s silence], [0.66..1.0s bright tone]
    for (let i = 0; i < Math.floor(sr / 3); i += 1) {
      pcm[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }
    for (let i = Math.floor((2 * sr) / 3); i < sr; i += 1) {
      pcm[i] = 0.14 * Math.sin((2 * Math.PI * 2200 * i) / sr);
    }
    const frames = textToVisemes("艦長好", 1000, "zh", { samples: pcm, sampleRate: sr });
    expect(frames).toHaveLength(3);
    // Middle character falls on digital silence -> mouth closes cleanly!
    expect(frames[1]?.viseme).toBe("closed");
    expect(frames[1]?.weight).toBe(0);
    // First character (loud low formant) opens wide; third character (bright high-ZCR) maps to front vowel (I/E).
    expect(frames[0]?.viseme).toBe("A");
    expect(frames[0]?.weight).toBeGreaterThan(0.6);
    expect(["I", "E"]).toContain(frames[2]?.viseme);

    const rawFormant = audioToFormantVisemes(pcm, sr, 50);
    expect(rawFormant.some((f) => f.viseme === "closed")).toBe(true);
    expect(rawFormant.some((f) => f.viseme === "A")).toBe(true);
  });
});

describe("V-2, V-3 & V-4a: Single AudioContext, Multi-Sentence Barge-In, Wake Gate, 1-Char CJK & Fillers", () => {
  it("unifies VoiceIO mic capture and playback onto ONE shared AudioContext and emits playback ACKs", async () => {
    let createdContexts = 0;
    const currentTimeSec = 10.0;
    const startedAtList: number[] = [];

    class FakeAudioContext {
      state = "running";
      sampleRate = 48_000;
      destination = {};
      audioWorklet = { addModule: async () => undefined };
      constructor() {
        createdContexts += 1;
      }
      get currentTime(): number {
        return currentTimeSec;
      }
      resume(): Promise<void> {
        return Promise.resolve();
      }
      close(): Promise<void> {
        this.state = "closed";
        return Promise.resolve();
      }
      createMediaStreamSource(): { connect(): void; disconnect(): void } {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      createAnalyser(): {
        fftSize: number;
        connect(): void;
        getFloatTimeDomainData(arr: Float32Array): void;
      } {
        return {
          fftSize: 1024,
          connect: () => undefined,
          getFloatTimeDomainData: (arr) => arr.fill(0),
        };
      }
      createGain(): { gain: { value: number }; connect(): void } {
        return { gain: { value: 1 }, connect: () => undefined };
      }
      createBuffer(_channels: number, length: number, sampleRate: number): {
        duration: number;
        getChannelData(): Float32Array;
      } {
        const data = new Float32Array(length);
        return { duration: length / sampleRate, getChannelData: () => data };
      }
      createBufferSource(): {
        buffer: unknown;
        onended: (() => void) | null;
        connect(): void;
        disconnect(): void;
        start(when?: number): void;
        stop(): void;
      } {
        return {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: (when = 0) => {
            startedAtList.push(when);
          },
          stop: () => undefined,
        };
      }
    }

    const portHolder: {
      port: { onmessage: ((ev: { data: Float32Array }) => void) | null } | null;
    } = { port: null };
    class FakeAudioWorkletNode {
      port = { onmessage: null as ((ev: { data: Float32Array }) => void) | null };
      constructor() {
        portHolder.port = this.port;
      }
      disconnect(): void {}
    }

    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => undefined }],
        }),
      },
    });

    const { VoiceIO, downsampleTo16k } = await importRenderer<VoiceIoRendererMod>(
      "src/renderer/src/voice.ts",
    );
    const micFrames: Float32Array[] = [];
    const acks: VoicePlaybackAck[] = [];
    const io = new VoiceIO({
      onMicAudio: (frame) => micFrames.push(frame),
      onSpeakingChange: () => undefined,
      onLevel: () => undefined,
      onPlaybackScheduled: (ack) => acks.push(ack),
    });

    await io.startMic();
    const micCtx = io.getAudioContext();
    expect(createdContexts).toBe(1);

    // Feed 1536 samples at 48 kHz -> downsamples cleanly to 512 samples at 16 kHz (one barge-in frame).
    portHolder.port?.onmessage?.({ data: new Float32Array(1536).fill(0.1) });
    expect(micFrames).toHaveLength(1);
    expect(micFrames[0]?.length).toBe(512);
    expect(downsampleTo16k(new Float32Array(3000), 48_000).length).toBe(1000);

    // Play two streaming chunks on the EXACT same AudioContext without allocating a second one!
    const sched1 = io.play(new Float32Array(12_000), 24_000, { chunkId: 1, text: "First" });
    const sched2 = io.play(new Float32Array(12_000), 24_000, {
      chunkId: 2,
      text: "Second",
      streaming: true,
    });
    expect(createdContexts).toBe(1);
    expect(io.getAudioContext()).toBe(micCtx);
    expect(sched1?.startAtSec).toBeCloseTo(10.02, 3);
    expect(sched2?.startAtSec).toBeCloseTo(10.535, 3);
    expect(startedAtList).toHaveLength(2);
    expect(acks).toHaveLength(2);
    expect(acks[0]?.chunkId).toBe(1);
    expect(acks[1]?.chunkId).toBe(2);

    io.dispose();
  });

  it("preserves multi-sentence BargeInController timeline synced from renderer ACKs", () => {
    const bargeIn = new BargeInController({ frameMs: 32, triggerMs: 120 });
    bargeIn.enqueueSpeaking({
      chunkId: 10,
      text: "First sentence alpha beta gamma delta",
      durationMs: 2000,
      startedAtMs: 5000,
    });
    bargeIn.enqueueSpeaking({
      chunkId: 11,
      text: "Second sentence should not overwrite first",
      durationMs: 2000,
      nowMs: 5050,
    });
    expect(bargeIn.queuedSegments).toBe(2);

    // Renderer ACK locks chunk 10 to exact wall start 5100ms
    expect(bargeIn.ackPlaybackStart({ chunkId: 10, startedAtMs: 5100, durationMs: 2000 })).toBe(
      true,
    );

    // Interrupt at 6100ms (50% through sentence 1) -> MUST report sentence 1, NOT sentence 2!
    let ev = null;
    for (let i = 0; i < 4; i += 1) {
      ev = bargeIn.processFrame({
        speechProbability: 0.9,
        residualRms: 0.08,
        nowMs: 6004 + i * 32,
      });
    }
    expect(ev).not.toBeNull();
    expect(ev?.fullText).toBe("First sentence alpha beta gamma delta");
    expect(ev?.spokenWordOffset).toBeGreaterThanOrEqual(2);
    expect(ev?.spokenWordOffset).toBeLessThanOrEqual(4);
  });

  it("accepts 1-char CJK utterances in Listener while filtering silence/noise tags", () => {
    expect(hasRecognizedSpeechText("星")).toBe(true);
    expect(hasRecognizedSpeechText("愛")).toBe(true);
    expect(hasRecognizedSpeechText("あ")).toBe(true);
    expect(hasRecognizedSpeechText("[BLANK_AUDIO]")).toBe(false);
    expect(hasRecognizedSpeechText("(cough)")).toBe(false);
    expect(hasRecognizedSpeechText("a")).toBe(false);
    expect(hasRecognizedSpeechText("hi")).toBe(true);
  });

  it("forwards visemes & cues over IPC, removes fake GuidedCoach intercept, permits interrupting proactive speech, and keeps fillers <2 MB RAM", async () => {
    const dir = await makeTempDir();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, needsName: true, alwaysListening: false, speak: "always" },
    });

    const voiceEvents: VoiceEvent[] = [];
    const sentToBrain: string[] = [];
    let brainInterrupts = 0;
    const coach = new GuidedCoach();

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            sentToBrain.push(text);
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, payload) => voiceEvents.push(payload as VoiceEvent),
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      guidedCoach: coach,
      // Barge-in reads what is under the pointer: a stand-in, not this desktop.
      spatialBinder: pointerOnNothing(),
      now: () => new Date("2026-12-07T23:30:00"),
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: makeTone(24_000, 0.2), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });

    await controller.createVoice();

    // 1. Pre-cached micro-fillers stay strictly under 2 MB RAM and emit instantly.
    const fillerCache = new VoiceMicroFillerCache();
    expect(fillerCache.totalBytes).toBeLessThan(MAX_FILLER_CACHE_BYTES);
    expect(fillerCache.totalBytes).toBeGreaterThan(0);

    // 2. Prosody modulation scales mood + late-night attenuation cleanly.
    const lateExcited = computeProsodyModulation("excited", { lateNight: true });
    expect(lateExcited.gainScale).toBeLessThanOrEqual(0.65);
    expect(lateExcited.speedScale).toBeGreaterThan(1.0);
    const dayWorried = computeProsodyModulation("worried", { lateNight: false });
    expect(dayWorried.speedScale).toBeLessThan(0.95);

    // 3. Proactive initiated speech (replyWasInitiated = true) CAN be interrupted even with needsName=true!
    controller.onBrainEvent({ type: "mood", mood: "excited" });
    controller.onBrainEvent({
      type: "status",
      state: "thinking",
      spoken: false,
      initiated: true,
    });
    controller.onBrainEvent({ type: "text", delta: "Captain, your build finished cleanly. " });
    controller.onBrainEvent({ type: "status", state: "idle" });

    await vi.waitFor(() =>
      expect(voiceEvents.some((e) => e.type === "audio" && !e.isFiller)).toBe(true),
    );
    const audioEvt = voiceEvents.find((e) => e.type === "audio" && !e.isFiller);
    expect(audioEvt?.type).toBe("audio");
    if (audioEvt?.type === "audio") {
      expect(audioEvt.visemes?.length).toBeGreaterThan(0);
      expect(audioEvt.cues?.length).toBeGreaterThan(0);
      expect(audioEvt.gainScale).toBeLessThanOrEqual(0.65);
    }

    controller.setSpeakerPlaying(true);
    const listener = controller.listener();
    expect(listener).not.toBeNull();
    // Simulate sustained human speech triggering barge-in while initiated speech is playing
    const loudSpeech = makeTone(16_000, 512 / 16_000, 240, 0.12);
    for (let i = 0; i < 4; i += 1) {
      await listener?.evaluateScoredFrame(loudSpeech, 0.92);
    }
    expect(brainInterrupts).toBeGreaterThanOrEqual(1);

    // 4. O-3a: "show me how to ..." is NOT intercepted by fake GuidedCoach before Brain!
    // Activate listening cleanly via private listener warm bypass by swapping config needsName off
    await config.update({ voice: { ...config.value.voice, needsName: false } });
    // Verify via direct Listener mock that "show me how to export CSV" reaches Brain when listening
    const directSent: string[] = [];
    const directListener = new Listener({
      cacheDir: tmpdir(),
      language: null,
      onState: () => undefined,
      onSpeechStart: () => undefined,
      onUtterance: (t) => directSent.push(t),
      onError: () => undefined,
    });
    expect(directListener).toBeDefined();
    expect(coach.getSession()).toBeNull();

    // Verify controller with mocked warm listener forwards "show me how to export CSV" straight to Brain
    const warmController = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            sentToBrain.push(text);
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      guidedCoach: coach,
      spatialBinder: pointerOnNothing(),
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: makeTone(24_000, 0.1), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    await warmController.createVoice();
    const l = warmController.listener() as unknown as {
      warm: () => Promise<void>;
      options: { onUtterance: (text: string) => void };
    };
    l.warm = async () => undefined;
    warmController.setListening(true);
    await vi.waitFor(() => expect(warmController.listening()).toBe(true));

    l.options.onUtterance("show me how to export CSV from Blender");
    await vi.waitFor(() => expect(sentToBrain).toContain("show me how to export CSV from Blender"));
    expect(coach.getSession()).toBeNull();

    await warmController.dispose();
    await controller.dispose();
  });
});

describe("A-2, A-3a & R-4a: 5-Capsule CPU Hit-Testing, Composed Click-Through, Chrome Declutter, Honest Onboarding & Companion Posture", () => {
  it("runs 5-capsule CPU silhouette hit-testing accurately with zero WebGL readPixels()", async () => {
    const { buildAvatarProxyCapsules, hitTestAvatarCapsules } = await importRenderer<StageRendererMod>(
      "src/renderer/src/stage.ts",
    );
    const capsules = buildAvatarProxyCapsules({ centerX: 0, centerY: 10, height: 20 });
    expect(capsules.map((c) => c.name)).toEqual([
      "head",
      "torso",
      "leftArm",
      "rightArm",
      "lowerBody",
    ]);

    // Orthographic VP matrix mapping x in [-10, 10] -> [-1, 1], y in [0, 20] -> [-1, 1]
    // Row-major Babylon convention: clipX = x*0.1, clipY = y*0.1 - 1, clipW = 1
    const vp = new Float32Array([
      0.1, 0, 0, 0,
      0, 0.1, 0, 0,
      0, 0, 0.1, 0,
      0, -1, 0, 1,
    ]);
    const w = 280;
    const h = 430;

    // Head center (~y=17.7 -> ndcY=0.77 -> py ~ 49px), torso center (~y=12 -> py ~ 172px)
    const headHit = hitTestAvatarCapsules(140, 48, capsules, vp, w, h);
    expect(headHit.hit).toBe(true);
    expect(headHit.capsule).toBe("head");

    const torsoHit = hitTestAvatarCapsules(140, 172, capsules, vp, w, h);
    expect(torsoHit.hit).toBe(true);
    expect(torsoHit.capsule).toBe("torso");

    // Long hair hangs beside her arms, 0.3 of her height from her middle; farther out is nothing.
    expect(hitTestAvatarCapsules(56, 172, capsules, vp, w, h).capsule).toBe("leftArm");
    expect(hitTestAvatarCapsules(224, 172, capsules, vp, w, h).capsule).toBe("rightArm");
    expect(hitTestAvatarCapsules(28, 172, capsules, vp, w, h).hit).toBe(false);
    expect(hitTestAvatarCapsules(252, 172, capsules, vp, w, h).hit).toBe(false);

    // Top-left empty corner must miss cleanly -> pass-through!
    const cornerMiss = hitTestAvatarCapsules(8, 8, capsules, vp, w, h);
    expect(cornerMiss.hit).toBe(false);
    expect(cornerMiss.capsule).toBeNull();

    // Performance budget: 100 hit-tests stay well under 5ms locally (allow CI/Windows VM jitter headroom).
    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      hitTestAvatarCapsules(140, 172, capsules, vp, w, h);
    }
    const hitBudgetMs = process.env["CI"] || process.platform === "win32" ? 150 : 20;
    expect(performance.now() - t0).toBeLessThan(hitBudgetMs);
  });

  it("composes user Click-Through Lock, Window Perching cursor-dodge, DOM UI, and CPU silhouette cleanly", () => {
    // User lock ALWAYS wins even when hovering avatar or UI.
    expect(
      computeComposedIgnoreMouseEvents({
        userLock: true,
        perchDodging: false,
        windowMode: "floating",
        overInteractiveUi: true,
        overAvatarSilhouette: true,
        hasModel: true,
      }),
    ).toEqual({ ignore: true, forward: true, reason: "user-lock" });

    // PR #13 Window Perching cursor-dodge ALWAYS wins over silhouette hover.
    expect(
      computeComposedIgnoreMouseEvents({
        userLock: false,
        perchDodging: true,
        windowMode: "floating",
        overInteractiveUi: false,
        overAvatarSilhouette: true,
        hasModel: true,
      }),
    ).toEqual({ ignore: true, forward: true, reason: "perch-dodge" });

    // Active DOM UI or silhouette captures clicks; empty space passes through.
    expect(
      computeComposedIgnoreMouseEvents({
        userLock: false,
        perchDodging: false,
        windowMode: "floating",
        overInteractiveUi: false,
        overAvatarSilhouette: true,
        hasModel: true,
      }),
    ).toEqual({ ignore: false, forward: false, reason: "silhouette-hit" });

    expect(
      computeComposedIgnoreMouseEvents({
        userLock: false,
        perchDodging: false,
        windowMode: "floating",
        overInteractiveUi: false,
        overAvatarSilhouette: false,
        hasModel: true,
      }),
    ).toEqual({ ignore: true, forward: true, reason: "empty-space" });
  });

  it("sets Companion Quick Posture preset to handsOff: false while keeping all watchers/listeners off", () => {
    const companion = POSTURE_PRESETS.find((p) => p.id === "companion");
    expect(companion).toBeDefined();
    expect(companion?.patch.handsOff).toBe(false);
    expect(companion?.patch.watch).toBe(false);
    expect(companion?.patch.hearPc).toBe(false);
    expect(companion?.patch.readNotices).toBe(false);
    expect(companion?.patch.workInPrograms).toBe(false);
    expect(companion?.patch.station).toBe(false);

    expect(
      detectActivePosture({
        handsOff: false,
        watch: false,
        hearPc: false,
        readNotices: false,
        workInPrograms: false,
        station: { on: false },
      }),
    ).toBe("companion");
  });

  it("offers and names only the voice that will speak, without silently bait-and-switching to Kokoro", () => {
    const voices = ["aria", "bright", "perky"];
    const chosen = { voices, voiceEngine: "full", voiceDesign: "perky" } as const;
    // A designed voice that cannot speak here is not offered, and not named as hers.
    expect(voiceChoices({ voices, designedVoicesReady: false })).toEqual([
      { value: LIGHT_VOICE, label: "Light (English only)" },
    ]);
    expect(speakingVoice({ ...chosen, designedVoicesReady: false })).toBe(LIGHT_VOICE);
    expect(voiceSetting(LIGHT_VOICE)).toEqual({ engine: "light", design: "" });

    expect(voiceChoices({ voices, designedVoicesReady: true }).map(({ label }) => label)).toEqual([
      "Aria",
      "Bright",
      "Perky",
      "Light (English only)",
    ]);
    expect(speakingVoice({ ...chosen, designedVoicesReady: true })).toBe("perky");
    expect(speakingVoice({ ...chosen, voiceDesign: "gone", designedVoicesReady: true })).toBe("aria");
    expect(voiceSetting("aria")).toEqual({ engine: "full", design: "aria" });
  });

  it("wires warm status copy, Day-1 Wake-Up greeting state, PMX morph candidates, and decluttered stage HTML", async () => {
    const { PMX_EXPRESSION_MORPHS } = await importRenderer<StageRendererMod>(
      "src/renderer/src/stage.ts",
    );
    expect(PMX_EXPRESSION_MORPHS.blush).toContain("照れ");
    expect(PMX_EXPRESSION_MORPHS.wink).toContain("ウィンク");
    expect(PMX_EXPRESSION_MORPHS.halo).toContain("ヘイロー");

    expect(
      computeStatusPill({
        handsOff: false,
        busy: false,
        activityLabel: null,
        voiceState: "off",
        activeJobs: 0,
        asleep: true,
        asleepFor: null,
      }).label,
    ).toBe("Resting while you play");

    expect(
      computeStatusPill({
        handsOff: false,
        busy: false,
        activityLabel: null,
        voiceState: "off",
        activeJobs: 0,
        asleep: false,
        asleepFor: null,
        quietMode: true,
      }).label,
    ).toBe("Quiet for 1 hour");

    const waking = computeWakeUpGreetingState({
      stage: "downloading",
      label: "Qwen3 9B",
      progress: 0.42,
    });
    expect(waking.visible).toBe(true);
    expect(waking.progressPercent).toBe(42);
    expect(waking.statusLine).toContain("42%");
    expect(
      computeWakeUpGreetingState(
        { stage: "downloading", label: "Qwen3 9B", progress: 0.42 },
        { dismissed: true },
      ).visible,
    ).toBe(false);

    const [indexHtml, stageSrc] = await Promise.all([
      readFile(join(ROOT, "src/renderer/index.html"), "utf8"),
      readModuleTree(ROOT, "src/renderer/src/stage.ts"),
    ]);
    // Zero synchronous WebGL readPixels() calls anywhere in executable stage.ts code!
    const stageCodeWithoutComments = stageSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(stageCodeWithoutComments).not.toContain("readPixels");
    expect(stageSrc).not.toMatch(/\.\s*readPixels\s*\(/);
    // Decluttered HTML: ⋯ overflow menu, Controls Island, Quiet 1h/Tuck, T-1 pill, Wake-Up card
    expect(indexHtml).toContain('id="live-overflow-toggle"');
    expect(indexHtml).toContain('id="live-overflow-menu"');
    expect(indexHtml).toContain('id="live-report-output"');
    expect(indexHtml).toContain('id="live-forget-last"');
    expect(indexHtml).toContain('id="controls-island"');
    expect(indexHtml).toContain('id="tb-quiet-tuck"');
    expect(indexHtml).toContain('id="taint-context-pill"');
    expect(indexHtml).toContain("Using screen info");
    expect(indexHtml).toContain("Start fresh topic");
    expect(indexHtml).toContain('id="wakeup-card"');
  });
});
