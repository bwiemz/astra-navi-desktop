/**
 * The voice side tells the brain when his words are known (phase 8B-1). A barge-in holds her work
 * instead of interrupting it; how his words came out releases the hold, and what the listener is
 * doing sets its limits. A stop while held always stops.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore, type Config } from "../src/core/config.ts";
import { ControlSeparationController } from "../src/core/controlSeparation.ts";
import type { FastVoiceCommandResult } from "../src/core/fastVoiceCommands.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { HOLD_CALLED_LIMIT_MS } from "../src/core/talkOverHold.ts";
import { SpatialContextBinder, type SpatialContext } from "../src/core/spatialBinding.ts";
import type { BargeInEvent } from "../src/core/voice/aec.ts";
import type { ListenerOptions } from "../src/core/voice/listener.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { createHearingTimeline, type HearingTimeline } from "../src/main/hearingTimeline.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import { createVoiceHoldDeps } from "../src/main/voiceHoldWiring.ts";
import type { BrainEvent, HoldEnd, HoldForWordsResult, VoiceEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };

const S1 = "The kettle is on.";
const S2 = "The tea will be ready soon.";
const S3 = "Your cup is on the desk.";

const PREFIX = /^\[Interrupted mid-sentence at word \d+; user heard: "/;
/** Words that go to the brain: no fast command reads them. */
const FOR_THE_BRAIN = "tell me more about the second option";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ListenerInternals {
  warm: () => Promise<void>;
  options: ListenerOptions;
}

interface HoldVoiceOptions {
  voice?: Partial<Config["voice"]>;
  hasPendingApproval?: () => boolean;
  isScreenLocked?: () => boolean;
  isDryRunMode?: () => boolean;
  hearing?: HearingTimeline;
  /** Runs before the brain takes his words; throwing makes routing fail. */
  send?: (text: string) => void;
  /** What the pointer capture at each speech start comes to. */
  capture?: Promise<SpatialContext>;
}

interface HoldVoice {
  controller: VoiceController;
  listener: ListenerInternals;
  config: ConfigStore;
  events: VoiceEvent[];
  sentToBrain: string[];
  fastResults: FastVoiceCommandResult[];
  /**
   * What the voice side told the brain, in order: `hold` (a hold asked for), `release(how)`, the
   * listener states, `sent` (his words) and `interrupt`.
   */
  log: string[];
  /** One per hold asked for: the brain's answer, still to come (a `chat.hold` in flight). */
  holds: Deferred<HoldForWordsResult>[];
  interrupts: () => number;
}

/**
 * A listening voice controller in standalone mode whose brain writes down what it is told. Its
 * holds are answered only when a test says so.
 */
