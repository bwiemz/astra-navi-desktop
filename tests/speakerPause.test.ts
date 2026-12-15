/**
 * Her speech on a barge-in (phase 8B-1): it pauses while his words are made out, then picks up
 * again from the next sentence, or is discarded. A discarded reply is reported as not read aloud.
 */
import { describe, expect, it, vi } from "vitest";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { Speaker, type SpeakerOptions } from "../src/core/voice/speaker.ts";

const WAIT = { timeout: 4_000 };
/** How long each synthesised sentence plays: one second of audio at 16 kHz. */
const SENTENCE_MS = 1_000;

const S1 = "The kettle is on.";
const S2 = "The tea will be ready soon.";
const S3 = "Your cup is on the desk.";

interface Rig {
  speaker: Speaker;
  /** Every text the voice was asked to synthesise, in order. */
  synthesized: string[];
  /** Every piece of audio handed out to play, in order. */
  audio: { chunkId: number; text: string }[];
  /** Every meta handed out with the audio, whole. */
  metas: { outsideText?: true }[];
  bargeIns: NonNullable<ReturnType<Speaker["interrupt"]>>[];
  unspoken: string[];
  /** How many times the voice was let go of its memory while idle. */
  idleRests: { count: number };
}

function rig(
  options: {
    dualLanguage?: SpeakerOptions["dualLanguage"];
    /**
     * Holds the synthesis of the `call`th text (counted from 1) until the promise settles. A
     * streamed text has its first half out by then.
     */
    gate?: (call: number) => Promise<void> | undefined;
    /** Each text streams out in two halves instead of coming back whole. */
    stream?: boolean;
  } = {},
): Rig {
  const synthesized: string[] = [];
  const audio: Rig["audio"] = [];
  const metas: Rig["metas"] = [];
  const bargeIns: Rig["bargeIns"] = [];
  const unspoken: string[] = [];
  const idleRests = { count: 0 };
  const backend: VoiceBackend = {
    label: "test-pcm",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async (text) => {
      synthesized.push(text);
      await options.gate?.(synthesized.length);
      return { samples: new Float32Array(16_000), sampleRate: 16_000 };
    },
    rest: async () => undefined,
    restIfIdle: async () => {
      idleRests.count += 1;
    },
    dispose: async () => undefined,
  };
  if (options.stream) {
    backend.synthesizeStream = async function* (text) {
      synthesized.push(text);
      const call = synthesized.length;
      yield { samples: new Float32Array(8_000), sampleRate: 16_000, chunkIndex: 0 };
      await options.gate?.(call);
      yield { samples: new Float32Array(8_000), sampleRate: 16_000, chunkIndex: 1 };
    };
  }
  const speaker = new Speaker({
    backend,
    language: "en",
    ...(options.dualLanguage ? { dualLanguage: options.dualLanguage } : {}),
    onAudio: (_samples, _rate, meta) => {
      if (meta) {
        audio.push({ chunkId: meta.chunkId, text: meta.text });
        metas.push(meta);
      }
    },
    onBargeIn: (report) => bargeIns.push(report),
    onUnspoken: (reply) => unspoken.push(reply),
    onError: (message) => {
      throw new Error(message);
    },
  });
  return { speaker, synthesized, audio, metas, bargeIns, unspoken, idleRests };
}

/** The renderer reports that the `index`th piece of audio really began playing at `atMs`. */
function play(r: Rig, index: number, atMs: number): void {
  const piece = r.audio[index];
  if (!piece) throw new Error(`no audio ${index}`);
  r.speaker.ackChunkPlaybackStart(piece.chunkId, atMs, SENTENCE_MS);
}

/** Reply "r1" says `text` and ends; resolves once its `pieces` of audio are out and work is done. */
async function endedReply(r: Rig, text: string, pieces: number): Promise<void> {
  r.speaker.beginReply("r1");
  r.speaker.push(text);
  r.speaker.end();
  r.speaker.endReply();
  await vi.waitFor(() => expect(r.audio).toHaveLength(pieces), WAIT);
  await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
}

