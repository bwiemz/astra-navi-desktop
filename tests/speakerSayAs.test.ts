/**
 * Say-as (D1): a taught term is respelled for her voice only. Only what the engine is asked to
 * speak, and the mouth shapes that follow the sound, see the respelled text; everything shown or
 * recorded keeps the term as spelled.
 */
import { describe, expect, it, vi } from "vitest";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { Speaker, type SpeakerAudioMeta, type SpeakerOptions } from "../src/core/voice/speaker.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";

const WAIT = { timeout: 4_000 };

const nsl: VocabularyEntry = {
  id: "nsl",
  term: "NSL",
  heardAs: ["en es el"],
  sayAs: "N S L",
  addedBy: "settings",
  addedAt: "2026-12-15T00:00:00.000Z",
};

interface Rig {
  speaker: Speaker;
  synthesized: string[];
  streamed: string[];
  /** The prosody each streamed text was asked with. */
  prosodies: unknown[];
  /** The samples of every piece of audio handed out. */
  samples: Float32Array[];
  metas: SpeakerAudioMeta[];
  subtitles: { spokenText: string; subtitleText: string }[];
}

function rig(
  options: {
    vocabulary?: () => readonly VocabularyEntry[];
    dualLanguage?: SpeakerOptions["dualLanguage"];
    language?: SpeakerOptions["language"];
    /** The engine can stream (default); false gives one that only makes whole sentences. */
    streaming?: boolean;
    /** Each streamed text comes out in two halves (with `gate` it always does). */
    halves?: boolean;
    /** Held after the first half of each streamed text until it settles. */
    gate?: Promise<void>;
    getProsody?: SpeakerOptions["getProsody"];
  } = {},
): Rig {
  const synthesized: string[] = [];
  const streamed: string[] = [];
  const prosodies: unknown[] = [];
  const samples: Float32Array[] = [];
  const metas: SpeakerAudioMeta[] = [];
  const subtitles: Rig["subtitles"] = [];
  const backend: VoiceBackend = {
    label: "test-pcm",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async (text) => {
      synthesized.push(text);
      return { samples: new Float32Array(16_000), sampleRate: 16_000 };
    },
    rest: async () => undefined,
    restIfIdle: async () => undefined,
    dispose: async () => undefined,
  };
  if (options.streaming !== false) {
    backend.synthesizeStream = async function* (text, _language, prosody) {
      streamed.push(text);
      prosodies.push(prosody);
      yield {
        samples: new Float32Array(options.halves || options.gate ? 8_000 : 16_000).fill(0.1),
        sampleRate: 16_000,
        chunkIndex: 0,
      };
      if (options.halves !== true && options.gate === undefined) return;
      await options.gate;
      yield { samples: new Float32Array(8_000).fill(0.2), sampleRate: 16_000, chunkIndex: 1 };
    };
  }
  const speaker = new Speaker({
    backend,
    ...(options.getProsody ? { getProsody: options.getProsody } : {}),
    language: options.language ?? "en",
    ...(options.vocabulary ? { vocabulary: options.vocabulary } : {}),
    ...(options.dualLanguage
      ? {
          dualLanguage: {
            ...options.dualLanguage,
            onSubtitle: (pair) => subtitles.push(pair),
          },
        }
      : {}),
    onAudio: (audio, _rate, meta) => {
      samples.push(audio);
      if (meta) metas.push(meta);
    },
    onBargeIn: () => undefined,
    onUnspoken: () => undefined,
    onError: (message) => {
      throw new Error(message);
    },
  });
  return { speaker, synthesized, streamed, prosodies, samples, metas, subtitles };
}

async function say(r: Rig, text: string, pieces: number): Promise<void> {
  r.speaker.push(text);
  r.speaker.end();
  await vi.waitFor(() => expect(r.metas).toHaveLength(pieces), WAIT);
  await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
}