async function holdVoice(options: HoldVoiceOptions = {}): Promise<HoldVoice> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-hold-"));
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
      ...options.voice,
    },
  });
  const sentToBrain: string[] = [];
  const events: VoiceEvent[] = [];
  const fastResults: FastVoiceCommandResult[] = [];
  const log: string[] = [];
  const holds: Deferred<HoldForWordsResult>[] = [];
  let interrupts = 0;
  // Where the pointer is, without asking the desktop: no process is started.
  const spatialBinder = new SpatialContextBinder({
    getCursorPosition: async () => ({ x: 10, y: 10 }),
    getWindowAt: async () => null,
    getElementAtPoint: async () => null,
    runner: () => Promise.reject(new Error("no desktop queries in this test")),
  });
  if (options.capture) vi.spyOn(spatialBinder, "capture").mockReturnValue(options.capture);
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({
        send: (text: string) => {
          options.send?.(text);
          sentToBrain.push(text);
          log.push("sent");
        },
        interrupt: () => undefined,
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    ...(options.hasPendingApproval ? { hasPendingApproval: options.hasPendingApproval } : {}),
    ...(options.isScreenLocked ? { isScreenLocked: options.isScreenLocked } : {}),
    ...(options.isDryRunMode ? { isDryRunMode: options.isDryRunMode } : {}),
    ...(options.hearing ? { hearing: options.hearing } : {}),
    sendToWindow: (channel, payload) => {
      if (channel === "voice:event") events.push(payload as VoiceEvent);
    },
    interruptBrain: () => {
      interrupts += 1;
      log.push("interrupt");
    },
    holdBrain: () => {
      log.push("hold");
      const hold = deferred<HoldForWordsResult>();
      holds.push(hold);
      return hold.promise;
    },
    releaseHold: (how) => {
      log.push(`release(${how})`);
    },
    holdListenerState: (state) => {
      log.push(state);
    },
    rebuildTrayMenu: () => undefined,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    spatialBinder,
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
  return {
    controller,
    listener,
    config,
    events,
    sentToBrain,
    fastResults,
    log,
    holds,
    interrupts: () => interrupts,
  };
}

function brain(v: HoldVoice, event: BrainEvent): void {
  v.controller.onBrainEvent(event);
}

function settled(how: HoldEnd): BrainEvent {
  return { type: "hold", state: "settled", how };
}

/** Reply `id` begins, answering his spoken words unless `initiated`, and says S1 to S3. */
async function speaking(v: HoldVoice, id: string, options: { initiated?: boolean } = {}) {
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
function bargeIn(v: HoldVoice, event?: BargeInEvent): number {
  const mark = v.events.length;
  v.controller.setSpeakerPlaying(true);
  if (event) v.listener.options.onBargeIn?.(event);
  else v.listener.options.onSpeechStart();
  return mark;
}

/** The brain answers the latest hold asked of it. */
async function answer(v: HoldVoice, result: HoldForWordsResult): Promise<void> {
  const hold = v.holds[v.holds.length - 1];
  if (!hold) throw new Error("no hold was asked for");
  hold.resolve(result);
  await flush();
}

/** He talks over her and the brain holds her work. */
async function heldBargeIn(v: HoldVoice): Promise<number> {
  const mark = bargeIn(v);
  await answer(v, "held");
  return mark;
}

/** The sentences she handed out to be played since event `mark`, fillers and earcons aside. */
function spokenSince(v: HoldVoice, mark: number): string[] {
  return v.events
    .slice(mark)
    .flatMap((event) =>
      event.type === "audio" && event.isFiller !== true && event.text ? [event.text] : [],
    );
}

function unspoken(v: HoldVoice): string[] {
  return v.events.flatMap((event) => (event.type === "unspoken" ? [event.reply] : []));
}

function stopsSince(v: HoldVoice, mark: number): number {
  return v.events.slice(mark).filter((event) => event.type === "stop").length;
}

function paused(v: HoldVoice): boolean {
  return v.controller.speaker()?.paused === true;
}

function releases(v: HoldVoice): string[] {
  return v.log.filter((entry) => entry.startsWith("release("));
}

/** Lets pending work run: a sentence that was going to be synthesised would have been by now. */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Errors the controller logs, kept out of the test output. */
function quietErrors() {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  cleanups.push(() => {
    logged.mockRestore();
  });
  return logged;
}

/** Only the timers the controller sets are faked: everything else runs as it would. */
function useFakeTimeouts(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => {
    vi.useRealTimers();
  });
}

/** What a barge-in report says he heard: a pause the listener reports without speech starting. */
const BARGE_REPORT: BargeInEvent = {
  fullText: `${S1} ${S2} ${S3}`,
  heardText: S1,
  spokenWordOffset: 4,
  elapsedMs: 900,
  ratio: 0.3,
};

/** She is paused again through the listener's barge-in report alone, and nothing is held. */
async function pauseByReport(v: HoldVoice): Promise<void> {
  bargeIn(v, BARGE_REPORT);
  await answer(v, "none");
  expect(paused(v)).toBe(true);
}

/**
 * A sound that ends with no words: one too short for the listener to announce, or one it
 * announced as hearing, or as speech starting.
 */
const WORDLESS_SOUNDS: [string, (v: HoldVoice) => void][] = [
  ["too short to announce", () => undefined],
  ["after hearing", (v) => v.listener.options.onState("hearing")],
  ["after speech start", (v) => v.listener.options.onSpeechStart()],
];

/** Her name alone, with nothing held: the voice side's called limit is running. */
async function calledWithNothingHeld(): Promise<HoldVoice> {
  const v = await holdVoice({ voice: { needsName: true } });
  await speaking(v, "r1", { initiated: true });
  bargeIn(v);
  await answer(v, "none");
  useFakeTimeouts();
  v.listener.options.onUtterance("Astra");
  await flush();
  // Nothing is held, so the hold hears nothing.
  expect(v.log).toEqual(["hold", "busy"]);
  expect(paused(v)).toBe(true);
  return v;
}

describe("a barge-in holds her work until his words are known", () => {
  it("a barge-in pauses speech and holds the brain without interrupting it", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");

    const mark = bargeIn(v);

    expect(v.holds).toHaveLength(1);
    expect(v.interrupts()).toBe(0);
    expect(paused(v)).toBe(true);
    expect(stopsSince(v, mark)).toBe(1);
    await answer(v, "held");
    expect(v.log).toEqual(["hold", "busy"]);
    expect(unspoken(v)).toEqual([]);
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it("no words: the hold is released with no-words and speech resumes", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = await heldBargeIn(v);

    v.listener.options.onEndedWithoutWords?.();

    expect(v.log).toEqual(["hold", "busy", "release(no-words)", "idle"]);
    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
  });

  it("speech starting again while held, after the window says playback stopped, asks for no second hold", async () => {
    // He says "wait…", pauses, and goes on while his first words are still being transcribed.
    // The pause cut her audio, and the window reported it stopped: that is not a new barge-in.
    const hearing = createHearingTimeline({ now: () => Date.now() });
    const interrupted = vi.spyOn(hearing, "interrupted");
    const v = await holdVoice({ hearing });
    await speaking(v, "r1");
    await heldBargeIn(v);
    expect(paused(v)).toBe(true);

    v.controller.setSpeakerPlaying(false);
    v.listener.options.onSpeechStart();

    expect(v.holds).toHaveLength(1);
    expect(v.interrupts()).toBe(0);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(v.log).toEqual(["hold", "busy"]);

    // Control: once she has picked up again, talking over her holds her work again.
    const resumed = v.events.length;
    v.listener.options.onEndedWithoutWords?.();
    await vi.waitFor(() => expect(spokenSince(v, resumed)).toContain(S2), WAIT);
    bargeIn(v);
    expect(v.holds).toHaveLength(2);
    expect(interrupted).toHaveBeenCalledTimes(2);
  });

  it("a held barge-in leaves the reply's signal live, since the reply may resume; a stop ends it", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const signal = v.controller.activeReplySignal();
    expect(signal).not.toBeNull();

    await heldBargeIn(v);
    expect(signal?.aborted).toBe(false);

    v.controller.stopSpeaking();
    expect(signal?.aborted).toBe(true);
  });

  it("no words with nothing held resumes the same way", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);
    await answer(v, "none");

    v.listener.options.onEndedWithoutWords?.();

    expect(v.log).toEqual(["hold", "busy"]);
    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
  });

  it("stop reading while held releases with words", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = await heldBargeIn(v);

    v.listener.options.onUtterance("stop reading");

    await vi.waitFor(() => expect(v.log).toContain("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "release(words)", "idle"]);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(v.sentToBrain).toEqual([]);
    expect(spokenSince(v, mark)).toEqual([]);
  });

  it("words not for her release with not-for-her and resume", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1", { initiated: true });
    const mark = await heldBargeIn(v);

    v.listener.options.onUtterance("no, I'm on the phone");

    await vi.waitFor(() => expect(v.log).toContain("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "release(not-for-her)", "idle"]);
    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual([]);
    expect(v.sentToBrain).toEqual([]);
  });

  it("over a reply that answers him, his words after a barge-in reach the brain without her name", async () => {
    // A long answer outlasts the follow-up window and he talks over it. Over a line she started
    // herself the same words are not for her (see "words not for her release…" above).
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.listener.options.onUtterance("check the failing test instead");

    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(v.sentToBrain[0]).toContain("check the failing test instead");
    expect(releases(v)).not.toContain("release(not-for-her)");
  });

  it("answered here releases with answered-here, with no resume", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = await heldBargeIn(v);

    // A fast command answered on this machine, without the brain.
    v.listener.options.onUtterance("where were we");

    await vi.waitFor(() => expect(v.log).toContain("idle"), WAIT);
    expect(v.fastResults[0]?.matched).toBe(true);
    expect(v.log).toEqual(["hold", "busy", "release(answered-here)", "idle"]);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(v.sentToBrain).toEqual([]);
    const after = spokenSince(v, mark);
    expect(after).not.toContain(S2);
    expect(after).not.toContain(S3);
  });

  it("a bare wake word reports called and keeps the snapshot", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1", { initiated: true });
    const mark = await heldBargeIn(v);
    const heard = v.controller.lastBargeIn();
    expect(heard).not.toBeNull();

    v.listener.options.onUtterance("Astra");

    await vi.waitFor(() => expect(v.log).toContain("called"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "called"]);
    expect(paused(v)).toBe(true);
    expect(v.controller.lastBargeIn()).toBe(heard);
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);

    // Her name opened the conversation: his next words are for her, and carry what he heard.
    v.listener.options.onUtterance(FOR_THE_BRAIN);

    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(v.sentToBrain[0]).toMatch(PREFIX);
    expect(v.sentToBrain[0]).toContain(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "called", "busy", "sent", "idle"]);
    expect(releases(v)).toEqual([]);
  });

  it("after a bare wake word, a sound with no words releases nothing, resumes nothing and keeps the snapshot", async () => {
    for (const [how, start] of WORDLESS_SOUNDS) {
      const v = await holdVoice({ voice: { needsName: true } });
      await speaking(v, "r1", { initiated: true });
      const mark = await heldBargeIn(v);
      const heard = v.controller.lastBargeIn();
      v.listener.options.onUtterance("Astra");
      await vi.waitFor(() => expect(v.log, how).toContain("called"), WAIT);

      // Twice: a second cough is no more his words than the first.
      for (let i = 0; i < 2; i += 1) {
        start(v);
        v.listener.options.onEndedWithoutWords?.();
      }

      expect(releases(v), how).toEqual([]);
      expect(paused(v), how).toBe(true);
      expect(v.controller.lastBargeIn(), how).toBe(heard);
      // Still waiting on his words under the called limit, not the idle one.
      expect(v.log.at(-1), how).toBe("called");
      await flush();
      expect(spokenSince(v, mark), how).toEqual([]);
      expect(unspoken(v), how).toEqual([]);

      // His words, when they come, still carry what he heard.
      v.listener.options.onUtterance(FOR_THE_BRAIN);
      await vi.waitFor(() => expect(v.sentToBrain, how).toHaveLength(1), WAIT);
      expect(v.sentToBrain[0], how).toMatch(PREFIX);
    }
  });

  it("idle is reported only after routing finishes or after onEndedWithoutWords, never on listening", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = await heldBargeIn(v);
    const { onState } = v.listener.options;

    // The listener works his words out; a state told once is not told again.
    onState("hearing");
    onState("transcribing");
    expect(v.log).toEqual(["hold", "busy"]);
    // It says it is listening again before his words are routed.
    onState("listening");
    expect(v.log).toEqual(["hold", "busy"]);
    v.listener.options.onUtterance(FOR_THE_BRAIN);

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "sent", "idle"]);
    // Every state still reaches the window.
    const states = v.events
      .slice(mark)
      .flatMap((event) => (event.type === "state" ? [event.state] : []));
    expect(states).toEqual(["hearing", "transcribing", "listening"]);
  });

  it("a rejected handleUtterance still reports idle", async () => {
    const logged = quietErrors();
    const v = await holdVoice({
      send: () => {
        throw new Error("the brain went away");
      },
    });
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.listener.options.onUtterance(FOR_THE_BRAIN);

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "idle"]);
    expect(v.sentToBrain).toEqual([]);
    expect(logged).toHaveBeenCalledWith("[voice] routing failed:", expect.any(Error));
  });

  it("a settled event that arrives before the chat.hold reply wins", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    const mark = bargeIn(v);
    // The brain held and then settled the hold before its answer to the ask came back.
    brain(v, { type: "hold", state: "held" });
    brain(v, settled("turn-ended"));
    await answer(v, "held");

    v.listener.options.onEndedWithoutWords?.();

    expect(v.log).toEqual(["hold", "busy"]);
    expect(paused(v)).toBe(false);
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
  });

  it("a hold settled and then held again before the chat.hold reply counts as held", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    bargeIn(v);
    // An earlier hold ends while this ask is in flight; then the brain holds for this barge-in.
    brain(v, settled("turn-ended"));
    brain(v, { type: "hold", state: "held" });
    await answer(v, "held");

    v.listener.options.onEndedWithoutWords?.();

    expect(v.log).toEqual(["hold", "busy", "release(no-words)", "idle"]);
  });

  it("an earlier hold's settle or late answer does not change the next one", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    // The first ask is still in flight when its hold settles; a cough picks her speech up again.
    const first = bargeIn(v);
    brain(v, settled("turn-ended"));
    v.listener.options.onEndedWithoutWords?.();
    await vi.waitFor(() => expect(spokenSince(v, first)).toContain(S2), WAIT);

    bargeIn(v);
    await answer(v, "held");
    // The first ask's answer comes in only now.
    v.holds[0]?.resolve("none");
    await flush();
    v.listener.options.onUtterance("stop reading");

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual([
      "hold",
      "busy",
      "release(no-words)",
      "idle",
      "hold",
      "busy",
      "release(words)",
      "idle",
    ]);
  });

  it("limit, cap or link-closed discard speech", async () => {
    const v = await holdVoice();
    const expected: string[] = [];
    for (const [index, how] of (["limit", "cap", "link-closed"] as const).entries()) {
      const id = `r${index + 1}`;
      await speaking(v, id);
      const mark = await heldBargeIn(v);

      brain(v, settled(how));

      expected.push(id);
      expect(paused(v), how).toBe(false);
      expect(unspoken(v), how).toEqual(expected);
      await flush();
      expect(spokenSince(v, mark), how).toEqual([]);
    }

    // Control: the brain settling a hold the voice side released itself leaves her speech alone.
    await speaking(v, "r4");
    const mark = await heldBargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    brain(v, settled("no-words"));
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);
    expect(unspoken(v)).toEqual(expected);
  });

  it("a rejected chat.hold leaves nothing held", async () => {
    const logged = quietErrors();
    const v = await holdVoice({ hasPendingApproval: () => true });
    await speaking(v, "r1");
    bargeIn(v);

    v.holds[0]?.reject(new Error("the daemon link closed"));
    await flush();
    v.listener.options.onEndedWithoutWords?.();

    expect(logged).toHaveBeenCalledWith("[voice] hold failed:", expect.any(Error));
    expect(v.log).toEqual(["hold", "busy"]);
    // Nothing held: a stop under a waiting question leaves her work alone, as before 8B-1.
    v.listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(v.fastResults).toHaveLength(1), WAIT);
    expect(v.interrupts()).toBe(0);
    expect(v.log).toEqual(["hold", "busy"]);
  });

  it("a third barge-in in the same reply still holds the work, but speech does not resume", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1", { initiated: true });

    // 1: words not for her; she picks up again.
    const first = await heldBargeIn(v);
    v.listener.options.onUtterance("no, I'm on the phone");
    await vi.waitFor(() => expect(spokenSince(v, first)).toContain(S2), WAIT);
    brain(v, settled("not-for-her"));

    // 2: a cough; she picks up again.
    await heldBargeIn(v);
    v.listener.options.onEndedWithoutWords?.();
    expect(paused(v)).toBe(false);
    brain(v, settled("no-words"));

    // 3: the brain holds her work again, but a second cough in one reply drops her speech.
    const third = bargeIn(v);
    brain(v, { type: "hold", state: "held" });
    await answer(v, "held");
    expect(v.holds).toHaveLength(3);
    v.listener.options.onEndedWithoutWords?.();

    expect(releases(v)).toEqual(["release(not-for-her)", "release(no-words)", "release(no-words)"]);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(spokenSince(v, third)).toEqual([]);
  });
});

