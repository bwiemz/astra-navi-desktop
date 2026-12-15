/**
 * Two output forms on the desktop voice (8B-3a). Exact text in her reply is shown in a block and
 * not spoken: a spoken reply that was only a block says "Astra has written it out for you." (in her
 * language and voice) on its own speech instead. "Read me the exact command" is answered here,
 * without the brain, by reading the latest reply's block word for word. A tool's exact words come
 * in a card under her reply (8B-3b): "read me the exact error" reads its first item the same way.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import { ConfigStore, type Config } from "../src/core/config.ts";
import { FastFollowUps } from "../src/core/fastFollowUps.ts";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { ListenerOptions } from "../src/core/voice/listener.ts";
import { readBackAsk } from "../src/core/voice/readBack.ts";
import type { Speaker } from "../src/core/voice/speaker.ts";
import { DetailJumps, relayBrainEvent } from "../src/main/detailJumps.ts";
import { createHearingTimeline, type HearingTimeline } from "../src/main/hearingTimeline.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import type {
  BrainEvent,
  DetailItem,
  HoldEnd,
  HoldForWordsResult,
  VoiceEvent,
} from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };

/** A reply that is only a block: nothing of it is read aloud. */
const BLOCK_ONLY = "```\nx\n```";
/** What the default Astra says for a block-only reply: by name, in English. */
const WRITTEN_OUT = "Astra has written it out for you.";
const S1 = "The kettle is on.";
const S2 = "The tea will be ready soon.";
const S3 = "Your cup is on the desk.";
const ASK_COMMAND = "read me the exact command";
const ASK_ERROR = "read me the exact error";
/** Words that go to the brain: no fast command reads them, and they ask for no exact text. */
const READ_ME_THE_TIMER = "read me the timer";
/** A build error as desktop main hands it to her voice: the shown fields only. */
const CARD_ITEM: DetailItem = {
  source: "build",
  file: "Source/Inv.cpp",
  line: 142,
  text: "error C2065: 'Foo': undeclared identifier",
  severity: "error",
};
/** What the reader says for it: the file's name and line, then the tool's words. */
const CARD_LINE = "Inv.cpp, line 142. error C2065: 'Foo': undeclared identifier";
/** Her words above the card. */
const CARD_WORDS = "One error stopped the build.";
const IDLE: BrainEvent = { type: "status", state: "idle" };

type Heard = Extract<VoiceEvent, { type: "heard" }>;
type Mode = "embedded" | "attached";
const MODES: Mode[] = ["embedded", "attached"];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface ListenerInternals {
  warm: () => Promise<void>;
  options: ListenerOptions;
}

interface VoiceOptions {
  /** Where she runs: in this process (the default), or in her daemon this desktop attaches to. */
  mode?: Mode;
  isScreenLocked?: () => boolean;
  /** When she speaks her replies; every reply by default. */
  speak?: Config["voice"]["speak"];
  /** Her language; English by default. */
  language?: Config["language"];
  /** Who she is; the default Astra when absent. */
  character?: Partial<Config["character"]>;
}

interface TwoFormsVoice {
  controller: VoiceController;
  speaker: Speaker;
  listener: ListenerInternals;
  hearing: HearingTimeline;
  events: VoiceEvent[];
  /** His words that reached the brain: hers here, or her daemon's when attached. */
  reachedBrain: string[];
  /** What the voice side told the brain's hold, in order: `hold`, then `release(how)`. */
  holdLog: string[];
  /** One per hold asked for: the brain's answer, still to come. */
  holds: Deferred<HoldForWordsResult>[];
  /** Embedded: her daemon's fast memory, as index.ts hands it over. */
  followUps: FastFollowUps;
  /** Attached: tells her daemon a fast command was carried out here. */
  clearAttachedFollowUps: ReturnType<typeof vi.fn>;
  /** Steps the clock the controller is given. */
  advance(ms: number): void;
  /** Holds every synthesis from now on until the returned function is called. */
  holdSynthesis(): () => void;
  /** Says his words and resolves with what she heard once they are routed. */
  say(words: string): Promise<Heard>;
}

