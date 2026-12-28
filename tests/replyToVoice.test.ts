/**
 * From a reply to what each kind of voice is asked to say, through the real channel of the phone
 * and of the desktop: nothing private, the beginning early, and the rest in one piece wherever
 * that is not heard later. The voices are stand-ins that note what they are asked.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { SpeechContext, VoiceBackend } from "../src/core/voice/backend.ts";
import { createPhoneDuplexVoiceSynthesizer } from "../src/core/voice/phoneDuplexBridge.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";
import { DesktopDuplexSpeechChannel } from "../src/main/voice/desktopDuplexBridge.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const RATE = 24_000;
const REMINDER =
  "Your reminder to call the dentist about the appointment is set for nine tomorrow morning.";
const DAY =
  "You have three things today, the dentist at nine, lunch with Sam at noon, and the school play at six.";

const servers: Server[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

interface Asked {
  text: string;
  context?: SpeechContext;
}

/** A voice that makes a whole clip at a time, as a system's own does. */
function clipVoice(options: { soundMs: number; tookMs?: number }): {
  asked: Asked[];
  backend: VoiceBackend;
} {
  const asked: Asked[] = [];
  const clip = {
    samples: new Float32Array((RATE * options.soundMs) / 1000).fill(0.2),
    sampleRate: RATE,
  };
  return {
    asked,
    backend: {
      label: "clip voice",
      supports: () => true,
      warm: () => Promise.resolve(),
      synthesize: () => Promise.resolve(clip),
      synthesizeStream: async function* (text, _language, _prosody, context) {
        asked.push({ text, ...(context ? { context } : {}) });
        if (options.tookMs) await wait(options.tookMs);
        yield { ...clip, chunkIndex: 0 };
      },
      rest: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    },
  };
}

async function onThePhone(
  coordinator: ThinkerTalkerDuplexCoordinator,
  text: string,
): Promise<number> {
  const synthesize = createPhoneDuplexVoiceSynthesizer({ getCoordinator: () => coordinator });
  const frames = await synthesize(text, {
    codec: "pcm16",
    sampleRate: RATE,
    frameMs: 20,
    preferZeroVramTts: false,
    signal: new AbortController().signal,
  });
  let bytes = 0;
  for await (const frame of frames ?? []) bytes += frame.length;
  return bytes;
}

/** The desktop's own voice control, given a reply twice as the model writes it. */
async function onTheDesktop(
  backend: VoiceBackend,
  written: Iterable<string>,
  duplex: boolean,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "astra-reply-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    voice: {
      ...config.value.voice,
      alwaysListening: false,
      speak: "when-spoken-to",
      duplexVoice: {
        enabled: duplex,
        bargeIn: true,
        speechEndpointUrl: "",
        hibikiMimiByoOptIn: false,
        noisyRoomAutoFallback: true,
        preferredTalkerMode: "auto",
      },
    },
  });
  const control = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({ send: () => undefined, interrupt: () => undefined }) as unknown as ReturnType<
        Parameters<typeof createVoiceController>[0]["brain"]
      >,
    sendToWindow: () => undefined,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    createBackendOverride: () => backend,
  });
  cleanups.push(() => control.dispose());
  await control.createVoice();
  control.onBrainEvent({
    type: "status",
    state: "thinking",
    spoken: true,
    initiated: false,
    reply: "r1",
  });
  // The second time nobody announces the reply: it goes another way to the same voice.
  for (let time = 0; time < 2; time += 1) {
    for (const delta of written) control.onBrainEvent({ type: "text", delta });
    control.onBrainEvent({ type: "reply-end" });
    await wait(150);
  }
}

/**
 * A real speech server that notes what it is asked, and gives its sound out whole or bit by bit:
 * because it is still being made, or because the way to here is slow and the clip was made before.
 */
async function speechServer(options: {
  soundMs: number;
  streams: boolean;
  msPerLetter?: number;
  voiceBackend?: VoiceBackend;
}) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const input = body.startsWith("{") ? (JSON.parse(body) as { input?: string }).input : "";
      if (!input) {
        response.writeHead(request.url === "/v1/audio/speech" ? 400 : 200).end("{}");
        return;
      }
      asked.push(input);
      const sound = Buffer.alloc((RATE * 2 * options.soundMs) / 1000, 20);
      const half = sound.subarray(0, sound.length / 2);
      response.writeHead(200, { "content-type": "audio/pcm" });
      const inHalves = (): void => {
        response.write(half);
        setTimeout(() => response.end(half), 90);
      };
      if (options.msPerLetter) setTimeout(inHalves, options.msPerLetter * input.length);
      else if (options.streams) inHalves();
      else setTimeout(() => response.end(sound), 60);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { voiceBackend } = options;
  const coordinator = new ThinkerTalkerDuplexCoordinator({
    enabled: true,
    ...(voiceBackend ? { voiceBackend } : {}),
  });
  await coordinator.probeSpeechEndpoint(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  expect(coordinator.getStatus().activeTalkerBackend).toBe("llama-server-audio-speech");
  return { asked, coordinator };
}