describe("a stop while held always stops", () => {
  it("stop while held aborts, even with a question pending, the screen locked, or chat.hold still in flight", async () => {
    const cases: [string, HoldVoiceOptions, HoldForWordsResult | null][] = [
      ["a question pending", { hasPendingApproval: () => true }, "held"],
      ["the screen locked", { isScreenLocked: () => true }, "held"],
      ["chat.hold still in flight", { hasPendingApproval: () => true }, null],
    ];
    for (const [why, options, result] of cases) {
      const v = await holdVoice(options);
      await speaking(v, "r1");
      bargeIn(v);
      if (result) await answer(v, result);
      expect(v.interrupts(), why).toBe(0);

      v.listener.options.onUtterance("stop");

      await vi.waitFor(() => expect(v.fastResults, why).toHaveLength(1), WAIT);
      expect(v.fastResults[0]?.matched && v.fastResults[0].commandKind, why).toBe("stop");
      expect(v.interrupts(), why).toBe(1);
      expect(paused(v), why).toBe(false);
    }
  });

  it("stop never sends a release", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.listener.options.onUtterance("stop");

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.fastResults).toHaveLength(1);
    expect(v.log).toEqual(["hold", "busy", "interrupt", "idle"]);
  });

  it("a held stop in dry-run aborts and does not reply with the preview text", async () => {
    const hearing = createHearingTimeline({ now: () => Date.now() });
    const setRoute = vi.spyOn(hearing, "setRoute");
    const v = await holdVoice({ isDryRunMode: () => true, hearing });
    await speaking(v, "r1");
    const mark = await heldBargeIn(v);

    v.listener.options.onUtterance("stop");

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual(["hold", "busy", "interrupt", "idle"]);
    expect(setRoute).toHaveBeenCalledWith("fast");
    expect(v.events.slice(mark)).toContainEqual({ type: "heard", text: "stop", noReply: true });
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(v.fastResults).toEqual([]);
    expect(spokenSince(v, mark)).toEqual([]);
    expect(JSON.stringify(v.events.slice(mark))).not.toContain("Dry-run preview");
  });

  it("hands off said while held: the release follows the setting", async () => {
    const v = await holdVoice();
    const save = v.config.update.bind(v.config);
    const saving = deferred<undefined>();
    vi.spyOn(v.config, "update").mockImplementation(async (patch) => {
      await saving.promise;
      await save(patch);
      v.log.push(`saved handsOff=${String(patch.handsOff)}`);
    });
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.listener.options.onUtterance("hands off");
    await flush();
    expect(v.log).toEqual(["hold", "busy"]);
    saving.resolve(undefined);

    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual([
      "hold",
      "busy",
      "saved handsOff=true",
      "release(answered-here)",
      "idle",
    ]);
    expect(v.config.value.handsOff).toBe(true);
  });
});

