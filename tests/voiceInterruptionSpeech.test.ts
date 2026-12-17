/**
 * Her speech when he talks over her (phase 8B-1): it pauses until his words are known. No words
 * (a cough) pick it up again from the next sentence; words discard the rest; "stop reading" is
 * handled here and never sent to the brain. A discarded reply is reported as not read aloud.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore, type Config } from "../src/core/config.ts";
import type { FastVoiceCommandResult } from "../src/core/fastVoiceCommands.ts";
import { ownerWordsOf } from "../src/core/memoryProvenance.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { BargeInEvent } from "../src/core/voice/aec.ts";
import type { ListenerOptions } from "../src/core/voice/listener.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };

const S1 = "The kettle is on.";
const S2 = "The tea will be ready soon.";
const S3 = "Your cup is on the desk.";
const S4 = "The biscuits are in the tin.";

const PREFIX = /^\[Interrupted mid-sentence at word \d+; user heard: "/;
/** Words that go to the brain: no fast command reads them. */
const FOR_THE_BRAIN = "tell me more about the second option";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface ListenerInternals {
  warm: () => Promise<void>;
  options: ListenerOptions;
}

interface Voice {
  controller: VoiceController;
  listener: ListenerInternals;
  sentToBrain: string[];
  events: VoiceEvent[];
  fastResults: FastVoiceCommandResult[];
}

/** A listening voice controller in standalone mode whose brain writes down what it is sent. */
async function standaloneVoice(
  voice: Partial<Config["voice"]> = {},
  character: Partial<Config["character"]> = {},
): Promise<Voice> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-pause-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    voice: {
      ...config.value.voice,
      needsName: false,
      alwaysListening: false,
      speak: "always",
      ...voice,
    },
    character: { ...config.value.character, ...character },
  });
  const sentToBrain: string[] = [];
  const events: VoiceEvent[] = [];
  const fastResults: FastVoiceCommandResult[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({
        send: (text: string) => {
          sentToBrain.push(text);
        },
        interrupt: () => undefined,
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    sendToWindow: (channel, payload) => {
      if (channel === "voice:event") events.push(payload as VoiceEvent);
    },
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    // Where the pointer is, without asking the desktop: no process is started.
    spatialBinder: new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 10, y: 10 }),
      getWindowAt: async () => null,
      getElementAtPoint: async () => null,
      runner: () => Promise.reject(new Error("no desktop queries in this test")),
    }),
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as ListenerInternals;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true), WAIT);
  return { controller, listener, sentToBrain, events, fastResults };
}

function brain(v: Voice, event: BrainEvent): void {
  v.controller.onBrainEvent(event);
}

/** Reply `id` begins, answering his spoken words unless `initiated`, and says S1 to S3. */
async function speaking(v: Voice, id: string, options: { initiated?: boolean } = {}) {
  const initiated = options.initiated === true;
  const mark = v.events.length;
  brain(v, { type: "status", state: "thinking", spoken: !initiated, initiated, reply: id });
  brain(v, { type: "text", delta: `${S1} ${S2} ${S3}` });
  await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
}

/**
 * He talks over her, as the listener reports it, so the real `triggerSpeechInterruption` runs:
 * her audio is playing, and the listener hears speech start (or a barge-in, given `event`).
 * Returns where the voice events stood just before.
 */
function bargeIn(v: Voice, event?: BargeInEvent): number {
  const mark = v.events.length;
  v.controller.setSpeakerPlaying(true);
  if (event) v.listener.options.onBargeIn?.(event);
  else v.listener.options.onSpeechStart();
  return mark;
}

/** The sentences she handed out to be played since event `mark`, fillers and earcons aside. */
function spokenSince(v: Voice, mark: number): string[] {
  return v.events
    .slice(mark)
    .flatMap((event) =>
      event.type === "audio" && event.isFiller !== true && event.text ? [event.text] : [],
    );
}

function unspoken(v: Voice): string[] {
  return v.events.flatMap((event) => (event.type === "unspoken" ? [event.reply] : []));
}

function stopsSince(v: Voice, mark: number): number {
  return v.events.slice(mark).filter((event) => event.type === "stop").length;
}

function paused(v: Voice): boolean {
  return v.controller.speaker()?.paused === true;
}