const LONG_AND_SHORT = `${REMINDER} Good night. ${REMINDER}`;
/** Has replies said until the server has shown that a long text is heard as soon as a short one. */
async function untilAskedForWholeSentences(server: {
  asked: string[];
  coordinator: ThinkerTalkerDuplexCoordinator;
}): Promise<void> {
  for (let time = 0; time < 40 && server.asked[0] !== REMINDER; time += 1) {
    server.asked.length = 0;
    await onThePhone(server.coordinator, LONG_AND_SHORT);
  }
}

const PRIVATE: [string, string[]][] = [
  [
    'Okay. {"tool":"shell","arguments":{"cmd":"rm x. Then y"}} Finished now.',
    ["Okay.", "Finished now."],
  ],
  [
    'Okay. {"name":"shell","arguments":{"why":"First this. Then that."}} Finished now.',
    ["Okay.", "Finished now."],
  ],
  ["Okay. [SYSTEM secret note. Do not say. This] Finished now.", ["Okay.", "Finished now."]],
  [
    "Okay. <function_call>open it. Then close it.</function_call> Finished now.",
    ["Okay.", "Finished now."],
  ],
  ["Okay. <think>This is hard. Let me see.</think> Finished now.", ["Okay.", "Finished now."]],
  ['Okay.\n```json\n{"a":"One. Two. Three."}\n```\nFinished now.', ["Okay.", "Finished now."]],
  ["Okay. Finished now. [SYSTEM and then it. Broke off", ["Okay.", "Finished now."]],
  // Such a mark by itself is a whole sentence of which nothing is left.
  ["Okay.\n[HOUSEHOLD:secret]\n[mood:warm]\nFinished now.", ["Okay.", "Finished now."]],
  ["Okay. [OWNER:told] [note: buy it. Then go]\nFinished now.", ["Okay.", "Finished now."]],
  ["Okay. Finished now. [HOUSEHOLD:secr", ["Okay.", "Finished now."]],
  ["Okay. Finished now.\n[your no", ["Okay.", "Finished now."]],
  [
    'Okay. [{"tool":"send","to":["Ann"]],"text":"The code is 4711. Then go"}] Finished now.',
    ["Okay.", "Finished now."],
  ],
  // The title of a link is no tag, and a bracket in quotes begins nothing.
  [
    "[Toolbox guide](https://example.com/a) is new. Finished now.",
    ["Toolbox guide is new.", "Finished now."],
  ],
  [
    "It is [Quiet](https://example.com/b) here. Finished now.",
    ["It is Quiet here.", "Finished now."],
  ],
  ['The sign "{" opens it. Finished now.', ['The sign "{" opens it.', "Finished now."]],
  // Written for him, though it looks like a tag; and a time.
  [
    "Okay.\n[Warning: not with alcohol]\nFinished now.",
    ["Okay.", "[Warning: not with alcohol]", "Finished now."],
  ],
  [
    "Okay. At [09:30] the dentist. Finished now.",
    ["Okay.", "At [09:30] the dentist.", "Finished now."],
  ],
  // The sign for code, only spoken of.
  ["Write ``` first. Finished now.", ["Write first.", "Finished now."]],
];