describe("words still being routed settle the hold, not a sound after them", () => {
  it("a click while hands off is still being saved does not release the hold", async () => {
    const v = await holdVoice();
    const save = v.config.update.bind(v.config);
    const saving = deferred<undefined>();
    vi.spyOn(v.config, "update").mockImplementation(async (patch) => {
      await saving.promise;
      await save(patch);
      v.log.push(`saved handsOff=${String(patch.handsOff)}`);
    });
    await speaking(v, "r1");
    await heldBargeIn(v);
    v.listener.options.onUtterance("hands off");
    await flush();

    v.listener.options.onEndedWithoutWords?.();

    expect(v.log).toEqual(["hold", "busy"]);
    saving.resolve(undefined);
    await vi.waitFor(() => expect(v.log.at(-1)).toBe("idle"), WAIT);
    expect(v.log).toEqual([
      "hold",
      "busy",
      "saved handsOff=true",
      "release(answered-here)",
      "idle",
    ]);
  });

  it("a click or the microphone going off while pointing words wait on the pointer leaves them to settle the hold", async () => {
    const meanwhile: [string, (v: HoldVoice) => void][] = [
      ["a click", (v) => v.listener.options.onEndedWithoutWords?.()],
      ["the microphone off", (v) => v.controller.setMuted({ mic: true })],
    ];
    for (const [what, happen] of meanwhile) {
      const pointer = deferred<SpatialContext>();
      const v = await holdVoice({ capture: pointer.promise });
      await speaking(v, "r1");
      await heldBargeIn(v);
      // Pointing words wait for where the pointer was when he started talking.
      v.listener.options.onUtterance("no, use this one instead");
      await flush();
      expect(v.sentToBrain, what).toEqual([]);

      happen(v);

      expect(v.log, what).toEqual(["hold", "busy"]);
      pointer.reject(new Error("no pointer"));
      await vi.waitFor(() => expect(v.log.at(-1), what).toBe("idle"), WAIT);
      expect(v.log, what).toEqual(["hold", "busy", "sent", "idle"]);
      expect(v.sentToBrain[0], what).toContain("no, use this one instead");
    }
  });
});