/** A listening desktop voice that speaks every reply, on a clock the test steps. */
async function twoFormsVoice(options: VoiceOptions = {}): Promise<TwoFormsVoice> {
  const mode = options.mode ?? "embedded";
  const dir = await mkdtemp(join(tmpdir(), "astra-two-forms-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    handsOff: false,
    voice: {
      ...config.value.voice,
      needsName: false,
      alwaysListening: false,
      speak: options.speak ?? "always",
    },
    ...(options.language ? { language: options.language } : {}),
    ...(options.character
      ? { character: { ...config.value.character, ...options.character } }
      : {}),
  });
  // Noon, so no late-night prosody depends on when the test runs.
  let nowAt = new Date(2026, 11, 14, 12, 0, 0).getTime();
  let synthesisGate: Promise<void> | null = null;
  const hearing = createHearingTimeline();
  const events: VoiceEvent[] = [];
  const reachedBrain: string[] = [];
  const holdLog: string[] = [];
  const holds: Deferred<HoldForWordsResult>[] = [];
  const followUps = new FastFollowUps();
  const clearAttachedFollowUps = vi.fn();
  let routed: ((heard: Heard) => void) | null = null;
  const brain = {
    send: (text: string) => {
      reachedBrain.push(text);
    },
    interrupt: () => undefined,
  } as unknown as Brain;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    ...(mode === "embedded"
      ? { brain: () => brain, fastFollowUps: () => followUps }
      : {
          brain: () => null,
          isAttachedToDaemon: () => true,
          // index.ts: `daemon` is null while attached, so the desktop holds no fast memory.
          fastFollowUps: () => null,
          clearAttachedFollowUps,
          onSpokenSend: (text: string) => {
            reachedBrain.push(text);
          },
        }),
    ...(options.isScreenLocked ? { isScreenLocked: options.isScreenLocked } : {}),
    sendToWindow: (channel, payload) => {
      if (channel !== "voice:event") return;
      const event = payload as VoiceEvent;
      events.push(event);
      if (event.type !== "heard") return;
      const done = routed;
      routed = null;
      done?.(event);
    },
    // The real binder probes the screen through a helper; nothing here points at anything.
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    holdBrain: () => {
      holdLog.push("hold");
      const hold = deferred<HoldForWordsResult>();
      holds.push(hold);
      return hold.promise;
    },
    releaseHold: (how) => {
      holdLog.push(`release(${how})`);
    },
    rebuildTrayMenu: () => undefined,
    hearing,
    now: () => new Date(nowAt),
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => {
        if (synthesisGate) await synthesisGate;
        return { samples: new Float32Array(16_000), sampleRate: 16_000 };
      },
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
  const speaker = controller.speaker();
  if (!speaker) throw new Error("expected her voice to be built");
  return {
    controller,
    speaker,
    listener,
    hearing,
    events,
    reachedBrain,
    holdLog,
    holds,
    followUps,
    clearAttachedFollowUps,
    advance: (ms) => {
      nowAt += ms;
    },
    holdSynthesis: () => {
      const gate = deferred<undefined>();
      synthesisGate = gate.promise;
      return () => {
        synthesisGate = null;
        gate.resolve(undefined);
      };
    },
    say: (words) => {
      const heard = new Promise<Heard>((resolve) => {
        routed = resolve;
      });
      listener.options.onUtterance(words);
      return heard;
    },
  };
}

function brain(v: TwoFormsVoice, event: BrainEvent): void {
  v.controller.onBrainEvent(event);
}

function settled(how: HoldEnd): BrainEvent {
  return { type: "hold", state: "settled", how };
}

/** Reply `id` begins, answering his spoken words. */
function begins(v: TwoFormsVoice, id: string): void {
  brain(v, { type: "status", state: "thinking", spoken: true, initiated: false, reply: id });
}

/** Reply `id` says `text` and ends. */
function replies(v: TwoFormsVoice, id: string, text: string): void {
  begins(v, id);
  brain(v, { type: "text", delta: text });
  brain(v, { type: "reply-end" });
}

