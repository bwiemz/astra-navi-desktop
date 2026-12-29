import { describe, expect, it, vi } from "vitest";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { ExpressiveGpuTtsBackend } from "../src/core/voice/expressiveGpuTts.ts";

const RATE = 24_000;

/** Her designed voice, which takes its time to load, beside the light one. Each makes one second a text. */
function voices(options: { lightIsHere?: boolean } = {}) {
  let clock = 1_000_000;
  const said: string[] = [];
  let load: { resolve(): void; reject(error: Error): void } | null = null;
  let loaded = false;
  const speaks = (name: string) => (text: string) => {
    said.push(`${name}: ${text}`);
    return Promise.resolve({ samples: new Float32Array(RATE), sampleRate: RATE });
  };
  const designedWarm = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        load = {
          resolve: () => {
            loaded = true;
            resolve();
          },
          reject,
        };
      }),
  );
  const designed: VoiceBackend = {
    label: "designed",
    supports: () => true,
    isLoaded: () => loaded,
    warm: designedWarm,
    synthesize: speaks("designed"),
    rest: () => {
      loaded = false;
      load?.reject(new Error("The speech server stopped (exit 0)."));
      return Promise.resolve();
    },
    dispose: () => Promise.resolve(),
  };
  const lightWarm = vi.fn(() => Promise.resolve());
  const light: VoiceBackend = {
    label: "light",
    supports: (language) => language !== "zh",
    readsOnlyLatin: () => true,
    modelsMissing: () => (options.lightIsHere === false ? ["kokoro"] : []),
    warm: lightWarm,
    synthesize: speaks("light"),
    rest: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
  };
  const voice = new ExpressiveGpuTtsBackend({
    config: {
      enabled: true,
      userConsented: true,
      mode: "local-gpu",
      engine: "qwen3-tts",
      endpointUrl: "local-cached",
      model: "qwen3-tts-0.6b",
      minVramGb: 16,
      minFreeVramGb: 2,
    },
    fallbackBackend: light,
    localGpuBackend: designed,
    resourceGovernor: new ResourceGovernor({ vramBudgetProfile: "24gb" }),
    getFreeVramBytes: () => Promise.resolve(12 * 1024 ** 3),
    now: () => clock,
  });
  return {
    voice,
    said,
    designedWarm,
    lightWarm,
    pass: (ms: number) => (clock += ms),
    finishLoading: async () => {
      load?.resolve();
      await Promise.resolve();
    },
    failLoading: async () => {
      load?.reject(new Error("CUDA out of memory"));
      await vi.waitFor(() => expect(voice.status().lastFallbackReason).not.toBe("loading"));
    },
    says: (text: string, language: "en" | "zh" = "en") => voice.synthesize(text, language),
  };
}

describe("while the designed voice loads", () => {
  it("the light one speaks, to the end of the reply it began, and the designed one from the next on", async () => {
    const v = voices();
    await v.says("One.");
    expect(v.designedWarm).toHaveBeenCalledTimes(1);
    expect(v.voice.status()).toMatchObject({
      activeBackend: "onnx-fallback",
      lastFallbackReason: "loading",
    });
    v.pass(200);
    await v.says("Two.");
    await v.finishLoading();
    expect(v.voice.status().lastFallbackReason).toBe("none");
    v.pass(2_000); // both are heard, and the next words of the same reply took a moment to come
    await v.says("Three.");
    v.pass(10_000);
    await v.says("Another reply.");
    expect(v.said).toEqual([
      "light: One.",
      "light: Two.",
      "light: Three.",
      "designed: Another reply.",
    ]);
    expect(v.designedWarm).toHaveBeenCalledTimes(1);
  });

  it("she is ready to talk as soon as the light one is", async () => {
    const v = voices();
    await v.voice.warm(); // would not end: the designed one is still loading
    expect(v.lightWarm).toHaveBeenCalledTimes(1);
    expect(v.designedWarm).toHaveBeenCalledTimes(1);
    await v.finishLoading();
    await v.says("Hello.");
    expect(v.said).toEqual(["designed: Hello."]);
  });

  it("she waits for it where the light one is not here or does not speak the language", async () => {
    for (const [options, language] of [
      [{ lightIsHere: false }, "en"],
      [{}, "zh"],
    ] as const) {
      const v = voices(options);
      await v.says("Hello.", language);
      expect(v.said).toEqual(["designed: Hello."]);
    }
  });

  it("a sentence that the light one cannot read waits for it, and it goes on from there", async () => {
    const v = voices();
    await v.says("Gladly.");
    expect(v.voice.readsOnlyLatin("en")).toBe(false);
    await v.finishLoading();
    v.pass(200);
    await v.says("猫は独立心が強く、");
    await v.says("That is about cats.");
    expect(v.said).toEqual(["light: Gladly.", "designed: 猫は独立心が強く、", "designed: That is about cats."]);
    const failed = voices();
    await failed.says("Gladly.");
    await failed.failLoading();
    expect(failed.voice.readsOnlyLatin("en")).toBe(true);
  });

  it("one that fails is not tried again with every sentence, but after a while", async () => {
    const v = voices();
    await v.says("One.");
    await v.failLoading();
    expect(v.voice.status()).toMatchObject({
      lastFallbackReason: "offline-or-unreachable",
      lastError: "CUDA out of memory",
    });
    await v.says("Two.");
    expect(v.designedWarm).toHaveBeenCalledTimes(1);
    v.pass(61_000);
    await v.says("Three.");
    expect(v.designedWarm).toHaveBeenCalledTimes(2);
    expect(v.said).toEqual(["light: One.", "light: Two.", "light: Three."]);
  });

  it("one that a game cuts short has not failed: it loads again right after the game", async () => {
    const v = voices();
    await v.voice.wake();
    await v.voice.yieldForGame();
    await v.says("In the game.");
    expect(v.designedWarm).toHaveBeenCalledTimes(1);
    v.voice.resumeAfterGame();
    expect(v.voice.status().lastError).toBeNull();
    await v.says("After it.");
    expect(v.designedWarm).toHaveBeenCalledTimes(2);
  });
});