describe("the hold hears when his words can no longer come", () => {
  it("turning listening or the microphone off while held releases with no-words; muting her voice does not", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.controller.setMuted({ voice: true });
    expect(v.log).toEqual(["hold", "busy"]);
    v.controller.setMuted({ voice: false });
    v.controller.setListening(false);
    expect(v.log).toEqual(["hold", "busy", "release(no-words)", "idle"]);

    v.controller.setListening(true);
    await vi.waitFor(() => expect(v.controller.listening()).toBe(true), WAIT);
    brain(v, settled("no-words"));
    await speaking(v, "r2");
    await heldBargeIn(v);
    v.controller.setMuted({ mic: true });
    expect(v.log.slice(4)).toEqual(["hold", "busy", "release(no-words)", "idle"]);
  });

  it("a listener error while held reports idle", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    await heldBargeIn(v);

    v.listener.options.onError("the microphone went away");

    expect(v.log).toEqual(["hold", "busy", "idle"]);
    expect(paused(v)).toBe(false);
  });

  it("a hold the brain starts without an ask still hears the listener's first state", async () => {
    const v = await holdVoice();
    await speaking(v, "r1");
    await heldBargeIn(v);
    brain(v, settled("turn-ended"));

    // The brain holds again on its own: its first report is not a repeat of the last hold's.
    brain(v, { type: "hold", state: "held" });
    v.listener.options.onState("hearing");

    expect(v.log).toEqual(["hold", "busy", "busy"]);
  });
});

describe("her name alone with nothing held", () => {
  it("a bare wake word with nothing held ends the pause after the called limit", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1", { initiated: true });
    const mark = bargeIn(v);
    await answer(v, "none");
    useFakeTimeouts();

    v.listener.options.onUtterance("Astra");
    await flush();

    expect(paused(v)).toBe(true);
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS - 1);
    expect(paused(v)).toBe(true);
    expect(unspoken(v)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
    await flush();
    expect(spokenSince(v, mark)).toEqual([]);

    // Control: his words within the limit end that pause, and the limit goes with it. A later
    // pause, with no wake word of its own, is not cut short when the first limit would have run out.
    await speaking(v, "r2", { initiated: true });
    bargeIn(v);
    await answer(v, "none");
    v.listener.options.onUtterance("Astra");
    await flush();
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS / 2);
    v.listener.options.onUtterance(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(v.sentToBrain).toHaveLength(1), WAIT);
    expect(unspoken(v)).toEqual(["r1", "r2"]);
    await speaking(v, "r3", { initiated: true });
    // Through the listener's barge-in report alone: speech starting would end the limit itself.
    await pauseByReport(v);
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    expect(paused(v)).toBe(true);
    expect(unspoken(v)).toEqual(["r1", "r2"]);
  });

  it("a new reply ends the called limit", async () => {
    const v = await calledWithNothingHeld();

    await speaking(v, "r2", { initiated: true });

    expect(unspoken(v)).toEqual(["r1"]);
    await pauseByReport(v);
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    expect(paused(v)).toBe(true);
    expect(unspoken(v)).toEqual(["r1"]);
  });

  it("speech starting ends the called limit", async () => {
    const starts: [string, (v: HoldVoice) => void][] = [
      ["hearing", (v) => v.listener.options.onState("hearing")],
      ["speech start", (v) => v.listener.options.onSpeechStart()],
    ];
    for (const [how, start] of starts) {
      const v = await calledWithNothingHeld();

      start(v);

      vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
      expect(paused(v), how).toBe(true);
      expect(unspoken(v), how).toEqual([]);
      vi.useRealTimers();
    }
  });

  it("a sound with no words keeps the pause and starts the called limit again", async () => {
    for (const [how, start] of WORDLESS_SOUNDS) {
      const v = await calledWithNothingHeld();
      vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS / 2);

      start(v);
      v.listener.options.onEndedWithoutWords?.();

      expect(paused(v), how).toBe(true);
      expect(unspoken(v), how).toEqual([]);
      vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS - 1);
      expect(paused(v), how).toBe(true);
      vi.advanceTimersByTime(1);
      expect(paused(v), how).toBe(false);
      expect(unspoken(v), how).toEqual(["r1"]);
      vi.useRealTimers();
    }
  });

  it("dispose ends the called limit", async () => {
    const v = await calledWithNothingHeld();

    await v.controller.dispose();

    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    expect(unspoken(v)).toEqual([]);
  });

  it("a wait after her name alone that ran out with nothing paused does not reach a later barge-in", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    // She works on his request without a word said yet: the reply has begun.
    brain(v, { type: "status", state: "thinking", spoken: true, initiated: false, reply: "r1" });
    useFakeTimeouts();
    v.listener.options.onUtterance("Astra");
    await flush();
    // Nothing is paused, so the called limit runs out on nothing.
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    const mark = v.events.length;
    brain(v, { type: "text", delta: `${S1} ${S2} ${S3}` });
    await vi.waitFor(() => expect(spokenSince(v, mark)).toContain(S2), WAIT);

    // A cough over her answer: like any sound with no words, it picks her speech up again.
    bargeIn(v);
    await answer(v, "none");
    expect(paused(v)).toBe(true);
    v.listener.options.onEndedWithoutWords?.();

    expect(paused(v)).toBe(false);
    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    expect(unspoken(v)).toEqual([]);
  });

  it("her name alone routed while the hold is asked ends the pause after the called limit when the answer holds nothing", async () => {
    const logged = quietErrors();
    const outcomes = ["none", "interrupted", "rejected"] as const;
    for (const outcome of outcomes) {
      const v = await holdVoice({ voice: { needsName: true } });
      await speaking(v, "r1", { initiated: true });
      bargeIn(v);
      useFakeTimeouts();
      v.listener.options.onUtterance("Astra");
      await flush();
      expect(v.log, outcome).toEqual(["hold", "busy", "called"]);

      if (outcome === "rejected") v.holds[0]?.reject(new Error("the daemon link closed"));
      else v.holds[0]?.resolve(outcome);
      await flush();

      vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS - 1);
      expect(paused(v), outcome).toBe(true);
      vi.advanceTimersByTime(1);
      expect(paused(v), outcome).toBe(false);
      expect(unspoken(v), outcome).toEqual(["r1"]);
      vi.useRealTimers();
    }
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("her name alone routed while the hold is asked, answered held, leaves the pause to the brain's called limit", async () => {
    const v = await holdVoice({ voice: { needsName: true } });
    await speaking(v, "r1", { initiated: true });
    bargeIn(v);
    useFakeTimeouts();
    v.listener.options.onUtterance("Astra");
    await flush();

    await answer(v, "held");

    vi.advanceTimersByTime(HOLD_CALLED_LIMIT_MS);
    expect(paused(v)).toBe(true);
    expect(unspoken(v)).toEqual([]);
    brain(v, settled("limit"));
    expect(paused(v)).toBe(false);
    expect(unspoken(v)).toEqual(["r1"]);
  });
});