/** Lets pending work run: a sentence that was going to be synthesised would have been by now. */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("a barge-in pauses her speech until his words are known", () => {
  it("a barge-in pauses speech instead of discarding it", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");

    const mark = bargeIn(v);

    expect(stopsSince(v, mark)).toBe(1);
    expect(paused(v)).toBe(true);
    expect(unspoken(v)).toEqual([]);
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it("no words: speech resumes from the next sentence, with text that arrived meanwhile", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);
    expect(v.controller.lastBargeIn()).not.toBeNull();

    // The reply goes on arriving while she is paused.
    brain(v, { type: "text", delta: ` ${S4}` });
    brain(v, { type: "reply-end" });
    brain(v, { type: "status", state: "idle" });
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);

    v.listener.options.onEndedWithoutWords?.();

    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual([S2, S3, S4]), WAIT);
    expect(unspoken(v)).toEqual([]);
    // What he heard of her went with the cough: his next words carry none of it.
    expect(v.controller.lastBargeIn()).toBeNull();
    v.listener.options.onUtterance(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(v.sentToBrain).toEqual([FOR_THE_BRAIN]), WAIT);
  });

  it("a second no-word release in a reply does not resume", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const first = bargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    await vi.waitFor(() => expect(spokenSince(v, first)).toContain(S2), WAIT);

    const second = bargeIn(v);
    expect(paused(v)).toBe(true);
    v.listener.options.onEndedWithoutWords?.();

    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(spokenSince(v, second)).toEqual([]);
  });

  it("every discard with unspoken text sends unspoken with the paused reply's id, including at the next reply's start", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    bargeIn(v);

    await speaking(v, "r2");
    expect(unspoken(v)).toEqual(["r1"]);

    // The new reply is named by its own id when it is discarded in turn.
    bargeIn(v);
    v.listener.options.onUtterance(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(unspoken(v)).toEqual(["r1", "r2"]);
  });

  it("a finished segment followed by a correction segment sends no unspoken", async () => {
    const v = await standaloneVoice();
    brain(v, { type: "status", state: "thinking", spoken: true, initiated: false, reply: "r1" });
    brain(v, { type: "text", delta: `${S1} ${S2}` });
    // Its last sentence waits for what follows it until the segment ends.
    brain(v, { type: "reply-end" });
    await vi.waitFor(() => expect(spokenSince(v, 0)).toEqual([S1, S2]), WAIT);
    // It finished playing before the correction began.
    v.controller.setSpeakerPlaying(true);
    v.controller.setSpeakerPlaying(false);

    brain(v, {
      type: "status",
      state: "thinking",
      spoken: true,
      initiated: true,
      correction: true,
      reply: "r2",
    });

    expect(unspoken(v)).toEqual([]);
  });

  it("a segment's last sentence is spoken at reply-end, and idle after it says nothing twice", async () => {
    const v = await standaloneVoice();
    brain(v, { type: "status", state: "thinking", spoken: true, initiated: false, reply: "r1" });
    brain(v, { type: "text", delta: `${S1} ${S2}` });
    brain(v, { type: "reply-end" });
    await vi.waitFor(() => expect(spokenSince(v, 0)).toEqual([S1, S2]), WAIT);

    brain(v, { type: "status", state: "idle" });

    await flush();
    expect(spokenSince(v, 0)).toEqual([S1, S2]);
    expect(v.events.filter((event) => event.type === "error")).toEqual([]);
  });

  it("a reply read in full is not reported when a spoken fast answer after it is cut short", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    brain(v, { type: "reply-end" });
    brain(v, { type: "status", state: "idle" });
    await vi.waitFor(() => expect(spokenSince(v, 0)).toEqual([S1, S2, S3]), WAIT);
    // All of it played out.
    v.controller.setSpeakerPlaying(true);
    v.controller.setSpeakerPlaying(false);

    // A fast command answered here, aloud.
    const asked = v.events.length;
    v.listener.options.onUtterance("where were we");
    await vi.waitFor(() => expect(v.fastResults).toHaveLength(1), WAIT);
    await vi.waitFor(() => expect(spokenSince(v, asked)).toHaveLength(1), WAIT);
    // He talks over that answer, then says something else.
    bargeIn(v);
    expect(paused(v)).toBe(true);
    v.listener.options.onUtterance(FOR_THE_BRAIN);

    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual([]);
  });

  it("a new reply starts with its no-word release unused", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    bargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    bargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    expect(unspoken(v)).toEqual(["r1"]);

    await speaking(v, "r2");
    const mark = bargeIn(v);
    v.listener.options.onEndedWithoutWords?.();

    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual(["r1"]);
  });
});

