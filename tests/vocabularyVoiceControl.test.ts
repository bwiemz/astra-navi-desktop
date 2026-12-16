import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";
import { FastVoiceTimerManager } from "../src/core/fastVoiceCommands.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { ReadBackMemory } from "../src/core/voice/readBack.ts";
import { SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

/**
 * The words he taught correct what the recognizer wrote, for the brain and the log only (D1):
 * every gate still reads the raw words, her own read-out is never corrected, and the echo checks
 * ask about both forms.
 */

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const T0 = 1_800_000_000_000;
const RAW = "what's open on en es el";
const FIXED = "what's open on NSL";

interface Sent {
  text: string;
  options: { heardRaw?: string; overReadOut?: boolean };
}

interface ListenerInternal {
  warm: () => Promise<void>;
  options: {
    onSpeechStart?: () => void;
    onUtterance: (
      text: string,
      sttMs?: number,
      speaker?: null,
      audioStats?: undefined,
      meta?: { speechStartAt?: number; speechEndAt?: number },
    ) => void;
  };
}

/** A pointer binder that never asks the real desktop; matches main's `pointerOnNothing`. */
function pointerOnNothing(): SpatialContextBinder {
  return new SpatialContextBinder({
    getCursorPosition: async () => ({ x: 0, y: 0 }),
    getWindowAt: async () => null,
    getElementAtPoint: async () => null,
  });
}

function entry(
  fields: Partial<VocabularyEntry> & { term: string; heardAs: string[] },
): VocabularyEntry {
  return { id: fields.term, addedBy: "settings", addedAt: "2026-12-15T00:00:00.000Z", ...fields };
}

const nsl = entry({ term: "NSL", heardAs: ["en es el"], sayAs: "N S L" });

interface Rig {
  /** Her desktop is attached to a daemon: words go out through `onSpokenSend`, not a brain. */
  attached?: boolean;
  /** Pointer context for words that point at something ("this"). */
  pointer?: string;
  /** "Needs her name" is on: words that do not open with her name are not for her. */
  needsName?: boolean;
  /** Her daemon's timers and fast memory, as index.ts wires them in-process. */
  timers?: boolean;
  /** What her latest reply left for "read me the exact command". */
  readBack?: ReadBackMemory;
}

async function voiceWith(vocabulary: VocabularyEntry[], rig: Rig = {}) {
  const dir = await mkdtemp(join(tmpdir(), "astra-vocabulary-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    voice: {
      ...config.value.voice,
      needsName: rig.needsName === true,
      alwaysListening: false,
      speak: "always",
    },
  });
  const timers =
    rig.timers === true
      ? new FastVoiceTimerManager({ file: join(dir, "voice-timers.json") })
      : null;
  // Runs before the folder goes (cleanups run last-in first-out).
  if (timers !== null) {
    cleanups.push(async () => {
      timers.stop();
      await timers.flush();
    });
  }
  const followUps = timers === null ? null : new FastFollowUps();
  await config.setVocabulary(vocabulary);
  const clock = { now: T0 };
  const selfEcho = new SelfEcho({ now: () => clock.now });
  const sends: Sent[] = [];
  const events: VoiceEvent[] = [];
  const opened: string[] = [];
  const brain = {
    send: (text: string, options: Sent["options"] = {}) => {
      sends.push({ text, options });
    },
    isDryRunMode: () => false,
    interrupt: () => undefined,
    standingPolicy: () => ({ workspace: dir, handsOff: false }),
  } as unknown as Brain;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    ...(rig.attached === true
      ? {
          brain: () => null,
          isAttachedToDaemon: () => true,
          fastVoiceTimers: () => null,
          fastFollowUps: () => null,
          onSpokenSend: (text: string, options: Sent["options"]) => {
            sends.push({ text, options });
          },
        }
      : {
          brain: () => brain,
          ...(timers === null
            ? {}
            : { fastVoiceTimers: () => timers, fastFollowUps: () => followUps }),
        }),
    ...(rig.readBack === undefined ? {} : { readBack: rig.readBack }),
    spatialBinder:
      rig.pointer === undefined
        ? pointerOnNothing()
        : ({
            // handleUtterance judges freshness against the real clock, not the test's T0.
            capture: async () => ({ capturedAtMs: Date.now(), stale: false }),
            formatForPrompt: () => rig.pointer,
          } as unknown as SpatialContextBinder),
    sendToWindow: (_channel, event) => events.push(event as VoiceEvent),
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    now: () => new Date(clock.now),
    selfEcho,
    fastVoice: {
      listApps: async () => [
        { id: "firefox", name: "Firefox", description: "Web browser", keywords: ["firefox"] },
      ],
      openApp: async (id) => {
        opened.push(id);
        return { id, name: "Firefox", description: "Web browser", keywords: [] };
      },
      checkAppPermission: () => ({ decision: "allow" }),
    },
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
  const listener = controller.listener() as unknown as ListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return {
    controller,
    selfEcho,
    sends,
    events,
    opened,
    clock,
    timers,
    /** Her fast memory: which timer a bare "make that fifteen" would change. */
    followUps,
    /** The listener hears his speech begin, as it does before each utterance. */
    speechStarts: () => listener.options.onSpeechStart?.(),
    /** His words, begun at `startAt` and ended `lastsMs` later (offsets from T0). */
    say: (text: string, startAt = 0, lastsMs = 600) => {
      clock.now = T0 + startAt + lastsMs;
      listener.options.onUtterance(text, 120, null, undefined, {
        speechStartAt: T0 + startAt,
        speechEndAt: T0 + startAt + lastsMs,
      });
    },
  };
}