describe("say-as on the voice", () => {
  it("asks a streaming voice for the respelled sentence once, with her prosody, as one chunk", async () => {
    const prosody = { speedScale: 1.1, gainScale: 0.9 };
    const r = rig({ vocabulary: () => [nsl], getProsody: () => prosody, halves: true });
    await say(r, "NSL is green.", 1);
    const control = rig({ vocabulary: () => [nsl], getProsody: () => prosody, halves: true });
    await say(control, "The tea is ready.", 2);
    expect(r.streamed).toEqual(["N S L is green."]);
    expect(r.synthesized).toEqual([]);
    expect(r.prosodies).toHaveLength(1);
    expect(r.prosodies[0]).toEqual(control.prosodies[0]);
    expect(r.prosodies[0]).toMatchObject({ speedScale: 1.1 });
    expect(r.metas).toHaveLength(1);
    expect(r.metas[0]?.text).toBe("NSL is green.");
    expect(r.metas[0]?.sayText).toBe("N S L is green.");
    expect(r.metas[0]?.isStreamingChunk).toBe(false);
    // Both halves of the stream, joined in order.
    const joined = r.samples[0];
    expect(joined?.length).toBe(16_000);
    expect(joined?.[0]).toBeCloseTo(0.1);
    expect(joined?.[15_999]).toBeCloseTo(0.2);
  });

  it("emits nothing when she is stopped while the respelled sentence is gathered", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = rig({ vocabulary: () => [nsl], gate });
    r.speaker.push("NSL is green.");
    r.speaker.end();
    await vi.waitFor(() => expect(r.streamed).toHaveLength(1), WAIT);
    r.speaker.stop();
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.metas).toEqual([]);
  });

  it("makes the respelled sentence whole on a voice that cannot stream", async () => {
    const r = rig({ vocabulary: () => [nsl], streaming: false });
    await say(r, "NSL is green.", 1);
    expect(r.synthesized).toEqual(["N S L is green."]);
    expect(r.streamed).toEqual([]);
    expect(r.metas[0]?.sayText).toBe("N S L is green.");
  });

  it("makes mouth shapes from the voice text, not the display text", async () => {
    const respelled = rig({ vocabulary: () => [nsl] });
    const written = rig();
    const asSpelled = rig();
    await say(respelled, "NSL is green.", 1);
    await say(written, "N S L is green.", 1);
    await say(asSpelled, "NSL is green.", 1);
    const shapes = (r: Rig): string => JSON.stringify(r.metas[0]?.visemes.map((v) => v.viseme));
    // The respelled sentence moves the mouth like the same words written out.
    expect(shapes(respelled)).toBe(shapes(written));
    // Control: the term as spelled gives other shapes, so the check can tell.
    expect(shapes(asSpelled)).not.toBe(shapes(respelled));
  });

  it("streams an untouched sentence as before, with no sayText", async () => {
    const r = rig({ vocabulary: () => [nsl] });
    await say(r, "The tea is ready.", 1);
    expect(r.synthesized).toEqual([]);
    expect(r.streamed).toEqual(["The tea is ready."]);
    expect(r.metas[0]).not.toHaveProperty("sayText");
  });

  it("changes nothing with no vocabulary option", async () => {
    const r = rig();
    await say(r, "NSL is green.", 1);
    expect(r.synthesized).toEqual([]);
    expect(r.streamed).toEqual(["NSL is green."]);
    expect(r.metas[0]).not.toHaveProperty("sayText");
  });

  it("reads the entries again for each sentence, so a new entry applies to the next one", async () => {
    let entries: readonly VocabularyEntry[] = [];
    const r = rig({ vocabulary: () => entries });
    await say(r, "NSL is green.", 1);
    entries = [nsl];
    await say(r, "NSL is red.", 2);
    expect(r.streamed).toEqual(["NSL is green.", "N S L is red."]);
    expect(r.synthesized).toEqual([]);
  });

  it("keeps the dual-language subtitle and meta.text on the term", async () => {
    const r = rig({
      vocabulary: () => [nsl],
      dualLanguage: { enabled: true, spokenLanguage: "en", subtitleLanguage: "ja" },
    });
    await say(r, "<speak>NSL is green.</speak><sub>NSL wa midori desu.</sub>", 1);
    expect(r.streamed).toEqual(["N S L is green."]);
    expect(r.subtitles).toHaveLength(1);
    expect(r.subtitles[0]?.spokenText).toBe("NSL is green.");
    expect(r.subtitles[0]?.subtitleText).toBe("NSL wa midori desu.");
    expect(r.metas[0]?.text).toBe("NSL is green.");
    expect(r.metas[0]?.subtitleText).toBe("NSL wa midori desu.");
    expect(JSON.stringify([r.subtitles, r.metas[0]?.text, r.metas[0]?.subtitleText])).not.toContain(
      "N S L",
    );
  });

  it("leaves a sentence alone when its translation drops the term (Review Focus 4)", async () => {
    const translateToSpoken = vi.fn(async () => "Saabaa wa midori desu.");
    const r = rig({
      vocabulary: () => [nsl],
      dualLanguage: {
        enabled: true,
        spokenLanguage: "ja",
        subtitleLanguage: "en",
        translateToSpoken,
      },
    });
    await say(r, "NSL is green.", 1);
    expect(translateToSpoken).toHaveBeenCalledTimes(1);
    expect(r.streamed).toEqual(["Saabaa wa midori desu."]);
    expect(r.synthesized).toEqual([]);
    expect(r.metas[0]).not.toHaveProperty("sayText");
  });

  it("respells a term the translation keeps, and shows the translated sentence", async () => {
    const translateToSpoken = vi.fn(async () => "NSL wa midori desu.");
    const r = rig({
      vocabulary: () => [nsl],
      dualLanguage: {
        enabled: true,
        spokenLanguage: "ja",
        subtitleLanguage: "en",
        translateToSpoken,
      },
    });
    await say(r, "NSL is green.", 1);
    expect(r.streamed).toEqual(["N S L wa midori desu."]);
    expect(r.metas[0]?.text).toBe("NSL wa midori desu.");
    expect(r.metas[0]?.sayText).toBe("N S L wa midori desu.");
  });
});