describe("words not meant for her, or her name alone, leave the pause to her", () => {
  it("her name alone keeps the pause and what he heard", async () => {
    const v = await standaloneVoice({ needsName: true });
    await speaking(v, "r1", { initiated: true });
    const mark = bargeIn(v);
    const heard = v.controller.lastBargeIn();
    expect(heard).not.toBeNull();

    v.listener.options.onUtterance("Astra");

    expect(v.events.slice(mark)).toContainEqual({ type: "heard", text: "Astra", noReply: true });
    expect(paused(v)).toBe(true);
    expect(v.controller.lastBargeIn()).toBe(heard);
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);
    expect(unspoken(v)).toEqual([]);
    expect(v.sentToBrain).toEqual([]);
  });

  it("words hushed by a call resume speech and use up the snapshot", async () => {
    const v = await standaloneVoice({ needsName: true });
    // A conversation is going on, so he can cut into her reply without her name.
    v.listener.options.onUtterance(`Astra, ${FOR_THE_BRAIN}`);
    await vi.waitFor(() => expect(v.sentToBrain).toEqual([FOR_THE_BRAIN]), WAIT);
    await speaking(v, "r1");
    const mark = bargeIn(v);
    expect(paused(v)).toBe(true);
    // Her audio stopped; then a call starts.
    v.controller.setSpeakerPlaying(false);
    v.controller.setCallHushing({ active: true, source: "app", detectedAtMs: Date.now() });
    expect(paused(v)).toBe(true);

    v.listener.options.onUtterance("sorry, I have to take this");

    expect(paused(v)).toBe(false);
    expect(v.controller.lastBargeIn()).toBeNull();
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
    expect(v.sentToBrain).toEqual([FOR_THE_BRAIN]);
  });

  it("words the wake-room gate turns away resume speech and use up the snapshot", async () => {
    const v = await standaloneVoice({ needsName: true });
    await speaking(v, "r1", { initiated: true });
    const mark = bargeIn(v);
    expect(paused(v)).toBe(true);

    // Loud and clear, but without her name: the gate refuses it.
    v.listener.options.onUtterance("no, I'm on the phone", 40, null, {
      signalRms: 0.2,
      noiseFloorRms: 0.002,
    });

    expect(paused(v)).toBe(false);
    expect(v.controller.lastBargeIn()).toBeNull();
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
    expect(v.sentToBrain).toEqual([]);
  });
});