type Voice = Awaited<ReturnType<typeof voiceWith>>;

type AudioEvent = Extract<VoiceEvent, { type: "audio" }>;

/**
 * She really speaks `line` (one sentence); the window plays it from T0 for 3 s, as the renderer
 * reports. Found by its text, so a reply she spoke before it is not taken for it.
 */
async function sheSays(v: Voice, line: string): Promise<AudioEvent & { chunkId: number }> {
  v.clock.now = T0;
  v.controller.speaker()?.say(line);
  const chunk = await vi.waitFor(() => {
    const audio = v.events.find(
      (e): e is AudioEvent & { chunkId: number } =>
        e.type === "audio" && e.chunkId !== undefined && e.text === line,
    );
    expect(audio).toBeDefined();
    return audio as AudioEvent & { chunkId: number };
  });
  v.controller.setSpeakerPlaying(true);
  v.controller.ackPlaybackStart({
    chunkId: chunk.chunkId,
    ...(chunk.text === undefined ? {} : { text: chunk.text }),
    startedAtMs: T0,
    durationMs: 3_000,
  });
  return chunk;
}

const heardEvents = (v: Voice): Extract<VoiceEvent, { type: "heard" }>[] =>
  v.events.filter((e): e is Extract<VoiceEvent, { type: "heard" }> => e.type === "heard");
const stops = (v: Voice): number => v.events.filter((e) => e.type === "stop").length;
/** Lets every utterance still being routed finish, so a late send would be seen. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

/** Her chunk plays from T0 for 3 s; `outsideText` marks it as read-out of outside text. */
function herChunkPlays(v: Voice, text: string, outsideText: boolean, alsoSaid?: string): void {
  v.selfEcho.noteSent(1, text, 3_000, {
    outsideText,
    ...(alsoSaid === undefined ? {} : { alsoSaid }),
  });
  v.selfEcho.ack({ chunkId: 1, startedAtMs: T0, durationMs: 3_000 });
}

describe("the brain gets the words he taught", () => {
  it("corrects his words and tells the brain and the window what the recognizer wrote", async () => {
    const v = await voiceWith([nsl]);
    v.say(RAW);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe(FIXED);
    expect(v.sends[0]?.options.heardRaw).toBe(RAW);
    expect(heardEvents(v)).toContainEqual({ type: "heard", text: FIXED, raw: RAW });
  });

  it("sends no heardRaw and no raw when no entry hits", async () => {
    const v = await voiceWith([nsl]);
    v.say("what is the weather today");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("what is the weather today");
    expect(v.sends[0]?.options).not.toHaveProperty("heardRaw");
    expect(heardEvents(v)).toEqual([{ type: "heard", text: "what is the weather today" }]);
  });

  it("never turns an address entry that got past the guard into his words", async () => {
    const v = await voiceWith([
      entry({ term: "https://intranet.example/x", heardAs: ["the intranet page"] }),
    ]);
    v.say("open the intranet page");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("open the intranet page");
    expect(v.sends[0]?.options).not.toHaveProperty("heardRaw");
  });
});