describe("what a voice is asked to say", () => {
  for (const [text, expected] of PRIVATE) {
    it(
      `nothing private, on the phone and on the desktop: ${JSON.stringify(text)}`,
      async () => {
        const phone = clipVoice({ soundMs: 500 });
        await onThePhone(new ThinkerTalkerDuplexCoordinator({ voiceBackend: phone.backend }), text);
        expect(phone.asked.map(({ text: piece }) => piece)).toEqual(expected);

        for (const duplex of [true, false]) {
          for (const written of [[text], [...text]]) {
            const desktop = clipVoice({ soundMs: 20 });
            await onTheDesktop(desktop.backend, written, duplex);
            expect(desktop.asked.map(({ text: piece }) => piece)).toEqual([
              ...expected,
              ...expected,
            ]);
          }
        }
      },
      testLimit(20_000),
    );

    it(`nothing private when it is only said: ${JSON.stringify(text)}`, async () => {
      const { asked, backend } = clipVoice({ soundMs: 20 });
      const speaker = new Speaker({
        backend,
        language: "en",
        onAudio: () => undefined,
        onError: (message) => {
          throw new Error(message);
        },
      });
      speaker.say(text);
      await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(expected.length));
      await wait(20);
      expect(asked.map(({ text: piece }) => piece)).toEqual(expected);
    });
  }

  it("nothing of a clause that is refused, nor the rest of a tool call after one that is", () => {
    const { backend } = clipVoice({ soundMs: 20 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    const channel = new DesktopDuplexSpeechChannel({ getCoordinator: () => coordinator });
    const delivered: string[] = [];
    const refused: string[] = [];
    const begin = (turnId: string): boolean =>
      channel.beginVerifiedIncrementalStream({
        turnId,
        verifyClause: (text) =>
          text.includes("First") ? { emitted: false } : { emitted: true, text },
        deliverVerifiedClause: (text) => delivered.push(text),
        onBlockedClause: (text) => refused.push(text),
      });

    expect(begin("a")).toBe(true);
    for (const char of 'First I look. {"name":"shell","arguments":{"why":"First. Second."}} Done.') {
      channel.pushVerifiedIncrementalDelta(char);
    }
    void channel.flushVerifiedIncrementalStream();
    expect(delivered.splice(0)).toEqual(["Done."]);
    expect(refused.splice(0)).toEqual(["First I look."]);

    begin("b");
    for (const char of "Sure. I will <tool_call>{}</tool_call> look. All done.") {
      channel.pushVerifiedIncrementalDelta(char);
    }
    void channel.flushVerifiedIncrementalStream();
    expect(delivered.splice(0)).toEqual(["Sure."]);
    expect(refused.join("|")).toContain("All done.");

    // A mark inside what is taken out counts as well, half of one does not.
    begin("b2");
    for (const char of "Well, [SYSTEM <tool_call>] all done. Yes.") {
      channel.pushVerifiedIncrementalDelta(char);
    }
    void channel.flushVerifiedIncrementalStream();
    expect(delivered.splice(0).join(" ")).not.toMatch(/done|Yes/);
    begin("b3");
    for (const char of "Fine [SYSTEM a <tool b] so far. Yes.") {
      channel.pushVerifiedIncrementalDelta(char);
    }
    void channel.flushVerifiedIncrementalStream();
    expect(delivered.splice(0)).toEqual(["Fine   so far.", "Yes."]);

    // One that broke off leaves nothing behind for the next.
    begin("c");
    channel.pushVerifiedIncrementalDelta("Well. <think>hm");
    begin("d");
    channel.pushVerifiedIncrementalDelta("Hello there. ");
    expect(delivered).toEqual(["Well.", "Hello there."]);
  });

  it("nothing after a tool call that waits for its approval, and what came before it", async () => {
    const { asked, backend } = clipVoice({ soundMs: 500 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    await onThePhone(coordinator, 'Sure.<tool_call>{"a":1}</tool_call> Done. All of it.');
    expect(asked.map(({ text }) => text)).toEqual(["Sure."]);
  });

  it("all of a sentence that leads to such a call, though it has no end", async () => {
    const { asked, backend } = clipVoice({ soundMs: 500 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    await onThePhone(coordinator, "Sure. Let me look <tool_call>{}</tool_call> It is open.");
    expect(asked.map(({ text }) => text)).toEqual(["Sure.", "Let me look"]);
  });

  it(
    "all of an answer with a word where its data has none, and of data with a sentence in it",
    async () => {
      const text =
        'Send {"city": "Rome" and then close it. That is all. It says {"a": "One. Two.", "b": 2}.';
      const phone = clipVoice({ soundMs: 500 });
      await onThePhone(new ThinkerTalkerDuplexCoordinator({ voiceBackend: phone.backend }), text);
      const desktop = clipVoice({ soundMs: 20 });
      await onTheDesktop(desktop.backend, [...text], true);
      for (const { asked } of [phone, desktop]) {
        const words = asked.map(({ text: piece }) => piece).join(" ");
        expect(words).toMatch(
          /^Send .*Rome.* and then close it\. That is all\. It says .*One\. Two\./,
        );
      }
    },
    testLimit(20_000),
  );

  it(
    "what a tag asks of its delivery reaches the voice on the desktop as well",
    async () => {
      for (const text of ["[mood:warm][tempo: 1.1] Well done.", "Well [energy:0.9] done."]) {
        const { asked, backend } = clipVoice({ soundMs: 20 });
        const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
        const channel = new DesktopDuplexSpeechChannel({ getCoordinator: () => coordinator });
        const cleared: unknown[] = [];
        const stream = coordinator.streamThinkerToTalker.bind(coordinator);
        vi.spyOn(coordinator, "streamThinkerToTalker").mockImplementation((input) =>
          stream({ ...input, onPolicyClearedChunk: ({ prosody }) => cleared.push(prosody) }),
        );
        const speaker = new Speaker({
          backend: channel.wrapBackend(backend),
          language: "en",
          onAudio: () => undefined,
          onError: (message) => {
            throw new Error(message);
          },
        });
        speaker.say(`${text} Next one.`);
        await vi.waitFor(() => expect(cleared).toHaveLength(2));
        expect(asked.map(({ text: piece }) => piece)).toEqual(["Well done.", "Next one."]);
        expect(cleared[0]).toMatchObject(
          text.startsWith("[") ? { mood: "warm", tempo: 1.1 } : { energy: 0.9 },
        );
        expect(cleared[1]).toMatchObject({ mood: "neutral" });
      }
    },
    testLimit(20_000),
  );

  it("no markup, on the phone as on the desktop", async () => {
    const { asked, backend } = clipVoice({ soundMs: 2_000 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    await onThePhone(
      coordinator,
      "Done.\n- **Milk** and `eggs`\n- See [the whole list](https://example.com/a.b?c)\nIt is 3.5 km.",
    );
    expect(asked.map(({ text }) => text).join(" ")).toBe(
      "Done. Milk and eggs See the whole list It is 3.5 km.",
    );
  });
});

describe("a voice that makes whole clips", () => {
  it("is given the beginning first, and the rest in one piece when there is time", async () => {
    const { asked, backend } = clipVoice({ soundMs: 1_500, tookMs: 5 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    await onThePhone(coordinator, `${DAY} ${REMINDER}`);
    expect(asked.map(({ text }) => text)).toEqual([
      "You have three things today,",
      "the dentist at nine, lunch with Sam at noon, and the school play at six.",
      REMINDER,
    ]);
    // Only the first of them goes on without a pause after it.
    expect(asked.map(({ context }) => context?.continues)).toEqual([true, false, false]);
  });

  it("is given it without a comma as well", async () => {
    const { asked, backend } = clipVoice({ soundMs: 1_500, tookMs: 5 });
    await onThePhone(new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend }), REMINDER);
    expect(asked.map(({ text }) => text)).toEqual([
      "Your reminder to call the",
      REMINDER.slice("Your reminder to call the ".length),
    ]);
  });

  it("is given pause by pause what it is too slow for", async () => {
    const { asked, backend } = clipVoice({ soundMs: 10, tookMs: 30 });
    await onThePhone(
      new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend }),
      `${DAY} ${REMINDER}`,
    );
    expect(asked.map(({ text }) => text)).toEqual([
      "You have three things today,",
      "the dentist at nine,",
      "lunch with Sam at noon,",
      "and the school play at six.",
      REMINDER,
    ]);
  });

  it("is given a sentence whole that is gathered before it is heard", async () => {
    const { asked, backend } = clipVoice({ soundMs: 10, tookMs: 30 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    const channel = new DesktopDuplexSpeechChannel({
      getCoordinator: () => coordinator,
      isDuplexEnabled: () => true,
    });
    await channel.wrapBackend(backend).synthesize(DAY, "en");
    expect(asked.map(({ text }) => text)).toEqual([DAY]);
  });

  it("is given what may be said, not what was written, where the speech server has no sound", async () => {
    const { asked, backend } = clipVoice({ soundMs: 10 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({});
    vi.spyOn(coordinator, "getStatus").mockReturnValue({
      ...coordinator.getStatus(),
      enabled: true,
      realTtsBackendAvailable: true,
    });
    const channel = new DesktopDuplexSpeechChannel({ getCoordinator: () => coordinator });
    const voice = channel.wrapBackend(backend);
    const say = async (text: string): Promise<void> => {
      const sound = voice.synthesizeStream?.(text, "en")[Symbol.asyncIterator]();
      while ((await sound?.next())?.done === false);
    };
    await say("Well done.");
    expect(asked.map(({ text }) => text)).toEqual(["Well done."]);
    await say("I look. <tool_call>{}</tool_call> Secret.");
    await say(" ");
    expect(asked).toHaveLength(1);
  });

  it("is given what there is of a reply that is still being written", async () => {
    const { asked, backend } = clipVoice({ soundMs: 1_500, tookMs: 1 });
    const coordinator = new ThinkerTalkerDuplexCoordinator({ voiceBackend: backend });
    let write: (more: string | null) => void = () => undefined;
    async function* written(): AsyncGenerator<string> {
      for (;;) {
        const more = await new Promise<string | null>((resolve) => (write = resolve));
        if (more === null) return;
        yield more;
      }
    }
    const spoken = coordinator.streamThinkerToTalker({ tokenStream: written() });
    const next = async (more: string | null): Promise<void> => {
      write(more);
      await wait(20);
    };
    await wait(20);
    await next("Your reminder to");
    expect(asked).toHaveLength(0);
    await next(" call the dentist");
    expect(asked.map(({ text }) => text)).toEqual(["Your reminder to call the"]);
    await next(" is set, and");
    expect(asked.map(({ text }) => text).slice(1)).toEqual(["dentist is set,"]);
    await next(" so is [the other");
    await next("] one. Bye");
    await next(null);
    expect((await spoken).spokenText).toBe(
      "Your reminder to call the dentist is set, and so is [the other] one. Bye",
    );
  });
});

describe("a speech server", () => {
  it(
    "that answers in whole clips is asked for the beginning first",
    async () => {
      const { asked, coordinator } = await speechServer({ soundMs: 2_000, streams: false });
      await onThePhone(coordinator, `${REMINDER} ${DAY}`);
      expect(asked).toEqual([
        "Your reminder to call the",
        REMINDER.slice("Your reminder to call the ".length),
        DAY,
      ]);
      asked.length = 0;
      await onThePhone(coordinator, REMINDER);
      expect(asked[0]).toBe("Your reminder to call the");
    },
    testLimit(20_000),
  );

  it(
    "that is slow is not asked for several sentences at once, nor for one to its end",
    async () => {
      const { asked, coordinator } = await speechServer({ soundMs: 20, streams: false });
      await onThePhone(coordinator, `${DAY} Then you are free.`);
      expect(asked).toEqual([
        "You have three things today,",
        "the dentist at nine,",
        "lunch with Sam at noon,",
        "and the school play at six.",
        "Then you are free.",
      ]);
    },
    testLimit(20_000),
  );

  it(
    "that answers in whole clips over a slow link is asked for the beginning first, every time",
    async () => {
      const server = await speechServer({ soundMs: 2_000, streams: false, msPerLetter: 4 });
      for (let time = 0; time < 5; time += 1) {
        server.asked.length = 0;
        await onThePhone(server.coordinator, LONG_AND_SHORT);
        expect(server.asked[0]).toBe("Your reminder to call the");
      }
    },
    testLimit(20_000),
  );

  it(
    "that streams its sound is asked for whole sentences once that has been seen",
    async () => {
      const server = await speechServer({ soundMs: 2_000, streams: true });
      const { asked, coordinator } = server;
      await onThePhone(coordinator, LONG_AND_SHORT);
      // Its first answers may only have come in bit by bit.
      expect(asked).toEqual([
        "Your reminder to call the",
        REMINDER.slice("Your reminder to call the ".length),
        "Good night.",
        REMINDER,
      ]);
      await untilAskedForWholeSentences(server);
      expect(asked).toEqual([REMINDER, "Good night.", REMINDER]);

      // Another server has shown nothing yet.
      const other = await speechServer({ soundMs: 2_000, streams: false });
      await coordinator.probeSpeechEndpoint(other.coordinator.getStatus().speechEndpointUrl);
      await onThePhone(coordinator, REMINDER);
      expect(other.asked[0]).toBe("Your reminder to call the");
    },
    testLimit(20_000),
  );

  it(
    "that fails gives way to her own voice, which is given the beginning first from then on",
    async () => {
      const own = clipVoice({ soundMs: 1_500, tookMs: 5 });
      const server = await speechServer({
        soundMs: 2_000,
        streams: true,
        voiceBackend: own.backend,
      });
      const { asked, coordinator } = server;
      await untilAskedForWholeSentences(server);
      expect(asked[0]).toBe(REMINDER);
      expect(own.asked).toHaveLength(0);
      for (const closing of servers) {
        closing.closeAllConnections();
        await new Promise((resolve) => closing.close(resolve));
      }
      servers.length = 0;
      await onThePhone(coordinator, `${REMINDER} ${REMINDER}`);
      // All of it, once and in order. Whether the first sentence is cut hangs on how evenly the
      // server's last answers came, which a busy computer decides.
      expect(own.asked.map(({ text }) => text).join(" ")).toBe(`${REMINDER} ${REMINDER}`);
      await onThePhone(coordinator, REMINDER);
      expect(own.asked.at(-2)?.text).toBe("Your reminder to call the");
    },
    testLimit(20_000),
  );
});
