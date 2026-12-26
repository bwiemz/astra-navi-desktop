/**
 * What the daemon's voice does with speech nobody waits for any more, and how soon a phone hears
 * the first of a reply. The voice is the daemon's own; the model is a stand-in, in a real process
 * of its own where the process matters.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config, ConfigStore } from "../src/core/config.ts";
import { DaemonVoice, MAX_PENDING_SPEECH } from "../src/core/voice/daemonVoice.ts";
import type { KokoroLikeEngine } from "../src/core/voice/kokoroModel.ts";
import { KokoroProcess } from "../src/core/voice/kokoroProcess.ts";
import { createPhoneDuplexVoiceSynthesizer } from "../src/core/voice/phoneDuplexBridge.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { standInVoice, STAND_IN_SAMPLE_RATE } from "./helpers/standInVoice.ts";
import { putTinyKokoro } from "./helpers/tinyKokoro.ts";
import { testLimit } from "./helpers/testLimit.ts";

const STAND_IN_HOST = join(import.meta.dirname, "helpers", "standInVoiceHost.ts");
const VOICE_SETTINGS = { speak: "always", name: "af_heart", speed: 1, design: "" } as Config["voice"];
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-taken-back-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function daemonVoice(loadEngine: () => Promise<KokoroLikeEngine>): DaemonVoice {
  const voice = new DaemonVoice({
    cacheDir: "/nowhere",
    settings: () => VOICE_SETTINGS,
    language: () => "en",
    loadEngine,
  });
  cleanups.push(() => voice.dispose());
  return voice;
}

interface Asked {
  voice: DaemonVoice;
  own: AbortController;
}

describe("speech the daemon was told to stop", () => {
  it.each([
    { how: "interrupted", stop: ({ voice }: Asked) => void voice.interrupt() },
    { how: "ended by whoever asked", stop: ({ own }: Asked) => own.abort() },
  ])("$how, it costs the next request the clause being made and no other", async ({ stop }) => {
    const dir = await tempDir();
    const voice = daemonVoice(async () => {
      const engine = new KokoroProcess(
        { cacheDir: dir, quantization: "q8" },
        { hostPath: STAND_IN_HOST },
      );
      await engine.start();
      return engine;
    });
    const said = (): string[] =>
      readFileSync(join(dir, "asked.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => line.slice(line.indexOf(" ") + 1));
    await voice.speak({ text: "Ready." });
    const all: Promise<void>[] = [];
    // More of them than may wait at once: each has left its place when it is stopped.
    for (let i = 0; i < MAX_PENDING_SPEECH + 2; i += 1) {
      const own = new AbortController();
      const text = i === 0 ? "busy 2500." : `Unwanted ${i}. And more of it.`;
      const asked = voice.speak({ text, signal: own.signal });
      all.push(expect(asked).rejects.toMatchObject({ code: "cancelled" }));
      if (i === 0) await vi.waitFor(() => expect(said()).toContain("say busy 2500."));
      else await wait(10);
      stop({ voice, own });
    }
    await Promise.all(all);
    expect((await voice.speak({ text: "Wanted." })).samples.length).toBe("Wanted.".length);
    expect(said()).toEqual(["load", "say Ready.", "say busy 2500.", "say Wanted."]);
  }, testLimit(30_000));

  it("goes no further in a text whose clause then fails", async () => {
    const asked: string[] = [];
    let fail: (error: Error) => void = () => undefined;
    const voice = daemonVoice(() =>
      Promise.resolve({
        generate: (text) => {
          asked.push(text);
          if (text !== "One is here.") {
            return Promise.resolve({ audio: new Float32Array(240), sampling_rate: 24_000 });
          }
          return new Promise((_, reject) => (fail = reject));
        },
      }),
    );
    const spoken = expect(voice.speak({ text: "One is here. Two is here." })).rejects.toMatchObject({
      code: "cancelled",
    });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    voice.interrupt();
    await spoken;
    fail(new Error("the process ended"));
    await voice.speak({ text: "Next." });
    expect(asked).toEqual(["One is here.", "Next."]);
  });
});

describe("speech given out in parts", () => {
  it("comes clause by clause, and leaving it ends the request", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stand = standInVoice({ gates: { "Two is here.": gate } });
    const voice = daemonVoice(() => stand.loadEngine(""));
    const text = "One is here. Two is here. Three is here.";
    for await (const part of voice.speakInParts({ text })) {
      expect(part.samples.length).toBe(12_000);
      break;
    }
    release();
    expect((await voice.speak({ text: "Next." })).samples.length).toBe(12_000);
    expect(stand.said.map((clause) => clause.text)).not.toContain("Three is here.");

    let parts = 0;
    for await (const part of voice.speakInParts({ text })) parts += part.samples.length / 12_000;
    expect(parts).toBe(3);
  });

  it("tells what went wrong after everything that was made", async () => {
    const voice = daemonVoice(() =>
      Promise.resolve({
        generate: (text) =>
          text.includes("Two")
            ? Promise.reject(new Error("the model tripped"))
            : Promise.resolve({
                audio: new Float32Array(6_000).fill(0.3),
                sampling_rate: 24_000,
              }),
      }),
    );
    let parts = 0;
    const all = (async () => {
      const text = "One is here. Two is here. Three is here.";
      for await (const part of voice.speakInParts({ text })) if (part.samples.length > 0) parts += 1;
    })();
    await expect(all).rejects.toThrow("the model tripped");
    expect(parts).toBe(2);
    const nothing = voice.speakInParts({ text: "  " })[Symbol.asyncIterator]();
    await expect(nothing.next()).rejects.toMatchObject({ code: "empty_text" });
  });
});

describe("a reply on its way to a phone, through the daemon", () => {
  const FIRST = "You have three things today,";
  const REST = "the dentist at nine, lunch with Sam at noon, and the school play at six.";
  const LONG = "By running these checks after every small change you find what broke before it ships.";
  const OPTIONS = { codec: "pcm16", sampleRate: 24_000, frameMs: 20, preferZeroVramTts: false } as const;

  /** The daemon's voice and channel as `AstraDaemon` puts them together; ten seconds a clause. */
  async function phoneVoice(gates: Record<string, Promise<void>> = {}) {
    const dataPath = await tempDir();
    await putTinyKokoro(join(dataPath, "models", "speech"));
    const stand = standInVoice({ samplesPerClause: 10 * STAND_IN_SAMPLE_RATE, gates });
    const controller = createVoiceAudioHandlers({
      config: {
        value: { voice: VOICE_SETTINGS, language: "en", idleUnloadMinutes: 5 },
      } as unknown as ConfigStore,
      dataPath,
      workspacePath: dataPath,
      getPrivateDirs: () => [],
      mayDownloadHelper: () => false,
      voiceOverrides: { loadEngine: stand.loadEngine, mayDownload: () => false },
      getBrain: () => null,
      getFastVoiceTimers: () => null,
      getFastFollowUps: () => null,
      getMissionInbox: () => null,
      getGameWatch: () => null,
      getBuildWatch: () => null,
      getStandingOrders: () => null,
      getIpcServer: () => null,
    });
    controller.open();
    cleanups.push(() => controller.beginClose().voiceClosed);
    await controller.speak({ text: "Ready." });
    stand.said.length = 0;
    return {
      said: () => stand.said.map((clause) => clause.text),
      reply: createPhoneDuplexVoiceSynthesizer({
        getCoordinator: () => controller.getDuplexCoordinator(),
        getLanguage: () => "en",
      }),
    };
  }

  it("sends the start of a long sentence while the rest of it is being made", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { said, reply } = await phoneVoice({ [REST]: gate });
    const frames = await reply(`${FIRST} ${REST} ${LONG}`, {
      ...OPTIONS,
      signal: new AbortController().signal,
    });
    let bytes = 0;
    for await (const frame of frames ?? []) {
      if (bytes === 0) {
        expect(said().at(-1)).not.toBe(LONG);
        release();
      }
      bytes += frame.length;
    }
    // Only the start is cut inside a sentence: by then there is enough to hear.
    expect(said()).toEqual([FIRST, REST, LONG]);
    expect(bytes).toBeGreaterThan(2 * 25 * STAND_IN_SAMPLE_RATE);
  }, testLimit(30_000));

  it("makes no more of a reply that was cut off", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { said, reply } = await phoneVoice({ [REST]: gate });
    const cutOff = new AbortController();
    const frames = await reply(`${FIRST} ${REST} ${LONG}`, { ...OPTIONS, signal: cutOff.signal });
    for await (const frame of frames ?? []) {
      expect(frame.length).toBeGreaterThan(0);
      await vi.waitFor(() => expect(said()).toContain(REST));
      cutOff.abort();
      break;
    }
    const next = await reply("Yes?", { ...OPTIONS, signal: new AbortController().signal });
    release();
    let bytes = 0;
    for await (const frame of next ?? []) bytes += frame.length;
    expect(bytes).toBeGreaterThan(0);
    expect(said()).toEqual([FIRST, REST, "Yes?"]);
  }, testLimit(30_000));
});
