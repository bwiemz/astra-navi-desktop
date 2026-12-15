/**
 * Speech that starts while she reads text aloud ("read me the exact error") may be that text heard
 * back through the PC mic. Self-echo (G17) drops an echo of 3 or more words, so a shorter one used
 * to pass as his words. Now the voice flags it `overReadOut` (G26): it may only stop, quiet or read,
 * and it reaches the brain as words that may not be his. Each read-out plays from `T0` for
 * `READ_OUT_MS`; an inside utterance starts at `INSIDE` and its control at `AFTER`, just past the
 * end and the 250 ms start grace. Every "nothing happened" is asserted once the event that proves
 * the words were routed has arrived: the brain send, or the `heard` of an answer given here.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";
import {
  FastVoiceTimerManager,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { createVoiceController, type VoiceControllerDeps } from "../src/main/voiceControl.ts";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

/** The stepped clock's zero: an epoch time, so ack and speech stamps are the real kind. */
const BASE = 1_800_000_000_000;
const STATS = { signalRms: 0.1, noiseFloorRms: 0.01 };
const MINUTE = 60_000;
/** When her line starts playing, as an offset from BASE. */
const T0 = 20_000;
const READ_OUT_MS = 3000;
/** His words start while she is still reading. */
const INSIDE = T0 + 1000;
/** His words start just after her line ended and its 250 ms grace ran out. */
const AFTER = T0 + READ_OUT_MS + 251;
/** How long each of his utterances lasts. */
const SPEECH_MS = 600;
/** Her reply is only a block, so the reader has a line to say. */
const BLOCK_ONLY = "```\nmissing script build\n```";
const READ_OUT = "missing script build";
const WRITTEN_OUT = "Astra has written it out for you.";
const ASK = "read me the exact command";
/** Under G17's 3-word floor: never dropped as an echo. */
const TWO_WORDS = "go ahead";
/** A question #217's talker opt-in works out without the brain. */
const SUM = "What is 37 times 23?";
const SET_PASTA = "set a 10 minute timer for pasta";
/** Two words with an edit marker: a follow-up to the timer just set. */
const RETIME = "actually fourteen";
const ECHO_LOG = "[voice] self-echo:";
/** A plain line of hers: one sentence, with no comma or conjunction to cut it in two. */
const KETTLE = "Your tea will be ready in about five minutes.";

type Heard = Extract<VoiceEvent, { type: "heard" }>;
type AudioEvent = Extract<VoiceEvent, { type: "audio" }>;
type Mode = "embedded" | "attached";

/** His words as they reached the brain: hers in this process, or her daemon's when attached. */
interface Sent {
  text: string;
  options: { spoken?: boolean; overReadOut?: boolean };
}

interface ListenerInternal {
  warm: () => Promise<void>;
  options: {
    onUtterance: (
      text: string,
      sttMs: number,
      speaker: null,
      stats: typeof STATS,
      meta?: { speechStartAt?: number; speechEndAt?: number },
    ) => void;
  };
}

interface RigOptions {
  mode?: Mode;
  needsName?: boolean;
  deps?: Partial<VoiceControllerDeps>;
}