describe("every gate reads the raw words", () => {
  it('still stops her on "stop" when an entry hears it as something else', async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["stop"] })]);
    v.say("stop");
    await vi.waitFor(() =>
      expect(heardEvents(v)).toContainEqual({ type: "heard", text: "stop", noReply: true }),
    );
    expect(stops(v)).toBeGreaterThanOrEqual(1);
    expect(v.sends).toHaveLength(0);
  });

  it('does not stop her when an entry corrects other words to "stop"', async () => {
    const v = await voiceWith([entry({ term: "stop", heardAs: ["en es el"] })]);
    v.say("en es el");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "stop", options: { heardRaw: "en es el" } });
    expect(heardEvents(v).some((e) => e.noReply === true)).toBe(false);
  });

  it('still hears "stop reading" when an entry would change it', async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["stop reading"] })]);
    v.controller.setSpeakerPlaying(true);
    v.say("stop reading");
    await vi.waitFor(() =>
      expect(heardEvents(v)).toContainEqual({ type: "heard", text: "stop reading", noReply: true }),
    );
    expect(v.sends).toHaveLength(0);
  });

  it('does not take corrected words for "stop reading"', async () => {
    const v = await voiceWith([entry({ term: "stop reading", heardAs: ["en es el"] })]);
    v.controller.setSpeakerPlaying(true);
    v.say("en es el");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("stop reading");
  });

  it("answers a fast command raw and leaves its heard line without a raw", async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["open firefox"] })]);
    v.say("open firefox");
    await vi.waitFor(() => expect(v.opened).toEqual(["firefox"]));
    expect(v.sends).toHaveLength(0);
    const line = heardEvents(v).find((e) => e.text === "open firefox");
    expect(line).toBeDefined();
    expect(line).not.toHaveProperty("raw");
  });

  it("does not run a fast command on corrected words", async () => {
    const v = await voiceWith([entry({ term: "open firefox", heardAs: ["en es el"] })]);
    v.say("en es el");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("open firefox");
    expect(v.opened).toEqual([]);
  });

  it('still silences her on "stop talking" when an entry hears it as something else', async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["stop talking"] })]);
    v.controller.setSpeakerPlaying(true);
    // While her voice is out, "stop talking" is a silence phrase on two planes: the "stop
    // reading" gate takes it first, and the control plane would.
    v.say("stop talking");
    await vi.waitFor(() =>
      expect(heardEvents(v)).toContainEqual({ type: "heard", text: "stop talking", noReply: true }),
    );
    expect(stops(v)).toBeGreaterThanOrEqual(1);
    expect(v.sends).toHaveLength(0);
  });

  it('still silences her on the control plane ("stop speaking") when an entry hears it', async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["stop speaking"] })]);
    v.controller.setSpeakerPlaying(true);
    v.say("stop speaking");
    await vi.waitFor(() =>
      expect(heardEvents(v)).toContainEqual({
        type: "heard",
        text: "stop speaking",
        noReply: true,
      }),
    );
    expect(v.controller.lastControlReceipt()).toMatchObject({ command: "silence_voice" });
    expect(stops(v)).toBeGreaterThanOrEqual(1);
    expect(v.sends).toHaveLength(0);
  });

  it('does not silence her when an entry corrects other words to "stop talking"', async () => {
    const v = await voiceWith([entry({ term: "stop talking", heardAs: ["en es el"] })]);
    v.controller.setSpeakerPlaying(true);
    v.say("en es el");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "stop talking", options: { heardRaw: "en es el" } });
    expect(heardEvents(v).some((e) => e.noReply === true)).toBe(false);
    // His new words cut her as any do; no silence command acted.
    expect(v.controller.lastControlReceipt()).toBeNull();
  });

  it("with her name needed, an entry that writes her name makes no words for her", async () => {
    const v = await voiceWith([entry({ term: "Astra", heardAs: ["astro"] })], {
      needsName: true,
    });
    v.say("astro what time is it");
    v.say("Astra, tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    await settled();
    expect(v.sends).toHaveLength(1);
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
    expect(heardEvents(v).some((e) => e.text.includes("what time"))).toBe(false);
  });

  it("with her name needed, an entry that hears her name as another word still lets her hear it", async () => {
    const v = await voiceWith([entry({ term: "hello", heardAs: ["astra"] })], {
      needsName: true,
    });
    v.say("astra what time is it");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("what time is it");
    expect(v.sends[0]?.options).not.toHaveProperty("heardRaw");
  });
});

