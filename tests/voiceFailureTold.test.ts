/**
 * What happens to a part of her speech that cannot be made: the voice is asked for it as often as
 * the voice itself decides and no more, everything around it is still spoken, and the gap is told
 * once. Checked on the voice, through the desktop's whole route and in the daemon.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore, type Config } from "../src/core/config.ts";
import { HelperModelNotDownloadedError } from "../src/core/helperModels.ts";
import { HEARD_WHOLE } from "../src/core/voice/backend.ts";
import { DaemonVoice } from "../src/core/voice/daemonVoice.ts";
import type { KokoroLikeEngine } from "../src/core/voice/kokoroModel.ts";
import { KokoroProcess } from "../src/core/voice/kokoroProcess.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
import { DesktopDuplexSpeechChannel } from "../src/main/voice/desktopDuplexBridge.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import { standInVoice } from "./helpers/standInVoice.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const STAND_IN = join(import.meta.dirname, "helpers", "standInVoiceHost.ts");
const VOICE_SETTINGS = {
  speak: "always",
  name: "af_heart",
  speed: 1,
  design: "",
} as Config["voice"];
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An engine that makes everything but the texts with "Two" in them. */
function engineThatFails(error: Error = new Error("the model tripped")): {
  asked: string[];
  load: () => Promise<KokoroLikeEngine>;
} {
  const asked: string[] = [];
  return {
    asked,
    load: () =>
      Promise.resolve({
        generate: (text) => {
          asked.push(text);
          if (text.includes("Two")) return Promise.reject(error);
          return Promise.resolve({
            audio: new Float32Array(6_000).fill(0.3),
            sampling_rate: 24_000,
          });
        },
      }),
  };
}

function voiceOf(load: () => Promise<KokoroLikeEngine>): OnnxVoice {
  return new OnnxVoice({ cacheDir: "/nowhere", voice: "af_heart", speed: 1, loadEngine: load });
}

/** One reply through the desktop's route, or straight to the voice. */
async function reply(
  voice: OnnxVoice,
  text: string,
  options: { duplex: boolean; vocabulary?: VocabularyEntry[] },
): Promise<{ heard: string[]; told: string[]; errors: unknown[]; seconds: number }> {
  const coordinator = new ThinkerTalkerDuplexCoordinator({ getVoiceBackend: () => voice });
  const channel = new DesktopDuplexSpeechChannel({
    getCoordinator: () => coordinator,
    isDuplexEnabled: () => options.duplex,
  });
  const heard: string[] = [];
  const told: string[] = [];
  const errors: unknown[] = [];
  let seconds = 0;
  const speaker = new Speaker({
    backend: channel.wrapBackend(voice),
    language: "en",
    vocabulary: () => options.vocabulary ?? [],
    onAudio: (samples, rate, meta) => {
      heard.push(meta?.text ?? "");
      seconds += samples.length / rate;
    },
    onError: (message, error) => {
      told.push(message);
      errors.push(error);
    },
  });
  speaker.beginReply("r1");
  speaker.push(text);
  speaker.end();
  await vi.waitFor(() => expect(speaker.quiet).toBe(true), { timeout: 20_000 });
  return { heard, told, errors, seconds };
}

describe("a clause the voice could not make", () => {
  it("is told at the end of the text, after everything else was spoken", async () => {
    const { asked, load } = engineThatFails();
    const spoken: string[] = [];
    const all = (async () => {
      const stream = voiceOf(load).synthesizeStream(
        "One is here. Two is here. Three is here.",
        "en",
        undefined,
        HEARD_WHOLE,
      );
      for await (const chunk of stream) spoken.push(chunk.text);
    })();
    await expect(all).rejects.toThrow("the model tripped");
    expect(spoken).toEqual(["One is here.", "Three is here."]);
    expect(asked).toEqual(["One is here.", "Two is here.", "Three is here."]);
  });

  it("does not leave a hole in speech that is handed over whole", async () => {
    const voice = voiceOf(engineThatFails().load);
    await expect(voice.synthesize("One is here. Two is here.", "en")).rejects.toThrow(/tripped/);
    expect((await voice.synthesize("One is here. Three is here.", "en")).samples.length).toBe(
      12_000,
    );
  });

  it("ends the text at once where the model is missing", async () => {
    const missing = new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]);
    const { asked, load } = engineThatFails(missing);
    const text = "Two is here. Three is here.";
    await expect(voiceOf(load).synthesize(text, "en")).rejects.toBe(missing);
    expect(asked).toEqual(["Two is here."]);
  });

  for (const duplex of [true, false]) {
    describe(duplex ? "through the duplex channel" : "straight to the voice", () => {
      it("is asked for once and told once, and the sentences after it are spoken", async () => {
        const error = new Error("the model tripped");
        const { asked, load } = engineThatFails(error);
        const text = "One is here. Two is here. Three is here. Two again. Four is here.";
        const { heard, told, errors } = await reply(voiceOf(load), text, { duplex });
        expect(heard).toEqual(["One is here.", "Three is here.", "Four is here."]);
        expect(asked.filter((clause) => clause === "Two is here.")).toHaveLength(1);
        // The same trouble twice in one reply is one message; the error is the voice's own.
        expect(told).toEqual(["the model tripped"]);
        expect(errors[0]).toBe(error);
      });

      it("is told when it is only a part of a sentence", async () => {
        const { load } = engineThatFails();
        const text = "One is here; Two is not here at all; three is here. ";
        const { heard, told } = await reply(voiceOf(load), text, { duplex });
        expect(heard.length).toBeGreaterThan(1);
        expect(told).toEqual(["the model tripped"]);
      });

      it("asks for a missing model as such, once, and stops", async () => {
        const missing = new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]);
        const { asked, load } = engineThatFails(missing);
        const { errors } = await reply(voiceOf(load), "Two is here. Three is here.", { duplex });
        expect(errors).toEqual([missing]);
        expect(asked).toEqual(["Two is here."]);
      });
    });
  }

  it("costs a sentence with a taught word only that part of it", async () => {
    const taught: VocabularyEntry = {
      id: "nsl",
      term: "NSL",
      heardAs: [],
      sayAs: "N S L",
      addedBy: "settings",
      addedAt: "2026-12-15T00:00:00.000Z",
    };
    const text = "NSL is one of them; Two is another one; three is the last. ";
    const { load } = engineThatFails();
    const { told, seconds } = await reply(voiceOf(load), text, {
      duplex: false,
      vocabulary: [taught],
    });
    expect(told).toEqual(["the model tripped"]);
    expect(seconds).toBeCloseTo(0.5, 2);
  });
});

