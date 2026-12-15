import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import {
  Listener,
  MoonshineV2StreamingGate,
  SmartTurnV3EndpointDetector,
} from "../src/core/voice/listener.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

// The voice controller times #184's lexical self-echo check from the window's playback reports and
// the listener's speech start: words he begins after her sentence finished playing reach the brain.

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const QUESTION = "Should I delete the build folder?";
const YES = "yes delete the build folder";
const WATCH_LINE =
  "I'm watching the Orbit build on main until 18:00. I'm also keeping watch on: disk space.";
const STOP_WATCHING = "stop watching the orbit build";
const T0 = 1_800_000_000_000;

interface MockListenerInternal {
  warm: () => Promise<void>;
  options: {
    onUtterance: (
      text: string,
      sttMs?: number,
      speaker?: null,
      audioStats?: undefined,
      meta?: { speechStartAt?: number; speechEndAt?: number },
    ) => void;
  };
}

/** A listening controller on a clock the test moves, whose brain writes down what it is sent. */
async function timedVoice(): Promise<{
  controller: ReturnType<typeof createVoiceController>;
  listener: MockListenerInternal;
  sentToBrain: string[];
  events: VoiceEvent[];
  clock: { now: number };
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-lexical-echo-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
  });
  const clock = { now: T0 - 1_000 };
  const sentToBrain: string[] = [];
  const events: VoiceEvent[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    now: () => new Date(clock.now),
    brain: () =>
      ({
        send: (text: string) => {
          sentToBrain.push(text);
        },
        interrupt: () => undefined,
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    sendToWindow: (_channel, event) => events.push(event as VoiceEvent),
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as MockListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return { controller, listener, sentToBrain, events, clock };
}

/**
 * She says `line`; the window plays it from T0 for `durationMs`, its sentences one after another,
 * each reported as it starts, as the renderer does.
 */
async function sheSays(
  voice: Awaited<ReturnType<typeof timedVoice>>,
  line: string,
  durationMs: number,
): Promise<void> {
  // Synthesised as it starts playing: main's old check timed her words from here.
  voice.clock.now = T0;
  voice.controller.speaker()?.say(line);
  const chunks = await vi.waitFor(() => {
    const audio = voice.events.filter(
      (
        event,
      ): event is Extract<VoiceEvent, { type: "audio" }> & { chunkId: number; text: string } =>
        event.type === "audio" && event.chunkId !== undefined && event.text !== undefined,
    );
    expect(audio.map((chunk) => chunk.text).join(" ")).toBe(line);
    return audio;
  });
  voice.clock.now = T0;
  voice.controller.setSpeakerPlaying(true);
  const each = durationMs / chunks.length;
  chunks.forEach((chunk, index) => {
    voice.controller.ackPlaybackStart({
      chunkId: chunk.chunkId,
      text: chunk.text,
      startedAtMs: T0 + index * each,
      durationMs: each,
    });
  });
}

/** His words, begun at `startAt` and turned into text 400 ms after they ended. */
function heSays(
  voice: Awaited<ReturnType<typeof timedVoice>>,
  text: string,
  startAt: number,
  endAt: number,
): void {
  voice.clock.now = endAt + 400;
  voice.listener.options.onUtterance(text, 400, null, undefined, {
    speechStartAt: startAt,
    speechEndAt: endAt,
  });
}

describe("words he starts after her sentence finished playing are his, whatever they repeat", () => {
  it("sends his answer to her question to the brain when he began after it played", async () => {
    expect(parseFastVoiceCommand(YES)).toBeNull();
    const voice = await timedVoice();
    await sheSays(voice, QUESTION, 2_000);
    voice.clock.now = T0 + 2_000;
    voice.controller.setSpeakerPlaying(false);

    heSays(voice, YES, T0 + 3_000, T0 + 4_200);
    await vi.waitFor(() => expect(voice.sentToBrain).toHaveLength(1));

    expect(voice.sentToBrain[0]).toContain(YES);
  });

  it("drops the same words begun while her question was playing", async () => {
    const voice = await timedVoice();
    await sheSays(voice, QUESTION, 2_000);
    voice.clock.now = T0 + 2_000;
    voice.controller.setSpeakerPlaying(false);

    heSays(voice, YES, T0 + 1_500, T0 + 2_500);
    // A control after it: once that has reached the brain, the dropped words had their turn first.
    heSays(voice, "tell me more about the second option", T0 + 6_000, T0 + 7_000);
    await vi.waitFor(() => expect(voice.sentToBrain).toHaveLength(1));

    expect(voice.sentToBrain).toEqual(["tell me more about the second option"]);
  });

  it('hears "stop watching the orbit build" begun after her build-watch line played', async () => {
    const voice = await timedVoice();
    await sheSays(voice, WATCH_LINE, 4_000);
    voice.clock.now = T0 + 4_000;
    voice.controller.setSpeakerPlaying(false);

    // Within six seconds of the line being synthesised, where main's old check dropped it.
    heSays(voice, STOP_WATCHING, T0 + 4_500, T0 + 5_100);
    // Whether the brain gets it or a build-watch voice command answers it (next has one), the
    // window is told what he said; words dropped as her echo are told nowhere.
    await vi.waitFor(() =>
      expect(
        voice.events.some((event) => event.type === "heard" && event.text.includes(STOP_WATCHING)),
      ).toBe(true),
    );

    expect(voice.controller.selfEchoDetector().getStats().suppressedTranscriptCount).toBe(0);
  });

  it("counts her sentence heard only up to a stop, not to the end the window had scheduled", async () => {
    const voice = await timedVoice();
    await sheSays(voice, QUESTION, 5_000);
    voice.clock.now = T0 + 1_000;
    voice.controller.stopSpeaking();

    heSays(voice, YES, T0 + 2_000, T0 + 3_200);
    await vi.waitFor(() => expect(voice.sentToBrain).toHaveLength(1));

    expect(voice.sentToBrain[0]).toContain(YES);
  });
});

describe("the listener says when his speech began", () => {
  it("the utterance meta carries when his speech began", async () => {
    const startStamp = 1_800_000_000_000;
    const endStamp = startStamp + 4_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startStamp);
    cleanups.push(() => nowSpy.mockRestore());
    const heard: { speechStartAt?: number; speechEndAt?: number }[] = [];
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
    cleanups.push(() => listener.dispose());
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
  });
});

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