describe("his words end the pause", () => {
  it("stop reading with nothing held discards the rest, sends nothing and she says nothing", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);

    v.listener.options.onUtterance("stop reading");

    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    expect(v.events.slice(mark)).toContainEqual({
      type: "heard",
      text: "stop reading",
      noReply: true,
    });
    await flush();
    expect(v.sentToBrain).toEqual([]);
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it('"Astra, stop reading" with the default character is taken here and never sent to the brain', async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);

    v.listener.options.onUtterance("Astra, stop reading");

    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(v.sentToBrain).toEqual([]);
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it("her name counts as the brain resolves it: whole or by its first word, and never an untrusted import's", async () => {
    const cases: [string, Partial<Config["character"]>][] = [
      ["Kira, stop reading", { displayName: "Kira Moon" }],
      ["Kira Moon, stop reading", { displayName: "Kira Moon" }],
      // The default character, with no name of her own, answers to her whole name too.
      ["Astra Navi, stop reading", {}],
      ["Astra Navi, stop reading", { displayName: "Astra Navi" }],
      ["Astra, stop reading", { displayName: "Astra Navi" }],
      // An untrusted import's name is not hers to answer to: the brain uses the default.
      ["Astra, stop reading", { displayName: "Kira Moon", untrusted: true }],
      ["Astra Navi, stop reading", { displayName: "Kira Moon", untrusted: true }],
    ];
    for (const [words, character] of cases) {
      const v = await standaloneVoice({}, character);
      await speaking(v, "r1");
      bargeIn(v);

      v.listener.options.onUtterance(words);

      expect(unspoken(v), words).toEqual(["r1"]);
      await flush();
      expect(v.sentToBrain, words).toEqual([]);
    }
    // And an untrusted import's own name is just words, for the brain.
    const v = await standaloneVoice({}, { displayName: "Kira Moon", untrusted: true });
    await speaking(v, "r1");
    bargeIn(v);
    v.listener.options.onUtterance("Kira, stop reading");
    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(v.sentToBrain[0]).toContain("Kira, stop reading");
  });

  it("stop talking with nothing playing or paused passes through as normal words", async () => {
    const v = await standaloneVoice();

    v.listener.options.onUtterance("stop talking");

    await vi.waitFor(() => expect(v.sentToBrain).toEqual(["stop talking"]), WAIT);
  });

  describe("stop talking opens his words, after her name or any other name she answers to", () => {
    /** Her voice is out; he says `words`. Returns whether it was answered here, never sent on. */
    async function silencedBy(
      words: string,
      voice: Partial<Config["voice"]> = {},
      character: Partial<Config["character"]> = {},
      options: { initiated?: boolean; talkOver?: boolean } = {},
    ): Promise<{ v: Voice; silenced: boolean }> {
      const v = await standaloneVoice(voice, character);
      await speaking(v, "r1", options);
      if (options.talkOver !== false) bargeIn(v);
      v.listener.options.onUtterance(words);
      await flush();
      await flush();
      return { v, silenced: v.sentToBrain.length === 0 };
    }

    it('"Astra Navi, stop talking" silences her and never reaches the brain', async () => {
      const { v, silenced } = await silencedBy("Astra Navi, stop talking");
      expect(silenced).toBe(true);
      expect(unspoken(v)).toEqual(["r1"]);
    });

    it('"Navi, stop talking" silences her when Navi is one of her other names', async () => {
      const { v, silenced } = await silencedBy("Navi, stop talking", { otherNames: ["Navi"] });
      expect(v.sentToBrain).toEqual([]);
      expect(silenced).toBe(true);
      expect(unspoken(v)).toEqual(["r1"]);
    });

    it("a nameless stop talking over a line she started herself is not for her", async () => {
      const { v } = await silencedBy("stop talking", { needsName: true }, {}, { initiated: true });
      // Nothing opened a conversation, so the words are not for her: not taken as silence (her
      // line is not discarded, it picks up again) and not sent to the brain.
      expect(v.sentToBrain).toEqual([]);
      expect(unspoken(v)).toEqual([]);
      expect(paused(v)).toBe(false);
    });

    it('"Navi, stop everything" still cancels with Navi as another name, without the brain', async () => {
      const { v, silenced } = await silencedBy("Navi, stop everything", { otherNames: ["Navi"] });
      expect(v.sentToBrain).toEqual([]);
      expect(silenced).toBe(true);
    });

    it("an untrusted import's own name does not command silence", async () => {
      const { v } = await silencedBy(
        "Kira, stop talking",
        {},
        { displayName: "Kira Moon", untrusted: true },
      );
      await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
      expect(v.sentToBrain[0]).toContain("Kira, stop talking");
    });

    it('"Navi, stop talking" with Navi not among her other names', async () => {
      const { v } = await silencedBy("Navi, stop talking");
      // Recorded as today's behaviour: Navi alone is not a name form she answers to.
      await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
      expect(v.sentToBrain[0]).toContain("Navi, stop talking");
    });
  });

  it("words discard the rest", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);

    v.listener.options.onUtterance(FOR_THE_BRAIN);

    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(v.sentToBrain[0]).toMatch(PREFIX);
    expect(v.sentToBrain[0]).toContain(FOR_THE_BRAIN);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it("words not for her resume speech and use up the snapshot", async () => {
    const v = await standaloneVoice({ needsName: true });
    expect(v.controller.nameRequired()).toBe(true);
    await speaking(v, "r1", { initiated: true });
    const mark = bargeIn(v);
    expect(paused(v)).toBe(true);
    expect(v.controller.lastBargeIn()).not.toBeNull();

    v.listener.options.onUtterance("no, I'm on the phone");

    expect(paused(v)).toBe(false);
    expect(v.controller.lastBargeIn()).toBeNull();
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
    expect(v.sentToBrain).toEqual([]);
  });

  it("answered here discards, with no resume", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);

    // A fast command answered on this machine, without the brain.
    v.listener.options.onUtterance("where were we");

    await vi.waitFor(() => expect(v.fastResults).toHaveLength(1), WAIT);
    expect(v.fastResults[0]?.matched).toBe(true);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(v.sentToBrain).toEqual([]);
    const after = spokenSince(v, mark);
    expect(after).not.toContain(S2);
    expect(after).not.toContain(S3);
  });

  it("voice while resumed stops her again", async () => {
    const v = await standaloneVoice();
    await speaking(v, "r1");
    const speaker = v.controller.speaker();
    if (!speaker) throw new Error("expected a speaker");
    const pauses = vi.spyOn(speaker, "pauseForBargeIn");
    const first = bargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    await vi.waitFor(() => expect(spokenSince(v, first)).toContain(S2), WAIT);

    // Her audio was never reported stopped and started again: only picking up again lets him
    // cut in a second time.
    const second = v.events.length;
    v.listener.options.onSpeechStart();

    expect(pauses).toHaveBeenCalledTimes(2);
    expect(paused(v)).toBe(true);
    expect(stopsSince(v, second)).toBe(1);
  });

  it("mute, a listener error or the microphone turning off discard paused speech", async () => {
    const v = await standaloneVoice();
    const ways: [string, () => void, () => Promise<void>][] = [
      [
        "a listener error",
        () => v.listener.options.onError("the microphone went away"),
        async () => undefined,
      ],
      [
        "her voice muted",
        () => v.controller.setMuted({ voice: true }),
        async () => v.controller.setMuted({ voice: false }),
      ],
      [
        "the microphone muted",
        () => v.controller.setMuted({ mic: true }),
        async () => {
          v.controller.setMuted({ mic: false });
          await vi.waitFor(() => expect(v.controller.listening()).toBe(true), WAIT);
        },
      ],
      ["listening turned off", () => v.controller.setListening(false), async () => undefined],
    ];
    const expected: string[] = [];
    for (const [index, [way, act, undo]] of ways.entries()) {
      const id = `r${index + 1}`;
      await speaking(v, id);
      const mark = bargeIn(v);
      expect(paused(v), way).toBe(true);

      act();

      expected.push(id);
      expect(paused(v), way).toBe(false);
      expect(unspoken(v), way).toEqual(expected);
      await flush();
      expect(spokenSince(v, mark), way).toEqual([]);
      await undo();
    }
  });

  it("the prefix voiceControl builds, run through ownerWordsOf, is exactly his words", async () => {
    const v = await standaloneVoice();
    // Nothing of hers is on the timeline, so what the barge-in heard is what is kept.
    bargeIn(v, {
      fullText: 'She read out "the list"] and then\nmore of it',
      heardText: 'She read out "the list"] and then\nmore',
      spokenWordOffset: 9,
      elapsedMs: 900,
      ratio: 0.8,
    });
    expect(paused(v)).toBe(true);

    v.listener.options.onUtterance("use the other one");

    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    const [sent = ""] = v.sentToBrain;
    expect(sent).toMatch(PREFIX);
    expect(sent.split("\n")).toHaveLength(2);
    expect(ownerWordsOf(sent)).toBe("use the other one");
  });

  it("negated-cancel phrases over paused speech resume speech without discarding or sending to the brain", async () => {
    for (const phrase of [
      "don't stop everything",
      "do not stop everything",
      "don't cancel",
      "wait, don't abort",
      "never mind, don't stop everything",
    ]) {
      const v = await standaloneVoice();
      await speaking(v, "r1");
      const mark = bargeIn(v);
      expect(paused(v), phrase).toBe(true);

      v.listener.options.onUtterance(phrase);

      expect(paused(v), phrase).toBe(false);
      await vi.waitFor(() => expect(spokenSince(v, mark), phrase).toContain(S2), WAIT);
      expect(unspoken(v), phrase).toEqual([]);
      expect(v.sentToBrain, phrase).toEqual([]);
    }
  });

  it("compound negated-cancel + silence over paused speech silences voice without sending to the brain", async () => {
    for (const phrase of [
      "don't stop everything, just be quiet",
      "don't stop everything, just quiet down",
      "don't stop everything, just stop talking",
      "never mind, don't stop, just be quiet",
      "never mind, don't stop everything, just be quiet",
      "never mind, don't stop everything, just quiet down",
      "nevermind, don't stop everything, just stop talking",
      "Astra, never mind, don't stop everything, just be quiet",
      "stop reading, keep working",
    ]) {
      const v = await standaloneVoice();
      await speaking(v, "r1");
      const mark = bargeIn(v);
      expect(paused(v), phrase).toBe(true);

      v.listener.options.onUtterance(phrase);

      await vi.waitFor(
        () => expect(v.controller.lastControlReceipt()?.command, phrase).toBe("silence_voice"),
        WAIT,
      );
      expect(paused(v), phrase).toBe(false);
      expect(unspoken(v), phrase).toEqual(["r1"]);
      await flush();
      expect(v.sentToBrain, phrase).toEqual([]);
      expect(spokenSince(v, mark), phrase).toEqual([]);
    }

    // Untrusted import's own name still never commands silence (with or without retraction opener).
    for (const untrustedPhrase of [
      "Kira, don't stop everything, just be quiet",
      "Kira, never mind, don't stop everything, just be quiet",
    ]) {
      const untrusted = await standaloneVoice({}, { displayName: "Kira Moon", untrusted: true });
      await speaking(untrusted, "r1");
      bargeIn(untrusted);
      untrusted.listener.options.onUtterance(untrustedPhrase);
      await vi.waitFor(() => expect(untrusted.sentToBrain).toHaveLength(1), WAIT);
      expect(untrusted.sentToBrain[0], untrustedPhrase).toContain(untrustedPhrase);
    }
  });
});