describe("a sentence that ends the voice process every time", () => {
  it("is tried twice by the desktop app and told once; the rest of the reply is spoken", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-voice-bad-sentence-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    cleanups.push(() => config.whenSaved());
    await config.update({
      language: "en",
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
    });
    const events: { type: string; text?: string; message?: string }[] = [];
    const v = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({ send: () => undefined, interrupt: () => undefined }) as unknown as ReturnType<
          Parameters<typeof createVoiceController>[0]["brain"]
        >,
      sendToWindow: (_channel, event) => events.push(event as (typeof events)[number]),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () =>
        new OnnxVoice({
          cacheDir: dir,
          voice: "af_heart",
          speed: 1,
          shareSession: false,
          loadEngine: async () => {
            const engine = new KokoroProcess(
              { cacheDir: dir, quantization: "q8" },
              { hostPath: STAND_IN },
            );
            await engine.start();
            return engine;
          },
        }),
    });
    cleanups.push(() => v.dispose());
    await v.createVoice();
    v.onBrainEvent({
      type: "status",
      state: "thinking",
      spoken: true,
      initiated: false,
      reply: "r",
    });
    const text = "One is here. die 9 is here. Three is here. Four is here. Five is here. ";
    v.onBrainEvent({ type: "text", delta: text });
    v.onBrainEvent({ type: "reply-end" });
    const heard = (): (string | undefined)[] =>
      events.filter((event) => event.type === "audio").map((event) => event.text);
    await vi.waitFor(() => expect(heard()).toContain("Five is here."), { timeout: 20_000 });
    expect(heard().filter((said) => said?.endsWith("is here."))).toEqual([
      "One is here.",
      "Three is here.",
      "Four is here.",
      "Five is here.",
    ]);
    const asked = (await readFile(join(dir, "asked.log"), "utf8")).split("\n");
    expect(asked.filter((line) => line.endsWith(" say die 9 is here."))).toHaveLength(2);
    const told = events.filter((event) => event.type === "error").map((event) => event.message);
    expect(told).toEqual([
      expect.stringMatching(/could not speak: The process .* ended by itself/),
    ]);
  }, 60_000);
});

describe("a daemon whose voice is stuck on a clause", () => {
  function stuckDaemonVoice(): { voice: DaemonVoice; stand: ReturnType<typeof standInVoice> } {
    const never = new Promise<void>(() => undefined);
    const stand = standInVoice({ gates: { "Stuck here.": never } });
    const voice = new DaemonVoice({
      cacheDir: "/nowhere",
      settings: () => VOICE_SETTINGS,
      language: () => "en",
      loadEngine: stand.loadEngine,
    });
    cleanups.push(() => voice.dispose());
    return { voice, stand };
  }

  it("lets a request go that has ended, and answers the next one", async () => {
    const { voice, stand } = stuckDaemonVoice();
    const given: number[] = [];
    const limit = new AbortController();
    const asked = voice.speak({
      text: "One is here. Stuck here. Three is here.",
      signal: limit.signal,
      onPart: (samples) => given.push(samples.length),
    });
    await vi.waitFor(() => expect(stand.said).toHaveLength(2));
    limit.abort();
    await expect(asked).rejects.toMatchObject({ code: "cancelled" });
    expect(given).toEqual([12_000]);
    expect((await voice.speak({ text: "Next." })).samples.length).toBe(12_000);
    expect(stand.said.map((clause) => clause.text)).not.toContain("Three is here.");
  });

  it("stops at once, and the voice is put away", async () => {
    const { voice, stand } = stuckDaemonVoice();
    const speaking = expect(voice.speak({ text: "Stuck here." })).rejects.toMatchObject({
      code: "stopped",
    });
    const waiting = expect(voice.speak({ text: "Next." })).rejects.toMatchObject({
      code: "stopped",
    });
    await vi.waitFor(() => expect(stand.said).toHaveLength(1));
    await voice.dispose();
    await speaking;
    await waiting;
    expect(stand.disposed).toBe(1);
  });

  it("refuses a text with a part missing, after giving out the rest", async () => {
    const { load } = engineThatFails();
    const voice = new DaemonVoice({
      cacheDir: "/nowhere",
      settings: () => VOICE_SETTINGS,
      language: () => "en",
      loadEngine: load,
    });
    cleanups.push(() => voice.dispose());
    let parts = 0;
    const asked = voice.speak({
      text: "One is here. Two is here. Three is here.",
      onPart: () => (parts += 1),
    });
    await expect(asked).rejects.toThrow("the model tripped");
    expect(parts).toBe(2);
  });
});
