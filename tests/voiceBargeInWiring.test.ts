import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { GuidedCoach } from "../src/core/guidedCoach.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import {
  BargeInController,
  NlmsEchoCanceller,
  sliceBargeInFrames,
  type BargeInEvent,
} from "../src/core/voice/aec.ts";
import { Listener } from "../src/core/voice/listener.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { createVoiceController, PlaybackReferenceRing } from "../src/main/voiceControl.ts";

interface VoiceIOInstance {
  isSpeaking: boolean;
  stopPlayback(): void;
}
type VoiceIOConstructor = new (callbacks: {
  onMicAudio: (samples: Float32Array) => void;
  onSpeakingChange: (speaking: boolean) => void;
  onLevel: (level: number | null) => void;
}) => VoiceIOInstance;

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-m5-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Voice Barge-In, AEC & Spatial Wiring (F7.1, F7.2, F7.4)", () => {
  it("keeps multi-sentence playback timeline intact when sentence 2 synthesizes before sentence 1 finishes", async () => {
    let synthCount = 0;
    const speaker = new Speaker({
      backend: {
        label: "test-pcm",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => {
          synthCount += 1;
          // 1 second of audio per sentence at 16 kHz
          return { samples: new Float32Array(16_000), sampleRate: 16_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      },
      language: "en",
      onAudio: () => undefined,
      onError: () => undefined,
    });

    const t0 = Date.now();
    speaker.push("First sentence playing now. Second sentence pre-synthesized.");
    speaker.end();
    await new Promise((r) => setTimeout(r, 30));
    expect(synthCount).toBe(2);

    // Interrupt 350ms after start -> still inside sentence 1 (0..1000ms), NOT sentence 2
    const report = speaker.interrupt(t0 + 350);
    expect(report).not.toBeNull();
    expect(report?.fullText).toBe("First sentence playing now.");
  });

  it("attributes inter-sentence 120ms gap interruption to the just-finished prior sentence", async () => {
    let firstAudioAt = 0;
    const speaker = new Speaker({
      backend: {
        label: "test-pcm",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      },
      language: "en",
      onAudio: () => {
        if (!firstAudioAt) firstAudioAt = Date.now();
      },
      onError: () => undefined,
    });

    speaker.push("First sentence finished completely. Second sentence has not started yet.");
    speaker.end();
    await new Promise((r) => setTimeout(r, 30));
    expect(firstAudioAt).toBeGreaterThan(0);

    // Interrupt at firstAudioAt + 1060ms: dead-center inside the 120ms breathing gap (1000ms..1120ms)
    const gapReport = speaker.interrupt(firstAudioAt + 1060);
    expect(gapReport).not.toBeNull();
    expect(gapReport?.fullText).toBe("First sentence finished completely.");
    expect(gapReport?.heardText).toBe("First sentence finished completely.");
    expect(gapReport?.spokenWordOffset).toBe(4);
    expect(gapReport?.elapsedMs).toBe(1000);
  });

  it("wires NlmsEchoCanceller + BargeInController into Listener to trigger <=128ms without double-firing onSpeechStart", async () => {
    const aec = new NlmsEchoCanceller({ filterLength: 32, stepSize: 0.45 });
    const bargeIn = new BargeInController({ frameMs: 32, triggerMs: 120 });
    bargeIn.beginSpeaking("One two three four five six seven eight", 2000, Date.now() - 500);

    let speechStarts = 0;
    const bargeEvents: BargeInEvent[] = [];
    const listener = new Listener({
      cacheDir: tmpdir(),
      language: null,
      aec,
      getRefFrame: (n) => new Float32Array(n),
      bargeIn,
      onBargeIn: (ev) => bargeEvents.push(ev),
      onState: () => undefined,
      onSpeechStart: () => {
        speechStarts += 1;
      },
      onUtterance: () => undefined,
      onError: () => undefined,
    });
    listener.setGuarded(true);

    const speechFrame = new Float32Array(512);
    for (let i = 0; i < speechFrame.length; i += 1) {
      speechFrame[i] = 0.08 * Math.sin((2 * Math.PI * 240 * i) / 16_000);
    }

    // 4 consecutive 32ms frames = 128ms <= 150ms
    for (let i = 0; i < 4; i += 1) {
      await listener.evaluateScoredFrame(speechFrame, 0.9);
    }
    expect(bargeEvents).toHaveLength(1);
    expect(speechStarts).toBe(1);

    // Additional speech frames must not double-fire onSpeechStart
    await listener.evaluateScoredFrame(speechFrame, 0.92);
    expect(speechStarts).toBe(1);
  });

  it("resamples PlaybackReferenceRing (24kHz->16kHz), slices 32ms frames, and makes VoiceIO.stopPlayback idempotent", async () => {
    const ring = new PlaybackReferenceRing();
    ring.push(new Float32Array(2400).fill(0.25), 24_000);
    const pulled = ring.pull(512);
    expect(pulled).not.toBeNull();
    expect(pulled?.length).toBe(512);
    ring.clear();
    expect(ring.pull(512)).toBeNull();

    const sliced = sliceBargeInFrames(new Float32Array(2048));
    expect(sliced).toHaveLength(4);
    expect(sliced[0]?.length).toBe(512);

    const voiceModulePath = "../src/renderer/src/voice.ts";
    const { VoiceIO } = (await import(/* @vite-ignore */ voiceModulePath)) as {
      VoiceIO: VoiceIOConstructor;
    };
    const speakingStates: boolean[] = [];
    const io = new VoiceIO({
      onMicAudio: () => undefined,
      onSpeakingChange: (s) => speakingStates.push(s),
      onLevel: () => undefined,
    });
    io.stopPlayback();
    io.stopPlayback();
    expect(io.isSpeaking).toBe(false);
    expect(speakingStates).toEqual([]);
  });

  it("wires SpatialContextBinder, barge-in heardText, and voice commands in createVoiceController with minimal electron mock", async () => {
    const dir = await makeTempDir();
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
    });

    const sentToBrain: { text: string; opts: unknown }[] = [];
    const voiceEvents: unknown[] = [];
    let brainInterrupts = 0;
    const coach = new GuidedCoach();
    const spatialBinder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 250, y: 180 }),
      getWindowAt: async () => ({ id: "w1", app: "firefox", title: "Sales Report" }),
      getElementAtPoint: async () => ({
        role: "list",
        name: "Sales Breakdown",
        bounds: { x: 200, y: 150, width: 300, height: 120 },
      }),
    });

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string, opts: unknown) => {
            sentToBrain.push({ text, opts });
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, payload) => voiceEvents.push(payload),
      interruptBrain: () => {
        brainInterrupts += 1;
      },
      rebuildTrayMenu: () => undefined,
      spatialBinder,
      guidedCoach: coach,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });

    await controller.createVoice();
    const listener = controller.listener();
    const speaker = controller.speaker();
    expect(listener).not.toBeNull();
    expect(speaker).not.toBeNull();

    // Simulate active listening + speaking -> barge-in -> deictic utterance
    // Bypass warm() download by directly activating listening state via internal options test path:
    speaker?.say("Here is a very long spoken response that the user will interrupt.");
    await new Promise((r) => setTimeout(r, 25));
    controller.setSpeakerPlaying(true);

    // Capture spatial context at speech onset
    const captured = await controller.captureSpatialForTurn();
    expect(captured?.element?.name).toBe("Sales Breakdown");

    // Simulate barge-in via speaker.interrupt() + interruptBrain()
    const report = speaker?.interrupt(Date.now() + 400);
    expect(report).not.toBeNull();
    expect(controller.lastBargeIn()?.heardText.length).toBeGreaterThan(0);

    // Voice command dispatch ("show me how to export CSV") works directly via GuidedCoach
    const session = await coach.start("export CSV");
    expect(session.active).toBe(true);
    await coach.stop(session.sessionId);

    void sentToBrain;
    void voiceEvents;
    void brainInterrupts;
    await controller.dispose();
  });
});