/** The card under reply `id`. */
function card(id: string, items: DetailItem[] = [CARD_ITEM], more = 0): BrainEvent {
  return { type: "detail", reply: id, items, more };
}

/**
 * Reply `id` says `text`, then its card comes, then it ends: a carded segment in the order the
 * brain sends it (the card after every word she wrote, before `reply-end`).
 */
function cardReply(v: TwoFormsVoice, id: string, text = CARD_WORDS): void {
  begins(v, id);
  brain(v, { type: "reply-start" });
  brain(v, { type: "text", delta: text });
  brain(v, card(id));
  brain(v, { type: "reply-end" });
}

/** A carded reply, and then her turn is over. */
function cardTurn(v: TwoFormsVoice, id: string): void {
  cardReply(v, id);
  brain(v, IDLE);
}

/** Reply `id` is only a block; it ends, and its written-out line has been spoken. */
async function blockReply(v: TwoFormsVoice, id: string): Promise<void> {
  const mark = v.events.length;
  replies(v, id, BLOCK_ONLY);
  await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual([WRITTEN_OUT]), WAIT);
}

/** He talks over her and the brain holds her work: her speech pauses. */
async function heldBargeIn(v: TwoFormsVoice): Promise<void> {
  v.controller.setSpeakerPlaying(true);
  v.listener.options.onSpeechStart();
  const hold = v.holds.at(-1);
  if (!hold) throw new Error("no hold was asked for");
  hold.resolve("held");
  await flush();
  expect(v.speaker.paused).toBe(true);
}

/** The sentences she handed out to be played since event `mark`, fillers and earcons aside. */
function spokenSince(v: TwoFormsVoice, mark: number): string[] {
  return v.events
    .slice(mark)
    .flatMap((event) =>
      event.type === "audio" && event.isFiller !== true && event.text ? [event.text] : [],
    );
}

function unspoken(v: TwoFormsVoice): string[] {
  return v.events.flatMap((event) => (event.type === "unspoken" ? [event.reply] : []));
}

function stopsSince(v: TwoFormsVoice, mark: number): number {
  return v.events.slice(mark).filter((event) => event.type === "stop").length;
}

/** Where in the voice events the first audio of `text` is, or -1. */
function audioIndex(v: TwoFormsVoice, text: string): number {
  return v.events.findIndex((event) => event.type === "audio" && event.text === text);
}

/** Lets pending work run: a sentence that was going to be synthesised would have been by now. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Answered here: the window hears his words with no reply to come, on the fast route. */
function expectAnsweredHere(v: TwoFormsVoice, heard: Heard, words: string): void {
  expect(heard).toEqual({ type: "heard", text: words, noReply: true });
  expect(v.hearing.latest()?.route).toBe("fast");
  expect(v.reachedBrain).toEqual([]);
}

/** Sent on: the brain (or her daemon) has his words, and the window waits for her reply. */
function expectSentOn(v: TwoFormsVoice, heard: Heard, words: string): void {
  expect(heard).toEqual({ type: "heard", text: words });
  expect(v.hearing.latest()?.route).toBe("voice");
  expect(v.reachedBrain).toEqual([words]);
}

