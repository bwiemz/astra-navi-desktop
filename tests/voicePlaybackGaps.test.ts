/**
 * Between two clauses playback can run empty while the next is made. She has not finished then:
 * the echo canceller keeps what it learnt, the listener stays guarded and his follow-up window
 * does not start, until nothing more is coming.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { SpokenAudio } from "../src/core/voice/backend.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Voice {
  controller: VoiceController;
  heard: string[];
  /** Ends the making of the sentence she is at: with its sound, or with an error. */
  finish(error?: Error): void;
  making(): boolean;
  guarded(): boolean;
  /** How much of her own sound is kept to tell an echo by. */
  reference(): number;
}

async function voice(): Promise<Voice> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-gaps-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
  });
  let settle: { resolve: (audio: SpokenAudio) => void; reject: (error: Error) => void } | null = null;
  const heard: string[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({ send: () => undefined, interrupt: () => undefined }) as unknown as ReturnType<
        Parameters<typeof createVoiceController>[0]["brain"]
      >,
    sendToWindow: (channel, payload) => {
      const event = payload as VoiceEvent;
      if (channel === "voice:event" && event.type === "audio" && event.isFiller !== true) {
        heard.push(event.text ?? "");
      }
    },
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: () =>
        new Promise<SpokenAudio>((resolve, reject) => {
          settle = { resolve, reject };
        }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as { warm: () => Promise<void>; guarded: boolean };
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true), WAIT);
  return {
    controller,
    heard,
    finish: (error) => {
      const at = settle;
      settle = null;
      if (error) at?.reject(error);
      else at?.resolve({ samples: new Float32Array(16_000).fill(0.2), sampleRate: 16_000 });
    },
    making: () => settle !== null,
    guarded: () => listener.guarded,
    reference: () => controller.selfEchoDetector().getStats().bufferedRefSamples,
  };
}

/** She says two sentences: the first is out and playing, the second is still being made. */
async function betweenSentences(): Promise<Voice> {
  const v = await voice();
  v.controller.onBrainEvent({
    type: "status",
    state: "thinking",
    spoken: true,
    initiated: false,
    reply: "r1",
  });
  v.controller.onBrainEvent({ type: "text", delta: "The kettle is on. Your tea is ready. " });
  await vi.waitFor(() => expect(v.making()).toBe(true), WAIT);
  v.finish();
  await vi.waitFor(() => expect(v.heard).toHaveLength(1), WAIT);
  await vi.waitFor(() => expect(v.making()).toBe(true), WAIT);
  v.controller.setSpeakerPlaying(true);
  return v;
}

const later = (delay: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, delay));

describe("playback that runs empty between two sentences", () => {
  it("keeps the guard and the echo reference while the next sentence is being made", async () => {
    const v = await betweenSentences();
    const kept = v.reference();
    expect(kept).toBeGreaterThan(0);
    v.controller.setSpeakerPlaying(false);
    await later(700);
    expect(v.guarded()).toBe(true);
    expect(v.reference()).toBe(kept);

    v.finish();
    await vi.waitFor(() => expect(v.heard).toHaveLength(2), WAIT);
    v.controller.setSpeakerPlaying(true);
    await later(400);
    expect(v.guarded()).toBe(true);
    expect(v.reference()).toBeGreaterThan(kept);
  });

  it("lets go when the sentence it waited for never becomes sound", async () => {
    const v = await betweenSentences();
    v.controller.setSpeakerPlaying(false);
    await later(200);
    expect(v.guarded()).toBe(true);
    // The desktop's route asks the voice itself once more before it gives the sentence up.
    await vi.waitFor(() => {
      v.finish(new Error("no sound"));
      expect(v.guarded()).toBe(false);
    }, WAIT);
    expect(v.reference()).toBe(0);
  });

  it("does not hold on once she is told to stop", async () => {
    const v = await betweenSentences();
    v.controller.setSpeakerPlaying(false);
    v.controller.stopSpeaking();
    expect(v.guarded()).toBe(false);
    expect(v.reference()).toBe(0);
    await later(400);
    expect(v.guarded()).toBe(false);
  });
});

describe("the end of what she says", () => {
  it("keeps the guard for the moment her voice still takes through the room, then lets go", async () => {
    const v = await betweenSentences();
    v.finish();
    await vi.waitFor(() => expect(v.heard).toHaveLength(2), WAIT);
    await vi.waitFor(() => expect(v.controller.speaker()?.quiet).toBe(true), WAIT);
    v.controller.setSpeakerPlaying(false);
    expect(v.guarded()).toBe(true);
    await later(120);
    expect(v.guarded()).toBe(true);
    await vi.waitFor(() => expect(v.guarded()).toBe(false), { timeout: 1_000 });
    expect(v.reference()).toBe(0);
  });

  it("a new sentence within that moment keeps the guard on", async () => {
    const v = await betweenSentences();
    v.finish();
    await vi.waitFor(() => expect(v.controller.speaker()?.quiet).toBe(true), WAIT);
    v.controller.setSpeakerPlaying(false);
    v.controller.setSpeakerPlaying(true);
    await later(400);
    expect(v.guarded()).toBe(true);
  });
});