interface ReadOutVoice {
  controller: ReturnType<typeof createVoiceController>;
  config: ConfigStore;
  timers: FastVoiceTimerManager;
  followUps: FastFollowUps;
  /** Attached: tells her daemon a fast command was carried out here. */
  clearAttachedFollowUps: ReturnType<typeof vi.fn>;
  /** Every voice event sent to the window, in order. */
  events: VoiceEvent[];
  fastResults: FastVoiceCommandResult[];
  sends: Sent[];
  /** Moves the stepped clock to `BASE + ms`. */
  at(ms: number): void;
  /** The first `audio` event with a chunk id that says `text`, once it is sent. */
  audioSaying(text: string): Promise<AudioEvent>;
  /** Her chunk as the renderer reports it: playing from `T0` for `READ_OUT_MS`. */
  ackFromT0(chunk: AudioEvent): void;
  /**
   * Says words that began at `startMs` and ended `SPEECH_MS` later (offsets from BASE). Resolves
   * with the next `heard` event.
   */
  say(words: string, startMs: number): Promise<Heard>;
  /**
   * Says words as `say` does, and resolves with what the brain was handed. Rejects at once if
   * they were answered here or dropped as an echo instead.
   */
  sayToBrain(words: string, startMs: number): Promise<Sent>;
  /** Says words lasting until `endMs`, and resolves once the self-echo drop is logged. */
  sayAndWaitForDrop(words: string, startMs: number, endMs: number): Promise<void>;
  /** Hands the voice a brain event, as index.ts does. */
  brain(event: BrainEvent): void;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-read-out-echo-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

/** A listening desktop voice that speaks every reply, on a clock the test steps. */
async function readOutVoice(options: RigOptions = {}): Promise<ReadOutVoice> {
  const mode = options.mode ?? "embedded";
  const dir = await tempDir();
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    handsOff: false,
    voice: {
      ...config.value.voice,
      needsName: options.needsName ?? false,
      alwaysListening: false,
      speak: "always",
    },
  });
  let clock = BASE;
  const selfEcho = new SelfEcho({ now: () => clock });
  const timers = new FastVoiceTimerManager({ file: join(dir, "voice-timers.json") });
  cleanups.push(async () => {
    timers.stop();
    await timers.flush();
  });
  const followUps = new FastFollowUps({ now: () => clock });
  const clearAttachedFollowUps = vi.fn();
  const events: VoiceEvent[] = [];
  const fastResults: FastVoiceCommandResult[] = [];
  const sends: Sent[] = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  let dropped: (() => void) | null = null;
  log.mockImplementation((...args: unknown[]) => {
    if (String(args[0]).startsWith(ECHO_LOG)) dropped?.();
  });
  let heardNext: ((heard: Heard) => void) | null = null;
  let sentNext: ((sent: Sent) => void) | null = null;
  const send = (text: string, sendOptions: Sent["options"] = {}): void => {
    const sent = { text, options: sendOptions };
    sends.push(sent);
    const done = sentNext;
    sentNext = null;
    done?.(sent);
  };
  const audios: AudioEvent[] = [];
  const audioWaiters: { text: string; resolve: (audio: AudioEvent) => void }[] = [];
  const brain = {
    send: (text: string, sendOptions?: Sent["options"]) => {
      send(text, sendOptions);
    },
    isDryRunMode: () => false,
    interrupt: () => undefined,
    standingPolicy: () => ({ workspace: dir, handsOff: false }),
  } as unknown as Brain;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    ...(mode === "embedded"
      ? { brain: () => brain, fastVoiceTimers: () => timers, fastFollowUps: () => followUps }
      : {
          brain: () => null,
          isAttachedToDaemon: () => true,
          // index.ts: `daemon` is null while attached, so the desktop holds no fast memory.
          fastVoiceTimers: () => null,
          fastFollowUps: () => null,
          clearAttachedFollowUps,
          onSpokenSend: send,
        }),
    sendToWindow: (channel, payload) => {
      const event = payload as VoiceEvent | undefined;
      if (channel !== "voice:event" || !event) return;
      events.push(event);
      if (event.type === "heard") {
        const done = heardNext;
        heardNext = null;
        done?.(event);
      } else if (event.type === "audio" && event.chunkId !== undefined) {
        audios.push(event);
        for (const waiter of audioWaiters.filter((w) => w.text === event.text)) {
          audioWaiters.splice(audioWaiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
    },
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    now: () => new Date(clock),
    selfEcho,
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
    ...options.deps,
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as ListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  expect(controller.listening()).toBe(true);
  const utter = (words: string, startMs: number, endMs = startMs + SPEECH_MS): void => {
    clock = BASE + endMs;
    listener.options.onUtterance(words, 120, null, STATS, {
      speechStartAt: BASE + startMs,
      speechEndAt: BASE + endMs,
    });
  };
  return {
    controller,
    config,
    timers,
    followUps,
    clearAttachedFollowUps,
    events,
    fastResults,
    sends,
    at: (ms) => {
      clock = BASE + ms;
    },
    audioSaying: (text) =>
      new Promise<AudioEvent>((resolve) => {
        const have = audios.find((audio) => audio.text === text);
        if (have) resolve(have);
        else audioWaiters.push({ text, resolve });
      }),
    ackFromT0: (chunk) => {
      clock = BASE + T0;
      controller.ackPlaybackStart({
        chunkId: chunk.chunkId,
        startedAtMs: BASE + T0,
        durationMs: READ_OUT_MS,
        phase: "started",
      });
    },
    say: (words, startMs) => {
      const heard = new Promise<Heard>((resolve) => {
        heardNext = resolve;
      });
      utter(words, startMs);
      return heard;
    },
    sayToBrain: (words, startMs) => {
      const sent = new Promise<Sent>((resolve, reject) => {
        sentNext = resolve;
        heardNext = (heard) => {
          if (heard.noReply === true) reject(new Error(`answered without the brain: ${words}`));
        };
        dropped = () => reject(new Error(`dropped as her echo: ${words}`));
      });
      utter(words, startMs);
      return sent;
    },
    sayAndWaitForDrop: (words, startMs, endMs) => {
      const done = new Promise<void>((resolve) => {
        dropped = resolve;
      });
      utter(words, startMs, endMs);
      return done;
    },
    brain: (event) => {
      controller.onBrainEvent(event);
    },
  };
}

/** Her reply `id` is only a block: it ends, and its written-out line is sent to be played. */
async function blockReply(v: ReadOutVoice, id: string): Promise<AudioEvent> {
  v.brain({ type: "status", state: "thinking", spoken: true, initiated: false, reply: id });
  v.brain({ type: "text", delta: BLOCK_ONLY });
  v.brain({ type: "reply-end" });
  return v.audioSaying(WRITTEN_OUT);
}

/**
 * He asks for the block word for word (after `name`, when she needs it), and the reader's line
 * plays from T0 for READ_OUT_MS.
 */
async function readOut(v: ReadOutVoice, name = ""): Promise<void> {
  v.at(T0 - 2000);
  await blockReply(v, "r1");
  expect(await v.say(`${name}${ASK}`, T0 - 1000)).toEqual({
    type: "heard",
    text: ASK,
    noReply: true,
  });
  v.ackFromT0(await v.audioSaying(READ_OUT));
}

/** He sets a pasta timer before the read-out; the fast memory binds to it. */
async function setPasta(v: ReadOutVoice): Promise<void> {
  expect(await v.say(SET_PASTA, T0 - 10_000)).toMatchObject({ noReply: true });
  expect(durations(v.timers)).toEqual([10 * MINUTE]);
  expect(v.followUps.binding()?.label).toBe("pasta");
}

const durations = (timers: FastVoiceTimerManager): number[] =>
  timers.listActive().map((timer) => timer.durationMs);

function stopsSince(v: ReadOutVoice, mark: number): number {
  return v.events.slice(mark).filter((event) => event.type === "stop").length;
}

describe("speech that starts inside a read-out is flagged", () => {
  it(
    "two words reach the brain flagged; after it, unflagged",
    async () => {
      const v = await readOutVoice();
      await readOut(v);

      const inside = await v.sayToBrain(TWO_WORDS, INSIDE);
      expect(inside.text).toBe(TWO_WORDS);
      expect(inside.options).toMatchObject({ spoken: true, overReadOut: true });

      const after = await v.sayToBrain(TWO_WORDS, AFTER);
      expect(after.text).toBe(TWO_WORDS);
      expect(after.options).toMatchObject({ spoken: true });
      expect(after.options).not.toHaveProperty("overReadOut");
    },
    testLimit(20_000),
  );

  it(
    "stop still stops her, sends nothing to the brain and leaves the fast memory as it was",
    async () => {
      const v = await readOutVoice();
      await setPasta(v);
      await readOut(v);
      const mark = v.events.length;

      expect(await v.say("stop", INSIDE)).toEqual({ type: "heard", text: "stop", noReply: true });

      expect(stopsSince(v, mark)).toBeGreaterThanOrEqual(1);
      expect(v.fastResults.at(-1)).toMatchObject({ matched: true });
      expect(v.sends).toEqual([]);
      expect(v.followUps.binding()?.label).toBe("pasta");

      // After the read-out, his stop clears the memory as today.
      expect(await v.say("stop", AFTER)).toEqual({ type: "heard", text: "stop", noReply: true });
      expect(v.followUps.binding()).toBeNull();
      expect(v.sends).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "stop reading still silences her; cancel is her fast stop, not #203's silence",
    async () => {
      // #203's silence (main, sync 28) acts over a read-out only as next's speech phrase does.
      const v = await readOutVoice();
      await readOut(v);
      // The window reports her audio playing, as it does for a read-out in the app.
      v.controller.setSpeakerPlaying(true);
      const mark = v.events.length;

      expect(await v.say("stop reading", INSIDE)).toEqual({
        type: "heard",
        text: "stop reading",
        noReply: true,
      });
      expect(stopsSince(v, mark)).toBeGreaterThanOrEqual(1);
      expect(v.sends).toEqual([]);

      const again = await readOutVoice();
      await readOut(again);
      again.controller.setSpeakerPlaying(true);
      expect(await again.say("cancel", INSIDE)).toMatchObject({ noReply: true });
      expect(again.fastResults.at(-1)).toMatchObject({ matched: true, commandKind: "stop" });
      expect(again.controller.lastControlReceipt()).toBeNull();
    },
    testLimit(20_000),
  );

  it(
    "a sum heard over the read-out is not worked out here: the brain gets it flagged (#217's opt-in)",
    async () => {
      const delegated: string[] = [];
      let delegatedNext: ((tool: string) => void) | null = null;
      const nextDelegation = (): Promise<string> =>
        new Promise<string>((resolve) => {
          delegatedNext = resolve;
        });
      const v = await readOutVoice({
        deps: {
          talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
          onTalkerAutoDelegation: (snap) => {
            delegated.push(snap.toolName);
            const done = delegatedNext;
            delegatedNext = null;
            done?.(snap.toolName);
          },
        },
      });
      await readOut(v);

      // A line of the text she reads may come back through the microphone as a question.
      const inside = await Promise.race([
        v.sayToBrain(SUM, INSIDE),
        nextDelegation().then((tool): never => {
          throw new Error(`worked out here over her read-out with ${tool}`);
        }),
      ]);
      expect(inside).toMatchObject({ text: SUM, options: { spoken: true, overReadOut: true } });
      expect(delegated).toEqual([]);

      // After the read-out the opt-in works it out here, so the switch really is on in this rig.
      const answered = nextDelegation();
      await v.say(SUM, AFTER);
      expect(await answered).toBe("calculate");
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "resume hands does not end hands-off; the brain gets the words flagged",
    async () => {
      const v = await readOutVoice();
      await v.config.update({ handsOff: true });
      await readOut(v);
      const update = vi.spyOn(v.config, "update");

      const inside = await v.sayToBrain("resume hands", INSIDE);

      expect(inside).toMatchObject({ text: "resume hands", options: { overReadOut: true } });
      expect(update).not.toHaveBeenCalled();
      expect(v.config.value.handsOff).toBe(true);

      expect(await v.say("resume hands", AFTER)).toMatchObject({ noReply: true });
      expect(update).toHaveBeenCalledWith({ handsOff: false });
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "a timer is not set; the brain gets the words flagged",
    async () => {
      const v = await readOutVoice();
      await readOut(v);
      const words = "set a 5 minute timer";

      const inside = await v.sayToBrain(words, INSIDE);

      expect(inside).toMatchObject({ text: words, options: { overReadOut: true } });
      expect(v.timers.listActive()).toEqual([]);

      expect(await v.say(words, AFTER)).toMatchObject({ noReply: true });
      expect(durations(v.timers)).toEqual([5 * MINUTE]);
    },
    testLimit(20_000),
  );

  it(
    "with a question waiting, a timer reaches the brain flagged; after it, it is refused here",
    async () => {
      // Her own process asking him something: a timer that would act is refused, not set.
      const v = await readOutVoice({ deps: { hasPendingApproval: () => true } });
      await readOut(v);
      const words = "set a 5 minute timer";

      const inside = await v.sayToBrain(words, INSIDE);

      expect(inside).toMatchObject({ text: words, options: { overReadOut: true } });
      expect(v.timers.listActive()).toEqual([]);

      // His own words meet the refusal: answered here, nothing set, nothing more sent.
      expect(await v.say(words, AFTER)).toMatchObject({ noReply: true });
      expect(v.timers.listActive()).toEqual([]);
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "a follow-up does not re-time his last timer; after it, it does",
    async () => {
      const v = await readOutVoice();
      await setPasta(v);
      await readOut(v);
      const read = vi.spyOn(v.followUps, "read");

      const inside = await v.sayToBrain(RETIME, INSIDE);

      expect(inside).toMatchObject({ text: RETIME, options: { overReadOut: true } });
      expect(durations(v.timers)).toEqual([10 * MINUTE]);
      // The memory is not even read over a read-out (C2), and it still holds the timer.
      expect(read).not.toHaveBeenCalled();
      expect(v.followUps.binding()?.label).toBe("pasta");

      expect(await v.say(RETIME, AFTER)).toMatchObject({ noReply: true });
      expect(read).toHaveBeenCalled();
      expect(durations(v.timers)).toEqual([14 * MINUTE]);
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "her name still turns her to look at him",
    async () => {
      const v = await readOutVoice({ needsName: true });
      await readOut(v, "Astra, ");
      const mark = v.events.length;

      const inside = await v.sayToBrain(`Astra, ${TWO_WORDS}`, INSIDE);

      expect(inside).toMatchObject({ text: TWO_WORDS, options: { overReadOut: true } });
      expect(v.events.slice(mark)).toContainEqual({ type: "addressed" });
    },
    testLimit(20_000),
  );

  it(
    "forget that forgets nothing; the brain gets the words flagged",
    async () => {
      const forgetLastTurn = vi.fn();
      const v = await readOutVoice({ deps: { voiceCommandHandlers: { forgetLastTurn } } });
      await readOut(v);

      const inside = await v.sayToBrain("forget that", INSIDE);

      expect(inside).toMatchObject({ text: "forget that", options: { overReadOut: true } });
      expect(forgetLastTurn).not.toHaveBeenCalled();

      expect(await v.say("forget that", AFTER)).toMatchObject({ noReply: true });
      expect(forgetLastTurn).toHaveBeenCalledTimes(1);
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );
});

describe("attached to her daemon", () => {
  it(
    "two words go to her daemon flagged; after it, unflagged",
    async () => {
      const v = await readOutVoice({ mode: "attached" });
      await readOut(v);

      const inside = await v.sayToBrain(TWO_WORDS, INSIDE);
      expect(inside).toMatchObject({ text: TWO_WORDS, options: { overReadOut: true } });

      const after = await v.sayToBrain(TWO_WORDS, AFTER);
      expect(after.text).toBe(TWO_WORDS);
      expect(after.options).not.toHaveProperty("overReadOut");
    },
    testLimit(20_000),
  );

  it(
    "stop leaves her daemon's fast memory as it was",
    async () => {
      const v = await readOutVoice({ mode: "attached" });
      await readOut(v);
      const mark = v.events.length;

      expect(await v.say("stop", INSIDE)).toEqual({ type: "heard", text: "stop", noReply: true });

      expect(stopsSince(v, mark)).toBeGreaterThanOrEqual(1);
      expect(v.clearAttachedFollowUps).not.toHaveBeenCalled();

      expect(await v.say("stop", AFTER)).toMatchObject({ noReply: true });
      expect(v.clearAttachedFollowUps).toHaveBeenCalledTimes(1);
    },
    testLimit(20_000),
  );
});

describe("not a read-out", () => {
  it(
    "a plain line she says flags nothing",
    async () => {
      const v = await readOutVoice();
      const speaker = v.controller.speaker();
      if (!speaker) throw new Error("expected a speaker");
      v.at(T0 - 1000);
      speaker.say(KETTLE);
      v.ackFromT0(await v.audioSaying(KETTLE));

      const inside = await v.sayToBrain(TWO_WORDS, INSIDE);
      expect(inside.text).toBe(TWO_WORDS);
      expect(inside.options).not.toHaveProperty("overReadOut");

      // Her line was audible where he started: only the missing tag left his words unflagged.
      await v.sayAndWaitForDrop(KETTLE, INSIDE, T0 + READ_OUT_MS);
    },
    testLimit(20_000),
  );

  it(
    "the written-out line flags nothing",
    async () => {
      const v = await readOutVoice();
      v.at(T0 - 1000);
      const line = await blockReply(v, "r1");
      v.ackFromT0(line);

      const inside = await v.sayToBrain(TWO_WORDS, INSIDE);
      expect(inside.text).toBe(TWO_WORDS);
      expect(inside.options).not.toHaveProperty("overReadOut");

      await v.sayAndWaitForDrop(WRITTEN_OUT, INSIDE, T0 + READ_OUT_MS);
    },
    testLimit(20_000),
  );
});