describe("her own voice is never corrected, and echo checks ask about both forms", () => {
  it("sends words begun over a read-out uncorrected, with no heardRaw", async () => {
    const v = await voiceWith([nsl]);
    herChunkPlays(v, "NSL is green", true);
    v.say("en es el", 1_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "en es el", options: { overReadOut: true } });
    expect(v.sends[0]?.options).not.toHaveProperty("heardRaw");
    expect(heardEvents(v)).toContainEqual({ type: "heard", text: "en es el" });
  });

  it("drops the recognizer's spelling of her own line once corrected it matches", async () => {
    const v = await voiceWith([nsl]);
    herChunkPlays(v, "NSL is green", false);
    v.say("en es el is green", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("drops her spoken line heard back as the voice said it, and shows only the term", async () => {
    const v = await voiceWith([nsl]);
    const sayChunk = await sheSays(v, "NSL is green.");
    expect(sayChunk.text).toBe("NSL is green.");
    // Nothing the window is told, or that is reported, ever holds the respelling.
    expect(JSON.stringify(v.events)).not.toContain("N S L");
    const report = v.controller.speaker()?.pauseForBargeIn(T0 + 300);
    expect(report?.fullText).toBe("NSL is green.");
    v.say("N S L is green", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("the word-timed check knows the voice text of her chunk", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    cleanups.push(() => log.mockRestore());
    const v = await voiceWith([nsl]);
    await sheSays(v, "NSL is green.");
    v.say("N S L is green", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(log.mock.calls.some(([line]) => String(line).startsWith("[voice] self-echo"))).toBe(
      true,
    );
  });

  it("the lexical check knows the voice text of her sentence", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    cleanups.push(() => log.mockRestore());
    const v = await voiceWith([nsl]);
    await sheSays(v, "NSL is green.");
    // Out of order, so only the lexical check (a bag of words) can take it for her line.
    v.say("green is N S L", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("sends out-of-order words when no entry respelled her line (control)", async () => {
    const v = await voiceWith([]);
    await sheSays(v, "NSL is green.");
    v.say("green is N S L", 500, 2_500);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("green is N S L");
  });

  it("the lexical check drops her line heard back in the heard-as form, as corrected", async () => {
    const v = await voiceWith([nsl]);
    await sheSays(v, "NSL is green.");
    // Out of order, so the word-timed check passes it by; raw, the bag holds 2 of its 5 words.
    // Only its corrected copy ("green is NSL") is her line to the lexical check.
    v.say("green is en es el", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
    await settled();
    expect(v.sends).toHaveLength(1);
  });

  it("sends the heard-as words out of order when no entry corrects them (control)", async () => {
    const v = await voiceWith([]);
    await sheSays(v, "NSL is green.");
    v.say("green is en es el", 500, 2_500);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("green is en es el");
  });

  it("drops her spoken line heard back as spelled, too", async () => {
    const v = await voiceWith([nsl]);
    await sheSays(v, "NSL is green.");
    v.say("NSL is green", 500, 2_500);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("sends the voice-text words when no entry respelled her line (control)", async () => {
    const v = await voiceWith([]);
    await sheSays(v, "NSL is green.");
    v.say("N S L is green", 500, 2_500);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("N S L is green");
  });

  it("sends the same words when the entry is not there (control)", async () => {
    const v = await voiceWith([]);
    herChunkPlays(v, "NSL is green", false);
    v.say("en es el is green", 500, 2_500);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("en es el is green");
  });

  it("corrects words inside the echo window that are not hers", async () => {
    const v = await voiceWith([nsl]);
    herChunkPlays(v, "the build is green", false);
    v.say(RAW, 1_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: FIXED, options: { heardRaw: RAW } });
  });
});

/**
 * A command he says over her line, 1 s in, where an entry makes his words, as corrected, her
 * line's words. Anti-goal 1: no entry may mask a command, so each acts as it does with no entry.
 * Each case runs with the entry and with none (the control).
 */
interface MaskCase {
  name: string;
  taught: VocabularyEntry;
  herLine: string;
  words: string;
  rig?: () => Rig;
  /** What must happen first for the words to be a command (a timer for "make that fifteen"). */
  before?: (v: Voice) => Promise<void>;
  /** The command acted, as it does with no entry. */
  acted: (v: Voice) => void;
}

const MINUTE = 60_000;

/** "read me the exact command" reads this reply's code block. */
function readBackHoldingACommand(): ReadBackMemory {
  const readBack = new ReadBackMemory({ now: () => T0 });
  readBack.beginReply("reply-1");
  readBack.noteText("Run this:\n```\nnpm test\n```\n");
  readBack.endReply();
  return readBack;
}

const answeredHere = (v: Voice, words: string): void => {
  expect(heardEvents(v)).toContainEqual({ type: "heard", text: words, noReply: true });
  expect(v.sends).toEqual([]);
};

const MASK_CASES: MaskCase[] = [
  {
    // The final review's probe: raw overlap 2/3 is his, corrected 3/3 was taken for hers.
    name: '"stop talking now" silences her',
    taught: entry({ term: "Nao", heardAs: ["now"] }),
    herLine: "Nao asked me to stop talking about it.",
    words: "stop talking now",
    acted: (v) => {
      answeredHere(v, "stop talking now");
      expect(stops(v)).toBeGreaterThanOrEqual(1);
    },
  },
  {
    name: '"go to sleep" stops her listening',
    taught: entry({ term: "Slepe", heardAs: ["sleep"] }),
    herLine: "Let's go to Slepe tomorrow.",
    words: "go to sleep",
    acted: (v) => {
      answeredHere(v, "go to sleep");
      expect(v.controller.listening()).toBe(false);
    },
  },
  {
    name: '"read me the exact command" reads the command',
    taught: entry({ term: "Komand", heardAs: ["command"] }),
    herLine: "Read the exact Komand.",
    words: "read me the exact command",
    rig: () => ({ readBack: readBackHoldingACommand() }),
    acted: (v) => answeredHere(v, "read me the exact command"),
  },
  {
    name: '"make that fifteen" changes the timer it follows',
    taught: entry({ term: "Fiftene", heardAs: ["fifteen"] }),
    herLine: "Make that Fiftene.",
    words: "make that fifteen",
    rig: () => ({ timers: true }),
    before: async (v) => {
      v.say("set a 10 minute timer for pasta", -10_000);
      // The memory learns the timer after it is set (its outcome comes back first): until then
      // "make that fifteen" is no command, and a slow machine can say it in between.
      await vi.waitFor(() =>
        expect(v.followUps?.read("make that fifteen", v.timers ?? null)).not.toBeNull(),
      );
      expect(v.timers?.listActive()).toHaveLength(1);
    },
    acted: (v) => {
      answeredHere(v, "make that fifteen");
      expect(v.timers?.listActive().map((timer) => timer.durationMs)).toEqual([15 * MINUTE]);
    },
  },
  {
    // His marks' commands ("these two", 8A) are fast commands; this voice holds no marks.
    name: '"clear these two" reaches his marks',
    taught: entry({ term: "Clere", heardAs: ["clear"] }),
    herLine: "Clere these two.",
    words: "clear these two",
    acted: (v) => answeredHere(v, "clear these two"),
  },
  {
    name: "words opening with her name reach the brain",
    taught: entry({ term: "Nao", heardAs: ["now"] }),
    herLine: "Ask Nao what's next.",
    words: "Astra, ask now what's next",
    rig: () => ({ needsName: true }),
    acted: (v) => {
      expect(v.sends).toHaveLength(1);
      expect(v.sends[0]?.text).toMatch(/^ask (?:now|Nao) what's next$/);
    },
  },
];

describe("no word he taught makes his command her echo (anti-goal 1)", () => {
  for (const c of MASK_CASES) {
    for (const taught of [true, false]) {
      it(`${c.name}${taught ? "" : " (control: no entry)"}`, async () => {
        const v = await voiceWith(taught ? [c.taught] : [], c.rig?.());
        await c.before?.(v);
        await sheSays(v, c.herLine);
        v.say(c.words, 1_000);
        await vi.waitFor(() => c.acted(v));
        await settled();
        c.acted(v);
      });
    }
  }
});

// Attached, the desktop holds no follow-up memory: the daemon reads "make that fifteen" (on his
// raw words). Its shape alone must keep the corrected copy from taking it for hers.
describe("attached, a timer edit is not made her echo by a word he taught", () => {
  for (const taught of [true, false]) {
    it(`"make that fifteen" reaches her daemon${taught ? "" : " (control: no entry)"}`, async () => {
      const fiftene = entry({ term: "Fiftene", heardAs: ["fifteen"] });
      const v = await voiceWith(taught ? [fiftene] : [], { attached: true });
      await sheSays(v, "Make that Fiftene.");
      v.say("make that fifteen", 1_000);
      await vi.waitFor(() => expect(v.sends).toHaveLength(1));
      expect(v.sends[0]?.text).toMatch(/^make that (?:fifteen|Fiftene)$/);
    });
  }
});

/** What the brain or daemon is sent for `words` with the given entries, as a fresh voice. */
async function sentFor(
  words: string,
  vocabulary: VocabularyEntry[],
  rig: Rig = {},
): Promise<{ voice: Voice; sent: Sent }> {
  const voice = await voiceWith(vocabulary, rig);
  voice.speechStarts();
  voice.say(words);
  await vi.waitFor(() => expect(voice.sends).toHaveLength(1));
  return { voice, sent: voice.sends[0] as Sent };
}

describe("heardRaw is the whole message as it would read without the words he taught", () => {
  for (const attached of [false, true]) {
    const where = attached ? "attached" : "embedded";

    it(`${where}: equals what is sent for the same words with no entries`, async () => {
      const { sent: plain } = await sentFor(RAW, [], { attached });
      const { sent } = await sentFor(RAW, [nsl], { attached });
      expect(sent.text).toBe(FIXED);
      expect(sent.options.heardRaw).toBe(plain.text);
      expect(plain.text).toBe(RAW);
    });

    it(`${where}: carries the pointer context the corrected message gets`, async () => {
      const words = "fix this en es el";
      const rig = { attached, pointer: "[pointer: terminal window]" };
      const { sent: plain } = await sentFor(words, [], rig);
      const { sent } = await sentFor(words, [nsl], rig);
      expect(plain.text).toBe("fix this en es el\n[pointer: terminal window]");
      expect(sent.text).toBe("fix this NSL\n[pointer: terminal window]");
      expect(sent.options.heardRaw).toBe(plain.text);
    });
  }
});

describe("a command routed to the daemon is never corrected", () => {
  it("sends the routed command raw, with no heardRaw and a raw heard line", async () => {
    const v = await voiceWith([nsl], { attached: true });
    v.say("open en es el");
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("open en es el");
    expect(v.sends[0]?.options).not.toHaveProperty("heardRaw");
    const line = heardEvents(v).find((e) => e.text.includes("en es el"));
    expect(line).toEqual({ type: "heard", text: "open en es el" });
  });

  it("still corrects words that are not a command, attached", async () => {
    const v = await voiceWith([nsl], { attached: true });
    v.say(RAW);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe(FIXED);
  });
});

describe("sayWord, the Listen clip", () => {
  it("returns a WAV data address", async () => {
    const v = await voiceWith([nsl]);
    const clip = await v.controller.sayWord("NSL", "N S L");
    expect(clip).toMatch(/^data:audio\/wav;base64,/);
  });

  it("returns null when the voice cannot speak her language", async () => {
    const v = await voiceWith([nsl]);
    const backend = v.controller.voiceBackend();
    expect(backend).not.toBeNull();
    if (backend) backend.supports = () => false;
    expect(await v.controller.sayWord("NSL", "N S L")).toBeNull();
  });

  it("returns null with no voice loaded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-vocabulary-voice-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    cleanups.push(() => config.whenSaved());
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      spatialBinder: pointerOnNothing(),
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    cleanups.push(() => controller.dispose());
    // createVoice was never called: there is no backend.
    expect(controller.voiceBackend()).toBeNull();
    expect(await controller.sayWord("NSL", "N S L", ["en es el"])).toBeNull();
  });

  it("notes the clip's shown and voice texts as her own line in both echo references", async () => {
    const v = await voiceWith([nsl]);
    await v.controller.sayWord("the nova link tool", "noh vuh link service");
    const detector = v.controller.selfEchoDetector();
    // Inside the 1 s clip, either text is hers to both checks.
    for (const words of ["the nova link tool", "noh vuh link service"]) {
      expect(v.selfEcho.isEcho(words, T0 + 100, T0 + 1_000), words).toBe(true);
      expect(detector.isSpokenEchoTranscript(words, T0 + 500, T0 + 100).isSelfEcho, words).toBe(
        true,
      );
    }
    // After the clip and its tail they are not hers.
    expect(v.selfEcho.isEcho("noh vuh link service", T0 + 5_000, T0 + 5_400)).toBe(false);
  });

  it("drops a near-match of a multi-word say-as by the echo references, not the window", async () => {
    const link = entry({
      term: "Nova Link",
      heardAs: ["nova link"],
      sayAs: "noh vuh link service",
    });
    const v = await voiceWith([link]);
    await v.controller.sayWord("Nova Link", "noh vuh link service", ["nova link"]);
    // Three of the four words the voice said: not a whole form, so the window passes it by.
    v.say("noh vuh link", 100, 400);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("drops each form of the word, whole, while the clip plays", async () => {
    for (const form of ["en es el", "NSL", "N S L"]) {
      const v = await voiceWith([nsl]);
      await v.controller.sayWord("NSL", "N S L", ["en es el"]);
      // The mock clip lasts 1 s from T0.
      v.say(form, 100, 400);
      v.say("tell me more about the second option", 20_000);
      await vi.waitFor(() => expect(v.sends).toHaveLength(1));
      expect(v.sends[0]?.text, form).toBe("tell me more about the second option");
    }
  });

  it("does not drop words that only begin with a form (control)", async () => {
    const v = await voiceWith([nsl]);
    await v.controller.sayWord("NSL", "N S L", ["en es el"]);
    v.say("en es el please", 100, 400);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("NSL please");
  });

  it("stops dropping the first word's forms after a Listen click on another word", async () => {
    const other = entry({ term: "Qwen", heardAs: ["kwen"] });
    const v = await voiceWith([nsl, other]);
    await v.controller.sayWord("NSL", "N S L", ["en es el"]);
    await v.controller.sayWord("Qwen", "Qwen", ["kwen"]);
    v.say("en es el", 100, 400);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "NSL", options: { heardRaw: "en es el" } });
  });

  it("drops a form begun just inside the clip's length plus the echo tail", async () => {
    const v = await voiceWith([nsl]);
    await v.controller.sayWord("NSL", "N S L", ["en es el"]);
    // The clip lasts 1000 ms and the tail is 250 ms.
    v.say("en es el", 1_200, 300);
    v.say("tell me more about the second option", 20_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]?.text).toBe("tell me more about the second option");
  });

  it("does not drop a form begun just past the clip's length plus the echo tail (control)", async () => {
    const v = await voiceWith([nsl]);
    await v.controller.sayWord("NSL", "N S L", ["en es el"]);
    v.say("en es el", 1_300, 300);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "NSL", options: { heardRaw: "en es el" } });
  });

  it("does not take the same words for hers after the clip and its tail (control)", async () => {
    const v = await voiceWith([nsl]);
    await v.controller.sayWord("NSL", "N S L");
    v.say("en es el", 15_000);
    await vi.waitFor(() => expect(v.sends).toHaveLength(1));
    expect(v.sends[0]).toMatchObject({ text: "NSL", options: { heardRaw: "en es el" } });
  });

  it("numbers its clips apart from her own chunks, so her chunk 1 still counts as hers", async () => {
    const v = await voiceWith([nsl]);
    // Clips first: with ids 1, 2 the clip would own the segment her chunk 1 is acked against.
    await v.controller.sayWord("NSL", "N S L");
    await v.controller.sayWord("NSL", "N S L");
    // Her line, acked only as "started" (the renderer's ack), which a reused id would hand to
    // the clip's segment.
    v.clock.now = T0;
    v.controller.speaker()?.say("the build is green");
    const chunk = await vi.waitFor(() => {
      const audio = v.events.find(
        (e): e is AudioEvent & { chunkId: number } => e.type === "audio" && e.chunkId !== undefined,
      );
      expect(audio).toBeDefined();
      return audio as AudioEvent & { chunkId: number };
    });
    expect(chunk.chunkId).toBe(1);
    v.controller.setSpeakerPlaying(true);
    v.controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: T0,
      durationMs: 3_000,
      phase: "started",
    });
    expect(v.selfEcho.isEcho("the build is green", T0 + 500, T0 + 2_500)).toBe(true);
    const detector = v.controller.selfEchoDetector();
    expect(
      detector.isSpokenEchoTranscript("the build is green", T0 + 1_000, T0 + 500).isSelfEcho,
    ).toBe(true);
  });
});
