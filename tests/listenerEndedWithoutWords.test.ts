/**
 * The listener says when something it heard ended without words (phase 8B-1): a click or a
 * cough too short to count as speech, or speech the recogniser found no words in. Her paused
 * speech picks up again on it.
 */
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { Qwen3AsrMultilingualClient } from "../src/core/voice/experimentalMultilingualVoice.ts";
import { Listener } from "../src/core/voice/listener.ts";

/** One frame the voice detector scores: 512 samples at 16 kHz, 32 ms. */
const FRAME_SAMPLES = 512;
const FRAME_MS = 32;
/** 96 ms of sound: under the 250 ms that counts as speech (`MIN_SPEECH_MS`). */
const BLIP_FRAMES = 3;
/** Over 250 ms of sound, so it counts as speech and goes to the recogniser. */
const SPEECH_FRAMES = Math.ceil(250 / FRAME_MS) + 1;
/** Over the 700 ms of silence that ends an utterance (`END_SILENCE_MS`). */
const SILENCE_FRAMES = Math.ceil(700 / FRAME_MS) + 1;

const SOUND = Float32Array.from(
  { length: FRAME_SAMPLES },
  (_, i) => 0.08 * Math.sin((2 * Math.PI * 240 * i) / 16_000),
);
const QUIET = new Float32Array(FRAME_SAMPLES);

interface Rig {
  listener: Listener;
  heard: string[];
  endedWithoutWords: { count: number };
  transcribed: { count: number };
}

/** A listener whose recogniser hears `text` in whatever it is given. */
function rig(text: string): Rig {
  const heard: string[] = [];
  const endedWithoutWords = { count: 0 };
  const transcribed = { count: 0 };
  const recogniser = {
    transcribePcm: async () => {
      transcribed.count += 1;
      return { text };
    },
  } as unknown as Qwen3AsrMultilingualClient;
  const listener = new Listener({
    cacheDir: tmpdir(),
    language: null,
    multilingualAsrClient: recogniser,
    onState: () => undefined,
    onSpeechStart: () => undefined,
    onUtterance: (said) => heard.push(said),
    onEndedWithoutWords: () => {
      endedWithoutWords.count += 1;
    },
    onError: (message) => {
      throw new Error(message);
    },
  });
  return { listener, heard, endedWithoutWords, transcribed };
}

async function frames(listener: Listener, frame: Float32Array, count: number, p: number) {
  for (let i = 0; i < count; i += 1) await listener.evaluateScoredFrame(frame, p);
}

describe("the listener says when what it heard ended without words", () => {
  it("onEndedWithoutWords fires on the no-speech exit", async () => {
    const r = rig("keep going");

    await frames(r.listener, SOUND, BLIP_FRAMES, 0.9);
    expect(r.endedWithoutWords.count).toBe(0);
    await frames(r.listener, QUIET, SILENCE_FRAMES, 0.05);

    expect(r.endedWithoutWords.count).toBe(1);
    expect(r.transcribed.count).toBe(0);
    expect(r.heard).toEqual([]);
  });

  it("onEndedWithoutWords fires when the recogniser returns no words", async () => {
    const r = rig("[BLANK_AUDIO]");

    await frames(r.listener, SOUND, SPEECH_FRAMES, 0.9);
    await frames(r.listener, QUIET, SILENCE_FRAMES, 0.05);

    expect(r.transcribed.count).toBe(1);
    expect(r.endedWithoutWords.count).toBe(1);
    expect(r.heard).toEqual([]);
  });

  it("onEndedWithoutWords does not fire on recognised text", async () => {
    const r = rig("keep going");

    await frames(r.listener, SOUND, SPEECH_FRAMES, 0.9);
    await frames(r.listener, QUIET, SILENCE_FRAMES, 0.05);

    expect(r.heard).toEqual(["keep going"]);
    expect(r.endedWithoutWords.count).toBe(0);
  });
});
