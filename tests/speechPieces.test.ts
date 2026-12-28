/**
 * What the engine is asked to say, piece by piece, and what is played of it: a sentence is cut
 * early only while nothing else is left to hear, and the pauses follow its punctuation. Checked
 * on the voice itself and through the desktop's whole route (Speaker and the duplex channel).
 */
import { describe, expect, it } from "vitest";
import { HEARD_WHOLE, type SpeechContext, type SpokenAudioStreamChunk } from "../src/core/voice/backend.ts";
import { extractExpressiveCues } from "../src/core/voice/expressiveAudio.ts";
import type { KokoroLikeEngine } from "../src/core/voice/kokoroModel.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { Speaker, type SpeakerAudioMeta } from "../src/core/voice/speaker.ts";
import { SentenceSplitter } from "../src/core/voice/speechText.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";
import { DesktopDuplexSpeechChannel } from "../src/main/voice/desktopDuplexBridge.ts";

const RATE = 24_000;
const LONG = "By running these checks after every small change you find what broke long before it ships.";

/** An engine like Kokoro: 0.3 s of near-silence, a tone, 0.45 s of near-silence. */
function engine(tookMs = 0): { asked: string[]; load: () => Promise<KokoroLikeEngine> } {
  const asked: string[] = [];
  return {
    asked,
    load: async () => ({
      generate: async (text) => {
        asked.push(text);
        if (tookMs > 0) await new Promise((resolve) => setTimeout(resolve, tookMs));
        const audio = new Float32Array(RATE * 1.75);
        for (let i = 0; i < audio.length; i += 1) {
          const sound = i >= RATE * 0.3 && i < RATE * 1.3;
          audio[i] = sound ? 0.3 * Math.sin(i * 0.05) : 2e-5 * Math.sin(i * 0.9);
        }
        return { audio, sampling_rate: RATE };
      },
    }),
  };
}

function voiceOf(load: () => Promise<KokoroLikeEngine>, speed = 1): OnnxVoice {
  return new OnnxVoice({ cacheDir: "/nowhere", voice: "af_heart", speed, loadEngine: load });
}

async function said(
  voice: OnnxVoice,
  text: string,
  context?: SpeechContext,
): Promise<SpokenAudioStreamChunk[]> {
  const chunks: SpokenAudioStreamChunk[] = [];
  for await (const chunk of voice.synthesizeStream(text, "en", undefined, context)) chunks.push(chunk);
  return chunks;
}

/** Seconds of silence before the first and after the last loud sample. */
function edges(samples: Float32Array): { lead: number; tail: number } {
  const loud = (value: number): boolean => Math.abs(value) > 0.01;
  return {
    lead: samples.findIndex(loud) / RATE,
    tail: (samples.length - 1 - samples.findLastIndex(loud)) / RATE,
  };
}

describe("cutting a sentence to be heard sooner", () => {
  it("cuts the start off while nothing is left to hear, and says so to nobody who knows nothing", async () => {
    const { asked, load } = engine(5);
    const voice = voiceOf(load);
    await said(voice, LONG, { soundAheadMs: () => 0 });
    expect(asked).toHaveLength(2);
    expect(asked.join(" ")).toBe(LONG);
    await said(voice, LONG);
    expect(asked).toHaveLength(4);
  });

  it("says the sentence whole while enough is left to hear, and cuts it again when it is not", async () => {
    const { asked, load } = engine(40);
    const voice = voiceOf(load);
    await said(voice, "Hello there.", { soundAheadMs: () => 0 });
    asked.length = 0;
    await said(voice, LONG, { soundAheadMs: () => 5_000 });
    expect(asked).toEqual([LONG]);
    await said(voice, LONG, { soundAheadMs: () => 20 });
    expect(asked).toHaveLength(3);
  });

  it("cuts at the end of each sentence either way", async () => {
    const { asked, load } = engine();
    await said(voiceOf(load), "It works. You can go on.", HEARD_WHOLE);
    expect(asked).toEqual(["It works.", "You can go on."]);
  });

  it("never cuts what is gathered whole before it is heard", async () => {
    const { asked, load } = engine();
    await said(voiceOf(load), LONG, HEARD_WHOLE);
    expect(asked).toEqual([LONG]);
  });
});

describe("the silence around a piece", () => {
  it("follows the punctuation, and the speed she speaks at", async () => {
    const tail = async (text: string, speed: number, context?: SpeechContext): Promise<number> => {
      const chunks = await said(voiceOf(engine().load, speed), text, { ...HEARD_WHOLE, ...context });
      return edges(chunks[chunks.length - 1]?.samples ?? new Float32Array(0)).tail;
    };
    expect(await tail("That is all.", 1)).toBeCloseTo(0.32, 1);
    expect(await tail("First of all,", 1)).toBeCloseTo(0.14, 1);
    expect(await tail("It is 5 pm", 1)).toBeGreaterThanOrEqual(0.22);
    expect(await tail("It is 5 pm", 1, { continues: true })).toBeLessThan(0.06);
    expect(await tail("That is all.", 2)).toBeCloseTo(0.16, 1);
    // No more than the engine itself left there.
    expect(await tail("That is all.", 0.5)).toBeCloseTo(0.45, 1);
  });

  it("is gone before the first word too, and the cues are those of the clip that is left", async () => {
    const [chunk] = await said(voiceOf(engine().load), "That is all.");
    expect(edges(chunk?.samples ?? new Float32Array(0)).lead).toBeLessThan(0.06);
    expect(chunk?.cues).toEqual(extractExpressiveCues(chunk?.samples ?? new Float32Array(0), RATE));
    expect(chunk?.cues?.[3]?.pause).toBe(false);
  });
});