describe("a block-only spoken reply says it was written out", () => {
  it(
    "a block-only spoken reply says the written-out line through its own speech",
    async () => {
      const v = await twoFormsVoice();
      const pushLine = vi.spyOn(v.speaker, "pushWrittenOutLine");
      const end = vi.spyOn(v.speaker, "end");
      const say = vi.spyOn(v.speaker, "say");

      replies(v, "r1", BLOCK_ONLY);

      expect(pushLine).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
      // Before `end()`, which flushes the splitter: queued after it, the line would wait.
      expect(pushLine.mock.invocationCallOrder[0]).toBeLessThan(
        end.mock.invocationCallOrder[0] ?? 0,
      );
      expect(say).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(spokenSince(v, 0)).toEqual([WRITTEN_OUT]), WAIT);
    },
    testLimit(20_000),
  );

  it(
    "the default Astra says it by name",
    async () => {
      const v = await twoFormsVoice();
      const pushLine = vi.spyOn(v.speaker, "pushWrittenOutLine");

      replies(v, "r1", BLOCK_ONLY);

      expect(pushLine).toHaveBeenCalledWith("Astra has written it out for you.");
      await vi.waitFor(
        () => expect(spokenSince(v, 0)).toEqual(["Astra has written it out for you."]),
        WAIT,
      );
    },
    testLimit(20_000),
  );

  it(
    "the line follows her language and voice perspective",
    async () => {
      const ja = await twoFormsVoice({ language: "ja" });
      const jaLine = vi.spyOn(ja.speaker, "pushWrittenOutLine");
      replies(ja, "r1", BLOCK_ONLY);
      expect(jaLine).toHaveBeenCalledWith("アストラが書いておいたよ。");

      const firstPerson = await twoFormsVoice({
        character: { displayName: "Nova", speakInThirdPerson: false },
      });
      const firstLine = vi.spyOn(firstPerson.speaker, "pushWrittenOutLine");
      replies(firstPerson, "r1", BLOCK_ONLY);
      expect(firstLine).toHaveBeenCalledWith("I've written it out for you.");
      await vi.waitFor(
        () => expect(spokenSince(firstPerson, 0)).toEqual(["I've written it out for you."]),
        WAIT,
      );
    },
    testLimit(20_000),
  );

  it(
    "prose after a block is spoken, with no written-out line, and the block is read on asking",
    async () => {
      const v = await twoFormsVoice();
      const pushLine = vi.spyOn(v.speaker, "pushWrittenOutLine");

      replies(v, "r1", "Run this:\n```\nnpm test\n```\nThen restart.");

      await vi.waitFor(
        () => expect(spokenSince(v, 0)).toEqual(["Run this:", "Then restart."]),
        WAIT,
      );
      await vi.waitFor(() => expect(v.speaker.quiet).toBe(true), WAIT);
      expect(pushLine).not.toHaveBeenCalled();
      expect(spokenSince(v, 0)).not.toContain(WRITTEN_OUT);
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual(["npm test"]), WAIT);
    },
    testLimit(20_000),
  );

  it(
    "an unclosed fence still gets the written-out line",
    async () => {
      const v = await twoFormsVoice();

      replies(v, "r1", "```\nnpm test");

      await vi.waitFor(() => expect(spokenSince(v, 0)).toEqual([WRITTEN_OUT]), WAIT);
    },
    testLimit(20_000),
  );

  it(
    "stop before the reply ends means no written-out line",
    async () => {
      const v = await twoFormsVoice();
      begins(v, "r1");
      brain(v, { type: "text", delta: "```\nx\n" });

      expectAnsweredHere(v, await v.say("stop"), "stop");
      // The stop's own short answer plays before the reply ends.
      await flush();
      const mark = v.events.length;
      brain(v, { type: "text", delta: "```" });
      brain(v, { type: "reply-end" });
      await flush();

      expect(spokenSince(v, mark)).toEqual([]);
      expect(spokenSince(v, 0)).not.toContain(WRITTEN_OUT);
    },
    testLimit(20_000),
  );

  it(
    "held, it waits; discarded, it is never said and the reply is marked once",
    async () => {
      // Held: the line waits with her paused speech, and his cough picks it up again.
      const held = await twoFormsVoice();
      begins(held, "r1");
      brain(held, { type: "text", delta: BLOCK_ONLY });
      await heldBargeIn(held);
      const heldMark = held.events.length;

      brain(held, { type: "reply-end" });
      await flush();
      expect(spokenSince(held, heldMark)).toEqual([]);

      held.listener.options.onEndedWithoutWords?.();
      expect(held.holdLog).toEqual(["hold", "release(no-words)"]);
      await vi.waitFor(() => expect(spokenSince(held, heldMark)).toEqual([WRITTEN_OUT]), WAIT);
      expect(unspoken(held)).toEqual(["r1"]);

      // Discarded: the hold ends with the link, and the line goes with what she had to say.
      const lost = await twoFormsVoice();
      begins(lost, "r1");
      brain(lost, { type: "text", delta: BLOCK_ONLY });
      await heldBargeIn(lost);
      const lostMark = lost.events.length;
      brain(lost, { type: "reply-end" });
      await flush();

      brain(lost, settled("link-closed"));
      await flush();

      expect(spokenSince(lost, lostMark)).toEqual([]);
      expect(lost.speaker.paused).toBe(false);
      expect(unspoken(lost)).toEqual(["r1"]);
    },
    testLimit(20_000),
  );
});

