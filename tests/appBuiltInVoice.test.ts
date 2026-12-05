import { describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/core/config.ts";
import { KOKORO_BUILT_IN_VOICES } from "../src/core/voice/daemonVoice.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { builtInVoiceFor } from "../src/main/voiceControl.ts";

/**
 * Speaks one sentence through the real `OnnxVoice`, on an engine that refuses a voice it does
 * not have exactly as kokoro-js does (`_validate_voice`), and returns the voice it was asked for.
 */
async function spokenIn(voice: string): Promise<string> {
  const asked: string[] = [];
  const onnx = new OnnxVoice({
    cacheDir: "/nonexistent/speech",
    voice,
    speed: 1,
    loadEngine: () =>
      Promise.resolve({
        generate: (_text, opts) => {
          if (!KOKORO_BUILT_IN_VOICES.includes(opts.voice)) {
            return Promise.reject(new Error(`Voice "${opts.voice}" not found.`));
          }
          asked.push(opts.voice);
          return Promise.resolve({ audio: new Float32Array(2400), sampling_rate: 24_000 });
        },
      }),
  });
  await onnx.synthesize("Good morning.", "en");
  return asked[0] ?? "";
}

function voiceSettings(patch: Partial<Config["voice"]> = {}): Config["voice"] {
  return { ...ConfigSchema.parse({}).voice, ...patch };
}

describe("the voice the desktop app's built-in engine speaks in", () => {
  it("speaks with the settings a new install has: the designed voice's name is not handed to the built-in engine", async () => {
    const settings = voiceSettings();
    // What the app used to hand over: the design, a reference clip of the designed voice.
    expect(settings.design).toBe("perky");
    await expect(spokenIn(settings.design || settings.name)).rejects.toThrow(/not found/);

    expect(await spokenIn(builtInVoiceFor(settings))).toBe("af_heart");
  });

  it("uses the design when it is also a built-in voice, the chosen built-in voice otherwise, and the default when neither is one", async () => {
    expect(await spokenIn(builtInVoiceFor(voiceSettings({ design: "bright" })))).toBe("af_bella");
    expect(
      await spokenIn(builtInVoiceFor(voiceSettings({ design: "aria", name: "bf_emma" }))),
    ).toBe("bf_emma");
    expect(await spokenIn(builtInVoiceFor(voiceSettings({ design: "aria", name: "sweet" })))).toBe(
      "af_heart",
    );
  });
});