describe("SentenceSplitter.cutFirstPieceEarly", () => {
  it("tells a sentence cut early from one that ended", () => {
    const splitter = new SentenceSplitter({ firstClauseFlush: true });
    expect(splitter.push("I went to the shop and ")).toEqual(["I went to the shop"]);
    expect(splitter.cutFirstPieceEarly).toBe(true);
    expect(splitter.push("bought some tea. Then home. ")).toHaveLength(2);
    expect(splitter.cutFirstPieceEarly).toBe(false);

    const lines = new SentenceSplitter({ firstClauseFlush: true });
    expect(lines.push("Things to do\nBuy tea\n ")).toEqual(["Things to do", "Buy tea"]);
    expect(lines.cutFirstPieceEarly).toBe(false);
  });
});

interface Played {
  samples: Float32Array;
  meta: SpeakerAudioMeta;
}

/** Her reply through the route the desktop takes, or straight to the voice. */
async function reply(
  text: string,
  options: { duplex: boolean; tookMs?: number },
): Promise<{ asked: string[]; played: Played[] }> {
  const { asked, load } = engine(options.tookMs);
  const voice = voiceOf(load);
  const coordinator = new ThinkerTalkerDuplexCoordinator({ getVoiceBackend: () => voice });
  const channel = new DesktopDuplexSpeechChannel({
    getCoordinator: () => coordinator,
    isDuplexEnabled: () => options.duplex,
  });
  const played: Played[] = [];
  const errors: string[] = [];
  const speaker = new Speaker({
    backend: channel.wrapBackend(voice),
    language: "en",
    firstClauseFlush: true,
    onAudio: (samples, _rate, meta) => {
      if (meta) played.push({ samples, meta });
    },
    onError: (message) => errors.push(message),
  });
  speaker.beginReply("r1");
  speaker.push(text);
  speaker.end();
  while (!speaker.quiet) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(errors).toEqual([]);
  return { asked, played };
}

for (const duplex of [true, false]) {
  describe(duplex ? "through the duplex channel" : "straight to the voice", () => {
    it("no last word is cut off its phrase", async () => {
      const { asked } = await reply(
        "Try a soft beat with gentle piano to keep your focus steady without being distracting.",
        { duplex, tookMs: 5 },
      );
      expect(asked.join(" ")).toBe(
        "Try a soft beat with gentle piano to keep your focus steady without being distracting.",
      );
      expect(asked.filter((piece) => !piece.includes(" "))).toEqual([]);
    });

    it("only the start of a reply is cut inside a phrase, as long as the engine keeps up", async () => {
      const { asked } = await reply(`I will gladly tell you. ${LONG} ${LONG}`, { duplex, tookMs: 5 });
      expect(asked).toEqual(["I will gladly tell you.", LONG, LONG]);
    });

    it("a sentence that goes on is played on without a pause, and one that ended gets its pause", async () => {
      const { asked, played } = await reply("I went down to the shop and bought some tea. Then home.", {
        duplex,
      });
      expect(asked.slice(0, 2)).toEqual(["I went down to the shop", "and bought some tea."]);
      expect(edges(played[0]?.samples ?? new Float32Array(0)).tail).toBeLessThan(0.06);
      expect(played[1]?.meta.isStreamingChunk).toBe(true);
      expect(edges(played[1]?.samples ?? new Float32Array(0)).tail).toBeCloseTo(0.32, 1);
      expect(played[2]?.meta.isStreamingChunk === true).toBe(duplex);
    });

    it("the mouth moves for the sound that is played, not for the silence that was cut", async () => {
      const { played } = await reply("That is all.", { duplex });
      const clip = played[0];
      const lengthMs = ((clip?.samples.length ?? 0) / RATE) * 1000;
      expect(lengthMs).toBeLessThan(1_450);
      const open = (clip?.meta.visemes ?? []).filter((frame) => frame.viseme !== "closed");
      expect(open.length).toBeGreaterThan(0);
      expect(open[0]?.timeMs ?? 9_999).toBeLessThan(150);
      expect(Math.max(...open.map((frame) => frame.timeMs))).toBeLessThan(lengthMs);
      expect(clip?.meta.cues).toEqual(extractExpressiveCues(clip?.samples ?? new Float32Array(0), RATE));
    });
  });
}
