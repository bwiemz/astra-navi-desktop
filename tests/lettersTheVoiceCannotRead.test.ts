import { describe, expect, it, vi } from "vitest";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import type { LanguageCode } from "../src/core/languages.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { OsSpeechVoice } from "../src/core/voice/osSpeechVoice.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { latinToSay } from "../src/core/voice/speechText.ts";

/**
 * Set to English, her light voice read "北京是中国的首都，" out as "Chinese letter, Chinese letter, …",
 * up to 17 seconds for one sentence. What it cannot read is only shown now.
 */

const LINE = "Astra has written it out for you.";

function rig(readsOnlyLatin: boolean, { set = "en", knows = ["en", "ja", "zh"] }: { set?: LanguageCode; knows?: LanguageCode[] } = {}) {
  const spoken: string[] = [];
  const told: string[] = [];
  const backend: VoiceBackend = {
    label: "test",
    supports: (language) => knows.includes(language),
    readsOnlyLatin: () => readsOnlyLatin,
    warm: async () => undefined,
    synthesize: async (text, language) => {
      spoken.push(text);
      told.push(language);
      return { samples: new Float32Array(16_000), sampleRate: 16_000 };
    },
    rest: async () => undefined,
    dispose: async () => undefined,
  };
  const speaker = new Speaker({
    backend,
    language: set,
    onAudio: () => undefined,
    onError: (message) => {
      throw new Error(message);
    },
  });
  const say = async (reply: string, sentences: number): Promise<string[]> => {
    speaker.beginReply("r");
    for (const letter of reply) speaker.push(letter);
    if (speaker.writtenLineDue()) speaker.pushWrittenOutLine(LINE);
    speaker.end();
    speaker.endReply();
    await vi.waitFor(() => expect(spoken).toHaveLength(sentences), { timeout: 4_000 });
    await vi.waitFor(() => expect(speaker.quiet).toBe(true), { timeout: 4_000 });
    return spoken;
  };
  return { say, told };
}

describe("a voice that knows only Latin letters", () => {
  it("says of a sentence what it can read", () => {
    for (const text of ["北京是中国的首都，", "猫は独立心が強く、", "Pythonの最新バージョンは3.14です。", "Москва большая.", "안녕하세요"]) {
      expect(latinToSay(text), text).toBe("");
    }
    expect(latinToSay('The word "猫" (ねこ) means cat.')).toBe("The word means cat.");
    expect(latinToSay("Tokyo Tower (東京タワー) is 333 metres high.")).toBe("Tokyo Tower is 333 metres high.");
    for (const text of ["It is 3 µm wide, or 5 Ω.", "Ça va, Zoë? Straße, żółw.", "840 € — 12 %", "“Hello” (she said)."]) {
      expect(latinToSay(text), text).toBe(text);
    }
  });

  it("leaves such sentences out and says once that it is written down when nothing else is left", async () => {
    expect(await rig(true).say("北京是中国的首都。它有三千多年的历史。", 1)).toEqual([LINE]);
    expect(await rig(true).say("Gladly, Captain. 北京是中国的首都。 That means Beijing is the capital.", 2)).toEqual([
      "Gladly, Captain.",
      "That means Beijing is the capital.",
    ]);
  });

  it("changes nothing for a voice that reads them, or for a reply without words", async () => {
    expect((await rig(false).say("北京是中国的首都。", 1)).join("")).toBe("北京是中国的首都。");
    expect(await rig(true).say("…", 0)).toEqual([]);
  });

  it("is her light voice and that of the system, when she does not speak that language", async () => {
    const generate = vi.fn(async () => ({ audio: new Float32Array(24_000).fill(0.1), sampling_rate: 24_000 }));
    const voice = new OnnxVoice({ cacheDir: "/nowhere", speed: 1, voice: "astra", loadEngine: async () => ({ generate }) as never });
    expect(voice.readsOnlyLatin("en")).toBe(true);
    expect(OsSpeechVoice.prototype.readsOnlyLatin("en")).toBe(true);
    expect(OsSpeechVoice.prototype.readsOnlyLatin("ja")).toBe(false);
    expect((await voice.synthesize("猫は独立心が強く、", "en")).samples).toHaveLength(0);
    expect(generate).not.toHaveBeenCalled();
    expect((await voice.synthesize("The word 猫 means cat.", "en")).samples.length).toBeGreaterThan(0);
    expect(generate.mock.calls.map((call: unknown[]) => call[0])).toEqual(["The word means cat."]);
  });
});

/**
 * Told "English" for every sentence, the designed voice read 今日はとてもいい天気ですね as "Qat-Pedemo
 * Itaengki desu ne"; told "Japanese", speech recognition understood it.
 */
describe("the language a voice is told", () => {
  const CATS = "Here you are, Captain. 猫はとても静かに歩きます。 Cats walk very quietly.";

  it("is that of each sentence", async () => {
    const mixed = rig(false);
    await mixed.say(CATS, 3);
    expect(mixed.told).toEqual(["en", "ja", "en"]);
    const chinese = rig(false);
    await chinese.say("北京是中国的首都。", 1);
    expect(chinese.told).toEqual(["zh"]);
  });

  it("is Japanese for kanji beside kana, and what she is set to for kanji alone", async () => {
    const beside = rig(false);
    await beside.say("今日はとてもいい天気ですね。東京都千代田区。", 2);
    expect(beside.told).toEqual(["ja", "ja"]);
    const set = rig(false, { set: "ja" });
    await set.say("東京都千代田区。", 1);
    expect(set.told).toEqual(["ja"]);
    const japaneseInChinese = rig(false, { set: "zh" });
    await japaneseInChinese.say("今日はとてもいい天気ですね。", 1);
    expect(japaneseInChinese.told).toEqual(["ja"]);
  });

  it("stays the one she is set to where the voice knows no other, and for one foreign word", async () => {
    const onlyEnglish = rig(false, { knows: ["en"] });
    await onlyEnglish.say("猫はとても静かに歩きます。", 1);
    expect(onlyEnglish.told).toEqual(["en"]);
    const light = rig(true);
    await light.say(CATS, 2);
    expect(light.told).toEqual(["en", "en"]);
    const word = rig(false);
    await word.say("The word 猫 means cat in Japanese.", 1);
    expect(word.told).toEqual(["en"]);
  });
});