/** Lets pending work run: a sentence that was going to be synthesised would have been by now. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("her speech pauses on a barge-in", () => {
  it("pause keeps the sentences after the interrupted one, and resume speaks from the next sentence", async () => {
    const r = rig();
    r.speaker.push(`${S1} ${S2} ${S3}`);
    r.speaker.end();
    await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);

    const report = r.speaker.pauseForBargeIn(t0 + 300);
    expect(report?.fullText).toBe(S1);
    expect(r.bargeIns).toEqual([report]);
    expect(r.speaker.paused).toBe(true);

    r.speaker.resume();
    expect(r.speaker.paused).toBe(false);
    await vi.waitFor(() => expect(r.audio).toHaveLength(5), WAIT);
    expect(r.synthesized.slice(3)).toEqual([S2, S3]);
    const before = new Set(r.audio.slice(0, 3).map((piece) => piece.chunkId));
    expect(r.audio.slice(3).filter((piece) => before.has(piece.chunkId))).toEqual([]);
  });

  it("text that arrives while paused is spoken after resume", async () => {
    const r = rig();
    r.speaker.push(`${S1} ${S2} `);
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    r.speaker.pauseForBargeIn(t0 + 300);

    r.speaker.push(`${S3} `);
    r.speaker.end();
    await flush();
    expect(r.synthesized).toEqual([S1, S2]);

    r.speaker.resume();
    await vi.waitFor(() => expect(r.synthesized).toEqual([S1, S2, S2, S3]), WAIT);
  });

  it("a sentence half-written when paused is finished and spoken after resume", async () => {
    const r = rig();
    r.speaker.push(`${S1} The tea will`);
    await vi.waitFor(() => expect(r.audio).toHaveLength(1), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    r.speaker.pauseForBargeIn(t0 + 300);

    r.speaker.push(" be ready soon.");
    r.speaker.end();
    await flush();
    expect(r.synthesized).toEqual([S1]);

    r.speaker.resume();
    await vi.waitFor(() => expect(r.synthesized).toEqual([S1, S2]), WAIT);
  });

  it("the sentence being synthesised when paused is kept once, and its late audio is dropped", async () => {
    // Streamed, the held sentence is on the timeline and still synthesising at once.
    for (const stream of [false, true]) {
      const held = deferred();
      const r = rig({ stream, gate: (call) => (call === 2 ? held.promise : undefined) });
      r.speaker.push(`${S1} ${S2} ${S3}`);
      r.speaker.end();
      await vi.waitFor(() => expect(r.synthesized, `stream ${stream}`).toEqual([S1, S2]), WAIT);
      const before = r.audio.length;
      const t0 = Date.now();
      play(r, 0, t0);
      r.speaker.pauseForBargeIn(t0 + 300);

      // He says to carry on before the old synthesis comes back.
      r.speaker.resume();
      held.resolve();
      const piecesPerSentence = stream ? 2 : 1;
      await vi.waitFor(
        () => expect(r.audio, `stream ${stream}`).toHaveLength(before + 2 * piecesPerSentence),
        WAIT,
      );
      await flush();
      expect(r.synthesized, `stream ${stream}`).toEqual([S1, S2, S2, S3]);
      expect(r.audio.slice(before).map((piece) => piece.text)).toEqual(
        [S2, S3].flatMap((text) => Array<string>(piecesPerSentence).fill(text)),
      );
    }
  });

  it("a pause before anything has played keeps every sentence", async () => {
    // The first sentence is still being synthesised: nothing is on the timeline yet.
    const held = deferred();
    const first = rig({ gate: (call) => (call === 1 ? held.promise : undefined) });
    first.speaker.push(`${S1} ${S2} ${S3}`);
    first.speaker.end();
    await vi.waitFor(() => expect(first.synthesized).toEqual([S1]), WAIT);
    expect(first.speaker.pauseForBargeIn(Date.now())).toBeNull();
    expect(first.bargeIns).toEqual([]);
    expect(first.speaker.paused).toBe(true);
    first.speaker.resume();
    held.resolve();
    await vi.waitFor(() => expect(first.audio).toHaveLength(3), WAIT);
    expect(first.audio.map((piece) => piece.text)).toEqual([S1, S2, S3]);

    // Its audio is out, but the renderer has it starting later than he cut in.
    const early = rig();
    early.speaker.push(`${S1} ${S2} ${S3}`);
    early.speaker.end();
    await vi.waitFor(() => expect(early.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    play(early, 0, t0 + 500);
    expect(early.speaker.pauseForBargeIn(t0)?.heardText).toBe("");
    early.speaker.resume();
    await vi.waitFor(() => expect(early.synthesized).toHaveLength(6), WAIT);
    expect(early.synthesized.slice(3)).toEqual([S1, S2, S3]);
  });

  it("discardRest reports the paused reply as unspoken", async () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(`${S1} ${S2} ${S3}`);
    r.speaker.end();
    r.speaker.endReply();
    await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    for (const index of [0, 1, 2]) play(r, index, t0 + index * (SENTENCE_MS + 120));
    // Between the first two sentences: none is cut short, and the last two are kept.
    r.speaker.pauseForBargeIn(t0 + SENTENCE_MS + 60);

    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r1"]);
    expect(r.speaker.paused).toBe(false);
    // Nothing is left to pick up, and the reply is not reported twice.
    r.speaker.resume();
    r.speaker.discardRest();
    await flush();
    expect(r.synthesized).toEqual([S1, S2, S3]);
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("discardRest reports nothing when the reply ended and every sentence was played", async () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(`${S1} ${S2}`);
    r.speaker.end();
    r.speaker.endReply();
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
    // The audio output finished playing.
    r.speaker.clearPlaybackState();

    r.speaker.discardRest();
    expect(r.unspoken).toEqual([]);
  });

  it("discardRest reports an ended reply whose last sentence is still playing", async () => {
    const r = rig();
    await endedReply(r, S1, 1);

    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r1"]);
  });

  describe("a pause that cuts a sentence short", () => {
    it("reports the ended reply as unspoken when its last sentence was cut", async () => {
      const r = rig();
      await endedReply(r, S1, 1);
      const t0 = Date.now();
      play(r, 0, t0);
      r.speaker.pauseForBargeIn(t0 + 200);

      r.speaker.discardRest();
      expect(r.unspoken).toEqual(["r1"]);
    });

    it("reports nothing when the pause came after the last sentence ended", async () => {
      const r = rig();
      await endedReply(r, S1, 1);
      const t0 = Date.now();
      play(r, 0, t0);
      r.speaker.pauseForBargeIn(t0 + SENTENCE_MS + 500);

      r.speaker.discardRest();
      expect(r.unspoken).toEqual([]);
    });

    it("counts a streamed sentence whose rest is still being synthesised", async () => {
      const held = deferred();
      const r = rig({ stream: true, gate: (call) => (call === 1 ? held.promise : undefined) });
      r.speaker.beginReply("r1");
      r.speaker.push(S1);
      r.speaker.end();
      r.speaker.endReply();
      await vi.waitFor(() => expect(r.audio).toHaveLength(1), WAIT);
      const t0 = Date.now();
      play(r, 0, t0);
      // Its first half has played out, and the second is not back yet.
      r.speaker.pauseForBargeIn(t0 + SENTENCE_MS + 500);

      r.speaker.discardRest();
      expect(r.unspoken).toEqual(["r1"]);
      held.resolve();
      await flush();
      expect(r.audio).toHaveLength(1);
    });

    it("is forgotten by resume, stop or a new reply", async () => {
      const forget: [string, (speaker: Speaker) => void][] = [
        ["resume", (speaker) => speaker.resume()],
        ["stop", (speaker) => speaker.stop()],
        [
          "beginReply",
          (speaker) => {
            speaker.beginReply("r2");
            speaker.endReply();
          },
        ],
      ];
      for (const [name, forgetIt] of forget) {
        const r = rig();
        await endedReply(r, S1, 1);
        const t0 = Date.now();
        play(r, 0, t0);
        r.speaker.pauseForBargeIn(t0 + 200);
        forgetIt(r.speaker);

        r.speaker.discardRest();
        expect(r.unspoken, name).toEqual([]);
      }
    });
  });

  it("a new reply's sentences come after the old reply's, so a pause keeps both in order", async () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(`${S1} ${S2} `);
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    // The next reply begins with the old one still out to play.
    r.speaker.beginReply("r2");
    r.speaker.push(`${S3} `);
    await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    r.speaker.pauseForBargeIn(t0 + 300);

    r.speaker.resume();
    await vi.waitFor(() => expect(r.synthesized).toHaveLength(5), WAIT);
    expect(r.synthesized.slice(3)).toEqual([S2, S3]);
  });

  it("a reply that is not spoken never reports unspoken", async () => {
    const r = rig();
    r.speaker.beginReply(null);
    r.speaker.push(`${S1} ${S2} The tea`);
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    r.speaker.pauseForBargeIn(t0 + 300);

    r.speaker.discardRest();
    expect(r.unspoken).toEqual([]);
  });

  it("a discard at the next reply's start names the old reply", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push("The kettle is");
    r.speaker.discardRest();
    r.speaker.beginReply("r2");
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("stop and say never report unspoken", async () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(`${S1} ${S2}`);
    r.speaker.stop();
    expect(r.unspoken).toEqual([]);
    // A stop keeps the reply: it never ended, so a discard still names it.
    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r1"]);

    r.speaker.beginReply("r2");
    r.speaker.push(`${S1} ${S2}`);
    r.speaker.say("A new voice for you.");
    await r.speaker.rest();
    // What `say` speaks belongs to no reply, so a discard after it names none.
    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("speech from say after a reply was read in full is not reported when cut short", async () => {
    const r = rig();
    await endedReply(r, `${S1} ${S2}`, 2);
    // The reply's audio finished playing.
    r.speaker.clearPlaybackState();

    r.speaker.say("Nothing is waiting for you.");
    await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    play(r, 2, t0);
    // Inside the said phrase: it is cut short.
    r.speaker.pauseForBargeIn(t0 + 200);
    expect(r.speaker.paused).toBe(true);

    r.speaker.discardRest();
    expect(r.unspoken).toEqual([]);
  });

  it("the dual-language path pauses and resumes the same way", async () => {
    const r = rig({
      dualLanguage: { enabled: true, spokenLanguage: "ja", subtitleLanguage: "en" },
    });
    const pair = (spoken: string, subtitle: string): string =>
      `<speak>${spoken}</speak><sub>${subtitle}</sub>`;
    const J1 = "Ocha desu.";
    const J2 = "Mou sugu desu.";
    const J3 = "Tsukue no ue desu.";
    r.speaker.push(pair(J1, "It is tea.") + pair(J2, "It is nearly ready."));
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    expect(r.speaker.pauseForBargeIn(t0 + 300)?.fullText).toBe(J1);

    r.speaker.push(pair(J3, "It is on the desk."));
    r.speaker.end();
    await flush();
    expect(r.synthesized).toEqual([J1, J2]);

    r.speaker.resume();
    await vi.waitFor(() => expect(r.synthesized).toEqual([J1, J2, J2, J3]), WAIT);
  });

  describe("the paused state", () => {
    it("quiet is false while paused", async () => {
      const r = rig();
      r.speaker.push(`${S1} ${S2} `);
      await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
      await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
      const t0 = Date.now();
      play(r, 0, t0);

      r.speaker.pauseForBargeIn(t0 + 300);
      expect(r.speaker.quiet).toBe(false);
      // Her voice is not put away during a hold, even when asked directly.
      await r.speaker.restIfQuiet();
      expect(r.idleRests.count).toBe(0);

      r.speaker.resume();
      await vi.waitFor(() => expect(r.synthesized).toEqual([S1, S2, S2]), WAIT);
      await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
      await r.speaker.restIfQuiet();
      expect(r.idleRests.count).toBe(1);
    });

    it("stop clears the pause and the kept sentences", async () => {
      const r = rig();
      r.speaker.push(`${S1} ${S2} ${S3}`);
      r.speaker.end();
      await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
      const t0 = Date.now();
      play(r, 0, t0);
      r.speaker.pauseForBargeIn(t0 + 300);

      r.speaker.stop();
      expect(r.speaker.paused).toBe(false);
      expect(r.speaker.quiet).toBe(true);
      r.speaker.resume();
      // Spoken at once, and nothing kept from before comes back with it.
      r.speaker.push(`${S3} `);
      await vi.waitFor(() => expect(r.synthesized).toEqual([S1, S2, S3, S3]), WAIT);
      await flush();
      expect(r.synthesized).toEqual([S1, S2, S3, S3]);
    });

    it("a second pause while paused returns null and keeps the first snapshot", async () => {
      const r = rig();
      r.speaker.push(`${S1} ${S2} ${S3}`);
      r.speaker.end();
      await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
      const t0 = Date.now();
      play(r, 0, t0);

      const first = r.speaker.pauseForBargeIn(t0 + 300);
      expect(first?.fullText).toBe(S1);
      expect(r.speaker.pauseForBargeIn(t0 + 2_500)).toBeNull();
      expect(r.bargeIns).toEqual([first]);

      r.speaker.resume();
      await vi.waitFor(() => expect(r.synthesized).toEqual([S1, S2, S3, S2, S3]), WAIT);
    });
  });
});

describe("outsideText", () => {
  it("a tagged say marks every chunk", async () => {
    const r = rig();
    r.speaker.say("First sentence. Second sentence.", { outsideText: true });
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    expect(r.metas.map((meta) => meta.outsideText)).toEqual([true, true]);
  });

  it("a plain say and a streamed reply are never marked", async () => {
    const r = rig();
    r.speaker.say("First sentence. Second sentence.");
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    await endedReply(r, `${S1} ${S2}`, 4);
    expect(r.metas.some((meta) => "outsideText" in meta)).toBe(false);
  });

  it("a reply streamed after a tagged say is not marked", async () => {
    const r = rig();
    r.speaker.say("First sentence.", { outsideText: true });
    await vi.waitFor(() => expect(r.audio).toHaveLength(1), WAIT);
    await endedReply(r, S1, 2);
    expect(r.metas.map((meta) => meta.outsideText)).toEqual([true, undefined]);
  });

  it("a sentence held back by a pause stays marked after resume", async () => {
    const r = rig();
    r.speaker.say(`${S1} ${S2} ${S3}`, { outsideText: true });
    await vi.waitFor(() => expect(r.audio).toHaveLength(3), WAIT);
    const t0 = Date.now();
    play(r, 0, t0);
    r.speaker.pauseForBargeIn(t0 + 300);
    r.speaker.resume();
    await vi.waitFor(() => expect(r.audio).toHaveLength(5), WAIT);
    expect(r.metas.map((meta) => meta.outsideText)).toEqual([true, true, true, true, true]);
  });

  it("a plain say after a tagged one is not marked", async () => {
    const r = rig();
    r.speaker.say(S1, { outsideText: true });
    await vi.waitFor(() => expect(r.audio).toHaveLength(1), WAIT);
    r.speaker.say(S2);
    await vi.waitFor(() => expect(r.audio).toHaveLength(2), WAIT);
    expect(r.metas.map((meta) => meta.outsideText)).toEqual([true, undefined]);
  });
});