describe('"read me the exact …" is answered here, from her latest reply', () => {
  it.each(MODES)(
    "the reader reads her block, word for word (%s)",
    async (mode) => {
      const v = await twoFormsVoice({ mode });
      await blockReply(v, "r1");
      const discard = vi.spyOn(v.speaker, "discardRest");
      const say = vi.spyOn(v.speaker, "say");
      const arm = vi.spyOn(v.hearing, "arm");
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      // Through `stopSpeaking()`, then `say()`, marked as outside text (G26).
      expect(discard).toHaveBeenCalledTimes(1);
      expect(say).toHaveBeenCalledTimes(1);
      expect(say).toHaveBeenCalledWith("x", { outsideText: true });
      expect(discard.mock.invocationCallOrder[0]).toBeLessThan(
        say.mock.invocationCallOrder[0] ?? 0,
      );
      expect(stopsSince(v, mark)).toBe(1);
      await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual(["x"]), WAIT);
      expect(v.reachedBrain).toEqual([]);
      // Armed before the read-out speaks, so its playback is when he heard this turn's answer.
      expect(arm).toHaveBeenCalledTimes(1);
      expect(arm.mock.invocationCallOrder[0]).toBeLessThan(say.mock.invocationCallOrder[0] ?? 0);
      const readOut = v.events.find(
        (event, i) => i >= mark && event.type === "audio" && event.text === "x",
      );
      const chunkId = readOut?.type === "audio" ? readOut.chunkId : undefined;
      expect(chunkId).toBeDefined();
      v.controller.ackPlaybackStart({
        chunkId,
        startedAtMs: Date.now(),
        durationMs: 1_000,
        phase: "started",
      });
      expect(v.hearing.latest()?.marks.answerStarted).toBeDefined();
    },
    testLimit(20_000),
  );

  it(
    "the reader stops and marks a reply still speaking",
    async () => {
      // A reply with a block is marked once at its end (`endReply`): this checks that the reader
      // adds no second mark, and that it cuts what is left before the read-out starts.
      const v = await twoFormsVoice();
      begins(v, "r1");
      brain(v, { type: "text", delta: `${S1} ${S2} ${S3}` });
      await vi.waitFor(() => expect(spokenSince(v, 0)).toContain(S2), WAIT);
      v.controller.setSpeakerPlaying(true);
      // The rest of the reply is still being said when he asks.
      const release = v.holdSynthesis();
      brain(v, { type: "text", delta: "\n```\nnpm test\n```" });
      brain(v, { type: "reply-end" });
      await flush();
      expect(v.speaker.quiet).toBe(false);
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);
      release();

      await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual(["npm test"]), WAIT);
      expect(spokenSince(v, 0)).not.toContain(S3);
      expect(unspoken(v)).toEqual(["r1"]);
      const marked = v.events.findIndex((event) => event.type === "unspoken");
      const stopped = v.events.findIndex((event, i) => i >= mark && event.type === "stop");
      expect(marked).toBeLessThan(audioIndex(v, "npm test"));
      expect(stopped).toBeGreaterThanOrEqual(mark);
      expect(stopped).toBeLessThan(audioIndex(v, "npm test"));
    },
    testLimit(20_000),
  );

  it(
    "the reader releases a hold",
    async () => {
      const v = await twoFormsVoice();
      await blockReply(v, "r1");
      await heldBargeIn(v);
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      expect(v.holdLog).toEqual(["hold", "release(answered-here)"]);
      expect(v.speaker.paused).toBe(false);
      await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual(["x"]), WAIT);
    },
    testLimit(20_000),
  );

  it(
    "stop cuts the reader",
    async () => {
      const v = await twoFormsVoice();
      await blockReply(v, "r1");
      const release = v.holdSynthesis();
      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);
      await flush();
      // The read-out is under way.
      expect(v.speaker.quiet).toBe(false);
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say("stop"), "stop");

      expect(stopsSince(v, mark)).toBeGreaterThanOrEqual(1);
      release();
      await flush();
      expect(spokenSince(v, mark)).not.toContain("x");
      expect(spokenSince(v, 0)).not.toContain("x");
    },
    testLimit(20_000),
  );

  it.each(MODES)(
    "the reader leaves the follow-up memory alone (%s)",
    async (mode) => {
      const v = await twoFormsVoice({ mode });
      v.followUps.bind({
        timerId: "tmr-pasta",
        label: "pasta",
        action: "set",
        durationMs: 10 * 60_000,
        unit: "m",
      });
      const clear = vi.spyOn(v.followUps, "clear");
      await blockReply(v, "r1");

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      expect(clear).not.toHaveBeenCalled();
      expect(v.clearAttachedFollowUps).not.toHaveBeenCalled();
      expect(v.followUps.binding()?.timerId).toBe("tmr-pasta");
    },
    testLimit(20_000),
  );

  it(
    "read me the timer goes to the model",
    async () => {
      expect(parseFastVoiceCommand(READ_ME_THE_TIMER)).toBeNull();
      expect(readBackAsk(READ_ME_THE_TIMER)).toBeNull();
      const v = await twoFormsVoice();
      await blockReply(v, "r1");

      expectSentOn(v, await v.say(READ_ME_THE_TIMER), READ_ME_THE_TIMER);
    },
    testLimit(20_000),
  );

  it(
    "refused while the PC is locked",
    async () => {
      let locked = false;
      const v = await twoFormsVoice({ isScreenLocked: () => locked });
      await blockReply(v, "r1");
      locked = true;
      const discard = vi.spyOn(v.speaker, "discardRest");
      const say = vi.spyOn(v.speaker, "say");
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);
      await flush();

      expect(say).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
      expect(stopsSince(v, mark)).toBe(0);
      expect(spokenSince(v, mark)).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "a typed reply's block is read out by voice",
    async () => {
      const v = await twoFormsVoice({ speak: "when-spoken-to" });
      // His typed message: her reply is shown, and not spoken.
      brain(v, { type: "status", state: "thinking", spoken: false, initiated: false, reply: "r1" });
      brain(v, { type: "text", delta: BLOCK_ONLY });
      brain(v, { type: "reply-end" });
      await flush();
      expect(spokenSince(v, 0)).toEqual([]);
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      await vi.waitFor(() => expect(spokenSince(v, mark)).toEqual(["x"]), WAIT);
    },
    testLimit(20_000),
  );

  it(
    "nothing bound goes to the model",
    async () => {
      const v = await twoFormsVoice();

      expectSentOn(v, await v.say(ASK_ERROR), ASK_ERROR);
    },
    testLimit(20_000),
  );

  it(
    "after 120 s it goes to the model",
    async () => {
      const v = await twoFormsVoice();
      await blockReply(v, "r1");
      v.advance(120_000);
      // Up to 120 s after the reply ended it is still bound.
      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);

      v.advance(1);

      expectSentOn(v, await v.say(ASK_COMMAND), ASK_COMMAND);
    },
    testLimit(20_000),
  );

  it(
    "muted, it reads nothing",
    async () => {
      const v = await twoFormsVoice();
      await blockReply(v, "r1");
      v.controller.setMuted({ voice: true });
      const say = vi.spyOn(v.speaker, "say");
      const arm = vi.spyOn(v.hearing, "arm");
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_COMMAND), ASK_COMMAND);
      await flush();

      expect(say).not.toHaveBeenCalled();
      expect(spokenSince(v, mark)).toEqual([]);
      // Nothing plays, so there is no hearing of it to time.
      expect(arm).not.toHaveBeenCalled();
    },
    testLimit(20_000),
  );
});