describe("Audit #4c: negated-cancel & compound silence during an active held calculation", () => {
  interface RealHeldCalcRig {
    rig: Awaited<ReturnType<typeof scriptedBrain>>;
    controller: VoiceController;
    listener: ListenerInternals;
    sep: ControlSeparationController;
    events: VoiceEvent[];
    calcResults: string[];
    proceed(): void;
  }

  async function realHeldCalcRig(options: { speakFirst?: boolean } = {}): Promise<RealHeldCalcRig> {
    const dir = await mkdtemp(join(tmpdir(), "astra-held-calc-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));

    let controllerRef: VoiceController | null = null;
    const events: VoiceEvent[] = [];
    const calcResults: string[] = [];
    const ready = deferred<undefined>();
    const go = deferred<undefined>();

    const rig = await scriptedBrain(dir, {
      holdTimers: fakeHoldTimers(),
      onEmit: (event) => {
        controllerRef?.onBrainEvent(event);
      },
    });
    cleanups.push(async () => {
      await rig.brain.dispose();
      expectNoThrownErrors();
    });

    await rig.config.update({
      voice: {
        ...rig.config.value.voice,
        needsName: false,
        alwaysListening: false,
        speak: "always",
      },
    });
    await rig.config.whenSaved();

    const sep = new ControlSeparationController({
      stopTtsAudio: () => {
        controllerRef?.stopSpeaking({ preserveActiveTurn: true });
      },
    });

    const holdDeps = createVoiceHoldDeps({
      brain: () => rig.brain,
      attached: () => null,
      toldStopped: () => undefined,
    });

    const spatialBinder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 10, y: 10 }),
      getWindowAt: async () => null,
      getElementAtPoint: async () => null,
      runner: () => Promise.reject(new Error("no desktop queries in this test")),
    });

    const controller = createVoiceController({
      config: rig.config,
      mainWindow: () => null,
      brain: () => rig.brain,
      sendToWindow: (channel, payload) => {
        if (channel === "voice:event") events.push(payload as VoiceEvent);
      },
      interruptBrain: () => rig.brain.interrupt(),
      ...holdDeps,
      controlSeparation: () => sep,
      rebuildTrayMenu: () => undefined,
      spatialBinder,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    controllerRef = controller;
    cleanups.push(() => controller.dispose());
    await controller.createVoice();
    const listener = controller.listener() as unknown as ListenerInternals;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true), WAIT);

    const calcTool = (prompt: Prompted) => {
      const fn = prompt.functions[TOOLS.calculate];
      if (!fn) throw new Error("missing calculate tool");
      return (expression: string) => fn.handler({ expression });
    };

    rig.script.reply = async (prompt, turn) => {
      if (turn === 1) {
        if (options.speakFirst !== false) {
          prompt.say("[[thinking]] Calculating 43 times 17 now. Please hold on.");
        }
        ready.resolve(undefined);
        await Promise.race([
          go.promise,
          new Promise<void>((resolve) => {
            if (prompt.signal.aborted) resolve();
            else prompt.signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        const out = await calcTool(prompt)("43 * 17");
        calcResults.push(out);
        prompt.say(`[[happy]] 43 times 17 is 731.`);
        return;
      }
      if (prompt.text.includes("50 times 17")) {
        const out = await calcTool(prompt)("50 * 17");
        calcResults.push(out);
        prompt.say("[[happy]] 50 times 17 is 850.");
        return;
      }
      if (prompt.text.includes("5 plus 5")) {
        const out = await calcTool(prompt)("5 + 5");
        calcResults.push(out);
        prompt.say("[[happy]] 5 plus 5 is 10.");
        return;
      }
      prompt.say("[[happy]] Updated to port 8081.");
    };

    rig.brain.send("What is 43 times 17?", { spoken: true });
    await ready.promise;
    if (options.speakFirst !== false) {
      await vi.waitFor(
        () =>
          expect(
            events.some(
              (ev) => ev.type === "audio" && ev.isFiller !== true && ev.text?.includes("Calculating"),
            ),
          ).toBe(true),
        WAIT,
      );
      controller.setSpeakerPlaying(true);
      listener.options.onSpeechStart();
    } else {
      expect(rig.brain.holdForWords()).toBe("held");
    }
    await vi.waitFor(() => expect(rig.brain.isHeldForWords()).toBe(true), WAIT);

    return {
      rig,
      controller,
      listener,
      sep,
      events,
      calcResults,
      proceed: () => go.resolve(undefined),
    };
  }

  it.each([
    "don't stop everything",
    "do not stop everything",
    "don't cancel",
    "wait, don't abort",
    "never mind, don't stop everything",
    "don't stop the calculation",
    "don't stop that",
    "no, don't stop",
    "never mind, keep going",
    "carry on",
    "go on",
  ])(
    "saying %j during held calculation releases hold without aborting or editing and completes with 731",
    async (phrase) => {
      const h = await realHeldCalcRig();
      const mark = h.events.length;

      h.listener.options.onUtterance(phrase);

      await vi.waitFor(() => expect(h.rig.brain.isHeldForWords()).toBe(false), WAIT);
      expect(h.rig.prompts[0]?.signal.aborted).toBe(false);
      expect(h.rig.events.filter((e) => e.type === "hold")).toEqual([
        { type: "hold", state: "held" },
        { type: "hold", state: "settled", how: "words" },
      ]);
      expect(h.controller.speaker()?.paused).toBe(false);
      expect(h.events.filter((e) => e.type === "unspoken")).toEqual([]);

      h.proceed();
      await h.rig.brain.whenIdle();

      expect(h.calcResults).toEqual(["43 * 17 = 731"]);
      expect(h.rig.prompts).toHaveLength(1);
      const shown = h.rig.events
        .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(shown).toContain("731");
      await vi.waitFor(
        () =>
          expect(
            h.events
              .slice(mark)
              .some((e) => e.type === "audio" && e.isFiller !== true && e.text?.includes("731")),
          ).toBe(true),
        WAIT,
      );
    },
  );

  it.each([
    "don't stop everything, just be quiet",
    "don't stop everything, just quiet down",
    "don't stop everything, just stop talking",
    "never mind, don't stop, just be quiet",
    "never mind, don't stop everything, just be quiet",
    "never mind, don't stop everything, just quiet down",
    "nevermind, don't stop everything, just stop talking",
    "Astra, never mind, don't stop everything, just be quiet",
    "stop reading, keep working",
    "stop talking, don't stop everything",
  ])(
    "compound negated-cancel + silence %j silences voice WITHOUT aborting the held calculation",
    async (phrase) => {
      const h = await realHeldCalcRig();
      const mark = h.events.length;

      h.listener.options.onUtterance(phrase);

      await vi.waitFor(() => expect(h.controller.lastControlReceipt()?.command).toBe("silence_voice"), WAIT);
      await vi.waitFor(() => expect(h.rig.brain.isHeldForWords()).toBe(false), WAIT);
      expect(h.rig.prompts[0]?.signal.aborted).toBe(false);
      expect(h.controller.activeReplySignal()?.aborted).toBe(false);
      expect(h.sep.getTelemetry().wrongWorkStopped).toBe(0);
      expect(h.rig.events.filter((e) => e.type === "hold")).toEqual([
        { type: "hold", state: "held" },
        { type: "hold", state: "settled", how: "answered-here" },
      ]);

      h.proceed();
      await h.rig.brain.whenIdle();

      expect(h.calcResults).toEqual(["43 * 17 = 731"]);
      expect(h.rig.prompts).toHaveLength(1);
      const shown = h.rig.events
        .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(shown).toContain("731");
      await flush();
      expect(
        h.events
          .slice(mark)
          .filter((e) => e.type === "audio" && e.isFiller !== true && e.text?.includes("731")),
      ).toEqual([]);
    },
  );

  it('saying "don\'t stop everything, just be quiet" while held BEFORE TTS starts still silences quietly without aborting', async () => {
    const h = await realHeldCalcRig({ speakFirst: false });

    h.listener.options.onUtterance("don't stop everything, just be quiet");

    await vi.waitFor(() => expect(h.controller.lastControlReceipt()?.command).toBe("silence_voice"), WAIT);
    await vi.waitFor(() => expect(h.rig.brain.isHeldForWords()).toBe(false), WAIT);
    expect(h.rig.prompts[0]?.signal.aborted).toBe(false);

    h.proceed();
    await h.rig.brain.whenIdle();
    expect(h.calcResults).toEqual(["43 * 17 = 731"]);
    expect(h.rig.prompts).toHaveLength(1);
  });

  it("genuine edits/redirects during held work still abort the old calculation and execute the new request", async () => {
    const cases: Array<[string, string]> = [
      ["actually make it 50 times 17", "50 * 17 = 850"],
      ["stop and calculate 5 plus 5", "5 + 5 = 10"],
      ["don't stop everything, make it 50 times 17", "50 * 17 = 850"],
    ];
    for (const [editPhrase, expectedCalc] of cases) {
      const h = await realHeldCalcRig();

      h.listener.options.onUtterance(editPhrase);

      await vi.waitFor(() => expect(h.rig.prompts).toHaveLength(2), WAIT);
      await h.rig.brain.whenIdle();
      expect(h.rig.prompts[0]?.signal.aborted, editPhrase).toBe(true);
      expect(h.rig.events.filter((e) => e.type === "hold"), editPhrase).toEqual([
        { type: "hold", state: "held" },
        { type: "hold", state: "settled", how: "edit" },
      ]);
      expect(h.calcResults, editPhrase).toEqual([expectedCalc]);
    }

    // Non-numeric redirect also settles as edit.
    const h = await realHeldCalcRig();
    h.listener.options.onUtterance("change that to port 8081");
    await vi.waitFor(() => expect(h.rig.prompts).toHaveLength(2), WAIT);
    await h.rig.brain.whenIdle();
    expect(h.rig.prompts[0]?.signal.aborted).toBe(true);
    expect(h.rig.prompts[1]?.text).toContain("change that to port 8081");
  });

  it("shared Tier1SentinelPlane + daemon voice-audio-reflex: barge-in pause, compound silence, 'stop reading', and cancel_task never recurse or kill held Brain work", async () => {
    async function sharedSentinelHeldRig() {
      const dir = await mkdtemp(join(tmpdir(), "astra-held-sentinel-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));

      let controllerRef: VoiceController | null = null;
      const events: VoiceEvent[] = [];
      const calcResults: string[] = [];
      const ready = deferred<undefined>();
      const go = deferred<undefined>();
      const governor = new ResourceGovernor({ vramBudgetProfile: "16gb" });
      let stopSpeakingHookCalls = 0;

      const rig = await scriptedBrain(dir, {
        holdTimers: fakeHoldTimers(),
        onEmit: (event) => {
          controllerRef?.onBrainEvent(event);
        },
      });
      cleanups.push(async () => {
        await rig.brain.dispose();
        expectNoThrownErrors();
      });
      const brainInterruptSpy = vi.spyOn(rig.brain, "interrupt");

      await rig.config.update({
        voice: {
          ...rig.config.value.voice,
          needsName: false,
          alwaysListening: false,
          speak: "always",
        },
      });
      await rig.config.whenSaved();

      const sep = new ControlSeparationController({
        stopTtsAudio: () => {
          controllerRef?.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
        },
      });
      const holdDeps = createVoiceHoldDeps({
        brain: () => rig.brain,
        attached: () => null,
        toldStopped: () => undefined,
      });
      const spatialBinder = new SpatialContextBinder({
        getCursorPosition: async () => ({ x: 10, y: 10 }),
        getWindowAt: async () => null,
        getElementAtPoint: async () => null,
        runner: () => Promise.reject(new Error("no desktop queries in this test")),
      });

      const controller = createVoiceController({
        config: rig.config,
        mainWindow: () => null,
        brain: () => rig.brain,
        resourceGovernor: () => governor,
        sendToWindow: (channel, payload) => {
          if (channel === "voice:event") events.push(payload as VoiceEvent);
        },
        interruptBrain: () => rig.brain.interrupt(),
        ...holdDeps,
        controlSeparation: () => sep,
        rebuildTrayMenu: () => undefined,
        spatialBinder,
        createBackendOverride: () => ({
          label: "mock-voice",
          supports: () => true,
          warm: async () => undefined,
          synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
          rest: async () => undefined,
          dispose: async () => undefined,
        }),
      });
      controllerRef = controller;
      cleanups.push(() => controller.dispose());

      // Legacy zero-arg production bridge (`onVoiceStopSpeaking: () => controller.stopSpeaking()`)
      // sharing the exact same `ResourceGovernor.tier1Sentinel`.
      const voiceAudio = createVoiceAudioHandlers({
        config: rig.config,
        dataPath: dir,
        workspacePath: dir,
        getPrivateDirs: () => [],
        mayDownloadHelper: () => false,
        getBrain: () => rig.brain,
        getFastVoiceTimers: () => null,
        getFastFollowUps: () => null,
        getMissionInbox: () => null,
        getGameWatch: () => null,
        getBuildWatch: () => null,
        getStandingOrders: () => null,
        getResourceGovernor: () => governor,
        getIpcServer: () => null,
        onVoiceStopSpeaking: () => {
          stopSpeakingHookCalls += 1;
          controller.stopSpeaking();
        },
      });
      voiceAudio.open();
      cleanups.push(async () => {
        const closed = voiceAudio.beginClose();
        await Promise.all([closed.voiceClosed, closed.earsClosed]);
      });

      await controller.createVoice();
      const listener = controller.listener() as unknown as ListenerInternals;
      listener.warm = async () => undefined;
      controller.setListening(true);
      await vi.waitFor(() => expect(controller.listening()).toBe(true), WAIT);

      const calcTool = (prompt: Prompted) => {
        const fn = prompt.functions[TOOLS.calculate];
        if (!fn) throw new Error("missing calculate tool");
        return (expression: string) => fn.handler({ expression });
      };
      rig.script.reply = async (prompt) => {
        prompt.say("[[thinking]] Calculating 43 times 17 now. Please hold on.");
        ready.resolve(undefined);
        await Promise.race([
          go.promise,
          new Promise<void>((resolve) => {
            if (prompt.signal.aborted) resolve();
            else prompt.signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        if (prompt.signal.aborted) return;
        const out = await calcTool(prompt)("43 * 17");
        calcResults.push(out);
        prompt.say("[[happy]] 43 times 17 is 731.");
      };

      rig.brain.send("What is 43 times 17?", { spoken: true });
      await ready.promise;
      await vi.waitFor(
        () =>
          expect(
            events.some(
              (ev) => ev.type === "audio" && ev.isFiller !== true && ev.text?.includes("Calculating"),
            ),
          ).toBe(true),
        WAIT,
      );
      controller.setSpeakerPlaying(true);
      listener.options.onSpeechStart();
      await vi.waitFor(() => expect(rig.brain.isHeldForWords()).toBe(true), WAIT);

      return {
        rig,
        controller,
        listener,
        events,
        calcResults,
        brainInterruptSpy,
        stopSpeakingHookCalls: () => stopSpeakingHookCalls,
        proceed: () => go.resolve(undefined),
      };
    }

    // 1. Barge-in pause (`user_barge_in_pause`): paused speech preserved, Brain never interrupted,
    //    0 onVoiceStopSpeaking escalation, 1 clean barge-in, then "don't stop everything" finishes with 731.
    const rPause = await sharedSentinelHeldRig();
    expect(rPause.controller.speaker()?.paused).toBe(true);
    expect(rPause.rig.prompts[0]?.signal.aborted).toBe(false);
    expect(rPause.brainInterruptSpy).toHaveBeenCalledTimes(0);
    expect(rPause.stopSpeakingHookCalls()).toBe(0);
    expect(rPause.controller.getUtteranceBusTelemetry().bargeIns).toBe(1);
    expect(rPause.controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
    const markPause = rPause.events.length;
    rPause.listener.options.onUtterance("don't stop everything");
    await vi.waitFor(() => expect(rPause.rig.brain.isHeldForWords()).toBe(false), WAIT);
    rPause.proceed();
    await rPause.rig.brain.whenIdle();
    expect(rPause.calcResults).toEqual(["43 * 17 = 731"]);
    await vi.waitFor(
      () =>
        expect(
          rPause.events
            .slice(markPause)
            .some((e) => e.type === "audio" && e.isFiller !== true && e.text?.includes("731")),
        ).toBe(true),
      WAIT,
    );

    // 2. Compound silence (`"don't stop everything, just be quiet"` -> `silence_voice`):
    //    0 recursion, 0 Brain interrupts, held calculation still finishes with 731 quietly.
    const rSilence = await sharedSentinelHeldRig();
    rSilence.listener.options.onUtterance("don't stop everything, just be quiet");
    await vi.waitFor(
      () => expect(rSilence.controller.lastControlReceipt()?.command).toBe("silence_voice"),
      WAIT,
    );
    await vi.waitFor(() => expect(rSilence.rig.brain.isHeldForWords()).toBe(false), WAIT);
    expect(rSilence.rig.prompts[0]?.signal.aborted).toBe(false);
    expect(rSilence.brainInterruptSpy).toHaveBeenCalledTimes(0);
    expect(rSilence.stopSpeakingHookCalls()).toBe(1);
    expect(rSilence.controller.getUtteranceBusTelemetry().bargeIns).toBe(2);
    expect(rSilence.controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
    rSilence.proceed();
    await rSilence.rig.brain.whenIdle();
    expect(rSilence.calcResults).toEqual(["43 * 17 = 731"]);

    // 3. Speech-only `"stop reading"` (`isSpeechPhrase` -> `silence_voice`):
    //    0 recursion, 0 Brain interrupts, held calculation still finishes with 731.
    const rStopReading = await sharedSentinelHeldRig();
    rStopReading.listener.options.onUtterance("stop reading");
    await vi.waitFor(() => expect(rStopReading.rig.brain.isHeldForWords()).toBe(false), WAIT);
    expect(rStopReading.rig.prompts[0]?.signal.aborted).toBe(false);
    expect(rStopReading.brainInterruptSpy).toHaveBeenCalledTimes(0);
    expect(rStopReading.stopSpeakingHookCalls()).toBe(1);
    expect(rStopReading.controller.getUtteranceBusTelemetry().bargeIns).toBe(2);
    expect(rStopReading.controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
    rStopReading.proceed();
    await rStopReading.rig.brain.whenIdle();
    expect(rStopReading.calcResults).toEqual(["43 * 17 = 731"]);

    // 4. Genuine `"cancel everything"` (`cancel_task`): aborts held Brain with 0 recursion & rate === 1.
    const rCancel = await sharedSentinelHeldRig();
    rCancel.listener.options.onUtterance("cancel everything");
    await vi.waitFor(() => expect(rCancel.rig.prompts[0]?.signal.aborted).toBe(true), WAIT);
    expect(rCancel.brainInterruptSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(rCancel.stopSpeakingHookCalls()).toBe(1);
    expect(rCancel.controller.getUtteranceBusTelemetry().bargeIns).toBe(2);
    expect(rCancel.controller.getUtteranceBusTelemetry().bargeInSuccessRate).toBe(1);
    rCancel.proceed();
    await rCancel.rig.brain.whenIdle();
    expect(rCancel.calcResults).toEqual([]);
  });
});
