import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
  OnnxRuntimePool,
  ResourceGovernor,
} from "../src/core/resourceGovernor.ts";
import { Listener } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";

/**
 * The models she listens with stay in memory while the microphone is on, whatever else asks for
 * their place, and go once it is off. The listener's own loader runs; the model library is a
 * stand-in that counts what it loads and frees.
 */

const library = vi.hoisted(() => ({
  loads: 0,
  freed: 0,
  speech: 0,
  words: null as (() => Promise<{ text: string }>) | null,
}));

vi.mock("@huggingface/transformers", () => ({
  env: { allowRemoteModels: false, remoteHost: "https://models.invalid/" },
  Tensor: class {
    readonly data: unknown;
    constructor(_type: string, data: unknown) {
      this.data = data;
    }
  },
  AutoModel: {
    from_pretrained: () => {
      library.loads += 1;
      return Promise.resolve(
        Object.assign(
          () => Promise.resolve({ output: { data: new Float32Array([library.speech]) }, stateN: {} }),
          { dispose: () => void (library.freed += 1) },
        ),
      );
    },
  },
  pipeline: () =>
    Promise.resolve(
      Object.assign(() => (library.words ? library.words() : Promise.resolve({ text: "hello" })), {
        dispose: () => void (library.freed += 1),
      }),
    ),
}));

const START = 1_800_000_000_000;
let clock = START;
const listeners: Listener[] = [];

afterEach(async () => {
  for (const listener of listeners.splice(0)) await listener.dispose();
  vi.restoreAllMocks();
  Object.assign(library, { loads: 0, freed: 0, speech: 0, words: null });
  clock = START;
});

function rig() {
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const governor = new ResourceGovernor({ now: () => clock });
  const heard: string[] = [];
  const listener = new Listener({
    cacheDir: tmpdir(),
    language: null,
    mayDownload: () => true,
    resourceGovernor: governor,
    onState: () => undefined,
    onSpeechStart: () => undefined,
    onUtterance: (text) => heard.push(text),
    onError: (message) => {
      throw new Error(message);
    },
  });
  listeners.push(listener);
  return { listener, pool: governor.onnxPool, heard };
}

/** One second of microphone audio, 32 ms at a time, by the clock the pool goes by. */
async function second(listener: Listener, speech = 0): Promise<void> {
  library.speech = speech;
  const frame = new Float32Array(512).fill(speech > 0 ? 0.2 : 0);
  for (let i = 0; i < 31; i += 1) {
    clock += 32;
    listener.feed(frame);
  }
  // The audio is looked at in turn, behind promises.
  for (let i = 0; i < 400; i += 1) await Promise.resolve();
}

describe("the models she listens with", () => {
  it("stay while the microphone is on and nobody speaks, for as long as that is", async () => {
    const { listener, pool } = rig();
    await listener.warm();
    expect(pool.list().map((session) => session.id)).toEqual(["voice:vad", "voice:stt:moonshine"]);

    // Eleven minutes of a quiet room, looked over every half minute as the app does.
    for (let halfMinute = 0; halfMinute < 22; halfMinute += 1) {
      clock += 29_000;
      await second(listener);
      expect(await pool.evictIdle()).toEqual([]);
    }
    expect(library).toMatchObject({ loads: 1, freed: 0 });
  });

  it("stay when something else needs memory while the microphone is on", async () => {
    const { listener, pool } = rig();
    await listener.warm();
    await second(listener);
    pool.setMaxRamBytes(200 * MIB);
    const decision = await pool.prepareAllocation({ id: "sight", estimatedRamBytes: 150 * MIB });
    expect(decision).toMatchObject({ granted: false, evictedIds: [] });
    expect(library.freed).toBe(0);
  });

  it("stay while a last sentence is still being turned into words after the microphone went off", async () => {
    const { listener, pool, heard } = rig();
    await listener.warm();
    let finish: (value: { text: string }) => void = () => undefined;
    library.words = () => new Promise((resolve) => (finish = resolve));
    await second(listener, 0.9);
    await second(listener, 0);
    expect(listener.busy()).toBe(true);
    clock += 5_000;
    expect((await pool.evictForRamPressure(1_000 * MIB)).evictedIds).toEqual([]);
    finish({ text: "good night" });
    await vi.waitFor(() => expect(heard).toEqual(["good night"]));
  });

  it("go once the microphone has been off for a while, or at once when their memory is needed", async () => {
    const idle = rig();
    await idle.listener.warm();
    await second(idle.listener);
    idle.listener.reset();
    expect(await idle.pool.evictIdle()).toEqual([]);
    clock += DEFAULT_ONNX_IDLE_EVICT_MS;
    expect((await idle.pool.evictIdle()).length).toBeGreaterThan(0);
    expect(library).toMatchObject({ loads: 1, freed: 2 });

    const pressed = rig();
    await pressed.listener.warm();
    await second(pressed.listener);
    pressed.listener.reset();
    expect((await pressed.pool.evictForRamPressure(MIB)).evictedIds).toHaveLength(1);
    expect(library).toMatchObject({ loads: 2, freed: 4 });
  });
});

describe("a session that says it is in use", () => {
  it("is passed over by every eviction, and counts as used until it no longer is", async () => {
    let now = 0;
    let inUse = true;
    const pool = new OnnxRuntimePool({ now: () => now, defaultIdleEvictMs: 1_000 });
    pool.register({
      id: "voice",
      label: "voice",
      executionProvider: "cpu",
      estimatedRamBytes: MIB,
      estimatedVramBytes: MIB,
      inUse: () => inUse,
      dispose: () => undefined,
    });
    now = 5_000;
    expect(await pool.evictIdle()).toEqual([]);
    expect((await pool.evictForRamPressure(MIB)).evictedIds).toEqual([]);
    expect((await pool.evictForVramPressure(MIB)).evictedIds).toEqual([]);
    inUse = false;
    now = 5_999;
    expect(await pool.evictIdle()).toEqual([]);
    now = 6_000;
    expect(await pool.evictIdle()).toEqual(["voice"]);
  });

  it("is her voice between two clauses of a sentence", async () => {
    const governor = new ResourceGovernor();
    const voice = new OnnxVoice({
      cacheDir: tmpdir(),
      voice: "astra",
      speed: 1,
      resourceGovernor: governor,
      loadEngine: () =>
        Promise.resolve({
          generate: () =>
            Promise.resolve({ audio: new Float32Array(2_400).fill(0.2), sampling_rate: 24_000 }),
        }),
    });
    const freeAll = () => governor.onnxPool.evictForRamPressure(1_000 * MIB);
    const clauses = voice.synthesizeStream("One. Two.", "en");
    await clauses.next();
    expect((await freeAll()).evictedIds).toEqual([]);
    expect((await clauses.next()).value?.text).toBe("Two.");
    await clauses.next();
    expect((await freeAll()).evictedIds).toEqual(["voice:tts:kokoro"]);
  });
});