describe('"read me the exact error" reads the card under her reply', () => {
  it(
    "read me the exact error reads the card",
    async () => {
      const v = await twoFormsVoice();
      cardTurn(v, "r1");
      await vi.waitFor(() => expect(v.speaker.quiet).toBe(true), WAIT);
      const say = vi.spyOn(v.speaker, "say");
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_ERROR), ASK_ERROR);

      expect(say).toHaveBeenCalledTimes(1);
      expect(say.mock.calls[0]?.[0]).toBe(CARD_LINE);
      await vi.waitFor(() => expect(spokenSince(v, mark).join(" ")).toBe(CARD_LINE), WAIT);
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "attached, a daemon detail reaches the reader",
    async () => {
      const v = await twoFormsVoice({ mode: "attached" });
      const jumps = new DetailJumps({ bridge: () => null, approvedRoots: () => [] });
      const toWindow: BrainEvent[] = [];
      // As desktop main's attached fan-out passes each daemon event on: through the relay, which
      // keeps the paths in desktop main, and then to her voice.
      const fromDaemon = (event: BrainEvent): void => {
        const passed = relayBrainEvent(event, jumps, (shown) => toWindow.push(shown));
        if (passed) v.controller.onBrainEvent(passed);
      };
      const daemonItem: DetailItem = {
        ...CARD_ITEM,
        openPath: "/home/sam/Orbit/Source/Inv.cpp",
        root: "/home/sam/Orbit",
      };
      fromDaemon({
        type: "status",
        state: "thinking",
        spoken: true,
        initiated: false,
        reply: "r1",
      });
      fromDaemon({ type: "reply-start" });
      fromDaemon({ type: "text", delta: CARD_WORDS });
      fromDaemon(card("r1", [daemonItem]));
      fromDaemon({ type: "reply-end" });
      fromDaemon(IDLE);
      await vi.waitFor(
        () => expect(toWindow.some((event) => event.type === "detail")).toBe(true),
        WAIT,
      );
      await vi.waitFor(() => expect(v.speaker.quiet).toBe(true), WAIT);
      const say = vi.spyOn(v.speaker, "say");
      const mark = v.events.length;

      expectAnsweredHere(v, await v.say(ASK_ERROR), ASK_ERROR);

      expect(say).toHaveBeenCalledTimes(1);
      expect(say.mock.calls[0]?.[0]).toBe(CARD_LINE);
      await vi.waitFor(() => expect(spokenSince(v, mark).join(" ")).toBe(CARD_LINE), WAIT);
      // Her daemon was never asked: the card is read here.
      expect(v.clearAttachedFollowUps).not.toHaveBeenCalled();
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "a card read-out is marked as outside text",
    async () => {
      const v = await twoFormsVoice();
      cardTurn(v, "r1");
      await vi.waitFor(() => expect(v.speaker.quiet).toBe(true), WAIT);
      const discard = vi.spyOn(v.speaker, "discardRest");
      const say = vi.spyOn(v.speaker, "say");

      expectAnsweredHere(v, await v.say(ASK_ERROR), ASK_ERROR);

      // A tool's words: through `stopSpeaking()`, then `say()` marked as outside text (#185).
      expect(say).toHaveBeenCalledTimes(1);
      expect(say).toHaveBeenCalledWith(CARD_LINE, { outsideText: true });
      expect(discard).toHaveBeenCalledTimes(1);
      expect(discard.mock.invocationCallOrder[0]).toBeLessThan(
        say.mock.invocationCallOrder[0] ?? 0,
      );
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "a spoken reply with a card is marked once",
    async () => {
      // Spoken: the card is shown and never read, so the reply is marked "Not read aloud", once.
      const spoken = await twoFormsVoice();
      cardTurn(spoken, "r1");
      await vi.waitFor(() => expect(unspoken(spoken)).toEqual(["r1"]), WAIT);
      await vi.waitFor(() => expect(spoken.speaker.quiet).toBe(true), WAIT);
      expect(spokenSince(spoken, 0)).toEqual([CARD_WORDS]);
      expect(unspoken(spoken)).toEqual(["r1"]);

      // Typed, and not spoken: never marked.
      const typed = await twoFormsVoice({ speak: "when-spoken-to" });
      brain(typed, {
        type: "status",
        state: "thinking",
        spoken: false,
        initiated: false,
        reply: "r1",
      });
      brain(typed, { type: "text", delta: CARD_WORDS });
      brain(typed, card("r1"));
      brain(typed, { type: "reply-end" });
      brain(typed, IDLE);
      await flush();
      expect(unspoken(typed)).toEqual([]);

      // A block and a card: still one mark.
      const both = await twoFormsVoice();
      begins(both, "r1");
      brain(both, { type: "text", delta: "Run this:\n```\nnpm test\n```" });
      brain(both, card("r1"));
      brain(both, { type: "reply-end" });
      brain(both, IDLE);
      await vi.waitFor(() => expect(both.speaker.quiet).toBe(true), WAIT);
      expect(unspoken(both)).toEqual(["r1"]);

      // A card for another reply: this one is not marked.
      const other = await twoFormsVoice();
      begins(other, "r2");
      brain(other, { type: "text", delta: CARD_WORDS });
      brain(other, card("r1"));
      brain(other, { type: "reply-end" });
      brain(other, IDLE);
      await vi.waitFor(() => expect(other.speaker.quiet).toBe(true), WAIT);
      expect(unspoken(other)).toEqual([]);
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "after a cut turn, the card before it is not read",
    async () => {
      // By G20 Q5 nothing is bound once a newer reply has begun, so his words go to the model,
      // which answers from the tool's result left in her history, or by asking the tool again.
      const turnsB: [form: string, turnB: (v: TwoFormsVoice) => void][] = [
        [
          "B begins and is cut before a word: no reply-end",
          (v) => {
            brain(v, IDLE);
            begins(v, "B");
            brain(v, IDLE);
          },
        ],
        [
          "B writes words and ends with no card",
          (v) => {
            brain(v, IDLE);
            begins(v, "B");
            brain(v, { type: "reply-start" });
            brain(v, { type: "text", delta: S1 });
            brain(v, { type: "reply-end" });
            brain(v, IDLE);
          },
        ],
        [
          "B is her correction, held (#188) and cut: its words are dropped, no reply-end",
          (v) => {
            // Queued behind A, so no idle comes between them.
            brain(v, {
              type: "status",
              state: "thinking",
              spoken: true,
              initiated: true,
              correction: true,
              reply: "B",
            });
            brain(v, { type: "activity", label: "Saving it" });
            brain(v, IDLE);
          },
        ],
      ];
      for (const [form, turnB] of turnsB) {
        const v = await twoFormsVoice();
        cardReply(v, "A");
        turnB(v);
        await flush();
        const say = vi.spyOn(v.speaker, "say");
        const mark = v.events.length;

        expectSentOn(v, await v.say(ASK_ERROR), ASK_ERROR);
        await flush();

        expect(
          say.mock.calls.map(([line]) => line),
          form,
        ).not.toContain(CARD_LINE);
        expect(spokenSince(v, mark), form).not.toContain(CARD_LINE);
      }
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "a Japanese ask is read, with the count in her language",
    async () => {
      const v = await twoFormsVoice({ language: "ja" });
      begins(v, "r1");
      brain(v, { type: "text", delta: "ビルドが一つのエラーで止まったよ。" });
      brain(v, card("r1", [CARD_ITEM], 2));
      brain(v, { type: "reply-end" });
      brain(v, IDLE);
      await vi.waitFor(() => expect(v.speaker.quiet).toBe(true), WAIT);
      const say = vi.spyOn(v.speaker, "say");
      const ask = "エラーをそのまま読んで";

      expectAnsweredHere(v, await v.say(ask), ask);

      expect(say).toHaveBeenCalledWith(`${CARD_LINE} あと2件、書いてあるよ。`, {
        outsideText: true,
      });
    },
    // Waits on her synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );
});
